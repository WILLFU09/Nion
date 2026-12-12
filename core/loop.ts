import { AsyncLocalStorage } from 'node:async_hooks';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import type { BrainAdapter, BrainAttachment, BrainEvent, BrainModelInfo, BrainPromptInput, ToolRunner } from '../grow/brains/types';
import type { AgentProfile, AgentStore } from './agents';
import type { BlobStore } from './blobs';
import type { BuildResult, Builder, QuarantinedModuleInfo } from './builder';
import type { CollectionStore } from './collections';
import type { MemoryManager, RecallResult } from './memory';
import {
  brainIdToBuiltinProviderId,
  buildProviderRouteChain,
  buildUnifiedModelsResponse,
  fingerprintProviderProfile,
  instantiateProviderAdapter,
  isAcpProviderKind,
  mergeDiscoveredModelEntries,
  probeProviderRuntimeStatus,
  PROVIDER_PRESETS,
  providerHasCapability,
  providerKindToBrainId,
  sanitizeSecretsText,
  selectProviderModel,
  testProviderConnection,
  toPublicProviderProfile,
  type ProviderPresetMeta,
  type ProviderModelEntry,
  type ProviderProfile,
  type ProviderTestResult,
  type PublicProviderProfile,
  type UnifiedModelsResponse,
} from './providers';
import type { SnapshotManager, SnapshotMeta } from './snapshot';
import type { BrainId, EffortLevel, Store, WorkspacePaths } from './store';
import { checkReadPath, countLineDiff, isInsideDir } from './tools';

const ALL_BRAIN_IDS: readonly BrainId[] = ['antigravity', 'gemini', 'openai', 'anthropic'];

export interface PointTargetInput { id?: string; moduleId?: string; title?: string; filePath?: string; kvKeys?: string[]; collections?: string[]; }
export interface GrowTargetInput {
  nodeId: string;
  title?: string;
  kind?: 'placeholder' | 'live_widget' | 'module';
  width?: number;
  height?: number;
}
export interface WiredContextNode {
  id: string;
  kind: string;
  title: string;
  summary?: string;
  filePath?: string;
  kvKeys?: string[];
  collections?: string[];
  projectPath?: string;
}
export interface WiredContextInput {
  scopeKeys?: string[];
  nodes?: WiredContextNode[];
}
export interface ChatAttachmentInput extends BrainAttachment {
  id?: string;
  url?: string;
  hash?: string;
  textContent?: string;
}
export interface PersistedAttachmentMeta {
  id: string;
  kind: 'file' | 'image';
  name: string;
  mimeType?: string;
  hash?: string;
  url?: string;
  path?: string;
}
export interface ChatRequest {
  sessionId?: string;
  agentId?: string;
  text: string;
  attachments?: ChatAttachmentInput[];
  pointTarget?: PointTargetInput;
  growTarget?: GrowTargetInput;
  wiredContext?: WiredContextInput;
  providerId?: string;
  model?: string;
  effort?: EffortLevel;
}
export interface CollaborateRequest extends ChatRequest {
  agentIds?: string[];
}

interface StartedTurn {
  sessionId: string;
  turnId: string;
  messageId: string;
  snapshotId: string;
  snapshotDurationMs: number;
}

type GrowStatusUpdate =
  | { phase: 'weaving'; message: string }
  | { phase: 'building' | 'healing' | 'done' }
  | { phase: 'quarantined'; quarantinedModules: QuarantinedModuleInfo[] }
  | { phase: 'error'; error: string };
type ReportGrowStatus = (update: GrowStatusUpdate) => void;

interface TurnResult {
  fullText: string;
  hadError: boolean;
  error?: string;
  build?: BuildResult;
  healedByProvider?: ProviderProfile;
  healedByModel?: string;
}
export interface ActiveSessionRun {
  sessionId: string;
  brainSessionId?: string;
  agent?: AgentProfile;
  wiredContext?: WiredContextInput;
  fallbackFrom?: string;
  turnId: string;
  abort: AbortController;
  brain: BrainAdapter | null;
  providerId?: string;
  model?: string;
  effort?: EffortLevel;
  streaming: boolean;
  startedAt: number;
  promise: Promise<void>;
}
export interface AsyncMutex {
  runExclusive<T>(fn: () => Promise<T> | T): Promise<T>;
  isLocked(): boolean;
  pendingCount(): number;
}

/** 轻量 FIFO 异步互斥锁，仅用于保护写入 grow/ 与触发影子编译的临界区 */
export function createAsyncMutex(): AsyncMutex {
  let locked = false;
  const waiters: Array<() => void> = [];
  return {
    isLocked: () => locked,
    pendingCount: () => waiters.length,
    async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
      if (locked) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      locked = true;
      try {
        return await fn();
      } finally {
        const next = waiters.shift();
        if (next) {
          next();
        } else {
          locked = false;
        }
      }
    },
  };
}
export interface AgentReportRecord {
  agentId: string;
  name: string;
  role: string;
  brain: BrainId;
  model: string;
  status: 'done' | 'error';
  output: string;
  error?: string;
  elapsedMs: number;
  fallbackFrom?: string;
}
export interface BrainTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  exact: boolean;
}

export type TimelineSegment =
  | { kind: 'thought'; text: string; durationMs: number }
  | {
      kind: 'tool';
      id: string;
      name: string;
      phase: 'end';
      ok: boolean;
      summary?: string;
      targetFile?: string;
      addedLines?: number;
      removedLines?: number;
      durationMs: number;
    }
  | { kind: 'text'; text: string };

export interface TurnMetrics {
  totalMs: number;
  ttftMs: number;
  thoughtMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  exactTokens: boolean;
  model: string;
  brain: BrainId;
  providerId?: string;
  providerName?: string;
}

export interface AskBrainInput {
  prompt: string;
  systemPrompt?: string;
  providerId?: string;
  model?: string;
  brain?: BrainId;
  agentId?: string;
  effort?: EffortLevel;
  attachments?: ChatAttachmentInput[];
  signal: AbortSignal;
}

/** 轻量 CJK + 英文/代码 BPE 近似 Token 估算器（当大脑未返回精确 usage 时兜底） */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let words = 0;
  let inWord = false;
  let symbols = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) {
      cjk += 1;
      inWord = false;
    } else if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      if (!inWord) { words += 1; inWord = true; }
    } else {
      inWord = false;
      if (c > 32) symbols += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.85 + words * 1.3 + symbols * 0.4));
}

function extractToolTargetFile(input: unknown, summary?: string): string | undefined {
  const cleanRel = (raw: string): string => {
    const s = raw.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
    const growIdx = s.toLowerCase().lastIndexOf('/grow/');
    if (growIdx >= 0) return s.slice(growIdx + 1);
    return s.length > 96 ? basename(s) : s;
  };
  if (input && typeof input === 'object') {
    const rec = input as Record<string, unknown>;
    for (const key of ['path', 'filePath', 'file_path', 'TargetFile', 'AbsolutePath', 'file', 'DirectoryPath', 'SearchPath']) {
      if (typeof rec[key] === 'string' && rec[key]!.trim()) return cleanRel(rec[key]!);
    }
  }
  if (typeof summary === 'string' && summary.trim()) {
    const m = /(?:已写入|已更新|已读取|已修改)\s+([^\s(]+)/.exec(summary);
    if (m?.[1]) return cleanRel(m[1]);
  }
  return undefined;
}

function extractToolLineDiff(input: unknown, summary?: string): { addedLines?: number; removedLines?: number } {
  if (typeof summary === 'string') {
    const m = /\(\+(\d+)\s+-(\d+)\)/.exec(summary);
    if (m) return { addedLines: Number(m[1]), removedLines: Number(m[2]) };
  }
  if (input && typeof input === 'object') {
    const rec = input as Record<string, unknown>;
    const target = typeof rec.target === 'string' ? rec.target : typeof rec.TargetContent === 'string' ? rec.TargetContent : null;
    const replacement = typeof rec.replacement === 'string' ? rec.replacement : typeof rec.ReplacementContent === 'string' ? rec.ReplacementContent : null;
    if (target !== null && replacement !== null) {
      const d = countLineDiff(target, replacement);
      return { addedLines: d.added, removedLines: d.removed };
    }
  }
  return {};
}

function createTurnTracker() {
  const startedAt = performance.now();
  let ttftMs: number | null = null;
  let activeThoughtStart: number | null = null;
  let toolSeq = 0;
  const timeline: TimelineSegment[] = [];
  const pendingTools: Array<{ id: string; name: string; input?: unknown; targetFile?: string; startedAt: number }> = [];

  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cachedTokens = 0;
  let hasUsage = false;
  let allExact = true;

  const markFirstResponse = () => {
    if (ttftMs === null) ttftMs = Math.max(1, Math.round(performance.now() - startedAt));
  };

  const closeThought = () => {
    if (activeThoughtStart !== null) {
      const last = timeline[timeline.length - 1];
      if (last && last.kind === 'thought') {
        last.durationMs = Math.max(1, Math.round(performance.now() - activeThoughtStart));
      }
      activeThoughtStart = null;
    }
  };

  return {
    startedAt,
    onThought(text: string) {
      markFirstResponse();
      const now = performance.now();
      const last = timeline[timeline.length - 1];
      if (last && last.kind === 'thought') {
        last.text += text;
        if (activeThoughtStart !== null) {
          last.durationMs = Math.max(1, Math.round(now - activeThoughtStart));
        }
      } else {
        activeThoughtStart = now;
        timeline.push({ kind: 'thought', text, durationMs: 0 });
      }
    },
    onDelta(text: string) {
      markFirstResponse();
      closeThought();
      const last = timeline[timeline.length - 1];
      if (last && last.kind === 'text') {
        last.text += text;
      } else {
        timeline.push({ kind: 'text', text });
      }
    },
    onToolStart(name: string, input?: unknown) {
      markFirstResponse();
      closeThought();
      const id = `tl_${Date.now().toString(36)}_${++toolSeq}`;
      const targetFile = extractToolTargetFile(input);
      pendingTools.push({ id, name, input, targetFile, startedAt: performance.now() });
      return { id, targetFile };
    },
    onToolEnd(name: string, ok: boolean, summary?: string) {
      closeThought();
      let idx = pendingTools.findIndex((p) => p.name === name);
      if (idx < 0 && pendingTools.length > 0) idx = 0;
      const started = idx >= 0 ? pendingTools.splice(idx, 1)[0]! : null;
      const id = started?.id ?? `tl_${Date.now().toString(36)}_${++toolSeq}`;
      const durationMs = started ? Math.max(1, Math.round(performance.now() - started.startedAt)) : 0;
      const targetFile = started?.targetFile ?? extractToolTargetFile(started?.input, summary);
      const diff = extractToolLineDiff(started?.input, summary);
      const seg: TimelineSegment = {
        kind: 'tool',
        id,
        name,
        phase: 'end',
        ok,
        ...(summary ? { summary } : {}),
        ...(targetFile ? { targetFile } : {}),
        ...(diff.addedLines !== undefined ? { addedLines: diff.addedLines } : {}),
        ...(diff.removedLines !== undefined ? { removedLines: diff.removedLines } : {}),
        durationMs,
      };
      timeline.push(seg);
      return { id, durationMs, targetFile, ...diff };
    },
    ensureTextFallback(fullText: string) {
      if (!fullText.trim()) return;
      if (!timeline.some((s) => s.kind === 'text' && s.text.trim())) {
        closeThought();
        timeline.push({ kind: 'text', text: fullText });
      }
    },
    recordUsage(usage: BrainTokenUsage | undefined, fallbackInText: string, fallbackOutText: string, imageCount = 0) {
      hasUsage = true;
      if (usage && Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens)) {
        const inTok = Math.max(0, Math.round(usage.inputTokens));
        const outTok = Math.max(0, Math.round(usage.outputTokens));
        const totTok = Number.isFinite(usage.totalTokens) && usage.totalTokens > 0 ? Math.round(usage.totalTokens) : inTok + outTok;
        inputTokens += inTok;
        outputTokens += outTok;
        totalTokens += totTok;
        if (typeof usage.cachedTokens === 'number' && usage.cachedTokens > 0) {
          cachedTokens += Math.round(usage.cachedTokens);
        }
        if (!usage.exact) allExact = false;
      } else {
        const estIn = estimateTextTokens(fallbackInText) + imageCount * 1100;
        const estOut = estimateTextTokens(fallbackOutText);
        inputTokens += estIn;
        outputTokens += estOut;
        totalTokens += estIn + estOut;
        allExact = false;
      }
    },
    finalize(
      brain: BrainId,
      model: string,
      transformText: (s: string) => string,
      providerMeta?: { providerId?: string; providerName?: string }
    ): { timeline: TimelineSegment[]; metrics: TurnMetrics } {
      closeThought();
      const totalMs = Math.max(1, Math.round(performance.now() - startedAt));
      const finalTimeline = timeline.map((seg) =>
        seg.kind === 'text' ? { ...seg, text: transformText(seg.text) } : seg
      );
      let thoughtMs = 0;
      for (const seg of finalTimeline) {
        if (seg.kind === 'thought') thoughtMs += seg.durationMs;
      }
      const metrics: TurnMetrics = {
        totalMs,
        ttftMs: ttftMs ?? totalMs,
        thoughtMs,
        inputTokens,
        outputTokens,
        totalTokens,
        ...(cachedTokens > 0 ? { cachedTokens } : {}),
        exactTokens: hasUsage && allExact,
        model,
        brain,
        ...(providerMeta?.providerId ? { providerId: providerMeta.providerId } : {}),
        ...(providerMeta?.providerName ? { providerName: providerMeta.providerName } : {}),
      };
      return { timeline: finalTimeline, metrics };
    },
  };
}

type TurnTracker = ReturnType<typeof createTurnTracker>;

const LOCAL_IMG_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};
const BLOB_URL_HASH_RE = /^\/api\/blobs\/([a-f0-9]{64})$/i;
const RAW_HASH_RE = /^[a-f0-9]{64}$/i;
const MAX_INGEST_IMAGE_BYTES = 24 * 1024 * 1024;

function ingestOneDiskImage(rawPath: string, blobs: BlobStore, paths: WorkspacePaths): { hash: string; url: string; filename: string } | null {
  const chk = checkReadPath(rawPath, paths);
  if (!chk.ok) return null;
  const mime = LOCAL_IMG_EXT_MIME[extname(chk.abs).toLowerCase()];
  if (!mime || !existsSync(chk.abs)) return null;
  try {
    const st = statSync(chk.abs);
    if (!st.isFile() || st.size === 0 || st.size > MAX_INGEST_IMAGE_BYTES) return null;
    const saved = blobs.put(new Uint8Array(readFileSync(chk.abs)), mime, basename(chk.abs));
    return { hash: saved.hash, url: saved.url, filename: basename(chk.abs) };
  } catch {
    return null;
  }
}

/**
 * 扫描 AI 输出正文（自动跳过 ``` 代码块）中的本地磁盘图片引用（Markdown 图片或裸绝对路径），
 * 经安全校验后自动转存为 /api/blobs/<hash>，使会话气泡直接展开高清大图。
 */
export function ingestLocalImagesInText(text: string, blobs: BlobStore | undefined, paths: WorkspacePaths): string {
  if (!text || !blobs) return text;
  const segments = text.split(/(```[\s\S]*?```)/g);
  const transformed = segments.map((seg, idx) => {
    if (idx % 2 === 1) return seg; // Inside fenced code block: preserve verbatim

    // Pass 1: Markdown image links ![alt](localPath)
    let out = seg.replace(/!\[([^\]]*)\]\(([^)\r\n]+)\)/g, (full, alt: string, rawTarget: string) => {
      const target = rawTarget.trim().replace(/^<|>$/g, '');
      if (/^(?:https?:|data:|\/api\/blobs\/)/i.test(target)) return full;
      const hit = ingestOneDiskImage(target, blobs, paths);
      if (!hit) return full;
      return `![${alt || hit.filename}](${hit.url})`;
    });

    // Pass 2: Bare local image paths in prose paragraphs
    const paragraphs = out.split(/\n{2,}/);
    const nextParagraphs = paragraphs.map((para) => {
      const embeddedHashes = new Set<string>();
      for (const m of para.matchAll(/!\[[^\]]*\]\(\/api\/blobs\/([a-f0-9]{64})\)/gi)) {
        embeddedHashes.add(m[1]!.toLowerCase());
      }
      const toAppend: Array<{ hash: string; url: string; filename: string }> = [];
      const seenAppend = new Set<string>();
      const tryPath = (candidate: string) => {
        const hit = ingestOneDiskImage(candidate, blobs, paths);
        if (!hit || embeddedHashes.has(hit.hash) || seenAppend.has(hit.hash)) return;
        seenAppend.add(hit.hash);
        toAppend.push(hit);
      };

      // Quoted/backticked paths (may contain spaces)
      const quotedRe = /[`"']((?:file:\/\/\/?)?(?:[a-zA-Z]:[\\/]|\/(?:tmp|var|home|Users|mnt|opt)\/)[^`"'<>|\r\n]+?\.(?:png|jpe?g|webp|gif|avif))[`"']/gi;
      for (const m of para.matchAll(quotedRe)) tryPath(m[1]!);

      // Unquoted absolute paths
      const bareRe = /(?<![a-zA-Z0-9_/.:-])((?:file:\/\/\/?)?(?:[a-zA-Z]:[\\/]|\/(?:tmp|var|home|Users|mnt|opt)\/)[^\s"'`<>|)\]]+?\.(?:png|jpe?g|webp|gif|avif))(?=$|[\s"'`<>|)\],.;:!?，。！？；：])/gi;
      for (const m of para.matchAll(bareRe)) tryPath(m[1]!);

      if (toAppend.length === 0) return para;
      const mdBlocks = toAppend.map((h) => `![${h.filename}](${h.url})`).join('\n\n');
      return `${para}\n\n${mdBlocks}`;
    });
    return nextParagraphs.join('\n\n');
  });
  return transformed.join('');
}

