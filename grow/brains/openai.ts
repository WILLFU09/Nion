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
  EffortLevel,
} from './types.ts';

interface OpenAIContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OpenAIContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4.1';
const MAX_REACT_TURNS = 8;
const MAX_HISTORY_ENTRIES = 40;
const READ_ONLY_TOOL_NAMES = new Set(['read_file', 'list_files']);

const PRESET_MODELS: BrainModelInfo[] = [
  { id: 'gpt-4.1', label: 'GPT-4.1', brain: 'openai', familyId: 'gpt-4.1', baseLabel: 'GPT-4.1', providerLabel: 'OpenAI' },
  { id: 'o4-mini', label: 'o4-mini', brain: 'openai', familyId: 'o4-mini', baseLabel: 'o4-mini', providerLabel: 'OpenAI' },
  { id: 'gpt-4o', label: 'GPT-4o', brain: 'openai', familyId: 'gpt-4o', baseLabel: 'GPT-4o', providerLabel: 'OpenAI' },
  { id: 'deepseek-chat', label: 'DeepSeek Chat', brain: 'openai', familyId: 'deepseek-chat', baseLabel: 'DeepSeek Chat', providerLabel: 'DeepSeek' },
  { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', brain: 'openai', familyId: 'deepseek-reasoner', baseLabel: 'DeepSeek Reasoner', providerLabel: 'DeepSeek' },
];

function inferOpenAIProviderLabel(id: string, baseUrl: string): string {
  if (/deepseek/i.test(id) || /deepseek\.com/i.test(baseUrl)) return 'DeepSeek';
  if (/claude/i.test(id)) return 'Anthropic Claude';
  if (/gemini/i.test(id)) return 'Google Gemini';
  if (/qwen/i.test(id)) return 'Qwen';
  if (/llama/i.test(id)) return 'Meta Llama';
  if (isLocalBaseUrl(baseUrl)) return '本地 Ollama';
  if (/openrouter\.ai/i.test(baseUrl)) return 'OpenRouter';
  if (/siliconflow/i.test(baseUrl)) return '硅基流动';
  return 'OpenAI';
}

function makeOpenAIModelInfo(id: string, label: string, baseUrl: string): BrainModelInfo {
  const cleanLabel = label.trim() || id;
  return {
    id,
    label: cleanLabel,
    brain: 'openai',
    familyId: id,
    baseLabel: cleanLabel,
    providerLabel: inferOpenAIProviderLabel(id, baseUrl),
  };
}

function mapOpenAIReasoningEffort(effort?: EffortLevel): 'low' | 'medium' | 'high' | undefined {
  if (!effort) return undefined;
  return effort === 'xhigh' ? 'high' : effort;
}

export function normalizeOpenAIBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_BASE_URL;
  return trimmed.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '') || DEFAULT_BASE_URL;
}

export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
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
  if (ext === '.avif') return 'image/avif';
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
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  return inferImageMime(path.extname(filePath) ? filePath : (name || filePath));
}

export function buildOpenAIUserContent(
  userText: string,
  attachments: BrainAttachment[] | undefined,
  repoRoot: string,
): string | OpenAIContentPart[] {
  if (!attachments?.length) return userText;
  const parts: OpenAIContentPart[] = [];
  let hasImage = false;

  for (const att of attachments) {
    if (att.kind === 'image') {
      const parsed = att.dataUrl ? parseDataUrl(att.dataUrl) : null;
      if (parsed) {
        const mime = att.mimeType?.startsWith('image/') ? att.mimeType : parsed.mimeType;
        parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${parsed.data}` } });
        hasImage = true;
      } else if (att.path) {
        const safePath = normalizeAttachmentPath(att.path, repoRoot);
        if (!safePath || isProtectedNonBlobPath(safePath, repoRoot)) continue;
        try {
          if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
            const buf = fs.readFileSync(safePath);
            const declared = att.mimeType?.split(';')[0]?.trim().toLowerCase();
            const mime = declared && declared.startsWith('image/') ? declared : sniffImageMime(buf, safePath, att.name);
            parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${buf.toString('base64')}` } });
            hasImage = true;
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
          parts.push({ type: 'text', text: `[附件文件: ${att.name} (${safePath})]\n${content}` });
        } else {
          parts.push({ type: 'text', text: `[附件文件: ${att.name} | 路径: ${safePath} | 大小: ${stat.size} 字节]` });
        }
      } catch {
        // ignore unreadable attachment
      }
    } else if (att.dataUrl) {
      const parsed = parseDataUrl(att.dataUrl);
      if (parsed) {
        const snippet = Buffer.from(parsed.data, 'base64').toString('utf8').slice(0, 32_000);
        parts.push({ type: 'text', text: `[附件文件: ${att.name}]\n${snippet}` });
      }
    }
  }

  parts.push({ type: 'text', text: userText });
  if (!hasImage) return parts.map((p) => p.text ?? '').filter(Boolean).join('\n\n');
  return parts;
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
  return out;
}

