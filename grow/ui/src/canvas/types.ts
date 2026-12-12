import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type {
  AgentAccentTint,
  AgentAvatarKind,
  AgentProfile,
  AppConfig,
  Attachment,
  BuildPhase,
  CodegApprovalTicket,
  EffortLevel,
  LightboxImageItem,
  PointTarget,
  UnifiedModelsResponse,
  UsageReport,
  WiredContextPayload,
} from '../lib/types';
import type { CanvasModuleDef } from '../modules/registry';

/* ==================== 持久化集合与 KV 常量 ==================== */

export const CANVAS_NODES_COLLECTION = 'baijing_canvas_nodes_v1';
export const CANVAS_WIRES_COLLECTION = 'baijing_canvas_wires_v1';
export const CANVAS_VIEWPORT_KV_KEY = 'baijing:canvas:viewport_v1';
export const CANVAS_PREFS_KV_KEY = 'baijing:canvas:prefs_v1';
export const CANVAS_DND_MIME = 'application/x-baijing-canvas-item';

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 2.5;
export const SEMANTIC_LOD_ZOOM = 0.45;
export const SNAP_THRESHOLD_PX = 8;

/* ==================== 节点与工具枚举 ==================== */

export type CanvasNodeKind =
  | 'sticky'
  | 'sketch'
  | 'placeholder'
  | 'image'
  | 'island'
  | 'portal'
  | 'session'
  | 'bot_card'
  | 'live_widget'
  | 'module'
  | 'codeg_terminal'
  | 'codeg_acp'
  | 'codeg_diff'
  | 'memory_card';

export type SessionDisplayMode = 'pill' | 'card' | 'compact_dev' | 'collapsed';

export type CanvasTool = 'select' | 'pen' | 'bot' | 'frame' | 'sticky' | 'wire';

export type BotAvatarVariant = 'robot' | 'sketch' | 'orb' | 'shield';

export type CanvasWheelMode = 'zoom' | 'pan';

export type CanvasWireKind = 'context' | 'bus' | 'delegate';

export type StickyTone = 'ivory' | 'porcelain' | 'warm' | 'sage' | 'sky' | 'amber';

export type IslandTone = 'porcelain' | 'warm' | 'sky' | 'sage';

export type CanvasNodeStatus = 'idle' | 'running' | 'ready' | 'error';

export type AnchorSide = 'left' | 'right' | 'top' | 'bottom';

/* ==================== 视口与操控偏好 ==================== */

