import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  AlertTriangle,
  CornerDownLeft,
  Eraser,
  FolderOpen,
  Loader2,
  OctagonX,
  Play,
  Power,
  RefreshCw,
  ShieldAlert,
  Terminal as TerminalIcon,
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
  GlassButtonGroupSeparator,
  GlassInput,
  RailPanel,
  useCanvasGlassScale,
} from '@/lib/glass';
import {
  codegRpc,
  subscribeCodegChannel,
  useCodegStatus,
} from '../../lib/codeg';
import type { CodegApprovalTicket } from '../../lib/types';
import {
  ApprovalCapsule,
  extractStringId,
  formatCodegError,
  isImeComposing,
  stopCanvasEvent,
  type CodegFriendlyError,
  type CodegNodeCommonProps,
} from './ApprovalCapsule';

export interface TerminalNodeProps extends CodegNodeCommonProps {
  /** 外部持久化的终端 ID（刷新恢复或热重连时自动拉 snapshot 补帧） */
  terminalId?: string | null;
  onTerminalIdChange?: (terminalId: string | null) => void;
  /** 启动终端时可选执行的初始命令 */
  initialCommand?: string;
}

interface TerminalSnapshotPayload {
  exists?: boolean;
  alive?: boolean;
  exit_code?: number | null;
  generation?: string;
  data?: string;
  seq?: number;
  cols?: number;
  rows?: number;
}

interface TerminalOutputPayload {
  terminal_id?: string;
  data?: string;
  seq?: number;
  generation?: string;
}

interface PendingApprovalAction {
  ticket: CodegApprovalTicket;
  retry: (
    ticketId: string,
    decision: 'allow_once' | 'allow_session_dir',
  ) => Promise<void>;
}

