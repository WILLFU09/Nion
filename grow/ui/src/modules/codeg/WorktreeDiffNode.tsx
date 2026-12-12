import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  Layers,
  Loader2,
  RefreshCw,
  ShieldAlert,
  X,
  Zap,
} from 'lucide-react';
import {
  CanvasGlassSurface,
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassInput,
  GlassSelect,
  GlassTabs,
  RailPanel,
  useCanvasGlassScale,
  type GlassSelectOption,
} from '@/lib/glass';
import { codegRpc, useCodegStatus } from '../../lib/codeg';
import {
  formatCodegError,
  isImeComposing,
  stopCanvasEvent,
  type CodegFriendlyError,
  type CodegNodeCommonProps,
} from './ApprovalCapsule';

export interface WorktreeDiffNodeProps extends CodegNodeCommonProps {
  /** 可选默认高亮分支名 */
  initialBranch?: string;
}

type DiffPaneMode = 'split' | 'diff' | 'files';

const DIFF_PANE_TABS = [
  { value: 'split' as const, label: '分栏' },
  { value: 'diff' as const, label: '差异' },
  { value: 'files' as const, label: '清单' },
] as const;

interface NormalizedGitFile {
  path: string;
  status: string;
}

interface NormalizedBranch {
  name: string;
  current: boolean;
}

interface NormalizedWorktree {
  path: string;
  branch: string | null;
  head: string | null;
  isCurrent: boolean;
}

interface ParsedDiffLine {
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  sign: string;
  text: string;
}

interface ParsedDiffFile {
  filePath: string;
  additions: number;
  deletions: number;
  lines: ParsedDiffLine[];
}

interface LatestCommitInfo {
  hash: string;
  message: string;
  author?: string;
}

function normalizePathCmp(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function normalizeGitStatus(raw: unknown): NormalizedGitFile[] {
  const out: NormalizedGitFile[] = [];
  const seen = new Set<string>();
  const push = (file: string, status: string) => {
    const cleanFile = file.trim().replace(/^"+|"+$/g, '');
    if (!cleanFile || seen.has(cleanFile)) return;
    seen.add(cleanFile);
    out.push({ path: cleanFile, status: status.trim() || 'M' });
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        const m = /^\s*([A-Z?!]{1,2})\s+(.+)$/.exec(item);
        if (m) push(m[2]!, m[1]!);
        else push(item, 'M');
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const file = String(rec.file ?? rec.path ?? rec.filePath ?? rec.name ?? '');
        const status = String(rec.status ?? rec.code ?? rec.state ?? 'M');
        push(file, status);
      }
    }
    return out;
  }

  if (typeof raw === 'string') {
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Z?!]{1,2})\s+(.+)$/.exec(line);
      if (m) push(m[2]!, m[1]!);
    }
    return out;
  }

  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.files)) return normalizeGitStatus(rec.files);
    if (Array.isArray(rec.entries)) return normalizeGitStatus(rec.entries);
    if (Array.isArray(rec.changed)) return normalizeGitStatus(rec.changed);
    const groupMap: Array<[string, string]> = [
      ['modified', 'M'],
      ['added', 'A'],
      ['staged', 'A'],
      ['deleted', 'D'],
      ['renamed', 'R'],
      ['untracked', '??'],
    ];
    for (const [key, code] of groupMap) {
      const arr = rec[key];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string') push(item, code);
          else if (item && typeof item === 'object') {
            const sub = item as Record<string, unknown>;
            push(String(sub.file ?? sub.path ?? ''), code);
          }
        }
      }
    }
  }

  return out;
}

function normalizeBranches(
  raw: unknown,
  preferredBranch?: string,
): NormalizedBranch[] {
  const list: NormalizedBranch[] = [];
  const seen = new Set<string>();
  const add = (name: string, current: boolean) => {
    const clean = name.trim().replace(/^\*\s*/, '');
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    list.push({ name: clean, current });
  };

  if (Array.isArray(raw)) {
    raw.forEach((item, idx) => {
      if (typeof item === 'string') {
        const isStarred = item.trim().startsWith('*');
        const clean = item.trim().replace(/^\*\s*/, '');
        add(
          clean,
          isStarred ||
            (preferredBranch ? clean === preferredBranch : idx === 0),
        );
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const name = String(rec.name ?? rec.branch ?? '');
        const current = Boolean(
          rec.current ?? rec.isCurrent ?? rec.active ?? rec.head,
        );
        add(name, current);
      }
    });
  } else if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const currentName =
      typeof rec.current === 'string'
        ? rec.current
        : typeof rec.main_worktree_branch === 'string'
          ? rec.main_worktree_branch
          : preferredBranch;
    const arr = Array.isArray(rec.branches)
      ? rec.branches
      : Array.isArray(rec.local)
        ? rec.local
        : [];
    for (const b of arr) {
      if (typeof b === 'string') add(b, b === currentName);
      else if (b && typeof b === 'object') {
        const sub = b as Record<string, unknown>;
        const name = String(sub.name ?? sub.branch ?? '');
        add(name, Boolean(sub.current) || name === currentName);
      }
    }
  }

  if (list.length > 0 && !list.some((b) => b.current)) {
    list[0]!.current = true;
  }
  return list;
}

