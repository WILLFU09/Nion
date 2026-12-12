import fs from 'node:fs';
import path from 'node:path';
import { UsageAccumulator } from './token-utils.ts';
import type {
  BrainAdapter,
  BrainAttachment,
  BrainContext,
  BrainEvent,
  BrainModelInfo,
  BrainPromptInput,
} from './types.ts';

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicBlock[];
}

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_MODEL = 'claude-sonnet-4-6';
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_TOKENS = 8192;
const MAX_REACT_TURNS = 8;
const MAX_HISTORY_ENTRIES = 40;
const READ_ONLY_TOOL_NAMES = new Set(['read_file', 'list_files']);

const ANTHROPIC_MODELS: BrainModelInfo[] = [
  {
    id: 'claude-opus-4-6',
    label: 'Claude Opus 4.6',
    brain: 'anthropic',
    familyId: 'claude-opus-4-6',
    baseLabel: 'Claude Opus 4.6',
    providerLabel: 'Anthropic Claude',
  },
  {
    id: 'claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    brain: 'anthropic',
    familyId: 'claude-sonnet-4-6',
    baseLabel: 'Claude Sonnet 4.6',
    providerLabel: 'Anthropic Claude',
  },
  {
    id: 'claude-haiku-4-5',
    label: 'Claude Haiku 4.5',
    brain: 'anthropic',
    familyId: 'claude-haiku-4-5',
    baseLabel: 'Claude Haiku 4.5',
    providerLabel: 'Anthropic Claude',
  },
];

export function normalizeAnthropicBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_BASE_URL;
  return trimmed
    .replace(/\/v1\/messages$/i, '')
    .replace(/\/messages$/i, '')
    .replace(/\/v1$/i, '')
    .replace(/\/+$/, '') || DEFAULT_BASE_URL;
}

function hasNtfsAds(filePath: string): boolean {
  return filePath.replace(/^[a-zA-Z]:/, '').includes(':');
}

function resolveRealPath(absPath: string): string {
  const tail: string[] = [];
  let cur = path.resolve(absPath);
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(absPath);
    tail.push(path.relative(parent, cur));
    cur = parent;
  }
  try {
    const realBase = fs.realpathSync(cur);
    return tail.length ? path.resolve(realBase, ...tail.reverse()) : realBase;
  } catch {
    return path.resolve(absPath);
  }
}

