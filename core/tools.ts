import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ToolRunner } from '../grow/brains/types';
import type { BlobStore } from './blobs';
import type { MemoryManager, MemorySearchItemType } from './memory';
import { atomicWriteFile, type WorkspacePaths } from './store';

const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};
const MAX_TOOL_IMAGE_BYTES = 24 * 1024 * 1024;

const IS_WIN = process.platform === 'win32';
const normCmp = (p: string) => (IS_WIN ? resolve(p).toLowerCase() : resolve(p));

export function isInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(normCmp(baseDir), normCmp(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasNtfsAds(p: string): boolean {
  const withoutDrive = p.replace(/^[a-zA-Z]:/, '');
  return withoutDrive.includes(':');
}

function normalizeInputPath(rawPath: unknown): string | null {
  if (typeof rawPath !== 'string') return null;
  let p = rawPath.trim().replace(/^["']|["']$/g, '');
  if (!p || /[\0\r\n]/.test(p)) return null;
  if (/^file:\/\//i.test(p)) {
    const rest = p.replace(/^file:\/\//i, '');
    if (!rest.startsWith('/') && !/^localhost\//i.test(rest)) return null;
    try { p = decodeURIComponent(rest.replace(/^localhost(?=\/)/i, '')); } catch { return null; }
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(p)) p = p.slice(1);
  if (/^\\\\[?.]\\/.test(p) || hasNtfsAds(p)) return null;
  return p || null;
}

/** Resolve realpath even when leaf does not exist yet (defeats symlink/junction directory escapes). */
export function resolveRealPath(absPath: string): string {
  const tail: string[] = [];
  let cur = resolve(absPath);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return resolve(absPath);
    tail.push(relative(parent, cur));
    cur = parent;
  }
  try {
    const realBase = realpathSync(cur);
    return tail.length ? resolve(realBase, ...tail.reverse()) : realBase;
  } catch {
    return resolve(absPath);
  }
}

function isSecretOrProtectedRead(absPath: string, paths: WorkspacePaths): boolean {
  if (hasNtfsAds(absPath)) return true;
  const real = resolveRealPath(absPath);
  if (hasNtfsAds(real)) return true;
  for (const candidate of [absPath, real]) {
    const low = normCmp(candidate).replace(/\\/g, '/').replace(/:[^/]*$/, '');
    if (
      normCmp(candidate) === normCmp(paths.configPath) ||
      /(^|\/)data\/(?:config\.json(?:\.[^/]*)?|(?:memory|snapshots)\.db(?:-(?:wal|shm))?)$/.test(low) ||
      /(^|\/)\.env(?:\.|$)/.test(low)
    ) {
      return true;
    }
  }
  return false;
}

export function checkReadPath(rawPath: string, paths: WorkspacePaths): { ok: true; abs: string } | { ok: false; reason: string } {
  const p = normalizeInputPath(rawPath);
  if (!p) return { ok: false, reason: '文件路径无效或为空' };
  const abs = isAbsolute(p) ? resolve(p)
    : existsSync(resolve(paths.growDir, p)) ? resolve(paths.growDir, p) : resolve(paths.workspaceDir, p);
  if (isSecretOrProtectedRead(abs, paths)) {
    return { ok: false, reason: '安全策略禁止读取密钥或内核数据库文件 (data/config.json / .env / *.db)' };
  }
  return { ok: true, abs };
}

export function checkWritePath(rawPath: string, paths: WorkspacePaths): { ok: true; abs: string } | { ok: false; reason: string } {
  const p = normalizeInputPath(rawPath);
  if (!p) return { ok: false, reason: '文件路径无效或为空' };
  const abs = isAbsolute(p) ? resolve(p) : resolve(paths.growDir, p);
  const realTarget = resolveRealPath(abs);
  const realGrow = resolveRealPath(paths.growDir);
  if (!isInsideDir(abs, paths.growDir) || !isInsideDir(realTarget, realGrow) || normCmp(realTarget) === normCmp(realGrow)) {
    return { ok: false, reason: `安全策略仅允许写入 grow/ 内具体文件，已拦截：${rawPath}` };
  }
  const blockedDirs = [resolve(paths.repoRoot, 'core'), resolve(paths.repoRoot, 'shell-rust'), paths.dataDir];
  for (const blocked of blockedDirs) {
    const realBlocked = resolveRealPath(blocked);
    if (isInsideDir(abs, blocked) || isInsideDir(realTarget, realBlocked)) {
      return { ok: false, reason: `安全策略禁止修改受保护目录：${rawPath}` };
    }
  }
  if (isSecretOrProtectedRead(abs, paths)) {
    return { ok: false, reason: `安全策略禁止写入敏感文件：${rawPath}` };
  }
  return { ok: true, abs };
}

const HARD_BLOCK_RE: RegExp[] = [
  /\bformat(?:\.com|\.exe)?\s+[a-z]:/i,
  /\b(?:diskpart|shutdown|restart-computer|stop-computer|bcdedit|cipher\s+\/w|mkfs(?:\.[a-z0-9]+)?|mklink)\b/i,
  /\breg\s+delete\b/i,
  /\bdd\b[\s\S]*?\bof=\/dev\//i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/,
  /\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*?(?:^|[\s;|&])[-/](?:e|ec|en[a-z]*)\b/i,
];
const ROOT_TARGET_RE = /(?:^|[\s"'=])(?:[a-z]:[\\/]?|\/|~)(?:\*|["'\s]|$)|[\\/](?:windows|users|system32|program\s+files)\b/i;
const PROTECTED_TOKEN_RE = /(?:^|[\s"'=\\/])(?:\.{1,2}[\\/])*(?:core|shell-rust|data)(?=$|[\s"'\\/;`&|*?.])/i;
const MUTATE_OP_RE = /(?:>>?|\b(?:set-content|sc|out-file|add-content|ac|clear-content|clc|new-item|ni|rm|del|erase|rd|rmdir|remove-item|ri|move-item|mi|copy-item|cpi|mv|cp|ren|rename-item|rni|set-item|si|set-itemproperty|sp|truncate|tee|robocopy|xcopy|icacls|takeown)\b|\bsed\s+-i\b|\[(?:system\.)?io\.(?:file|directory|streamwriter|filestream)\]\s*::)/i;
const SECRET_CMD_RE = /(?:data[\\/\.]+(?:config(?:\.json|\.\*|\*)|[^\s"'`&|;]*[\*?][^\s"'`&|;]*|[^\s"'`&|;]*\.(?:json|db|db-wal|db-shm|bak))|\bdata\b[\s\S]*?\b(?:config(?:\.json|\.\*|\*)|memory\.db|snapshots\.db)|\b(?:config(?:\.json|\.\*|\*)|memory\.db|snapshots\.db)[\s\S]*?\bdata\b|(?:^|[\s"'=\\/])\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'\\/;`&|*?.])|\[(?:system\.)?io\.(?:file|streamreader)\]\s*::\s*read[\s\S]*?(?:config|data|\.env|\.db))/i;
const ESCAPE_CD_RE = /\b(?:cd|chdir|set-location|sl|push-location|pushd)\b[^\n;]*?(?:\.{2}[\\/]|(?:^|[\s"'\\/])(?:core|shell-rust|data)(?=$|[\s"'\\/;`&|]))/i;

export function checkCommandSafety(cmd: string): { ok: true } | { ok: false; reason: string } {
  if (typeof cmd !== 'string') return { ok: false, reason: '命令必须为字符串' };
  const s = cmd.trim();
  if (!s || s.includes('\0')) return { ok: false, reason: '命令不能为空或包含非法字符' };
  for (const re of HARD_BLOCK_RE) {
    if (re.test(s)) return { ok: false, reason: `安全护栏已拦截高危命令：${s}` };
  }
  const hasRmForce = /\brm\b/i.test(s) && (/(?:^|\s)-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*(?=\s|$)/i.test(s) || (/(?:^|\s)(?:-r|--recursive)\b/i.test(s) && /(?:^|\s)(?:-f|--force)\b/i.test(s)));
  const hasWinDel = /\b(?:del|erase|rd|rmdir)\b/i.test(s) && /\/[sfq]\b/i.test(s);
  const hasPsRemove = /\b(?:remove-item|ri)\b/i.test(s) && /(?:^|\s)-(?:r|re(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)\b/i.test(s);
  if ((hasRmForce || hasWinDel || hasPsRemove) && ROOT_TARGET_RE.test(s)) {
    return { ok: false, reason: `安全护栏已拦截根/系统目录破坏命令：${s}` };
  }
  if (ESCAPE_CD_RE.test(s)) {
    return { ok: false, reason: `安全护栏已拦截切换至受保护目录命令：${s}` };
  }
  if (SECRET_CMD_RE.test(s)) {
    return { ok: false, reason: `安全护栏已拦截密钥文件读取命令：${s}` };
  }
  if (PROTECTED_TOKEN_RE.test(s) && MUTATE_OP_RE.test(s)) {
    return { ok: false, reason: `安全护栏已拦截受保护目录修改命令：${s}` };
  }
  return { ok: true };
}

async function readStreamCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total < maxBytes) {
        const take = value.byteLength + total > maxBytes ? value.subarray(0, maxBytes - total) : value;
        chunks.push(take);
        total += take.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 精确计算文本修改前后的增删行数（首尾剪枝 + 精准 LCS / 大文件频次兜底） */
export function countLineDiff(before: string, after: string): { added: number; removed: number } {
  if (before === after) return { added: 0, removed: 0 };
  const splitLines = (s: string) => (s.length === 0 ? [] : s.replace(/\r\n/g, '\n').split('\n'));
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length === 0) return { added: b.length, removed: 0 };
  if (b.length === 0) return { added: 0, removed: a.length };

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const m = endA - start + 1;
  const n = endB - start + 1;
  if (m <= 0) return { added: Math.max(0, n), removed: 0 };
  if (n <= 0) return { added: 0, removed: Math.max(0, m) };

  if (m * n <= 200_000) {
    let prev = new Uint32Array(n + 1);
    let curr = new Uint32Array(n + 1);
    for (let i = 1; i <= m; i++) {
      const ai = a[start + i - 1]!;
      for (let j = 1; j <= n; j++) {
        if (ai === b[start + j - 1]!) curr[j] = prev[j - 1]! + 1;
        else curr[j] = prev[j]! >= curr[j - 1]! ? prev[j]! : curr[j - 1]!;
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
      curr.fill(0);
    }
    const lcs = prev[n]!;
    return { added: n - lcs, removed: m - lcs };
  }

  const freq = new Map<string, number>();
  for (let i = start; i <= endA; i++) {
    const line = a[i]!;
    freq.set(line, (freq.get(line) ?? 0) + 1);
  }
  let common = 0;
  for (let j = start; j <= endB; j++) {
    const line = b[j]!;
    const c = freq.get(line) ?? 0;
    if (c > 0) {
      common += 1;
      freq.set(line, c - 1);
    }
  }
  return { added: n - common, removed: m - common };
}

const VALID_MEMORY_TYPES = new Set<MemorySearchItemType>(['message', 'episode', 'capsule', 'artifact', 'echo']);

export type MemoryToolRef = MemoryManager | (() => MemoryManager | null | undefined);

export function createTools(
  paths: WorkspacePaths,
  getBlobs?: () => BlobStore | null,
  memoryRef?: MemoryToolRef
): ToolRunner {
  const resolveMemory = (): MemoryManager | null => {
    if (!memoryRef) return null;
    return typeof memoryRef === 'function' ? (memoryRef() ?? null) : memoryRef;
  };
  const baseDefs = [
    { name: 'read_file', description: 'Read a text file or load a local image into /api/blobs (blocked for data/config.json secrets).', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' }, startLine: { type: 'INTEGER' }, endLine: { type: 'INTEGER' } }, required: ['path'] } },
    { name: 'write_file', description: 'Create or overwrite a file strictly inside grow/.', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' }, content: { type: 'STRING' } }, required: ['path', 'content'] } },
    { name: 'edit_file', description: 'Replace exact target text in a file strictly inside grow/.', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' }, target: { type: 'STRING' }, replacement: { type: 'STRING' } }, required: ['path', 'target', 'replacement'] } },
    { name: 'run_command', description: 'Run a safe command inside grow/ (destructive commands blocked).', parameters: { type: 'OBJECT', properties: { command: { type: 'STRING' } }, required: ['command'] } },
  ];
  const memoryDefs = [
    {
      name: 'memory_search',
      description: 'Read-only hybrid search (FTS5 + optional embeddings) across past messages, episodes, scoped capsules, canvas/codeg artifacts, and ECHO rules.',
      parameters: {
        type: 'OBJECT',
        properties: {
          query: { type: 'STRING', description: 'Keywords or natural-language query to search long-term memory.' },
          scopeKey: { type: 'STRING', description: 'Optional space or external project path scope filter.' },
          limit: { type: 'INTEGER', description: 'Max number of hits to return (1-30, default 10).' },
          includeTypes: {
            type: 'ARRAY',
            items: { type: 'STRING' },
            description: 'Optional subset of types: message, episode, capsule, artifact, echo.',
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'memory_read_episode',
      description: 'Read-only deep recall of a specific episode card or original conversation messages around an anchor message.',
      parameters: {
        type: 'OBJECT',
        properties: {
          episodeId: { type: 'STRING', description: 'Episode card ID returned by memory_search.' },
          sessionId: { type: 'STRING', description: 'Session ID whose messages/summary should be inspected.' },
          aroundMsgId: { type: 'STRING', description: 'Anchor message ID to expand surrounding conversation turns.' },
          window: { type: 'INTEGER', description: 'Number of messages before/after anchor to include (default 8).' },
        },
      },
    },
  ];
  const defs = memoryRef ? [...baseDefs, ...memoryDefs] : baseDefs;
  return {
    definitions: () => defs,
    async execute(name, rawArgs) {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      try {
        if (name === 'memory_search') {
          const mem = resolveMemory();
          if (!mem) return { ok: false, output: '记忆引擎未挂载，无法执行 memory_search' };
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (!query) return { ok: false, output: 'memory_search 缺少非空字符串参数 query' };
          const scopeKey = typeof args.scopeKey === 'string' && args.scopeKey.trim() ? args.scopeKey.trim() : undefined;
          const limit =
            typeof args.limit === 'number' && Number.isFinite(args.limit)
              ? Math.max(1, Math.min(30, Math.floor(args.limit)))
              : undefined;
          const includeTypes = Array.isArray(args.includeTypes)
            ? args.includeTypes.filter((t): t is MemorySearchItemType => typeof t === 'string' && VALID_MEMORY_TYPES.has(t as MemorySearchItemType))
            : undefined;
          const result = await mem.toolMemorySearch({
            query,
            ...(scopeKey ? { scopeKey } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(includeTypes && includeTypes.length > 0 ? { includeTypes } : {}),
          });
          const out = JSON.stringify(result, null, 2);
          return { ok: true, output: out.length > 48_000 ? `${out.slice(0, 48_000)}\n...[truncated]` : out };
        }
        if (name === 'memory_read_episode') {
          const mem = resolveMemory();
          if (!mem) return { ok: false, output: '记忆引擎未挂载，无法执行 memory_read_episode' };
          const episodeId = typeof args.episodeId === 'string' && args.episodeId.trim() ? args.episodeId.trim() : undefined;
          const sessionId = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : undefined;
          const aroundMsgId = typeof args.aroundMsgId === 'string' && args.aroundMsgId.trim() ? args.aroundMsgId.trim() : undefined;
          if (!episodeId && !sessionId && !aroundMsgId) {
            return { ok: false, output: 'memory_read_episode 至少需要提供 episodeId、sessionId 或 aroundMsgId 之一' };
          }
          const windowSize =
            typeof args.window === 'number' && Number.isFinite(args.window)
              ? Math.max(1, Math.min(40, Math.floor(args.window)))
              : undefined;
          const result = mem.toolMemoryReadEpisode({
            ...(episodeId ? { episodeId } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(aroundMsgId ? { aroundMsgId } : {}),
            ...(windowSize !== undefined ? { window: windowSize } : {}),
          });
          const out = JSON.stringify(result, null, 2);
          return { ok: true, output: out.length > 48_000 ? `${out.slice(0, 48_000)}\n...[truncated]` : out };
        }
        if (name === 'read_file') {
          const chk = checkReadPath(String(args.path ?? ''), paths);
          if (!chk.ok) return { ok: false, output: chk.reason };
          if (!existsSync(chk.abs)) return { ok: false, output: `文件不存在：${args.path}` };
          const imgMime = IMAGE_EXT_MIME[extname(chk.abs).toLowerCase()];
          if (imgMime) {
            const st = statSync(chk.abs);
            if (!st.isFile()) return { ok: false, output: `目标不是有效文件：${args.path}` };
            if (st.size === 0) return { ok: false, output: `图片文件为空：${args.path}` };
            if (st.size > MAX_TOOL_IMAGE_BYTES) return { ok: false, output: `图片体积超过 24MB 上限：${args.path}` };
            const blobStore = getBlobs?.();
            if (blobStore) {
              const saved = blobStore.put(new Uint8Array(readFileSync(chk.abs)), imgMime, basename(chk.abs));
              return { ok: true, output: `已载入图片: ${saved.url} (可在回复中使用 ![预览](${saved.url}) 直接向用户展示)` };
            }
            return { ok: true, output: `图片文件：${basename(chk.abs)} (${imgMime}, ${st.size} B)` };
          }
          const lines = readFileSync(chk.abs, 'utf8').split(/\r?\n/);
          const start = args.startLine === undefined ? 1 : Number(args.startLine);
          const end = args.endLine === undefined ? lines.length : Number(args.endLine);
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
            return { ok: false, output: '无效的 startLine / endLine 行号范围' };
          }
          const out = lines.slice(start - 1, end).join('\n');
          return { ok: true, output: out.length > 65536 ? `${out.slice(0, 65536)}\n...[truncated]` : out };
        }
        if (name === 'write_file' || name === 'edit_file') {
          const chk = checkWritePath(String(args.path ?? ''), paths);
          if (!chk.ok) return { ok: false, output: chk.reason };
          const relOut = relative(paths.growDir, chk.abs).replace(/\\/g, '/');
          if (name === 'write_file') {
            if (typeof args.content !== 'string') return { ok: false, output: 'write_file 缺少字符串参数 content' };
            const prevContent = existsSync(chk.abs) && statSync(chk.abs).isFile() ? readFileSync(chk.abs, 'utf8') : '';
            const diff = countLineDiff(prevContent, args.content);
            atomicWriteFile(chk.abs, args.content);
            return { ok: true, output: `已写入 ${relOut} (+${diff.added} -${diff.removed})` };
          }
          if (typeof args.target !== 'string' || !args.target) return { ok: false, output: 'edit_file 缺少非空字符串参数 target' };
          if (typeof args.replacement !== 'string') return { ok: false, output: 'edit_file 缺少字符串参数 replacement' };
          if (!existsSync(chk.abs)) return { ok: false, output: `文件不存在：${args.path}` };
          const raw = readFileSync(chk.abs, 'utf8');
          const idx = raw.indexOf(args.target);
          if (idx < 0) return { ok: false, output: '未找到完全匹配的 target 片段' };
          // Direct slice concat avoids String.prototype.replace special "$&"/"$$" substitution bugs
          const nextContent = `${raw.slice(0, idx)}${args.replacement}${raw.slice(idx + args.target.length)}`;
          const diff = countLineDiff(raw, nextContent);
          atomicWriteFile(chk.abs, nextContent);
          return { ok: true, output: `已更新 ${relOut} (+${diff.added} -${diff.removed})` };
        }
        if (name === 'run_command') {
          if (typeof args.command !== 'string') return { ok: false, output: 'run_command 缺少字符串参数 command' };
          const safe = checkCommandSafety(args.command);
          if (!safe.ok) return { ok: false, output: safe.reason };
          const proc = Bun.spawn(
            IS_WIN ? ['powershell.exe', '-NoProfile', '-Command', args.command] : ['sh', '-c', args.command],
            { cwd: paths.growDir, stdout: 'pipe', stderr: 'pipe', windowsHide: true }
          );
          const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } }, 30_000);
          const [out, err, code] = await Promise.all([
            readStreamCapped(proc.stdout, 65_536),
            readStreamCapped(proc.stderr, 65_536),
            proc.exited,
          ]);
          clearTimeout(timer);
          return { ok: code === 0, output: [out.trim(), err.trim()].filter(Boolean).join('\n').slice(0, 32768) || `(exit ${code})` };
        }
        return { ok: false, output: `未知工具：${name}` };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/** 无人值守定时大脑专用只读工具封装：严格屏蔽一切源码写入与终端执行，允许只读文件与记忆检索 */
export function createReadOnlyTools(base: ToolRunner): ToolRunner {
  const ALLOWED = new Set(['read_file', 'list_files', 'memory_search', 'memory_read_episode']);
  return {
    definitions: () => base.definitions().filter((d) => ALLOWED.has(d.name)),
    async execute(name, args) {
      if (!ALLOWED.has(name)) {
        return { ok: false, output: `定时任务无人值守只读护栏已拦截写入或命令工具：${name}` };
      }
      return base.execute(name, args);
    },
  };
}
