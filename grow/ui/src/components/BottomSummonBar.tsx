import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  Cpu,
  FileText,
  Image as ImageIcon,
  Loader2,
  Plus,
  Sparkles,
  Square,
  Wand2,
  X,
} from 'lucide-react';
import {
  GlassBadge,
  GlassButton,
  GlassInput,
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTrigger,
  RailDivider,
  RailPanel,
  RailSectionHeader,
} from '@/lib/glass';
import { uploadBlob } from '../lib/api';
import type { Attachment, PointTarget } from '../lib/types';
import { usePresence } from '../lib/usePresence';

export interface RouteTargetOption {
  /** 'auto'（唯一默认主脑）、画布内 bot node id，或 'agent:<agentId>'（工坊专精 Bot） */
  id: string;
  label: string;
  subtitle?: string;
  badge?: string;
  group?: 'primary' | 'canvas_bot' | 'studio_bot';
}

export type InspirationActionKind = 'habit' | 'kanban' | 'summon_bot';

export interface BottomSummonBarProps {
  visible?: boolean;
  routeOptions: RouteTargetOption[];
  selectedRouteId: string;
  onSelectRoute: (id: string) => void;
  primaryBrainLabel?: string;
  isRunning: boolean;
  showInspirationPills?: boolean;
  undoHostRef?: React.Ref<HTMLDivElement>;
  onTriggerInspiration?: (kind: InspirationActionKind) => void;
  pointTarget?: PointTarget | null;
  onClearPointTarget?: () => void;
  externalDraft?: { id: string; text: string; focus?: boolean } | null;
  onConsumeExternalDraft?: () => void;
  onDraftChange?: (hasDraft: boolean) => void;
  onSubmit: (payload: {
    text: string;
    routeId: string;
    attachments: Attachment[];
    pointTarget?: PointTarget | null;
  }) => boolean | void;
  onStop: () => void;
  onDropImageToCanvas?: (att: Attachment) => void;
  onNotify?: (msg: string) => void;
}

const INSPIRATION_PILLS: Array<{ kind: InspirationActionKind; label: string }> = [
  { kind: 'habit', label: '搭个习惯追踪' },
  { kind: 'kanban', label: '建个轻量看板' },
  { kind: 'summon_bot', label: '召唤专精 Bot' },
];

