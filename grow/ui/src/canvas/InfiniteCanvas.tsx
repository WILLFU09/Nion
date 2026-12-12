import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlignHorizontalJustifyStart,
  ArrowUpRight,
  Bot,
  Box,
  Brain,
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderInput,
  FolderKanban,
  FolderPlus,
  GitBranch,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Maximize2,
  MessageSquare,
  Minus,
  MousePointer2,
  Pencil,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  SquareDashed,
  StickyNote,
  Terminal,
  Trash2,
  Undo2,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  CanvasGlassScaleProvider,
  CanvasGlassSurface,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassButtonGroupText,
  RailDivider,
  RailPanel,
  RailSectionHeader,
} from '@/lib/glass';
import {
  bulkUpsertCollectionDocs,
  createSnapshot,
  deleteCollectionDoc,
  extractClipboardFiles,
  getKV,
  putKV,
  queryCollection,
  replaceCollections,
  stopChat,
  uploadBlob,
} from '../lib/api';
import { BEFORE_SWAP_EVENT } from '../lib/draftKeeper';
import {
  DEFAULT_SPACE_ID,
  getSpaceStorageKeys,
  summarizeSubCanvasNodes,
} from '../lib/spaces';
import {
  ReplaceSpacePartialMutationError,
  STAGE1_SEED_KV_KEY,
  STAGE1_STARTER_PLAN_A_KV_KEY,
  createSpacePersistenceCoordinator,
  hydrateSpaceWithRecoverableSeed,
  loadAllCollectionDocsFromQuery,
  type SpaceLiveState,
  type SpacePersistenceAdapter,
} from './spacePersistence';
import { useKV } from '../lib/useKV';
import type {
  AgentAccentTint,
  AgentAvatarKind,
  Attachment,
  EffortLevel,
  PointTarget,
} from '../lib/types';
import type { CanvasModuleDef } from '../modules/registry';
import { BotCardNodeView } from './BotCardNode';
import {
  BotLiveAvatar,
  agentToLegacyAvatarVariant,
  getAgentShortModelLabel,
  resolveAgentForCanvasNode,
  sortAgentsForStudio,
} from './botVisuals';
import { LiveWidgetNodeView } from './LiveWidgetNode';
import { StickyNoteNodeView } from './StickyNoteNode';
import {
  applyPointTweakToWidget,
  inferWidgetDraftFromContext,
  snapshotFromLiveWidget,
} from './growthEngine';
import { SessionNode } from './SessionNode';
import {
  CANVAS_DND_MIME,
  CANVAS_PREFS_KV_KEY,
  DEFAULT_CANVAS_PREFS,
  DEFAULT_VIEWPORT,
  MAX_ZOOM,
  SEMANTIC_LOD_ZOOM,
  SNAP_THRESHOLD_PX,
  buildBezierWireGeometry,
  clampZoom,
  createCanvasNodeId,
  createWireId,
  getNodeAnchorPoint,
  getNodeKindLabel,
  getNodeVisualBounds,
  isCodegCanvasNode,
  normalizeCanvasNode,
  normalizeCanvasWire,
  screenToWorld,
  type AnchorSide,
  type BotAvatarVariant,
  type BotCardNode,
  type CanvasHistorySnapshot,
  type CanvasNode,
  type CanvasNodeRenderContext,
  type CanvasPrefs,
  type CanvasSessionRenderContext,
  type CanvasTool,
  type CanvasWire,
  type CanvasWireKind,
  type CodegCanvasNode,
  type ExternalDropItem,
  type ImageNode,
  type InfiniteCanvasHandle,
  type InfiniteCanvasProps,
  type IslandNode,
  type IslandTone,
  type LiveWidgetNode,
  type MemoryCardNode,
  type ModuleCanvasNode,
  type PlaceholderNode,
  type PortalCanvasNode,
  type SessionCanvasNode,
  type SketchNode,
  type SketchStroke,
  type SnapGuide,
  type StickyNode,
  type StickyTone,
  type ViewportState,
} from './types';
import {
  buildDelegatePromptFromWires,
  buildWiredContextForSession,
  dispatchWireBusEvent,
  getUpstreamNodes,
} from './wireRouter';

/* ==================== 常量与柔和色板 ==================== */

const PERSIST_DEBOUNCE_MS = 280;
const MAX_HISTORY_STEPS = 40;
const BIRD_EYE_ZOOM = 0.25;

const PEN_SWATCHES: Array<{ color: string; label: string }> = [
  { color: '#1d1d1f', label: '石墨墨' },
  { color: '#007aff', label: '苹果蓝' },
];

/** 首次进入主空间时的纯简体中文「方案 A」温润苹果活白板母版（单主角我的 Bot + 手感便签 + 活组件 + 一键生长区） */
function createStage1StarterScene(): { nodes: CanvasNode[]; wires: CanvasWire[] } {
  const now = new Date().toISOString();
  const makerBotId = 'bot_maker_starter';
  const stickyGuideId = 'sticky_guide_starter';
  const rhythmId = 'widget_rhythm_starter';
  const growAreaId = 'grow_zone_starter';

  const vw = typeof window !== 'undefined' && window.innerWidth >= 960 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight >= 600 ? window.innerHeight : 800;
  const botW = 304;
  const botH = 156;
  const stickyW = 266;
  const stickyH = 214;
  const wireSpan = 96;
  const rhythmW = 314;
  const rhythmH = 256;
  const gapRight = 30;
  const growW = 272;
  const growH = 256;
  const totalW = botW + wireSpan + rhythmW + gapRight + growW;
  const startX = Math.max(82, Math.round((vw - totalW) / 2 + 12));
  const totalH = 408;
  const topY = Math.max(106, Math.round((vh - totalH) / 2 - 14));
  const stickyY = topY + 194;
  const midY = topY + 60;

  const makerBot: BotCardNode = {
    id: makerBotId,
    kind: 'bot_card',
    agentId: 'builder',
    title: '我的 Bot',
    subtitle: '专属 AI 伙伴 · 随时对话与搭工具',
    avatarVariant: 'orb',
    avatarKind: 'dynamic_spirit',
    avatarPreset: 'spirit_orb',
    accentTint: 'mist_blue',
    breathingMotion: true,
    providerLabel: 'Gemini',
    botStatus: 'idle',
    sessionId: '',
    chatOpen: false,
    x: startX,
    y: topY,
    w: botW,
    h: botH,
    zIndex: 12,
    createdAt: now,
    updatedAt: now,
  };

  const guideSticky: StickyNode = {
    id: stickyGuideId,
    kind: 'sticky',
    title: '随手试试这样玩',
    content:
      '写几句想法，点上方「长成组件」原地变活\n拖出边缘圆点，连给「我的 Bot」当上下文\n双击可随时改字，不用也可直接删除',
    tone: 'ivory',
    x: startX + 18,
    y: stickyY,
    w: stickyW,
    h: stickyH,
    zIndex: 11,
    createdAt: now,
    updatedAt: now,
  };

  const rhythmWidget: LiveWidgetNode = {
    id: rhythmId,
    kind: 'live_widget',
    widgetKind: 'rhythm',
    title: '今日节奏',
    badgeLabel: '活组件',
    items: [
      { id: 'rw_1', text: '认识「我的 Bot」与无限画布', done: true },
      { id: 'rw_2', text: '体验苹果无边记手感便签', done: true },
      { id: 'rw_3', text: '点击右边区域，长出你的第一个工具', done: false },
    ],
    x: startX + botW + wireSpan,
    y: midY,
    w: rhythmW,
    h: rhythmH,
    zIndex: 13,
    createdAt: now,
    updatedAt: now,
  };

  const growZone: PlaceholderNode = {
    id: growAreaId,
    kind: 'placeholder',
    title: '',
    prompt: '',
    accent: 'neutral',
    x: startX + botW + wireSpan + rhythmW + gapRight,
    y: midY,
    w: growW,
    h: growH,
    zIndex: 10,
    createdAt: now,
    updatedAt: now,
  };

  const wires: CanvasWire[] = [
    {
      id: 'wire_maker_to_rhythm',
      fromNodeId: makerBotId,
      toNodeId: rhythmId,
      kind: 'context',
      label: '实时生长',
      createdAt: now,
    },
    {
      id: 'wire_sticky_to_rhythm',
      fromNodeId: stickyGuideId,
      toNodeId: rhythmId,
      kind: 'context',
      createdAt: now,
    },
  ];

  return {
    nodes: [makerBot, guideSticky, rhythmWidget, growZone],
    wires,
  };
}

/** 放 Bot 工具图标（复刻图 1 左侧工具条第 3 颗：圆润 Bot 头 + 右下小加号） */
function BotPlusToolIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M12 4v2.5" />
      <circle cx="12" cy="3.2" r="1" fill="currentColor" stroke="none" />
      <rect x="4" y="6.8" width="16" height="11.4" rx="4.2" />
      <circle cx="9.2" cy="12.4" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="14.8" cy="12.4" r="1.2" fill="currentColor" stroke="none" />
      <path d="M2.2 11.5v2" />
      <path d="M21.8 11.5v2" />
      <circle cx="18.2" cy="18.2" r="3.4" fill="var(--surface-card)" stroke="currentColor" strokeWidth="1.5" />
      <path d="M18.2 16.7v3M16.7 18.2h3" strokeWidth="1.6" />
    </svg>
  );
}

const ISLAND_TONE_BG: Record<IslandTone, string> = {
  porcelain: 'var(--island-bg)',
  warm: 'color-mix(in srgb, var(--island-bg) 82%, #d0a215 18%)',
  sky: 'color-mix(in srgb, var(--island-bg) 84%, #205ea6 16%)',
  sage: 'color-mix(in srgb, var(--island-bg) 84%, #66800b 16%)',
};

