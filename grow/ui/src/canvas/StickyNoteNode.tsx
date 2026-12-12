import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import type { StickyNode, StickyTone } from './types';

export const STICKY_TONE_STYLES: Record<
  StickyTone,
  { bg: string; border: string; shadow: string; label: string; dot: string; bullet: string }
> = {
  ivory: {
    bg: 'var(--sticky-ivory-bg)',
    border: 'var(--sticky-ivory-border)',
    shadow: 'var(--sticky-ivory-shadow)',
    label: '奶油黄',
    dot: '#FDE896',
    bullet: '#C28E1C',
  },
  warm: {
    bg: 'var(--sticky-warm-bg)',
    border: 'var(--sticky-warm-border)',
    shadow: 'var(--sticky-warm-shadow)',
    label: '樱花粉',
    dot: '#F7C2D0',
    bullet: '#C6597B',
  },
  sky: {
    bg: 'var(--sticky-sky-bg)',
    border: 'var(--sticky-sky-border)',
    shadow: 'var(--sticky-sky-shadow)',
    label: '晴空蓝',
    dot: '#BFDDFC',
    bullet: '#2D72C4',
  },
  sage: {
    bg: 'var(--sticky-sage-bg)',
    border: 'var(--sticky-sage-border)',
    shadow: 'var(--sticky-sage-shadow)',
    label: '青竹绿',
    dot: '#BFE4CA',
    bullet: '#3F8A56',
  },
  amber: {
    bg: 'var(--sticky-amber-bg)',
    border: 'var(--sticky-amber-border)',
    shadow: 'var(--sticky-amber-shadow)',
    label: '暖杏橘',
    dot: '#F6BE82',
    bullet: '#C97324',
  },
  porcelain: {
    bg: 'var(--sticky-porcelain-bg)',
    border: 'var(--sticky-porcelain-border)',
    shadow: 'var(--sticky-porcelain-shadow)',
    label: '瓷白纸',
    dot: '#FFFFFF',
    bullet: '#7C8594',
  },
};

const TONE_ORDER: readonly StickyTone[] = ['ivory', 'warm', 'sky', 'sage', 'amber', 'porcelain'];
const REST_TILTS = [-1.15, 0.75, -0.65, 1.05, -0.85, 0.55] as const;

function computeStickyTilt(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  const deg = REST_TILTS[Math.abs(hash) % REST_TILTS.length]!;
  return `${deg}deg`;
}

export interface StickyNoteNodeProps {
  node: StickyNode;
  selected: boolean;
  zoom?: number;
  moving?: boolean;
  autoFocus?: boolean;
  onUpdateNode: (patch: Partial<StickyNode>) => void;
  onRemoveNode: () => void;
  onFocusNode: () => void;
  onStartDrag: (e: React.PointerEvent<HTMLElement>) => void;
  onStartResize: (e: React.PointerEvent<HTMLElement>) => void;
  onGrowFromSticky?: (node: StickyNode) => void;
}

/**
 * 苹果无边记（Freeform）手感便签卡片：
 * - 22px 柔和圆角 + 温润纸张渐变与柔和抬升阴影，彻底去除生硬金属框与硬分割线；
 * - 静置时按 ID 带一丝自然手贴微倾（±0.5°~1.1°），悬停/选中/编辑时丝滑摆正并轻抬；
 * - 操作条以液态玻璃胶囊悬浮于便签正上方（带防失焦悬停桥），永不挤压便签标题；
 * - 右下柔和弧线角标即缩放手柄，形态与交互自然合一。
 */
