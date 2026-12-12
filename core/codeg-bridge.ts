import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Store } from './store';

export type CodegMode = 'auto' | 'managed' | 'attach' | 'off';
export type CodegRiskLevel = 'L0' | 'L1' | 'L2_STRICT';
export type CodegApprovalDecision = 'allow_once' | 'allow_session_dir' | 'deny';

export interface CodegApprovalTicket {
  id: string;
  sessionId: string;
  cmd: string;
  riskLevel: 'L1' | 'L2_STRICT';
  projectRoot: string | null;
  summary: string;
  paramsPreview: Record<string, unknown>;
  status: 'pending' | 'approved_once' | 'approved_session' | 'denied' | 'expired';
  createdAt: string;
  resolvedAt?: string;
}

export interface CodegBridgeStatus {
  mode: CodegMode;
  activeSource: 'none' | 'managed' | 'attach';
  state: 'stopped' | 'starting' | 'ready' | 'error';
  version: string | null;
  port: number | null;
  pid: number | null;
  engineAvailable: boolean;
  pendingApprovals: number;
  activeTerminals: number;
  lastError: string | null;
}

export interface CodegRpcResult {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
  code?: string;
  approvalRequired?: CodegApprovalTicket;
}

export interface CodegWsSocket {
  send(data: string): void;
  data?: unknown;
}

export interface CodegBridgeOptions {
  store: Store;
  workspaceRoot: string;
  engineBinPath?: string;
  onApprovalRequired?: (ticket: CodegApprovalTicket) => void;
  onStatusChange?: (status: CodegBridgeStatus) => void;
  onBridgeEvent?: (evt: { type: string; payload: unknown }) => void;
  onDiagnostic?: (level: 'warn' | 'error', message: string) => void;
}

export interface PathBoundaryResult {
  allowed: boolean;
  violatedPath?: string;
  projectRoot?: string | null;
  reason?: string;
}

interface CodegStoreConfigView {
  codegMode?: CodegMode;
  codegAttachUrl?: string;
  codegAttachToken?: string;
  codegDataDir?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  providers?: Array<{ apiKey?: string }>;
}

interface InternalApprovalRecord extends CodegApprovalTicket {
  paramsHash: string;
  consumed: boolean;
  expiresAtMs: number;
}

interface SessionDirGrant {
  sessionId: string;
  projectRoot: string;
  normalizedRoot: string;
  grantedAtMs: number;
  expiresAtMs: number;
}

interface ClientSubscriptionInfo {
  upstreamSubId: string;
  clientSubId: string;
  connectionId: string;
  sinceSeq: number;
  attachedOnCurrentConn: boolean;
}

interface ClientWsState {
  id: number;
  ws: CodegWsSocket;
  channels: Set<string>;
  subscriptions: Map<string, ClientSubscriptionInfo>;
}

const IS_WIN = process.platform === 'win32';
const VALID_MODES = new Set<CodegMode>(['auto', 'managed', 'attach', 'off']);
const SAFE_CMD_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

const STARTUP_TIMEOUT_MS = 15_000;
const ATTACH_PROBE_TIMEOUT_MS = 3_000;
const RPC_TIMEOUT_MS = 60_000;
const STOP_GRACE_MS = 2_000;
const WS_CONNECT_WAIT_MS = 1_500;
const TICKET_TTL_MS = 10 * 60 * 1000;
const SESSION_DIR_GRANT_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_TICKETS = 500;
const MAX_SCAN_DEPTH = 32;
const MAX_SCANNED_STRINGS = 4_096;
const MAX_SCANNED_NODES = 20_000;

/**
 * 风险分级表（结构化声明，便于安全审计）
 * - L2_STRICT 优先判定，永不接受目录级免审批（allow_session_dir），每次必须独立 allow_once。
 * - L0 为严格只读白名单，经路径边界校验后直接放行。
 * - 所有未知命令默认按 L1 受控处理，绝不默认放行。
 */
export const CODEG_L0_READONLY_COMMANDS: ReadonlySet<string> = new Set([
  // 系统健康与只读探针
  'health',
  'get_version',
  'server_info',
  // ACP 只读查询
  'acp_list_agents',
  'acp_get_agent',
  'acp_list_sessions',
  'acp_get_session',
  'acp_list_connections',
  'acp_get_connection',
  'acp_get_status',
  'acp_list_models',
  'acp_get_history',
  'acp_list_permissions',
  // 终端只读查询
  'terminal_list',
  'terminal_snapshot',
  'terminal_get',
  'terminal_status',
  // Git 只读查询
  'git_status',
  'git_diff',
  'git_log',
  'git_branches',
  'git_branch_list',
  'git_list_branches',
  'git_worktree_list',
  'git_list_worktrees',
  'git_show',
  'git_remotes',
  'git_tags',
  'git_stash_list',
  'git_blame',
  'git_rev_parse',
  'git_current_branch',
  // 任务、项目、文件只读查询
  'work_task_list',
  'work_task_get',
  'work_task_status',
  'work_task_logs',
  'folder_list',
  'folder_get',
  'project_list',
  'project_get',
  'file_list',
  'file_stat',
  'file_read',
  'fs_read',
  'fs_list',
  'search_files',
  'search_text',
  // Muster / Forge 只读查询
  'muster_list',
  'muster_get',
  'muster_status',
  'forge_list_prs',
  'forge_get_pr',
  'forge_list_issues',
  'forge_get_issue',
  'forge_status',
]);

export const CODEG_L2_STRICT_COMMANDS: ReadonlySet<string> = new Set([
  'git_push',
  'git_push_force',
  'git_force_push',
  'git_reset_hard',
  'git_reset',
  'git_clean',
  'git_rebase',
  'git_merge',
  'git_branch_delete',
  'git_tag_delete',
  'git_remote_add',
  'git_remote_remove',
  'git_remote_set_url',
  'terminal_kill_all',
  'run_local_command',
  'shell_exec',
  'exec_command',
]);

export const CODEG_L2_STRICT_PREFIXES: readonly string[] = [
  'forge_merge_',
  'forge_delete_',
  'forge_close_',
  'forge_publish_',
  'forge_release_',
  'computer_',
  'browser_',
];

const L2_STRICT_PATTERNS: readonly RegExp[] = [
  /^git_.*(?:push|reset_hard|clean|force|delete|prune)/i,
  /^forge_.*(?:merge|delete|publish|release)/i,
  /^computer_/i,
];

export function classifyCodegRisk(cmd: string): CodegRiskLevel {
  const normalized = cmd.trim().toLowerCase();
  if (CODEG_L2_STRICT_COMMANDS.has(normalized)) return 'L2_STRICT';
  for (const prefix of CODEG_L2_STRICT_PREFIXES) {
    if (normalized.startsWith(prefix)) return 'L2_STRICT';
  }
  for (const pattern of L2_STRICT_PATTERNS) {
    if (pattern.test(normalized)) return 'L2_STRICT';
  }
  if (CODEG_L0_READONLY_COMMANDS.has(normalized)) return 'L0';
  return 'L1';
}

const PATH_KEY_RE =
  /(?:path|paths|dir|dirs|directory|directories|cwd|root|roots|folder|folders|file|files|filename|file_name|filenames|file_names|repo|repos|worktree|worktrees|workspace|workspaces|target|targets|source|sources|src|dest|destination|destinations|location|locations|uri|uris)$/i;

const PROJECT_ROOT_KEY_PRIORITY: readonly RegExp[] = [
  /^(?:project_?root|project_?path|repo_?path|repo_?dir|repo_?directory|workspace_?path|workspace)$/i,
  /^(?:working_?dir|working_?directory|work_?dir|work_?directory|cwd|folder_?path|folder|root_?dir|root_?directory|root|worktree_?path|dir|directory)$/i,
  /^(?:path|target_?path|file_?path|file|file_?name|filename|source_?path|src|dest|destination)$/i,
];

const FILE_KEY_RE = /^(?:file_?path|file|filename|file_?name)$/i;
const COMMAND_KEY_RE = /^(?:initial_?command|command|cmd|script|args|argv|data)$/i;
const DIRECTORY_BOUND_COMMAND_RE = /^(?:git_|file_|fs_|search_files$|search_text$|terminal_spawn$|acp_connect$|run_local_command$|shell_exec$|exec_command$)/;
const LOCAL_SHARE_HOSTS = new Set(['localhost', '127.0.0.1', hostname().toLowerCase()]);

function normCmp(p: string): string {
  const resolved = resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function isInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(normCmp(baseDir), normCmp(targetPath));
  return rel !== '..' && !/^\.\.[\\/]/.test(rel) && !isAbsolute(rel);
}

/** 逐级向上解析符号链接与 Windows Junction，即使叶子文件尚不存在也能识破逃逸。 */
function resolveRealPath(absPath: string): string {
  const tail: string[] = [];
  let cur = resolve(absPath);
  while (true) {
    // lstat distinguishes a dangling/restricted link from a missing leaf. Only a
    // missing component can be resolved against an existing ancestor.
    try {
      lstatSync(cur);
    } catch (err) {
      const parent = dirname(cur);
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === cur) throw err;
      tail.push(relative(parent, cur));
      cur = parent;
      continue;
    }
    return resolve(realpathSync(cur), ...tail.reverse());
  }
}

function toBase64UrlNoPad(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url').replace(/=+$/g, '');
}

