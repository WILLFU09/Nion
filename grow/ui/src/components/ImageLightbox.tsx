import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ImageOff,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassDialog,
  GlassDialogContent,
  GlassDialogTitle,
  RailPanel,
  RailSectionHeader,
} from '@/lib/glass';
import { fetchImageBlob } from '../lib/api';
import type { LightboxImageItem } from '../lib/types';
import { usePresence } from '../lib/usePresence';

export interface ImageLightboxProps {
  open: boolean;
  images: LightboxImageItem[];
  index: number;
  onClose: () => void;
  onChangeIndex?: (nextIndex: number) => void;
  onNotify?: (msg: string) => void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 4;

function clampScale(val: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(val * 100) / 100));
}

function guessDownloadName(item: LightboxImageItem, index: number): string {
  const raw = (item.name || item.alt || '').trim();
  if (raw && /\.[a-z0-9]{2,5}$/i.test(raw)) return raw;
  const base = raw ? raw.replace(/[\\/:*?"<>|]+/g, '_') : `baijing-image-${index + 1}`;
  if (item.src.startsWith('data:image/jpeg')) return `${base}.jpg`;
  if (item.src.startsWith('data:image/webp')) return `${base}.webp`;
  if (item.src.startsWith('data:image/gif')) return `${base}.gif`;
  return `${base}.png`;
}

async function blobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const objUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片解码失败'));
      el.src = objUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width || 1;
    canvas.height = img.naturalHeight || img.height || 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持画布转换');
    ctx.drawImage(img, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (out) => (out ? resolve(out) : reject(new Error('导出 PNG 失败'))),
        'image/png'
      );
    });
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