/** Content-hash grow/ code fingerprint (covers ui/ and brains/, immune to coarse mtime & same-length edits). */
function fingerprintGrowCode(growDir: string): string {
  const out: string[] = [];
  const hashFile = (abs: string, rel: string) => {
    try { out.push(`${rel}:${Bun.hash(readFileSync(abs)).toString(36)}`); } catch { /* ignore */ }
  };
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.isSymbolicLink()) continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) hashFile(abs, relative(growDir, abs).replace(/\\/g, '/'));
    }
  };
  const html = join(growDir, 'ui', 'index.html');
  if (existsSync(html)) hashFile(html, 'ui/index.html');
  walk(join(growDir, 'ui', 'src'));
  walk(join(growDir, 'brains'));
  return out.sort().join('|');
}

function fingerprintBrains(growDir: string): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.isSymbolicLink()) continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && !/\.test\.[cm]?tsx?$/i.test(ent.name)) {
        try { out.push(`${relative(growDir, abs).replace(/\\/g, '/')}:${Bun.hash(readFileSync(abs)).toString(36)}`); } catch { /* ignore */ }
      }
    }
  };
  walk(join(growDir, 'brains'));
  return out.sort().join('|');
}

const WRITE_GROW_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);

const MEMORY_DISTILL_KEYWORD_RE = /记住|偏好|规矩|不要|禁止|以后|总是|习惯|路径|账号|项目|叫做|喜欢|讨厌/i;
const FAILOVER_ELIGIBLE_ERROR_RE =
  /429|rate[\s_-]*limit|quota|exhaust|capacity|overload|too many requests|resource_exhausted|timed?\s*out|unavailable|限流|配额|额度|超限|繁忙/i;
const ECO_EFFORT_CODE_OR_REFACTOR_RE =
  /重构|改造|编写|写一个|创建组件|新建模块|组件|模块|修复|修一下|编译|报错|架构|实现|开发|代码|函数|接口|算法|性能优化|单元测试|bug|debug|refactor|implement|typescript|tsx|jsx|react|tailwind|sqlite|rust/i;

/**
 * 后台记忆蒸馏 0 成本预筛：
 * - 带 pointTarget / growTarget 的局部 UI 微调回合直接跳过；
 * - 去空白 < 12 字符且不含记忆意图的寒暄/短指令直接跳过，避免后台无谓拉起子进程。
 */
export function shouldRunMemoryDistill(
  text: string,
  finalText: string,
  req?: Pick<ChatRequest, 'pointTarget' | 'growTarget'>,
): boolean {
  if (!finalText || !finalText.trim()) return false;
  if (req?.pointTarget || req?.growTarget) return false;
  const compactUser = (text ?? '').replace(/\s+/g, '');
  if (!compactUser) return false;
  if (compactUser.length < 12 && !MEMORY_DISTILL_KEYWORD_RE.test(text)) {
    return false;
  }
  return true;
}

/**
 * 识别可触发跨通道无感换班的限流、配额耗尽、超时或容量过载错误。
 */
export function isFailoverEligibleError(msg?: unknown): boolean {
  if (!msg) return false;
  const text = msg instanceof Error ? msg.message : typeof msg === 'string' ? msg : String(msg);
  return FAILOVER_ELIGIBLE_ERROR_RE.test(text);
}

/**
 * 判断当轮是否为可自动省流挂挡（优先协商 low / medium）的轻量短问答。
 */
export function isLightweightEcoTurn(
  req: Pick<ChatRequest, 'text' | 'effort' | 'attachments' | 'pointTarget' | 'growTarget' | 'wiredContext'>,
): boolean {
  if (req.effort) return false;
  if (req.attachments?.length) return false;
  if (req.pointTarget || req.growTarget) return false;
  if (req.wiredContext?.nodes?.length) return false;
  const trimmed = (req.text ?? '').trim();
  if (!trimmed || trimmed.length >= 60) return false;
  return !ECO_EFFORT_CODE_OR_REFACTOR_RE.test(trimmed);
}

function formatCollectionSchemaNote(sum: unknown): string {
  const extra = sum as { schemaHint?: string; fieldSchema?: Record<string, string> } | null | undefined;
  if (!extra || typeof extra !== 'object') return '';
  if (typeof extra.schemaHint === 'string' && extra.schemaHint.trim()) {
    return `；${extra.schemaHint.trim()}`;
  }
  if (extra.fieldSchema && typeof extra.fieldSchema === 'object') {
    const entries = Object.entries(extra.fieldSchema)
      .filter(([, v]) => typeof v === 'string' && v.trim())
      .map(([k, v]) => `${k}[${v}]`);
    if (entries.length > 0) {
      return `；存量字段结构: ${entries.join(', ')} — 修改模块时必须兼容既有字段与历史类型`;
    }
  }
  return '';
}