export interface ViewportState {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasPrefs {
  wheelMode: CanvasWheelMode;
  snapEnabled: boolean;
  showDotGrid: boolean;
}

export const DEFAULT_VIEWPORT: ViewportState = {
  x: 0,
  y: 0,
  zoom: 1,
};

export const DEFAULT_CANVAS_PREFS: CanvasPrefs = {
  wheelMode: 'zoom',
  snapEnabled: true,
  showDotGrid: true,
};

/* ==================== 手绘笔触模型 ==================== */

export interface SketchStroke {
  id: string;
  /** 相对于该 SketchNode 左上角的局部坐标点序列 */
  points: Array<[number, number]>;
  color: string;
  width: number;
}

/* ==================== 11 类一等画布节点（白布唯一真相源） ==================== */

export interface CanvasNodeBase {
  id: string;
  kind: CanvasNodeKind;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  zIndex: number;
  islandId?: string;
  status?: CanvasNodeStatus;
  statusLabel?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StickyNode extends CanvasNodeBase {
  kind: 'sticky';
  content: string;
  tone?: StickyTone;
}

export interface SketchNode extends CanvasNodeBase {
  kind: 'sketch';
  strokes: SketchStroke[];
  note?: string;
}

export type PlaceholderGrowPhase = 'seed' | 'thinking' | 'coding' | 'building' | 'done' | 'error';

export interface PlaceholderNode extends CanvasNodeBase {
  kind: 'placeholder';
  prompt: string;
  accent?: 'blue' | 'warm' | 'neutral';
  /** 方案 A：关联左侧伴生过程卡节点 ID，存在时渲染为纯白纸液态玻璃实时生长奇点 */
  growingSessionNodeId?: string;
  growingBotName?: string;
  growingPhase?: PlaceholderGrowPhase;
  growingStatusText?: string;
}

export interface ImageNode extends CanvasNodeBase {
  kind: 'image';
  /** 始终通过 uploadBlob 存储为 /api/blobs/<hash>，绝不存大体积 Base64 */
  url: string;
  hash?: string;
  mimeType?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  caption?: string;
}

export interface IslandNode extends CanvasNodeBase {
  kind: 'island';
  collapsed?: boolean;
  childIds: string[];
  tone?: IslandTone;
  description?: string;
}

export interface PortalCanvasNode extends CanvasNodeBase {
  kind: 'portal';
  /** 指向的纵向嵌套子画布空间 ID */
  targetSpaceId: string;
  /** 目标子空间绑定的 L2 空间记忆隔离键（连线时自动透传至父画布会话/Bot） */
  targetScopeKey?: string;
  /** 子画布内部节点内容摘要 */
  summary: string;
  /** 子画布内部节点数量 */
  childCount: number;
  /** 子画布代表性卡片标题微缩预览 */
  previewTitles?: string[];
}

export interface SessionCanvasNode extends CanvasNodeBase {
  kind: 'session';
  sessionId: string;
  displayMode: SessionDisplayMode;
  /** 收起前记住的展开形态，点开时精准还原 */
  lastExpandedMode?: Exclude<SessionDisplayMode, 'collapsed'>;
  projectPath?: string;
  writeConsent?: boolean;
  lastPreview?: string;
  messageCount?: number;
  isRunning?: boolean;
  /** 本会话独立绑定的供应商与模型（缺省跟随全局默认） */
  providerId?: string;
  providerName?: string;
  modelId?: string;
  modelLabel?: string;
  effort?: EffortLevel;
  /** 方案 A：本回合完成后自动收折成极简苹果玻璃小胶囊 */
  autoCollapseOnDone?: boolean;
  /** 方案 A：伴生右侧生长奇点/目标组件节点 ID */
  linkedGrowNodeId?: string;
  /** 最近一次完成回合的真实执行步数与快照 ID（用于折叠胶囊摘要与一键撤销） */
  lastStepCount?: number;
  lastSnapshotId?: string;
}

export interface ModuleCanvasNode extends CanvasNodeBase {
  kind: 'module';
  moduleId: string;
  filePath?: string;
  kvKeys?: string[];
  collections?: string[];
}

export interface CodegTerminalCanvasNode extends CanvasNodeBase {
  kind: 'codeg_terminal';
  workingDir: string;
  terminalId?: string;
  sessionId?: string;
}

export interface CodegAcpCanvasNode extends CanvasNodeBase {
  kind: 'codeg_acp';
  workingDir: string;
  agentId?: string;
  connectionId?: string;
  sessionId?: string;
  wiredPrompt?: string;
}

export interface CodegDiffCanvasNode extends CanvasNodeBase {
  kind: 'codeg_diff';
  workingDir: string;
  branch?: string;
  sessionId?: string;
}

export interface MemoryCardNode extends CanvasNodeBase {
  kind: 'memory_card';
  capsuleId?: string;
  episodeId?: string;
  scopeType?: 'space' | 'project' | 'bot';
  scopeKey?: string;
  content: string;
  tags?: string;
}

export type CodegCanvasNode =
  | CodegTerminalCanvasNode
  | CodegAcpCanvasNode
  | CodegDiffCanvasNode;

export interface BotCardNode extends CanvasNodeBase {
  kind: 'bot_card';
  agentId?: string;
  subtitle: string;
  avatarVariant: BotAvatarVariant;
  avatarKind?: AgentAvatarKind;
  avatarPreset?: string;
  avatarBlobUrl?: string;
  accentTint?: AgentAccentTint;
  breathingMotion?: boolean;
  providerLabel: string;
  botStatus: 'idle' | 'running' | 'error';
  sessionId: string;
  chatOpen?: boolean;
  providerId?: string;
  modelId?: string;
  effort?: EffortLevel;
}

export type LiveWidgetKind = 'rhythm' | 'habit' | 'kanban';
export type LiveWidgetChartStyle = 'bars' | 'progress';
export type LiveWidgetItemStage = 'todo' | 'doing' | 'done';

export interface LiveWidgetItem {
  id: string;
  text: string;
  done: boolean;
  stage?: LiveWidgetItemStage;
  streak?: number;
}

export interface LiveWidgetSnapshot {
  title: string;
  badgeLabel: string;
  widgetKind: LiveWidgetKind;
  chartStyle?: LiveWidgetChartStyle;
  items: LiveWidgetItem[];
  bars?: number[];
}

export interface LiveWidgetNode extends CanvasNodeBase {
  kind: 'live_widget';
  widgetKind: LiveWidgetKind;
  badgeLabel: string;
  items: LiveWidgetItem[];
  chartStyle?: LiveWidgetChartStyle;
  bars?: number[];
  growState?: 'growing' | 'ready' | 'quarantined';
  growBotName?: string;
  growMessage?: string;
  growSnapshotId?: string;
  growSnapshotMs?: number;
  quarantineError?: string;
  previousSnapshot?: LiveWidgetSnapshot;
  sourceFilePath?: string;
}

export type CanvasNode =
  | StickyNode
  | SketchNode
  | PlaceholderNode
  | ImageNode
  | IslandNode
  | PortalCanvasNode
  | SessionCanvasNode
  | BotCardNode
  | LiveWidgetNode
  | ModuleCanvasNode
  | CodegTerminalCanvasNode
  | CodegAcpCanvasNode
  | CodegDiffCanvasNode
  | MemoryCardNode;

/* ==================== 节点连线（Canvas Wires） ==================== */

export interface CanvasWire {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  kind: CanvasWireKind;
  label?: string;
  createdAt?: string;
}

/* ==================== 外部拖放与渲染插槽契约 ==================== */

export interface ExternalDropItem {
  kind:
    | 'memory_capsule'
    | 'memory_episode'
    | 'memory_card'
    | 'codeg_terminal'
    | 'codeg_acp'
    | 'codeg_diff'
    | 'module'
    | 'session'
    | 'sticky'
    | 'placeholder'
    | 'portal';
  title?: string;
  content?: string;
  targetSpaceId?: string;
  capsuleId?: string;
  episodeId?: string;
  scopeType?: 'space' | 'project' | 'bot';
  scopeKey?: string;
  tags?: string;
  workingDir?: string;
  agentId?: string;
  moduleId?: string;
  filePath?: string;
  kvKeys?: string[];
  collections?: string[];
  projectPath?: string;
  sessionId?: string;
  displayMode?: SessionDisplayMode;
}

export interface CanvasNodeRenderContext {
  zoom: number;
  selected: boolean;
  semanticLod: boolean;
  wiredContext: WiredContextPayload;
  wiredPrompt: string;
  upstreamNodes: CanvasNode[];
  onUpdateNode: (patch: Partial<CanvasNode>) => void;
  onRemoveNode: () => void;
  onFocusNode: () => void;
  onStartDrag?: (e: ReactPointerEvent<HTMLElement>) => void;
  onEmitBus: (topic: string, payload?: unknown) => number;
}

export interface CanvasSessionRenderContext extends CanvasNodeRenderContext {
  pendingPrompt?: {
    id: string;
    text: string;
    attachments?: Attachment[];
    pointTarget?: PointTarget | null;
    growTarget?: {
      nodeId: string;
      title?: string;
      kind?: 'placeholder' | 'live_widget' | 'module';
      width?: number;
      height?: number;
    } | null;
    autoCollapseOnDone?: boolean;
  } | null;
  onConsumePendingPrompt?: () => void;
}

export interface SnapGuide {
  axis: 'x' | 'y';
  /** 对齐线所在世界坐标 */
  coord: number;
  /** 参考线起止范围（世界坐标） */
  from: number;
  to: number;
}

export interface CanvasHistorySnapshot {
  nodes: CanvasNode[];
  wires: CanvasWire[];
}

/* ==================== 暴露给 App.tsx 的控制句柄 ==================== */

export interface InfiniteCanvasHandle {
  /** 在指定世界坐标（或当前视口中心）新建一枚会话节点，默认 pill 迷你玻璃条 */
  spawnSessionNode: (opts?: {
    x?: number;
    y?: number;
    title?: string;
    sessionId?: string;
    displayMode?: SessionDisplayMode;
    projectPath?: string;
    initialPrompt?: string;
    pointTarget?: PointTarget | null;
    providerId?: string;
    providerName?: string;
    modelId?: string;
    modelLabel?: string;
    effort?: EffortLevel;
  }) => SessionCanvasNode;
  /** 向画布投放 Codeg 重型工程节点 */
  spawnCodegNode: (
    kind: CodegCanvasNode['kind'],
    opts?: { x?: number; y?: number; title?: string; workingDir?: string; agentId?: string }
  ) => CodegCanvasNode;
  /** 从记忆抽屉投放空间记忆卡片 */
  spawnMemoryCard: (opts: {
    title: string;
    content: string;
    capsuleId?: string;
    episodeId?: string;
    scopeType?: 'space' | 'project' | 'bot';
    scopeKey?: string;
    tags?: string;
    x?: number;
    y?: number;
  }) => MemoryCardNode;
  /** 向画布同步或投放自生长 React 活模块 */
  upsertModuleNode: (mod: CanvasModuleDef, opts?: { x?: number; y?: number }) => ModuleCanvasNode;
  /** 投放任意自定义节点 */
  addNode: <T extends CanvasNode>(node: T) => T;
  /** 更新节点 */
  updateNode: (id: string, patch: Partial<CanvasNode>) => void;
  /** 移除节点及其关联连线 */
  removeNode: (id: string) => void;
  /** 在节点间创建连线 */
  connectNodes: (fromNodeId: string, toNodeId: string, kind?: CanvasWireKind, label?: string) => CanvasWire | null;
  /** 发送提示词（或 Point-to-Grow 指令）到聚焦的或新建的会话节点 */
  sendPromptToSession: (prompt: string, opts?: { sessionNodeId?: string; pointTarget?: PointTarget | null }) => void;
  /** 在画布上新建一张纵向子画布传送门卡片（同时自动创建对应子空间） */
  spawnPortalNode: (opts?: {
    x?: number;
    y?: number;
    title?: string;
    targetSpaceId?: string;
    targetScopeKey?: string;
    summary?: string;
    childCount?: number;
    previewTitles?: string[];
  }) => Promise<PortalCanvasNode | null>;
  /** 将当前选中的多张卡片及其内部连线一键收纳迁入新建子画布，并在原包围盒中心生成传送门卡片 */
  packSelectionIntoSubCanvas: (title?: string) => Promise<PortalCanvasNode | null>;
  /** 视口归位至 100% 或自适应全部节点 */
  resetViewport: () => void;
  /** 适配全部节点入屏 */
  fitAllNodes: () => void;
  /** 在 25% 鸟瞰全景与 100% 工作态之间丝滑切换 */
  toggleBirdEye: () => void;
  /** 聚焦某个节点并居中显示 */
  focusNode: (nodeId: string) => void;
  /** 在指定世界坐标（或当前视口空白区域）放一张 Bot 卡片 */
  spawnBotCard: (opts?: {
    x?: number;
    y?: number;
    agentId?: string;
    title?: string;
    subtitle?: string;
    avatarVariant?: BotAvatarVariant;
    avatarKind?: AgentAvatarKind;
    avatarPreset?: string;
    avatarBlobUrl?: string;
    accentTint?: AgentAccentTint;
    breathingMotion?: boolean;
    providerLabel?: string;
    providerId?: string;
    modelId?: string;
    effort?: EffortLevel;
    botStatus?: 'idle' | 'running' | 'error';
    chatOpen?: boolean;
  }) => BotCardNode;
  /** 展开指定 Bot 卡片旁的对话卡并可选发送一条指令 */
  summonBot: (opts: {
    botNodeId?: string;
    prompt: string;
    attachments?: Attachment[];
    pointTarget?: PointTarget | null;
  }) => void;
  /** 方案 A：以真实大脑伴生轻对话过程卡启动任务（可选连线右侧实时生长奇点，完成后自动收折） */
  launchCompanionWork: (opts: {
    prompt: string;
    attachments?: Attachment[];
    pointTarget?: PointTarget | null;
    sourceNodeId?: string;
    targetPlaceholderId?: string;
    createGrowSlot?: boolean;
    autoCollapseOnDone?: boolean;
    botName?: string;
  }) => SessionCanvasNode;
  /** 在指定坐标新建便签卡片 */
  spawnSticky: (opts?: { x?: number; y?: number; title?: string; content?: string; tone?: StickyTone }) => StickyNode;
  /** 从灵感胶囊、灵感便签、待生长框或自然语言指令在画布原地启动实时生长并落盘活组件 */
  growLiveWidget: (opts: {
    prompt: string;
    sourceNodeId?: string;
    targetPlaceholderId?: string;
    preset?: 'habit' | 'kanban' | 'review';
    botName?: string;
  }) => Promise<LiveWidgetNode | null>;
  /** 对指定活组件执行 @点我微调（自动留存上一版与 15ms 快照） */
  tweakLiveWidget: (opts: {
    nodeId: string;
    instruction: string;
    botName?: string;
  }) => Promise<LiveWidgetNode | null>;
  /** 主动将指定活组件切入单组件隔离舱或一键回退上一版 */
  rollbackLiveWidget: (nodeId: string) => Promise<boolean>;
  /** 在指定坐标放置图片卡片（使用 /api/blobs URL） */
  spawnImageCard: (opts: {
    url: string;
    hash?: string;
    title?: string;
    mimeType?: string;
    x?: number;
    y?: number;
  }) => Promise<ImageNode>;
  /** 替换当前空间全部画布内容（用于蓝图导入，等待真实持久化落盘后才 resolve） */
  replaceSpaceContent: (
    nodes: CanvasNode[],
    wires: CanvasWire[],
    viewport?: ViewportState,
    expectedSpaceId?: string
  ) => Promise<{ viewportSaveError: string | null }>;
  /** 立即刷盘当前空间挂起更改，返回是否全部成功 */
  flushPersistence: () => Promise<boolean>;
  /** 缩放控制 */
  setZoom: (zoom: number) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  /** 停止当前正在运行的对话 */
  stopActiveBotTurns: () => Promise<void>;
  /** 撤销 / 重做 */
  undo: () => void;
  redo: () => void;
  /** 获取当前快照 */
  getState: () => { nodes: CanvasNode[]; wires: CanvasWire[]; viewport: ViewportState };
}

export interface InfiniteCanvasProps {
  /** 多空间隔离标识（切换后独立加载/保存该空间的节点、连线、视口） */
  spaceId?: string;
  /** 当前空间绑定的 L2 空间记忆作用域键（自动注入本空间所有对话） */
  spaceScopeKey?: string;
  /** 已注册的 Bot 列表（用于左侧“放 Bot”工具浮层与卡片联动） */
  agents?: AgentProfile[];
  /** 自生长模块定义清单，用于连线上下文抽取源码路径、kvKeys 与 collections */
  moduleDefs?: readonly CanvasModuleDef[];
  /** 渲染自生长 React 活模块节点 */
  renderModuleNode?: (node: ModuleCanvasNode, ctx: CanvasNodeRenderContext) => ReactNode;
  /** 渲染 Codeg 三大重型活节点（PTY 终端 / ACP 多 Agent / Worktree Diff） */
  renderCodegNode?: (node: CodegCanvasNode, ctx: CanvasNodeRenderContext) => ReactNode;
  /** 可选自定义会话节点渲染器（缺省使用内建 SessionNode） */
  renderSessionNode?: (node: SessionCanvasNode, ctx: CanvasSessionRenderContext) => ReactNode;
  /** 外部拖入白布回调（如从记忆抽屉拖拽） */
  onDropExternalItem?: (item: ExternalDropItem, worldPos: { x: number; y: number }) => CanvasNode | void;
  /** 打开图片灯箱 */
  onOpenLightbox?: (images: LightboxImageItem[], startIndex: number) => void;
  /** 连线委派指令给下游 Codeg 节点时的通知回调 */
  onDelegateToCodeg?: (targetNode: CodegCanvasNode, prompt: string, sourceNodes: CanvasNode[]) => void;
  /** 当前全局构建与模型状态（透传给内建 SessionNode） */
  buildPhase?: BuildPhase;
  buildDurationMs?: number | null;
  healAttempt?: number;
  activeModelLabel?: string;
  activeBrainLabel?: string;
  /** 多供应商统一模型目录与设置回调（透传给画布内建 SessionNode 独立选脑） */
  unifiedModels?: UnifiedModelsResponse | null;
  onUnifiedModelsRefresh?: (next: UnifiedModelsResponse) => void;
  config?: AppConfig | null;
  usage?: UsageReport | null;
  onConfigUpdated?: (next: AppConfig) => void;
  onOpenProviderSettings?: () => void;
  /** 待审批票据清单（用于给关联会话显示审批提示微标） */
  pendingApprovals?: CodegApprovalTicket[];
  /** 状态同步回调 */
  onViewportChange?: (viewport: ViewportState) => void;
  onNodesChange?: (nodes: CanvasNode[]) => void;
  onWiresChange?: (wires: CanvasWire[]) => void;
  /** 是否有活跃生成中的会话/Bot（透传给顶栏状态与底栏停止按钮） */
  onRunningChange?: (runningSessionIds: string[]) => void;
  /** 画布空间水合/读取错误状态同步（用于在读取失败或未就绪时保护蓝图导出与覆盖导入） */
  onHydrationChange?: (state: { spaceId: string; hydrated: boolean; error: string | null }) => void;
  /** 点击活组件「点我微调」或 Alt+点击时回调给 App 锁定底部召唤栏 */
  onRequestPointEdit?: (target: PointTarget) => void;
  /** 当前全局已被后端编译隔离的模块列表 */
  quarantinedModules?: Array<{ filePath: string; error: string }>;
  /** 一键回退最近 15ms 快照回调（供单组件隔离自愈舱直调） */
  onRollbackLastSnapshot?: () => Promise<void>;
  /** 当前是否按住 Alt 键（用于 @点我微调 悬停视觉反馈） */
  altPressed?: boolean;
  /** 当前底栏已锁定的微调目标节点 ID（用于高亮对应卡片） */
  lockedPointNodeId?: string | null;
  /** 轻提示通知 */
  onToast?: (message: string) => void;
  /** 创建嵌套子画布空间并可选预置初始迁入节点与连线 */
  onCreateSubSpace?: (params: {
    name: string;
    initialNodes?: CanvasNode[];
    initialWires?: CanvasWire[];
  }) => Promise<{ id: string; name: string; scopeKey: string } | null>;
  /** 双击或点击「进入子画布」时触发（携带触发 DOM 供 sweepPage 波浪钻入转场定位） */
  onEnterSubSpace?: (targetSpaceId: string, triggerElement?: HTMLElement | null) => void | Promise<void>;
  /** 已知子空间的实时元数据镜像（用于在父画布微缩橱窗与连线透传中同步最新名称与节点计数） */
  subSpaceMetaMap?: Readonly<
    Record<
      string,
      {
        name: string;
        scopeKey: string;
        childCount?: number;
        summary?: string;
        previewTitles?: string[];
        exists: boolean;
      }
    >
  >;
  /** 是否显示画布专属悬浮控件并激活全局快捷键（切入 Bot 工坊或设置页时为 false） */
  chromeVisible?: boolean;
  undoHost?: HTMLDivElement | null;
  /** 允许主壳叠加极轻无阻挡悬浮微控 */
  children?: ReactNode;
}

/* ==================== ID 生成与几何纯函数 ==================== */

export function createCanvasNodeId(prefix: string): string {
  const clean = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'node';
  return `${clean}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createWireId(): string {
  return `wire_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(zoom * 1000) / 1000));
}