function normalizeWorktrees(
  raw: unknown,
  currentDir: string,
): NormalizedWorktree[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).worktrees)
      ? ((raw as Record<string, unknown>).worktrees as unknown[])
      : [];
  const curNorm = normalizePathCmp(currentDir);
  const out: NormalizedWorktree[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (typeof item === 'string' && item.trim()) {
      const p = item.trim();
      const key = normalizePathCmp(p);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path: p, branch: null, head: null, isCurrent: key === curNorm });
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const p = String(rec.path ?? rec.worktree ?? rec.dir ?? '').trim();
      if (!p) continue;
      const key = normalizePathCmp(p);
      if (seen.has(key)) continue;
      seen.add(key);
      const branch =
        typeof rec.branch === 'string' && rec.branch.trim()
          ? rec.branch.trim().replace(/^refs\/heads\//, '')
          : null;
      const head =
        typeof rec.head === 'string' && rec.head.trim()
          ? rec.head.trim().slice(0, 7)
          : null;
      out.push({ path: p, branch, head, isCurrent: key === curNorm });
    }
  }
  return out;
}

function extractRawDiffText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.diff === 'string') return rec.diff;
    if (typeof rec.patch === 'string') return rec.patch;
    if (typeof rec.content === 'string') return rec.content;
    if (Array.isArray(rec.files)) {
      return rec.files
        .map((f) => {
          if (typeof f === 'string') return f;
          if (f && typeof f === 'object') {
            const sub = f as Record<string, unknown>;
            return String(sub.diff ?? sub.patch ?? '');
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
    }
  }
  return '';
}

function extractLatestCommit(raw: unknown): LatestCommitInfo | null {
  const entries =
    Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).entries)
        ? ((raw as Record<string, unknown>).entries as unknown[])
        : [];
  const first = entries[0];
  if (!first || typeof first !== 'object') return null;
  const rec = first as Record<string, unknown>;
  const hash = String(rec.hash ?? rec.short_hash ?? rec.sha ?? '').slice(0, 7);
  const message = String(rec.message ?? rec.subject ?? '').split(/\r?\n/)[0] ?? '';
  if (!hash && !message) return null;
  return {
    hash: hash || 'HEAD',
    message,
    author: typeof rec.author === 'string' ? rec.author : undefined,
  };
}

/** 将标准 unified diff 文本解析为按文件分组、带双列精确行号的结构 */
function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText.trim()) return [];
  const rawLines = diffText.replace(/\r\n/g, '\n').split('\n');
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureFile = (pathHint: string) => {
    const clean = pathHint.replace(/^[ab]\//, '').trim() || 'diff';
    if (!current || current.filePath !== clean) {
      current = { filePath: clean, additions: 0, deletions: 0, lines: [] };
      files.push(current);
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (i === rawLines.length - 1 && line === '') break;

    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const nextPath = m?.[2] ?? m?.[1] ?? 'unknown';
      current = { filePath: nextPath, additions: 0, deletions: 0, lines: [] };
      files.push(current);
      oldLine = 0;
      newLine = 0;
      continue;
    }

    if (
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ')
    ) {
      if (line.startsWith('+++ b/')) {
        ensureFile(line.slice(6));
      } else if (!current) {
        ensureFile('变更片段');
      }
      current!.lines.push({
        kind: 'meta',
        oldLine: null,
        newLine: null,
        sign: ' ',
        text: line,
      });
      continue;
    }

    if (line.startsWith('@@')) {
      if (!current) ensureFile('变更片段');
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      current!.lines.push({
        kind: 'hunk',
        oldLine: null,
        newLine: null,
        sign: '@',
        text: line,
      });
      continue;
    }

    if (!current) ensureFile('变更片段');

    if (line.startsWith('+') && !line.startsWith('+++')) {
      current!.additions += 1;
      current!.lines.push({
        kind: 'add',
        oldLine: null,
        newLine: newLine > 0 ? newLine++ : null,
        sign: '+',
        text: line.slice(1),
      });
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      current!.deletions += 1;
      current!.lines.push({
        kind: 'del',
        oldLine: oldLine > 0 ? oldLine++ : null,
        newLine: null,
        sign: '-',
        text: line.slice(1),
      });
    } else if (line.startsWith('\\')) {
      current!.lines.push({
        kind: 'meta',
        oldLine: null,
        newLine: null,
        sign: ' ',
        text: line,
      });
    } else {
      const content = line.startsWith(' ') ? line.slice(1) : line;
      current!.lines.push({
        kind: 'context',
        oldLine: oldLine > 0 ? oldLine++ : null,
        newLine: newLine > 0 ? newLine++ : null,
        sign: ' ',
        text: content,
      });
    }
  }

  return files;
}