export function BottomSummonBar({
  visible = true,
  routeOptions,
  selectedRouteId,
  onSelectRoute,
  primaryBrainLabel,
  isRunning,
  showInspirationPills = false,
  undoHostRef,
  onTriggerInspiration,
  pointTarget = null,
  onClearPointTarget,
  externalDraft = null,
  onConsumeExternalDraft,
  onDraftChange,
  onSubmit,
  onStop,
  onDropImageToCanvas,
  onNotify,
}: BottomSummonBarProps) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [routeMenuOpen, setRouteMenuOpen] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);

  const inputWrapRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const consumedDraftIdRef = useRef<string | null>(null);

  const pillsVisible = Boolean(showInspirationPills && !pointTarget && attachments.length === 0);
  const pillsPresence = usePresence(pillsVisible, 160);

  const currentRoute =
    routeOptions.find((r) => r.id === selectedRouteId) ??
    routeOptions[0] ?? {
      id: 'auto',
      label: '唯一主脑',
      subtitle: primaryBrainLabel || '默认主脑零门槛直连',
      group: 'primary',
    };

  const primaryOption = useMemo(
    () => routeOptions.find((r) => r.id === 'auto' || r.group === 'primary') ?? currentRoute,
    [routeOptions, currentRoute]
  );

  const specialistOptions = useMemo(
    () => routeOptions.filter((r) => r.id !== primaryOption.id),
    [routeOptions, primaryOption.id]
  );

  const focusInputField = () => {
    const el = inputWrapRef.current?.querySelector<HTMLInputElement>('input');
    el?.focus();
  };

  // 当锁定 @点我微调 目标时自动聚焦底部输入框并关闭路由菜单
  useEffect(() => {
    if (!visible) {
      setFocused(false);
      setRouteMenuOpen(false);
      return;
    }
    if (!pointTarget) return;
    setRouteMenuOpen(false);
    const t = window.setTimeout(() => focusInputField(), 25);
    return () => window.clearTimeout(t);
  }, [pointTarget, visible]);

  // 响应外部一键填入（如点击灵感胶囊或微调提示）
  useEffect(() => {
    if (!visible || !externalDraft || consumedDraftIdRef.current === externalDraft.id) return;
    consumedDraftIdRef.current = externalDraft.id;
    setText(externalDraft.text);
    onDraftChange?.(Boolean(externalDraft.text.trim()));
    onConsumeExternalDraft?.();
    if (externalDraft.focus !== false) {
      window.setTimeout(focusInputField, 20);
    }
  }, [externalDraft, onConsumeExternalDraft, onDraftChange, visible]);

  // 全局 Esc 解除 @点我微调 锁定（严格保护中文输入法 isComposing）
  useEffect(() => {
    if (!visible || !pointTarget || !onClearPointTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClearPointTarget();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pointTarget, onClearPointTarget, visible]);

  const handleTextChange = (nextVal: string) => {
    setText(nextVal);
    onDraftChange?.(Boolean(nextVal.trim()));
  };

  const isLiveWidgetPointMode = pointTarget?.nodeKind === 'live_widget';

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    if (isLiveWidgetPointMode) {
      onNotify?.('当前处于活组件微调模式，暂不支持上传附件；按 Esc 解除锁定后可向主脑或 Bot 发送文件');
      return;
    }
    setUploading(true);
    try {
      const next: Attachment[] = [];
      for (const file of Array.from(files)) {
        const meta = await uploadBlob(file, file.name);
        const isImg = file.type.startsWith('image/');
        const att: Attachment = {
          id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          kind: isImg ? 'image' : 'file',
          name: meta.name || file.name,
          url: meta.url,
          hash: meta.hash,
          mimeType: meta.mimeType,
          size: meta.size,
        };
        next.push(att);
      }
      setAttachments((prev) => [...prev, ...next]);
      if (next.length > 0) {
        onNotify?.(`已上传 ${next.length} 个文件到本地去重附件库`);
      }
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '上传附件失败');
    } finally {
      setUploading(false);
    }
  };

  const handleSend = (): boolean => {
    if (isRunning) {
      onStop();
      return true;
    }
    const clean = text.trim();
    if (!clean && attachments.length === 0) return false;
    if (isLiveWidgetPointMode && attachments.length > 0) {
      onNotify?.('活组件微调暂不支持携带附件，请先移除下方附件或按 Esc 解除锁定后再发送');
      return false;
    }
    const accepted = onSubmit({
      text: clean,
      routeId: currentRoute.id,
      attachments,
      pointTarget,
    });
    if (accepted === false) return false;
    setText('');
    onDraftChange?.(false);
    setAttachments([]);
    return true;
  };

  const isPrimaryBrainSelected = currentRoute.id === 'auto';
  const lockedBotLabel = isPrimaryBrainSelected ? '主脑' : currentRoute.label;

  return (
    <div
      data-glass-skip={!visible ? '' : undefined}
      onPointerDown={(e) => e.stopPropagation()}
      className={`pointer-events-none fixed right-0 bottom-5 left-0 z-30 flex-col items-center px-3 sm:px-5 ${visible ? 'flex' : 'hidden'}`}
    >
      <div ref={undoHostRef} className="max-w-full" />
      {/* 白纸起点态：底栏正上方 3 颗 WebGL2 Liquid Glass 灵感胶囊 */}
      {pillsPresence.mounted && onTriggerInspiration && (
        <div
          data-testid="inspiration-pills-row"
          data-leaving={pillsPresence.leaving ? 'true' : undefined}
          className="inspiration-pill-row pointer-events-auto mb-2.5 flex flex-wrap items-center justify-center gap-2"
        >
          {INSPIRATION_PILLS.map((pill) => (
            <GlassButton
              key={pill.kind}
              size="sm"
              material="tinted"
              pull={false}
              tempo="quick"
              data-testid={`inspiration-pill-${pill.kind}`}
              onClick={() => onTriggerInspiration(pill.kind)}
              className="border border-rail bg-[var(--surface-card)] text-[12.5px]!"
            >
              {pill.label}
            </GlassButton>
          ))}
        </div>
      )}

      {/* 已上传附件精密轨道预览胶囊条 */}
      {attachments.length > 0 && (
        <div className="pointer-events-auto mb-2 flex max-w-[660px] flex-wrap items-center justify-center gap-1.5">
          {attachments.map((att) => (
            <div
              key={att.id}
              className="rail-surface inline-flex items-center gap-1.5 rounded-full py-1 pr-1.5 pl-3 text-[11.5px] text-[var(--text-primary)] shadow-xs"
            >
              {att.kind === 'image' ? (
                <ImageIcon className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
              ) : (
                <FileText className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              )}
              <span className="max-w-[148px] truncate">{att.name}</span>
              {att.kind === 'image' && onDropImageToCanvas && (
                <GlassButton
                  size="sm"
                  material="clear"
                  pull={false}
                  onClick={() => {
                    onDropImageToCanvas(att);
                    setAttachments((prev) => prev.filter((x) => x.id !== att.id));
                  }}
                  className="h-6! px-2! text-[10.5px]!"
                >
                  放白板
                </GlassButton>
              )}
              <button
                type="button"
                onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                aria-label="移除附件"
                className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 精密轨道铆钉底座 + WebGL2 液态玻璃输入召唤舱 */}
      <RailPanel
        rivets
        elevated
        padded={false}
        data-focused={focused || Boolean(pointTarget) ? 'true' : undefined}
        data-testid="bottom-summon-bar"
        className={`pointer-events-auto w-full max-w-[684px] rounded-[26px] transition-[border-color,box-shadow] duration-150 ${
          focused || pointTarget ? 'border-[var(--accent-blue)]/45' : ''
        }`}
        bodyClassName="flex flex-wrap items-center gap-2 p-2 min-[480px]:flex-nowrap"
      >
        {/* 左侧 + 上传图片/文件 */}
        <GlassButton
          size="md"
          material="tinted"
          pull={false}
          tempo="quick"
          disabled={uploading || isLiveWidgetPointMode}
          onClick={() => fileInputRef.current?.click()}
          title={
            isLiveWidgetPointMode
              ? '活组件微调模式暂不支持附带文件；按 Esc 解除锁定后可传图'
              : '上传图片或文件（走 SHA-256 去重附件库）'
          }
          aria-label="上传图片或文件"
          className="w-10! border border-rail bg-[var(--surface-card)] px-0!"
        >
          {uploading ? (
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-blue)]" />
          ) : (
            <Plus className="h-[18px] w-[18px]" />
          )}
        </GlassButton>

        {/* @点我微调精准锁定胶囊 OR 一主多专 WebGL2 路由选择胶囊 */}
        {pointTarget ? (
          <div
            data-testid="point-target-lock-chip"
            className="inline-flex h-10 min-w-0 max-w-[min(264px,calc(100%-3rem))] items-center gap-1.5 rounded-full border border-[var(--accent-blue)]/25 bg-[var(--accent-blue-soft)] pr-2 pl-3 text-[12px] font-semibold text-[var(--accent-blue)]"
          >
            <Wand2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              @{lockedBotLabel} · 微调「{pointTarget.title}」
            </span>
            {onClearPointTarget && (
              <button
                type="button"
                data-testid="clear-point-target-btn"
                onClick={onClearPointTarget}
                title="解除微调锁定（Esc）"
                aria-label="解除微调锁定"
                className="btn-press flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/15"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        ) : (
          <GlassPopover
            open={visible && routeMenuOpen}
            onOpenChange={setRouteMenuOpen}
            from="bottom"
            tempo="quick"
          >
            <GlassPopoverTrigger
              data-route-trigger="true"
              title={
                isPrimaryBrainSelected
                  ? `默认直连唯一主脑（${primaryBrainLabel || '全局默认引擎'}），点击可切换专精 Bot`
                  : `当前定向协作：@${currentRoute.label}，点击可切回唯一主脑或其他 Bot`
              }
              className="h-10! px-3.5! text-[12.5px]! font-semibold!"
            >
              {isPrimaryBrainSelected ? (
                <Cpu className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
              ) : (
                <Bot className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
              )}
              <span className="max-w-[108px] truncate">
                {isPrimaryBrainSelected ? '主脑直连' : `@${currentRoute.label}`}
              </span>
              <ChevronDown className="h-3 w-3 opacity-65" />
            </GlassPopoverTrigger>

            <GlassPopoverContent
              over="edge"
              side="top"
              align="start"
              sideOffset={10}
              className="w-[304px] p-1.5! text-[12.5px]"
            >
              <RailPanel
                rivets
                padded={false}
                className="overflow-hidden rounded-[20px] bg-transparent!"
              >
                <RailSectionHeader
                  eyebrow="一主多专架构"
                  title="默认主脑直连 · 专精 Bot 协同"
                  trailing={
                    <GlassBadge speed={0} tint={0.8} className="w-14! bg-[var(--accent-blue)]">
                      {isPrimaryBrainSelected ? '主脑' : '专精'}
                    </GlassBadge>
                  }
                />

                <div className="max-h-[280px] space-y-1 overflow-y-auto p-2 porcelain-scroll">
                  {/* 唯一主脑（零门槛默认直连） */}
                  <button
                    type="button"
                    onClick={() => {
                      onSelectRoute(primaryOption.id);
                      setRouteMenuOpen(false);
                    }}
                    className={`btn-press flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                      currentRoute.id === primaryOption.id
                        ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <Cpu className="h-4 w-4 shrink-0 text-[var(--accent-blue)]" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold">{primaryOption.label}</span>
                        <span className="shrink-0 rounded-full bg-[var(--accent-blue)]/12 px-1.5 py-0.2 text-[10px] font-medium text-[var(--accent-blue)]">
                          默认直连
                        </span>
                      </div>
                      {primaryOption.subtitle && (
                        <div className="truncate text-[10.5px] text-[var(--text-tertiary)]">
                          {primaryOption.subtitle}
                        </div>
                      )}
                    </div>
                    {currentRoute.id === primaryOption.id && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
                    )}
                  </button>

                  {specialistOptions.length > 0 && (
                    <>
                      <RailDivider label="按需切换专精 Bot" className="py-1" />
                      {specialistOptions.map((opt) => {
                        const active = opt.id === currentRoute.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => {
                              onSelectRoute(opt.id);
                              setRouteMenuOpen(false);
                            }}
                            className={`btn-press flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                              active
                                ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                                : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            <Sparkles className="h-3.5 w-3.5 shrink-0 opacity-80" />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-medium">@{opt.label}</span>
                                {opt.badge && (
                                  <span className="shrink-0 rounded-full border border-rail px-1.5 py-0.2 text-[10px] text-[var(--text-tertiary)]">
                                    {opt.badge}
                                  </span>
                                )}
                              </div>
                              {opt.subtitle && (
                                <div className="truncate text-[10.5px] text-[var(--text-tertiary)]">
                                  {opt.subtitle}
                                </div>
                              )}
                            </div>
                            {active && (
                              <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
                            )}
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>
              </RailPanel>
            </GlassPopoverContent>
          </GlassPopover>
        )}

        {/* 真 WebGL2 液态玻璃输入框（带液滴分裂清空按钮 + 严格中文输入法 isComposing 保护） */}
        <div ref={inputWrapRef} className="min-w-0 grow basis-[calc(100%-3rem)] min-[480px]:basis-0">
          <GlassInput
            size="md"
            material="tinted"
            clearable
            clearLabel="清空输入"
            shake={false}
            data-testid="bottom-summon-input"
            value={text}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onValueChange={(nextVal) => handleTextChange(nextVal)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape' && pointTarget && onClearPointTarget) {
                e.preventDefault();
                onClearPointTarget();
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={
              pointTarget
                ? `告诉${lockedBotLabel}想如何微调「${pointTarget.title}」…（Esc 解除）`
                : isPrimaryBrainSelected
                  ? `直接对主脑说话、搭小工具，或点左侧切换专精 Bot…`
                  : `向 @${currentRoute.label} 发送协作指令…`
            }
            className="w-full! border border-rail bg-[var(--surface-card)]"
          />
        </div>

        <GlassButton
          size="md"
          material="tinted"
          pull={false}
          data-testid="bottom-summon-submit"
          disabled={!isRunning && !text.trim() && attachments.length === 0}
          onClick={handleSend}
          title={isRunning ? '停止生成' : '发送指令（Enter）'}
          aria-label={isRunning ? '停止生成' : '发送指令'}
          className={`w-10! px-0! text-white ${isRunning ? 'bg-[var(--status-danger)]' : 'bg-[var(--accent-blue)]'}`}
        >
          {isRunning ? <Square className="h-3.5 w-3.5 fill-current" /> : <ArrowUp className="h-[18px] w-[18px]" />}
        </GlassButton>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={(e) => {
            void handleUploadFiles(e.target.files);
            e.target.value = '';
          }}
          className="hidden"
        />
      </RailPanel>
    </div>
  );
}
