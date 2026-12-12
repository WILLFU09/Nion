import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  FolderGit2,
  Link2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Paperclip,
  RotateCcw,
  Sparkles,
  Square,
  Wand2,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  CanvasGlassSurface,
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassInput,
  GlassSwitch,
  GlassTabs,
  RailFrame,
  RailPanel,
  useCanvasGlassScale,
} from '@/lib/glass';
import {
  createSession,
  extractClipboardFiles,
  getSessionMessages,
  normalizeMetrics,
  normalizeTimeline,
  parseBrainId,
  renameSession,
  revertSession,
  rollbackSnapshot,
  sendChat,
  serializeAttachments,
  socket,
  steerChat,
  stopChat,
  uploadBlob,
} from '../lib/api';
import { extractPureModelLabel, ModelVendorGlyph } from '../lib/modelDisplay';
import type {
  AgentProgressItem,
  AppConfig,
  Attachment,
  BuildPhase,
  ChatMessage,
  CodegApprovalTicket,
  EffortLevel,
  GrowTargetInput,
  LightboxImageItem,
  PointTarget,
  RecallHit,
  TimelineSegment,
  UnifiedModelPick,
  UnifiedModelsResponse,
  UsageReport,
  WiredContextPayload,
  WsMessage,
} from '../lib/types';
import { usePresence } from '../lib/usePresence';
import { MessageStream, formatFriendlyToolLabel } from '../components/MessageStream';
import { UnifiedModelPicker } from '../components/ModelPickerPopover';
import type {
  CanvasNode,
  PlaceholderGrowPhase,
  SessionCanvasNode,
  SessionDisplayMode,
} from './types';
import { buildDelegatePromptFromWires, summarizeWiredContext } from './wireRouter';

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_IGNORED_TURNS = 48;

const EFFORT_LABELS_ZH: Record<EffortLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
};

const SESSION_MODE_TABS = [
  { value: 'card' as const, label: '对话' },
  { value: 'compact_dev' as const, label: '研发' },
  { value: 'pill' as const, label: '迷你' },
] as const;

function isTextLikeFile(file: File): boolean {
  return (
    file.type.startsWith('text/') ||
    /json|xml|javascript|typescript|yaml|markdown|csv|svg/i.test(file.type) ||
    /\.(txt|md|markdown|json|ts|tsx|js|jsx|css|html|xml|yaml|yml|csv|py|rs|toml|ini|log|sql|sh|ps1)$/i.test(
      file.name
    )
  );
}