function statusBadgeStyle(code: string): { label: string; color: string; bg: string } {
  const c = code.trim().toUpperCase();
  if (c === '??' || c === 'A' || c === 'AM') {
    return {
      label: c === '??' ? '新' : 'A',
      color: '#879A39',
      bg: 'rgba(135, 154, 57, 0.14)',
    };
  }
  if (c === 'D') {
    return {
      label: 'D',
      color: '#D14D41',
      bg: 'rgba(209, 77, 65, 0.14)',
    };
  }
  if (c === 'R' || c === 'C') {
    return {
      label: c,
      color: '#3AA99F',
      bg: 'rgba(58, 169, 159, 0.14)',
    };
  }
  return {
    label: c.slice(0, 2) || 'M',
    color: '#DA702C',
    bg: 'rgba(218, 112, 44, 0.14)',
  };
}

function shortFolderName(pathStr: string): string {
  const parts = pathStr.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || pathStr;
}

/**
 * Git Worktree 分支与 Flexoki 纸墨暗色行级 Diff 审查工程舱：
 * - 外壳采用 `<RailPanel rivets>` 精密工程舱顶栏与 `1px border-rail` 结构边框；
 * - Git Worktree 与分支选择器采用真液态玻璃拉丝 `<GlassSelect>`（彻底摒弃原生下拉框）；
 * - 差异/分栏/文件清单面板切换换装 `<GlassTabs>`；
 * - 行级代码 Diff 保持 `.flexoki-code-surface` 纸墨暗色高对比可读性，纯只读 L0 零打扰。
 */
