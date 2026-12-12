import React, { Activity, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { RotateCcw, Upload } from 'lucide-react';
import { prewarmGlassFrost, useExcludeGlassOutputFromBackdrops } from '@/lib/liquid-glass-bridge';
import {
  GlassBadge,
  GlassButton,
  GlassToaster,
  RailPanel,
  sweepFrom,
  sweepPage,
  toast as glassToast,
  useSyncLiquidGlassTheme,
} from '@/lib/glass';
import {
  approveJob,
  bulkUpsertCollectionDocs,
  captureDesktopScreen,
  deleteEchoItem,
  deleteJob,
  exportModulePkg,
  getBuildStatus,
  getConfig,
  getKV,
  getShellInfo,
  getUnifiedModels,
  getUsage,
  importModulePkg,
  listAgents,
  listJobs,
  putKV,
  rollbackLatestSnapshot,
  socket,
  startHeartbeat,
  uploadBlob,
  type WsStatus,
} from './lib/api';
import { useCodegApprovals } from './lib/codeg';
import {
  BRAIN_DISPLAY_NAMES,
  buildModelFamilies,
  findActiveModelFamily,
} from './lib/modelFamilies';
import {
  ACTIVE_SPACE_KV_KEY,
  DEFAULT_SPACE_ID,
  MAX_BLUEPRINT_BYTES,
  SPACES_KV_KEY,
  buildSanitizedBlueprint,
  createDefaultSpace,
  createSpaceRecord,
  getSpaceBreadcrumbChain,
  getSpaceStorageKeys,
  normalizeSpacesList,
  parseBlueprintJson,
  summarizeSubCanvasNodes,
  triggerBlueprintDownload,
  type CanvasSpace,
} from './lib/spaces';
import type {
  AgentProfile,
  AppConfig,
  Attachment,
  BuildPhase,
  CaptureScreenResult,
  JobSchedule,
  LightboxImageItem,
  PointTarget,
  QuarantinedModuleInfo,
  ScheduledJob,
  ThemeTrack,
  UnifiedModelsResponse,
  UsageReport,
  WsMessage,
} from './lib/types';
import { useKV } from './lib/useKV';
import {
  DEFAULT_VIEWPORT,
  InfiniteCanvas,
  SEMANTIC_LOD_ZOOM,
  agentToLegacyAvatarVariant,
  createCanvasNodeId,
  getAgentShortModelLabel,
  resolveAgentForCanvasNode,
  shouldGrowWidgetFromPrompt,
  shouldShowInspirationPills,
  type BotCardNode,
  type CanvasNode,
  type CanvasNodeRenderContext,
  type CanvasWire,
  type CodegCanvasNode,
  type ImageNode,
  type InfiniteCanvasHandle,
  type ModuleCanvasNode,
  type ViewportState,
} from './canvas';
import { modules } from './modules/registry';
import {
  AcpAgentNode,
  ApprovalCapsule,
  TerminalNode,
  WorktreeDiffNode,
} from './modules/codeg';
import { BotStudioView } from './components/BotStudioView';
import {
  BottomSummonBar,
  type InspirationActionKind,
  type RouteTargetOption,
} from './components/BottomSummonBar';
import { CanvasTopBar, type WorkspaceMode } from './components/CanvasTopBar';
import { ImageLightbox } from './components/ImageLightbox';
import type { MemoryCanvasPayload } from './components/MemoryDrawer';
import { ModelPickerPopover, type AnchorRect } from './components/ModelPickerPopover';
import { CompanionModuleHost, ModuleFrame } from './components/ModuleFrame';
import { ScreenCaptureModal } from './components/ScreenCaptureModal';
import { SessionDrawer } from './components/SessionDrawer';
import { SettingsPage, type SettingsNavKey } from './components/SettingsPage';
import { SnapshotDrawer } from './components/SnapshotDrawer';
import { StatusLogsDrawer } from './components/StatusLogsDrawer';

type OpenDrawer = 'status' | 'snapshot' | 'sessions' | 'model-picker' | null;

interface LightboxState {
  open: boolean;
  images: LightboxImageItem[];
  index: number;
}

interface ThemePrefs {
  track: ThemeTrack;
  followSystem: boolean;
}

interface SubSpaceDigest {
  childCount: number;
  summary: string;
  previewTitles: string[];
}

const THEME_LOCAL_KEY = 'baijing:themeTrack';
const FOLLOW_SYSTEM_LOCAL_KEY = 'baijing:followSystemTheme';
const THEME_KV_KEY = 'baijing:theme_prefs_v1';

function readInitialThemePrefs(): ThemePrefs {
  if (typeof window === 'undefined') return { track: 'porcelain', followSystem: false };
  try {
    const rawTrack = localStorage.getItem(THEME_LOCAL_KEY);
    const track: ThemeTrack =
      rawTrack === 'flexoki-light' || rawTrack === 'flexoki-dark' ? rawTrack : 'porcelain';
    const followSystem = localStorage.getItem(FOLLOW_SYSTEM_LOCAL_KEY) === '1';
    return { track, followSystem };
  } catch {
    return { track: 'porcelain', followSystem: false };
  }
}

function readSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function formatJobSchedule(s: JobSchedule): string {
  if (s.kind === 'daily') return `每天 ${s.time}`;
  if (s.kind === 'monthly') return `每月 ${s.day} 日 ${s.time}`;
  if (s.kind === 'interval') return `每 ${s.everyMinutes} 分钟`;
  return '单次定时';
}

function isModulePackageFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return lower.endsWith('.baijing-mod.json') || lower.endsWith('.dabaike-mod.json');
}

function composeSessionPromptWithAttachments(text: string, attachments: Attachment[]): string {
  const clean = text.trim();
  if (attachments.length === 0) return clean;
  const attachmentLines = attachments.map((att) => {
    const refUrl = att.url || att.dataUrl || '';
    if (att.kind === 'image' && refUrl) {
      return `![${att.name || '图片附件'}](${refUrl})`;
    }
    return refUrl ? `[附件：${att.name}](${refUrl})` : `[附件：${att.name}]`;
  });
  return [clean || '请结合以下附件内容进行分析与协助：', ...attachmentLines]
    .filter(Boolean)
    .join('\n\n');
}