function normalizeAttachmentPath(raw: string, repoRoot: string): string {
  let p = raw.trim().replace(/^["']|["']$/g, '');
  if (!p || /[\0\r\n]/.test(p)) return '';
  if (/^file:\/\//i.test(p)) {
    const rest = p.replace(/^file:\/\//i, '');
    if (!rest.startsWith('/') && !/^localhost\//i.test(rest)) return '';
    try {
      p = decodeURIComponent(rest.replace(/^localhost(?=\/)/i, ''));
    } catch {
      return '';
    }
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(p)) p = p.slice(1);
  if (/^\\\\[?.]\\/.test(p) || hasNtfsAds(p)) return '';
  return path.resolve(repoRoot, p);
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const normTarget = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const normDir = process.platform === 'win32' ? path.resolve(dirPath).toLowerCase() : path.resolve(dirPath);
  const rel = path.relative(normDir, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isSecretConfigPath(filePath: string, repoRoot: string): boolean {
  if (!filePath || /[\0\r\n]/.test(filePath) || /^\\\\[?.]\\/.test(filePath) || hasNtfsAds(filePath)) return true;
  const real = resolveRealPath(filePath);
  if (hasNtfsAds(real)) return true;
  const expected = path.resolve(repoRoot, 'data', 'config.json').replace(/\\/g, '/').toLowerCase();
  for (const candidate of [filePath, real]) {
    const norm = path.resolve(candidate).replace(/\\/g, '/').toLowerCase().replace(/:[^/]*$/, '');
    if (
      norm === expected ||
      /(^|\/)data\/(?:config\.json(?:\.[^/]*)?|[^/]+\.db(?:-(?:wal|shm))?)$/.test(norm) ||
      /(^|\/)\.env(?:\.|$)/.test(norm)
    ) {
      return true;
    }
  }
  return false;
}

function isSafeBlobPath(targetPath: string, repoRoot: string): boolean {
  if (!targetPath || hasNtfsAds(targetPath) || isSecretConfigPath(targetPath, repoRoot)) return false;
  const real = resolveRealPath(targetPath);
  if (hasNtfsAds(real) || isSecretConfigPath(real, repoRoot)) return false;
  const normRaw = path.resolve(targetPath).replace(/\\/g, '/').toLowerCase();
  const normReal = path.resolve(real).replace(/\\/g, '/').toLowerCase();
  const blobRe = /(^|\/)data\/blobs\/[a-f0-9]{64}$/;
  return blobRe.test(normRaw) && blobRe.test(normReal);
}

function isProtectedNonBlobPath(targetPath: string, repoRoot: string): boolean {
  if (isSecretConfigPath(targetPath, repoRoot)) return true;
  if (isSafeBlobPath(targetPath, repoRoot)) return false;
  const real = resolveRealPath(targetPath);
  for (const dir of [path.join(repoRoot, 'core'), path.join(repoRoot, 'shell-rust'), path.join(repoRoot, 'data')]) {
    const realDir = resolveRealPath(dir);
    if (isInsideDir(targetPath, dir) || isInsideDir(real, realDir)) return true;
  }
  return false;
}

function parseDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.+)$/s.exec(dataUrl.trim());
  return m ? { mimeType: m[1], data: m[2] } : null;
}

function inferImageMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function sniffImageMime(buf: Buffer, filePath: string, name?: string): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return inferImageMime(path.extname(filePath) ? filePath : (name || filePath));
}

export function buildAnthropicUserBlocks(
  userText: string,
  attachments: BrainAttachment[] | undefined,
  repoRoot: string,
): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = [];
  if (attachments?.length) {
    for (const att of attachments) {
      if (att.kind === 'image') {
        const parsed = att.dataUrl ? parseDataUrl(att.dataUrl) : null;
        if (parsed) {
          const media_type = att.mimeType?.startsWith('image/') ? att.mimeType : parsed.mimeType;
          blocks.push({ type: 'image', source: { type: 'base64', media_type, data: parsed.data } });
        } else if (att.path) {
          const safePath = normalizeAttachmentPath(att.path, repoRoot);
          if (!safePath || isProtectedNonBlobPath(safePath, repoRoot)) continue;
          try {
            if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
              const buf = fs.readFileSync(safePath);
              const declared = att.mimeType?.split(';')[0]?.trim().toLowerCase();
              const media_type = declared && declared.startsWith('image/') ? declared : sniffImageMime(buf, safePath, att.name);
              blocks.push({
                type: 'image',
                source: { type: 'base64', media_type, data: buf.toString('base64') },
              });
            }
          } catch {
            // ignore unreadable attachment
          }
        }
        continue;
      }

      if (att.path) {
        const safePath = normalizeAttachmentPath(att.path, repoRoot);
        if (!safePath || isSecretConfigPath(safePath, repoRoot) || !fs.existsSync(safePath)) continue;
        try {
          const stat = fs.statSync(safePath);
          if (!stat.isFile()) continue;
          if (stat.size <= 64 * 1024) {
            const content = fs.readFileSync(safePath, 'utf8');
            blocks.push({ type: 'text', text: `[附件文件: ${att.name} (${safePath})]\n${content}` });
          } else {
            blocks.push({ type: 'text', text: `[附件文件: ${att.name} | 路径: ${safePath} | 大小: ${stat.size} 字节]` });
          }
        } catch {
          // ignore unreadable attachment
        }
      } else if (att.dataUrl) {
        const parsed = parseDataUrl(att.dataUrl);
        if (parsed) {
          const snippet = Buffer.from(parsed.data, 'base64').toString('utf8').slice(0, 32_000);
          blocks.push({ type: 'text', text: `[附件文件: ${att.name}]\n${snippet}` });
        }
      }
    }
  }
  blocks.push({ type: 'text', text: userText });
  return blocks;
}

function normalizeJsonSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  if (Array.isArray(schema)) return schema.map(normalizeJsonSchema);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'type' && typeof v === 'string') {
      out[k] = v.toLowerCase();
    } else if (k === 'properties' && v && typeof v === 'object') {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = normalizeJsonSchema(pv);
      }
      out[k] = props;
    } else if (k === 'items' || k === 'additionalProperties') {
      out[k] = typeof v === 'object' && v !== null ? normalizeJsonSchema(v) : v;
    } else if ((k === 'anyOf' || k === 'oneOf' || k === 'allOf') && Array.isArray(v)) {
      out[k] = v.map(normalizeJsonSchema);
    } else {
      out[k] = v;
    }
  }
  if (!out.type) out.type = 'object';
  return out;
}

