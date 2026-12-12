import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { estimateTokens, UsageAccumulator } from './token-utils.ts';
import type {
  AgyUsageGroup,
  AgyUsageReport,
  BrainAdapter,
  BrainAttachment,
  BrainContext,
  BrainEvent,
  BrainModelInfo,
  BrainPromptInput,
  EffortLevel,
} from './types.ts';

export { estimateTokens };

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

interface AcpSessionState {
  acpSessionId: string;
  modelId?: string;
  modeId?: string;
  lastSystemContext?: string;
  sentSections: Set<string>;
}

const EPHEMERAL_TURN_SECTION_RE = /^## 当前(?:画布生长目标|指向改造目标)\b/;
const MAX_CACHED_SYSTEM_SECTIONS = 256;

/**
 * 按 `\n\n---\n\n` 板块对 systemContext 做会话级增量差分：
 * - 已在本 ACP 会话成功发送过的静态/历史板块（契约锚点、ECHO.md、Bot 人设、滚动摘要、连线上下文、已召回条目）0 字节跳过；
 * - 单轮显式点选目标（@Point-to-Grow / @点我微调）当轮始终保留发送，且不破坏静态板块缓存。
 */
export function diffSystemContextSections(
  rawSystemContext: string,
  sentSections: ReadonlySet<string>,
): { deltaText: string; newCacheableSections: string[] } {
  const trimmed = rawSystemContext.trim();
  if (!trimmed) return { deltaText: '', newCacheableSections: [] };
  const sections = trimmed
    .split(/\n\n---\n\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const toSend: string[] = [];
  const newCacheableSections: string[] = [];
  const seenInTurn = new Set<string>();

  for (const sec of sections) {
    if (seenInTurn.has(sec)) continue;
    seenInTurn.add(sec);
    if (EPHEMERAL_TURN_SECTION_RE.test(sec)) {
      toSend.push(sec);
      continue;
    }
    if (!sentSections.has(sec)) {
      toSend.push(sec);
      newCacheableSections.push(sec);
    }
  }

  return {
    deltaText: toSend.join('\n\n---\n\n'),
    newCacheableSections,
  };
}

function commitSentSystemSections(target: Set<string>, sections: readonly string[]): void {
  for (const sec of sections) {
    if (target.has(sec)) continue;
    if (target.size >= MAX_CACHED_SYSTEM_SECTIONS) {
      const oldest = target.values().next().value;
      if (oldest !== undefined) target.delete(oldest);
    }
    target.add(sec);
  }
}

interface ActiveTurn {
  sessionId: string;
  acpSessionId: string;
  queue: AsyncEventQueue<BrainEvent>;
  fullText: string;
  thoughtText: string;
  startedTools: Set<string>;
  endedTools: Set<string>;
  pendingSteer: string | null;
  readOnly: boolean;
  usageAcc: UsageAccumulator;
}

export interface PermissionDecision {
  allow: boolean;
  reason: string;
}

class AsyncEventQueue<T> {
  private items: T[] = [];
  private waiters: Array<(r: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length) {
      this.waiters.shift()!({ value: undefined as any, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      if (this.items.length) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) return;
      const next = await new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      if (next.done) return;
      yield next.value;
    }
  }
}

function runCapture(cmd: string, args: string[], timeoutMs = 10_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

export async function detectAgyPath(override?: string): Promise<string | null> {
  const trimmed = override?.trim();
  if (trimmed && fs.existsSync(trimmed)) return path.resolve(trimmed);

  // 优先走零子进程开销的 Bun.which，避免在 Windows GUI 壳下反复拉起 where.exe
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    const inPath = Bun.which('agy') ?? (process.platform === 'win32' ? Bun.which('agy.exe') : null);
    if (inPath && fs.existsSync(inPath)) return path.resolve(inPath);
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const candidate = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  } else {
    const localBin = path.join(os.homedir(), '.local', 'bin', 'agy');
    if (fs.existsSync(localBin)) return path.resolve(localBin);
  }

  // 仅在非 Bun 运行时（无 Bun.which）降级回退到外部命令，且强制 windowsHide: true
  if (typeof Bun === 'undefined' || typeof Bun.which !== 'function') {
    const locator = process.platform === 'win32' ? 'where' : 'which';
    const found = await runCapture(locator, ['agy'], 4000);
    if (found.code === 0) {
      for (const line of found.stdout.split(/\r?\n/)) {
        const candidate = line.trim();
        if (candidate && fs.existsSync(candidate)) return path.resolve(candidate);
      }
    }
  }
  return null;
}

function classifyUsageFamily(groupName: string): 'gemini' | 'claude' | 'other' {
  if (/claude|gpt/i.test(groupName)) return 'claude';
  if (/gemini/i.test(groupName)) return 'gemini';
  return 'other';
}

function parsePct(raw?: string): number | null {
  if (!raw) return null;
  const m = /(\d+(?:\.\d+)?)\s*%?/.exec(raw.trim());
  if (!m) return null;
  const n = Math.round(Number.parseFloat(m[1]));
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

function normalizeResetTime(raw?: string): string | null {
  const s = raw?.trim();
  if (!s) return null;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return s;
}

export function parseAgyUsageOutput(stdout: string): AgyUsageGroup[] {
  const map = new Map<string, AgyUsageGroup>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [groupName, metric, pctRaw, resetRaw] = cols;
    if (!groupName || !metric) continue;

    let entry = map.get(groupName);
    if (!entry) {
      entry = {
        name: groupName,
        family: classifyUsageFamily(groupName),
        fiveHourRemainingPct: null,
        fiveHourResetsAt: null,
        weeklyRemainingPct: null,
        weeklyResetsAt: null,
      };
      map.set(groupName, entry);
    }

    const pct = parsePct(pctRaw);
    const resetAt = normalizeResetTime(resetRaw);
    if (/five\s*hour|5\s*h/i.test(metric)) {
      entry.fiveHourRemainingPct = pct;
      entry.fiveHourResetsAt = resetAt;
    } else if (/weekly|week/i.test(metric)) {
      entry.weeklyRemainingPct = pct;
      entry.weeklyResetsAt = resetAt;
    }
  }
  return [...map.values()];
}

export async function queryAgyUsage(overridePath?: string, timeoutMs = 15_000): Promise<AgyUsageReport> {
  const fetchedAt = new Date().toISOString();
  const agyPath = await detectAgyPath(overridePath);
  if (!agyPath) {
    return { ok: false, fetchedAt, groups: [], error: '未检测到本地 Antigravity CLI (agy.exe)' };
  }

  let code = -1;
  let stdout = '';
  let stderr = '';
  let timedOut = false;

  if (typeof Bun !== 'undefined' && typeof Bun.spawn === 'function') {
    const child = Bun.spawn([agyPath, 'usage'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    try {
      [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
    } catch (err) {
      clearTimeout(timer);
      return {
        ok: false,
        fetchedAt,
        groups: [],
        error: `查询 agy usage 失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  } else {
    const res = await runCapture(agyPath, ['usage'], timeoutMs);
    code = res.code;
    stdout = res.stdout;
    stderr = res.stderr;
  }

  if (timedOut) {
    return { ok: false, fetchedAt, groups: [], error: `查询 agy usage 超时（>${Math.round(timeoutMs / 1000)}s）` };
  }
  const groups = parseAgyUsageOutput(stdout);
  if (code !== 0 && !groups.length) {
    const detail = stderr.trim().slice(0, 200) || `exit=${code}`;
    return { ok: false, fetchedAt, groups: [], error: `agy usage 执行失败: ${detail}` };
  }
  if (!groups.length) {
    return { ok: false, fetchedAt, groups: [], error: 'agy usage 未返回有效额度数据' };
  }
  return { ok: true, fetchedAt, groups };
}

export interface AgyImageGenerationOptions {
  prompt: string;
  overridePath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  /** 可选覆盖 brain 根目录（供单测注入隔离目录），默认 ~/.gemini/antigravity-cli/brain */
  brainRootDir?: string;
}

export interface AgyImageGenerationResult {
  bytes: Buffer;
  conversationId: string;
  filePath: string;
}

const AGY_CONV_ID_RE = /^[a-zA-Z0-9_-]{8,96}$/;
const AGY_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const AGY_PATH_IN_TEXT_RE = /(?:[a-zA-Z]:[\\/]|\/)[^\s"'`<>|*?]+\.(?:png|jpe?g|webp|gif)\b/gi;

function isRealPathInside(targetPath: string, rootRealPath: string): boolean {
  if (hasNtfsAds(targetPath)) return false;
  const normTarget = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const normRoot = process.platform === 'win32' ? path.resolve(rootRealPath).toLowerCase() : path.resolve(rootRealPath);
  const rel = path.relative(normRoot, normTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 严格限定在指定 conversation 的 brain 目录内解析生成图片路径，杜绝提示词注入越界读取任意本机文件。
 */
export function resolveAgyGeneratedImagePath(
  conversationId: string,
  responseText: string,
  brainRootDir?: string,
): string | null {
  const cid = conversationId.trim();
  if (!AGY_CONV_ID_RE.test(cid)) return null;
  const root = brainRootDir || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
  const convDir = path.join(root, cid);
  if (!fs.existsSync(convDir)) return null;

  let realConvDir: string;
  try {
    realConvDir = fs.realpathSync(convDir);
  } catch {
    return null;
  }

  const acceptIfConfined = (rawCandidate: string): string | null => {
    const cleaned = rawCandidate.trim().replace(/^["'`(<[]+|["'`>)\],.]+$/g, '');
    if (!cleaned || !AGY_IMAGE_EXT_RE.test(cleaned)) return null;
    try {
      if (!fs.existsSync(cleaned)) return null;
      const st = fs.statSync(cleaned);
      if (!st.isFile() || st.size <= 0) return null;
      const realFile = fs.realpathSync(cleaned);
      if (!isRealPathInside(realFile, realConvDir)) return null;
      return realFile;
    } catch {
      return null;
    }
  };

  // 1) 优先匹配回复中显式给出的图片路径（但必须通过 realpath 沙箱边界校验）
  const matches = responseText.match(AGY_PATH_IN_TEXT_RE) ?? [];
  for (let i = matches.length - 1; i >= 0; i--) {
    const accepted = acceptIfConfined(matches[i]!);
    if (accepted) return accepted;
  }

  // 2) 回退：直接扫描该 conversation 目录下最新生成的图片（跳过 .system_generated）
  const found: Array<{ file: string; mtimeMs: number }> = [];
  const scanDir = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === '.system_generated' || ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < 1) scanDir(abs, depth + 1);
      } else if (ent.isFile() && AGY_IMAGE_EXT_RE.test(ent.name)) {
        const accepted = acceptIfConfined(abs);
        if (accepted) {
          try {
            found.push({ file: accepted, mtimeMs: fs.statSync(accepted).mtimeMs });
          } catch {
            // ignore stat race
          }
        }
      }
    }
  };
  scanDir(realConvDir, 0);
  if (!found.length) return null;
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0]!.file;
}

function parseAgyPrintJson(stdout: string): {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
} | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object') return direct;
  } catch {
    // try line-by-line from bottom
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // keep scanning
    }
  }
  return null;
}

/**
 * 通过本机已登录的 Antigravity CLI (`agy`) 调用内置 Nano Banana (`image-generator`) 免 Key 生图。
 * - 全程 windowsHide: true，无黑窗、零孤儿进程；
 * - 独立临时空目录作为 cwd，不触碰用户工作区；
 * - 产物路径通过 conversation_id + realpath 严格锁死在本次 brain 会话目录下。
 */
export async function generateAgyImage(opts: AgyImageGenerationOptions): Promise<AgyImageGenerationResult> {
  const agyPath = await detectAgyPath(opts.overridePath);
  if (!agyPath) {
    throw new Error('未检测到本地 Antigravity CLI (agy.exe)');
  }
  opts.signal?.throwIfAborted();

  const timeoutMs = Math.max(15_000, opts.timeoutMs ?? 120_000);
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const driverPrompt = [
    'Immediately invoke the built-in image-generator subagent (TypeName="image-generator") to generate exactly ONE 1:1 square image matching the brief below.',
    'Do not run shell commands, do not read or write workspace files, and do not add text or watermarks unless explicitly requested.',
    'After image-generator returns the saved image path, reply ONLY with that exact absolute file path.',
    '',
    'Brief:',
    opts.prompt.trim().slice(0, 4000),
  ].join('\n');

  const args = [
    '--model', 'gemini-4-hydrogen-low',
    '--print', driverPrompt,
    '--output-format', 'json',
    '--print-timeout', `${Math.max(30, Math.ceil(timeoutMs / 1000))}s`,
    '--disable-slash-commands',
    '--dangerously-skip-permissions',
  ];

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nion-agy-img-'));
  let stdout = '';
  let stderr = '';
  let code = -1;
  let timedOut = false;
  let aborted = false;

  try {
    if (typeof Bun !== 'undefined' && typeof Bun.spawn === 'function') {
      const child = Bun.spawn([agyPath, ...args], {
        cwd: workDir,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        windowsHide: true,
      });
      const killChild = () => {
        try { child.kill(); } catch { /* ignore */ }
      };
      const onAbort = () => {
        aborted = true;
        killChild();
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);
      try {
        [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      }
    } else {
      await new Promise<void>((resolveRun, rejectRun) => {
        const child = spawn(agyPath, args, {
          cwd: workDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        const killChild = () => {
          try { child.kill(); } catch { /* ignore */ }
        };
        const onAbort = () => {
          aborted = true;
          killChild();
        };
        opts.signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, timeoutMs);
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', (err) => {
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', onAbort);
          rejectRun(err);
        });
        child.on('close', (exitCode) => {
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', onAbort);
          code = exitCode ?? -1;
          resolveRun();
        });
      });
    }
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  if (aborted || opts.signal?.aborted) {
    throw new Error('图像生成已取消');
  }
  if (timedOut) {
    throw new Error(`Antigravity Nano Banana 生图超时（>${Math.round(timeoutMs / 1000)}s）`);
  }

  const parsed = parseAgyPrintJson(stdout);
  if (!parsed) {
    const detail = stderr.trim().slice(0, 240) || stdout.trim().slice(0, 240) || `exit=${code}`;
    throw new Error(`Antigravity 生图未返回有效响应：${detail}`);
  }
  if (parsed.status !== 'SUCCESS' || parsed.error) {
    const detail = (parsed.error || stderr.trim() || `status=${parsed.status || 'UNKNOWN'}`).slice(0, 260);
    throw new Error(`Antigravity 生图失败：${detail}`);
  }

  const conversationId = String(parsed.conversation_id || '').trim();
  const imageFilePath = resolveAgyGeneratedImagePath(
    conversationId,
    String(parsed.response || ''),
    opts.brainRootDir,
  );
  if (!imageFilePath) {
    throw new Error('Antigravity 生图已完成，但未在本次会话产物目录中找到图片文件');
  }

  const st = fs.statSync(imageFilePath);
  if (st.size > maxBytes) {
    throw new Error(`生成图片超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`);
  }
  const bytes = fs.readFileSync(imageFilePath);
  if (!bytes.length) {
    throw new Error('生成图片文件为空');
  }
  return { bytes, conversationId, filePath: imageFilePath };
}

const EFFORT_SUFFIX_RE = /-(xhigh|high|medium|low)$/i;
const EFFORT_LABEL_RE = /\s*\((?:xhigh|high|medium|low|extra)\)\s*$/i;

function inferAgyProviderLabel(id: string): string {
  if (/^claude-/i.test(id)) return 'Anthropic Claude';
  if (/^gemini-/i.test(id)) return 'Google Gemini';
  if (/^(?:gpt-|o[134]-)/i.test(id)) return 'OpenAI';
  return 'Antigravity';
}

export function parseAgyModelMetadata(id: string, label: string): BrainModelInfo {
  const cleanId = id.trim();
  const cleanLabel = label.trim() || cleanId;
  const suffix = EFFORT_SUFFIX_RE.exec(cleanId);
  if (suffix) {
    const effort = suffix[1].toLowerCase() as EffortLevel;
    const familyId = cleanId.slice(0, -suffix[0].length);
    const baseLabel = cleanLabel.replace(EFFORT_LABEL_RE, '').trim() || cleanLabel;
    return {
      id: cleanId,
      label: cleanLabel,
      brain: 'antigravity',
      familyId,
      baseLabel,
      effort,
      providerLabel: inferAgyProviderLabel(cleanId),
    };
  }
  return {
    id: cleanId,
    label: cleanLabel,
    brain: 'antigravity',
    familyId: cleanId,
    baseLabel: cleanLabel,
    providerLabel: inferAgyProviderLabel(cleanId),
  };
}

function recordAcpUsage(acc: UsageAccumulator, raw: any): void {
  if (!raw || typeof raw !== 'object') return;
  const inputTokens = raw.inputTokens ?? raw.promptTokens ?? raw.prompt_tokens;
  const outputTokens = raw.outputTokens ?? raw.completionTokens ?? raw.completion_tokens;
  const totalTokens = raw.totalTokens ?? raw.total_tokens;
  const cachedTokens = raw.cachedReadTokens ?? raw.cachedTokens ?? raw.cached_tokens;
  if (
    typeof inputTokens === 'number' ||
    typeof outputTokens === 'number' ||
    typeof totalTokens === 'number'
  ) {
    acc.addExact({ inputTokens, outputTokens, totalTokens, cachedTokens });
  }
}

function hasNtfsAds(p: string): boolean {
  const withoutDrive = p.replace(/^[a-zA-Z]:/, '');
  return withoutDrive.includes(':');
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

export function normalizeTargetPath(raw: string, baseDir: string): string {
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
  // ACP on Windows occasionally emits "/C:/Users/..." paths
  if (/^\/[a-zA-Z]:[\\/]/.test(p)) p = p.slice(1);
  if (/^\\\\[?.]\\/.test(p) || hasNtfsAds(p)) return '';
  return path.resolve(baseDir, p);
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const normTarget = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const normDir = process.platform === 'win32' ? path.resolve(dirPath).toLowerCase() : path.resolve(dirPath);
  const rel = path.relative(normDir, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isSecretConfigPath(targetPath: string, repoRoot: string): boolean {
  if (!targetPath || hasNtfsAds(targetPath)) return true;
  const real = resolveRealPath(targetPath);
  if (hasNtfsAds(real)) return true;
  const expected = path.resolve(repoRoot, 'data', 'config.json').replace(/\\/g, '/').toLowerCase();
  for (const candidate of [targetPath, real]) {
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

function isProtectedRepoDir(targetPath: string, repoRoot: string): boolean {
  if (!targetPath || hasNtfsAds(targetPath)) return true;
  const real = resolveRealPath(targetPath);
  const protectedDirs = [
    path.join(repoRoot, 'core'),
    path.join(repoRoot, 'shell-rust'),
    path.join(repoRoot, 'data'),
  ];
  for (const dir of protectedDirs) {
    const realDir = resolveRealPath(dir);
    if (isInsideDir(targetPath, dir) || isInsideDir(real, realDir)) return true;
  }
  return isSecretConfigPath(targetPath, repoRoot);
}

const PATH_KEY_RE =
  /^(?:dest|destination|cwd|uri|(?:[a-z0-9]+[_-]?)*(?:path|paths|file|files|dir|dirs|directory|directories|folder|folders))$/i;

function collectToolPaths(toolCall: any, baseDir: string): { paths: string[]; hadInvalid: boolean } {
  const raw = new Set<string>();
  const visited = new Set<object>();
  const addValue = (val: unknown, depth = 0) => {
    if (depth > 4 || val == null) return;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && !/[\r\n]/.test(trimmed)) raw.add(trimmed);
    } else if (Array.isArray(val)) {
      for (const item of val) addValue(item, depth + 1);
    } else if (typeof val === 'object') {
      if (visited.has(val)) return;
      visited.add(val);
      for (const [k, v] of Object.entries(val)) {
        if (PATH_KEY_RE.test(k)) addValue(v, depth + 1);
      }
    }
  };
  const scanObject = (bag: unknown, depth = 0) => {
    if (depth > 4 || !bag || typeof bag !== 'object') return;
    if (visited.has(bag)) return;
    visited.add(bag);
    if (Array.isArray(bag)) {
      for (const item of bag) scanObject(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(bag)) {
      if (PATH_KEY_RE.test(k)) {
        addValue(v, depth + 1);
      } else if (v && typeof v === 'object') {
        scanObject(v, depth + 1);
      }
    }
  };
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) addValue(loc?.path);
  }
  if (Array.isArray(toolCall?.content)) {
    for (const item of toolCall.content) addValue(item?.path);
  }
  scanObject(toolCall?.args);
  scanObject(toolCall?.rawInput);
  const paths: string[] = [];
  let hadInvalid = false;
  for (const r of raw) {
    const norm = normalizeTargetPath(r, baseDir);
    if (!norm) hadInvalid = true;
    else paths.push(norm);
  }
  return { paths, hadInvalid };
}

function isCatastrophicCommand(cmd: string): boolean {
  const s = cmd.trim();
  if (!s) return false;
  if (/\bformat(\.com|\.exe)?\s+[a-z]:/i.test(s)) return true;
  if (/\b(diskpart|bcdedit|shutdown|restart-computer|stop-computer|cipher\s+\/w|mkfs(?:\.[a-z0-9]+)?|mklink)\b/i.test(s)) return true;
  if (/\bdd\b[\s\S]*?\bof=\/dev\//i.test(s)) return true;
  if (/\breg\s+delete\b/i.test(s)) return true;
  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/.test(s)) return true;
  if (/\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*?(?:^|[\s;|&])[-/](?:e|ec|en[a-z]*)\b/i.test(s)) return true;

  const targetsRootOrSystem =
    /(?:^|[\s"'=])[a-z]:[\\/]?(\*|["'\s]|$)/i.test(s) ||
    /(?:^|[\s"'=])\/(\*|["'\s]|$)/.test(s) ||
    /(?:^|[\s"'=])~(?:["'\s]|$)/.test(s) ||
    /[\\/](?:windows|users|system32|program\s+files)\b/i.test(s);

  const hasRmForce =
    /\brm\b/i.test(s) &&
    (/(?:^|\s)-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*(?=\s|$)/i.test(s) ||
      (/(?:^|\s)(?:-r|--recursive)\b/i.test(s) && /(?:^|\s)(?:-f|--force)\b/i.test(s)));
  if (hasRmForce && targetsRootOrSystem) {
    return true;
  }
  if (/\b(del|erase|rd|rmdir)\b/i.test(s) && /\/[sfq]\b/i.test(s) && targetsRootOrSystem) {
    return true;
  }
  if (/\b(remove-item|ri)\b/i.test(s) && /(?:^|\s)-(?:r|re(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)\b/i.test(s) && targetsRootOrSystem) {
    return true;
  }
  return false;
}

const PROTECTED_DIR_TOKEN =
  /(?:^|[\s"'=\\/])(?:\.{1,2}[\\/])*(?:core|shell-rust|data)(?=$|[\s"'\\/;`&|*?.])/i;
const SHELL_MUTATE_OP =
  /(?:>>?|\b(?:set-content|sc|out-file|add-content|ac|clear-content|clc|new-item|ni|rm|del|erase|rd|rmdir|remove-item|ri|move-item|mi|copy-item|cpi|mv|cp|ren|rename-item|rni|set-item|si|set-itemproperty|sp|truncate|tee|robocopy|xcopy|icacls|takeown)\b|\bsed\s+-i\b|\[(?:system\.)?io\.(?:file|directory|streamwriter|filestream)\]\s*::)/i;
const SECRET_CMD_REF =
  /(?:data[\\/\.]+(?:config(?:\.json|\.\*|\*)|[^\s"'`&|;]*[\*?][^\s"'`&|;]*|[^\s"'`&|;]*\.(?:json|db|db-wal|db-shm|bak))|\bdata\b[\s\S]*?\b(?:config(?:\.json|\.\*|\*)|memory\.db|snapshots\.db)|\b(?:config(?:\.json|\.\*|\*)|memory\.db|snapshots\.db)[\s\S]*?\bdata\b|(?:^|[\s"'=\\/])\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'\\/;`&|*?.])|\[(?:system\.)?io\.(?:file|streamreader)\]\s*::\s*read[\s\S]*?(?:config|data|\.env|\.db))/i;
const ESCAPE_CD_RE =
  /\b(?:cd|chdir|set-location|sl|push-location|pushd)\b[^\n;]*?(?:\.{2}[\\/]|(?:^|[\s"'\\/])(?:core|shell-rust|data)(?=$|[\s"'\\/;`&|]))/i;

function extractExecField(bag: unknown, keyRe: RegExp): string | null {
  if (!bag || typeof bag !== 'object') return null;
  for (const [k, v] of Object.entries(bag as Record<string, unknown>)) {
    if (keyRe.test(k) && typeof v === 'string' && v.trim()) return v;
  }
  return null;
}

export function evaluatePermission(
  toolCall: any,
  scope: { growDir: string; repoRoot: string; readOnly?: boolean },
): PermissionDecision {
  const kind = String(toolCall?.kind || '').toLowerCase();
  const name = String(toolCall?.name || '').toLowerCase();
  const { paths, hadInvalid } = collectToolPaths(toolCall, scope.growDir);
  if (hadInvalid) {
    return { allow: false, reason: '包含无效路径、畸形编码或 NTFS 备用数据流，已拒绝' };
  }

  const isWrite =
    ['edit', 'write', 'delete', 'move', 'patch'].includes(kind) ||
    /write|edit|replace|patch|delete|remove|move|rename|mkdir|create|save/.test(name);

  if (isWrite) {
    if (scope.readOnly) {
      return { allow: false, reason: '只读模式已锁定，禁止任何文件写入或修改操作' };
    }
    if (!paths.length) return { allow: false, reason: '写入操作缺少明确目标路径，已拒绝' };
    const realGrow = resolveRealPath(scope.growDir);
    for (const p of paths) {
      if (isProtectedRepoDir(p, scope.repoRoot)) {
        return { allow: false, reason: `禁止修改受保护路径: ${p}` };
      }
      if (!isInsideDir(p, scope.growDir) || !isInsideDir(resolveRealPath(p), realGrow)) {
        return { allow: false, reason: `禁止写入生长目录外路径: ${p}` };
      }
    }
    return { allow: true, reason: '生长目录内安全写入' };
  }

  const isExec =
    kind === 'execute' ||
    /run_command|command|shell|bash|exec|terminal|powershell|cmd/.test(name);

  if (isExec) {
    if (scope.readOnly) {
      return { allow: false, reason: '只读模式已锁定，禁止执行终端命令' };
    }
    const cwdRaw =
      extractExecField(toolCall?.args, /^(?:cwd|working_?dir|work_?dir)$/i) ??
      extractExecField(toolCall?.rawInput, /^(?:cwd|working_?dir|work_?dir)$/i);
    if (cwdRaw) {
      const cwdAbs = normalizeTargetPath(cwdRaw, scope.growDir);
      const realGrow = resolveRealPath(scope.growDir);
      if (!cwdAbs || isProtectedRepoDir(cwdAbs, scope.repoRoot) || !isInsideDir(resolveRealPath(cwdAbs), realGrow)) {
        return { allow: false, reason: `禁止在受保护或越界工作目录执行命令: ${cwdRaw}` };
      }
    }
    const cmdKeyRe = /^(?:command_?line|command|cmd|script)$/i;
    const cmd = String(
      extractExecField(toolCall?.args, cmdKeyRe) ??
      extractExecField(toolCall?.rawInput, cmdKeyRe) ??
      toolCall?.title ??
      '',
    ).trim();
    if (!cmd) {
      return { allow: false, reason: '终端命令缺少可执行内容，已拒绝' };
    }
    if (isCatastrophicCommand(cmd)) {
      return { allow: false, reason: `已拦截高危破坏性命令: ${cmd.slice(0, 80)}` };
    }
    if (ESCAPE_CD_RE.test(cmd) || SECRET_CMD_REF.test(cmd) || (PROTECTED_DIR_TOKEN.test(cmd) && SHELL_MUTATE_OP.test(cmd))) {
      return { allow: false, reason: `禁止通过终端访问受保护目录或密钥配置: ${cmd.slice(0, 80)}` };
    }
    return { allow: true, reason: '允许常规终端命令' };
  }

  const isRead =
    ['read', 'search', 'fetch', 'think'].includes(kind) ||
    /read|view|list|find|grep|glob|search|ls/.test(name);

  if (isRead) {
    for (const p of paths) {
      if (isSecretConfigPath(p, scope.repoRoot)) {
        return { allow: false, reason: '禁止读取 data/config.json 密钥配置或受保护数据库' };
      }
    }
    return { allow: true, reason: '允许安全读取' };
  }

  if (scope.readOnly) {
    return { allow: false, reason: `只读模式仅允许安全读取操作，已拒绝未分类工具: ${name || kind || 'unknown'}` };
  }

  for (const p of paths) {
    if (isProtectedRepoDir(p, scope.repoRoot)) {
      return { allow: false, reason: `已拦截对受保护路径的未分类操作: ${p}` };
    }
  }
  return { allow: true, reason: '默认放行非写操作' };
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
  return inferImageMime(path.extname(filePath) ? filePath : (name || filePath));
}

function resolveImageMime(att: BrainAttachment, buf: Buffer, safePath: string): string {
  const declared = att.mimeType?.split(';')[0]?.trim().toLowerCase();
  if (declared && declared.startsWith('image/')) return declared;
  return sniffImageMime(buf, safePath, att.name);
}

export function buildAttachmentBlocks(
  attachments: BrainAttachment[] | undefined,
  repoRoot: string,
): Array<Record<string, unknown>> {
  if (!attachments?.length) return [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const att of attachments) {
    if (att.kind === 'image') {
      const parsed = att.dataUrl ? parseDataUrl(att.dataUrl) : null;
      if (parsed) {
        blocks.push({ type: 'image', data: parsed.data, mimeType: att.mimeType || parsed.mimeType });
      } else if (att.path) {
        const safePath = normalizeTargetPath(att.path, repoRoot);
        if (!safePath || isSecretConfigPath(safePath, repoRoot)) continue;
        if (isProtectedRepoDir(safePath, repoRoot) && !isSafeBlobPath(safePath, repoRoot)) continue;
        try {
          if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
            const buf = fs.readFileSync(safePath);
            blocks.push({
              type: 'image',
              data: buf.toString('base64'),
              mimeType: resolveImageMime(att, buf, safePath),
            });
          }
        } catch {
          // ignore unreadable attachment
        }
      }
      continue;
    }
    if (att.path) {
      const safePath = normalizeTargetPath(att.path, repoRoot);
      if (!safePath || isSecretConfigPath(safePath, repoRoot)) continue;
      blocks.push({ type: 'text', text: `[附件文件: ${att.name} | 路径: ${safePath}]` });
    } else if (att.dataUrl) {
      const parsed = parseDataUrl(att.dataUrl);
      if (parsed) {
        const snippet = Buffer.from(parsed.data, 'base64').toString('utf8').slice(0, 16_000);
        blocks.push({ type: 'text', text: `[附件文件: ${att.name}]\n${snippet}` });
      }
    }
  }
  return blocks;
}

function extractText(content: any): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (typeof content.text === 'string') return content.text;
  if (Array.isArray(content)) return content.map(extractText).join('');
  return '';
}

export function createAntigravityBrain(ctx: BrainContext): BrainAdapter {
  let proc: ChildProcessWithoutNullStreams | null = null;
  let readyPromise: Promise<void> | null = null;
  let agentVersion = '';
  let disposed = false;
  let nextRpcId = 1;
  let stderrTail = '';

  const pendingRpc = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const sessions = new Map<string, AcpSessionState>();
  const activeByAcp = new Map<string, ActiveTurn>();
  const activeBySession = new Map<string, ActiveTurn>();
  let cachedModels: BrainModelInfo[] | null = null;
  let listModelsInFlight: Promise<BrainModelInfo[]> | null = null;

  function writeJson(msg: JsonRpcMessage): void {
    if (!proc || proc.killed || !proc.stdin.writable) {
      throw new Error('Antigravity ACP 进程未就绪');
    }
    proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  function sendRequest(method: string, params: unknown): Promise<any> {
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      pendingRpc.set(id, { resolve, reject });
      try {
        writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function sendNotification(method: string, params: unknown): void {
    if (proc && !proc.killed && proc.stdin.writable) {
      writeJson({ jsonrpc: '2.0', method, params });
    }
  }

  function handlePermissionRequest(id: string | number, params: any): void {
    const options: Array<{ optionId: string; kind?: string }> = params?.options ?? [];
    const activeTurn = params?.sessionId ? activeByAcp.get(String(params.sessionId)) : undefined;
    const decision = evaluatePermission(params?.toolCall, {
      growDir: ctx.growDir,
      repoRoot: ctx.repoRoot,
      readOnly: Boolean(activeTurn?.readOnly),
    });
    const allowOpt = options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? options[0];
    const rejectOpt = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');
    const chosen = decision.allow ? allowOpt : rejectOpt;
    const outcome = chosen
      ? { outcome: 'selected', optionId: chosen.optionId }
      : { outcome: 'cancelled' };
    if (proc && !proc.killed && proc.stdin.writable) {
      writeJson({ jsonrpc: '2.0', id, result: { outcome } });
    }
  }

  function handleSessionUpdate(params: any): void {
    const acpSessionId = params?.sessionId;
    const update = params?.update;
    if (!acpSessionId || !update) return;
    const turn = activeByAcp.get(acpSessionId);
    if (!turn) return;

    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk') {
      const text = extractText(update.content);
      if (text) {
        turn.fullText += text;
        turn.queue.push({ type: 'delta', text });
      }
    } else if (kind === 'agent_thought_chunk') {
      const text = extractText(update.content);
      if (text) {
        turn.thoughtText += text;
        turn.queue.push({ type: 'thought', text });
      }
    } else if (kind === 'usage_update') {
      recordAcpUsage(turn.usageAcc, update.usage ?? update.tokenUsage ?? update);
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const name = String(update.name || update.title || 'tool');
      let callId = update.toolCallId ? String(update.toolCallId) : '';
      if (!callId) {
        const existingOpen = [...turn.startedTools].reverse().find((cid) => !turn.endedTools.has(cid) && cid.startsWith(`${name}-`));
        callId = kind === 'tool_call_update' && existingOpen ? existingOpen : `${name}-${turn.startedTools.size}`;
      }
      if (!turn.startedTools.has(callId)) {
        turn.startedTools.add(callId);
        turn.queue.push({ type: 'tool_start', name, input: update.args ?? update.rawInput });
      }
      const status = String(update.status || '');
      if ((status === 'completed' || status === 'failed' || status === 'cancelled') && !turn.endedTools.has(callId)) {
        turn.endedTools.add(callId);
        const summary = typeof update.title === 'string' ? update.title : undefined;
        turn.queue.push({ type: 'tool_end', name, ok: status === 'completed', summary });
      }
    }
  }

  function handleMessage(line: string): void {
    if (!line.trim()) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'session/request_permission') {
        handlePermissionRequest(msg.id, msg.params);
      } else {
        if (proc && !proc.killed && proc.stdin.writable) {
          writeJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
          });
        }
      }
      return;
    }

    if (msg.id !== undefined) {
      const key = typeof msg.id === 'number' ? msg.id : Number(msg.id);
      const pending = pendingRpc.get(key);
      if (pending) {
        pendingRpc.delete(key);
        if (msg.error) pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else pending.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'session/update') {
      handleSessionUpdate(msg.params);
    }
  }

  function resetProcess(reason: string): void {
    proc = null;
    readyPromise = null;
    sessions.clear();
    const err = new Error(reason);
    for (const [, p] of pendingRpc) p.reject(err);
    pendingRpc.clear();
  }

  async function ensureReady(): Promise<void> {
    if (disposed) throw new Error('Antigravity brain 已释放');
    // Return in-flight readyPromise even before proc is spawned so concurrent warmups never spawn duplicate children.
    if (readyPromise) {
      if (!proc || !proc.killed) return readyPromise;
      readyPromise = null;
    }

    const startup = (async () => {
      const agyPath = await detectAgyPath(ctx.getConfig().agyPath);
      if (disposed) throw new Error('Antigravity brain 已释放');
      if (!agyPath) throw new Error('未找到 agy.exe，请安装 Antigravity CLI 或在配置中指定 agyPath');
      fs.mkdirSync(ctx.growDir, { recursive: true });
      stderrTail = '';

      const child = spawn(agyPath, ['acp'], {
        cwd: ctx.growDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (disposed) {
        child.kill();
        throw new Error('Antigravity brain 已释放');
      }
      proc = child;

      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-1000);
      });

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', handleMessage);

      child.on('error', (err) => {
        if (proc === child) resetProcess(`agy acp 启动失败: ${err.message}`);
      });
      child.on('exit', (code, sig) => {
        rl.close();
        if (proc === child) {
          const detail = stderrTail.trim() ? ` (${stderrTail.trim().slice(-200)})` : '';
          resetProcess(`agy acp 进程退出 code=${code} sig=${sig ?? 'none'}${detail}`);
        }
      });

      const initRes = await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'dabaike', version: '1.0.3' },
      });
      agentVersion = initRes?.agentInfo?.version ?? '';
    })().catch((err) => {
      if (readyPromise === startup) {
        if (proc && !proc.killed) proc.kill();
        resetProcess(err instanceof Error ? err.message : String(err));
      }
      throw err;
    });

    readyPromise = startup;
    return startup;
  }

  async function getOrCreateSession(sessionId: string): Promise<AcpSessionState> {
    const existing = sessions.get(sessionId);
    if (existing) return existing;

    const res = await sendRequest('session/new', { cwd: ctx.growDir, mcpServers: [] });
    if (Array.isArray(res?.models?.availableModels) && res.models.availableModels.length) {
      cachedModels = res.models.availableModels.map((m: any) =>
        parseAgyModelMetadata(String(m.modelId), String(m.name || m.modelId)),
      );
    }
    const state: AcpSessionState = {
      acpSessionId: String(res.sessionId),
      modelId: res?.models?.currentModelId,
      modeId: res?.modes?.currentModeId ?? 'default',
      sentSections: new Set<string>(),
    };
    sessions.set(sessionId, state);
    return state;
  }

  return {
    id: 'antigravity',
    label: 'Antigravity (Ultra 20x)',

    async isAvailable() {
      const agyPath = await detectAgyPath(ctx.getConfig().agyPath);
      if (!agyPath) {
        return { ok: false, reason: '未检测到本地 Antigravity CLI (agy.exe)' };
      }
      return {
        ok: true,
        detail: agentVersion ? `${agyPath} (v${agentVersion})` : agyPath,
      };
    },

    async listModels() {
      if (cachedModels?.length) return cachedModels;
      if (listModelsInFlight) return listModelsInFlight;
      listModelsInFlight = (async () => {
        const agyPath = await detectAgyPath(ctx.getConfig().agyPath);
        if (!agyPath) return [];
        const res = await runCapture(agyPath, ['models'], 15_000);
        if (res.code !== 0) return [];
        const models: BrainModelInfo[] = [];
        for (const line of res.stdout.split(/\r?\n/)) {
          const tab = line.indexOf('\t');
          if (tab <= 0) continue;
          const id = line.slice(0, tab).trim();
          const label = line.slice(tab + 1).trim();
          if (id && label) models.push(parseAgyModelMetadata(id, label));
        }
        if (models.length) cachedModels = models;
        return models;
      })().finally(() => {
        listModelsInFlight = null;
      });
      return listModelsInFlight;
    },

    async warmup() {
      await ensureReady();
    },

    prompt(input: BrainPromptInput): AsyncIterable<BrainEvent> {
      const queue = new AsyncEventQueue<BrainEvent>();

      (async () => {
        if (input.signal.aborted) {
          queue.push({ type: 'done', fullText: '' });
          queue.close();
          return;
        }

        let turn: ActiveTurn | null = null;
        let onAbort: (() => void) | null = null;

        try {
          await ensureReady();
          const state = await getOrCreateSession(input.sessionId);

          const cfg = ctx.getConfig();
          const rawDesired = (input.model || cfg.model || '').trim();
          const targetEffort = input.effort || cfg.effort;
          let desiredModel = rawDesired;
          if (!desiredModel && input.effort && state.modelId && cachedModels?.length) {
            const baseFamily = state.modelId.replace(EFFORT_SUFFIX_RE, '');
            const effortCandidates: EffortLevel[] = input.effort === 'low' ? ['low', 'medium'] : [input.effort];
            for (const eff of effortCandidates) {
              const variantId = `${baseFamily}-${eff}`;
              if (cachedModels.some((m) => m.id === variantId)) {
                desiredModel = variantId;
                break;
              }
            }
          } else if (desiredModel && targetEffort && !EFFORT_SUFFIX_RE.test(desiredModel) && cachedModels?.length) {
            const effortCandidates: EffortLevel[] = targetEffort === 'low' ? ['low', 'medium'] : [targetEffort];
            for (const eff of effortCandidates) {
              const variantId = `${desiredModel}-${eff}`;
              if (cachedModels.some((m) => m.id === variantId)) {
                desiredModel = variantId;
                break;
              }
            }
          }
          const isKnownModel = !cachedModels?.length || cachedModels.some((m) => m.id === desiredModel);
          if (desiredModel && desiredModel !== state.modelId && isKnownModel) {
            try {
              await sendRequest('session/set_model', {
                sessionId: state.acpSessionId,
                modelId: desiredModel,
              });
              state.modelId = desiredModel;
            } catch (err) {
              console.warn('[dabaike:agy] session/set_model skipped:', err instanceof Error ? err.message : String(err));
            }
          }

          const desiredMode = input.readOnly ? 'plan' : 'default';
          if (state.modeId !== desiredMode) {
            try {
              await sendRequest('session/set_mode', {
                sessionId: state.acpSessionId,
                modeId: desiredMode,
              });
              state.modeId = desiredMode;
            } catch (err) {
              console.warn('[dabaike:agy] session/set_mode skipped:', err instanceof Error ? err.message : String(err));
            }
          }

          turn = {
            sessionId: input.sessionId,
            acpSessionId: state.acpSessionId,
            queue,
            fullText: '',
            thoughtText: '',
            startedTools: new Set(),
            endedTools: new Set(),
            pendingSteer: null,
            readOnly: Boolean(input.readOnly),
            usageAcc: new UsageAccumulator(),
          };
          activeByAcp.set(state.acpSessionId, turn);
          activeBySession.set(input.sessionId, turn);

          onAbort = () => {
            sendNotification('session/cancel', { sessionId: state.acpSessionId });
          };
          input.signal.addEventListener('abort', onAbort, { once: true });

          const initialBlocks: Array<Record<string, unknown>> = [];
          const sys = input.systemContext.trim();
          const { deltaText, newCacheableSections } = diffSystemContextSections(sys, state.sentSections);
          let sentInputText = '';
          if (deltaText) {
            initialBlocks.push({ type: 'text', text: `<system_context>\n${deltaText}\n</system_context>` });
            sentInputText += `${deltaText}\n`;
          }
          initialBlocks.push(...buildAttachmentBlocks(input.attachments, ctx.repoRoot));
          initialBlocks.push({ type: 'text', text: input.userText });
          sentInputText += input.userText;

          let promptBlocks = initialBlocks;
          let committedSystemSections = false;
          while (true) {
            try {
              const promptRes = await sendRequest('session/prompt', {
                sessionId: state.acpSessionId,
                prompt: promptBlocks,
              });
              if (!committedSystemSections) {
                commitSentSystemSections(state.sentSections, newCacheableSections);
                if (sys) state.lastSystemContext = sys;
                committedSystemSections = true;
              }
              recordAcpUsage(turn.usageAcc, promptRes?.usage ?? promptRes?.tokenUsage);
            } catch (promptErr) {
              // Standard ACP servers reject the cancelled prompt with a JSON-RPC error when steer() triggers session/cancel.
              if (!(turn.pendingSteer && !input.signal.aborted)) {
                throw promptErr;
              }
            }
            if (turn.pendingSteer && !input.signal.aborted) {
              const nextText = turn.pendingSteer;
              turn.pendingSteer = null;
              turn.startedTools.clear();
              turn.endedTools.clear();
              if (turn.fullText.length > 0 && !turn.fullText.endsWith('\n')) {
                turn.fullText += '\n\n';
                queue.push({ type: 'delta', text: '\n\n' });
              }
              sentInputText += `\n${nextText}`;
              promptBlocks = [{ type: 'text', text: nextText }];
              continue;
            }
            break;
          }

          const usage = turn.usageAcc.finalize(sentInputText, `${turn.fullText}\n${turn.thoughtText}`);
          queue.push({ type: 'done', fullText: turn.fullText, usage });
        } catch (err) {
          if (input.signal.aborted) {
            const usage = turn
              ? turn.usageAcc.finalize(
                  `${input.systemContext}\n${input.userText}`,
                  `${turn.fullText}\n${turn.thoughtText}`,
                )
              : undefined;
            queue.push({ type: 'done', fullText: turn?.fullText ?? '', ...(usage ? { usage } : {}) });
          } else {
            queue.push({
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        } finally {
          if (onAbort) input.signal.removeEventListener('abort', onAbort);
          if (turn) {
            if (activeByAcp.get(turn.acpSessionId) === turn) {
              activeByAcp.delete(turn.acpSessionId);
            }
            if (activeBySession.get(turn.sessionId) === turn) {
              activeBySession.delete(turn.sessionId);
            }
          }
          queue.close();
        }
      })();

      return queue;
    },

    async steer(sessionId: string, text: string): Promise<boolean> {
      const turn = activeBySession.get(sessionId);
      if (!turn) return false;
      turn.pendingSteer = text;
      sendNotification('session/cancel', { sessionId: turn.acpSessionId });
      return true;
    },

    async cancel(sessionId: string): Promise<void> {
      const turn = activeBySession.get(sessionId);
      const acpId = turn?.acpSessionId ?? sessions.get(sessionId)?.acpSessionId;
      if (turn) turn.pendingSteer = null;
      if (acpId) sendNotification('session/cancel', { sessionId: acpId });
    },

    async dispose(): Promise<void> {
      disposed = true;
      const child = proc;
      resetProcess('Antigravity brain 已停止');
      if (child && child.exitCode === null) {
        const pid = child.pid;
        const exited = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2500);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          child.once('close', done);
          child.once('exit', done);
        });
        if (child.stdin.writable) child.stdin.end();
        if (!child.killed) child.kill();
        if (process.platform === 'win32' && pid) {
          await Promise.race([exited, new Promise((r) => setTimeout(r, 300))]);
          if (child.exitCode === null) {
            await runCapture('taskkill', ['/PID', String(pid), '/T', '/F'], 2000);
          }
        }
        await exited;
      }
    },
  };
}
