import { timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { request as requestHttps } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import { pathToFileURL } from 'node:url';
import type { ServerWebSocket } from 'bun';
import type { AgyUsageReport } from '../grow/brains/types';
import {
  createAgentStore,
  isValidAvatarBlobUrl,
  parseAgentCronToJobSchedule,
  type AgentProfile,
  type CreateAgentInput,
  type UpdateAgentInput,
} from './agents';
import {
  applyStagedBackup,
  exportWorkspaceBackup,
  saveEmergencyBackupFile,
  validateAndStageBackup,
} from './backup';
import { createBlobStore, MAX_AVATAR_BYTES, SAFE_AVATAR_IMAGE_MIMES } from './blobs';
import { createBuilder } from './builder';
import { createCodegBridge, type CodegApprovalDecision } from './codeg-bridge';
import { createCollectionStore, type CollectionQuery } from './collections';
import { createLoop, type ChatAttachmentInput, type ChatRequest, type CollaborateRequest } from './loop';
import {
  createMemoryManager,
  type CapsuleScopeType,
  type IndexCanvasArtifactInput,
  type IndexCodegOutcomeInput,
  type MemorySearchItemType,
  type RecordEpisodeInput,
  type UpsertCapsuleInput,
} from './memory';
import { exportModulePackage, importModulePackage, validateModulePackage } from './module-pkg';
import {
  brainIdToBuiltinProviderId,
  BUILTIN_PROVIDER_IDS,
  fingerprintProviderProfile,
  isAcpProviderKind,
  isLocalUrl,
  maskSecretValue,
  MAX_PROVIDER_MODELS,
  MAX_REMOVED_PROVIDER_MODELS,
  normalizeGeminiCompatBaseUrl,
  normalizeOpenAICompatBaseUrl,
  parseProviderModelPatch,
  patchProviderModelEntries,
  providerKindToBrainId,
  sanitizeSecretsText,
  selectProviderModel,
  type ProviderProfile,
  type UpsertProviderInput,
} from './providers';
import { createScheduler, type CreateJobInput, type UpdateJobInput } from './scheduler';
import { createSnapshotManager } from './snapshot';
import { createStore, type BrainId, type EffortLevel } from './store';
import { createTools, isInsideDir } from './tools';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_BLOB_BYTES = 24 * 1024 * 1024;
const MAX_BACKUP_UPLOAD_BYTES = 256 * 1024 * 1024;
const MAX_DIAG_EVENTS = 80;
const AUTO_GC_INITIAL_DELAY_MS = 60_000;
const AUTO_GC_INTERVAL_MS = 12 * 60 * 60 * 1000;
const AUTO_GC_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const USAGE_CACHE_TTL_MS = 45_000;
const AVATAR_UPSTREAM_TIMEOUT_MS = 75_000;
const AVATAR_AGY_TIMEOUT_MS = 120_000;
const AVATAR_JSON_MAX_BYTES = Math.ceil(MAX_AVATAR_BYTES / 3) * 4 + 64 * 1024;

const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.map': 'application/json; charset=utf-8', '.woff2': 'font/woff2',
};

export interface DiagnosticEvent {
  ts: string;
  subsystem: 'builder' | 'memory' | 'scheduler' | 'brain' | 'blob_gc' | 'backup' | 'codeg';
  level: 'info' | 'warn' | 'error';
  message: string;
}

type WsChannelData = { channel: 'core' | 'codeg' };
const VALID_MEMORY_SEARCH_TYPES = new Set<MemorySearchItemType>(['message', 'episode', 'capsule', 'artifact', 'echo']);

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

const NON_PUBLIC_AVATAR_IPS = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) NON_PUBLIC_AVATAR_IPS.addSubnet(network, bits, 'ipv4');
for (const [network, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) NON_PUBLIC_AVATAR_IPS.addSubnet(network, bits, 'ipv6');
const GLOBAL_AVATAR_IPV6 = new BlockList();
GLOBAL_AVATAR_IPV6.addSubnet('2000::', 3, 'ipv6');

async function downloadGeneratedAvatar(rawUrl: string, signal: AbortSignal): Promise<Buffer> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('图像渠道返回的下载地址必须是公开的 HTTPS 地址');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await lookup(host, { all: true });
  signal.throwIfAborted();
  const isPublic = ({ address, family }: { address: string; family: number }) =>
    family === 4
      ? !NON_PUBLIC_AVATAR_IPS.check(address, 'ipv4')
      : family === 6 && GLOBAL_AVATAR_IPV6.check(address, 'ipv6') && !NON_PUBLIC_AVATAR_IPS.check(address, 'ipv6');
  if (!addresses.length || addresses.some((address) => !isPublic(address))) {
    throw new Error('图像渠道返回的下载地址须指向公网，禁止访问内网或回环地址');
  }
  // Connect to the validated address with the original TLS identity. A second DNS lookup could change the destination.
  const address = addresses.find((entry) => entry.family === 4) ?? addresses[0]!;
  return new Promise<Buffer>((resolveBytes, reject) => {
    const request = requestHttps({
      hostname: address.address,
      port: Number(url.port || 443),
      servername: family ? undefined : host,
      path: url.pathname + url.search,
      headers: { host: url.host, accept: 'image/png,image/jpeg,image/webp,image/gif' },
      agent: false,
      rejectUnauthorized: true,
      checkServerIdentity: (_hostname, cert) => checkServerIdentity(host, cert),
      signal,
    }, async (response) => {
      try {
        if (response.statusCode !== 200) throw new Error(`图像下载失败（HTTP ${response.statusCode ?? '未知'}）`);
        if (Number(response.headers['content-length']) > MAX_AVATAR_BYTES) throw new Error('生成头像超过 5MB 上限');
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of response) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          length += bytes.length;
          if (length > MAX_AVATAR_BYTES) throw new Error('生成头像超过 5MB 上限');
          chunks.push(bytes);
        }
        resolveBytes(Buffer.concat(chunks, length));
      } catch (err) {
        response.destroy();
        reject(err);
      }
    });
    request.on('error', reject);
    request.end();
  });
}

function decodeAvatarBase64(raw: string): Buffer {
  if (raw.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4) throw new Error('生成头像超过 5MB 上限');
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length > MAX_AVATAR_BYTES) throw new Error('生成头像超过 5MB 上限');
  if (!bytes.length || bytes.toString('base64').replace(/=+$/, '') !== raw.replace(/={1,2}$/, '')) {
    throw new Error('图像渠道返回了无效的 Base64 图片');
  }
  return bytes;
}

function generatedAvatarFormat(bytes: Buffer): { mimeType: string; extension: string } {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return { mimeType: 'image/png', extension: 'png' };
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return { mimeType: 'image/jpeg', extension: 'jpg' };
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  const gifSignature = bytes.toString('latin1', 0, 6);
  if (gifSignature === 'GIF87a' || gifSignature === 'GIF89a') {
    return { mimeType: 'image/gif', extension: 'gif' };
  }
  throw new Error('图像渠道未返回有效的 PNG、JPEG、WebP 或 GIF 图片');
}

async function readBoundedAvatarJson(response: Response): Promise<GeneratedAvatarResponse> {
  const reader = response.body?.getReader();
  const maxBytes = response.ok ? AVATAR_JSON_MAX_BYTES : 16 * 1024;
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('图像渠道返回的数据超过大小上限');
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > maxBytes) throw new Error('图像渠道返回的数据超过大小上限');
        chunks.push(value);
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      reader.releaseLock();
    }
  }
  const text = Buffer.concat(chunks, length).toString('utf8');
  let payload: GeneratedAvatarResponse;
  try {
    payload = JSON.parse(text) ?? {};
  } catch {
    if (response.ok) throw new Error('图像渠道未返回有效的 JSON 响应');
    throw new Error(`图像渠道返回 HTTP ${response.status}：${text || response.statusText}`);
  }
  if (!response.ok || payload.error) {
    const detail = typeof payload.error === 'string' ? payload.error : payload.error?.message;
    throw new Error(`图像渠道返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`);
  }
  return payload;
}

interface GeneratedAvatarResponse {
  error?: string | { message?: string };
  data?: { b64_json?: string; url?: string }[];
  predictions?: { bytesBase64Encoded?: string }[];
  steps?: { type: string; content?: { type: string; data?: string }[] }[];
}

function pickEnabledImageModel(provider: ProviderProfile, pattern: RegExp, fallback: string): string {
  const hit = (provider.models ?? []).find(
    (m) => m.enabled !== false && pattern.test(m.id),
  );
  return hit?.id?.trim() || fallback;
}

async function requestAgentAvatar(
  provider: ProviderProfile,
  prompt: string,
  signal: AbortSignal,
  agyModPath?: string,
  preferredImageModel?: string,
) {
  if (provider.kind === 'acp_antigravity') {
    if (!agyModPath || !existsSync(agyModPath)) {
      throw new Error('未找到 Antigravity 驱动模块，无法调用免 Key Gemini 生图');
    }
    const mod = (await import(pathToFileURL(agyModPath).href)) as {
      generateAgyImage?: (opts: {
        prompt: string;
        overridePath?: string;
        signal?: AbortSignal;
        timeoutMs?: number;
        maxBytes?: number;
      }) => Promise<{ bytes: Buffer; conversationId: string; filePath: string }>;
    };
    if (typeof mod.generateAgyImage !== 'function') {
      throw new Error('Antigravity 驱动尚未启用 Nano Banana 生图能力');
    }
    const result = await mod.generateAgyImage({
      prompt,
      overridePath: provider.binaryPath,
      signal,
      timeoutMs: AVATAR_AGY_TIMEOUT_MS,
      maxBytes: MAX_AVATAR_BYTES,
    });
    return { bytes: result.bytes, ...generatedAvatarFormat(result.bytes) };
  }

  const isOpenAI = provider.kind === 'openai_compat';
  const api = new URL(isOpenAI
    ? normalizeOpenAICompatBaseUrl(provider.baseUrl)
    : normalizeGeminiCompatBaseUrl(provider.baseUrl));
  if ((api.protocol !== 'https:' && !(api.protocol === 'http:' && isLocalUrl(api.href))) ||
      api.username || api.password || api.search || api.hash) {
    throw new Error('图像渠道的 API 地址必须使用 HTTPS 或本机 HTTP，地址中不能包含凭据或参数');
  }
  const base = api.href.replace(/\/+$/, '');
  const officialGemini = !isOpenAI && api.hostname === 'generativelanguage.googleapis.com';
  const endpoint = isOpenAI ? '/images/generations' : officialGemini
    ? '/v1/interactions' : '/v1beta/models/imagen-3.0-generate-002:predict';
  const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json' });
  if (provider.apiKey) headers.set(isOpenAI ? 'authorization' : 'x-goog-api-key', isOpenAI ? `Bearer ${provider.apiKey}` : provider.apiKey);
  if (officialGemini) headers.set('api-revision', '2026-05-20');
  const openAIImageModel =
    (preferredImageModel && /(?:gpt-image|dall-e|imagen|flux|image)/i.test(preferredImageModel) ? preferredImageModel : '') ||
    pickEnabledImageModel(provider, /(?:gpt-image|dall-e|imagen|flux|image)/i, 'gpt-image-1');
  const geminiImageModel =
    (preferredImageModel && /(?:nano-banana|-image\b)/i.test(preferredImageModel) ? preferredImageModel : '') ||
    pickEnabledImageModel(provider, /(?:nano-banana|-image\b)/i, 'gemini-nano-banana-2.1');
  const body = isOpenAI
    ? { model: openAIImageModel, prompt, size: '1024x1024', ...(api.hostname !== 'api.openai.com' ? { response_format: 'b64_json' } : {}) }
    : officialGemini
      ? { model: geminiImageModel, input: prompt, response_format: { type: 'image', aspect_ratio: '1:1', image_size: '1K', mime_type: 'image/png' } }
      : { instances: [{ prompt }], parameters: { sampleCount: 1, aspectRatio: '1:1' } };
  const payload = await readBoundedAvatarJson(await fetch(base + endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal,
  }));
  const openAIImage = isOpenAI ? payload.data?.[0] : undefined;
  const nativeGeminiImage = officialGemini ? payload.steps
    ?.filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content ?? [])
    .find((part) => part.type === 'image' && typeof part.data === 'string') : undefined;
  const encoded = openAIImage?.b64_json ?? nativeGeminiImage?.data ?? payload.predictions?.[0]?.bytesBase64Encoded;
  const bytes = typeof encoded === 'string' && encoded
    ? decodeAvatarBase64(encoded)
    : typeof openAIImage?.url === 'string' && openAIImage.url
      ? await downloadGeneratedAvatar(openAIImage.url, signal)
      : null;
  if (!bytes) throw new Error('图像渠道未返回头像图片');
  return { bytes, ...generatedAvatarFormat(bytes) };
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** 将 ISO 时间戳或英文/中文相对重置文本归一化为简明中文倒计时（如 "4天 6小时" / "2小时 14分"） */
export function formatResetCountdown(raw: string | null | undefined, nowMs = Date.now()): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 128) return null;
  if (s === '即将重置' || /^(?:\d{1,9}(?:\.\d+)?\s*(?:天|小时|分钟|分|秒)\s*)+$/.test(s)) return s;

  const relMatch = /^(?:in\s+)?(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:ins?|inutes?)?)?\s*(?:(\d+)\s*s(?:ecs?)?)?$/i.exec(s);
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3] || relMatch[4])) {
    const d = Number(relMatch[1] || 0);
    const h = Number(relMatch[2] || 0);
    const m = Number(relMatch[3] || 0);
    if (![d, h, m, Number(relMatch[4] || 0)].every(Number.isSafeInteger)) return null;
    if (d > 0) return h > 0 ? `${d}天 ${h}小时` : `${d}天`;
    if (h > 0) return m > 0 ? `${h}小时 ${m}分` : `${h}小时`;
    if (m > 0) return `${m}分钟`;
    return '即将重置';
  }

  const parsed = /^\d+$/.test(s) ? NaN : Date.parse(s);
  if (Number.isFinite(parsed) && Number.isFinite(nowMs)) {
    const diffMs = parsed - nowMs;
    if (!Number.isFinite(diffMs)) return null;
    if (diffMs <= 60_000) return '即将重置';
    const totalMin = Math.round(diffMs / 60_000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days > 0) return hours > 0 ? `${days}天 ${hours}小时` : `${days}天`;
    if (hours > 0) return mins > 0 ? `${hours}小时 ${mins}分` : `${hours}小时`;
    return `${Math.max(1, mins)}分钟`;
  }
  return null;
}

