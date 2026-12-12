import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { UsageAccumulator } from './token-utils.ts';
import type {
  AcpGenericKind,
  BrainAdapter,
  BrainAttachment,
  BrainContext,
  BrainEvent,
  BrainModelInfo,
  BrainPromptInput,
  EffortLevel,
} from './types.ts';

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

export function diffAcpSystemContextSections(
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

function commitSentAcpSections(target: Set<string>, sections: readonly string[]): void {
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

export interface AcpPermissionDecision {
  allow: boolean;
  reason: string;
}

export interface AcpCliSpec {
  kind: AcpGenericKind;
  label: string;
  candidates: readonly string[];
  defaultArgsForBinary: (binaryPath: string) => string[];
  suggestedModels: ReadonlyArray<{ id: string; label: string; contextWindow?: number }>;
  installHint: string;
}

export interface AcpSilentLaunch {
  ok: true;
  command: string;
  args: string[];
  viaScript: boolean;
}

export interface AcpSilentLaunchError {
  ok: false;
  reason: string;
}

export type AcpSilentLaunchResult = AcpSilentLaunch | AcpSilentLaunchError;

export interface AcpBinaryDetection {
  found: boolean;
  path: string | null;
  source?: 'override' | 'which' | 'scan';
  launch?: AcpSilentLaunchResult;
}

export interface AcpProbeResult {
  ok: boolean;
  binaryPath: string | null;
  version?: string;
  acpReady: boolean;
  detail: string;
  models: Array<{ id: string; label: string; familyId?: string; baseLabel?: string; effort?: EffortLevel; contextWindow?: number }>;
}

export interface GenericAcpBrainOptions {
  providerId: string;
  kind: AcpGenericKind;
  label?: string;
  binaryPath?: string;
  acpArgs?: string[];
  defaultModel?: string;
  cachedModels?: Array<{ id: string; label: string; familyId?: string; baseLabel?: string; effort?: EffortLevel; contextWindow?: number }>;
  onPermissionDecision?: (toolCall: unknown, decision: AcpPermissionDecision) => void;
}

export const ACP_CLI_SPECS: Record<AcpGenericKind, AcpCliSpec> = {
  acp_claude_code: {
    kind: 'acp_claude_code',
    label: 'Claude Code CLI',
    candidates: ['claude-code-acp', 'claude-agent-acp', 'claude'],
    defaultArgsForBinary: (bin) => (/acp/i.test(path.basename(bin)) ? [] : ['acp']),
    suggestedModels: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200_000 },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 200_000 },
    ],
    installHint: '请安装 Claude Code CLI（或 claude-code-acp 适配器）并登录本机订阅，或手动填写可执行路径',
  },
  acp_codex: {
    kind: 'acp_codex',
    label: 'OpenAI Codex CLI',
    candidates: ['codex-acp', 'codex'],
    defaultArgsForBinary: (bin) => (/acp/i.test(path.basename(bin)) ? [] : ['acp']),
    suggestedModels: [
      { id: 'gpt-5-codex', label: 'GPT-5 Codex', contextWindow: 256_000 },
      { id: 'o4-mini', label: 'o4-mini', contextWindow: 200_000 },
    ],
    installHint: '请安装 OpenAI Codex CLI（或 codex-acp）并完成登录，或手动填写可执行路径',
  },
  acp_gemini_cli: {
    kind: 'acp_gemini_cli',
    label: 'Gemini CLI',
    candidates: ['gemini', 'gemini-cli'],
    defaultArgsForBinary: () => ['--experimental-acp'],
    suggestedModels: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: 1_000_000 },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextWindow: 1_000_000 },
    ],
    installHint: '请安装 Google Gemini CLI (`@google/gemini-cli`) 并登录账号，或手动填写可执行路径',
  },
  acp_opencode: {
    kind: 'acp_opencode',
    label: 'OpenCode CLI',
    candidates: ['opencode'],
    defaultArgsForBinary: () => ['acp'],
    suggestedModels: [
      { id: 'opencode-default', label: 'OpenCode 默认模型' },
    ],
    installHint: '请安装 OpenCode CLI 并确保其在 PATH 中，或手动填写可执行路径',
  },
  acp_custom: {
    kind: 'acp_custom',
    label: '自定义 ACP 引擎',
    candidates: [],
    defaultArgsForBinary: () => [],
    suggestedModels: [],
    installHint: '请填写支持标准 ACP JSON-RPC 2.0 stdio 的 CLI 可执行文件路径与启动参数',
  },
};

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