export function App() {
  useExcludeGlassOutputFromBackdrops();
  // 桥接白境双轨皮肤（porcelain / flexoki-light / flexoki-dark）与 WebGL2 Liquid Glass 光学引擎明暗态
  useSyncLiquidGlassTheme();

  const canvasRef = useRef<InfiniteCanvasHandle | null>(null);

  // 基础系统状态
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [, setConfigLoaded] = useState(false);
  const [unifiedModels, setUnifiedModels] = useState<UnifiedModelsResponse | null>(null);
  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [wsStatus, setWsStatus] = useState<WsStatus>('open');

  // 顶栏工作模式：画布 | Bot + 整页设置态
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>('canvas');
  const deferredWorkspaceMode = useDeferredValue(workspaceMode);
  const [botStudioVisited, setBotStudioVisited] = useState(false);
  const [settingsVisited, setSettingsVisited] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const botStudioVisible = !settingsOpen && workspaceMode === 'bot' && deferredWorkspaceMode === 'bot';
  const canvasChromeVisible = !settingsOpen && workspaceMode === 'canvas' && deferredWorkspaceMode === 'canvas';
  const [settingsNav, setSettingsNav] = useState<SettingsNavKey>('providers');
  const [settingsProviderId, setSettingsProviderId] = useState<string | undefined>(undefined);

  // 多空间画布（横向平行 + 纵向嵌套子画布，显式读取状态机 + 持久化确认，绝不在目录未读完时新建覆写历史空间）
  const [spaces, setSpaces] = useState<CanvasSpace[]>(() => [createDefaultSpace()]);
  const [activeSpaceId, setActiveSpaceId] = useState<string>(DEFAULT_SPACE_ID);
  const [spacesStatus, setSpacesStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [spacesBusy, setSpacesBusy] = useState(false);
  const [subSpaceDigestMap, setSubSpaceDigestMap] = useState<Record<string, SubSpaceDigest>>({});
  const spacesRef = useRef<CanvasSpace[]>(spaces);
  spacesRef.current = spaces;
  const activeSpaceIdRef = useRef<string>(activeSpaceId);
  activeSpaceIdRef.current = activeSpaceId;
  const spacesBusyRef = useRef(false);

  const activeSpace = useMemo(
    () => spaces.find((s) => s.id === activeSpaceId) ?? spaces[0] ?? createDefaultSpace(),
    [spaces, activeSpaceId]
  );

  // 当前画布水合与加载错误状态（未就绪或读取失败时禁止依赖完整快照的导出/覆写导入）
  const [canvasHydration, setCanvasHydration] = useState<{
    spaceId: string;
    hydrated: boolean;
    error: string | null;
  }>({ spaceId: DEFAULT_SPACE_ID, hydrated: false, error: null });

  const loadSpacesDirectory = useCallback(async () => {
    setSpacesStatus('loading');
    try {
      const [spacesRes, activeRes] = await Promise.all([
        getKV<CanvasSpace[]>(SPACES_KV_KEY),
        getKV<string>(ACTIVE_SPACE_KV_KEY),
      ]);
      const normalized = spacesRes.found
        ? normalizeSpacesList(spacesRes.value)
        : [createDefaultSpace()];
      const nextActiveId =
        activeRes.found &&
        typeof activeRes.value === 'string' &&
        normalized.some((s) => s.id === activeRes.value)
          ? activeRes.value
          : DEFAULT_SPACE_ID;
      spacesRef.current = normalized;
      activeSpaceIdRef.current = nextActiveId;
      setSpaces(normalized);
      setActiveSpaceId(nextActiveId);
      setSpacesStatus('ready');
    } catch {
      setSpacesStatus('error');
    }
  }, []);

  useEffect(() => {
    void loadSpacesDirectory();
  }, [loadSpacesDirectory]);

  // 画布实时镜像与底部召唤路由（默认 'auto' 直连唯一主脑）
  const [canvasNodes, setCanvasNodes] = useState<CanvasNode[]>([]);
  const viewportRef = useRef<ViewportState>(DEFAULT_VIEWPORT);
  const [inSemanticLod, setInSemanticLod] = useState(DEFAULT_VIEWPORT.zoom < SEMANTIC_LOD_ZOOM);
  const handleViewportChange = useCallback((next: ViewportState) => {
    const wasInSemanticLod = viewportRef.current.zoom < SEMANTIC_LOD_ZOOM;
    const nextInSemanticLod = next.zoom < SEMANTIC_LOD_ZOOM;
    viewportRef.current = next;
    if (wasInSemanticLod !== nextInSemanticLod) setInSemanticLod(nextInSemanticLod);
  }, []);
  const [runningCount, setRunningCount] = useState(0);
  const [selectedRouteId, setSelectedRouteId] = useState<string>('auto');

  // 构建与自愈状态
  const [buildPhase, setBuildPhase] = useState<BuildPhase>('idle');
  const [buildDurationMs, setBuildDurationMs] = useState<number | null>(null);
  const [healAttempt, setHealAttempt] = useState(0);
  const [quarantinedModules, setQuarantinedModules] = useState<QuarantinedModuleInfo[]>([]);
  const quarantinedCount = quarantinedModules.length;
  const [hotkeyConflict, setHotkeyConflict] = useState(false);

  // @点我微调锁定目标 & 白纸灵感胶囊态
  const [lockedPointTarget, setLockedPointTarget] = useState<PointTarget | null>(null);
  const [bottomExternalDraft, setBottomExternalDraft] = useState<{
    id: string;
    text: string;
    focus?: boolean;
  } | null>(null);
  const [bottomHasDraft, setBottomHasDraft] = useState(false);
  const [canvasUndoHost, setCanvasUndoHost] = useState<HTMLDivElement | null>(null);
  const [inspirationDismissed, setInspirationDismissed] = useState(false);

  // 抽屉状态（实时状态日志 / 快照时光机 / 历史会话 / 快捷模型浮层）
  const [openDrawer, setOpenDrawer] = useState<OpenDrawer>(null);
  const [modelPickerRect, setModelPickerRect] = useState<AnchorRect | null>(null);
  const [sessionRefreshTick, setSessionRefreshTick] = useState(0);
  const [memoryRefreshTick, setMemoryRefreshTick] = useState(0);
  const [snapshotRefreshTick, setSnapshotRefreshTick] = useState(0);

  // 图片灯箱与桌面框选截屏
  const [lightbox, setLightbox] = useState<LightboxState>({ open: false, images: [], index: 0 });
  const [capturingScreen, setCapturingScreen] = useState(false);
  const [screenCapture, setScreenCapture] = useState<CaptureScreenResult | null>(null);

  // Alt 点哪改哪 + 休眠模块
  const [altPressed, setAltPressed] = useState(false);
  const [rawSleepingIds, setSleepingIds] = useKV<string[]>('__sleeping_modules', []);
  const hiddenModuleIds = useMemo(
    () => (Array.isArray(rawSleepingIds) ? rawSleepingIds.filter((id) => modules.some((m) => m.id === id)) : []),
    [rawSleepingIds]
  );
  const moduleErrorsRef = useRef<Set<string>>(new Set());

  // 双轨皮肤（默认冷苹果银白 porcelain + 可在设置页切换 Flexoki 暖纸/暗墨）
  const initialThemePrefs = useMemo(() => readInitialThemePrefs(), []);
  const [themePrefs, setThemePrefs] = useKV<ThemePrefs>(THEME_KV_KEY, initialThemePrefs);
  const [systemDark, setSystemDark] = useState<boolean>(() => readSystemPrefersDark());

  // 定时任务审批与全局轻提示（接入 WebGL2 GlassToaster + 记忆一键撤销 Action）
  const [scheduledJobs, setScheduledJobs] = useState<ScheduledJob[]>([]);
  const [draggingModPkg, setDraggingModPkg] = useState(false);
  const buildOkTimerRef = useRef<number | null>(null);
  const undoMemoryRef = useRef<(ids: string[]) => Promise<void>>(async () => {});

  // 第 6 根水电管审批订阅（仅兜底待审批票据，绝不主动唤醒 Codeg）
  const codegApprovals = useCodegApprovals();

  const effectiveTheme = useMemo<ThemeTrack>(() => {
    const track: ThemeTrack =
      themePrefs?.track === 'flexoki-light' || themePrefs?.track === 'flexoki-dark'
        ? themePrefs.track
        : 'porcelain';
    if (themePrefs?.followSystem) {
      return systemDark ? 'flexoki-dark' : track === 'flexoki-light' ? 'flexoki-light' : 'porcelain';
    }
    return track;
  }, [themePrefs, systemDark]);

  // 监听 Windows 系统深浅色变化
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    setSystemDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // 应用并持久化皮肤轨到 document.documentElement.dataset.theme（同步驱动 useSyncLiquidGlassTheme）
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = effectiveTheme;
      document.documentElement.classList.toggle('dark', effectiveTheme === 'flexoki-dark');
    }
    try {
      const track = themePrefs?.track ?? 'porcelain';
      localStorage.setItem(THEME_LOCAL_KEY, track);
      localStorage.setItem(FOLLOW_SYSTEM_LOCAL_KEY, themePrefs?.followSystem ? '1' : '0');
    } catch {
      /* ignore storage restrictions */
    }
  }, [effectiveTheme, themePrefs]);

  const handleSelectThemeTrack = useCallback(
    (track: ThemeTrack) => {
      setThemePrefs((prev) => ({
        track,
        followSystem: prev?.followSystem ?? false,
      }));
    },
    [setThemePrefs]
  );

  const handleToggleFollowSystemTheme = useCallback(
    (followSystem: boolean) => {
      setThemePrefs((prev) => ({
        track: prev?.track ?? 'porcelain',
        followSystem,
      }));
    },
    [setThemePrefs]
  );

  const showToast = useCallback((text: string, undoIds?: string[], durationMs = 4200) => {
    glassToast(text, {
      duration: durationMs,
      ...(undoIds && undoIds.length > 0
        ? {
            action: {
              label: '撤销',
              onAction: () => {
                void undoMemoryRef.current(undoIds);
              },
            },
          }
        : {}),
    });
  }, []);

  useEffect(
    () => () => {
      if (buildOkTimerRef.current !== null) window.clearTimeout(buildOkTimerRef.current);
    },
    []
  );

  const refreshUnifiedModels = useCallback(async (force = false) => {
    try {
      const next = await getUnifiedModels(force);
      setUnifiedModels(next);
    } catch {
      /* 统一模型拉取非阻断 */
    }
  }, []);

  const refreshUsage = useCallback(async (force = false) => {
    try {
      const report = await getUsage(force, 'antigravity');
      setUsage(report);
    } catch {
      /* 真实额度拉取非阻断 */
    }
  }, []);

  const agentsRefreshSeqRef = useRef(0);
  const agentsMutationEpochRef = useRef(0);

  const handleAgentsLocalChange = useCallback<React.Dispatch<React.SetStateAction<AgentProfile[]>>>(
    (updater) => {
      agentsMutationEpochRef.current += 1;
      setAgents(updater);
    },
    []
  );

  const refreshAgents = useCallback(async (retryDepth = 0) => {
    const reqSeq = ++agentsRefreshSeqRef.current;
    const startEpoch = agentsMutationEpochRef.current;
    try {
      const list = await listAgents();
      // 若期间有更新的整表刷新已发起，直接丢弃旧响应
      if (reqSeq !== agentsRefreshSeqRef.current) return;
      // 若期间工坊发生了新的本地写入，拒绝用早于写入的快照覆盖，有界触发一次跟进刷新对齐服务端最新态
      if (startEpoch !== agentsMutationEpochRef.current) {
        if (retryDepth < 2) {
          void refreshAgents(retryDepth + 1);
        }
        return;
      }
      setAgents(list);
    } catch {
      /* Bot 列表刷新非阻断 */
    }
  }, []);

  // 启动心跳看门狗与基础数据水合
  useEffect(() => startHeartbeat(() => moduleErrorsRef.current.size, 1500), []);
  useEffect(() => socket.subscribeStatus(setWsStatus), []);
  useEffect(() => {
    if (typeof window.requestIdleCallback !== 'function') return;
    let idleId: number | undefined;
    let idleId2: number | undefined;
    const timer = window.setTimeout(() => {
      idleId = window.requestIdleCallback(() => {
        if (document.visibilityState !== 'visible') return;
        // 1) 空闲期预热共享 WebGL2 画布与双通道毛玻璃 FBO，消除首次打开蓝图菜单/弹窗的 GPU 冷启动卡顿；
        prewarmGlassFrost();
        // 2) 工坊和设置共享的表单玻璃着色器在空闲时编译，避免首次点击时同步等候 GPU；
        void import('./components/liquid-glass/controls/glass/runtime')
          .then(({ getGlassRuntime }) => getGlassRuntime())
          .catch((error: unknown) => console.warn('玻璃控件预热失败', error));
        // 3) 利用 React 19 <Activity mode="hidden"> 在后台空闲低优先级预建工坊与设置页 DOM，不跑副作用，首点即开。
        idleId2 = window.requestIdleCallback(() => {
          if (document.visibilityState !== 'visible') return;
          setBotStudioVisited(true);
          setSettingsVisited(true);
        }, { timeout: 1500 });
      }, { timeout: 1200 });
    }, 450);
    return () => {
      window.clearTimeout(timer);
      if (idleId !== undefined) window.cancelIdleCallback(idleId);
      if (idleId2 !== undefined) window.cancelIdleCallback(idleId2);
    };
  }, []);
  useEffect(() => {
    return socket.subscribeConfig((next) => {
      setConfig(next);
      void refreshUnifiedModels(false);
    });
  }, [refreshUnifiedModels]);

  useEffect(() => {
    getConfig()
      .then((cfg) => {
        setConfig(cfg);
        if (cfg.brains.antigravity?.ok) {
          void refreshUsage(false);
        }
      })
      .catch(() => {})
      .finally(() => setConfigLoaded(true));

    void refreshUnifiedModels(false);

    getShellInfo()
      .then((info) => {
        if (info && info.hotkeyRegistered === false) setHotkeyConflict(true);
      })
      .catch(() => {});

    void refreshAgents();
    listJobs().then(setScheduledJobs).catch(() => {});
    getBuildStatus()
      .then((bs) => {
        setQuarantinedModules(bs.quarantinedModules);
      })
      .catch(() => {});
  }, [refreshAgents, refreshUsage, refreshUnifiedModels]);

  // 订阅全局内核 WS 事件（编译热重载、记忆提炼、快照、定时任务）
  useEffect(() => {
    return socket.subscribe((ev: WsMessage) => {
      switch (ev.type) {
        case 'chat:done': {
          setSessionRefreshTick((t) => t + 1);
          void refreshUsage(false);
          break;
        }
        case 'build:status': {
          if (buildOkTimerRef.current !== null) {
            window.clearTimeout(buildOkTimerRef.current);
            buildOkTimerRef.current = null;
          }
          if (Array.isArray(ev.quarantinedModules)) {
            setQuarantinedModules(
              (ev.quarantinedModules as Array<Record<string, unknown>>).map((q) => ({
                filePath: String(q.filePath || ''),
                error: String(q.error || ''),
              }))
            );
          }
          const duration = typeof ev.durationMs === 'number' ? Math.round(ev.durationMs) : null;
          if (duration !== null) setBuildDurationMs(duration);
          const attemptVal =
            typeof ev.healAttempt === 'number'
              ? ev.healAttempt
              : typeof ev.attempt === 'number'
                ? ev.attempt
                : null;
          if (attemptVal !== null) setHealAttempt(attemptVal);

          const status = String(ev.status ?? 'idle');
          const isHealing = Boolean(ev.healing || ev.selfHeal || status === 'healing');
          if (isHealing) setBuildPhase('healing');
          else if (status === 'building') setBuildPhase('building');
          else if (status === 'error') setBuildPhase('error');
          else if (status === 'ok') {
            setBuildPhase('ok');
            setHealAttempt(0);
            buildOkTimerRef.current = window.setTimeout(() => {
              buildOkTimerRef.current = null;
              setBuildPhase((cur) => (cur === 'ok' ? 'idle' : cur));
            }, 1600);
          } else {
            setBuildPhase('idle');
          }
          break;
        }
        case 'brains:reloaded': {
          void refreshUnifiedModels(true);
          showToast('大脑连接器已热更新', undefined, 2400);
          break;
        }
        case 'memory:added': {
          setMemoryRefreshTick((t) => t + 1);
          const rawItems = Array.isArray(ev.items) ? (ev.items as Array<Record<string, unknown>>) : [];
          const firstText =
            typeof ev.text === 'string' && ev.text.trim()
              ? ev.text.trim()
              : rawItems[0]?.text
                ? String(rawItems[0].text)
                : '已提炼一条新记忆';
          const ids: string[] = [];
          if (typeof ev.id === 'string' && ev.id) ids.push(ev.id);
          rawItems.forEach((it) => {
            if (typeof it.id === 'string' && it.id && !ids.includes(it.id)) ids.push(it.id);
          });
          const preview = firstText.length > 36 ? `${firstText.slice(0, 36)}…` : firstText;
          showToast(`刚记住：${preview}`, ids.length > 0 ? ids : undefined, 6200);
          break;
        }
        case 'snapshot:created': {
          setSnapshotRefreshTick((t) => t + 1);
          break;
        }
        case 'snapshot:rolled_back': {
          setSnapshotRefreshTick((t) => t + 1);
          const buildObj = ev.build as { quarantinedModules?: QuarantinedModuleInfo[] } | undefined;
          if (Array.isArray(buildObj?.quarantinedModules)) {
            setQuarantinedModules(buildObj.quarantinedModules);
          }
          break;
        }
        case 'grow:status': {
          if (ev.phase === 'quarantined' && Array.isArray(ev.quarantinedModules)) {
            setQuarantinedModules(
              (ev.quarantinedModules as Array<Record<string, unknown>>).map((q) => ({
                filePath: String(q.filePath || ''),
                error: String(q.error || ''),
              }))
            );
          }
          break;
        }
        case 'agents:updated': {
          void refreshAgents();
          break;
        }
        case 'job:updated': {
          const job = ev.job as ScheduledJob | undefined;
          if (job?.id) setScheduledJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
          break;
        }
        case 'job:deleted': {
          const jobId = typeof ev.jobId === 'string' ? ev.jobId : '';
          if (jobId) setScheduledJobs((prev) => prev.filter((j) => j.id !== jobId));
          break;
        }
        case 'job:notify': {
          const title = typeof ev.title === 'string' ? ev.title : '定时提醒';
          const text = typeof ev.text === 'string' ? ev.text : '';
          showToast(text && text !== title ? `${title}：${text.slice(0, 60)}` : title, undefined, 5800);
          break;
        }
        case 'job:circuit_broken': {
          const title = typeof ev.title === 'string' ? ev.title : '定时任务';
          showToast(`定时任务「${title}」连续失败已自动暂停`, undefined, 6500);
          break;
        }
        default:
          break;
      }
    });
  }, [refreshAgents, refreshUsage, refreshUnifiedModels, showToast]);

  // 同步自生长活模块到无限画布（跳过 companion 与已休眠模块）
  const visibleCanvasModules = useMemo(
    () => modules.filter((m) => m.dock !== 'companion' && !hiddenModuleIds.includes(m.id)),
    [hiddenModuleIds]
  );
  const companionModules = useMemo(
    () => modules.filter((m) => m.dock === 'companion' && !hiddenModuleIds.includes(m.id)),
    [hiddenModuleIds]
  );

  useEffect(() => {
    const handle = canvasRef.current;
    if (!handle || visibleCanvasModules.length === 0) return;
    for (const mod of visibleCanvasModules) {
      handle.upsertModuleNode(mod);
    }
  }, [visibleCanvasModules]);

  const handleOpenLightbox = useCallback((images: LightboxImageItem[], startIndex: number) => {
    if (!images.length) return;
    setLightbox({
      open: true,
      images,
      index: Math.min(Math.max(0, startIndex), images.length - 1),
    });
  }, []);

  const handleStartScreenCapture = useCallback(async () => {
    if (capturingScreen) return;
    setCapturingScreen(true);
    try {
      const shot = await captureDesktopScreen();
      setScreenCapture(shot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '屏幕截图已取消或不可用';
      if (!/cancel|abort|denied|NotAllowedError/i.test(msg)) {
        showToast(msg, undefined, 3600);
      }
    } finally {
      setCapturingScreen(false);
    }
  }, [capturingScreen, showToast]);

  const openSettings = useCallback((nav: SettingsNavKey = 'providers', providerId?: string) => {
    setOpenDrawer(null);
    setSettingsNav(nav);
    setSettingsProviderId(providerId);
    setSettingsVisited(true);
    setSettingsOpen(true);
  }, []);

  // 全局快捷键：Alt 点哪改哪、Ctrl+H 历史会话、Ctrl+M 快捷选脑、Ctrl+, 打开设置、Alt+Shift+S 截屏
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltPressed(true);
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'h' && !settingsOpen) {
          e.preventDefault();
          setOpenDrawer((cur) => (cur === 'sessions' ? null : 'sessions'));
          return;
        }
        if (k === 'm' && !settingsOpen) {
          e.preventDefault();
          setModelPickerRect(null);
          setOpenDrawer((cur) => (cur === 'model-picker' ? null : 'model-picker'));
          return;
        }
        if (k === ',') {
          e.preventDefault();
          setSettingsVisited(true);
          setSettingsOpen((cur) => !cur);
          return;
        }
      }
      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleStartScreenCapture();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltPressed(false);
    };
    const onBlur = () => setAltPressed(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [handleStartScreenCapture, settingsOpen]);

  // 仅拦截自生长模块包拖放（普通图片与记忆交由 InfiniteCanvas 处理）
  useEffect(() => {
    const hasModPkgDrag = (dt: DataTransfer | null): boolean => {
      if (!dt?.items?.length) return false;
      for (let i = 0; i < dt.items.length; i += 1) {
        const item = dt.items[i];
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f && isModulePackageFile(f)) return true;
        }
      }
      return false;
    };

    const onDragOver = (e: DragEvent) => {
      if (hasModPkgDrag(e.dataTransfer)) {
        e.preventDefault();
        setDraggingModPkg(true);
      }
    };
    const onDragLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) setDraggingModPkg(false);
    };
    const onDrop = async (e: DragEvent) => {
      setDraggingModPkg(false);
      const files = Array.from(e.dataTransfer?.files ?? []).filter(isModulePackageFile);
      if (files.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      for (const pkgFile of files) {
        try {
          showToast(`正在安装模块包「${pkgFile.name}」…`, undefined, 3200);
          const res = await importModulePkg(pkgFile);
          if (res.build && res.build.ok === false) {
            showToast(
              `模块「${res.module.title}」已导入但编译有误：${res.build.error || '请让 AI 修复'}`,
              undefined,
              5200
            );
          } else {
            showToast(`已安装模块：${res.module.title}，正在热更新画布…`, undefined, 3800);
          }
        } catch (err) {
          showToast(
            err instanceof Error ? err.message : `安装模块包「${pkgFile.name}」失败`,
            undefined,
            4500
          );
        }
      }
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop, true);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop, true);
    };
  }, [showToast]);

  /* ==================== 多空间管理（横向平行 + 纵向嵌套子画布 + sweepPage 波浪钻入转场） ==================== */

  const currentCanvasReady =
    canvasHydration.spaceId === activeSpace.id &&
    canvasHydration.hydrated &&
    !canvasHydration.error;

  // 实时镜像当前就绪画布的节点摘要，供父画布传送门卡片与连线透传即时读取最新计数和内容
  useEffect(() => {
    if (!currentCanvasReady) return;
    const digest = summarizeSubCanvasNodes(canvasNodes);
    setSubSpaceDigestMap((prev) => {
      const existing = prev[activeSpace.id];
      if (
        existing &&
        existing.childCount === digest.childCount &&
        existing.summary === digest.summary &&
        existing.previewTitles.join('\u0001') === digest.previewTitles.join('\u0001')
      ) {
        return prev;
      }
      return {
        ...prev,
        [activeSpace.id]: digest,
      };
    });
  }, [activeSpace.id, canvasNodes, currentCanvasReady]);

  const subSpaceMetaMap = useMemo(() => {
    const map: Record<
      string,
      {
        name: string;
        scopeKey: string;
        childCount?: number;
        summary?: string;
        previewTitles?: string[];
        exists: boolean;
      }
    > = {};
    for (const sp of spaces) {
      const digest = subSpaceDigestMap[sp.id];
      map[sp.id] = {
        name: sp.name,
        scopeKey: sp.scopeKey,
        ...(digest
          ? {
              childCount: digest.childCount,
              summary: digest.summary,
              previewTitles: digest.previewTitles,
            }
          : {}),
        exists: true,
      };
    }
    return map;
  }, [spaces, subSpaceDigestMap]);

  const applyActiveSpaceState = useCallback((nextSpaceId: string) => {
    activeSpaceIdRef.current = nextSpaceId;
    setActiveSpaceId(nextSpaceId);
    setSelectedRouteId('auto');
    setLockedPointTarget(null);
    setBottomHasDraft(false);
    setInspirationDismissed(false);
    setWorkspaceMode('canvas');
  }, []);

  const transitionToSpace = useCallback(
    (
      nextSpaceId: string,
      triggerElement?: HTMLElement | null,
      direction: 'in' | 'out' | 'lateral' = 'lateral'
    ) => {
      const canAnimateWave =
        (direction === 'in' || direction === 'out') &&
        Boolean(triggerElement && triggerElement.isConnected);
      if (canAnimateWave && triggerElement) {
        const from = direction === 'in' ? 'center' : 'top';
        const played = sweepPage({
          ...sweepFrom(triggerElement, from),
          under: null,
          tune: { gather: 170, snap: 150, run: 660, release: 340 },
          work: Promise.resolve(),
          change: () => {
            flushSync(() => {
              applyActiveSpaceState(nextSpaceId);
            });
          },
        });
        if (!played) {
          applyActiveSpaceState(nextSpaceId);
        }
        return;
      }
      applyActiveSpaceState(nextSpaceId);
    },
    [applyActiveSpaceState]
  );

  const handleSelectSpace = useCallback(
    async (
      spaceId: string,
      triggerElement?: HTMLElement | null,
      direction?: 'in' | 'out' | 'lateral'
    ) => {
      if (!spacesRef.current.some((s) => s.id === spaceId)) return;
      const previousSpaceId = activeSpaceIdRef.current;
      if (spaceId === previousSpaceId) return;
      if (spacesBusyRef.current) {
        showToast('正在同步空间数据，请稍候再切换', undefined, 2400);
        return;
      }
      spacesBusyRef.current = true;
      setSpacesBusy(true);
      try {
        // 切空间前先将当前空间的挂起修改可靠刷盘；失败则停留原空间保留重试横幅，绝不静默丢数据
        const flushed = await canvasRef.current?.flushPersistence();
        if (flushed === false) {
          showToast('当前空间仍有未保存的画布改动，请先点击画布上方「重试保存」后再切换空间', undefined, 4000);
          return;
        }

        let resolvedDirection: 'in' | 'out' | 'lateral' = direction ?? 'lateral';
        if (!direction) {
          const targetChain = getSpaceBreadcrumbChain(spacesRef.current, spaceId);
          const currentChain = getSpaceBreadcrumbChain(spacesRef.current, previousSpaceId);
          if (targetChain.some((s) => s.id === previousSpaceId)) {
            resolvedDirection = 'in';
          } else if (currentChain.some((s) => s.id === spaceId)) {
            resolvedDirection = 'out';
          }
        }

        transitionToSpace(spaceId, triggerElement, resolvedDirection);

        try {
          await putKV(ACTIVE_SPACE_KV_KEY, spaceId);
        } catch (err) {
          showToast(
            err instanceof Error ? `记住当前空间失败：${err.message}` : '记住当前空间失败',
            undefined,
            3000
          );
        }
        const target = spacesRef.current.find((s) => s.id === spaceId);
        if (target) {
          if (resolvedDirection === 'in') {
            showToast(`已进入子画布「${target.name}」`, undefined, 2000);
          } else if (resolvedDirection === 'out') {
            showToast(`已返回上级空间「${target.name}」`, undefined, 2000);
          } else {
            showToast(`已切换至空间「${target.name}」（独立画布与记忆域）`, undefined, 2200);
          }
        }
      } finally {
        spacesBusyRef.current = false;
        setSpacesBusy(false);
      }
    },
    [showToast, transitionToSpace]
  );

  const handleEnterSubSpace = useCallback(
    async (targetSpaceId: string, triggerElement?: HTMLElement | null) => {
      if (!spacesRef.current.some((s) => s.id === targetSpaceId)) {
        showToast('该子画布已被移除，无法进入', undefined, 2800);
        return;
      }
      await handleSelectSpace(targetSpaceId, triggerElement, 'in');
    },
    [handleSelectSpace, showToast]
  );

  const handleCreateSpace = useCallback(
    async (name: string, parentSpaceId?: string | null): Promise<boolean> => {
      if (spacesStatus !== 'ready' || spacesBusyRef.current) {
        showToast('空间目录尚未加载完成，请稍后再试', undefined, 2600);
        return false;
      }
      spacesBusyRef.current = true;
      setSpacesBusy(true);
      try {
        const flushed = await canvasRef.current?.flushPersistence();
        if (flushed === false) {
          showToast('当前空间仍有未保存的画布改动，请先点击「重试保存」后再新建空间', undefined, 4000);
          return false;
        }
        const cleanParentId =
          typeof parentSpaceId === 'string' &&
          spacesRef.current.some((s) => s.id === parentSpaceId)
            ? parentSpaceId
            : null;
        const record = createSpaceRecord(
          name,
          cleanParentId ? { parentSpaceId: cleanParentId } : undefined
        );
        const nextSpaces = [...normalizeSpacesList(spacesRef.current), record];
        await putKV(SPACES_KV_KEY, nextSpaces);
        spacesRef.current = nextSpaces;
        setSpaces(nextSpaces);
        applyActiveSpaceState(record.id);
        try {
          await putKV(ACTIVE_SPACE_KV_KEY, record.id);
        } catch (err) {
          showToast(
            err instanceof Error ? `新空间已创建，但记住默认入口失败：${err.message}` : '新空间已创建，但记住默认入口失败',
            undefined,
            3400
          );
          return true;
        }
        showToast(
          cleanParentId
            ? `已新建子画布「${record.name}」，点击顶栏面包屑可随时返回上级`
            : `已新建空间「${record.name}」，已绑定独立记忆域`,
          undefined,
          2600
        );
        return true;
      } catch (err) {
        showToast(err instanceof Error ? `新建空间失败：${err.message}` : '新建空间保存失败，请重试', undefined, 3400);
        return false;
      } finally {
        spacesBusyRef.current = false;
        setSpacesBusy(false);
      }
    },
    [applyActiveSpaceState, spacesStatus, showToast]
  );

  const handleCreateSubSpace = useCallback(
    async (params: {
      name: string;
      initialNodes?: CanvasNode[];
      initialWires?: CanvasWire[];
    }): Promise<{ id: string; name: string; scopeKey: string } | null> => {
      if (spacesStatus !== 'ready' || spacesBusyRef.current) {
        showToast('空间目录尚未加载完成，请稍后再试', undefined, 2600);
        return null;
      }
      spacesBusyRef.current = true;
      setSpacesBusy(true);
      try {
        const parentId = activeSpaceIdRef.current;
        const record = createSpaceRecord(params.name, { parentSpaceId: parentId });
        const keys = getSpaceStorageKeys(record.id);

        if (params.initialNodes && params.initialNodes.length > 0) {
          await bulkUpsertCollectionDocs(
            keys.nodesCollection,
            params.initialNodes.map((n) => ({
              id: n.id,
              data: n as unknown as Record<string, unknown>,
            }))
          );
        }
        if (params.initialWires && params.initialWires.length > 0) {
          await bulkUpsertCollectionDocs(
            keys.wiresCollection,
            params.initialWires.map((w) => ({
              id: w.id,
              data: w as unknown as Record<string, unknown>,
            }))
          );
        }

        const nextSpaces = [...normalizeSpacesList(spacesRef.current), record];
        await putKV(SPACES_KV_KEY, nextSpaces);
        spacesRef.current = nextSpaces;
        setSpaces(nextSpaces);

        const initialDigest = summarizeSubCanvasNodes(params.initialNodes ?? []);
        setSubSpaceDigestMap((prev) => ({
          ...prev,
          [record.id]: initialDigest,
        }));

        return {
          id: record.id,
          name: record.name,
          scopeKey: record.scopeKey,
        };
      } catch (err) {
        showToast(
          err instanceof Error ? `创建子画布失败：${err.message}` : '创建子画布失败，请重试',
          undefined,
          3400
        );
        return null;
      } finally {
        spacesBusyRef.current = false;
        setSpacesBusy(false);
      }
    },
    [spacesStatus, showToast]
  );

  const handleRenameSpace = useCallback(
    async (spaceId: string, nextName: string): Promise<boolean> => {
      if (spacesStatus !== 'ready' || spacesBusyRef.current) {
        showToast('空间目录尚未加载完成，请稍后再试', undefined, 2600);
        return false;
      }
      const clean = nextName.trim().slice(0, 32);
      if (!clean) return false;
      spacesBusyRef.current = true;
      setSpacesBusy(true);
      try {
        const now = new Date().toISOString();
        const nextSpaces = normalizeSpacesList(spacesRef.current).map((s) =>
          s.id === spaceId ? { ...s, name: clean, updatedAt: now } : s
        );
        await putKV(SPACES_KV_KEY, nextSpaces);
        spacesRef.current = nextSpaces;
        setSpaces(nextSpaces);
        showToast(`空间已重命名为「${clean}」`, undefined, 2000);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? `重命名空间失败：${err.message}` : '重命名保存失败，请重试', undefined, 3400);
        return false;
      } finally {
        spacesBusyRef.current = false;
        setSpacesBusy(false);
      }
    },
    [spacesStatus, showToast]
  );

  const handleDeleteSpace = useCallback(
    async (spaceId: string): Promise<boolean> => {
      if (spaceId === DEFAULT_SPACE_ID) return false;
      if (spacesStatus !== 'ready' || spacesBusyRef.current) {
        showToast('空间目录尚未加载完成，请稍后再试', undefined, 2600);
        return false;
      }
      const target = spacesRef.current.find((s) => s.id === spaceId);
      spacesBusyRef.current = true;
      setSpacesBusy(true);
      try {
        const nextSpaces = normalizeSpacesList(
          spacesRef.current.filter((s) => s.id !== spaceId)
        );
        const needFallback = activeSpaceIdRef.current === spaceId;
        const preferredFallbackId =
          target?.parentSpaceId && nextSpaces.some((s) => s.id === target.parentSpaceId)
            ? target.parentSpaceId
            : DEFAULT_SPACE_ID;
        await putKV(SPACES_KV_KEY, nextSpaces);
        spacesRef.current = nextSpaces;
        setSpaces(nextSpaces);
        if (needFallback) {
          applyActiveSpaceState(preferredFallbackId);
          try {
            await putKV(ACTIVE_SPACE_KV_KEY, preferredFallbackId);
          } catch (err) {
            showToast(
              err instanceof Error ? `已移除空间，但更新默认入口失败：${err.message}` : '已移除空间，但更新默认入口失败',
              undefined,
              3200
            );
            return true;
          }
        }
        if (target) {
          showToast(`已移除空间「${target.name}」`, undefined, 2400);
        }
        return true;
      } catch (err) {
        showToast(err instanceof Error ? `移除空间失败：${err.message}` : '移除空间保存失败，请重试', undefined, 3400);
        return false;
      } finally {
        spacesBusyRef.current = false;
        setSpacesBusy(false);
      }
    },
    [applyActiveSpaceState, spacesStatus, showToast]
  );

  /* ==================== 蓝图导出 / 导入（自动剥离 API Key 与个人记忆 + 持久化确认） ==================== */

  const handleExportBlueprint = useCallback(() => {
    if (!currentCanvasReady) {
      showToast('当前画布尚未加载完成，暂不可导出蓝图', undefined, 3000);
      return;
    }
    try {
      const state = canvasRef.current?.getState();
      const bp = buildSanitizedBlueprint({
        spaceName: activeSpace.name,
        nodes: state?.nodes ?? canvasNodes,
        wires: state?.wires ?? [],
        viewport: state?.viewport ?? viewportRef.current,
      });
      const filename = triggerBlueprintDownload(bp);
      const { removedMemoryCards, sanitizedFields } = bp.strippedSummary;
      const stripTip =
        removedMemoryCards > 0 || sanitizedFields > 0
          ? `（已自动剥离 ${removedMemoryCards} 张记忆卡与 ${sanitizedFields} 处隐私字段）`
          : '（已校验无密钥与记忆泄露）';
      showToast(`已导出蓝图 ${filename} ${stripTip}`, undefined, 3600);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出蓝图失败，内容超出安全限制', undefined, 3800);
    }
  }, [currentCanvasReady, activeSpace.name, canvasNodes, showToast]);

  const handleImportBlueprintFile = useCallback(
    async (file: File, target: 'current' | 'new_space'): Promise<boolean> => {
      const originSpaceId = activeSpaceIdRef.current;
      try {
        if (file.size > MAX_BLUEPRINT_BYTES) {
          throw new Error(`蓝图文件过大（超过 ${Math.round(MAX_BLUEPRINT_BYTES / (1024 * 1024))} MB 上限）`);
        }
        if (target === 'new_space' && (spacesStatus !== 'ready' || spacesBusyRef.current)) {
          throw new Error('空间目录尚未加载完成，请稍后再导入新空间');
        }
        if (target === 'current' && !currentCanvasReady) {
          throw new Error('当前画布尚未加载就绪，请先重试加载画布后再覆写导入');
        }

        const text = await file.text();
        const parsed = parseBlueprintJson(text);

        if (target === 'new_space') {
          if (spacesBusyRef.current) {
            throw new Error('空间目录正在保存中，请稍后再试');
          }
          spacesBusyRef.current = true;
          setSpacesBusy(true);
          try {
            const flushed = await canvasRef.current?.flushPersistence();
            if (flushed === false) {
              throw new Error('当前空间仍有未保存的画布改动，请先点击「重试保存」后再导入新空间');
            }
            const newSpace = createSpaceRecord(parsed.spaceName);
            const keys = getSpaceStorageKeys(newSpace.id);
            if (parsed.nodes.length > 0) {
              await bulkUpsertCollectionDocs(
                keys.nodesCollection,
                parsed.nodes.map((n) => ({
                  id: n.id,
                  data: n as unknown as Record<string, unknown>,
                }))
              );
            }
            if (parsed.wires.length > 0) {
              await bulkUpsertCollectionDocs(
                keys.wiresCollection,
                parsed.wires.map((w) => ({
                  id: w.id,
                  data: w as unknown as Record<string, unknown>,
                }))
              );
            }
            if (parsed.viewport) {
              await putKV(keys.viewportKvKey, parsed.viewport);
            }
            const nextSpaces = [...normalizeSpacesList(spacesRef.current), newSpace];
            await putKV(SPACES_KV_KEY, nextSpaces);
            spacesRef.current = nextSpaces;
            setSpaces(nextSpaces);
            applyActiveSpaceState(newSpace.id);
            try {
              await putKV(ACTIVE_SPACE_KV_KEY, newSpace.id);
            } catch (err) {
              showToast(
                err instanceof Error
                  ? `已导入蓝图至新空间「${newSpace.name}」，但记住默认入口失败：${err.message}`
                  : `已导入蓝图至新空间「${newSpace.name}」，但记住默认入口失败`,
                undefined,
                3600
              );
              return true;
            }
            showToast(
              `已导入蓝图至新空间「${newSpace.name}」（${parsed.nodes.length} 张卡片）`,
              undefined,
              3200
            );
            return true;
          } finally {
            spacesBusyRef.current = false;
            setSpacesBusy(false);
          }
        } else {
          if (spacesBusyRef.current) {
            throw new Error('空间正在同步中，请稍后再试');
          }
          if (activeSpaceIdRef.current !== originSpaceId) {
            throw new Error('读取蓝图期间当前空间已切换，已取消覆盖当前画布，请切回目标空间重试');
          }
          if (!canvasRef.current) {
            throw new Error('画布实例尚未就绪，请重试');
          }
          spacesBusyRef.current = true;
          setSpacesBusy(true);
          try {
            const replaceRes = await canvasRef.current.replaceSpaceContent(
              parsed.nodes,
              parsed.wires,
              parsed.viewport,
              originSpaceId
            );
            if (activeSpaceIdRef.current !== originSpaceId) {
              throw new Error('导入期间当前空间已切换，请切回目标空间核对内容');
            }
            setWorkspaceMode('canvas');
            if (replaceRes.viewportSaveError) {
              showToast(
                `已将蓝图导入当前空间（${parsed.nodes.length} 张卡片），但保存视口位置失败：${replaceRes.viewportSaveError}`,
                undefined,
                4000
              );
            } else {
              showToast(
                `已将蓝图导入当前空间（${parsed.nodes.length} 张卡片）`,
                undefined,
                3000
              );
            }
            return true;
          } finally {
            spacesBusyRef.current = false;
            setSpacesBusy(false);
          }
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '导入蓝图失败，请检查文件格式', undefined, 3800);
        return false;
      }
    },
    [applyActiveSpaceState, spacesStatus, currentCanvasReady, showToast]
  );

  /* ==================== 当前生效唯一主脑展示名 ==================== */

  const modelFamilies = useMemo(() => buildModelFamilies(config, usage), [config, usage]);
  const { family: activeFamily } = useMemo(
    () => findActiveModelFamily(modelFamilies, config),
    [modelFamilies, config]
  );
  const activeUnifiedProvider = useMemo(() => {
    if (!unifiedModels) return null;
    return unifiedModels.providers.find((p) => p.id === unifiedModels.activeProviderId) ?? null;
  }, [unifiedModels]);
  const activeUnifiedModel = useMemo(() => {
    if (!unifiedModels) return null;
    const pid = unifiedModels.activeProviderId;
    const mid = unifiedModels.activeModelId;
    return (
      unifiedModels.models.find(
        (m) => (!pid || m.providerId === pid) && (!mid || m.modelId === mid || m.familyId === mid)
      ) ?? null
    );
  }, [unifiedModels]);

  const activeBrainChannelLabel = useMemo(() => {
    if (activeUnifiedModel?.providerName) return activeUnifiedModel.providerName;
    if (activeUnifiedProvider?.name) return activeUnifiedProvider.name;
    if (!config) return '连接中…';
    return BRAIN_DISPLAY_NAMES[config.brain];
  }, [activeUnifiedModel?.providerName, activeUnifiedProvider?.name, config]);

  const activePureModelLabel = useMemo(() => {
    if (activeUnifiedModel) {
      return activeUnifiedModel.baseLabel || activeUnifiedModel.label;
    }
    if (unifiedModels && unifiedModels.activeModelId === '') {
      return '无可用模型';
    }
    if (activeUnifiedProvider) {
      return unifiedModels?.activeModelId || activeUnifiedProvider.defaultModel || '';
    }
    if (!config) return '';
    if (activeFamily?.baseLabel) return activeFamily.baseLabel;
    return config.model || '';
  }, [activeUnifiedModel, activeUnifiedProvider, unifiedModels, config, activeFamily]);

  const activeModelDisplayName = useMemo(() => {
    if (activePureModelLabel && activeBrainChannelLabel && !activePureModelLabel.includes(activeBrainChannelLabel)) {
      return `${activeBrainChannelLabel} · ${activePureModelLabel}`;
    }
    return activePureModelLabel || activeBrainChannelLabel;
  }, [activeBrainChannelLabel, activePureModelLabel]);

  /* ==================== 底部召唤栏：一主多专（默认唯一主脑直连 + 按需切换专精 Bot） ==================== */

  const routeOptions = useMemo<RouteTargetOption[]>(() => {
    const bots = canvasNodes.filter((n): n is BotCardNode => n.kind === 'bot_card');
    const mountedAgentIds = new Set<string>();

    const canvasBotOptions: RouteTargetOption[] = bots.map((b) => {
      const matched = resolveAgentForCanvasNode(b, agents);
      if (matched) mountedAgentIds.add(matched.id);
      else if (b.agentId) mountedAgentIds.add(b.agentId);

      const label = matched?.name || b.title;
      const modelText = matched ? getAgentShortModelLabel(matched, unifiedModels) : b.providerLabel;
      const subText = matched?.role || matched?.tagline || b.subtitle;
      return {
        id: b.id,
        label,
        subtitle: modelText ? `${modelText} · ${subText}` : subText,
        badge: '画布内',
        group: 'canvas_bot',
      };
    });

    const studioSpecialistOptions: RouteTargetOption[] = agents
      .filter((a) => a.enabled && !mountedAgentIds.has(a.id))
      .map((a) => {
        const modelText = getAgentShortModelLabel(a, unifiedModels);
        const subText = a.tagline || a.role;
        return {
          id: `agent:${a.id}`,
          label: a.name,
          subtitle: modelText ? `${modelText} · ${subText}` : subText,
          badge: '专精工坊',
          group: 'studio_bot',
        };
      });

    return [
      {
        id: 'auto',
        label: '唯一主脑',
        subtitle: activeModelDisplayName
          ? `${activeModelDisplayName} · 零门槛直连对话与造物`
          : '全局默认引擎 · 零门槛直连对话与造物',
        group: 'primary',
      },
      ...canvasBotOptions,
      ...studioSpecialistOptions,
    ];
  }, [activeModelDisplayName, agents, canvasNodes, unifiedModels]);

  const runningAgentIds = useMemo<Set<string>>(() => {
    const set = new Set<string>();
    for (const node of canvasNodes) {
      if (node.kind === 'bot_card' && node.botStatus === 'running') {
        const matched = resolveAgentForCanvasNode(node, agents);
        if (matched) set.add(matched.id);
        else if (node.agentId) set.add(node.agentId);
      }
    }
    return set;
  }, [agents, canvasNodes]);

  useEffect(() => {
    if (selectedRouteId !== 'auto' && !routeOptions.some((r) => r.id === selectedRouteId)) {
      setSelectedRouteId('auto');
    }
  }, [routeOptions, selectedRouteId]);

  const ensureSpecialistBotOnCanvas = useCallback(
    (routeId: string): string | undefined => {
      if (!routeId || routeId === 'auto') return undefined;
      if (!routeId.startsWith('agent:')) return routeId;

      const agentId = routeId.slice('agent:'.length);
      const existing = canvasNodes.find(
        (n): n is BotCardNode => n.kind === 'bot_card' && n.agentId === agentId
      );
      if (existing) {
        setSelectedRouteId(existing.id);
        return existing.id;
      }

      const agent = agents.find((a) => a.id === agentId);
      if (!agent) return undefined;

      const placed = canvasRef.current?.spawnBotCard({
        agentId: agent.id,
        title: agent.name,
        subtitle: agent.tagline || agent.role,
        avatarVariant: agentToLegacyAvatarVariant(agent),
        avatarKind: agent.avatarKind,
        avatarPreset: agent.avatarPreset,
        avatarBlobUrl: agent.avatarBlobUrl,
        accentTint: agent.accentTint,
        breathingMotion: agent.breathingMotion,
        providerLabel: getAgentShortModelLabel(agent, unifiedModels),
        providerId: agent.providerId,
        modelId: agent.model,
        effort: agent.effort,
        chatOpen: true,
      });
      if (placed) {
        setSelectedRouteId(placed.id);
        return placed.id;
      }
      return undefined;
    },
    [agents, canvasNodes, unifiedModels]
  );

  const handleSummonSubmit = useCallback(
    (payload: {
      text: string;
      routeId: string;
      attachments: Attachment[];
      pointTarget?: PointTarget | null;
    }): boolean => {
      if (spacesBusyRef.current) {
        showToast('当前空间正在同步中，请稍候再试', undefined, 2200);
        return false;
      }
      const isPrimaryBrainRoute = !payload.routeId || payload.routeId === 'auto';
      const routeOpt = routeOptions.find((r) => r.id === payload.routeId);
      const actorLabel =
        !isPrimaryBrainRoute && routeOpt ? routeOpt.label : '唯一主脑';

      // 1. @点我微调 锁定态提交：全部走真实大脑伴生过程卡（撤掉本地假正则拦截）
      if (payload.pointTarget) {
        const pt = payload.pointTarget;
        setLockedPointTarget(null);
        if (isPrimaryBrainRoute) {
          canvasRef.current?.launchCompanionWork({
            prompt: payload.text,
            attachments: payload.attachments,
            pointTarget: pt,
            sourceNodeId: pt.nodeId,
            createGrowSlot: false,
            autoCollapseOnDone: true,
            botName: actorLabel,
          });
          return true;
        }
        const botNodeId = ensureSpecialistBotOnCanvas(payload.routeId);
        canvasRef.current?.summonBot({
          botNodeId,
          prompt: payload.text,
          attachments: payload.attachments,
          pointTarget: pt,
        });
        return true;
      }

      // 2. 方案 A：彻底撤掉假模板拦截，所有自然语言 100% 走真实大脑 + 伴生轻对话过程卡（完工自动收折）
      const hasStickyOrPh = canvasNodes.some(
        (n) => n.kind === 'sticky' || n.kind === 'placeholder'
      );
      const wantsGrowTool =
        payload.attachments.length === 0 &&
        shouldGrowWidgetFromPrompt(payload.text, hasStickyOrPh);

      if (isPrimaryBrainRoute) {
        canvasRef.current?.launchCompanionWork({
          prompt: payload.text,
          attachments: payload.attachments,
          createGrowSlot: wantsGrowTool,
          autoCollapseOnDone: true,
          botName: actorLabel,
        });
        return true;
      }

      // 4. 用户主动指定了专精 Bot：唤起该专精 Bot 对话卡
      const botNodeId = ensureSpecialistBotOnCanvas(payload.routeId);
      canvasRef.current?.summonBot({
        botNodeId,
        prompt: payload.text,
        attachments: payload.attachments,
      });
      return true;
    },
    [canvasNodes, ensureSpecialistBotOnCanvas, routeOptions, showToast]
  );

  const handleTriggerInspiration = useCallback(
    (kind: InspirationActionKind) => {
      if (spacesBusyRef.current) {
        showToast('当前空间正在同步中，请稍候再试', undefined, 2200);
        return;
      }
      if (kind === 'habit') {
        canvasRef.current?.launchCompanionWork({
          prompt: '帮我在画布上创建一个本地可交互的每日习惯追踪小工具模块',
          createGrowSlot: true,
          autoCollapseOnDone: true,
        });
        return;
      }
      if (kind === 'kanban') {
        canvasRef.current?.launchCompanionWork({
          prompt: '帮我在画布上创建一个本地可交互的三态轻量推进看板模块',
          createGrowSlot: true,
          autoCollapseOnDone: true,
        });
        return;
      }
      // 召唤专精 Bot：若画布已有 Bot 则直接选中并切路由，否则把造物专精 Bot 优雅放入白板
      const existingBot = canvasNodes.find((n): n is BotCardNode => n.kind === 'bot_card');
      if (existingBot) {
        setSelectedRouteId(existingBot.id);
        canvasRef.current?.focusNode(existingBot.id);
        setBottomExternalDraft({
          id: `insp_${Date.now().toString(36)}`,
          text: '',
          focus: true,
        });
        showToast(`已切换至专精「${existingBot.title}」，直接输入需求即可协作`, undefined, 2400);
        return;
      }
      const preferredAgent =
        agents.find((a) => a.id === 'builder' && a.enabled) ??
        agents.find((a) => a.enabled);
      const placed = canvasRef.current?.spawnBotCard(
        preferredAgent
          ? {
              agentId: preferredAgent.id,
              title: preferredAgent.name,
              subtitle: preferredAgent.tagline || preferredAgent.role,
              avatarVariant: agentToLegacyAvatarVariant(preferredAgent),
              avatarKind: preferredAgent.avatarKind,
              avatarPreset: preferredAgent.avatarPreset,
              avatarBlobUrl: preferredAgent.avatarBlobUrl,
              accentTint: preferredAgent.accentTint,
              breathingMotion: preferredAgent.breathingMotion,
              providerLabel: getAgentShortModelLabel(preferredAgent, unifiedModels),
              providerId: preferredAgent.providerId,
              modelId: preferredAgent.model,
              effort: preferredAgent.effort,
              chatOpen: false,
            }
          : {
              title: '我的 Bot',
              subtitle: '白板实时生长 · 专属 AI 伙伴',
              avatarVariant: 'sketch',
              providerLabel: 'Gemini',
              chatOpen: false,
            }
      );
      if (placed) {
        setSelectedRouteId(placed.id);
        setBottomExternalDraft({
          id: `insp_${Date.now().toString(36)}`,
          text: '',
          focus: true,
        });
        showToast(`已召唤专精「${placed.title}」到画布`, undefined, 2200);
      }
    },
    [agents, canvasNodes, showToast, unifiedModels]
  );

  const handleRollbackLastSnapshot = useCallback(async () => {
    const res = await rollbackLatestSnapshot();
    const snapTitle = res?.snapshot?.title ? `「${res.snapshot.title}」` : '最近快照';
    const msText = typeof res?.durationMs === 'number' ? `（${Math.max(1, Math.round(res.durationMs))}ms）` : '';

    if (!res?.build || res.build.ok !== true) {
      const msg =
        res?.build?.error ||
        `工作区快照${snapTitle}回退后编译未通过，当前画布维持上一稳定版`;
      showToast(msg, undefined, 5000);
      throw new Error(msg);
    }

    const remainingQuarantined = Array.isArray(res.build.quarantinedModules)
      ? res.build.quarantinedModules
      : [];
    setQuarantinedModules(remainingQuarantined);
    setSnapshotRefreshTick((t) => t + 1);

    if (remainingQuarantined.length > 0) {
      const warnMsg = `已恢复全工作区源码至${snapTitle}${msText}，但该版本仍有 ${remainingQuarantined.length} 个异常模块处于隔离状态，请前往顶栏「快照」抽屉选择更早的稳定基线`;
      showToast(warnMsg, undefined, 5400);
      throw new Error(warnMsg);
    }

    showToast(
      `已将全工作区界面与大脑源码回退至${snapTitle}${msText}，编译全部通过，正在热同步画面…`,
      undefined,
      3600
    );
  }, [showToast]);

  const handleDropAttachmentToCanvas = useCallback(
    (att: Attachment) => {
      if (spacesBusyRef.current) {
        showToast('当前空间正在同步中，请稍候再试', undefined, 2200);
        return;
      }
      if (att.kind === 'image' && att.url) {
        void canvasRef.current?.spawnImageCard({
          url: att.url,
          hash: att.hash,
          title: att.name,
          mimeType: att.mimeType,
        });
      }
    },
    [showToast]
  );

  const handlePlaceBotFromStudio = useCallback(
    (agent: AgentProfile) => {
      if (spacesBusyRef.current) {
        showToast('当前空间正在同步中，请稍候再试', undefined, 2200);
        return;
      }
      setWorkspaceMode('canvas');
      window.setTimeout(() => {
        if (spacesBusyRef.current) return;
        const placed = canvasRef.current?.spawnBotCard({
          agentId: agent.id,
          title: agent.name,
          subtitle: agent.tagline || agent.role,
          avatarVariant: agentToLegacyAvatarVariant(agent),
          avatarKind: agent.avatarKind,
          avatarPreset: agent.avatarPreset,
          avatarBlobUrl: agent.avatarBlobUrl,
          accentTint: agent.accentTint,
          breathingMotion: agent.breathingMotion,
          providerLabel: getAgentShortModelLabel(agent, unifiedModels),
          providerId: agent.providerId,
          modelId: agent.model,
          effort: agent.effort,
          chatOpen: false,
        });
        if (placed) {
          canvasRef.current?.focusNode(placed.id);
        }
      }, 45);
      showToast(`已将「${agent.name}」放入画布`, undefined, 2200);
    },
    [showToast, unifiedModels]
  );

  /* ==================== 屏幕截图、Point-to-Grow、记忆与自生长回调 ==================== */

  const handleConfirmScreenCapture = useCallback(
    async (file: File) => {
      setScreenCapture(null);
      try {
        const blob = await uploadBlob(file, file.name || '屏幕截图.png');
        const state = canvasRef.current?.getState();
        const vp = state?.viewport ?? DEFAULT_VIEWPORT;
        const centerX = Math.round((window.innerWidth / 2 - vp.x) / vp.zoom - 190);
        const centerY = Math.round((window.innerHeight / 2 - vp.y) / vp.zoom - 130);
        const now = new Date().toISOString();
        const imgNode: ImageNode = {
          id: createCanvasNodeId('img'),
          kind: 'image',
          title: blob.name || '屏幕截图',
          url: blob.url,
          hash: blob.hash,
          mimeType: blob.mimeType,
          x: centerX,
          y: centerY,
          w: 380,
          h: 260,
          zIndex: (state?.nodes.reduce((m, n) => Math.max(m, n.zIndex), 10) ?? 10) + 1,
          createdAt: now,
          updatedAt: now,
        };
        canvasRef.current?.addNode(imgNode);
        showToast('截图已放到白板上，可拉线连给主脑会话或任意 Bot', undefined, 2600);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存截图失败', undefined, 3200);
      }
    },
    [showToast]
  );

  const handleSelectPointTarget = useCallback(
    (target: PointTarget) => {
      setSettingsOpen(false);
      setWorkspaceMode('canvas');
      setLockedPointTarget(target);
      if (target.nodeId) {
        canvasRef.current?.focusNode(target.nodeId);
      }
      showToast(`已锁定微调目标「${target.title}」（按 Esc 可随时解除）`, undefined, 2600);
    },
    [showToast]
  );

  const handleRepairModule = useCallback((target: PointTarget, errorMessage: string) => {
    canvasRef.current?.sendPromptToSession(
      `请修复组件「${target.title}」的运行时错误：\n\`\`\`\n${errorMessage.slice(0, 600)}\n\`\`\``,
      { pointTarget: target }
    );
  }, []);

  const handleRepairQuarantined = useCallback((mod: QuarantinedModuleInfo) => {
    const cleanPath = mod.filePath.replace(/\\/g, '/');
    const matched = modules.find(
      (m) => m.filePath.replace(/\\/g, '/') === cleanPath || cleanPath.endsWith(m.filePath.replace(/\\/g, '/'))
    );
    const fileName =
      cleanPath.slice(cleanPath.lastIndexOf('/') + 1).replace(/\.(tsx?|jsx?)$/i, '') || cleanPath;
    const target: PointTarget = {
      moduleId: matched?.id || fileName,
      title: matched?.title || fileName,
      filePath: mod.filePath,
      ...(matched?.kvKeys?.length ? { kvKeys: matched.kvKeys } : {}),
      ...(matched?.collections?.length ? { collections: matched.collections } : {}),
    };
    setOpenDrawer(null);
    setSettingsOpen(false);
    setWorkspaceMode('canvas');
    canvasRef.current?.sendPromptToSession(
      `请修复被隔离的模块「${target.title}」（${mod.filePath}）的编译错误：\n\`\`\`\n${mod.error.slice(0, 800)}\n\`\`\``,
      { pointTarget: target }
    );
  }, []);

  const handleAskAIFromModule = useCallback((prompt: string) => {
    canvasRef.current?.sendPromptToSession(prompt);
  }, []);

  const handleExportModule = useCallback(
    async (moduleId: string) => {
      try {
        const { filename } = await exportModulePkg(moduleId);
        showToast(`已导出分享包：${filename}`, undefined, 3200);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '导出模块失败', undefined, 3600);
      }
    },
    [showToast]
  );

  const handleModuleErrorChange = useCallback((moduleId: string, hasError: boolean) => {
    if (hasError) moduleErrorsRef.current.add(moduleId);
    else moduleErrorsRef.current.delete(moduleId);
  }, []);

  const handleHideModule = useCallback(
    (moduleId: string) => {
      setSleepingIds((prev) => {
        const list = Array.isArray(prev) ? prev : [];
        return list.includes(moduleId) ? list : [...list, moduleId];
      });
    },
    [setSleepingIds]
  );

  const handleUndoMemory = useCallback(
    async (ids: string[]) => {
      try {
        for (const id of ids) await deleteEchoItem(id);
        setMemoryRefreshTick((t) => t + 1);
        showToast('已撤销刚才记住的内容', undefined, 2600);
      } catch {
        showToast('撤销失败，请在「设置 → 五层记忆管理」中手动删除', undefined, 3200);
      }
    },
    [showToast]
  );
  undoMemoryRef.current = handleUndoMemory;

  const handleConfigUpdated = useCallback(
    (next: AppConfig) => {
      setConfig(next);
      void refreshUnifiedModels(false);
      if (next.brains.antigravity?.ok) {
        void refreshUsage(false);
      }
    },
    [refreshUnifiedModels, refreshUsage]
  );

  const handleProvidersChanged = useCallback(() => {
    void refreshUnifiedModels(true);
    getConfig()
      .then((cfg) => {
        setConfig(cfg);
        if (cfg.brains.antigravity?.ok) {
          void refreshUsage(false);
        }
      })
      .catch(() => {});
  }, [refreshUnifiedModels, refreshUsage]);

  const handleSelectSessionFromDrawer = useCallback(
    (targetSessionId: string) => {
      const existing = canvasNodes.find(
        (n) => n.kind === 'session' && n.sessionId === targetSessionId
      );
      if (existing) {
        canvasRef.current?.focusNode(existing.id);
        if (existing.kind === 'session' && existing.displayMode === 'collapsed') {
          canvasRef.current?.updateNode(existing.id, { displayMode: 'card' });
        }
        return;
      }
      canvasRef.current?.spawnSessionNode({
        sessionId: targetSessionId,
        displayMode: 'card',
      });
    },
    [canvasNodes]
  );

  const handlePlaceMemoryOnCanvas = useCallback(
    (item: MemoryCanvasPayload) => {
      if (spacesBusyRef.current) {
        showToast('当前空间正在同步中，请稍候再试', undefined, 2200);
        return;
      }
      setSettingsOpen(false);
      setWorkspaceMode('canvas');
      window.setTimeout(() => {
        if (spacesBusyRef.current) return;
        canvasRef.current?.spawnMemoryCard({
          title: item.title,
          content: item.content,
          capsuleId: item.capsuleId,
          episodeId: item.episodeId,
          scopeType: item.scopeType,
          scopeKey: item.scopeKey,
          tags: item.tags,
        });
      }, 40);
      showToast(`已将「${item.title}」放到白板上，可拉线连给主脑会话或任意 Bot`, undefined, 3000);
    },
    [showToast]
  );

  // 画布插槽 1：渲染自生长 React 活模块
  const renderModuleNode = useCallback(
    (node: ModuleCanvasNode, ctx: CanvasNodeRenderContext) => {
      const modIdx = modules.findIndex((m) => m.id === node.moduleId);
      const mod = modIdx >= 0 ? modules[modIdx] : null;
      if (!mod) {
        return (
          <RailPanel
            rivets
            className="module-card flex h-full w-full flex-col items-center justify-center p-4 text-center text-[12px] text-[var(--text-secondary)]"
          >
            <p className="font-medium text-[var(--text-primary)]">{node.title}</p>
            <p className="mt-1 text-[var(--text-tertiary)]">该自生长模块当前未注册或已移除</p>
            <div className="mt-3">
              <GlassButton size="sm" onClick={ctx.onRemoveNode}>
                移除占位卡
              </GlassButton>
            </div>
          </RailPanel>
        );
      }
      const modNorm = mod.filePath.replace(/\\/g, '/');
      const matchedQuarantine =
        quarantinedModules.find(
          (q) =>
            q.filePath.replace(/\\/g, '/') === modNorm ||
            q.filePath.replace(/\\/g, '/').endsWith(modNorm)
        ) ?? null;
      return (
        <ModuleFrame
          mod={mod}
          index={modIdx}
          zIndex={node.zIndex}
          zoom={ctx.zoom}
          worldSpace
          embedded
          selected={ctx.selected}
          embeddedPosition={{ x: node.x, y: node.y }}
          onEmbeddedMove={(x, y) => ctx.onUpdateNode({ x, y })}
          altPressed={altPressed}
          quarantinedInfo={matchedQuarantine}
          onFocus={() => ctx.onFocusNode()}
          onSelectPointTarget={handleSelectPointTarget}
          onRepairWithAI={handleRepairModule}
          onRollbackLastSnapshot={handleRollbackLastSnapshot}
          onAskAI={handleAskAIFromModule}
          onHide={(modId) => {
            handleHideModule(modId);
            ctx.onRemoveNode();
          }}
          onExportModule={handleExportModule}
          onErrorChange={handleModuleErrorChange}
        />
      );
    },
    [
      altPressed,
      quarantinedModules,
      handleSelectPointTarget,
      handleRepairModule,
      handleRollbackLastSnapshot,
      handleAskAIFromModule,
      handleHideModule,
      handleExportModule,
      handleModuleErrorChange,
    ]
  );

  // 画布插槽 2：渲染 Codeg 重型活节点（按需保留底层第 6 根水电管能力）
  const renderCodegNode = useCallback(
    (node: CodegCanvasNode, ctx: CanvasNodeRenderContext) => {
      const common = {
        nodeId: node.id,
        sessionId: node.sessionId || node.id,
        workingDir: node.workingDir || '',
        onWorkingDirChange: (nextDir: string) => ctx.onUpdateNode({ workingDir: nextDir }),
        wiredPrompt: ctx.wiredPrompt || undefined,
        onStartDrag: ctx.onStartDrag,
        onClose: ctx.onRemoveNode,
        className: 'h-full w-full',
      };

      if (node.kind === 'codeg_terminal') {
        return (
          <TerminalNode
            {...common}
            terminalId={node.terminalId ?? null}
            onTerminalIdChange={(tid) => ctx.onUpdateNode({ terminalId: tid ?? undefined })}
          />
        );
      }
      if (node.kind === 'codeg_acp') {
        return (
          <AcpAgentNode
            {...common}
            agentId={node.agentId}
            onAgentIdChange={(aid) => ctx.onUpdateNode({ agentId: aid })}
            initialPrompt={node.wiredPrompt || ctx.wiredPrompt || undefined}
          />
        );
      }
      return <WorktreeDiffNode {...common} initialBranch={node.branch} />;
    },
    []
  );

  const handleDelegateToCodeg = useCallback(
    (targetNode: CodegCanvasNode, prompt: string) => {
      if (targetNode.kind === 'codeg_acp') {
        canvasRef.current?.updateNode(targetNode.id, { wiredPrompt: prompt });
      }
      showToast(`已将连线上下文注入「${targetNode.title}」`, undefined, 2600);
    },
    [showToast]
  );

  // 全局 Codeg 审批兜底胶囊（仅当存在待审批票据时出现，平时完全不可见）
  const fallbackPendingTickets = useMemo(() => {
    const pending = codegApprovals.pendingApprovals;
    if (pending.length === 0) return [];
    if (inSemanticLod) return pending;

    const mountedCodegSessionIds = new Set<string>();
    for (const n of canvasNodes) {
      if (n.kind === 'codeg_terminal' || n.kind === 'codeg_acp') {
        mountedCodegSessionIds.add(n.id);
        if (n.sessionId) mountedCodegSessionIds.add(n.sessionId);
      }
    }
    return pending.filter((t) => !mountedCodegSessionIds.has(t.sessionId));
  }, [codegApprovals.pendingApprovals, canvasNodes, inSemanticLod]);

  const activeFallbackTicket = fallbackPendingTickets[0] ?? null;

  const handleOpenProviderSettings = useCallback(() => openSettings('providers'), [openSettings]);
  const handleCanvasRunningChange = useCallback((ids: string[]) => setRunningCount(ids.length), []);
  const handleCanvasToast = useCallback((msg: string) => showToast(msg, undefined, 2800), [showToast]);
  const handleCanvasHydrationChange = useCallback(
    (next: { spaceId: string; hydrated: boolean; error: string | null }) => {
      setCanvasHydration((prev) =>
        prev.spaceId === next.spaceId &&
        prev.hydrated === next.hydrated &&
        prev.error === next.error
          ? prev
          : next
      );
    },
    []
  );

  const hasGrowingWidget = useMemo(
    () => canvasNodes.some((n) => n.kind === 'live_widget' && n.growState === 'growing'),
    [canvasNodes]
  );

  const showInspirationPills = useMemo(
    () =>
      currentCanvasReady &&
      shouldShowInspirationPills({
        nodeCount: canvasNodes.length,
        isDefaultSpace: activeSpace.id === DEFAULT_SPACE_ID,
        hasUserDraft: bottomHasDraft,
        hasPointTarget: Boolean(lockedPointTarget),
        hasAttachments: false,
        hasGrowingWidget,
        dismissed: inspirationDismissed,
      }),
    [
      activeSpace.id,
      bottomHasDraft,
      canvasNodes.length,
      currentCanvasReady,
      hasGrowingWidget,
      inspirationDismissed,
      lockedPointTarget,
    ]
  );

  const pendingJob = scheduledJobs.find((j) => j.status === 'pending_approval') ?? null;

  return (
    <div className="relative h-full w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* 全局 WebGL2 Liquid Glass 消息通知栈（右上角悬浮避让顶栏，内置记忆一键撤销 Action） */}
      <GlassToaster
        side="top"
        align="end"
        offset={68}
        gather={false}
        title="Nion 通知"
        labels={{ less: '收起', clear: '清空' }}
      />

      {/* 100% 铺满视口的苹果瓷白大白板（按空间独立挂载，彻底杜绝跨空间脏写） */}
      <InfiniteCanvas
        key={activeSpace.id}
        ref={canvasRef}
        spaceId={activeSpace.id}
        spaceScopeKey={activeSpace.scopeKey}
        agents={agents}
        moduleDefs={visibleCanvasModules}
        renderModuleNode={renderModuleNode}
        renderCodegNode={renderCodegNode}
        onDelegateToCodeg={handleDelegateToCodeg}
        onOpenLightbox={handleOpenLightbox}
        buildPhase={buildPhase}
        buildDurationMs={buildDurationMs}
        healAttempt={healAttempt}
        activeModelLabel={activeModelDisplayName}
        activeBrainLabel={
          activeUnifiedProvider?.name || (config ? BRAIN_DISPLAY_NAMES[config.brain] : 'Antigravity')
        }
        unifiedModels={unifiedModels}
        onUnifiedModelsRefresh={setUnifiedModels}
        config={config}
        usage={usage}
        onConfigUpdated={handleConfigUpdated}
        onOpenProviderSettings={handleOpenProviderSettings}
        pendingApprovals={codegApprovals.pendingApprovals}
        onViewportChange={handleViewportChange}
        onNodesChange={setCanvasNodes}
        onRunningChange={handleCanvasRunningChange}
        onHydrationChange={handleCanvasHydrationChange}
        onRequestPointEdit={handleSelectPointTarget}
        quarantinedModules={quarantinedModules}
        onRollbackLastSnapshot={handleRollbackLastSnapshot}
        altPressed={altPressed}
        lockedPointNodeId={lockedPointTarget?.nodeId ?? null}
        onToast={handleCanvasToast}
        onCreateSubSpace={handleCreateSubSpace}
        onEnterSubSpace={handleEnterSubSpace}
        subSpaceMetaMap={subSpaceMetaMap}
        chromeVisible={canvasChromeVisible}
        undoHost={canvasUndoHost}
      />

      {/* 图 2 · 专属 Bot 无限自由定制工坊（顶栏切到「Bot」时全屏呈现，无左工具栏与底栏） */}
      {botStudioVisited && (
        <Activity mode={botStudioVisible ? 'visible' : 'hidden'}>
          <BotStudioView
            visible={botStudioVisible}
            agents={agents}
            unifiedModels={unifiedModels}
            runningAgentIds={runningAgentIds}
            onAgentsChange={handleAgentsLocalChange}
            onRefreshAgents={refreshAgents}
            onPlaceBotOnCanvas={handlePlaceBotFromStudio}
            onOpenSettings={() => openSettings('providers')}
            onNotify={(msg) => showToast(msg, undefined, 2600)}
          />
        </Activity>
      )}

      {/* 图 1 三段悬浮 WebGL2 液态玻璃顶栏（使用 Activity 保活，开关设置页零重建开销） */}
      <Activity mode={!settingsOpen ? 'visible' : 'hidden'}>
        <CanvasTopBar
          mode={workspaceMode}
          onModeChange={(nextMode) => {
            setWorkspaceMode(nextMode);
            if (nextMode === 'bot') {
              setBotStudioVisited(true);
              setOpenDrawer(null);
            }
          }}
          spaces={spaces}
          activeSpace={activeSpace}
          spacesStatus={spacesStatus}
          spacesBusy={spacesBusy}
          onRetryLoadSpaces={() => void loadSpacesDirectory()}
          onSelectSpace={handleSelectSpace}
          onCreateSpace={handleCreateSpace}
          onRenameSpace={handleRenameSpace}
          onDeleteSpace={handleDeleteSpace}
          buildPhase={buildPhase}
          wsStatus={wsStatus}
          runningCount={runningCount}
          hasAlert={hotkeyConflict || quarantinedCount > 0}
          statusDrawerOpen={openDrawer === 'status'}
          snapshotDrawerOpen={openDrawer === 'snapshot'}
          onToggleStatusDrawer={() =>
            setOpenDrawer((cur) => (cur === 'status' ? null : 'status'))
          }
          onToggleSnapshotDrawer={() =>
            setOpenDrawer((cur) => (cur === 'snapshot' ? null : 'snapshot'))
          }
          canExportBlueprint={currentCanvasReady}
          canImportCurrentSpace={currentCanvasReady}
          onExportBlueprint={handleExportBlueprint}
          onImportBlueprintFile={handleImportBlueprintFile}
          onOpenSettings={() => openSettings('providers')}
        />
      </Activity>

      {/* 图 1 & 图 3 底部悬浮液态玻璃召唤输入舱（默认唯一主脑零门槛直连 + 按需切换专精 Bot） */}
      <BottomSummonBar
        visible={canvasChromeVisible}
        routeOptions={routeOptions}
        selectedRouteId={selectedRouteId}
        onSelectRoute={setSelectedRouteId}
        primaryBrainLabel={activeModelDisplayName}
        isRunning={runningCount > 0}
        showInspirationPills={showInspirationPills}
        undoHostRef={setCanvasUndoHost}
        onTriggerInspiration={handleTriggerInspiration}
        pointTarget={lockedPointTarget}
        onClearPointTarget={() => setLockedPointTarget(null)}
        externalDraft={bottomExternalDraft}
        onConsumeExternalDraft={() => setBottomExternalDraft(null)}
        onDraftChange={setBottomHasDraft}
        onSubmit={handleSummonSubmit}
        onStop={() => void canvasRef.current?.stopActiveBotTurns()}
        onDropImageToCanvas={handleDropAttachmentToCanvas}
        onNotify={(msg) => showToast(msg, undefined, 2400)}
      />

      {/* 已休眠自生长模块唤醒微标 */}
      {canvasChromeVisible && hiddenModuleIds.length > 0 && (
        <div className="fixed bottom-5 left-5 z-30">
          <GlassButton
            size="sm"
            icon={<RotateCcw className="h-3.5 w-3.5" />}
            onClick={() => setSleepingIds([])}
          >
            {`唤醒已休眠的 ${hiddenModuleIds.length} 个模块`}
          </GlassButton>
        </div>
      )}

      {/* 全局 Codeg 审批兜底胶囊（仅存在未处理审批票据时出现） */}
      {activeFallbackTicket && (
        <div className="pointer-events-none fixed inset-x-0 bottom-20 z-40 flex flex-col items-center gap-1.5 px-4">
          {fallbackPendingTickets.length > 1 && (
            <div className="pointer-events-auto">
              <GlassBadge className="bg-amber-500 text-white">
                {`共 ${fallbackPendingTickets.length} 条 Codeg 操作待确认`}
              </GlassBadge>
            </div>
          )}
          <div className="pointer-events-auto w-full max-w-[460px]">
            <ApprovalCapsule
              ticket={activeFallbackTicket}
              origin="bottom"
              onApproved={(_id, decision, ticket) => {
                void codegApprovals.refresh();
                showToast(
                  decision === 'allow_session_dir'
                    ? `已允许本会话访问该目录（${ticket.cmd}）`
                    : `已放行本次操作（${ticket.cmd}）`,
                  undefined,
                  2600
                );
              }}
              onDenied={(_id, ticket) => {
                void codegApprovals.refresh();
                showToast(`已拒绝 Codeg 操作（${ticket.cmd}）`, undefined, 2400);
              }}
            />
          </div>
        </div>
      )}

      {/* 待授权定时任务胶囊（避让底部召唤栏，使用精密轨道面板 + 液态玻璃按钮） */}
      {pendingJob && !settingsOpen && (
        <div
          className={`pointer-events-none fixed left-1/2 z-[60] flex -translate-x-1/2 flex-col items-center gap-2 ${
            activeFallbackTicket
              ? 'bottom-44'
              : workspaceMode === 'canvas'
                ? 'bottom-24'
                : 'bottom-6'
          }`}
        >
          <RailPanel
            rivets
            elevated
            className="pop-surface pointer-events-auto flex max-w-[92vw] flex-wrap items-center justify-center gap-2.5 rounded-2xl px-4 py-2.5 text-[12px] text-[var(--text-primary)]"
          >
            <GlassBadge className="bg-amber-500 text-white">待授权定时</GlassBadge>
            <span className="text-[var(--text-secondary)]">
              {formatJobSchedule(pendingJob.schedule)}
            </span>
            <span className="max-w-[220px] truncate font-medium">{pendingJob.title}</span>
            {pendingJob.actionKind === 'brain_prompt' && (
              <GlassBadge speed={0} className="bg-neutral-500/15 text-[var(--text-secondary)]">
                只读调脑
              </GlassBadge>
            )}
            <div className="flex items-center gap-1.5">
              <GlassButton
                material="tinted"
                size="sm"
                className="h-7 bg-[var(--accent-blue)] px-3 text-[11.5px] text-white"
                onClick={async () => {
                  try {
                    const updated = await approveJob(pendingJob.id);
                    setScheduledJobs((prev) =>
                      prev.map((j) => (j.id === updated.id ? updated : j))
                    );
                    showToast(`已授权定时任务「${updated.title}」`, undefined, 2600);
                  } catch {
                    showToast('授权失败，请重试', undefined, 2600);
                  }
                }}
              >
                同意授权
              </GlassButton>
              <GlassButton
                size="sm"
                className="h-7 px-3 text-[11.5px]"
                onClick={async () => {
                  try {
                    await deleteJob(pendingJob.id);
                    setScheduledJobs((prev) => prev.filter((j) => j.id !== pendingJob.id));
                    showToast(`已拒绝并移除「${pendingJob.title}」`, undefined, 2400);
                  } catch {
                    showToast('操作失败，请重试', undefined, 2400);
                  }
                }}
              >
                拒绝
              </GlassButton>
            </div>
          </RailPanel>
        </div>
      )}

      {/* 拖入自生长模块包安装提示 */}
      {draggingModPkg && (
        <div className="drop-halo pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-[var(--backdrop-scrim)] backdrop-blur-[3px]">
          <RailPanel
            rivets
            elevated
            className="relative inline-flex items-center gap-2.5 rounded-full px-5 py-2.5 text-[13.5px] font-medium text-[var(--text-primary)]"
          >
            <Upload className="h-4 w-4 text-[var(--accent-blue)]" />
            <span>松手安装自生长模块包</span>
          </RailPanel>
        </div>
      )}

      {/* 跨画布全局伴侣模块宿主 */}
      {!settingsOpen &&
        companionModules.map((mod) => {
          const modNorm = mod.filePath.replace(/\\/g, '/');
          const matchedQ =
            quarantinedModules.find(
              (q) =>
                q.filePath.replace(/\\/g, '/') === modNorm ||
                q.filePath.replace(/\\/g, '/').endsWith(modNorm)
            ) ?? null;
          return (
            <CompanionModuleHost
              key={mod.id}
              mod={mod}
              altPressed={altPressed}
              quarantinedInfo={matchedQ}
              onSelectPointTarget={handleSelectPointTarget}
              onRepairWithAI={handleRepairModule}
              onRollbackLastSnapshot={handleRollbackLastSnapshot}
              onAskAI={handleAskAIFromModule}
              onHide={handleHideModule}
              onErrorChange={handleModuleErrorChange}
            />
          );
        })}

      {/* 右侧实时状态与运行日志抽屉（点击顶栏 ● 就绪 滑出） */}
      <StatusLogsDrawer
        open={openDrawer === 'status' && !settingsOpen}
        onClose={() => setOpenDrawer(null)}
        buildPhase={buildPhase}
        buildDurationMs={buildDurationMs}
        runningCount={runningCount}
        activeProviderLabel={activeBrainChannelLabel}
        activeModelLabel={activePureModelLabel || activeModelDisplayName}
        onRepairQuarantined={handleRepairQuarantined}
        onNotify={(msg) => showToast(msg, undefined, 2600)}
      />

      {/* 15ms 快照时光机抽屉（点击顶栏 ↺ 快照 打开） */}
      <SnapshotDrawer
        open={openDrawer === 'snapshot' && !settingsOpen}
        onClose={() => setOpenDrawer(null)}
        refreshTick={snapshotRefreshTick}
        onNotify={(msg) => showToast(msg, undefined, 2800)}
      />

      {/* 历史会话抽屉（Ctrl+H 唤出） */}
      <SessionDrawer
        open={openDrawer === 'sessions' && !settingsOpen}
        activeSessionId={null}
        refreshTick={sessionRefreshTick}
        onClose={() => setOpenDrawer(null)}
        onSelectSession={handleSelectSessionFromDrawer}
        onNewSession={() => canvasRef.current?.spawnSessionNode({ displayMode: 'pill' })}
        onDeletedActiveSession={() => setSessionRefreshTick((t) => t + 1)}
        onNotify={(msg) => showToast(msg, undefined, 2400)}
      />

      {/* 快捷模型选择浮层（Ctrl+M 唤出） */}
      <ModelPickerPopover
        open={openDrawer === 'model-picker' && !settingsOpen}
        anchor="top-header"
        anchorRect={modelPickerRect}
        onClose={() => setOpenDrawer(null)}
        unifiedModels={unifiedModels}
        onUnifiedModelsRefresh={setUnifiedModels}
        config={config}
        usage={usage}
        onConfigUpdated={handleConfigUpdated}
        onOpenManageProviders={() => openSettings('providers')}
        onOpenModelConfig={() => openSettings('providers')}
        onOpenDiagnostics={() => setOpenDrawer('status')}
        diagnosticsAlert={hotkeyConflict || quarantinedCount > 0}
        onNotify={(msg) => showToast(msg, undefined, 2400)}
      />

      {/* 图 4 · Cindy 质感整页三栏设置页（Activity 保活，点击右上 ⚙ 或 Ctrl+, 零挂载秒切） */}
      {(settingsVisited || settingsOpen) && (
        <Activity mode={settingsOpen ? 'visible' : 'hidden'}>
          <SettingsPage
            open={settingsOpen}
            keepMounted
            initialNav={settingsNav}
            initialProviderId={settingsProviderId}
            onClose={() => setSettingsOpen(false)}
            config={config}
            unifiedModels={unifiedModels}
            usage={usage}
            onConfigUpdated={handleConfigUpdated}
            onProvidersChanged={handleProvidersChanged}
            themeTrack={themePrefs?.track ?? 'porcelain'}
            onSelectThemeTrack={handleSelectThemeTrack}
            followSystemTheme={Boolean(themePrefs?.followSystem)}
            onToggleFollowSystemTheme={handleToggleFollowSystemTheme}
            memoryRefreshTick={memoryRefreshTick}
            onPlaceMemoryOnCanvas={handlePlaceMemoryOnCanvas}
            onNotify={(msg) => showToast(msg, undefined, 2600)}
          />
        </Activity>
      )}

      {/* 图片灯箱与桌面框选截屏 */}
      <ImageLightbox
        open={lightbox.open}
        images={lightbox.images}
        index={lightbox.index}
        onClose={() => setLightbox((prev) => ({ ...prev, open: false }))}
        onChangeIndex={(nextIdx) => setLightbox((prev) => ({ ...prev, index: nextIdx }))}
        onNotify={(msg) => showToast(msg, undefined, 2400)}
      />
      <ScreenCaptureModal
        open={screenCapture !== null}
        capture={screenCapture}
        onCancel={() => setScreenCapture(null)}
        onConfirm={(file) => void handleConfirmScreenCapture(file)}
      />
    </div>
  );
}
