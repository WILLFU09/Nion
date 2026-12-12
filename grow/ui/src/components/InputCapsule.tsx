import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  ChevronDown,
  Crop,
  FileText,
  Paperclip,
  Plus,
  Settings2,
  Sparkles,
  Square,
  Undo2,
  Users,
  Wand2,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  RailDivider,
  RailPanel,
  RailSectionHeader,
} from '@/lib/glass';
import { extractClipboardFiles } from '../lib/api';
import { ModelVendorGlyph, extractPureModelLabel } from '../lib/modelDisplay';
import { EFFORT_LABELS, formatCountdownShort } from '../lib/modelFamilies';
import type { AnchorRect } from './ModelPickerPopover';
import type { Attachment, BuildPhase, EffortLevel, PointTarget, UsageReport } from '../lib/types';

export type SlashCommandId = 'new' | 'revert' | 'agents' | 'snip' | 'models';

interface SlashCommandItem {
  id: SlashCommandId;
  cmd: string;
  label: string;
  desc: string;
  icon: React.ComponentType<{ className?: string }>;
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  { id: 'new', cmd: '/new', label: '开启新对话', desc: '清空当前上下文，开启全新对话', icon: Plus },
  { id: 'revert', cmd: '/revert', label: '回退上一步', desc: '还原上一轮代码与输入草稿', icon: Undo2 },
  { id: 'agents', cmd: '/agents', label: '切换多 Agent 协同', desc: '开启或关闭多专家并行会诊', icon: Users },
  { id: 'snip', cmd: '/snip', label: '框选屏幕截图', desc: '截取桌面任意区域放入对话（Alt+Shift+S）', icon: Crop },
  { id: 'models', cmd: '/models', label: '打开模型配置', desc: '管理 4 大通道密钥与连接测速', icon: Settings2 },
];

export interface InputCapsuleProps {
  value: string;
  onChange: (value: string) => void;
  attachments: Attachment[];
  onAddFiles: (files: FileList | File[]) => void;
  onRemoveAttachment: (id: string) => void;
  onPreviewImage?: (att: Attachment) => void;
  pointTarget: PointTarget | null;
  onClearPointTarget: () => void;
  isStreaming: boolean;
  streamingLabel?: string;
  buildPhase: BuildPhase;
  contextPct?: number | null;
  contextTooltip?: string;
  capturingScreen?: boolean;
  onStartScreenCapture?: () => void;
  multiAgentEnabled?: boolean;
  selectedAgentCount?: number;
  onToggleMultiAgent?: () => void;
  onOpenAgentTeam?: () => void;
  embedded?: boolean;
  activeModelLabel?: string;
  activeEffort?: EffortLevel;
  activeBrainLabel?: string;
  usage?: UsageReport | null;
  onOpenModelPicker?: (rect: AnchorRect) => void;
  onCycleEffort?: () => void;
  onOpenModelConfig?: () => void;
  onSlashCommand?: (cmd: SlashCommandId) => void;
  disabled?: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  onSend: () => void;
  onSteer: () => void;
  onCancel: () => void;
}

const CONTEXT_RING_R = 5.2;
const CONTEXT_RING_C = 2 * Math.PI * CONTEXT_RING_R;