function normalizeDirKey(dir: string): string {
  return dir.trim().replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * 过滤 xterm 在 Windows ConPTY 协议下自动发出的焦点/设备/光标/色彩查询回报，
 * 避免将其误判为用户键盘输入发给 L1 terminal_write 触发幽灵审批票据。
 */
const AUTO_TERMINAL_REPORT_RE =
  /^(?:\x1b\[[IO]|\x1b\[[?>=]?[\d;]*[cRn]|\x1b\](?:10|11|12);[^\x07\x1b]*(?:\x07|\x1b\\))+$/;

function isAutoTerminalProtocolReport(chunk: string): boolean {
  if (!chunk) return true;
  return AUTO_TERMINAL_REPORT_RE.test(chunk);
}

/**
 * 归并 Windows ConPTY 80×24 全屏重绘时在绝对光标定位（CUP）前发出的连续整行清除空行，
 * 替换为等价的清屏至底序列 `\x1b[J`，防止在较矮画布终端卡（如 64×12）中将首屏提示符顶出可视区。
 */
const CONPTY_BLANK_PADDING_BEFORE_CUP_RE =
  /(?:\x1b\[0?K\r?\n){2,}(?:\x1b\[0?K)?(?=(?:\x1b\[\?25[hl])*\x1b\[(?:\d+(?:;\d+)?)?H)/g;

function normalizeConPtyOutput(data: string): string {
  if (!data || !data.includes('\x1b[')) return data;
  return data.replace(CONPTY_BLANK_PADDING_BEFORE_CUP_RE, '\x1b[J');
}

function writeTerminalOutput(term: Terminal | null, data: string): void {
  if (!term || !data) return;
  term.write(normalizeConPtyOutput(data));
}

type TerminalLifecycle =
  | 'idle'
  | 'waking'
  | 'starting'
  | 'running'
  | 'exited'
  | 'stopped'
  | 'error';

/** Flexoki Dark 纸墨暗色终端调色板（严禁纯黑配荧光绿） */
const FLEXOKI_DARK_XTERM_THEME: ITheme = {
  background: '#100F0F',
  foreground: '#CECDC3',
  cursor: '#DA702C',
  cursorAccent: '#100F0F',
  selectionBackground: 'rgba(58, 169, 159, 0.28)',
  selectionForeground: '#FFFCF0',
  black: '#1C1B1A',
  red: '#D14D41',
  green: '#879A39',
  yellow: '#D0A215',
  blue: '#4385BE',
  magenta: '#CE5D97',
  cyan: '#3AA99F',
  white: '#CECDC3',
  brightBlack: '#575653',
  brightRed: '#E8705F',
  brightGreen: '#A0AF54',
  brightYellow: '#DFB431',
  brightBlue: '#66A0C8',
  brightMagenta: '#E47DA8',
  brightCyan: '#5ABDAC',
  brightWhite: '#FFFCF0',
};

const STATUS_META: Record<
  TerminalLifecycle,
  { label: string; badgeClass: string; pulse?: boolean }
> = {
  idle: { label: '待启动', badgeClass: '!bg-neutral-700 dark:!bg-neutral-600' },
  waking: { label: '唤醒引擎', badgeClass: '!bg-[#DA702C]', pulse: true },
  starting: { label: '启动中', badgeClass: '!bg-[#3AA99F]', pulse: true },
  running: { label: '运行中', badgeClass: '!bg-[#879A39]', pulse: true },
  exited: { label: '已退出', badgeClass: '!bg-[#D0A215]' },
  stopped: { label: '已急停', badgeClass: '!bg-[#D14D41]' },
  error: { label: '异常', badgeClass: '!bg-[#D14D41]' },
};

/**
 * 真 PTY 终端工程舱（精密轨道铆钉画廊 + WebGL2 Liquid Glass）：
 * - 外壳换装 `<RailPanel rivets>` 精密工程舱顶栏与 `1px border-rail` 结构细线；
 * - 启动、清屏、补帧、关闭、急停统一采用 `<GlassActionButton>` 与 `<GlassButtonGroup>`；
 * - 终端正文区保持 `.flexoki-code-surface` + `.baijing-xterm-host` Flexoki 纸墨暗色高对比可读性；
 * - 下挂支持 L1/L2 滑动确认的 `ApprovalCapsule`，卸载彻底释放 xterm、定时器与订阅。
 */
export function TerminalNode({
  nodeId,
  sessionId,
  workingDir,
  onWorkingDirChange,
  wiredPrompt,
  compact = false,
  zoom,
  moving = false,
  onClose,
  onStartDrag,
  className = '',
  terminalId: controlledTerminalId,
  onTerminalIdChange,
  initialCommand,
}: TerminalNodeProps) {
  const effectiveSessionId = sessionId?.trim() || `terminal:${nodeId}`;
  const canvasScale = useCanvasGlassScale();
  const effectiveZoom = typeof zoom === 'number' ? zoom : canvasScale.zoom;
  const effectiveMoving = Boolean(moving) || canvasScale.moving;
  const glassForceOff = canvasScale.glassOff ? true : undefined;

  const {
    status: bridgeStatus,
    refresh: refreshBridgeStatus,
    start: startBridge,
    emergencyStop: triggerEmergencyStop,
  } = useCodegStatus(15_000);

  const [dirInput, setDirInput] = useState(workingDir);
  const [terminalId, setTerminalId] = useState<string | null>(
    controlledTerminalId ?? null,
  );
  const [termState, setTermState] = useState<TerminalLifecycle>(
    controlledTerminalId ? 'running' : 'idle',
  );
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [wakingEngine, setWakingEngine] = useState(false);
  const [emergencyBusy, setEmergencyBusy] = useState(false);
  const [errorInfo, setErrorInfo] = useState<CodegFriendlyError | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] =
    useState<PendingApprovalAction | null>(null);
  const [dismissedWirePrompt, setDismissedWirePrompt] = useState<string | null>(
    null,
  );
  const [dimensions, setDimensions] = useState<{ cols: number; rows: number }>({
    cols: 80,
    rows: 24,
  });

  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const terminalIdRef = useRef<string | null>(terminalId);
  const termStateRef = useRef<TerminalLifecycle>(termState);
  const mountedRef = useRef(true);
  const lastSeqRef = useRef(0);
  const generationRef = useRef<string | null>(null);
  const lastResizedRef = useRef<{ cols: number; rows: number }>({
    cols: 0,
    rows: 0,
  });
  const writeQueueRef = useRef<string[]>([]);
  const writingRef = useRef(false);
  const flushTimerRef = useRef<number | null>(null);
  const pendingApprovalRef = useRef<PendingApprovalAction | null>(null);
  const sessionDirGrantedForRef = useRef<string | null>(null);
  const resizeBlockedTidRef = useRef<string | null>(null);
  const activeWorkingDirRef = useRef<string>(workingDir);

  terminalIdRef.current = terminalId;
  termStateRef.current = termState;
  activeWorkingDirRef.current = dirInput;

  const updatePendingApproval = useCallback(
    (next: PendingApprovalAction | null) => {
      pendingApprovalRef.current = next;
      setPendingApproval(next);
    },
    [],
  );

  useEffect(() => {
    setDirInput(workingDir);
  }, [workingDir]);

  useEffect(() => {
    if (controlledTerminalId !== undefined && controlledTerminalId !== terminalIdRef.current) {
      setTerminalId(controlledTerminalId ?? null);
    }
  }, [controlledTerminalId]);

  useEffect(() => {
    if (wiredPrompt && wiredPrompt !== dismissedWirePrompt) {
      setDismissedWirePrompt(null);
    }
  }, [wiredPrompt, dismissedWirePrompt]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const showTransientNotice = useCallback((msg: string) => {
    setNoticeText(msg);
    window.setTimeout(() => {
      if (mountedRef.current) {
        setNoticeText((prev) => (prev === msg ? null : prev));
      }
    }, 3200);
  }, []);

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

  // 串口级顺序刷新终端输入队列（支持 409 审批暂停、单飞防重复建票与批准后精确续发）
  const flushWriteQueue = useCallback(
    async (opts?: {
      approvalTicketId?: string;
      decision?: 'allow_once' | 'allow_session_dir';
      approvedBatch?: string;
    }) => {
      if (writingRef.current) return;
      if (!opts?.approvalTicketId && pendingApprovalRef.current) return;
      const tid = terminalIdRef.current;
      if (
        !tid ||
        (writeQueueRef.current.length === 0 && !opts?.approvedBatch)
      ) {
        return;
      }

      writingRef.current = true;
      try {
        let nextTicketId = opts?.approvalTicketId;
        let nextDecision = opts?.decision;
        let exactBatch = opts?.approvedBatch;

        while (
          (exactBatch !== undefined || writeQueueRef.current.length > 0) &&
          mountedRef.current
        ) {
          const activeTid = terminalIdRef.current;
          if (!activeTid) {
            writeQueueRef.current.length = 0;
            break;
          }

          let batch: string;
          if (exactBatch !== undefined && nextDecision !== 'allow_session_dir') {
            batch = exactBatch;
            exactBatch = undefined;
          } else {
            const prefix = exactBatch ?? '';
            exactBatch = undefined;
            batch = prefix + writeQueueRef.current.join('');
            writeQueueRef.current.length = 0;
          }

          if (!batch) continue;

          const usedTicketId = nextTicketId;
          const usedDecision = nextDecision;
          nextTicketId = undefined;
          nextDecision = undefined;

          const res = await codegRpc(
            'terminal_write',
            { terminalId: activeTid, data: batch },
            {
              sessionId: effectiveSessionId,
              ...(usedTicketId ? { approvalTicketId: usedTicketId } : {}),
            },
          );

          if (!mountedRef.current) break;

          if (res.status === 409 && res.approvalRequired) {
            sessionDirGrantedForRef.current = null;
            if (flushTimerRef.current !== null) {
              window.clearTimeout(flushTimerRef.current);
              flushTimerRef.current = null;
            }
            const ticket = res.approvalRequired;
            const lockedBatch = batch;
            updatePendingApproval({
              ticket,
              retry: async (approvedId, decision) => {
                if (decision === 'allow_session_dir') {
                  const grantedRoot = ticket.projectRoot ?? activeWorkingDirRef.current;
                  if (grantedRoot) {
                    sessionDirGrantedForRef.current = normalizeDirKey(grantedRoot);
                    resizeBlockedTidRef.current = null;
                  }
                }
                updatePendingApproval(null);
                await flushWriteQueue({
                  approvalTicketId: approvedId,
                  decision,
                  approvedBatch: lockedBatch,
                });
              },
            });
            break;
          }

          if (!res.ok) {
            setErrorInfo(formatCodegError(res));
            break;
          }

          if (
            usedDecision === 'allow_session_dir' ||
            (!usedTicketId && activeWorkingDirRef.current.trim())
          ) {
            sessionDirGrantedForRef.current = normalizeDirKey(
              activeWorkingDirRef.current,
            );
            resizeBlockedTidRef.current = null;
          }

          setErrorInfo(null);
        }
      } finally {
        writingRef.current = false;
      }
    },
    [effectiveSessionId, updatePendingApproval],
  );

  const enqueueTerminalInput = useCallback(
    (data: string) => {
      if (!terminalIdRef.current || !data) return;
      writeQueueRef.current.push(data);
      if (pendingApprovalRef.current) return;
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
      }
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = null;
        if (!pendingApprovalRef.current) {
          void flushWriteQueue();
        }
      }, 24);
    },
    [flushWriteQueue],
  );

  // 拉取 terminal_snapshot 补齐离线/初次挂载帧
  const syncSnapshot = useCallback(
    async (tid: string, forceReset = false) => {
      const res = await codegRpc<TerminalSnapshotPayload>(
        'terminal_snapshot',
        { terminalId: tid },
        { sessionId: effectiveSessionId },
      );
      if (!mountedRef.current || terminalIdRef.current !== tid) return;

      if (!res.ok) {
        if (res.status === 403) {
          setErrorInfo(formatCodegError(res));
        }
        return;
      }

      const snap = res.data;
      if (!snap || typeof snap !== 'object') return;
      if (snap.exists === false) {
        setTermState('exited');
        setTerminalId(null);
        onTerminalIdChange?.(null);
        return;
      }

      const term = termRef.current;
      const snapSeq = typeof snap.seq === 'number' ? snap.seq : 0;
      const snapGen = typeof snap.generation === 'string' ? snap.generation : null;
      const genChanged = Boolean(
        snapGen && generationRef.current && snapGen !== generationRef.current,
      );

      if (term && (forceReset || genChanged || snapSeq > lastSeqRef.current)) {
        if (forceReset || genChanged || lastSeqRef.current === 0) {
          term.reset();
        }
        if (typeof snap.data === 'string' && snap.data.length > 0) {
          if (!forceReset && !genChanged && lastSeqRef.current > 0) {
            term.reset();
          }
          writeTerminalOutput(term, snap.data);
        }
      }

      if (snapGen) generationRef.current = snapGen;
      if (snapSeq > lastSeqRef.current || forceReset || genChanged) {
        lastSeqRef.current = snapSeq;
      }

      if (snap.alive === false) {
        setTermState('exited');
        setExitCode(typeof snap.exit_code === 'number' ? snap.exit_code : 0);
      } else {
        setTermState('running');
        setExitCode(null);
      }
    },
    [effectiveSessionId, onTerminalIdChange],
  );

  // 同步当前 xterm 列行至后端 PTY
  const syncTerminalSize = useCallback(async () => {
    const term = termRef.current;
    const fitAddon = fitAddonRef.current;
    const host = hostRef.current;
    if (!term || !fitAddon || !host) return;
    if (host.clientWidth < 48 || host.clientHeight < 48) return;

    try {
      fitAddon.fit();
    } catch {
      return;
    }

    const cols = Math.max(20, term.cols);
    const rows = Math.max(4, term.rows);
    setDimensions((prev) =>
      prev.cols === cols && prev.rows === rows ? prev : { cols, rows },
    );

    const tid = terminalIdRef.current;
    if (!tid || termStateRef.current !== 'running') return;
    if (pendingApprovalRef.current) return;
    if (resizeBlockedTidRef.current === tid) return;

    const currentDirKey = normalizeDirKey(activeWorkingDirRef.current);
    if (
      !currentDirKey ||
      sessionDirGrantedForRef.current !== currentDirKey
    ) {
      return;
    }

    if (
      lastResizedRef.current.cols === cols &&
      lastResizedRef.current.rows === rows
    ) {
      return;
    }
    lastResizedRef.current = { cols, rows };

    try {
      const res = await codegRpc(
        'terminal_resize',
        { terminalId: tid, cols, rows },
        { sessionId: effectiveSessionId },
      );
      if (!res.ok && (res.status === 409 || res.status === 403)) {
        resizeBlockedTidRef.current = tid;
        if (res.status === 409) {
          sessionDirGrantedForRef.current = null;
        }
      }
    } catch {
      // 网络抖动静默容错
    }
  }, [effectiveSessionId]);

  // 挂载真实 @xterm/xterm + FitAddon + 防抖 ResizeObserver
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily:
        'ui-monospace, "Cascadia Code", "SFMono-Regular", Menlo, Consolas, monospace',
      fontSize: compact ? 12 : 12.5,
      lineHeight: 1.38,
      letterSpacing: 0,
      scrollback: 4000,
      allowProposedApi: false,
      theme: FLEXOKI_DARK_XTERM_THEME,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const dataDisposable = term.onData((chunk) => {
      if (!terminalIdRef.current || termStateRef.current !== 'running') return;
      if (isAutoTerminalProtocolReport(chunk)) return;
      enqueueTerminalInput(chunk);
    });

    const initFitTimer = window.setTimeout(() => {
      void syncTerminalSize();
    }, 60);

    let resizeTimer: number | null = null;
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (resizeTimer !== null) window.clearTimeout(resizeTimer);
            resizeTimer = window.setTimeout(() => {
              resizeTimer = null;
              void syncTerminalSize();
            }, 120);
          })
        : null;
    ro?.observe(host);

    return () => {
      window.clearTimeout(initFitTimer);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      ro?.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [compact, enqueueTerminalInput, syncTerminalSize]);

  // 订阅 PTY 实时输出与退出频道，同时补齐离线快照
  useEffect(() => {
    if (!terminalId) return;

    const outChannel = `terminal://output/${terminalId}`;
    const exitChannel = `terminal://exit/${terminalId}`;

    const unsubscribe = subscribeCodegChannel(
      [outChannel, exitChannel],
      (frame) => {
        if (!mountedRef.current || terminalIdRef.current !== terminalId) return;

        if (frame.channel === outChannel) {
          const payload = frame.payload as TerminalOutputPayload | null;
          if (!payload || typeof payload.data !== 'string') return;
          if (
            typeof payload.generation === 'string' &&
            payload.generation !== generationRef.current
          ) {
            generationRef.current = payload.generation;
            lastSeqRef.current = 0;
          }
          const prevSeq = lastSeqRef.current;
          if (typeof payload.seq === 'number') {
            if (payload.seq <= prevSeq) return;
            lastSeqRef.current = payload.seq;
            if (prevSeq === 0 && payload.seq > 1) {
              void syncSnapshot(terminalId, true);
              return;
            }
          }
          writeTerminalOutput(termRef.current, payload.data);
          return;
        }

        if (frame.channel === exitChannel) {
          const payload = frame.payload as {
            exit_code?: number;
            exitCode?: number;
          } | null;
          const code =
            typeof payload?.exit_code === 'number'
              ? payload.exit_code
              : typeof payload?.exitCode === 'number'
                ? payload.exitCode
                : null;
          setExitCode(code);
          setTermState('exited');
          termRef.current?.write(
            `\r\n\x1b[38;2;135;133;128m[终端进程已退出${code !== null ? `，退出码 ${code}` : ''}]\x1b[0m\r\n`,
          );
        }
      },
    );

    void syncSnapshot(terminalId, false);
    const catchup450Timer = window.setTimeout(() => {
      if (
        mountedRef.current &&
        terminalIdRef.current === terminalId &&
        lastSeqRef.current === 0
      ) {
        void syncSnapshot(terminalId, false);
      }
    }, 450);
    const catchup1200Timer = window.setTimeout(() => {
      if (
        mountedRef.current &&
        terminalIdRef.current === terminalId &&
        lastSeqRef.current === 0
      ) {
        void syncSnapshot(terminalId, false);
      }
    }, 1200);
    const sizeTimer = window.setTimeout(() => {
      void syncTerminalSize();
    }, 120);

    return () => {
      window.clearTimeout(catchup450Timer);
      window.clearTimeout(catchup1200Timer);
      window.clearTimeout(sizeTimer);
      unsubscribe();
    };
  }, [terminalId, syncSnapshot, syncTerminalSize]);

  // 按需一键唤醒引擎
  const handleWakeEngine = useCallback(async () => {
    if (wakingEngine) return;
    setWakingEngine(true);
    setErrorInfo(null);
    if (!terminalIdRef.current) setTermState('waking');
    try {
      const st = await startBridge();
      if (!mountedRef.current) return;
      if (st.state === 'ready') {
        if (!terminalIdRef.current) setTermState('idle');
        showTransientNotice('Codeg 引擎已就绪');
      } else {
        setTermState('error');
        setErrorInfo(formatCodegError(st.lastError || '引擎启动失败'));
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setTermState('error');
      setErrorInfo(
        formatCodegError(err instanceof Error ? err.message : String(err)),
      );
    } finally {
      if (mountedRef.current) setWakingEngine(false);
    }
  }, [wakingEngine, startBridge, showTransientNotice]);

  // 启动或重启 PTY 终端（支持审批通过后自动带票据重试）
  const spawnTerminal = useCallback(
    async (
      rawDir?: string,
      approvalTicketId?: string,
      overrideInitialCommand?: string,
      approvalDecision?: 'allow_once' | 'allow_session_dir',
    ): Promise<string | null> => {
      const targetDir = commitWorkingDir(rawDir ?? dirInput);
      if (!targetDir) {
        setErrorInfo({
          kind: 'general',
          title: '请先输入外部项目目录',
          detail: '例如 D:\\Projects\\my-app（不可指向 D:\\BaiJing 内核目录）。',
        });
        return null;
      }

      if (!approvalTicketId && pendingApprovalRef.current) {
        return null;
      }

      setErrorInfo(null);
      setTermState('starting');
      setExitCode(null);

      const cmdToRun = (overrideInitialCommand ?? initialCommand ?? '').trim();
      const params: Record<string, unknown> = { workingDir: targetDir };
      if (cmdToRun) {
        params.initialCommand = cmdToRun;
      }

      const res = await codegRpc<string | { terminalId?: string; id?: string }>(
        'terminal_spawn',
        params,
        {
          sessionId: effectiveSessionId,
          ...(approvalTicketId ? { approvalTicketId } : {}),
        },
      );
      if (!mountedRef.current) return null;

      if (res.status === 409 && res.approvalRequired) {
        sessionDirGrantedForRef.current = null;
        setTermState(terminalIdRef.current ? 'running' : 'idle');
        const ticket = res.approvalRequired;
        updatePendingApproval({
          ticket,
          retry: async (approvedId, decision) => {
            if (decision === 'allow_session_dir') {
              sessionDirGrantedForRef.current = normalizeDirKey(
                ticket.projectRoot ?? targetDir,
              );
              resizeBlockedTidRef.current = null;
            }
            updatePendingApproval(null);
            await spawnTerminal(
              targetDir,
              approvedId,
              overrideInitialCommand,
              decision,
            );
          },
        });
        return null;
      }

      if (!res.ok) {
        setTermState('error');
        setErrorInfo(formatCodegError(res));
        void refreshBridgeStatus();
        return null;
      }

      const newId = extractStringId(res.data, [
        'terminalId',
        'terminal_id',
        'id',
      ]);
      if (!newId) {
        setTermState('error');
        setErrorInfo({
          kind: 'general',
          title: '未获取到终端标识',
          detail: '引擎未返回有效的 terminalId，请重试。',
        });
        return null;
      }

      if (approvalDecision === 'allow_session_dir' || !approvalTicketId) {
        sessionDirGrantedForRef.current = normalizeDirKey(targetDir);
        resizeBlockedTidRef.current = null;
      } else {
        resizeBlockedTidRef.current = null;
      }

      lastSeqRef.current = 0;
      generationRef.current = null;
      lastResizedRef.current = { cols: 0, rows: 0 };
      writeQueueRef.current.length = 0;
      termRef.current?.reset();

      terminalIdRef.current = newId;
      termStateRef.current = 'running';
      setTerminalId(newId);
      onTerminalIdChange?.(newId);
      setTermState('running');
      void refreshBridgeStatus();
      window.setTimeout(() => {
        termRef.current?.focus();
        void syncTerminalSize();
      }, 90);
      return newId;
    },
    [
      commitWorkingDir,
      dirInput,
      effectiveSessionId,
      initialCommand,
      onTerminalIdChange,
      refreshBridgeStatus,
      syncTerminalSize,
      updatePendingApproval,
    ],
  );

  // 关闭当前终端进程（带审批容错）
  const killTerminal = useCallback(
    async (approvalTicketId?: string) => {
      const tid = terminalIdRef.current;
      if (!tid) return;
      if (!approvalTicketId && pendingApprovalRef.current) return;
      const res = await codegRpc(
        'terminal_kill',
        { terminalId: tid },
        {
          sessionId: effectiveSessionId,
          ...(approvalTicketId ? { approvalTicketId } : {}),
        },
      );
      if (!mountedRef.current) return;

      if (res.status === 409 && res.approvalRequired) {
        sessionDirGrantedForRef.current = null;
        const ticket = res.approvalRequired;
        updatePendingApproval({
          ticket,
          retry: async (approvedId, decision) => {
            if (decision === 'allow_session_dir' && ticket.projectRoot) {
              sessionDirGrantedForRef.current = normalizeDirKey(ticket.projectRoot);
            }
            updatePendingApproval(null);
            await killTerminal(approvedId);
          },
        });
        return;
      }

      if (!res.ok) {
        setErrorInfo(formatCodegError(res));
        return;
      }

      writeQueueRef.current.length = 0;
      setTerminalId(null);
      onTerminalIdChange?.(null);
      setTermState('idle');
      setExitCode(null);
      termRef.current?.write(
        '\r\n\x1b[38;2;135;133;128m[终端已关闭]\x1b[0m\r\n',
      );
      void refreshBridgeStatus();
    },
    [effectiveSessionId, onTerminalIdChange, refreshBridgeStatus, updatePendingApproval],
  );

  // 全局急停：立即可达、无需审批
  const handleEmergencyStop = useCallback(async () => {
    if (emergencyBusy) return;
    setEmergencyBusy(true);
    updatePendingApproval(null);
    sessionDirGrantedForRef.current = null;
    resizeBlockedTidRef.current = null;
    writeQueueRef.current.length = 0;
    try {
      const res = await triggerEmergencyStop();
      if (!mountedRef.current) return;
      setTerminalId(null);
      onTerminalIdChange?.(null);
      setTermState('stopped');
      setExitCode(null);
      termRef.current?.write(
        '\r\n\x1b[38;2;209;77;65m[已触发急停，终端进程与待审操作已中止]\x1b[0m\r\n',
      );
      showTransientNotice(
        `已急停：终止 ${res.killedTerminals.length} 个终端，撤销 ${res.cancelledTickets} 条审批`,
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorInfo(
        formatCodegError(err instanceof Error ? err.message : String(err)),
      );
    } finally {
      if (mountedRef.current) setEmergencyBusy(false);
    }
  }, [
    emergencyBusy,
    triggerEmergencyStop,
    onTerminalIdChange,
    showTransientNotice,
    updatePendingApproval,
  ]);

  // 发送来自画布连线的命令
  const handleRunWiredCommand = useCallback(async () => {
    const cmd = wiredPrompt?.trim();
    if (!cmd) return;
    setDismissedWirePrompt(wiredPrompt ?? null);
    if (!terminalIdRef.current || termStateRef.current !== 'running') {
      await spawnTerminal(dirInput, undefined, cmd);
      return;
    }
    enqueueTerminalInput(`${cmd}\r`);
    termRef.current?.focus();
  }, [wiredPrompt, spawnTerminal, dirInput, enqueueTerminalInput]);

  const statusMeta = STATUS_META[termState];
  const engineStopped = bridgeStatus?.state === 'stopped';
  const showWiredBanner = Boolean(
    wiredPrompt?.trim() && wiredPrompt !== dismissedWirePrompt,
  );
  const badgeText = `${statusMeta.label}${
    termState === 'exited' && exitCode !== null ? ` ${exitCode}` : ''
  }`;

  return (
    <CanvasGlassSurface
      zoom={effectiveZoom}
      moving={effectiveMoving}
      forceOff={glassForceOff}
      data-codeg-node="terminal"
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
        {/* 精密轨道顶栏：空白处承接唯一画布拖动手柄 */}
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
                color: '#DA702C',
              }}
            >
              <TerminalIcon className="h-3.5 w-3.5" />
            </span>
            <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              终端
            </span>
            <GlassBadge
              speed={statusMeta.pulse ? 0.55 : 0.25}
              tint={0.82}
              className={`!h-[20px] !w-[68px] shrink-0 !text-[10.5px] ${statusMeta.badgeClass}`}
            >
              {badgeText}
            </GlassBadge>
          </div>

          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            onMouseDown={stopCanvasEvent}
            className="flex shrink-0 items-center gap-1"
          >
            <GlassButtonGroup
              size="sm"
              material="clear"
              aria-label="终端工程控制"
              className="!p-0.5"
            >
              {engineStopped && !terminalId && (
                <GlassButtonGroupItem
                  disabled={wakingEngine}
                  onClick={() => void handleWakeEngine()}
                  title="按需静默拉起本地 Codeg 引擎"
                  className="!h-6.5 !px-2 !text-[11px] text-[var(--accent-blue)]"
                >
                  {wakingEngine ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Zap className="h-3 w-3" />
                  )}
                  <span>唤醒</span>
                </GlassButtonGroupItem>
              )}

              {terminalId && (
                <>
                  <GlassButtonGroupItem
                    onClick={() => termRef.current?.clear()}
                    title="清空屏幕显示"
                    className="!h-6.5 !px-2 !text-[11px]"
                  >
                    <Eraser className="h-3 w-3" />
                    {!compact && <span>清屏</span>}
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem
                    onClick={() => void syncSnapshot(terminalId, true)}
                    title="拉取终端快照补齐断线帧"
                    className="!h-6.5 !px-2 !text-[11px]"
                  >
                    <RefreshCw className="h-3 w-3" />
                    {!compact && <span>补帧</span>}
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem
                    onClick={() => void killTerminal()}
                    title="关闭当前终端会话"
                    className="!h-6.5 !px-2 !text-[11px]"
                  >
                    <Power className="h-3 w-3" />
                    {!compact && <span>关闭</span>}
                  </GlassButtonGroupItem>
                </>
              )}

              {(terminalId || (engineStopped && !terminalId)) && (
                <GlassButtonGroupSeparator />
              )}

              <GlassButtonGroupItem
                disabled={emergencyBusy}
                onClick={() => void handleEmergencyStop()}
                title="立即终止全部 Codeg 运行中终端与待审操作"
                className="!h-6.5 !px-2 !text-[11px] text-[#D14D41]"
              >
                {emergencyBusy ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <OctagonX className="h-3 w-3" />
                )}
                <span>急停</span>
              </GlassButtonGroupItem>

              {onClose && (
                <GlassButtonGroupItem
                  onClick={onClose}
                  title="移除此终端卡"
                  aria-label="移除此终端卡"
                  className="!h-6.5 !min-w-6.5 !px-1.5"
                >
                  <X className="h-3.5 w-3.5" />
                </GlassButtonGroupItem>
              )}
            </GlassButtonGroup>
          </div>
        </div>

        {/* 目录设置与液态玻璃启动行 */}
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
                  void spawnTerminal(dirInput);
                }
              }}
              aria-label="终端外部目录"
              placeholder="输入外部项目路径，例如 D:\Projects\demo"
              className="!h-8 !w-full font-mono !text-[12px]"
            />
          </div>

          <GlassActionButton
            size="sm"
            material="tinted"
            resetAfter={900}
            pendingLabel="启动中"
            successLabel="运行中"
            disabled={termState === 'starting'}
            onAction={() => spawnTerminal(dirInput)}
            className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
          >
            {terminalId ? '重启' : '启动终端'}
          </GlassActionButton>
        </div>

        {/* 连线指令快捷条 */}
        {showWiredBanner && (
          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            className="flex shrink-0 items-center justify-between gap-2 border-b border-rail bg-[var(--accent-blue-soft)] px-3.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
              <span className="truncate font-mono">{wiredPrompt}</span>
            </div>
            <GlassButtonGroup size="sm" material="clear" aria-label="连线命令操作" className="!p-0.5">
              <GlassButtonGroupItem
                onClick={() => void handleRunWiredCommand()}
                className="!h-6 !px-2 !text-[11px]"
              >
                发送至终端
              </GlassButtonGroupItem>
              <GlassButtonGroupItem
                onClick={() => setDismissedWirePrompt(wiredPrompt ?? null)}
                aria-label="忽略连线指令"
                className="!h-6 !min-w-6 !px-1"
              >
                <X className="h-3 w-3" />
              </GlassButtonGroupItem>
            </GlassButtonGroup>
          </div>
        )}

        {/* 安全护栏 403 或运行报错温和提示条 */}
        {errorInfo && (
          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            className="flex shrink-0 items-start gap-2 border-b border-rail px-3.5 py-2 text-[12px]"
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
            {errorInfo.kind === 'engine_offline' && (
              <GlassButton
                size="sm"
                material="tinted"
                onClick={() => void handleWakeEngine()}
                className="!h-6.5 !px-2.5 !text-[11px] bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
              >
                唤醒引擎
              </GlassButton>
            )}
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

        {/* Flexoki 纸墨暗墨真 PTY 终端视窗 */}
        <div
          data-no-canvas-drag="true"
          onPointerDown={stopCanvasEvent}
          onMouseDown={stopCanvasEvent}
          onWheel={stopCanvasEvent}
          className="relative flex min-h-0 flex-1 flex-col bg-[var(--bg-surface)] p-2"
        >
          <div className="flexoki-code-surface baijing-xterm-host relative min-h-[180px] flex-1 overflow-hidden rounded-[8px]">
            <div
              ref={hostRef}
              onClick={() => termRef.current?.focus()}
              className="h-full w-full"
            />

            {/* 未启动时的极净空态引导（覆盖在暗墨底上，不破坏 xterm 挂载） */}
            {!terminalId && termState !== 'starting' && (
              <div
                className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 px-6 text-center"
                style={{
                  background:
                    'linear-gradient(180deg, rgba(16,15,15,0.88) 0%, rgba(28,27,26,0.94) 100%)',
                  color: '#CECDC3',
                }}
              >
                <div
                  className="flex h-10 w-10 items-center justify-center border border-[#282726]"
                  style={{
                    backgroundColor: '#1C1B1A',
                    color: '#DA702C',
                  }}
                >
                  <TerminalIcon className="h-5 w-5" />
                </div>
                <div className="space-y-1">
                  <p className="text-[13px] font-medium" style={{ color: '#FFFCF0' }}>
                    {termState === 'stopped'
                      ? '终端已急停，随时可重新启动'
                      : '指向任意外部项目目录即可拉起原生 PTY 终端'}
                  </p>
                  <p className="text-[11.5px]" style={{ color: '#878580' }}>
                    {engineStopped
                      ? 'Codeg 处于按需休眠态，点击启动将在 1 秒内无黑窗拉起'
                      : '支持彩色输出、快捷键交互、断线补帧与随时急停'}
                  </p>
                </div>
                <GlassButton
                  size="sm"
                  material="tinted"
                  icon={<Play className="h-3.5 w-3.5" />}
                  iconPosition="start"
                  onClick={() => void spawnTerminal(dirInput)}
                  className="mt-1 bg-[#DA702C] text-[#100F0F]"
                >
                  启动终端
                </GlassButton>
              </div>
            )}
          </div>

          {/* 底部微排印状态条 */}
          <div className="mt-1.5 flex shrink-0 items-center justify-between gap-2 px-1 text-[11px] text-[var(--text-tertiary)]">
            <span className="truncate">
              {noticeText
                ? noticeText
                : terminalId
                  ? `会话 #${terminalId.slice(0, 8)}`
                  : bridgeStatus?.state === 'ready'
                    ? `Codeg v${bridgeStatus.version ?? '0.52'} 就绪`
                    : '按需引擎待命'}
            </span>
            <span className="tabular-nums shrink-0 font-mono">
              {dimensions.cols}×{dimensions.rows}
            </span>
          </div>
        </div>
      </RailPanel>

      {/* 页内 Liquid Glass 审批胶囊：脱离卡片高度流轻浮于节点正下方，不压扁终端视窗也不锁死画布 */}
      <ApprovalCapsule
        ticket={pendingApproval?.ticket ?? null}
        compact={compact}
        origin="top"
        className="absolute top-full right-0 left-0 z-40 mt-2"
        onApproved={(ticketId, decision) =>
          pendingApproval?.retry(ticketId, decision)
        }
        onDenied={() => {
          updatePendingApproval(null);
          writeQueueRef.current.length = 0;
          showTransientNotice('已拒绝该终端操作');
        }}
        onDismiss={() => updatePendingApproval(null)}
      />
    </CanvasGlassSurface>
  );
}

export default TerminalNode;