export function createLoop(deps: {
  store: Store; memory: MemoryManager; snapshots: SnapshotManager; builder: Pick<Builder, 'build'>; tools: ToolRunner;
  collections?: CollectionStore;
  blobs?: BlobStore;
  agents?: AgentStore;
  growWriteMutex?: AsyncMutex;
  broadcast: (event: Record<string, unknown>) => void;
  onEvent?: (subsystem: 'brain' | 'builder' | 'memory', level: 'info' | 'warn' | 'error', message: string) => void;
  adapterOverride?: Partial<Record<BrainId, BrainAdapter>>;
  providerAdapterOverride?: Record<string, BrainAdapter>;
}) {
  const { store, memory, snapshots, builder, tools, collections, blobs, agents, broadcast, onEvent } = deps;
  const providerAdapters = new Map<string, { fp: string; adapter: BrainAdapter; isOverride: boolean }>();
  const providerAdapterLoading = new Map<string, Promise<BrainAdapter>>();
  const sessionLastProvider = new Map<string, string>();
  const providerSeenMsgCount = new Map<string, number>();
  const botToolContext = new AsyncLocalStorage<{ agent: AgentProfile; scopeKeys: string[]; readOnly: boolean }>();
  let disposed = false;
  const disposeAbort = new AbortController();
  const activeRuns = new Map<string, ActiveSessionRun>();
  const sessionOpQueues = new Map<string, Promise<void>>();
  const growWriteMutex = deps.growWriteMutex ?? createAsyncMutex();
  let growWriteDepth = 0;
  let turnSeq = 0;
  let summaryEpoch = 0;
  let summaryCache: { ts: number; data: Awaited<ReturnType<typeof fetchSummary>> } | null = null;
  let summaryInFlight: Promise<Awaited<ReturnType<typeof fetchSummary>>> | null = null;
  let providerStatusEpoch = 0;
  let providerStatusCache: { ts: number; data: PublicProviderProfile[] } | null = null;
  let providerStatusInFlight: Promise<PublicProviderProfile[]> | null = null;
  const providerMeasurements = new Map<string, {
    ts: number;
    fingerprint: string;
    status: Pick<PublicProviderProfile, 'available' | 'statusDetail' | 'latencyMs' | 'connectionState'>;
  }>();
  const agyModelsMemo = new Map<string, { ts: number; fingerprint: string; models: ProviderModelEntry[] }>();
  let brainVersion = 0;
  let brainReloadCount = 0;
  let lastBrainsFp = fingerprintBrains(store.paths.growDir);
  let pendingBrainReload = false;
  let reloadInFlight: Promise<{ reloaded: boolean; reloadCount: number }> | null = null;
  let activeHotBrainsDir: string | null = null;

  const sanitizeError = (msg: string): string => sanitizeSecretsText(msg, store.getAllSecrets());

  function startGrowStatus(
    req: ChatRequest, sessionId: string, turnId: string, snapshot: SnapshotMeta, snapshotDurationMs: number, agent?: AgentProfile
  ): ReportGrowStatus | undefined {
    if (!req.growTarget && !req.pointTarget && !agent?.capabilities.canvasGrow) return;
    const botName = agent?.name || '造物 Bot';
    const fields = {
      type: 'grow:status', sessionId, turnId, botName,
      targetNodeId: req.growTarget?.nodeId ?? req.pointTarget?.moduleId,
      targetTitle: req.growTarget?.title ?? req.pointTarget?.title,
      snapshotId: snapshot.id,
      snapshotDurationMs,
    };
    let finished = false;
    const report: ReportGrowStatus = (update) => {
      if (finished) return;
      finished = update.phase === 'done' || update.phase === 'quarantined' || update.phase === 'error';
      broadcast({ ...fields, ...update });
    };
    report({ phase: 'weaving', message: `${botName} 正在编织组件 · ${snapshotDurationMs}ms 快照已就绪` });
    return report;
  }

  function finishGrowStatus(report: ReportGrowStatus | undefined, { hadError, error, build }: TurnResult) {
    if (!report) return;
    if (hadError || build?.ok === false) {
      report({ phase: 'error', error: sanitizeError(error || build?.error || '组件生长失败') });
    } else if (build?.quarantinedModules?.length) {
      report({
        phase: 'quarantined',
        quarantinedModules: build.quarantinedModules.map((mod) => ({ ...mod, error: sanitizeError(mod.error) })),
      });
    } else {
      report({ phase: 'done' });
    }
  }

  const getActiveBrainsDirInternal = () =>
    brainVersion > 0 && activeHotBrainsDir && existsSync(activeHotBrainsDir)
      ? activeHotBrainsDir
      : join(store.paths.growDir, 'brains');

  async function runWithGrowWriteLock<T>(fn: () => Promise<T> | T): Promise<T> {
    return growWriteMutex.runExclusive(async () => {
      growWriteDepth += 1;
      try {
        return await fn();
      } finally {
        growWriteDepth -= 1;
      }
    });
  }

  const guardedTools: ToolRunner = {
    definitions: () => {
      const access = botToolContext.getStore();
      if (!access) return tools.definitions();
      return tools.definitions().filter((tool) =>
        tool.name !== 'memory_read_episode' &&
        (access.agent.capabilities.memorySearch || tool.name !== 'memory_search') &&
        (!access.readOnly || !WRITE_GROW_TOOLS.has(tool.name))
      );
    },
    execute: (name, args) => {
      const access = botToolContext.getStore();
      if (access && (name === 'memory_read_episode' ||
        (name === 'memory_search' && !access.agent.capabilities.memorySearch) ||
        (access.readOnly && WRITE_GROW_TOOLS.has(name)))) {
        return Promise.resolve({ ok: false, output: '当前 Bot 的权限不允许使用此工具' });
      }
      if (access && name === 'memory_search') {
        const requested = typeof args.scopeKey === 'string' ? args.scopeKey.trim() : '';
        const scopeKey = requested || access.agent.memoryScopeKey;
        if (!access.scopeKeys.includes(scopeKey)) {
          return Promise.resolve({ ok: false, output: '当前 Bot 无权查询该记忆作用域' });
        }
        return tools.execute(name, { ...args, scopeKey, includeTypes: ['capsule'] });
      }
      if (WRITE_GROW_TOOLS.has(name)) {
        return runWithGrowWriteLock(() => tools.execute(name, args));
      }
      return tools.execute(name, args);
    },
  };

  function hasOtherActiveRun(excludeSessionId?: string): boolean {
    for (const [sid] of activeRuns) {
      if (!excludeSessionId || sid !== excludeSessionId) return true;
    }
    return false;
  }

  function hasAnyStreamingRun(excludeSessionId?: string): boolean {
    for (const [sid, run] of activeRuns) {
      if ((!excludeSessionId || sid !== excludeSessionId) && run.streaming) return true;
    }
    return false;
  }

  function materializeHotBrainsDir(version: number): string {
    const hotRoot = join(store.paths.dataDir, 'brains-hot');
    const dir = join(hotRoot, `v${version}_${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const srcBrains = join(store.paths.growDir, 'brains');
    const copyTree = (src: string, dest: string) => {
      if (!existsSync(src)) return;
      mkdirSync(dest, { recursive: true });
      for (const ent of readdirSync(src, { withFileTypes: true })) {
        if (ent.isSymbolicLink() || ent.name === 'node_modules' || /\.test\.[cm]?tsx?$/i.test(ent.name)) continue;
        const s = join(src, ent.name);
        const d = join(dest, ent.name);
        if (ent.isDirectory()) copyTree(s, d);
        else if (ent.isFile()) copyFileSync(s, d);
      }
    };
    copyTree(srcBrains, dir);
    return dir;
  }

  function cleanupOldHotBrains(keepDir?: string | null): void {
    const hotRoot = join(store.paths.dataDir, 'brains-hot');
    if (!existsSync(hotRoot)) return;
    try {
      for (const ent of readdirSync(hotRoot, { withFileTypes: true })) {
        const abs = join(hotRoot, ent.name);
        if (keepDir && abs.toLowerCase() === keepDir.toLowerCase()) continue;
        try { rmSync(abs, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  /** 按 sessionId 独立串行化同会话生命周期切换（startChat / steer / cancel），不同 sessionId 完全并发零阻塞 */
  function serializeSessionOp<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = sessionOpQueues.get(sessionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(() => undefined, () => undefined);
    sessionOpQueues.set(sessionId, settled);
    settled.finally(() => {
      if (sessionOpQueues.get(sessionId) === settled) {
        sessionOpQueues.delete(sessionId);
      }
    });
    return run;
  }

  function isOverrideProvider(profileId: string): boolean {
    if (deps.providerAdapterOverride?.[profileId]) return true;
    if (!deps.adapterOverride) return false;
    return (
      (profileId === brainIdToBuiltinProviderId('antigravity') && Boolean(deps.adapterOverride.antigravity)) ||
      (profileId === brainIdToBuiltinProviderId('openai') && Boolean(deps.adapterOverride.openai)) ||
      (profileId === brainIdToBuiltinProviderId('anthropic') && Boolean(deps.adapterOverride.anthropic)) ||
      (profileId === brainIdToBuiltinProviderId('gemini') && Boolean(deps.adapterOverride.gemini))
    );
  }

  function isRouteCandidateEligible(profile: ProviderProfile): boolean {
    if (!profile.enabled) return false;
    if (deps.providerAdapterOverride?.[profile.id]) return true;
    if (!deps.adapterOverride && !deps.providerAdapterOverride) return true;
    if (isOverrideProvider(profile.id)) return true;
    if (!profile.builtin) return true;
    if (isAcpProviderKind(profile.kind)) return Boolean(profile.binaryPath?.trim());
    if (profile.category === 'local_llm') return true;
    return Boolean(profile.apiKey?.trim());
  }

  function isAdapterReferencedByActiveRun(adapter: BrainAdapter): boolean {
    for (const run of activeRuns.values()) {
      if (run.brain === adapter) return true;
    }
    return false;
  }

  async function loadProviderAdapter(profile: ProviderProfile): Promise<BrainAdapter> {
    const directOverride = deps.providerAdapterOverride?.[profile.id];
    if (directOverride) {
      const fp = `${fingerprintProviderProfile(profile)}#v${brainVersion}`;
      providerAdapters.set(profile.id, { fp, adapter: directOverride, isOverride: true });
      return directOverride;
    }
    const fp = `${fingerprintProviderProfile(profile)}#v${brainVersion}`;
    const cached = providerAdapters.get(profile.id);
    if (cached && (cached.isOverride || cached.fp === fp)) {
      return cached.adapter;
    }
    const inflight = providerAdapterLoading.get(profile.id);
    if (inflight) return inflight;

    const loading = (async () => {
      if (cached && !cached.isOverride && !isAdapterReferencedByActiveRun(cached.adapter)) {
        providerAdapters.delete(profile.id);
        for (const k of Array.from(providerSeenMsgCount.keys())) {
          if (k.startsWith(`${profile.id}::`)) providerSeenMsgCount.delete(k);
        }
        try { await cached.adapter.dispose?.(); } catch { /* ignore */ }
      }
      const instance = await instantiateProviderAdapter({
        profile,
        growDir: store.paths.growDir,
        repoRoot: store.paths.repoRoot,
        activeBrainsDir: getActiveBrainsDirInternal(),
        brainVersion,
        tools: guardedTools,
        getGlobalConfig: () => {
          const cfg = store.readConfig();
          return { model: cfg.model, effort: cfg.effort };
        },
        adapterOverride: deps.adapterOverride,
      });
      const isOverride = isOverrideProvider(profile.id);
      if (disposed) {
        if (!isOverride) {
          try { await instance.dispose?.(); } catch { /* ignore */ }
        }
        return instance;
      }
      providerAdapters.set(profile.id, { fp, adapter: instance, isOverride });
      return instance;
    })().finally(() => {
      if (providerAdapterLoading.get(profile.id) === loading) {
        providerAdapterLoading.delete(profile.id);
      }
    });

    providerAdapterLoading.set(profile.id, loading);
    return loading;
  }

  function getActiveProviderProfile(cfg = store.readConfig()): ProviderProfile {
    const list = cfg.providers ?? [];
    const activeId = cfg.activeProviderId || brainIdToBuiltinProviderId(cfg.brain);
    const found = list.find((p) => p.id === activeId) ?? list.find((p) => p.id === brainIdToBuiltinProviderId(cfg.brain));
    if (found) return found;
    return {
      id: brainIdToBuiltinProviderId(cfg.brain),
      name: cfg.brain,
      kind: cfg.brain === 'openai' ? 'openai_compat' : cfg.brain === 'anthropic' ? 'anthropic_api' : cfg.brain === 'gemini' ? 'gemini_api' : 'acp_antigravity',
      category: cfg.brain === 'antigravity' ? 'acp_local' : 'api_cloud',
      enabled: true,
      builtin: true,
      updatedAt: new Date().toISOString(),
    };
  }

  async function loadBrain(id: BrainId): Promise<BrainAdapter> {
    const builtinId = brainIdToBuiltinProviderId(id);
    const profile = store.getProvider(builtinId) ?? {
      id: builtinId,
      name: id,
      kind: id === 'openai' ? 'openai_compat' : id === 'anthropic' ? 'anthropic_api' : id === 'gemini' ? 'gemini_api' : 'acp_antigravity',
      category: id === 'antigravity' ? 'acp_local' : 'api_cloud',
      enabled: true,
      builtin: true,
      updatedAt: new Date().toISOString(),
    };
    return loadProviderAdapter(profile);
  }

  async function invalidateProviderCache(providerId?: string): Promise<void> {
    summaryEpoch += 1;
    summaryCache = null;
    summaryInFlight = null;
    providerStatusEpoch += 1;
    providerStatusCache = null;
    providerStatusInFlight = null;

    if (providerId) {
      const entry = providerAdapters.get(providerId);
      if (entry && !entry.isOverride) {
        providerAdapters.delete(providerId);
        for (const k of Array.from(providerSeenMsgCount.keys())) {
          if (k.startsWith(`${providerId}::`)) providerSeenMsgCount.delete(k);
        }
        if (!isAdapterReferencedByActiveRun(entry.adapter)) {
          try { await entry.adapter.dispose?.(); } catch { /* ignore */ }
        }
      }
      return;
    }

    for (const [id, entry] of Array.from(providerAdapters.entries())) {
      if (entry.isOverride) continue;
      providerAdapters.delete(id);
      for (const k of Array.from(providerSeenMsgCount.keys())) {
        if (k.startsWith(`${id}::`)) providerSeenMsgCount.delete(k);
      }
      if (!isAdapterReferencedByActiveRun(entry.adapter)) {
        try { await entry.adapter.dispose?.(); } catch { /* ignore */ }
      }
    }
  }

  function invalidateProviderModels(): void {
    providerStatusEpoch += 1;
    providerStatusCache = null;
    providerStatusInFlight = null;
  }

  async function resolveAvailableBrain(
    preferredBrain: BrainId,
    preferredModel?: string,
    requestedEffort?: EffortLevel,
  ): Promise<{ brainId: BrainId; brain: BrainAdapter; model: string; effort: EffortLevel; fallbackFrom?: string }> {
    const cfg = store.readConfig();
    const defaultModelFor = (id: BrainId): string => {
      if (id === 'openai') return cfg.openaiModel || (cfg.brain === 'openai' ? cfg.model : '');
      if (id === 'anthropic') return cfg.anthropicModel || (cfg.brain === 'anthropic' ? cfg.model : '');
      return cfg.brain === id ? cfg.model : '';
    };
    const candidates: BrainId[] = [preferredBrain, cfg.brain, ...ALL_BRAIN_IDS];
    const tried = new Set<BrainId>();
    for (const id of candidates) {
      if (tried.has(id)) continue;
      tried.add(id);
      const profile = store.getProvider(brainIdToBuiltinProviderId(id));
      if (!profile) continue;
      const isFallback = id !== preferredBrain;
      const selection = selectProviderModel(
        currentModelCatalog(profile),
        !isFallback && preferredModel?.trim() ? preferredModel : defaultModelFor(id),
        cfg.effort,
        requestedEffort,
      );
      if (!selection) continue;
      try {
        const b = await loadProviderAdapter(profile);
        const av = await b.isAvailable();
        if (av.ok) {
          return {
            brainId: id,
            brain: b,
            model: selection.model ?? '',
            effort: selection.effort,
            ...(isFallback ? { fallbackFrom: `${preferredBrain}${preferredModel ? `:${preferredModel}` : ''}` } : {}),
          };
        }
      } catch (err) {
        onEvent?.('brain', 'warn', sanitizeError(`供应商 ${profile.name} 不可用：${err instanceof Error ? err.message : String(err)}`));
      }
    }
    const profile = store.getProvider(brainIdToBuiltinProviderId(preferredBrain));
    if (!profile) throw new Error('没有可用的大脑通道');
    const selection = requireProviderModel(profile, preferredModel?.trim() || defaultModelFor(preferredBrain), cfg.effort, requestedEffort);
    return { brainId: preferredBrain, brain: await loadProviderAdapter(profile), model: selection.model ?? '', effort: selection.effort };
  }

  async function reloadBrainsIfChangedInternal(force = false, excludeSessionId?: string): Promise<{ reloaded: boolean; reloadCount: number }> {
    if (disposed) return { reloaded: false, reloadCount: brainReloadCount };
    const fp = fingerprintBrains(store.paths.growDir);
    if (!force && !pendingBrainReload && fp === lastBrainsFp) {
      return { reloaded: false, reloadCount: brainReloadCount };
    }
    if (hasOtherActiveRun(excludeSessionId) || hasAnyStreamingRun(excludeSessionId)) {
      pendingBrainReload = true;
      return { reloaded: false, reloadCount: brainReloadCount };
    }
    if (reloadInFlight) return reloadInFlight;

    const run = (async () => {
      lastBrainsFp = fp;
      pendingBrainReload = false;
      await Promise.allSettled(Array.from(providerAdapterLoading.values()));
      for (const [id, entry] of Array.from(providerAdapters.entries())) {
        if (entry.isOverride) continue;
        providerAdapters.delete(id);
        try { await entry.adapter.dispose?.(); } catch { /* ignore */ }
      }
      providerSeenMsgCount.clear();
      brainVersion += 1;
      brainReloadCount += 1;
      activeHotBrainsDir = materializeHotBrainsDir(brainVersion);
      cleanupOldHotBrains(activeHotBrainsDir);
      summaryEpoch += 1;
      summaryCache = null;
      summaryInFlight = null;
      providerStatusEpoch += 1;
      providerStatusCache = null;
      providerStatusInFlight = null;
      onEvent?.('brain', 'info', `大脑适配层已热重载（第 ${brainReloadCount} 次）`);
      broadcast({ type: 'brains:reloaded', reloadCount: brainReloadCount });
      return { reloaded: true, reloadCount: brainReloadCount };
    })().finally(() => {
      if (reloadInFlight === run) reloadInFlight = null;
    });

    reloadInFlight = run;
    return run;
  }

  function reloadBrainsIfChanged(force = false): Promise<{ reloaded: boolean; reloadCount: number }> {
    return reloadBrainsIfChangedInternal(force);
  }

  async function getPublicProviderStatus(
    profile: ProviderProfile,
    refresh = false,
    includeSlowCliModels = false,
    allSecrets = store.getAllSecrets(),
  ): Promise<PublicProviderProfile> {
    const isAgy = profile.kind === 'acp_antigravity';
    const fingerprint = fingerprintProviderProfile(profile);
    const versionAtStart = brainVersion;
    const memo = agyModelsMemo.get(profile.id);
    const memoKey = `${fingerprint}#${versionAtStart}`;
    const cachedModels = memo?.fingerprint === memoKey && Date.now() - memo.ts < 5 * 60 * 1000
      ? memo.models
      : undefined;
    const status = await probeProviderRuntimeStatus({
      profile,
      activeBrainsDir: getActiveBrainsDirInternal(),
      brainVersion: versionAtStart,
      refresh,
      allSecrets,
      getAdapter: isAgy ? () => loadProviderAdapter(profile) : undefined,
      cachedModels,
      skipSlowCliModelFetch: isAgy && !includeSlowCliModels,
      onAsyncModelsResolved: isAgy
        ? (entries) => {
            const current = disposed ? null : store.getProvider(profile.id);
            if (current?.enabled && versionAtStart === brainVersion && fingerprintProviderProfile(current) === fingerprint) {
              agyModelsMemo.set(profile.id, { ts: Date.now(), fingerprint: memoKey, models: entries });
              providerStatusCache = null;
            }
          }
        : undefined,
      onProbeWarning: (message) => onEvent?.('brain', 'warn', message),
    });
    const sample = providerMeasurements.get(profile.id);
    const measured = sample?.fingerprint === fingerprint && Date.now() - sample.ts < 45_000;
    if (profile.enabled && status.connectionState === 'unchecked' && measured) {
      return toPublicProviderProfile(profile, { ...status, ...sample.status });
    }
    return toPublicProviderProfile(profile, status);
  }

  async function listPublicProviders(
    refresh = false,
    opts: { includeSlowCliModels?: boolean } = {},
  ): Promise<{
    activeProviderId: string;
    providers: PublicProviderProfile[];
    presets: ProviderPresetMeta[];
  }> {
    const includeSlowCliModels = opts.includeSlowCliModels ?? false;
    const cfg = store.readConfig();
    const activeProviderId = cfg.activeProviderId || brainIdToBuiltinProviderId(cfg.brain);
    if (!refresh && !includeSlowCliModels && providerStatusCache && Date.now() - providerStatusCache.ts < 15_000) {
      return {
        activeProviderId,
        providers: providerStatusCache.data,
        presets: PROVIDER_PRESETS.map((p) => ({ ...p, suggestedModels: p.suggestedModels.map((m) => ({ ...m })) })),
      };
    }
    if (!refresh && !includeSlowCliModels && providerStatusInFlight) {
      const currentEpoch = providerStatusEpoch;
      const data = await providerStatusInFlight;
      if (currentEpoch !== providerStatusEpoch) return listPublicProviders(false, opts);
      return {
        activeProviderId,
        providers: data,
        presets: PROVIDER_PRESETS.map((p) => ({ ...p, suggestedModels: p.suggestedModels.map((m) => ({ ...m })) })),
      };
    }
    if (refresh) providerStatusEpoch += 1;
    const reqEpoch = providerStatusEpoch;
    const secrets = store.getAllSecrets();
    const p = Promise.all((cfg.providers ?? []).map((profile) => getPublicProviderStatus(profile, refresh, includeSlowCliModels, secrets)))
      .then((data) => {
        if (reqEpoch === providerStatusEpoch) {
          providerStatusCache = { ts: Date.now(), data };
        }
        return data;
      })
      .finally(() => {
        if (providerStatusInFlight === p) providerStatusInFlight = null;
      });
    providerStatusInFlight = p;
    const providers = await p;
    if (reqEpoch !== providerStatusEpoch) return listPublicProviders(false, opts);
    return {
      activeProviderId,
      providers,
      presets: PROVIDER_PRESETS.map((pr) => ({ ...pr, suggestedModels: pr.suggestedModels.map((m) => ({ ...m })) })),
    };
  }

  async function testProvider(id: string, signal?: AbortSignal): Promise<ProviderTestResult | null> {
    const profile = store.getProvider(id);
    if (!profile) return null;
    if (!profile.enabled) {
      return { ok: false, latencyMs: 0, detail: '供应商已停用', models: profile.models ?? [], provider: toPublicProviderProfile(profile) };
    }
    const fingerprint = fingerprintProviderProfile(profile);
    const allSecrets = store.getAllSecrets();
    const res = await testProviderConnection({
      profile,
      growDir: store.paths.growDir,
      activeBrainsDir: getActiveBrainsDirInternal(),
      brainVersion,
      allSecrets,
      getAdapter: profile.kind === 'acp_antigravity' ? () => loadProviderAdapter(profile) : undefined,
      signal,
    });
    let latestProfile = store.getProvider(id);
    if (!latestProfile) return null;
    if (!latestProfile.enabled || fingerprintProviderProfile(latestProfile) !== fingerprint) {
      return { ok: false, latencyMs: 0, detail: '供应商配置已改变，请重新测试', models: latestProfile.models ?? [], provider: toPublicProviderProfile(latestProfile) };
    }

    const removed = new Set(latestProfile.removedModelIds);
    const discovered = res.models.filter((model) => !removed.has(model.id));
    const mergedModels = res.ok && discovered.length
      ? mergeDiscoveredModelEntries(discovered, latestProfile.models)
      : latestProfile.models ?? [];
    if (res.ok && discovered.length > 0) {
      // Discovery crosses an I/O boundary. Merge against the current saved settings before committing.
      latestProfile = store.updateProviderModels(id, mergedModels) ?? latestProfile;
    }
    const status = {
      available: res.ok,
      statusDetail: res.detail,
      ...(res.ok && res.latencyMs > 0 ? { latencyMs: res.latencyMs } : {}),
      ...(!isAcpProviderKind(profile.kind) && res.latencyMs > 0
        ? { connectionState: res.ok ? 'reachable' as const : 'unreachable' as const }
        : {}),
    };
    if (status.connectionState) providerMeasurements.set(id, { ts: Date.now(), fingerprint, status });
    invalidateProviderModels();
    const publicProfile = toPublicProviderProfile(latestProfile, { ...status, models: mergedModels });
    return {
      ...res,
      models: publicProfile.models,
      provider: publicProfile,
    };
  }

  async function getUnifiedModels(refresh = false): Promise<UnifiedModelsResponse> {
    const { providers } = await listPublicProviders(refresh, { includeSlowCliModels: true });
    const cfg = store.readConfig();
    const activeProviderId = cfg.activeProviderId || brainIdToBuiltinProviderId(cfg.brain);
    const activeProv = providers.find((p) => p.id === activeProviderId);
    const activeModelId = cfg.model || activeProv?.defaultModel || '';
    return buildUnifiedModelsResponse({
      activeProviderId,
      activeModelId,
      effort: cfg.effort,
      favoriteModels: cfg.favoriteModels,
      publicProviders: providers,
      removedModelsByProvider: new Map((cfg.providers ?? []).map((provider) => [provider.id, provider.removedModelIds ?? []])),
    });
  }

  async function fetchSummary() {
    const models: BrainModelInfo[] = [];
    const availability: Record<BrainId, { ok: boolean; reason?: string; detail?: string }> = {
      antigravity: { ok: false },
      gemini: { ok: false },
      openai: { ok: false },
      anthropic: { ok: false },
    };
    const brains: Record<BrainId, { ok: boolean; reason?: string; detail?: string; models: BrainModelInfo[] }> = {
      antigravity: { ok: false, models: [] },
      gemini: { ok: false, models: [] },
      openai: { ok: false, models: [] },
      anthropic: { ok: false, models: [] },
    };
    await Promise.all(ALL_BRAIN_IDS.map(async (id) => {
      try {
        const b = await loadBrain(id);
        const av = await b.isAvailable();
        const list = av.ok ? await b.listModels() : [];
        availability[id] = av;
        brains[id] = { ...av, models: list };
        models.push(...list);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        availability[id] = { ok: false, reason };
        brains[id] = { ok: false, reason, models: [] };
      }
    }));
    return { models, availability, brains };
  }

  function collectScopeKeys(wired?: WiredContextInput, agent?: AgentProfile): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (raw?: string) => {
      if (typeof raw !== 'string') return;
      const clean = raw.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      out.push(clean);
    };
    add(agent?.memoryScopeKey);
    if (!agent?.memoryIsolated) {
      for (const key of wired?.scopeKeys ?? []) {
        if (typeof key === 'string' && !/^bot:/i.test(key.trim())) add(key);
      }
      for (const node of wired?.nodes ?? []) {
        const path = node?.projectPath;
        if (typeof path === 'string' && !/^bot:/i.test(path.trim())) add(path);
      }
    }
    return out.slice(0, 16);
  }

  function agentPersona(agent: AgentProfile): string {
    const lines = [`## 专属 Bot 人设（${agent.name}）`, agent.tagline, `职责：${agent.role}`, agent.systemPrompt];
    if (!agent.capabilities.canvasGrow) {
      lines.push('白板只读约束：不要修改 grow/ 源码或执行终端命令，专注对话与分析。');
    }
    return lines.filter(Boolean).join('\n');
  }

  function promptWithAgent(
    brain: BrainAdapter,
    input: BrainPromptInput,
    agent?: AgentProfile,
    wired?: WiredContextInput,
  ): AsyncIterable<BrainEvent> {
    if (!agent) return brain.prompt(input);
    const access = { agent, scopeKeys: collectScopeKeys(wired, agent), readOnly: Boolean(input.readOnly) };
    return {
      async *[Symbol.asyncIterator]() {
        const iterator = botToolContext.run(access, () => brain.prompt(input)[Symbol.asyncIterator]());
        try {
          while (true) {
            const next = await botToolContext.run(access, () => iterator.next());
            if (next.done) return;
            yield next.value;
          }
        } finally {
          await botToolContext.run(access, () => iterator.return?.());
        }
      },
    };
  }

  function buildSystemContext(
    sessionId: string,
    userText: string,
    recalls: RecallResult[],
    targets: Pick<ChatRequest, 'pointTarget' | 'growTarget' | 'wiredContext'>,
    continuity?: {
      excludeMessageId?: string;
      includeRecentHistory?: boolean;
      switchedFromProviderName?: string;
      provider?: ProviderProfile;
    },
    agent?: AgentProfile,
  ): string {
    const { pointTarget: pt, growTarget, wiredContext: wired } = targets;
    const parts: string[] = [];
    const targetProvider = continuity?.provider;
    const skipAgentsFullText = Boolean(
      targetProvider &&
      (targetProvider.category === 'acp_local' || isAcpProviderKind(targetProvider.kind)) &&
      !isOverrideProvider(targetProvider.id),
    );
    if (skipAgentsFullText) {
      parts.push(
        '白境（Baijing）自生长契约锚点：当前本地 CLI 会话工作目录已在 grow/ 启动并自动读取磁盘 AGENTS.md，请严格遵守唯一自生长区边界、6 根标准水电管与瓷白/液态玻璃视觉铁律。',
      );
    } else if (existsSync(store.paths.agentsPath)) {
      parts.push(readFileSync(store.paths.agentsPath, 'utf8').trim());
    }
    if (agent) parts.push(agentPersona(agent));

    const scopeKeys = collectScopeKeys(wired, agent);
    const echoCtx = scopeKeys.length > 0
      ? memory.buildEchoPromptContext(userText, { scopeKeys })
      : memory.buildEchoPromptContext(userText);
    if (echoCtx.text) parts.push(`## 用户长期记忆 (ECHO.md)\n${echoCtx.text}`);

    let handoffHistorySection: string | null = null;
    try {
      const sessCtx = memory.getSessionContext(sessionId, { recentLimit: 24, agentId: agent?.id });
      if (sessCtx.summary && sessCtx.summary.trim()) {
        parts.push(`## 本会话滚动摘要 (L1 Rolling Summary)\n${sessCtx.summary.trim()}`);
      }
      if (continuity?.includeRecentHistory) {
        const prior = sessCtx.recentMessages.filter((m) => m.id !== continuity.excludeMessageId);
        if (prior.length > 0) {
          const histLines = ['## 本会话近期对话记录 (L1 跨脑续接上下文)'];
          if (continuity.switchedFromProviderName) {
            histLines.push(`> 当前会话已切换大脑（前序由 ${continuity.switchedFromProviderName} 处理），请完整承接以下既有对话继续回应。`);
          }
          for (const msg of prior) {
            const roleLabel = msg.role === 'user' ? '用户' : '助手';
            const content = msg.content.trim().slice(0, 2000);
            if (content) histLines.push(`- [${roleLabel}] ${content}`);
          }
          if (histLines.length > 1) {
            handoffHistorySection = histLines.join('\n');
          }
        }
      }
    } catch { /* ignore rolling summary read failure */ }

    if (wired && (scopeKeys.length > 0 || (wired.nodes && wired.nodes.length > 0))) {
      const wLines = ['## 画布连线绑定上下文 (Wired Context)'];
      if (scopeKeys.length > 0) {
        wLines.push(`- 绑定记忆作用域：${scopeKeys.join(', ')}`);
      }
      for (const node of (wired.nodes ?? []).slice(0, 12)) {
        if (!node || typeof node !== 'object') continue;
        const kind = typeof node.kind === 'string' && node.kind.trim() ? node.kind.trim() : 'node';
        const title = typeof node.title === 'string' && node.title.trim() ? node.title.trim() : (node.id || '未命名节点');
        wLines.push(`### [${kind}] ${title}${node.id ? ` (${node.id})` : ''}`);
        if (typeof node.summary === 'string' && node.summary.trim()) {
          wLines.push(`- 摘要：${node.summary.trim().slice(0, 2000)}`);
        }
        if (typeof node.projectPath === 'string' && node.projectPath.trim()) {
          wLines.push(`- 关联外部项目路径：${node.projectPath.trim()}`);
        }
        if (typeof node.filePath === 'string' && node.filePath.trim()) {
          wLines.push(`- 文件路径：${node.filePath.trim()}`);
          const chk = checkReadPath(node.filePath, store.paths);
          if (chk.ok && isInsideDir(chk.abs, store.paths.growDir) && existsSync(chk.abs)) {
            try {
              if (statSync(chk.abs).isFile()) {
                wLines.push('```tsx\n' + readFileSync(chk.abs, 'utf8').slice(0, 6_000) + '\n```');
              }
            } catch { /* ignore unreadable path */ }
          }
        }
        if (Array.isArray(node.kvKeys) && node.kvKeys.length > 0) {
          const kvLines: string[] = [];
          for (const k of node.kvKeys.slice(0, 6)) {
            if (typeof k !== 'string' || !k.trim()) continue;
            try {
              const kv = store.readKV(k);
              if (kv.found) {
                kvLines.push(`  - ${k}: ${JSON.stringify(kv.value).slice(0, 600)}`);
              }
            } catch { /* ignore invalid KV key */ }
          }
          if (kvLines.length > 0) {
            wLines.push('- 关联 KV 状态：\n' + kvLines.join('\n'));
          }
        }
        if (collections && Array.isArray(node.collections) && node.collections.length > 0) {
          const colLines: string[] = [];
          for (const colName of node.collections.slice(0, 4)) {
            if (typeof colName !== 'string' || !colName.trim()) continue;
            try {
              const sum = collections.summarize(colName, 2);
              if (sum) {
                const schemaNote = formatCollectionSchemaNote(sum);
                colLines.push(`  - ${sum.name}（共 ${sum.count} 条${schemaNote}，最新示例：${JSON.stringify(sum.sample.map((s) => s.data)).slice(0, 400)}）`);
              }
            } catch { /* ignore invalid collection name */ }
          }
          if (colLines.length > 0) {
            wLines.push('- 关联本地 SQLite 集合：\n' + colLines.join('\n'));
          }
        }
      }
      parts.push(wLines.join('\n'));
    }

    if (handoffHistorySection) {
      parts.push(handoffHistorySection);
    }

    if (recalls.length > 0) {
      parts.push(`## 相关历史回忆 (FTS5)\n${recalls.map((r) => `- [${r.createdAt.slice(0, 10)}] (${r.role}) ${r.content.slice(0, 360)}`).join('\n')}`);
    }

    if (growTarget) {
      const lines = [
        '## 当前画布生长目标（@点我微调）',
        `- 节点 ID：${JSON.stringify(growTarget.nodeId)}`,
        `- 标题：${JSON.stringify(growTarget.title?.trim().slice(0, 200) || '未命名节点')}`,
        `- 类型：${growTarget.kind ?? '未指定'}`,
      ];
      const dimensions = [
        growTarget.width !== undefined ? `宽 ${growTarget.width} px` : '',
        growTarget.height !== undefined ? `高 ${growTarget.height} px` : '',
      ].filter(Boolean);
      if (dimensions.length > 0) lines.push(`- 建议尺寸：${dimensions.join('，')}`);
      lines.push('请在目标节点原地生长或微调组件，保留节点位置和已有连线，并让内容适配该节点的尺寸。');
      if (growTarget.kind === 'module') {
        lines.push('若用户要求新建或长出画布工具/小组件，请在 grow/ui/src/modules/ 下创建自包含 React 组件并在 grow/ui/src/modules/registry.ts 注册（遵循 AGENTS.md），完成后用 1-2 句简洁大白话说明本次做了什么。');
      }
      parts.push(lines.join('\n'));
    }

    if (pt) {
      const modId = (pt.moduleId || pt.id || '').trim();
      const lines = [`## 当前指向改造目标 (@Point-to-Grow)`, `- 标题：${pt.title || modId}`, `- 模块 ID：${modId}`];
      if (pt.filePath) {
        lines.push(`- 文件路径：${pt.filePath}`);
        const chk = checkReadPath(pt.filePath, store.paths);
        if (chk.ok && isInsideDir(chk.abs, store.paths.growDir) && existsSync(chk.abs)) {
          try {
            if (statSync(chk.abs).isFile()) {
              lines.push('```tsx\n' + readFileSync(chk.abs, 'utf8').slice(0, 12_000) + '\n```');
              // 多文件模块支持：若位于独立模块子目录或存在同名子目录，自动附带目录文件结构清单
              const modsRoot = join(store.paths.growDir, 'ui', 'src', 'modules');
              const parentDir = dirname(chk.abs);
              const stem = basename(chk.abs, extname(chk.abs)).toLowerCase().replace(/bot$|module$|widget$/i, '');
              let modSubDir: string | null = null;
              if (parentDir !== modsRoot && isInsideDir(parentDir, modsRoot)) {
                modSubDir = parentDir;
              } else if (parentDir === modsRoot) {
                for (const cand of [basename(chk.abs, extname(chk.abs)).toLowerCase(), stem, modId.toLowerCase(), modId.split('-')[0]?.toLowerCase() ?? '']) {
                  if (!cand || cand.length < 2) continue;
                  const dirCand = join(modsRoot, cand);
                  if (existsSync(dirCand) && statSync(dirCand).isDirectory()) {
                    modSubDir = dirCand;
                    break;
                  }
                }
              }
              if (modSubDir) {
                const siblings: string[] = [];
                const walkSib = (d: string) => {
                  if (siblings.length >= 20) return;
                  for (const ent of readdirSync(d, { withFileTypes: true })) {
                    if (siblings.length >= 20 || ent.isSymbolicLink() || ent.name === 'node_modules') continue;
                    const full = join(d, ent.name);
                    if (ent.isDirectory()) walkSib(full);
                    else if (ent.isFile()) {
                      const rel = relative(store.paths.growDir, full).replace(/\\/g, '/');
                      const sz = statSync(full).size;
                      siblings.push(`- grow/${rel} (${sz} B)`);
                    }
                  }
                };
                walkSib(modSubDir);
                if (siblings.length > 0) {
                  lines.push('### 模块目录文件结构\n' + siblings.join('\n'));
                }
              }
            }
          } catch { /* ignore unreadable path */ }
        }
      }
      if (existsSync(store.paths.kvDir)) {
        const wanted = new Set(pt.kvKeys ?? []);
        const modSnake = modId.replace(/-/g, '_').toLowerCase();
        const modTokens = modSnake.split('_').filter((t) => t.length >= 3);
        const kvs = readdirSync(store.paths.kvDir)
          .filter((f) => {
            if (!f.endsWith('.json')) return false;
            const stem = f.slice(0, -5);
            const stemLow = stem.toLowerCase();
            if (wanted.has(stem)) return true;
            if (modId.length >= 2 && (stemLow.includes(modId.toLowerCase()) || stemLow.includes(modSnake))) return true;
            return modTokens.length >= 2 && modTokens.slice(0, 2).every((t) => stemLow.includes(t));
          })
          .slice(0, 10);
        if (kvs.length > 0) {
          lines.push('### 关联 KV 状态\n' + kvs.map((f) => `- ${f.slice(0, -5)}: ${readFileSync(join(store.paths.kvDir, f), 'utf8').slice(0, 800)}`).join('\n'));
        }
      }
      if (collections && pt.collections?.length) {
        const summaries: string[] = [];
        for (const colName of pt.collections.slice(0, 5)) {
          try {
            const sum = collections.summarize(colName, 2);
            if (sum) {
              const schemaNote = formatCollectionSchemaNote(sum);
              summaries.push(`- ${sum.name}（共 ${sum.count} 条${schemaNote}，最新示例：${JSON.stringify(sum.sample.map((s) => s.data)).slice(0, 500)}）`);
            }
          } catch { /* ignore invalid collection name */ }
        }
        if (summaries.length > 0) {
          lines.push('### 关联本地 SQLite 集合\n' + summaries.join('\n'));
        }
      }
      parts.push(lines.join('\n'));
    }
    return parts.join('\n\n---\n\n');
  }

  async function runBrainTurn(
    brain: BrainAdapter, sessionId: string, turnId: string, userText: string, systemContext: string,
    attachments: BrainAttachment[] | undefined, model: string | undefined, effort: EffortLevel | undefined,
    tracker: TurnTracker, run: ActiveSessionRun,
    opts?: { suppressErrorBroadcast?: boolean },
  ): Promise<TurnResult> {
    const signal = run.abort.signal;
    let fullText = '';
    let thoughtAcc = '';
    let hadError = false;
    let error: string | undefined;
    let doneUsage: BrainTokenUsage | undefined;
    run.streaming = true;
    try {
      if (run.providerId) assertTurnModelEnabled(run.providerId, model, effort);
      const promptInput = {
        sessionId: run.brainSessionId ?? sessionId,
        userText,
        systemContext,
        attachments,
        model,
        ...(effort ? { effort } : {}),
        ...(run.agent && !run.agent.capabilities.canvasGrow ? { readOnly: true } : {}),
        signal,
      } as BrainPromptInput;
      for await (const ev of promptWithAgent(brain, promptInput, run.agent, run.wiredContext)) {
        if (signal.aborted) break;
        if (ev.type === 'delta') {
          fullText += ev.text;
          tracker.onDelta(ev.text);
          broadcast({ type: 'chat:delta', sessionId, turnId, text: ev.text });
        } else if (ev.type === 'thought') {
          thoughtAcc += ev.text;
          tracker.onThought(ev.text);
          broadcast({ type: 'chat:thought', sessionId, turnId, text: ev.text });
        } else if (ev.type === 'tool_start') {
          const started = tracker.onToolStart(ev.name, ev.input);
          broadcast({
            type: 'chat:tool',
            sessionId,
            turnId,
            id: started.id,
            phase: 'start',
            name: ev.name,
            input: ev.input,
            ...(started.targetFile ? { targetFile: started.targetFile } : {}),
          });
        } else if (ev.type === 'tool_end') {
          const ended = tracker.onToolEnd(ev.name, ev.ok, ev.summary);
          broadcast({
            type: 'chat:tool',
            sessionId,
            turnId,
            id: ended.id,
            phase: 'end',
            name: ev.name,
            ok: ev.ok,
            summary: ev.summary,
            durationMs: ended.durationMs,
            ...(ended.targetFile ? { targetFile: ended.targetFile } : {}),
            ...(ended.addedLines !== undefined ? { addedLines: ended.addedLines } : {}),
            ...(ended.removedLines !== undefined ? { removedLines: ended.removedLines } : {}),
          });
        } else if (ev.type === 'error') {
          hadError = true;
          error = sanitizeError(ev.message);
          if (!opts?.suppressErrorBroadcast) {
            broadcast({ type: 'chat:error', sessionId, turnId, message: error });
          }
        } else if (ev.type === 'done') {
          fullText = ev.fullText || fullText;
          const maybeUsage = (ev as { usage?: BrainTokenUsage }).usage;
          if (maybeUsage) doneUsage = maybeUsage;
        }
      }
    } finally {
      run.streaming = false;
    }
    if (!hadError && !signal.aborted) {
      tracker.ensureTextFallback(fullText);
      const imageCount = (attachments ?? []).filter((a) => a.kind === 'image').length;
      tracker.recordUsage(doneUsage, `${systemContext}\n${userText}`, `${thoughtAcc}\n${fullText}`, imageCount);
    }
    return { fullText, hadError, error };
  }

  async function runPostTurnBuildAndHeal(params: {
    brain: BrainAdapter;
    sessionId: string;
    turnId: string;
    sysCtx: string;
    model: string | undefined;
    effort: EffortLevel | undefined;
    tracker: TurnTracker;
    run: ActiveSessionRun;
    growBefore: string;
    brainsBefore: string;
    initial: TurnResult;
    reportGrowth?: ReportGrowStatus;
    buildHealSysCtx?: (targetProvider: ProviderProfile, switchedFromName?: string) => string;
  }): Promise<TurnResult> {
    const { brain, sessionId, turnId, sysCtx, model, effort, tracker, run, growBefore, brainsBefore, reportGrowth, buildHealSysCtx } = params;
    let { fullText, hadError, error } = params.initial;
    let build: BuildResult | undefined;
    let healedByProvider: ProviderProfile | undefined;
    let healedByModel: string | undefined;
    const buildTurn = (allowQuarantine: boolean) => {
      reportGrowth?.({ phase: 'building' });
      return runWithGrowWriteLock(() => builder.build('turn', { allowQuarantine }));
    };

    if (!hadError && !run.abort.signal.aborted && fingerprintGrowCode(store.paths.growDir) !== growBefore) {
      build = await buildTurn(false);
      let attempt1MadeNoEdits = false;
      const initialProviderId = run.providerId;
      const initialProviderName = initialProviderId ? (store.getProvider(initialProviderId)?.name ?? initialProviderId) : undefined;
      const initialModel = run.model;

      for (let attempt = 1; !build.ok && attempt <= 2 && !run.abort.signal.aborted; attempt++) {
        const fpBeforeHeal = fingerprintGrowCode(store.paths.growDir);
        let healBrain = brain;
        let healSysCtx = sysCtx;
        let healModel = model;
        let healEffort = effort;
        let switchedToExpert = false;

        if (attempt === 2) {
          const cfgNow = store.readConfig();
          const excludeIds = initialProviderId ? [initialProviderId] : [];
          const expertCandidates = buildProviderRouteChain(cfgNow, {
            preferHeavyCode: true,
            excludeProviderIds: excludeIds,
          }).filter(isRouteCandidateEligible);

          for (const cand of expertCandidates) {
            const latestCand = store.getProvider(cand.id) ?? cand;
            if (!latestCand.enabled) continue;
            const sel = selectProviderModel(currentModelCatalog(latestCand), latestCand.defaultModel, cfgNow.effort);
            if (!sel) continue;
            try {
              const candBrain = await loadProviderAdapter(latestCand);
              const av = await candBrain.isAvailable();
              if (!av.ok) continue;
              healBrain = candBrain;
              healModel = sel.model;
              healEffort = sel.effort;
              healSysCtx = buildHealSysCtx ? buildHealSysCtx(latestCand, initialProviderName) : sysCtx;
              run.brain = candBrain;
              run.providerId = latestCand.id;
              run.model = sel.model;
              run.effort = sel.effort;
              if (!run.fallbackFrom && initialProviderId) {
                run.fallbackFrom = `${initialProviderId}${initialModel ? `:${initialModel}` : ''}`;
              }
              healedByProvider = latestCand;
              healedByModel = sel.model;
              switchedToExpert = true;
              onEvent?.(
                'brain',
                'warn',
                sanitizeError(`影子编译首轮自愈未通过，第 2 次自愈已自动切换至专家通道「${latestCand.name}」会诊修复`),
              );
              break;
            } catch {
              continue;
            }
          }

          if (!switchedToExpert && attempt1MadeNoEdits) {
            break;
          }
        }

        reportGrowth?.({ phase: 'healing' });
        broadcast({ type: 'build:status', status: 'healing', attempt, error: build.error, buildVersion: build.buildVersion });
        const healPrompt = switchedToExpert
          ? `上次修改 grow/ 校验失败（线上画布未受影响），当前已切换专家通道进行第 2 次会诊修复，请直接检查并精准修复以下编译报错：\n\n${build.error}`
          : `上次修改 grow/ 校验失败（线上画布未受影响），请精准修复以下报错：\n\n${build.error}`;
        let healed: TurnResult;
        try {
          healed = await runBrainTurn(
            healBrain,
            sessionId,
            turnId,
            healPrompt,
            healSysCtx,
            undefined,
            healModel,
            healEffort,
            tracker,
            run,
          );
        } catch (healErr) {
          const msg = sanitizeError(healErr instanceof Error ? healErr.message : String(healErr));
          broadcast({ type: 'chat:error', sessionId, turnId, message: msg });
          healed = { fullText: '', hadError: true, error: msg };
        }
        if (healed.fullText) fullText = fullText ? `${fullText}\n\n${healed.fullText}` : healed.fullText;
        if (healed.hadError || run.abort.signal.aborted) {
          hadError = healed.hadError;
          error = healed.error;
          break;
        }
        const changedOnThisAttempt = fingerprintGrowCode(store.paths.growDir) !== fpBeforeHeal;
        if (!changedOnThisAttempt) {
          if (attempt === 1) {
            attempt1MadeNoEdits = true;
            continue;
          }
          break;
        }
        build = await buildTurn(false);
      }
      if (!build.ok && !hadError && !run.abort.signal.aborted) {
        build = await buildTurn(true);
      }
    }
    if (fingerprintBrains(store.paths.growDir) !== brainsBefore) {
      pendingBrainReload = true;
    }
    return {
      fullText,
      hadError,
      error,
      build,
      ...(healedByProvider ? { healedByProvider } : {}),
      ...(healedByModel ? { healedByModel } : {}),
    };
  }

  async function cancelSessionInternal(sessionId: string): Promise<void> {
    const run = activeRuns.get(sessionId);
    if (!run) return;
    run.abort.abort();
    if (run.brain?.cancel) {
      try { await run.brain.cancel(run.brainSessionId ?? sessionId); } catch { /* ignore */ }
    }
    try { await run.promise; } catch { /* ignore */ }
  }

  async function cancelAllOrOne(sessionId?: string): Promise<void> {
    if (sessionId) {
      const existing = activeRuns.get(sessionId);
      if (existing) existing.abort.abort();
      return serializeSessionOp(sessionId, () => cancelSessionInternal(sessionId));
    }
    for (const run of activeRuns.values()) {
      run.abort.abort();
    }
    const sids = Array.from(new Set([...activeRuns.keys(), ...sessionOpQueues.keys()]));
    await Promise.all(sids.map((sid) => serializeSessionOp(sid, () => cancelSessionInternal(sid))));
  }

  function normalizeChatAttachments(rawAtts?: ChatAttachmentInput[]): {
    persisted: PersistedAttachmentMeta[];
    brainAttachments: BrainAttachment[];
    extraTexts: string[];
  } {
    const persisted: PersistedAttachmentMeta[] = [];
    const brainAttachments: BrainAttachment[] = [];
    const extraTexts: string[] = [];
    if (!rawAtts?.length) return { persisted, brainAttachments, extraTexts };

    for (let i = 0; i < rawAtts.length; i++) {
      const a = rawAtts[i]!;
      if (!a || typeof a !== 'object') continue;
      const attId = typeof a.id === 'string' && a.id.trim() ? a.id.trim() : `att_${Date.now().toString(36)}_${i}`;
      const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : `attachment_${i + 1}`;
      const isImg =
        a.kind === 'image' ||
        (typeof a.mimeType === 'string' && a.mimeType.toLowerCase().startsWith('image/')) ||
        (typeof a.dataUrl === 'string' && /^data:image\//i.test(a.dataUrl.trim()));

      if (isImg) {
        let resolvedHash: string | undefined;
        let resolvedUrl: string | undefined;
        let resolvedPath: string | undefined;
        let resolvedMime: string | undefined = typeof a.mimeType === 'string' ? a.mimeType : undefined;

        const hashCand =
          (typeof a.hash === 'string' && RAW_HASH_RE.test(a.hash.trim()) ? a.hash.trim().toLowerCase() : undefined) ??
          (typeof a.url === 'string' ? BLOB_URL_HASH_RE.exec(a.url.trim())?.[1]?.toLowerCase() : undefined);

        if (hashCand && blobs) {
          try {
            const hit = blobs.getFile(hashCand);
            if (hit) {
              resolvedHash = hit.meta.hash;
              resolvedUrl = hit.meta.url;
              resolvedPath = hit.filePath;
              resolvedMime = resolvedMime || hit.meta.mimeType;
            }
          } catch { /* ignore invalid hash */ }
        }

        if (!resolvedPath && typeof a.dataUrl === 'string' && /^data:image\/[^;,]+;base64,/i.test(a.dataUrl.trim()) && blobs) {
          try {
            const saved = blobs.putFromDataUrl(a.dataUrl, name);
            const hit = blobs.getFile(saved.hash);
            resolvedHash = saved.hash;
            resolvedUrl = saved.url;
            resolvedPath = hit?.filePath;
            resolvedMime = saved.mimeType;
          } catch { /* fallback to raw dataUrl below */ }
        }

        if (!resolvedPath && typeof a.path === 'string' && a.path.trim() && blobs) {
          const hit = ingestOneDiskImage(a.path, blobs, store.paths);
          if (hit) {
            const f = blobs.getFile(hit.hash);
            resolvedHash = hit.hash;
            resolvedUrl = hit.url;
            resolvedPath = f?.filePath;
            resolvedMime = resolvedMime || f?.meta.mimeType;
          }
        }

        persisted.push({
          id: attId,
          kind: 'image',
          name,
          ...(resolvedMime ? { mimeType: resolvedMime } : {}),
          ...(resolvedHash ? { hash: resolvedHash, url: resolvedUrl } : {}),
        });
        brainAttachments.push({
          kind: 'image',
          name,
          path: resolvedPath ?? a.path,
          ...(resolvedPath ? {} : (a.dataUrl ? { dataUrl: a.dataUrl } : {})),
          mimeType: resolvedMime,
        });
      } else {
        if (typeof a.textContent === 'string' && a.textContent) {
          extraTexts.push(`[附件 ${name}]\n${a.textContent.slice(0, 16_000)}`);
        }
        const hashCand =
          (typeof a.hash === 'string' && RAW_HASH_RE.test(a.hash.trim()) ? a.hash.trim().toLowerCase() : undefined) ??
          (typeof a.url === 'string' ? BLOB_URL_HASH_RE.exec(a.url.trim())?.[1]?.toLowerCase() : undefined);
        persisted.push({
          id: attId,
          kind: 'file',
          name,
          ...(a.mimeType ? { mimeType: a.mimeType } : {}),
          ...(hashCand ? { hash: hashCand, url: `/api/blobs/${hashCand}` } : {}),
          ...(a.path ? { path: a.path } : {}),
        });
        brainAttachments.push({ kind: 'file', name, path: a.path, dataUrl: a.dataUrl, mimeType: a.mimeType });
      }
    }
    return { persisted, brainAttachments, extraTexts };
  }

  function resolveTargetSession(req: ChatRequest, defaultTitle: string): { sessionId: string; text: string } {
    const text = typeof req.text === 'string' ? req.text.trim() : '';
    if (!text && !(req.attachments?.length)) throw new Error('消息内容不能为空');
    const target = req.growTarget;
    if (target !== undefined && (
      !target || typeof target.nodeId !== 'string' || !target.nodeId.trim() ||
      (target.title !== undefined && typeof target.title !== 'string') ||
      (target.kind !== undefined && !['placeholder', 'live_widget', 'module'].includes(target.kind)) ||
      [target.width, target.height].some((size) => size !== undefined && (!Number.isFinite(size) || size <= 0))
    )) {
      throw new Error('画布生长目标无效，请重新选择目标节点');
    }
    const session = (req.sessionId ? store.getSession(req.sessionId) : null) ?? store.createSession(text.slice(0, 28) || defaultTitle);
    return { sessionId: session.id, text };
  }

  function currentModelCatalog(provider: ProviderProfile): ProviderProfile {
    const dynamic = providerStatusCache?.data.find((item) => item.id === provider.id)?.models;
    return dynamic?.length ? { ...provider, models: mergeDiscoveredModelEntries(dynamic, provider.models) } : provider;
  }

  function requireProviderModel(provider: ProviderProfile, preferred: string | undefined, globalEffort: EffortLevel, effort?: EffortLevel) {
    if (!provider.enabled) throw new Error(`供应商「${provider.name}」已停用`);
    const selected = selectProviderModel(currentModelCatalog(provider), preferred, globalEffort, effort);
    if (!selected) throw new Error(`供应商「${provider.name}」没有可用的已启用模型，请先启用或切换模型`);
    return selected;
  }

  function assertTurnModelEnabled(providerId: string, model: string | undefined, effort?: EffortLevel): void {
    const current = store.getProvider(providerId);
    if (!current) throw new Error('供应商已移除，请切换后重试');
    const selected = requireProviderModel(current, model || current.defaultModel, effort ?? store.readConfig().effort, effort);
    if (model && selected.model !== model) throw new Error('发送前模型已停用或移除，请切换模型后重试');
    if (!model && selected.model && (current.removedModelIds?.length || current.models?.some((entry) => entry.enabled === false))) {
      throw new Error('发送前模型配置已改变，请重试');
    }
  }

  function negotiateEcoModelSelection(
    provider: ProviderProfile,
    preferred: string | undefined,
    globalEffort: EffortLevel,
  ): { model: string | undefined; effort: EffortLevel } {
    const catalog = currentModelCatalog(provider);
    const trimmedPref = preferred?.trim();
    const prefEntry = trimmedPref ? (catalog.models ?? []).find((m) => m.id === trimmedPref) : undefined;
    const familyPref =
      prefEntry && !prefEntry.defaultEffort && prefEntry.familyId && prefEntry.familyId !== prefEntry.id
        ? prefEntry.familyId
        : trimmedPref;

    for (const candidateEffort of ['low', 'medium'] as const) {
      let sel: { model: string | undefined; effort: EffortLevel };
      try {
        sel = requireProviderModel(provider, familyPref, candidateEffort, undefined);
      } catch {
        continue;
      }
      const roundTrip = selectProviderModel(catalog, sel.model || provider.defaultModel, sel.effort, sel.effort);
      if (roundTrip && roundTrip.model === sel.model) {
        return sel;
      }
    }
    return requireProviderModel(provider, preferred, globalEffort, undefined);
  }

  function resolveTurnTarget(
    req: Pick<ChatRequest, 'providerId' | 'model' | 'effort'> &
      Partial<Pick<ChatRequest, 'text' | 'attachments' | 'pointTarget' | 'growTarget' | 'wiredContext'>>,
  ): {
    provider: ProviderProfile;
    brainId: BrainId;
    model: string | undefined;
    effort: EffortLevel;
  } {
    const cfg = store.readConfig();
    const explicitProvId = typeof req.providerId === 'string' && req.providerId.trim() ? req.providerId.trim() : undefined;
    let provider: ProviderProfile;
    if (explicitProvId) {
      const found = store.getProvider(explicitProvId);
      if (!found) throw new Error(`未找到指定的供应商：${explicitProvId}`);
      if (!found.enabled) throw new Error(`供应商「${found.name}」已停用，请先启用或切换其他大脑`);
      provider = found;
    } else {
      provider = getActiveProviderProfile(cfg);
    }

    const reqModel = typeof req.model === 'string' && req.model.trim() ? req.model.trim() : undefined;
    const reqEffort: EffortLevel | undefined =
      req.effort === 'low' || req.effort === 'medium' || req.effort === 'high' || req.effort === 'xhigh'
        ? req.effort
        : undefined;
    const isUsingDifferentProvider = Boolean(explicitProvId && explicitProvId !== (cfg.activeProviderId || brainIdToBuiltinProviderId(cfg.brain)));
    const preferred = reqModel ?? (isUsingDifferentProvider ? provider.defaultModel : cfg.model || provider.defaultModel);
    const useEcoEffort =
      !reqEffort &&
      typeof req.text === 'string' &&
      isLightweightEcoTurn({
        text: req.text,
        effort: reqEffort,
        attachments: req.attachments,
        pointTarget: req.pointTarget,
        growTarget: req.growTarget,
        wiredContext: req.wiredContext,
      });
    const { model, effort } = useEcoEffort
      ? negotiateEcoModelSelection(provider, preferred, cfg.effort)
      : requireProviderModel(provider, preferred, cfg.effort, reqEffort);
    return {
      provider,
      brainId: providerKindToBrainId(provider.kind),
      model,
      effort,
    };
  }

  function getRequestedAgent(agentId?: string): AgentProfile | undefined {
    if (agentId === undefined || agentId === '') return undefined;
    if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('Bot ID 无效');
    const agent = agents?.get(agentId);
    if (!agent) throw new Error(`找不到指定的 Bot：${agentId}`);
    return agent;
  }

  async function resolveAgentTurnTarget(agent: AgentProfile, overrides: Pick<ChatRequest, 'providerId' | 'model' | 'effort'>) {
    const cfg = store.readConfig();
    const providers = cfg.providers ?? [];
    const active = getActiveProviderProfile(cfg);
    // Legacy profiles have a built-in provider ID after migration. An unbound profile follows the active provider.
    const providerId = (typeof overrides.providerId === 'string' && overrides.providerId.trim()) || agent.providerId || active.id;
    const model = (typeof overrides.model === 'string' && overrides.model.trim()) || agent.model ||
      (providerId === active.id ? cfg.model : undefined);
    const effort = overrides.effort === 'low' || overrides.effort === 'medium' ||
      overrides.effort === 'high' || overrides.effort === 'xhigh' ? overrides.effort : agent.effort;
    const candidates = [
      { id: providerId, model },
      { id: agent.fallbackProviderId, model: agent.fallbackModel },
      { id: active.id, model: cfg.model },
    ];
    const tried = new Set<string>();
    const failures: string[] = [];
    for (const [index, candidate] of candidates.entries()) {
      if (!candidate.id) continue;
      const key = `${candidate.id}:${candidate.model || ''}`;
      if (tried.has(key)) continue;
      tried.add(key);
      const provider = providers.find((entry) => entry.id === candidate.id);
      try {
        if (!provider) throw new Error('供应商不存在');
        const selected = requireProviderModel(provider, candidate.model || provider.defaultModel, cfg.effort, effort);
        const brain = await loadProviderAdapter(provider);
        const availability = await brain.isAvailable();
        if (!availability.ok) throw new Error(availability.reason || '供应商不可用');
        const fallbackFrom = index > 0 ? `${providerId}${model ? `:${model}` : ''}` : undefined;
        if (fallbackFrom) {
          onEvent?.('brain', 'warn', sanitizeError(`Bot「${agent.name}」已切换到 ${key}（${failures.join('；')}）`));
        }
        return { provider, brain, brainId: providerKindToBrainId(provider.kind), ...selected, fallbackFrom };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        failures.push(`${key}：${reason}`);
      }
    }
    throw new Error(sanitizeError(`Bot「${agent.name}」没有可用的大脑通道（${failures.join('；')}）`));
  }

  async function startChatOnSession(
    sessionId: string,
    text: string,
    req: ChatRequest,
    agent?: AgentProfile,
    agentTarget?: Awaited<ReturnType<typeof resolveAgentTurnTarget>>,
  ): Promise<StartedTurn> {
    if (disposed) throw new Error('内核已停止');
    const botTarget = agentTarget ?? (agent ? await resolveAgentTurnTarget(agent, req) : undefined);
    let resolvedTarget = botTarget ?? resolveTurnTarget(req);
    const turnId = `t_${Date.now().toString(36)}_${(++turnSeq).toString(36)}`;
    if (activeRuns.has(sessionId)) await cancelSessionInternal(sessionId);
    const brainSessionId = agent ? `${sessionId}::bot:${agent.id}` : sessionId;

    const { persisted: persistedAtts, brainAttachments, extraTexts } = normalizeChatAttachments(req.attachments);
    const hasImages = brainAttachments.some((a) => a.kind === 'image');

    // 当未显式锁死 providerId 且非专精 Bot 时，若携带图片而当前默认通道无 vision 能力，自动优先切换到最高顺位可用 vision 通道
    if (!agent && !(typeof req.providerId === 'string' && req.providerId.trim()) && hasImages && !providerHasCapability(resolvedTarget.provider, 'vision')) {
      const cfgForVision = store.readConfig();
      const visionChain = buildProviderRouteChain(cfgForVision, { hasImages: true }).filter(isRouteCandidateEligible);
      for (const cand of visionChain) {
        if (cand.id === resolvedTarget.provider.id || !providerHasCapability(cand, 'vision')) continue;
        const reqEff = req.effort === 'low' || req.effort === 'medium' || req.effort === 'high' || req.effort === 'xhigh' ? req.effort : undefined;
        const sel = selectProviderModel(currentModelCatalog(cand), cand.defaultModel, cfgForVision.effort, reqEff);
        if (!sel) continue;
        try {
          const candAdapter = await loadProviderAdapter(cand);
          if ((await candAdapter.isAvailable()).ok) {
            resolvedTarget = {
              provider: cand,
              brainId: providerKindToBrainId(cand.kind),
              model: sel.model,
              effort: sel.effort,
            };
            break;
          }
        } catch {
          continue;
        }
      }
    }

    const botMeta: { agentId?: string; fallbackFrom?: string } = {
      ...(agent ? { agentId: agent.id } : {}),
      ...(botTarget?.fallbackFrom ? { fallbackFrom: botTarget.fallbackFrom } : {}),
    };

    const snap = snapshots.create({ title: (text || persistedAtts[0]?.name || '对话前自动快照').slice(0, 26), source: 'auto' });
    const snapshotDurationMs = Math.max(1, Math.round(snap.durationMs ?? 1));
    const userMeta: Record<string, unknown> = {
      snapshotId: snap.id,
      providerId: resolvedTarget.provider.id,
      ...(resolvedTarget.model ? { model: resolvedTarget.model } : {}),
      ...botMeta,
    };
    if (req.pointTarget) userMeta.pointTarget = req.pointTarget;
    if (req.growTarget) userMeta.growTarget = req.growTarget;
    if (req.wiredContext) userMeta.wiredContext = req.wiredContext;
    if (persistedAtts.length > 0) userMeta.attachments = persistedAtts;
    const userMsg = memory.addMessage(sessionId, 'user', text, userMeta);
    store.touchSession(sessionId, text || persistedAtts[0]?.name || '图片对话');
    broadcast({ type: 'snapshot:created', snapshot: snap, snapshotDurationMs });
    broadcast({
      type: 'chat:user_saved',
      sessionId,
      turnId,
      messageId: userMsg.id,
      snapshotId: snap.id,
      snapshotDurationMs,
      createdAt: userMsg.createdAt,
      ...botMeta,
    });
    const reportGrowth = startGrowStatus(req, sessionId, turnId, snap, snapshotDurationMs, agent);

    const abort = new AbortController();
    const run: ActiveSessionRun = {
      sessionId,
      brainSessionId,
      turnId,
      abort,
      brain: null,
      agent,
      wiredContext: req.wiredContext,
      fallbackFrom: botTarget?.fallbackFrom,
      providerId: resolvedTarget.provider.id,
      model: resolvedTarget.model,
      effort: resolvedTarget.effort,
      streaming: false,
      startedAt: Date.now(),
      promise: Promise.resolve(),
    };
    activeRuns.set(sessionId, run);

    run.promise = (async () => {
      try {
        if (abort.signal.aborted) return;
        let tracker = createTurnTracker();
        const recalls = agent && !agent.capabilities.memorySearch ? [] : memory.recall(text, {
          excludeIds: [userMsg.id],
          ...(agent ? { agentId: agent.id, includeShared: !agent.memoryIsolated } : {}),
        });
        if (recalls.length > 0) broadcast({ type: 'chat:recall', sessionId, turnId, hits: recalls });

        if (pendingBrainReload || fingerprintBrains(store.paths.growDir) !== lastBrainsFp) {
          await reloadBrainsIfChangedInternal(false, sessionId);
        }

        let currentProvider = resolvedTarget.provider;
        let currentBrainId = resolvedTarget.brainId;
        let currentModel = resolvedTarget.model;
        let currentEffort = resolvedTarget.effort;
        let currentBrain = await loadProviderAdapter(currentProvider);
        if (abort.signal.aborted) return;
        run.brain = currentBrain;

        const prevProviderId = sessionLastProvider.get(brainSessionId);
        const initialSeenKey = `${currentProvider.id}::${brainSessionId}`;
        const initialSeenCount = providerSeenMsgCount.get(initialSeenKey) ?? 0;
        const switchedBrain = Boolean(prevProviderId && prevProviderId !== currentProvider.id);
        const prevProviderName = switchedBrain && prevProviderId
          ? (store.getProvider(prevProviderId)?.name ?? prevProviderId)
          : undefined;

        let sysCtx = buildSystemContext(sessionId, text, recalls, req, {
          excludeMessageId: userMsg.id,
          includeRecentHistory: switchedBrain || initialSeenCount === 0,
          switchedFromProviderName: prevProviderName,
          provider: currentProvider,
        }, agent);
        const promptText = extraTexts.length > 0 ? `${text}\n\n${extraTexts.join('\n\n')}` : text;
        let growBefore = fingerprintGrowCode(store.paths.growDir);
        let brainsBefore = fingerprintBrains(store.paths.growDir);

        const executePrimaryOrRetry = async (
          targetBrain: BrainAdapter,
          targetSysCtx: string,
          targetModel: string | undefined,
          targetEffort: EffortLevel | undefined,
        ): Promise<TurnResult> => {
          try {
            return await runBrainTurn(
              targetBrain,
              sessionId,
              turnId,
              promptText,
              targetSysCtx,
              brainAttachments.length > 0 ? brainAttachments : undefined,
              targetModel,
              targetEffort,
              tracker,
              run,
              { suppressErrorBroadcast: true },
            );
          } catch (turnErr) {
            return {
              fullText: '',
              hadError: true,
              error: sanitizeError(turnErr instanceof Error ? turnErr.message : String(turnErr)),
            };
          }
        };

        let first = await executePrimaryOrRetry(currentBrain, sysCtx, currentModel, currentEffort);

        // 429 / 配额耗尽 / 超时限流无感换班：回滚半途快照 + 续接 L1 上下文切换到路由链下一个可用油箱
        if (first.hadError && !abort.signal.aborted && !disposed && isFailoverEligibleError(first.error)) {
          const cfgNow = store.readConfig();
          const explicitId = typeof req.providerId === 'string' && req.providerId.trim() ? req.providerId.trim() : undefined;
          const chainPool = buildProviderRouteChain(cfgNow, {
            explicitProviderId: explicitId,
            hasImages,
            excludeProviderIds: [currentProvider.id],
          });
          const orderedBackups: ProviderProfile[] = [];
          const seenBackupIds = new Set<string>([currentProvider.id]);
          if (agent?.fallbackProviderId && !seenBackupIds.has(agent.fallbackProviderId)) {
            const botFb = store.getProvider(agent.fallbackProviderId);
            if (botFb && botFb.enabled) {
              seenBackupIds.add(botFb.id);
              orderedBackups.push(botFb);
            }
          }
          const globalChatFbId = cfgNow.smartRouting?.chatFallbackProviderId;
          if (globalChatFbId && !seenBackupIds.has(globalChatFbId)) {
            const globalFb = store.getProvider(globalChatFbId);
            if (globalFb && globalFb.enabled) {
              seenBackupIds.add(globalFb.id);
              orderedBackups.push(globalFb);
            }
          }
          for (const p of chainPool) {
            if (!seenBackupIds.has(p.id)) {
              seenBackupIds.add(p.id);
              orderedBackups.push(p);
            }
          }

          const explicitEffort: EffortLevel | undefined =
            req.effort === 'low' || req.effort === 'medium' || req.effort === 'high' || req.effort === 'xhigh'
              ? req.effort
              : agent?.effort;
          const originProviderId = resolvedTarget.provider.id;
          const originModel = resolvedTarget.model;

          for (const cand of orderedBackups) {
            if (abort.signal.aborted || disposed) break;
            if (!isRouteCandidateEligible(cand)) continue;
            const latestCand = store.getProvider(cand.id) ?? cand;
            if (!latestCand.enabled) continue;
            const preferredCandModel =
              agent && agent.fallbackProviderId === latestCand.id && agent.fallbackModel
                ? agent.fallbackModel
                : latestCand.defaultModel;
            const sel =
              !agent && !explicitEffort && isLightweightEcoTurn(req)
                ? (() => {
                    try { return negotiateEcoModelSelection(latestCand, preferredCandModel, cfgNow.effort); }
                    catch { return null; }
                  })()
                : selectProviderModel(currentModelCatalog(latestCand), preferredCandModel, cfgNow.effort, explicitEffort);
            if (!sel) continue;

            let candBrain: BrainAdapter;
            try {
              candBrain = await loadProviderAdapter(latestCand);
              if (!(await candBrain.isAvailable()).ok) continue;
            } catch {
              continue;
            }

            // 1) 干净回滚本轮可能写了一半的脏文件
            await runWithGrowWriteLock(() => snapshots.rollback(snap.id));
            if (abort.signal.aborted || disposed) break;

            // 2) 无缝切换通道、重置统计与重新生成适配新通道 category 的上下文
            const failedProviderName = currentProvider.name;
            const failedReason = first.error || '限流或容量不足';
            const fallbackOrigin = run.fallbackFrom ?? `${originProviderId}${originModel ? `:${originModel}` : ''}`;
            run.fallbackFrom = fallbackOrigin;
            botMeta.fallbackFrom = fallbackOrigin;

            currentProvider = latestCand;
            currentBrain = candBrain;
            currentBrainId = providerKindToBrainId(latestCand.kind);
            currentModel = sel.model;
            currentEffort = sel.effort;
            run.brain = currentBrain;
            run.providerId = currentProvider.id;
            run.model = currentModel;
            run.effort = currentEffort;
            tracker = createTurnTracker();

            onEvent?.(
              'brain',
              'warn',
              sanitizeError(`主通道「${failedProviderName}」触发限流或容量异常（${failedReason}），已回滚快照并无感换班至「${currentProvider.name}」`),
            );

            sysCtx = buildSystemContext(sessionId, text, recalls, req, {
              excludeMessageId: userMsg.id,
              includeRecentHistory: true,
              switchedFromProviderName: failedProviderName,
              provider: currentProvider,
            }, agent);
            growBefore = fingerprintGrowCode(store.paths.growDir);
            brainsBefore = fingerprintBrains(store.paths.growDir);

            first = await executePrimaryOrRetry(currentBrain, sysCtx, currentModel, currentEffort);
            if (!first.hadError) break;
            if (!isFailoverEligibleError(first.error)) break;
          }
        }

        if (abort.signal.aborted || disposed) return;
        if (first.hadError) {
          broadcast({
            type: 'chat:error',
            sessionId,
            turnId,
            message: first.error || '对话执行失败',
          });
          finishGrowStatus(reportGrowth, first);
          return;
        }

        const post = agent && !agent.capabilities.canvasGrow ? first : await runPostTurnBuildAndHeal({
          brain: currentBrain,
          sessionId,
          turnId,
          sysCtx,
          model: currentModel,
          effort: currentEffort,
          tracker,
          run,
          growBefore,
          brainsBefore,
          initial: first,
          reportGrowth,
          buildHealSysCtx: (healProv, switchedFromName) =>
            buildSystemContext(sessionId, text, recalls, req, {
              excludeMessageId: userMsg.id,
              includeRecentHistory: true,
              switchedFromProviderName: switchedFromName,
              provider: healProv,
            }, agent),
        });

        if (abort.signal.aborted || disposed) return;
        if (post.hadError) {
          finishGrowStatus(reportGrowth, post);
          return;
        }
        const finalProvider = post.healedByProvider ?? currentProvider;
        const finalModel = post.healedByModel ?? currentModel;
        const finalBrainId = providerKindToBrainId(finalProvider.kind);
        if (run.fallbackFrom) {
          botMeta.fallbackFrom = run.fallbackFrom;
        }
        const finalText = ingestLocalImagesInText(post.fullText, blobs, store.paths);
        const { timeline, metrics } = tracker.finalize(
          finalBrainId,
          finalModel || finalProvider.defaultModel || currentBrain.id,
          (s) => ingestLocalImagesInText(s, blobs, store.paths),
          { providerId: finalProvider.id, providerName: finalProvider.name }
        );
        const asstMeta = { timeline, metrics, ...botMeta };
        const asstMsg = finalText.trim() || timeline.length > 0
          ? memory.addMessage(sessionId, 'assistant', finalText, asstMeta)
          : null;
        if (asstMsg) store.touchSession(sessionId);
        sessionLastProvider.set(brainSessionId, finalProvider.id);
        const finalSeenKey = `${finalProvider.id}::${brainSessionId}`;
        providerSeenMsgCount.set(finalSeenKey, (providerSeenMsgCount.get(finalSeenKey) ?? 0) + 2);
        finishGrowStatus(reportGrowth, post);
        broadcast({
          type: 'chat:done',
          sessionId,
          turnId,
          fullText: finalText,
          messageId: asstMsg?.id,
          providerId: finalProvider.id,
          providerName: finalProvider.name,
          ...botMeta,
          timeline,
          metrics,
        });
        if (asstMsg && !agent && !disposed) {
          void memory.compactSessionIfNeeded(sessionId).catch(() => {});
        }
        if (asstMsg && shouldRunMemoryDistill(text, finalText, req) && !agent && !disposed) {
          void memory.ingestAndDistill({
            userMsgId: userMsg.id, assistantMsgId: asstMsg.id, userText: text, assistantText: finalText,
            signal: disposeAbort.signal,
            onMemoryAdded: (items) => {
              if (!disposed) broadcast({ type: 'memory:added', id: items[0]?.id, section: items[0]?.section, text: items[0]?.text ?? '', items });
            },
          });
        }
      } catch (err) {
        if (!abort.signal.aborted && !disposed) {
          const error = sanitizeError(err instanceof Error ? err.message : String(err));
          reportGrowth?.({ phase: 'error', error });
          broadcast({
            type: 'chat:error',
            sessionId,
            turnId,
            message: error,
          });
        }
      } finally {
        if (abort.signal.aborted && !disposed) reportGrowth?.({ phase: 'error', error: '组件生长已取消' });
        if (activeRuns.get(sessionId) === run) {
          activeRuns.delete(sessionId);
        }
        if (pendingBrainReload && activeRuns.size === 0 && !disposed) {
          void reloadBrainsIfChanged();
        }
      }
    })();

    return { sessionId, turnId, messageId: userMsg.id, snapshotId: snap.id, snapshotDurationMs };
  }

  async function runSpecialistAgent(params: {
    agent: AgentProfile;
    sessionId: string;
    turnId: string;
    promptText: string;
    baseSystemContext: string;
    attachments: BrainAttachment[];
    effort?: EffortLevel;
    tracker?: TurnTracker;
    signal: AbortSignal;
  }): Promise<AgentReportRecord> {
    const { agent, sessionId, turnId, promptText, baseSystemContext, attachments, effort, tracker, signal } = params;
    const t0 = performance.now();
    let actualBrain: BrainId = agent.brain;
    let actualModel = agent.model;
    let fallbackFrom: string | undefined;
    let output = '';
    let thoughtAcc = '';
    let doneUsage: BrainTokenUsage | undefined;
    let lastEmit = 0;

    try {
      const resolved = await resolveAvailableBrain(agent.brain, agent.model, effort);
      actualBrain = resolved.brainId;
      actualModel = resolved.model;
      fallbackFrom = resolved.fallbackFrom;

      broadcast({
        type: 'agent:progress',
        sessionId,
        turnId,
        agentId: agent.id,
        name: agent.name,
        role: agent.role,
        brain: actualBrain,
        model: actualModel,
        status: 'running',
        output: '',
        elapsedMs: 0,
        ...(fallbackFrom ? { fallbackFrom } : {}),
      });

      const sysCtx = [
        `你现在作为多 Agent 会诊团队中的「${agent.name}（${agent.role}）」进行独立只读分析。`,
        '【安全硬规矩】当前处于并行会诊只读阶段：严禁修改/创建任何文件，严禁执行终端命令；直接给出精炼高密度的中文分析意见供主执行大脑整合。',
        agent.systemPrompt,
        baseSystemContext,
      ].filter(Boolean).join('\n\n---\n\n');

      const specialistSid = `coop_${agent.id}_${Date.now().toString(36)}_${(++turnSeq).toString(36)}`;
      let errMsg: string | null = null;

      const specialistInput = {
        sessionId: specialistSid,
        userText: promptText,
        systemContext: sysCtx,
        attachments: attachments.length > 0 ? attachments : undefined,
        model: actualModel || undefined,
        effort: resolved.effort,
        readOnly: true,
        signal,
      } as BrainPromptInput;

      assertTurnModelEnabled(brainIdToBuiltinProviderId(actualBrain), specialistInput.model, resolved.effort);
      for await (const ev of resolved.brain.prompt(specialistInput)) {
        if (signal.aborted) break;
        if (ev.type === 'delta') {
          output += ev.text;
          const now = Date.now();
          if (now - lastEmit >= 160) {
            lastEmit = now;
            broadcast({
              type: 'agent:progress',
              sessionId,
              turnId,
              agentId: agent.id,
              name: agent.name,
              role: agent.role,
              brain: actualBrain,
              model: actualModel,
              status: 'running',
              output,
              elapsedMs: Math.round(performance.now() - t0),
              ...(fallbackFrom ? { fallbackFrom } : {}),
            });
          }
        } else if (ev.type === 'thought') {
          thoughtAcc += ev.text;
        } else if (ev.type === 'error') {
          errMsg = ev.message;
        } else if (ev.type === 'done') {
          if (ev.fullText) output = ev.fullText;
          const maybeUsage = (ev as { usage?: BrainTokenUsage }).usage;
          if (maybeUsage) doneUsage = maybeUsage;
        }
      }

      const elapsedMs = Math.round(performance.now() - t0);
      if (errMsg) {
        broadcast({
          type: 'agent:progress',
          sessionId, turnId, agentId: agent.id, name: agent.name, role: agent.role,
          brain: actualBrain, model: actualModel, status: 'error', output: errMsg, error: errMsg, elapsedMs,
          ...(fallbackFrom ? { fallbackFrom } : {}),
        });
        return { agentId: agent.id, name: agent.name, role: agent.role, brain: actualBrain, model: actualModel, status: 'error', output: errMsg, error: errMsg, elapsedMs, ...(fallbackFrom ? { fallbackFrom } : {}) };
      }

      const cleanOutput = output.trim();
      const imageCount = attachments.filter((a) => a.kind === 'image').length;
      tracker?.recordUsage(doneUsage, `${sysCtx}\n${promptText}`, `${thoughtAcc}\n${cleanOutput}`, imageCount);
      broadcast({
        type: 'agent:progress',
        sessionId, turnId, agentId: agent.id, name: agent.name, role: agent.role,
        brain: actualBrain, model: actualModel, status: 'done', output: cleanOutput, elapsedMs,
        ...(fallbackFrom ? { fallbackFrom } : {}),
      });
      return { agentId: agent.id, name: agent.name, role: agent.role, brain: actualBrain, model: actualModel, status: 'done', output: cleanOutput, elapsedMs, ...(fallbackFrom ? { fallbackFrom } : {}) };
    } catch (err) {
      const elapsedMs = Math.round(performance.now() - t0);
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!signal.aborted && !disposed) {
        broadcast({
          type: 'agent:progress',
          sessionId, turnId, agentId: agent.id, name: agent.name, role: agent.role,
          brain: actualBrain, model: actualModel, status: 'error', output: errMsg, error: errMsg, elapsedMs,
          ...(fallbackFrom ? { fallbackFrom } : {}),
        });
      }
      return { agentId: agent.id, name: agent.name, role: agent.role, brain: actualBrain, model: actualModel, status: 'error', output: errMsg, error: errMsg, elapsedMs, ...(fallbackFrom ? { fallbackFrom } : {}) };
    }
  }

  async function collaborateOnSession(sessionId: string, text: string, req: CollaborateRequest): Promise<StartedTurn> {
    if (disposed) throw new Error('内核已停止');
    const turnId = `t_${Date.now().toString(36)}_${(++turnSeq).toString(36)}`;
    if (activeRuns.has(sessionId)) await cancelSessionInternal(sessionId);

    const { persisted: persistedAtts, brainAttachments, extraTexts } = normalizeChatAttachments(req.attachments);
    const team = agents ? agents.resolveTeam(req.agentIds) : [];
    const builderAgent = team.find((a) => a.id === 'builder');
    const snap = snapshots.create({ title: `协同: ${(text || '多Agent').slice(0, 22)}`, source: 'auto' });
    const snapshotDurationMs = Math.max(1, Math.round(snap.durationMs ?? 1));
    const userMeta: Record<string, unknown> = { collaborate: true, agentIds: team.map((a) => a.id), snapshotId: snap.id };
    if (req.pointTarget) userMeta.pointTarget = req.pointTarget;
    if (req.growTarget) userMeta.growTarget = req.growTarget;
    if (req.wiredContext) userMeta.wiredContext = req.wiredContext;
    if (persistedAtts.length > 0) userMeta.attachments = persistedAtts;

    const userMsg = memory.addMessage(sessionId, 'user', text, userMeta);
    store.touchSession(sessionId, text || '多 Agent 协同');
    broadcast({ type: 'snapshot:created', snapshot: snap, snapshotDurationMs });
    broadcast({
      type: 'chat:user_saved',
      sessionId,
      turnId,
      messageId: userMsg.id,
      snapshotId: snap.id,
      createdAt: userMsg.createdAt,
    });
    const growthAgent = builderAgent?.capabilities.canvasGrow ? builderAgent : team.find((a) => a.capabilities.canvasGrow);
    const reportGrowth = startGrowStatus(req, sessionId, turnId, snap, snapshotDurationMs, growthAgent);

    const abort = new AbortController();
    const run: ActiveSessionRun = {
      sessionId,
      turnId,
      abort,
      brain: null,
      streaming: false,
      startedAt: Date.now(),
      promise: Promise.resolve(),
    };
    activeRuns.set(sessionId, run);

    run.promise = (async () => {
      try {
        if (abort.signal.aborted) return;
        const tracker = createTurnTracker();
        const recalls = memory.recall(text, { excludeIds: [userMsg.id] });
        if (recalls.length > 0) broadcast({ type: 'chat:recall', sessionId, turnId, hits: recalls });

        const cfg = store.readConfig();
        if (pendingBrainReload || fingerprintBrains(store.paths.growDir) !== lastBrainsFp) {
          await reloadBrainsIfChangedInternal(false, sessionId);
        }
        const sysCtx = buildSystemContext(sessionId, text, recalls, req);
        const promptText = extraTexts.length > 0 ? `${text}\n\n${extraTexts.join('\n\n')}` : text;

        // Phase 1: Heterogeneous parallel read-only fan-out across specialist agents
        const agentReports: AgentReportRecord[] = team.length > 0
          ? await Promise.all(
              team.map((agent) =>
                runSpecialistAgent({
                  agent,
                  sessionId,
                  turnId,
                  promptText,
                  baseSystemContext: sysCtx,
                  attachments: brainAttachments,
                  effort: cfg.effort,
                  tracker,
                  signal: abort.signal,
                })
              )
            )
          : [];
        if (abort.signal.aborted || disposed) return;

        // Phase 2: Primary brain synthesis & atomic execution (may edit grow/ and trigger shadow build)
        // 仅当本次参会团队显式包含 'builder' 时采用其模型，否则一律尊重用户当前活跃主脑 cfg.brain / cfg.model
        const synthResolved = builderAgent
          ? await resolveAvailableBrain(builderAgent.brain, builderAgent.model)
          : await resolveAvailableBrain(cfg.brain, cfg.model);
        run.brain = synthResolved.brain;
        run.providerId = brainIdToBuiltinProviderId(synthResolved.brainId);
        run.model = synthResolved.model || undefined;
        run.effort = synthResolved.effort;

        const reportsBlock = agentReports.length > 0
          ? [
              '## 异构多 Agent 并行会诊意见汇总',
              '以下多位专家已并行完成独立分析。请综合各方洞见、吸纳关键挑刺、给出最终拍板结论并按需直接执行落地（如修改 grow/ 模块）：',
              ...agentReports.map(
                (r) => `### ${r.name}（${r.role} · ${r.brain}/${r.model || 'default'} · ${r.status === 'done' ? `${(r.elapsedMs / 1000).toFixed(1)}s` : '异常'}）\n${r.output || '(无输出)'}`
              ),
            ].join('\n\n')
          : '';
        const synthSysCtx = reportsBlock ? `${sysCtx}\n\n---\n\n${reportsBlock}` : sysCtx;
        const growBefore = fingerprintGrowCode(store.paths.growDir);
        const brainsBefore = fingerprintBrains(store.paths.growDir);

        const first = await runBrainTurn(
          synthResolved.brain,
          sessionId,
          turnId,
          promptText,
          synthSysCtx,
          brainAttachments.length > 0 ? brainAttachments : undefined,
          synthResolved.model || undefined,
          synthResolved.effort,
          tracker,
          run
        );
        const post = await runPostTurnBuildAndHeal({
          brain: synthResolved.brain,
          sessionId,
          turnId,
          sysCtx: synthSysCtx,
          model: synthResolved.model || undefined,
          effort: synthResolved.effort,
          tracker,
          run,
          growBefore,
          brainsBefore,
          initial: first,
          reportGrowth,
        });

        if (abort.signal.aborted || disposed) return;
        if (post.hadError) {
          finishGrowStatus(reportGrowth, post);
          return;
        }
        const finalText = ingestLocalImagesInText(post.fullText, blobs, store.paths);
        const { timeline, metrics } = tracker.finalize(
          synthResolved.brainId,
          synthResolved.model || synthResolved.brain.id,
          (s) => ingestLocalImagesInText(s, blobs, store.paths)
        );
        const asstMeta = {
          ...(agentReports.length > 0 ? { agentReports } : {}),
          timeline,
          metrics,
        };
        const asstMsg = finalText.trim() || agentReports.length > 0 || timeline.length > 0
          ? memory.addMessage(sessionId, 'assistant', finalText, asstMeta)
          : null;
        if (asstMsg) store.touchSession(sessionId);
        finishGrowStatus(reportGrowth, post);
        broadcast({ type: 'chat:done', sessionId, turnId, fullText: finalText, messageId: asstMsg?.id, agentReports, timeline, metrics });
        if (asstMsg && !disposed) {
          void memory.compactSessionIfNeeded(sessionId).catch(() => {});
        }
        if (asstMsg && shouldRunMemoryDistill(text, finalText, req) && !disposed) {
          void memory.ingestAndDistill({
            userMsgId: userMsg.id, assistantMsgId: asstMsg.id, userText: text, assistantText: finalText,
            signal: disposeAbort.signal,
            onMemoryAdded: (items) => {
              if (!disposed) broadcast({ type: 'memory:added', id: items[0]?.id, section: items[0]?.section, text: items[0]?.text ?? '', items });
            },
          });
        }
      } catch (err) {
        if (!abort.signal.aborted && !disposed) {
          const error = sanitizeError(err instanceof Error ? err.message : String(err));
          reportGrowth?.({ phase: 'error', error });
          broadcast({ type: 'chat:error', sessionId, turnId, message: error });
        }
      } finally {
        if (abort.signal.aborted && !disposed) reportGrowth?.({ phase: 'error', error: '组件生长已取消' });
        if (activeRuns.get(sessionId) === run) {
          activeRuns.delete(sessionId);
        }
        if (pendingBrainReload && activeRuns.size === 0 && !disposed) {
          void reloadBrainsIfChanged();
        }
      }
    })();

    return { sessionId, turnId, messageId: userMsg.id, snapshotId: snap.id, snapshotDurationMs };
  }

  async function startChat(req: ChatRequest): Promise<StartedTurn> {
    const agent = getRequestedAgent(req.agentId);
    const { sessionId, text } = resolveTargetSession(req, '新对话');
    return serializeSessionOp(sessionId, () => startChatOnSession(sessionId, text, req, agent));
  }

  async function collaborateAgents(req: CollaborateRequest): Promise<StartedTurn> {
    const { sessionId, text } = resolveTargetSession(req, '多 Agent 协同');
    return serializeSessionOp(sessionId, () => collaborateOnSession(sessionId, text, req));
  }

  async function steer(req: ChatRequest) {
    const agent = getRequestedAgent(req.agentId);
    const { sessionId, text } = resolveTargetSession(req, '新对话');
    return serializeSessionOp(sessionId, async () => {
      const run = activeRuns.get(sessionId);
      const botTarget = agent ? await resolveAgentTurnTarget(agent, req) : undefined;
      const reqProvider = botTarget?.provider.id || (typeof req.providerId === 'string' ? req.providerId.trim() : '');
      const sameProvider = !reqProvider || !run?.providerId || reqProvider === run.providerId;
      const selectedProvider = run?.providerId ? store.getProvider(run.providerId) : null;
      const requestedModel = typeof req.model === 'string' ? req.model.trim() : '';
      const sameModel = botTarget ? botTarget.model === run?.model : !requestedModel || requestedModel === run?.model;
      const sameAgent = agent?.id === run?.agent?.id &&
        (!agent || Boolean(run?.agent && run.effort === botTarget?.effort &&
          run.agent.memoryIsolated === agent.memoryIsolated &&
          run.agent.capabilities.memorySearch === agent.capabilities.memorySearch &&
          agentPersona(run.agent) === agentPersona(agent)));
      const currentSelection = selectedProvider && selectProviderModel(
        currentModelCatalog(selectedProvider), run?.model, store.readConfig().effort, run?.effort,
      );
      const modelStillEnabled = !run?.providerId || (currentSelection && currentSelection.model === run.model);
      if (
        run &&
        run.streaming &&
        run.brain?.steer &&
        sameAgent &&
        sameProvider &&
        sameModel &&
        modelStillEnabled &&
        req.sessionId &&
        req.sessionId === sessionId &&
        text &&
        !req.attachments?.length &&
        !req.pointTarget &&
        !req.growTarget &&
        !req.wiredContext
      ) {
        const steered = await run.brain.steer(run.brainSessionId ?? sessionId, text).catch((err: unknown) => {
          onEvent?.('brain', 'warn', sanitizeError(err instanceof Error ? err.message : String(err)));
          return false;
        });
        if (steered) {
          const botMeta = agent ? {
            agentId: agent.id,
            providerId: run.providerId,
            model: run.model,
            ...(run.fallbackFrom ? { fallbackFrom: run.fallbackFrom } : {}),
          } : undefined;
          const steeredMsg = memory.addMessage(sessionId, 'user', text, botMeta);
          store.touchSession(sessionId);
          broadcast({
            type: 'chat:user_saved',
            sessionId,
            turnId: run.turnId,
            messageId: steeredMsg.id,
            createdAt: steeredMsg.createdAt,
            ...botMeta,
          });
          return { ok: true, steered: true, sessionId, messageId: steeredMsg.id, turnId: run.turnId };
        }
      }
      return { ok: true, steered: true, ...(await startChatOnSession(sessionId, text, req, agent, botTarget)) };
    });
  }

  return {
    startChat,
    handleUserTurn: startChat,
    collaborateAgents,
    cancel: cancelAllOrOne,
    abort: cancelAllOrOne,
    steer,
    warmup: () => {
      if (!disposed) {
        const activeProv = getActiveProviderProfile();
        void loadProviderAdapter(activeProv).then((b) => b.warmup?.()).catch(() => {});
      }
    },
    async dispose() {
      disposed = true;
      disposeAbort.abort();
      await cancelAllOrOne();
      await Promise.allSettled(Array.from(providerAdapterLoading.values()));
      for (const [, entry] of providerAdapters) {
        if (entry.isOverride) continue;
        try { await entry.adapter.dispose?.(); } catch { /* ignore */ }
      }
      providerAdapters.clear();
      providerSeenMsgCount.clear();
      sessionLastProvider.clear();
      cleanupOldHotBrains(null);
    },
    async getBrainsSummary(force = false) {
      if (!force && summaryCache && Date.now() - summaryCache.ts < 15_000) return summaryCache.data;
      if (!force && summaryInFlight) return summaryInFlight;
      if (force) summaryEpoch += 1;
      const reqEpoch = summaryEpoch;
      const p = fetchSummary().then((data) => {
        if (reqEpoch === summaryEpoch) summaryCache = { ts: Date.now(), data };
        return data;
      }).finally(() => { if (summaryInFlight === p) summaryInFlight = null; });
      summaryInFlight = p;
      return p;
    },
    invalidateSummaryCache: () => {
      summaryEpoch += 1;
      summaryCache = null;
      summaryInFlight = null;
      providerStatusEpoch += 1;
      providerStatusCache = null;
      providerStatusInFlight = null;
    },
    invalidateProviderCache,
    invalidateProviderModels,
    getPublicProviderStatus,
    listPublicProviders,
    testProvider,
    getUnifiedModels,
    reloadBrainsIfChanged,
    getActiveBrainsDir: getActiveBrainsDirInternal,
    getBrainDiagnostics: () => ({
      reloadCount: brainReloadCount,
      activeBrain: store.readConfig().brain,
      activeProviderId: store.readConfig().activeProviderId || brainIdToBuiltinProviderId(store.readConfig().brain),
      activeModel: store.readConfig().model,
    }),
    isEditing: (sessionId?: string) => (sessionId ? activeRuns.has(sessionId) : activeRuns.size > 0 || growWriteDepth > 0),
    isRunning: (sessionId?: string) => (sessionId ? activeRuns.has(sessionId) : activeRuns.size > 0),
    getActiveSessions: () => Array.from(activeRuns.keys()),
    growWriteMutex,
    runWithGrowWriteLock,
    /**
     * 自制 Bot 专用只读调脑通道：
     * - 强制 readOnly: true，严禁修改文件或执行终端命令
     * - 不拍源码快照、不写入主聊天 sessions/messages、不触发编译热替换
     */
    async askBrain(input: AskBrainInput): Promise<{ brain: BrainId; model: string; providerId?: string; fallbackFrom?: string; stream: AsyncIterable<BrainEvent> }> {
      if (disposed) throw new Error('内核已停止');
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
      if (!prompt && !(input.attachments?.length)) throw new Error('prompt 不能为空');

      const cfg = store.readConfig();
      const agent = getRequestedAgent(input.agentId);

      let targetBrain: BrainId;
      let targetModel: string;
      let targetProviderId: string;
      let targetEffort: EffortLevel;
      let brain: BrainAdapter;
      let fallbackFrom: string | undefined;

      const explicitProvId = typeof input.providerId === 'string' && input.providerId.trim() ? input.providerId.trim() : undefined;
      if (agent) {
        const target = await resolveAgentTurnTarget(agent, {
          providerId: explicitProvId ?? (input.brain ? brainIdToBuiltinProviderId(input.brain) : undefined),
          model: input.model,
          effort: input.effort,
        });
        brain = target.brain;
        targetBrain = target.brainId;
        targetModel = target.model ?? '';
        targetEffort = target.effort;
        targetProviderId = target.provider.id;
        fallbackFrom = target.fallbackFrom;
      } else if (explicitProvId) {
        const target = resolveTurnTarget({ providerId: explicitProvId, model: input.model, effort: input.effort });
        brain = await loadProviderAdapter(target.provider);
        targetBrain = target.brainId;
        targetModel = target.model ?? '';
        targetEffort = target.effort;
        targetProviderId = target.provider.id;
      } else {
        const prefBrain: BrainId = input.brain ?? cfg.brain;
        const prefModel = (typeof input.model === 'string' && input.model.trim()) ? input.model.trim() : cfg.model;
        const resolved = await resolveAvailableBrain(prefBrain, prefModel, input.effort);
        targetBrain = resolved.brainId;
        targetModel = resolved.model;
        targetEffort = resolved.effort;
        brain = resolved.brain;
        targetProviderId = brainIdToBuiltinProviderId(targetBrain);
      }
      const { brainAttachments, extraTexts } = normalizeChatAttachments(input.attachments);
      const userText = extraTexts.length > 0 ? `${prompt}\n\n${extraTexts.join('\n\n')}` : prompt;

      const sysParts = [
        '你正在白境（Baijing）的自制 Bot 只读问答通道中运行。',
        '【安全硬规矩】本次调用为严格只读模式：严禁修改、创建或删除任何文件，严禁执行终端命令；只专注完成本次回答。',
      ];
      if (agent) {
        sysParts.push(agentPersona(agent));
        const echoCtx = memory.buildEchoPromptContext(prompt, { scopeKeys: collectScopeKeys(undefined, agent) });
        if (echoCtx.text) sysParts.push(`## 用户长期记忆\n${echoCtx.text}`);
      }
      if (typeof input.systemPrompt === 'string' && input.systemPrompt.trim()) {
        sysParts.push(input.systemPrompt.trim());
      }
      const systemContext = sysParts.join('\n\n');
      const sid = `bot_${Date.now().toString(36)}_${(++turnSeq).toString(36)}`;

      const combinedAbort = new AbortController();
      const relayAbort = () => combinedAbort.abort();
      if (input.signal.aborted || disposeAbort.signal.aborted) combinedAbort.abort();
      input.signal.addEventListener('abort', relayAbort, { once: true });
      disposeAbort.signal.addEventListener('abort', relayAbort, { once: true });

      const rawIter = promptWithAgent(brain, {
        sessionId: sid,
        userText,
        systemContext,
        attachments: brainAttachments.length > 0 ? brainAttachments : undefined,
        model: targetModel || undefined,
        effort: targetEffort,
        readOnly: true,
        signal: combinedAbort.signal,
      }, agent);

      const stream: AsyncIterable<BrainEvent> = {
        async *[Symbol.asyncIterator]() {
          let acc = '';
          let emittedDone = false;
          try {
            assertTurnModelEnabled(targetProviderId, targetModel || undefined, targetEffort);
            for await (const ev of rawIter) {
              if (combinedAbort.signal.aborted) break;
              if (ev.type === 'delta') { acc += ev.text; yield ev; }
              else if (ev.type === 'error') { yield { type: 'error', message: sanitizeError(ev.message) }; }
              else if (ev.type === 'done') {
                emittedDone = true;
                const finalText = ingestLocalImagesInText(ev.fullText || acc, blobs, store.paths);
                yield { type: 'done', fullText: finalText };
              } else {
                yield ev;
              }
            }
            if (!emittedDone && !combinedAbort.signal.aborted) {
              yield { type: 'done', fullText: ingestLocalImagesInText(acc, blobs, store.paths) };
            }
          } finally {
            input.signal.removeEventListener('abort', relayAbort);
            disposeAbort.signal.removeEventListener('abort', relayAbort);
          }
        },
      };

      return { brain: targetBrain, model: targetModel, providerId: targetProviderId, fallbackFrom, stream };
    },
    /** 通道连通性与首包延迟快速测速（严格 readOnly: true，最多 15s） */
    async testBrainConnection(
      brainId: BrainId,
      modelOverride?: string,
      signal?: AbortSignal
    ): Promise<{ ok: boolean; latencyMs: number; model?: string; error?: string }> {
      const t0 = performance.now();
      const elapsed = () => Math.max(1, Math.round(performance.now() - t0));
      if (disposed) return { ok: false, latencyMs: elapsed(), error: '内核已停止' };

      const cfg = store.readConfig();
      const targetModel =
        (typeof modelOverride === 'string' && modelOverride.trim())
          ? modelOverride.trim()
          : brainId === 'openai'
            ? (cfg.openaiModel || (cfg.brain === 'openai' ? cfg.model : ''))
            : brainId === 'anthropic'
              ? (cfg.anthropicModel || (cfg.brain === 'anthropic' ? cfg.model : ''))
              : (cfg.brain === brainId ? cfg.model : '');

      try {
        const profile = store.getProvider(brainIdToBuiltinProviderId(brainId));
        if (!profile) return { ok: false, latencyMs: 0, error: '未找到指定的大脑通道' };
        const selected = requireProviderModel(profile, targetModel, cfg.effort);
        const brain = await loadProviderAdapter(profile);
        const avail = await brain.isAvailable();
        if (!avail.ok) {
          return { ok: false, latencyMs: elapsed(), model: targetModel || undefined, error: avail.reason || '该通道尚未配置或不可用' };
        }
        let chosenModel = selected.model;
        if (!chosenModel) {
          const models = await brain.listModels();
          chosenModel = models[0]?.id;
        }

        const timeoutCtrl = new AbortController();
        const timer = setTimeout(() => timeoutCtrl.abort(), 15_000);
        const onOuterAbort = () => timeoutCtrl.abort();
        signal?.addEventListener('abort', onOuterAbort, { once: true });
        disposeAbort.signal.addEventListener('abort', onOuterAbort, { once: true });

        try {
          const sid = `ping_${brainId}_${Date.now().toString(36)}`;
          let errMsg: string | null = null;
          assertTurnModelEnabled(profile.id, chosenModel, selected.effort);
          for await (const ev of brain.prompt({
            sessionId: sid,
            userText: 'Reply with OK',
            systemContext: 'You are a connectivity check. Reply with OK only. Do not call any tools.',
            model: chosenModel || undefined,
            effort: selected.effort,
            readOnly: true,
            signal: timeoutCtrl.signal,
          })) {
            if (ev.type === 'error') {
              errMsg = sanitizeError(ev.message);
              break;
            }
            if ((ev.type === 'delta' && ev.text.trim()) || (ev.type === 'done' && ev.fullText.trim())) {
              const latencyMs = elapsed();
              timeoutCtrl.abort();
              return { ok: true, latencyMs, model: chosenModel || undefined };
            }
          }
          if (errMsg) return { ok: false, latencyMs: elapsed(), model: chosenModel || undefined, error: errMsg };
          if (timeoutCtrl.signal.aborted) {
            return { ok: false, latencyMs: elapsed(), model: chosenModel || undefined, error: '连接测速超时（>15s）' };
          }
          return { ok: false, latencyMs: elapsed(), model: chosenModel || undefined, error: '供应商没有返回有效应答' };
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onOuterAbort);
          disposeAbort.signal.removeEventListener('abort', onOuterAbort);
        }
      } catch (err) {
        return {
          ok: false,
          latencyMs: elapsed(),
          model: targetModel || undefined,
          error: sanitizeError(err instanceof Error ? err.message : String(err)),
        };
      }
    },
    /**
     * 授权定时任务专用无人值守大脑执行通道：
     * - 强制 readOnly: true，严禁写入源码或执行命令
     * - 绝不触发画布编译热替换，仅返回纯文本简报/摘要供调度器落库与通知
     */
    async runScheduledBrain(opts: { jobId: string; prompt: string; agentId?: string; signal: AbortSignal }): Promise<string> {
      if (disposed) throw new Error('内核已停止');
      if (opts.signal.aborted) throw new Error('定时任务已取消');
      const agent = getRequestedAgent(opts.agentId);
      const botTarget = agent ? await resolveAgentTurnTarget(agent, {}) : undefined;
      const target = botTarget ?? resolveTurnTarget({});
      const brain = botTarget?.brain ?? await loadProviderAdapter(target.provider);
      if (opts.signal.aborted) throw new Error('定时任务已取消');
      const echoCtx = memory.buildEchoPromptContext(opts.prompt, { scopeKeys: collectScopeKeys(undefined, agent) });
      const sysParts = [
        '你正在白境（Baijing）的「已授权后台定时任务」无人值守模式下运行。',
        '【安全硬规矩】本次调用为严格只读模式：严禁修改、创建或删除任何源码文件，严禁执行终端命令；只负责根据已有记忆/数据生成简洁、清晰、可直接展示给用户的中文结果。',
      ];
      if (agent) sysParts.push(agentPersona(agent));
      if (echoCtx.text) sysParts.push(`## 用户长期记忆\n${echoCtx.text}`);
      const sysCtx = sysParts.join('\n\n');
      const sid = `sched_${opts.jobId}_${Date.now().toString(36)}`;
      let fullText = '';
      let errMsg: string | null = null;
      assertTurnModelEnabled(target.provider.id, target.model, target.effort);
      for await (const ev of promptWithAgent(brain, {
        sessionId: sid,
        userText: opts.prompt,
        systemContext: sysCtx,
        model: target.model,
        effort: target.effort,
        readOnly: true,
        signal: opts.signal,
      }, agent)) {
        if (opts.signal.aborted) break;
        if (ev.type === 'delta') fullText += ev.text;
        else if (ev.type === 'error') errMsg = sanitizeError(ev.message);
        else if (ev.type === 'done' && ev.fullText) fullText = ev.fullText;
      }
      if (opts.signal.aborted) throw new Error('定时任务已取消');
      if (errMsg) throw new Error(errMsg);
      return fullText.trim();
    },
  };
}
