import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUp,
  GripHorizontal,
  Link2,
  MessageSquare,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import {
  CanvasGlassSurface,
  GlassButton,
  GlassInput,
  useCanvasGlassScale,
} from '@/lib/glass';
import {
  createSession,
  getSessionMessages,
  normalizeMetrics,
  normalizeTimeline,
  sendChat,
  serializeAttachments,
  socket,
  stopChat,
} from '../lib/api';
import type {
  AgentProfile,
  Attachment,
  ChatMessage,
  LightboxImageItem,
  PointTarget,
  UnifiedModelsResponse,
  WiredContextPayload,
  WsMessage,
} from '../lib/types';
import { usePresence } from '../lib/usePresence';
import { MessageStream } from '../components/MessageStream';
import { ModelVendorGlyph, extractPureModelLabel } from '../lib/modelDisplay';
import { BotLiveAvatar, getAgentDisplayModelLabel, getAgentShortModelLabel } from './botVisuals';
import type { BotAvatarVariant, BotCardNode } from './types';

/* ==================== 兼容导出 BotAvatar（底层统一走 BotLiveAvatar） ==================== */

export function BotAvatar({
  variant,
  size = 54,
  activeDot = false,
}: {
  variant: BotAvatarVariant;
  size?: number;
  activeDot?: boolean;
}) {
  return <BotLiveAvatar legacyVariant={variant} size={size} activeDot={activeDot} />;
}

/* ==================== Bot 一等活卡片（精密轨道铆钉 + WebGL2 缩放自适应玻璃 + 悬浮对话舱） ==================== */

export interface BotCardNodeProps {
  node: BotCardNode;
  agent?: AgentProfile | null;
  unifiedModels?: UnifiedModelsResponse | null;
  zoom?: number;
  selected: boolean;
  wiredContext: WiredContextPayload;
  pendingDispatch?: {
    id: string;
    text: string;
    attachments?: Attachment[];
    pointTarget?: PointTarget | null;
  } | null;
  onConsumeDispatch?: () => void;
  onUpdateNode: (patch: Partial<BotCardNode>) => void;
  onRemoveNode: () => void;
  onFocusNode: () => void;
  onStartDrag: (e: React.PointerEvent<HTMLElement>) => void;
  onOpenLightbox?: (images: LightboxImageItem[], startIndex: number) => void;
  onRunningStateChange?: (sessionId: string, running: boolean, agentId?: string) => void;
  onToast?: (msg: string) => void;
}