async function fileToLocalAttachment(file: File): Promise<Attachment> {
  const id = `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const rawPath = (file as File & { path?: string }).path;
  if (file.type.startsWith('image/')) {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error(`图片「${file.name}」超过 12MB，请压缩后再放入`);
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(`读取图片「${file.name}」失败`));
      reader.readAsDataURL(file);
    });
    return {
      id,
      kind: 'image',
      name: file.name || '粘贴的图片.png',
      path: rawPath,
      dataUrl,
      mimeType: file.type,
      size: file.size,
      uploading: true,
      progress: 35,
    };
  }
  let textContent: string | undefined;
  if (isTextLikeFile(file) && file.size <= MAX_TEXT_BYTES) {
    try {
      textContent = await file.text();
    } catch {
      /* retain metadata only */
    }
  }
  return {
    id,
    kind: 'file',
    name: file.name || '未命名文件',
    path: rawPath,
    mimeType: file.type || undefined,
    textContent,
    size: file.size,
  };
}

function finalizeOpenThoughtInTimeline(
  timeline: TimelineSegment[],
  now: number
): TimelineSegment[] {
  if (timeline.length === 0) return timeline;
  const last = timeline[timeline.length - 1];
  if (last.kind === 'thought' && last.durationMs === undefined && last.startedAt) {
    return [
      ...timeline.slice(0, -1),
      { ...last, durationMs: Math.max(100, now - last.startedAt) },
    ];
  }
  return timeline;
}

function deriveShortTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '新会话';
  return clean.length > 16 ? `${clean.slice(0, 16)}…` : clean;
}

interface LiveActivityStep {
  id: string;
  label: string;
  fileName?: string;
  lineDiff?: string;
  status: 'running' | 'done' | 'error';
  durationText?: string;
  startedAt?: number;
}

function formatStepDuration(ms?: number): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function basenameOfPath(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || raw;
}

export interface SessionNodeProps {
  node: SessionCanvasNode;
  selected: boolean;
  zoom: number;
  wiredContext: WiredContextPayload;
  upstreamNodes: CanvasNode[];
  buildPhase?: BuildPhase;
  buildDurationMs?: number | null;
  healAttempt?: number;
  activeModelLabel?: string;
  unifiedModels?: UnifiedModelsResponse | null;
  onUnifiedModelsRefresh?: (next: UnifiedModelsResponse) => void;
  config?: AppConfig | null;
  usage?: UsageReport | null;
  onConfigUpdated?: (next: AppConfig) => void;
  onOpenProviderSettings?: () => void;
  pendingApprovals?: CodegApprovalTicket[];
  autoFocus?: boolean;
  pendingPrompt?: {
    id: string;
    text: string;
    attachments?: Attachment[];
    pointTarget?: PointTarget | null;
    growTarget?: GrowTargetInput | null;
    autoCollapseOnDone?: boolean;
  } | null;
  onConsumePendingPrompt?: () => void;
  onSyncLinkedGrowNode?: (
    targetNodeId: string,
    update: {
      phase: PlaceholderGrowPhase;
      statusText?: string;
      createdModule?: boolean;
    }
  ) => void;
  onUpdateNode: (patch: Partial<SessionCanvasNode>) => void;
  onRemoveNode: () => void;
  onFocusNode: () => void;
  onStartDrag: (e: React.PointerEvent<HTMLElement>) => void;
  onStartResize?: (e: React.PointerEvent<HTMLElement>) => void;
  onOpenLightbox?: (images: LightboxImageItem[], startIndex: number) => void;
  onToast?: (message: string) => void;
}

/**
 * 自由多开一等会话节点（Session-as-a-Canvas-Node）：
 * - 支持 pill（新建默认迷你玻璃条）/ card（悬浮对话卡）/ compact_dev（紧凑研发条）/ collapsed（微光胶囊）4 态自由变形；
 * - 每个实例严格按 sessionId 隔离流式事件与精准停止，支持任意多会话在白布并发工作。
 */
export function SessionNode({
  node,
  selected,
  zoom,
  wiredContext,
  upstreamNodes,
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
  autoFocus = false,
  pendingPrompt,
  onConsumePendingPrompt,
  onSyncLinkedGrowNode,
  onUpdateNode,
  onRemoveNode,
  onFocusNode,
  onStartDrag,
  onStartResize,
  onOpenLightbox,
  onToast,
}: SessionNodeProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [pointTarget, setPointTarget] = useState<PointTarget | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingLabel, setStreamingLabel] = useState<string | undefined>(undefined);
  const [revertingMessageId, setRevertingMessageId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [editingDir, setEditingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState(node.projectPath || '');
  const [wirePopoverOpen, setWirePopoverOpen] = useState(false);
  const [pillFocused, setPillFocused] = useState(false);
  const [liveSteps, setLiveSteps] = useState<LiveActivityStep[]>([]);
  const [processOpen, setProcessOpen] = useState(true);
  const [autoCollapseSec, setAutoCollapseSec] = useState<number | null>(null);
  const [autoCollapsePaused, setAutoCollapsePaused] = useState(false);
  const [rollingBackSnap, setRollingBackSnap] = useState(false);
  const [brainSwitchNotice, setBrainSwitchNotice] = useState<{
    id: number;
    text: string;
  } | null>(null);
  const lastBrainNoticeTextRef = useRef('');
  if (brainSwitchNotice?.text) {
    lastBrainNoticeTextRef.current = brainSwitchNotice.text;
  }
  const brainNoticeTimerRef = useRef<number | null>(null);
  const brainNoticePresence = usePresence(Boolean(brainSwitchNotice), 160);

  const sessionIdRef = useRef<string>(node.sessionId);
  sessionIdRef.current = node.sessionId;
  const nodeRef = useRef<SessionCanvasNode>(node);
  nodeRef.current = node;
  const onUpdateNodeRef = useRef(onUpdateNode);
  onUpdateNodeRef.current = onUpdateNode;
  const onSyncLinkedGrowNodeRef = useRef(onSyncLinkedGrowNode);
  onSyncLinkedGrowNodeRef.current = onSyncLinkedGrowNode;
  const wiredContextRef = useRef(wiredContext);
  wiredContextRef.current = wiredContext;
  const liveStepsRef = useRef<LiveActivityStep[]>(liveSteps);
  liveStepsRef.current = liveSteps;
  const hadCodeWriteRef = useRef(false);
  const thoughtStartTsRef = useRef<number | null>(null);
  const isCardHoveredRef = useRef(false);
  const composerFocusedRef = useRef(false);
  const autoCollapseCancelledRef = useRef(false);

  const activeTurnIdRef = useRef<string | null>(null);
  const ignoredTurnIdsRef = useRef<Set<string>>(new Set());
  const steerInFlightTurnRef = useRef<string | null>(null);
  const pendingDeltaRef = useRef('');
  const pendingThoughtRef = useRef('');
  const rafFlushIdRef = useRef<number | null>(null);
  const activeAgentStatusRef = useRef<Map<string, AgentProgressItem['status']>>(new Map());
  const consumedPromptIdRef = useRef<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pillHostRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const collapsedDownPosRef = useRef<{ x: number; y: number } | null>(null);

  const canvasScale = useCanvasGlassScale();
  const effectiveZoom = typeof zoom === 'number' ? zoom : canvasScale.zoom;
  const glassForceOff = canvasScale.glassOff ? true : undefined;

  // 自动继承上游 Codeg 节点的外部项目目录（当本会话尚未手工填过时）
  const inheritedProjectPath = useMemo(() => {
    if (node.projectPath?.trim()) return node.projectPath.trim();
    for (const up of upstreamNodes) {
      if (
        (up.kind === 'codeg_terminal' || up.kind === 'codeg_acp' || up.kind === 'codeg_diff') &&
        up.workingDir?.trim()
      ) {
        return up.workingDir.trim();
      }
      if (up.kind === 'session' && up.projectPath?.trim()) {
        return up.projectPath.trim();
      }
    }
    return '';
  }, [node.projectPath, upstreamNodes]);

  const sessionPendingApprovals = useMemo(() => {
    if (!pendingApprovals?.length) return [];
    const sid = node.sessionId;
    return pendingApprovals.filter(
      (t) =>
        t.status === 'pending' &&
        (t.sessionId === sid ||
          (inheritedProjectPath &&
            t.projectRoot &&
            t.projectRoot.toLowerCase() === inheritedProjectPath.toLowerCase()))
    );
  }, [pendingApprovals, node.sessionId, inheritedProjectPath]);

  const wiredSummary = useMemo(() => summarizeWiredContext(wiredContext), [wiredContext]);

  const sessionBrainDisplay = useMemo(() => {
    const providers = unifiedModels?.providers ?? [];
    const models = unifiedModels?.models ?? [];

    if (node.providerId || node.modelId) {
      const liveProvider = node.providerId
        ? providers.find((p) => p.id === node.providerId)
        : undefined;
      const liveModel = models.find(
        (m) =>
          (!node.providerId || m.providerId === node.providerId) &&
          Boolean(node.modelId) &&
          (m.modelId === node.modelId || m.familyId === node.modelId)
      );
      const providerName =
        liveProvider?.name || node.providerName || liveModel?.providerName || '';
      const modelLabel =
        liveModel?.baseLabel || liveModel?.label || node.modelLabel || node.modelId || '';
      const full =
        providerName && modelLabel && !modelLabel.includes(providerName)
          ? `${providerName} · ${modelLabel}`
          : modelLabel || providerName || activeModelLabel || '默认模型';
      const compactLabel = modelLabel || providerName || activeModelLabel || '默认模型';
      return { full, compact: compactLabel, isCustom: true };
    }

    const activePid = unifiedModels?.activeProviderId || '';
    const activeMid = unifiedModels?.activeModelId || '';
    const globalMatch = models.find(
      (m) =>
        (!activePid || m.providerId === activePid) &&
        (!activeMid || m.modelId === activeMid || m.familyId === activeMid)
    );
    const globalProvider = activePid ? providers.find((p) => p.id === activePid) : undefined;
    const providerName = globalMatch?.providerName || globalProvider?.name || '';
    const modelLabel =
      globalMatch?.baseLabel ||
      globalMatch?.label ||
      activeMid ||
      activeModelLabel ||
      '默认模型';
    const full =
      providerName && modelLabel && !modelLabel.includes(providerName)
        ? `${providerName} · ${modelLabel}`
        : modelLabel;
    return { full, compact: modelLabel, isCustom: false };
  }, [
    unifiedModels,
    node.providerId,
    node.providerName,
    node.modelId,
    node.modelLabel,
    activeModelLabel,
  ]);

  const flashBrainNotice = useCallback(
    (text: string) => {
      if (brainNoticeTimerRef.current !== null) {
        window.clearTimeout(brainNoticeTimerRef.current);
        brainNoticeTimerRef.current = null;
      }
      setBrainSwitchNotice({ id: Date.now(), text });
      brainNoticeTimerRef.current = window.setTimeout(() => {
        brainNoticeTimerRef.current = null;
        setBrainSwitchNotice(null);
      }, 4400);
      if (nodeRef.current.displayMode === 'pill' || nodeRef.current.displayMode === 'collapsed') {
        onToast?.(text);
      }
    },
    [onToast]
  );

  const handleSelectSessionBrain = useCallback(
    (pick: UnifiedModelPick) => {
      const cur = nodeRef.current;
      const sameTarget =
        cur.providerId === pick.providerId &&
        (cur.modelId === pick.modelId || cur.modelLabel === pick.label);
      onUpdateNode({
        providerId: pick.providerId,
        providerName: pick.providerName,
        modelId: pick.modelId,
        modelLabel: pick.label,
        ...(pick.effort ? { effort: pick.effort } : {}),
      });
      if (sameTarget && pick.effort && cur.effort !== pick.effort) {
        flashBrainNotice(
          `已调整 ${pick.providerName} · ${pick.label} 推理档位为「${EFFORT_LABELS_ZH[pick.effort]}」`
        );
      } else {
        flashBrainNotice(
          `已切换为 ${pick.providerName} · ${pick.label}，上下文与记忆无缝接续`
        );
      }
    },
    [flashBrainNotice, onUpdateNode]
  );

  const handleResetSessionBrain = useCallback(() => {
    onUpdateNode({
      providerId: undefined,
      providerName: undefined,
      modelId: undefined,
      modelLabel: undefined,
      effort: undefined,
    });
    flashBrainNotice('已恢复跟随全局默认模型，上下文与记忆无缝接续');
  }, [flashBrainNotice, onUpdateNode]);

  useEffect(() => {
    setTitleDraft(node.title);
  }, [node.title]);

  useEffect(() => {
    setDirDraft(node.projectPath || '');
  }, [node.projectPath]);

  // 双击画布长出的新迷你玻璃条自动聚焦
  useEffect(() => {
    if (!autoFocus) return;
    const timer = window.setTimeout(() => {
      if (nodeRef.current.displayMode === 'pill') {
        pillHostRef.current?.querySelector('input')?.focus();
      } else if (nodeRef.current.displayMode !== 'collapsed') {
        textareaRef.current?.focus();
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [autoFocus]);

  // 文本域自动随内容增高（无生硬滚动条）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    const scrollH = el.scrollHeight;
    const clampedH = Math.min(132, Math.max(28, scrollH));
    el.style.height = `${clampedH}px`;
    el.style.overflowY = scrollH > 132 ? 'auto' : 'hidden';
  }, [input, node.displayMode]);

  // 加载既有真实会话历史消息
  useEffect(() => {
    const sid = node.sessionId?.trim();
    if (!sid || sid.startsWith('draft_')) {
      setHistoryLoaded(true);
      return;
    }
    let cancelled = false;
    getSessionMessages(sid)
      .then((list) => {
        if (cancelled) return;
        setMessages((prev) => {
          // 保留尚未落库的乐观用户消息、流式临时消息与错误提示，避免新会话建库瞬间被空数组清空
          if (list.length === 0 && prev.length > 0) return prev;
          const streamingTail = prev.filter((m) => m.streaming);
          if (streamingTail.length > 0 && list.length === 0) return prev;
          return list;
        });
        if (list.length > 0) {
          const lastText = list[list.length - 1]?.content?.trim() || '';
          onUpdateNodeRef.current({
            messageCount: list.length,
            ...(lastText ? { lastPreview: lastText.slice(0, 140) } : {}),
          });
        }
      })
      .catch(() => {
        /* 首次离线或新会话静默忽略 */
      })
      .finally(() => {
        if (!cancelled) setHistoryLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [node.sessionId]);

  const ignoreTurnId = useCallback((turnId: string | null) => {
    if (!turnId) return;
    const set = ignoredTurnIdsRef.current;
    set.add(turnId);
    if (set.size > MAX_IGNORED_TURNS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }, []);

  const ensureAssistantSlot = useCallback(
    (prev: ChatMessage[], updater: (msg: ChatMessage) => ChatMessage): ChatMessage[] => {
      const last = prev[prev.length - 1];
      if (last && last.role === 'assistant' && last.streaming) {
        return [...prev.slice(0, -1), updater(last)];
      }
      const created: ChatMessage = {
        id: `asst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        role: 'assistant',
        content: '',
        createdAt: new Date().toISOString(),
        streaming: true,
        timeline: [],
      };
      return [...prev, updater(created)];
    },
    []
  );

  const flushStreamBuffers = useCallback(() => {
    if (rafFlushIdRef.current !== null) {
      window.cancelAnimationFrame(rafFlushIdRef.current);
      rafFlushIdRef.current = null;
    }
    const delta = pendingDeltaRef.current;
    const thought = pendingThoughtRef.current;
    if (!delta && !thought) return;
    pendingDeltaRef.current = '';
    pendingThoughtRef.current = '';
    const now = Date.now();

    setMessages((prev) =>
      ensureAssistantSlot(prev, (m) => {
        let nextThoughts = m.thoughts;
        let nextThoughtStart = m.thoughtStartedAt;
        let nextThoughtDur = m.thoughtDurationSec;
        let tl: TimelineSegment[] = [...(m.timeline ?? [])];

        if (thought) {
          nextThoughts = (nextThoughts || '') + thought;
          if (!nextThoughtStart) nextThoughtStart = now;
          const tail = tl[tl.length - 1];
          if (tail && tail.kind === 'thought') {
            tl[tl.length - 1] = { ...tail, text: tail.text + thought };
          } else {
            tl.push({
              kind: 'thought',
              id: `tl_th_${now.toString(36)}_${tl.length}`,
              text: thought,
              startedAt: now,
            });
          }
        }

        let nextContent = m.content;
        if (delta) {
          nextContent += delta;
          if (nextThoughtStart && nextThoughtDur === undefined) {
            nextThoughtDur = Math.max(1, Math.round((now - nextThoughtStart) / 1000));
          }
          tl = finalizeOpenThoughtInTimeline(tl, now);
          const tail = tl[tl.length - 1];
          if (tail && tail.kind === 'text') {
            tl[tl.length - 1] = { ...tail, text: tail.text + delta };
          } else {
            tl.push({
              kind: 'text',
              id: `tl_txt_${now.toString(36)}_${tl.length}`,
              text: delta,
            });
          }
        }

        return {
          ...m,
          content: nextContent,
          thoughts: nextThoughts,
          thoughtStartedAt: nextThoughtStart,
          thoughtDurationSec: nextThoughtDur,
          timeline: tl,
        };
      })
    );
  }, [ensureAssistantSlot]);

  const scheduleStreamFlush = useCallback(() => {
    if (rafFlushIdRef.current !== null) return;
    rafFlushIdRef.current = window.requestAnimationFrame(() => {
      rafFlushIdRef.current = null;
      flushStreamBuffers();
    });
  }, [flushStreamBuffers]);

  useEffect(() => {
    return () => {
      if (rafFlushIdRef.current !== null) {
        window.cancelAnimationFrame(rafFlushIdRef.current);
      }
      if (brainNoticeTimerRef.current !== null) {
        window.clearTimeout(brainNoticeTimerRef.current);
      }
    };
  }, []);

  // 严格按本节点 sessionId 过滤多会话并发流事件，绝不跨会话串流
  useEffect(() => {
    return socket.subscribe((ev: WsMessage) => {
      const currentSid = sessionIdRef.current?.trim();
      const evSid = typeof ev.sessionId === 'string' ? ev.sessionId.trim() : '';
      if (!currentSid || !evSid || evSid !== currentSid) return;

      const evTurnId = typeof ev.turnId === 'string' ? ev.turnId : undefined;
      if (evTurnId && ignoredTurnIdsRef.current.has(evTurnId)) return;

      if (
        evTurnId &&
        (ev.type === 'chat:recall' ||
          ev.type === 'chat:thought' ||
          ev.type === 'chat:tool' ||
          ev.type === 'chat:delta' ||
          ev.type === 'agent:progress')
      ) {
        activeTurnIdRef.current = evTurnId;
      }

      switch (ev.type) {
        case 'chat:user_saved': {
          const savedId = typeof ev.messageId === 'string' ? ev.messageId : '';
          if (!savedId) return;
          const snapId =
            typeof ev.snapshotId === 'string' && ev.snapshotId ? ev.snapshotId : undefined;
          const snapMs =
            typeof ev.snapshotDurationMs === 'number' && Number.isFinite(ev.snapshotDurationMs)
              ? Math.max(1, Math.round(ev.snapshotDurationMs))
              : undefined;
          const createdAt = typeof ev.createdAt === 'string' ? ev.createdAt : undefined;
          if (snapId) {
            onUpdateNodeRef.current({ lastSnapshotId: snapId });
            setLiveSteps((prev) => {
              const snapStep: LiveActivityStep = {
                id: 'snapshot',
                label: '自动安全快照（可随时回退）',
                status: 'done',
                durationText: snapMs ? `${snapMs}ms` : '就绪',
              };
              const idx = prev.findIndex((s) => s.id === 'snapshot');
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = snapStep;
                return next;
              }
              return [snapStep, ...prev];
            });
          }
          setMessages((prev) => {
            const next = [...prev];
            for (let i = next.length - 1; i >= 0; i -= 1) {
              if (next[i].role === 'user' && next[i].id.startsWith('tmp_user_')) {
                next[i] = {
                  ...next[i],
                  id: savedId,
                  ...(snapId ? { snapshotId: snapId } : {}),
                  ...(createdAt ? { createdAt } : {}),
                };
                return next;
              }
            }
            return prev;
          });
          break;
        }
        case 'chat:recall': {
          const rawList =
            (ev.hits as unknown[]) ?? (ev.items as unknown[]) ?? (ev.results as unknown[]) ?? [];
          const recalls: RecallHit[] = Array.isArray(rawList)
            ? rawList
                .map((r) => {
                  const rec = r as Record<string, unknown>;
                  return {
                    id: rec.id as string | number | undefined,
                    snippet: String(rec.snippet ?? rec.content ?? rec.text ?? ''),
                    score: typeof rec.score === 'number' ? rec.score : undefined,
                    role: typeof rec.role === 'string' ? rec.role : undefined,
                    createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : undefined,
                  };
                })
                .filter((r) => r.snippet.trim().length > 0)
            : [];
          if (recalls.length > 0) {
            setMessages((prev) => ensureAssistantSlot(prev, (m) => ({ ...m, recalls })));
          }
          break;
        }
        case 'agent:progress': {
          const agentId = String(ev.agentId ?? '');
          if (!agentId) return;
          const status: AgentProgressItem['status'] =
            ev.status === 'done' || ev.status === 'error' ? ev.status : 'running';
          const item: AgentProgressItem = {
            agentId,
            name: String(ev.name ?? '专家'),
            role: typeof ev.role === 'string' ? ev.role : undefined,
            brain: parseBrainId(ev.brain),
            model: String(ev.model ?? ''),
            status,
            output: typeof ev.output === 'string' ? ev.output : undefined,
            error: typeof ev.error === 'string' ? ev.error : undefined,
            elapsedMs: typeof ev.elapsedMs === 'number' ? ev.elapsedMs : undefined,
          };
          activeAgentStatusRef.current.set(agentId, status);
          const anyRunning = Array.from(activeAgentStatusRef.current.values()).some(
            (s) => s === 'running'
          );
          setIsStreaming(true);
          setStreamingLabel(anyRunning ? '多 Agent 会诊中' : '主脑整合中');
          onUpdateNodeRef.current({ isRunning: true, status: 'running', statusLabel: '会诊中' });
          setMessages((prev) =>
            ensureAssistantSlot(prev, (m) => {
              const list = [...(m.agentReports ?? [])];
              const idx = list.findIndex((r) => r.agentId === agentId);
              if (idx >= 0) {
                list[idx] = { ...list[idx], ...item, output: item.output ?? list[idx].output };
              } else {
                list.push(item);
              }
              return { ...m, agentReports: list };
            })
          );
          break;
        }
        case 'chat:thought': {
          const chunk = String(ev.text ?? ev.delta ?? '');
          if (!chunk) return;
          setIsStreaming(true);
          setStreamingLabel('思考中');
          if (thoughtStartTsRef.current === null) {
            thoughtStartTsRef.current = Date.now();
            const linkedId = nodeRef.current.linkedGrowNodeId;
            if (linkedId) {
              onSyncLinkedGrowNodeRef.current?.(linkedId, {
                phase: 'thinking',
                statusText: '正在理解需求与规划结构…',
              });
            }
          }
          setLiveSteps((prev) => {
            const idx = prev.findIndex((s) => s.id === 'thinking');
            const elapsed = thoughtStartTsRef.current
              ? formatStepDuration(Date.now() - thoughtStartTsRef.current)
              : undefined;
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = { ...next[idx], status: 'running', durationText: elapsed };
              return next;
            }
            return [
              ...prev,
              {
                id: 'thinking',
                label: '理解意图 · 思考与方案规划',
                status: 'running',
                startedAt: thoughtStartTsRef.current ?? Date.now(),
              },
            ];
          });
          pendingThoughtRef.current += chunk;
          scheduleStreamFlush();
          break;
        }
        case 'grow:status': {
          const phase = String(ev.phase ?? '');
          const linkedId = nodeRef.current.linkedGrowNodeId;
          if (phase === 'building' || phase === 'healing') {
            const lbl = phase === 'healing' ? '自检修复编译问题' : '影子编译与自检';
            setStreamingLabel(phase === 'healing' ? '自动修复中' : '编译自检中');
            setLiveSteps((prev) => {
              const idx = prev.findIndex((s) => s.id === 'build');
              const step: LiveActivityStep = {
                id: 'build',
                label: lbl,
                status: 'running',
                startedAt: Date.now(),
              };
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = step;
                return next;
              }
              return [...prev, step];
            });
            if (linkedId) {
              onSyncLinkedGrowNodeRef.current?.(linkedId, {
                phase: 'building',
                statusText: phase === 'healing' ? '发现编译异常，正在自愈…' : '正在影子编译与校验…',
              });
            }
          } else if (phase === 'done') {
            setLiveSteps((prev) => {
              const idx = prev.findIndex((s) => s.id === 'build');
              if (idx < 0) return prev;
              const next = [...prev];
              const started = next[idx].startedAt;
              next[idx] = {
                ...next[idx],
                label: '影子编译与自检通过 · 已热加载',
                status: 'done',
                durationText: started ? formatStepDuration(Date.now() - started) : undefined,
              };
              return next;
            });
          } else if (phase === 'quarantined' || phase === 'error') {
            setLiveSteps((prev) => {
              const idx = prev.findIndex((s) => s.id === 'build');
              const step: LiveActivityStep = {
                id: 'build',
                label: phase === 'quarantined' ? '异常模块已隔离保护' : '构建未通过',
                status: 'error',
              };
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = step;
                return next;
              }
              return [...prev, step];
            });
          }
          break;
        }
        case 'chat:tool': {
          flushStreamBuffers();
          const phase = String(ev.phase ?? ev.status ?? 'start');
          const name = String(ev.name ?? '工具');
          const summary = typeof ev.summary === 'string' ? ev.summary : undefined;
          const targetFile = typeof ev.targetFile === 'string' ? ev.targetFile : undefined;
          const addedLines = typeof ev.addedLines === 'number' ? ev.addedLines : undefined;
          const removedLines = typeof ev.removedLines === 'number' ? ev.removedLines : undefined;
          const durationMs = typeof ev.durationMs === 'number' ? ev.durationMs : undefined;
          const ok = ev.ok !== false;
          const now = Date.now();

          if (phase === 'start') {
            const toolId =
              typeof ev.id === 'string' && ev.id
                ? ev.id
                : `tool_${now.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
            const nextTool = {
              id: toolId,
              name,
              status: 'running' as const,
              summary,
              targetFile,
              input: ev.input,
              startedAt: now,
            };
            const friendly = formatFriendlyToolLabel(nextTool).replace(/…$/, '');
            setStreamingLabel(friendly);
            onUpdateNodeRef.current({ isRunning: true, status: 'running', statusLabel: friendly });
            if (/(write|edit|create|patch|delete|rename|module)/i.test(name)) {
              hadCodeWriteRef.current = true;
            }
            const fileName = basenameOfPath(targetFile);
            const linkedId = nodeRef.current.linkedGrowNodeId;
            if (linkedId) {
              onSyncLinkedGrowNodeRef.current?.(linkedId, {
                phase: 'coding',
                statusText: fileName ? `${friendly} · ${fileName}…` : `${friendly}…`,
              });
            }
            setLiveSteps((prev) => {
              const finalized = prev.map((s) =>
                s.id === 'thinking' && s.status === 'running'
                  ? {
                      ...s,
                      status: 'done' as const,
                      durationText: thoughtStartTsRef.current
                        ? formatStepDuration(now - thoughtStartTsRef.current)
                        : s.durationText,
                    }
                  : s
              );
              return [
                ...finalized,
                {
                  id: toolId,
                  label: friendly,
                  ...(fileName ? { fileName } : {}),
                  status: 'running',
                  startedAt: now,
                },
              ];
            });
            setMessages((prev) =>
              ensureAssistantSlot(prev, (m) => {
                const tl = finalizeOpenThoughtInTimeline([...(m.timeline ?? [])], now);
                tl.push({
                  kind: 'tool',
                  id: toolId,
                  name,
                  status: 'running',
                  phase: 'start',
                  summary,
                  targetFile,
                  input: ev.input,
                  startedAt: now,
                });
                return {
                  ...m,
                  tools: [...(m.tools ?? []), nextTool],
                  timeline: tl,
                };
              })
            );
          } else {
            setStreamingLabel('思考中');
            const evToolId = typeof ev.id === 'string' && ev.id ? ev.id : null;
            const endFileName = basenameOfPath(targetFile);
            const lineDiffStr =
              typeof addedLines === 'number' || typeof removedLines === 'number'
                ? [
                    typeof addedLines === 'number' && addedLines > 0 ? `+${addedLines}` : '',
                    typeof removedLines === 'number' && removedLines > 0 ? `-${removedLines}` : '',
                  ]
                    .filter(Boolean)
                    .join(' / ')
                : undefined;
            setLiveSteps((prev) => {
              let idx = evToolId ? prev.findIndex((s) => s.id === evToolId) : -1;
              if (idx < 0) {
                for (let i = prev.length - 1; i >= 0; i -= 1) {
                  if (prev[i].status === 'running' && prev[i].id !== 'thinking' && prev[i].id !== 'build') {
                    idx = i;
                    break;
                  }
                }
              }
              if (idx < 0) return prev;
              const next = [...prev];
              const cur = next[idx];
              next[idx] = {
                ...cur,
                status: ok ? 'done' : 'error',
                ...(endFileName ? { fileName: endFileName } : {}),
                ...(lineDiffStr ? { lineDiff: lineDiffStr } : {}),
                durationText: formatStepDuration(
                  durationMs ?? (cur.startedAt ? now - cur.startedAt : undefined)
                ),
              };
              return next;
            });
            setMessages((prev) =>
              ensureAssistantSlot(prev, (m) => {
                const tools = [...(m.tools ?? [])];
                let toolIdx = evToolId ? tools.findIndex((t) => t.id === evToolId) : -1;
                if (toolIdx < 0) {
                  for (let i = tools.length - 1; i >= 0; i -= 1) {
                    if (tools[i].name === name && tools[i].status === 'running') {
                      toolIdx = i;
                      break;
                    }
                  }
                }
                if (toolIdx >= 0) {
                  tools[toolIdx] = {
                    ...tools[toolIdx],
                    status: ok ? 'done' : 'error',
                    summary: summary ?? tools[toolIdx].summary,
                    targetFile: targetFile ?? tools[toolIdx].targetFile,
                    addedLines: addedLines ?? tools[toolIdx].addedLines,
                    removedLines: removedLines ?? tools[toolIdx].removedLines,
                    endedAt: now,
                    durationMs:
                      durationMs ??
                      (tools[toolIdx].startedAt ? now - tools[toolIdx].startedAt! : undefined),
                  };
                }

                const tl = [...(m.timeline ?? [])];
                let tlIdx = evToolId
                  ? tl.findIndex((seg) => seg.kind === 'tool' && seg.id === evToolId)
                  : -1;
                if (tlIdx < 0) {
                  for (let i = tl.length - 1; i >= 0; i -= 1) {
                    const seg = tl[i];
                    if (seg.kind === 'tool' && seg.name === name && seg.status === 'running') {
                      tlIdx = i;
                      break;
                    }
                  }
                }
                if (tlIdx >= 0) {
                  const seg = tl[tlIdx] as Extract<TimelineSegment, { kind: 'tool' }>;
                  tl[tlIdx] = {
                    ...seg,
                    status: ok ? 'done' : 'error',
                    phase: 'end',
                    ok,
                    summary: summary ?? seg.summary,
                    targetFile: targetFile ?? seg.targetFile,
                    addedLines: addedLines ?? seg.addedLines,
                    removedLines: removedLines ?? seg.removedLines,
                    durationMs: durationMs ?? (seg.startedAt ? now - seg.startedAt : undefined),
                  };
                }
                return { ...m, tools, timeline: tl };
              })
            );
          }
          break;
        }
        case 'chat:delta': {
          const chunk = String(ev.text ?? ev.delta ?? '');
          if (!chunk) return;
          setIsStreaming(true);
          setStreamingLabel('生成中');
          if (thoughtStartTsRef.current !== null) {
            const thoughtMs = Date.now() - thoughtStartTsRef.current;
            thoughtStartTsRef.current = null;
            setLiveSteps((prev) =>
              prev.map((s) =>
                s.id === 'thinking' && s.status === 'running'
                  ? { ...s, status: 'done', durationText: formatStepDuration(thoughtMs) }
                  : s
              )
            );
          }
          pendingDeltaRef.current += chunk;
          scheduleStreamFlush();
          break;
        }
        case 'chat:done': {
          if (evTurnId && steerInFlightTurnRef.current === evTurnId) return;
          if (evTurnId && activeTurnIdRef.current && evTurnId !== activeTurnIdRef.current) return;
          flushStreamBuffers();
          activeTurnIdRef.current = null;
          activeAgentStatusRef.current.clear();

          const fullText =
            typeof ev.fullText === 'string'
              ? ev.fullText
              : typeof ev.text === 'string'
                ? ev.text
                : '';
          const finalTimeline = normalizeTimeline(ev.timeline);
          const finalMetrics = normalizeMetrics(ev.metrics);
          const now = Date.now();

          setIsStreaming(false);
          setStreamingLabel(undefined);

          const finalizedSteps: LiveActivityStep[] = liveStepsRef.current.map((s) =>
            s.status === 'running'
              ? {
                  ...s,
                  status: 'done',
                  durationText:
                    s.durationText ?? (s.startedAt ? formatStepDuration(now - s.startedAt) : undefined),
                }
              : s
          );
          const effectiveStepCount = Math.max(
            finalizedSteps.length,
            finalTimeline?.filter((seg) => seg.kind === 'tool' || seg.kind === 'thought').length ?? 0
          );
          if (finalizedSteps.length > 0) {
            setLiveSteps(finalizedSteps);
          }

          const linkedId = nodeRef.current.linkedGrowNodeId;
          const wroteCode = hadCodeWriteRef.current;
          if (linkedId) {
            onSyncLinkedGrowNodeRef.current?.(linkedId, {
              phase: 'done',
              createdModule: wroteCode,
            });
          }

          setMessages((prev) => {
            const last = prev[prev.length - 1];
            let nextList = prev;
            if (last && last.role === 'assistant' && last.streaming) {
              const mergedContent = fullText || last.content;
              const mergedTimeline =
                finalTimeline && finalTimeline.length > 0
                  ? finalTimeline
                  : finalizeOpenThoughtInTimeline(last.timeline ?? [], now);
              if (!mergedContent && !mergedTimeline.length && !last.error) {
                nextList = prev.slice(0, -1);
              } else {
                const finalizedThoughtSec =
                  last.thoughtStartedAt && last.thoughtDurationSec === undefined
                    ? Math.max(1, Math.round((now - last.thoughtStartedAt) / 1000))
                    : last.thoughtDurationSec;
                nextList = [
                  ...prev.slice(0, -1),
                  {
                    ...last,
                    id:
                      typeof ev.messageId === 'string' && ev.messageId ? ev.messageId : last.id,
                    content: mergedContent,
                    ...(mergedTimeline.length > 0 ? { timeline: mergedTimeline } : {}),
                    ...(finalMetrics ? { metrics: finalMetrics } : {}),
                    thoughtDurationSec: finalizedThoughtSec,
                    streaming: false,
                  },
                ];
              }
            } else if (fullText || (finalTimeline && finalTimeline.length > 0)) {
              nextList = [
                ...prev,
                {
                  id:
                    typeof ev.messageId === 'string' && ev.messageId
                      ? ev.messageId
                      : `asst_${now.toString(36)}`,
                  role: 'assistant',
                  content: fullText,
                  ...(finalTimeline ? { timeline: finalTimeline } : {}),
                  ...(finalMetrics ? { metrics: finalMetrics } : {}),
                  createdAt: new Date().toISOString(),
                  streaming: false,
                },
              ];
            }

            const preview = (fullText || nextList[nextList.length - 1]?.content || '').trim();
            const shouldFoldImmediately = Boolean(nodeRef.current.autoCollapseOnDone && wroteCode);
            onUpdateNodeRef.current({
              isRunning: false,
              status: 'ready',
              statusLabel: '已完成',
              messageCount: nextList.length,
              ...(effectiveStepCount > 0 ? { lastStepCount: effectiveStepCount } : {}),
              ...(preview ? { lastPreview: preview.slice(0, 140) } : {}),
              ...(shouldFoldImmediately
                ? {
                    displayMode: 'collapsed',
                    lastExpandedMode:
                      nodeRef.current.displayMode === 'collapsed'
                        ? nodeRef.current.lastExpandedMode || 'card'
                        : nodeRef.current.displayMode,
                  }
                : {}),
            });
            return nextList;
          });

          if (nodeRef.current.autoCollapseOnDone && !wroteCode && !autoCollapseCancelledRef.current) {
            setAutoCollapseSec(3);
            setAutoCollapsePaused(false);
          }
          break;
        }
        case 'chat:error': {
          if (evTurnId && activeTurnIdRef.current && evTurnId !== activeTurnIdRef.current) return;
          flushStreamBuffers();
          activeTurnIdRef.current = null;
          activeAgentStatusRef.current.clear();
          const message = String(ev.message ?? ev.error ?? '回应过程中遇到问题');
          setIsStreaming(false);
          setStreamingLabel(undefined);
          setAutoCollapseSec(null);
          setLiveSteps((prev) =>
            prev.map((s) => (s.status === 'running' ? { ...s, status: 'error' } : s))
          );
          const linkedId = nodeRef.current.linkedGrowNodeId;
          if (linkedId) {
            onSyncLinkedGrowNodeRef.current?.(linkedId, { phase: 'error', statusText: message });
          }
          onUpdateNodeRef.current({ isRunning: false, status: 'error', statusLabel: '遇到问题' });
          setMessages((prev) =>
            ensureAssistantSlot(prev, (m) => ({ ...m, streaming: false, error: message }))
          );
          break;
        }
      }
    });
  }, [ensureAssistantSlot, flushStreamBuffers, scheduleStreamFlush]);

  /* ==================== 形态切换 ==================== */

  const setDisplayMode = useCallback(
    (nextMode: SessionDisplayMode) => {
      const cur = nodeRef.current;
      if (cur.displayMode === nextMode) return;
      const patch: Partial<SessionCanvasNode> = {
        displayMode: nextMode,
      };
      if (nextMode === 'collapsed' && cur.displayMode !== 'collapsed') {
        patch.lastExpandedMode = cur.displayMode;
      } else if (nextMode !== 'collapsed') {
        patch.lastExpandedMode = nextMode;
      }
      if (nextMode === 'card' && (cur.w < 340 || cur.h < 340)) {
        patch.w = Math.max(cur.w || 420, 420);
        patch.h = Math.max(cur.h || 500, 500);
      } else if (nextMode === 'compact_dev' && (cur.w < 320 || cur.h < 300)) {
        patch.w = Math.max(cur.w || 368, 368);
        patch.h = Math.max(cur.h || 380, 380);
      }
      onUpdateNode(patch);
    },
    [onUpdateNode]
  );

  const toggleCollapse = useCallback(() => {
    setAutoCollapseSec(null);
    autoCollapseCancelledRef.current = true;
    if (nodeRef.current.displayMode === 'collapsed') {
      setDisplayMode(nodeRef.current.lastExpandedMode || 'card');
    } else {
      setDisplayMode('collapsed');
    }
  }, [setDisplayMode]);

  // 方案 A：完成后自动收折倒计时（悬停/输入时温和暂停，点击保持展开立刻取消，绝不打断阅读）
  useEffect(() => {
    if (autoCollapseSec === null || node.displayMode === 'collapsed' || isStreaming) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (autoCollapseCancelledRef.current) {
        setAutoCollapseSec(null);
        return;
      }
      if (isCardHoveredRef.current || composerFocusedRef.current) {
        setAutoCollapsePaused(true);
        return;
      }
      setAutoCollapsePaused(false);
      setAutoCollapseSec((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          setDisplayMode('collapsed');
          return null;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [autoCollapseSec, isStreaming, node.displayMode, setDisplayMode]);

  const handleQuickRollbackSnapshot = useCallback(async () => {
    const snapId = nodeRef.current.lastSnapshotId;
    if (!snapId || rollingBackSnap) return;
    setRollingBackSnap(true);
    setAutoCollapseSec(null);
    autoCollapseCancelledRef.current = true;
    try {
      await rollbackSnapshot(snapId);
      onToast?.('已回退到本次操作前的自动安全快照');
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : '回退快照失败，请重试');
    } finally {
      setRollingBackSnap(false);
    }
  }, [onToast, rollingBackSnap]);

  /* ==================== 附件上传（图片走 uploadBlob） ==================== */

  const handleAddFiles = useCallback(
    async (files: FileList | File[]) => {
      const arr = Array.from(files);
      if (arr.length === 0) return;

      for (const file of arr) {
        try {
          const att = await fileToLocalAttachment(file);
          setAttachments((prev) => [...prev, att]);
          if (att.kind === 'image') {
            uploadBlob(file, file.name)
              .then((meta) => {
                setAttachments((prev) =>
                  prev.map((a) =>
                    a.id === att.id
                      ? {
                          ...a,
                          hash: meta.hash,
                          url: meta.url,
                          mimeType: meta.mimeType,
                          uploading: false,
                          progress: 100,
                        }
                      : a
                  )
                );
              })
              .catch(() => {
                setAttachments((prev) =>
                  prev.map((a) => (a.id === att.id ? { ...a, uploading: false } : a))
                );
              });
          }
        } catch (err) {
          onToast?.(err instanceof Error ? err.message : '读取附件失败');
        }
      }
    },
    [onToast]
  );

  /* ==================== 发送 / 补充 / 精准停止 ==================== */

  const ensurePersistedSessionId = useCallback(async (seedTitle: string): Promise<string> => {
    const cur = sessionIdRef.current?.trim();
    if (cur && !cur.startsWith('draft_')) return cur;
    const created = await createSession(seedTitle);
    sessionIdRef.current = created.id;
    onUpdateNodeRef.current({
      sessionId: created.id,
      ...(nodeRef.current.title === '新会话' || !nodeRef.current.title.trim()
        ? { title: created.title || seedTitle }
        : {}),
    });
    return created.id;
  }, []);

  const dispatchChatMessage = useCallback(
    async (
      rawText: string,
      opts?: {
        explicitPointTarget?: PointTarget | null;
        explicitGrowTarget?: GrowTargetInput | null;
        explicitAttachments?: Attachment[];
        isSteer?: boolean;
      }
    ) => {
      const trimmed = rawText.trim();
      const atts = opts?.explicitAttachments ?? attachments;
      if (!trimmed && atts.length === 0) return;

      const activePt =
        opts?.explicitPointTarget !== undefined ? opts.explicitPointTarget : pointTarget;
      const activeGrowTarget = opts?.explicitGrowTarget ?? null;
      const curNode = nodeRef.current;

      // 重置本轮实时进度状态与自动收折倒计时
      hadCodeWriteRef.current = false;
      thoughtStartTsRef.current = null;
      autoCollapseCancelledRef.current = false;
      setAutoCollapseSec(null);
      setAutoCollapsePaused(false);
      setProcessOpen(true);
      setLiveSteps([
        {
          id: 'thinking',
          label: '理解意图 · 思考与方案规划',
          status: 'running',
          startedAt: Date.now(),
        },
      ]);
      if (curNode.linkedGrowNodeId) {
        onSyncLinkedGrowNodeRef.current?.(curNode.linkedGrowNodeId, {
          phase: 'seed',
          statusText: '正在白纸播下灵感种子…',
        });
      }

      // 首条消息自动从迷你玻璃条丝滑展开为悬浮对话卡
      if (curNode.displayMode === 'pill' || curNode.displayMode === 'collapsed') {
        const nextTitle =
          curNode.title === '新会话' || !curNode.title.trim()
            ? deriveShortTitle(trimmed)
            : curNode.title;
        onUpdateNodeRef.current({
          displayMode: 'card',
          lastExpandedMode: 'card',
          title: nextTitle,
          w: Math.max(curNode.w || 400, 400),
          h: Math.max(curNode.h || 476, 476),
        });
      } else if (curNode.title === '新会话' || !curNode.title.trim()) {
        onUpdateNodeRef.current({ title: deriveShortTitle(trimmed) });
      }

      const nowIso = new Date().toISOString();
      const optimisticUser: ChatMessage = {
        id: `tmp_user_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        role: 'user',
        content: trimmed,
        createdAt: nowIso,
        ...(atts.length > 0 ? { attachments: atts } : {}),
        ...(activePt ? { pointTarget: activePt } : {}),
      };

      setInput('');
      setAttachments([]);
      setPointTarget(null);
      if (brainNoticeTimerRef.current !== null) {
        window.clearTimeout(brainNoticeTimerRef.current);
        brainNoticeTimerRef.current = null;
      }
      setBrainSwitchNotice(null);
      setMessages((prev) => [...prev, optimisticUser]);
      setIsStreaming(true);
      setStreamingLabel(opts?.isSteer ? '调整方向中' : '思考中');
      onUpdateNodeRef.current({
        isRunning: true,
        status: 'running',
        statusLabel: '思考中',
        lastPreview: trimmed.slice(0, 120),
      });

      try {
        const sid = await ensurePersistedSessionId(deriveShortTitle(trimmed));
        const wc = wiredContextRef.current;
        const hasWired = Boolean(wc.nodes?.length || wc.scopeKeys?.length);
        const latestNode = nodeRef.current;
        const payload = {
          sessionId: sid,
          text: trimmed,
          ...(latestNode.providerId ? { providerId: latestNode.providerId } : {}),
          ...(latestNode.modelId ? { model: latestNode.modelId } : {}),
          ...(latestNode.effort ? { effort: latestNode.effort } : {}),
          ...(atts.length > 0 ? { attachments: serializeAttachments(atts) } : {}),
          ...(activePt ? { pointTarget: activePt } : {}),
          ...(activeGrowTarget ? { growTarget: activeGrowTarget } : {}),
          ...(hasWired ? { wiredContext: wc } : {}),
        };

        if (opts?.isSteer) {
          steerInFlightTurnRef.current = activeTurnIdRef.current;
          const res = (await steerChat(payload)) as { turnId?: string } | null;
          if (res?.turnId) activeTurnIdRef.current = res.turnId;
          steerInFlightTurnRef.current = null;
        } else {
          const res = (await sendChat(payload)) as { turnId?: string } | null;
          if (res?.turnId) activeTurnIdRef.current = res.turnId;
        }
      } catch (err) {
        steerInFlightTurnRef.current = null;
        const errMsg = err instanceof Error ? err.message : '发送消息失败';
        setIsStreaming(false);
        setStreamingLabel(undefined);
        setLiveSteps((prev) =>
          prev.map((s) => (s.status === 'running' ? { ...s, status: 'error' } : s))
        );
        if (nodeRef.current.linkedGrowNodeId) {
          onSyncLinkedGrowNodeRef.current?.(nodeRef.current.linkedGrowNodeId, {
            phase: 'error',
            statusText: errMsg,
          });
        }
        onUpdateNodeRef.current({ isRunning: false, status: 'error', statusLabel: '发送失败' });
        setMessages((prev) => [
          ...prev,
          {
            id: `err_${Date.now().toString(36)}`,
            role: 'assistant',
            content: '',
            createdAt: new Date().toISOString(),
            error: errMsg,
          },
        ]);
      }
    },
    [attachments, ensurePersistedSessionId, pointTarget]
  );

  // 承接外部指令（如底栏伴生任务、待生长框“立即生长”或 @Point-to-Grow）
  useEffect(() => {
    if (!pendingPrompt) return;
    if (consumedPromptIdRef.current === pendingPrompt.id) return;
    consumedPromptIdRef.current = pendingPrompt.id;
    onConsumePendingPrompt?.();
    if (pendingPrompt.pointTarget) {
      setPointTarget(pendingPrompt.pointTarget);
    }
    if (pendingPrompt.autoCollapseOnDone !== undefined) {
      onUpdateNodeRef.current({ autoCollapseOnDone: pendingPrompt.autoCollapseOnDone });
    }
    if (pendingPrompt.text.trim() || (pendingPrompt.attachments && pendingPrompt.attachments.length > 0)) {
      void dispatchChatMessage(pendingPrompt.text, {
        explicitPointTarget: pendingPrompt.pointTarget ?? null,
        explicitGrowTarget: pendingPrompt.growTarget ?? null,
        explicitAttachments: pendingPrompt.attachments ?? [],
      });
    } else if (nodeRef.current.displayMode === 'collapsed') {
      setDisplayMode('card');
    }
  }, [pendingPrompt, onConsumePendingPrompt, dispatchChatMessage, setDisplayMode]);

  const handleStop = useCallback(async () => {
    const sid = sessionIdRef.current?.trim();
    const curTurn = activeTurnIdRef.current;
    ignoreTurnId(curTurn);
    activeTurnIdRef.current = null;
    flushStreamBuffers();
    setIsStreaming(false);
    setStreamingLabel(undefined);
    onUpdateNodeRef.current({ isRunning: false, status: 'idle', statusLabel: '已停止' });
    setMessages((prev) =>
      prev.map((m) => (m.streaming ? { ...m, streaming: false } : m))
    );
    if (sid && !sid.startsWith('draft_')) {
      try {
        await stopChat(sid);
      } catch {
        /* 停止非阻断 */
      }
    }
  }, [flushStreamBuffers, ignoreTurnId]);

  const handleRevertMessage = useCallback(
    async (msg: ChatMessage, restoreCode: boolean) => {
      const sid = sessionIdRef.current?.trim();
      if (!sid || sid.startsWith('draft_')) return;
      setRevertingMessageId(msg.id);
      try {
        const res = await revertSession(sid, msg.id, restoreCode);
        const list = await getSessionMessages(sid);
        setMessages(list);
        if (res.restoredDraft.text) setInput(res.restoredDraft.text);
        if (res.restoredDraft.attachments.length > 0) {
          setAttachments(res.restoredDraft.attachments);
        }
        if (res.restoredDraft.pointTarget) setPointTarget(res.restoredDraft.pointTarget);
        onToast?.(restoreCode && res.rolledBackSnapshotId ? '已回退代码与对话草稿' : '已撤回该轮对话');
      } catch (err) {
        onToast?.(err instanceof Error ? err.message : '回退失败');
      } finally {
        setRevertingMessageId(null);
      }
    },
    [onToast]
  );

  const handleCommitTitle = useCallback(async () => {
    setEditingTitle(false);
    const next = titleDraft.trim() || '新会话';
    if (next === node.title) return;
    onUpdateNode({ title: next });
    const sid = sessionIdRef.current?.trim();
    if (sid && !sid.startsWith('draft_')) {
      renameSession(sid, next).catch(() => {});
    }
  }, [node.title, onUpdateNode, titleDraft]);

  const handleCommitDir = useCallback(() => {
    setEditingDir(false);
    const next = dirDraft.trim();
    if (next !== (node.projectPath || '')) {
      onUpdateNode({ projectPath: next || undefined });
    }
  }, [dirDraft, node.projectPath, onUpdateNode]);

  const handleInsertWiredPrompt = useCallback(() => {
    const assembled = buildDelegatePromptFromWires(upstreamNodes);
    if (!assembled) return;
    setInput((prev) => (prev.trim() ? `${prev.trim()}\n\n${assembled}` : assembled));
    setWirePopoverOpen(false);
    textareaRef.current?.focus();
  }, [upstreamNodes]);

  const handleKeyDownInput = (e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    // 输入法铁律：保护中文拼音选词绝不误触
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (isStreaming) {
        if (input.trim()) void dispatchChatMessage(input, { isSteer: true });
      } else if (input.trim() || attachments.length > 0) {
        void dispatchChatMessage(input);
      }
    }
  };

  const handlePasteInput = (e: React.ClipboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      void handleAddFiles(files);
    }
  };

  const stopCanvasEvent = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  const hasContent = input.trim().length > 0 || attachments.length > 0;
  const pureModelName = extractPureModelLabel(
    sessionBrainDisplay.compact || activeModelLabel || '默认模型',
    node.modelId || unifiedModels?.activeModelId
  );
  const engineBadgeText = brainSwitchNotice
    ? '无感换班'
    : (pureModelName || '默认引擎').slice(0, 16);

  /* ==================== 形态 4：方案 A 极简苹果液态玻璃收折小胶囊（collapsed） ==================== */
  if (node.displayMode === 'collapsed') {
    const stepBadge =
      isStreaming
        ? streamingLabel || '执行中'
        : node.lastStepCount && node.lastStepCount > 0
          ? `${node.lastStepCount}步`
          : node.status === 'error'
            ? '异常'
            : null;
    return (
      <CanvasGlassSurface
        zoom={effectiveZoom}
        moving={canvasScale.moving}
        forceOff={glassForceOff}
      >
        <div
          data-testid={`session-collapsed-pill-${node.id}`}
          onPointerDown={(e) => {
            collapsedDownPosRef.current = { x: e.clientX, y: e.clientY };
            onFocusNode();
            onStartDrag(e);
          }}
          onPointerUp={(e) => {
            const down = collapsedDownPosRef.current;
            collapsedDownPosRef.current = null;
            if (!down) return;
            if (Math.hypot(e.clientX - down.x, e.clientY - down.y) < 4) {
              e.stopPropagation();
              toggleCollapse();
            }
          }}
          title={`点击展开查看完整过程与追问，按住可拖动位置（${sessionBrainDisplay.full}）`}
          className={`liquid-glass-elevated group flex h-[42px] max-w-[360px] min-w-[218px] cursor-grab items-center justify-between gap-2.5 rounded-full px-3.5 transition-shadow duration-180 active:cursor-grabbing ${
            selected ? 'ring-1.5 ring-[var(--accent-blue)]' : ''
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 text-left">
            {isStreaming ? (
              <span className="grow-spinner-ring shrink-0" aria-hidden="true" />
            ) : (
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent-blue-soft)]">
                <ModelVendorGlyph
                  label={sessionBrainDisplay.full}
                  modelId={node.modelId || unifiedModels?.activeModelId}
                  providerId={node.providerId || unifiedModels?.activeProviderId}
                  className="h-3.5 w-3.5 shrink-0"
                />
              </span>
            )}
            <span className="truncate text-[12.5px] font-[580] text-[var(--text-primary)]">
              {pureModelName}
              <span className="mx-1 text-[var(--text-tertiary)]">·</span>
              <span className="font-normal text-[var(--text-secondary)]">
                {node.title || '新会话'}
              </span>
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5" onPointerDown={stopCanvasEvent}>
            {stepBadge && (
              <span
                className={`tabular-nums rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                  isStreaming
                    ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                    : node.status === 'error'
                      ? 'bg-[var(--status-danger-soft)] text-[var(--status-danger)]'
                      : 'bg-[var(--status-ok-soft)] text-[var(--status-ok)]'
                }`}
              >
                {stepBadge}
              </span>
            )}
            {isStreaming ? (
              <GlassButton
                size="sm"
                material="clear"
                pull={false}
                onPointerUp={stopCanvasEvent}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleStop();
                }}
                title="停止回应"
                aria-label="停止回应"
                className="!h-6 !w-6 !px-0"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
              </GlassButton>
            ) : (
              <span className="flex h-5 w-5 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]">
                <ChevronDown className="h-3.5 w-3.5" />
              </span>
            )}
          </div>
        </div>
      </CanvasGlassSurface>
    );
  }

  /* ==================== 形态 1：迷你玻璃条（pill · 新建默认） ==================== */
  if (node.displayMode === 'pill') {
    const pillW = Math.max(340, Math.min(484, node.w || 432));
    return (
      <CanvasGlassSurface
        ref={pillHostRef}
        zoom={effectiveZoom}
        moving={canvasScale.moving}
        forceOff={glassForceOff}
      >
        <RailFrame
          rivets
          surface="panel"
          data-focused={pillFocused ? 'true' : undefined}
          className={`group flex h-[56px] items-center gap-1.5 pr-2 pl-2.5 shadow-[var(--shadow-card)] ${
            selected ? 'ring-1 ring-[var(--accent-blue)]' : ''
          }`}
          style={{ width: `${pillW}px` }}
          onPointerDown={() => onFocusNode()}
        >
          {/* 左侧轻拖动抓手 + 状态灯 */}
          <div
            onPointerDown={onStartDrag}
            title="拖动移动会话位置"
            className="flex h-8 shrink-0 cursor-grab items-center gap-1.5 rounded-full px-1.5 text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)] active:cursor-grabbing"
          >
            <span
              className={`h-2 w-2 rounded-full ${
                isStreaming
                  ? 'stream-dot bg-[var(--accent-blue)]'
                  : wiredSummary.nodeCount > 0
                    ? 'bg-[var(--accent-blue)] opacity-80'
                    : 'bg-[var(--text-tertiary)] opacity-60'
              }`}
            />
            <MessageSquare className="h-3.5 w-3.5" />
          </div>

          {/* 迷你条直达液态玻璃输入框 */}
          <div onPointerDown={stopCanvasEvent} className="min-w-[110px] flex-1">
            <GlassInput
              size="sm"
              clearable={false}
              value={input}
              onValueChange={(next) => setInput(next)}
              onFocus={() => {
                setPillFocused(true);
                composerFocusedRef.current = true;
              }}
              onBlur={() => {
                setPillFocused(false);
                composerFocusedRef.current = false;
              }}
              onKeyDown={handleKeyDownInput}
              onPaste={handlePasteInput}
              aria-label="迷你会话输入"
              placeholder={
                wiredSummary.nodeCount > 0
                  ? `结合已连的 ${wiredSummary.nodeCount} 项说一句…`
                  : '说说想在这里生长什么…'
              }
              className="!w-full"
            />
          </div>

          {/* 迷你玻璃条就地选脑微控（Portal 弹出防裁切，阻止画布拖拽冒泡） */}
          <UnifiedModelPicker
            unifiedModels={unifiedModels}
            onUnifiedModelsRefresh={onUnifiedModelsRefresh}
            selectedProviderId={node.providerId}
            selectedModelId={node.modelId}
            selectedEffort={node.effort}
            displayLabel={sessionBrainDisplay.compact}
            tooltipLabel={sessionBrainDisplay.full}
            fallbackLabel={activeModelLabel || '默认模型'}
            compact
            placement="auto"
            allowResetToGlobal
            onSelectUnified={handleSelectSessionBrain}
            onResetToGlobal={handleResetSessionBrain}
            onOpenManageProviders={onOpenProviderSettings}
            config={config}
            usage={usage}
            onConfigUpdated={onConfigUpdated}
            onNotify={onToast}
            className="max-w-[144px]!"
          />

          {/* 连线微标 */}
          {wiredSummary.nodeCount > 0 && (
            <GlassButton
              size="sm"
              material="tinted"
              pull={false}
              onPointerDown={stopCanvasEvent}
              onClick={(e) => {
                e.stopPropagation();
                setDisplayMode('card');
                setWirePopoverOpen(true);
              }}
              title={`已连线 ${wiredSummary.nodeCount} 个上游节点`}
              className="!h-7 !px-2 !text-[11px] bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]"
            >
              <Link2 className="h-3 w-3" />
              <span className="tabular-nums">{wiredSummary.nodeCount}</span>
            </GlassButton>
          )}

          {/* 展开 / 发送 / 停止 */}
          <div onPointerDown={stopCanvasEvent} className="flex shrink-0 items-center gap-1">
            <GlassButtonGroup size="sm" material="clear" aria-label="迷你会话操作" className="!p-0.5">
              <GlassButtonGroupItem
                onClick={(e) => {
                  e.stopPropagation();
                  setDisplayMode('card');
                }}
                title="展开为悬浮对话卡"
                aria-label="展开为悬浮对话卡"
                className="!h-7 !min-w-7 !px-1.5"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </GlassButtonGroupItem>

              {isStreaming ? (
                <GlassButtonGroupItem
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleStop();
                  }}
                  title="停止回应"
                  aria-label="停止回应"
                  className="!h-7 !min-w-7 !px-1.5 text-[var(--status-danger)]"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                </GlassButtonGroupItem>
              ) : (
                <GlassButtonGroupItem
                  disabled={!hasContent}
                  onClick={(e) => {
                    e.stopPropagation();
                    void dispatchChatMessage(input);
                  }}
                  title="发送（Enter）"
                  aria-label="发送"
                  className="!h-7 !min-w-7 !px-1.5"
                >
                  <ArrowUp className="h-3.5 w-3.5 stroke-[2.2]" />
                </GlassButtonGroupItem>
              )}
            </GlassButtonGroup>
          </div>

          {/* 悬停浮现极轻关闭钮 */}
          <button
            type="button"
            onPointerDown={stopCanvasEvent}
            onClick={(e) => {
              e.stopPropagation();
              onRemoveNode();
            }}
            title="从画布移除此会话"
            aria-label="从画布移除此会话"
            className="btn-press absolute -top-2.5 -right-2.5 z-10 flex h-5 w-5 items-center justify-center rounded-full border border-rail bg-[var(--bg-surface)] text-[var(--text-tertiary)] opacity-0 shadow-xs transition-opacity duration-150 group-hover:opacity-100 hover:text-[var(--status-danger)]"
          >
            <X className="h-3 w-3" />
          </button>
        </RailFrame>
      </CanvasGlassSurface>
    );
  }

  /* ==================== 形态 2 & 3：悬浮对话卡片（card）与 紧凑研发条（compact_dev） ==================== */
  const isCompactDev = node.displayMode === 'compact_dev';
  const cardW = isCompactDev
    ? Math.max(336, node.w || 384)
    : Math.max(360, node.w || 432);
  const cardH = isCompactDev
    ? Math.max(300, node.h || 380)
    : Math.max(340, node.h || 500);

  const imageAtts = attachments.filter((a) => a.kind === 'image' && (a.url || a.dataUrl));
  const fileAtts = attachments.filter((a) => !(a.kind === 'image' && (a.url || a.dataUrl)));

  return (
    <CanvasGlassSurface
      zoom={effectiveZoom}
      moving={canvasScale.moving}
      forceOff={glassForceOff}
    >
      <RailPanel
        rivets={false}
        padded={false}
        elevated
        data-selected={selected ? 'true' : undefined}
        data-testid={`session-card-${node.id}`}
        onMouseEnter={() => {
          isCardHoveredRef.current = true;
        }}
        onMouseLeave={() => {
          isCardHoveredRef.current = false;
        }}
        className={`canvas-apple-card group flex flex-col overflow-hidden ${
          selected ? 'ring-1 ring-[var(--accent-blue)] shadow-[var(--shadow-card-hover)]' : ''
        }`}
        bodyClassName="flex min-h-0 flex-1 flex-col"
        style={{
          width: `${cardW}px`,
          height: `${cardH}px`,
        }}
        onPointerDown={() => onFocusNode()}
      >
        {/* 顶栏（世界坐标 1:1 跟手拖动手柄 + 响应引擎 GlassBadge + 三态 GlassTabs） */}
        <div
          onPointerDown={onStartDrag}
          className="flex min-h-[42px] shrink-0 cursor-grab items-center justify-between gap-2 border-b border-rail px-3 py-1.5 active:cursor-grabbing"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                isStreaming
                  ? 'stream-dot bg-[var(--accent-blue)]'
                  : node.status === 'error'
                    ? 'bg-[var(--status-danger)]'
                    : 'bg-[var(--status-ok)] opacity-80'
              }`}
            />

            {editingTitle ? (
              <div onPointerDown={stopCanvasEvent} className="min-w-0 flex-1">
                <GlassInput
                  autoFocus
                  size="sm"
                  clearable={false}
                  value={titleDraft}
                  onValueChange={(next) => setTitleDraft(next)}
                  onBlur={() => void handleCommitTitle()}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleCommitTitle();
                    } else if (e.key === 'Escape') {
                      setTitleDraft(node.title);
                      setEditingTitle(false);
                    }
                  }}
                  aria-label="编辑会话标题"
                  className="!h-7 !w-full"
                />
              </div>
            ) : (
              <button
                type="button"
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  setEditingTitle(true);
                }}
                onPointerDown={(e) => {
                  // 保持顶栏拖动，仅双击改名
                  if (e.detail >= 2) e.stopPropagation();
                }}
                title="双击重命名会话"
                className="truncate text-left text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]"
              >
                {node.title || '新会话'}
              </button>
            )}

            {/* 顶栏精简为 14px 厂商微标（把空间还给会话标题；仅在多油箱无感换班瞬间亮徽章） */}
            {brainSwitchNotice ? (
              <GlassBadge
                speed={0.65}
                tint={0.8}
                className="!h-[20px] !w-[68px] shrink-0 !bg-[#879A39] !text-[10.5px]"
              >
                {engineBadgeText}
              </GlassBadge>
            ) : (
              <span
                title={sessionBrainDisplay.full}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--bg-subtle)]"
              >
                <ModelVendorGlyph
                  label={sessionBrainDisplay.full}
                  modelId={node.modelId || unifiedModels?.activeModelId}
                  providerId={node.providerId || unifiedModels?.activeProviderId}
                  className="h-3.5 w-3.5 shrink-0"
                />
              </span>
            )}

            {wiredSummary.badgeText && (
              <GlassButton
                size="sm"
                material={wirePopoverOpen ? 'tinted' : 'clear'}
                pull={false}
                onPointerDown={stopCanvasEvent}
                onClick={(e) => {
                  e.stopPropagation();
                  setWirePopoverOpen((v) => !v);
                }}
                title="查看连线注入的上游上下文"
                className={`!h-6 !px-2 !text-[11px] ${
                  wirePopoverOpen
                    ? 'bg-[var(--accent-blue)] text-white'
                    : 'text-[var(--accent-blue)]'
                }`}
              >
                <Link2 className="h-3 w-3" />
                <span className="tabular-nums">{wiredSummary.badgeText}</span>
              </GlassButton>
            )}
          </div>

          {/* 右侧三态切换 GlassTabs + 收起/移除 GlassButtonGroup */}
          <div
            onPointerDown={stopCanvasEvent}
            className="flex shrink-0 items-center gap-1.5"
          >
            <GlassTabs
              size="sm"
              aria-label="切换会话形态"
              value={isCompactDev ? 'compact_dev' : 'card'}
              onValueChange={(next) => setDisplayMode(next)}
              options={SESSION_MODE_TABS}
              className="!p-0.5 [&_button]:!h-6 [&_button]:!px-2 [&_button]:!text-[11px]"
            />

            <GlassButtonGroup
              size="sm"
              material="clear"
              aria-label="会话窗口控制"
              className="!p-0.5"
            >
              <GlassButtonGroupItem
                onClick={toggleCollapse}
                title="收起为微光胶囊"
                aria-label="收起为微光胶囊"
                className="!h-6 !min-w-6 !px-1.5 !text-[11px]"
              >
                <Minimize2 className="h-3 w-3" />
              </GlassButtonGroupItem>
              <GlassButtonGroupItem
                onClick={onRemoveNode}
                title="从画布移除"
                aria-label="从画布移除"
                className="!h-6 !min-w-6 !px-1.5 hover:text-[var(--status-danger)]"
              >
                <X className="h-3.5 w-3.5" />
              </GlassButtonGroupItem>
            </GlassButtonGroup>
          </div>
        </div>

        {/* 上游连线上下文展开弹层 */}
        {wirePopoverOpen && (
          <RailPanel
            rivets
            padded={false}
            elevated
            onPointerDown={stopCanvasEvent}
            onWheelCapture={stopCanvasEvent}
            className="pop-surface absolute top-11 right-3 left-3 z-30 p-2.5 text-[12px] shadow-[var(--shadow-popover)]"
          >
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-medium text-[var(--text-primary)]">
                已连线上下文（{wiredContext.nodes?.length ?? 0}）
              </span>
              <GlassButton
                size="sm"
                material="clear"
                pull={false}
                onClick={() => setWirePopoverOpen(false)}
                aria-label="关闭连线上下文"
                className="!h-6 !w-6 !px-0"
              >
                <X className="h-3.5 w-3.5" />
              </GlassButton>
            </div>
            <div className="porcelain-scroll max-h-36 space-y-1 overflow-y-auto">
              {(wiredContext.nodes ?? []).map((ref) => (
                <div
                  key={ref.id}
                  className="border border-rail bg-[var(--bg-surface)] px-2.5 py-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      {ref.title}
                    </span>
                    <span className="shrink-0 text-[10.5px] text-[var(--text-tertiary)]">
                      {ref.kind}
                    </span>
                  </div>
                  {ref.summary && (
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                      {ref.summary}
                    </p>
                  )}
                </div>
              ))}
            </div>
            {upstreamNodes.length > 0 && (
              <div className="mt-2 flex justify-end">
                <GlassButton
                  size="sm"
                  material="tinted"
                  icon={<Sparkles className="h-3.5 w-3.5" />}
                  iconPosition="start"
                  onClick={handleInsertWiredPrompt}
                  className="!h-7 w-full bg-[var(--accent-blue)] text-white"
                >
                  整理上游连线填入输入框
                </GlassButton>
              </div>
            )}
          </RailPanel>
        )}

        {/* 紧凑研发条专属条：外部项目目录 + 「允许写入」液态玻璃开关 + 待审批状态 */}
        {isCompactDev && (
          <div
            onPointerDown={stopCanvasEvent}
            className="flex flex-wrap items-center justify-between gap-2 border-b border-rail bg-[var(--bg-subtle)] px-3 py-1.5 text-[11.5px]"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
              {editingDir ? (
                <GlassInput
                  autoFocus
                  size="sm"
                  clearable={false}
                  value={dirDraft}
                  onValueChange={(next) => setDirDraft(next)}
                  onBlur={handleCommitDir}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleCommitDir();
                    } else if (e.key === 'Escape') {
                      setDirDraft(node.projectPath || '');
                      setEditingDir(false);
                    }
                  }}
                  aria-label="外部项目路径"
                  placeholder="输入外部项目路径，如 D:\Projects\demo"
                  className="!h-7 !w-full font-mono"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setDirDraft(node.projectPath || inheritedProjectPath);
                    setEditingDir(true);
                  }}
                  title={inheritedProjectPath || '点击指定关联的外部项目目录'}
                  className="truncate font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  {inheritedProjectPath || '指定外部目录…'}
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2.5">
              {sessionPendingApprovals.length > 0 && (
                <GlassBadge
                  speed={0.5}
                  tint={0.85}
                  className="!h-[20px] !w-[62px] !bg-[#DA702C] !text-[10.5px]"
                >
                  {`待审 ${sessionPendingApprovals.length}`}
                </GlassBadge>
              )}

              <GlassSwitch
                size="sm"
                label="允许写入"
                labelSide="left"
                checked={Boolean(node.writeConsent)}
                onChange={(next) => onUpdateNode({ writeConsent: next })}
                color="#879A39"
              />
            </div>
          </div>
        )}

        {/* 方案 A 实时透明做工步骤板：实时看见安全快照 / 思考规划 / 读写代码 / 影子编译 */}
        {liveSteps.length > 0 && (
          <div
            data-testid="session-live-process-box"
            onPointerDown={stopCanvasEvent}
            onWheelCapture={stopCanvasEvent}
            className="shrink-0 border-b border-rail bg-[var(--bg-subtle)]/75 px-3 py-2"
          >
            <button
              type="button"
              onClick={() => setProcessOpen((v) => !v)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 text-left"
            >
              <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                {isStreaming ? (
                  <span className="grow-spinner-ring !h-3.5 !w-3.5" aria-hidden="true" />
                ) : (
                  <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[var(--status-ok-soft)] text-[var(--status-ok)]">
                    <Check className="h-2.5 w-2.5 stroke-[3]" />
                  </span>
                )}
                <span>
                  {isStreaming
                    ? `正在执行 · ${streamingLabel || '思考中'}`
                    : `已完成执行过程（${liveSteps.length} 步）`}
                </span>
              </span>
              <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--text-tertiary)]">
                <span>{processOpen ? '收起步骤' : '查看步骤'}</span>
                {processOpen ? (
                  <ChevronUp className="h-3 w-3" />
                ) : (
                  <ChevronDown className="h-3 w-3" />
                )}
              </span>
            </button>

            {processOpen && (
              <div className="porcelain-scroll mt-1.5 max-h-[118px] space-y-1 overflow-y-auto pr-0.5">
                {liveSteps.map((step) => (
                  <div
                    key={step.id}
                    className="flex items-center gap-2 rounded-[9px] bg-[var(--surface-card)]/78 px-2 py-1 text-[11.5px] text-[var(--text-secondary)]"
                  >
                    {step.status === 'running' ? (
                      <span className="grow-spinner-ring !h-3 !w-3 shrink-0" aria-hidden="true" />
                    ) : step.status === 'error' ? (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-danger)]" />
                    ) : (
                      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-[var(--status-ok-soft)] text-[var(--status-ok)]">
                        <Check className="h-2.5 w-2.5 stroke-[3]" />
                      </span>
                    )}

                    <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">
                      {step.label}
                      {step.fileName && (
                        <code className="ml-1.5 rounded-[5px] bg-[var(--accent-blue-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--accent-blue)]">
                          {step.fileName}
                        </code>
                      )}
                      {step.lineDiff && (
                        <span className="tabular-nums ml-1 font-mono text-[10.5px] text-[var(--status-ok)]">
                          {step.lineDiff}
                        </span>
                      )}
                    </span>

                    {step.durationText && (
                      <span className="tabular-nums shrink-0 text-[10.5px] text-[var(--text-tertiary)]">
                        {step.durationText}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 消息流（复用白境现有 MessageStream，滚轮与选字绝不穿透至画布） */}
        <div
          data-canvas-scrollable="true"
          onWheelCapture={stopCanvasEvent}
          onPointerDown={stopCanvasEvent}
          className="relative min-h-0 flex-1 overflow-hidden bg-[var(--bg-surface)]"
        >
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <p className="text-[13px] font-medium text-[var(--text-secondary)]">
                {!historyLoaded
                  ? '正在同步会话记录…'
                  : wiredSummary.nodeCount > 0
                    ? `已连线 ${wiredSummary.nodeCount} 个节点，直接发问即可带入上下文`
                    : '在这块画布角落自由对话与生长'}
              </p>
              {upstreamNodes.length > 0 && (
                <GlassButton
                  size="sm"
                  material="clear"
                  icon={<Sparkles className="h-3.5 w-3.5 text-[var(--accent-blue)]" />}
                  iconPosition="start"
                  onClick={handleInsertWiredPrompt}
                  className="mt-3 !h-7 !px-3 !text-[11.5px]"
                >
                  根据连线整理指令
                </GlassButton>
              )}
            </div>
          ) : (
            <MessageStream
              messages={messages}
              buildPhase={buildPhase}
              buildDurationMs={buildDurationMs}
              healAttempt={healAttempt}
              compact
              revertingMessageId={revertingMessageId}
              onRevertMessage={handleRevertMessage}
              onOpenLightbox={onOpenLightbox}
            />
          )}

          {/* 中途换脑 / 多油箱无感换班极轻页内状态交代（不打断对话，零布局抖动） */}
          {brainNoticePresence.mounted && (brainSwitchNotice?.text || lastBrainNoticeTextRef.current) && (
            <div className="pointer-events-none absolute right-2.5 bottom-2 left-2.5 z-20 flex justify-center">
              <div
                data-leaving={brainNoticePresence.leaving ? 'true' : undefined}
                onPointerDown={stopCanvasEvent}
                className="liquid-glass toast-surface pointer-events-auto inline-flex max-w-full items-center gap-2 rounded-full py-1 pr-3 pl-1.5 text-[11px] font-medium text-[var(--text-primary)]"
              >
                <GlassBadge speed={0.5} tint={0.85} className="!h-[18px] !w-[64px] shrink-0 !bg-[#879A39] !text-[10px]">
                  无感换班
                </GlassBadge>
                <span className="truncate">
                  {brainSwitchNotice?.text || lastBrainNoticeTextRef.current}
                </span>
                <button
                  type="button"
                  onClick={() => setBrainSwitchNotice(null)}
                  title="关闭提示"
                  aria-label="关闭换班提示"
                  className="shrink-0 rounded-full p-0.5 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 方案 A 完工自动收折提示条 + 一键撤销安全快照 */}
        {!isStreaming && (autoCollapseSec !== null || node.lastSnapshotId) && (
          <div
            data-testid="session-autocollapse-bar"
            onPointerDown={stopCanvasEvent}
            className="flex shrink-0 items-center justify-between gap-2 border-t border-rail bg-[var(--bg-subtle)]/70 px-3 py-1.5 text-[11px]"
          >
            <div className="flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)]">
              {autoCollapseSec !== null ? (
                <>
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-ok)]" />
                  <span className="tabular-nums truncate">
                    {autoCollapsePaused
                      ? '已暂停自动收折（移开继续）'
                      : `${autoCollapseSec}s 后自动收折成小胶囊`}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      autoCollapseCancelledRef.current = true;
                      setAutoCollapseSec(null);
                      setAutoCollapsePaused(false);
                    }}
                    className="btn-press shrink-0 cursor-pointer rounded-full bg-[var(--surface-card)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    保持展开
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={toggleCollapse}
                  className="btn-press inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--surface-card)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <Minimize2 className="h-2.5 w-2.5" />
                  <span>收折成小胶囊</span>
                </button>
              )}
            </div>

            {node.lastSnapshotId && (
              <button
                type="button"
                disabled={rollingBackSnap}
                onClick={() => void handleQuickRollbackSnapshot()}
                title="一键撤销到本次对话前的自动安全快照"
                className="btn-press inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[var(--accent-blue-soft)] px-2.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent-blue)] transition-opacity hover:brightness-95 disabled:opacity-50"
              >
                <RotateCcw className="h-2.5 w-2.5" />
                <span>{rollingBackSnap ? '回退中…' : '一键撤销'}</span>
              </button>
            )}
          </div>
        )}

        {/* 底部精密轨道输入与液态玻璃发送区 */}
        <div
          onPointerDown={stopCanvasEvent}
          onWheelCapture={stopCanvasEvent}
          className="shrink-0 border-t border-rail bg-[var(--bg-surface)] px-2.5 pt-2 pb-2"
        >
          {(pointTarget || imageAtts.length > 0 || fileAtts.length > 0) && (
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
              {pointTarget && (
                <span className="inline-flex max-w-[220px] items-center gap-1 rounded-full bg-[var(--accent-blue-soft)] py-0.5 pr-1.5 pl-2 text-[11px] font-medium text-[var(--accent-blue)]">
                  <Wand2 className="h-3 w-3 shrink-0" />
                  <span className="truncate">@{pointTarget.title}</span>
                  <button
                    type="button"
                    onClick={() => setPointTarget(null)}
                    className="rounded-full p-0.5 hover:bg-[rgba(0,102,204,0.12)]"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              )}

              {imageAtts.map((att) => (
                <div
                  key={att.id}
                  className="group/img relative h-10 w-10 overflow-hidden border border-rail bg-[var(--bg-subtle)]"
                >
                  <button
                    type="button"
                    onClick={() =>
                      onOpenLightbox?.(
                        [{ src: att.url || att.dataUrl || '', alt: att.name, name: att.name }],
                        0
                      )
                    }
                    className="block h-full w-full"
                  >
                    <img
                      src={att.url || att.dataUrl || ''}
                      alt={att.name}
                      className="h-full w-full object-cover"
                    />
                    <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition-opacity duration-150 group-hover/img:bg-black/25 group-hover/img:opacity-100">
                      <ZoomIn className="h-3 w-3 text-white" />
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                    className="absolute top-0.5 right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-black/60 text-white"
                  >
                    <X className="h-2 w-2" />
                  </button>
                </div>
              ))}

              {fileAtts.map((att) => (
                <span
                  key={att.id}
                  className="inline-flex max-w-[160px] items-center gap-1 rounded-full border border-rail bg-[var(--bg-subtle)] py-0.5 pr-1.5 pl-2 text-[11px] text-[var(--text-secondary)]"
                >
                  <span className="truncate">{att.name}</span>
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                    className="rounded-full p-0.5 hover:bg-[var(--bg-hover)]"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="rounded-[16px] border border-[var(--hairline)] bg-[var(--bg-subtle)] px-3 pt-2 pb-2 focus-within:border-[var(--hairline-strong)]">
            <textarea
              ref={textareaRef}
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onFocus={() => {
                composerFocusedRef.current = true;
                if (autoCollapseSec !== null) {
                  autoCollapseCancelledRef.current = true;
                  setAutoCollapseSec(null);
                }
              }}
              onBlur={() => {
                composerFocusedRef.current = false;
              }}
              onKeyDown={handleKeyDownInput}
              onPaste={handlePasteInput}
              placeholder={
                isStreaming
                  ? '随时补充或调整方向…'
                  : isCompactDev
                    ? '描述修改需求或直接联动 Codeg…'
                    : '继续对话，Enter 发送，Shift+Enter 换行…'
              }
              className="porcelain-scroll selectable block max-h-[132px] min-h-[28px] w-full resize-none bg-transparent text-[13.5px] leading-[21px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
            />

            <div className="mt-1.5 flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <GlassButton
                  size="sm"
                  material="clear"
                  pull={false}
                  onClick={() => fileInputRef.current?.click()}
                  title="附加图片或文件"
                  aria-label="附加图片或文件"
                  className="!h-7 !w-7 !px-0"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                </GlassButton>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      void handleAddFiles(e.target.files);
                      e.target.value = '';
                    }
                  }}
                />

                <UnifiedModelPicker
                  unifiedModels={unifiedModels}
                  onUnifiedModelsRefresh={onUnifiedModelsRefresh}
                  selectedProviderId={node.providerId}
                  selectedModelId={node.modelId}
                  selectedEffort={node.effort}
                  displayLabel={sessionBrainDisplay.compact}
                  tooltipLabel={sessionBrainDisplay.full}
                  fallbackLabel={activeModelLabel || '默认模型'}
                  compact
                  placement="top"
                  allowResetToGlobal
                  onSelectUnified={handleSelectSessionBrain}
                  onResetToGlobal={handleResetSessionBrain}
                  onOpenManageProviders={onOpenProviderSettings}
                  config={config}
                  usage={usage}
                  onConfigUpdated={onConfigUpdated}
                  onNotify={onToast}
                  className={isCompactDev ? 'max-w-[172px]!' : 'max-w-[208px]!'}
                />

                {streamingLabel && (
                  <span
                    title={streamingLabel}
                    className="inline-flex min-w-0 max-w-[104px] shrink-0 items-center gap-1 text-[11px] text-[var(--text-secondary)]"
                  >
                    <span className="stream-dot h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-blue)]" />
                    <span className="truncate">{streamingLabel}</span>
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {isStreaming ? (
                  <GlassButtonGroup size="sm" material="clear" aria-label="生成中控制" className="!p-0.5">
                    {input.trim().length > 0 && (
                      <GlassButtonGroupItem
                        onClick={() => void dispatchChatMessage(input, { isSteer: true })}
                        title="实时补充（Enter）"
                        className="!h-7 !px-2.5 !text-[11.5px]"
                      >
                        <ArrowUp className="h-3 w-3" />
                        <span>补充</span>
                      </GlassButtonGroupItem>
                    )}
                    <GlassButtonGroupItem
                      onClick={() => void handleStop()}
                      title="停止当前会话回应"
                      aria-label="停止当前会话回应"
                      className="!h-7 !min-w-7 !px-2 text-[var(--status-danger)]"
                    >
                      <Square className="h-2.5 w-2.5 fill-current" />
                    </GlassButtonGroupItem>
                  </GlassButtonGroup>
                ) : (
                  <GlassActionButton
                    size="sm"
                    material="tinted"
                    resetAfter={850}
                    pendingLabel="发送中"
                    successLabel="已发"
                    disabled={!hasContent}
                    onAction={() => dispatchChatMessage(input)}
                    title="发送（Enter）"
                    className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
                  >
                    发送
                  </GlassActionButton>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 右下角世界坐标系调大小手柄 */}
        {onStartResize && (
          <div
            onPointerDown={(e) => {
              e.stopPropagation();
              onStartResize(e);
            }}
            title="拖拽调整尺寸"
            className="absolute right-0 bottom-0 z-20 h-4.5 w-4.5 cursor-nwse-resize opacity-0 transition-opacity duration-150 group-hover:opacity-100"
          >
            <svg
              viewBox="0 0 12 12"
              className="absolute right-1 bottom-1 h-2.5 w-2.5 text-[var(--text-tertiary)]"
              fill="none"
            >
              <path
                d="M10 4L4 10M10 8L8 10"
                stroke="currentColor"
                strokeWidth="1.2"
                strokeLinecap="round"
              />
            </svg>
          </div>
        )}
      </RailPanel>
    </CanvasGlassSurface>
  );
}