function toOpenAITools(defs: any[] | undefined, readOnly: boolean): any[] | undefined {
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
    type: 'function',
    function: {
      name: fn.name,
      description: fn.description ?? '',
      parameters: normalizeJsonSchema(fn.parameters),
    },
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

function rollbackIncompleteOpenAITurn(history: OpenAIMessage[], startLen: number): void {
  const floor = Math.max(0, startLen);
  while (history.length > floor) {
    const last = history[history.length - 1];
    if (last.role === 'assistant' && !last.tool_calls?.length && typeof last.content === 'string' && last.content.length > 0) {
      break;
    }
    history.pop();
  }
}

function trimOpenAIHistory(history: OpenAIMessage[], maxEntries = MAX_HISTORY_ENTRIES): void {
  if (history.length > maxEntries) {
    history.splice(0, history.length - maxEntries);
  }
  while (history.length > 0 && history[0].role !== 'user') {
    history.shift();
  }
}

function appendSteerText(history: OpenAIMessage[], text: string): void {
  const last = history[history.length - 1];
  if (last && last.role === 'user') {
    if (typeof last.content === 'string') {
      last.content = `${last.content}\n\n${text}`;
      return;
    }
    if (Array.isArray(last.content)) {
      last.content.push({ type: 'text', text });
      return;
    }
  }
  history.push({ role: 'user', content: text });
}

function resolveOpenAIModel(inputModel: string | undefined, cfg: ReturnType<BrainContext['getConfig']>, baseUrl: string): string {
  if (inputModel?.trim()) return inputModel.trim();
  if (cfg.openaiModel?.trim()) return cfg.openaiModel.trim();
  const fallbackCfg = cfg.model?.trim();
  if (fallbackCfg && !/^(?:gemini-4-|gemini-pro-orchestrator|claude-(?:opus|sonnet)-5-5-)/i.test(fallbackCfg)) {
    return fallbackCfg;
  }
  if (/deepseek\.com/i.test(baseUrl)) return 'deepseek-chat';
  return DEFAULT_MODEL;
}

export function createOpenAIBrain(ctx: BrainContext): BrainAdapter {
  const histories = new Map<string, OpenAIMessage[]>();
  const activeControllers = new Map<string, AbortController>();
  const pendingSteers = new Map<string, string>();

  function getHistory(sessionId: string): OpenAIMessage[] {
    let hist = histories.get(sessionId);
    if (!hist) {
      hist = [];
      histories.set(sessionId, hist);
    }
    return hist;
  }

  async function fetchRemoteModels(baseUrl: string, apiKey: string): Promise<BrainModelInfo[]> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2500);
    try {
      const headers: Record<string, string> = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const res = await fetch(`${baseUrl}/models`, { headers, signal: ac.signal });
      if (!res.ok) return [];
      const data = await res.json();
      const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
      const out: BrainModelInfo[] = [];
      for (const item of rawList) {
        const id = String(item?.id ?? item?.name ?? '').trim();
        if (!id) continue;
        out.push(makeOpenAIModelInfo(id, String(item?.display_name ?? item?.name ?? id), baseUrl));
      }
      return out.slice(0, 60);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    id: 'openai',
    label: 'OpenAI / 通用兼容',

    async isAvailable() {
      const cfg = ctx.getConfig();
      const apiKey = cfg.openaiApiKey?.trim() || '';
      const baseUrl = normalizeOpenAIBaseUrl(cfg.openaiBaseUrl);
      if (apiKey) {
        return { ok: true, detail: baseUrl === DEFAULT_BASE_URL ? 'OpenAI API' : baseUrl };
      }
      if (isLocalBaseUrl(baseUrl)) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 2500);
        try {
          const res = await fetch(`${baseUrl}/models`, { signal: ac.signal });
          if (res.ok) return { ok: true, detail: `本地免 Key 直连 (${baseUrl})` };
          return { ok: false, reason: `本地服务返回 ${res.status} (${baseUrl})` };
        } catch {
          return { ok: false, reason: `本地模型服务未启动 (${baseUrl})` };
        } finally {
          clearTimeout(timer);
        }
      }
      return { ok: false, reason: '未配置 OpenAI 兼容 API Key（或指向本地 Ollama）' };
    },

    async listModels() {
      const cfg = ctx.getConfig();
      const apiKey = cfg.openaiApiKey?.trim() || '';
      const baseUrl = normalizeOpenAIBaseUrl(cfg.openaiBaseUrl);
      const local = isLocalBaseUrl(baseUrl);
      const remote = local || apiKey ? await fetchRemoteModels(baseUrl, apiKey) : [];

      const seen = new Set<string>();
      const merged: BrainModelInfo[] = [];
      const pushUnique = (m: BrainModelInfo) => {
        if (!m.id || seen.has(m.id)) return;
        seen.add(m.id);
        merged.push(m);
      };

      const customModel = cfg.openaiModel?.trim();
      if (customModel) pushUnique(makeOpenAIModelInfo(customModel, customModel, baseUrl));

      if (local) {
        remote.forEach(pushUnique);
      }

      if (/deepseek\.com/i.test(baseUrl)) {
        pushUnique(makeOpenAIModelInfo('deepseek-chat', 'DeepSeek Chat', baseUrl));
        pushUnique(makeOpenAIModelInfo('deepseek-reasoner', 'DeepSeek Reasoner', baseUrl));
      }
      for (const m of PRESET_MODELS) pushUnique({ ...m });
      if (!local) {
        remote.forEach(pushUnique);
      }
      return merged;
    },

    async *prompt(input: BrainPromptInput): AsyncIterable<BrainEvent> {
      const cfg = ctx.getConfig();
      const apiKey = cfg.openaiApiKey?.trim() || '';
      const baseUrl = normalizeOpenAIBaseUrl(cfg.openaiBaseUrl);
      if (!apiKey && !isLocalBaseUrl(baseUrl)) {
        yield { type: 'error', message: '未配置 OpenAI 兼容 API Key，请先在右上角模型面板填写' };
        return;
      }

      if (input.signal.aborted) {
        yield { type: 'done', fullText: '' };
        return;
      }

      const model = resolveOpenAIModel(input.model, cfg, baseUrl);
      const history = getHistory(input.sessionId);
      const tools = toOpenAITools(ctx.tools?.definitions(), Boolean(input.readOnly));
      const startLen = history.length;

      const userContent = buildOpenAIUserContent(input.userText, input.attachments, ctx.repoRoot);
      history.push({ role: 'user', content: userContent });

      let fullText = '';
      let thoughtText = '';
      let fallbackInputText = `${input.systemContext}\n${input.userText}`;
      const usageAcc = new UsageAccumulator();
      let includeStreamUsage = true;
      let turnFinalized = false;
      let currentAbort = new AbortController();
      const onOuterAbort = () => currentAbort.abort();
      input.signal.addEventListener('abort', onOuterAbort, { once: true });
      activeControllers.set(input.sessionId, currentAbort);

      try {
        for (let round = 0; round < MAX_REACT_TURNS; round++) {
          const messages: OpenAIMessage[] = [];
          if (input.systemContext.trim()) {
            messages.push({ role: 'system', content: input.systemContext.trim() });
          }
          messages.push(...history);

          const buildPayload = (withStreamUsage: boolean): Record<string, unknown> => {
            const p: Record<string, unknown> = {
              model,
              messages,
              stream: true,
            };
            if (withStreamUsage) p.stream_options = { include_usage: true };
            if (tools) p.tools = tools;
            const reasoningEffort = mapOpenAIReasoningEffort(input.effort);
            if (reasoningEffort && /^(?:o1|o3|o4|gpt-5)/i.test(model)) {
              p.reasoning_effort = reasoningEffort;
            }
            return p;
          };

          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

          const postOnce = (withStreamUsage: boolean) =>
            fetch(`${baseUrl}/chat/completions`, {
              method: 'POST',
              headers,
              body: JSON.stringify(buildPayload(withStreamUsage)),
              signal: currentAbort.signal,
            });

          let res: Response;
          try {
            res = await postOnce(includeStreamUsage);
            if (!res.ok && (res.status === 400 || res.status === 422) && includeStreamUsage) {
              const probeErr = await res.text();
              if (/stream_options|include_usage|unrecognized|unknown field/i.test(probeErr)) {
                includeStreamUsage = false;
                res = await postOnce(false);
              } else {
                res = new Response(probeErr, { status: res.status, statusText: res.statusText, headers: res.headers });
              }
            }
          } catch (err) {
            const steerText = pendingSteers.get(input.sessionId);
            if (steerText && !input.signal.aborted) {
              pendingSteers.delete(input.sessionId);
              currentAbort = new AbortController();
              activeControllers.set(input.sessionId, currentAbort);
              fallbackInputText += `\n${steerText}`;
              appendSteerText(history, steerText);
              continue;
            }
            if (currentAbort.signal.aborted || input.signal.aborted) {
              rollbackIncompleteOpenAITurn(history, startLen);
              turnFinalized = true;
              yield { type: 'done', fullText };
              return;
            }
            rollbackIncompleteOpenAITurn(history, startLen);
            turnFinalized = true;
            yield { type: 'error', message: `OpenAI 兼容请求失败: ${err instanceof Error ? err.message : String(err)}` };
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
            rollbackIncompleteOpenAITurn(history, startLen);
            turnFinalized = true;
            yield { type: 'error', message: `OpenAI 兼容接口错误 (${res.status}): ${detail || res.statusText}` };
            return;
          }

          let turnText = '';
          const toolCallAcc = new Map<number, OpenAIToolCall>();
          let roundUsage: any = null;

          try {
            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            if (res.body && !contentType.includes('application/json')) {
              for await (const chunk of readSseJson(res.body)) {
                if (chunk?.usage) roundUsage = chunk.usage;
                const delta = chunk?.choices?.[0]?.delta;
                if (!delta) continue;
                const reasoning =
                  typeof delta.reasoning_content === 'string'
                    ? delta.reasoning_content
                    : typeof delta.reasoning === 'string'
                      ? delta.reasoning
                      : '';
                if (reasoning) {
                  thoughtText += reasoning;
                  yield { type: 'thought', text: reasoning };
                }

                if (typeof delta.content === 'string' && delta.content.length > 0) {
                  turnText += delta.content;
                  fullText += delta.content;
                  yield { type: 'delta', text: delta.content };
                }

                if (Array.isArray(delta.tool_calls)) {
                  for (const tc of delta.tool_calls) {
                    const idx = typeof tc.index === 'number' ? tc.index : toolCallAcc.size;
                    let acc = toolCallAcc.get(idx);
                    if (!acc) {
                      acc = {
                        id: tc.id || `call_${round}_${idx}`,
                        type: 'function',
                        function: { name: '', arguments: '' },
                      };
                      toolCallAcc.set(idx, acc);
                    }
                    if (tc.id) acc.id = tc.id;
                    if (tc.function?.name) acc.function.name += tc.function.name;
                    if (typeof tc.function?.arguments === 'string') acc.function.arguments += tc.function.arguments;
                  }
                }
              }
            } else {
              const single = await res.json();
              if (single?.usage) roundUsage = single.usage;
              const msg = single?.choices?.[0]?.message;
              const reasoning =
                typeof msg?.reasoning_content === 'string'
                  ? msg.reasoning_content
                  : typeof msg?.reasoning === 'string'
                    ? msg.reasoning
                    : '';
              if (reasoning) {
                thoughtText += reasoning;
                yield { type: 'thought', text: reasoning };
              }
              if (typeof msg?.content === 'string' && msg.content.length > 0) {
                turnText += msg.content;
                fullText += msg.content;
                yield { type: 'delta', text: msg.content };
              }
              if (Array.isArray(msg?.tool_calls)) {
                msg.tool_calls.forEach((tc: any, idx: number) => {
                  toolCallAcc.set(idx, {
                    id: tc.id || `call_${round}_${idx}`,
                    type: 'function',
                    function: {
                      name: String(tc.function?.name ?? ''),
                      arguments: typeof tc.function?.arguments === 'string'
                        ? tc.function.arguments
                        : JSON.stringify(tc.function?.arguments ?? {}),
                    },
                  });
                });
              }
            }
          } catch (err) {
            const steerText = pendingSteers.get(input.sessionId);
            if (steerText && !input.signal.aborted) {
              pendingSteers.delete(input.sessionId);
              if (turnText && toolCallAcc.size === 0) {
                history.push({ role: 'assistant', content: turnText });
              }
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
              if (turnText && toolCallAcc.size === 0) {
                history.push({ role: 'assistant', content: turnText });
              } else {
                rollbackIncompleteOpenAITurn(history, startLen);
              }
              turnFinalized = true;
              yield { type: 'done', fullText };
              return;
            }
            rollbackIncompleteOpenAITurn(history, startLen);
            turnFinalized = true;
            yield { type: 'error', message: `OpenAI 兼容流解析失败: ${err instanceof Error ? err.message : String(err)}` };
            return;
          }

          if (roundUsage) {
            usageAcc.addExact({
              inputTokens: roundUsage.prompt_tokens ?? roundUsage.input_tokens,
              outputTokens: roundUsage.completion_tokens ?? roundUsage.output_tokens,
              totalTokens: roundUsage.total_tokens,
              cachedTokens: roundUsage.prompt_tokens_details?.cached_tokens ?? roundUsage.prompt_cache_hit_tokens,
            });
          }

          const toolCalls = [...toolCallAcc.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, tc]) => tc)
            .filter((tc) => tc.function.name.trim().length > 0);

          if (turnText || toolCalls.length) {
            history.push({
              role: 'assistant',
              content: turnText || null,
              ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
            });
          }

          if (toolCalls.length > 0 && ctx.tools) {
            for (const tc of toolCalls) {
              if (currentAbort.signal.aborted || input.signal.aborted) break;
              let args: Record<string, unknown> = {};
              if (tc.function.arguments.trim()) {
                try {
                  const parsed = JSON.parse(tc.function.arguments);
                  if (parsed && typeof parsed === 'object') args = parsed;
                } catch {
                  args = {};
                }
              }
              yield { type: 'tool_start', name: tc.function.name, input: args };
              let result: { ok: boolean; output: string };
              try {
                if (input.readOnly && !READ_ONLY_TOOL_NAMES.has(tc.function.name)) {
                  result = { ok: false, output: `只读模式已锁定，禁止调用写入或命令工具：${tc.function.name}` };
                } else {
                  result = await ctx.tools.execute(tc.function.name, args);
                }
              } catch (err) {
                result = { ok: false, output: err instanceof Error ? err.message : String(err) };
              }
              yield {
                type: 'tool_end',
                name: tc.function.name,
                ok: result.ok,
                summary: result.output.slice(0, 160),
              };
              history.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: JSON.stringify({ ok: result.ok, output: result.output }),
              });
            }

            if (currentAbort.signal.aborted || input.signal.aborted) {
              const steerText = pendingSteers.get(input.sessionId);
              if (steerText && !input.signal.aborted) {
                pendingSteers.delete(input.sessionId);
                currentAbort = new AbortController();
                activeControllers.set(input.sessionId, currentAbort);
                rollbackIncompleteOpenAITurn(history, startLen);
                appendSteerText(history, steerText);
                continue;
              }
              rollbackIncompleteOpenAITurn(history, startLen);
              turnFinalized = true;
              yield { type: 'done', fullText };
              return;
            }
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
        if (tail && (tail.role !== 'assistant' || Boolean(tail.tool_calls?.length))) {
          rollbackIncompleteOpenAITurn(history, startLen);
        }
        trimOpenAIHistory(history);
        turnFinalized = true;
        yield { type: 'done', fullText, usage: usageAcc.finalize(fallbackInputText, `${fullText}\n${thoughtText}`) };
      } finally {
        if (!turnFinalized) {
          rollbackIncompleteOpenAITurn(history, startLen);
          trimOpenAIHistory(history);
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