const WIRE_KIND_META: Record<CanvasWireKind, { label: string; stroke: string; dash?: string }> = {
  context: { label: '上下文', stroke: 'var(--accent-blue)' },
  bus: { label: '事件总线', stroke: 'var(--status-ok)', dash: '5 4' },
  delegate: { label: '委派执行', stroke: 'var(--status-warn)', dash: '7 3' },
};

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function isInsideScrollableTarget(target: EventTarget | null, stopAt: HTMLElement | null): boolean {
  let cur = target instanceof HTMLElement ? target : null;
  while (cur && cur !== stopAt) {
    if (cur.dataset.canvasScrollable === 'true') return true;
    const style = window.getComputedStyle(cur);
    const overflowY = style.overflowY;
    const overflowX = style.overflowX;
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      cur.scrollHeight > cur.clientHeight + 2
    ) {
      return true;
    }
    if (
      (overflowX === 'auto' || overflowX === 'scroll') &&
      cur.scrollWidth > cur.clientWidth + 2
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function buildSmoothSvgPath(points: ReadonlyArray<[number, number]>): string {
  if (points.length === 0) return '';
  if (points.length === 1) {
    const [x, y] = points[0];
    return `M ${x.toFixed(1)} ${y.toFixed(1)} L ${(x + 0.1).toFixed(1)} ${(y + 0.1).toFixed(1)}`;
  }
  if (points.length === 2) {
    return `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)} L ${points[1][0].toFixed(1)} ${points[1][1].toFixed(1)}`;
  }
  let d = `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const midX = (points[i][0] + points[i + 1][0]) / 2;
    const midY = (points[i][1] + points[i + 1][1]) / 2;
    d += ` Q ${points[i][0].toFixed(1)} ${points[i][1].toFixed(1)}, ${midX.toFixed(1)} ${midY.toFixed(1)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${last[0].toFixed(1)} ${last[1].toFixed(1)}`;
  return d;
}

function runViewTransitionOrDirect(fn: () => void): void {
  const reducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const doc = typeof document !== 'undefined' ? (document as Document & {
    startViewTransition?: (cb: () => void) => unknown;
  }) : null;
  if (!reducedMotion && doc?.startViewTransition) {
    try {
      doc.startViewTransition(() => fn());
      return;
    } catch {
      /* fallback */
    }
  }
  fn();
}

function inferDefaultWireKind(fromNode: CanvasNode, toNode: CanvasNode): CanvasWireKind {
  if (isCodegCanvasNode(toNode)) return 'delegate';
  if (fromNode.kind === 'module' && toNode.kind === 'module') return 'bus';
  return 'context';
}

function readImageDimensions(url: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      resolve({
        w: img.naturalWidth || 400,
        h: img.naturalHeight || 300,
      });
    };
    img.onerror = () => resolve({ w: 400, h: 300 });
    img.src = url;
  });
}

function loadAllCollectionDocs<T>(collection: string): Promise<Array<{ id: string; data: T }>> {
  return loadAllCollectionDocsFromQuery<T>(queryCollection, collection);
}

/** 根据移动节点和静止参考节点计算磁吸位移与苹果瓷蓝对齐线 */
function computeSnapAlignment(
  movingBox: { x: number; y: number; w: number; h: number },
  staticBoxes: Array<{ x: number; y: number; w: number; h: number }>,
  thresholdWorld: number
): { dx: number; dy: number; guides: SnapGuide[] } {
  const mXs = [movingBox.x, movingBox.x + movingBox.w / 2, movingBox.x + movingBox.w];
  const mYs = [movingBox.y, movingBox.y + movingBox.h / 2, movingBox.y + movingBox.h];

  let bestDx = 0;
  let bestDistX = thresholdWorld + 1;
  let bestGuideX: SnapGuide | null = null;

  let bestDy = 0;
  let bestDistY = thresholdWorld + 1;
  let bestGuideY: SnapGuide | null = null;

  for (const sb of staticBoxes) {
    const sXs = [sb.x, sb.x + sb.w / 2, sb.x + sb.w];
    const sYs = [sb.y, sb.y + sb.h / 2, sb.y + sb.h];

    for (const mx of mXs) {
      for (const sx of sXs) {
        const dist = Math.abs(sx - mx);
        if (dist <= thresholdWorld && dist < bestDistX) {
          bestDistX = dist;
          bestDx = sx - mx;
          bestGuideX = {
            axis: 'x',
            coord: sx,
            from: Math.min(movingBox.y, sb.y) - 24,
            to: Math.max(movingBox.y + movingBox.h, sb.y + sb.h) + 24,
          };
        }
      }
    }

    for (const my of mYs) {
      for (const sy of sYs) {
        const dist = Math.abs(sy - my);
        if (dist <= thresholdWorld && dist < bestDistY) {
          bestDistY = dist;
          bestDy = sy - my;
          bestGuideY = {
            axis: 'y',
            coord: sy,
            from: Math.min(movingBox.x, sb.x) - 24,
            to: Math.max(movingBox.x + movingBox.w, sb.x + sb.w) + 24,
          };
        }
      }
    }
  }

  const guides: SnapGuide[] = [];
  if (bestGuideX) guides.push(bestGuideX);
  if (bestGuideY) guides.push(bestGuideY);
  return { dx: bestDx, dy: bestDy, guides };
}

/* ==================== 内部交互状态类型 ==================== */

interface ActiveDragState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  moved: boolean;
  /** 本次拖动涉及的所有节点初始位置（含多选和岛屿子节点） */
  origins: Map<string, { x: number; y: number }>;
  primaryId: string;
  primaryOrigin: { x: number; y: number; w: number; h: number };
}

interface ActiveResizeState {
  pointerId: number;
  nodeId: string;
  startClientX: number;
  startClientY: number;
  originW: number;
  originH: number;
  minW: number;
  minH: number;
}

interface ActivePanState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  originX: number;
  originY: number;
}

interface MarqueeBox {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  mode: 'select' | 'frame';
}

interface ActiveWireDrag {
  fromNodeId: string;
  fromPoint: { x: number; y: number };
  curPoint: { x: number; y: number };
  hoverTargetId: string | null;
}

interface ActiveStrokeDraft {
  color: string;
  width: number;
  points: Array<[number, number]>;
}

/* ==================== 25% 语义缩放轻量胶囊卡片 ==================== */

function SemanticLodCard({
  node,
  selected,
  onStartDrag,
  onDoubleClickFocus,
}: {
  node: CanvasNode;
  selected: boolean;
  onStartDrag: (e: React.PointerEvent<HTMLElement>) => void;
  onDoubleClickFocus: () => void;
}) {
  const bounds = getNodeVisualBounds(node, true);
  const statusColor =
    node.status === 'running' || (node.kind === 'session' && node.isRunning)
      ? 'var(--accent-blue)'
      : node.status === 'error'
        ? 'var(--status-danger)'
        : 'var(--status-ok)';

  const subtitle = (() => {
    switch (node.kind) {
      case 'sticky':
        return node.content.slice(0, 32) || '便签';
      case 'placeholder':
        return node.prompt.slice(0, 32) || '待生长区域';
      case 'sketch':
        return `${node.strokes.length} 条手绘笔触`;
      case 'image':
        return node.caption || '图片素材';
      case 'session':
        return (
          node.lastPreview?.slice(0, 32) ||
          (node.providerName && (node.modelLabel || node.modelId)
            ? `${node.providerName} · ${node.modelLabel || node.modelId}`
            : `${node.messageCount ?? 0} 条消息`)
        );
      case 'bot_card':
        return node.subtitle || node.providerLabel;
      case 'live_widget': {
        const done = node.items.filter((it) => it.done).length;
        return `${done}/${node.items.length} 项已完成`;
      }
      case 'module':
        return node.moduleId;
      case 'codeg_terminal':
      case 'codeg_acp':
      case 'codeg_diff':
        return node.workingDir || 'Codeg 引擎舱';
      case 'memory_card':
        return node.scopeKey || node.content.slice(0, 28);
      case 'portal':
        return `${node.childCount} 项内部节点 · ${node.summary.slice(0, 24) || '嵌套子画布'}`;
      case 'island':
        return `${node.childIds.length} 个节点`;
    }
  })();

  const Icon =
    node.kind === 'session'
      ? MessageSquare
      : node.kind === 'portal'
        ? Layers
        : node.kind === 'bot_card'
        ? Bot
        : node.kind === 'live_widget'
          ? Sparkles
          : node.kind === 'sticky'
            ? StickyNote
            : node.kind === 'sketch'
              ? Pencil
              : node.kind === 'placeholder'
                ? SquareDashed
                : node.kind === 'image'
                  ? ImageIcon
                  : node.kind === 'memory_card'
                    ? Brain
                    : node.kind === 'codeg_terminal'
                      ? Terminal
                      : node.kind === 'codeg_acp'
                        ? Cpu
                        : node.kind === 'codeg_diff'
                          ? GitBranch
                          : Box;

  return (
    <div
      data-selected={selected ? 'true' : undefined}
      onPointerDown={onStartDrag}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onDoubleClickFocus();
      }}
      title={`${node.title}（双击放大聚焦）`}
      className="canvas-lod-pill flex cursor-grab flex-col justify-between !rounded-[34px] px-7 py-5 active:cursor-grabbing"
      style={{
        width: `${bounds.w}px`,
        height: `${bounds.h}px`,
        ...(selected
          ? {
              boxShadow: 'inset 0 0 0 4px var(--accent-blue), var(--shadow-card-hover)',
            }
          : {}),
      }}
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3.5">
          <span
            className={`h-5 w-5 shrink-0 rounded-full ${
              node.status === 'running' || (node.kind === 'session' && node.isRunning)
                ? 'stream-dot'
                : ''
            }`}
            style={{ backgroundColor: statusColor }}
          />
          <Icon className="h-8 w-8 shrink-0 text-[var(--text-secondary)]" />
          <span className="truncate text-[36px] leading-[1.2] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            {node.title || getNodeKindLabel(node.kind)}
          </span>
        </div>
        <span className="shrink-0 rounded-full bg-[var(--bg-subtle)] px-4 py-1 text-[22px] leading-[1.25] font-medium text-[var(--text-secondary)]">
          {getNodeKindLabel(node.kind)}
        </span>
      </div>

      <p className="truncate text-[24px] leading-[1.35] text-[var(--text-secondary)]">{subtitle}</p>
    </div>
  );
}

/* ==================== 无限瓷白元画布主组件 ==================== */

export const InfiniteCanvas = forwardRef<InfiniteCanvasHandle, InfiniteCanvasProps>(
  function InfiniteCanvas(
    {
      spaceId = DEFAULT_SPACE_ID,
      spaceScopeKey,
      agents = [],
      moduleDefs,
      renderModuleNode,
      renderCodegNode,
      renderSessionNode,
      onDropExternalItem,
      onOpenLightbox,
      onDelegateToCodeg,
      buildPhase = 'idle',
      buildDurationMs,
      healAttempt,
      activeModelLabel,
      unifiedModels = null,
      onUnifiedModelsRefresh,
      config = null,
      usage = null,
      onConfigUpdated,
      onOpenProviderSettings,
      pendingApprovals,
      onViewportChange,
      onNodesChange,
      onWiresChange,
      onRunningChange,
      onHydrationChange,
      onRequestPointEdit,
      quarantinedModules = [],
      onRollbackLastSnapshot,
      altPressed = false,
      lockedPointNodeId = null,
      onToast,
      onCreateSubSpace,
      onEnterSubSpace,
      subSpaceMetaMap,
      chromeVisible = true,
      undoHost = null,
      children,
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const worldLayerRef = useRef<HTMLDivElement | null>(null);
    const dotGridRef = useRef<HTMLDivElement | null>(null);
    const zoomLabelRef = useRef<HTMLSpanElement | null>(null);

    /* ---------- 多空间持久化存储键（按空间隔离，严禁跨空间串写） ---------- */
    const storageKeys = useMemo(() => getSpaceStorageKeys(spaceId), [spaceId]);
    const effectiveSpaceScopeKey = spaceScopeKey || `space:${spaceId}`;

    /* ---------- 持久化状态：节点 / 连线 / 视口 / 操控偏好 / 读写错误态 ---------- */
    const [nodes, setNodes] = useState<CanvasNode[]>([]);
    const [wires, setWires] = useState<CanvasWire[]>([]);
    const [hydrated, setHydrated] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [persistError, setPersistError] = useState<string | null>(null);
    const [retryingPersist, setRetryingPersist] = useState(false);
    const [isReplacingSpace, setIsReplacingSpace] = useState(false);
    const isReplacingSpaceRef = useRef<boolean>(false);

    const [persistedViewport, , { loading: viewportKvLoading }] =
      useKV<ViewportState>(storageKeys.viewportKvKey, DEFAULT_VIEWPORT);
    const [prefs, setPrefs] = useKV<CanvasPrefs>(CANVAS_PREFS_KV_KEY, DEFAULT_CANVAS_PREFS);

    const [viewport, setViewportState] = useState<ViewportState>(DEFAULT_VIEWPORT);
    const viewportRef = useRef<ViewportState>(DEFAULT_VIEWPORT);
    const gridZoomRef = useRef(DEFAULT_VIEWPORT.zoom);
    const viewportInitializedRef = useRef(false);
    const viewportFrameRef = useRef<number | null>(null);
    const viewportSaveTimerRef = useRef<number | null>(null);
    const viewportSaveRef = useRef<ViewportState | null>(null);

    // 切换空间时重置视口水合标记，恢复新空间的独立视口
    useEffect(() => {
      viewportInitializedRef.current = false;
      viewportRef.current = DEFAULT_VIEWPORT;
      gridZoomRef.current = DEFAULT_VIEWPORT.zoom;
      setViewportState(DEFAULT_VIEWPORT);
    }, [storageKeys.viewportKvKey]);

    useEffect(() => {
      if (viewportKvLoading || viewportInitializedRef.current) return;
      viewportInitializedRef.current = true;
      if (
        persistedViewport &&
        Number.isFinite(persistedViewport.x) &&
        Number.isFinite(persistedViewport.y) &&
        Number.isFinite(persistedViewport.zoom)
      ) {
        const next: ViewportState = {
          x: persistedViewport.x,
          y: persistedViewport.y,
          zoom: clampZoom(persistedViewport.zoom),
        };
        viewportRef.current = next;
        gridZoomRef.current = next.zoom;
        setViewportState(next);
      }
    }, [persistedViewport, viewportKvLoading]);

    /* ---------- 实时 Ref 镜像（保证 60fps 手势零陈旧闭包 + 回调身份与生命周期解耦） ---------- */
    const nodesRef = useRef<CanvasNode[]>(nodes);
    nodesRef.current = nodes;
    const wiresRef = useRef<CanvasWire[]>(wires);
    wiresRef.current = wires;
    const prefsRef = useRef<CanvasPrefs>(prefs);
    prefsRef.current = prefs;
    const topZRef = useRef<number>(20);

    const onToastRef = useRef(onToast);
    onToastRef.current = onToast;
    const onCreateSubSpaceRef = useRef(onCreateSubSpace);
    onCreateSubSpaceRef.current = onCreateSubSpace;
    const onEnterSubSpaceRef = useRef(onEnterSubSpace);
    onEnterSubSpaceRef.current = onEnterSubSpace;
    const onHydrationChangeRef = useRef(onHydrationChange);
    onHydrationChangeRef.current = onHydrationChange;
    const onNodesChangeRef = useRef(onNodesChange);
    onNodesChangeRef.current = onNodesChange;
    const onWiresChangeRef = useRef(onWiresChange);
    onWiresChangeRef.current = onWiresChange;
    const onViewportChangeRef = useRef(onViewportChange);
    onViewportChangeRef.current = onViewportChange;
    const onRunningChangeRef = useRef(onRunningChange);
    onRunningChangeRef.current = onRunningChange;
    const lastHydrationEmittedRef = useRef<{
      spaceId: string;
      hydrated: boolean;
      error: string | null;
    } | null>(null);

    const emitHydrationChange = useCallback(
      (next: { spaceId: string; hydrated: boolean; error: string | null }) => {
        const prev = lastHydrationEmittedRef.current;
        if (
          prev &&
          prev.spaceId === next.spaceId &&
          prev.hydrated === next.hydrated &&
          prev.error === next.error
        ) {
          return;
        }
        lastHydrationEmittedRef.current = next;
        onHydrationChangeRef.current?.(next);
      },
      []
    );

    /* ---------- 交互态 ---------- */
    const [tool, setTool] = useState<CanvasTool>('select');
    const [penColor, setPenColor] = useState<string>(PEN_SWATCHES[0].color);
    const [botPickerOpen, setBotPickerOpen] = useState(false);
    const [zoomControlsExpanded, setZoomControlsExpanded] = useState(false);
    const [editingPlaceholderIds, setEditingPlaceholderIds] = useState<Set<string>>(() => new Set());
    const [botDispatches, setBotDispatches] = useState<
      Record<string, { id: string; text: string; attachments?: Attachment[]; pointTarget?: PointTarget | null }>
    >({});
    const runningBotSessionsRef = useRef<Set<string>>(new Set());
    const runningCanvasSessionsRef = useRef<Set<string>>(new Set());
    const growTimersRef = useRef<Map<string, number>>(new Map());
    const activeGrowIdsRef = useRef<Set<string>>(new Set());
    const [spacePressed, setSpacePressed] = useState(false);
    const [isPanning, setIsPanning] = useState(false);
    const [isDraggingNode, setIsDraggingNode] = useState(false);
    const [isZooming, setIsZooming] = useState(false);
    const zoomIdleTimerRef = useRef<number | null>(null);
    const [animateLayout, setAnimateLayout] = useState(false);

    const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
    const [selectedWireId, setSelectedWireId] = useState<string | null>(null);
    const [focusedSessionNodeId, setFocusedSessionNodeId] = useState<string | null>(null);
    const [autoFocusNodeId, setAutoFocusNodeId] = useState<string | null>(null);
    const [justSpawned, setJustSpawned] = useState<{
      id: string;
      originX: string;
      originY: string;
    } | null>(null);
    const justSpawnedTimerRef = useRef<number | null>(null);
    const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
    const [marquee, setMarquee] = useState<MarqueeBox | null>(null);
    const [wireDrag, setWireDrag] = useState<ActiveWireDrag | null>(null);
    const [strokeDraft, setStrokeDraft] = useState<ActiveStrokeDraft | null>(null);
    const [contextMenu, setContextMenu] = useState<{
      clientX: number;
      clientY: number;
      worldX: number;
      worldY: number;
    } | null>(null);
    const [pendingPrompts, setPendingPrompts] = useState<
      Record<
        string,
        {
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
        }
      >
    >({});
    const [undoBanner, setUndoBanner] = useState<string | null>(null);
    const undoBannerTimerRef = useRef<number | null>(null);

    /* ---------- 撤销栈与按空间强绑定的增量持久化协调器 ---------- */
    const historyPastRef = useRef<CanvasHistorySnapshot[]>([]);
    const historyFutureRef = useRef<CanvasHistorySnapshot[]>([]);
    const [canUndo, setCanUndo] = useState(false);

    const activeSpaceIdRef = useRef<string>(spaceId);
    const unmountedRef = useRef<boolean>(false);
    const persistTimerRef = useRef<number | null>(null);
    const urgentPersistRef = useRef(false);

    const persistenceAdapterRef = useRef<SpacePersistenceAdapter | null>(null);
    if (!persistenceAdapterRef.current) {
      persistenceAdapterRef.current = {
        loadAllCollectionDocs: (col) => loadAllCollectionDocs<Record<string, unknown>>(col),
        bulkUpsertCollectionDocs,
        deleteCollectionDoc,
        replaceCollections,
        getKV,
        putKV,
      };
    }

    const persistenceRef = useRef<ReturnType<typeof createSpacePersistenceCoordinator> | null>(null);
    if (!persistenceRef.current) {
      persistenceRef.current = createSpacePersistenceCoordinator(persistenceAdapterRef.current, {
        onPersistError: (sid, message) => {
          if (!unmountedRef.current && activeSpaceIdRef.current === sid) {
            setPersistError(message);
          }
        },
        onToastError: (message) => {
          onToastRef.current?.(message);
        },
      });
    }

    const getLiveSpaceState = useCallback((sid: string): SpaceLiveState | null => {
      if (activeSpaceIdRef.current !== sid) return null;
      return { nodes: nodesRef.current, wires: wiresRef.current };
    }, []);

    /* ---------- 手势 Ref ---------- */
    const panRef = useRef<ActivePanState | null>(null);
    const dragRef = useRef<ActiveDragState | null>(null);
    const resizeRef = useRef<ActiveResizeState | null>(null);
    const marqueeRef = useRef<MarqueeBox | null>(null);
    const strokeRef = useRef<ActiveStrokeDraft | null>(null);
    const wireDragRef = useRef<ActiveWireDrag | null>(null);
    const prevZoomBeforeBirdRef = useRef<ViewportState | null>(null);

    /* ==================== 增量防抖持久化引擎（空间强绑定 + 单飞排空 + 失败可重试） ==================== */

    const flushPersistence = useCallback(
      async (onlySpaceId?: string): Promise<boolean> => {
        if (persistTimerRef.current !== null) {
          window.clearTimeout(persistTimerRef.current);
          persistTimerRef.current = null;
        }
        return persistenceRef.current!.flushAll(onlySpaceId, getLiveSpaceState);
      },
      [getLiveSpaceState]
    );

    const schedulePersistence = useCallback(() => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
      }
      persistTimerRef.current = window.setTimeout(() => {
        persistTimerRef.current = null;
        void flushPersistence();
      }, PERSIST_DEBOUNCE_MS);
    }, [flushPersistence]);

    const markNodesDirty = useCallback(
      (ids: Iterable<string>) => {
        if (persistenceRef.current!.markNodesDirty(activeSpaceIdRef.current, ids)) {
          schedulePersistence();
        }
      },
      [schedulePersistence]
    );

    const markNodesDeleted = useCallback(
      (ids: Iterable<string>) => {
        if (persistenceRef.current!.markNodesDeleted(activeSpaceIdRef.current, ids)) {
          schedulePersistence();
        }
      },
      [schedulePersistence]
    );

    const markWiresDirty = useCallback(
      (ids: Iterable<string>) => {
        if (persistenceRef.current!.markWiresDirty(activeSpaceIdRef.current, ids)) {
          schedulePersistence();
        }
      },
      [schedulePersistence]
    );

    const markWiresDeleted = useCallback(
      (ids: Iterable<string>) => {
        if (persistenceRef.current!.markWiresDeleted(activeSpaceIdRef.current, ids)) {
          schedulePersistence();
        }
      },
      [schedulePersistence]
    );

    // 同步当前空间快照到脏批次，避免切空间前夕未 commit 的节点丢失快照
    useEffect(() => {
      persistenceRef.current!.syncSnapshots(activeSpaceIdRef.current, nodes, wires);
    }, [nodes, wires]);

    // 按当前空间从 collections.db 100% 完整恢复全部节点与连线；
    // 严格仅依赖 [spaceId, loadAttempt]，彻底与父组件回调身份解耦，杜绝重载闭环；
    // 首次主空间播种采用 seeding -> done 可恢复幂等状态机，任意步骤失败重试均可补齐。
    useEffect(() => {
      const boundSpaceId = spaceId;
      activeSpaceIdRef.current = boundSpaceId;
      let cancelled = false;

      setHydrated(false);
      setLoadError(null);
      setPersistError(null);
      emitHydrationChange({ spaceId: boundSpaceId, hydrated: false, error: null });
      historyPastRef.current = [];
      historyFutureRef.current = [];
      setCanUndo(false);
      setSelectedIds(new Set());
      setSelectedWireId(null);

      (async () => {
        try {
          const result = await hydrateSpaceWithRecoverableSeed({
            spaceId: boundSpaceId,
            adapter: persistenceAdapterRef.current!,
            createStarterScene: createStage1StarterScene,
            seedKvKey: STAGE1_SEED_KV_KEY,
            upgradeLegacyStarter: {
              versionKey: STAGE1_STARTER_PLAN_A_KV_KEY,
              createStarterScene: createStage1StarterScene,
            },
          });
          if (cancelled) return;

          topZRef.current = result.maxZ;
          setNodes(result.nodes);
          setWires(result.wires);
          setHydrated(true);
          setLoadError(null);
          emitHydrationChange({ spaceId: boundSpaceId, hydrated: true, error: null });
        } catch (err) {
          if (cancelled) return;
          const msg = err instanceof Error ? err.message : '读取本地画布存储失败';
          setHydrated(false);
          setLoadError(msg);
          emitHydrationChange({ spaceId: boundSpaceId, hydrated: false, error: msg });
        }
      })();

      return () => {
        cancelled = true;
        // 仅向旧空间自己的集合刷盘，物理杜绝跨空间串写
        if (persistenceRef.current!.hasPendingWork(boundSpaceId)) {
          persistenceRef.current!.syncSnapshots(boundSpaceId, nodesRef.current, wiresRef.current);
          void flushPersistence(boundSpaceId);
        }
      };
    }, [spaceId, loadAttempt, emitHydrationChange, flushPersistence]);

    // 页面关闭或热替换前强制落盘
    useEffect(() => {
      unmountedRef.current = false;
      const onFlush = () => {
        void flushPersistence();
      };
      window.addEventListener('pagehide', onFlush);
      window.addEventListener(BEFORE_SWAP_EVENT, onFlush);
      return () => {
        unmountedRef.current = true;
        window.removeEventListener('pagehide', onFlush);
        window.removeEventListener(BEFORE_SWAP_EVENT, onFlush);
        void flushPersistence();
      };
    }, [flushPersistence]);

    // 同步外部观察者，并在离散关键属性（如会话切换模型）变更后立即落盘防快速刷新丢失
    useEffect(() => {
      if (urgentPersistRef.current) {
        urgentPersistRef.current = false;
        void flushPersistence(activeSpaceIdRef.current);
      }
      if (hydrated) onNodesChangeRef.current?.(nodes);
    }, [nodes, hydrated, flushPersistence]);

    useEffect(() => {
      if (hydrated) onWiresChangeRef.current?.(wires);
    }, [wires, hydrated]);

    /* ==================== 视口更新 ==================== */

    const applyViewportFrame = useCallback(() => {
      const { x, y, zoom } = viewportRef.current;
      const world = worldLayerRef.current;
      if (world) world.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${zoom})`;
      const grid = dotGridRef.current;
      if (grid) {
        const gridZoom = gridZoomRef.current;
        const spacing = Math.max(14, 24 * gridZoom);
        grid.style.backgroundSize = `${spacing}px ${spacing}px`;
        grid.style.opacity = String(Math.min(0.45, Math.max(0, (gridZoom - 0.35) * 0.7)));
        grid.style.transform = `translate3d(${x % spacing}px, ${y % spacing}px, 0)`;
      }
      const label = zoomLabelRef.current;
      if (label) {
        const text = `${Math.round(zoom * 100)}%`;
        if (label.textContent !== text) label.textContent = text;
      }
    }, []);

    useLayoutEffect(() => {
      applyViewportFrame();
    }, [applyViewportFrame, chromeVisible, prefs.showDotGrid, viewport]);

    const flushViewport = useCallback((keepalive = false) => {
      if (viewportSaveTimerRef.current !== null) {
        window.clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = null;
      }
      const pending = viewportSaveRef.current;
      viewportSaveRef.current = null;
      if (!pending) return;
      void putKV(storageKeys.viewportKvKey, pending, keepalive).catch((error) => {
        console.warn('保存画布视口失败', error);
      });
    }, [storageKeys.viewportKvKey]);

    useEffect(() => {
      const onFlush = () => flushViewport(true);
      window.addEventListener('pagehide', onFlush);
      window.addEventListener(BEFORE_SWAP_EVENT, onFlush);
      return () => {
        window.removeEventListener('pagehide', onFlush);
        window.removeEventListener(BEFORE_SWAP_EVENT, onFlush);
        if (viewportFrameRef.current !== null) {
          window.cancelAnimationFrame(viewportFrameRef.current);
          viewportFrameRef.current = null;
        }
        flushViewport();
      };
    }, [flushViewport]);

    const settleViewport = useCallback(() => {
      gridZoomRef.current = viewportRef.current.zoom;
      applyViewportFrame();
      setViewportState(viewportRef.current);
    }, [applyViewportFrame]);

    const setViewport = useCallback(
      (raw: ViewportState, gesture = false) => {
        const prev = viewportRef.current;
        const next: ViewportState = {
          x: Math.round(raw.x * 100) / 100,
          y: Math.round(raw.y * 100) / 100,
          zoom: clampZoom(raw.zoom),
        };
        if (next.x === prev.x && next.y === prev.y && next.zoom === prev.zoom) return;
        viewportRef.current = next;
        if (!gesture) gridZoomRef.current = next.zoom;
        viewportInitializedRef.current = true;
        viewportSaveRef.current = next;
        if (viewportSaveTimerRef.current !== null) window.clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = window.setTimeout(flushViewport, 240);

        if (viewportFrameRef.current === null) {
          viewportFrameRef.current = window.requestAnimationFrame(() => {
            viewportFrameRef.current = null;
            applyViewportFrame();
          });
        }

        // Only semantic zoom changes need to rebuild the canvas during the gesture.
        if (!gesture || (prev.zoom < SEMANTIC_LOD_ZOOM) !== (next.zoom < SEMANTIC_LOD_ZOOM)) {
          setViewportState(next);
        }
      },
      [applyViewportFrame, flushViewport]
    );

    useEffect(() => {
      onViewportChangeRef.current?.(viewport);
    }, [viewport]);

    const getViewportCenterWorld = useCallback((): { x: number; y: number } => {
      const rect = containerRef.current?.getBoundingClientRect();
      const vp = viewportRef.current;
      const w = rect?.width || (typeof window !== 'undefined' ? window.innerWidth : 1280);
      const h = rect?.height || (typeof window !== 'undefined' ? window.innerHeight : 800);
      return {
        x: Math.round((w / 2 - vp.x) / vp.zoom),
        y: Math.round((h / 2 - vp.y) / vp.zoom),
      };
    }, []);

    /* ==================== 撤销 / 重做 ==================== */

    const showUndoToast = useCallback((label: string) => {
      if (undoBannerTimerRef.current !== null) {
        window.clearTimeout(undoBannerTimerRef.current);
      }
      setUndoBanner(label);
      undoBannerTimerRef.current = window.setTimeout(() => {
        undoBannerTimerRef.current = null;
        setUndoBanner(null);
      }, 4200);
    }, []);

    useEffect(() => {
      return () => {
        if (undoBannerTimerRef.current !== null) {
          window.clearTimeout(undoBannerTimerRef.current);
        }
        if (justSpawnedTimerRef.current !== null) {
          window.clearTimeout(justSpawnedTimerRef.current);
        }
        if (zoomIdleTimerRef.current !== null) {
          window.clearTimeout(zoomIdleTimerRef.current);
        }
        for (const timerId of growTimersRef.current.values()) {
          window.clearTimeout(timerId);
        }
        growTimersRef.current.clear();
        activeGrowIdsRef.current.clear();
      };
    }, []);

    const pushHistory = useCallback(() => {
      const snap: CanvasHistorySnapshot = {
        nodes: nodesRef.current.map((n) => ({ ...n })),
        wires: wiresRef.current.map((w) => ({ ...w })),
      };
      historyPastRef.current.push(snap);
      if (historyPastRef.current.length > MAX_HISTORY_STEPS) {
        historyPastRef.current.shift();
      }
      historyFutureRef.current = [];
      setCanUndo(true);
    }, []);

    const applySnapshotWithSync = useCallback(
      (target: CanvasHistorySnapshot) => {
        const prevNodeIds = new Set(nodesRef.current.map((n) => n.id));
        const nextNodeIds = new Set(target.nodes.map((n) => n.id));
        const removedNodes = Array.from(prevNodeIds).filter((id) => !nextNodeIds.has(id));

        const prevWireIds = new Set(wiresRef.current.map((w) => w.id));
        const nextWireIds = new Set(target.wires.map((w) => w.id));
        const removedWires = Array.from(prevWireIds).filter((id) => !nextWireIds.has(id));

        setNodes(target.nodes);
        setWires(target.wires);
        if (removedNodes.length > 0) markNodesDeleted(removedNodes);
        markNodesDirty(target.nodes.map((n) => n.id));
        if (removedWires.length > 0) markWiresDeleted(removedWires);
        markWiresDirty(target.wires.map((w) => w.id));
      },
      [markNodesDeleted, markNodesDirty, markWiresDeleted, markWiresDirty]
    );

    const undo = useCallback(() => {
      if (isReplacingSpaceRef.current) return;
      const prev = historyPastRef.current.pop();
      if (!prev) return;
      historyFutureRef.current.push({
        nodes: nodesRef.current.map((n) => ({ ...n })),
        wires: wiresRef.current.map((w) => ({ ...w })),
      });
      setCanUndo(historyPastRef.current.length > 0);
      setUndoBanner(null);
      runViewTransitionOrDirect(() => applySnapshotWithSync(prev));
    }, [applySnapshotWithSync]);

    const redo = useCallback(() => {
      if (isReplacingSpaceRef.current) return;
      const next = historyFutureRef.current.pop();
      if (!next) return;
      historyPastRef.current.push({
        nodes: nodesRef.current.map((n) => ({ ...n })),
        wires: wiresRef.current.map((w) => ({ ...w })),
      });
      setCanUndo(true);
      runViewTransitionOrDirect(() => applySnapshotWithSync(next));
    }, [applySnapshotWithSync]);

    /* ==================== 节点与连线基础 CRUD ==================== */

    const nextZIndex = useCallback((isIsland = false) => {
      if (isIsland) return 2;
      topZRef.current += 1;
      return topZRef.current;
    }, []);

    const addNodeInternal = useCallback(
      <T extends CanvasNode>(node: T, recordHistory = true): T => {
        if (isReplacingSpaceRef.current) return node;
        if (recordHistory) pushHistory();
        const nextNodes = [...nodesRef.current, node];
        nodesRef.current = nextNodes;
        setNodes(nextNodes);
        markNodesDirty([node.id]);
        return node;
      },
      [markNodesDirty, pushHistory]
    );

    const updateNodeInternal = useCallback(
      (id: string, patch: Partial<CanvasNode>) => {
        if (isReplacingSpaceRef.current) return;
        const now = new Date().toISOString();
        const isUrgentDiscretePatch =
          'providerId' in patch ||
          'providerName' in patch ||
          'modelId' in patch ||
          'modelLabel' in patch ||
          'effort' in patch ||
          'displayMode' in patch;
        if (isUrgentDiscretePatch) {
          urgentPersistRef.current = true;
        }
        setNodes((prev) =>
          prev.map((n) =>
            n.id === id ? ({ ...n, ...patch, updatedAt: now } as CanvasNode) : n
          )
        );
        markNodesDirty([id]);
      },
      [markNodesDirty]
    );

    const removeNodesInternal = useCallback(
      (ids: string[], recordHistory = true) => {
        if (isReplacingSpaceRef.current) return;
        if (ids.length === 0) return;
        const removeSet = new Set(ids);
        if (recordHistory) pushHistory();

        const removedWireIds = wiresRef.current
          .filter((w) => removeSet.has(w.fromNodeId) || removeSet.has(w.toNodeId))
          .map((w) => w.id);

        const nextNodes = nodesRef.current
          .filter((n) => !removeSet.has(n.id))
          .map((n) => {
            if (n.kind === 'island' && n.childIds.some((cid) => removeSet.has(cid))) {
              const nextChildIds = n.childIds.filter((cid) => !removeSet.has(cid));
              markNodesDirty([n.id]);
              return { ...n, childIds: nextChildIds };
            }
            if (n.islandId && removeSet.has(n.islandId)) {
              markNodesDirty([n.id]);
              return { ...n, islandId: undefined };
            }
            return n;
          });
        const nextWires = wiresRef.current.filter(
          (w) => !removeSet.has(w.fromNodeId) && !removeSet.has(w.toNodeId)
        );
        nodesRef.current = nextNodes;
        wiresRef.current = nextWires;
        setNodes(nextNodes);
        setWires(nextWires);
        setSelectedIds((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });

        markNodesDeleted(ids);
        if (removedWireIds.length > 0) markWiresDeleted(removedWireIds);
        if (recordHistory) showUndoToast(`已移除 ${ids.length} 个画布节点`);
      },
      [markNodesDeleted, markNodesDirty, markWiresDeleted, pushHistory, showUndoToast]
    );

    const focusNodeZ = useCallback(
      (id: string) => {
        const target = nodesRef.current.find((n) => n.id === id);
        if (!target) return;
        // 点击非输入型画布卡片时主动释放底栏等外部输入框焦点，确保 Delete / Backspace 立即可删选中卡片
        if (target.kind !== 'session' && target.kind !== 'sticky' && typeof document !== 'undefined') {
          const ae = document.activeElement as HTMLElement | null;
          if (ae && isEditableElement(ae) && !ae.closest(`[data-node-id="${id}"]`)) {
            ae.blur();
          }
        }
        if (target.kind === 'session') setFocusedSessionNodeId(id);
        if (target.kind === 'island') return;
        if (target.zIndex >= topZRef.current) return;
        const z = nextZIndex(false);
        updateNodeInternal(id, { zIndex: z });
      },
      [nextZIndex, updateNodeInternal]
    );

    const connectNodesInternal = useCallback(
      (
        fromNodeId: string,
        toNodeId: string,
        kind?: CanvasWireKind,
        label?: string,
        selectWire = true
      ): CanvasWire | null => {
        if (isReplacingSpaceRef.current) return null;
        if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) return null;
        const fromNode = nodesRef.current.find((n) => n.id === fromNodeId);
        const toNode = nodesRef.current.find((n) => n.id === toNodeId);
        if (!fromNode || !toNode) return null;

        const existing = wiresRef.current.find(
          (w) => w.fromNodeId === fromNodeId && w.toNodeId === toNodeId
        );
        if (existing) {
          if (label?.trim() && existing.label !== label.trim()) {
            const patched = { ...existing, label: label.trim() };
            const nextWires = wiresRef.current.map((w) => (w.id === existing.id ? patched : w));
            wiresRef.current = nextWires;
            setWires(nextWires);
            markWiresDirty([existing.id]);
            if (selectWire) setSelectedWireId(existing.id);
            return patched;
          }
          if (selectWire) setSelectedWireId(existing.id);
          return existing;
        }

        pushHistory();
        const wire: CanvasWire = {
          id: createWireId(),
          fromNodeId,
          toNodeId,
          kind: kind ?? inferDefaultWireKind(fromNode, toNode),
          ...(label?.trim() ? { label: label.trim() } : {}),
          createdAt: new Date().toISOString(),
        };
        const nextWires = [...wiresRef.current, wire];
        wiresRef.current = nextWires;
        setWires(nextWires);
        markWiresDirty([wire.id]);
        if (selectWire) setSelectedWireId(wire.id);
        return wire;
      },
      [markWiresDirty, pushHistory]
    );

    const updateWireLabelInternal = useCallback(
      (wireId: string, label: string | undefined) => {
        if (isReplacingSpaceRef.current) return;
        const nextWires = wiresRef.current.map((w) => {
          if (w.id !== wireId) return w;
          const next = { ...w };
          if (label?.trim()) next.label = label.trim();
          else delete next.label;
          return next;
        });
        wiresRef.current = nextWires;
        setWires(nextWires);
        markWiresDirty([wireId]);
      },
      [markWiresDirty]
    );

    const removeWireInternal = useCallback(
      (wireId: string) => {
        if (isReplacingSpaceRef.current) return;
        pushHistory();
        setWires((prev) => prev.filter((w) => w.id !== wireId));
        markWiresDeleted([wireId]);
        setSelectedWireId((cur) => (cur === wireId ? null : cur));
      },
      [markWiresDeleted, pushHistory]
    );

    const updateWireKind = useCallback(
      (wireId: string, kind: CanvasWireKind) => {
        if (isReplacingSpaceRef.current) return;
        pushHistory();
        setWires((prev) => prev.map((w) => (w.id === wireId ? { ...w, kind } : w)));
        markWiresDirty([wireId]);
      },
      [markWiresDirty, pushHistory]
    );

    /* ==================== 便捷节点生成工厂 ==================== */

    const triggerCausalSpawn = useCallback((id: string, originX = '50%', originY = '50%') => {
      if (justSpawnedTimerRef.current !== null) {
        window.clearTimeout(justSpawnedTimerRef.current);
      }
      setJustSpawned({ id, originX, originY });
      justSpawnedTimerRef.current = window.setTimeout(() => {
        justSpawnedTimerRef.current = null;
        setJustSpawned((cur) => (cur?.id === id ? null : cur));
      }, 260);
    }, []);

    const spawnSessionNode = useCallback(
      (opts?: {
        x?: number;
        y?: number;
        title?: string;
        sessionId?: string;
        displayMode?: SessionCanvasNode['displayMode'];
        projectPath?: string;
        initialPrompt?: string;
        pointTarget?: PointTarget | null;
        providerId?: string;
        providerName?: string;
        modelId?: string;
        modelLabel?: string;
        effort?: EffortLevel;
        spawnOrigin?: { x: string; y: string };
      }): SessionCanvasNode => {
        const center = getViewportCenterWorld();
        const mode = opts?.displayMode ?? 'pill';
        const defaultW = mode === 'pill' ? 416 : mode === 'compact_dev' ? 368 : 420;
        const defaultH = mode === 'pill' ? 54 : mode === 'compact_dev' ? 380 : 500;
        const now = new Date().toISOString();
        const id = createCanvasNodeId('sess');
        const created: SessionCanvasNode = {
          id,
          kind: 'session',
          title: opts?.title?.trim() || '新会话',
          sessionId: opts?.sessionId?.trim() || `draft_${id}`,
          displayMode: mode,
          lastExpandedMode: mode === 'collapsed' ? 'card' : mode,
          ...(opts?.projectPath ? { projectPath: opts.projectPath } : {}),
          ...(opts?.providerId ? { providerId: opts.providerId } : {}),
          ...(opts?.providerName ? { providerName: opts.providerName } : {}),
          ...(opts?.modelId ? { modelId: opts.modelId } : {}),
          ...(opts?.modelLabel ? { modelLabel: opts.modelLabel } : {}),
          ...(opts?.effort ? { effort: opts.effort } : {}),
          x: Math.round((opts?.x ?? center.x - defaultW / 2)),
          y: Math.round((opts?.y ?? center.y - defaultH / 2)),
          w: defaultW,
          h: defaultH,
          zIndex: nextZIndex(false),
          status: 'idle',
          createdAt: now,
          updatedAt: now,
        };
        urgentPersistRef.current = true;
        addNodeInternal(created, true);
        setSelectedIds(new Set([id]));
        setFocusedSessionNodeId(id);
        setAutoFocusNodeId(id);
        triggerCausalSpawn(
          id,
          opts?.spawnOrigin?.x ?? '50%',
          opts?.spawnOrigin?.y ?? '50%'
        );
        if (opts?.initialPrompt?.trim() || opts?.pointTarget) {
          setPendingPrompts((prev) => ({
            ...prev,
            [id]: {
              id: `pr_${Date.now().toString(36)}`,
              text: opts.initialPrompt ?? '',
              pointTarget: opts.pointTarget ?? null,
            },
          }));
        }
        return created;
      },
      [addNodeInternal, getViewportCenterWorld, nextZIndex, triggerCausalSpawn]
    );

    const spawnCodegNode = useCallback(
      (
        kind: CodegCanvasNode['kind'],
        opts?: { x?: number; y?: number; title?: string; workingDir?: string; agentId?: string }
      ): CodegCanvasNode => {
        const center = getViewportCenterWorld();
        const now = new Date().toISOString();
        const w = kind === 'codeg_diff' ? 560 : 520;
        const h = kind === 'codeg_terminal' ? 380 : 440;
        const id = createCanvasNodeId(kind.replace('codeg_', 'cg_'));
        const offset = (nodesRef.current.length % 5) * 24;
        const base = {
          id,
          title: opts?.title?.trim() || getNodeKindLabel(kind),
          x: Math.round(opts?.x ?? center.x - w / 2 + offset),
          y: Math.round(opts?.y ?? center.y - h / 2 + offset),
          w,
          h,
          zIndex: nextZIndex(false),
          workingDir: opts?.workingDir?.trim() || '',
          sessionId: `codeg_${id}`,
          createdAt: now,
          updatedAt: now,
        };
        const created: CodegCanvasNode =
          kind === 'codeg_terminal'
            ? { ...base, kind: 'codeg_terminal' }
            : kind === 'codeg_acp'
              ? {
                  ...base,
                  kind: 'codeg_acp',
                  ...(opts?.agentId ? { agentId: opts.agentId } : {}),
                }
              : { ...base, kind: 'codeg_diff' };

        addNodeInternal(created, true);
        setSelectedIds(new Set([id]));
        return created;
      },
      [addNodeInternal, getViewportCenterWorld, nextZIndex]
    );

    const spawnMemoryCard = useCallback(
      (opts: {
        title: string;
        content: string;
        capsuleId?: string;
        episodeId?: string;
        scopeType?: 'space' | 'project' | 'bot';
        scopeKey?: string;
        tags?: string;
        x?: number;
        y?: number;
      }): MemoryCardNode => {
        const center = getViewportCenterWorld();
        const now = new Date().toISOString();
        const w = 310;
        const h = 190;
        const offset = (nodesRef.current.length % 5) * 20;
        const created: MemoryCardNode = {
          id: createCanvasNodeId('mem'),
          kind: 'memory_card',
          title: opts.title?.trim() || '空间记忆',
          content: opts.content || '',
          ...(opts.capsuleId ? { capsuleId: opts.capsuleId } : {}),
          ...(opts.episodeId ? { episodeId: opts.episodeId } : {}),
          ...(opts.scopeType ? { scopeType: opts.scopeType } : {}),
          ...(opts.scopeKey ? { scopeKey: opts.scopeKey } : {}),
          ...(opts.tags ? { tags: opts.tags } : {}),
          x: Math.round(opts.x ?? center.x - w / 2 + offset),
          y: Math.round(opts.y ?? center.y - h / 2 + offset),
          w,
          h,
          zIndex: nextZIndex(false),
          createdAt: now,
          updatedAt: now,
        };
        addNodeInternal(created, true);
        setSelectedIds(new Set([created.id]));
        return created;
      },
      [addNodeInternal, getViewportCenterWorld, nextZIndex]
    );

    const upsertModuleNode = useCallback(
      (mod: CanvasModuleDef, opts?: { x?: number; y?: number }): ModuleCanvasNode => {
        const existing = nodesRef.current.find(
          (n): n is ModuleCanvasNode => n.kind === 'module' && n.moduleId === mod.id
        );
        if (existing) {
          updateNodeInternal(existing.id, {
            title: mod.title,
            filePath: mod.filePath,
            kvKeys: mod.kvKeys,
            collections: mod.collections,
          });
          return existing;
        }
        const center = getViewportCenterWorld();
        let slot: {
          placeholderId: string;
          sessionNodeId: string;
          x: number;
          y: number;
          w: number;
          h: number;
          createdAt: number;
        } | null = null;
        try {
          const rawSlot = window.localStorage.getItem('nion:pending_grow_slot_v1');
          if (rawSlot) {
            const parsed = JSON.parse(rawSlot);
            if (
              parsed &&
              typeof parsed.x === 'number' &&
              typeof parsed.y === 'number' &&
              typeof parsed.createdAt === 'number' &&
              Date.now() - parsed.createdAt < 10 * 60 * 1000
            ) {
              slot = parsed;
              window.localStorage.removeItem('nion:pending_grow_slot_v1');
            }
          }
        } catch {
          /* ignore storage parse error */
        }

        const w = mod.defaultLayout?.w ?? slot?.w ?? 380;
        const h = mod.defaultLayout?.h ?? slot?.h ?? 280;
        const now = new Date().toISOString();
        const created: ModuleCanvasNode = {
          id: `mod_${mod.id}`,
          kind: 'module',
          moduleId: mod.id,
          title: mod.title,
          filePath: mod.filePath,
          ...(mod.kvKeys ? { kvKeys: mod.kvKeys } : {}),
          ...(mod.collections ? { collections: mod.collections } : {}),
          x: Math.round(opts?.x ?? slot?.x ?? mod.defaultLayout?.x ?? center.x - w / 2),
          y: Math.round(opts?.y ?? slot?.y ?? mod.defaultLayout?.y ?? center.y - h / 2),
          w,
          h,
          zIndex: nextZIndex(false),
          createdAt: now,
          updatedAt: now,
        };
        if (slot?.placeholderId && nodesRef.current.some((n) => n.id === slot!.placeholderId)) {
          removeNodesInternal([slot.placeholderId], false);
        }
        addNodeInternal(created, false);
        triggerCausalSpawn(created.id, '50%', '50%');
        if (slot?.sessionNodeId && nodesRef.current.some((n) => n.id === slot!.sessionNodeId)) {
          connectNodesInternal(slot.sessionNodeId, created.id, 'context', '已生成', false);
          updateNodeInternal(slot.sessionNodeId, { linkedGrowNodeId: created.id });
        }
        return created;
      },
      [
        addNodeInternal,
        connectNodesInternal,
        getViewportCenterWorld,
        nextZIndex,
        removeNodesInternal,
        triggerCausalSpawn,
        updateNodeInternal,
      ]
    );

    const spawnStickyAt = useCallback(
      (
        worldX: number,
        worldY: number,
        title = '灵感便签',
        content = '',
        tone: StickyTone = 'ivory'
      ): StickyNode => {
        const now = new Date().toISOString();
        const w = 268;
        const h = 236;
        const created: StickyNode = {
          id: createCanvasNodeId('sticky'),
          kind: 'sticky',
          title,
          content,
          tone,
          x: Math.round(worldX - w / 2),
          y: Math.round(worldY - h / 2),
          w,
          h,
          zIndex: nextZIndex(false),
          createdAt: now,
          updatedAt: now,
        };
        urgentPersistRef.current = true;
        addNodeInternal(created, true);
        setSelectedIds(new Set([created.id]));
        setAutoFocusNodeId(created.id);
        return created;
      },
      [addNodeInternal, nextZIndex]
    );

    const spawnImageFromFiles = useCallback(
      async (files: File[], worldAnchor?: { x: number; y: number }) => {
        const imageFiles = files.filter((f) => f.type.startsWith('image/'));
        if (imageFiles.length === 0) return;

        const base = worldAnchor ?? getViewportCenterWorld();
        for (let i = 0; i < imageFiles.length; i += 1) {
          const file = imageFiles[i];
          try {
            const meta = await uploadBlob(file, file.name);
            const dim = await readImageDimensions(meta.url);
            const maxSide = 380;
            const scale = Math.min(1, maxSide / Math.max(dim.w, dim.h));
            const w = Math.max(180, Math.round(dim.w * scale));
            const h = Math.max(120, Math.round(dim.h * scale) + 34);
            const now = new Date().toISOString();
            const imgNode: ImageNode = {
              id: createCanvasNodeId('img'),
              kind: 'image',
              title: file.name.replace(/\.[^.]+$/, '') || '图片',
              url: meta.url,
              hash: meta.hash,
              mimeType: meta.mimeType,
              naturalWidth: dim.w,
              naturalHeight: dim.h,
              x: Math.round(base.x - w / 2 + i * 28),
              y: Math.round(base.y - h / 2 + i * 28),
              w,
              h,
              zIndex: nextZIndex(false),
              createdAt: now,
              updatedAt: now,
            };
            addNodeInternal(imgNode, true);
            setSelectedIds(new Set([imgNode.id]));
          } catch (err) {
            onToastRef.current?.(err instanceof Error ? err.message : `上传图片「${file.name}」失败`);
          }
        }
      },
      [addNodeInternal, getViewportCenterWorld, nextZIndex]
    );

    /* ==================== 智能排版：一键理顺对齐 & 打包成岛屿分区 ==================== */

    const handleTidyAlignSelected = useCallback(() => {
      if (isReplacingSpaceRef.current) return;
      const targetList = nodesRef.current.filter(
        (n) => selectedIds.has(n.id) && n.kind !== 'island'
      );
      if (targetList.length < 2) return;

      pushHistory();
      // 按阅读顺序（先近似行，再按 X）排列，视觉更符合直觉
      const sorted = [...targetList].sort((a, b) => {
        if (Math.abs(a.y - b.y) > 90) return a.y - b.y;
        return a.x - b.x;
      });

      const minX = Math.min(...sorted.map((n) => n.x));
      const minY = Math.min(...sorted.map((n) => n.y));
      const cols = Math.min(4, Math.max(2, Math.ceil(Math.sqrt(sorted.length))));
      const gapX = 28;
      const gapY = 28;

      const colWidths = new Array<number>(cols).fill(0);
      const rowHeights = new Array<number>(Math.ceil(sorted.length / cols)).fill(0);

      sorted.forEach((n, idx) => {
        const b = getNodeVisualBounds(n);
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        colWidths[col] = Math.max(colWidths[col], b.w);
        rowHeights[row] = Math.max(rowHeights[row], b.h);
      });

      const nextPos = new Map<string, { x: number; y: number }>();
      sorted.forEach((n, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        let x = minX;
        for (let c = 0; c < col; c += 1) x += colWidths[c] + gapX;
        let y = minY;
        for (let r = 0; r < row; r += 1) y += rowHeights[r] + gapY;
        nextPos.set(n.id, { x: Math.round(x), y: Math.round(y) });
      });

      setAnimateLayout(true);
      const now = new Date().toISOString();
      runViewTransitionOrDirect(() => {
        setNodes((prev) =>
          prev.map((n) => {
            const p = nextPos.get(n.id);
            return p ? { ...n, x: p.x, y: p.y, updatedAt: now } : n;
          })
        );
      });
      markNodesDirty(nextPos.keys());
      window.setTimeout(() => setAnimateLayout(false), 280);
      showUndoToast(`已理顺对齐 ${sorted.length} 张卡片`);
    }, [markNodesDirty, pushHistory, selectedIds, showUndoToast]);

    const handleGroupIntoIsland = useCallback(() => {
      if (isReplacingSpaceRef.current) return;
      const targetList = nodesRef.current.filter(
        (n) => selectedIds.has(n.id) && n.kind !== 'island'
      );
      if (targetList.length < 2) return;

      pushHistory();
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const n of targetList) {
        const b = getNodeVisualBounds(n);
        minX = Math.min(minX, b.x);
        minY = Math.min(minY, b.y);
        maxX = Math.max(maxX, b.x + b.w);
        maxY = Math.max(maxY, b.y + b.h);
      }

      const padX = 28;
      const padTop = 58;
      const padBottom = 28;
      const now = new Date().toISOString();
      const islandId = createCanvasNodeId('island');
      const childIds = targetList.map((n) => n.id);

      const island: IslandNode = {
        id: islandId,
        kind: 'island',
        title: `岛屿分区 · ${nodesRef.current.filter((n) => n.kind === 'island').length + 1}`,
        childIds,
        collapsed: false,
        tone: 'porcelain',
        x: Math.round(minX - padX),
        y: Math.round(minY - padTop),
        w: Math.round(maxX - minX + padX * 2),
        h: Math.round(maxY - minY + padTop + padBottom),
        zIndex: 2,
        createdAt: now,
        updatedAt: now,
      };

      const childSet = new Set(childIds);
      runViewTransitionOrDirect(() => {
        setNodes((prev) => [
          island,
          ...prev.map((n) =>
            childSet.has(n.id) ? { ...n, islandId, updatedAt: now } : n
          ),
        ]);
      });
      setSelectedIds(new Set([islandId]));
      markNodesDirty([islandId, ...childIds]);
      showUndoToast(`已打包 ${childIds.length} 项为岛屿分区`);
    }, [markNodesDirty, pushHistory, selectedIds, showUndoToast]);

    /* ==================== 视口归位 / 鸟瞰 / 聚焦 ==================== */

    const resetViewport = useCallback(() => {
      prevZoomBeforeBirdRef.current = null;
      setViewport({ x: 0, y: 0, zoom: 1 });
    }, [setViewport]);

    const fitAllNodes = useCallback(() => {
      const list = nodesRef.current;
      const rect = containerRef.current?.getBoundingClientRect();
      const vw = rect?.width || window.innerWidth;
      const vh = rect?.height || window.innerHeight;
      if (list.length === 0) {
        setViewport({ x: 0, y: 0, zoom: 1 });
        return;
      }
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const n of list) {
        const b = getNodeVisualBounds(n);
        minX = Math.min(minX, b.x);
        minY = Math.min(minY, b.y);
        maxX = Math.max(maxX, b.x + b.w);
        maxY = Math.max(maxY, b.y + b.h);
      }
      const contentW = Math.max(200, maxX - minX);
      const contentH = Math.max(200, maxY - minY);
      const pad = 96;
      const zoom = clampZoom(Math.min(1, (vw - pad * 2) / contentW, (vh - pad * 2) / contentH));
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      setViewport({
        x: vw / 2 - cx * zoom,
        y: vh / 2 - cy * zoom,
        zoom,
      });
    }, [setViewport]);

    const focusNodeViewport = useCallback(
      (nodeId: string) => {
        const target = nodesRef.current.find((n) => n.id === nodeId);
        if (!target) return;
        const rect = containerRef.current?.getBoundingClientRect();
        const vw = rect?.width || window.innerWidth;
        const vh = rect?.height || window.innerHeight;
        const b = getNodeVisualBounds(target);
        const zoom = 1;
        setViewport({
          x: vw / 2 - (b.x + b.w / 2) * zoom,
          y: vh / 2 - (b.y + b.h / 2) * zoom,
          zoom,
        });
        setSelectedIds(new Set([nodeId]));
        focusNodeZ(nodeId);
      },
      [focusNodeZ, setViewport]
    );

    const toggleBirdEye = useCallback(() => {
      const cur = viewportRef.current;
      const rect = containerRef.current?.getBoundingClientRect();
      const vw = rect?.width || window.innerWidth;
      const vh = rect?.height || window.innerHeight;

      if (cur.zoom < SEMANTIC_LOD_ZOOM) {
        if (prevZoomBeforeBirdRef.current) {
          setViewport(prevZoomBeforeBirdRef.current);
          prevZoomBeforeBirdRef.current = null;
        } else {
          const cx = (vw / 2 - cur.x) / cur.zoom;
          const cy = (vh / 2 - cur.y) / cur.zoom;
          setViewport({ x: vw / 2 - cx, y: vh / 2 - cy, zoom: 1 });
        }
        return;
      }

      prevZoomBeforeBirdRef.current = cur;
      const list = nodesRef.current;
      let cx = (vw / 2 - cur.x) / cur.zoom;
      let cy = (vh / 2 - cur.y) / cur.zoom;
      if (list.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const n of list) {
          const b = getNodeVisualBounds(n);
          minX = Math.min(minX, b.x);
          minY = Math.min(minY, b.y);
          maxX = Math.max(maxX, b.x + b.w);
          maxY = Math.max(maxY, b.y + b.h);
        }
        cx = (minX + maxX) / 2;
        cy = (minY + maxY) / 2;
      }
      setViewport({
        x: vw / 2 - cx * BIRD_EYE_ZOOM,
        y: vh / 2 - cy * BIRD_EYE_ZOOM,
        zoom: BIRD_EYE_ZOOM,
      });
    }, [setViewport]);

    /* ==================== 实时造物闭环：灵感便签 / 框选造物 / @点我微调 / 隔离自愈 ==================== */

    const emitRunningSessions = useCallback(() => {
      const combined = new Set<string>([
        ...runningBotSessionsRef.current,
        ...runningCanvasSessionsRef.current,
        ...activeGrowIdsRef.current,
      ]);
      onRunningChangeRef.current?.(Array.from(combined));
    }, []);

    // 同步主脑自由会话节点（SessionCanvasNode）的运行状态到顶栏状态指示与底栏一键停止
    useEffect(() => {
      const nextSet = new Set<string>();
      for (const n of nodes) {
        if (n.kind === 'session' && n.isRunning) {
          nextSet.add(n.sessionId || n.id);
        }
      }
      const prevSet = runningCanvasSessionsRef.current;
      let changed = nextSet.size !== prevSet.size;
      if (!changed) {
        for (const sid of nextSet) {
          if (!prevSet.has(sid)) {
            changed = true;
            break;
          }
        }
      }
      if (changed) {
        runningCanvasSessionsRef.current = nextSet;
        emitRunningSessions();
      }
    }, [nodes, emitRunningSessions]);

    // 当已知子空间元数据更新（如子画布重命名或卡片增减）时，自动同步父画布上的传送门卡片以保持连线上下文新鲜
    useEffect(() => {
      if (!hydrated || !subSpaceMetaMap || isReplacingSpaceRef.current) return;
      const dirtyPortalIds: string[] = [];
      setNodes((prev) => {
        let mutated = false;
        const now = new Date().toISOString();
        const next = prev.map((n) => {
          if (n.kind !== 'portal') return n;
          const meta = subSpaceMetaMap[n.targetSpaceId];
          if (!meta || !meta.exists) return n;
          const nextTitle = meta.name || n.title;
          const nextScope = meta.scopeKey || n.targetScopeKey;
          const nextCount = meta.childCount !== undefined ? meta.childCount : n.childCount;
          const nextSummary = meta.summary !== undefined ? meta.summary : n.summary;
          const nextPreviews =
            meta.previewTitles !== undefined ? meta.previewTitles : n.previewTitles;
          const samePreviews =
            (nextPreviews?.join('\u0001') ?? '') === (n.previewTitles?.join('\u0001') ?? '');
          if (
            nextTitle === n.title &&
            nextScope === n.targetScopeKey &&
            nextCount === n.childCount &&
            nextSummary === n.summary &&
            samePreviews
          ) {
            return n;
          }
          mutated = true;
          dirtyPortalIds.push(n.id);
          return {
            ...n,
            title: nextTitle,
            targetScopeKey: nextScope,
            childCount: nextCount,
            summary: nextSummary,
            ...(nextPreviews && nextPreviews.length > 0
              ? { previewTitles: nextPreviews }
              : { previewTitles: undefined }),
            updatedAt: now,
          };
        });
        return mutated ? next : prev;
      });
      if (dirtyPortalIds.length > 0) {
        markNodesDirty(dirtyPortalIds);
      }
    }, [hydrated, subSpaceMetaMap, markNodesDirty]);

    const settleGrowingWidget = useCallback(
      (widgetId: string, wireId?: string | null) => {
        const prevTimer = growTimersRef.current.get(widgetId);
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer);
          growTimersRef.current.delete(widgetId);
        }
        activeGrowIdsRef.current.delete(widgetId);
        emitRunningSessions();

        const current = nodesRef.current.find(
          (n): n is LiveWidgetNode => n.id === widgetId && n.kind === 'live_widget'
        );
        if (current && current.growState === 'growing') {
          urgentPersistRef.current = true;
          updateNodeInternal(widgetId, {
            growState: 'ready',
            growMessage: undefined,
          });
        }
        if (wireId) {
          updateWireLabelInternal(wireId, '实时生长');
        }
      },
      [emitRunningSessions, updateNodeInternal, updateWireLabelInternal]
    );

    const growLiveWidget = useCallback(
      async (opts: {
        prompt: string;
        sourceNodeId?: string;
        targetPlaceholderId?: string;
        preset?: 'habit' | 'kanban' | 'review';
        botName?: string;
      }): Promise<LiveWidgetNode | null> => {
        if (isReplacingSpaceRef.current) return null;

        const targetPh = opts.targetPlaceholderId
          ? nodesRef.current.find(
              (n): n is PlaceholderNode => n.id === opts.targetPlaceholderId && n.kind === 'placeholder'
            ) ?? null
          : null;

        let sourceNode: CanvasNode | null = opts.sourceNodeId
          ? nodesRef.current.find((n) => n.id === opts.sourceNodeId) ?? null
          : null;

        if (!sourceNode && targetPh) {
          const ups = getUpstreamNodes(targetPh.id, nodesRef.current, wiresRef.current);
          sourceNode =
            ups.find((n) => n.kind === 'sticky') ??
            ups.find((n) => n.kind === 'sketch' || n.kind === 'image') ??
            ups[0] ??
            null;
        }
        if (!sourceNode && !opts.preset) {
          // 若未指定源节点，自动关联当前选中的或画布上唯一/最近的灵感便签
          sourceNode =
            nodesRef.current.find((n) => n.kind === 'sticky' && selectedIds.has(n.id)) ??
            nodesRef.current.find((n) => n.kind === 'sticky') ??
            null;
        }

        // 用户主动点灵感预设芯片（preset）时，按预设纯净生成，不被上游/闲置便签覆盖标题与条目
        const sourceSticky =
          !opts.preset && sourceNode?.kind === 'sticky' ? sourceNode : null;
        const draft = inferWidgetDraftFromContext({
          prompt: opts.prompt,
          sourceSticky,
          sourcePlaceholder: targetPh,
          preset: opts.preset,
        });

        const botLabel = opts.botName?.trim() || '造物 Bot';

        // 1. 造物前自动拍下真实内核内容寻址快照（仅使用实测耗时，失败时明确提示仅本地撤销可用）
        let snapId: string | undefined;
        let snapMs: number | undefined;
        let snapFailReason: string | null = null;
        const snapStart = performance.now();
        try {
          const snap = await createSnapshot(`造物前自动快照 · ${draft.title}`, 'auto');
          snapId = snap.id;
          const measured = typeof snap.durationMs === 'number' && Number.isFinite(snap.durationMs)
            ? snap.durationMs
            : performance.now() - snapStart;
          snapMs = Math.max(1, Math.round(measured));
        } catch (err) {
          snapFailReason =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : '内核快照服务暂不可用';
          onToastRef.current?.(
            `内核快照创建失败（${snapFailReason}），组件仍会本地落盘并保留单卡撤销能力`
          );
        }

        // 2. 确定目标坐标：若来自框选造物则原地替换；若来自灵感便签则在便签右侧自然展开（对齐图 3）
        const center = getViewportCenterWorld();
        const w = targetPh ? Math.max(306, Math.min(380, Math.round(targetPh.w))) : 316;
        const h = targetPh ? Math.max(250, Math.round(targetPh.h)) : 262;
        let x: number;
        let y: number;
        if (targetPh) {
          x = Math.round(targetPh.x);
          y = Math.round(targetPh.y);
        } else if (sourceNode) {
          x = Math.round(sourceNode.x + sourceNode.w + 150);
          y = Math.round(sourceNode.y + 84);
        } else {
          const existingWidgets = nodesRef.current.filter((n) => n.kind === 'live_widget').length;
          x = Math.round(center.x - w / 2 + (existingWidgets % 3) * 32);
          y = Math.round(center.y - h / 2 + (existingWidgets % 3) * 24);
        }

        const now = new Date().toISOString();
        const widgetId = createCanvasNodeId('widget');
        const created: LiveWidgetNode = {
          id: widgetId,
          kind: 'live_widget',
          widgetKind: draft.widgetKind,
          title: draft.title,
          badgeLabel: draft.badgeLabel,
          items: draft.items,
          chartStyle: draft.chartStyle ?? 'bars',
          bars: draft.bars,
          growState: 'growing',
          growBotName: botLabel,
          growMessage:
            typeof snapMs === 'number'
              ? `${botLabel} 正在编织组件 · ${snapMs}ms 快照已就绪`
              : `${botLabel} 正在编织组件 · 内核快照失败（仅本地撤销可用）`,
          ...(snapId ? { growSnapshotId: snapId } : {}),
          ...(typeof snapMs === 'number' ? { growSnapshotMs: snapMs } : {}),
          x,
          y,
          w,
          h,
          zIndex: nextZIndex(false),
          createdAt: now,
          updatedAt: now,
        };

        // 如果替换待生长框，先收集连向该框的上游连线再原地演化
        const incomingSourceIds: string[] = [];
        if (targetPh) {
          for (const wire of wiresRef.current) {
            if (wire.toNodeId === targetPh.id && !incomingSourceIds.includes(wire.fromNodeId)) {
              incomingSourceIds.push(wire.fromNodeId);
            }
          }
          removeNodesInternal([targetPh.id], false);
        }

        urgentPersistRef.current = true;
        addNodeInternal(created, true);
        setSelectedIds(new Set([widgetId]));

        // 3. 自动建立图 3 同款柔蓝贝塞尔曲线（中段轻胶囊「正在长出」）
        let primaryWireId: string | null = null;
        const sourcesToWire = new Set<string>(incomingSourceIds);
        if (sourceNode) sourcesToWire.add(sourceNode.id);
        for (const srcId of sourcesToWire) {
          const wObj = connectNodesInternal(srcId, widgetId, 'context', '正在长出', false);
          if (wObj && !primaryWireId) primaryWireId = wObj.id;
        }

        // 4. 进入短暂清晰的编织态（支持底栏停止键随时提前定格，落盘后真正可交互）
        activeGrowIdsRef.current.add(widgetId);
        emitRunningSessions();

        const reducedMotion =
          typeof window !== 'undefined' &&
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        const dwellMs = reducedMotion ? 320 : 2500;

        const timerId = window.setTimeout(() => {
          settleGrowingWidget(widgetId, primaryWireId);
        }, dwellMs);
        growTimersRef.current.set(widgetId, timerId);

        return created;
      },
      [
        addNodeInternal,
        connectNodesInternal,
        emitRunningSessions,
        getViewportCenterWorld,
        nextZIndex,
        removeNodesInternal,
        selectedIds,
        settleGrowingWidget,
      ]
    );

    const tweakLiveWidget = useCallback(
      async (opts: {
        nodeId: string;
        instruction: string;
        botName?: string;
      }): Promise<LiveWidgetNode | null> => {
        if (isReplacingSpaceRef.current) return null;
        const target = nodesRef.current.find(
          (n): n is LiveWidgetNode => n.id === opts.nodeId && n.kind === 'live_widget'
        );
        if (!target) return null;

        const botLabel = opts.botName?.trim() || '造物 Bot';
        const prevSnap = snapshotFromLiveWidget(target);
        const result = applyPointTweakToWidget(target, opts.instruction);

        if (result.rejected) {
          onToastRef.current?.(result.error || '未匹配到可修改条目，清单保持原样');
          return null;
        }

        let snapId: string | undefined;
        let snapMs: number | undefined;
        const snapStart = performance.now();
        try {
          const snap = await createSnapshot(`微调前自动快照 · ${target.title}`, 'auto');
          snapId = snap.id;
          const measured = typeof snap.durationMs === 'number' && Number.isFinite(snap.durationMs)
            ? snap.durationMs
            : performance.now() - snapStart;
          snapMs = Math.max(1, Math.round(measured));
        } catch (err) {
          const reason =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : '内核快照服务暂不可用';
          onToastRef.current?.(
            `微调前内核快照失败（${reason}），本次修改已保留单卡本地上一版撤销备份`
          );
        }

        if (result.quarantined) {
          urgentPersistRef.current = true;
          updateNodeInternal(target.id, {
            ...result.patch,
            previousSnapshot: prevSnap,
            ...(snapId ? { growSnapshotId: snapId } : {}),
            ...(typeof snapMs === 'number' ? { growSnapshotMs: snapMs } : { growSnapshotMs: undefined }),
          });
          onToastRef.current?.(result.summary);
          return nodesRef.current.find(
            (n): n is LiveWidgetNode => n.id === target.id && n.kind === 'live_widget'
          ) ?? null;
        }

        // 先展示微光编织态再丝滑落盘微调结果
        updateNodeInternal(target.id, {
          growState: 'growing',
          growBotName: botLabel,
          growMessage:
            typeof snapMs === 'number'
              ? `${botLabel} 正在微调「${target.title}」· ${snapMs}ms 快照已就绪`
              : `${botLabel} 正在微调「${target.title}」· 内核快照失败（本地上一版撤销可用）`,
          ...(snapId ? { growSnapshotId: snapId } : {}),
          ...(typeof snapMs === 'number' ? { growSnapshotMs: snapMs } : { growSnapshotMs: undefined }),
          previousSnapshot: prevSnap,
        });
        activeGrowIdsRef.current.add(target.id);
        emitRunningSessions();

        const reducedMotion =
          typeof window !== 'undefined' &&
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        const dwellMs = reducedMotion ? 120 : 620;

        await new Promise<void>((resolve) => {
          const timerId = window.setTimeout(() => {
            growTimersRef.current.delete(target.id);
            resolve();
          }, dwellMs);
          growTimersRef.current.set(target.id, timerId);
        });

        activeGrowIdsRef.current.delete(target.id);
        emitRunningSessions();

        urgentPersistRef.current = true;
        updateNodeInternal(target.id, {
          ...result.patch,
          growState: 'ready',
          growMessage: undefined,
          previousSnapshot: prevSnap,
        });
        onToastRef.current?.(`微调完成：${result.summary}`);
        return nodesRef.current.find(
          (n): n is LiveWidgetNode => n.id === target.id && n.kind === 'live_widget'
        ) ?? null;
      },
      [emitRunningSessions, updateNodeInternal]
    );

    const rollbackLiveWidget = useCallback(
      async (nodeId: string): Promise<boolean> => {
        const target = nodesRef.current.find(
          (n): n is LiveWidgetNode => n.id === nodeId && n.kind === 'live_widget'
        );
        if (!target) return false;

        // 单卡隔离回退严格绑定该活组件自身的 previousSnapshot，绝不擅自执行无参全工作区回退覆写无关源码
        if (target.previousSnapshot) {
          const prev = target.previousSnapshot;
          urgentPersistRef.current = true;
          updateNodeInternal(nodeId, {
            title: prev.title,
            badgeLabel: prev.badgeLabel,
            widgetKind: prev.widgetKind,
            chartStyle: prev.chartStyle,
            items: prev.items,
            bars: prev.bars,
            growState: 'ready',
            growMessage: undefined,
            quarantineError: undefined,
          });
          onToastRef.current?.(`「${prev.title}」已仅恢复自身上一版状态，画布其余卡片与源码不受影响`);
          return true;
        }

        const msg = `「${target.title || '活组件'}」暂无自身上一版备份（不会自动覆盖整个工作区源码）；请点击「点我微调修复」，或前往顶栏「快照」抽屉手动选择工作区还原点。`;
        onToastRef.current?.(msg);
        throw new Error(msg);
      },
      [updateNodeInternal]
    );

    const handleSyncLinkedGrowNode = useCallback(
      (
        targetNodeId: string,
        update: {
          phase: 'seed' | 'thinking' | 'coding' | 'building' | 'done' | 'error';
          statusText?: string;
          createdModule?: boolean;
        }
      ) => {
        const target = nodesRef.current.find((n) => n.id === targetNodeId);
        if (!target || target.kind !== 'placeholder') return;

        if (update.phase === 'done') {
          if (update.createdModule) {
            updateNodeInternal(targetNodeId, {
              growingPhase: 'building',
              growingStatusText: '模块已编织完成 · 正在热加载落定…',
            });
          } else {
            // 纯对话/问答回合没有生成代码模块：自动清理临时奇点，白板零残留
            const ownerSessionId = target.growingSessionNodeId;
            try {
              window.localStorage.removeItem('nion:pending_grow_slot_v1');
            } catch {
              /* ignore */
            }
            if (target.id === 'grow_zone_starter') {
              updateNodeInternal(targetNodeId, {
                growingSessionNodeId: undefined,
                growingBotName: undefined,
                growingPhase: undefined,
                growingStatusText: undefined,
              });
            } else {
              removeNodesInternal([targetNodeId], false);
            }
            if (ownerSessionId) {
              updateNodeInternal(ownerSessionId, { linkedGrowNodeId: undefined });
            }
          }
          return;
        }

        if (update.phase === 'error') {
          const ownerSessionId = target.growingSessionNodeId;
          try {
            window.localStorage.removeItem('nion:pending_grow_slot_v1');
          } catch {
            /* ignore */
          }
          if (target.id === 'grow_zone_starter') {
            updateNodeInternal(targetNodeId, {
              growingSessionNodeId: undefined,
              growingBotName: undefined,
              growingPhase: undefined,
              growingStatusText: undefined,
            });
          } else {
            removeNodesInternal([targetNodeId], false);
          }
          if (ownerSessionId) {
            updateNodeInternal(ownerSessionId, { linkedGrowNodeId: undefined });
          }
          return;
        }

        updateNodeInternal(targetNodeId, {
          growingPhase: update.phase,
          ...(update.statusText ? { growingStatusText: update.statusText } : {}),
        });
      },
      [removeNodesInternal, updateNodeInternal]
    );

    const launchCompanionWork = useCallback(
      (opts: {
        prompt: string;
        attachments?: Attachment[];
        pointTarget?: PointTarget | null;
        sourceNodeId?: string;
        targetPlaceholderId?: string;
        createGrowSlot?: boolean;
        autoCollapseOnDone?: boolean;
        botName?: string;
      }): SessionCanvasNode => {
        const cleanPrompt = opts.prompt.trim();
        const shortTitle =
          opts.pointTarget?.title
            ? `微调 · ${opts.pointTarget.title}`
            : cleanPrompt.length > 16
              ? `${cleanPrompt.slice(0, 16)}…`
              : cleanPrompt || '新任务';
        const botLabel = opts.botName?.trim() || '唯一主脑';
        const shouldAutoCollapse = opts.autoCollapseOnDone ?? true;

        const targetPh = opts.targetPlaceholderId
          ? nodesRef.current.find(
              (n): n is PlaceholderNode => n.id === opts.targetPlaceholderId && n.kind === 'placeholder'
            ) ?? null
          : null;

        const sourceNode = opts.sourceNodeId
          ? nodesRef.current.find((n) => n.id === opts.sourceNodeId) ?? null
          : opts.pointTarget?.nodeId
            ? nodesRef.current.find((n) => n.id === opts.pointTarget!.nodeId) ?? null
            : null;

        const center = getViewportCenterWorld();
        const sessionW = 396;
        const sessionH = 472;
        const seedW = targetPh ? Math.max(310, Math.min(380, Math.round(targetPh.w))) : 328;
        const seedH = targetPh ? Math.max(256, Math.round(targetPh.h)) : 276;
        const gap = 52;

        let sessX: number;
        let sessY: number;
        if (targetPh) {
          sessX = Math.round(targetPh.x - sessionW - gap);
          sessY = Math.round(targetPh.y - 44);
        } else if (sourceNode) {
          sessX = Math.round(sourceNode.x + sourceNode.w + 48);
          sessY = Math.round(sourceNode.y - 24);
        } else if (opts.createGrowSlot) {
          sessX = Math.round(center.x - (sessionW + gap + seedW) / 2);
          sessY = Math.round(center.y - sessionH / 2);
        } else {
          sessX = Math.round(center.x - sessionW / 2);
          sessY = Math.round(center.y - sessionH / 2);
        }

        const now = new Date().toISOString();
        const sessionNodeId = createCanvasNodeId('sess');
        let growSlotId: string | undefined;
        let growTargetPayload: {
          nodeId: string;
          title?: string;
          kind?: 'placeholder' | 'live_widget' | 'module';
          width?: number;
          height?: number;
        } | null = null;

        if (opts.createGrowSlot || targetPh) {
          if (targetPh) {
            growSlotId = targetPh.id;
            updateNodeInternal(targetPh.id, {
              growingSessionNodeId: sessionNodeId,
              growingBotName: botLabel,
              growingPhase: 'seed',
              growingStatusText: `${botLabel} 正在白纸播下灵感种子…`,
            });
            growTargetPayload = {
              nodeId: targetPh.id,
              title: shortTitle,
              kind: 'module',
              width: seedW,
              height: seedH,
            };
            try {
              window.localStorage.setItem(
                'nion:pending_grow_slot_v1',
                JSON.stringify({
                  placeholderId: targetPh.id,
                  sessionNodeId,
                  x: Math.round(targetPh.x),
                  y: Math.round(targetPh.y),
                  w: seedW,
                  h: seedH,
                  createdAt: Date.now(),
                })
              );
            } catch {
              /* ignore */
            }
          } else {
            const seedX = Math.round(sessX + sessionW + gap);
            const seedY = Math.round(sessY + 56);
            const seedId = createCanvasNodeId('grow');
            const seedNode: PlaceholderNode = {
              id: seedId,
              kind: 'placeholder',
              title: shortTitle,
              prompt: cleanPrompt,
              accent: 'blue',
              growingSessionNodeId: sessionNodeId,
              growingBotName: botLabel,
              growingPhase: 'seed',
              growingStatusText: `${botLabel} 正在白纸播下灵感种子…`,
              x: seedX,
              y: seedY,
              w: seedW,
              h: seedH,
              zIndex: nextZIndex(false),
              createdAt: now,
              updatedAt: now,
            };
            addNodeInternal(seedNode, false);
            growSlotId = seedId;
            growTargetPayload = {
              nodeId: seedId,
              title: shortTitle,
              kind: 'module',
              width: seedW,
              height: seedH,
            };
            try {
              window.localStorage.setItem(
                'nion:pending_grow_slot_v1',
                JSON.stringify({
                  placeholderId: seedId,
                  sessionNodeId,
                  x: seedX,
                  y: seedY,
                  w: seedW,
                  h: seedH,
                  createdAt: Date.now(),
                })
              );
            } catch {
              /* ignore */
            }
          }
        }

        const createdSession: SessionCanvasNode = {
          id: sessionNodeId,
          kind: 'session',
          title: shortTitle,
          sessionId: `draft_${sessionNodeId}`,
          displayMode: 'card',
          lastExpandedMode: 'card',
          autoCollapseOnDone: shouldAutoCollapse,
          ...(growSlotId ? { linkedGrowNodeId: growSlotId } : {}),
          x: sessX,
          y: sessY,
          w: sessionW,
          h: sessionH,
          zIndex: nextZIndex(false),
          status: 'running',
          statusLabel: '思考中',
          isRunning: true,
          createdAt: now,
          updatedAt: now,
        };

        urgentPersistRef.current = true;
        addNodeInternal(createdSession, true);
        setSelectedIds(new Set([sessionNodeId]));
        setFocusedSessionNodeId(sessionNodeId);
        triggerCausalSpawn(sessionNodeId, '50%', '50%');

        if (sourceNode) {
          connectNodesInternal(sourceNode.id, sessionNodeId, 'context', '输入上下文', false);
        }
        if (growSlotId) {
          connectNodesInternal(sessionNodeId, growSlotId, 'context', '正在生长', false);
        }

        setPendingPrompts((prev) => ({
          ...prev,
          [sessionNodeId]: {
            id: `comp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
            text: cleanPrompt,
            attachments: opts.attachments ?? [],
            pointTarget: opts.pointTarget ?? null,
            growTarget: growTargetPayload,
            autoCollapseOnDone: shouldAutoCollapse,
          },
        }));

        return createdSession;
      },
      [
        addNodeInternal,
        connectNodesInternal,
        getViewportCenterWorld,
        nextZIndex,
        triggerCausalSpawn,
        updateNodeInternal,
      ]
    );

    const handleGrowPlaceholder = useCallback(
      (placeholder: PlaceholderNode) => {
        const promptText =
          placeholder.prompt.trim() ||
          `在「${placeholder.title || '待生长区域'}」创建一个本地可交互的小工具`;
        launchCompanionWork({
          prompt: promptText,
          targetPlaceholderId: placeholder.id,
          createGrowSlot: true,
          autoCollapseOnDone: true,
        });
      },
      [launchCompanionWork]
    );

    const sendPromptToSession = useCallback(
      (prompt: string, opts?: { sessionNodeId?: string; pointTarget?: PointTarget | null }) => {
        const preferredId = opts?.sessionNodeId || focusedSessionNodeId;
        const target =
          (preferredId
            ? nodesRef.current.find(
                (n): n is SessionCanvasNode => n.kind === 'session' && n.id === preferredId
              )
            : null) ||
          nodesRef.current.find((n): n is SessionCanvasNode => n.kind === 'session');

        if (target) {
          focusNodeZ(target.id);
          setPendingPrompts((prev) => ({
            ...prev,
            [target.id]: {
              id: `ext_${Date.now().toString(36)}`,
              text: prompt,
              pointTarget: opts?.pointTarget ?? null,
            },
          }));
          return;
        }

        spawnSessionNode({
          title: opts?.pointTarget ? `改造 · ${opts.pointTarget.title}` : '新会话',
          displayMode: 'card',
          initialPrompt: prompt,
          pointTarget: opts?.pointTarget ?? null,
        });
      },
      [focusedSessionNodeId, focusNodeZ, spawnSessionNode]
    );

    const handleTriggerDelegateWire = useCallback(
      (wire: CanvasWire) => {
        const toNode = nodesRef.current.find((n) => n.id === wire.toNodeId);
        if (!toNode) return;
        const upNodes = getUpstreamNodes(toNode.id, nodesRef.current, wiresRef.current);
        const prompt = buildDelegatePromptFromWires(upNodes, { moduleDefs });
        if (!prompt) return;

        if (toNode.kind === 'session') {
          sendPromptToSession(prompt, { sessionNodeId: toNode.id });
          onToastRef.current?.(`已将上游 ${upNodes.length} 项资料发送至「${toNode.title}」`);
        } else if (isCodegCanvasNode(toNode)) {
          if (toNode.kind === 'codeg_acp') {
            updateNodeInternal(toNode.id, { wiredPrompt: prompt });
          }
          onDelegateToCodeg?.(toNode, prompt, upNodes);
          onToastRef.current?.(`已将上游连线指令委派至「${toNode.title}」`);
        }
        setSelectedWireId(null);
      },
      [moduleDefs, onDelegateToCodeg, sendPromptToSession, updateNodeInternal]
    );

    const spawnBotCard = useCallback(
      (opts?: {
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
      }): BotCardNode => {
        const center = getViewportCenterWorld();
        const w = 318;
        const h = 156;
        const now = new Date().toISOString();

        // 在当前视口安全区（避开顶栏/底栏/左工具条）中智能寻找不与已有卡片重叠的空白坐标
        const findFreeSpot = (baseX: number, baseY: number): { x: number; y: number } => {
          const pad = 22;
          const existing = nodesRef.current.filter((n) => n.kind !== 'island');
          const rect = containerRef.current?.getBoundingClientRect();
          const vw = rect?.width || window.innerWidth;
          const vh = rect?.height || window.innerHeight;
          const vp = viewportRef.current;
          const safeMinX = (92 - vp.x) / vp.zoom;
          const safeMaxX = (vw - 36 - vp.x) / vp.zoom - w;
          const safeMinY = (94 - vp.y) / vp.zoom;
          const safeMaxY = (vh - 108 - vp.y) / vp.zoom - h;
          const clampedBaseX = Math.max(safeMinX, Math.min(baseX, Math.max(safeMinX, safeMaxX)));
          const clampedBaseY = Math.max(safeMinY, Math.min(baseY, Math.max(safeMinY, safeMaxY)));

          const overlaps = (cx: number, cy: number) =>
            existing.some(
              (n) =>
                cx < n.x + n.w + pad &&
                cx + w + pad > n.x &&
                cy < n.y + n.h + pad &&
                cy + h + pad > n.y
            );
          const inSafeViewport = (cx: number, cy: number) =>
            cx >= safeMinX &&
            cy >= safeMinY &&
            cx <= Math.max(safeMinX, safeMaxX) &&
            cy <= Math.max(safeMinY, safeMaxY);

          if (!overlaps(clampedBaseX, clampedBaseY)) {
            return { x: Math.round(clampedBaseX), y: Math.round(clampedBaseY) };
          }

          const stepX = 104;
          const stepY = 86;
          // 第一轮：优先落入安全可视区空白处（不钻顶栏、不压底栏、不遮左工具条）
          for (let ring = 1; ring <= 6; ring += 1) {
            for (let gy = 0; gy <= ring; gy += 1) {
              for (const dy of gy === 0 ? [0] : [gy, -gy]) {
                for (let gx = -ring; gx <= ring; gx += 1) {
                  if (Math.abs(gx) !== ring && Math.abs(dy) !== ring) continue;
                  const candX = clampedBaseX + gx * stepX;
                  const candY = clampedBaseY + dy * stepY;
                  if (inSafeViewport(candX, candY) && !overlaps(candX, candY)) {
                    return { x: Math.round(candX), y: Math.round(candY) };
                  }
                }
              }
            }
          }

          // 第二轮：可视区较满时，优先往正下方或右侧安全空地落位（随后由 focusNode 居中展示）
          for (let ring = 1; ring <= 8; ring += 1) {
            for (let gy = 0; gy <= ring; gy += 1) {
              for (let gx = -ring; gx <= ring; gx += 1) {
                if (Math.abs(gx) !== ring && gy !== ring) continue;
                const candX = clampedBaseX + gx * stepX;
                const candY = Math.max(safeMinY, clampedBaseY + gy * stepY);
                if (!overlaps(candX, candY)) {
                  return { x: Math.round(candX), y: Math.round(candY) };
                }
              }
            }
          }
          const offset = existing.filter((n) => n.kind === 'bot_card').length * 28;
          return { x: Math.round(clampedBaseX + offset), y: Math.round(Math.max(safeMinY, clampedBaseY + offset)) };
        };

        const spot =
          opts?.x !== undefined && opts?.y !== undefined
            ? { x: Math.round(opts.x), y: Math.round(opts.y) }
            : findFreeSpot(center.x - w / 2, center.y - h / 2);

        const created: BotCardNode = {
          id: createCanvasNodeId('bot'),
          kind: 'bot_card',
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
          title: opts?.title || '造物 Bot',
          subtitle: opts?.subtitle || '实时构思 · 画布协作',
          avatarVariant: opts?.avatarVariant ?? 'robot',
          ...(opts?.avatarKind ? { avatarKind: opts.avatarKind } : {}),
          ...(opts?.avatarPreset ? { avatarPreset: opts.avatarPreset } : {}),
          ...(opts?.avatarBlobUrl ? { avatarBlobUrl: opts.avatarBlobUrl } : {}),
          ...(opts?.accentTint ? { accentTint: opts.accentTint } : {}),
          ...(typeof opts?.breathingMotion === 'boolean'
            ? { breathingMotion: opts.breathingMotion }
            : {}),
          providerLabel: opts?.providerLabel || 'Antigravity',
          ...(opts?.providerId ? { providerId: opts.providerId } : {}),
          ...(opts?.modelId ? { modelId: opts.modelId } : {}),
          ...(opts?.effort ? { effort: opts.effort } : {}),
          botStatus: opts?.botStatus ?? 'idle',
          sessionId: '',
          chatOpen: Boolean(opts?.chatOpen),
          x: spot.x,
          y: spot.y,
          w,
          h,
          zIndex: nextZIndex(false),
          createdAt: now,
          updatedAt: now,
        };
        addNodeInternal(created, true);
        setSelectedIds(new Set([created.id]));
        setJustSpawned({ id: created.id, originX: '50%', originY: '50%' });
        return created;
      },
      [addNodeInternal, getViewportCenterWorld, nextZIndex]
    );

    const summonBot = useCallback(
      (opts: {
        botNodeId?: string;
        prompt: string;
        attachments?: Attachment[];
        pointTarget?: PointTarget | null;
      }) => {
        if (isReplacingSpaceRef.current) return;
        const botNodes = nodesRef.current.filter((n): n is BotCardNode => n.kind === 'bot_card');
        let target: BotCardNode | undefined;
        if (opts.botNodeId) {
          target = botNodes.find((b) => b.id === opts.botNodeId || b.agentId === opts.botNodeId);
        }
        if (!target) {
          // 自动路由：优先命中当前选中的 Bot，否则命中带「造物」或第一个 Bot 卡片
          target =
            botNodes.find((b) => selectedIds.has(b.id)) ??
            botNodes.find((b) => b.title.includes('造物')) ??
            botNodes[0];
        }
        if (!target) {
          target = spawnBotCard({
            title: '造物 Bot',
            subtitle: '正在响应白板召唤…',
            avatarVariant: 'sketch',
            providerLabel: 'Antigravity',
            chatOpen: true,
          });
        } else {
          focusNodeZ(target.id);
          updateNodeInternal(target.id, { chatOpen: true });
        }
        setBotDispatches((prev) => ({
          ...prev,
          [target!.id]: {
            id: `disp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
            text: opts.prompt,
            attachments: opts.attachments,
            pointTarget: opts.pointTarget ?? null,
          },
        }));
      },
      [focusNodeZ, selectedIds, spawnBotCard, updateNodeInternal]
    );

    const spawnImageCard = useCallback(
      async (opts: {
        url: string;
        hash?: string;
        title?: string;
        mimeType?: string;
        x?: number;
        y?: number;
      }): Promise<ImageNode> => {
        const base =
          opts.x !== undefined && opts.y !== undefined
            ? { x: opts.x, y: opts.y }
            : getViewportCenterWorld();
        const dim = await readImageDimensions(opts.url);
        const maxSide = 380;
        const scale = Math.min(1, maxSide / Math.max(dim.w, dim.h));
        const w = Math.max(180, Math.round(dim.w * scale));
        const h = Math.max(120, Math.round(dim.h * scale) + 34);
        const now = new Date().toISOString();
        const imgNode: ImageNode = {
          id: createCanvasNodeId('img'),
          kind: 'image',
          title: opts.title || '图片素材',
          url: opts.url,
          ...(opts.hash ? { hash: opts.hash } : {}),
          ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
          naturalWidth: dim.w,
          naturalHeight: dim.h,
          x: Math.round(base.x - w / 2),
          y: Math.round(base.y - h / 2),
          w,
          h,
          zIndex: nextZIndex(false),
          createdAt: now,
          updatedAt: now,
        };
        addNodeInternal(imgNode, true);
        setSelectedIds(new Set([imgNode.id]));
        return imgNode;
      },
      [addNodeInternal, getViewportCenterWorld, nextZIndex]
    );

    const replaceSpaceContent = useCallback(
      async (
        nextNodes: CanvasNode[],
        nextWires: CanvasWire[],
        nextViewport?: ViewportState,
        expectedSpaceId?: string
      ): Promise<{ viewportSaveError: string | null }> => {
        const targetSpaceId = activeSpaceIdRef.current;
        if (expectedSpaceId && expectedSpaceId !== targetSpaceId) {
          throw new Error('导入期间当前空间已切换，已取消覆盖当前画布');
        }
        if (loadError || !hydrated) {
          throw new Error('当前画布尚未加载就绪，请重试加载后再导入');
        }
        if (isReplacingSpaceRef.current) {
          throw new Error('当前空间正在导入覆写，请等待本次导入完成');
        }

        // 导入期间同步锁定画布所有变更入口并中止进行中的拖拽/绘制手势，杜绝 UI 与存储分叉
        isReplacingSpaceRef.current = true;
        setIsReplacingSpace(true);
        dragRef.current = null;
        resizeRef.current = null;
        strokeRef.current = null;
        marqueeRef.current = null;
        wireDragRef.current = null;
        setIsDraggingNode(false);
        setStrokeDraft(null);
        setMarquee(null);
        setWireDrag(null);
        setSnapGuides([]);
        setContextMenu(null);

        if (persistTimerRef.current !== null) {
          window.clearTimeout(persistTimerRef.current);
          persistTimerRef.current = null;
        }

        try {
          const replaceResult = await persistenceRef.current!.replaceSpaceContent({
            spaceId: targetSpaceId,
            nextNodes,
            nextWires,
            nextViewport,
            visibleNodeIds: nodesRef.current.map((n) => n.id),
            visibleWireIds: wiresRef.current.map((w) => w.id),
            getLiveState: getLiveSpaceState,
            onRestorePendingBatch: schedulePersistence,
          });

          if (unmountedRef.current || activeSpaceIdRef.current !== targetSpaceId) {
            throw new Error('导入期间当前空间已切换，请切回目标空间核对画布内容');
          }

          pushHistory();
          let maxZ = 20;
          for (const n of nextNodes) {
            if (n.zIndex > maxZ) maxZ = n.zIndex;
          }
          topZRef.current = maxZ;
          setNodes(nextNodes);
          setWires(nextWires);
          setPersistError(null);
          if (nextViewport) {
            setViewport(nextViewport);
          }
          return replaceResult;
        } catch (err) {
          if (
            err instanceof ReplaceSpacePartialMutationError &&
            err.partialMutation &&
            !unmountedRef.current &&
            activeSpaceIdRef.current === targetSpaceId
          ) {
            setLoadAttempt((v) => v + 1);
          }
          throw err;
        } finally {
          isReplacingSpaceRef.current = false;
          if (!unmountedRef.current) {
            setIsReplacingSpace(false);
          }
        }
      },
      [getLiveSpaceState, hydrated, loadError, pushHistory, schedulePersistence, setViewport]
    );

    const setZoomCentered = useCallback(
      (targetZoom: number) => {
        const cur = viewportRef.current;
        const nextZoom = clampZoom(targetZoom);
        if (nextZoom === cur.zoom) return;
        const rect = containerRef.current?.getBoundingClientRect();
        const cx = (rect?.width || window.innerWidth) / 2;
        const cy = (rect?.height || window.innerHeight) / 2;
        const ratio = nextZoom / cur.zoom;
        setViewport({
          x: cx - (cx - cur.x) * ratio,
          y: cy - (cy - cur.y) * ratio,
          zoom: nextZoom,
        });
      },
      [setViewport]
    );

    const zoomIn = useCallback(() => {
      setZoomCentered(Math.round((viewportRef.current.zoom + 0.15) * 100) / 100);
    }, [setZoomCentered]);

    const zoomOut = useCallback(() => {
      setZoomCentered(Math.round((viewportRef.current.zoom - 0.15) * 100) / 100);
    }, [setZoomCentered]);

    const handleBotRunningStateChange = useCallback(
      (sid: string, running: boolean) => {
        if (!sid) return;
        if (running) runningBotSessionsRef.current.add(sid);
        else runningBotSessionsRef.current.delete(sid);
        emitRunningSessions();
      },
      [emitRunningSessions]
    );

    const spawnPortalNode = useCallback(
      async (opts?: {
        x?: number;
        y?: number;
        title?: string;
        targetSpaceId?: string;
        targetScopeKey?: string;
        summary?: string;
        childCount?: number;
        previewTitles?: string[];
      }): Promise<PortalCanvasNode | null> => {
        if (isReplacingSpaceRef.current) return null;

        let targetSpaceId = opts?.targetSpaceId?.trim() || '';
        let targetScopeKey = opts?.targetScopeKey?.trim() || '';
        const existingPortals = nodesRef.current.filter((n) => n.kind === 'portal').length;
        let finalTitle =
          opts?.title?.trim() || `子画布 · ${existingPortals + 1}`;

        if (!targetSpaceId) {
          const creator = onCreateSubSpaceRef.current;
          if (!creator) {
            onToastRef.current?.('当前空间目录尚未就绪，暂无法新建子画布');
            return null;
          }
          const createdSpace = await creator({ name: finalTitle });
          if (!createdSpace) return null;
          targetSpaceId = createdSpace.id;
          targetScopeKey = createdSpace.scopeKey;
          finalTitle = createdSpace.name;
        } else if (!targetScopeKey) {
          targetScopeKey = `space:${targetSpaceId}`;
        }

        const center = getViewportCenterWorld();
        const w = 340;
        const h = 232;
        const offset = (existingPortals % 4) * 26;
        const x = Math.round(opts?.x ?? center.x - w / 2 + offset);
        const y = Math.round(opts?.y ?? center.y - h / 2 + offset);
        const now = new Date().toISOString();
        const id = createCanvasNodeId('portal');

        const portalNode: PortalCanvasNode = {
          id,
          kind: 'portal',
          title: finalTitle,
          targetSpaceId,
          targetScopeKey,
          summary:
            opts?.summary ?? '空白子画布 · 双击或点击「进入子画布」钻入独立空间编排',
          childCount: opts?.childCount ?? 0,
          ...(opts?.previewTitles?.length ? { previewTitles: opts.previewTitles } : {}),
          x,
          y,
          w,
          h,
          zIndex: nextZIndex(false),
          createdAt: now,
          updatedAt: now,
        };

        urgentPersistRef.current = true;
        addNodeInternal(portalNode, true);
        setSelectedIds(new Set([portalNode.id]));
        triggerCausalSpawn(portalNode.id, '50%', '50%');
        return portalNode;
      },
      [addNodeInternal, getViewportCenterWorld, nextZIndex, triggerCausalSpawn]
    );

    const packSelectionIntoSubCanvas = useCallback(
      async (customTitle?: string): Promise<PortalCanvasNode | null> => {
        if (isReplacingSpaceRef.current) return null;
        const creator = onCreateSubSpaceRef.current;
        if (!creator) {
          onToastRef.current?.('空间目录尚未就绪，请稍后再试');
          return null;
        }

        // 收集所有选中的非岛屿卡片（若选中了岛屿，也包含岛屿内的子卡片）
        const selectedSet = new Set<string>();
        for (const n of nodesRef.current) {
          if (!selectedIds.has(n.id)) continue;
          if (n.kind === 'island') {
            for (const cid of n.childIds) selectedSet.add(cid);
          } else {
            selectedSet.add(n.id);
          }
        }

        const targetList = nodesRef.current.filter(
          (n) => selectedSet.has(n.id) && n.kind !== 'island'
        );
        if (targetList.length === 0) {
          onToastRef.current?.('请先框选需要收纳进子画布的卡片');
          return null;
        }

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const n of targetList) {
          const b = getNodeVisualBounds(n);
          minX = Math.min(minX, b.x);
          minY = Math.min(minY, b.y);
          maxX = Math.max(maxX, b.x + b.w);
          maxY = Math.max(maxY, b.y + b.h);
        }
        const centerX = (minX + maxX) / 2;
        const centerY = (minY + maxY) / 2;

        const now = new Date().toISOString();
        const originPadX = 180;
        const originPadY = 150;
        const relocatedNodes: CanvasNode[] = targetList.map((n) => {
          const copy = {
            ...n,
            x: Math.round(originPadX + (n.x - minX)),
            y: Math.round(originPadY + (n.y - minY)),
            updatedAt: now,
          };
          delete copy.islandId;
          return copy;
        });

        const packedNodeIds = new Set(relocatedNodes.map((n) => n.id));
        const internalWires: CanvasWire[] = wiresRef.current
          .filter((w) => packedNodeIds.has(w.fromNodeId) && packedNodeIds.has(w.toNodeId))
          .map((w) => ({ ...w }));

        // 识别跨越父画布与选中卡片边界的连线，收纳后自动接续到生成的传送门卡片上
        const crossBoundaryWires = wiresRef.current.filter(
          (w) => packedNodeIds.has(w.fromNodeId) !== packedNodeIds.has(w.toNodeId)
        );

        const firstNamed = targetList.find((n) => n.title && n.title.trim())?.title.trim();
        const portalCount = nodesRef.current.filter((n) => n.kind === 'portal').length;
        const inferredName =
          customTitle?.trim() ||
          (firstNamed
            ? `子画布 · ${firstNamed.slice(0, 14)}`
            : `子画布 · ${portalCount + 1}`);

        const createdSpace = await creator({
          name: inferredName,
          initialNodes: relocatedNodes,
          initialWires: internalWires,
        });
        if (!createdSpace) return null;

        const digest = summarizeSubCanvasNodes(relocatedNodes);
        const portalW = 340;
        const portalH = 232;
        const portalId = createCanvasNodeId('portal');
        const portalNode: PortalCanvasNode = {
          id: portalId,
          kind: 'portal',
          title: createdSpace.name,
          targetSpaceId: createdSpace.id,
          targetScopeKey: createdSpace.scopeKey,
          summary: digest.summary,
          childCount: digest.childCount,
          ...(digest.previewTitles.length > 0 ? { previewTitles: digest.previewTitles } : {}),
          x: Math.round(centerX - portalW / 2),
          y: Math.round(centerY - portalH / 2),
          w: portalW,
          h: portalH,
          zIndex: nextZIndex(false),
          createdAt: now,
          updatedAt: now,
        };

        // 若被收纳集合把某个岛屿彻底搬空且该岛屿本身也在选中集合中，一并清理空岛屿框
        const removedAllIds = new Set<string>(packedNodeIds);
        for (const n of nodesRef.current) {
          if (
            n.kind === 'island' &&
            selectedIds.has(n.id) &&
            n.childIds.every((cid) => packedNodeIds.has(cid))
          ) {
            removedAllIds.add(n.id);
          }
        }

        const removedWireIds = wiresRef.current
          .filter((w) => removedAllIds.has(w.fromNodeId) || removedAllIds.has(w.toNodeId))
          .map((w) => w.id);

        // 重建跨界连线至传送门节点（去重避免重复边）
        const rewiredList: CanvasWire[] = [];
        const seenPairs = new Set<string>();
        for (const cw of crossBoundaryWires) {
          const nextFrom = packedNodeIds.has(cw.fromNodeId) ? portalId : cw.fromNodeId;
          const nextTo = packedNodeIds.has(cw.toNodeId) ? portalId : cw.toNodeId;
          if (nextFrom === nextTo || removedAllIds.has(nextFrom) || removedAllIds.has(nextTo)) {
            continue;
          }
          const pairKey = `${nextFrom}->${nextTo}`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          rewiredList.push({
            id: createWireId(),
            fromNodeId: nextFrom,
            toNodeId: nextTo,
            kind: cw.kind,
            ...(cw.label ? { label: cw.label } : {}),
            createdAt: now,
          });
        }

        pushHistory();
        const dirtyIslandIds: string[] = [];
        const nextParentNodes: CanvasNode[] = [
          ...nodesRef.current
            .filter((n) => !removedAllIds.has(n.id))
            .map((n) => {
              if (n.kind === 'island' && n.childIds.some((cid) => removedAllIds.has(cid))) {
                dirtyIslandIds.push(n.id);
                return {
                  ...n,
                  childIds: n.childIds.filter((cid) => !removedAllIds.has(cid)),
                  updatedAt: now,
                };
              }
              return n;
            }),
          portalNode,
        ];
        const nextParentWires: CanvasWire[] = [
          ...wiresRef.current.filter(
            (w) => !removedAllIds.has(w.fromNodeId) && !removedAllIds.has(w.toNodeId)
          ),
          ...rewiredList,
        ];

        urgentPersistRef.current = true;
        nodesRef.current = nextParentNodes;
        wiresRef.current = nextParentWires;
        setNodes(nextParentNodes);
        setWires(nextParentWires);
        setSelectedIds(new Set([portalId]));
        setSelectedWireId(null);
        markNodesDeleted(removedAllIds);
        markNodesDirty([portalId, ...dirtyIslandIds]);
        if (removedWireIds.length > 0) markWiresDeleted(removedWireIds);
        if (rewiredList.length > 0) markWiresDirty(rewiredList.map((w) => w.id));
        triggerCausalSpawn(portalId, '50%', '50%');
        showUndoToast(`已将 ${relocatedNodes.length} 张卡片收纳进子画布「${createdSpace.name}」`);
        return portalNode;
      },
      [
        markNodesDeleted,
        markNodesDirty,
        markWiresDeleted,
        markWiresDirty,
        nextZIndex,
        pushHistory,
        selectedIds,
        showUndoToast,
        triggerCausalSpawn,
      ]
    );

    const stopActiveBotTurns = useCallback(async () => {
      // 若有活组件处于实时生长动画态，点停止键立即丝滑定格
      if (activeGrowIdsRef.current.size > 0) {
        const growingIds = Array.from(activeGrowIdsRef.current);
        for (const wid of growingIds) {
          const matchingWire = wiresRef.current.find(
            (w) => w.toNodeId === wid && w.label === '正在长出'
          );
          settleGrowingWidget(wid, matchingWire?.id ?? null);
        }
      }

      const activeCanvasSessionIds = nodesRef.current
        .filter(
          (n): n is SessionCanvasNode =>
            n.kind === 'session' &&
            Boolean(n.isRunning) &&
            Boolean(n.sessionId) &&
            !n.sessionId.startsWith('draft_')
        )
        .map((n) => n.sessionId);

      const sids = Array.from(
        new Set<string>([...runningBotSessionsRef.current, ...activeCanvasSessionIds])
      );
      if (sids.length === 0) {
        try {
          await stopChat();
          setNodes((prev) =>
            prev.map((n) => {
              if (n.kind === 'bot_card' && n.botStatus === 'running') {
                return { ...n, botStatus: 'idle' };
              }
              if (n.kind === 'session' && n.isRunning) {
                return { ...n, isRunning: false, status: 'idle', statusLabel: '已停止' };
              }
              return n;
            })
          );
        } catch (err) {
          onToastRef.current?.(
            err instanceof Error ? `停止生成失败：${err.message}` : '停止生成失败，任务可能仍在运行，请重试'
          );
        }
        return;
      }

      const results = await Promise.allSettled(sids.map((sid) => stopChat(sid)));
      const stoppedSet = new Set<string>();
      const failedReasons: string[] = [];

      results.forEach((res, idx) => {
        const sid = sids[idx]!;
        if (res.status === 'fulfilled') {
          stoppedSet.add(sid);
          runningBotSessionsRef.current.delete(sid);
          runningCanvasSessionsRef.current.delete(sid);
        } else {
          failedReasons.push(
            res.reason instanceof Error ? res.reason.message : '请求失败'
          );
        }
      });

      emitRunningSessions();

      if (stoppedSet.size > 0) {
        setNodes((prev) =>
          prev.map((n) => {
            if (
              n.kind === 'bot_card' &&
              n.botStatus === 'running' &&
              n.sessionId &&
              stoppedSet.has(n.sessionId)
            ) {
              return { ...n, botStatus: 'idle' };
            }
            if (
              n.kind === 'session' &&
              n.isRunning &&
              n.sessionId &&
              stoppedSet.has(n.sessionId)
            ) {
              return { ...n, isRunning: false, status: 'idle', statusLabel: '已停止' };
            }
            return n;
          })
        );
      }

      if (failedReasons.length > 0) {
        onToastRef.current?.(
          `有 ${failedReasons.length} 个任务未能停止（${failedReasons[0]}），请点击停止重试`
        );
      }
    }, [emitRunningSessions, settleGrowingWidget]);

    /* ==================== 暴露命令式句柄给 App.tsx ==================== */

    useImperativeHandle(
      ref,
      () => ({
        spawnSessionNode,
        spawnCodegNode,
        spawnMemoryCard,
        spawnBotCard,
        summonBot,
        launchCompanionWork,
        spawnSticky: (opts) => {
          const base =
            opts?.x !== undefined && opts?.y !== undefined
              ? { x: opts.x, y: opts.y }
              : getViewportCenterWorld();
          return spawnStickyAt(
            base.x,
            base.y,
            opts?.title ?? '灵感便签',
            opts?.content ?? '',
            opts?.tone ?? 'ivory'
          );
        },
        growLiveWidget,
        tweakLiveWidget,
        rollbackLiveWidget,
        spawnImageCard,
        replaceSpaceContent,
        flushPersistence: () => flushPersistence(activeSpaceIdRef.current),
        upsertModuleNode,
        addNode: (node) => addNodeInternal(node, true),
        updateNode: updateNodeInternal,
        removeNode: (id) => removeNodesInternal([id], true),
        connectNodes: connectNodesInternal,
        sendPromptToSession,
        spawnPortalNode,
        packSelectionIntoSubCanvas,
        resetViewport,
        fitAllNodes,
        toggleBirdEye,
        focusNode: focusNodeViewport,
        setZoom: setZoomCentered,
        zoomIn,
        zoomOut,
        stopActiveBotTurns,
        undo,
        redo,
        getState: () => ({
          nodes: nodesRef.current,
          wires: wiresRef.current,
          viewport: viewportRef.current,
        }),
      }),
      [
        addNodeInternal,
        connectNodesInternal,
        fitAllNodes,
        flushPersistence,
        focusNodeViewport,
        getViewportCenterWorld,
        growLiveWidget,
        launchCompanionWork,
        packSelectionIntoSubCanvas,
        redo,
        removeNodesInternal,
        replaceSpaceContent,
        resetViewport,
        rollbackLiveWidget,
        sendPromptToSession,
        setZoomCentered,
        spawnBotCard,
        spawnCodegNode,
        spawnImageCard,
        spawnMemoryCard,
        spawnPortalNode,
        spawnSessionNode,
        spawnStickyAt,
        stopActiveBotTurns,
        summonBot,
        toggleBirdEye,
        tweakLiveWidget,
        undo,
        updateNodeInternal,
        upsertModuleNode,
        zoomIn,
        zoomOut,
      ]
    );

    /* ==================== 全局键盘与剪贴板粘贴图片 ==================== */

    useEffect(() => {
      if (!chromeVisible) {
        setBotPickerOpen(false);
        setContextMenu(null);
        setSpacePressed(false);
        return;
      }
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.isComposing || e.keyCode === 229) return;
        const editing = isEditableElement(e.target);

        if (e.code === 'Space' && !editing) {
          setSpacePressed(true);
        }

        if (e.key === 'Escape') {
          setContextMenu(null);
          setSelectedWireId(null);
          setBotPickerOpen(false);
          if (tool !== 'select') setTool('select');
          return;
        }

        if (editing || isReplacingSpaceRef.current) return;

        // 撤销 / 重做
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
          e.preventDefault();
          if (e.shiftKey) redo();
          else undo();
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
          e.preventDefault();
          redo();
          return;
        }

        // 单键切换左侧 5 颗工具（无修饰键）
        if (!e.ctrlKey && !e.metaKey && !e.altKey) {
          const lk = e.key.toLowerCase();
          if (lk === 'v') {
            setTool('select');
            setBotPickerOpen(false);
            return;
          }
          if (lk === 'p') {
            setTool('pen');
            setBotPickerOpen(false);
            return;
          }
          if (lk === 'b') {
            setBotPickerOpen((v) => !v);
            return;
          }
          if (lk === 'f') {
            setTool('frame');
            setBotPickerOpen(false);
            return;
          }
          if (lk === 'n') {
            setTool('sticky');
            setBotPickerOpen(false);
            return;
          }
          if (lk === 's') {
            setBotPickerOpen(false);
            void spawnPortalNode();
            return;
          }
        }

        // 删除选中节点或连线
        if (e.key === 'Delete' || e.key === 'Backspace') {
          if (selectedWireId) {
            e.preventDefault();
            removeWireInternal(selectedWireId);
            return;
          }
          if (selectedIds.size > 0) {
            e.preventDefault();
            removeNodesInternal(Array.from(selectedIds), true);
          }
        }
      };

      const onKeyUp = (e: KeyboardEvent) => {
        if (e.code === 'Space') setSpacePressed(false);
      };
      const onBlur = () => setSpacePressed(false);

      const onPaste = (e: ClipboardEvent) => {
        if (isReplacingSpaceRef.current || isEditableElement(e.target)) return;
        const files = extractClipboardFiles(e.clipboardData);
        const imgs = files.filter((f) => f.type.startsWith('image/'));
        if (imgs.length > 0) {
          e.preventDefault();
          void spawnImageFromFiles(imgs);
          return;
        }
        const plain = e.clipboardData?.getData('text/plain')?.trim();
        if (plain) {
          e.preventDefault();
          const center = getViewportCenterWorld();
          const firstLine = plain.split(/\r?\n/)[0]?.trim() ?? '';
          const title = firstLine.length > 0 && firstLine.length <= 20 ? firstLine : '粘贴的便签';
          spawnStickyAt(center.x, center.y, title, plain);
          onToastRef.current?.('已将剪贴板文本落为白板便签');
        }
      };

      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onBlur);
      window.addEventListener('paste', onPaste);
      return () => {
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('keyup', onKeyUp);
        window.removeEventListener('blur', onBlur);
        window.removeEventListener('paste', onPaste);
      };
    }, [chromeVisible, getViewportCenterWorld, redo, removeNodesInternal, removeWireInternal, selectedIds, selectedWireId, spawnImageFromFiles, spawnPortalNode, spawnStickyAt, tool, undo]);

    /* ==================== 原生 Wheel：锚点缩放 / 平移 / 触控板双指捏合 ==================== */

    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const onWheel = (e: WheelEvent) => {
        const isPinch = e.ctrlKey || e.metaKey;
        if (!isPinch && isInsideScrollableTarget(e.target, el)) {
          return;
        }

        e.preventDefault();
        if (zoomIdleTimerRef.current !== null) {
          window.clearTimeout(zoomIdleTimerRef.current);
        } else {
          setIsZooming(true);
        }
        zoomIdleTimerRef.current = window.setTimeout(() => {
          zoomIdleTimerRef.current = null;
          settleViewport();
          setIsZooming(false);
        }, 180);

        const cur = viewportRef.current;
        const shouldZoom = isPinch || prefsRef.current.wheelMode === 'zoom';

        if (shouldZoom) {
          const factor = Math.exp(-e.deltaY * (isPinch ? 0.0065 : 0.0018));
          const nextZoom = clampZoom(cur.zoom * factor);
          if (nextZoom === cur.zoom) return;
          const rect = el.getBoundingClientRect();
          const sx = e.clientX - rect.left;
          const sy = e.clientY - rect.top;
          const ratio = nextZoom / cur.zoom;
          setViewport({
            x: sx - (sx - cur.x) * ratio,
            y: sy - (sy - cur.y) * ratio,
            zoom: nextZoom,
          }, true);
        } else {
          setViewport({
            x: cur.x - e.deltaX,
            y: cur.y - e.deltaY,
            zoom: cur.zoom,
          }, true);
        }
      };

      el.addEventListener('wheel', onWheel, { passive: false });
      return () => el.removeEventListener('wheel', onWheel);
    }, [setViewport, settleViewport]);

    /* ==================== 指针事件：平移 / 手绘 / 待生长框 / 框选 / 拖节点 / 连线 ==================== */

    const startNodeDrag = useCallback(
      (nodeId: string, e: React.PointerEvent<HTMLElement>) => {
        if (isReplacingSpaceRef.current) return;
        if (e.button !== 0 || spacePressed) return;
        e.stopPropagation();
        setContextMenu(null);
        setSelectedWireId(null);

        if (tool === 'wire') {
          const targetNode = nodesRef.current.find((n) => n.id === nodeId);
          if (!targetNode) return;
          const anchor = getNodeAnchorPoint(targetNode, 'right');
          const draft: ActiveWireDrag = {
            fromNodeId: nodeId,
            fromPoint: anchor,
            curPoint: anchor,
            hoverTargetId: null,
          };
          wireDragRef.current = draft;
          setWireDrag(draft);
          return;
        }

        focusNodeZ(nodeId);

        let nextSelected: Set<string>;
        if (e.shiftKey) {
          nextSelected = new Set(selectedIds);
          if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
          else nextSelected.add(nodeId);
          setSelectedIds(nextSelected);
        } else if (selectedIds.has(nodeId)) {
          nextSelected = new Set(selectedIds);
        } else {
          nextSelected = new Set([nodeId]);
          setSelectedIds(nextSelected);
        }

        // 收集本次一起拖动的全部节点（多选 + 岛屿内子节点）
        const moveIds = new Set<string>(nextSelected);
        for (const id of Array.from(moveIds)) {
          const n = nodesRef.current.find((it) => it.id === id);
          if (n?.kind === 'island') {
            for (const cid of n.childIds) moveIds.add(cid);
          }
        }

        const origins = new Map<string, { x: number; y: number }>();
        for (const n of nodesRef.current) {
          if (moveIds.has(n.id)) origins.set(n.id, { x: n.x, y: n.y });
        }
        const primary = nodesRef.current.find((n) => n.id === nodeId);
        if (!primary) return;

        dragRef.current = {
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          moved: false,
          origins,
          primaryId: nodeId,
          primaryOrigin: getNodeVisualBounds(primary),
        };
        setIsDraggingNode(true);
      },
      [focusNodeZ, selectedIds, spacePressed, tool]
    );

    const startNodeResize = useCallback(
      (
        nodeId: string,
        e: React.PointerEvent<HTMLElement>,
        minW = 220,
        minH = 140
      ) => {
        if (isReplacingSpaceRef.current) return;
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const target = nodesRef.current.find((n) => n.id === nodeId);
        if (!target) return;
        focusNodeZ(nodeId);
        pushHistory();
        resizeRef.current = {
          pointerId: e.pointerId,
          nodeId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          originW: target.w,
          originH: target.h,
          minW,
          minH,
        };
      },
      [focusNodeZ, pushHistory]
    );

    const startWireFromHandle = useCallback(
      (nodeId: string, side: AnchorSide, e: React.PointerEvent<HTMLElement>) => {
        if (isReplacingSpaceRef.current) return;
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const node = nodesRef.current.find((n) => n.id === nodeId);
        if (!node) return;
        const anchor = getNodeAnchorPoint(node, side);
        const draft: ActiveWireDrag = {
          fromNodeId: nodeId,
          fromPoint: anchor,
          curPoint: anchor,
          hoverTargetId: null,
        };
        wireDragRef.current = draft;
        setWireDrag(draft);
      },
      []
    );

    const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (isReplacingSpaceRef.current) return;
      // 忽略冒泡自浮动 HUD / 节点内部的点击
      if (e.target !== e.currentTarget && !(e.target as HTMLElement).dataset.canvasBg) {
        if (!spacePressed) return;
      }

      setContextMenu(null);
      setSelectedWireId(null);

      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const world = screenToWorld(e.clientX, e.clientY, rect, viewportRef.current);

      // 中键或按住 Space 强制平移
      if (e.button === 1 || (e.button === 0 && spacePressed)) {
        e.preventDefault();
        panRef.current = {
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          originX: viewportRef.current.x,
          originY: viewportRef.current.y,
        };
        setIsPanning(true);
        return;
      }

      if (e.button !== 0) return;

      // 便签工具：点一下原地落便签
      if (tool === 'sticky') {
        e.preventDefault();
        spawnStickyAt(world.x, world.y);
        setTool('select');
        return;
      }

      // 铅笔工具：开始自由手绘
      if (tool === 'pen') {
        e.preventDefault();
        const draft: ActiveStrokeDraft = {
          color: penColor,
          width: 2.4,
          points: [[world.x, world.y]],
        };
        strokeRef.current = draft;
        setStrokeDraft(draft);
        return;
      }

      // 待生长框工具：拖拽绘制虚线框
      if (tool === 'frame') {
        e.preventDefault();
        const box: MarqueeBox = {
          startX: world.x,
          startY: world.y,
          curX: world.x,
          curY: world.y,
          mode: 'frame',
        };
        marqueeRef.current = box;
        setMarquee(box);
        return;
      }

      // 方案 A：按住 Shift 拖动 = 框选多选；空处直接左键拖动 = 平移画布
      if (e.shiftKey) {
        e.preventDefault();
        const box: MarqueeBox = {
          startX: world.x,
          startY: world.y,
          curX: world.x,
          curY: world.y,
          mode: 'select',
        };
        marqueeRef.current = box;
        setMarquee(box);
        return;
      }

      setSelectedIds(new Set());
      panRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        originX: viewportRef.current.x,
        originY: viewportRef.current.y,
      };
      setIsPanning(true);
    };

    // 全局 pointermove / pointerup（保证拖出节点或视口边缘仍 1:1 跟手不丢帧）
    useEffect(() => {
      let nodeMotionFrame: number | null = null;
      let pendingNodeMotion: PointerEvent | null = null;

      const applyPointerMove = (e: PointerEvent) => {
        const vp = viewportRef.current;

        // 1. 画布平移
        if (panRef.current && panRef.current.pointerId === e.pointerId) {
          const p = panRef.current;
          setViewport({
            x: p.originX + (e.clientX - p.startClientX),
            y: p.originY + (e.clientY - p.startClientY),
            zoom: vp.zoom,
          }, true);
          return;
        }

        // 2. 节点移动（世界坐标 1:1 + 8px 磁吸参考线）
        if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
          const d = dragRef.current;
          const rawDx = (e.clientX - d.startClientX) / vp.zoom;
          const rawDy = (e.clientY - d.startClientY) / vp.zoom;
          if (!d.moved && Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY) > 3) {
            d.moved = true;
            pushHistory();
          }
          if (!d.moved) return;

          let snapDx = 0;
          let snapDy = 0;
          let guides: SnapGuide[] = [];
          if (prefsRef.current.snapEnabled) {
            const movingBox = {
              x: d.primaryOrigin.x + rawDx,
              y: d.primaryOrigin.y + rawDy,
              w: d.primaryOrigin.w,
              h: d.primaryOrigin.h,
            };
            const staticBoxes = nodesRef.current
              .filter((n) => !d.origins.has(n.id) && n.kind !== 'island')
              .map((n) => getNodeVisualBounds(n));
            const snapRes = computeSnapAlignment(
              movingBox,
              staticBoxes,
              SNAP_THRESHOLD_PX / Math.min(1, vp.zoom)
            );
            snapDx = snapRes.dx;
            snapDy = snapRes.dy;
            guides = snapRes.guides;
          }

          setSnapGuides((prev) => prev.length === 0 && guides.length === 0 ? prev : guides);
          const finalDx = rawDx + snapDx;
          const finalDy = rawDy + snapDy;
          setNodes((prev) => {
            let changed = false;
            const next = prev.map((n) => {
              const orig = d.origins.get(n.id);
              if (!orig) return n;
              const x = Math.round(orig.x + finalDx);
              const y = Math.round(orig.y + finalDy);
              if (n.x === x && n.y === y) return n;
              changed = true;
              return { ...n, x, y };
            });
            return changed ? next : prev;
          });
          return;
        }

        // 3. 节点调整大小
        if (resizeRef.current && resizeRef.current.pointerId === e.pointerId) {
          const r = resizeRef.current;
          const nextW = Math.max(r.minW, Math.round(r.originW + (e.clientX - r.startClientX) / vp.zoom));
          const nextH = Math.max(r.minH, Math.round(r.originH + (e.clientY - r.startClientY) / vp.zoom));
          setNodes((prev) => {
            const node = prev.find((n) => n.id === r.nodeId);
            if (!node || (node.w === nextW && node.h === nextH)) return prev;
            return prev.map((n) => n === node ? { ...n, w: nextW, h: nextH } : n);
          });
          return;
        }

        if (!strokeRef.current && !marqueeRef.current && !wireDragRef.current) return;
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) return;
        const world = screenToWorld(e.clientX, e.clientY, rect, vp);

        // 4. 手绘铅笔
        if (strokeRef.current) {
          const pts = strokeRef.current.points;
          const last = pts[pts.length - 1];
          if (!last || Math.hypot(world.x - last[0], world.y - last[1]) >= 2.5 / vp.zoom) {
            const nextDraft: ActiveStrokeDraft = {
              ...strokeRef.current,
              points: [...pts, [world.x, world.y]],
            };
            strokeRef.current = nextDraft;
            setStrokeDraft(nextDraft);
          }
          return;
        }

        // 5. 框选 / 待生长框
        if (marqueeRef.current) {
          const nextBox: MarqueeBox = {
            ...marqueeRef.current,
            curX: world.x,
            curY: world.y,
          };
          marqueeRef.current = nextBox;
          setMarquee(nextBox);

          if (nextBox.mode === 'select') {
            const minX = Math.min(nextBox.startX, nextBox.curX);
            const maxX = Math.max(nextBox.startX, nextBox.curX);
            const minY = Math.min(nextBox.startY, nextBox.curY);
            const maxY = Math.max(nextBox.startY, nextBox.curY);
            const hits = new Set<string>();
            for (const n of nodesRef.current) {
              if (n.kind === 'island') continue;
              const b = getNodeVisualBounds(n);
              const intersects =
                b.x < maxX && b.x + b.w > minX && b.y < maxY && b.y + b.h > minY;
              if (intersects) hits.add(n.id);
            }
            setSelectedIds(hits);
          }
          return;
        }

        // 6. 拖拽贝塞尔连线
        if (wireDragRef.current) {
          const wd = wireDragRef.current;
          let hoverTargetId: string | null = null;
          for (let i = nodesRef.current.length - 1; i >= 0; i -= 1) {
            const cand = nodesRef.current[i];
            if (cand.id === wd.fromNodeId) continue;
            const b = getNodeVisualBounds(cand);
            if (
              world.x >= b.x - 10 &&
              world.x <= b.x + b.w + 10 &&
              world.y >= b.y - 10 &&
              world.y <= b.y + b.h + 10
            ) {
              hoverTargetId = cand.id;
              break;
            }
          }
          const nextWire: ActiveWireDrag = {
            ...wd,
            curPoint: world,
            hoverTargetId,
          };
          wireDragRef.current = nextWire;
          setWireDrag(nextWire);
        }
      };

      const flushNodeMotion = () => {
        if (nodeMotionFrame !== null) window.cancelAnimationFrame(nodeMotionFrame);
        nodeMotionFrame = null;
        const pending = pendingNodeMotion;
        pendingNodeMotion = null;
        if (pending) applyPointerMove(pending);
      };

      const onPointerMove = (e: PointerEvent) => {
        if (e.pointerId !== dragRef.current?.pointerId && e.pointerId !== resizeRef.current?.pointerId) {
          applyPointerMove(e);
          return;
        }
        pendingNodeMotion = e;
        if (nodeMotionFrame === null) nodeMotionFrame = window.requestAnimationFrame(flushNodeMotion);
      };

      const onPointerUp = (e: PointerEvent) => {
        if (pendingNodeMotion?.pointerId === e.pointerId) flushNodeMotion();

        if (panRef.current && panRef.current.pointerId === e.pointerId) {
          panRef.current = null;
          settleViewport();
          setIsPanning(false);
        }

        if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
          const d = dragRef.current;
          dragRef.current = null;
          setIsDraggingNode(false);
          setSnapGuides([]);
          if (d.moved) {
            markNodesDirty(d.origins.keys());
          }
        }

        if (resizeRef.current && resizeRef.current.pointerId === e.pointerId) {
          const r = resizeRef.current;
          resizeRef.current = null;
          markNodesDirty([r.nodeId]);
        }

        // 手绘抬笔落为 SketchNode
        if (strokeRef.current) {
          const draft = strokeRef.current;
          strokeRef.current = null;
          setStrokeDraft(null);
          if (draft.points.length >= 2) {
            let minX = Infinity;
            let minY = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            for (const [px, py] of draft.points) {
              minX = Math.min(minX, px);
              minY = Math.min(minY, py);
              maxX = Math.max(maxX, px);
              maxY = Math.max(maxY, py);
            }
            const pad = 18;
            const x = Math.round(minX - pad);
            const y = Math.round(minY - pad);
            const w = Math.max(120, Math.round(maxX - minX + pad * 2));
            const h = Math.max(76, Math.round(maxY - minY + pad * 2));
            const localStroke: SketchStroke = {
              id: `st_${Date.now().toString(36)}`,
              color: draft.color,
              width: draft.width,
              points: draft.points.map(([px, py]) => [
                Math.round((px - x) * 10) / 10,
                Math.round((py - y) * 10) / 10,
              ]),
            };
            const now = new Date().toISOString();
            const sketchNode: SketchNode = {
              id: createCanvasNodeId('sketch'),
              kind: 'sketch',
              title: '手绘草图',
              strokes: [localStroke],
              x,
              y,
              w,
              h,
              zIndex: nextZIndex(false),
              createdAt: now,
              updatedAt: now,
            };
            addNodeInternal(sketchNode, true);
          }
        }

        // 待生长框 / 框选结束
        if (marqueeRef.current) {
          const box = marqueeRef.current;
          marqueeRef.current = null;
          setMarquee(null);
          if (box.mode === 'frame') {
            const x = Math.round(Math.min(box.startX, box.curX));
            const y = Math.round(Math.min(box.startY, box.curY));
            const w = Math.max(240, Math.round(Math.abs(box.curX - box.startX)));
            const h = Math.max(160, Math.round(Math.abs(box.curY - box.startY)));
            const now = new Date().toISOString();
            const ph: PlaceholderNode = {
              id: createCanvasNodeId('grow'),
              kind: 'placeholder',
              title: '待生长区域',
              prompt: '',
              accent: 'blue',
              x,
              y,
              w,
              h,
              zIndex: nextZIndex(false),
              createdAt: now,
              updatedAt: now,
            };
            addNodeInternal(ph, true);
            setSelectedIds(new Set([ph.id]));
            setAutoFocusNodeId(ph.id);
            setTool('select');
          }
        }

        // 连线落点创建 CanvasWire
        if (wireDragRef.current) {
          const wd = wireDragRef.current;
          wireDragRef.current = null;
          setWireDrag(null);
          if (wd.hoverTargetId && wd.hoverTargetId !== wd.fromNodeId) {
            connectNodesInternal(wd.fromNodeId, wd.hoverTargetId);
          }
        }
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
      return () => {
        if (nodeMotionFrame !== null) window.cancelAnimationFrame(nodeMotionFrame);
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      };
    }, [
      addNodeInternal,
      connectNodesInternal,
      markNodesDirty,
      nextZIndex,
      pushHistory,
      setViewport,
      settleViewport,
    ]);

    /* ==================== 双击空白处原地长出迷你玻璃条会话 ==================== */

    const handleCanvasDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget && !(e.target as HTMLElement).dataset.canvasBg) return;
      if (tool !== 'select') return;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const world = screenToWorld(e.clientX, e.clientY, rect, viewportRef.current);
      const pillW = 416;
      const pillH = 54;
      const targetX = Math.round(world.x - pillW / 2);
      const targetY = Math.round(world.y - pillH / 2);
      spawnSessionNode({
        x: targetX,
        y: targetY,
        displayMode: 'pill',
        spawnOrigin: {
          x: `${Math.round(world.x - targetX)}px`,
          y: `${Math.round(world.y - targetY)}px`,
        },
      });
    };

    /* ==================== 拖放外部图片或记忆卡片到白布 ==================== */

    const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
      const types = Array.from(e.dataTransfer.types || []);
      if (types.includes('Files') || types.includes(CANVAS_DND_MIME)) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const world = screenToWorld(e.clientX, e.clientY, rect, viewportRef.current);

      const rawItem = e.dataTransfer.getData(CANVAS_DND_MIME);
      if (rawItem) {
        e.preventDefault();
        try {
          const parsed = JSON.parse(rawItem) as ExternalDropItem;
          const externalHandled = onDropExternalItem?.(parsed, world);
          if (externalHandled) {
            addNodeInternal(externalHandled, true);
            return;
          }
          if (
            parsed.kind === 'memory_capsule' ||
            parsed.kind === 'memory_episode' ||
            parsed.kind === 'memory_card'
          ) {
            spawnMemoryCard({
              title: parsed.title || '空间记忆',
              content: parsed.content || '',
              capsuleId: parsed.capsuleId,
              episodeId: parsed.episodeId,
              scopeType: parsed.scopeType,
              scopeKey: parsed.scopeKey,
              tags: parsed.tags,
              x: world.x - 155,
              y: world.y - 95,
            });
          } else if (
            parsed.kind === 'codeg_terminal' ||
            parsed.kind === 'codeg_acp' ||
            parsed.kind === 'codeg_diff'
          ) {
            spawnCodegNode(parsed.kind, {
              title: parsed.title,
              workingDir: parsed.workingDir,
              agentId: parsed.agentId,
              x: world.x - 260,
              y: world.y - 190,
            });
          } else if (parsed.kind === 'session') {
            spawnSessionNode({
              title: parsed.title,
              sessionId: parsed.sessionId,
              displayMode: parsed.displayMode ?? 'pill',
              projectPath: parsed.projectPath,
              x: world.x - 186,
              y: world.y - 27,
            });
          } else if (parsed.kind === 'sticky') {
            spawnStickyAt(world.x, world.y, parsed.title || '便签', parsed.content || '');
          }
        } catch {
          /* ignore invalid drag payload */
        }
        return;
      }

      const files = Array.from(e.dataTransfer.files || []);
      const imgs = files.filter((f) => f.type.startsWith('image/'));
      if (imgs.length > 0) {
        e.preventDefault();
        void spawnImageFromFiles(imgs, world);
      }
    };

    /* ==================== 右键菜单 ==================== */

    const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
      if (isEditableElement(e.target)) return;
      e.preventDefault();
      const hitNodeEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-node-id]');
      const hitNodeId = hitNodeEl?.dataset.nodeId;
      if (hitNodeId && !selectedIds.has(hitNodeId)) {
        setSelectedIds(new Set([hitNodeId]));
        focusNodeZ(hitNodeId);
      }
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const world = screenToWorld(e.clientX, e.clientY, rect, viewportRef.current);
      setContextMenu({
        clientX: Math.min(e.clientX, window.innerWidth - 210),
        clientY: Math.min(e.clientY, window.innerHeight - 280),
        worldX: world.x,
        worldY: world.y,
      });
    };

    /* ==================== 计算派生渲染数据 ==================== */

    const isSemanticLod = viewport.zoom < SEMANTIC_LOD_ZOOM;
    const nodeMap = useMemo(() => {
      const m = new Map<string, CanvasNode>();
      for (const n of nodes) m.set(n.id, n);
      return m;
    }, [nodes]);

    // 岛屿在底层，其他节点按 zIndex 排序
    const sortedNodes = useMemo(() => {
      const collapsedIslands = new Set(
        nodes
          .filter((n): n is IslandNode => n.kind === 'island' && Boolean(n.collapsed))
          .map((n) => n.id)
      );
      return [...nodes]
        .filter((n) => !(n.islandId && collapsedIslands.has(n.islandId)))
        .sort((a, b) => {
          if (a.kind === 'island' && b.kind !== 'island') return -1;
          if (a.kind !== 'island' && b.kind === 'island') return 1;
          return a.zIndex - b.zIndex;
        });
    }, [nodes]);

    const selectedNonIslandCount = useMemo(
      () =>
        nodes.filter((n) => selectedIds.has(n.id) && n.kind !== 'island').length,
      [nodes, selectedIds]
    );

    const selectedWire = useMemo(
      () => (selectedWireId ? wires.find((w) => w.id === selectedWireId) ?? null : null),
      [selectedWireId, wires]
    );

    // 极淡点阵间距随缩放联动，极小时透明渐隐防摩尔纹

    const canvasCursor = isPanning
      ? 'grabbing'
      : spacePressed
        ? 'grab'
        : tool === 'pen' || tool === 'frame' || tool === 'wire'
          ? 'crosshair'
          : tool === 'sticky'
            ? 'copy'
            : 'default';

    /* ==================== 渲染各类原生积木 ==================== */

    const renderNodeBody = (node: CanvasNode) => {
      const selected = selectedIds.has(node.id);
      const onDrag = (e: React.PointerEvent<HTMLElement>) => startNodeDrag(node.id, e);

      // 岛屿分区框始终展示清晰框架，25% 鸟瞰下放大标题呈现生态岛屿感
      if (node.kind === 'island') {
        const tone = node.tone ?? 'porcelain';
        return (
          <div
            data-selected={selected ? 'true' : undefined}
            onPointerDown={onDrag}
            className="canvas-island group relative flex flex-col border-dashed"
            style={{
              width: `${node.w}px`,
              height: `${node.collapsed ? 52 : node.h}px`,
              background: ISLAND_TONE_BG[tone],
            }}
          >
            <div className="flex h-12 shrink-0 cursor-grab items-center justify-between gap-2 px-4 active:cursor-grabbing">
              <div className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => updateNodeInternal(node.id, { collapsed: !node.collapsed })}
                  className="btn-press flex h-6 w-6 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {node.collapsed ? (
                    <ChevronRight className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                </button>
                <input
                  value={node.title}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) => updateNodeInternal(node.id, { title: e.target.value })}
                  className={`selectable min-w-0 bg-transparent font-semibold tracking-[-0.01em] text-[var(--text-primary)] focus:outline-none ${
                    isSemanticLod ? 'text-[36px] leading-[1.2]' : 'text-[13.5px]'
                  }`}
                />
                <span
                  className={`tabular-nums shrink-0 rounded-full bg-[var(--bg-subtle)] text-[var(--text-tertiary)] ${
                    isSemanticLod ? 'px-3.5 py-1 text-[22px]' : 'px-2 py-0.5 text-[11px]'
                  }`}
                >
                  {node.childIds.length} 项
                </span>
              </div>

              {!isSemanticLod && (
                <div
                  onPointerDown={(e) => e.stopPropagation()}
                  className="flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                >
                  {(['porcelain', 'warm', 'sky', 'sage'] as IslandTone[]).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => updateNodeInternal(node.id, { tone: t })}
                      className={`h-3.5 w-3.5 rounded-full border ${
                        tone === t ? 'border-[var(--accent-blue)] scale-110' : 'border-[var(--hairline-strong)]'
                      }`}
                      style={{ background: ISLAND_TONE_BG[t] }}
                      title="切换岛屿色调"
                    />
                  ))}
                  <button
                    type="button"
                    onClick={() => removeNodesInternal([node.id], true)}
                    title="解散岛屿（保留内部节点）"
                    className="btn-press ml-1 flex h-6 w-6 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>

            {!node.collapsed && !isSemanticLod && (
              <div
                onPointerDown={(e) => startNodeResize(node.id, e, 280, 180)}
                title="拖拽调整岛屿范围"
                className="absolute right-0 bottom-0 h-5 w-5 cursor-nwse-resize opacity-0 transition-opacity duration-150 group-hover:opacity-100"
              />
            )}
          </div>
        );
      }

      // 25% 语义缩放（Semantic LOD）：所有非岛屿重型节点退化为 60fps 轻量语义胶囊
      if (isSemanticLod) {
        return (
          <SemanticLodCard
            node={node}
            selected={selected}
            onStartDrag={onDrag}
            onDoubleClickFocus={() => focusNodeViewport(node.id)}
          />
        );
      }

      // 为该节点准备实时连线上下文（自动注入当前空间 L2 记忆隔离 scopeKey）
      const upstream = getUpstreamNodes(node.id, nodes, wires);
      const wiredContext = buildWiredContextForSession(
        node.id,
        nodes,
        wires,
        moduleDefs,
        effectiveSpaceScopeKey
      );
      const wiredPrompt = buildDelegatePromptFromWires(upstream, { moduleDefs });

      const baseCtx: CanvasNodeRenderContext = {
        zoom: viewport.zoom,
        selected,
        semanticLod: false,
        wiredContext,
        wiredPrompt,
        upstreamNodes: upstream,
        onUpdateNode: (patch) => updateNodeInternal(node.id, patch),
        onRemoveNode: () => removeNodesInternal([node.id], true),
        onFocusNode: () => focusNodeZ(node.id),
        onStartDrag: onDrag,
        onEmitBus: (topic, payload) =>
          dispatchWireBusEvent(node.id, topic, payload, wiresRef.current, nodesRef.current)
            .dispatchedCount,
      };

      switch (node.kind) {
        case 'session': {
          const sessionCtx: CanvasSessionRenderContext = {
            ...baseCtx,
            pendingPrompt: pendingPrompts[node.id] ?? null,
            onConsumePendingPrompt: () => {
              setPendingPrompts((prev) => {
                if (!(node.id in prev)) return prev;
                const next = { ...prev };
                delete next[node.id];
                return next;
              });
            },
          };
          if (renderSessionNode) {
            return renderSessionNode(node, sessionCtx);
          }
          return (
            <SessionNode
              node={node}
              selected={selected}
              zoom={viewport.zoom}
              wiredContext={wiredContext}
              upstreamNodes={upstream}
              buildPhase={buildPhase}
              buildDurationMs={buildDurationMs}
              healAttempt={healAttempt}
              activeModelLabel={activeModelLabel}
              unifiedModels={unifiedModels}
              onUnifiedModelsRefresh={onUnifiedModelsRefresh}
              config={config}
              usage={usage}
              onConfigUpdated={onConfigUpdated}
              onOpenProviderSettings={onOpenProviderSettings}
              pendingApprovals={pendingApprovals}
              autoFocus={autoFocusNodeId === node.id}
              pendingPrompt={sessionCtx.pendingPrompt}
              onConsumePendingPrompt={sessionCtx.onConsumePendingPrompt}
              onSyncLinkedGrowNode={handleSyncLinkedGrowNode}
              onUpdateNode={(patch) => updateNodeInternal(node.id, patch)}
              onRemoveNode={() => removeNodesInternal([node.id], true)}
              onFocusNode={() => focusNodeZ(node.id)}
              onStartDrag={onDrag}
              onStartResize={(e) => startNodeResize(node.id, e, 320, 280)}
              onOpenLightbox={onOpenLightbox}
              onToast={onToast}
            />
          );
        }

        case 'sticky': {
          return (
            <StickyNoteNodeView
              node={node}
              selected={selected}
              autoFocus={autoFocusNodeId === node.id}
              onUpdateNode={(patch) => updateNodeInternal(node.id, patch)}
              onRemoveNode={() => removeNodesInternal([node.id], true)}
              onFocusNode={() => focusNodeZ(node.id)}
              onStartDrag={onDrag}
              onStartResize={(e) => startNodeResize(node.id, e, 220, 136)}
              onGrowFromSticky={(sticky) => {
                const customStickyTitle = sticky.title.trim();
                const hasCustomTitle =
                  customStickyTitle.length > 0 &&
                  customStickyTitle !== '灵感便签' &&
                  customStickyTitle !== '便签';
                launchCompanionWork({
                  prompt: hasCustomTitle
                    ? `请根据我连线给你的便签「${customStickyTitle}」内容，在画布上创建一个真实可交互的小工具模块`
                    : '请根据我连线给你的便签内容，在画布上创建一个真实可交互的小工具模块',
                  sourceNodeId: sticky.id,
                  createGrowSlot: true,
                  autoCollapseOnDone: true,
                });
              }}
            />
          );
        }

        case 'bot_card': {
          const dispatch = botDispatches[node.id] ?? null;
          const matchedAgent = resolveAgentForCanvasNode(node, agents);
          return (
            <BotCardNodeView
              node={node}
              agent={matchedAgent}
              unifiedModels={unifiedModels}
              zoom={viewport.zoom}
              selected={selected}
              wiredContext={wiredContext}
              pendingDispatch={dispatch}
              onConsumeDispatch={() => {
                setBotDispatches((prev) => {
                  if (!(node.id in prev)) return prev;
                  const next = { ...prev };
                  delete next[node.id];
                  return next;
                });
              }}
              onUpdateNode={(patch) => updateNodeInternal(node.id, patch)}
              onRemoveNode={() => removeNodesInternal([node.id], true)}
              onFocusNode={() => focusNodeZ(node.id)}
              onStartDrag={onDrag}
              onOpenLightbox={onOpenLightbox}
              onRunningStateChange={handleBotRunningStateChange}
              onToast={onToast}
            />
          );
        }

        case 'live_widget': {
          const matchedQ = node.sourceFilePath
            ? quarantinedModules.find(
                (q) =>
                  q.filePath.replace(/\\/g, '/') === node.sourceFilePath!.replace(/\\/g, '/') ||
                  q.filePath.replace(/\\/g, '/').endsWith(node.sourceFilePath!.replace(/\\/g, '/'))
              ) ?? null
            : null;
          return (
            <LiveWidgetNodeView
              node={node}
              selected={selected}
              altPressed={altPressed}
              isPointLocked={lockedPointNodeId === node.id}
              matchedQuarantine={matchedQ}
              onUpdateNode={(patch) => updateNodeInternal(node.id, patch)}
              onRemoveNode={() => removeNodesInternal([node.id], true)}
              onFocusNode={() => focusNodeZ(node.id)}
              onStartDrag={onDrag}
              onRequestPointEdit={onRequestPointEdit}
              onRollbackWidget={async (id) => {
                await rollbackLiveWidget(id);
              }}
            />
          );
        }

        case 'placeholder': {
          // 方案 A：真实大脑伴生生长中 → 渲染纯净白纸液态玻璃实时奇点（绝不渲染假模板）
          if (node.growingSessionNodeId) {
            return (
              <div
                data-testid={`real-grow-seed-${node.id}`}
                data-grow-phase={node.growingPhase || 'seed'}
                onPointerDown={(e) => {
                  focusNodeZ(node.id);
                  onDrag(e);
                }}
                className="group relative"
                style={{ width: `${node.w}px`, height: `${node.h}px` }}
              >
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    removeNodesInternal([node.id], true);
                  }}
                  title="移除生长奇点"
                  aria-label="移除生长奇点"
                  className="btn-press absolute top-3 right-3 z-40 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full bg-[var(--surface-card)]/90 text-[var(--text-tertiary)] opacity-0 shadow-xs transition-opacity duration-150 group-hover:opacity-100 hover:bg-[rgba(255,59,48,0.12)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
                <div
                  data-testid="real-grow-seed-badge"
                  className="liquid-glass-elevated pointer-events-none absolute top-4 left-1/2 z-30 inline-flex -translate-x-1/2 items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] font-medium whitespace-nowrap text-[var(--text-primary)]"
                >
                  <span className="grow-spinner-ring" aria-hidden="true" />
                  <span>{node.growingStatusText || '正在白纸播下灵感种子…'}</span>
                </div>
                <div
                  className="grow-seed-stage cursor-grab active:cursor-grabbing"
                  style={{ width: `${node.w}px`, height: `${node.h}px` }}
                >
                  <span className="grow-seed-ripple" aria-hidden="true" />
                  <span className="grow-seed-ripple grow-seed-ripple-delay" aria-hidden="true" />
                  <div className="grow-seed-orb flex items-center justify-center">
                    <Sparkles
                      className="grow-seed-sparkle h-6 w-6 text-[var(--accent-blue)]"
                      strokeWidth={2}
                    />
                  </div>
                </div>
              </div>
            );
          }

          const isEditingPh =
            editingPlaceholderIds.has(node.id) ||
            Boolean(node.prompt.trim()) ||
            Boolean(node.title.trim()) ||
            autoFocusNodeId === node.id;

          if (!isEditingPh) {
            const showStarterChips = node.w >= 236 && node.h >= 210;
            const QUICK_GROW_PRESETS = [
              {
                label: '番茄专注钟',
                preset: 'habit' as const,
                prompt: '在这里长出一个名为「番茄专注钟」的本地可交互专注与打卡小工具',
              },
              {
                label: '每日复盘',
                preset: 'review' as const,
                prompt: '在这里长出一个本地可交互的每日推进复盘小工具',
              },
              {
                label: '轻量看板',
                preset: 'kanban' as const,
                prompt: '在这里长出一个本地可交互的三态推进轻量看板小工具',
              },
            ] as const;
            return (
              <div
                data-selected={selected ? 'true' : undefined}
                data-testid={`placeholder-node-${node.id}`}
                onPointerDown={(e) => {
                  focusNodeZ(node.id);
                  onDrag(e);
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  setEditingPlaceholderIds((prev) => new Set(prev).add(node.id));
                  setAutoFocusNodeId(node.id);
                }}
                className="canvas-placeholder-frame group relative flex cursor-pointer flex-col items-center justify-center rounded-[24px] px-5 py-5 text-center"
                style={{
                  width: `${node.w}px`,
                  height: `${node.h}px`,
                }}
              >
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    removeNodesInternal([node.id], true);
                  }}
                  title="删除待生长框"
                  className="btn-press absolute top-3 right-3 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
                <div className="flex h-11 w-11 items-center justify-center rounded-[16px] bg-[var(--accent-blue-soft)] text-[var(--accent-blue)] shadow-[inset_0_1px_0_rgba(255,255,255,0.75)] transition-transform duration-180 group-hover:scale-106">
                  <Plus className="h-5 w-5 stroke-[2]" />
                </div>
                <p className="mt-3.5 text-[14.5px] font-[620] tracking-[-0.01em] text-[var(--text-primary)]">
                  在此长出新工具
                </p>
                <p className="mt-1 text-center text-[12px] leading-[1.5] text-[var(--text-tertiary)]">
                  点下面灵感直接生成，或框选画布空白处
                </p>
                {showStarterChips && (
                  <div
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    className="mt-4 flex flex-wrap items-center justify-center gap-1.5"
                  >
                    {QUICK_GROW_PRESETS.map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        data-testid={`placeholder-preset-${preset.label}`}
                        onClick={() => {
                          launchCompanionWork({
                            prompt: preset.prompt,
                            targetPlaceholderId: node.id,
                            createGrowSlot: true,
                            autoCollapseOnDone: true,
                          });
                        }}
                        className="btn-press inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--hairline)] bg-[var(--surface-card)]/92 px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] shadow-[0_2px_6px_rgba(15,23,42,0.04)] transition-colors hover:border-[var(--accent-blue)]/45 hover:text-[var(--accent-blue)]"
                      >
                        <Sparkles className="h-2.5 w-2.5 text-[var(--accent-blue)] opacity-80" />
                        <span>{preset.label}</span>
                      </button>
                    ))}
                  </div>
                )}
                <div
                  onPointerDown={(e) => startNodeResize(node.id, e, 220, 140)}
                  className="absolute right-0 bottom-0 h-4.5 w-4.5 cursor-nwse-resize"
                />
              </div>
            );
          }

          return (
            <div
              data-selected={selected ? 'true' : undefined}
              className="canvas-placeholder-frame group relative flex flex-col rounded-[22px] px-4 py-3.5"
              style={{
                width: `${node.w}px`,
                height: `${node.h}px`,
              }}
              onPointerDown={() => focusNodeZ(node.id)}
            >
              <div
                onPointerDown={onDrag}
                className="flex shrink-0 cursor-grab items-center justify-between gap-2 active:cursor-grabbing"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
                  <input
                    value={node.title}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateNodeInternal(node.id, { title: e.target.value })}
                    placeholder="待生长区域"
                    className="selectable min-w-0 bg-transparent text-[12.5px] font-semibold text-[var(--accent-blue)] placeholder:text-[var(--accent-blue)]/70 focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => removeNodesInternal([node.id], true)}
                  title="删除待生长框"
                  className="btn-press flex h-5.5 w-5.5 items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>

              <textarea
                autoFocus={autoFocusNodeId === node.id}
                value={node.prompt}
                onPointerDown={(e) => e.stopPropagation()}
                onWheelCapture={(e) => e.stopPropagation()}
                onChange={(e) => updateNodeInternal(node.id, { prompt: e.target.value })}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    handleGrowPlaceholder(node);
                  }
                }}
                placeholder="描述想在这里长出什么组件或工具…"
                data-canvas-scrollable="true"
                className="porcelain-scroll selectable mt-2 min-h-0 flex-1 resize-none bg-transparent text-[13px] leading-[1.6] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
              />

              <div
                onPointerDown={(e) => e.stopPropagation()}
                className="mt-2 flex items-center justify-between gap-2"
              >
                <span className="tabular-nums text-[10.5px] text-[var(--text-tertiary)]">
                  {Math.round(node.w)} × {Math.round(node.h)}
                </span>
                <button
                  type="button"
                  onClick={() => handleGrowPlaceholder(node)}
                  className="btn-press inline-flex items-center gap-1 rounded-full bg-[var(--accent-blue)] px-3 py-1 text-[11.5px] font-medium text-white shadow-xs hover:opacity-92"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>在此生长</span>
                </button>
              </div>

              <div
                onPointerDown={(e) => startNodeResize(node.id, e, 220, 140)}
                className="absolute right-0 bottom-0 h-4.5 w-4.5 cursor-nwse-resize"
              />
            </div>
          );
        }

        case 'sketch': {
          return (
            <div
              onPointerDown={onDrag}
              className="group relative cursor-grab rounded-[16px] active:cursor-grabbing"
              style={{
                width: `${node.w}px`,
                height: `${node.h}px`,
                boxShadow: selected
                  ? 'inset 0 0 0 1.5px var(--accent-blue)'
                  : undefined,
                background: selected ? 'rgba(0, 102, 204, 0.03)' : 'transparent',
              }}
            >
              <svg
                width={node.w}
                height={node.h}
                viewBox={`0 0 ${node.w} ${node.h}`}
                className="pointer-events-none block h-full w-full overflow-visible"
              >
                {node.strokes.map((st) => (
                  <path
                    key={st.id}
                    d={buildSmoothSvgPath(st.points)}
                    fill="none"
                    stroke={st.color}
                    strokeWidth={st.width}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ))}
              </svg>

              {/* 悬停轻现标注与删除 */}
              <div
                onPointerDown={(e) => e.stopPropagation()}
                className="absolute -top-7 right-0 left-0 flex items-center justify-between gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100"
              >
                <input
                  value={node.note ?? ''}
                  onChange={(e) => updateNodeInternal(node.id, { note: e.target.value })}
                  placeholder="给草图加一句备注…"
                  className="glass-capsule selectable max-w-[180px] rounded-full px-2.5 py-0.5 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => removeNodesInternal([node.id], true)}
                  title="删除手绘"
                  className="glass-capsule btn-press flex h-5.5 w-5.5 items-center justify-center rounded-full text-[var(--text-secondary)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            </div>
          );
        }

        case 'image': {
          return (
            <div
              data-selected={selected ? 'true' : undefined}
              className="module-card porcelain-card group relative flex flex-col overflow-hidden rounded-[16px]"
              style={{
                width: `${node.w}px`,
                height: `${node.h}px`,
              }}
              onPointerDown={() => focusNodeZ(node.id)}
            >
              <div
                onPointerDown={onDrag}
                className="relative min-h-0 flex-1 cursor-grab overflow-hidden bg-[var(--bg-subtle)] active:cursor-grabbing"
                style={{
                  boxShadow: 'inset 0 0 0 1px rgba(15, 23, 42, 0.06)',
                }}
              >
                <img
                  src={node.url}
                  alt={node.title}
                  draggable={false}
                  className="block h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                />
                <div
                  onPointerDown={(e) => e.stopPropagation()}
                  className="absolute top-2 right-2 flex items-center gap-1 rounded-full bg-black/56 p-1 text-white opacity-0 backdrop-blur-md transition-opacity duration-150 group-hover:opacity-100"
                >
                  <button
                    type="button"
                    onClick={() =>
                      onOpenLightbox?.(
                        [{ src: node.url, alt: node.title, name: node.title }],
                        0
                      )
                    }
                    title="放大查看"
                    className="btn-press flex h-6 w-6 items-center justify-center rounded-full hover:bg-white/18"
                  >
                    <ZoomIn className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeNodesInternal([node.id], true)}
                    title="移除图片"
                    className="btn-press flex h-6 w-6 items-center justify-center rounded-full hover:bg-white/18"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div
                onPointerDown={(e) => e.stopPropagation()}
                className="flex h-8.5 shrink-0 items-center justify-between gap-2 bg-[var(--bg-surface)] px-3"
              >
                <input
                  value={node.title}
                  onChange={(e) => updateNodeInternal(node.id, { title: e.target.value })}
                  className="selectable min-w-0 flex-1 bg-transparent text-[12px] font-medium text-[var(--text-primary)] focus:outline-none"
                />
                {node.naturalWidth && node.naturalHeight && (
                  <span className="tabular-nums shrink-0 text-[10.5px] text-[var(--text-tertiary)]">
                    {node.naturalWidth}×{node.naturalHeight}
                  </span>
                )}
              </div>

              <div
                onPointerDown={(e) => startNodeResize(node.id, e, 160, 120)}
                className="absolute right-0 bottom-0 h-4 w-4 cursor-nwse-resize"
              />
            </div>
          );
        }

        case 'memory_card': {
          return (
            <div
              data-selected={selected ? 'true' : undefined}
              className="module-card porcelain-card group relative flex flex-col overflow-hidden rounded-[16px]"
              style={{
                width: `${node.w}px`,
                height: `${node.h}px`,
              }}
              onPointerDown={() => focusNodeZ(node.id)}
            >
              <div
                onPointerDown={onDrag}
                className="flex h-9 shrink-0 cursor-grab items-center justify-between gap-2 border-b border-[var(--hairline)] px-3 active:cursor-grabbing"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
                  <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {node.title}
                  </span>
                </div>
                <div
                  onPointerDown={(e) => e.stopPropagation()}
                  className="flex shrink-0 items-center gap-1"
                >
                  {node.scopeKey && (
                    <span className="max-w-[110px] truncate rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                      {node.scopeKey}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => removeNodesInternal([node.id], true)}
                    title="从画布移除"
                    className="btn-press flex h-5.5 w-5.5 items-center justify-center rounded-md text-[var(--text-tertiary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>

              <div
                data-canvas-scrollable="true"
                onWheelCapture={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                className="porcelain-scroll selectable min-h-0 flex-1 overflow-y-auto px-3 py-2.5 text-[12.5px] leading-[1.6] whitespace-pre-wrap text-[var(--text-secondary)]"
              >
                {node.content || '（空记忆内容）'}
              </div>

              {node.tags && (
                <div className="shrink-0 border-t border-[var(--hairline)] px-3 py-1.5 text-[10.5px] text-[var(--text-tertiary)]">
                  {node.tags}
                </div>
              )}

              <div
                onPointerDown={(e) => startNodeResize(node.id, e, 220, 130)}
                className="absolute right-0 bottom-0 h-4 w-4 cursor-nwse-resize"
              />
            </div>
          );
        }

        case 'module': {
          return (
            <div
              className="group relative flex flex-col"
              style={{ width: `${node.w}px`, height: `${node.h}px` }}
              onPointerDown={() => focusNodeZ(node.id)}
            >
              {renderModuleNode ? (
                renderModuleNode(node, baseCtx)
              ) : (
                <div
                  onPointerDown={onDrag}
                  className="module-card porcelain-card flex h-full w-full cursor-grab flex-col justify-between rounded-[18px] p-4 active:cursor-grabbing"
                  style={{
                    boxShadow: selected
                      ? 'inset 0 0 0 1.5px var(--accent-blue), var(--shadow-module-hover)'
                      : undefined,
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                      {node.title}
                    </span>
                    <button
                      type="button"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => removeNodesInternal([node.id], true)}
                      className="btn-press rounded-md p-1 text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <p className="text-[12px] text-[var(--text-secondary)]">
                    自生长组件 · {node.moduleId}
                  </p>
                </div>
              )}
              <div
                onPointerDown={(e) => startNodeResize(node.id, e, 240, 160)}
                className="absolute right-0 bottom-0 z-20 h-4.5 w-4.5 cursor-nwse-resize"
              />
            </div>
          );
        }

        case 'codeg_terminal':
        case 'codeg_acp':
        case 'codeg_diff': {
          if (renderCodegNode) {
            // 由 Codeg 活节点自带唯一顶栏与卡片壳体，外层保持 overflow-visible 让页内审批胶囊自然轻浮于卡片正下方不裁切
            return (
              <div
                data-selected={selected ? 'true' : undefined}
                className="group relative flex flex-col overflow-visible"
                style={{
                  width: `${node.w}px`,
                  height: `${node.h}px`,
                  borderRadius: '18px',
                  ...(selected
                    ? { boxShadow: '0 0 0 2px var(--accent-blue)' }
                    : {}),
                }}
                onPointerDown={() => focusNodeZ(node.id)}
              >
                <div
                  data-canvas-scrollable="true"
                  onWheelCapture={(e) => e.stopPropagation()}
                  className="relative flex min-h-0 flex-1 flex-col overflow-visible"
                >
                  {renderCodegNode(node, baseCtx)}
                </div>

                <div
                  onPointerDown={(e) => startNodeResize(node.id, e, 360, 260)}
                  title="拖拽调整尺寸"
                  className="absolute right-0 bottom-0 z-30 h-4.5 w-4.5 cursor-nwse-resize opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                />
              </div>
            );
          }

          return (
            <div
              data-selected={selected ? 'true' : undefined}
              className="module-card porcelain-card group relative flex flex-col overflow-hidden rounded-[18px]"
              style={{
                width: `${node.w}px`,
                height: `${node.h}px`,
              }}
              onPointerDown={() => focusNodeZ(node.id)}
            >
              <div
                onPointerDown={onDrag}
                className="flex h-7 shrink-0 cursor-grab items-center justify-between gap-2 border-b border-[var(--hairline)] bg-[var(--bg-surface)] px-3 active:cursor-grabbing"
              >
                <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {node.kind === 'codeg_terminal' ? (
                    <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" />
                  ) : node.kind === 'codeg_acp' ? (
                    <Cpu className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
                  ) : (
                    <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                  )}
                  <span className="truncate text-[var(--text-primary)]">{node.title}</span>
                  {node.workingDir && (
                    <span className="truncate font-mono text-[10.5px] text-[var(--text-tertiary)]">
                      · {node.workingDir}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => removeNodesInternal([node.id], true)}
                  title="关闭节点"
                  className="btn-press flex h-5 w-5 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>

              <div className="flex h-full flex-col items-center justify-center p-5 text-center text-[12.5px] text-[var(--text-secondary)]">
                <p className="font-medium text-[var(--text-primary)]">
                  {getNodeKindLabel(node.kind)}
                </p>
                <p className="mt-1 font-mono text-[11px] text-[var(--text-tertiary)]">
                  {node.workingDir || '待接入外部项目目录'}
                </p>
              </div>

              <div
                onPointerDown={(e) => startNodeResize(node.id, e, 360, 260)}
                className="absolute right-0 bottom-0 z-20 h-4.5 w-4.5 cursor-nwse-resize opacity-0 transition-opacity duration-150 group-hover:opacity-100"
              />
            </div>
          );
        }

        case 'portal': {
          const liveMeta = subSpaceMetaMap?.[node.targetSpaceId];
          const targetExists = liveMeta ? liveMeta.exists : true;
          const displayTitle = liveMeta?.exists && liveMeta.name ? liveMeta.name : node.title;
          const displayCount =
            liveMeta?.exists && liveMeta.childCount !== undefined
              ? liveMeta.childCount
              : node.childCount;
          const displaySummary =
            liveMeta?.exists && liveMeta.summary ? liveMeta.summary : node.summary;
          const displayPreviews =
            liveMeta?.exists && liveMeta.previewTitles ? liveMeta.previewTitles : node.previewTitles;
          const displayScope =
            liveMeta?.exists && liveMeta.scopeKey
              ? liveMeta.scopeKey
              : node.targetScopeKey || `space:${node.targetSpaceId}`;

          return (
            <CanvasGlassSurface
              zoom={viewport.zoom}
              moving={isInteracting}
              data-testid={`portal-node-${node.id}`}
              onPointerDown={() => focusNodeZ(node.id)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (!targetExists) {
                  onToastRef.current?.('目标子画布已被移除，可删除此传送门或重新创建');
                  return;
                }
                void onEnterSubSpaceRef.current?.(node.targetSpaceId, e.currentTarget);
              }}
              style={{ width: `${node.w}px`, height: `${node.h}px` }}
              className="group relative"
            >
              <RailPanel
                rivets
                elevated
                padded={false}
                data-selected={selected ? 'true' : undefined}
                className={`flex h-full w-full flex-col overflow-hidden rounded-[20px] transition-[border-color,box-shadow] duration-150 ${
                  selected
                    ? 'border-[var(--accent-blue)] shadow-[inset_0_0_0_1.5px_var(--accent-blue),var(--shadow-card-hover)]'
                    : ''
                }`}
                bodyClassName="flex min-h-0 flex-1 flex-col"
              >
                {/* 传送门精密轨道顶栏 */}
                <div
                  onPointerDown={onDrag}
                  className="flex h-10 shrink-0 cursor-grab items-center justify-between gap-2 border-b border-rail px-3.5 active:cursor-grabbing"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Layers className="h-4 w-4 shrink-0 text-[var(--accent-blue)]" />
                    <input
                      value={displayTitle}
                      onPointerDown={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onChange={(e) => updateNodeInternal(node.id, { title: e.target.value })}
                      aria-label="子画布名称"
                      className="selectable min-w-0 flex-1 bg-transparent text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-primary)] focus:outline-none"
                    />
                  </div>

                  <div
                    onPointerDown={(e) => e.stopPropagation()}
                    className="flex shrink-0 items-center gap-1.5"
                  >
                    <GlassBadge
                      speed={0}
                      tint={0.82}
                      className={`w-15! ${
                        targetExists ? 'bg-[var(--accent-blue)]' : 'bg-[var(--status-warn)]'
                      }`}
                    >
                      {targetExists ? `${displayCount} 节点` : '已移除'}
                    </GlassBadge>
                    <button
                      type="button"
                      onClick={() => removeNodesInternal([node.id], true)}
                      title="从父画布移除此传送门（子画布空间数据保留）"
                      className="btn-press flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* 子画布微缩画廊橱窗视窗 */}
                <div
                  onPointerDown={onDrag}
                  className="relative flex min-h-0 flex-1 cursor-grab flex-col justify-between overflow-hidden px-3.5 py-2.5 active:cursor-grabbing"
                  style={{
                    backgroundImage:
                      'radial-gradient(circle, var(--canvas-dot) 1px, transparent 1px)',
                    backgroundSize: '14px 14px',
                  }}
                >
                  {displayPreviews && displayPreviews.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {displayPreviews.slice(0, 4).map((tag, idx) => (
                        <span
                          key={`${idx}_${tag}`}
                          className="max-w-[144px] truncate rounded-lg border border-rail bg-[var(--surface-card)]/90 px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] shadow-2xs"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div className="inline-flex w-fit items-center gap-1.5 rounded-lg border border-dashed border-rail bg-[var(--surface-card)]/75 px-2.5 py-1 text-[11px] text-[var(--text-tertiary)]">
                      <span>嵌套子画布 · 独立画布与记忆隔离</span>
                    </div>
                  )}

                  <p className="mt-2 line-clamp-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {targetExists
                      ? displaySummary || '双击卡片或点击右下角进入子画布空间'
                      : '该子空间已在空间目录中移除，可删除此占位卡片'}
                  </p>
                </div>

                {/* 底部进入操作与作用域透传标识 */}
                <div
                  onPointerDown={(e) => e.stopPropagation()}
                  className="flex h-11 shrink-0 items-center justify-between gap-2 border-t border-rail px-3.5"
                >
                  <span
                    title={`连线此卡片至会话或 Bot 可自动注入子空间作用域 ${displayScope} 与摘要`}
                    className="min-w-0 truncate font-mono text-[10.5px] text-[var(--text-tertiary)]"
                  >
                    {displayScope}
                  </span>

                  <GlassButton
                    size="sm"
                    material="tinted"
                    pull={false}
                    tempo="quick"
                    disabled={!targetExists}
                    icon={<ArrowUpRight />}
                    iconPosition="end"
                    onClick={(e) => {
                      e.stopPropagation();
                      void onEnterSubSpaceRef.current?.(node.targetSpaceId, e.currentTarget);
                    }}
                    className="h-7! bg-[var(--accent-blue)] px-3! text-[11.5px]! text-white"
                  >
                    进入子画布
                  </GlassButton>
                </div>
              </RailPanel>

              <div
                onPointerDown={(e) => startNodeResize(node.id, e, 288, 204)}
                title="拖拽调整微缩橱窗尺寸"
                className="absolute right-0 bottom-0 z-20 h-4.5 w-4.5 cursor-nwse-resize"
              />
            </CanvasGlassSurface>
          );
        }
      }
    };

    const isInteracting =
      isPanning ||
      isDraggingNode ||
      isZooming ||
      Boolean(marquee) ||
      Boolean(wireDrag) ||
      Boolean(strokeDraft);

    /* ==================== 主视图渲染 ==================== */

    return (
      <div
        ref={containerRef}
        data-canvas-bg="true"
        data-glass-skip={!chromeVisible ? '' : undefined}
        onPointerDown={handleCanvasPointerDown}
        onDoubleClick={handleCanvasDoubleClick}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onContextMenu={handleContextMenu}
        className="canvas-stage select-none"
        style={{
          cursor: canvasCursor,
          visibility: chromeVisible ? undefined : 'hidden',
          pointerEvents: chromeVisible ? undefined : 'none',
        }}
      >
        {/* 极淡瓷白微点阵背景（纯合成定位，随缩放自动淡隐，保持 92%+ 纯净留白） */}
        {prefs.showDotGrid && (
          <div
            ref={dotGridRef}
            data-canvas-bg="true"
            className="pointer-events-none absolute"
            style={{
              inset: -24 * MAX_ZOOM,
              opacity: 0,
              backgroundImage: 'radial-gradient(circle, var(--canvas-dot) 1px, transparent 1px)',
              backgroundPosition: `${24 * MAX_ZOOM}px ${24 * MAX_ZOOM}px`,
              willChange: 'transform',
            }}
          />
        )}

        {/* 纯 GPU 合成层世界容器（全程仅改 translate3d + scale） + 无限画布 WebGL2 玻璃缩放自适应广播 */}
        <CanvasGlassScaleProvider
          zoom={viewport.zoom}
          moving={isInteracting}
          forceOff={!chromeVisible ? true : undefined}
        >
        <div
          ref={worldLayerRef}
          style={{
            position: 'absolute',
            inset: 0,
            transform: 'translate3d(0, 0, 0) scale(1)',
            transformOrigin: '0 0',
            willChange: 'transform',
            pointerEvents: 'none',
          }}
        >
          {/* SVG 连线层与实时手绘草稿层 */}
          <svg
            width="1"
            height="1"
            className="pointer-events-none absolute top-0 left-0 overflow-visible"
            style={{ zIndex: 5 }}
          >
            <defs>
              <marker
                id="baijing-wire-arrow-context"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 2 L 8 5 L 1 8 z" fill="var(--accent-blue)" />
              </marker>
              <marker
                id="baijing-wire-arrow-bus"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 2 L 8 5 L 1 8 z" fill="var(--status-ok)" />
              </marker>
              <marker
                id="baijing-wire-arrow-delegate"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 2 L 8 5 L 1 8 z" fill="var(--status-warn)" />
              </marker>
            </defs>

            {/* 已建立的三次贝塞尔 Canvas Wires（图 1 端口圆环 + 活跃蓝线中点胶囊） */}
            {wires.map((wire) => {
              const fromNode = nodeMap.get(wire.fromNodeId);
              const toNode = nodeMap.get(wire.toNodeId);
              if (!fromNode || !toNode) return null;
              const geom = buildBezierWireGeometry(fromNode, toNode, isSemanticLod);
              const meta = WIRE_KIND_META[wire.kind];
              const isSelected = selectedWireId === wire.id;
              const isActiveGrow =
                Boolean(wire.label) ||
                (fromNode.kind === 'bot_card' && fromNode.botStatus === 'running') ||
                (fromNode.kind === 'session' && Boolean(fromNode.isRunning)) ||
                (toNode.kind === 'live_widget' && toNode.growState === 'growing');
              const strokeColor = isSelected || isActiveGrow
                ? 'var(--accent-blue)'
                : wire.kind === 'context'
                  ? 'var(--wire-stroke)'
                  : meta.stroke;
              return (
                <g key={wire.id}>
                  {/* 隐形加宽点击命中区 */}
                  <path
                    d={geom.d}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={Math.max(14, 14 / viewport.zoom)}
                    style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedWireId((cur) => (cur === wire.id ? null : wire.id));
                    }}
                  />
                  {/* 可见曲线 */}
                  <path
                    d={geom.d}
                    fill="none"
                    stroke={strokeColor}
                    strokeOpacity={isSelected || isActiveGrow ? 0.96 : isSemanticLod ? 0.72 : 0.78}
                    strokeWidth={
                      isSelected
                        ? isSemanticLod
                          ? 4.2
                          : 2.4
                        : isActiveGrow
                          ? isSemanticLod
                            ? 3.4
                            : 1.9
                          : isSemanticLod
                            ? 2.8
                            : 1.45
                    }
                    strokeDasharray={
                      fromNode.kind === 'sticky' && !isActiveGrow ? '5 4' : meta.dash
                    }
                    strokeLinecap="round"
                  />
                  {/* 精致空心端口圆环（对齐图 1 卡片边缘连接圆点） */}
                  {!isSemanticLod && (
                    <>
                      <circle
                        cx={geom.from.x}
                        cy={geom.from.y}
                        r={4.2}
                        fill="var(--surface-card)"
                        stroke={strokeColor}
                        strokeWidth={1.65}
                      />
                      <circle
                        cx={geom.to.x}
                        cy={geom.to.y}
                        r={4.2}
                        fill="var(--surface-card)"
                        stroke={strokeColor}
                        strokeWidth={1.65}
                      />
                    </>
                  )}
                </g>
              );
            })}

            {/* 正在拖拉的实时贝塞尔连线预览 */}
            {wireDrag && (() => {
              const { fromPoint, curPoint } = wireDrag;
              const offset = Math.min(160, Math.max(40, Math.hypot(curPoint.x - fromPoint.x, curPoint.y - fromPoint.y) * 0.35));
              const d = `M ${fromPoint.x} ${fromPoint.y} C ${fromPoint.x + offset} ${fromPoint.y}, ${curPoint.x - offset} ${curPoint.y}, ${curPoint.x} ${curPoint.y}`;
              return (
                <path
                  d={d}
                  fill="none"
                  stroke="var(--accent-blue)"
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  strokeLinecap="round"
                />
              );
            })()}

            {/* 实时手绘笔触预览 */}
            {strokeDraft && strokeDraft.points.length > 0 && (
              <path
                d={buildSmoothSvgPath(strokeDraft.points)}
                fill="none"
                stroke={strokeDraft.color}
                strokeWidth={strokeDraft.width}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {/* 磁吸对齐参考线（苹果瓷蓝极淡 1px 线） */}
            {snapGuides.map((g, idx) =>
              g.axis === 'x' ? (
                <line
                  key={`gx_${idx}`}
                  x1={g.coord}
                  y1={g.from}
                  x2={g.coord}
                  y2={g.to}
                  stroke="var(--snap-guide)"
                  strokeWidth={1 / viewport.zoom}
                  strokeDasharray={`${4 / viewport.zoom} ${3 / viewport.zoom}`}
                />
              ) : (
                <line
                  key={`gy_${idx}`}
                  x1={g.from}
                  y1={g.coord}
                  x2={g.to}
                  y2={g.coord}
                  stroke="var(--snap-guide)"
                  strokeWidth={1 / viewport.zoom}
                  strokeDasharray={`${4 / viewport.zoom} ${3 / viewport.zoom}`}
                />
              )
            )}

            {/* 框选 / 待生长区域绘制选框 */}
            {marquee && (
              <rect
                x={Math.min(marquee.startX, marquee.curX)}
                y={Math.min(marquee.startY, marquee.curY)}
                width={Math.abs(marquee.curX - marquee.startX)}
                height={Math.abs(marquee.curY - marquee.startY)}
                rx={marquee.mode === 'frame' ? 18 : 8}
                fill="var(--accent-blue-soft)"
                stroke="var(--accent-blue)"
                strokeWidth={1.5 / viewport.zoom}
                strokeDasharray={marquee.mode === 'frame' ? '6 5' : undefined}
              />
            )}
          </svg>

          {/* 带标签连线的中点悬浮微胶囊（如「实时生长」，对齐图 1） */}
          {!isSemanticLod &&
            wires.map((wire) => {
              if (!wire.label || selectedWireId === wire.id) return null;
              const fn = nodeMap.get(wire.fromNodeId);
              const tn = nodeMap.get(wire.toNodeId);
              if (!fn || !tn) return null;
              const geom = buildBezierWireGeometry(fn, tn, false);
              return (
                <button
                  key={`wl_${wire.id}`}
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedWireId(wire.id);
                  }}
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    transform: `translate3d(${geom.mid.x}px, ${geom.mid.y}px, 0) translate(-50%, -50%)`,
                    zIndex: Math.max(1, Math.max(fn.zIndex || 1, tn.zIndex || 1)),
                    pointerEvents: 'auto',
                  }}
                  className="btn-press inline-flex items-center gap-1 rounded-full border border-[var(--accent-blue)]/28 bg-[var(--surface-card)]/94 px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-[var(--accent-blue)] shadow-[0_4px_14px_rgba(0,122,255,0.14)] backdrop-blur-md"
                >
                  <Sparkles className="h-2.5 w-2.5" />
                  <span>{wire.label}</span>
                </button>
              );
            })}

          {/* 选中连线时的轻巧就地浮标（切线型 / 一键委派 / 删除） */}
          {selectedWire && (() => {
            const fn = nodeMap.get(selectedWire.fromNodeId);
            const tn = nodeMap.get(selectedWire.toNodeId);
            if (!fn || !tn) return null;
            const geom = buildBezierWireGeometry(fn, tn, isSemanticLod);
            const canDelegate = tn.kind === 'session' || isCodegCanvasNode(tn);
            return (
              <div
                onPointerDown={(e) => e.stopPropagation()}
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  transform: `translate3d(${geom.mid.x}px, ${geom.mid.y}px, 0) translate(-50%, -50%) scale(${1 / Math.max(0.55, viewport.zoom)})`,
                  zIndex: 999,
                  pointerEvents: 'auto',
                }}
                className="glass-popover liquid-glass pop-surface flex items-center gap-1 rounded-full px-1.5 py-1 text-[11px]"
              >
                {(['context', 'bus', 'delegate'] as CanvasWireKind[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => updateWireKind(selectedWire.id, k)}
                    className={`btn-press rounded-full px-2 py-0.5 font-medium ${
                      selectedWire.kind === k
                        ? 'bg-[var(--text-primary)] text-[var(--bg-surface)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {WIRE_KIND_META[k].label}
                  </button>
                ))}
                {canDelegate && (
                  <button
                    type="button"
                    onClick={() => handleTriggerDelegateWire(selectedWire)}
                    title="组装上游连线内容立即发往下游"
                    className="btn-press inline-flex items-center gap-1 rounded-full bg-[var(--accent-blue)] px-2 py-0.5 font-medium text-white"
                  >
                    <Send className="h-3 w-3" />
                    <span>派发</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => removeWireInternal(selectedWire.id)}
                  title="删除连线"
                  className="btn-press flex h-5.5 w-5.5 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            );
          })()}

          {/* 画布全部世界节点层 */}
          {sortedNodes.map((node) => {
            const isWireHoverTarget = wireDrag?.hoverTargetId === node.id;
            const spawnMeta = justSpawned?.id === node.id ? justSpawned : null;
            return (
              <div
                key={node.id}
                data-canvas-node-id={node.id}
                data-canvas-node-kind={node.kind}
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  zIndex: node.zIndex,
                  pointerEvents: 'auto',
                  transform: `translate3d(${node.x}px, ${node.y}px, 0)`,
                  transition:
                    animateLayout && !isDraggingNode
                      ? 'transform 240ms var(--ease-apple)'
                      : undefined,
                }}
                className="group/wirehost"
              >
                <div
                  style={{
                    ...(isWireHoverTarget
                      ? {
                          borderRadius: '20px',
                          boxShadow: '0 0 0 2.5px var(--accent-blue)',
                        }
                      : {}),
                    ...(spawnMeta
                      ? {
                          transformOrigin: `${spawnMeta.originX} ${spawnMeta.originY}`,
                          animation: 'pop-in var(--dur-base) var(--ease-out) both',
                        }
                      : {}),
                  }}
                >
                  {renderNodeBody(node)}
                </div>

                {/* 节点四边轻柔连线圆点（悬停时悄然浮现，不喧宾夺主） */}
                {!isSemanticLod && node.kind !== 'island' && (
                  <>
                    {(['left', 'right', 'top', 'bottom'] as AnchorSide[]).map((side) => {
                      const posClass =
                        side === 'left'
                          ? 'top-1/2 -left-2 -translate-y-1/2'
                          : side === 'right'
                            ? 'top-1/2 -right-2 -translate-y-1/2'
                            : side === 'top'
                              ? '-top-2 left-1/2 -translate-x-1/2'
                              : '-bottom-2 left-1/2 -translate-x-1/2';
                      return (
                        <button
                          key={side}
                          type="button"
                          onPointerDown={(e) => startWireFromHandle(node.id, side, e)}
                          title="拖拉连线至其他卡片"
                          aria-label="拖拉连线"
                          className={`absolute z-30 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-[var(--accent-blue)] bg-[var(--bg-surface)] opacity-0 shadow-xs transition-opacity duration-150 group-hover/wirehost:opacity-90 hover:scale-125 hover:bg-[var(--accent-blue)] ${posClass}`}
                        />
                      );
                    })}
                  </>
                )}
              </div>
            );
          })}
        </div>
        </CanvasGlassScaleProvider>

        {/* 左侧悬浮竖排 WebGL2 Liquid Glass 黄金工具条（scale=1 满血折射：选择 / 草图笔 / 放 Bot / 框选造物 / 便签 / 新建子画布） */}
        <div
            onPointerDown={(e) => e.stopPropagation()}
            className={`pointer-events-auto fixed top-1/2 left-5 z-30 -translate-y-1/2 items-center gap-2.5 ${chromeVisible ? 'flex' : 'hidden'}`}
          >
            <GlassButtonGroup
              orientation="vertical"
              size="md"
              material="tinted"
              tempo="quick"
              aria-label="白板黄金工具条"
              className="border border-rail bg-[var(--surface-card)]"
            >
              <GlassButtonGroupItem
                onClick={() => {
                  setTool('select');
                  setBotPickerOpen(false);
                }}
                title="选择与拖拽（V）"
                aria-label="选择"
                aria-pressed={tool === 'select' && !botPickerOpen}
                className={`w-9! px-0! ${
                  tool === 'select' && !botPickerOpen
                    ? 'bg-black/[0.08] text-[var(--accent-blue)] dark:bg-white/[0.14]'
                    : ''
                }`}
              >
                <MousePointer2 className="h-[17px] w-[17px]" />
              </GlassButtonGroupItem>

              <GlassButtonGroupItem
                onClick={() => {
                  setBotPickerOpen(false);
                  setTool((cur) => (cur === 'pen' ? 'select' : 'pen'));
                }}
                title="单色草图笔（P）"
                aria-label="单色草图笔"
                aria-pressed={tool === 'pen'}
                className={`w-9! px-0! ${
                  tool === 'pen' ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]' : ''
                }`}
              >
                <Pencil className="h-[17px] w-[17px]" />
              </GlassButtonGroupItem>

              <GlassButtonGroupItem
                onClick={() => {
                  setTool('select');
                  setBotPickerOpen((v) => !v);
                }}
                title="放专精 Bot 到画布（B）"
                aria-label="放 Bot"
                aria-pressed={botPickerOpen}
                className={`w-9! px-0! ${
                  botPickerOpen ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]' : ''
                }`}
              >
                <BotPlusToolIcon className="h-[19px] w-[19px]" />
              </GlassButtonGroupItem>

              <GlassButtonGroupItem
                onClick={() => {
                  setBotPickerOpen(false);
                  setTool((cur) => (cur === 'frame' ? 'select' : 'frame'));
                }}
                title="框选造物区域（F）"
                aria-label="框选造物"
                aria-pressed={tool === 'frame'}
                className={`w-9! px-0! ${
                  tool === 'frame' ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]' : ''
                }`}
              >
                <SquareDashed className="h-[17px] w-[17px]" />
              </GlassButtonGroupItem>

              <GlassButtonGroupItem
                onClick={() => {
                  setBotPickerOpen(false);
                  setTool((cur) => (cur === 'sticky' ? 'select' : 'sticky'));
                }}
                title="便签卡片（N，点击白板任意处落便签）"
                aria-label="便签卡片"
                aria-pressed={tool === 'sticky'}
                className={`w-9! px-0! ${
                  tool === 'sticky' ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]' : ''
                }`}
              >
                <StickyNote className="h-[17px] w-[17px]" />
              </GlassButtonGroupItem>

              <GlassButtonGroupSeparator />

              <GlassButtonGroupItem
                onClick={() => {
                  setBotPickerOpen(false);
                  setTool('select');
                  void spawnPortalNode();
                }}
                title="新建嵌套子画布传送门（S）"
                aria-label="新建子画布"
                className="w-9! px-0!"
              >
                <FolderPlus className="h-[17px] w-[17px]" />
              </GlassButtonGroupItem>
            </GlassButtonGroup>

            {/* 单色草图笔激活时：极简双色小丸 */}
            {tool === 'pen' && (
              <RailPanel
                rivets={false}
                elevated
                padded={false}
                className="rounded-full"
                bodyClassName="flex flex-col items-center gap-2 px-2 py-2.5"
              >
                {PEN_SWATCHES.map((sw) => (
                  <button
                    key={sw.color}
                    type="button"
                    onClick={() => setPenColor(sw.color)}
                    title={sw.label}
                    className={`h-4 w-4 cursor-pointer rounded-full transition-transform duration-150 ${
                      penColor === sw.color
                        ? 'scale-120 ring-2 ring-[var(--accent-blue)] ring-offset-1'
                        : 'opacity-75 hover:scale-110 hover:opacity-100'
                    }`}
                    style={{ backgroundColor: sw.color }}
                  />
                ))}
              </RailPanel>
            )}

            {/* 点击「放 Bot」时相邻轻浮出的精密轨道面板 */}
            {botPickerOpen && (
              <RailPanel
                rivets
                elevated
                padded={false}
                className="pop-surface w-[268px] overflow-hidden rounded-[20px] text-[12.5px]"
              >
                <RailSectionHeader
                  eyebrow="SPECIALIST BOTS"
                  title="选择专精 Bot 放入当前画布"
                />
                <div className="max-h-[320px] space-y-1 overflow-y-auto p-2 porcelain-scroll">
                  {sortAgentsForStudio(agents.filter((a) => a.enabled)).map((agent) => {
                    const providerLabel = getAgentShortModelLabel(agent, unifiedModels);
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        onClick={() => {
                          spawnBotCard({
                            agentId: agent.id,
                            title: agent.name,
                            subtitle: agent.tagline || agent.role,
                            avatarVariant: agentToLegacyAvatarVariant(agent),
                            avatarKind: agent.avatarKind,
                            avatarPreset: agent.avatarPreset,
                            avatarBlobUrl: agent.avatarBlobUrl,
                            accentTint: agent.accentTint,
                            breathingMotion: agent.breathingMotion,
                            providerLabel,
                            providerId: agent.providerId,
                            modelId: agent.model,
                            effort: agent.effort,
                            botStatus: 'idle',
                          });
                          setBotPickerOpen(false);
                          onToast?.(`已将「${agent.name}」放入画布`);
                        }}
                        className="btn-press flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 text-left hover:bg-[var(--bg-hover)]"
                      >
                        <BotLiveAvatar
                          avatarKind={agent.avatarKind}
                          avatarPreset={agent.avatarPreset}
                          avatarBlobUrl={agent.avatarBlobUrl}
                          accentTint={agent.accentTint}
                          breathingMotion={false}
                          name={agent.name}
                          size={32}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                            {agent.name}
                          </div>
                          <div className="truncate text-[11px] text-[var(--text-tertiary)]">
                            {agent.role || agent.tagline}
                          </div>
                        </div>
                        <span className="shrink-0 text-[10.5px] text-[var(--text-tertiary)]">
                          {providerLabel}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </RailPanel>
            )}
        </div>

        {/* 多选 2+ 节点时自动浮出的 scale=1 WebGL2 Liquid Glass 智能编排操作条（含一键收纳进子画布） */}
        {chromeVisible && selectedNonIslandCount >= 2 && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="pointer-events-auto fixed bottom-22 left-1/2 z-30 -translate-x-1/2"
          >
            <GlassButtonGroup
              size="sm"
              material="clear"
              tempo="quick"
              aria-label="多选卡片智能编排"
            >
              <GlassButtonGroupText className="tabular-nums text-[12px]!">
                已选 {selectedNonIslandCount} 项
              </GlassButtonGroupText>
              <GlassButtonGroupSeparator />
              <GlassButtonGroupItem onClick={handleTidyAlignSelected} className="text-[12.5px]!">
                <LayoutGrid className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                <span>理顺对齐</span>
              </GlassButtonGroupItem>
              <GlassButtonGroupItem onClick={handleGroupIntoIsland} className="text-[12.5px]!">
                <FolderKanban className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                <span>打包岛屿</span>
              </GlassButtonGroupItem>
              <GlassButtonGroupItem
                onClick={() => void packSelectionIntoSubCanvas()}
                title="创建嵌套子画布，将所选卡片及内部连线迁入并在原地生成子画布微缩橱窗"
                className="text-[12.5px]! text-[var(--accent-blue)]!"
              >
                <FolderInput className="h-3.5 w-3.5" />
                <span>收纳进子画布</span>
              </GlassButtonGroupItem>
              <GlassButtonGroupSeparator />
              <GlassButtonGroupItem
                onClick={() => removeNodesInternal(Array.from(selectedIds), true)}
                title="删除所选"
                aria-label="删除所选"
                className="px-2.5! hover:text-[var(--status-danger)]!"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </GlassButtonGroupItem>
            </GlassButtonGroup>
          </div>
        )}

        {/* 读取失败恢复卡片（绝不把存储故障伪装成可编辑空画布） */}
        {loadError && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center px-6"
          >
            <RailPanel
              rivets
              elevated
              className="pointer-events-auto max-w-[388px] rounded-[22px] text-center"
              bodyClassName="flex flex-col items-center px-6 py-5"
            >
              <p className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                读取画布数据失败
              </p>
              <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                {loadError}（已保护当前空间数据，不会以空白覆盖）
              </p>
              <GlassButton
                size="sm"
                material="tinted"
                pull={false}
                icon={<RotateCcw />}
                iconPosition="start"
                onClick={() => setLoadAttempt((n) => n + 1)}
                className="mt-4 bg-[var(--accent-blue)] text-white"
              >
                重新加载画布
              </GlassButton>
            </RailPanel>
          </div>
        )}

        {/* 持久化失败重试提醒条（绝不静默吞错丢数据） */}
        {persistError && !loadError && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="pointer-events-auto fixed top-20 left-1/2 z-30 -translate-x-1/2"
          >
            <RailPanel
              rivets={false}
              elevated
              padded={false}
              className="rounded-full"
              bodyClassName="flex items-center gap-2.5 py-1.5 pr-2 pl-3.5 text-[12px] text-[var(--text-primary)]"
            >
              <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--status-danger)]" />
              <span className="max-w-[320px] truncate">本地保存未完成：{persistError}</span>
              <GlassButton
                size="sm"
                material="tinted"
                pull={false}
                disabled={retryingPersist}
                onClick={async () => {
                  setRetryingPersist(true);
                  try {
                    const ok = await flushPersistence(activeSpaceIdRef.current);
                    if (ok) onToastRef.current?.('画布更改已重新保存');
                  } finally {
                    setRetryingPersist(false);
                  }
                }}
                className="h-7! bg-[var(--accent-blue)] px-3! text-[11.5px]! text-white"
              >
                {retryingPersist ? '重试中…' : '重试保存'}
              </GlassButton>
            </RailPanel>
          </div>
        )}

        {/* 蓝图覆写导入期间画布交互锁层（阻止导入写盘期间产生分叉编辑） */}
        {isReplacingSpace && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="pointer-events-auto absolute inset-0 z-50 flex items-center justify-center bg-[var(--bg-canvas)]/55 backdrop-blur-[2px]"
          >
            <RailPanel
              rivets
              elevated
              padded={false}
              className="rounded-full"
              bodyClassName="inline-flex items-center gap-2.5 px-4 py-2 text-[13px] font-medium text-[var(--text-primary)]"
            >
              <span className="h-2 w-2 rounded-full bg-[var(--accent-blue)] stream-dot" />
              <span>正在同步覆写当前空间画布，请稍候…</span>
            </RailPanel>
          </div>
        )}

        {chromeVisible && undoHost && undoBanner && selectedNonIslandCount < 2 && createPortal(
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="pointer-events-auto mb-2.5 max-w-full"
            data-testid="canvas-undo-banner"
          >
            <GlassButtonGroup size="sm" material="clear" tempo="quick" aria-label="画布操作撤销" className="max-w-full">
              <GlassButtonGroupText className="min-w-0 text-[12px]!">
                <span className="truncate" title={undoBanner} role="status">{undoBanner}</span>
              </GlassButtonGroupText>
              <GlassButtonGroupSeparator />
              <GlassButtonGroupItem onClick={undo} className="shrink-0 text-[12px]! text-[var(--accent-blue)]!">
                <Undo2 className="h-3.5 w-3.5" />
                <span>撤销</span>
              </GlassButtonGroupItem>
            </GlassButtonGroup>
          </div>,
          undoHost
        )}

        {/* 右下角 scale=1 满血 WebGL2 Liquid Glass 缩放比例控制组 */}
        <div
            onPointerDown={(e) => e.stopPropagation()}
            onMouseEnter={() => setZoomControlsExpanded(true)}
            onMouseLeave={() => setZoomControlsExpanded(false)}
            className={`pointer-events-auto fixed right-5 bottom-5 z-30 max-[850px]:top-1/2 max-[850px]:bottom-auto ${chromeVisible ? '' : 'hidden'}`}
          >
            <GlassButtonGroup
              size="sm"
              material="tinted"
              tempo="quick"
              aria-label="画布视口缩放与归位"
              className="border border-rail bg-[var(--surface-card)]"
            >
              {zoomControlsExpanded && (
                <>
                  <GlassButtonGroupItem
                    onClick={() => (nodes.length > 0 ? fitAllNodes() : resetViewport())}
                    title="居中归位（适配全部节点）"
                    aria-label="居中归位"
                    className="w-7! px-0!"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem
                    onClick={toggleBirdEye}
                    title={isSemanticLod ? '回到 100% 工作视角' : '切换 25% 鸟瞰全景'}
                    aria-label="全景鸟瞰"
                    className="w-7! px-0!"
                  >
                    <Maximize2 className="h-3.5 w-3.5" />
                  </GlassButtonGroupItem>
                  <GlassButtonGroupSeparator />
                  <GlassButtonGroupItem
                    onClick={zoomOut}
                    title="缩小画布"
                    aria-label="缩小画布"
                    className="w-7! px-0!"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem
                    onClick={zoomIn}
                    title="放大画布"
                    aria-label="放大画布"
                    className="w-7! px-0!"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </GlassButtonGroupItem>
                  <GlassButtonGroupSeparator />
                </>
              )}

              <GlassButtonGroupItem
                onClick={() => {
                  const { x, y, zoom } = viewportRef.current;
                  if (zoom !== 1 || Math.abs(x) > 4 || Math.abs(y) > 4) {
                    resetViewport();
                  } else {
                    setZoomControlsExpanded((v) => !v);
                  }
                }}
                title="当前缩放比例（点击归位至 100%）"
                className="tabular-nums px-2.5! text-[12.5px]!"
              >
                <span ref={zoomLabelRef}>100%</span>
              </GlassButtonGroupItem>
            </GlassButtonGroup>
        </div>

        {/* 画布右键精密轨道菜单（支持在此新建子画布与框选收纳进子画布） */}
        {chromeVisible && contextMenu && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              left: `${Math.min(contextMenu.clientX, window.innerWidth - 236)}px`,
              top: `${Math.min(contextMenu.clientY, window.innerHeight - 310)}px`,
              zIndex: 85,
            }}
            className="pop-surface w-[224px]"
          >
            <RailPanel
              rivets
              elevated
              padded={false}
              className="overflow-hidden rounded-[20px] text-[12.5px]"
              bodyClassName="p-1.5"
            >
              <button
                type="button"
                onClick={() => {
                  const { worldX, worldY } = contextMenu;
                  setContextMenu(null);
                  spawnSessionNode({ x: worldX - 186, y: worldY - 27, displayMode: 'pill' });
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <MessageSquare className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                <span>在此新建主脑会话</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const { worldX, worldY } = contextMenu;
                  setContextMenu(null);
                  spawnStickyAt(worldX, worldY);
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <StickyNote className="h-3.5 w-3.5" />
                <span>放一张便签</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const { worldX, worldY } = contextMenu;
                  setContextMenu(null);
                  const now = new Date().toISOString();
                  const ph: PlaceholderNode = {
                    id: createCanvasNodeId('grow'),
                    kind: 'placeholder',
                    title: '待生长区域',
                    prompt: '',
                    accent: 'blue',
                    x: Math.round(worldX - 160),
                    y: Math.round(worldY - 100),
                    w: 320,
                    h: 200,
                    zIndex: nextZIndex(false),
                    createdAt: now,
                    updatedAt: now,
                  };
                  addNodeInternal(ph, true);
                  setAutoFocusNodeId(ph.id);
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <SquareDashed className="h-3.5 w-3.5" />
                <span>放置待生长区域</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const { worldX, worldY } = contextMenu;
                  setContextMenu(null);
                  void spawnPortalNode({ x: worldX - 170, y: worldY - 116 });
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                <span>新建子画布传送门</span>
              </button>

              {selectedNonIslandCount >= 2 && (
                <>
                  <RailDivider className="my-1" />
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      handleTidyAlignSelected();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <AlignHorizontalJustifyStart className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                    <span>理顺对齐所选</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      handleGroupIntoIsland();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <FolderKanban className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                    <span>打包成岛屿分区</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      void packSelectionIntoSubCanvas();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left font-semibold text-[var(--accent-blue)] hover:bg-[var(--accent-blue-soft)]"
                  >
                    <FolderInput className="h-3.5 w-3.5 shrink-0" />
                    <span>收纳进子画布 ({selectedNonIslandCount})</span>
                  </button>
                </>
              )}

              <RailDivider className="my-1" />
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  toggleBirdEye();
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Maximize2 className="h-3.5 w-3.5" />
                <span>{isSemanticLod ? '回到 100% 视角' : '25% 全景鸟瞰'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  resetViewport();
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ZoomIn className="h-3.5 w-3.5" />
                <span>视图归零</span>
              </button>

              {selectedIds.size > 0 && (
                <>
                  <RailDivider className="my-1" />
                  <button
                    type="button"
                    data-testid="canvas-context-delete-selected"
                    onClick={() => {
                      const ids = Array.from(selectedIds);
                      setContextMenu(null);
                      removeNodesInternal(ids, true);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left font-medium text-[var(--status-danger)] hover:bg-[rgba(255,59,48,0.1)]"
                  >
                    <Trash2 className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {selectedIds.size > 1
                        ? `删除所选卡片 (${selectedIds.size})`
                        : '删除所选卡片 (Del)'}
                    </span>
                  </button>
                </>
              )}
            </RailPanel>
          </div>
        )}

        {/* 主壳可叠加的无阻挡悬浮微控插槽 */}
        {children}
      </div>
    );
  }
);
