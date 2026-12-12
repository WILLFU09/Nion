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

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

const DEFAULT_MODEL = 'gemini-2.5-flash';
const MAX_REACT_TURNS = 8;
const MAX_HISTORY_ENTRIES = 40;

const GEMINI_MODELS: BrainModelInfo[] = [
  {
    id: 'gemini-2.5-pro',
    label: 'Gemini 2.5 Pro',
    brain: 'gemini',
    familyId: 'gemini-2.5-pro',
    baseLabel: 'Gemini 2.5 Pro',
    providerLabel: 'Google Gemini',
  },
  {
    id: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash',
    brain: 'gemini',
    familyId: 'gemini-2.5-flash',
    baseLabel: 'Gemini 2.5 Flash',
    providerLabel: 'Google Gemini',
  },
  {
    id: 'gemini-2.5-flash-lite',
    label: 'Gemini 2.5 Flash Lite',
    brain: 'gemini',
    familyId: 'gemini-2.5-flash-lite',
    baseLabel: 'Gemini 2.5 Flash Lite',
    providerLabel: 'Google Gemini',
  },
];

const GEMINI_THINKING_BUDGET: Record<EffortLevel, number> = {
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
};

function parseDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.+)$/s.exec(dataUrl.trim());
  return m ? { mimeType: m[1], data: m[2] } : null;
}

function inferMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.avif') return 'image/avif';
  if (ext === '.pdf') return 'application/pdf';
  return 'image/png';
}

function sniffImageMime(buf: Buffer, filePath: string, name?: string): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) {
    return 'image/gif';
  }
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
  return inferMime(path.extname(filePath) ? filePath : (name || filePath));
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