function safeDecode(seg: string): string {
  try { return decodeURIComponent(seg); } catch { throw new Error('无效的 URL 编码参数'); }
}

function safeTokenEqual(candidate: string | null, expectedBuf: Buffer): boolean {
  if (!candidate) return false;
  const candBuf = Buffer.from(candidate, 'utf8');
  if (candBuf.length !== expectedBuf.length) {
    timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return timingSafeEqual(candBuf, expectedBuf);
}

async function readJsonRaw(req: Request): Promise<unknown> {
  const cl = Number(req.headers.get('content-length') || 0);
  if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) throw new Error('请求体过大');
  const t = await req.text();
  if (t.length > MAX_BODY_BYTES) throw new Error('请求体过大');
  return t.trim() ? JSON.parse(t) : {};
}

async function readJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(req: Request): Promise<T> {
  const val = await readJsonRaw(req);
  if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error('请求体必须为 JSON 对象');
  return val as T;
}

export const FRONTEND_HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; worker-src 'self' blob:; object-src 'none'; base-uri 'self'";

const UNAUTHORIZED_HTML =
  '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>Nion · 未授权访问</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F8F8F6;color:#1C1C1A;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:460px;padding:24px 28px;border:1px solid rgba(28,28,26,.08);border-radius:16px;background:rgba(255,255,255,.9)}p{margin:8px 0 0;font-size:13.5px;color:#5C5C56;line-height:1.6}</style></head><body><main><h3 style="margin:0">访问未授权</h3><p>请通过 Nion 桌面端打开，或使用启动日志中携带有效访问令牌的本机地址。</p></main></body></html>';

function readCookie(req: Request, name: string): string | null {
  const raw = req.headers.get('cookie');
  if (!raw) return null;
  for (const seg of raw.split(';')) {
    const idx = seg.indexOf('=');
    if (idx < 0) continue;
    if (seg.slice(0, idx).trim() === name) {
      const val = seg.slice(idx + 1).trim();
      try { return decodeURIComponent(val); } catch { return val; }
    }
  }
  return null;
}

function isAllowedHost(req: Request, expectedPort: number): boolean {
  const host = req.headers.get('host');
  if (!host) return true;
  const low = host.trim().toLowerCase();
  return (
    low === `127.0.0.1:${expectedPort}` ||
    low === `localhost:${expectedPort}` ||
    low === `[::1]:${expectedPort}` ||
    low === '127.0.0.1' ||
    low === 'localhost' ||
    low === '[::1]'
  );
}

function dbTotalSizeBytes(dbPath: string): number {
  let total = 0;
  for (const fp of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (existsSync(fp)) total += statSync(fp).size;
    } catch { /* ignore */ }
  }
  return total;
}

function countGrownModules(growDir: string): number {
  const modDir = join(growDir, 'ui', 'src', 'modules');
  if (!existsSync(modDir)) return 0;
  let count = 0;
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && /\.(tsx?|jsx?)$/i.test(ent.name) && ent.name.toLowerCase() !== 'registry.ts') {
        count += 1;
      }
    }
  };
  try { walk(modDir); } catch { /* ignore */ }
  return count;
}

const fallbackHtml = (token: string, err: string | null) =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta http-equiv="refresh" content="2"/><meta name="dabaike-token" content="${escapeHtml(token)}"/><title>Nion · 准备中</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F8F8F6;color:#1C1C1A;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:520px;padding:28px;border:1px solid rgba(28,28,26,.08);border-radius:16px;background:rgba(255,255,255,.85)}pre{white-space:pre-wrap;font-size:12px;color:#787872;max-height:240px;overflow:auto}</style></head><body><main><h3 style="margin:0 0 8px">Nion</h3><pre>${err ? `画布构建遇到问题：${escapeHtml(err)}` : '正在首次构建瓷白画布，请稍候…'}</pre></main></body></html>`;

export interface CoreServerOptions {
  port?: number;
  token?: string;
  workspaceDir?: string;
  codegEngineBinPath?: string;
  skipBootBuild?: boolean;
  skipWarmup?: boolean;
  skipScheduler?: boolean;
}