export function StickyNoteNodeView({
  node,
  selected,
  autoFocus = false,
  onUpdateNode,
  onRemoveNode,
  onFocusNode,
  onStartDrag,
  onStartResize,
  onGrowFromSticky,
}: StickyNoteNodeProps) {
  const tone: StickyTone = node.tone ?? 'ivory';
  const toneStyle = STICKY_TONE_STYLES[tone] ?? STICKY_TONE_STYLES.ivory;
  const [editingBody, setEditingBody] = useState(autoFocus || !node.content.trim());
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const restTilt = useMemo(() => computeStickyTilt(node.id), [node.id]);

  useEffect(() => {
    if (autoFocus) {
      setEditingBody(true);
      const t = window.setTimeout(() => textareaRef.current?.focus(), 20);
      return () => window.clearTimeout(t);
    }
  }, [autoFocus]);

  const bulletLines = node.content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  return (
    <div
      data-testid={`sticky-node-${node.id}`}
      data-selected={selected ? 'true' : undefined}
      className="sticky-note-shell group relative overflow-visible"
      style={{
        width: `${node.w}px`,
        height: `${node.h}px`,
      }}
      onPointerDown={() => onFocusNode()}
    >
      {/* 悬浮于便签正上方的轻玻璃快捷操作胶囊（不挤标题，带悬停防断桥） */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className={`absolute bottom-full left-1/2 z-40 -translate-x-1/2 pb-3.5 transition-[opacity,transform] duration-180 ease-out ${
          selected
            ? 'pointer-events-auto translate-y-0 opacity-100'
            : 'pointer-events-none translate-y-1 opacity-0 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:translate-y-0 group-focus-within:opacity-100'
        }`}
      >
        <div
          role="toolbar"
          aria-label="便签操作"
          className="sticky-floating-bar inline-flex items-center gap-1 rounded-full px-1.5 py-1 whitespace-nowrap"
        >
          {onGrowFromSticky && (
            <>
              <button
                type="button"
                data-testid={`sticky-grow-btn-${node.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onGrowFromSticky(node);
                }}
                title="将这张便签原地长成可交互活组件"
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-[var(--accent-blue-soft)] px-2.5 text-[11px] font-semibold text-[var(--accent-blue)] transition-colors hover:brightness-95"
              >
                <Sparkles className="h-3 w-3" />
                <span>长成组件</span>
              </button>
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px] bg-[var(--hairline-strong)]" />
            </>
          )}

          <div className="inline-flex items-center gap-1 px-0.5">
            {TONE_ORDER.map((t) => {
              const active = tone === t;
              return (
                <button
                  key={t}
                  type="button"
                  onClick={() => onUpdateNode({ tone: t })}
                  title={STICKY_TONE_STYLES[t].label}
                  aria-label={`切换便签色调为${STICKY_TONE_STYLES[t].label}`}
                  className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-transform duration-150 hover:scale-110"
                >
                  <span
                    className={`h-3.5 w-3.5 rounded-full transition-transform duration-150 ${
                      active
                        ? 'scale-110 ring-2 ring-[var(--accent-blue)] ring-offset-1 ring-offset-[var(--surface-card)]'
                        : 'ring-1 ring-black/15 dark:ring-white/25'
                    }`}
                    style={{ backgroundColor: STICKY_TONE_STYLES[t].dot }}
                  />
                </button>
              );
            })}
          </div>

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px] bg-[var(--hairline-strong)]" />

          <button
            type="button"
            onClick={() => onRemoveNode()}
            title="删除便签"
            aria-label="删除便签"
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[rgba(255,59,48,0.12)] hover:text-[#FF3B30]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 手感便签纸主体 */}
      <div
        data-selected={selected ? 'true' : undefined}
        data-editing={editingBody ? 'true' : undefined}
        className="sticky-paper-card flex h-full w-full flex-col overflow-hidden"
        style={
          {
            '--sticky-bg': toneStyle.bg,
            '--sticky-border': toneStyle.border,
            '--sticky-shadow': toneStyle.shadow,
            '--sticky-tilt': restTilt,
          } as React.CSSProperties
        }
      >
        {/* 顶部柔光抓握区（无硬分割线，悬停浮出极简拖动手柄） */}
        <div
          onPointerDown={onStartDrag}
          className="relative flex shrink-0 cursor-grab flex-col px-4.5 pt-3.5 pb-1 active:cursor-grabbing"
        >
          <span
            aria-hidden="true"
            className="mx-auto mb-1.5 h-[3px] w-8 rounded-full bg-current opacity-0 transition-opacity duration-180 group-hover:opacity-20"
          />
          <input
            value={node.title}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => onUpdateNode({ title: e.target.value })}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                setEditingBody(true);
                window.setTimeout(() => textareaRef.current?.focus(), 16);
              }
            }}
            placeholder="写个想法…"
            aria-label="便签标题"
            className="display-title selectable w-full bg-transparent text-[15px] font-[650] leading-[1.35] tracking-[-0.01em] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
          />
        </div>

        {/* 正文要点区：纯纸面阅读与无跳动编辑无缝切换 */}
        {editingBody || bulletLines.length === 0 ? (
          <textarea
            ref={textareaRef}
            value={node.content}
            onPointerDown={(e) => e.stopPropagation()}
            onWheelCapture={(e) => e.stopPropagation()}
            onFocus={() => setEditingBody(true)}
            onBlur={() => {
              if (node.content.trim()) setEditingBody(false);
            }}
            onChange={(e) => onUpdateNode({ content: e.target.value })}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.stopPropagation();
                if (node.content.trim()) setEditingBody(false);
                (e.currentTarget as HTMLTextAreaElement).blur();
              }
            }}
            placeholder={'随手记几句灵感要点…\n拖出边缘连给 Bot，或点上方「长成组件」'}
            data-canvas-scrollable="true"
            className="porcelain-scroll selectable min-h-0 flex-1 resize-none bg-transparent px-4.5 pt-1.5 pb-5 text-[13.5px] leading-[1.82] text-[var(--text-primary)]/90 placeholder:text-[var(--text-tertiary)] focus:outline-none"
          />
        ) : (
          <div
            role="button"
            tabIndex={0}
            onPointerDown={(e) => e.stopPropagation()}
            onWheelCapture={(e) => e.stopPropagation()}
            onClick={() => {
              setEditingBody(true);
              window.setTimeout(() => textareaRef.current?.focus(), 16);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setEditingBody(true);
                window.setTimeout(() => textareaRef.current?.focus(), 16);
              }
            }}
            data-canvas-scrollable="true"
            className="porcelain-scroll min-h-0 flex-1 cursor-text overflow-y-auto px-4.5 pt-1.5 pb-5 text-[13.5px] leading-[1.82] text-[var(--text-primary)]/90"
          >
            <ul className="space-y-1.5">
              {bulletLines.map((line, idx) => {
                const cleaned = line.replace(/^[•·▪▫◦\-*+]\s*/, '');
                return (
                  <li key={`${idx}_${cleaned.slice(0, 12)}`} className="flex items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className="mt-[10px] h-[5px] w-[5px] shrink-0 rounded-full opacity-75"
                      style={{ backgroundColor: toneStyle.bullet }}
                    />
                    <span className="min-w-0 flex-1 break-words">{cleaned}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* 右下温润弧角缩放手柄（自然贴合 22px 圆角，悬停渐显） */}
        <div
          onPointerDown={onStartResize}
          title="拖拽调整便签尺寸"
          className="absolute right-1.5 bottom-1.5 flex h-5 w-5 cursor-nwse-resize items-end justify-end p-0.5 text-[var(--text-tertiary)] opacity-25 transition-opacity duration-180 group-hover:opacity-75"
        >
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
            <path d="M10 4.5A5.5 5.5 0 0 1 4.5 10" />
            <path d="M10 7.6A2.4 2.4 0 0 1 7.6 10" />
          </svg>
        </div>
      </div>
    </div>
  );
}
