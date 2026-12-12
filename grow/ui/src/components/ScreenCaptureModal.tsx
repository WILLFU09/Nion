import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Crop, Maximize2, RotateCcw, X } from 'lucide-react';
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
  Rivet,
} from '@/lib/glass';
import type { CaptureScreenResult } from '../lib/types';
import { usePresence } from '../lib/usePresence';

export interface ScreenCaptureModalProps {
  open: boolean;
  capture: CaptureScreenResult | null;
  onCancel: () => void;
  onConfirm: (file: File) => void;
}

interface RectBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

function formatShotFilename(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `screenshot-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
}

export function ScreenCaptureModal({
  open,
  capture,
  onCancel,
  onConfirm,
}: ScreenCaptureModalProps) {
  const { mounted } = usePresence(open && Boolean(capture), 170);
  const lastCaptureRef = useRef<CaptureScreenResult | null>(capture);
  if (capture) {
    lastCaptureRef.current = capture;
  }
  const activeCapture = capture ?? lastCaptureRef.current;

  const imgRef = useRef<HTMLImageElement | null>(null);
  const [selection, setSelection] = useState<RectBox | null>(null);
  const [imgMetrics, setImgMetrics] = useState<{
    width: number;
    height: number;
    naturalWidth: number;
    naturalHeight: number;
  } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const dragModeRef = useRef<
    | null
    | { kind: 'draw'; startX: number; startY: number }
    | { kind: 'move'; startX: number; startY: number; orig: RectBox }
  >(null);

  useEffect(() => {
    if (!open) {
      setSelection(null);
      setExporting(false);
      setIsDragging(false);
      dragModeRef.current = null;
    }
  }, [open, capture?.dataUrl]);

  const measureImage = useCallback(() => {
    const img = imgRef.current;
    if (!img) return;
    const w = img.clientWidth || img.getBoundingClientRect().width;
    const h = img.clientHeight || img.getBoundingClientRect().height;
    if (w <= 0 || h <= 0) return;
    setImgMetrics({
      width: w,
      height: h,
      naturalWidth: img.naturalWidth || activeCapture?.width || w,
      naturalHeight: img.naturalHeight || activeCapture?.height || h,
    });
  }, [activeCapture?.width, activeCapture?.height]);

  useEffect(() => {
    if (!open) return;
    const img = imgRef.current;
    window.addEventListener('resize', measureImage);
    let ro: ResizeObserver | null = null;
    if (img && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => measureImage());
      ro.observe(img);
    }
    return () => {
      window.removeEventListener('resize', measureImage);
      ro?.disconnect();
    };
  }, [open, measureImage, activeCapture?.dataUrl]);

  const exportRegion = useCallback(
    async (box: RectBox | 'full') => {
      const img = imgRef.current;
      if (!img || !imgMetrics || exporting) return;
      setExporting(true);
      try {
        const liveW = img.clientWidth || imgMetrics.width;
        const liveH = img.clientHeight || imgMetrics.height;
        const scaleX = imgMetrics.naturalWidth / Math.max(1, liveW);
        const scaleY = imgMetrics.naturalHeight / Math.max(1, liveH);

        const sx = box === 'full' ? 0 : Math.max(0, Math.round(box.x * scaleX));
        const sy = box === 'full' ? 0 : Math.max(0, Math.round(box.y * scaleY));
        const sw =
          box === 'full'
            ? imgMetrics.naturalWidth
            : Math.max(
                1,
                Math.min(imgMetrics.naturalWidth - sx, Math.round(box.w * scaleX))
              );
        const sh =
          box === 'full'
            ? imgMetrics.naturalHeight
            : Math.max(
                1,
                Math.min(imgMetrics.naturalHeight - sy, Math.round(box.h * scaleY))
              );

        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('浏览器不支持截图裁剪');
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('生成截图文件失败'))),
            'image/png'
          );
        });
        const file = new File([blob], formatShotFilename(), { type: 'image/png' });
        onConfirm(file);
      } finally {
        setExporting(false);
      }
    },
    [imgMetrics, exporting, onConfirm]
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && selection && selection.w >= 8 && selection.h >= 8) {
        e.preventDefault();
        void exportRegion(selection);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, selection, exportRegion]);

  if (!mounted || !activeCapture) return null;

  const getLocalPoint = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    const w = img.clientWidth || rect.width;
    const h = img.clientHeight || rect.height;
    if (rect.width <= 0 || rect.height <= 0) return null;
    const ratioX = w / rect.width;
    const ratioY = h / rect.height;
    const x = Math.min(w, Math.max(0, (clientX - rect.left) * ratioX));
    const y = Math.min(h, Math.max(0, (clientY - rect.top) * ratioY));
    return { x, y, width: w, height: h };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    measureImage();
    const pt = getLocalPoint(e.clientX, e.clientY);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);

    if (
      selection &&
      selection.w >= 8 &&
      selection.h >= 8 &&
      pt.x >= selection.x &&
      pt.x <= selection.x + selection.w &&
      pt.y >= selection.y &&
      pt.y <= selection.y + selection.h
    ) {
      dragModeRef.current = {
        kind: 'move',
        startX: pt.x,
        startY: pt.y,
        orig: selection,
      };
      setIsDragging(true);
      return;
    }

    dragModeRef.current = { kind: 'draw', startX: pt.x, startY: pt.y };
    setIsDragging(true);
    setSelection({ x: pt.x, y: pt.y, w: 0, h: 0 });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const mode = dragModeRef.current;
    if (!mode) return;
    const pt = getLocalPoint(e.clientX, e.clientY);
    if (!pt) return;

    if (mode.kind === 'draw') {
      const x = Math.min(mode.startX, pt.x);
      const y = Math.min(mode.startY, pt.y);
      const w = Math.abs(pt.x - mode.startX);
      const h = Math.abs(pt.y - mode.startY);
      setSelection({ x, y, w, h });
    } else {
      const dx = pt.x - mode.startX;
      const dy = pt.y - mode.startY;
      const nx = Math.min(pt.width - mode.orig.w, Math.max(0, mode.orig.x + dx));
      const ny = Math.min(pt.height - mode.orig.h, Math.max(0, mode.orig.y + dy));
      setSelection({ ...mode.orig, x: nx, y: ny });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragModeRef.current) return;
    dragModeRef.current = null;
    setIsDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setSelection((prev) => (prev && (prev.w < 8 || prev.h < 8) ? null : prev));
  };

  const hasValidSel = Boolean(selection && selection.w >= 8 && selection.h >= 8 && imgMetrics);
  const realW =
    hasValidSel && selection && imgMetrics
      ? Math.max(1, Math.round((selection.w * imgMetrics.naturalWidth) / imgMetrics.width))
      : activeCapture.width;
  const realH =
    hasValidSel && selection && imgMetrics
      ? Math.max(1, Math.round((selection.h * imgMetrics.naturalHeight) / imgMetrics.height))
      : activeCapture.height;

  const toolbarTop =
    hasValidSel && selection && imgMetrics
      ? selection.y + selection.h + 54 < imgMetrics.height
        ? selection.y + selection.h + 10
        : Math.max(8, selection.y - 48)
      : 0;

  const toolbarLeft =
    hasValidSel && selection && imgMetrics
      ? Math.min(
          Math.max(8, selection.x + selection.w - 264),
          Math.max(8, imgMetrics.width - 272)
        )
      : 0;

  return (
    <GlassDialog
      open={open && Boolean(capture)}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <GlassDialogContent
        dim={0.76}
        className="!z-[75] !w-[min(96vw,1380px)] !max-w-[96vw] !rounded-[28px] !p-3 select-none"
      >
        <GlassDialogTitle className="sr-only">框选截屏</GlassDialogTitle>

        <RailPanel
          rivets
          padded={false}
          className="flex max-h-[calc(100dvh-3.5rem)] w-full flex-col"
          bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {/* 顶部精密画廊控制栏 */}
          <RailSectionHeader
            rivets={['bl', 'br']}
            eyebrow="PRECISION SCREEN CAPTURE"
            title={
              <span className="inline-flex flex-wrap items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5">
                  <Crop className="h-4 w-4 text-[var(--accent-blue)]" />
                  <span>框选区域截图</span>
                </span>
                <GlassBadge className="w-28 bg-[#007AFF]">
                  {`${realW} × ${realH}`}
                </GlassBadge>
                <span className="hidden text-[12px] font-normal text-[var(--text-secondary)] sm:inline">
                  按住左键拖拽框选，双击选区或按 Enter 放入对话
                </span>
              </span>
            }
            trailing={
              <div className="flex items-center gap-2">
                {hasValidSel && selection && (
                  <GlassActionButton
                    size="sm"
                    material="tinted"
                    className="bg-[#007AFF] text-white"
                    disabled={exporting}
                    pendingLabel="裁剪中"
                    successLabel="已放入"
                    icon={<Check />}
                    onAction={() => exportRegion(selection)}
                  >
                    确认使用
                  </GlassActionButton>
                )}

                <GlassButtonGroup size="sm" material="clear" aria-label="截屏工具栏">
                  <GlassButtonGroupItem
                    disabled={exporting || !imgMetrics}
                    onClick={() => void exportRegion('full')}
                    title="直接使用完整屏幕截图"
                  >
                    <Maximize2 />
                    <span>截取全屏</span>
                  </GlassButtonGroupItem>
                  {hasValidSel && (
                    <>
                      <GlassButtonGroupSeparator />
                      <GlassButtonGroupItem
                        onClick={() => setSelection(null)}
                        title="清除当前选区重选"
                      >
                        <RotateCcw />
                        <span>重选</span>
                      </GlassButtonGroupItem>
                    </>
                  )}
                  <GlassButtonGroupSeparator />
                  <GlassButtonGroupItem
                    onClick={onCancel}
                    title="取消截屏 (Esc)"
                    aria-label="取消截屏"
                  >
                    <X />
                    <span>取消</span>
                  </GlassButtonGroupItem>
                </GlassButtonGroup>
              </div>
            }
          />

          {/* 屏幕底图 + 像素级精确坐标映射舞台 */}
          <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#0c0d0e] p-3">
            <div className="relative inline-flex max-h-full max-w-full items-center justify-center">
              <img
                ref={imgRef}
                src={activeCapture.dataUrl}
                alt="桌面截图底图"
                draggable={false}
                onLoad={measureImage}
                className="block max-h-[calc(100dvh-11.5rem)] max-w-full object-contain"
              />

              {/* 交互覆盖层（与底图严格同尺寸重叠） */}
              <div
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onDoubleClick={(e) => {
                  if (!hasValidSel || !selection) return;
                  const pt = getLocalPoint(e.clientX, e.clientY);
                  if (
                    pt &&
                    pt.x >= selection.x &&
                    pt.x <= selection.x + selection.w &&
                    pt.y >= selection.y &&
                    pt.y <= selection.y + selection.h
                  ) {
                    void exportRegion(selection);
                  }
                }}
                className="absolute inset-0 cursor-crosshair"
              >
                {selection && selection.w > 0 && selection.h > 0 && imgMetrics ? (
                  <>
                    {/* 选区外四块半透明遮罩，保证选区内 100% 原始清晰度 */}
                    <div
                      className="pointer-events-none absolute top-0 right-0 left-0 bg-black/55"
                      style={{ height: selection.y }}
                    />
                    <div
                      className="pointer-events-none absolute right-0 bottom-0 left-0 bg-black/55"
                      style={{ top: selection.y + selection.h }}
                    />
                    <div
                      className="pointer-events-none absolute left-0 bg-black/55"
                      style={{
                        top: selection.y,
                        width: selection.x,
                        height: selection.h,
                      }}
                    />
                    <div
                      className="pointer-events-none absolute right-0 bg-black/55"
                      style={{
                        top: selection.y,
                        left: selection.x + selection.w,
                        height: selection.h,
                      }}
                    />

                    {/* 选区精密轨道线与四角十字微铆钉 */}
                    <div
                      className="pointer-events-none absolute border-[1.5px] border-[#3291FF] shadow-[0_0_0_1px_rgba(0,0,0,0.35)]"
                      style={{
                        left: selection.x,
                        top: selection.y,
                        width: selection.w,
                        height: selection.h,
                      }}
                    >
                      <Rivet position="tl" />
                      <Rivet position="tr" />
                      <Rivet position="bl" />
                      <Rivet position="br" />
                    </div>

                    {/* 实时像素尺寸读数 */}
                    {hasValidSel && (
                      <div
                        className="tabular-nums pointer-events-none absolute border border-white/20 bg-black/80 px-2 py-0.5 font-mono text-[11px] font-medium text-white backdrop-blur-sm"
                        style={{
                          left: selection.x,
                          top: selection.y >= 28 ? selection.y - 26 : selection.y + 6,
                        }}
                      >
                        {realW} × {realH} px
                      </div>
                    )}

                    {/* 选区就近液态玻璃确认 / 重选 / 取消操作条 */}
                    {hasValidSel && !isDragging && (
                      <div
                        data-theme="dark"
                        onPointerDown={(e) => e.stopPropagation()}
                        className="absolute z-20 flex items-center gap-1.5"
                        style={{ left: toolbarLeft, top: toolbarTop }}
                      >
                        <GlassActionButton
                          size="sm"
                          material="tinted"
                          className="bg-[#007AFF] text-white"
                          disabled={exporting}
                          pendingLabel="处理中"
                          successLabel="已放入"
                          icon={<Check />}
                          onAction={() => exportRegion(selection)}
                        >
                          确认使用
                        </GlassActionButton>

                        <GlassButtonGroup size="sm" material="clear" aria-label="选区操作">
                          <GlassButtonGroupItem onClick={() => setSelection(null)}>
                            <RotateCcw />
                            <span>重选</span>
                          </GlassButtonGroupItem>
                          <GlassButtonGroupSeparator />
                          <GlassButtonGroupItem onClick={onCancel}>
                            <X />
                            <span>取消</span>
                          </GlassButtonGroupItem>
                        </GlassButtonGroup>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="pointer-events-none absolute inset-0 bg-black/32" />
                )}
              </div>
            </div>
          </div>
        </RailPanel>
      </GlassDialogContent>
    </GlassDialog>
  );
}