function runSilentCapture(cmd: string, args: string[], timeoutMs = 5_000): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
      finish(-1);
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (stdout.length < 32_768) stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 32_768) stderr += d.toString();
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
  });
}

function findNodeRuntime(): string | null {
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    const found = Bun.which('node') ?? (process.platform === 'win32' ? Bun.which('node.exe') : null);
    if (found && fs.existsSync(found)) return path.resolve(found);
  }
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const cand = path.join(pf, 'nodejs', 'node.exe');
    if (fs.existsSync(cand)) return path.resolve(cand);
  }
  return null;
}

/**
 * 解析 Windows `.cmd` / `.bat` / `.ps1` npm 包装脚本中的底层 JS 或 EXE 入口，
 * 确保直接由 node / bun 静默启动（windowsHide: true），绝不派生可见黑窗。
 */
export function resolveWrapperScriptTarget(wrapperPath: string): { target: string; runtime: 'js' | 'exe' } | null {
  try {
    if (!fs.existsSync(wrapperPath) || !fs.statSync(wrapperPath).isFile()) return null;
    const text = fs.readFileSync(wrapperPath, 'utf8').slice(0, 16_384);
    const baseDir = path.dirname(path.resolve(wrapperPath));

    // 匹配 %dp0%\...\.js / %~dp0\...\.mjs / $basedir/...\.cjs / 直接路径
    const jsPatterns = [
      /"(?:%~dp0|%dp0%|\$basedir|\$PSScriptRoot)[\\/]([^"\r\n]+?\.(?:m|c)?js)"/gi,
      /(?:%~dp0|%dp0%|\$basedir|\$PSScriptRoot)[\\/]([^\s"'`<>|\r\n]+?\.(?:m|c)?js)/gi,
      /"([a-zA-Z]:[\\/][^"\r\n]+?\.(?:m|c)?js)"/gi,
    ];
    for (const re of jsPatterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const rawRel = m[1]!.replace(/\//g, path.sep).replace(/\\/g, path.sep);
        const abs = path.isAbsolute(rawRel) ? path.resolve(rawRel) : path.resolve(baseDir, rawRel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          return { target: abs, runtime: 'js' };
        }
      }
    }

    const exePatterns = [
      /"(?:%~dp0|%dp0%|\$basedir|\$PSScriptRoot)[\\/]([^"\r\n]+?\.exe)"/gi,
      /(?:%~dp0|%dp0%|\$basedir|\$PSScriptRoot)[\\/]([^\s"'`<>|\r\n]+?\.exe)/gi,
    ];
    for (const re of exePatterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const rawRel = m[1]!.replace(/\//g, path.sep).replace(/\\/g, path.sep);
        const abs = path.resolve(baseDir, rawRel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          return { target: abs, runtime: 'exe' };
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 将检测到的 CLI 路径转换为零黑窗静默启动参数：
 * - `.ts` 直接走 Bun (`process.execPath`)
 * - `.js` / `.mjs` / `.cjs` 优先走 `node`，找不到回退 `process.execPath`
 * - Windows `.cmd` / `.bat` / `.ps1` 解析内部底层入口后直跑，绝不经 cmd 壳
 */
export function resolveSilentLaunch(binaryPath: string, extraArgs: string[] = []): AcpSilentLaunchResult {
  const absBin = path.resolve(binaryPath);
  if (!fs.existsSync(absBin)) {
    return { ok: false, reason: `未找到目标可执行文件：${absBin}` };
  }
  const ext = path.extname(absBin).toLowerCase();
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    return { ok: true, command: process.execPath, args: [absBin, ...extraArgs], viaScript: true };
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const runner = findNodeRuntime() ?? process.execPath;
    return { ok: true, command: runner, args: [absBin, ...extraArgs], viaScript: true };
  }
  if (ext === '.cmd' || ext === '.bat' || ext === '.ps1') {
    const unwrapped = resolveWrapperScriptTarget(absBin);
    if (unwrapped?.runtime === 'js') {
      const runner = findNodeRuntime() ?? process.execPath;
      return { ok: true, command: runner, args: [unwrapped.target, ...extraArgs], viaScript: true };
    }
    if (unwrapped?.runtime === 'exe') {
      return { ok: true, command: unwrapped.target, args: [...extraArgs], viaScript: false };
    }
    return {
      ok: false,
      reason: `检测到包装脚本 ${path.basename(absBin)}，但未能解析其底层 .js/.exe 入口；为避免弹出黑窗请直接填写底层可执行文件路径`,
    };
  }
  return { ok: true, command: absBin, args: [...extraArgs], viaScript: false };
}

function collectScanDirs(env: NodeJS.ProcessEnv, homeDir: string): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const push = (d?: string) => {
    if (!d || !d.trim()) return;
    const norm = path.resolve(d.trim());
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(norm);
  };

  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    const userProfile = env.USERPROFILE || homeDir;
    push(path.join(localAppData, 'agy', 'bin'));
    push(path.join(appData, 'npm'));
    push(path.join(userProfile, '.local', 'bin'));
    push(path.join(userProfile, '.bun', 'bin'));
    push(path.join(userProfile, '.cargo', 'bin'));
    const programsDir = path.join(localAppData, 'Programs');
    push(programsDir);
    if (fs.existsSync(programsDir)) {
      try {
        for (const ent of fs.readdirSync(programsDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
          const sub = path.join(programsDir, ent.name);
          push(sub);
          const subBin = path.join(sub, 'bin');
          if (fs.existsSync(subBin)) push(subBin);
        }
      } catch { /* ignore unreadable Programs dir */ }
    }
  } else {
    push(path.join(homeDir, '.local', 'bin'));
    push(path.join(homeDir, '.bun', 'bin'));
    push(path.join(homeDir, '.cargo', 'bin'));
    push('/usr/local/bin');
    push('/opt/homebrew/bin');
  }
  return dirs;
}

function tryCandidateInDir(dir: string, cand: string): string | null {
  if (!fs.existsSync(dir)) return null;
  const exts = process.platform === 'win32'
    ? (path.extname(cand) ? [''] : ['.exe', '.cmd', '.ps1', '.js', '.mjs', '.cjs', ''])
    : [''];
  for (const ext of exts) {
    const full = path.join(dir, `${cand}${ext}`);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return path.resolve(full);
      }
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Windows + POSIX 多路径智能 CLI 探测（零子进程开销，优先 Bun.which + 常用安装路径扫描）
 */
export async function detectAcpBinary(opts: {
  kind: AcpGenericKind;
  binaryPath?: string;
  candidates?: readonly string[];
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<AcpBinaryDetection> {
  const spec = ACP_CLI_SPECS[opts.kind];
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? env.USERPROFILE ?? os.homedir();
  const override = opts.binaryPath?.trim();

  if (override) {
    const looksLikePath = /[\\/]/.test(override) || /^[a-zA-Z]:/.test(override) || override.startsWith('.');
    if (looksLikePath) {
      const abs = path.resolve(override);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return { found: true, path: abs, source: 'override', launch: resolveSilentLaunch(abs) };
      }
      return { found: false, path: null };
    }
    if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
      const hit = Bun.which(override) ?? (process.platform === 'win32' ? Bun.which(`${override}.exe`) : null);
      if (hit && fs.existsSync(hit)) {
        const abs = path.resolve(hit);
        return { found: true, path: abs, source: 'override', launch: resolveSilentLaunch(abs) };
      }
    }
    for (const dir of collectScanDirs(env, homeDir)) {
      const hit = tryCandidateInDir(dir, override);
      if (hit) {
        return { found: true, path: hit, source: 'override', launch: resolveSilentLaunch(hit) };
      }
    }
    return { found: false, path: null };
  }

  const candidates = opts.candidates?.length ? opts.candidates : spec.candidates;
  if (!candidates.length) return { found: false, path: null };

  // 1. 零子进程 Bun.which 探测
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    for (const cand of candidates) {
      const probes = process.platform === 'win32' ? [`${cand}.exe`, cand, `${cand}.cmd`] : [cand];
      for (const p of probes) {
        const hit = Bun.which(p);
        if (hit && fs.existsSync(hit)) {
          const abs = path.resolve(hit);
          return { found: true, path: abs, source: 'which', launch: resolveSilentLaunch(abs) };
        }
      }
    }
  }

  // 2. 自动扫描常用本地安装目录
  const scanDirs = collectScanDirs(env, homeDir);
  for (const cand of candidates) {
    for (const dir of scanDirs) {
      const hit = tryCandidateInDir(dir, cand);
      if (hit) {
        return { found: true, path: hit, source: 'scan', launch: resolveSilentLaunch(hit) };
      }
    }
  }

  return { found: false, path: null };
}

/* ==================== 严格路径与权限守卫（与 antigravity.ts 同等严格，增补 engine/ 保护） ==================== */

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

export function normalizeAcpTargetPath(raw: string, baseDir: string): string {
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
    path.join(repoRoot, 'engine'),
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
      if (PATH_KEY_RE.test(k)) addValue(v, depth + 1);
      else if (v && typeof v === 'object') scanObject(v, depth + 1);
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
    const norm = normalizeAcpTargetPath(r, baseDir);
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
  if (hasRmForce && targetsRootOrSystem) return true;
  if (/\b(del|erase|rd|rmdir)\b/i.test(s) && /\/[sfq]\b/i.test(s) && targetsRootOrSystem) return true;
  if (/\b(remove-item|ri)\b/i.test(s) && /(?:^|\s)-(?:r|re(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)\b/i.test(s) && targetsRootOrSystem) return true;
  return false;
}

const PROTECTED_DIR_TOKEN =
  /(?:^|[\s"'=\\/])(?:\.{1,2}[\\/])*(?:core|shell-rust|data|engine)(?=$|[\s"'\\/;`&|*?.])/i;
const SHELL_MUTATE_OP =
  /(?:>>?|\b(?:set-content|sc|out-file|add-content|ac|clear-content|clc|new-item|ni|rm|del|erase|rd|rmdir|remove-item|ri|move-item|mi|copy-item|cpi|mv|cp|ren|rename-item|rni|set-item|si|set-itemproperty|sp|truncate|tee|robocopy|xcopy|icacls|takeown)\b|\bsed\s+-i\b|\[(?:system\.)?io\.(?:file|directory|streamwriter|filestream)\]\s*::)/i;
const SECRET_CMD_REF =
  /(?:data[\\/\.]+(?:config(?:\.json|\.\*|\*)|[^\s"'`&|;]*[\*?][^\s"'`&|;]*|[^\s"'`&|;]*\.(?:json|db|db-wal|db-shm|bak))|\bdata\b[\s\S]*?\b(?:config(?:\.json|\.\*|\*)|memory\.db|snapshots\.db)|\b(?:config(?:\.json|\.\*|\*)|memory\.db|snapshots\.db)[\s\S]*?\bdata\b|(?:^|[\s"'=\\/])\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'\\/;`&|*?.])|\[(?:system\.)?io\.(?:file|streamreader)\]\s*::\s*read[\s\S]*?(?:config|data|\.env|\.db))/i;
const ESCAPE_CD_RE =
  /\b(?:cd|chdir|set-location|sl|push-location|pushd)\b[^\n;]*?(?:\.{2}[\\/]|(?:^|[\s"'\\/])(?:core|shell-rust|data|engine)(?=$|[\s"'\\/;`&|]))/i;

function extractExecField(bag: unknown, keyRe: RegExp): string | null {
  if (!bag || typeof bag !== 'object') return null;
  for (const [k, v] of Object.entries(bag as Record<string, unknown>)) {
    if (keyRe.test(k) && typeof v === 'string' && v.trim()) return v;
  }
  return null;
}

/**
 * 通用多 ACP 权限守卫：
 * - 只读模式拒写/拒执行/拒未分类工具；
 * - 正常自生长模式仅放行写入 grow/ 目录内文件，硬拦截 core/、shell-rust/、data/、engine/ 及仓库外路径。
 */
export function evaluateAcpPermission(
  toolCall: any,
  scope: { growDir: string; repoRoot: string; readOnly?: boolean },
): AcpPermissionDecision {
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
      const cwdAbs = normalizeAcpTargetPath(cwdRaw, scope.growDir);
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

/* ==================== 附件安全序列化与 ACP 消息辅助 ==================== */

function parseDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.+)$/s.exec(dataUrl.trim());
  return m ? { mimeType: m[1]!, data: m[2]! } : null;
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
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  return inferImageMime(path.extname(filePath) ? filePath : (name || filePath));
}

function buildAcpAttachmentBlocks(attachments: BrainAttachment[] | undefined, repoRoot: string): Array<Record<string, unknown>> {
  if (!attachments?.length) return [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const att of attachments) {
    if (att.kind === 'image') {
      const parsed = att.dataUrl ? parseDataUrl(att.dataUrl) : null;
      if (parsed) {
        blocks.push({ type: 'image', data: parsed.data, mimeType: att.mimeType || parsed.mimeType });
      } else if (att.path) {
        const safePath = normalizeAcpTargetPath(att.path, repoRoot);
        if (!safePath || isSecretConfigPath(safePath, repoRoot)) continue;
        if (isProtectedRepoDir(safePath, repoRoot) && !isSafeBlobPath(safePath, repoRoot)) continue;
        try {
          if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
            const buf = fs.readFileSync(safePath);
            const declared = att.mimeType?.split(';')[0]?.trim().toLowerCase();
            const mimeType = declared && declared.startsWith('image/') ? declared : sniffImageMime(buf, safePath, att.name);
            blocks.push({ type: 'image', data: buf.toString('base64'), mimeType });
          }
        } catch { /* ignore */ }
      }
      continue;
    }
    if (att.path) {
      const safePath = normalizeAcpTargetPath(att.path, repoRoot);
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

function recordAcpUsage(acc: UsageAccumulator, raw: any): void {
  if (!raw || typeof raw !== 'object') return;
  const inputTokens = raw.inputTokens ?? raw.promptTokens ?? raw.prompt_tokens;
  const outputTokens = raw.outputTokens ?? raw.completionTokens ?? raw.completion_tokens;
  const totalTokens = raw.totalTokens ?? raw.total_tokens;
  const cachedTokens = raw.cachedReadTokens ?? raw.cachedTokens ?? raw.cached_tokens;
  if (typeof inputTokens === 'number' || typeof outputTokens === 'number' || typeof totalTokens === 'number') {
    acc.addExact({ inputTokens, outputTokens, totalTokens, cachedTokens });
  }
}

const EFFORT_SUFFIX_RE = /-(xhigh|high|medium|low)$/i;
const EFFORT_LABEL_RE = /\s*\((?:xhigh|high|medium|low|extra)\)\s*$/i;

function parseGenericModelEntry(
  raw: { modelId?: string; id?: string; name?: string; label?: string; contextWindow?: number },
): { id: string; label: string; familyId: string; baseLabel: string; effort?: EffortLevel; contextWindow?: number } | null {
  const id = String(raw.modelId ?? raw.id ?? '').trim();
  if (!id) return null;
  const label = String(raw.name ?? raw.label ?? id).trim() || id;
  const m = EFFORT_SUFFIX_RE.exec(id);
  const effort = m ? (m[1]!.toLowerCase() as EffortLevel) : undefined;
  const familyId = m ? id.slice(0, -m[0].length) : id;
  const baseLabel = m ? (label.replace(EFFORT_LABEL_RE, '').trim() || label) : label;
  return {
    id,
    label,
    familyId,
    baseLabel,
    ...(effort ? { effort } : {}),
    ...(typeof raw.contextWindow === 'number' && Number.isFinite(raw.contextWindow) ? { contextWindow: raw.contextWindow } : {}),
  };
}

/**
 * 轻量探测 ACP CLI 连通性：
 * 1. 检测本地二进制与静默启动可行性；
 * 2. 尝试标准 ACP JSON-RPC `initialize`（+ `session/new` 自动拉取可用模型）；
 * 3. 若普通 CLI 未响应 ACP 握手，自动回退 `--version` 探测并给出清晰引导。
 */
export async function probeAcpBinary(opts: {
  kind: AcpGenericKind;
  binaryPath?: string;
  acpArgs?: string[];
  growDir: string;
  timeoutMs?: number;
}): Promise<AcpProbeResult> {
  const spec = ACP_CLI_SPECS[opts.kind];
  const det = await detectAcpBinary({ kind: opts.kind, binaryPath: opts.binaryPath });
  if (!det.found || !det.path) {
    return {
      ok: false,
      binaryPath: null,
      acpReady: false,
      detail: `未检测到 ${spec.label}。${spec.installHint}`,
      models: [],
    };
  }
  const extraArgs = opts.acpArgs && opts.acpArgs.length > 0 ? opts.acpArgs : spec.defaultArgsForBinary(det.path);
  const launch = resolveSilentLaunch(det.path, extraArgs);
  if (!launch.ok) {
    return {
      ok: false,
      binaryPath: det.path,
      acpReady: false,
      detail: launch.reason,
      models: [],
    };
  }

  const timeoutMs = opts.timeoutMs ?? 6_000;
  fs.mkdirSync(opts.growDir, { recursive: true });

  // 尝试真实 ACP JSON-RPC initialize + session/new 探测
  const acpTry = await new Promise<{
    ok: boolean;
    version?: string;
    models: AcpProbeResult['models'];
    stderr: string;
  }>((resolve) => {
    let settled = false;
    let stderrTail = '';
    let agentVersion = '';
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    const child = spawn(launch.command, launch.args, {
      cwd: opts.growDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const rl = readline.createInterface({ input: child.stdout });

    const cleanupAndResolve = (res: { ok: boolean; version?: string; models: AcpProbeResult['models']; stderr: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      try { if (child.stdin.writable) child.stdin.end(); } catch { /* ignore */ }
      try { if (child.exitCode === null && !child.killed) child.kill(); } catch { /* ignore */ }
      resolve(res);
    };

    const timer = setTimeout(() => {
      cleanupAndResolve({ ok: false, version: agentVersion || undefined, models: [], stderr: stderrTail || 'ACP 握手超时' });
    }, timeoutMs);

    const sendRpc = (method: string, params: unknown) =>
      new Promise<any>((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        } catch (err) {
          pending.delete(id);
          rej(err instanceof Error ? err : new Error(String(err)));
        }
      });

    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-600);
    });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: JsonRpcMessage;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id !== undefined && !msg.method) {
        const key = typeof msg.id === 'number' ? msg.id : Number(msg.id);
        const p = pending.get(key);
        if (p) {
          pending.delete(key);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      }
    });
    child.on('error', (err) => {
      cleanupAndResolve({ ok: false, models: [], stderr: err.message });
    });
    child.on('exit', () => {
      for (const [, p] of pending) p.reject(new Error('process exited'));
      pending.clear();
      cleanupAndResolve({ ok: false, version: agentVersion || undefined, models: [], stderr: stderrTail });
    });

    (async () => {
      try {
        const initRes = await sendRpc('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'baijing', version: '0.1.0' },
        });
        agentVersion = String(initRes?.agentInfo?.version ?? '');
        let models: AcpProbeResult['models'] = [];
        try {
          const sessRes = await sendRpc('session/new', { cwd: opts.growDir, mcpServers: [] });
          if (Array.isArray(sessRes?.models?.availableModels)) {
            models = sessRes.models.availableModels
              .map((m: any) => parseGenericModelEntry(m))
              .filter((x: any): x is NonNullable<typeof x> => Boolean(x));
          }
        } catch {
          // 部分极简 ACP 服务可延迟返回模型，不视为握手失败
        }
        cleanupAndResolve({ ok: true, version: agentVersion || undefined, models, stderr: stderrTail });
      } catch (err) {
        cleanupAndResolve({
          ok: false,
          models: [],
          stderr: stderrTail || (err instanceof Error ? err.message : String(err)),
        });
      }
    })();
  });

  if (acpTry.ok) {
    const models = acpTry.models.length > 0 ? acpTry.models : spec.suggestedModels.map((m) => ({ ...m }));
    return {
      ok: true,
      binaryPath: det.path,
      version: acpTry.version,
      acpReady: true,
      detail: acpTry.version
        ? `ACP 就绪 (${path.basename(det.path)} v${acpTry.version})`
        : `ACP 就绪 (${path.basename(det.path)})`,
      models,
    };
  }

  // 回退检查 `--version`，用于区分「安装了 CLI 但未带 ACP 适配器」和「二进制不可运行」
  const verLaunch = resolveSilentLaunch(det.path, ['--version']);
  if (verLaunch.ok) {
    const ver = await runSilentCapture(verLaunch.command, verLaunch.args, 3_000);
    const firstLine = (ver.stdout || ver.stderr).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
    if (ver.code === 0 && firstLine) {
      return {
        ok: false,
        binaryPath: det.path,
        version: firstLine.slice(0, 80),
        acpReady: false,
        detail: `已检测到 ${path.basename(det.path)} (${firstLine.slice(0, 60)})，但未响应标准 ACP 握手；请确认该 CLI 已安装 ACP 适配器或调整启动参数`,
        models: spec.suggestedModels.map((m) => ({ ...m })),
      };
    }
  }

  return {
    ok: false,
    binaryPath: det.path,
    acpReady: false,
    detail: `ACP 握手失败 (${path.basename(det.path)})${acpTry.stderr ? `：${acpTry.stderr.slice(0, 160)}` : ''}`,
    models: [],
  };
}

/* ==================== 通用 ACP JSON-RPC 2.0 大脑适配器 ==================== */

export function createGenericAcpBrain(ctx: BrainContext, opts: GenericAcpBrainOptions): BrainAdapter {
  const spec = ACP_CLI_SPECS[opts.kind];
  const label = opts.label?.trim() || spec.label;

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
  let cachedModels: BrainModelInfo[] | null = opts.cachedModels?.length
    ? opts.cachedModels.map((m) => ({
        id: m.id,
        label: m.label || m.id,
        brain: 'antigravity',
        providerId: opts.providerId,
        familyId: m.familyId ?? m.id,
        baseLabel: m.baseLabel ?? m.label ?? m.id,
        effort: m.effort,
        providerLabel: label,
        contextWindow: m.contextWindow,
      }))
    : null;

  function writeJson(msg: JsonRpcMessage): void {
    if (!proc || proc.killed || !proc.stdin.writable) {
      throw new Error(`${label} ACP 进程未就绪`);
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
    const decision = evaluateAcpPermission(params?.toolCall, {
      growDir: ctx.growDir,
      repoRoot: ctx.repoRoot,
      readOnly: Boolean(activeTurn?.readOnly),
    });
    opts.onPermissionDecision?.(params?.toolCall, decision);
    const allowOpt = options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? options[0];
    const rejectOpt = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');
    const chosen = decision.allow ? allowOpt : rejectOpt;
    const outcome = chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' };
    if (proc && !proc.killed && proc.stdin.writable) {
      writeJson({ jsonrpc: '2.0', id, result: { outcome } });
    }
  }

  function handleSessionUpdate(params: any): void {
    const acpSessionId = params?.sessionId;
    const update = params?.update;
    if (!acpSessionId || !update) return;
    const turn = activeByAcp.get(String(acpSessionId));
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
    try { msg = JSON.parse(line); } catch { return; }

    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'session/request_permission') {
        handlePermissionRequest(msg.id, msg.params);
      } else if (proc && !proc.killed && proc.stdin.writable) {
        writeJson({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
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

  function effectiveBinaryOverride(): string | undefined {
    return opts.binaryPath?.trim() || ctx.getConfig().acpBinaryPath?.trim() || undefined;
  }

  function effectiveArgs(binPath: string): string[] {
    if (opts.acpArgs && opts.acpArgs.length > 0) return opts.acpArgs;
    const cfgArgs = ctx.getConfig().acpArgs;
    if (cfgArgs && cfgArgs.length > 0) return cfgArgs;
    return spec.defaultArgsForBinary(binPath);
  }

  async function ensureReady(): Promise<void> {
    if (disposed) throw new Error(`${label} 已释放`);
    if (readyPromise) {
      if (!proc || !proc.killed) return readyPromise;
      readyPromise = null;
    }

    const startup = (async () => {
      const det = await detectAcpBinary({ kind: opts.kind, binaryPath: effectiveBinaryOverride() });
      if (disposed) throw new Error(`${label} 已释放`);
      if (!det.found || !det.path) {
        throw new Error(`未检测到 ${label} 可执行文件。${spec.installHint}`);
      }
      const launch = resolveSilentLaunch(det.path, effectiveArgs(det.path));
      if (!launch.ok) throw new Error(launch.reason);

      fs.mkdirSync(ctx.growDir, { recursive: true });
      stderrTail = '';

      const child = spawn(launch.command, launch.args, {
        cwd: ctx.growDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (disposed) {
        child.kill();
        throw new Error(`${label} 已释放`);
      }
      proc = child;

      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-1000);
      });

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', handleMessage);

      child.on('error', (err) => {
        if (proc === child) resetProcess(`${label} 启动失败: ${err.message}`);
      });
      child.on('exit', (code, sig) => {
        rl.close();
        if (proc === child) {
          const detail = stderrTail.trim() ? ` (${stderrTail.trim().slice(-240)})` : '';
          resetProcess(`${label} ACP 进程已退出 code=${code} sig=${sig ?? 'none'}${detail}。若为非 ACP CLI 请确认已安装 ACP 适配器或改用对应 API 供应商`);
        }
      });

      const initRes = await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'baijing', version: '0.1.0' },
      });
      agentVersion = String(initRes?.agentInfo?.version ?? '');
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
    if (Array.isArray(res?.models?.availableModels) && res.models.availableModels.length > 0) {
      const parsed: BrainModelInfo[] = [];
      for (const m of res.models.availableModels) {
        const entry = parseGenericModelEntry(m);
        if (!entry) continue;
        parsed.push({
          id: entry.id,
          label: entry.label,
          brain: 'antigravity',
          providerId: opts.providerId,
          familyId: entry.familyId,
          baseLabel: entry.baseLabel,
          effort: entry.effort,
          providerLabel: label,
          contextWindow: entry.contextWindow,
        });
      }
      if (parsed.length > 0) cachedModels = parsed;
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
    label,

    async isAvailable() {
      const det = await detectAcpBinary({ kind: opts.kind, binaryPath: effectiveBinaryOverride() });
      if (!det.found || !det.path) {
        return { ok: false, reason: `未检测到 ${label}` };
      }
      const launch = resolveSilentLaunch(det.path, effectiveArgs(det.path));
      if (!launch.ok) {
        return { ok: false, reason: launch.reason };
      }
      return {
        ok: true,
        detail: agentVersion ? `${det.path} (v${agentVersion})` : det.path,
      };
    },

    async listModels() {
      if (cachedModels?.length) return cachedModels.map((m) => ({ ...m }));
      const list: BrainModelInfo[] = spec.suggestedModels.map((m) => ({
        id: m.id,
        label: m.label,
        brain: 'antigravity',
        providerId: opts.providerId,
        familyId: m.id,
        baseLabel: m.label,
        providerLabel: label,
        contextWindow: m.contextWindow,
      }));
      const def = opts.defaultModel?.trim();
      if (def && !list.some((m) => m.id === def)) {
        list.unshift({
          id: def,
          label: def,
          brain: 'antigravity',
          providerId: opts.providerId,
          familyId: def,
          baseLabel: def,
          providerLabel: label,
        });
      }
      return list;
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
          const rawDesired = (input.model || opts.defaultModel || cfg.model || '').trim();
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
            } catch { /* ignore unsupported set_model */ }
          }

          const desiredMode = input.readOnly ? 'plan' : 'default';
          if (state.modeId !== desiredMode) {
            try {
              await sendRequest('session/set_mode', {
                sessionId: state.acpSessionId,
                modeId: desiredMode,
              });
              state.modeId = desiredMode;
            } catch { /* ignore unsupported set_mode */ }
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
          const { deltaText, newCacheableSections } = diffAcpSystemContextSections(sys, state.sentSections);
          let sentInputText = '';
          if (deltaText) {
            initialBlocks.push({ type: 'text', text: `<system_context>\n${deltaText}\n</system_context>` });
            sentInputText += `${deltaText}\n`;
          }
          initialBlocks.push(...buildAcpAttachmentBlocks(input.attachments, ctx.repoRoot));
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
                commitSentAcpSections(state.sentSections, newCacheableSections);
                if (sys) state.lastSystemContext = sys;
                committedSystemSections = true;
              }
              recordAcpUsage(turn.usageAcc, promptRes?.usage ?? promptRes?.tokenUsage);
            } catch (promptErr) {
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
              ? turn.usageAcc.finalize(`${input.systemContext}\n${input.userText}`, `${turn.fullText}\n${turn.thoughtText}`)
              : undefined;
            queue.push({ type: 'done', fullText: turn?.fullText ?? '', ...(usage ? { usage } : {}) });
          } else {
            queue.push({ type: 'error', message: err instanceof Error ? err.message : String(err) });
          }
        } finally {
          if (onAbort) input.signal.removeEventListener('abort', onAbort);
          if (turn) {
            if (activeByAcp.get(turn.acpSessionId) === turn) activeByAcp.delete(turn.acpSessionId);
            if (activeBySession.get(turn.sessionId) === turn) activeBySession.delete(turn.sessionId);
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
      resetProcess(`${label} 已停止`);
      if (child && child.exitCode === null) {
        const pid = child.pid;
        const exited = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2500);
          const done = () => { clearTimeout(timer); resolve(); };
          child.once('close', done);
          child.once('exit', done);
        });
        try { if (child.stdin.writable) child.stdin.end(); } catch { /* ignore */ }
        try { if (!child.killed) child.kill(); } catch { /* ignore */ }
        if (process.platform === 'win32' && pid) {
          await Promise.race([exited, new Promise((r) => setTimeout(r, 300))]);
          if (child.exitCode === null) {
            await runSilentCapture('taskkill', ['/PID', String(pid), '/T', '/F'], 2000);
          }
        }
        await exited;
      }
    },
  };
}