function toAnthropicTools(defs: any[] | undefined, readOnly: boolean): any[] | undefined {
  if (!defs?.length) return undefined;
  const raw: any[] = [];
  for (const d of defs) {
    if (!d) continue;
    if (Array.isArray(d.functionDeclarations)) {
      raw.push(...d.functionDeclarations);
    } else if (d.type === 'function' && d.function) {
      raw.push(d.function);
    } else {
      raw.push(d);
    }
  }
  const filtered = readOnly
    ? raw.filter((fn) => typeof fn?.name === 'string' && READ_ONLY_TOOL_NAMES.has(fn.name))
    : raw;
  if (!filtered.length) return undefined;
  return filtered.map((fn) => ({
    name: fn.name,
    description: fn.description ?? '',
    input_schema: normalizeJsonSchema(fn.input_schema ?? fn.parameters),
  }));
}

async function* readSseJson(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];

  const flush = (): any | null => {
    if (!dataLines.length) return null;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return null;
    return JSON.parse(raw);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line === '') {
          const parsed = flush();
          if (parsed) yield parsed;
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
        idx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    for (const rawLine of buffer.split(/\r?\n/)) {
      if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart());
    }
    const tail = flush();
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function hasToolUse(msg: AnthropicMessage): boolean {
  return msg.content.some((b) => b.type === 'tool_use');
}

function hasToolResult(msg: AnthropicMessage): boolean {
  return msg.content.some((b) => b.type === 'tool_result');
}

function rollbackIncompleteAnthropicTurn(history: AnthropicMessage[], startLen: number): void {
  const floor = Math.max(0, startLen);
  while (history.length > floor) {
    const last = history[history.length - 1];
    if (last.role === 'assistant' && last.content.length > 0 && !hasToolUse(last)) break;
    history.pop();
  }
}

function trimAnthropicHistory(history: AnthropicMessage[], maxEntries = MAX_HISTORY_ENTRIES): void {
  if (history.length > maxEntries) {
    history.splice(0, history.length - maxEntries);
  }
  while (history.length > 0 && (history[0].role !== 'user' || hasToolResult(history[0]))) {
    history.shift();
  }
}

function appendSteerText(history: AnthropicMessage[], text: string): void {
  const last = history[history.length - 1];
  if (last && last.role === 'user' && !hasToolResult(last)) {
    last.content.push({ type: 'text', text });
  } else {
    history.push({ role: 'user', content: [{ type: 'text', text }] });
  }
}

function resolveAnthropicModel(inputModel: string | undefined, cfg: ReturnType<BrainContext['getConfig']>): string {
  if (inputModel?.trim()) return inputModel.trim();
  if (cfg.anthropicModel?.trim()) return cfg.anthropicModel.trim();
  const fallbackCfg = cfg.model?.trim();
  if (fallbackCfg && /^claude-/i.test(fallbackCfg) && !/^claude-(?:opus|sonnet)-5-5-/i.test(fallbackCfg)) {
    return fallbackCfg;
  }
  return DEFAULT_MODEL;
}