function stripOuterQuotes(s: string): string {
  let out = s.trim();
  while (
    (out.startsWith('"') && out.endsWith('"') && out.length >= 2) ||
    (out.startsWith("'") && out.endsWith("'") && out.length >= 2)
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function stripNtfsAds(p: string): string {
  const drivePrefix = /^[a-zA-Z]:/.exec(p)?.[0] ?? '';
  const rest = drivePrefix ? p.slice(2) : p;
  const colonIdx = rest.indexOf(':');
  return colonIdx >= 0 ? drivePrefix + rest.slice(0, colonIdx) : p;
}

/** 将各类路径写法（file://、\\?\、admin share、MSYS/WSL /d/...、NTFS ADS）归一化为可解析的本地路径候选集 */
function expandPathCandidates(raw: string): { candidates: string[]; invalid?: string } {
  if (raw.includes('\0')) {
    return { candidates: [], invalid: '路径包含非法空字节' };
  }
  let p = stripOuterQuotes(raw);
  if (!p) return { candidates: [] };

  // 忽略普通 HTTP/WS 网址
  if (/^(?:https?|wss?):\/\//i.test(p)) {
    return { candidates: [] };
  }

  // file:// URI
  if (/^file:\/\//i.test(p)) {
    try {
      const url = new URL(p);
      const decoded = decodeURIComponent(url.pathname);
      if (decoded.includes('\0')) return { candidates: [], invalid: '文件 URI 包含非法空字节' };
      p = url.hostname && url.hostname !== 'localhost'
        ? `//${url.hostname}${decoded}`
        : decoded.replace(/^\/([a-z]:[\\/])/i, '$1');
    } catch {
      return { candidates: [], invalid: '无法解析文件 URI' };
    }
  }

  const namespace = /^[\\/]{2}[?.][\\/]/.exec(p);
  if (namespace) {
    p = p.slice(namespace[0].length);
    if (/^UNC[\\/]/i.test(p)) p = '\\\\' + p.slice(4);
    else if (!/^[a-z]:[\\/]/i.test(p)) return { candidates: [], invalid: '无法核验 Windows 设备路径' };
  }

  if (IS_WIN && /^[\\/]{2}[^\\/]/.test(p)) {
    const share = /^[\\/]{2}([^\\/]+)[\\/]([a-z])\$(?:[\\/](.*))?$/i.exec(p);
    if (!share || !LOCAL_SHARE_HOSTS.has(share[1]!.toLowerCase())) {
      return { candidates: [], invalid: '无法核验网络共享的本地目录边界' };
    }
    p = `${share[2]}:\\${share[3] ?? ''}`;
  }

  // MSYS / Git Bash / WSL 风格盘符路径：/d/BaiJing/... 或 /mnt/d/BaiJing/... 或 /cygdrive/d/BaiJing/...
  const unixDrive = /^(?:\/(?:mnt|cygdrive))?\/([a-zA-Z])\/(.*)$/i.exec(p);
  const candidates: string[] = [];
  if (unixDrive && IS_WIN) {
    candidates.push(`${unixDrive[1]}:/${unixDrive[2]}`);
  }

  // 去掉 NTFS ADS 尾缀后也作为候选
  const cleanAds = stripNtfsAds(p);
  if (cleanAds.length > 4_096 || (IS_WIN && /[*?]/.test(cleanAds))) {
    return { candidates: [], invalid: '路径过长或包含无法核验的通配符' };
  }
  if (IS_WIN) {
    const dosPath = cleanAds.split(/[\\/]/).map((part) => {
      const trimmed = part.trimEnd();
      return trimmed === '.' || trimmed === '..' ? trimmed : trimmed.replace(/\.+$/, '').trimEnd();
    }).join('\\');
    candidates.push(dosPath, cleanAds);
  } else {
    candidates.push(cleanAds);
  }

  // Windows 盘符相对路径如 D:BaiJing\core（缺少反斜杠）
  const driveRel = /^([a-zA-Z]):(?![\\/])(.+)$/.exec(cleanAds);
  if (driveRel) {
    candidates.push(`${driveRel[1]}:\\${driveRel[2]}`);
  }

  return { candidates: [...new Set(candidates.filter(Boolean))] };
}

function isAbsoluteLikePath(p: string): boolean {
  if (!p) return false;
  if (isAbsolute(p)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(p)) return true;
  if (/^(?:\\\\|\/\/)/.test(p)) return true;
  if (/^file:\/\//i.test(p)) return true;
  if (IS_WIN && /^(?:\/(?:mnt|cygdrive))?\/[a-zA-Z]\//i.test(p)) return true;
  return false;
}

/** 从任意字符串（含命令、脚本、参数数组等）中提取潜藏的路径片段（含绝对路径、含空格路径、file://、MSYS、根相对路径与 .. 穿越） */
function extractEmbeddedPathStrings(text: string, commandField = false): {
  absoluteTokens: string[];
  spaceExpandedTokens: string[];
  relativeTraversalTokens: string[];
  rootRelativeTokens: string[];
  commandPaths: string[];
} {
  const absoluteFound = new Set<string>();
  const spaceExpandedFound = new Set<string>();
  const relativeFound = new Set<string>();
  const rootRelativeFound = new Set<string>();
  const commandPaths = new Set<string>();

  const addTo = (set: Set<string>, raw: string) => {
    const trimmed = stripOuterQuotes(raw).trim();
    if (!trimmed) return;
    set.add(trimmed);
    const strippedPunct = trimmed.replace(/[.,;:!?)\]}]+$/, '');
    if (strippedPunct && strippedPunct !== trimmed) {
      set.add(strippedPunct);
    }
  };

  // 1. 提取引号内的片段（覆盖包含空格的路径与 Junction）
  for (const m of text.matchAll(/"([^"\r\n]{2,512})"|'([^'\r\n]{2,512})'/g)) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (isAbsoluteLikePath(inner)) {
      addTo(absoluteFound, inner);
    } else if (/(?:^|[\\/])\.\.[\\/]/.test(inner)) {
      addTo(relativeFound, inner);
    }
  }

  // 2. file:// URI
  for (const m of text.matchAll(/file:\/\/[^\s"'`<>|;&,\r\n]+/gi)) {
    addTo(absoluteFound, m[0]);
  }

  // 3. Windows 盘符路径（允许紧贴 > < @ ` | & ; 等任意非字母数字前缀，并同时探测未加引号的含空格路径前缀）
  const winDriveRe =
    /(?:^|[^a-zA-Z0-9])((?:(?:\\\\|\/\/)[?.](?:\\|\/))?[a-zA-Z]:(?:[\\/][^\s"'`<>|;&,\r\n]*|[^\s"'`<>|;&,\r\n/\\]*[\\/][^\s"'`<>|;&,\r\n]*))/g;
  for (const m of text.matchAll(winDriveRe)) {
    const token = m[1];
    if (!token) continue;
    addTo(absoluteFound, token);
    // 探测紧随其后、不含命令分隔符的空格分段（覆盖未加引号的含空格目录/Junction）
    const fullMatchIdx = m.index ?? 0;
    const tokenStart = fullMatchIdx + m[0].length - token.length;
    const tailSlice = text.slice(tokenStart, tokenStart + 512);
    const segMatch = /^[^"'`<>|;&\r\n]+/.exec(tailSlice);
    if (segMatch && segMatch[0].includes(' ')) {
      const words = segMatch[0].trim().split(/\s+/);
      let acc = words[0] ?? '';
      const maxWords = Math.min(words.length, 10);
      for (let i = 1; i < maxWords; i++) {
        acc = `${acc} ${words[i]}`;
        addTo(spaceExpandedFound, acc);
      }
    }
  }

  // 4. UNC 与 Windows 设备路径，排除 HTTP 等协议的 //。
  if (IS_WIN) {
    for (const m of text.matchAll(/(?:^|[^a-zA-Z0-9:\\/])([\\/]{2}[^\\/\s"'`<>|;,&]+[\\/][^\s"'`<>|;,&]*)/g)) {
      if (m[1]) addTo(absoluteFound, m[1]);
    }
  }

  // 5. MSYS / Git Bash / WSL 盘符路径（如 /d/BaiJing/core、/mnt/d/BaiJing）
  if (IS_WIN) {
    for (const m of text.matchAll(/(?:^|[^a-zA-Z0-9])((?:\/(?:mnt|cygdrive))?\/[a-zA-Z]\/[^\s"'`<>|;&,\r\n]*)/g)) {
      if (m[1]) addTo(absoluteFound, m[1]);
    }
  } else {
    for (const m of text.matchAll(/(?:^|[^a-zA-Z0-9])(\/[^\s"'`<>|;&,\r\n]+)/g)) {
      if (m[1]) addTo(absoluteFound, m[1]);
    }
  }

  // 6. 含父目录穿越（..）的相对路径片段（允许紧贴 > < @ ` 等前缀）
  for (const m of text.matchAll(/(?:^|[^a-zA-Z0-9.])((?:\.{1,2}[\\/])+[^\s"'`<>|;&,\r\n]+)/g)) {
    if (m[1] && m[1].includes('..')) {
      addTo(relativeFound, m[1]);
    }
  }

  // 7. Windows 单斜杠/反斜杠根相对路径（如 \BaiJing\core 或 /BaiJing/data/config.json，排除 URL 与盘符路径）
  if (IS_WIN) {
    for (const m of text.matchAll(/(?:^|[^a-zA-Z0-9.:/\\])([\\/](?![\\/])[^\s"'`<>|;&,\r\n]+)/g)) {
      if (m[1]) addTo(rootRelativeFound, m[1]);
    }
  }

  if (commandField) {
    for (const match of text.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`<>|;&,]+)/g)) {
      const raw = (match[1] ?? match[2] ?? match[3] ?? '').replace(/^@/, '');
      const token = raw.replace(/^--?[\w-]+=/, '');
      if (!token || isAbsoluteLikePath(token) || /^(?:https?|wss?):/i.test(token)) continue;
      if (/^[a-z]:[^\\/]/i.test(token) || /^(?!-)[^:\\/]+[\\/]/.test(token) || token === '.' || token === '..') {
        addTo(commandPaths, token);
      }
    }
  }

  return {
    absoluteTokens: [...absoluteFound],
    spaceExpandedTokens: [...spaceExpandedFound],
    relativeTraversalTokens: [...relativeFound],
    rootRelativeTokens: [...rootRelativeFound],
    commandPaths: [...commandPaths],
  };
}

function canonicalizeValue(val: unknown, seen = new WeakSet<object>()): unknown {
  if (val === null || typeof val !== 'object') return val;
  if (seen.has(val)) return '[Circular]';
  seen.add(val);
  if (Array.isArray(val)) {
    return val.map((item) => canonicalizeValue(item, seen));
  }
  const obj = val as Record<string, unknown>;
  const sorted: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) {
      sorted[key] = canonicalizeValue(obj[key], seen);
    }
  }
  return sorted;
}

function computeParamsHash(params: Record<string, unknown>): string {
  const payload = JSON.stringify(canonicalizeValue(params));
  return new Bun.CryptoHasher('sha256').update(payload).digest('hex');
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function channelMatchesSubscription(subscription: string, channel: string): boolean {
  if (!subscription) return false;
  if (subscription === '*') return true;
  if (subscription === channel) return true;
  if (subscription.endsWith('*')) {
    return channel.startsWith(subscription.slice(0, -1));
  }
  if (subscription.endsWith('/')) {
    return channel.startsWith(subscription);
  }
  return false;
}

function buildApprovalSummary(
  cmd: string,
  riskLevel: 'L1' | 'L2_STRICT',
  projectRoot: string | null,
  params: Record<string, unknown>,
): string {
  const target = projectRoot ? `（${projectRoot}）` : '';
  if (riskLevel === 'L2_STRICT') {
    if (cmd.startsWith('git_push')) return `向远程仓库推送代码${target}（高危操作，仅本次生效）`;
    if (cmd.startsWith('forge_merge_')) return `合并远端分支或拉取请求 ${cmd}${target}（高危操作）`;
    if (cmd.startsWith('computer_')) return `执行桌面自动化操控 ${cmd}（高危操作）`;
    return `执行高危不可逆命令 ${cmd}${target}（每次均需单独确认）`;
  }
  if (cmd === 'terminal_spawn') return `在外部目录启动 PTY 终端${target}`;
  if (cmd === 'terminal_write') {
    const tid = typeof params.terminalId === 'string' ? params.terminalId : '';
    return `向终端${tid ? ` ${tid}` : ''} 写入命令${target}`;
  }
  if (cmd === 'acp_connect' || cmd === 'acp_prompt') {
    return `调用外部 CLI Agent（${cmd}）${target}`;
  }
  if (cmd.startsWith('git_worktree_')) return `管理 Git Worktree（${cmd}）${target}`;
  if (cmd.startsWith('work_task_')) return `修改外部工作任务（${cmd}）${target}`;
  return `在外部工作区执行 ${cmd}${target}`;
}

function extractTerminalIdFromResult(data: unknown): string | null {
  if (typeof data === 'string' && data.trim()) return data.trim();
  if (isPlainRecord(data)) {
    const cand = data.terminalId ?? data.terminal_id ?? data.id;
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return null;
}

function extractConnectionIdFromResult(data: unknown): string | null {
  if (typeof data === 'string' && data.trim()) return data.trim();
  if (isPlainRecord(data)) {
    const cand = data.connectionId ?? data.connection_id ?? data.id;
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return null;
}

function extractParamString(params: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const k of keys) {
    const v = params[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

export function createCodegBridge(opts: CodegBridgeOptions) {
  const resolvedWorkspaceRoot = resolve(opts.workspaceRoot);

  // 解析引擎二进制路径：若显式传入 engineBinPath 则严格遵守；否则优先检查 workspaceRoot，再回退仓库根 repoRoot。
  const resolveEngineBinPath = (): string => {
    if (opts.engineBinPath) return resolve(opts.engineBinPath);
    const inWorkspace = join(resolvedWorkspaceRoot, 'engine', 'codeg-server.exe');
    if (existsSync(inWorkspace)) return inWorkspace;
    const inRepo = join(opts.store.paths.repoRoot, 'engine', 'codeg-server.exe');
    if (existsSync(inRepo)) return inRepo;
    return inWorkspace;
  };

  // 构建受保护根路径清单（涵盖 workspaceRoot、store.paths.workspaceDir、repoRoot 与 dataDir）
  const buildProtectedRoots = (): Array<{ raw: string; real: string }> => {
    const roots = new Set<string>([
      resolvedWorkspaceRoot,
      resolve(opts.store.paths.workspaceDir),
      resolve(opts.store.paths.repoRoot),
      resolve(opts.store.paths.dataDir),
    ]);
    const cfg = readCodegConfigSafe();
    if (cfg.dataDir) {
      roots.add(resolve(cfg.dataDir));
    }
    const out: Array<{ raw: string; real: string }> = [];
    const dedup = new Set<string>();
    for (const r of roots) {
      const key = normCmp(r);
      if (dedup.has(key)) continue;
      dedup.add(key);
      out.push({ raw: r, real: resolveRealPath(r) });
    }
    return out;
  };

  function readCodegConfigSafe(): {
    mode: CodegMode;
    attachUrl: string | null;
    attachToken: string | null;
    dataDir: string;
    extraSecrets: string[];
    readFailed: boolean;
  } {
    let rawCfg: Partial<CodegStoreConfigView> = {};
    let readFailed = false;
    try {
      rawCfg = (opts.store.readConfig() as unknown as Partial<CodegStoreConfigView>) ?? {};
    } catch {
      readFailed = true;
    }
    const mode: CodegMode =
      typeof rawCfg.codegMode === 'string' && VALID_MODES.has(rawCfg.codegMode as CodegMode)
        ? (rawCfg.codegMode as CodegMode)
        : 'auto';
    const rawAttachUrl = typeof rawCfg.codegAttachUrl === 'string' ? rawCfg.codegAttachUrl.trim() : '';
    let attachUrl: string | null = null;
    if (rawAttachUrl) {
      try {
        const parsed = new URL(rawAttachUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          attachUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
        }
      } catch {
        attachUrl = null;
      }
    }
    const attachToken =
      typeof rawCfg.codegAttachToken === 'string' && rawCfg.codegAttachToken.trim()
        ? rawCfg.codegAttachToken.trim()
        : null;
    if (attachToken) {
      rememberSecret(attachToken);
    }
    const rawDataDir = typeof rawCfg.codegDataDir === 'string' ? rawCfg.codegDataDir.trim() : '';
    const dataDir = rawDataDir ? resolve(rawDataDir) : join(opts.store.paths.dataDir, 'codeg-engine');

    const extraSecrets: string[] = [];
    for (const maybeSecret of [
      attachToken,
      rawCfg.geminiApiKey,
      rawCfg.openaiApiKey,
      rawCfg.anthropicApiKey,
      ...(rawCfg.providers?.map((provider) => provider.apiKey) ?? []),
    ]) {
      if (typeof maybeSecret === 'string' && maybeSecret.trim().length >= 6) {
        extraSecrets.push(maybeSecret.trim());
      }
    }
    return { mode, attachUrl, attachToken, dataDir, extraSecrets, readFailed };
  }

  // 内部密钥记忆集（仅用于脱敏，绝不向外暴露）
  const knownSecrets = new Set<string>();
  function rememberSecret(secret: string | null | undefined): void {
    if (!secret) return;
    const trimmed = secret.trim();
    if (trimmed.length < 4) return;
    knownSecrets.add(trimmed);
    const b64 = toBase64UrlNoPad(trimmed);
    if (b64.length >= 6) knownSecrets.add(b64);
  }

  function sanitizeSecrets(text: string): string {
    if (typeof text !== 'string' || !text) return text;
    let out = text;

    // 收集当前全部已知密钥（含配置里的 attachToken 和外部 API Key）
    const secrets = new Set<string>(knownSecrets);
    const cfg = readCodegConfigSafe();
    for (const s of cfg.extraSecrets) {
      secrets.add(s);
      const b64 = toBase64UrlNoPad(s);
      if (b64.length >= 6) secrets.add(b64);
    }

    // 按长度降序替换，防止短子串破坏长令牌匹配
    const sortedSecrets = [...secrets].sort((a, b) => b.length - a.length);
    for (const secret of sortedSecrets) {
      if (out.includes(secret)) {
        out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]');
      }
    }

    // 兜底结构化脱敏（WS 子协议、Bearer Header、环境变量、启动日志）
    out = out.replace(/codeg-token\.[A-Za-z0-9_-]+/gi, 'codeg-token.[REDACTED]');
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
    out = out.replace(/(CODEG_TOKEN\s*=\s*)[^\s"';]+/gi, '$1[REDACTED]');
    out = out.replace(/(\[SERVER\]\s+Token:\s+)[^\s]+/gi, '$1[REDACTED]');
    return out;
  }

  function sanitizeDeepValue(val: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
    if (typeof val === 'string') return sanitizeSecrets(val);
    if (val === null || typeof val !== 'object') return val;
    if (depth > MAX_SCAN_DEPTH || seen.has(val)) return '[REDACTED]';
    seen.add(val);
    const clean = Array.isArray(val)
      ? val.map((item) => sanitizeDeepValue(item, depth + 1, seen))
      : Object.fromEntries(Object.entries(val).map(([key, value]) => [sanitizeSecrets(key), sanitizeDeepValue(value, depth + 1, seen)]));
    seen.delete(val);
    return clean;
  }

  function buildParamsPreview(params: Record<string, unknown>): Record<string, unknown> {
    const preview: Record<string, unknown> = Object.create(null);
    const entries = Object.entries(params).slice(0, 20);
    for (const [rawKey, val] of entries) {
      const key = sanitizeSecrets(rawKey);
      if (/token|secret|password|apikey|api_key|authorization/i.test(key)) {
        preview[key] = '[REDACTED]';
      } else if (typeof val === 'string') {
        const clean = sanitizeSecrets(val);
        preview[key] = clean.length > 200 ? `${clean.slice(0, 200)}…` : clean;
      } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
        preview[key] = val;
      } else if (Array.isArray(val)) {
        preview[key] = `[Array(${val.length})]`;
      } else if (isPlainRecord(val)) {
        preview[key] = `{Object(${Object.keys(val).length})}`;
      }
    }
    return preview;
  }

  // ===== 运行态状态 =====
  let activeSource: 'none' | 'managed' | 'attach' = 'none';
  let state: 'stopped' | 'starting' | 'ready' | 'error' = 'stopped';
  let version: string | null = null;
  let port: number | null = null;
  let pid: number | null = null;
  let lastError: string | null = null;

  let activeBaseUrl: string | null = null;
  let activeToken: string | null = null;
  let activeProc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | null = null;
  let startingPromise: Promise<CodegBridgeStatus> | null = null;
  let stoppingPromise: Promise<void> | null = null;
  let runtimeAbort: AbortController | null = null;
  let emergencyInFlight: ReturnType<typeof performEmergencyStop> | null = null;
  const upstreamRpcs = new Set<ReturnType<typeof rawUpstreamRpc>>();
  let lifecycleEpoch = 0;
  let isStopping = false;

  // 资源与权限状态
  const activeTerminalsSet = new Set<string>();
  const terminalProjectRoots = new Map<string, string>();
  const activeAcpConnections = new Set<string>();
  const connectionProjectRoots = new Map<string, string>();
  let computerEverInvoked = false;

  const tickets = new Map<string, InternalApprovalRecord>();
  const sessionDirGrants = new Map<string, SessionDirGrant>();

  // WS 多路复用状态（仅维持单条上游 /ws/events 连接）
  let upstreamWs: WebSocket | null = null;
  let upstreamReady = false;
  let upstreamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let upstreamReconnectAttempt = 0;
  let upstreamOpenWaiters: Array<() => void> = [];
  const pendingUpstreamFrames: string[] = [];

  let nextClientId = 1;
  const clients = new Map<CodegWsSocket, ClientWsState>();
  const subscriptionOwners = new Map<string, { client: ClientWsState; info: ClientSubscriptionInfo }>();

  function expireStaleApprovals(nowMs = Date.now()): void {
    for (const record of tickets.values()) {
      if ((record.status === 'pending' || record.status === 'approved_once') && !record.consumed && nowMs > record.expiresAtMs) {
        record.status = 'expired';
        record.resolvedAt = record.resolvedAt ?? new Date(nowMs).toISOString();
      }
    }
    for (const [k, grant] of sessionDirGrants.entries()) {
      if (nowMs > grant.expiresAtMs) {
        sessionDirGrants.delete(k);
      }
    }
  }

  function toPublicTicket(record: InternalApprovalRecord): CodegApprovalTicket {
    return {
      id: record.id,
      sessionId: record.sessionId,
      cmd: record.cmd,
      riskLevel: record.riskLevel,
      projectRoot: record.projectRoot,
      summary: record.summary,
      paramsPreview: { ...record.paramsPreview },
      status: record.status,
      createdAt: record.createdAt,
      ...(record.resolvedAt ? { resolvedAt: record.resolvedAt } : {}),
    };
  }

  function countPendingApprovals(): number {
    expireStaleApprovals();
    let count = 0;
    for (const r of tickets.values()) {
      if (r.status === 'pending') count++;
    }
    return count;
  }

  function getStatus(): CodegBridgeStatus {
    const cfg = readCodegConfigSafe();
    const binPath = resolveEngineBinPath();
    return {
      mode: cfg.mode,
      activeSource,
      state,
      version,
      port,
      pid,
      engineAvailable: existsSync(binPath),
      pendingApprovals: countPendingApprovals(),
      activeTerminals: activeTerminalsSet.size,
      lastError: lastError ? sanitizeSecrets(lastError) : cfg.readFailed ? '无法读取 Codeg 配置' : null,
    };
  }

  function emitStatusChange(): void {
    try {
      opts.onStatusChange?.(getStatus());
    } catch {
      opts.onDiagnostic?.('warn', 'Codeg 状态通知发送失败');
    }
  }

  function emitBridgeEvent(type: string, payload: unknown): void {
    try {
      opts.onBridgeEvent?.({ type, payload: sanitizeDeepValue(payload) });
    } catch {
      opts.onDiagnostic?.('warn', 'Codeg 事件通知发送失败');
    }
  }

  // ===== 硬路径边界校验（100% 403 硬拒绝，不可审批绕过） =====
  interface DetailedPathAnalysis extends PathBoundaryResult {
    targetPaths: string[];
  }

  function analyzePathBoundary(
    params: unknown,
    analysisOpts?: { fallbackBaseDir?: string | null },
  ): DetailedPathAnalysis {
    try {
      return inspectPathBoundary(params, analysisOpts);
    } catch {
      return { allowed: false, projectRoot: null, targetPaths: [], reason: '安全边界硬拦截：无法核验路径或其链接目标' };
    }
  }

  function inspectPathBoundary(
    params: unknown,
    analysisOpts?: { fallbackBaseDir?: string | null },
  ): DetailedPathAnalysis {
    const protectedRoots = buildProtectedRoots();
    const resolvedPaths = new Map<string, string>();
    const protectedDrives = new Set<string>();
    if (IS_WIN) {
      for (const r of protectedRoots) {
        for (const p of [r.raw, r.real]) {
          const dm = /^([a-zA-Z]):/.exec(p);
          if (dm?.[1]) protectedDrives.add(dm[1].toUpperCase());
        }
      }
    }

    const checkResolvedCandidate = (
      rawDisplay: string,
      resolvedAbs: string,
    ): { violated: boolean; realTarget: string; reason?: string } => {
      const insideProtectedRoot = (target: string) => protectedRoots.some((root) =>
        isInsideDir(target, root.raw) || isInsideDir(target, root.real),
      );
      const forbidden = (target: string) => ({
        violated: true,
        realTarget: target,
        reason: `安全边界硬拦截：禁止 Codeg 访问白境受保护目录（目标：${sanitizeSecrets(rawDisplay)}）`,
      });
      if (insideProtectedRoot(resolvedAbs)) return forbidden(resolvedAbs);
      let realTarget = resolvedPaths.get(resolvedAbs);
      if (realTarget === undefined) {
        realTarget = resolveRealPath(resolvedAbs);
        resolvedPaths.set(resolvedAbs, realTarget);
      }
      return insideProtectedRoot(realTarget) ? forbidden(realTarget) : { violated: false, realTarget };
    };

    const checkSinglePathText = (
      rawText: string,
      baseDirsForRelative: readonly string[],
      allowRelativeAgainstCwd: boolean,
      checkTraversalPrefixes = true,
    ): { allowed: boolean; violatedPath?: string; resolvedTargets: string[]; reason?: string } => {
      const { candidates, invalid } = expandPathCandidates(rawText);
      if (invalid) {
        return {
          allowed: false,
          violatedPath: sanitizeSecrets(rawText),
          resolvedTargets: [],
          reason: `安全边界硬拦截：${invalid}`,
        };
      }
      const resolvedTargets: string[] = [];
      const seenAbs = new Set<string>();
      const pushAbs = (absList: string[], p: string) => {
        const key = normCmp(p);
        if (!seenAbs.has(key)) {
          seenAbs.add(key);
          absList.push(p);
        }
      };

      for (const cand of candidates) {
        if (checkTraversalPrefixes) {
          // Check the directory reached before a parent segment as well as the
          // final path. Lexical normalization alone can hide a junction there.
          for (const match of cand.matchAll(/[\\/]\.\.(?=[\\/]|$)/g)) {
            const prefix = cand.slice(0, match.index + 1);
            const check = checkSinglePathText(prefix, baseDirsForRelative, allowRelativeAgainstCwd, false);
            if (!check.allowed) return check;
          }
        }
        const absList: string[] = [];
        if (IS_WIN && /^[\\/](?![\\/])/.test(cand)) {
          // Windows 根相对路径（\BaiJing\core 或 /BaiJing/data/config.json）：
          // 同步结合当前盘符、请求/终端基准盘符以及全部受保护根所在盘符逐一校验，彻底阻断跨盘符绕过！
          pushAbs(absList, resolve(cand));
          for (const baseDir of baseDirsForRelative) {
            const bm = /^([a-zA-Z]):/.exec(baseDir);
            if (bm?.[1]) {
              pushAbs(absList, resolve(`${bm[1]}:${cand}`));
            }
          }
          for (const drive of protectedDrives) {
            pushAbs(absList, resolve(`${drive}:${cand}`));
          }
        } else if (isAbsolute(cand) || /^[a-zA-Z]:[\\/]/.test(cand) || /^(?:\\\\|\/\/)/.test(cand)) {
          pushAbs(absList, resolve(cand));
        } else if (/^[a-zA-Z]:/.test(cand)) {
          // 盘符相对路径如 D:core
          pushAbs(absList, resolve(cand));
          pushAbs(absList, resolve(`${cand[0]}:\\${cand.slice(2)}`));
          for (const base of [...baseDirsForRelative, ...protectedRoots.map((root) => root.raw)]) {
            if (base.slice(0, 2).toLowerCase() === cand.slice(0, 2).toLowerCase()) {
              pushAbs(absList, resolve(base, cand.slice(2)));
            }
          }
        } else if (baseDirsForRelative.length > 0) {
          for (const baseDir of baseDirsForRelative) {
            pushAbs(absList, resolve(baseDir, cand));
          }
        } else if (allowRelativeAgainstCwd) {
          pushAbs(absList, resolve(process.cwd(), cand));
          pushAbs(absList, resolve(resolvedWorkspaceRoot, cand));
        }

        for (const absPath of absList) {
          const res = checkResolvedCandidate(rawText, absPath);
          if (res.violated) {
            return {
              allowed: false,
              violatedPath: sanitizeSecrets(rawText),
              resolvedTargets: [],
              reason: res.reason,
            };
          }
          resolvedTargets.push(res.realTarget);
        }
      }
      return { allowed: true, resolvedTargets };
    };

    // 第一遍：收集所有路径字段和绝对路径，并确定候选项目根目录
    interface CollectedEntry {
      key: string | null;
      value: string;
      isPathKey: boolean;
    }
    const collected: CollectedEntry[] = [];
    const seen = new WeakSet<object>();
    let scannedNodes = 0;

    const walk = (node: unknown, currentKey: string | null, depth: number): boolean => {
      if (++scannedNodes > MAX_SCANNED_NODES || depth > MAX_SCAN_DEPTH || collected.length >= MAX_SCANNED_STRINGS) return false;
      if (typeof node === 'string') {
        if (node.includes('\0')) return false;
        const isPathKey = currentKey !== null && PATH_KEY_RE.test(currentKey);
        collected.push({ key: currentKey, value: node, isPathKey });
        return true;
      }
      if (!node || typeof node !== 'object') return true;
      if (seen.has(node)) return false;
      seen.add(node);

      if (Array.isArray(node)) {
        for (const item of node) {
          if (!walk(item, currentKey, depth + 1)) return false;
        }
        seen.delete(node);
        return true;
      }

      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        // 如果对象键本身就是绝对路径（如 patchMap: { "D:\\BaiJing\\core\\a.ts": "..." }），一并纳入校验
        if (isAbsoluteLikePath(k.trim()) || /^(?:\.{1,2}[\\/]|[a-z]:)/i.test(k) ||
          (currentKey && PATH_KEY_RE.test(currentKey) && /[\\/]/.test(k))) {
          collected.push({ key: null, value: k, isPathKey: true });
        }
        if (!walk(v, k, depth + 1)) return false;
      }
      seen.delete(node);
      return true;
    };

    if (!walk(params, null, 0)) {
      return {
        allowed: false,
        projectRoot: null,
        targetPaths: [],
        reason: '安全边界硬拦截：参数含非法数据或超过路径扫描上限',
      };
    }

    // 优先提取外层绝对项目根目录（用于校验同请求里的相对子路径，并作为目录级审批键）
    let detectedProjectRoot: string | null = null;
    let detectedPriority = PROJECT_ROOT_KEY_PRIORITY.length + 1;
    const explicitDirectories = new Set<string>();

    for (const entry of collected) {
      if (!entry.isPathKey || !entry.key) continue;
      const trimmed = stripOuterQuotes(entry.value);
      if (!isAbsoluteLikePath(trimmed)) continue;
      // 跳过无盘符的 Windows 根相对路径作为 projectRoot（交由第二遍跨盘符校验）
      if (IS_WIN && /^[\\/](?![\\/])/.test(trimmed)) continue;

      let priority = PROJECT_ROOT_KEY_PRIORITY.length;
      for (let i = 0; i < PROJECT_ROOT_KEY_PRIORITY.length; i++) {
        if (PROJECT_ROOT_KEY_PRIORITY[i]!.test(entry.key)) {
          priority = i;
          break;
        }
      }
      if (priority <= 1 || priority < detectedPriority) {
        const { candidates, invalid } = expandPathCandidates(trimmed);
        if (invalid) {
          return {
            allowed: false,
            violatedPath: sanitizeSecrets(entry.value),
            projectRoot: null,
            targetPaths: [],
            reason: `安全边界硬拦截：${invalid}`,
          };
        }
        const firstCand = candidates[0];
        if (firstCand) {
          const abs = resolve(firstCand);
          const rootCheck = checkResolvedCandidate(entry.value, abs);
          if (rootCheck.violated) {
            return { allowed: false, projectRoot: null, targetPaths: [], reason: rootCheck.reason };
          }
          let rootCand = rootCheck.realTarget;
          if (existsSync(rootCand) ? statSync(rootCand).isFile() : FILE_KEY_RE.test(entry.key)) {
            rootCand = dirname(rootCand);
          }
          if (priority <= 1) explicitDirectories.add(rootCand);
          if (priority < detectedPriority) {
            detectedProjectRoot = rootCand;
            detectedPriority = priority;
          }
        }
      }
    }

    // 合并请求显式目录与已追踪资源目录（例如 terminal_write 的终端 cwd）作为相对路径基准
    const relativeBaseDirs = [...explicitDirectories];
    if (detectedProjectRoot && !explicitDirectories.has(detectedProjectRoot)) relativeBaseDirs.push(detectedProjectRoot);
    if (
      analysisOpts?.fallbackBaseDir &&
      (!detectedProjectRoot || normCmp(analysisOpts.fallbackBaseDir) !== normCmp(detectedProjectRoot))
    ) {
      relativeBaseDirs.push(analysisOpts.fallbackBaseDir);
    }

    const allTargetPaths: string[] = [];
    const seenTargetPaths = new Set<string>();
    const recordTargets = (paths: readonly string[]) => {
      for (const p of paths) {
        const key = normCmp(p);
        if (!seenTargetPaths.has(key)) {
          seenTargetPaths.add(key);
          allTargetPaths.push(p);
        }
      }
    };

    // 第二遍：逐条严格校验全部路径字段、整串绝对路径（含空格目录/Junction）与任意字符串内嵌路径
    for (const entry of collected) {
      const trimmed = stripOuterQuotes(entry.value);
      const isWholeAbsolute = Boolean(trimmed) && isAbsoluteLikePath(trimmed);

      if (entry.isPathKey) {
        if (trimmed) {
          if (isWholeAbsolute) {
            const res = checkSinglePathText(trimmed, relativeBaseDirs, false);
            if (!res.allowed) {
              return {
                allowed: false,
                violatedPath: res.violatedPath,
                projectRoot: null,
                targetPaths: [],
                reason: res.reason,
              };
            }
            recordTargets(res.resolvedTargets);
          } else {
            // 相对路径：基于请求/终端基准目录解析（防 ../BaiJing 或 ../projB 穿越）；
            // 若无基准目录则按进程 cwd 与 workspaceRoot 双重解析检查（防 directory: "./core"）。
            const res = checkSinglePathText(trimmed, relativeBaseDirs, relativeBaseDirs.length === 0);
            if (!res.allowed) {
              return {
                allowed: false,
                violatedPath: res.violatedPath,
                projectRoot: null,
                targetPaths: [],
                reason: res.reason,
              };
            }
            recordTargets(res.resolvedTargets);
          }
        }
      } else if (isWholeAbsolute) {
        // 非 path-key 字段（例如 args: ['C:\\dir with space\\junction']）若整串本身就是路径，整串保留空格做 realpath 校验
        const res = checkSinglePathText(trimmed, relativeBaseDirs, false);
        if (!res.allowed) {
          return {
            allowed: false,
            violatedPath: res.violatedPath,
            projectRoot: null,
            targetPaths: [],
            reason: res.reason,
          };
        }
        recordTargets(res.resolvedTargets);
      }

      // 无论键名如何，递归扫描字符串内部所有形如盘符/绝对路径/file://、根相对路径及 .. 穿越的片段
      const { absoluteTokens, spaceExpandedTokens, relativeTraversalTokens, rootRelativeTokens, commandPaths } =
        extractEmbeddedPathStrings(entry.value, entry.key !== null && COMMAND_KEY_RE.test(entry.key));
      const explicitPaths = new Set([...absoluteTokens, ...relativeTraversalTokens, ...commandPaths]);
      for (const token of new Set([...explicitPaths, ...rootRelativeTokens])) {
        const res = checkSinglePathText(token, relativeBaseDirs, relativeBaseDirs.length === 0);
        if (!res.allowed) {
          return {
            allowed: false,
            violatedPath: res.violatedPath,
            projectRoot: null,
            targetPaths: [],
            reason: res.reason,
          };
        }
        // Recognize DOS slash switches such as /s without granting access to any existing directory.
        const possibleSwitch = !explicitPaths.has(token) && /^\/[a-z]$/i.test(token);
        recordTargets(possibleSwitch ? res.resolvedTargets.filter((p) => existsSync(p)) : res.resolvedTargets);
      }
      for (const token of spaceExpandedTokens) {
        const res = checkSinglePathText(token, relativeBaseDirs, false);
        if (!res.allowed) {
          return {
            allowed: false,
            violatedPath: res.violatedPath,
            projectRoot: null,
            targetPaths: [],
            reason: res.reason,
          };
        }
        // 仅当未加引号的空格扩展路径真实存在（例如指向另一项目的 Junction/目录）时纳入 L1 授权域，避免误伤 `git -C <dir> status`
        recordTargets(res.resolvedTargets.filter((p) => existsSync(p)));
      }
    }

    return {
      allowed: true,
      projectRoot: detectedProjectRoot,
      targetPaths: allTargetPaths,
    };
  }

  function validatePathBoundary(params: unknown): PathBoundaryResult {
    const res = analyzePathBoundary(params);
    return {
      allowed: res.allowed,
      ...(res.violatedPath !== undefined ? { violatedPath: res.violatedPath } : {}),
      projectRoot: res.projectRoot ?? null,
      ...(res.reason !== undefined ? { reason: res.reason } : {}),
    };
  }

  // ===== 上游 WS 单连接管理与多路复用 =====
  function resolveUpstreamWaiters(): void {
    for (const fn of upstreamOpenWaiters.splice(0)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  function safeClientSend(ws: CodegWsSocket, payload: unknown): void {
    try {
      const text = typeof payload === 'string' ? sanitizeSecrets(payload) : sanitizeSecrets(JSON.stringify(payload));
      ws.send(text);
    } catch {
      // 客户端连接已断开时静默忽略
    }
  }

  function sendToUpstream(frame: Record<string, unknown>): void {
    const serialized = JSON.stringify(frame);
    if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
      try {
        upstreamWs.send(serialized);
        return;
      } catch {
        // 写入失败时入队等待重连重放
      }
    }
    if (pendingUpstreamFrames.length < 256) {
      pendingUpstreamFrames.push(serialized);
    } else {
      opts.onDiagnostic?.('warn', 'Codeg 事件流发送队列已满，控制帧未能发送');
    }
    if (state === 'ready' && !isStopping) {
      ensureUpstreamWsConnected();
    }
  }

  function flushUpstreamPending(): void {
    if (!upstreamWs || upstreamWs.readyState !== WebSocket.OPEN) return;
    while (pendingUpstreamFrames.length > 0) {
      const next = pendingUpstreamFrames.shift()!;
      try {
        upstreamWs.send(next);
      } catch {
        pendingUpstreamFrames.unshift(next);
        break;
      }
    }
  }

  function attachUnattachedSubscriptions(): void {
    if (!upstreamWs || upstreamWs.readyState !== WebSocket.OPEN) return;
    for (const owner of subscriptionOwners.values()) {
      if (owner.info.attachedOnCurrentConn) continue;
      try {
        upstreamWs.send(
          JSON.stringify({
            action: 'attach',
            subscription_id: owner.info.upstreamSubId,
            connection_id: owner.info.connectionId,
            since_seq: owner.info.sinceSeq,
          }),
        );
        owner.info.attachedOnCurrentConn = true;
      } catch {
        // 留待下次重连补发
      }
    }
  }

  function routeUpstreamFrame(rawData: string): void {
    const safeRaw = sanitizeSecrets(rawData);
    let parsed: unknown;
    try {
      parsed = JSON.parse(safeRaw);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;

    // 轨道 1：全局频道帧 { channel, payload }
    if (typeof parsed.channel === 'string') {
      const channel = parsed.channel;
      if (channel === '__ready__') {
        upstreamReady = true;
        resolveUpstreamWaiters();
        attachUnattachedSubscriptions();
        flushUpstreamPending();
        emitBridgeEvent('codeg:ws_ready', null);
        return;
      }

      if (channel.startsWith('terminal://exit/')) {
        const exitedId = channel.slice('terminal://exit/'.length);
        if (exitedId && activeTerminalsSet.delete(exitedId)) {
          terminalProjectRoots.delete(exitedId);
          emitStatusChange();
        }
      }

      // 按客户端订阅表精准投递，绝不全局洪泛
      for (const client of clients.values()) {
        let matched = false;
        for (const sub of client.channels) {
          if (channelMatchesSubscription(sub, channel)) {
            matched = true;
            break;
          }
        }
        if (matched) {
          safeClientSend(client.ws, safeRaw);
        }
      }
      return;
    }

    // 轨道 2：WebEventStream (ws_attach) 帧 { type, subscription_id, ... }
    if (typeof parsed.type === 'string') {
      if (parsed.type === 'pong') return;
      const upSubId = typeof parsed.subscription_id === 'string' ? parsed.subscription_id : null;
      if (!upSubId) return;

      const owner = subscriptionOwners.get(upSubId);
      if (!owner) return;

      // 记录最新 seq 供断线重连后无损续传
      const seqCand =
        typeof parsed.seq === 'number'
          ? parsed.seq
          : isPlainRecord(parsed.event) && typeof parsed.event.seq === 'number'
            ? parsed.event.seq
            : null;
      if (seqCand !== null && seqCand > owner.info.sinceSeq) {
        owner.info.sinceSeq = seqCand;
      }

      const outgoing =
        owner.info.clientSubId === upSubId
          ? safeRaw
          : JSON.stringify({ ...parsed, subscription_id: owner.info.clientSubId });
      safeClientSend(owner.client.ws, outgoing);

      if (parsed.type === 'detached') {
        subscriptionOwners.delete(upSubId);
        owner.client.subscriptions.delete(owner.info.clientSubId);
      }
    }
  }

  function scheduleUpstreamReconnect(): void {
    if (isStopping || state !== 'ready' || !activeBaseUrl) return;
    if (upstreamReconnectTimer) return;
    const delayMs = Math.min(5_000, 250 * Math.pow(2, upstreamReconnectAttempt));
    upstreamReconnectAttempt = Math.min(upstreamReconnectAttempt + 1, 6);
    upstreamReconnectTimer = setTimeout(() => {
      upstreamReconnectTimer = null;
      if (!isStopping && state === 'ready' && activeBaseUrl) {
        ensureUpstreamWsConnected();
      }
    }, delayMs);
  }

  function ensureUpstreamWsConnected(): Promise<void> {
    if (!activeBaseUrl || isStopping) return Promise.resolve();
    if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (upstreamWs && upstreamWs.readyState === WebSocket.CONNECTING) {
      return new Promise<void>((res) => {
        const timer = setTimeout(res, WS_CONNECT_WAIT_MS);
        upstreamOpenWaiters.push(() => {
          clearTimeout(timer);
          res();
        });
      });
    }

    const baseWsUrl = activeBaseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const protocols = activeToken
      ? ['codeg-events', `codeg-token.${toBase64UrlNoPad(activeToken)}`]
      : ['codeg-events'];

    let ws: WebSocket;
    try {
      ws = new WebSocket(`${baseWsUrl}/ws/events`, protocols);
    } catch {
      opts.onDiagnostic?.('warn', 'Codeg 事件流连接创建失败');
      scheduleUpstreamReconnect();
      return Promise.resolve();
    }
    upstreamWs = ws;
    upstreamReady = false;

    const openPromise = new Promise<void>((res) => {
      const timer = setTimeout(res, WS_CONNECT_WAIT_MS);
      upstreamOpenWaiters.push(() => {
        clearTimeout(timer);
        res();
      });
    });

    ws.addEventListener('open', () => {
      if (upstreamWs !== ws) return;
      upstreamReconnectAttempt = 0;
      flushUpstreamPending();
      attachUnattachedSubscriptions();
      if (!upstreamReady) {
        // 即使模拟上游未发送 __ready__ 首帧，open 后也及时放行等待方
        resolveUpstreamWaiters();
      }
    });

    ws.addEventListener('message', (event) => {
      if (upstreamWs !== ws) return;
      const raw =
        typeof event.data === 'string'
          ? event.data
          : event.data instanceof ArrayBuffer
            ? new TextDecoder().decode(new Uint8Array(event.data))
            : ArrayBuffer.isView(event.data)
              ? new TextDecoder().decode(new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength))
              : String(event.data);
      routeUpstreamFrame(raw);
    });

    ws.addEventListener('error', () => {
      if (upstreamWs !== ws) return;
      resolveUpstreamWaiters();
    });

    ws.addEventListener('close', () => {
      if (upstreamWs !== ws) return;
      upstreamWs = null;
      upstreamReady = false;
      for (const owner of subscriptionOwners.values()) {
        owner.info.attachedOnCurrentConn = false;
      }
      resolveUpstreamWaiters();
      scheduleUpstreamReconnect();
    });

    return openPromise;
  }

  function disconnectUpstreamWs(): void {
    if (upstreamReconnectTimer) {
      clearTimeout(upstreamReconnectTimer);
      upstreamReconnectTimer = null;
    }
    upstreamReconnectAttempt = 0;
    upstreamReady = false;
    pendingUpstreamFrames.length = 0;
    for (const owner of subscriptionOwners.values()) {
      owner.info.attachedOnCurrentConn = false;
    }
    resolveUpstreamWaiters();
    const ws = upstreamWs;
    upstreamWs = null;
    if (ws) {
      try {
        ws.close(1000, 'bridge-stop');
      } catch {
        // ignore
      }
    }
  }

  function getOrRegisterClient(ws: CodegWsSocket): ClientWsState {
    let client = clients.get(ws);
    if (!client) {
      client = {
        id: nextClientId++,
        ws,
        channels: new Set<string>(),
        subscriptions: new Map<string, ClientSubscriptionInfo>(),
      };
      clients.set(ws, client);
    }
    return client;
  }

  function handleWsOpen(ws: CodegWsSocket): void {
    getOrRegisterClient(ws);
    safeClientSend(ws, { type: 'ready', status: getStatus() });
    if (state === 'ready' && !isStopping) {
      void ensureUpstreamWsConnected();
    }
  }

  function handleWsMessage(ws: CodegWsSocket, raw: string | Uint8Array): void {
    const client = getOrRegisterClient(ws);
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      safeClientSend(ws, { type: 'error', error: '控制帧必须为合法 JSON 对象' });
      return;
    }
    if (!isPlainRecord(msg) || typeof msg.action !== 'string') {
      safeClientSend(ws, { type: 'error', error: '控制帧缺少有效的 action 字段' });
      return;
    }

    const action = msg.action.trim();
    if (action === 'ping') {
      safeClientSend(ws, { type: 'pong' });
      return;
    }

    if (action === 'subscribe') {
      const list = Array.isArray(msg.channels) ? msg.channels : [];
      for (const ch of list) {
        if (typeof ch === 'string' && ch.trim()) {
          client.channels.add(ch.trim());
        }
      }
      if (state === 'ready' && !isStopping) {
        void ensureUpstreamWsConnected();
      }
      safeClientSend(ws, { type: 'subscribed', channels: [...client.channels] });
      return;
    }

    if (action === 'unsubscribe') {
      const list = Array.isArray(msg.channels) ? msg.channels : [];
      for (const ch of list) {
        if (typeof ch === 'string' && ch.trim()) {
          client.channels.delete(ch.trim());
        }
      }
      safeClientSend(ws, { type: 'unsubscribed', channels: [...client.channels] });
      return;
    }

    if (action === 'ws_attach' || action === 'attach') {
      const clientSubId = typeof msg.subscription_id === 'string' ? msg.subscription_id.trim() : '';
      const connectionId = typeof msg.connection_id === 'string' ? msg.connection_id.trim() : '';
      const sinceSeq = typeof msg.since_seq === 'number' && Number.isFinite(msg.since_seq) ? msg.since_seq : 0;
      if (!clientSubId || !connectionId) {
        safeClientSend(ws, { type: 'error', error: 'ws_attach 缺少 subscription_id 或 connection_id' });
        return;
      }

      // 若该客户端重复 attach 同一 subscription_id，先清理旧映射
      const prev = client.subscriptions.get(clientSubId);
      if (prev) {
        subscriptionOwners.delete(prev.upstreamSubId);
      }

      // 无冲突时保持原始 subscription_id 透传；若跨客户端冲突则内部隔离命名并在回传时还原
      const conflict = subscriptionOwners.has(clientSubId);
      const upstreamSubId = conflict ? `c${client.id}::${clientSubId}` : clientSubId;
      const info: ClientSubscriptionInfo = {
        upstreamSubId,
        clientSubId,
        connectionId,
        sinceSeq,
        attachedOnCurrentConn: false,
      };
      client.subscriptions.set(clientSubId, info);
      subscriptionOwners.set(upstreamSubId, { client, info });

      if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
        try {
          upstreamWs.send(
            JSON.stringify({
              action: 'attach',
              subscription_id: upstreamSubId,
              connection_id: connectionId,
              since_seq: sinceSeq,
            }),
          );
          info.attachedOnCurrentConn = true;
        } catch {
          // 留待重连补发
        }
      } else if (state === 'ready' && !isStopping) {
        void ensureUpstreamWsConnected();
      }
      return;
    }

    if (action === 'ws_detach' || action === 'detach') {
      const clientSubId = typeof msg.subscription_id === 'string' ? msg.subscription_id.trim() : '';
      if (!clientSubId) return;
      const info = client.subscriptions.get(clientSubId);
      if (!info) return;
      client.subscriptions.delete(clientSubId);
      subscriptionOwners.delete(info.upstreamSubId);
      sendToUpstream({
        action: 'detach',
        subscription_id: info.upstreamSubId,
      });
      return;
    }

    safeClientSend(ws, { type: 'error', error: `不支持的控制帧 action: ${sanitizeSecrets(action)}` });
  }

  function handleWsClose(ws: CodegWsSocket): void {
    const client = clients.get(ws);
    if (!client) return;
    clients.delete(ws);
    for (const info of client.subscriptions.values()) {
      subscriptionOwners.delete(info.upstreamSubId);
      if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
        try {
          upstreamWs.send(JSON.stringify({ action: 'detach', subscription_id: info.upstreamSubId }));
        } catch {
          // ignore
        }
      }
    }
    client.subscriptions.clear();
    client.channels.clear();
  }

  // ===== 上游 HTTP 辅助调用 =====
  async function rawUpstreamRpc(
    baseUrl: string,
    token: string | null,
    cmd: string,
    params?: Record<string, unknown>,
    timeoutMs = RPC_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; status: number; data?: unknown; error?: string; connectionLost?: boolean }> {
    const headers: Record<string, string> = {
      'X-Requested-With': 'XMLHttpRequest',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const hasBody = params !== undefined && Object.keys(params).length > 0;
    if (hasBody) {
      headers['Content-Type'] = 'application/json';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl}/api/${cmd}`, {
        method: 'POST',
        headers,
        body: hasBody ? JSON.stringify(params) : undefined,
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        redirect: 'error',
      });
      const text = await res.text();
      let parsed: unknown = undefined;
      if (text.trim()) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = sanitizeSecrets(text);
        }
      }
      if (!res.ok) {
        const errMsg =
          isPlainRecord(parsed) && typeof parsed.error === 'string'
            ? parsed.error
            : isPlainRecord(parsed) && typeof parsed.message === 'string'
              ? parsed.message
              : typeof parsed === 'string' && parsed
                ? parsed
                : `Codeg RPC ${cmd} 失败（HTTP ${res.status}）`;
        return {
          ok: false,
          status: res.status,
          error: sanitizeSecrets(errMsg),
          ...(parsed !== undefined ? { data: sanitizeDeepValue(parsed) } : {}),
        };
      }
      return {
        ok: true,
        status: res.status,
        data: sanitizeDeepValue(parsed),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 502,
        error: sanitizeSecrets(`Codeg 上游调用失败：${msg}`),
        ...(!controller.signal.aborted && !signal?.aborted ? { connectionLost: true } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function probeAttachServer(
    attachUrl: string,
    attachToken: string | null,
    signal: AbortSignal,
  ): Promise<{ ok: true; version: string | null; port: number | null } | { ok: false; error: string }> {
    const res = await rawUpstreamRpc(attachUrl, attachToken, 'health', undefined, ATTACH_PROBE_TIMEOUT_MS, signal);
    if (!res.ok) {
      return { ok: false, error: res.error ?? `无法连接附着地址（HTTP ${res.status}）` };
    }
    if (!isPlainRecord(res.data) || (res.data.status !== 'ok' && res.data.ok !== true && typeof res.data.version !== 'string')) {
      return { ok: false, error: '附着地址未返回有效的 Codeg 健康状态' };
    }
    const ver =
      isPlainRecord(res.data) && typeof res.data.version === 'string'
        ? res.data.version
        : null;
    let parsedPort: number | null = null;
    try {
      const u = new URL(attachUrl);
      parsedPort = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    } catch {
      parsedPort = null;
    }
    return { ok: true, version: ver, port: parsedPort };
  }

  async function spawnManagedEngine(
    dataDir: string,
    signal: AbortSignal,
  ): Promise<
    | {
        ok: true;
        proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
        baseUrl: string;
        token: string;
        port: number;
        version: string | null;
      }
    | { ok: false; error: string }
  > {
    const binPath = resolveEngineBinPath();
    if (!existsSync(binPath)) {
      return { ok: false, error: `未找到内置 Codeg 引擎文件：${binPath}` };
    }

    mkdirSync(dataDir, { recursive: true });
    const generatedToken = randomBytes(32).toString('hex');
    rememberSecret(generatedToken);

    // 清理继承的 CODEG_* 环境变量，仅注入受控配置
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.toUpperCase().startsWith('CODEG_')) {
        env[k] = v;
      }
    }
    env.CODEG_HOST = '127.0.0.1';
    env.CODEG_PORT = '0';
    env.CODEG_DATA_DIR = dataDir;
    env.CODEG_HOME = dataDir;
    env.CODEG_SUPERVISED = '1';
    env.CODEG_EXIT_ON_STDIN_EOF = '1';
    env.CODEG_REQUIRE_EXCLUSIVE_DATA_DIR = '1';
    env.CODEG_TOKEN = generatedToken;

    const proc = Bun.spawn([binPath], {
      cwd: dataDir,
      env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    });

    let detectedUrl: string | null = null;
    let detectedPort: number | null = null;
    const sanitizedLogs: string[] = [];

    let resolveUrl!: () => void;
    const urlPromise = new Promise<void>((res) => {
      resolveUrl = res;
    });

    const pump = async (stream: ReadableStream<Uint8Array>, tag: 'stdout' | 'stderr') => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const urlMatch = line.match(/http:\/\/127\.0\.0\.1:(\d+)/);
            if (!detectedUrl && urlMatch?.[0] && urlMatch[1] && Number(urlMatch[1]) > 0 && Number(urlMatch[1]) <= 65535) {
              detectedUrl = urlMatch[0];
              detectedPort = Number(urlMatch[1]);
              resolveUrl();
            }
            if (sanitizedLogs.length < 40) {
              sanitizedLogs.push(`[${tag}] ${sanitizeSecrets(line)}`);
            }
          }
        }
      } catch {
        if (!signal.aborted) opts.onDiagnostic?.('warn', `无法读取 Codeg ${tag} 输出`);
      }
    };

    void pump(proc.stdout, 'stdout');
    void pump(proc.stderr, 'stderr');

    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('Codeg 引擎启动已取消'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      await withTimeout(
        Promise.race([
          urlPromise,
          aborted,
          proc.exited.then((code) => {
            throw new Error(
              `codeg-server 提前退出（exitCode=${code}）${sanitizedLogs.length ? `：${sanitizedLogs.slice(-4).join(' | ')}` : ''}`,
            );
          }),
        ]),
        STARTUP_TIMEOUT_MS,
        `Codeg 引擎启动超时（${STARTUP_TIMEOUT_MS}ms）`,
      );
      signal.throwIfAborted();
      if (!detectedUrl || !detectedPort) throw new Error('未能从 Codeg 启动日志中解析监听端口');
      const health = await rawUpstreamRpc(detectedUrl, generatedToken, 'health', undefined, 5_000, signal);
      signal.throwIfAborted();
      if (!health.ok || proc.exitCode !== null) throw new Error(health.error ?? 'Codeg 引擎健康检查失败');
      const ver = isPlainRecord(health.data) && typeof health.data.version === 'string' ? health.data.version : null;
      return {
        ok: true,
        proc,
        baseUrl: detectedUrl,
        token: generatedToken,
        port: detectedPort,
        version: ver,
      };
    } catch (err) {
      try {
        await terminateSubprocess(proc);
      } catch (stopError) {
        activeProc = proc;
        throw stopError;
      }
      return { ok: false, error: sanitizeSecrets(err instanceof Error ? err.message : String(err)) };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function terminateSubprocess(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<void> {
    try {
      proc.stdin.end();
    } catch {
      if (proc.exitCode === null) opts.onDiagnostic?.('warn', '无法关闭 Codeg 进程的标准输入，等待强制回收');
    }
    const graceful = await withTimeout(
      proc.exited.then(() => true),
      STOP_GRACE_MS,
      'stop-timeout',
    ).catch(() => false);
    if (!graceful) {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      await withTimeout(proc.exited, 1_500, '无法确认 Codeg 进程已退出');
    }
  }

  function resetRuntimeFields(nextState: 'stopped' | 'error', errText: string | null): void {
    activeSource = 'none';
    state = nextState;
    version = null;
    port = null;
    pid = null;
    activeBaseUrl = null;
    activeToken = null;
    lastError = errText ? sanitizeSecrets(errText) : null;
    activeTerminalsSet.clear();
    terminalProjectRoots.clear();
    activeAcpConnections.clear();
    connectionProjectRoots.clear();
    computerEverInvoked = false;
  }

  // ===== 公开生命周期 API =====
  async function ensureStarted(): Promise<CodegBridgeStatus> {
    if (emergencyInFlight) {
      await emergencyInFlight;
      return getStatus();
    }
    if (stoppingPromise) {
      await stoppingPromise;
      return getStatus();
    }
    const cfg = readCodegConfigSafe();
    if (cfg.readFailed || cfg.mode === 'off') {
      if (state !== 'stopped') await stop();
      return getStatus();
    }
    if (state === 'ready' && activeBaseUrl) {
      // 若托管进程已意外退出，清理后重新拉起
      if (activeSource === 'managed' && activeProc && activeProc.exitCode !== null) {
        activeProc = null;
        disconnectUpstreamWs();
        resetRuntimeFields('stopped', null);
      } else {
        return getStatus();
      }
    }

    // 并发单飞去重（idempotent）
    if (startingPromise) {
      return startingPromise;
    }
    if (activeProc && activeProc.exitCode === null) return getStatus();

    const myEpoch = lifecycleEpoch;
    const controller = new AbortController();
    runtimeAbort = controller;
    const { signal } = controller;

    const starting = Promise.resolve().then(async () => {
      if (signal.aborted) return getStatus();
      state = 'starting';
      lastError = null;
      emitStatusChange();

      try {
        // 1. 若配置为 attach 或 auto 且提供 attachUrl，优先探测附着复用
        if (cfg.mode === 'attach' || (cfg.mode === 'auto' && cfg.attachUrl)) {
          if (cfg.attachUrl) {
            const probed = await probeAttachServer(cfg.attachUrl, cfg.attachToken, signal);
            if (myEpoch !== lifecycleEpoch || isStopping) {
              return getStatus();
            }
            if (probed.ok) {
              activeSource = 'attach';
              activeBaseUrl = cfg.attachUrl;
              activeToken = cfg.attachToken;
              version = probed.version;
              port = probed.port;
              pid = null;
              state = 'ready';
              lastError = null;
              emitStatusChange();
              await ensureUpstreamWsConnected();
              return getStatus();
            }
            if (cfg.mode === 'attach') {
              resetRuntimeFields('error', `附着外部 Codeg 失败：${probed.error}`);
              emitStatusChange();
              return getStatus();
            }
            opts.onDiagnostic?.('warn', `Codeg 附着探测失败，转为托管启动：${sanitizeSecrets(probed.error)}`);
          } else if (cfg.mode === 'attach') {
            resetRuntimeFields('error', '当前为 attach 模式，但未配置有效的 codegAttachUrl');
            emitStatusChange();
            return getStatus();
          }
        }

        // 2. 托管拉起内置无头 codeg-server.exe（无黑窗 + stdin EOF 防孤儿）
        const spawned = await spawnManagedEngine(cfg.dataDir, signal);
        if (myEpoch !== lifecycleEpoch || isStopping) {
          if (spawned.ok) {
            await terminateSubprocess(spawned.proc);
          }
          return getStatus();
        }
        if (!spawned.ok) {
          resetRuntimeFields('error', spawned.error);
          emitStatusChange();
          return getStatus();
        }

        activeProc = spawned.proc;
        activeSource = 'managed';
        activeBaseUrl = spawned.baseUrl;
        activeToken = spawned.token;
        port = spawned.port;
        pid = spawned.proc.pid;
        version = spawned.version;
        state = 'ready';
        lastError = null;

        // 监听托管进程意外退出
        const watchedProc = spawned.proc;
        void watchedProc.exited.then((code) => {
          if (activeProc !== watchedProc || myEpoch !== lifecycleEpoch || isStopping) return;
          activeProc = null;
          lifecycleEpoch += 1;
          controller.abort();
          revokeApprovals();
          disconnectUpstreamWs();
          resetRuntimeFields(code === 0 ? 'stopped' : 'error', code === 0 ? null : `Codeg 引擎意外退出（code=${code}）`);
          emitStatusChange();
        });

        emitStatusChange();
        await ensureUpstreamWsConnected();
        return getStatus();
      } catch (err) {
        if (myEpoch === lifecycleEpoch && !isStopping) {
          resetRuntimeFields('error', err instanceof Error ? err.message : String(err));
          if (activeProc?.exitCode === null) {
            activeSource = 'managed';
            pid = activeProc.pid;
          }
          emitStatusChange();
        }
        return getStatus();
      }
    }).finally(() => {
      if (startingPromise === starting) startingPromise = null;
    });
    startingPromise = starting;
    return starting;
  }

  function stop(): Promise<void> {
    if (stoppingPromise) return stoppingPromise;
    isStopping = true;
    lifecycleEpoch++;
    runtimeAbort?.abort();
    const stopping = Promise.resolve().then(async () => {
      disconnectUpstreamWs();
      revokeApprovals();
      await startingPromise;
      const proc = activeProc;
      try {
        if (proc) await terminateSubprocess(proc);
        activeProc = null;
        runtimeAbort = null;
        resetRuntimeFields('stopped', null);
      } catch (err) {
        resetRuntimeFields('error', err instanceof Error ? err.message : String(err));
        if (proc?.exitCode === null) {
          activeSource = 'managed';
          pid = proc.pid;
        }
        throw err;
      } finally {
        isStopping = false;
        emitStatusChange();
      }
    }).finally(() => {
      if (stoppingPromise === stopping) stoppingPromise = null;
    });
    stoppingPromise = stopping;
    return stopping;
  }

  // ===== 审批状态机 =====
  function sessionDirGrantKey(sessionId: string, projectRoot: string): string {
    return `${sessionId}\0${normCmp(projectRoot)}`;
  }

  function hasValidSessionDirGrant(sessionId: string, projectRoot: string): boolean {
    const now = Date.now();
    // 1. 精确目录命中
    const exactKey = sessionDirGrantKey(sessionId, projectRoot);
    const exact = sessionDirGrants.get(exactKey);
    if (exact) {
      if (now <= exact.expiresAtMs) return true;
      sessionDirGrants.delete(exactKey);
    }
    // 2. 子目录继承命中（例如授权了 projA 后，操作 projA/src 也属于同一项目根目录）
    for (const [k, grant] of sessionDirGrants.entries()) {
      if (now > grant.expiresAtMs) {
        sessionDirGrants.delete(k);
        continue;
      }
      if (grant.sessionId === sessionId && isInsideDir(projectRoot, grant.projectRoot)) {
        return true;
      }
    }
    return false;
  }

  function pruneTicketsIfNeeded(): void {
    if (tickets.size < MAX_TICKETS) return;
    for (const [id, rec] of tickets.entries()) {
      if (rec.status !== 'pending') {
        tickets.delete(id);
        if (tickets.size < MAX_TICKETS) break;
      }
    }
  }

  function createPendingTicket(
    sessionId: string,
    cmd: string,
    riskLevel: 'L1' | 'L2_STRICT',
    projectRoot: string | null,
    params: Record<string, unknown>,
    paramsHash: string,
  ): CodegApprovalTicket | null {
    expireStaleApprovals();
    pruneTicketsIfNeeded();
    if (tickets.size >= MAX_TICKETS) return null;
    const now = Date.now();
    const record: InternalApprovalRecord = {
      id: `cg_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      sessionId,
      cmd,
      riskLevel,
      projectRoot,
      summary: sanitizeSecrets(buildApprovalSummary(cmd, riskLevel, projectRoot, params)),
      paramsPreview: buildParamsPreview(params),
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      paramsHash,
      consumed: false,
      expiresAtMs: now + TICKET_TTL_MS,
    };
    tickets.set(record.id, record);
    const pub = toPublicTicket(record);
    try {
      opts.onApprovalRequired?.(pub);
    } catch {
      opts.onDiagnostic?.('warn', 'Codeg 审批通知发送失败');
    }
    emitStatusChange();
    return pub;
  }

  function listApprovals(sessionId?: string): CodegApprovalTicket[] {
    expireStaleApprovals();
    const out: CodegApprovalTicket[] = [];
    for (const rec of tickets.values()) {
      if (sessionId && rec.sessionId !== sessionId) continue;
      out.push(toPublicTicket(rec));
    }
    return out;
  }

  function resolveApproval(
    ticketId: string,
    decision: CodegApprovalDecision,
  ): { ok: boolean; ticket?: CodegApprovalTicket; error?: string } {
    expireStaleApprovals();
    const record = tickets.get(ticketId);
    if (!record) {
      return { ok: false, error: '审批票据不存在' };
    }
    if (record.status !== 'pending') {
      return {
        ok: false,
        ticket: toPublicTicket(record),
        error: `审批票据已处于 ${record.status} 状态，不可重复审批`,
      };
    }
    if (decision !== 'allow_once' && decision !== 'allow_session_dir' && decision !== 'deny') {
      return { ok: false, error: `无效的审批决策：${String(decision)}` };
    }

    if (decision === 'allow_session_dir') {
      if (record.riskLevel === 'L2_STRICT') {
        return {
          ok: false,
          ticket: toPublicTicket(record),
          error: 'L2 高危操作永不免审批，仅支持 allow_once 或 deny',
        };
      }
      if (!record.projectRoot) {
        return {
          ok: false,
          ticket: toPublicTicket(record),
          error: '该操作未绑定外部项目目录，无法授予目录级免审批，请使用 allow_once',
        };
      }
      const now = Date.now();
      record.status = 'approved_session';
      record.resolvedAt = new Date(now).toISOString();
      const key = sessionDirGrantKey(record.sessionId, record.projectRoot);
      sessionDirGrants.set(key, {
        sessionId: record.sessionId,
        projectRoot: record.projectRoot,
        normalizedRoot: normCmp(record.projectRoot),
        grantedAtMs: now,
        expiresAtMs: now + SESSION_DIR_GRANT_TTL_MS,
      });
    } else if (decision === 'allow_once') {
      record.status = 'approved_once';
      record.resolvedAt = new Date().toISOString();
    } else {
      record.status = 'denied';
      record.resolvedAt = new Date().toISOString();
    }

    const pub = toPublicTicket(record);
    emitStatusChange();
    emitBridgeEvent('codeg:approval_resolved', pub);
    return { ok: true, ticket: pub };
  }

  function lookupResourceProjectRoot(params: Record<string, unknown>): string | null {
    const tid = extractParamString(params, ['terminalId', 'terminal_id']);
    if (tid && terminalProjectRoots.has(tid)) {
      return terminalProjectRoots.get(tid) ?? null;
    }
    const cid = extractParamString(params, ['connectionId', 'connection_id']);
    if (cid && connectionProjectRoots.has(cid)) {
      return connectionProjectRoots.get(cid) ?? null;
    }
    return null;
  }

  function areAllTargetsGranted(
    sessionId: string,
    targetPaths: readonly string[],
    fallbackProjectRoot: string | null,
  ): boolean {
    if (targetPaths.length > 0) {
      return targetPaths.every((p) => hasValidSessionDirGrant(sessionId, p));
    }
    return Boolean(fallbackProjectRoot && hasValidSessionDirGrant(sessionId, fallbackProjectRoot));
  }

  function resolveApprovalProjectRoot(
    sessionId: string,
    targetPaths: readonly string[],
    fallbackProjectRoot: string | null,
  ): string | null {
    if (targetPaths.length === 0) return fallbackProjectRoot;
    const unauthorizedDirs = new Set<string>();
    const toDir = (p: string): string => {
      try {
        if (existsSync(p) && statSync(p).isFile()) return dirname(p);
      } catch {
        // ignore
      }
      return p;
    };
    const allDirs = new Set<string>();
    for (const p of targetPaths) {
      const dir = toDir(p);
      allDirs.add(dir);
      if (!hasValidSessionDirGrant(sessionId, p)) {
        unauthorizedDirs.add(dir);
      }
    }
    // 若全部目标都落入同一项目目录（例如 workingDir + workingDir/src），返回该外层项目目录；
    // 若跨多个外部项目目录且含未授权目标，禁止笼统归并到已授权的 extA，优先定位唯一未授权目录或返回 null（强制仅 allow_once）。
    if (fallbackProjectRoot && targetPaths.every((p) => isInsideDir(p, fallbackProjectRoot))) {
      return fallbackProjectRoot;
    }
    if (unauthorizedDirs.size === 1) {
      const [only] = unauthorizedDirs;
      return only ?? null;
    }
    return null;
  }

  function verifyTicketForInvocation(
    ticketId: string,
    sessionId: string,
    cmd: string,
    riskLevel: 'L1' | 'L2_STRICT',
    targetPaths: readonly string[],
    fallbackProjectRoot: string | null,
    paramsHash: string,
    consume = false,
  ):
    | { ok: true }
    | { ok: false; status: number; code: string; error: string; approvalRequired?: CodegApprovalTicket } {
    expireStaleApprovals();
    const record = tickets.get(ticketId);
    if (!record) {
      return { ok: false, status: 403, code: 'APPROVAL_TICKET_INVALID', error: '审批票据不存在或已失效' };
    }
    if (record.sessionId !== sessionId) {
      return { ok: false, status: 403, code: 'APPROVAL_TICKET_INVALID', error: '审批票据不属于当前会话' };
    }
    if (record.status === 'pending') {
      return {
        ok: false,
        status: 409,
        code: 'APPROVAL_REQUIRED',
        error: '该操作仍在等待用户审批',
        approvalRequired: toPublicTicket(record),
      };
    }
    if (record.status === 'denied') {
      return { ok: false, status: 403, code: 'APPROVAL_DENIED', error: '该审批票据已被用户拒绝' };
    }
    if (record.status === 'expired') {
      return { ok: false, status: 403, code: 'APPROVAL_TICKET_EXPIRED', error: '审批票据已过期，请重新发起审批' };
    }

    if (riskLevel === 'L2_STRICT') {
      // L2_STRICT 仅接受针对本次精确 cmd + paramsHash 的一次性 allow_once 票据
      if (record.status !== 'approved_once') {
        return {
          ok: false,
          status: 403,
          code: 'APPROVAL_TICKET_INVALID',
          error: '高危操作仅接受单次批准票据（allow_once）',
        };
      }
      if (record.consumed) {
        return { ok: false, status: 403, code: 'APPROVAL_TICKET_CONSUMED', error: '审批票据已一次性消费，禁止重放' };
      }
      if (record.cmd !== cmd || record.paramsHash !== paramsHash) {
        return {
          ok: false,
          status: 403,
          code: 'APPROVAL_TICKET_MISMATCH',
          error: '审批票据与当前命令或参数不匹配，拒绝张冠李戴',
        };
      }
      if (consume) record.consumed = true;
      return { ok: true };
    }

    // L1 审批校验
    if (record.status === 'approved_once') {
      if (record.consumed) {
        return { ok: false, status: 403, code: 'APPROVAL_TICKET_CONSUMED', error: '审批票据已一次性消费，禁止重放' };
      }
      if (record.cmd !== cmd || record.paramsHash !== paramsHash) {
        return {
          ok: false,
          status: 403,
          code: 'APPROVAL_TICKET_MISMATCH',
          error: '审批票据与当前命令或参数不匹配，拒绝张冠李戴',
        };
      }
      if (consume) record.consumed = true;
      return { ok: true };
    }

    if (record.status === 'approved_session') {
      if (!record.projectRoot) {
        return {
          ok: false,
          status: 403,
          code: 'APPROVAL_TICKET_MISMATCH',
          error: '目录级审批票据未绑定项目目录',
        };
      }
      const pathsToCheck = targetPaths.length > 0 ? targetPaths : fallbackProjectRoot ? [fallbackProjectRoot] : [];
      if (pathsToCheck.length === 0 || !pathsToCheck.every((p) => isInsideDir(p, record.projectRoot!))) {
        return {
          ok: false,
          status: 403,
          code: 'APPROVAL_TICKET_MISMATCH',
          error: '目录级审批票据仅适用于已授权项目目录，存在越界外部目标路径',
        };
      }
      if (!areAllTargetsGranted(sessionId, targetPaths, fallbackProjectRoot)) {
        return {
          ok: false,
          status: 403,
          code: 'APPROVAL_TICKET_EXPIRED',
          error: '目录级审批授权已过期或已撤销',
        };
      }
      return { ok: true };
    }

    return { ok: false, status: 403, code: 'APPROVAL_TICKET_INVALID', error: '审批票据状态无效' };
  }

  // ===== RPC 代理主入口 =====
  async function invokeRpc(
    cmd: string,
    params: Record<string, unknown>,
    ctx?: { sessionId?: string; approvalTicketId?: string },
  ): Promise<CodegRpcResult> {
    const cleanCmd = typeof cmd === 'string' ? cmd.trim().toLowerCase() : '';
    if (!SAFE_CMD_RE.test(cleanCmd)) {
      return { ok: false, status: 400, code: 'INVALID_CMD', error: '非法的 Codeg RPC 命令名' };
    }
    if (!isPlainRecord(params)) {
      return { ok: false, status: 400, code: 'INVALID_PARAMS', error: 'Codeg RPC 参数必须是 JSON 对象' };
    }
    const safeParams = params;
    const isTerminalWrite = cleanCmd === 'terminal_write';
    const isAcpPrompt = cleanCmd === 'acp_prompt';
    const resourceDir = cleanCmd === 'terminal_spawn' || cleanCmd === 'acp_connect'
      ? extractParamString(safeParams, ['workingDir', 'working_dir', 'workingDirectory', 'cwd'])
      : null;
    const trackedRoot = () => {
      if (isTerminalWrite) return terminalProjectRoots.get(extractParamString(safeParams, ['terminalId', 'terminal_id']) ?? '');
      if (isAcpPrompt) return connectionProjectRoots.get(extractParamString(safeParams, ['connectionId', 'connection_id']) ?? '');
      return lookupResourceProjectRoot(safeParams);
    };
    const inspect = () => {
      const tracked = trackedRoot();
      const resource = resourceDir ? analyzePathBoundary({ workingDir: resourceDir }) : undefined;
      if (resource && !resource.allowed) return resource;
      const boundary = analyzePathBoundary(safeParams, { fallbackBaseDir: resource?.projectRoot ?? tracked });
      if (!boundary.allowed) return boundary;
      if ((isTerminalWrite || isAcpPrompt) && !tracked) {
        return { ...boundary, allowed: false, reason: '无法核验此终端或 Agent 连接的工作目录，请从白境重新建立连接' };
      }
      if (((cleanCmd === 'terminal_spawn' || cleanCmd === 'acp_connect') && !resource?.projectRoot) ||
          (DIRECTORY_BOUND_COMMAND_RE.test(cleanCmd) && !boundary.projectRoot)) {
        return { ...boundary, allowed: false, reason: '此操作必须指定可核验的外部绝对路径' };
      }
      return { ...boundary, projectRoot: resource?.projectRoot ?? tracked ?? boundary.projectRoot };
    };
    const pathForbidden = (boundary: DetailedPathAnalysis): CodegRpcResult => ({
      ok: false, status: 403, code: 'PATH_FORBIDDEN', error: boundary.reason ?? '禁止访问白境受保护路径',
    });
    let boundary = inspect();
    if (!boundary.allowed) return pathForbidden(boundary);

    const cfg = readCodegConfigSafe();
    if (cfg.readFailed || cfg.mode === 'off') {
      return {
        ok: false,
        status: 503,
        code: cfg.readFailed ? 'ENGINE_UNAVAILABLE' : 'CODEG_DISABLED',
        error: cfg.readFailed ? '无法读取 Codeg 配置' : 'Codeg 动力引擎已在设置中关闭（mode=off）',
      };
    }
    const unavailable = (error: string): CodegRpcResult => ({
      ok: false, status: 503, code: 'ENGINE_UNAVAILABLE', error: sanitizeSecrets(error),
    });
    if (isStopping || emergencyInFlight) return unavailable('Codeg 正在停止，请稍后重试');

    const riskLevel = classifyCodegRisk(cleanCmd);
    const sessionId = typeof ctx?.sessionId === 'string' && ctx.sessionId.trim() ? ctx.sessionId.trim() : 'default';
    const ticketId = typeof ctx?.approvalTicketId === 'string' ? ctx.approvalTicketId.trim() : '';
    const checkApproval = (consume: boolean): CodegRpcResult | null => {
      if (riskLevel === 'L0') return null;
      const { targetPaths, projectRoot } = boundary;
      const paramsHash = computeParamsHash({ params: safeParams, targets: [...new Set(targetPaths.map(normCmp))].sort() });
      if (ticketId) {
        const verified = verifyTicketForInvocation(ticketId, sessionId, cleanCmd, riskLevel, targetPaths, projectRoot ?? null, paramsHash, consume);
        return verified.ok ? null : verified;
      }
      if (riskLevel === 'L1' && areAllTargetsGranted(sessionId, targetPaths, projectRoot ?? null)) return null;
      const ticketRoot = resolveApprovalProjectRoot(sessionId, targetPaths, projectRoot ?? null);
      const ticket = createPendingTicket(sessionId, cleanCmd, riskLevel, ticketRoot, safeParams, paramsHash);
      if (!ticket) return { ok: false, status: 429, code: 'APPROVAL_QUEUE_FULL', error: 'Codeg 待审批队列已满' };
      return {
        ok: false,
        status: 409,
        code: 'APPROVAL_REQUIRED',
        error: riskLevel === 'L1' ? '外部项目写/执行操作需要用户审批' : '高危对外操作每次均需单独审批',
        approvalRequired: ticket,
      };
    };
    const approval = checkApproval(false);
    if (approval) return approval;

    const epoch = lifecycleEpoch;
    const st = await ensureStarted();
    if (epoch !== lifecycleEpoch || emergencyInFlight || isStopping || st.state !== 'ready' || !activeBaseUrl) {
      return unavailable(st.lastError ?? 'Codeg 引擎启动失败、未就绪或已经停止');
    }

    // Startup may have awaited I/O while a junction, grant or engine was changed.
    boundary = inspect();
    if (!boundary.allowed) return pathForbidden(boundary);
    const finalApproval = checkApproval(true);
    if (finalApproval) return finalApproval;
    const effectiveProjectRoot = boundary.projectRoot;
    if (cleanCmd.startsWith('computer_')) computerEverInvoked = true;

    const upstream = rawUpstreamRpc(activeBaseUrl, activeToken, cleanCmd, safeParams, RPC_TIMEOUT_MS, runtimeAbort?.signal);
    upstreamRpcs.add(upstream);
    let upstreamRes: Awaited<typeof upstream>;
    try {
      upstreamRes = await upstream;
    } finally {
      upstreamRpcs.delete(upstream);
    }
    if (epoch !== lifecycleEpoch) return unavailable('Codeg 引擎已停止，本次响应已失效');
    if (upstreamRes.connectionLost && activeSource === 'attach' && !emergencyInFlight) {
      lifecycleEpoch += 1;
      runtimeAbort?.abort();
      runtimeAbort = null;
      disconnectUpstreamWs();
      revokeApprovals();
      resetRuntimeFields('error', upstreamRes.error ?? '与附着的 Codeg 引擎失去连接');
      emitStatusChange();
    }

    // 6. 追踪终端与 ACP 连接资源状态
    if (upstreamRes.ok) {
      let statusChanged = false;
      if (cleanCmd === 'terminal_spawn') {
        const tid = extractTerminalIdFromResult(upstreamRes.data);
        if (!tid) return { ok: false, status: 502, code: 'UPSTREAM_INVALID_RESPONSE', error: 'Codeg 未返回新终端 ID' };
        activeTerminalsSet.add(tid);
        if (effectiveProjectRoot) terminalProjectRoots.set(tid, effectiveProjectRoot);
        statusChanged = true;
      } else if (cleanCmd === 'terminal_kill') {
        const tid = extractParamString(safeParams, ['terminalId', 'terminal_id']);
        if (tid && activeTerminalsSet.delete(tid)) {
          terminalProjectRoots.delete(tid);
          statusChanged = true;
        }
      } else if (cleanCmd === 'terminal_list' && Array.isArray(upstreamRes.data)) {
        const prevSize = activeTerminalsSet.size;
        const freshIds = new Set<string>();
        for (const item of upstreamRes.data) {
          if (isPlainRecord(item) && typeof item.id === 'string' && item.id.trim()) {
            freshIds.add(item.id.trim());
          } else if (typeof item === 'string' && item.trim()) {
            freshIds.add(item.trim());
          }
        }
        activeTerminalsSet.clear();
        for (const id of freshIds) activeTerminalsSet.add(id);
        for (const existingId of [...terminalProjectRoots.keys()]) {
          if (!freshIds.has(existingId)) terminalProjectRoots.delete(existingId);
        }
        if (activeTerminalsSet.size !== prevSize) statusChanged = true;
      } else if (cleanCmd === 'acp_connect') {
        const cid = extractConnectionIdFromResult(upstreamRes.data);
        if (!cid) return { ok: false, status: 502, code: 'UPSTREAM_INVALID_RESPONSE', error: 'Codeg 未返回新连接 ID' };
        activeAcpConnections.add(cid);
        if (effectiveProjectRoot) connectionProjectRoots.set(cid, effectiveProjectRoot);
      } else if (cleanCmd === 'acp_disconnect' || cleanCmd === 'acp_close') {
        const cid = extractParamString(safeParams, ['connectionId', 'connection_id']);
        if (cid) {
          activeAcpConnections.delete(cid);
          connectionProjectRoots.delete(cid);
        }
      }

      if (statusChanged) {
        emitStatusChange();
      }
    }

    return {
      ok: upstreamRes.ok,
      status: upstreamRes.status,
      ...(upstreamRes.data !== undefined ? { data: upstreamRes.data } : {}),
      ...(upstreamRes.error ? { error: sanitizeSecrets(upstreamRes.error) } : {}),
    };
  }

  function revokeApprovals(): number {
    let cancelledTickets = 0;
    const nowIso = new Date().toISOString();
    for (const record of tickets.values()) {
      if (record.status === 'pending') {
        record.status = 'denied';
        record.resolvedAt = nowIso;
        cancelledTickets++;
      } else if (record.status === 'approved_once' && !record.consumed) {
        record.status = 'expired';
        record.consumed = true;
        record.resolvedAt = nowIso;
        cancelledTickets++;
      } else if (record.status === 'approved_session') {
        record.status = 'expired';
        record.resolvedAt = nowIso;
      }
    }
    sessionDirGrants.clear();
    return cancelledTickets;
  }

  // ===== 全局急停 =====
  function emergencyStop() {
    if (emergencyInFlight) return emergencyInFlight;
    const run = Promise.resolve().then(performEmergencyStop).finally(() => {
      if (emergencyInFlight === run) emergencyInFlight = null;
    });
    emergencyInFlight = run;
    return run;
  }

  async function performEmergencyStop(): Promise<{
    ok: boolean;
    killedTerminals: string[];
    cancelledTickets: number;
    errors: string[];
  }> {
    const killedTerminals: string[] = [];
    const errors: string[] = [];
    const cancelledTickets = revokeApprovals();

    try {
      if (startingPromise && state !== 'ready') await stop();
      if (upstreamRpcs.size) await withTimeout(Promise.allSettled(upstreamRpcs), 5_000, '仍有 Codeg 请求未结束，无法确认已全部急停');
    } catch (err) {
      errors.push(sanitizeSecrets(err instanceof Error ? err.message : String(err)));
    }

    // 2. 若引擎处于就绪状态，扫描并强制中止全部运行中的终端与 ACP 任务
    const baseUrl = activeBaseUrl;
    const token = activeToken;
    const epoch = lifecycleEpoch;
    const call = (cmd: string, params?: Record<string, unknown>) =>
      rawUpstreamRpc(baseUrl!, token, cmd, params, 5_000, runtimeAbort?.signal);
    if (state === 'ready' && baseUrl) {
      const targetTerminals = new Set<string>(activeTerminalsSet);
      const listRes = await call('terminal_list');
      if (listRes.ok && Array.isArray(listRes.data)) {
        for (const item of listRes.data) {
          if (isPlainRecord(item) && typeof item.id === 'string' && item.id.trim()) {
            targetTerminals.add(item.id.trim());
          } else if (typeof item === 'string' && item.trim()) {
            targetTerminals.add(item.trim());
          }
        }
      } else {
        errors.push(sanitizeSecrets(listRes.error ?? 'Codeg 未返回有效的终端列表'));
      }

      for (const terminalId of targetTerminals) {
        if (epoch !== lifecycleEpoch) break;
        const killRes = await call('terminal_kill', { terminalId });
        if (killRes.ok || killRes.status === 404) {
          killedTerminals.push(terminalId);
          activeTerminalsSet.delete(terminalId);
          terminalProjectRoots.delete(terminalId);
        } else {
          errors.push(sanitizeSecrets(`终止终端 ${terminalId} 失败：${killRes.error ?? killRes.status}`));
        }
      }

      // 尽力中止已记录的活跃 ACP 连接
      for (const connectionId of [...activeAcpConnections]) {
        if (epoch !== lifecycleEpoch) break;
        const cancelRes = await call('acp_cancel', { connectionId });
        if (cancelRes.ok || cancelRes.status === 404) {
          activeAcpConnections.delete(connectionId);
          connectionProjectRoots.delete(connectionId);
        } else {
          errors.push(sanitizeSecrets(`取消 ACP 连接 ${connectionId} 失败：${cancelRes.error ?? cancelRes.status}`));
        }
      }

      if (computerEverInvoked && epoch === lifecycleEpoch) {
        const compRes = await call('computer_stop');
        if (!compRes.ok && compRes.status !== 404) {
          errors.push(sanitizeSecrets(`急停桌面操控失败：${compRes.error ?? compRes.status}`));
        } else computerEverInvoked = false;
      }
    }

    emitStatusChange();
    emitBridgeEvent('codeg:emergency_stop', {
      killedTerminals,
      cancelledTickets,
      errors,
    });

    return {
      ok: errors.length === 0,
      killedTerminals,
      cancelledTickets,
      errors,
    };
  }

  return {
    getStatus,
    ensureStarted,
    stop,
    invokeRpc,
    listApprovals,
    resolveApproval,
    emergencyStop,
    handleWsOpen,
    handleWsMessage,
    handleWsClose,
    sanitizeSecrets,
    validatePathBoundary,
  };
}

export type CodegBridge = ReturnType<typeof createCodegBridge>;