export function ImageLightbox({
  open,
  images,
  index,
  onClose,
  onChangeIndex,
  onNotify,
}: ImageLightboxProps) {
  const safeIndex = images.length > 0 ? Math.min(Math.max(0, index), images.length - 1) : 0;
  const current = images[safeIndex] ?? null;
  const { mounted } = usePresence(open && Boolean(current), 170);

  const lastItemRef = useRef<LightboxImageItem | null>(current);
  if (current) {
    lastItemRef.current = current;
  }
  const activeItem = current ?? lastItemRef.current;

  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const dragMovedRef = useRef(false);

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (!open) return;
    resetView();
    setLoadFailed(false);
  }, [open, safeIndex, current?.src, resetView]);

  const goPrev = useCallback(() => {
    if (images.length <= 1 || !onChangeIndex) return;
    onChangeIndex((safeIndex - 1 + images.length) % images.length);
  }, [images.length, onChangeIndex, safeIndex]);

  const goNext = useCallback(() => {
    if (images.length <= 1 || !onChangeIndex) return;
    onChangeIndex((safeIndex + 1) % images.length);
  }, [images.length, onChangeIndex, safeIndex]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      const inToolbar = Boolean(target?.closest?.('[role="toolbar"]'));
      if (e.key === 'ArrowLeft' && !inToolbar) {
        e.preventDefault();
        goPrev();
      } else if (e.key === 'ArrowRight' && !inToolbar) {
        e.preventDefault();
        goNext();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setScale((s) => clampScale(s + 0.25));
      } else if (e.key === '-') {
        e.preventDefault();
        setScale((s) => {
          const next = clampScale(s - 0.25);
          if (next <= 1) setOffset({ x: 0, y: 0 });
          return next;
        });
      } else if (e.key === '0') {
        e.preventDefault();
        resetView();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, goPrev, goNext, resetView]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !open) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
      setScale((prev) => {
        const next = clampScale(prev * factor);
        if (next <= 1) setOffset({ x: 0, y: 0 });
        return next;
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [open, mounted]);

  const handleCopyImage = async () => {
    if (!activeItem) return;
    try {
      const rawBlob = await fetchImageBlob(activeItem.src);
      const pngBlob = await blobToPng(rawBlob);
      if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
        throw new Error('当前环境不支持直接复制图片');
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      onNotify?.('已复制原图到剪贴板');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '复制图片失败，请尝试下载原图');
      throw err;
    }
  };

  const handleDownload = async () => {
    if (!activeItem) return;
    const filename = guessDownloadName(activeItem, safeIndex);
    try {
      const blob = await fetchImageBlob(activeItem.src);
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      }
      onNotify?.(`已开始下载 ${filename}`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '下载图片失败');
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragMovedRef.current = false;
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      ox: offset.x,
      oy: offset.y,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragMovedRef.current = true;
    }
    setOffset({ x: start.ox + dx, y: start.oy + dy });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLImageElement>) => {
    if (dragStartRef.current) {
      dragStartRef.current = null;
      setDragging(false);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
  };

  if (!mounted || !activeItem) return null;

  const pct = Math.round(scale * 100);
  const title = activeItem.name || activeItem.alt || '图片预览';

  return (
    <GlassDialog
      open={open && Boolean(current)}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <GlassDialogContent
        dim={0.82}
        className="!z-[70] !h-[min(92dvh,940px)] !w-[min(96vw,1400px)] !max-w-[96vw] !rounded-[28px] !p-3"
      >
        <GlassDialogTitle className="sr-only">{title}</GlassDialogTitle>

        <RailPanel
          rivets
          padded={false}
          className="flex h-full min-h-0 w-full flex-col"
          bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {/* 顶部精密画廊灯箱控制栏 */}
          <RailSectionHeader
            rivets={['bl', 'br']}
            eyebrow="OPTICAL IMAGE LIGHTBOX"
            title={
              <span className="inline-flex min-w-0 items-center gap-2.5">
                <span className="max-w-[280px] truncate sm:max-w-[440px]">{title}</span>
                {images.length > 1 && (
                  <GlassBadge className="w-16 bg-[#007AFF]">
                    {`${safeIndex + 1} / ${images.length}`}
                  </GlassBadge>
                )}
              </span>
            }
            trailing={
              <div className="flex flex-wrap items-center gap-2">
                <GlassButtonGroup size="sm" material="clear" aria-label="图片缩放控制">
                  <GlassButtonGroupItem
                    onClick={() =>
                      setScale((s) => {
                        const next = clampScale(s - 0.25);
                        if (next <= 1) setOffset({ x: 0, y: 0 });
                        return next;
                      })
                    }
                    disabled={scale <= MIN_SCALE}
                    title="缩小 (-)"
                    aria-label="缩小"
                  >
                    <ZoomOut />
                  </GlassButtonGroupItem>
                  <GlassButtonGroupSeparator />
                  <GlassButtonGroupItem
                    onClick={resetView}
                    title="重置为 100% (0)"
                    className="tabular-nums min-w-[54px]"
                  >
                    {pct}%
                  </GlassButtonGroupItem>
                  <GlassButtonGroupSeparator />
                  <GlassButtonGroupItem
                    onClick={() => setScale((s) => clampScale(s + 0.25))}
                    disabled={scale >= MAX_SCALE}
                    title="放大 (+)"
                    aria-label="放大"
                  >
                    <ZoomIn />
                  </GlassButtonGroupItem>
                  {(scale !== 1 || offset.x !== 0 || offset.y !== 0) && (
                    <>
                      <GlassButtonGroupSeparator />
                      <GlassButtonGroupItem
                        onClick={resetView}
                        title="还原视图"
                        aria-label="还原视图"
                      >
                        <RotateCcw />
                      </GlassButtonGroupItem>
                    </>
                  )}
                </GlassButtonGroup>

                <GlassActionButton
                  size="sm"
                  material="clear"
                  pendingLabel="复制中"
                  successLabel="已复制"
                  resetAfter={1600}
                  icon={<Copy />}
                  onAction={handleCopyImage}
                >
                  复制原图
                </GlassActionButton>

                <GlassButton
                  size="sm"
                  material="clear"
                  icon={<Download />}
                  iconPosition="start"
                  onClick={() => void handleDownload()}
                >
                  下载
                </GlassButton>

                <GlassButton
                  size="sm"
                  material="clear"
                  onClick={onClose}
                  title="关闭 (Esc)"
                  aria-label="关闭预览"
                  className="!px-2.5"
                >
                  <X />
                </GlassButton>
              </div>
            }
          />

          {/* 主舞台 */}
          <div
            ref={stageRef}
            onClick={(e) => {
              if (e.target === e.currentTarget && !dragMovedRef.current) {
                onClose();
              }
            }}
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#0c0d0e] px-12 py-6"
          >
            {images.length > 1 && (
              <>
                <div
                  data-theme="dark"
                  className="absolute left-4 z-20"
                  onClick={(e) => e.stopPropagation()}
                >
                  <GlassButton
                    size="md"
                    material="clear"
                    aria-label="上一张"
                    title="上一张 (←)"
                    onClick={goPrev}
                    className="!px-3"
                  >
                    <ChevronLeft />
                  </GlassButton>
                </div>

                <div
                  data-theme="dark"
                  className="absolute right-4 z-20"
                  onClick={(e) => e.stopPropagation()}
                >
                  <GlassButton
                    size="md"
                    material="clear"
                    aria-label="下一张"
                    title="下一张 (→)"
                    onClick={goNext}
                    className="!px-3"
                  >
                    <ChevronRight />
                  </GlassButton>
                </div>
              </>
            )}

            {loadFailed ? (
              <div className="flex flex-col items-center gap-2 border border-white/15 bg-white/8 px-6 py-5 text-white/80 backdrop-blur-md">
                <ImageOff className="h-6 w-6 text-white/60" />
                <span className="text-[13px]">这张图片暂时无法加载</span>
              </div>
            ) : (
              <img
                src={activeItem.src}
                alt={title}
                draggable={false}
                onError={() => setLoadFailed(true)}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  resetView();
                }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                style={{
                  transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
                  transition: dragging ? 'none' : 'transform 160ms var(--ease-apple)',
                }}
                className={`max-h-full max-w-full select-none object-contain shadow-[0_24px_64px_rgba(0,0,0,0.5)] ${
                  dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
              />
            )}
          </div>

          <footer className="flex shrink-0 items-center justify-between border-t border-rail bg-[var(--bg-canvas-subtle)] px-4 py-2 text-[11px] text-[var(--text-tertiary)]">
            <span>滚轮缩放 · 拖拽平移 · 双击重置 100%</span>
            <span>{images.length > 1 ? '← / → 切换图片 · Esc 关闭' : 'Esc 关闭'}</span>
          </footer>
        </RailPanel>
      </GlassDialogContent>
    </GlassDialog>
  );
}