export function screenToWorld(
  clientX: number,
  clientY: number,
  containerRect: { left: number; top: number },
  viewport: ViewportState
): { x: number; y: number } {
  const sx = clientX - containerRect.left;
  const sy = clientY - containerRect.top;
  return {
    x: (sx - viewport.x) / viewport.zoom,
    y: (sy - viewport.y) / viewport.zoom,
  };
}

export function worldToScreen(
  worldX: number,
  worldY: number,
  viewport: ViewportState
): { x: number; y: number } {
  return {
    x: worldX * viewport.zoom + viewport.x,
    y: worldY * viewport.zoom + viewport.y,
  };
}

/** 根据节点当前展示形态（含 25% Semantic LOD 紧凑态）返回其真实视觉包围盒 */
export function getNodeVisualBounds(
  node: CanvasNode,
  semanticLod = false
): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  let base: { x: number; y: number; w: number; h: number };
  if (node.kind === 'session') {
    if (node.displayMode === 'pill') {
      base = { x: node.x, y: node.y, w: Math.max(320, Math.min(468, node.w || 416)), h: 54 };
    } else if (node.displayMode === 'collapsed') {
      base = { x: node.x, y: node.y, w: 224, h: 42 };
    } else if (node.displayMode === 'compact_dev') {
      base = { x: node.x, y: node.y, w: Math.max(320, node.w || 360), h: Math.max(300, node.h || 380) };
    } else {
      base = { x: node.x, y: node.y, w: Math.max(340, node.w || 420), h: Math.max(340, node.h || 500) };
    }
  } else if (node.kind === 'island' && node.collapsed) {
    base = { x: node.x, y: node.y, w: Math.max(240, node.w), h: 52 };
  } else {
    base = {
      x: node.x,
      y: node.y,
      w: Math.max(120, node.w),
      h: Math.max(48, node.h),
    };
  }

  if (semanticLod && node.kind !== 'island') {
    return {
      x: base.x,
      y: base.y,
      w: Math.max(base.w, 360),
      h: Math.min(Math.max(base.h, 168), 216),
    };
  }
  return base;
}