export function createAnthropicBrain(ctx: BrainContext): BrainAdapter {
  const histories = new Map<string, AnthropicMessage[]>();
  const activeControllers = new Map<string, AbortController>();
  const pendingSteers = new Map<string, string>();

  function getHistory(sessionId: string): AnthropicMessage[] {
    let hist = histories.get(sessionId);
    if (!hist) {
      hist = [];
      histories.set(sessionId, hist);
    }
    return hist;
  }

  return {
    id: 'anthropic',
    label: 'Anthropic Claude',

    async isAvailable() {
      const cfg = ctx.getConfig();
      const key = cfg.anthropicApiKey?.trim();
      if (!key) return { ok: false, reason: '未配置 Anthropic API Key' };
      const baseUrl = normalizeAnthropicBaseUrl(cfg.anthropicBaseUrl);
      return { ok: true, detail: baseUrl === DEFAULT_BASE_URL ? 'Anthropic Messages API' : baseUrl };
    },

    async listModels() {
      const custom = ctx.getConfig().anthropicModel?.trim();
      const list = ANTHROPIC_MODELS.map((m) => ({ ...m }));
      if (custom && !list.some((m) => m.id === custom)) {
        list.unshift({
          id: custom,
          label: custom,
          brain: 'anthropic',
          familyId: custom,
          baseLabel: custom,
          providerLabel: 'Anthropic Claude',
        });
      }
      return list;
    },

    async *prompt(input: BrainPromptInput): AsyncIterable<BrainEvent> {
      const cfg = ctx.getConfig();
      const apiKey = cfg.anthropicApiKey?.trim();
      if (!apiKey) {
        yield { type: 'error', message: '未配置 Anthropic API Key，请先在右上角模型面板填写' };
        return;
      }

      if (input.signal.aborted) {
        yield { type: 'done', fullText: '' };
        return;
      }

      const baseUrl = normalizeAnthropicBaseUrl(cfg.anthropicBaseUrl);
      const model = resolveAnthropicModel(input.model, cfg);
      const history = getHistory(input.sessionId);
      const tools = toAnthropicTools(ctx.tools?.definitions(), Boolean(input.readOnly));
      const startLen = history.length;

      history.push({
        role: 'user',
        content: buildAnthropicUserBlocks(input.userText, input.attachments, ctx.repoRoot),
      });

      let fullText = '';
      let thoughtText = '';
      let fallbackInputText = `${input.systemContext}\n${input.userText}`;
      const usageAcc = new UsageAccumulator();
      let turnFinalized = false;
      let currentAbort = new AbortController();
      const onOuterAbort = () => currentAbort.abort();
      input.signal.addEventListener('abort', onOuterAbort, { once: true });
      activeControllers.set(input.sessionId, currentAbort);

      try {
        for (let round = 0; round < MAX_REACT_TURNS; round++) {
          const payload: Record<string, unknown> = {
            model,
            max_tokens: MAX_TOKENS,
            stream: true,
            messages: history,
          };
          if (input.systemContext.trim()) payload.system = input.systemContext.trim();
          if (tools) payload.tools = tools;

          let res: Response;
          try {
            res = await fetch(`${baseUrl}/v1/messages`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-api-key': apiKey,
                'anthropic-version': ANTHROPIC_VERSION,
              },
              body: JSON.stringify(payload),
              signal: currentAbort.signal,
            });
          } catch (err) {
            const steerText = pendingSteers.get(input.sessionId);
            if (steerText && !input.signal.aborted) {
              pendingSteers.delete(input.sessionId);
              currentAbort = new AbortController();
              activeControllers.set(input.sessionId, currentAbort);
              appendSteerText(history, steerText);
              continue;
            }
            if (currentAbort.signal.aborted || input.signal.aborted) {
              rollbackIncompleteAnthropicTurn(history, startLen);
              turnFinalized = true;
              yield { type: 'done', fullText };
              return;
            }
            rollbackIncompleteAnthropicTurn(history, startLen);
            turnFinalized = true;
            yield { type: 'error', message: `Anthropic 请求失败: ${err instanceof Error ? err.message : String(err)}` };
            return;
          }

          if (!res.ok) {
            const errBody = await res.text();
            let detail = errBody.slice(0, 300);
            if (errBody.trimStart().startsWith('{')) {
              try {
                const parsed = JSON.parse(errBody);
                if (parsed?.error?.message) detail = parsed.error.message;
              } catch {
                detail = errBody.slice(0, 300);
              }
            }
            rollbackIncompleteAnthropicTurn(history, startLen);
            turnFinalized = true;
            yield { type: 'error', message: `Anthropic API 错误 (${res.status}): ${detail || res.statusText}` };
            return;
          }

          interface PendingBlock {
            type: 'text' | 'thinking' | 'tool_use';
            text?: string;
            thinking?: string;
            signature?: string;
            id?: string;
            name?: string;
            inputJson?: string;
            input?: Record<string, unknown>;
          }
          const blocksByIdx = new Map<number, PendingBlock>();
          let streamErr: string | null = null;
          let roundInputTokens = 0;
          let roundOutputTokens = 0;
          let roundCachedTokens = 0;
          let roundHasUsage = false;

          try {
            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            if (res.body && !contentType.includes('application/json')) {
              for await (const ev of readSseJson(res.body)) {
                if (ev?.type === 'error') {
                  streamErr = String(ev?.error?.message ?? 'Anthropic 流错误');
                  break;
                }
                if (ev?.type === 'message_start') {
                  const u = ev?.message?.usage;
                  if (u && typeof u === 'object') {
                    roundHasUsage = true;
                    roundInputTokens = Number(u.input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0);
                    roundCachedTokens = Number(u.cache_read_input_tokens ?? 0);
                    if (typeof u.output_tokens === 'number') roundOutputTokens = u.output_tokens;
                  }
                } else if (ev?.type === 'message_delta') {
                  const u = ev?.usage;
                  if (u && typeof u === 'object') {
                    roundHasUsage = true;
                    if (typeof u.output_tokens === 'number') roundOutputTokens = u.output_tokens;
                    if (typeof u.input_tokens === 'number' && u.input_tokens > 0) roundInputTokens = u.input_tokens;
                  }
                } else if (ev?.type === 'content_block_start') {
                  const idx = typeof ev.index === 'number' ? ev.index : blocksByIdx.size;
                  const cb = ev.content_block;
                  if (cb?.type === 'thinking') {
                    blocksByIdx.set(idx, {
                      type: 'thinking',
                      thinking: typeof cb.thinking === 'string' ? cb.thinking : '',
                      signature: typeof cb.signature === 'string' ? cb.signature : '',
                    });
                    if (typeof cb.thinking === 'string' && cb.thinking) {
                      thoughtText += cb.thinking;
                      yield { type: 'thought', text: cb.thinking };
                    }
                  } else if (cb?.type === 'text') {
                    blocksByIdx.set(idx, { type: 'text', text: typeof cb.text === 'string' ? cb.text : '' });
                    if (typeof cb.text === 'string' && cb.text) {
                      fullText += cb.text;
                      yield { type: 'delta', text: cb.text };
                    }
                  } else if (cb?.type === 'tool_use') {
                    blocksByIdx.set(idx, {
                      type: 'tool_use',
                      id: String(cb.id || `toolu_${round}_${idx}`),
                      name: String(cb.name || ''),
                      inputJson: '',
                      input: cb.input && typeof cb.input === 'object' ? cb.input : {},
                    });
                  }
                } else if (ev?.type === 'content_block_delta') {
                  const idx = typeof ev.index === 'number' ? ev.index : 0;
                  const block = blocksByIdx.get(idx);
                  const d = ev.delta;
                  if (!d) continue;
                  if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
                    if (block) block.thinking = (block.thinking ?? '') + d.thinking;
                    thoughtText += d.thinking;
                    yield { type: 'thought', text: d.thinking };
                  } else if (d.type === 'signature_delta' && typeof d.signature === 'string') {
                    if (block) block.signature = (block.signature ?? '') + d.signature;
                  } else if (d.type === 'text_delta' && typeof d.text === 'string') {
                    if (block) block.text = (block.text ?? '') + d.text;
                    fullText += d.text;
                    yield { type: 'delta', text: d.text };
                  } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
                    if (block) block.inputJson = (block.inputJson ?? '') + d.partial_json;
                  }
                }
              }
            } else {
              const single = await res.json();
              const u = single?.usage;
              if (u && typeof u === 'object') {
                roundHasUsage = true;
                roundInputTokens = Number(u.input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0);
                roundOutputTokens = Number(u.output_tokens ?? 0);
                roundCachedTokens = Number(u.cache_read_input_tokens ?? 0);
              }
              const rawBlocks = Array.isArray(single?.content) ? single.content : [];
              rawBlocks.forEach((cb: any, idx: number) => {
                if (cb?.type === 'thinking' && typeof cb.thinking === 'string') {
                  blocksByIdx.set(idx, { type: 'thinking', thinking: cb.thinking, signature: cb.signature });
                } else if (cb?.type === 'text' && typeof cb.text === 'string') {
                  blocksByIdx.set(idx, { type: 'text', text: cb.text });
                } else if (cb?.type === 'tool_use') {
                  blocksByIdx.set(idx, {
                    type: 'tool_use',
                    id: String(cb.id || `toolu_${round}_${idx}`),
                    name: String(cb.name || ''),
                    input: cb.input && typeof cb.input === 'object' ? cb.input : {},
                  });
                }
              });
              for (const b of blocksByIdx.values()) {
                if (b.type === 'thinking' && b.thinking) {
                  thoughtText += b.thinking;
                  yield { type: 'thought', text: b.thinking };
                }
                if (b.type === 'text' && b.text) {
                  fullText += b.text;
                  yield { type: 'delta', text: b.text };
                }
              }
            }
          } catch (err) {
            const steerText = pendingSteers.get(input.sessionId);
            if (steerText && !input.signal.aborted) {
              pendingSteers.delete(input.sessionId);
              const partialTextBlocks: AnthropicBlock[] = [...blocksByIdx.values()]
                .filter((b) => b.type === 'text' && b.text)
                .map((b) => ({ type: 'text', text: b.text! }));
              if (partialTextBlocks.length) history.push({ role: 'assistant', content: partialTextBlocks });
              currentAbort = new AbortController();
              activeControllers.set(input.sessionId, currentAbort);
              appendSteerText(history, steerText);
              if (fullText && !fullText.endsWith('\n')) {
                fullText += '\n\n';
                yield { type: 'delta', text: '\n\n' };
              }
              continue;
            }
            if (currentAbort.signal.aborted || input.signal.aborted) {
              const partialTextBlocks: AnthropicBlock[] = [...blocksByIdx.values()]
                .filter((b) => b.type === 'text' && b.text)
                .map((b) => ({ type: 'text', text: b.text! }));
              if (partialTextBlocks.length) history.push({ role: 'assistant', content: partialTextBlocks });
              else rollbackIncompleteAnthropicTurn(history, startLen);
              turnFinalized = true;
              yield { type: 'done', fullText };
              return;
            }
            rollbackIncompleteAnthropicTurn(history, startLen);
            turnFinalized = true;
            yield { type: 'error', message: `Anthropic 流解析失败: ${err instanceof Error ? err.message : String(err)}` };
            return;
          }

          if (streamErr) {
            rollbackIncompleteAnthropicTurn(history, startLen);
            turnFinalized = true;
            yield { type: 'error', message: `Anthropic 流错误: ${streamErr}` };
            return;
          }

          if (roundHasUsage) {
            usageAcc.addExact({
              inputTokens: roundInputTokens,
              outputTokens: roundOutputTokens,
              totalTokens: roundInputTokens + roundOutputTokens,
              cachedTokens: roundCachedTokens,
            });
          }

          const assistantBlocks: AnthropicBlock[] = [];
          const toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
          for (const [, b] of [...blocksByIdx.entries()].sort((a, b) => a[0] - b[0])) {
            if (b.type === 'thinking' && b.thinking) {
              assistantBlocks.push({
                type: 'thinking',
                thinking: b.thinking,
                ...(b.signature ? { signature: b.signature } : {}),
              });
            } else if (b.type === 'text' && b.text) {
              assistantBlocks.push({ type: 'text', text: b.text });
            } else if (b.type === 'tool_use' && b.name) {
              let parsedInput: Record<string, unknown> = b.input ?? {};
              if (b.inputJson?.trim()) {
                try {
                  const obj = JSON.parse(b.inputJson);
                  if (obj && typeof obj === 'object') parsedInput = obj;
                } catch {
                  parsedInput = b.input ?? {};
                }
              }
              const tu = { id: b.id || `toolu_${round}_${toolUses.length}`, name: b.name, input: parsedInput };
              toolUses.push(tu);
              assistantBlocks.push({ type: 'tool_use', ...tu });
            }
          }

          if (assistantBlocks.length) {
            history.push({ role: 'assistant', content: assistantBlocks });
          }

          if (toolUses.length > 0 && ctx.tools) {
            const resultBlocks: AnthropicBlock[] = [];
            for (const tu of toolUses) {
              if (currentAbort.signal.aborted || input.signal.aborted) break;
              yield { type: 'tool_start', name: tu.name, input: tu.input };
              let result: { ok: boolean; output: string };
              try {
                if (input.readOnly && !READ_ONLY_TOOL_NAMES.has(tu.name)) {
                  result = { ok: false, output: `只读模式已锁定，禁止调用写入或命令工具：${tu.name}` };
                } else {
                  result = await ctx.tools.execute(tu.name, tu.input);
                }
              } catch (err) {
                result = { ok: false, output: err instanceof Error ? err.message : String(err) };
              }
              yield {
                type: 'tool_end',
                name: tu.name,
                ok: result.ok,
                summary: result.output.slice(0, 160),
              };
              resultBlocks.push({
                type: 'tool_result',
                tool_use_id: tu.id,
                content: result.output,
                ...(result.ok ? {} : { is_error: true }),
              });
            }

            if (currentAbort.signal.aborted || input.signal.aborted) {
              const steerText = pendingSteers.get(input.sessionId);
              if (steerText && !input.signal.aborted) {
                pendingSteers.delete(input.sessionId);
                currentAbort = new AbortController();
                activeControllers.set(input.sessionId, currentAbort);
                rollbackIncompleteAnthropicTurn(history, startLen);
                appendSteerText(history, steerText);
                continue;
              }
              rollbackIncompleteAnthropicTurn(history, startLen);
              turnFinalized = true;
              yield { type: 'done', fullText };
              return;
            }
            history.push({ role: 'user', content: resultBlocks });
            continue;
          }

          const steerText = pendingSteers.get(input.sessionId);
          if (steerText && !input.signal.aborted) {
            pendingSteers.delete(input.sessionId);
            currentAbort = new AbortController();
            activeControllers.set(input.sessionId, currentAbort);
            appendSteerText(history, steerText);
            continue;
          }
          break;
        }

        const tail = history[history.length - 1];
        if (tail && (tail.role !== 'assistant' || hasToolUse(tail))) {
          rollbackIncompleteAnthropicTurn(history, startLen);
        }
        trimAnthropicHistory(history);
        turnFinalized = true;
        yield { type: 'done', fullText, usage: usageAcc.finalize(fallbackInputText, `${fullText}\n${thoughtText}`) };
      } finally {
        if (!turnFinalized) {
          rollbackIncompleteAnthropicTurn(history, startLen);
          trimAnthropicHistory(history);
        }
        input.signal.removeEventListener('abort', onOuterAbort);
        if (activeControllers.get(input.sessionId) === currentAbort) {
          activeControllers.delete(input.sessionId);
        }
        pendingSteers.delete(input.sessionId);
      }
    },

    async steer(sessionId: string, text: string): Promise<boolean> {
      const ctrl = activeControllers.get(sessionId);
      if (!ctrl) return false;
      pendingSteers.set(sessionId, text);
      ctrl.abort();
      return true;
    },

    async cancel(sessionId: string): Promise<void> {
      pendingSteers.delete(sessionId);
      activeControllers.get(sessionId)?.abort();
    },

    async dispose(): Promise<void> {
      for (const [, ctrl] of activeControllers) ctrl.abort();
      activeControllers.clear();
      pendingSteers.clear();
      histories.clear();
    },
  };
}