function summarizeLiveDelta(chunk: string): string {
  const firstLine = chunk
    .replace(/[#>*`]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length >= 4);
  if (!firstLine) return '正在实时生成回复…';
  return firstLine.length > 34 ? `${firstLine.slice(0, 34)}…` : firstLine;
}

export function BotCardNodeView({
  node,
  agent,
  unifiedModels,
  zoom,
  selected,
  wiredContext,
  pendingDispatch,
  onConsumeDispatch,
  onUpdateNode,
  onRemoveNode,
  onFocusNode,
  onStartDrag,
  onOpenLightbox,
  onRunningStateChange,
  onToast,
}: BotCardNodeProps) {
  const parentScale = useCanvasGlassScale();
  const effectiveZoom = zoom ?? parentScale.zoom;
  const effectiveMoving = parentScale.moving;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [liveStatus, setLiveStatus] = useState<{ key: number; text: string } | null>(null);
  const [historyLoaded, setHistoryLoaded] = useState(false);

  // 对话卡自由拖拽偏移量（仅驱动 GPU transform，不引发布局重排）
  const [chatOffset, setChatOffset] = useState<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const chatDragRef = useRef<{
    startX: number;
    startY: number;
    origDx: number;
    origDy: number;
  } | null>(null);
  const [draggingChat, setDraggingChat] = useState(false);

  const downPosRef = useRef<{ x: number; y: number } | null>(null);
  const consumedIdRef = useRef<string | null>(null);
  const activeTurnIdRef = useRef<string | null>(null);
  const statusSeqRef = useRef(0);
  const sessionIdRef = useRef(node.sessionId);
  sessionIdRef.current = node.sessionId;
  const chatInputWrapRef = useRef<HTMLDivElement | null>(null);

  const chatOpen = Boolean(node.chatOpen);
  const chatPresence = usePresence(chatOpen, 170);

  // 实时融合 AgentProfile 最新定制数据（改完工坊切回画布 0 延迟同步）
  const resolvedTitle = agent?.name || node.title;
  const resolvedAvatarKind = agent?.avatarKind ?? node.avatarKind;
  const resolvedAvatarPreset = agent?.avatarPreset ?? node.avatarPreset;
  const resolvedAvatarBlobUrl = agent ? agent.avatarBlobUrl : node.avatarBlobUrl;
  const resolvedAccentTint = agent?.accentTint ?? node.accentTint;
  const resolvedBreathing = agent ? agent.breathingMotion : node.breathingMotion ?? true;
  const resolvedModelLabel = useMemo(() => {
    if (agent) {
      const full = extractPureModelLabel(getAgentDisplayModelLabel(agent, unifiedModels));
      if (full) return full;
      return getAgentShortModelLabel(agent, unifiedModels);
    }
    return extractPureModelLabel(node.providerLabel) || 'Gemini';
  }, [agent, node.providerLabel, unifiedModels]);
  const resolvedIdleSubtitle = agent?.tagline || agent?.role || node.subtitle;
  const effectiveAgentId = agent?.id ?? node.agentId;

  const updateLiveStatus = useCallback((text: string) => {
    setLiveStatus((prev) => {
      if (prev?.text === text) return prev;
      statusSeqRef.current += 1;
      return { key: statusSeqRef.current, text };
    });
  }, []);

  // 加载该 Bot 关联的历史消息
  useEffect(() => {
    if (!chatOpen || !node.sessionId || historyLoaded) return;
    let cancelled = false;
    getSessionMessages(node.sessionId)
      .then((list) => {
        if (!cancelled) {
          setMessages(list);
          setHistoryLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) setHistoryLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [chatOpen, node.sessionId, historyLoaded]);

  useEffect(() => {
    if (chatOpen) {
      const t = window.setTimeout(() => {
        chatInputWrapRef.current?.querySelector('input')?.focus();
      }, 80);
      return () => window.clearTimeout(t);
    }
  }, [chatOpen]);

  // 对话卡标题栏自由拖拽监听
  useEffect(() => {
    if (!draggingChat) return;
    const safeZoom = Math.max(0.15, effectiveZoom || 1);
    const onPointerMove = (e: PointerEvent) => {
      const drag = chatDragRef.current;
      if (!drag) return;
      const dx = Math.round(drag.origDx + (e.clientX - drag.startX) / safeZoom);
      const dy = Math.round(drag.origDy + (e.clientY - drag.startY) / safeZoom);
      setChatOffset({ dx, dy });
    };
    const onPointerUp = () => {
      chatDragRef.current = null;
      setDraggingChat(false);
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [draggingChat, effectiveZoom]);

  // 订阅该 Bot 专属会话流式事件（灵动岛实时一句话进展 + 流式对话卡同步）
  useEffect(() => {
    if (!node.sessionId) return;
    return socket.subscribeSession(node.sessionId, (ev: WsMessage) => {
      const turnId = typeof ev.turnId === 'string' ? ev.turnId : undefined;
      if (turnId && activeTurnIdRef.current && turnId !== activeTurnIdRef.current) return;

      switch (ev.type) {
        case 'chat:delta': {
          const text = typeof ev.text === 'string' ? ev.text : '';
          if (!text) return;
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            const nextContent =
              last && last.role === 'assistant' && last.streaming ? last.content + text : text;
            updateLiveStatus(summarizeLiveDelta(nextContent));
            if (last && last.role === 'assistant' && last.streaming) {
              return [...prev.slice(0, -1), { ...last, content: nextContent }];
            }
            return [
              ...prev,
              {
                id: `asst_${Date.now().toString(36)}`,
                role: 'assistant',
                content: text,
                createdAt: new Date().toISOString(),
                streaming: true,
              },
            ];
          });
          break;
        }
        case 'chat:thought': {
          const text = typeof ev.text === 'string' ? ev.text : '';
          if (!text) return;
          updateLiveStatus('正在深度思考推理…');
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === 'assistant' && last.streaming) {
              return [...prev.slice(0, -1), { ...last, thoughts: (last.thoughts || '') + text }];
            }
            return [
              ...prev,
              {
                id: `asst_${Date.now().toString(36)}`,
                role: 'assistant',
                content: '',
                thoughts: text,
                createdAt: new Date().toISOString(),
                streaming: true,
              },
            ];
          });
          break;
        }
        case 'chat:tool': {
          const phase = ev.phase === 'end' ? 'end' : 'start';
          const name = typeof ev.name === 'string' ? ev.name : '工具';
          const targetFile = typeof ev.targetFile === 'string' ? ev.targetFile : undefined;
          const summary = typeof ev.summary === 'string' ? ev.summary : undefined;
          if (phase === 'start') {
            updateLiveStatus(
              targetFile ? `正在处理 ${targetFile}…` : `正在调用「${name}」…`
            );
          } else if (summary) {
            updateLiveStatus(summary.length > 34 ? `${summary.slice(0, 34)}…` : summary);
          }
          break;
        }
        case 'chat:done': {
          const fullText = typeof ev.fullText === 'string' ? ev.fullText : undefined;
          const metrics = normalizeMetrics(ev.metrics);
          const timeline = normalizeTimeline(ev.timeline);
          setIsStreaming(false);
          setLiveStatus(null);
          activeTurnIdRef.current = null;
          onRunningStateChange?.(node.sessionId, false, effectiveAgentId);
          onUpdateNode({ botStatus: 'idle' });
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === 'assistant') {
              return [
                ...prev.slice(0, -1),
                {
                  ...last,
                  content: fullText !== undefined && fullText.length > 0 ? fullText : last.content,
                  ...(metrics ? { metrics } : {}),
                  ...(timeline ? { timeline } : {}),
                  streaming: false,
                },
              ];
            }
            if (fullText) {
              return [
                ...prev,
                {
                  id: `asst_${Date.now().toString(36)}`,
                  role: 'assistant',
                  content: fullText,
                  ...(metrics ? { metrics } : {}),
                  ...(timeline ? { timeline } : {}),
                  createdAt: new Date().toISOString(),
                  streaming: false,
                },
              ];
            }
            return prev;
          });
          break;
        }
        case 'chat:error': {
          const errMsg = typeof ev.message === 'string' ? ev.message : '生成中断或发生异常';
          setIsStreaming(false);
          setLiveStatus(null);
          activeTurnIdRef.current = null;
          onRunningStateChange?.(node.sessionId, false, effectiveAgentId);
          onUpdateNode({ botStatus: 'error' });
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === 'assistant' && last.streaming) {
              return [...prev.slice(0, -1), { ...last, error: errMsg, streaming: false }];
            }
            return [
              ...prev,
              {
                id: `err_${Date.now().toString(36)}`,
                role: 'assistant',
                content: '',
                error: errMsg,
                createdAt: new Date().toISOString(),
                streaming: false,
              },
            ];
          });
          break;
        }
      }
    });
  }, [effectiveAgentId, node.sessionId, onRunningStateChange, onUpdateNode, updateLiveStatus]);

  const dispatchMessage = useCallback(
    async (text: string, attachments?: Attachment[], pointTarget?: PointTarget | null) => {
      const clean = text.trim();
      if (!clean && !(attachments && attachments.length > 0)) return;
      if (isStreaming) return;

      let sid = sessionIdRef.current;
      if (!sid) {
        try {
          const created = await createSession(resolvedTitle || 'Bot 对话');
          sid = created.id;
          sessionIdRef.current = sid;
          onUpdateNode({ sessionId: sid, chatOpen: true, botStatus: 'running' });
        } catch (err) {
          onToast?.(err instanceof Error ? err.message : '创建会话失败');
          return;
        }
      } else {
        onUpdateNode({ chatOpen: true, botStatus: 'running' });
      }

      const nowIso = new Date().toISOString();
      const userMsg: ChatMessage = {
        id: `usr_${Date.now().toString(36)}`,
        role: 'user',
        content: clean,
        ...(attachments?.length ? { attachments } : {}),
        createdAt: nowIso,
      };
      const placeholderAsst: ChatMessage = {
        id: `asst_${Date.now().toString(36)}_wait`,
        role: 'assistant',
        content: '',
        createdAt: nowIso,
        streaming: true,
      };
      setMessages((prev) => [...prev, userMsg, placeholderAsst]);
      setIsStreaming(true);
      updateLiveStatus('正在唤醒大脑思考…');
      onRunningStateChange?.(sid, true, effectiveAgentId);

      // 优先让后端按 agentId 解析人设 + 主/回退模型 + 独立记忆隔离作用域
      const targetProviderId = !effectiveAgentId ? node.providerId : undefined;
      const targetModelId = !effectiveAgentId ? node.modelId : undefined;
      const targetEffort = !effectiveAgentId ? node.effort : undefined;

      try {
        const res = (await sendChat({
          sessionId: sid,
          text: clean,
          ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
          ...(attachments?.length ? { attachments: serializeAttachments(attachments) } : {}),
          ...(pointTarget ? { pointTarget } : {}),
          ...(wiredContext.nodes?.length || wiredContext.scopeKeys?.length ? { wiredContext } : {}),
          ...(targetProviderId ? { providerId: targetProviderId } : {}),
          ...(targetModelId ? { model: targetModelId } : {}),
          ...(targetEffort ? { effort: targetEffort } : {}),
        })) as { turnId?: string } | null;
        if (res?.turnId) activeTurnIdRef.current = res.turnId;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : '发送消息失败';
        setIsStreaming(false);
        setLiveStatus(null);
        onRunningStateChange?.(sid, false, effectiveAgentId);
        onUpdateNode({ botStatus: 'error' });
        setMessages((prev) => [
          ...prev.slice(0, -1),
          {
            ...placeholderAsst,
            error: errMsg,
            streaming: false,
          },
        ]);
      }
    },
    [
      effectiveAgentId,
      isStreaming,
      node.effort,
      node.modelId,
      node.providerId,
      onRunningStateChange,
      onToast,
      onUpdateNode,
      resolvedTitle,
      updateLiveStatus,
      wiredContext,
    ]
  );

  // 响应来自底部召唤栏的定向派发消息
  useEffect(() => {
    if (!pendingDispatch || consumedIdRef.current === pendingDispatch.id) return;
    consumedIdRef.current = pendingDispatch.id;
    onConsumeDispatch?.();
    void dispatchMessage(pendingDispatch.text, pendingDispatch.attachments, pendingDispatch.pointTarget);
  }, [pendingDispatch, onConsumeDispatch, dispatchMessage]);

  const handleStop = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await stopChat(sid);
    } catch (err) {
      onToast?.(
        err instanceof Error ? `停止生成失败：${err.message}` : '停止生成失败，任务可能仍在运行，请重试'
      );
      return;
    }
    setIsStreaming(false);
    setLiveStatus(null);
    activeTurnIdRef.current = null;
    onRunningStateChange?.(sid, false, effectiveAgentId);
    onUpdateNode({ botStatus: 'idle' });
    setMessages((prev) => prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)));
  }, [effectiveAgentId, onRunningStateChange, onToast, onUpdateNode]);

  const isRunningVisual = isStreaming || node.botStatus === 'running';
  const isErrorVisual = node.botStatus === 'error';
  const wiredCount = wiredContext.nodes?.length ?? 0;
  // 若初始母版静态演示运行态且尚无实时事件，保留节点自身的演示进展文案；待命时展示定位副标
  const displaySubtitleText =
    isStreaming && liveStatus
      ? liveStatus.text
      : isRunningVisual && !isStreaming && node.subtitle
        ? node.subtitle
        : resolvedIdleSubtitle;
  const displaySubtitleKey = isStreaming && liveStatus ? `live_${liveStatus.key}` : `idle_${displaySubtitleText}`;

  const ctaLabel = isRunningVisual
    ? '生成中…'
    : isErrorVisual
      ? '查看异常'
      : chatOpen
        ? '收起对话'
        : '展开对话';

  return (
    <CanvasGlassSurface
      zoom={effectiveZoom}
      moving={effectiveMoving}
      className="relative"
      style={{ width: `${node.w}px`, minHeight: `${node.h}px` }}
    >
      {/* Bot 一等苹果 24px 柔圆角活卡片 */}
      <div
        data-selected={selected ? 'true' : undefined}
        data-testid={`canvas-bot-card-${node.id}`}
        onPointerDown={(e) => {
          downPosRef.current = { x: e.clientX, y: e.clientY };
          onFocusNode();
          onStartDrag(e);
        }}
        onClick={(e) => {
          e.stopPropagation();
          if ((e.target as HTMLElement | null)?.closest('button, [role="toolbar"]')) return;
          const down = downPosRef.current;
          if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
          onUpdateNode({ chatOpen: !chatOpen });
        }}
        className={`canvas-apple-card group relative flex w-full cursor-grab flex-col justify-between px-5 pt-4.5 pb-4 active:cursor-grabbing ${
          isRunningVisual ? 'bot-card-running' : 'canvas-apple-card-hero'
        }`}
        style={{ minHeight: `${node.h}px` }}
      >
        {/* 右上轻巧悬停动作胶囊 */}
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          role="toolbar"
          aria-label="Bot 卡片操作"
          className="sticky-floating-bar absolute top-3 right-3 z-20 inline-flex items-center gap-0.5 rounded-full p-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
        >
          <button
            type="button"
            onClick={() => onUpdateNode({ chatOpen: !chatOpen })}
            title={chatOpen ? '收起对话舱' : '展开对话舱'}
            aria-label={chatOpen ? '收起对话舱' : '展开对话舱'}
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <MessageSquare className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onRemoveNode}
            title="从画布移除"
            aria-label="移除 Bot 卡片"
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[rgba(255,59,48,0.12)] hover:text-[var(--status-danger)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* 上半区：柔雾活体头像 + 名称 + 状态文案 */}
        <div className="flex items-center gap-3.5 pr-8">
          <div className="relative shrink-0">
            <BotLiveAvatar
              avatarKind={resolvedAvatarKind}
              avatarPreset={resolvedAvatarPreset}
              avatarBlobUrl={resolvedAvatarBlobUrl}
              accentTint={resolvedAccentTint}
              breathingMotion={resolvedBreathing}
              legacyVariant={node.avatarVariant}
              name={resolvedTitle}
              size={54}
              activeDot={false}
            />
            <span
              aria-hidden="true"
              className={`absolute -right-0.5 -bottom-0.5 h-3.5 w-3.5 rounded-full border-[2.5px] border-[var(--surface-card)] ${
                isRunningVisual
                  ? 'bot-dot-breathing bg-[var(--accent-blue)]'
                  : isErrorVisual
                    ? 'bg-[var(--status-danger)]'
                    : 'bg-[var(--status-ok)]'
              }`}
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15.5px] leading-[1.3] font-[660] tracking-[-0.015em] text-[var(--text-primary)]">
              {resolvedTitle}
            </div>
            <p
              key={displaySubtitleKey}
              className={`bot-island-status-enter mt-1 line-clamp-2 text-[12.5px] leading-[1.45] ${
                isRunningVisual ? 'text-[var(--text-primary)]/85' : 'text-[var(--text-secondary)]'
              }`}
            >
              {displaySubtitleText}
            </p>
          </div>
        </div>

        {/* 下半区：柔和发丝分割 + 左侧绑定模型轻胶囊 + 右侧交互按钮 */}
        <div className="mt-4 flex items-center justify-between gap-2 border-t border-[var(--hairline)] pt-3">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              title={`当前绑定模型：${resolvedModelLabel}`}
              className="sticky-floating-bar inline-flex max-w-[178px] items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)]"
            >
              <ModelVendorGlyph
                label={resolvedModelLabel}
                modelId={agent?.model}
                providerId={agent?.providerId}
                className="h-3.5 w-3.5 shrink-0"
              />
              <span className="truncate">{resolvedModelLabel}</span>
            </span>
            {agent?.memoryIsolated !== false && (
              <span
                title={`已绑定专属隔离记忆胶囊（${agent?.memoryScopeKey || '独立作用域'}）`}
                className="inline-flex shrink-0 items-center text-[var(--status-ok)] opacity-85"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
              </span>
            )}
            {wiredCount > 0 && (
              <span
                title={`已通过连线接收 ${wiredCount} 个上游节点上下文`}
                className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--text-tertiary)]"
              >
                <Link2 className="h-3 w-3" />
                <span className="tabular-nums">{wiredCount}</span>
              </span>
            )}
          </div>

          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onUpdateNode({ chatOpen: !chatOpen });
            }}
            className={`btn-press inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-[12px] font-semibold transition-colors ${
              isRunningVisual
                ? 'bg-[var(--accent-blue)] text-white shadow-xs'
                : isErrorVisual
                  ? 'bg-[var(--status-danger-soft)] text-[var(--status-danger)]'
                  : 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)] hover:brightness-95'
            }`}
          >
            <span>{ctaLabel}</span>
            {!isRunningVisual && !isErrorVisual && !chatOpen && <ArrowRight className="h-3 w-3" />}
          </button>
        </div>
      </div>

      {/* 卡片旁可自由拖拽/一键收折的 24px 苹果圆角「对话舱」（外层仅驱动 GPU 拖拽位移） */}
      {chatPresence.mounted && (
        <div
          onPointerDown={(e) => {
            e.stopPropagation();
            onFocusNode();
          }}
          onWheelCapture={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          style={{
            transform: `translate3d(${chatOffset.dx}px, ${chatOffset.dy}px, 0)`,
          }}
          className="absolute top-0 left-[calc(100%+14px)] z-40"
        >
          <div
            data-leaving={chatPresence.leaving ? 'true' : undefined}
            data-testid={`canvas-bot-chat-${node.id}`}
            className="canvas-apple-card bot-chat-popover flex h-[412px] w-[380px] flex-col overflow-hidden"
          >
            {/* 可拖拽柔和标题栏 */}
            <div
              onPointerDown={(e) => {
                if ((e.target as HTMLElement | null)?.closest('button, [data-glass-host]')) return;
                e.stopPropagation();
                chatDragRef.current = {
                  startX: e.clientX,
                  startY: e.clientY,
                  origDx: chatOffset.dx,
                  origDy: chatOffset.dy,
                };
                setDraggingChat(true);
              }}
              className={`flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-3 select-none ${
                draggingChat ? 'cursor-grabbing' : 'cursor-grab'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <BotLiveAvatar
                  avatarKind={resolvedAvatarKind}
                  avatarPreset={resolvedAvatarPreset}
                  avatarBlobUrl={resolvedAvatarBlobUrl}
                  accentTint={resolvedAccentTint}
                  breathingMotion={false}
                  legacyVariant={node.avatarVariant}
                  name={resolvedTitle}
                  size={24}
                />
                <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                  {resolvedTitle}
                </span>
                {agent?.memoryIsolated !== false && (
                  <span
                    title={`已绑定专属隔离记忆胶囊（${agent?.memoryScopeKey || '独立作用域'}）`}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)]"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    <span>独立记忆</span>
                  </span>
                )}
                {wiredCount > 0 && (
                  <span className="tabular-nums inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                    <Link2 className="h-2.5 w-2.5" />
                    <span>{wiredCount}</span>
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <span
                  title="按住标题栏可拖动对话舱位置"
                  className="flex h-6 w-6 items-center justify-center text-[var(--text-tertiary)] opacity-60"
                >
                  <GripHorizontal className="h-3.5 w-3.5" />
                </span>
                <button
                  type="button"
                  onClick={() => onUpdateNode({ chatOpen: false })}
                  title="收起对话舱"
                  aria-label="收起对话卡"
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div
              data-canvas-scrollable="true"
              className="porcelain-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3"
            >
              {messages.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center px-4 text-center">
                  <BotLiveAvatar
                    avatarKind={resolvedAvatarKind}
                    avatarPreset={resolvedAvatarPreset}
                    avatarBlobUrl={resolvedAvatarBlobUrl}
                    accentTint={resolvedAccentTint}
                    breathingMotion={resolvedBreathing}
                    legacyVariant={node.avatarVariant}
                    name={resolvedTitle}
                    size={44}
                  />
                  <p className="mt-3 text-[13.5px] font-medium text-[var(--text-primary)]">
                    直接给 {resolvedTitle} 下达指令
                  </p>
                  <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-tertiary)]">
                    自动携带专属人设、{agent?.memoryIsolated !== false ? '隔离记忆胶囊' : '空间记忆'}与连线上下文；拖动标题栏可移动，用完一键收起。
                  </p>
                </div>
              ) : (
                <MessageStream
                  messages={messages}
                  buildPhase="idle"
                  compact
                  onOpenLightbox={onOpenLightbox}
                />
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (isStreaming) {
                  void handleStop();
                  return;
                }
                const val = input.trim();
                if (!val) return;
                setInput('');
                void dispatchMessage(val);
              }}
              className="flex shrink-0 items-center gap-2 border-t border-[var(--hairline)] bg-[var(--surface-card)]/85 px-3.5 py-2.5"
            >
              <div ref={chatInputWrapRef} className="min-w-0 flex-1">
                <GlassInput
                  size="sm"
                  clearable={false}
                  value={input}
                  onValueChange={(next) => setInput(next)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      onUpdateNode({ chatOpen: false });
                    }
                  }}
                  placeholder={`对 ${resolvedTitle} 说点什么…`}
                  className="!w-full"
                />
              </div>
              {isStreaming ? (
                <GlassButton
                  type="submit"
                  size="sm"
                  material="tinted"
                  pull={false}
                  title="停止生成"
                  aria-label="停止生成"
                  className="!h-8 !w-8 !px-0 bg-[var(--accent-blue)] text-white"
                >
                  <Square className="h-3 w-3 fill-current" />
                </GlassButton>
              ) : (
                <GlassButton
                  type="submit"
                  size="sm"
                  material="tinted"
                  pull={false}
                  disabled={!input.trim()}
                  title="发送"
                  aria-label="发送消息"
                  className="!h-8 !w-8 !px-0 bg-[var(--accent-blue)] text-white"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </GlassButton>
              )}
            </form>
          </div>
        </div>
      )}
    </CanvasGlassSurface>
  );
}