export function getNodeAnchorPoint(
  node: CanvasNode,
  side: AnchorSide,
  semanticLod = false
): { x: number; y: number } {
  const b = getNodeVisualBounds(node, semanticLod);
  switch (side) {
    case 'left':
      return { x: b.x, y: b.y + b.h / 2 };
    case 'right':
      return { x: b.x + b.w, y: b.y + b.h / 2 };
    case 'top':
      return { x: b.x + b.w / 2, y: b.y };
    case 'bottom':
      return { x: b.x + b.w / 2, y: b.y + b.h };
  }
}

/** 计算两个节点之间最自然的三次贝塞尔连线路径与中点坐标 */
export function buildBezierWireGeometry(
  fromNode: CanvasNode,
  toNode: CanvasNode,
  semanticLod = false
): {
  d: string;
  from: { x: number; y: number };
  to: { x: number; y: number };
  mid: { x: number; y: number };
  fromSide: AnchorSide;
  toSide: AnchorSide;
} {
  const fb = getNodeVisualBounds(fromNode, semanticLod);
  const tb = getNodeVisualBounds(toNode, semanticLod);
  const fcx = fb.x + fb.w / 2;
  const fcy = fb.y + fb.h / 2;
  const tcx = tb.x + tb.w / 2;
  const tcy = tb.y + tb.h / 2;
  const dx = tcx - fcx;
  const dy = tcy - fcy;

  let fromSide: AnchorSide;
  let toSide: AnchorSide;
  if (Math.abs(dx) >= Math.abs(dy)) {
    fromSide = dx >= 0 ? 'right' : 'left';
    toSide = dx >= 0 ? 'left' : 'right';
  } else {
    fromSide = dy >= 0 ? 'bottom' : 'top';
    toSide = dy >= 0 ? 'top' : 'bottom';
  }

  const from = getNodeAnchorPoint(fromNode, fromSide, semanticLod);
  const to = getNodeAnchorPoint(toNode, toSide, semanticLod);
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const offset = Math.min(180, Math.max(44, dist * 0.36));

  const cp1 = {
    x: from.x + (fromSide === 'right' ? offset : fromSide === 'left' ? -offset : 0),
    y: from.y + (fromSide === 'bottom' ? offset : fromSide === 'top' ? -offset : 0),
  };
  const cp2 = {
    x: to.x + (toSide === 'right' ? offset : toSide === 'left' ? -offset : 0),
    y: to.y + (toSide === 'bottom' ? offset : toSide === 'top' ? -offset : 0),
  };

  // 三次贝塞尔曲线在 t = 0.5 处的精确中点
  const mid = {
    x: 0.125 * from.x + 0.375 * cp1.x + 0.375 * cp2.x + 0.125 * to.x,
    y: 0.125 * from.y + 0.375 * cp1.y + 0.375 * cp2.y + 0.125 * to.y,
  };

  const d = `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${cp1.x.toFixed(1)} ${cp1.y.toFixed(1)}, ${cp2.x.toFixed(1)} ${cp2.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
  return { d, from, to, mid, fromSide, toSide };
}

export function getNodeKindLabel(kind: CanvasNodeKind): string {
  switch (kind) {
    case 'sticky':
      return '便签';
    case 'sketch':
      return '手绘';
    case 'placeholder':
      return '待生长区';
    case 'image':
      return '图片';
    case 'island':
      return '岛屿分区';
    case 'portal':
      return '子画布';
    case 'session':
      return '自由会话';
    case 'bot_card':
      return 'Bot 卡片';
    case 'live_widget':
      return '活组件';
    case 'module':
      return '自生长组件';
    case 'codeg_terminal':
      return 'PTY 终端';
    case 'codeg_acp':
      return 'CLI Agent';
    case 'codeg_diff':
      return 'Worktree Diff';
    case 'memory_card':
      return '空间记忆';
  }
}

export function isCodegCanvasNode(node: CanvasNode): node is CodegCanvasNode {
  return (
    node.kind === 'codeg_terminal' ||
    node.kind === 'codeg_acp' ||
    node.kind === 'codeg_diff'
  );
}

/** 校验并反序列化从 collections.db 读出的画布节点（安全兜底防止坏数据破坏画布） */
export function normalizeCanvasNode(raw: unknown, fallbackId?: string): CanvasNode | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : fallbackId || '';
  const kind = r.kind as CanvasNodeKind;
  if (!id) return null;
  const validKinds: CanvasNodeKind[] = [
    'sticky',
    'sketch',
    'placeholder',
    'image',
    'island',
    'portal',
    'session',
    'bot_card',
    'live_widget',
    'module',
    'codeg_terminal',
    'codeg_acp',
    'codeg_diff',
    'memory_card',
  ];
  if (!validKinds.includes(kind)) return null;

  const now = new Date().toISOString();
  const num = (v: unknown, fb: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
  const str = (v: unknown, fb = '') => (typeof v === 'string' ? v : fb);

  const base: CanvasNodeBase = {
    id,
    kind,
    title: str(r.title, getNodeKindLabel(kind)),
    x: num(r.x, 120),
    y: num(r.y, 120),
    w: Math.max(120, num(r.w, 320)),
    h: Math.max(48, num(r.h, 220)),
    zIndex: num(r.zIndex, kind === 'island' ? 1 : 10),
    ...(typeof r.islandId === 'string' && r.islandId ? { islandId: r.islandId } : {}),
    ...(r.status === 'idle' || r.status === 'running' || r.status === 'ready' || r.status === 'error'
      ? { status: r.status }
      : {}),
    ...(typeof r.statusLabel === 'string' ? { statusLabel: r.statusLabel } : {}),
    createdAt: str(r.createdAt, now),
    updatedAt: str(r.updatedAt, now),
  };

  switch (kind) {
    case 'sticky':
      return {
        ...base,
        kind: 'sticky',
        content: str(r.content),
        tone:
          r.tone === 'ivory' ||
          r.tone === 'warm' ||
          r.tone === 'sage' ||
          r.tone === 'sky' ||
          r.tone === 'amber'
            ? r.tone
            : 'porcelain',
      };
    case 'sketch': {
      const strokes: SketchStroke[] = Array.isArray(r.strokes)
        ? r.strokes
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
            .map((s, idx) => ({
              id: str(s.id, `st_${idx}`),
              color: str(s.color, '#1c1c1a'),
              width: Math.max(1, num(s.width, 2.2)),
              points: Array.isArray(s.points)
                ? s.points
                    .filter((pt): pt is [number, number] => Array.isArray(pt) && pt.length >= 2)
                    .map((pt): [number, number] => [Number(pt[0]) || 0, Number(pt[1]) || 0])
                : [],
            }))
            .filter((s) => s.points.length > 0)
        : [];
      return {
        ...base,
        kind: 'sketch',
        strokes,
        ...(typeof r.note === 'string' ? { note: r.note } : {}),
      };
    }
    case 'placeholder':
      return {
        ...base,
        kind: 'placeholder',
        prompt: str(r.prompt),
        accent: r.accent === 'warm' || r.accent === 'neutral' ? r.accent : 'blue',
      };
    case 'image': {
      const url = str(r.url);
      // 严禁加载裸 Base64，若缺失有效 URL 则跳过
      if (!url || url.startsWith('data:')) return null;
      return {
        ...base,
        kind: 'image',
        url,
        ...(typeof r.hash === 'string' ? { hash: r.hash } : {}),
        ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType } : {}),
        ...(typeof r.naturalWidth === 'number' ? { naturalWidth: r.naturalWidth } : {}),
        ...(typeof r.naturalHeight === 'number' ? { naturalHeight: r.naturalHeight } : {}),
        ...(typeof r.caption === 'string' ? { caption: r.caption } : {}),
      };
    }
    case 'island':
      return {
        ...base,
        kind: 'island',
        collapsed: Boolean(r.collapsed),
        childIds: Array.isArray(r.childIds) ? r.childIds.map(String).filter(Boolean) : [],
        tone:
          r.tone === 'warm' || r.tone === 'sky' || r.tone === 'sage' ? r.tone : 'porcelain',
        ...(typeof r.description === 'string' ? { description: r.description } : {}),
      };
    case 'portal': {
      const targetSpaceId = str(r.targetSpaceId).trim();
      if (!targetSpaceId || targetSpaceId.length > 44 || /[^a-zA-Z0-9_-]/.test(targetSpaceId)) {
        return null;
      }
      const childCount =
        typeof r.childCount === 'number' && Number.isFinite(r.childCount) && r.childCount >= 0
          ? Math.floor(r.childCount)
          : 0;
      const previewTitles = Array.isArray(r.previewTitles)
        ? r.previewTitles
            .filter((it): it is string => typeof it === 'string' && Boolean(it.trim()))
            .map((it) => it.trim().slice(0, 48))
            .slice(0, 6)
        : undefined;
      const targetScopeKey =
        typeof r.targetScopeKey === 'string' && r.targetScopeKey.trim()
          ? r.targetScopeKey.trim()
          : `space:${targetSpaceId}`;
      return {
        ...base,
        kind: 'portal',
        targetSpaceId,
        targetScopeKey,
        summary: str(r.summary),
        childCount,
        ...(previewTitles && previewTitles.length > 0 ? { previewTitles } : {}),
      };
    }
    case 'session': {
      const mode: SessionDisplayMode =
        r.displayMode === 'card' ||
        r.displayMode === 'compact_dev' ||
        r.displayMode === 'collapsed'
          ? r.displayMode
          : 'pill';
      const effort: EffortLevel | undefined =
        r.effort === 'low' ||
        r.effort === 'medium' ||
        r.effort === 'high' ||
        r.effort === 'xhigh'
          ? r.effort
          : undefined;
      return {
        ...base,
        kind: 'session',
        sessionId: str(r.sessionId),
        displayMode: mode,
        ...(r.lastExpandedMode === 'pill' ||
        r.lastExpandedMode === 'card' ||
        r.lastExpandedMode === 'compact_dev'
          ? { lastExpandedMode: r.lastExpandedMode }
          : {}),
        ...(typeof r.projectPath === 'string' ? { projectPath: r.projectPath } : {}),
        ...(typeof r.writeConsent === 'boolean' ? { writeConsent: r.writeConsent } : {}),
        ...(typeof r.lastPreview === 'string' ? { lastPreview: r.lastPreview } : {}),
        ...(typeof r.messageCount === 'number' ? { messageCount: r.messageCount } : {}),
        ...(typeof r.providerId === 'string' && r.providerId.trim()
          ? { providerId: r.providerId.trim() }
          : {}),
        ...(typeof r.providerName === 'string' && r.providerName.trim()
          ? { providerName: r.providerName.trim() }
          : {}),
        ...(typeof r.modelId === 'string' && r.modelId.trim()
          ? { modelId: r.modelId.trim() }
          : {}),
        ...(typeof r.modelLabel === 'string' && r.modelLabel.trim()
          ? { modelLabel: r.modelLabel.trim() }
          : {}),
        ...(effort ? { effort } : {}),
        ...(typeof r.autoCollapseOnDone === 'boolean' ? { autoCollapseOnDone: r.autoCollapseOnDone } : {}),
        ...(typeof r.linkedGrowNodeId === 'string' && r.linkedGrowNodeId.trim()
          ? { linkedGrowNodeId: r.linkedGrowNodeId.trim() }
          : {}),
        ...(typeof r.lastStepCount === 'number' && Number.isFinite(r.lastStepCount) && r.lastStepCount >= 0
          ? { lastStepCount: Math.floor(r.lastStepCount) }
          : {}),
        ...(typeof r.lastSnapshotId === 'string' && r.lastSnapshotId.trim()
          ? { lastSnapshotId: r.lastSnapshotId.trim() }
          : {}),
        isRunning: false,
      };
    }
    case 'bot_card': {
      const avatarVariant: BotAvatarVariant =
        r.avatarVariant === 'sketch' || r.avatarVariant === 'orb' || r.avatarVariant === 'shield'
          ? r.avatarVariant
          : 'robot';
      const avatarKind: AgentAvatarKind | undefined =
        r.avatarKind === 'animated_robot' ||
        r.avatarKind === 'custom_media' ||
        r.avatarKind === 'ai_generated' ||
        r.avatarKind === 'dynamic_spirit'
          ? r.avatarKind
          : undefined;
      const accentTint: AgentAccentTint | undefined =
        r.accentTint === 'mist_blue' ||
        r.accentTint === 'sage_green' ||
        r.accentTint === 'warm_sand' ||
        r.accentTint === 'pale_lavender' ||
        r.accentTint === 'cool_gray' ||
        r.accentTint === 'pure_white'
          ? r.accentTint
          : undefined;
      const rawAvatarBlobUrl = typeof r.avatarBlobUrl === 'string' ? r.avatarBlobUrl.trim() : '';
      const avatarBlobUrl = /^\/api\/blobs\/[a-f0-9]{64}$/i.test(rawAvatarBlobUrl)
        ? rawAvatarBlobUrl
        : undefined;
      const botStatus: 'idle' | 'running' | 'error' =
        r.botStatus === 'running' || r.botStatus === 'error' ? r.botStatus : 'idle';
      const effort: EffortLevel | undefined =
        r.effort === 'low' || r.effort === 'medium' || r.effort === 'high' || r.effort === 'xhigh'
          ? r.effort
          : undefined;
      return {
        ...base,
        kind: 'bot_card',
        ...(typeof r.agentId === 'string' && r.agentId.trim() ? { agentId: r.agentId.trim() } : {}),
        subtitle: str(r.subtitle, '智能体节点'),
        avatarVariant,
        ...(avatarKind ? { avatarKind } : {}),
        ...(typeof r.avatarPreset === 'string' && r.avatarPreset.trim()
          ? { avatarPreset: r.avatarPreset.trim() }
          : {}),
        ...(avatarBlobUrl ? { avatarBlobUrl } : {}),
        ...(accentTint ? { accentTint } : {}),
        ...(typeof r.breathingMotion === 'boolean' ? { breathingMotion: r.breathingMotion } : {}),
        providerLabel: str(r.providerLabel, 'Antigravity'),
        botStatus,
        sessionId: str(r.sessionId),
        chatOpen: Boolean(r.chatOpen),
        ...(typeof r.providerId === 'string' && r.providerId.trim() ? { providerId: r.providerId.trim() } : {}),
        ...(typeof r.modelId === 'string' && r.modelId.trim() ? { modelId: r.modelId.trim() } : {}),
        ...(effort ? { effort } : {}),
      };
    }
    case 'live_widget': {
      const parseWidgetKind = (v: unknown): LiveWidgetKind =>
        v === 'habit' || v === 'kanban' ? v : 'rhythm';
      const parseChartStyle = (v: unknown): LiveWidgetChartStyle | undefined =>
        v === 'bars' || v === 'progress' ? v : undefined;
      const parseItems = (rawItems: unknown): LiveWidgetItem[] =>
        Array.isArray(rawItems)
          ? rawItems
              .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object'))
              .map((it, idx) => {
                const stage: LiveWidgetItemStage | undefined =
                  it.stage === 'todo' || it.stage === 'doing' || it.stage === 'done'
                    ? it.stage
                    : undefined;
                const done = stage ? stage === 'done' : Boolean(it.done);
                const streak =
                  typeof it.streak === 'number' && Number.isFinite(it.streak) && it.streak >= 0
                    ? Math.floor(it.streak)
                    : undefined;
                return {
                  id: str(it.id, `item_${idx}`),
                  text: str(it.text, '待办项'),
                  done,
                  ...(stage ? { stage } : {}),
                  ...(streak !== undefined ? { streak } : {}),
                };
              })
          : [];
      const parseBars = (rawBars: unknown): number[] | undefined =>
        Array.isArray(rawBars)
          ? rawBars
              .filter((b): b is number => typeof b === 'number' && Number.isFinite(b))
              .map((b) => Math.max(8, Math.min(100, Math.round(b))))
              .slice(0, 12)
          : undefined;
      const items = parseItems(r.items);
      const bars = parseBars(r.bars);
      const chartStyle = parseChartStyle(r.chartStyle);
      const rawPrev =
        r.previousSnapshot && typeof r.previousSnapshot === 'object'
          ? (r.previousSnapshot as Record<string, unknown>)
          : null;
      const previousSnapshot: LiveWidgetSnapshot | undefined = rawPrev
        ? {
            title: str(rawPrev.title, base.title),
            badgeLabel: str(rawPrev.badgeLabel, '活组件'),
            widgetKind: parseWidgetKind(rawPrev.widgetKind),
            ...(parseChartStyle(rawPrev.chartStyle)
              ? { chartStyle: parseChartStyle(rawPrev.chartStyle) }
              : {}),
            items: parseItems(rawPrev.items),
            ...(parseBars(rawPrev.bars)?.length ? { bars: parseBars(rawPrev.bars) } : {}),
          }
        : undefined;
      // 持久化的瞬态 'growing' 在重载/重启后已无内存定时器，必须归位为 'ready'，杜绝永久卡死成僵尸生长卡
      const growState: 'ready' | 'quarantined' | undefined =
        r.growState === 'quarantined'
          ? 'quarantined'
          : r.growState === 'ready' || r.growState === 'growing'
            ? 'ready'
            : undefined;
      return {
        ...base,
        kind: 'live_widget',
        widgetKind: parseWidgetKind(r.widgetKind),
        badgeLabel: str(r.badgeLabel, '活组件'),
        items,
        ...(chartStyle ? { chartStyle } : {}),
        ...(bars && bars.length > 0 ? { bars } : {}),
        ...(growState ? { growState } : {}),
        ...(typeof r.growBotName === 'string' && r.growBotName.trim()
          ? { growBotName: r.growBotName.trim() }
          : {}),
        ...(growState !== 'ready' && typeof r.growMessage === 'string' && r.growMessage.trim()
          ? { growMessage: r.growMessage.trim() }
          : {}),
        ...(typeof r.growSnapshotId === 'string' && r.growSnapshotId.trim()
          ? { growSnapshotId: r.growSnapshotId.trim() }
          : {}),
        ...(typeof r.growSnapshotMs === 'number' && Number.isFinite(r.growSnapshotMs)
          ? { growSnapshotMs: Math.max(1, Math.round(r.growSnapshotMs)) }
          : {}),
        ...(typeof r.quarantineError === 'string' && r.quarantineError.trim()
          ? { quarantineError: r.quarantineError.trim() }
          : {}),
        ...(previousSnapshot ? { previousSnapshot } : {}),
        ...(typeof r.sourceFilePath === 'string' && r.sourceFilePath.trim()
          ? { sourceFilePath: r.sourceFilePath.trim() }
          : {}),
      };
    }
    case 'module':
      return {
        ...base,
        kind: 'module',
        moduleId: str(r.moduleId),
        ...(typeof r.filePath === 'string' ? { filePath: r.filePath } : {}),
        ...(Array.isArray(r.kvKeys) ? { kvKeys: r.kvKeys.map(String) } : {}),
        ...(Array.isArray(r.collections) ? { collections: r.collections.map(String) } : {}),
      };
    case 'codeg_terminal':
      return {
        ...base,
        kind: 'codeg_terminal',
        workingDir: str(r.workingDir),
        ...(typeof r.terminalId === 'string' ? { terminalId: r.terminalId } : {}),
        ...(typeof r.sessionId === 'string' ? { sessionId: r.sessionId } : {}),
      };
    case 'codeg_acp':
      return {
        ...base,
        kind: 'codeg_acp',
        workingDir: str(r.workingDir),
        ...(typeof r.agentId === 'string' ? { agentId: r.agentId } : {}),
        ...(typeof r.connectionId === 'string' ? { connectionId: r.connectionId } : {}),
        ...(typeof r.sessionId === 'string' ? { sessionId: r.sessionId } : {}),
        ...(typeof r.wiredPrompt === 'string' ? { wiredPrompt: r.wiredPrompt } : {}),
      };
    case 'codeg_diff':
      return {
        ...base,
        kind: 'codeg_diff',
        workingDir: str(r.workingDir),
        ...(typeof r.branch === 'string' ? { branch: r.branch } : {}),
        ...(typeof r.sessionId === 'string' ? { sessionId: r.sessionId } : {}),
      };
    case 'memory_card':
      return {
        ...base,
        kind: 'memory_card',
        ...(typeof r.capsuleId === 'string' ? { capsuleId: r.capsuleId } : {}),
        ...(typeof r.episodeId === 'string' ? { episodeId: r.episodeId } : {}),
        ...(r.scopeType === 'space' || r.scopeType === 'project' || r.scopeType === 'bot'
          ? { scopeType: r.scopeType }
          : {}),
        ...(typeof r.scopeKey === 'string' ? { scopeKey: r.scopeKey } : {}),
        content: str(r.content),
        ...(typeof r.tags === 'string' ? { tags: r.tags } : {}),
      };
  }
}

export function normalizeCanvasWire(raw: unknown, fallbackId?: string): CanvasWire | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : fallbackId || '';
  const fromNodeId = typeof r.fromNodeId === 'string' ? r.fromNodeId.trim() : '';
  const toNodeId = typeof r.toNodeId === 'string' ? r.toNodeId.trim() : '';
  if (!id || !fromNodeId || !toNodeId || fromNodeId === toNodeId) return null;
  const kind: CanvasWireKind =
    r.kind === 'bus' || r.kind === 'delegate' ? r.kind : 'context';
  return {
    id,
    fromNodeId,
    toNodeId,
    kind,
    ...(typeof r.label === 'string' && r.label.trim() ? { label: r.label.trim() } : {}),
    ...(typeof r.createdAt === 'string' ? { createdAt: r.createdAt } : {}),
  };
}