export function buildAttachmentParts(attachments: BrainAttachment[] | undefined, repoRoot: string): GeminiPart[] {
  if (!attachments?.length) return [];
  const parts: GeminiPart[] = [];
  for (const att of attachments) {
    if (att.kind === 'image') {
      const parsed = att.dataUrl ? parseDataUrl(att.dataUrl) : null;
      if (parsed) {
        parts.push({ inlineData: { mimeType: att.mimeType || parsed.mimeType, data: parsed.data } });
      } else if (att.path) {
        const safePath = normalizeAttachmentPath(att.path, repoRoot);
        if (!safePath || isProtectedNonBlobPath(safePath, repoRoot)) continue;
        try {
          if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
            const buf = fs.readFileSync(safePath);
            const declared = att.mimeType?.split(';')[0]?.trim().toLowerCase();
            const mimeType = declared && declared.startsWith('image/')
              ? declared
              : sniffImageMime(buf, safePath, att.name);
            parts.push({
              inlineData: {
                mimeType,
                data: buf.toString('base64'),
              },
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
          parts.push({ text: `[附件文件: ${att.name} (${safePath})]\n${content}` });
        } else {
          parts.push({ text: `[附件文件: ${att.name} | 路径: ${safePath} | 大小: ${stat.size} 字节]` });
        }
      } catch {
        // ignore unreadable attachment
      }
    } else if (att.dataUrl) {
      const parsed = parseDataUrl(att.dataUrl);
      if (parsed) {
        if (parsed.mimeType.startsWith('text/') || parsed.mimeType.includes('json') || parsed.mimeType.includes('xml')) {
          const text = Buffer.from(parsed.data, 'base64').toString('utf8').slice(0, 32_000);
          parts.push({ text: `[附件文件: ${att.name}]\n${text}` });
        } else {
          parts.push({ inlineData: { mimeType: att.mimeType || parsed.mimeType, data: parsed.data } });
        }
      }
    }
  }
  return parts;
}

const READ_ONLY_TOOL_NAMES = new Set(['read_file', 'list_files']);

function normalizeTools(defs: any[] | undefined, readOnly = false): any[] | undefined {
  if (!defs?.length) return undefined;
  const declarations: any[] = [];
  for (const d of defs) {
    if (!d) continue;
    if (Array.isArray(d.functionDeclarations)) {
      for (const fn of d.functionDeclarations) {
        if (fn && typeof fn === 'object') declarations.push(fn);
      }
    } else if (d.type === 'function' && d.function) {
      declarations.push(d.function);
    } else {
      declarations.push(d);
    }
  }
  const filtered = readOnly
    ? declarations.filter((fn) => typeof fn?.name === 'string' && READ_ONLY_TOOL_NAMES.has(fn.name))
    : declarations;
  return filtered.length ? [{ functionDeclarations: filtered }] : undefined;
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

function hasFunctionCall(entry: GeminiContent): boolean {
  return entry.parts.some((p) => Boolean(p.functionCall));
}

function hasFunctionResponse(entry: GeminiContent): boolean {
  return entry.parts.some((p) => Boolean(p.functionResponse));
}

export function rollbackIncompleteTurn(history: GeminiContent[], startLen: number): void {
  const floor = Math.max(0, startLen);
  while (history.length > floor) {
    const last = history[history.length - 1];
    if (last.role === 'model' && last.parts.length > 0 && !hasFunctionCall(last)) break;
    history.pop();
  }
}

export function trimGeminiHistory(history: GeminiContent[], maxEntries = MAX_HISTORY_ENTRIES): void {
  const cap = Math.max(0, Math.floor(maxEntries));
  if (cap === 0) {
    history.length = 0;
    return;
  }

  // 清除任何空节点、孤立 functionResponse 以及未配对的悬空 functionCall，严格维护协议不变量
  const sanitized: GeminiContent[] = [];
  for (const entry of history) {
    if (!entry.parts || entry.parts.length === 0) continue;
    const prev = sanitized[sanitized.length - 1];
    if (entry.role === 'user' && hasFunctionResponse(entry)) {
      if (!prev || prev.role !== 'model' || !hasFunctionCall(prev)) continue;
      sanitized.push(entry);
      continue;
    }
    if (prev && prev.role === 'model' && hasFunctionCall(prev)) {
      sanitized.pop();
    }
    sanitized.push(entry);
  }

  // 移除尾部悬空未应答的 functionCall（否则下一轮 user 文本会触发 400）
  while (sanitized.length > 0) {
    const tail = sanitized[sanitized.length - 1];
    if (tail.role === 'model' && hasFunctionCall(tail)) {
      sanitized.pop();
      continue;
    }
    break;
  }

  if (sanitized.length > cap) {
    sanitized.splice(0, sanitized.length - cap);
  }

  while (
    sanitized.length > 0 &&
    (sanitized[0].role !== 'user' || hasFunctionResponse(sanitized[0]))
  ) {
    sanitized.shift();
  }

  history.splice(0, history.length, ...sanitized);
}

function appendUserText(history: GeminiContent[], text: string): void {
  const last = history[history.length - 1];
  if (last && last.role === 'user' && !last.parts.some((p) => Boolean(p.functionResponse))) {
    last.parts.push({ text });
  } else {
    history.push({ role: 'user', parts: [{ text }] });
  }
}

export function createGeminiBrain(ctx: BrainContext): BrainAdapter {
  const histories = new Map<string, GeminiContent[]>();
  const activeControllers = new Map<string, AbortController>();
  const pendingSteers = new Map<string, string>();

  function getHistory(sessionId: string): GeminiContent[] {
    let hist = histories.get(sessionId);
    if (!hist) {
      hist = [];
      histories.set(sessionId, hist);
    }
    return hist;
  }

  return {
    id: 'gemini',
    label: 'Gemini API',

    async isAvailable() {
      const key = ctx.getConfig().geminiApiKey?.trim();
      if (!key) return { ok: false, reason: '未配置 Gemini API Key' };
      return { ok: true, detail: 'Gemini REST API' };
    },

    async listModels() {
      return GEMINI_MODELS.map((m) => ({ ...m }));
    },

    async *prompt(input: BrainPromptInput): AsyncIterable<BrainEvent> {
      const apiKey = ctx.getConfig().geminiApiKey?.trim();
      if (!apiKey) {
        yield { type: 'error', message: '未配置 Gemini API Key，请先在右上角模型面板填写' };
        return;
      }

      if (input.signal.aborted) {
        yield { type: 'done', fullText: '' };
        return;
      }

      const rawModel = (input.model || ctx.getConfig().model || DEFAULT_MODEL).trim();
      const isAgyOnly = /^claude-|^gemini-4-|^gemini-pro-orchestrator/i.test(rawModel);
      const model = rawModel.startsWith('gemini-') && !isAgyOnly ? rawModel : DEFAULT_MODEL;
      const history = getHistory(input.sessionId);
      const toolDefs = normalizeTools(ctx.tools?.definitions(), Boolean(input.readOnly));
      const startLen = history.length;

      const userParts: GeminiPart[] = [
        ...buildAttachmentParts(input.attachments, ctx.repoRoot),
        { text: input.userText },
      ];
      history.push({ role: 'user', parts: userParts });

      let fullText = '';
      let thoughtText = '';
      let fallbackInputText = `${input.systemContext}\n${input.userText}`;
      const usageAcc = new UsageAccumulator();
      let thinkingConfigAllowed = Boolean(input.effort && /^gemini-2\.5-(?:pro|flash)(?!-lite)/i.test(model));
      let turnFinalized = false;
      let currentAbort = new AbortController();
      const onOuterAbort = () => currentAbort.abort();
      input.signal.addEventListener('abort', onOuterAbort, { once: true });
      activeControllers.set(input.sessionId, currentAbort);

      try {
        for (let round = 0; round < MAX_REACT_TURNS; round++) {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
          const buildPayload = (withThinking: boolean): Record<string, unknown> => {
            const p: Record<string, unknown> = { contents: history };
            if (input.systemContext.trim()) {
              p.systemInstruction = { parts: [{ text: input.systemContext.trim() }] };
            }
            if (toolDefs) p.tools = toolDefs;
            if (withThinking && input.effort) {
              p.generationConfig = {
                thinkingConfig: { thinkingBudget: GEMINI_THINKING_BUDGET[input.effort] },
              };
            }
            return p;
          };

          const postOnce = (withThinking: boolean) =>
            fetch(url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey,
              },
              body: JSON.stringify(buildPayload(withThinking)),
              signal: currentAbort.signal,
            });

          let res: Response;
          try {
            res = await postOnce(thinkingConfigAllowed);
            if (!res.ok && res.status === 400 && thinkingConfigAllowed) {
              const probeErr = await res.text();
              if (/thinking/i.test(probeErr)) {
                thinkingConfigAllowed = false;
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
              appendUserText(history, steerText);
              continue;
            }
            if (currentAbort.signal.aborted || input.signal.aborted) {
              rollbackIncompleteTurn(history, startLen);
              yield { type: 'done', fullText };
              return;
            }
            rollbackIncompleteTurn(history, startLen);
            yield { type: 'error', message: `Gemini 请求失败: ${err instanceof Error ? err.message : String(err)}` };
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
            rollbackIncompleteTurn(history, startLen);
            yield { type: 'error', message: `Gemini API 错误 (${res.status}): ${detail || res.statusText}` };
            return;
          }

          const modelParts: GeminiPart[] = [];
          const functionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
          let roundUsageMeta: any = null;

          try {
            if (res.body) {
              for await (const chunk of readSseJson(res.body)) {
                if (chunk?.usageMetadata) roundUsageMeta = chunk.usageMetadata;
                const parts: GeminiPart[] = chunk?.candidates?.[0]?.content?.parts ?? [];
                for (const part of parts) {
                  modelParts.push(part);
                  if (part.thought && typeof part.text === 'string') {
                    thoughtText += part.text;
                    yield { type: 'thought', text: part.text };
                  } else if (typeof part.text === 'string' && part.text.length > 0) {
                    fullText += part.text;
                    yield { type: 'delta', text: part.text };
                  }
                  if (part.functionCall?.name) {
                    functionCalls.push({
                      name: part.functionCall.name,
                      args: part.functionCall.args ?? {},
                    });
                  }
                }
              }
            } else {
              const single = await res.json();
              if (single?.usageMetadata) roundUsageMeta = single.usageMetadata;
              const parts: GeminiPart[] = single?.candidates?.[0]?.content?.parts ?? [];
              for (const part of parts) {
                modelParts.push(part);
                if (part.thought && typeof part.text === 'string') {
                  thoughtText += part.text;
                  yield { type: 'thought', text: part.text };
                } else if (typeof part.text === 'string' && part.text.length > 0) {
                  fullText += part.text;
                  yield { type: 'delta', text: part.text };
                }
                if (part.functionCall?.name) {
                  functionCalls.push({
                    name: part.functionCall.name,
                    args: part.functionCall.args ?? {},
                  });
                }
              }
            }
          } catch (err) {
            const steerText = pendingSteers.get(input.sessionId);
            if (steerText && !input.signal.aborted) {
              pendingSteers.delete(input.sessionId);
              if (modelParts.length && !modelParts.some((p) => Boolean(p.functionCall))) {
                history.push({ role: 'model', parts: modelParts });
              }
              currentAbort = new AbortController();
              activeControllers.set(input.sessionId, currentAbort);
              appendUserText(history, steerText);
              if (fullText && !fullText.endsWith('\n')) {
                fullText += '\n\n';
                yield { type: 'delta', text: '\n\n' };
              }
              continue;
            }
            if (currentAbort.signal.aborted || input.signal.aborted) {
              if (modelParts.length && !modelParts.some((p) => Boolean(p.functionCall))) {
                history.push({ role: 'model', parts: modelParts });
              } else {
                rollbackIncompleteTurn(history, startLen);
              }
              yield { type: 'done', fullText };
              return;
            }
            rollbackIncompleteTurn(history, startLen);
            yield { type: 'error', message: `Gemini 流解析失败: ${err instanceof Error ? err.message : String(err)}` };
            return;
          }

          if (roundUsageMeta) {
            const promptCount = Number(roundUsageMeta.promptTokenCount ?? 0);
            const candCount = Number(roundUsageMeta.candidatesTokenCount ?? 0);
            const thoughtsCount = Number(roundUsageMeta.thoughtsTokenCount ?? 0);
            const totalCount = Number(roundUsageMeta.totalTokenCount ?? (promptCount + candCount + thoughtsCount));
            const cachedCount = Number(roundUsageMeta.cachedContentTokenCount ?? 0);
            usageAcc.addExact({
              inputTokens: promptCount,
              outputTokens: candCount + thoughtsCount,
              totalTokens: totalCount,
              cachedTokens: cachedCount,
            });
          }

          if (modelParts.length) history.push({ role: 'model', parts: modelParts });

          if (functionCalls.length > 0 && ctx.tools) {
            const responseParts: GeminiPart[] = [];
            for (const fc of functionCalls) {
              if (currentAbort.signal.aborted || input.signal.aborted) break;
              yield { type: 'tool_start', name: fc.name, input: fc.args };
              let result: { ok: boolean; output: string };
              try {
                if (input.readOnly && !READ_ONLY_TOOL_NAMES.has(fc.name)) {
                  result = { ok: false, output: `只读模式已锁定，禁止调用写入或命令工具：${fc.name}` };
                } else {
                  result = await ctx.tools.execute(fc.name, fc.args);
                }
              } catch (err) {
                result = { ok: false, output: err instanceof Error ? err.message : String(err) };
              }
              yield {
                type: 'tool_end',
                name: fc.name,
                ok: result.ok,
                summary: result.output.slice(0, 160),
              };
              responseParts.push({
                functionResponse: {
                  name: fc.name,
                  response: { ok: result.ok, output: result.output },
                },
              });
            }
            if (currentAbort.signal.aborted || input.signal.aborted) {
              const steerText = pendingSteers.get(input.sessionId);
              if (steerText && !input.signal.aborted) {
                pendingSteers.delete(input.sessionId);
                currentAbort = new AbortController();
                activeControllers.set(input.sessionId, currentAbort);
                // Remove dangling model(functionCall) that lacks a complete functionResponse before appending steer user text.
                rollbackIncompleteTurn(history, startLen);
                appendUserText(history, steerText);
                continue;
              }
              rollbackIncompleteTurn(history, startLen);
              turnFinalized = true;
              yield { type: 'done', fullText };
              return;
            }
            history.push({ role: 'user', parts: responseParts });
            continue;
          }

          const steerText = pendingSteers.get(input.sessionId);
          if (steerText && !input.signal.aborted) {
            pendingSteers.delete(input.sessionId);
            currentAbort = new AbortController();
            activeControllers.set(input.sessionId, currentAbort);
            appendUserText(history, steerText);
            continue;
          }
          break;
        }

        // If loop hit MAX_REACT_TURNS right after pushing user(functionResponse), roll back to keep role alternation valid.
        const tail = history[history.length - 1];
        if (tail && (tail.role === 'user' || hasFunctionCall(tail))) {
          rollbackIncompleteTurn(history, startLen);
        }
        trimGeminiHistory(history);
        turnFinalized = true;
        yield { type: 'done', fullText, usage: usageAcc.finalize(fallbackInputText, `${fullText}\n${thoughtText}`) };
      } finally {
        if (!turnFinalized) {
          rollbackIncompleteTurn(history, startLen);
          trimGeminiHistory(history);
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