export function startCoreServer(opts: CoreServerOptions = {}) {
  const port = opts.port ?? (Number(process.env.BAIJING_PORT || process.env.DABAIKE_PORT) || 17890);
  const token = (opts.token ?? process.env.BAIJING_TOKEN ?? process.env.DABAIKE_TOKEN)?.trim() || (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '');
  const tokenBuf = Buffer.from(token, 'utf8');

  const sockets = new Set<ServerWebSocket<WsChannelData>>();
  const codegSockets = new Set<ServerWebSocket<WsChannelData>>();
  const recentEvents: DiagnosticEvent[] = [];
  let lastHeartbeatMs = 0;
  let isBootstrapping = false;
  let stopped = false;
  let rollbackChain: Promise<void> = Promise.resolve();
  let activeRollbacks = 0;
  let gcInitialTimer: ReturnType<typeof setTimeout> | null = null;
  let gcIntervalTimer: ReturnType<typeof setInterval> | null = null;
  let usageCache: { ts: number; key: string; report: AgyUsageReport } | null = null;
  let usageInFlight: { key: string; promise: Promise<AgyUsageReport> } | null = null;

  const recordEvent = (subsystem: DiagnosticEvent['subsystem'], level: DiagnosticEvent['level'], message: string) => {
    recentEvents.push({ ts: new Date().toISOString(), subsystem, level, message });
    if (recentEvents.length > MAX_DIAG_EVENTS) {
      recentEvents.splice(0, recentEvents.length - MAX_DIAG_EVENTS);
    }
  };

  const broadcast = (ev: Record<string, unknown>) => {
    if (ev.type === 'job:circuit_broken') {
      recordEvent('scheduler', 'error', `定时任务「${String(ev.title ?? ev.jobId ?? '')}」连续失败已熔断：${String(ev.error ?? '')}`);
    } else if (ev.type === 'job:notify') {
      recordEvent('scheduler', 'info', `定时任务「${String(ev.title ?? '')}」已执行`);
    }
    const s = JSON.stringify(ev);
    for (const ws of sockets) {
      if (ws.readyState !== 1) { sockets.delete(ws); continue; }
      try { ws.send(s); } catch { sockets.delete(ws); }
    }
  };

  let store = createStore(opts.workspaceDir);
  let memory = createMemoryManager(store, {
    onDistillEvent: (level, message) => recordEvent('memory', level, message),
  });
  let snapshots = createSnapshotManager(store.paths);
  let collections = createCollectionStore(store.paths);
  let blobs = createBlobStore(store.paths, { maxBytes: MAX_BLOB_BYTES });
  let agents = createAgentStore(store.paths);
  const agentAvatarRevs = new Map<string, number>();
  const bumpAgentAvatarRev = (id: string): number => {
    const next = (agentAvatarRevs.get(id) ?? 0) + 1;
    agentAvatarRevs.set(id, next);
    return next;
  };
  const tools = createTools(store.paths, () => blobs, () => memory);

  const makeCodegBridge = () => createCodegBridge({
    store,
    workspaceRoot: store.paths.workspaceDir,
    ...(opts.codegEngineBinPath ? { engineBinPath: opts.codegEngineBinPath } : {}),
    onApprovalRequired: (ticket) => {
      recordEvent('codeg', 'warn', `待审批 Codeg 操作：${ticket.cmd}（${ticket.riskLevel}）`);
      broadcast({ type: 'codeg:approval_required', ticket });
    },
    onStatusChange: (status) => {
      broadcast({ type: 'codeg:status', status });
    },
    onBridgeEvent: (evt) => {
      broadcast({ type: evt.type, payload: evt.payload });
    },
    onDiagnostic: (level, message) => recordEvent('codeg', level, message),
  });
  let codegBridge = makeCodegBridge();

  let loop!: ReturnType<typeof createLoop>;
  const builder = createBuilder(store.paths, {
    isInternalBusy: () => activeRollbacks > 0 || loop.isEditing(),
    onStatus: (p) => broadcast({ type: 'build:status', ...p }),
    onSwap: (p) => broadcast({ type: 'ui:swap', ...p }),
    onExternalStable: () => broadcast({ type: 'snapshot:created', snapshot: snapshots.create({ title: '外部编辑稳定快照', source: 'external' }) }),
    onBrainsChanged: () => { void loop.reloadBrainsIfChanged(); },
    onEvent: (level, message) => recordEvent('builder', level, message),
  });

  const makeScheduler = () => createScheduler(store.paths, {
    collections,
    isChatBusy: () => activeRollbacks > 0 || loop.isEditing(),
    runBrainPrompt: ({ job, signal }) => loop.runScheduledBrain({
      jobId: job.id,
      prompt: job.prompt || job.title,
      agentId: job.agentId ?? undefined,
      signal,
    }),
    broadcast,
  });

  const makeLoop = () => createLoop({
    store, memory, snapshots, builder, tools, collections, blobs, agents, broadcast,
    onEvent: (subsystem, level, message) => recordEvent(subsystem, level, message),
  });

  loop = makeLoop();
  let scheduler = makeScheduler();

  const isAuth = (req: Request, url: URL) =>
    safeTokenEqual(req.headers.get('x-dabaike-token'), tokenBuf) ||
    safeTokenEqual(req.headers.get('x-baijing-token'), tokenBuf) ||
    safeTokenEqual(url.searchParams.get('token'), tokenBuf);

  const sanitizeAllSecrets = (msg: string) =>
    sanitizeSecretsText(codegBridge.sanitizeSecrets(msg), store.getAllSecrets());

  function assertValidAgentAvatarBlob(avatarBlobUrl?: string): void {
    if (avatarBlobUrl === undefined || avatarBlobUrl === '') return;
    if (!isValidAvatarBlobUrl(avatarBlobUrl)) throw new Error('Bot 头像地址必须为本地附件地址 /api/blobs/<64 位哈希>');
    const meta = blobs.getMeta(avatarBlobUrl.slice('/api/blobs/'.length));
    if (!meta) throw new Error('找不到此 Bot 头像附件，请重新上传');
    if (!SAFE_AVATAR_IMAGE_MIMES.has(meta.mimeType)) throw new Error('Bot 头像仅支持 PNG、JPEG、WebP、GIF 或 AVIF 图片');
    if (meta.size > MAX_AVATAR_BYTES) throw new Error('Bot 头像文件不能超过 5MB');
  }

  function enrichAgent(agent: AgentProfile) {
    const memoryCount = memory.listCapsules({ scopeKey: agent.memoryScopeKey }).length;
    const scheduleJobStatus = agent.schedule.jobId ? scheduler.get(agent.schedule.jobId)?.status ?? null : null;
    const cfg = store.readConfig();
    const providers = store.listProviders();
    const activeProviderId = cfg.activeProviderId || brainIdToBuiltinProviderId(cfg.brain);
    const primaryId = agent.providerId || activeProviderId;
    const canUse = (id: string | undefined, model: string | undefined) => {
      const provider = providers.find((entry) => entry.id === id);
      return Boolean(provider &&
        (isAcpProviderKind(provider.kind) || provider.apiKey?.trim() ||
          (provider.kind === 'openai_compat' && isLocalUrl(provider.baseUrl))) &&
        selectProviderModel(provider, model, cfg.effort, agent.effort));
    };
    const bindingStatus = canUse(primaryId, agent.model || (primaryId === activeProviderId ? cfg.model : undefined))
      ? 'ready'
      : canUse(agent.fallbackProviderId, agent.fallbackModel) ? 'fallback' : 'unavailable';
    return { ...agent, memoryCount, scheduleJobStatus, bindingStatus };
  }

  function linkedAgentJob(agentId: string, jobId?: string) {
    const job = jobId ? scheduler.get(jobId) : null;
    return job && (!job.agentId || job.agentId === agentId) ? job : null;
  }

  function syncAgentSchedule(agent: AgentProfile, previousJobId?: string): AgentProfile {
    const job = linkedAgentJob(agent.id, agent.schedule.jobId);
    const detached = previousJobId !== agent.schedule.jobId ? linkedAgentJob(agent.id, previousJobId) : null;
    if (!agent.capabilities.scheduledCheck || !agent.schedule.enabled) {
      if (job && job.status !== 'paused') scheduler.pauseJob(job.id);
      if (detached) scheduler.pauseJob(detached.id);
      return !job && agent.schedule.jobId
        ? agents.update(agent.id, { schedule: { jobId: '' } })!
        : agent;
    }

    const { schedule, label, normalizedCron } = parseAgentCronToJobSchedule(agent.schedule.cron);
    const prompt = agent.schedule.prompt?.trim() ||
      `你是「${agent.name}」，请按你的定位（${agent.tagline || agent.role}）执行一次只读定时巡检并输出简洁中文简报。`;
    const definition = {
      title: `${agent.name} · 定时巡检`,
      actionKind: 'brain_prompt' as const,
      prompt,
      schedule,
      agentId: agent.id,
    };
    if (job) {
      const updated = scheduler.updateJob(job.id, { ...definition, targetCollection: null });
      if (updated?.status !== 'active') scheduler.approveJob(job.id);
      return agent;
    }

    const created = scheduler.createJob(definition);
    let updated: AgentProfile;
    try {
      const saved = agents.update(agent.id, { schedule: { jobId: created.id, label, cron: normalizedCron } });
      if (!saved) throw new Error('Bot 已删除，无法关联定时巡检');
      updated = saved;
    } catch (err) {
      scheduler.deleteJob(created.id);
      throw err;
    }
    scheduler.approveJob(created.id);
    if (detached) scheduler.deleteJob(detached.id);
    return updated;
  }

  async function isAgyImageReady(provider: ProviderProfile): Promise<boolean> {
    if (!provider.enabled || provider.kind !== 'acp_antigravity') return false;
    const cfg = store.readConfig();
    if (cfg.smartRouting?.agyImageEnabled === false) return false;
    const agyModPath = join(loop.getActiveBrainsDir(), 'antigravity.ts');
    if (!existsSync(agyModPath)) return false;
    try {
      const mod = (await import(pathToFileURL(agyModPath).href)) as {
        detectAgyPath?: (override?: string) => Promise<string | null>;
        generateAgyImage?: unknown;
      };
      if (typeof mod.generateAgyImage !== 'function' || typeof mod.detectAgyPath !== 'function') {
        return false;
      }
      return Boolean(await mod.detectAgyPath(provider.binaryPath));
    } catch {
      return false;
    }
  }

  async function pickAvatarProvider(agent: AgentProfile): Promise<{ provider: ProviderProfile; imageModel?: string } | undefined> {
    const providers = store.listProviders();
    const cfg = store.readConfig();
    const routing = cfg.smartRouting;
    const isHttpEligible = (provider: ProviderProfile) =>
      provider.enabled && (provider.kind === 'openai_compat' || provider.kind === 'gemini_api');
    const isProviderImageReady = async (provider: ProviderProfile | undefined, allowLocalNoKey: boolean): Promise<boolean> => {
      if (!provider || !provider.enabled) return false;
      if (isHttpEligible(provider)) {
        return Boolean(provider.apiKey?.trim() || (allowLocalNoKey && isLocalUrl(provider.baseUrl)));
      }
      if (provider.kind === 'acp_antigravity') {
        return await isAgyImageReady(provider);
      }
      return false;
    };

    // 1) Bot 显式绑定的供应商优先
    const bound = providers.find((provider) => provider.id === agent.providerId);
    if (await isProviderImageReady(bound, true)) {
      const modelHint = routing?.imageProviderId === bound!.id ? routing?.imageModel : undefined;
      return { provider: bound!, imageModel: modelHint };
    }

    // 2) 智能路由指定的首选图像供应商 -> 图像备用供应商
    for (const routedId of [routing?.imageProviderId, routing?.imageFallbackProviderId]) {
      if (!routedId) continue;
      const cand = providers.find((p) => p.id === routedId);
      if (await isProviderImageReady(cand, true)) {
        return {
          provider: cand!,
          imageModel: routedId === routing?.imageProviderId ? routing?.imageModel : undefined,
        };
      }
    }

    // 3) 全局主力供应商次之（例如默认启用并登录的 Antigravity CLI 免 Key Gemini 生图）
    const activeId = cfg.activeProviderId?.trim() || brainIdToBuiltinProviderId(cfg.brain);
    const active = providers.find((provider) => provider.id === activeId);
    if (active && active.id !== bound?.id && (await isProviderImageReady(active, false))) {
      return { provider: active, imageModel: routing?.imageModel };
    }

    // 4) 其次任意已配置 API Key 的 Gemini / OpenAI 兼容图像渠道
    const httpFallback = providers.find((provider) => isHttpEligible(provider) && provider.apiKey?.trim());
    if (httpFallback) return { provider: httpFallback, imageModel: routing?.imageModel };

    // 5) 最后自动回退到本机可用的 Antigravity CLI（免 Key Gemini Nano Banana 生图）
    for (const provider of providers) {
      if (provider.kind === 'acp_antigravity' && (await isAgyImageReady(provider))) {
        return { provider, imageModel: routing?.imageModel };
      }
    }
    return undefined;
  }

  interface LocalScanItem {
    id: string;
    kind: 'cli' | 'local_service' | 'env_key' | 'driver_file';
    label: string;
    detail: string;
    detected: boolean;
    alreadyConnected: boolean;
    providerId?: string;
    envVar?: string;
    filePath?: string;
  }

  async function scanLocalProviderSources(): Promise<{ items: LocalScanItem[]; providersDir: string }> {
    const existing = store.listProviders();
    const byId = new Map(existing.map((p) => [p.id, p]));
    const items: LocalScanItem[] = [];
    const which = (bin: string): string | null => {
      try {
        if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
          return Bun.which(bin) ?? (process.platform === 'win32' ? Bun.which(`${bin}.exe`) : null) ?? null;
        }
      } catch { /* ignore */ }
      return null;
    };

    // 1) 本机 CLI 订阅引擎扫描
    let agyBin = which('agy');
    if (!agyBin) {
      const agyModPath = join(loop.getActiveBrainsDir(), 'antigravity.ts');
      if (existsSync(agyModPath)) {
        try {
          const mod = (await import(pathToFileURL(agyModPath).href)) as { detectAgyPath?: () => Promise<string | null> };
          if (typeof mod.detectAgyPath === 'function') agyBin = await mod.detectAgyPath();
        } catch { /* ignore */ }
      }
    }
    const agyProv = byId.get(BUILTIN_PROVIDER_IDS.antigravity);
    items.push({
      id: 'local:antigravity',
      kind: 'cli',
      label: 'Antigravity CLI (agy.exe)',
      detail: agyBin ? '已检测到本机 CLI · Gemini 4 + Claude 5.5 + Nano Banana 免 Key 生图' : '未在本机检测到 agy.exe',
      detected: Boolean(agyBin),
      alreadyConnected: Boolean(agyBin && agyProv?.enabled),
      providerId: BUILTIN_PROVIDER_IDS.antigravity,
    });

    const cliSpecs: Array<{ key: string; bin: string; label: string; desc: string; providerId: string }> = [
      { key: 'codex', bin: 'codex', label: 'OpenAI Codex CLI (codex)', desc: '已检测到本机 CLI · OpenAI Codex 订阅模型', providerId: BUILTIN_PROVIDER_IDS.codex },
      { key: 'claude_code', bin: 'claude', label: 'Claude Code CLI (claude)', desc: '已检测到本机 CLI · Anthropic Claude Code 订阅', providerId: BUILTIN_PROVIDER_IDS.claude_code },
      { key: 'gemini_cli', bin: 'gemini', label: 'Gemini CLI (gemini)', desc: '已检测到本机 CLI · Google Gemini CLI 订阅', providerId: BUILTIN_PROVIDER_IDS.gemini_cli },
      { key: 'opencode', bin: 'opencode', label: 'OpenCode CLI (opencode)', desc: '已检测到本机 CLI · OpenCode 代理通道', providerId: BUILTIN_PROVIDER_IDS.opencode },
    ];
    for (const spec of cliSpecs) {
      const found = which(spec.bin);
      const prov = byId.get(spec.providerId);
      items.push({
        id: `local:${spec.key}`,
        kind: 'cli',
        label: spec.label,
        detail: found ? spec.desc : `未在本机 PATH 检测到 ${spec.bin}`,
        detected: Boolean(found),
        alreadyConnected: Boolean(found && prov?.enabled),
        providerId: spec.providerId,
      });
    }

    // 2) 本机 Ollama 回环快速探测（严格限定 127.0.0.1，800ms 超时）
    let ollamaModelsCount = 0;
    let ollamaAlive = false;
    try {
      const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(800) });
      if (res.ok) {
        ollamaAlive = true;
        const data = (await res.json().catch(() => null)) as { models?: unknown[] } | null;
        ollamaModelsCount = Array.isArray(data?.models) ? data.models.length : 0;
      }
    } catch { /* offline */ }
    const ollamaProv = byId.get(BUILTIN_PROVIDER_IDS.ollama);
    items.push({
      id: 'local:ollama',
      kind: 'local_service',
      label: '本地 Ollama (127.0.0.1:11434)',
      detail: ollamaAlive ? `运行中 · 发现 ${ollamaModelsCount} 个本地模型` : '未检测到运行中的本地服务',
      detected: ollamaAlive,
      alreadyConnected: Boolean(ollamaAlive && ollamaProv?.enabled),
      providerId: BUILTIN_PROVIDER_IDS.ollama,
    });

    // 3) 标准环境变量密钥存在性检查（严禁返回明文密钥，导入时仅在服务端读取 process.env）
    const envSpecs: Array<{ env: string; label: string; providerId: string }> = [
      { env: 'GEMINI_API_KEY', label: '环境变量 GEMINI_API_KEY', providerId: BUILTIN_PROVIDER_IDS.gemini },
      { env: 'OPENAI_API_KEY', label: '环境变量 OPENAI_API_KEY', providerId: BUILTIN_PROVIDER_IDS.openai },
      { env: 'ANTHROPIC_API_KEY', label: '环境变量 ANTHROPIC_API_KEY', providerId: BUILTIN_PROVIDER_IDS.anthropic },
    ];
    for (const spec of envSpecs) {
      const val = process.env[spec.env]?.trim() || '';
      const prov = byId.get(spec.providerId);
      items.push({
        id: `env:${spec.env}`,
        kind: 'env_key',
        label: spec.label,
        detail: val ? `已检测到系统密钥（${maskSecretValue(val)}），勾选即可免复制导入` : '未在系统环境变量中检测到密钥',
        detected: Boolean(val),
        alreadyConnected: Boolean(val && prov?.enabled && prov?.apiKey?.trim()),
        providerId: spec.providerId,
        envVar: spec.env,
      });
    }

    // 4) 轻量外部供应商驱动目录 grow/providers/*.json
    const providersDir = join(store.paths.growDir, 'providers');
    if (existsSync(providersDir)) {
      try {
        for (const ent of readdirSync(providersDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.json')) continue;
          const abs = join(providersDir, ent.name);
          try {
            const raw = JSON.parse(readFileSync(abs, 'utf8')) as Partial<UpsertProviderInput>;
            const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ent.name.replace(/\.json$/i, '');
            const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
            items.push({
              id: `driver:${ent.name}`,
              kind: 'driver_file',
              label: `扩展驱动：${name}`,
              detail: `${ent.name}${raw.baseUrl ? ` · ${raw.baseUrl}` : ''}`,
              detected: true,
              alreadyConnected: Boolean(byId.get(id)?.enabled),
              providerId: id,
              filePath: ent.name,
            });
          } catch { /* ignore invalid json */ }
        }
      } catch { /* ignore */ }
    }

    return { items, providersDir };
  }

  const configPayload = async (force = false) => {
    const sum = await loop.getBrainsSummary(force);
    return {
      ok: true,
      ...sum,
      config: store.getPublicConfig(),
    };
  };

  async function buildUsagePayload(forceRefresh = false, requestedProvider?: string | null) {
    const cfg = store.readConfig();
    const providers = cfg.providers ?? [];
    const activeProviderId = cfg.activeProviderId || brainIdToBuiltinProviderId(cfg.brain);
    const requestedId = requestedProvider === 'antigravity' || requestedProvider === 'gemini' ||
      requestedProvider === 'openai' || requestedProvider === 'anthropic'
      ? brainIdToBuiltinProviderId(requestedProvider)
      : requestedProvider;
    const provider = providers.find((entry) => entry.id === (requestedId || activeProviderId));
    const model = provider?.id === activeProviderId ? cfg.model || provider.defaultModel || '' : provider?.defaultModel || '';
    const empty = {
      ok: true,
      brain: provider ? providerKindToBrainId(provider.kind) : cfg.brain,
      model,
      ...(provider ? { providerId: provider.id } : {}),
      fiveHourPct: null,
      weeklyPct: null,
      resetsAt: null,
      fiveHourResetsAt: null,
      weeklyResetsAt: null,
      fiveHourResetText: null,
      weeklyResetText: null,
      groups: [],
    };

    if (!provider) return empty;
    if (provider.kind !== 'acp_antigravity' || !provider.enabled) {
      const status = await loop.getPublicProviderStatus(provider, forceRefresh);
      return {
        ...empty,
        available: status.available,
        statusDetail: status.statusDetail,
        ...(status.connectionState ? { connectionState: status.connectionState } : {}),
        ...(status.latencyMs !== undefined ? { latencyMs: status.latencyMs } : {}),
      };
    }

    const agyModPath = join(loop.getActiveBrainsDir(), 'antigravity.ts');
    const agyPath = provider.binaryPath;
    const key = JSON.stringify([provider.id, agyModPath, agyPath]);
    let report: AgyUsageReport;
    if (!forceRefresh && usageCache?.key === key && Date.now() - usageCache.ts < USAGE_CACHE_TTL_MS) {
      report = usageCache.report;
    } else if (usageInFlight?.key === key) {
      report = await usageInFlight.promise;
    } else {
      const promise = (async (): Promise<AgyUsageReport> => {
        try {
          const mod = (await import(pathToFileURL(agyModPath).href)) as {
            queryAgyUsage?: (overridePath?: string) => Promise<AgyUsageReport>;
          };
          if (typeof mod.queryAgyUsage !== 'function') throw new Error('Antigravity 额度查询尚未实现');
          return await mod.queryAgyUsage(agyPath);
        } catch (err) {
          return { ok: false, fetchedAt: new Date().toISOString(), groups: [], error: err instanceof Error ? err.message : String(err) };
        }
      })();
      usageInFlight = { key, promise };
      report = await promise;
      if (usageInFlight?.promise === promise) {
        usageCache = report?.ok ? { ts: Date.now(), key, report } : null;
        usageInFlight = null;
      }
    }

    const pct = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
    const groups = (Array.isArray(report?.groups) ? report.groups : []).flatMap((group) => {
      if (!group || typeof group.name !== 'string') return [];
      const fiveHourResetText = formatResetCountdown(group.fiveHourResetsAt);
      const weeklyResetText = formatResetCountdown(group.weeklyResetsAt);
      return [{
        name: sanitizeAllSecrets(group.name),
        family: group.family === 'gemini' || group.family === 'claude' ? group.family : 'other',
        fiveHourRemainingPct: pct(group.fiveHourRemainingPct),
        weeklyRemainingPct: pct(group.weeklyRemainingPct),
        fiveHourResetsAt: fiveHourResetText ? group.fiveHourResetsAt : null,
        weeklyResetsAt: weeklyResetText ? group.weeklyResetsAt : null,
        fiveHourResetText,
        weeklyResetText,
      }];
    });
    const family = /claude|gpt/i.test(model) ? 'claude' : /gemini/i.test(model) ? 'gemini' : undefined;
    const active = family ? groups.find((group) => group.family === family) : groups[0];
    const error = typeof report?.error === 'string' ? sanitizeAllSecrets(report.error) : undefined;
    return {
      ...empty,
      fiveHourPct: active?.fiveHourRemainingPct ?? null,
      weeklyPct: active?.weeklyRemainingPct ?? null,
      resetsAt: active?.fiveHourResetsAt ?? active?.weeklyResetsAt ?? null,
      fiveHourResetsAt: active?.fiveHourResetsAt ?? null,
      weeklyResetsAt: active?.weeklyResetsAt ?? null,
      fiveHourResetText: active?.fiveHourResetText ?? null,
      weeklyResetText: active?.weeklyResetText ?? null,
      groups,
      ...(typeof report?.fetchedAt === 'string' ? { fetchedAt: sanitizeAllSecrets(report.fetchedAt) } : {}),
      ...(error ? { error } : {}),
    };
  }

  const runSerializedRollback = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = rollbackChain.then(async () => {
      activeRollbacks += 1;
      try {
        await loop.cancel();
        return await fn();
      } finally {
        activeRollbacks -= 1;
      }
    });
    rollbackChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const rollbackSnapshot = async (snapshotId: string) => {
    const rolled = snapshots.rollback(snapshotId);
    await loop.reloadBrainsIfChanged();
    const build = await builder.build('rollback');
    broadcast({ type: 'snapshot:rolled_back', snapshotId, snapshot: rolled.snapshot, durationMs: rolled.durationMs, build });
    return { ...rolled, build };
  };

  async function runAtomicBackupImport(archiveBytes: Uint8Array) {
    // 1. Validate archive, SHA-256 checksums, path whitelist & PRAGMA quick_check BEFORE closing any live DB
    const staged = validateAndStageBackup(archiveBytes, store.paths);

    return runSerializedRollback(async () => {
      // 2. Always keep an emergency backup in data/upgrade-backups/ before replacing live data
      const emergencyPath = saveEmergencyBackupFile({
        paths: store.paths,
        store,
        snapshots,
        collections,
        scheduler,
        blobs,
      }, 'pre-import');

      // 3. Pause background watchers, stop Codeg bridge & safely close all 5 SQLite handles
      await codegBridge.stop();
      builder.stopWatcher();
      scheduler.stop();
      await loop.dispose();
      collections.close();
      blobs.close();
      snapshots.close();
      memory.close();
      store.close();

      let applied = false;
      try {
        applyStagedBackup(staged, store.paths);
        applied = true;
      } finally {
        // 4. Reopen all 5 live stores & rewire loop/scheduler/codegBridge even on unexpected I/O error
        store = createStore(opts.workspaceDir);
        memory = createMemoryManager(store, {
          onDistillEvent: (level, message) => recordEvent('memory', level, message),
        });
        snapshots = createSnapshotManager(store.paths);
        collections = createCollectionStore(store.paths);
        blobs = createBlobStore(store.paths, { maxBytes: MAX_BLOB_BYTES });
        agents = createAgentStore(store.paths);
        agentAvatarRevs.clear();
        codegBridge = makeCodegBridge();
        loop = makeLoop();
        scheduler = makeScheduler();
        if (!stopped) {
          builder.startWatcher();
          if (!opts.skipScheduler) scheduler.start();
        }
      }

      if (applied) {
        await builder.build('external');
        await loop.reloadBrainsIfChanged().catch(() => {});
        const summary = {
          modules: countGrownModules(store.paths.growDir),
          collections: collections.listCollections().length,
          blobs: blobs.stats().totalCount,
          echoItems: memory.readEcho().items.length,
        };
        recordEvent('backup', 'info', `已从备份恢复（模块 ${summary.modules}、集合 ${summary.collections}、附件 ${summary.blobs}、记忆 ${summary.echoItems}；已留存应急备份）`);
        return { ok: true, summary, emergencyBackupPath: emergencyPath };
      }
      throw new Error('备份恢复未能完成');
    });
  }

  async function buildDiagnosticsPayload() {
    const cfg = store.readConfig();
    const brainSum = await loop.getBrainsSummary(false);
    const brainDiag = loop.getBrainDiagnostics();
    const bState = builder.getState();

    const databases = [
      { name: 'memory.db', sizeBytes: dbTotalSizeBytes(store.paths.memoryDbPath), healthy: store.quickCheck() },
      { name: 'snapshots.db', sizeBytes: dbTotalSizeBytes(store.paths.snapshotsDbPath), healthy: snapshots.quickCheck() },
      { name: 'collections.db', sizeBytes: dbTotalSizeBytes(store.paths.collectionsDbPath), healthy: collections.quickCheck() },
      { name: 'jobs.db', sizeBytes: dbTotalSizeBytes(store.paths.jobsDbPath), healthy: scheduler.quickCheck() },
      { name: 'blobs/index.db', sizeBytes: dbTotalSizeBytes(join(store.paths.blobsDir, 'index.db')), healthy: blobs.quickCheck() },
    ];

    const blobStats = blobs.stats();
    const orphanDry = blobs.gc({ dryRun: true, minAgeMs: 60_000 });
    const allJobs = scheduler.list();
    let activeCount = 0;
    let pendingApprovalCount = 0;
    let circuitBrokenCount = 0;
    for (const j of allJobs) {
      if (j.status === 'active') activeCount += 1;
      else if (j.status === 'pending_approval') pendingApprovalCount += 1;
      else if (j.status === 'circuit_broken') circuitBrokenCount += 1;
    }

    return {
      ok: true,
      diagnostics: {
        timestamp: new Date().toISOString(),
        brains: {
          activeBrain: cfg.brain,
          activeModel: cfg.model,
          reloadCount: brainDiag.reloadCount,
          antigravity: {
            ok: Boolean(brainSum.availability.antigravity?.ok),
            reason: brainSum.availability.antigravity?.reason,
            detail: brainSum.availability.antigravity?.detail,
          },
          gemini: {
            ok: Boolean(brainSum.availability.gemini?.ok),
            reason: brainSum.availability.gemini?.reason,
          },
          openai: {
            ok: Boolean(brainSum.availability.openai?.ok),
            reason: brainSum.availability.openai?.reason,
            detail: brainSum.availability.openai?.detail,
          },
          anthropic: {
            ok: Boolean(brainSum.availability.anthropic?.ok),
            reason: brainSum.availability.anthropic?.reason,
          },
        },
        build: {
          status: bState.buildStatus,
          buildVersion: bState.buildVersion,
          lastBuildDurationMs: bState.lastBuildDurationMs,
          lastBuildError: bState.lastBuildError,
          quarantinedModules: bState.quarantinedModules,
        },
        storage: {
          databases,
          blobs: {
            totalCount: blobStats.totalCount,
            totalBytes: blobStats.totalBytes,
            orphanCount: orphanDry.orphanCount,
            orphanBytes: orphanDry.orphanBytes,
          },
          snapshotsCount: snapshots.stats().snapshotCount,
        },
        background: {
          memoryDistiller: memory.getDistillerStatus(),
          scheduler: { activeCount, pendingApprovalCount, circuitBrokenCount },
          codeg: codegBridge.getStatus(),
        },
        recentEvents: [...recentEvents].reverse(),
      },
    };
  }

  const server = Bun.serve<WsChannelData>({
    hostname: '127.0.0.1',
    port,
    websocket: {
      open(ws) {
        if (ws.data?.channel === 'codeg') {
          codegSockets.add(ws);
          codegBridge.handleWsOpen(ws);
        } else {
          sockets.add(ws);
        }
      },
      message(ws, raw) {
        if (ws.data?.channel === 'codeg') {
          const payload = typeof raw === 'string' ? raw : raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          codegBridge.handleWsMessage(ws, payload);
        }
      },
      close(ws) {
        if (ws.data?.channel === 'codeg') {
          codegSockets.delete(ws);
          codegBridge.handleWsClose(ws);
        } else {
          sockets.delete(ws);
        }
      },
    },
    async fetch(req, srv) {
      if (!isAllowedHost(req, srv.port ?? port)) {
        return json({ ok: false, error: 'Forbidden host' }, 403);
      }
      const url = new URL(req.url);
      const path = url.pathname;
      const m = req.method;

      if (path === '/ws') {
        if (!isAuth(req, url)) return json({ ok: false, error: 'Unauthorized' }, 401);
        return srv.upgrade(req, { data: { channel: 'core' } }) ? undefined : json({ ok: false, error: 'WebSocket upgrade failed' }, 400);
      }
      if (path === '/ws/codeg') {
        if (!isAuth(req, url)) return json({ ok: false, error: 'Unauthorized' }, 401);
        return srv.upgrade(req, { data: { channel: 'codeg' } }) ? undefined : json({ ok: false, error: 'WebSocket upgrade failed' }, 400);
      }
      if (path === '/favicon.ico' && m === 'GET') {
        const icoPath = join(store.paths.repoRoot, 'shell-rust', 'icons', 'icon.ico');
        if (existsSync(icoPath)) {
          return new Response(readFileSync(icoPath), {
            status: 200,
            headers: { 'Content-Type': 'image/x-icon', 'Cache-Control': 'public, max-age=86400' },
          });
        }
        return new Response(null, { status: 204, headers: { 'Cache-Control': 'public, max-age=86400' } });
      }
      if (path === '/api/health' && m === 'GET') {
        return json({ ok: true, status: isBootstrapping ? 'bootstrapping' : 'ready' });
      }
      const blobGet = path.match(/^\/api\/blobs\/([^/]+)$/);
      if (blobGet && m === 'GET') {
        const authedBlob = isAuth(req, url) || safeTokenEqual(readCookie(req, 'dabaike_auth'), tokenBuf);
        if (!authedBlob) return json({ ok: false, error: 'Unauthorized' }, 401);
        try {
          const hit = blobs.getFile(safeDecode(blobGet[1]!));
          if (!hit) return new Response('Not Found', { status: 404 });
          const disp = hit.safeInline ? 'inline' : 'attachment';
          const safeName = hit.meta.name.replace(/["\\\r\n]/g, '_');
          return new Response(Bun.file(hit.filePath), {
            headers: {
              'Content-Type': hit.safeInline ? hit.meta.mimeType : 'application/octet-stream',
              'Content-Disposition': `${disp}; filename="${safeName}"`,
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'private, max-age=31536000, immutable',
            },
          });
        } catch (err) {
          return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      if (path.startsWith('/api/')) {
        if (!isAuth(req, url)) return json({ ok: false, error: 'Unauthorized' }, 401);
        try {
          if (path === '/api/watchdog' && m === 'GET') {
            return json({ ok: true, lastHeartbeatMs, isEditing: loop.isEditing(), isBootstrapping, ...builder.getState() });
          }
          if (path === '/api/build/status' && m === 'GET') {
            return json({ ok: true, ...builder.getState(), latestSnapshot: snapshots.list()[0] ?? null });
          }
          if (path === '/api/heartbeat' && m === 'POST') {
            const b = await readJsonObject<{ errorCount?: number; moduleErrors?: number }>(req);
            lastHeartbeatMs = Date.now();
            builder.recordHeartbeat(Number(b.errorCount ?? b.moduleErrors ?? 0));
            return json({ ok: true, ts: lastHeartbeatMs });
          }
          if (path === '/api/diagnostics' && m === 'GET') {
            return json(await buildDiagnosticsPayload());
          }
          if (path === '/api/usage' && m === 'GET') {
            const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
            const providerParam = url.searchParams.get('provider')?.trim() || null;
            return json(await buildUsagePayload(refresh, providerParam));
          }
          if (path === '/api/config' && m === 'GET') return json(await configPayload());
          if (path === '/api/config' && m === 'PATCH') {
            const patch = await readJsonObject(req);
            const before = store.readConfig();
            const after = store.updateConfig(patch);
            const codegConfigChanged = before.codegMode !== after.codegMode ||
              before.codegAttachUrl !== after.codegAttachUrl ||
              before.codegAttachToken !== after.codegAttachToken ||
              before.codegDataDir !== after.codegDataDir;
            if (codegConfigChanged) await codegBridge.stop();
            usageCache = null;
            usageInFlight = null;
            await loop.invalidateProviderCache();
            return json(await configPayload(true));
          }

          /* ---------- Multi-Provider Pool & Unified Models (/api/providers*, /api/models/unified) ---------- */
          if (path === '/api/providers' && m === 'GET') {
            const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
            const data = await loop.listPublicProviders(refresh);
            return json({ ok: true, ...data });
          }
          if (path === '/api/providers' && m === 'POST') {
            const body = await readJsonObject(req) as unknown as UpsertProviderInput;
            const saved = store.upsertProvider(body);
            usageCache = null;
            usageInFlight = null;
            await loop.invalidateProviderCache(saved.provider.id);
            const listed = await loop.listPublicProviders(false);
            const pub = listed.providers.find((p) => p.id === saved.provider.id);
            return json({
              ok: true,
              activeProviderId: listed.activeProviderId,
              provider: pub,
              providers: listed.providers,
            });
          }
          const provTest = path.match(/^\/api\/providers\/([^/]+)\/test$/);
          if (provTest && m === 'POST') {
            const id = safeDecode(provTest[1]!);
            const res = await loop.testProvider(id, req.signal);
            if (!res) {
              return json({ ok: false, latencyMs: 0, detail: `供应商不存在：${id}`, models: [] }, 404);
            }
            return json(res);
          }
          const provModelsPatch = path.match(/^\/api\/providers\/([^/]+)\/models$/);
          if (provModelsPatch && m === 'PATCH') {
            const id = safeDecode(provModelsPatch[1]!);
            if (!store.getProvider(id)) {
              return json({ ok: false, error: `供应商不存在：${id}` }, 404);
            }
            const input = parseProviderModelPatch(await readJsonObject(req));
            const beforeProbe = store.getProvider(id);
            if (!beforeProbe) return json({ ok: false, error: `供应商不存在：${id}` }, 404);
            const runtimeModel = !beforeProbe.models?.some((model) => model.id === input.modelId) &&
              !beforeProbe.removedModelIds?.includes(input.modelId)
              ? (await loop.getPublicProviderStatus(beforeProbe, false, true)).models.find((model) => model.id === input.modelId)
              : undefined;

            // No await between this read and the single write. Parallel edits and discovery
            // must merge with the latest persisted provider, even after a slow model probe.
            const providers = store.listProviders();
            const existing = providers.find((provider) => provider.id === id);
            if (!existing) return json({ ok: false, error: `供应商不存在：${id}` }, 404);
            const removed = new Set(existing.removedModelIds);
            const savedModels = existing.models ?? [];
            const fromProbe = runtimeModel && !removed.has(input.modelId) &&
              fingerprintProviderProfile(beforeProbe) === fingerprintProviderProfile(existing) &&
              !savedModels.some((model) => model.id === input.modelId)
              ? runtimeModel
              : undefined;
            if (fromProbe && input.action !== 'remove' && savedModels.length >= MAX_PROVIDER_MODELS) {
              throw new Error(`供应商模型数量已达 ${MAX_PROVIDER_MODELS} 个上限`);
            }
            const patched = input.action === 'remove' && fromProbe
              ? { models: savedModels, removedId: input.modelId, target: undefined }
              : patchProviderModelEntries(fromProbe ? [...savedModels, fromProbe] : savedModels, input);
            if (patched.removedId) {
              if (removed.size >= MAX_REMOVED_PROVIDER_MODELS) throw new Error('供应商的模型移除记录已达 1,000 条上限');
              removed.add(patched.removedId);
            }
            if (patched.target) removed.delete(patched.target.id);
            if (patched.target || patched.removedId) {
              const updated = {
                ...existing,
                models: patched.models,
                removedModelIds: [...removed],
                updatedAt: new Date().toISOString(),
              };
              store.writeConfig({ providers: providers.map((provider) => provider.id === id ? updated : provider) });
              loop.invalidateProviderModels();
            }
            const listed = await loop.listPublicProviders(false);
            const pub = listed.providers.find((p) => p.id === id);
            return json({
              ok: true,
              activeProviderId: listed.activeProviderId,
              provider: pub,
              providers: listed.providers,
              ...(patched.target ? { model: patched.target } : {}),
              ...(patched.removedId ? { removedId: patched.removedId } : {}),
            });
          }
          if (path === '/api/providers/scan-local' && m === 'GET') {
            const scan = await scanLocalProviderSources();
            return json({ ok: true, ...scan });
          }
          if (path === '/api/providers/import-local' && m === 'POST') {
            const body = await readJsonObject<{ itemIds?: unknown }>(req);
            const itemIds = Array.isArray(body.itemIds)
              ? body.itemIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              : [];
            if (!itemIds.length) {
              return json({ ok: false, error: '请至少选择一项要导入的本机通道' }, 400);
            }
            const scan = await scanLocalProviderSources();
            const byScanId = new Map(scan.items.map((item) => [item.id, item]));
            const importedIds: string[] = [];
            for (const sid of itemIds) {
              const item = byScanId.get(sid);
              if (!item || !item.detected) continue;
              if (item.kind === 'cli' || item.kind === 'local_service') {
                if (item.providerId) {
                  store.upsertProvider({ id: item.providerId, enabled: true });
                  importedIds.push(item.providerId);
                }
              } else if (item.kind === 'env_key' && item.envVar && item.providerId) {
                const secret = process.env[item.envVar]?.trim();
                if (secret) {
                  store.upsertProvider({ id: item.providerId, enabled: true, apiKey: secret });
                  importedIds.push(item.providerId);
                }
              } else if (item.kind === 'driver_file' && item.filePath) {
                const abs = resolve(join(scan.providersDir, item.filePath));
                if (isInsideDir(abs, scan.providersDir) && existsSync(abs)) {
                  const raw = JSON.parse(readFileSync(abs, 'utf8')) as UpsertProviderInput;
                  const saved = store.upsertProvider({
                    ...raw,
                    id: raw.id || item.providerId,
                    enabled: true,
                  });
                  importedIds.push(saved.provider.id);
                }
              }
            }
            usageCache = null;
            usageInFlight = null;
            await loop.invalidateProviderCache();
            const listed = await loop.listPublicProviders(false);
            return json({
              ok: true,
              importedCount: importedIds.length,
              importedIds,
              activeProviderId: listed.activeProviderId,
              providers: listed.providers,
              config: store.getPublicConfig(),
            });
          }
          if (path === '/api/providers/export' && m === 'GET') {
            const cfg = store.readConfig();
            const providers = store.listProviders().map((p) => ({
              id: p.id,
              name: p.name,
              kind: p.kind,
              category: p.category,
              ...(p.preset ? { preset: p.preset } : {}),
              enabled: p.enabled,
              ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
              ...(p.defaultModel ? { defaultModel: p.defaultModel } : {}),
              ...(p.models?.length ? { models: p.models } : {}),
              ...(p.capabilities?.length ? { capabilities: p.capabilities } : {}),
              ...(p.priority !== undefined ? { priority: p.priority } : {}),
              ...(p.notes ? { notes: p.notes } : {}),
            }));
            const bundle = {
              schema: 'nion-providers-v2',
              exportedAt: new Date().toISOString(),
              note: '已自动脱敏：不包含 API Key 明文，导入另一台电脑后补填密钥或自动复用本机订阅即可。',
              activeProviderId: cfg.activeProviderId || brainIdToBuiltinProviderId(cfg.brain),
              model: cfg.model,
              effort: cfg.effort,
              smartRouting: cfg.smartRouting ?? { agyImageEnabled: true },
              providers,
            };
            return new Response(JSON.stringify(bundle, null, 2), {
              status: 200,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Disposition': 'attachment; filename="nion-providers.json"',
                'Cache-Control': 'no-store',
              },
            });
          }
          if (path === '/api/providers/import-file' && m === 'POST') {
            const body = await readJsonObject<{
              providers?: unknown;
              smartRouting?: unknown;
              activeProviderId?: unknown;
              model?: unknown;
              effort?: unknown;
            }>(req);
            const rawList = Array.isArray(body.providers)
              ? body.providers
              : (body && typeof (body as Record<string, unknown>).id === 'string' ? [body] : []);
            if (!rawList.length) {
              return json({ ok: false, error: '配置文件中未找到有效的供应商列表（providers）' }, 400);
            }
            if (rawList.length > 64) {
              return json({ ok: false, error: '单次导入供应商数量不可超过 64 个' }, 400);
            }
            const importedIds: string[] = [];
            for (const rawItem of rawList) {
              if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
              const rec = rawItem as UpsertProviderInput;
              if (rec.baseUrl && typeof rec.baseUrl === 'string' && rec.baseUrl.trim()) {
                let parsedUrl: URL;
                try { parsedUrl = new URL(rec.baseUrl.trim()); } catch {
                  return json({ ok: false, error: `供应商「${rec.name || rec.id || '未知'}」的接口地址无效` }, 400);
                }
                if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLocalUrl(parsedUrl.href))) {
                  return json({ ok: false, error: `接口地址必须使用 HTTPS 或本机 HTTP：${parsedUrl.origin}` }, 400);
                }
              }
              const existing = rec.id ? store.getProvider(rec.id) : undefined;
              const payload: UpsertProviderInput = {
                ...(rec.id ? { id: rec.id } : {}),
                ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
                ...(rec.kind ? { kind: rec.kind } : {}),
                ...(rec.category ? { category: rec.category } : {}),
                ...(rec.preset ? { preset: rec.preset } : {}),
                ...(typeof rec.enabled === 'boolean' ? { enabled: rec.enabled } : {}),
                ...(typeof rec.baseUrl === 'string' ? { baseUrl: rec.baseUrl } : {}),
                ...(typeof rec.apiKey === 'string' && rec.apiKey.trim()
                  ? { apiKey: rec.apiKey.trim() }
                  : existing?.apiKey ? {} : {}),
                ...(typeof rec.defaultModel === 'string' ? { defaultModel: rec.defaultModel } : {}),
                ...(Array.isArray(rec.models) ? { models: rec.models } : {}),
                ...(Array.isArray(rec.capabilities) ? { capabilities: rec.capabilities } : {}),
                ...(typeof rec.priority === 'number' ? { priority: rec.priority } : {}),
                ...(typeof rec.notes === 'string' ? { notes: rec.notes } : {}),
              };
              const saved = store.upsertProvider(payload);
              importedIds.push(saved.provider.id);
            }
            if (!importedIds.length) {
              return json({ ok: false, error: '未解析到可导入的有效供应商条目' }, 400);
            }
            const cfgPatch: Record<string, unknown> = {};
            if (body.smartRouting && typeof body.smartRouting === 'object' && !Array.isArray(body.smartRouting)) {
              cfgPatch.smartRouting = body.smartRouting;
            }
            if (typeof body.activeProviderId === 'string' && body.activeProviderId.trim()) {
              cfgPatch.activeProviderId = body.activeProviderId.trim();
            }
            if (typeof body.model === 'string' && body.model.trim()) {
              cfgPatch.model = body.model.trim();
            }
            if (typeof body.effort === 'string' && body.effort.trim()) {
              cfgPatch.effort = body.effort.trim();
            }
            if (Object.keys(cfgPatch).length > 0) {
              store.writeConfig(cfgPatch);
            }
            usageCache = null;
            usageInFlight = null;
            await loop.invalidateProviderCache();
            const listed = await loop.listPublicProviders(false);
            return json({
              ok: true,
              importedCount: importedIds.length,
              importedIds,
              activeProviderId: listed.activeProviderId,
              providers: listed.providers,
              config: store.getPublicConfig(),
            });
          }
          const provItem = path.match(/^\/api\/providers\/([^/]+)$/);
          if (provItem && m === 'DELETE') {
            const id = safeDecode(provItem[1]!);
            const res = store.deleteProvider(id);
            if (!res.ok) return json({ ok: false, error: res.error }, res.status);
            usageCache = null;
            usageInFlight = null;
            await loop.invalidateProviderCache(id);
            const listed = await loop.listPublicProviders(false);
            return json({ ok: true, activeProviderId: listed.activeProviderId, providers: listed.providers });
          }
          if (path === '/api/models/unified' && m === 'GET') {
            const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
            const unified = await loop.getUnifiedModels(refresh);
            return json({ ok: true, ...unified });
          }

          /* ---------- Codeg Heavy Execution Engine Bridge (/api/codeg/*) ---------- */
          if (path === '/api/codeg/status' && m === 'GET') {
            return json({ ok: true, status: codegBridge.getStatus() });
          }
          if (path === '/api/codeg/start' && m === 'POST') {
            const status = await codegBridge.ensureStarted();
            const ok = status.state === 'ready';
            return json({ ok, status, ...(status.lastError ? { error: status.lastError } : {}) }, ok ? 200 : 503);
          }
          if (path === '/api/codeg/stop' && m === 'POST') {
            await codegBridge.stop();
            return json({ ok: true, status: codegBridge.getStatus() });
          }
          if (path === '/api/codeg/approvals' && m === 'GET') {
            const sid = url.searchParams.get('sessionId')?.trim() || undefined;
            return json({ ok: true, approvals: codegBridge.listApprovals(sid) });
          }
          const codegApproval = path.match(/^\/api\/codeg\/approvals\/([^/]+)$/);
          if (codegApproval && m === 'POST') {
            const ticketId = safeDecode(codegApproval[1]!);
            const b = await readJsonObject<{ decision?: string }>(req);
            if (b.decision !== 'allow_once' && b.decision !== 'allow_session_dir' && b.decision !== 'deny') {
              return json({ ok: false, error: 'decision 必须为 allow_once、allow_session_dir 或 deny' }, 400);
            }
            const res = codegBridge.resolveApproval(ticketId, b.decision as CodegApprovalDecision);
            if (!res.ok) return json(res, res.error?.includes('不存在') ? 404 : 400);
            return json(res);
          }
          if (path === '/api/codeg/emergency-stop' && m === 'POST') {
            const res = await codegBridge.emergencyStop();
            recordEvent('codeg', 'warn', `已执行 Codeg 急停：关闭 ${res.killedTerminals.length} 个终端，取消 ${res.cancelledTickets} 条审批`);
            return json(res);
          }
          const codegRpc = path.match(/^\/api\/codeg\/rpc\/([^/]+)$/);
          if (codegRpc && m === 'POST') {
            const cmd = safeDecode(codegRpc[1]!);
            const b = await readJsonObject<{
              params?: Record<string, unknown>;
              sessionId?: string;
              approvalTicketId?: string;
              [key: string]: unknown;
            }>(req);
            let rpcParams: Record<string, unknown>;
            if (Object.hasOwn(b, 'params')) {
              if (!b.params || typeof b.params !== 'object' || Array.isArray(b.params)) {
                return json({ ok: false, code: 'INVALID_PARAMS', error: 'Codeg RPC 参数必须是 JSON 对象' }, 400);
              }
              rpcParams = b.params;
            } else {
              rpcParams = Object.fromEntries(Object.entries(b).filter(([key]) => key !== 'sessionId' && key !== 'approvalTicketId'));
            }
            const result = await codegBridge.invokeRpc(cmd, rpcParams, {
              ...(typeof b.sessionId === 'string' && b.sessionId.trim() ? { sessionId: b.sessionId.trim() } : {}),
              ...(typeof b.approvalTicketId === 'string' && b.approvalTicketId.trim() ? { approvalTicketId: b.approvalTicketId.trim() } : {}),
            });
            return json(result, result.status || (result.ok ? 200 : 500));
          }
          if (path === '/api/sessions' && m === 'GET') return json({ ok: true, sessions: store.listSessions() });
          if (path === '/api/sessions' && m === 'POST') {
            const b = await readJsonObject<{ title?: string }>(req);
            return json({ ok: true, session: store.createSession(typeof b.title === 'string' && b.title.trim() ? b.title.trim() : '新对话') });
          }
          const sm = path.match(/^\/api\/sessions\/([^/]+)\/messages$/);
          if (sm && m === 'GET') return json({ ok: true, messages: store.listMessages(safeDecode(sm[1]!)) });
          const sessRevert = path.match(/^\/api\/sessions\/([^/]+)\/revert$/);
          if (sessRevert && m === 'POST') {
            const sid = safeDecode(sessRevert[1]!);
            const b = await readJsonObject<{ messageId?: string; restoreCode?: boolean }>(req);
            const messageId = typeof b.messageId === 'string' ? b.messageId.trim() : '';
            if (!messageId) return json({ ok: false, error: '缺少 messageId 参数' }, 400);
            const result = await runSerializedRollback(async () => {
              const targetMsg = store.getMessage(sid, messageId);
              if (!targetMsg) return null;
              const meta =
                targetMsg.meta && typeof targetMsg.meta === 'object' && !Array.isArray(targetMsg.meta)
                  ? (targetMsg.meta as Record<string, unknown>)
                  : {};
              const snapId = typeof meta.snapshotId === 'string' && meta.snapshotId.trim() ? meta.snapshotId.trim() : null;
              let rolledBackSnapshotId: string | null = null;
              let build: unknown = undefined;
              if (b.restoreCode !== false && snapId && snapshots.list().some((s) => s.id === snapId)) {
                snapshots.rollback(snapId);
                await loop.reloadBrainsIfChanged();
                build = await builder.build('rollback');
                rolledBackSnapshotId = snapId;
              }
              const truncated = store.truncateFromMessage(sid, messageId);
              return {
                ok: true,
                deletedCount: truncated?.deletedCount ?? 0,
                rolledBackSnapshotId,
                ...(build !== undefined ? { build } : {}),
                restoredDraft: {
                  text: targetMsg.content,
                  attachments: Array.isArray(meta.attachments) ? meta.attachments : [],
                  pointTarget: meta.pointTarget ?? null,
                },
              };
            });
            return result ? json(result) : json({ ok: false, error: '目标消息不存在或不属于该会话' }, 404);
          }
          const sessItem = path.match(/^\/api\/sessions\/([^/]+)$/);
          if (sessItem) {
            const sid = safeDecode(sessItem[1]!);
            if (m === 'PATCH') {
              const b = await readJsonObject<{ title?: string }>(req);
              const updated = store.renameSession(sid, typeof b.title === 'string' ? b.title : '');
              return updated ? json({ ok: true, session: updated }) : json({ ok: false, error: '会话不存在' }, 404);
            }
            if (m === 'DELETE') {
              await loop.cancel(sid);
              const deleted = store.deleteSession(sid);
              return json({ ok: true, deleted });
            }
          }
          if (path === '/api/brains/test' && m === 'POST') {
            const b = await readJsonObject<{ brain?: string; model?: string }>(req);
            const rawBrain = typeof b.brain === 'string' && b.brain.trim() ? b.brain.trim() : store.readConfig().brain;
            if (rawBrain !== 'antigravity' && rawBrain !== 'gemini' && rawBrain !== 'openai' && rawBrain !== 'anthropic') {
              return json({ ok: false, latencyMs: 0, error: `不支持的大脑通道：${rawBrain}` }, 400);
            }
            const res = await loop.testBrainConnection(rawBrain, typeof b.model === 'string' ? b.model : undefined, req.signal);
            return json(res);
          }
          if (path === '/api/brain/ask' && m === 'POST') {
            const b = await readJsonObject<{
              prompt?: string;
              systemPrompt?: string;
              providerId?: string;
              model?: string;
              brain?: BrainId;
              agentId?: string;
              effort?: EffortLevel;
              attachments?: ChatAttachmentInput[];
              stream?: boolean;
            }>(req);
            const prompt = typeof b.prompt === 'string' ? b.prompt : '';
            const abort = new AbortController();
            if (req.signal.aborted) abort.abort();
            req.signal.addEventListener('abort', () => abort.abort(), { once: true });
            const validBrain =
              b.brain === 'antigravity' || b.brain === 'gemini' || b.brain === 'openai' || b.brain === 'anthropic'
                ? b.brain
                : undefined;
            const askRes = await loop.askBrain({
              prompt,
              systemPrompt: typeof b.systemPrompt === 'string' ? b.systemPrompt : undefined,
              providerId: typeof b.providerId === 'string' && b.providerId.trim() ? b.providerId.trim() : undefined,
              model: typeof b.model === 'string' ? b.model : undefined,
              brain: validBrain,
              agentId: typeof b.agentId === 'string' && b.agentId.trim() ? b.agentId.trim() : undefined,
              effort: b.effort,
              attachments: Array.isArray(b.attachments) ? b.attachments : undefined,
              signal: abort.signal,
            });
            const binding = {
              brain: askRes.brain,
              model: askRes.model,
              providerId: askRes.providerId,
              ...(askRes.fallbackFrom ? { fallbackFrom: askRes.fallbackFrom } : {}),
            };

            if (b.stream === true) {
              const encoder = new TextEncoder();
              const sse = new ReadableStream<Uint8Array>({
                async start(controller) {
                  const send = (payload: Record<string, unknown>) => {
                    try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)); } catch { /* closed */ }
                  };
                  try {
                    for await (const ev of askRes.stream) {
                      if (abort.signal.aborted) break;
                      if (ev.type === 'delta') send({ type: 'delta', text: ev.text });
                      else if (ev.type === 'thought') send({ type: 'thought', text: ev.text });
                      else if (ev.type === 'error') send({ type: 'error', message: ev.message });
                      else if (ev.type === 'done') send({ type: 'done', fullText: ev.fullText, ...binding });
                    }
                  } catch (err) {
                    if (!abort.signal.aborted) {
                      send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
                    }
                  } finally {
                    try { controller.close(); } catch { /* ignore */ }
                  }
                },
                cancel() {
                  abort.abort();
                },
              });
              return new Response(sse, {
                status: 200,
                headers: {
                  'Content-Type': 'text/event-stream; charset=utf-8',
                  'Cache-Control': 'no-store',
                  Connection: 'keep-alive',
                },
              });
            }

            let fullText = '';
            let errMsg: string | null = null;
            for await (const ev of askRes.stream) {
              if (ev.type === 'delta') fullText += ev.text;
              else if (ev.type === 'error') errMsg = ev.message;
              else if (ev.type === 'done') fullText = ev.fullText || fullText;
            }
            if (errMsg) return json({ ok: false, error: errMsg }, 502);
            return json({ ok: true, text: fullText, ...binding });
          }

          /* ---------- Heterogeneous Multi-Agent Roles & Collaboration (/api/agents/*) ---------- */
          if (path === '/api/agents' && m === 'GET') {
            return json({ ok: true, agents: agents.list().map(enrichAgent) });
          }
          if (path === '/api/agents' && m === 'POST') {
            const input = await readJsonObject(req) as unknown as CreateAgentInput;
            assertValidAgentAvatarBlob(input.avatarBlobUrl);
            const created = syncAgentSchedule(agents.create({
              ...input,
              ...(input.schedule ? { schedule: { ...input.schedule, jobId: undefined } } : {}),
            }));
            broadcast({ type: 'agents:updated', agentId: created.id });
            return json({ ok: true, agent: enrichAgent(created) });
          }
          if (path === '/api/agents/collaborate' && m === 'POST') {
            if (activeRollbacks > 0) return json({ ok: false, error: '正在回退或恢复备份，请稍候再试' }, 409);
            const body = await readJsonObject(req) as unknown as CollaborateRequest;
            return json({ ok: true, ...(await loop.collaborateAgents(body)) });
          }
          const agentAction = path.match(/^\/api\/agents\/([^/]+)\/(duplicate|generate-avatar)$/);
          if (agentAction && m === 'POST') {
            const target = agents.get(safeDecode(agentAction[1]!));
            if (!target) return json({ ok: false, error: 'Bot 不存在' }, 404);
            if (agentAction[2] === 'duplicate') {
              const body = await readJsonObject<{ name?: string; overrideName?: string }>(req);
              const duplicate = agents.duplicate(target.id, body.overrideName ?? body.name);
              if (!duplicate) return json({ ok: false, error: 'Bot 不存在' }, 404);
              broadcast({ type: 'agents:updated', agentId: duplicate.id });
              return json({ ok: true, agent: enrichAgent(duplicate) });
            }

            const body = await readJsonObject<{ prompt?: string; style?: string }>(req);
            const picked = await pickAvatarProvider(target);
            if (!picked) {
              return json({
                ok: false,
                code: 'IMAGE_PROVIDER_NOT_CONFIGURED',
                error: '当前尚未配置支持图像生成的渠道',
                hint: '请启用已登录的 Antigravity CLI（免 Key 使用 Gemini 生图），或前往「设置 → 供应商与模型」配置并启用 OpenAI 兼容 / Gemini API 密钥后再试。',
              }, 422);
            }
            const provider = picked.provider;
            const agentStore = agents;
            const expectedAvatarRev = bumpAgentAvatarRev(target.id);
            const prompt = [
              '生成一张 1:1 的 Bot 头像，主体居中，不含文字或水印。',
              typeof body.prompt === 'string' && body.prompt.trim()
                ? body.prompt.trim().slice(0, 4000)
                : `${target.name}，${target.tagline || target.role}`,
              typeof body.style === 'string' && body.style.trim() ? `风格：${body.style.trim().slice(0, 200)}` : '',
            ].filter(Boolean).join('\n');
            const timeoutMs = provider.kind === 'acp_antigravity' ? AVATAR_AGY_TIMEOUT_MS : AVATAR_UPSTREAM_TIMEOUT_MS;
            const timeout = AbortSignal.timeout(timeoutMs);
            srv.timeout(req, Math.ceil(timeoutMs / 1000) + 10);
            const agyModPath = join(loop.getActiveBrainsDir(), 'antigravity.ts');
            let image: Awaited<ReturnType<typeof requestAgentAvatar>>;
            try {
              image = await requestAgentAvatar(
                provider,
                prompt,
                AbortSignal.any([req.signal, timeout]),
                agyModPath,
                picked.imageModel,
              );
            } catch (err) {
              const detail = timeout.aborted ? '图像渠道响应超时' : err instanceof Error ? err.message : String(err);
              const redacted = sanitizeAllSecrets(detail
                .replaceAll(token, '[REDACTED]')
                .replaceAll(provider.apiKey?.trim() || '\0', '[REDACTED]'))
                .replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 500);
              return json({ ok: false, error: redacted }, 502);
            }
            if (req.signal.aborted || agents !== agentStore) return json({ ok: false, error: '头像生成已取消' }, 409);
            const current = agents.get(target.id);
            if (!current) return json({ ok: false, error: 'Bot 不存在' }, 404);
            if (
              agentAvatarRevs.get(target.id) !== expectedAvatarRev ||
              current.avatarBlobUrl !== target.avatarBlobUrl ||
              current.avatarKind !== target.avatarKind ||
              current.avatarPreset !== target.avatarPreset
            ) {
              return json({ ok: false, error: 'Bot 头像已更改，请重新生成' }, 409);
            }
            const blob = blobs.put(image.bytes, image.mimeType, `${target.id}-avatar.${image.extension}`);
            assertValidAgentAvatarBlob(blob.url);
            const updated = agents.update(target.id, { avatarKind: 'ai_generated', avatarBlobUrl: blob.url })!;
            bumpAgentAvatarRev(target.id);
            broadcast({ type: 'agents:updated', agentId: updated.id });
            return json({ ok: true, blob, avatarBlobUrl: blob.url, agent: enrichAgent(updated) });
          }
          const agentItem = path.match(/^\/api\/agents\/([^/]+)$/);
          if (agentItem) {
            const aid = safeDecode(agentItem[1]!);
            if (m === 'GET') {
              const found = agents.get(aid);
              return found ? json({ ok: true, agent: enrichAgent(found) }) : json({ ok: false, error: 'Bot 不存在' }, 404);
            }
            if (m === 'PUT' || m === 'PATCH') {
              const input = await readJsonObject(req) as unknown as UpdateAgentInput;
              const target = agents.get(aid);
              if (!target) return json({ ok: false, error: 'Bot 不存在' }, 404);
              assertValidAgentAvatarBlob(input.avatarBlobUrl);
              if (input.schedule?.jobId && input.schedule.jobId !== target.schedule.jobId) {
                return json({ ok: false, error: '不能将 Bot 巡检绑定到其他定时任务' }, 400);
              }
              const updated = agents.update(target.id, input);
              if (!updated) return json({ ok: false, error: 'Bot 不存在' }, 404);
              if ('avatarKind' in input || 'avatarPreset' in input || 'avatarBlobUrl' in input) {
                bumpAgentAvatarRev(target.id);
              }
              const synced = syncAgentSchedule(updated, target.schedule.jobId);
              broadcast({ type: 'agents:updated', agentId: synced.id });
              return json({ ok: true, agent: enrichAgent(synced) });
            }
            if (m === 'DELETE') {
              const target = agents.get(aid);
              if (!target) return json({ ok: true, deleted: false });
              const reset = url.searchParams.get('reset') === '1' || url.searchParams.get('reset') === 'true';
              if (target.builtin && !reset) {
                return json({ ok: true, deleted: false, protected: true, agent: enrichAgent(target) });
              }
              const linked = linkedAgentJob(target.id, target.schedule.jobId);
              const result = agents.remove(target.id, { reset });
              bumpAgentAvatarRev(target.id);
              scheduler.deleteByAgent(target.id);
              if (linked && !linked.agentId) scheduler.deleteJob(linked.id);
              broadcast({ type: 'agents:updated', agentId: target.id });
              return json({ ok: true, ...result, ...(result.agent ? { agent: enrichAgent(result.agent) } : {}) });
            }
          }
          if (path === '/api/chat' && m === 'POST') {
            if (activeRollbacks > 0) return json({ ok: false, error: '正在回退或恢复备份，请稍候再试' }, 409);
            return json({ ok: true, ...(await loop.startChat(await readJsonObject(req) as unknown as ChatRequest)) });
          }
          if (path === '/api/chat/steer' && m === 'POST') {
            if (activeRollbacks > 0) return json({ ok: false, error: '正在回退或恢复备份，请稍候再试' }, 409);
            return json(await loop.steer(await readJsonObject(req) as unknown as ChatRequest));
          }
          if (path === '/api/chat/cancel' && m === 'POST') {
            const b = await readJsonObject<{ sessionId?: string }>(req);
            await loop.cancel(typeof b.sessionId === 'string' ? b.sessionId : undefined);
            return json({ ok: true });
          }
          if (path === '/api/memory/echo' && m === 'GET') return json({ ok: true, ...memory.readEcho() });
          if (path === '/api/memory/echo' && m === 'PUT') {
            const b = await readJsonObject<{ raw?: string; content?: string; markdown?: string }>(req);
            const raw = b.raw ?? b.content ?? b.markdown ?? '';
            if (typeof raw !== 'string') return json({ ok: false, error: '记忆原文必须为字符串' }, 400);
            return json({ ok: true, ...memory.writeEchoRaw(raw) });
          }
          if (path === '/api/memory/echo/items' && m === 'POST') {
            const b = await readJsonObject<{ section?: string; text?: string; supersedeId?: string }>(req);
            if (typeof b.text !== 'string' || !b.text.trim()) return json({ ok: false, error: '记忆内容不能为空' }, 400);
            const r = memory.addEchoItem(typeof b.section === 'string' ? b.section : '项目与事实', b.text, typeof b.supersedeId === 'string' ? b.supersedeId : undefined);
            return json({ ok: true, item: r.added[0] ?? r.superseded[0] ?? null, items: r.items, raw: r.raw, sections: r.sections });
          }
          const em = path.match(/^\/api\/memory\/echo\/items\/([^/]+)$/);
          if (em) {
            const id = safeDecode(em[1]!);
            if (m === 'PATCH') {
              const b = await readJsonObject<{ section?: string; text?: string }>(req);
              if (typeof b.text !== 'string' || !b.text.trim()) return json({ ok: false, error: '记忆内容不能为空' }, 400);
              const u = memory.updateEchoItem(id, typeof b.section === 'string' ? b.section : '项目与事实', b.text);
              return u ? json({ ok: true, ...u }) : json({ ok: false, error: '条目不存在' }, 404);
            }
            if (m === 'DELETE') return json({ ok: true, ...memory.removeEchoItem(id) });
          }
          if (path === '/api/memory/search' && m === 'GET') {
            const results = memory.searchHistory(url.searchParams.get('q') ?? '', 30);
            return json({ ok: true, results, hits: results });
          }
          if (path === '/api/memory/search' && m === 'POST') {
            const b = await readJsonObject<{
              query?: string;
              q?: string;
              scopeKey?: string;
              limit?: number;
              includeTypes?: unknown[];
            }>(req);
            const query = typeof b.query === 'string' ? b.query : typeof b.q === 'string' ? b.q : '';
            const scopeKey = typeof b.scopeKey === 'string' && b.scopeKey.trim() ? b.scopeKey.trim() : undefined;
            const limit =
              typeof b.limit === 'number' && Number.isFinite(b.limit)
                ? Math.max(1, Math.min(50, Math.floor(b.limit)))
                : undefined;
            const includeTypes = Array.isArray(b.includeTypes)
              ? b.includeTypes.filter((t): t is MemorySearchItemType => typeof t === 'string' && VALID_MEMORY_SEARCH_TYPES.has(t as MemorySearchItemType))
              : undefined;
            const res = await memory.toolMemorySearch({
              query,
              ...(scopeKey ? { scopeKey } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(includeTypes && includeTypes.length > 0 ? { includeTypes } : {}),
            });
            return json({ ok: true, ...res, results: res.hits });
          }
          if (path === '/api/memory/capsules' && m === 'GET') {
            const rawScopeType = url.searchParams.get('scopeType');
            const scopeType: CapsuleScopeType | undefined =
              rawScopeType === 'space' || rawScopeType === 'project' || rawScopeType === 'bot' ? rawScopeType : undefined;
            const scopeKey = url.searchParams.get('scopeKey')?.trim() || undefined;
            return json({
              ok: true,
              capsules: memory.listCapsules({
                ...(scopeType ? { scopeType } : {}),
                ...(scopeKey ? { scopeKey } : {}),
              }),
            });
          }
          if (path === '/api/memory/capsules' && m === 'POST') {
            const b = await readJsonObject<Partial<UpsertCapsuleInput>>(req);
            const scopeType: CapsuleScopeType | null =
              b.scopeType === 'space' || b.scopeType === 'project' || b.scopeType === 'bot' ? b.scopeType : null;
            if (!scopeType) return json({ ok: false, error: 'scopeType 必须为 space、project 或 bot' }, 400);
            const scopeKey = typeof b.scopeKey === 'string' ? b.scopeKey.trim() : '';
            const title = typeof b.title === 'string' ? b.title.trim() : '';
            const content = typeof b.content === 'string' ? b.content.trim() : '';
            if (!scopeKey || !title || !content) {
              return json({ ok: false, error: 'scopeKey、title、content 均不能为空' }, 400);
            }
            const capsule = memory.upsertCapsule({
              ...(typeof b.id === 'string' && b.id.trim() ? { id: b.id.trim() } : {}),
              scopeType,
              scopeKey,
              title,
              content,
              ...(typeof b.pinned === 'boolean' ? { pinned: b.pinned } : {}),
            });
            return json({ ok: true, capsule });
          }
          const capItem = path.match(/^\/api\/memory\/capsules\/([^/]+)$/);
          if (capItem && m === 'DELETE') {
            return json({ ok: true, deleted: memory.deleteCapsule(safeDecode(capItem[1]!)) });
          }
          if (path === '/api/memory/episodes' && m === 'GET') {
            const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;
            const projectPath = url.searchParams.get('projectPath')?.trim() || undefined;
            const limitRaw = url.searchParams.get('limit');
            const limit = limitRaw && Number.isFinite(Number(limitRaw)) ? Math.max(1, Math.min(200, Math.floor(Number(limitRaw)))) : undefined;
            return json({
              ok: true,
              episodes: memory.listEpisodes({
                ...(sessionId ? { sessionId } : {}),
                ...(projectPath ? { projectPath } : {}),
                ...(limit !== undefined ? { limit } : {}),
              }),
            });
          }
          if (path === '/api/memory/episodes' && m === 'POST') {
            const b = await readJsonObject<Partial<RecordEpisodeInput>>(req);
            const title = typeof b.title === 'string' ? b.title.trim() : '';
            const summary = typeof b.summary === 'string' ? b.summary.trim() : '';
            if (!title || !summary) return json({ ok: false, error: 'title 与 summary 不能为空' }, 400);
            const episode = memory.recordEpisode({
              ...(typeof b.id === 'string' && b.id.trim() ? { id: b.id.trim() } : {}),
              ...(typeof b.sessionId === 'string' && b.sessionId.trim() ? { sessionId: b.sessionId.trim() } : {}),
              title,
              summary,
              ...(Array.isArray(b.decisions) ? { decisions: b.decisions.map(String) } : {}),
              ...(Array.isArray(b.rejected) ? { rejected: b.rejected.map(String) } : {}),
              ...(Array.isArray(b.nodeIds) ? { nodeIds: b.nodeIds.map(String) } : {}),
              ...(typeof b.projectPath === 'string' && b.projectPath.trim() ? { projectPath: b.projectPath.trim() } : {}),
              ...(Array.isArray(b.tags) || typeof b.tags === 'string' ? { tags: b.tags } : {}),
            });
            return json({ ok: true, episode });
          }
          const epItem = path.match(/^\/api\/memory\/episodes\/([^/]+)$/);
          if (epItem) {
            const epId = safeDecode(epItem[1]!);
            if (m === 'GET') {
              const episode = memory.getEpisode(epId);
              return episode ? json({ ok: true, episode }) : json({ ok: false, error: '情景卡片不存在' }, 404);
            }
            if (m === 'DELETE') {
              return json({ ok: true, deleted: memory.deleteEpisode(epId) });
            }
          }
          if (path === '/api/memory/consolidate' && m === 'POST') {
            const report = memory.runSleepConsolidation();
            recordEvent('memory', 'info', `睡眠整理完成：去重 ECHO ${report.deduplicatedEcho} 条、胶囊 ${report.totalCapsules} 个、情景 ${report.totalEpisodes} 条`);
            return json({ ok: true, report });
          }
          const memSessCtx = path.match(/^\/api\/memory\/session-context\/([^/]+)$/);
          if (memSessCtx && m === 'GET') {
            const sid = safeDecode(memSessCtx[1]!);
            const recentLimitRaw = url.searchParams.get('recentLimit');
            const recentLimit =
              recentLimitRaw && Number.isFinite(Number(recentLimitRaw))
                ? Math.max(1, Math.min(200, Math.floor(Number(recentLimitRaw))))
                : undefined;
            const ctx = memory.getSessionContext(sid, recentLimit !== undefined ? { recentLimit } : undefined);
            return json({ ok: true, sessionId: sid, ...ctx });
          }
          if (path === '/api/memory/artifacts' && m === 'POST') {
            const b = await readJsonObject<
              Partial<IndexCanvasArtifactInput> & Partial<IndexCodegOutcomeInput> & { kind?: string }
            >(req);
            const title = typeof b.title === 'string' ? b.title.trim() : '';
            if (!title) return json({ ok: false, error: 'title 不能为空' }, 400);
            const isCodeg = b.kind === 'codeg' || b.sourceType === 'codeg' || b.sourceType === 'codeg_outcome';
            if (isCodeg) {
              const artifact = memory.indexCodegOutcome({
                ...(typeof b.sourceId === 'string' ? { sourceId: b.sourceId } : {}),
                ...(typeof b.taskId === 'string' ? { taskId: b.taskId } : {}),
                ...(typeof b.projectPath === 'string' ? { projectPath: b.projectPath } : {}),
                ...(typeof b.scopeKey === 'string' ? { scopeKey: b.scopeKey } : {}),
                title,
                ...(typeof b.content === 'string' ? { content: b.content } : {}),
                ...(typeof b.summary === 'string' ? { summary: b.summary } : {}),
                ...(typeof b.outcome === 'string' ? { outcome: b.outcome } : {}),
                ...(Array.isArray(b.tags) || typeof b.tags === 'string' ? { tags: b.tags } : {}),
              });
              return json({ ok: true, artifact });
            }
            const content = typeof b.content === 'string' ? b.content.trim() : '';
            if (!content) return json({ ok: false, error: 'content 不能为空' }, 400);
            const artifact = memory.indexCanvasArtifact({
              ...(typeof b.sourceId === 'string' ? { sourceId: b.sourceId } : {}),
              ...(typeof b.nodeId === 'string' ? { nodeId: b.nodeId } : {}),
              ...(typeof b.sourceType === 'string' ? { sourceType: b.sourceType } : {}),
              ...(typeof b.scopeKey === 'string' ? { scopeKey: b.scopeKey } : {}),
              title,
              content,
              ...(Array.isArray(b.tags) || typeof b.tags === 'string' ? { tags: b.tags } : {}),
            });
            return json({ ok: true, artifact });
          }
          const hm = path.match(/^\/api\/memory\/history\/([^/]+)$/);
          if (hm && m === 'DELETE') return json({ ok: true, deleted: memory.deleteHistory(safeDecode(hm[1]!)) });
          if (path === '/api/snapshots/stats' && m === 'GET') return json({ ok: true, ...snapshots.stats() });
          if (path === '/api/snapshots' && m === 'GET') return json({ ok: true, snapshots: snapshots.list() });
          if (path === '/api/snapshots' && m === 'POST') {
            const s = snapshots.create(await readJsonObject(req));
            broadcast({ type: 'snapshot:created', snapshot: s });
            return json({ ok: true, snapshot: s });
          }
          if (path === '/api/snapshots/rollback-latest' && m === 'POST') {
            const { snapshotId, excludeId } = await readJsonObject(req);
            if (
              (snapshotId !== undefined && (typeof snapshotId !== 'string' || !snapshotId.trim())) ||
              (excludeId !== undefined && (typeof excludeId !== 'string' || !excludeId.trim()))
            ) {
              return json({ ok: false, error: '快照 ID 必须为非空字符串' }, 400);
            }
            return await runSerializedRollback(async () => {
              const target = snapshotId === undefined ? snapshots.latestStable(excludeId?.trim()) : snapshots.get(snapshotId.trim());
              if (!target) return json({ ok: false, error: '没有可回退的快照' }, 404);
              return json({ ok: true, ...(await rollbackSnapshot(target.id)) });
            });
          }
          const rb = path.match(/^\/api\/snapshots\/([^/]+)\/rollback$/);
          if (rb && m === 'POST') {
            const snapId = safeDecode(rb[1]!);
            return json({ ok: true, ...(await runSerializedRollback(() => rollbackSnapshot(snapId))) });
          }
          const sp = path.match(/^\/api\/snapshots\/([^/]+)$/);
          if (sp) {
            const id = safeDecode(sp[1]!);
            if (m === 'PATCH') {
              const u = snapshots.patch(id, await readJsonObject(req));
              return u ? json({ ok: true, snapshot: u }) : json({ ok: false, error: '快照不存在' }, 404);
            }
            if (m === 'DELETE') return json({ ok: true, deleted: snapshots.remove(id) });
          }
          const kv = path.match(/^\/api\/kv\/(.+)$/);
          if (kv) {
            const key = safeDecode(kv[1]!);
            if (m === 'GET') return json({ ok: true, key, ...store.readKV(key) });
            if (m === 'PUT') {
              const raw = await readJsonRaw(req);
              const val = raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw ? (raw as { value: unknown }).value : raw;
              store.writeKV(key, val);
              return json({ ok: true, key, value: val });
            }
            if (m === 'DELETE') return json({ ok: true, key, deleted: store.deleteKV(key) });
          }
          if (path === '/api/modules/meta' && m === 'GET') {
            const modDir = join(store.paths.growDir, 'ui', 'src', 'modules');
            const files = existsSync(modDir) ? readdirSync(modDir).filter((f) => /\.(tsx?|jsx?)$/.test(f)).map((name) => {
              const st = statSync(join(modDir, name));
              return { name, path: `ui/src/modules/${name}`, size: st.size, updatedAt: new Date(st.mtimeMs).toISOString() };
            }) : [];
            return json({ ok: true, files });
          }
          const modExport = path.match(/^\/api\/modules\/([^/]+)\/export$/);
          if (modExport && m === 'GET') {
            const modId = safeDecode(modExport[1]!);
            try {
              const { pkg, filename } = exportModulePackage(store.paths, modId);
              return new Response(JSON.stringify(pkg, null, 2), {
                status: 200,
                headers: {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Content-Disposition': `attachment; filename="${filename}"`,
                  'X-Content-Type-Options': 'nosniff',
                  'Cache-Control': 'no-store',
                },
              });
            } catch (err) {
              const status = (err as { status?: number })?.status === 404 ? 404 : 400;
              return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
            }
          }
          if (path === '/api/modules/import' && m === 'POST') {
            const ct = (req.headers.get('content-type') || '').toLowerCase();
            let rawPkg: unknown;
            if (ct.includes('multipart/form-data')) {
              const form = await req.formData();
              const file = form.get('file');
              if (!(file instanceof Blob)) return json({ ok: false, error: '缺少 file 模块包字段' }, 400);
              rawPkg = JSON.parse(await file.text());
            } else {
              rawPkg = await readJsonObject(req);
            }
            // Pre-validate before taking snapshot or pausing chat turns
            validateModulePackage(store.paths, rawPkg);
            return json(
              await runSerializedRollback(async () => {
                const snap = snapshots.create({ title: '安装模块前自动快照', source: 'auto' });
                broadcast({ type: 'snapshot:created', snapshot: snap });
                const imported = importModulePackage(store.paths, rawPkg);
                const build = await builder.build('external');
                return { ok: true, module: imported.meta, filesWritten: imported.filesWritten, build };
              })
            );
          }

          /* ---------- Online Backup Export / Import (/api/backup/*) ---------- */
          if (path === '/api/backup/export' && m === 'GET') {
            const exported = exportWorkspaceBackup({
              paths: store.paths,
              store,
              snapshots,
              collections,
              scheduler,
              blobs,
            });
            recordEvent('backup', 'info', `已导出在线备份 ${exported.filename}（${exported.manifest.entries.length} 个文件）`);
            return new Response(new Uint8Array(exported.bytes), {
              status: 200,
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${exported.filename}"`,
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-store',
              },
            });
          }
          if (path === '/api/backup/import' && m === 'POST') {
            const cl = Number(req.headers.get('content-length') || 0);
            if (Number.isFinite(cl) && cl > MAX_BACKUP_UPLOAD_BYTES) {
              return json({ ok: false, error: '备份包超过 256MB 上限' }, 413);
            }
            const ct = (req.headers.get('content-type') || '').toLowerCase();
            let archiveBytes: Uint8Array;
            if (ct.includes('multipart/form-data')) {
              const form = await req.formData();
              const file = form.get('file');
              if (!(file instanceof Blob)) return json({ ok: false, error: '缺少 file 备份文件字段' }, 400);
              if (file.size > MAX_BACKUP_UPLOAD_BYTES) return json({ ok: false, error: '备份包超过 256MB 上限' }, 413);
              archiveBytes = new Uint8Array(await file.arrayBuffer());
            } else {
              archiveBytes = new Uint8Array(await req.arrayBuffer());
            }
            if (archiveBytes.byteLength === 0) return json({ ok: false, error: '上传的备份文件为空' }, 400);
            const result = await runAtomicBackupImport(archiveBytes);
            return json(result);
          }

          /* ---------- Local SQLite Collections (/api/db/*) ---------- */
          if (path === '/api/db/collections' && m === 'GET') {
            return json({ ok: true, collections: collections.listCollections() });
          }
          if (path === '/api/db-ops/replace' && m === 'POST') {
            const body = await readJsonObject(req);
            if (!Array.isArray(body.collections)) throw new Error('collections 必须为数组');
            const results = collections.replaceCollections(body.collections);
            for (const result of results) {
              broadcast({ type: 'db:changed', collection: result.collection });
            }
            return json({ ok: true, results });
          }
          const dbQuery = path.match(/^\/api\/db\/([^/]+)\/query$/);
          if (dbQuery) {
            const col = safeDecode(dbQuery[1]!);
            if (m === 'POST') {
              const qObj = await readJsonObject(req) as unknown as CollectionQuery;
              return json({ ok: true, ...collections.query(col, qObj) });
            }
            if (m === 'GET') {
              let where: Record<string, unknown> | undefined;
              const rawWhere = url.searchParams.get('where');
              if (rawWhere) {
                const parsed = JSON.parse(rawWhere);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) where = parsed as Record<string, unknown>;
              }
              return json({
                ok: true,
                ...collections.query(col, {
                  q: url.searchParams.get('q') ?? undefined,
                  where,
                  orderBy: url.searchParams.get('orderBy') ?? undefined,
                  order: url.searchParams.get('order') === 'asc' ? 'asc' : 'desc',
                  limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
                  offset: url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : undefined,
                }),
              });
            }
          }
          const dbDoc = path.match(/^\/api\/db\/([^/]+)\/([^/]+)$/);
          if (dbDoc) {
            const col = safeDecode(dbDoc[1]!);
            const docId = safeDecode(dbDoc[2]!);
            if (m === 'GET') {
              const doc = collections.get(col, docId);
              return doc ? json({ ok: true, doc }) : json({ ok: false, error: '文档不存在' }, 404);
            }
            if (m === 'PUT') {
              const b = await readJsonObject(req);
              const payload = ('data' in b && b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : b) as Record<string, unknown>;
              const doc = collections.upsert(col, docId, payload);
              broadcast({ type: 'db:changed', collection: col });
              return json({ ok: true, doc });
            }
            if (m === 'PATCH') {
              const b = await readJsonObject(req);
              const payload = ('data' in b && b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : b) as Record<string, unknown>;
              const doc = collections.update(col, docId, payload, Boolean(b.replace));
              if (!doc) return json({ ok: false, error: '文档不存在' }, 404);
              broadcast({ type: 'db:changed', collection: col });
              return json({ ok: true, doc });
            }
            if (m === 'DELETE') {
              const deleted = collections.remove(col, docId);
              if (deleted) broadcast({ type: 'db:changed', collection: col });
              return json({ ok: true, deleted });
            }
          }
          const dbCol = path.match(/^\/api\/db\/([^/]+)$/);
          if (dbCol) {
            const col = safeDecode(dbCol[1]!);
            if (m === 'POST') {
              const b = await readJsonObject(req);
              if (Array.isArray(b.items)) {
                const items = collections.bulkUpsert(col, b.items as Array<{ id?: string; data: Record<string, unknown> }>);
                broadcast({ type: 'db:changed', collection: col });
                return json({ ok: true, items, count: items.length });
              }
              const payload = ('data' in b && b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : b) as Record<string, unknown>;
              const id = typeof b.id === 'string' && 'data' in b ? b.id : undefined;
              const doc = collections.insert(col, payload, id);
              broadcast({ type: 'db:changed', collection: col });
              return json({ ok: true, doc });
            }
            if (m === 'DELETE') {
              const cleared = collections.clear(col);
              broadcast({ type: 'db:changed', collection: col });
              return json({ ok: true, cleared });
            }
          }

          /* ---------- Local Binary Blob Store (/api/blobs/*) ---------- */
          if (path === '/api/blobs' && m === 'GET') {
            return json({ ok: true, blobs: blobs.list() });
          }
          if (path === '/api/blobs/gc' && m === 'POST') {
            const b = await readJsonObject<{ dryRun?: boolean; minAgeMs?: number }>(req);
            const dryRun = Boolean(b.dryRun);
            const minAgeMs = typeof b.minAgeMs === 'number' && Number.isFinite(b.minAgeMs) ? Math.max(0, b.minAgeMs) : 60_000;
            const res = blobs.gc({ dryRun, minAgeMs });
            if (!dryRun) {
              recordEvent('blob_gc', 'info', res.deleted > 0 ? `手动清理 ${res.deleted} 个孤儿附件，释放 ${res.freedBytes} 字节` : '手动附件扫描完成，无多余孤儿文件');
            }
            return json({ ok: true, ...res });
          }
          if (path === '/api/blobs' && m === 'POST') {
            const ct = (req.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('application/json')) {
              const b = await readJsonObject<{ dataUrl?: string; name?: string }>(req);
              if (typeof b.dataUrl !== 'string' || !b.dataUrl.trim()) return json({ ok: false, error: '缺少 dataUrl' }, 400);
              return json({ ok: true, blob: blobs.putFromDataUrl(b.dataUrl, typeof b.name === 'string' ? b.name : undefined) });
            }
            if (ct.includes('multipart/form-data')) {
              const form = await req.formData();
              const file = form.get('file');
              if (!(file instanceof Blob)) return json({ ok: false, error: '缺少 file 字段' }, 400);
              if (file.size > MAX_BLOB_BYTES) return json({ ok: false, error: '文件超过 24MB 上限' }, 413);
              const bytes = new Uint8Array(await file.arrayBuffer());
              const fname = 'name' in file && typeof (file as File).name === 'string' ? (file as File).name : 'upload.bin';
              return json({ ok: true, blob: blobs.put(bytes, file.type || 'application/octet-stream', fname) });
            }
            const cl = Number(req.headers.get('content-length') || 0);
            if (Number.isFinite(cl) && cl > MAX_BLOB_BYTES) return json({ ok: false, error: '文件超过 24MB 上限' }, 413);
            const bytes = new Uint8Array(await req.arrayBuffer());
            const nameHdr = req.headers.get('x-filename') ? safeDecode(req.headers.get('x-filename')!) : undefined;
            return json({ ok: true, blob: blobs.put(bytes, ct || 'application/octet-stream', nameHdr) });
          }
          const blobDel = path.match(/^\/api\/blobs\/([^/]+)$/);
          if (blobDel && m === 'DELETE') {
            return json({ ok: true, deleted: blobs.remove(safeDecode(blobDel[1]!)) });
          }

          /* ---------- Authorized Scheduled Jobs (/api/jobs/*) ---------- */
          if (path === '/api/jobs' && m === 'GET') {
            return json({ ok: true, jobs: scheduler.list() });
          }
          if (path === '/api/jobs' && m === 'POST') {
            const job = scheduler.createJob(await readJsonObject(req) as unknown as CreateJobInput);
            return json({ ok: true, job });
          }
          const jobAct = path.match(/^\/api\/jobs\/([^/]+)\/(approve|pause|revoke|run|runs)$/);
          if (jobAct) {
            const jobId = safeDecode(jobAct[1]!);
            const act = jobAct[2]!;
            if (act === 'runs' && m === 'GET') return json({ ok: true, runs: scheduler.listRuns(jobId) });
            if (act === 'approve' && m === 'POST') {
              const job = scheduler.approveJob(jobId);
              return job ? json({ ok: true, job }) : json({ ok: false, error: '任务不存在' }, 404);
            }
            if (act === 'pause' && m === 'POST') {
              const job = scheduler.pauseJob(jobId);
              return job ? json({ ok: true, job }) : json({ ok: false, error: '任务不存在' }, 404);
            }
            if (act === 'revoke' && m === 'POST') {
              const job = scheduler.revokeJob(jobId);
              return job ? json({ ok: true, job }) : json({ ok: false, error: '任务不存在' }, 404);
            }
            if (act === 'run' && m === 'POST') {
              const run = await scheduler.runJobNow(jobId);
              return json({ ok: true, run, job: scheduler.get(jobId) });
            }
          }
          const jobItem = path.match(/^\/api\/jobs\/([^/]+)$/);
          if (jobItem) {
            const jobId = safeDecode(jobItem[1]!);
            if (m === 'GET') {
              const job = scheduler.get(jobId);
              return job ? json({ ok: true, job, runs: scheduler.listRuns(jobId) }) : json({ ok: false, error: '任务不存在' }, 404);
            }
            if (m === 'PATCH') {
              const job = scheduler.updateJob(jobId, await readJsonObject(req) as unknown as UpdateJobInput);
              return job ? json({ ok: true, job }) : json({ ok: false, error: '任务不存在' }, 404);
            }
            if (m === 'DELETE') {
              return json({ ok: true, deleted: scheduler.deleteJob(jobId) });
            }
          }
          return json({ ok: false, error: 'Not Found' }, 404);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return json({ ok: false, error: sanitizeAllSecrets(msg) }, 400);
        }
      }
      if ((path === '/' || path === '/index.html') && m === 'GET') {
        const authedRoot = isAuth(req, url) || safeTokenEqual(readCookie(req, 'dabaike_auth'), tokenBuf);
        if (!authedRoot) {
          return new Response(UNAUTHORIZED_HTML, {
            status: 401,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Security-Policy': FRONTEND_HTML_CSP,
            },
          });
        }
        const headers: Record<string, string> = {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': FRONTEND_HTML_CSP,
          'Set-Cookie': `dabaike_auth=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
        };
        const htmlPath = join(store.paths.buildLiveDir, 'index.html');
        if (!existsSync(htmlPath)) {
          return new Response(fallbackHtml(token, builder.getState().lastBuildError), { headers });
        }
        const raw = readFileSync(htmlPath, 'utf8');
        const meta = `<meta name="dabaike-token" content="${escapeHtml(token)}" />`;
        const injected = raw.includes('</head>') ? raw.replace('</head>', () => `    ${meta}\n  </head>`) : `${meta}\n${raw}`;
        return new Response(injected, { headers });
      }
      if (path.startsWith('/assets/') && m === 'GET') {
        let relAsset: string;
        try { relAsset = decodeURIComponent(path.slice('/assets/'.length)); } catch { return new Response('Not Found', { status: 404 }); }
        if (!relAsset || relAsset.includes('\0') || relAsset.includes('\\')) return new Response('Not Found', { status: 404 });
        const assetsRoot = join(store.paths.buildLiveDir, 'assets');
        const target = resolve(assetsRoot, relAsset);
        if (!isInsideDir(target, assetsRoot) || !existsSync(target) || !statSync(target).isFile()) return new Response('Not Found', { status: 404 });
        return new Response(Bun.file(target), {
          headers: { 'Content-Type': MIME[extname(target).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' },
        });
      }
      return new Response('Not Found', { status: 404 });
    },
  });

  const runSilentBlobGc = () => {
    if (stopped || activeRollbacks > 0) return;
    try {
      const res = blobs.gc({ minAgeMs: AUTO_GC_MIN_AGE_MS, dryRun: false });
      if (res.deleted > 0) {
        recordEvent('blob_gc', 'info', `后台自动清理 ${res.deleted} 个超期孤儿附件，释放 ${res.freedBytes} 字节`);
      }
    } catch (err) {
      recordEvent('blob_gc', 'error', `后台附件清理异常：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const bootReady = (async () => {
    if (stopped) return;
    if (!opts.skipBootBuild && existsSync(join(store.paths.growDir, 'ui', 'src', 'main.tsx'))) {
      isBootstrapping = true;
      try { await builder.build('boot'); } finally { isBootstrapping = false; }
    }
    if (stopped) return;
    builder.startWatcher();
    if (!opts.skipScheduler) {
      scheduler.start();
      gcInitialTimer = setTimeout(() => {
        runSilentBlobGc();
        if (!stopped) {
          gcIntervalTimer = setInterval(runSilentBlobGc, AUTO_GC_INTERVAL_MS);
        }
      }, AUTO_GC_INITIAL_DELAY_MS);
    }
    if (!opts.skipWarmup) loop.warmup();
  })();

  const stop = async () => {
    stopped = true;
    if (gcInitialTimer) { clearTimeout(gcInitialTimer); gcInitialTimer = null; }
    if (gcIntervalTimer) { clearInterval(gcIntervalTimer); gcIntervalTimer = null; }
    scheduler.stop();
    builder.stopWatcher();
    try {
      await codegBridge.stop();
    } finally {
      await loop.dispose();
      for (const ws of sockets) try { ws.close(); } catch { /* ignore */ }
      sockets.clear();
      for (const ws of codegSockets) try { ws.close(); } catch { /* ignore */ }
      codegSockets.clear();
      server.stop(true);
      collections.close();
      blobs.close();
      snapshots.close();
      memory.close();
      store.close();
    }
  };

  return {
    server,
    port: server.port,
    token,
    get store() { return store; },
    get memory() { return memory; },
    get snapshots() { return snapshots; },
    get collections() { return collections; },
    get blobs() { return blobs; },
    get agents() { return agents; },
    get scheduler() { return scheduler; },
    get codegBridge() { return codegBridge; },
    builder,
    get loop() { return loop; },
    bootReady,
    stop,
  };
}

const isDirectMain =
  import.meta.main ||
  (process.platform === 'win32' &&
    typeof process.argv[1] === 'string' &&
    resolve(process.argv[1]).toLowerCase() === resolve(import.meta.path).toLowerCase());

if (isDirectMain) {
  const app = startCoreServer();
  console.log(`[BAIJING] Core listening on http://127.0.0.1:${app.port}/?token=${app.token}`);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void app.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