export function WorktreeDiffNode({
  nodeId,
  sessionId,
  workingDir,
  onWorkingDirChange,
  compact = false,
  zoom,
  moving = false,
  onClose,
  onStartDrag,
  className = '',
  initialBranch,
}: WorktreeDiffNodeProps) {
  const effectiveSessionId = sessionId?.trim() || `diff:${nodeId}`;
  const canvasScale = useCanvasGlassScale();
  const effectiveZoom = typeof zoom === 'number' ? zoom : canvasScale.zoom;
  const effectiveMoving = Boolean(moving) || canvasScale.moving;
  const glassForceOff = canvasScale.glassOff ? true : undefined;

  const {
    status: bridgeStatus,
    start: wakeBridge,
    refresh: refreshBridgeStatus,
  } = useCodegStatus(15_000);

  const [dirInput, setDirInput] = useState(workingDir);
  const [loading, setLoading] = useState(false);
  const [waking, setWaking] = useState(false);
  const [errorInfo, setErrorInfo] = useState<CodegFriendlyError | null>(null);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);
  const [diffPaneMode, setDiffPaneMode] = useState<DiffPaneMode>('split');

  const [files, setFiles] = useState<NormalizedGitFile[]>([]);
  const [branches, setBranches] = useState<NormalizedBranch[]>([]);
  const [activeBranch, setActiveBranch] = useState<string>(initialBranch ?? '');
  const [worktrees, setWorktrees] = useState<NormalizedWorktree[]>([]);
  const [parsedDiffs, setParsedDiffs] = useState<ParsedDiffFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileSpecificDiff, setFileSpecificDiff] = useState<ParsedDiffFile | null>(
    null,
  );
  const [fileDiffLoading, setFileDiffLoading] = useState(false);
  const [latestCommit, setLatestCommit] = useState<LatestCommitInfo | null>(null);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDirInput(workingDir);
  }, [workingDir]);

  const commitWorkingDir = useCallback(
    (raw: string): string => {
      const trimmed = raw.trim();
      if (trimmed !== workingDir) {
        onWorkingDirChange?.(trimmed);
      }
      return trimmed;
    },
    [workingDir, onWorkingDirChange],
  );

  // 并行拉取只读 L0 Git 信息
  const refreshGit = useCallback(
    async (rawDir?: string) => {
      const targetDir = commitWorkingDir(rawDir ?? dirInput);
      if (!targetDir) {
        setFiles([]);
        setBranches([]);
        setWorktrees([]);
        setParsedDiffs([]);
        setSelectedFile(null);
        setFileSpecificDiff(null);
        setLatestCommit(null);
        setErrorInfo(null);
        return;
      }

      const seq = ++reqSeqRef.current;
      setLoading(true);
      setErrorInfo(null);
      setFileSpecificDiff(null);

      try {
        const [statusRes, branchRes, diffRes, wtRes, logRes] = await Promise.all([
          codegRpc('git_status', { path: targetDir }, { sessionId: effectiveSessionId }),
          codegRpc(
            'git_list_branches',
            { path: targetDir },
            { sessionId: effectiveSessionId },
          ).then((res) =>
            !res.ok && (res.status === 501 || res.status === 404)
              ? codegRpc('git_branches', { path: targetDir }, { sessionId: effectiveSessionId })
              : res,
          ),
          codegRpc('git_diff', { path: targetDir }, { sessionId: effectiveSessionId }),
          codegRpc('git_worktree_list', { path: targetDir }, { sessionId: effectiveSessionId }),
          codegRpc('git_log', { path: targetDir }, { sessionId: effectiveSessionId }),
        ]);

        if (!mountedRef.current || reqSeqRef.current !== seq) return;

        const forbidden = [statusRes, branchRes, diffRes, wtRes].find(
          (r) => r.status === 403 && r.code === 'PATH_FORBIDDEN',
        );
        if (forbidden) {
          setErrorInfo(formatCodegError(forbidden));
          setFiles([]);
          setBranches([]);
          setWorktrees([]);
          setParsedDiffs([]);
          setSelectedFile(null);
          return;
        }

        if (!statusRes.ok && !diffRes.ok && !branchRes.ok) {
          const primaryFail = statusRes.error ? statusRes : diffRes;
          const rawMsg = primaryFail.error ?? '';
          if (/not a git repository|does not exist|no such file|cannot find/i.test(rawMsg)) {
            setErrorInfo({
              kind: 'general',
              title: '未识别为有效的 Git 仓库',
              detail: `请确认路径「${targetDir}」存在且已初始化 .git 仓库。`,
            });
          } else {
            setErrorInfo(formatCodegError(primaryFail));
          }
          setFiles([]);
          setBranches([]);
          setWorktrees([]);
          setParsedDiffs([]);
          setSelectedFile(null);
          return;
        }

        const nextFiles = statusRes.ok ? normalizeGitStatus(statusRes.data) : [];
        const nextBranches = branchRes.ok
          ? normalizeBranches(branchRes.data, initialBranch)
          : [];
        const nextWorktrees = wtRes.ok
          ? normalizeWorktrees(wtRes.data, targetDir)
          : [];
        const diffRawText = diffRes.ok ? extractRawDiffText(diffRes.data) : '';
        const nextDiffs = parseUnifiedDiff(diffRawText);
        const nextCommit = logRes.ok ? extractLatestCommit(logRes.data) : null;

        const mergedFiles =
          nextFiles.length > 0
            ? nextFiles
            : nextDiffs.map((d) => ({ path: d.filePath, status: 'M' }));

        setFiles(mergedFiles);
        setBranches(nextBranches);
        const curBranch =
          nextBranches.find((b) => b.current)?.name ?? nextBranches[0]?.name ?? '';
        setActiveBranch(curBranch);
        setWorktrees(nextWorktrees);
        setParsedDiffs(nextDiffs);
        setLatestCommit(nextCommit);
        setSelectedFile((prev) => {
          if (prev && mergedFiles.some((f) => f.path === prev)) return prev;
          return mergedFiles[0]?.path ?? null;
        });
        setLastRefreshedAt(
          new Date().toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }),
        );
        void refreshBridgeStatus();
      } catch (err) {
        if (mountedRef.current && reqSeqRef.current === seq) {
          setErrorInfo(
            formatCodegError(err instanceof Error ? err.message : String(err)),
          );
        }
      } finally {
        if (mountedRef.current && reqSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [commitWorkingDir, dirInput, effectiveSessionId, initialBranch, refreshBridgeStatus],
  );

  useEffect(() => {
    if (!workingDir.trim()) return;
    if (bridgeStatus && bridgeStatus.state === 'ready') {
      void refreshGit(workingDir);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workingDir, bridgeStatus?.state]);

  const handleWakeAndRefresh = useCallback(async () => {
    if (waking) return;
    setWaking(true);
    setErrorInfo(null);
    try {
      const st = await wakeBridge();
      if (!mountedRef.current) return;
      if (st.state === 'ready') {
        if (dirInput.trim()) await refreshGit(dirInput);
      } else {
        setErrorInfo(formatCodegError(st.lastError || 'Codeg 引擎启动失败'));
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorInfo(
          formatCodegError(err instanceof Error ? err.message : String(err)),
        );
      }
    } finally {
      if (mountedRef.current) setWaking(false);
    }
  }, [dirInput, refreshGit, wakeBridge, waking]);

  const handleSelectFile = useCallback(
    async (filePath: string | null) => {
      setSelectedFile(filePath);
      setFileSpecificDiff(null);
      if (diffPaneMode === 'files' && filePath) {
        setDiffPaneMode('split');
      }
      if (!filePath) return;

      const existing = parsedDiffs.find(
        (d) =>
          d.filePath === filePath ||
          d.filePath.endsWith(`/${filePath}`) ||
          filePath.endsWith(`/${d.filePath}`),
      );
      if (existing) return;

      const targetDir = dirInput.trim();
      if (!targetDir) return;

      setFileDiffLoading(true);
      try {
        const res = await codegRpc(
          'git_diff',
          { path: targetDir, file: filePath },
          { sessionId: effectiveSessionId },
        );
        if (!mountedRef.current) return;
        if (res.ok) {
          const parsed = parseUnifiedDiff(extractRawDiffText(res.data));
          if (parsed[0]) setFileSpecificDiff(parsed[0]);
        }
      } finally {
        if (mountedRef.current) setFileDiffLoading(false);
      }
    },
    [diffPaneMode, dirInput, effectiveSessionId, parsedDiffs],
  );

  const handleSwitchWorktree = useCallback(
    (wtPath: string) => {
      setDirInput(wtPath);
      void refreshGit(wtPath);
    },
    [refreshGit],
  );

  const statsByFile = useMemo(() => {
    const map = new Map<string, { add: number; del: number }>();
    for (const d of parsedDiffs) {
      map.set(d.filePath, { add: d.additions, del: d.deletions });
    }
    return map;
  }, [parsedDiffs]);

  const totalStats = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const d of parsedDiffs) {
      add += d.additions;
      del += d.deletions;
    }
    return { add, del };
  }, [parsedDiffs]);

  const displayedDiffs = useMemo<ParsedDiffFile[]>(() => {
    if (!selectedFile) return parsedDiffs;
    const matched = parsedDiffs.filter(
      (d) =>
        d.filePath === selectedFile ||
        d.filePath.endsWith(`/${selectedFile}`) ||
        selectedFile.endsWith(`/${d.filePath}`),
    );
    if (matched.length > 0) return matched;
    if (fileSpecificDiff) return [fileSpecificDiff];
    return [];
  }, [fileSpecificDiff, parsedDiffs, selectedFile]);

  const worktreeSelectOptions = useMemo<GlassSelectOption[]>(() => {
    return worktrees.map((wt) => ({
      value: wt.path,
      label: (
        <span className="inline-flex items-center gap-1.5">
          <Layers className="h-3 w-3 shrink-0 opacity-70" />
          <span>{wt.branch || shortFolderName(wt.path)}</span>
          {wt.head && (
            <span className="tabular-nums font-mono text-[10.5px] opacity-60">
              {wt.head}
            </span>
          )}
        </span>
      ),
    }));
  }, [worktrees]);

  const branchSelectOptions = useMemo<GlassSelectOption[]>(() => {
    return branches.map((b) => ({
      value: b.name,
      label: (
        <span className="inline-flex items-center gap-1.5">
          <GitBranch className="h-3 w-3 shrink-0 opacity-70" />
          <span>{b.name}</span>
          {b.current && (
            <span className="text-[10.5px] text-[#879A39]">当前</span>
          )}
        </span>
      ),
    }));
  }, [branches]);

  const activeWorktreePath = useMemo(() => {
    const current = worktrees.find((w) => w.isCurrent);
    return current?.path ?? worktrees[0]?.path ?? null;
  }, [worktrees]);

  const engineStopped = bridgeStatus?.state === 'stopped';
  const showFilePane = diffPaneMode !== 'diff';
  const showDiffPane = diffPaneMode !== 'files';

  return (
    <CanvasGlassSurface
      zoom={effectiveZoom}
      moving={effectiveMoving}
      forceOff={glassForceOff}
      data-codeg-node="diff"
      data-node-id={nodeId}
      onWheel={stopCanvasEvent}
      className={`relative flex h-full w-full flex-col overflow-visible ${className}`}
    >
      <RailPanel
        rivets
        padded={false}
        elevated
        className="flex min-h-0 flex-1 flex-col overflow-visible"
        bodyClassName="flex min-h-0 flex-1 flex-col"
      >
        {/* 精密轨道顶栏（承接唯一画布拖动手柄） */}
        <div
          onPointerDown={onStartDrag}
          className={`flex shrink-0 items-center justify-between gap-2 border-b border-rail ${
            onStartDrag ? 'cursor-grab active:cursor-grabbing' : ''
          } ${compact ? 'px-3 py-2' : 'px-3.5 py-2.5'}`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="flex h-6 w-6 shrink-0 items-center justify-center border border-rail"
              style={{
                backgroundColor: '#1C1B1A',
                color: '#879A39',
              }}
            >
              <FolderGit2 className="h-3.5 w-3.5" />
            </span>
            <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              工作区与差异
            </span>
            <GlassBadge
              speed={0.26}
              tint={0.82}
              className={`!h-[20px] !w-[68px] shrink-0 !text-[10.5px] ${
                files.length > 0 ? '!bg-[#879A39]' : '!bg-neutral-700 dark:!bg-neutral-600'
              }`}
            >
              {files.length > 0 ? `${files.length} 文件` : '只读审查'}
            </GlassBadge>
            {(totalStats.add > 0 || totalStats.del > 0) && (
              <span className="tabular-nums inline-flex shrink-0 items-center gap-1 font-mono text-[11px]">
                {totalStats.add > 0 && (
                  <span style={{ color: '#879A39' }}>+{totalStats.add}</span>
                )}
                {totalStats.del > 0 && (
                  <span style={{ color: '#D14D41' }}>-{totalStats.del}</span>
                )}
              </span>
            )}
          </div>

          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            onMouseDown={stopCanvasEvent}
            className="flex shrink-0 items-center gap-1.5"
          >
            {(files.length > 0 || parsedDiffs.length > 0) && (
              <GlassTabs
                size="sm"
                aria-label="切换差异面板视图"
                value={diffPaneMode}
                onValueChange={setDiffPaneMode}
                options={DIFF_PANE_TABS}
                className="!p-0.5 [&_button]:!h-6 [&_button]:!px-2 [&_button]:!text-[11px]"
              />
            )}

            <GlassButtonGroup
              size="sm"
              material="clear"
              aria-label="差异审查控制"
              className="!p-0.5"
            >
              {engineStopped && (
                <GlassButtonGroupItem
                  disabled={waking}
                  onClick={() => void handleWakeAndRefresh()}
                  title="按需唤醒 Codeg 引擎"
                  className="!h-6.5 !px-2 !text-[11px] text-[var(--accent-blue)]"
                >
                  {waking ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Zap className="h-3 w-3" />
                  )}
                  <span>唤醒</span>
                </GlassButtonGroupItem>
              )}

              <GlassButtonGroupItem
                disabled={loading || !dirInput.trim()}
                onClick={() => void refreshGit(dirInput)}
                title="刷新分支状态与代码差异（只读 L0）"
                className="!h-6.5 !px-2 !text-[11px]"
              >
                <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                {!compact && <span>刷新</span>}
              </GlassButtonGroupItem>

              {onClose && (
                <GlassButtonGroupItem
                  onClick={onClose}
                  title="移除此审查卡"
                  aria-label="移除此审查卡"
                  className="!h-6.5 !min-w-6.5 !px-1.5"
                >
                  <X className="h-3.5 w-3.5" />
                </GlassButtonGroupItem>
              )}
            </GlassButtonGroup>
          </div>
        </div>

        {/* 外部仓库路径输入行 + 液态玻璃读取按钮 */}
        <div
          data-no-canvas-drag="true"
          onPointerDown={stopCanvasEvent}
          onMouseDown={stopCanvasEvent}
          className={`flex shrink-0 items-center gap-2 border-b border-rail bg-[var(--bg-subtle)] ${
            compact ? 'px-3 py-1.5' : 'px-3.5 py-2'
          }`}
        >
          <div className="min-w-0 flex-1">
            <GlassInput
              size="sm"
              clearable={false}
              start={<FolderOpen className="h-3.5 w-3.5" />}
              value={dirInput}
              onValueChange={(next) => setDirInput(next)}
              onBlur={() => commitWorkingDir(dirInput)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void refreshGit(dirInput);
                }
              }}
              aria-label="外部 Git 仓库路径"
              placeholder="输入外部 Git 仓库路径，例如 D:\Projects\demo"
              className="!h-8 !w-full font-mono !text-[12px]"
            />
          </div>

          <GlassActionButton
            size="sm"
            material="tinted"
            resetAfter={850}
            pendingLabel="读取中"
            successLabel="已同步"
            disabled={loading || !dirInput.trim()}
            onAction={() => refreshGit(dirInput)}
            className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
          >
            查看差异
          </GlassActionButton>
        </div>

        {/* 分支 & Worktree 液态玻璃选择器栏 */}
        {(branches.length > 0 || worktrees.length > 0 || latestCommit) && (
          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            onMouseDown={stopCanvasEvent}
            className="flex shrink-0 flex-wrap items-center gap-2 border-b border-rail px-3.5 py-2"
          >
            {worktrees.length > 0 && (
              <GlassSelect
                label="Worktree"
                tempo="quick"
                placeholder="选择工作树"
                value={activeWorktreePath}
                onValueChange={(next) => {
                  if (next) handleSwitchWorktree(next);
                }}
                options={worktreeSelectOptions}
                className="!w-auto !flex-row !items-center !gap-1.5 [&>:first-child]:shrink-0 [&>:first-child]:!text-[11px] [&>:first-child]:!font-medium [&>:first-child]:!text-[var(--text-tertiary)] [&>[data-glass-host]]:!h-7.5 [&>[data-glass-host]]:!min-w-[132px] [&>[data-glass-host]]:!px-3 [&>[data-glass-host]]:!text-[12px]"
              />
            )}

            {branches.length > 0 && (
              <GlassSelect
                label="分支"
                tempo="quick"
                placeholder="选择分支"
                value={activeBranch || null}
                onValueChange={(next) => {
                  if (next) setActiveBranch(next);
                }}
                options={branchSelectOptions}
                className="!w-auto !flex-row !items-center !gap-1.5 [&>:first-child]:shrink-0 [&>:first-child]:!text-[11px] [&>:first-child]:!font-medium [&>:first-child]:!text-[var(--text-tertiary)] [&>[data-glass-host]]:!h-7.5 [&>[data-glass-host]]:!min-w-[128px] [&>[data-glass-host]]:!px-3 [&>[data-glass-host]]:!text-[12px]"
              />
            )}

            {latestCommit && (
              <span
                className="ml-auto inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--text-tertiary)]"
                title={`${latestCommit.hash} ${latestCommit.message}`}
              >
                <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0" />
                <span className="tabular-nums font-mono">{latestCommit.hash}</span>
                {!compact && (
                  <span className="max-w-[140px] truncate">{latestCommit.message}</span>
                )}
              </span>
            )}
          </div>
        )}

        {/* 安全护栏 403 / 仓库异常温和横幅 */}
        {errorInfo && (
          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            className="flex shrink-0 items-start gap-2 border-b border-rail px-3.5 py-2.5 text-[12px]"
            style={{
              backgroundColor:
                errorInfo.kind === 'path_forbidden'
                  ? 'rgba(180, 105, 14, 0.1)'
                  : 'rgba(191, 54, 44, 0.09)',
              color:
                errorInfo.kind === 'path_forbidden'
                  ? 'var(--color-warning, var(--status-warn, #b4690e))'
                  : 'var(--color-danger, var(--status-danger, #bf362c))',
            }}
          >
            {errorInfo.kind === 'path_forbidden' ? (
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              <div className="font-medium">{errorInfo.title}</div>
              <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                {errorInfo.detail}
              </div>
            </div>
            <GlassButton
              size="sm"
              material="clear"
              pull={false}
              onClick={() => setErrorInfo(null)}
              aria-label="关闭提示"
              className="!h-6 !w-6 !px-0"
            >
              <X className="h-3.5 w-3.5" />
            </GlassButton>
          </div>
        )}

        {/* 主审查区：变更文件清单 + Flexoki 纸墨暗墨行级 Diff */}
        <div
          data-no-canvas-drag="true"
          onPointerDown={stopCanvasEvent}
          onMouseDown={stopCanvasEvent}
          onWheel={stopCanvasEvent}
          className={`flex min-h-0 flex-1 overflow-hidden ${
            compact ? 'flex-col' : 'flex-col sm:flex-row'
          }`}
        >
          {!dirInput.trim() ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-8 text-center">
              <div className="flex h-10 w-10 items-center justify-center border border-rail bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                <FolderGit2 className="h-5 w-5" />
              </div>
              <p className="text-[13px] font-medium text-[var(--text-primary)]">
                填入外部 Git 仓库路径开始只读审查
              </p>
              <p className="max-w-[260px] text-[11.5px] text-[var(--text-tertiary)]">
                自动汇总分支、变更文件与行级差异，全程只读零打扰。
              </p>
            </div>
          ) : !loading &&
            !errorInfo &&
            files.length === 0 &&
            parsedDiffs.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-8 text-center">
              <div
                className="flex h-10 w-10 items-center justify-center border border-rail"
                style={{
                  backgroundColor: 'rgba(135, 154, 57, 0.12)',
                  color: '#879A39',
                }}
              >
                <CheckCircle2 className="h-5 w-5" />
              </div>
              <p className="text-[13px] font-medium text-[var(--text-primary)]">
                {lastRefreshedAt
                  ? '工作区干净，暂无未提交改动'
                  : engineStopped
                    ? 'Codeg 处于按需休眠态，点击「查看差异」自动秒启读取'
                    : '点击「查看差异」拉取当前分支与改动'}
              </p>
              {activeBranch && (
                <p className="text-[11.5px] text-[var(--text-tertiary)]">
                  当前分支：{activeBranch}
                  {lastRefreshedAt ? ` · 更新于 ${lastRefreshedAt}` : ''}
                </p>
              )}
            </div>
          ) : (
            <>
              {/* 变更文件列表 */}
              {showFilePane && (
                <div
                  className={`porcelain-scroll overflow-y-auto border-rail ${
                    diffPaneMode === 'files'
                      ? 'flex-1'
                      : compact
                        ? 'max-h-28 shrink-0 border-b'
                        : 'max-h-36 shrink-0 border-b sm:max-h-none sm:w-48 sm:border-r sm:border-b-0'
                  }`}
                >
                  <div className="space-y-0.5 p-2">
                    {files.length > 1 && (
                      <button
                        type="button"
                        onClick={() => void handleSelectFile(null)}
                        className={`btn-press flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-[11.5px] ${
                          selectedFile === null
                            ? 'bg-[var(--bg-active)] font-semibold text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <span className="truncate">全部变更</span>
                        <span className="tabular-nums text-[10.5px] opacity-75">
                          {files.length}
                        </span>
                      </button>
                    )}

                    {files.map((file) => {
                      const badge = statusBadgeStyle(file.status);
                      const active = selectedFile === file.path;
                      const stat = statsByFile.get(file.path);
                      return (
                        <button
                          key={file.path}
                          type="button"
                          onClick={() => void handleSelectFile(file.path)}
                          title={file.path}
                          className={`btn-press flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11.5px] ${
                            active
                              ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          <span
                            className="inline-flex h-4 min-w-[18px] shrink-0 items-center justify-center rounded px-1 font-mono text-[10px] font-semibold"
                            style={{ color: badge.color, backgroundColor: badge.bg }}
                          >
                            {badge.label}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono">
                            {file.path}
                          </span>
                          {stat && (stat.add > 0 || stat.del > 0) && (
                            <span className="tabular-nums shrink-0 font-mono text-[10px]">
                              {stat.add > 0 && (
                                <span style={{ color: '#879A39' }}>+{stat.add}</span>
                              )}
                              {stat.add > 0 && stat.del > 0 && ' '}
                              {stat.del > 0 && (
                                <span style={{ color: '#D14D41' }}>-{stat.del}</span>
                              )}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Flexoki 暗墨行级 Diff 视窗 */}
              {showDiffPane && (
                <div className="flex min-h-0 min-w-0 flex-1 flex-col p-2">
                  <div className="flexoki-code-surface flex min-h-0 flex-1 flex-col overflow-hidden rounded-[8px]">
                    <div className="flexoki-code-header flex shrink-0 items-center justify-between gap-2 px-3 py-1.5 text-[11px]">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <FileCode2
                          className="h-3.5 w-3.5 shrink-0"
                          style={{ color: '#3AA99F' }}
                        />
                        <span
                          className="truncate font-mono"
                          style={{ color: '#CECDC3' }}
                        >
                          {selectedFile ?? `全部差异 (${parsedDiffs.length} 个文件)`}
                        </span>
                      </div>
                      {lastRefreshedAt && (
                        <span
                          className="tabular-nums shrink-0 text-[10.5px]"
                          style={{ color: '#878580' }}
                        >
                          {lastRefreshedAt}
                        </span>
                      )}
                    </div>

                    <div className="flexoki-scroll selectable min-h-0 flex-1 overflow-auto font-mono text-[11.5px] leading-[1.55]">
                      {loading || fileDiffLoading ? (
                        <div
                          className="flex h-full min-h-[120px] items-center justify-center gap-2 text-[12px]"
                          style={{ color: '#878580' }}
                        >
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin"
                            style={{ color: '#DA702C' }}
                          />
                          <span>正在加载行级代码差异…</span>
                        </div>
                      ) : displayedDiffs.length === 0 ? (
                        <div
                          className="flex h-full min-h-[120px] items-center justify-center px-4 text-center text-[12px]"
                          style={{ color: '#878580' }}
                        >
                          {selectedFile
                            ? '该文件为未跟踪新文件、二进制文件或暂无行级 Diff 片段。'
                            : '暂无可展示的行级差异内容。'}
                        </div>
                      ) : (
                        <div className="min-w-max py-1">
                          {displayedDiffs.map((diffFile) => (
                            <div key={diffFile.filePath} className="mb-2 last:mb-0">
                              {displayedDiffs.length > 1 && (
                                <div
                                  className="sticky top-0 z-10 flex items-center justify-between gap-3 px-3 py-1 text-[11px] font-medium"
                                  style={{
                                    backgroundColor: '#1C1B1A',
                                    borderTop: '1px solid #282726',
                                    borderBottom: '1px solid #282726',
                                    color: '#CECDC3',
                                  }}
                                >
                                  <span>{diffFile.filePath}</span>
                                  <span className="tabular-nums">
                                    <span style={{ color: '#879A39' }}>
                                      +{diffFile.additions}
                                    </span>{' '}
                                    <span style={{ color: '#D14D41' }}>
                                      -{diffFile.deletions}
                                    </span>
                                  </span>
                                </div>
                              )}

                              {diffFile.lines.map((line, idx) => {
                                const rowClass =
                                  line.kind === 'add'
                                    ? 'flexoki-diff-add'
                                    : line.kind === 'del'
                                      ? 'flexoki-diff-del'
                                      : line.kind === 'hunk'
                                        ? 'flexoki-diff-hunk'
                                        : '';
                                const signClass =
                                  line.kind === 'add'
                                    ? 'flexoki-diff-add-sign'
                                    : line.kind === 'del'
                                      ? 'flexoki-diff-del-sign'
                                      : '';

                                return (
                                  <div
                                    key={`${diffFile.filePath}-${idx}`}
                                    className={`flex items-start px-2 ${rowClass}`}
                                  >
                                    <span
                                      className="tabular-nums w-9 shrink-0 pr-2 text-right select-none"
                                      style={{ color: '#6F6E69' }}
                                    >
                                      {line.oldLine ?? ''}
                                    </span>
                                    <span
                                      className="tabular-nums w-9 shrink-0 pr-2 text-right select-none"
                                      style={{ color: '#6F6E69' }}
                                    >
                                      {line.newLine ?? ''}
                                    </span>
                                    <span
                                      className={`w-4 shrink-0 text-center select-none ${signClass}`}
                                      style={
                                        line.kind === 'meta'
                                          ? { color: '#878580' }
                                          : line.kind === 'context'
                                            ? { color: '#575653' }
                                            : undefined
                                      }
                                    >
                                      {line.kind === 'hunk' ? '' : line.sign}
                                    </span>
                                    <span
                                      className="pr-3 whitespace-pre"
                                      style={
                                        line.kind === 'meta'
                                          ? { color: '#878580' }
                                          : undefined
                                      }
                                    >
                                      {line.text || ' '}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </RailPanel>
    </CanvasGlassSurface>
  );
}

export default WorktreeDiffNode;