export function InputCapsule({
  value,
  onChange,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  onPreviewImage,
  pointTarget,
  onClearPointTarget,
  isStreaming,
  streamingLabel,
  buildPhase,
  contextPct,
  contextTooltip,
  capturingScreen = false,
  onStartScreenCapture,
  multiAgentEnabled = false,
  selectedAgentCount = 0,
  onToggleMultiAgent,
  onOpenAgentTeam,
  embedded = false,
  activeModelLabel,
  activeEffort = 'high',
  activeBrainLabel,
  usage = null,
  onOpenModelPicker,
  onCycleEffort,
  onOpenModelConfig,
  onSlashCommand,
  disabled,
  inputRef,
  onSend,
  onSteer,
  onCancel,
}: InputCapsuleProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef ?? internalRef;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [focused, setFocused] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const [sendSeq, setSendSeq] = useState(0);

  const slashQuery = useMemo(() => {
    if (!value.startsWith('/') || value.includes(' ') || value.includes('\n')) return null;
    return value.slice(1).toLowerCase();
  }, [value]);

  const slashMatches = useMemo(() => {
    if (slashQuery === null || slashDismissed) return [];
    return SLASH_COMMANDS.filter(
      (c) =>
        c.cmd.slice(1).includes(slashQuery) ||
        c.label.toLowerCase().includes(slashQuery)
    );
  }, [slashQuery, slashDismissed]);

  const slashOpen = slashMatches.length > 0 && Boolean(onSlashCommand);

  useEffect(() => {
    setSlashDismissed(false);
    setSlashIdx(0);
  }, [slashQuery]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    const scrollH = el.scrollHeight;
    const clampedH = Math.min(176, Math.max(30, scrollH));
    el.style.height = `${clampedH}px`;
    el.style.overflowY = scrollH > 176 ? 'auto' : 'hidden';
  }, [value, textareaRef]);

  const hasContent = value.trim().length > 0 || attachments.length > 0;
  const imageAttachments = attachments.filter((a) => a.kind === 'image' && (a.url || a.dataUrl));
  const fileAttachments = attachments.filter((a) => !(a.kind === 'image' && (a.url || a.dataUrl)));

  const executeSlash = (item: SlashCommandItem) => {
    onChange('');
    setSlashDismissed(true);
    onSlashCommand?.(item.id);
  };

  const triggerSend = () => {
    if (disabled || !hasContent) return;
    onSend();
    setSendSeq((n) => n + 1);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (slashOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        const picked = slashMatches[Math.min(slashIdx, slashMatches.length - 1)];
        if (picked) executeSlash(picked);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (disabled) return;
      if (isStreaming) {
        if (value.trim().length > 0) onSteer();
      } else if (hasContent) {
        triggerSend();
      }
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      onAddFiles(files);
    }
  };

  const statusText =
    buildPhase === 'healing'
      ? '自动修复中'
      : buildPhase === 'building'
        ? '编译校验中'
        : isStreaming
          ? streamingLabel || '思考中'
          : null;

  const placeholder = isStreaming
    ? '随时补充，或直接换个要求…'
    : pointTarget
      ? `说说想怎么改造「${pointTarget.title}」…`
      : multiAgentEnabled
        ? '说说你的目标，由多位专家并行分析并落盘…'
        : '说说你想做什么，输入 / 查看快捷指令…';

  const hasTopBar =
    multiAgentEnabled ||
    Boolean(pointTarget) ||
    imageAttachments.length > 0 ||
    fileAttachments.length > 0;

  const showContextRing = typeof contextPct === 'number' && contextPct > 0;
  const ringRatio = showContextRing ? Math.min(1, Math.max(0.01, contextPct / 100)) : 0;
  const ringDashOffset = CONTEXT_RING_C * (1 - ringRatio);
  const ringWarn = showContextRing && contextPct >= 80;

  const fiveHourPct = usage?.fiveHourPct ?? null;
  const weeklyPct = usage?.weeklyPct ?? null;
  const weeklyResetLabel =
    usage?.weeklyResetText ||
    (usage?.groups?.[0]?.weeklyResetText ?? null) ||
    formatCountdownShort(usage?.groups?.[0]?.weeklyResetsAt) ||
    '周额度';
  const showQuotaStrip = fiveHourPct !== null || weeklyPct !== null;
  const barPct = weeklyPct ?? fiveHourPct ?? 0;

  return (
    <div className={embedded ? 'relative w-full' : 'relative w-full max-w-[680px] px-4'}>
      {/* `/` 斜杠快捷指令精密轨道弹层 */}
      {slashOpen && (
        <div
          role="listbox"
          aria-label="快捷指令"
          className={`pop-surface absolute bottom-full z-40 mb-2 ${
            embedded ? 'inset-x-0' : 'inset-x-4'
          }`}
        >
          <RailPanel
            rivets
            elevated
            padded={false}
            className="overflow-hidden rounded-[20px]"
          >
            <RailSectionHeader
              eyebrow="SLASH COMMANDS"
              title="快捷指令"
              description="↑↓ 选择 · Enter 执行"
            />
            <div className="p-1.5">
              {slashMatches.map((item, idx) => {
                const Icon = item.icon;
                const active = idx === slashIdx;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setSlashIdx(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      executeSlash(item);
                    }}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors ${
                      active
                        ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
                      <span className="font-mono text-[12px] font-semibold text-[var(--text-primary)]">
                        {item.cmd}
                      </span>
                      <span className="truncate text-[12px] text-[var(--text-secondary)]">
                        {item.label}
                      </span>
                    </div>
                    <span className="hidden truncate text-[11px] text-[var(--text-tertiary)] sm:inline">
                      {item.desc}
                    </span>
                  </button>
                );
              })}
            </div>
          </RailPanel>
        </div>
      )}

      <RailPanel
        rivets={!embedded}
        elevated={!embedded}
        padded={false}
        data-focused={focused ? 'true' : undefined}
        className={`${
          embedded ? 'rounded-[20px]' : 'rounded-[24px]'
        } transition-[border-color,box-shadow] duration-150 ${
          focused ? 'border-[var(--accent-blue)]/45' : ''
        }`}
        bodyClassName={embedded ? 'px-3 pt-2.5 pb-2' : 'px-3.5 pt-2.5 pb-2.5'}
      >
        {hasTopBar && (
          <div className="mb-2 space-y-2 px-0.5">
            {imageAttachments.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {imageAttachments.map((att) => {
                  const src = att.url || att.dataUrl || '';
                  return (
                    <div
                      key={att.id}
                      className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-xl border border-rail bg-[var(--surface-card)] shadow-xs"
                    >
                      <button
                        type="button"
                        onClick={() => onPreviewImage?.(att)}
                        title={`点击放大预览：${att.name}`}
                        className="relative block h-full w-full cursor-zoom-in focus:outline-none"
                      >
                        <img
                          src={src}
                          alt={att.name}
                          className="h-full w-full object-cover transition-transform duration-150 group-hover:scale-105"
                        />
                        {!att.uploading && (
                          <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition-[background-color,opacity] duration-150 group-hover:bg-black/22 group-hover:opacity-100">
                            <ZoomIn className="h-4 w-4 text-white drop-shadow" />
                          </span>
                        )}
                      </button>

                      {att.uploading && (
                        <div className="tabular-nums pointer-events-none absolute inset-0 flex items-center justify-center bg-black/48 text-[10.5px] font-medium text-white backdrop-blur-[1px]">
                          {Math.min(99, Math.max(5, Math.round(att.progress ?? 40)))}%
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemoveAttachment(att.id);
                        }}
                        aria-label={`移除 ${att.name}`}
                        className="btn-press absolute top-1 right-1 flex h-4.5 w-4.5 cursor-pointer items-center justify-center rounded-full bg-black/60 text-white opacity-90 hover:bg-black/80"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {(multiAgentEnabled || pointTarget || fileAttachments.length > 0) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {multiAgentEnabled && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-blue)]/25 bg-[var(--accent-blue-soft)] py-0.5 pr-1 pl-2 text-[12px] font-medium text-[var(--accent-blue)]">
                    <GlassBadge speed={0.35} tint={0.85} className="w-16! bg-[var(--accent-blue)]">
                      {`${Math.max(1, selectedAgentCount)} 专家`}
                    </GlassBadge>
                    <span>并行协同</span>
                    {onOpenAgentTeam && (
                      <GlassButton
                        size="sm"
                        material="clear"
                        pull={false}
                        onClick={onOpenAgentTeam}
                        className="h-6! px-2.5! text-[11px]!"
                      >
                        编队设置
                      </GlassButton>
                    )}
                    {onToggleMultiAgent && (
                      <button
                        type="button"
                        onClick={onToggleMultiAgent}
                        aria-label="关闭多 Agent 协同模式"
                        className="cursor-pointer rounded-full p-0.5 hover:bg-[rgba(0,102,204,0.12)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                )}

                {pointTarget && (
                  <span className="inline-flex max-w-[260px] items-center gap-1 rounded-full border border-[var(--accent-blue)]/25 bg-[var(--accent-blue-soft)] py-0.5 pr-1.5 pl-2.5 text-[12px] font-medium text-[var(--accent-blue)]">
                    <Wand2 className="h-3 w-3 shrink-0" />
                    <span className="truncate">@{pointTarget.title}</span>
                    <button
                      type="button"
                      onClick={onClearPointTarget}
                      aria-label="移除改造目标"
                      className="ml-0.5 cursor-pointer rounded-full p-0.5 hover:bg-[rgba(0,102,204,0.12)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}

                {fileAttachments.map((att) => (
                  <span
                    key={att.id}
                    className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-rail bg-black/[0.03] py-0.5 pr-1.5 pl-2.5 text-[12px] text-[var(--text-primary)] dark:bg-white/[0.05]"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                    <span className="truncate">{att.name}</span>
                    <button
                      type="button"
                      onClick={() => onRemoveAttachment(att.id)}
                      aria-label={`移除 ${att.name}`}
                      className="cursor-pointer rounded-full p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 输入正文区（严格中文输入法 isComposing 保护 + 多行自适应） */}
        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          className="porcelain-scroll block max-h-[176px] min-h-[32px] w-full resize-none bg-transparent px-1 py-1 text-[14px] leading-[22px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
        />

        <RailDivider className="my-1.5" />

        {/* 胶囊内底行 WebGL2 液态玻璃微控 */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <GlassButtonGroup size="sm" material="clear" tempo="quick" aria-label="输入舱辅助工具">
              {onToggleMultiAgent && (
                <GlassButtonGroupItem
                  reveal="协同"
                  title={multiAgentEnabled ? '关闭多 Agent 并行协同' : '开启多 Agent 并行协同'}
                  aria-pressed={multiAgentEnabled}
                  onClick={onToggleMultiAgent}
                  className={multiAgentEnabled ? 'text-[var(--accent-blue)]!' : ''}
                >
                  <Users className="h-3.5 w-3.5" />
                </GlassButtonGroupItem>
              )}

              {onStartScreenCapture && (
                <GlassButtonGroupItem
                  reveal="截屏"
                  title="框选屏幕截图（Alt+Shift+S）"
                  disabled={capturingScreen}
                  onClick={onStartScreenCapture}
                >
                  <Crop className={`h-3.5 w-3.5 ${capturingScreen ? 'animate-pulse' : ''}`} />
                </GlassButtonGroupItem>
              )}

              <GlassButtonGroupItem
                reveal="附件"
                title="附加图片或文件"
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip className="h-3.5 w-3.5" />
              </GlassButtonGroupItem>
            </GlassButtonGroup>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  onAddFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />

            {statusText && (
              <GlassBadge speed={0.45} tint={0.82} className="w-20! bg-[var(--accent-blue)]">
                {statusText}
              </GlassBadge>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {activeModelLabel && onOpenModelPicker && (() => {
              const pureModelLabel = extractPureModelLabel(activeModelLabel) || activeModelLabel;
              return (
                <GlassButton
                  size="sm"
                  material="clear"
                  pull={false}
                  tempo="quick"
                  data-model-picker-trigger="true"
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    onOpenModelPicker({
                      left: rect.left,
                      right: rect.right,
                      top: rect.top,
                      bottom: rect.bottom,
                    });
                  }}
                  title={`切换模型与思考强度（当前：${activeModelLabel}）`}
                  className="max-w-[196px] px-3! text-[11.5px]! font-medium!"
                >
                  <ModelVendorGlyph label={pureModelLabel} className="h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 truncate">{pureModelLabel}</span>
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
                </GlassButton>
              );
            })()}

            {onCycleEffort && (
              <GlassButton
                size="sm"
                material="clear"
                pull={false}
                tempo="quick"
                onClick={onCycleEffort}
                title={`当前思考强度：${EFFORT_LABELS[activeEffort]}（点击快速切换低/中/高/超高）`}
                className="px-2.5! text-[11px]!"
              >
                {EFFORT_LABELS[activeEffort]}
              </GlassButton>
            )}

            {showContextRing && (
              <span
                title={
                  contextTooltip ||
                  `当前对话已占约 ${contextPct}% 上下文容量，可随时开启新对话`
                }
                className={`tabular-nums hidden items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] select-none sm:inline-flex ${
                  ringWarn ? 'text-[var(--status-warn)]' : 'text-[var(--text-tertiary)]'
                }`}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 14 14"
                  aria-hidden="true"
                  className="-rotate-90"
                >
                  <circle
                    cx="7"
                    cy="7"
                    r={CONTEXT_RING_R}
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity="0.18"
                    strokeWidth="1.5"
                  />
                  <circle
                    cx="7"
                    cy="7"
                    r={CONTEXT_RING_R}
                    fill="none"
                    stroke={ringWarn ? 'var(--status-warn)' : 'currentColor'}
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeDasharray={CONTEXT_RING_C}
                    strokeDashoffset={ringDashOffset}
                  />
                </svg>
                <span>{contextPct}%</span>
              </span>
            )}

            {isStreaming ? (
              <>
                {value.trim().length > 0 && (
                  <GlassButton
                    size="sm"
                    material="tinted"
                    pull={false}
                    title="发送补充说明（Enter）"
                    onClick={onSteer}
                    icon={<ArrowUp />}
                    iconPosition="start"
                    className="bg-[var(--accent-blue)] px-3! text-[11.5px]! text-white"
                  >
                    补充
                  </GlassButton>
                )}
                <GlassButton
                  size="sm"
                  material="tinted"
                  pull={false}
                  title="停止当前回应"
                  aria-label="停止当前回应"
                  onClick={onCancel}
                  className="w-8! px-0! bg-[var(--status-danger)] text-white"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                </GlassButton>
              </>
            ) : (
              <GlassActionButton
                size="sm"
                material="tinted"
                disabled={disabled || !hasContent}
                resetKey={sendSeq}
                resetAfter={360}
                pendingLabel="发送"
                successLabel="已发"
                onAction={triggerSend}
                title="发送（Enter）"
                aria-label="发送"
                className="bg-[var(--accent-blue)] text-white"
              >
                发送
              </GlassActionButton>
            )}
          </div>
        </div>
      </RailPanel>

      {/* 底栏通道与双窗口剩余额度微条 */}
      {(activeBrainLabel || showQuotaStrip) && (
        <div className="mt-1.5 flex items-center justify-between gap-2 px-2 text-[11px] text-[var(--text-tertiary)] select-none">
          <button
            type="button"
            onClick={onOpenModelConfig}
            className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 transition-colors hover:text-[var(--text-secondary)]"
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-ok)] opacity-75" />
            <span className="truncate">{activeBrainLabel || 'Antigravity'}</span>
          </button>

          {showQuotaStrip && (
            <div className="tabular-nums flex shrink-0 items-center gap-2">
              {fiveHourPct !== null && (
                <span className={fiveHourPct <= 20 ? 'text-[var(--status-warn)]' : ''}>
                  5小时 剩余 {fiveHourPct}%
                </span>
              )}
              {fiveHourPct !== null && weeklyPct !== null && (
                <span className="opacity-35">|</span>
              )}
              {weeklyPct !== null && (
                <span className={weeklyPct <= 20 ? 'text-[var(--status-warn)]' : ''}>
                  {weeklyResetLabel} 剩余 {weeklyPct}%
                </span>
              )}
              <span className="hidden h-1 w-7 overflow-hidden rounded-full bg-current/15 sm:inline-block">
                <span
                  className={`block h-full rounded-full ${
                    barPct <= 20 ? 'bg-[var(--status-warn)]' : 'bg-current/55'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(4, barPct))}%` }}
                />
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
