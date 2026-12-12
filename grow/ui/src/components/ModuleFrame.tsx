import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  EyeOff,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Wand2,
} from 'lucide-react';
import {
  CanvasGlassSurface,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  RailDivider,
  RailPanel,
  useCanvasGlassScale,
} from '@/lib/glass';
import { useKV } from '../lib/useKV';
import type { PointTarget, QuarantinedModuleInfo } from '../lib/types';
import type { CanvasModuleDef, CanvasModuleProps, ModuleLayout } from '../modules/registry';

const lazyCache = new WeakMap<
  () => Promise<{ default: React.ComponentType<CanvasModuleProps> }>,
  React.LazyExoticComponent<React.ComponentType<CanvasModuleProps>>
>();

function MissingModuleFallback() {
  return (
    <div className="flex h-full w-full items-center justify-center p-4 text-[12px] text-[var(--text-tertiary)]">
      模块未提供有效组件入口
    </div>
  );
}

function resolveModuleComponent(mod: CanvasModuleDef): React.ComponentType<CanvasModuleProps> {
  if (mod.component) return mod.component;
  if (mod.loader) {
    let cached = lazyCache.get(mod.loader);
    if (!cached) {
      cached = React.lazy(mod.loader);
      lazyCache.set(mod.loader, cached);
    }
    return cached;
  }
  return MissingModuleFallback;
}

function ModuleLoadingFallback({ title }: { title: string }) {
  return (
    <div className="flex h-full w-full items-center justify-center p-6 text-[12px] text-[var(--text-tertiary)]">
      正在按需加载「{title}」…
    </div>
  );
}

interface ErrorBoundaryProps {
  moduleId: string;
  title: string;
  filePath: string;
  quarantinedInfo?: QuarantinedModuleInfo | null;
  onErrorChange: (moduleId: string, hasError: boolean) => void;
  onRepairWithAI: (target: PointTarget, errorMessage: string) => void;
  onRollbackLastSnapshot?: () => Promise<void>;
  onHide: (moduleId: string) => void;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  showDetail: boolean;
  rollingBack: boolean;
  rollbackError: string | null;
}

class ModuleErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
    showDetail: true,
    rollingBack: false,
    rollbackError: null,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: error?.stack || error?.message || '未知渲染错误',
    };
  }

  componentDidCatch(error: Error): void {
    this.props.onErrorChange(this.props.moduleId, true);
    if (error?.message) {
      this.setState({ errorMessage: error.stack || error.message });
    }
  }

  componentWillUnmount(): void {
    if (this.state.hasError) {
      this.props.onErrorChange(this.props.moduleId, false);
    }
  }

  handleRetry = () => {
    this.props.onErrorChange(this.props.moduleId, false);
    this.setState({
      hasError: false,
      errorMessage: '',
      showDetail: true,
      rollingBack: false,
      rollbackError: null,
    });
  };

  handleRollback = async () => {
    if (!this.props.onRollbackLastSnapshot || this.state.rollingBack) return;
    this.setState({ rollingBack: true, rollbackError: null });
    try {
      await this.props.onRollbackLastSnapshot();
      this.props.onErrorChange(this.props.moduleId, false);
      this.setState({
        hasError: false,
        errorMessage: '',
        rollingBack: false,
        rollbackError: null,
      });
    } catch (err) {
      this.setState({
        rollingBack: false,
        rollbackError: err instanceof Error ? err.message : '回退快照失败，请前往顶栏「快照」抽屉重试',
      });
    }
  };

  render() {
    const activeError = this.state.hasError
      ? this.state.errorMessage
      : this.props.quarantinedInfo?.error ?? '';
    if (!activeError) return this.props.children;
    const { moduleId, title, filePath, onRepairWithAI, onRollbackLastSnapshot, onHide } = this.props;
    return (
      <div
        data-testid={`module-quarantine-card-${moduleId}`}
        className="quarantine-card flex h-full w-full flex-col justify-between border border-rail p-4 text-left"
      >
        <div>
          <div className="flex items-start gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--status-warn)]">
              <ShieldAlert className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                「{title}」已独立隔离保护
              </p>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                仅此模块异常，画布与其余 Bot、便签及组件完全不受影响。
              </p>
            </div>
          </div>

          <pre className="porcelain-scroll selectable mt-3 max-h-28 w-full overflow-auto border border-rail bg-[var(--bg-subtle)]/90 p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
            {activeError}
          </pre>

          {this.state.rollbackError && (
            <p className="mt-2 border border-rail bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-danger)]">
              {this.state.rollbackError}
            </p>
          )}
        </div>

        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          {onRollbackLastSnapshot && (
            <GlassButton
              size="sm"
              material="tinted"
              disabled={this.state.rollingBack}
              icon={<RotateCcw className={`h-3.5 w-3.5 ${this.state.rollingBack ? 'animate-spin' : ''}`} />}
              iconPosition="start"
              onClick={() => void this.handleRollback()}
              title="将整个工作区界面与大脑源码恢复至最近一次内核快照（不影响空间记忆）"
              className="!h-7 !px-3 !text-[12px] bg-[var(--accent-blue)] text-white"
            >
              {this.state.rollingBack ? '正在回退工作区…' : '回退工作区最近快照'}
            </GlassButton>
          )}

          <GlassButtonGroup size="sm" material="clear" aria-label="隔离恢复操作" className="!p-0.5">
            <GlassButtonGroupItem
              onClick={() => onRepairWithAI({ moduleId, title, filePath }, activeError)}
              className="!h-7 !px-2.5 !text-[12px]"
            >
              <Sparkles className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
              <span>让 AI 修复</span>
            </GlassButtonGroupItem>

            {this.state.hasError && (
              <GlassButtonGroupItem
                onClick={this.handleRetry}
                className="!h-7 !px-2.5 !text-[12px]"
              >
                重试
              </GlassButtonGroupItem>
            )}

            <GlassButtonGroupItem
              onClick={() => onHide(moduleId)}
              className="!h-7 !px-2.5 !text-[12px] text-[var(--text-tertiary)]"
            >
              收起
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        </div>
      </div>
    );
  }
}

interface SharedModuleActions {
  mod: CanvasModuleDef;
  altPressed: boolean;
  quarantinedInfo?: QuarantinedModuleInfo | null;
  onSelectPointTarget: (target: PointTarget) => void;
  onRepairWithAI: (target: PointTarget, errorMessage: string) => void;
  onRollbackLastSnapshot?: () => Promise<void>;
  onAskAI: (prompt: string) => void;
  onHide: (moduleId: string) => void;
  onExportModule?: (moduleId: string) => void;
  onErrorChange: (moduleId: string, hasError: boolean) => void;
}

export interface ModuleFrameProps extends SharedModuleActions {
  index: number;
  zIndex: number;
  onFocus: (moduleId: string) => void;
  /** 当前无限画布缩放比，用于将屏幕指针位移精确换算为世界坐标（默认 1） */
  zoom?: number;
  /** 世界坐标系自由拖拽模式：true 时解除单屏视口硬夹逼，允许任意无限坐标（默认 true） */
  worldSpace?: boolean;
  /** 嵌入到 InfiniteCanvas 节点容器内渲染，由外部画布接管位置与缩放尺寸 */
  embedded?: boolean;
  /** 嵌入模式下的选中态（渲染精密轨道高亮内描边） */
  selected?: boolean;
  /** 嵌入模式下的当前世界坐标，用于通过标题栏平滑拖动模块节点 */
  embeddedPosition?: { x: number; y: number };
  /** 嵌入模式下拖动模块时的世界坐标回调 */
  onEmbeddedMove?: (nextX: number, nextY: number) => void;
  /** 可选外部布局同步回调 */
  onLayoutChange?: (layout: ModuleLayout) => void;
}

export interface DockedModuleFrameProps extends SharedModuleActions {
  onResetDockWidth: () => void;
}

interface ModuleCardShellProps extends SharedModuleActions {
  zoom?: number;
  moving?: boolean;
  resetLabel?: string;
  onReset?: () => void;
  className: string;
  style?: React.CSSProperties;
  headerClassName: string;
  headerHandlers?: React.HTMLAttributes<HTMLDivElement>;
  bodyPaddingClass: string;
  onPointerDownCard?: (e: React.PointerEvent<HTMLDivElement>) => void;
  cardRef?: React.RefObject<HTMLDivElement | null>;
  /** 嵌入模式选中状态 */
  selected?: boolean;
  overlay?: React.ReactNode;
  hideHeader?: boolean;
}

const MIN_WIDTH = 220;
const MIN_HEIGHT = 140;
const MAX_WORLD_WIDTH = 4096;
const MAX_WORLD_HEIGHT = 4096;

function normalizeZoom(zoom?: number): number {
  if (typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom <= 0.05) return 1;
  return zoom;
}

function readContainerBounds(el: HTMLElement | null): { maxW: number; maxH: number } {
  const parent = el?.offsetParent as HTMLElement | null;
  if (parent && parent.clientWidth > 0 && parent.clientHeight > 0) {
    return { maxW: parent.clientWidth, maxH: parent.clientHeight };
  }
  return {
    maxW: typeof window !== 'undefined' ? window.innerWidth : 1440,
    maxH: typeof window !== 'undefined' ? window.innerHeight : 900,
  };
}

function resolvePosition(
  originX: number,
  originY: number,
  dx: number,
  dy: number,
  worldSpace: boolean,
  bounds?: { maxW: number; maxH: number }
) {
  if (worldSpace) {
    return {
      x: Math.round(originX + dx),
      y: Math.round(originY + dy),
    };
  }
  const maxW = bounds?.maxW ?? (typeof window !== 'undefined' ? window.innerWidth : 1440);
  const maxH = bounds?.maxH ?? (typeof window !== 'undefined' ? window.innerHeight : 900);
  const maxX = Math.max(12, maxW - 120);
  const maxY = Math.max(12, maxH - 80);
  return {
    x: Math.round(Math.max(12, Math.min(maxX, originX + dx))),
    y: Math.round(Math.max(12, Math.min(maxY, originY + dy))),
  };
}

function resolveSize(
  layoutX: number,
  layoutY: number,
  originW: number,
  originH: number,
  dx: number,
  dy: number,
  worldSpace: boolean,
  bounds?: { maxW: number; maxH: number }
) {
  if (worldSpace) {
    return {
      w: Math.max(MIN_WIDTH, Math.min(MAX_WORLD_WIDTH, Math.round(originW + dx))),
      h: Math.max(MIN_HEIGHT, Math.min(MAX_WORLD_HEIGHT, Math.round(originH + dy))),
    };
  }
  const containerW = bounds?.maxW ?? (typeof window !== 'undefined' ? window.innerWidth : 1440);
  const containerH = bounds?.maxH ?? (typeof window !== 'undefined' ? window.innerHeight : 900);
  const maxW = Math.max(MIN_WIDTH, containerW - layoutX - 16);
  const maxH = Math.max(MIN_HEIGHT, containerH - layoutY - 16);
  return {
    w: Math.max(MIN_WIDTH, Math.min(maxW, Math.round(originW + dx))),
    h: Math.max(MIN_HEIGHT, Math.min(maxH, Math.round(originH + dy))),
  };
}

/**
 * 自由悬浮卡片、世界画布内嵌卡片与停靠卡片共享的统一精密轨道壳体：
 * - `<RailPanel rivets>` 精密 1px `border-rail` 轨道卡身 + 交点十字微铆钉；
 * - 右上角 `@Point-to-Grow` 微调、快照回退、导出、收起操作统一换装 `<GlassButtonGroup>`；
 * - 子模块内容区包裹 `<CanvasGlassSurface>`，让未来一切自生长工具自动获得画布缩放自适应。
 */
function ModuleCardShell({
  mod,
  altPressed,
  quarantinedInfo,
  onSelectPointTarget,
  onRepairWithAI,
  onRollbackLastSnapshot,
  onAskAI,
  onHide,
  onExportModule,
  onErrorChange,
  zoom,
  moving = false,
  resetLabel,
  onReset,
  className,
  style,
  headerClassName,
  headerHandlers,
  bodyPaddingClass,
  onPointerDownCard,
  cardRef,
  selected = false,
  overlay,
  hideHeader = false,
}: ModuleCardShellProps) {
  const [hovered, setHovered] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setContextMenu(null), []);

  const canvasScale = useCanvasGlassScale();
  const effectiveZoom = typeof zoom === 'number' ? zoom : canvasScale.zoom;
  const effectiveMoving = Boolean(moving) || canvasScale.moving;
  const glassForceOff = canvasScale.glassOff ? true : undefined;

  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = () => setContextMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [contextMenu]);

  const pointTarget = useMemo<PointTarget>(
    () => ({
      moduleId: mod.id,
      title: mod.title,
      filePath: mod.filePath,
      ...(mod.kvKeys?.length ? { kvKeys: mod.kvKeys } : {}),
      ...(mod.collections?.length ? { collections: mod.collections } : {}),
    }),
    [mod.id, mod.title, mod.filePath, mod.kvKeys, mod.collections]
  );

  const handleFrameClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.altKey || altPressed) {
      e.preventDefault();
      e.stopPropagation();
      onSelectPointTarget(pointTarget);
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const x = Math.min(e.clientX, window.innerWidth - 208);
    const y = Math.min(e.clientY, window.innerHeight - 188);
    setContextMenu({ x: Math.max(12, x), y: Math.max(12, y) });
  };

  // 模块内部可滚动时阻止滚轮冒泡至无限画布（Ctrl/Meta 捏合缩放除外）
  const handleBodyWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) return;
    const el = bodyRef.current;
    if (!el) return;
    const canScrollY = el.scrollHeight > el.clientHeight + 2;
    const canScrollX = el.scrollWidth > el.clientWidth + 2;
    if (canScrollY || canScrollX) {
      e.stopPropagation();
    }
  };

  const ModuleComp = resolveModuleComponent(mod);
  const pointHighlight = altPressed && hovered;

  return (
    <>
      <CanvasGlassSurface
        ref={cardRef}
        zoom={effectiveZoom}
        moving={effectiveMoving}
        forceOff={glassForceOff}
        data-module-id={mod.id}
        data-file-path={mod.filePath}
        data-selected={selected ? 'true' : undefined}
        data-point-hover={pointHighlight ? 'true' : undefined}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onPointerDown={onPointerDownCard}
        onClickCapture={handleFrameClickCapture}
        onContextMenu={handleContextMenu}
        style={{ ...style, cursor: pointHighlight ? 'crosshair' : style?.cursor }}
        className="h-full w-full"
      >
        <RailPanel
          rivets
          padded={false}
          elevated
          data-selected={selected ? 'true' : undefined}
          className={`${className} ${
            selected || pointHighlight
              ? 'ring-1 ring-[var(--accent-blue)] shadow-[var(--shadow-card-hover)]'
              : ''
          }`}
          bodyClassName="flex min-h-0 flex-1 flex-col"
        >
          {pointHighlight && (
            <div className="pointer-events-none absolute -top-3 left-3 z-20 inline-flex items-center gap-1 rounded-full bg-[var(--accent-blue)] px-2.5 py-0.5 text-[11px] font-medium text-white shadow-sm">
              <Wand2 className="h-3 w-3" />
              <span>点击微调 · {mod.title}</span>
            </div>
          )}

          {!hideHeader && (
            <div {...headerHandlers} className={`${headerClassName} border-b border-rail`}>
              <span className="truncate text-[12px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                {mod.title}
              </span>

              <div
                onPointerDown={(e) => e.stopPropagation()}
                className="flex shrink-0 items-center gap-1 opacity-70 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
              >
                <GlassButtonGroup
                  size="sm"
                  material="clear"
                  aria-label={`${mod.title} 模块操作`}
                  className="!p-0.5"
                >
                  <GlassButtonGroupItem
                    title="指定此组件让 AI 微调改造（也可 Alt+点击）"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectPointTarget(pointTarget);
                    }}
                    className="!h-6 !px-2 !text-[11px]"
                  >
                    <Wand2 className="h-3 w-3 text-[var(--accent-blue)]" />
                    <span>微调</span>
                  </GlassButtonGroupItem>

                  {onRollbackLastSnapshot && (
                    <GlassButtonGroupItem
                      title="回退工作区最近快照"
                      aria-label="回退工作区最近快照"
                      onClick={(e) => {
                        e.stopPropagation();
                        void onRollbackLastSnapshot();
                      }}
                      className="!h-6 !min-w-6 !px-1.5"
                    >
                      <RotateCcw className="h-3 w-3" />
                    </GlassButtonGroupItem>
                  )}

                  {onExportModule && (
                    <GlassButtonGroupItem
                      title="导出此模块分享包"
                      aria-label="导出此模块"
                      onClick={(e) => {
                        e.stopPropagation();
                        onExportModule(mod.id);
                      }}
                      className="!h-6 !min-w-6 !px-1.5"
                    >
                      <Download className="h-3 w-3" />
                    </GlassButtonGroupItem>
                  )}

                  <GlassButtonGroupSeparator />

                  <GlassButtonGroupItem
                    title="收起并休眠此模块"
                    aria-label="收起此模块"
                    onClick={(e) => {
                      e.stopPropagation();
                      onHide(mod.id);
                    }}
                    className="!h-6 !min-w-6 !px-1.5"
                  >
                    <EyeOff className="h-3 w-3" />
                  </GlassButtonGroupItem>
                </GlassButtonGroup>
              </div>
            </div>
          )}

          {/* 子模块内容区显式承接 CanvasGlassSurface 缩放自适应上下文 */}
          <CanvasGlassSurface
            zoom={effectiveZoom}
            moving={effectiveMoving}
            forceOff={glassForceOff}
            ref={bodyRef}
            onWheel={handleBodyWheel}
            className={`porcelain-scroll relative min-h-0 flex-1 overflow-auto ${bodyPaddingClass}`}
          >
            <ModuleErrorBoundary
              moduleId={mod.id}
              title={mod.title}
              filePath={mod.filePath}
              quarantinedInfo={quarantinedInfo}
              onErrorChange={onErrorChange}
              onRepairWithAI={onRepairWithAI}
              onRollbackLastSnapshot={onRollbackLastSnapshot}
              onHide={onHide}
            >
              <Suspense fallback={<ModuleLoadingFallback title={mod.title} />}>
                <ModuleComp
                  moduleId={mod.id}
                  onAskAI={onAskAI}
                  onRequestPointEdit={() => onSelectPointTarget(pointTarget)}
                  onRequestHide={() => onHide(mod.id)}
                  onRollbackLastSnapshot={onRollbackLastSnapshot}
                />
              </Suspense>
            </ModuleErrorBoundary>
          </CanvasGlassSurface>

          {overlay}
        </RailPanel>
      </CanvasGlassSurface>

      {contextMenu && (
        <CanvasGlassSurface
          zoom={1}
          moving={false}
          onPointerDown={(e) => e.stopPropagation()}
          style={{ position: 'fixed', left: `${contextMenu.x}px`, top: `${contextMenu.y}px`, zIndex: 80 }}
        >
          <RailPanel
            rivets
            padded={false}
            elevated
            className="pop-surface w-48 p-1.5 text-[12px] shadow-[var(--shadow-popover)]"
          >
            <button
              type="button"
              onClick={() => {
                closeMenu();
                onSelectPointTarget(pointTarget);
              }}
              className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              <Wand2 className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
              <span>微调改造此模块</span>
            </button>
            {onRollbackLastSnapshot && (
              <button
                type="button"
                onClick={() => {
                  closeMenu();
                  void onRollbackLastSnapshot();
                }}
                className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>回退最近快照</span>
              </button>
            )}
            {onReset && resetLabel && (
              <button
                type="button"
                onClick={() => {
                  closeMenu();
                  onReset();
                }}
                className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{resetLabel}</span>
              </button>
            )}
            {onExportModule && (
              <button
                type="button"
                onClick={() => {
                  closeMenu();
                  onExportModule(mod.id);
                }}
                className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Download className="h-3.5 w-3.5" />
                <span>导出此模块（分享）</span>
              </button>
            )}
            <RailDivider className="my-1" />
            <button
              type="button"
              onClick={() => {
                closeMenu();
                onHide(mod.id);
              }}
              className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <EyeOff className="h-3.5 w-3.5" />
              <span>收起并休眠此模块</span>
            </button>
          </RailPanel>
        </CanvasGlassSurface>
      )}
    </>
  );
}

/** 停靠在左侧独立栏位中的模块卡片（向后兼容保留，1:1 视口满血 WebGL2 折射） */
export function DockedModuleFrame({
  onResetDockWidth,
  ...shared
}: DockedModuleFrameProps) {
  return (
    <ModuleCardShell
      {...shared}
      zoom={1}
      moving={false}
      resetLabel="重置栏宽"
      onReset={onResetDockWidth}
      className="group relative flex h-full min-h-0 flex-1 flex-col overflow-visible"
      headerClassName="flex h-8 shrink-0 items-center justify-between px-3"
      bodyPaddingClass="p-3.5"
    />
  );
}

/** 轻量无框悬浮伴侣宿主（视口固定 100% 满血 WebGL2 折射 + 局部自愈与 Alt+点击改造） */
export function CompanionModuleHost({
  mod,
  altPressed,
  quarantinedInfo,
  onSelectPointTarget,
  onRepairWithAI,
  onRollbackLastSnapshot,
  onAskAI,
  onHide,
  onErrorChange,
}: SharedModuleActions) {
  const pointTarget = useMemo<PointTarget>(
    () => ({
      moduleId: mod.id,
      title: mod.title,
      filePath: mod.filePath,
      ...(mod.kvKeys?.length ? { kvKeys: mod.kvKeys } : {}),
      ...(mod.collections?.length ? { collections: mod.collections } : {}),
    }),
    [mod.id, mod.title, mod.filePath, mod.kvKeys, mod.collections]
  );

  const ModuleComp = resolveModuleComponent(mod);

  return (
    <CanvasGlassSurface
      zoom={1}
      moving={false}
      data-module-id={mod.id}
      data-file-path={mod.filePath}
      onClickCapture={(e) => {
        if (e.altKey || altPressed) {
          e.preventDefault();
          e.stopPropagation();
          onSelectPointTarget(pointTarget);
        }
      }}
      className="pointer-events-none fixed inset-0 z-[35]"
    >
      <ModuleErrorBoundary
        moduleId={mod.id}
        title={mod.title}
        filePath={mod.filePath}
        quarantinedInfo={quarantinedInfo}
        onErrorChange={onErrorChange}
        onRepairWithAI={onRepairWithAI}
        onRollbackLastSnapshot={onRollbackLastSnapshot}
        onHide={onHide}
      >
        <Suspense fallback={null}>
          <ModuleComp
            moduleId={mod.id}
            onAskAI={onAskAI}
            onRequestPointEdit={() => onSelectPointTarget(pointTarget)}
            onRequestHide={() => onHide(mod.id)}
            onRollbackLastSnapshot={onRollbackLastSnapshot}
          />
        </Suspense>
      </ModuleErrorBoundary>
    </CanvasGlassSurface>
  );
}

/** 整屏独占画布槽位宿主（dock === 'full'，视口 1:1 满血运行真 WebGL2 折射） */
export function FullCanvasModuleHost({
  mod,
  altPressed,
  quarantinedInfo,
  onSelectPointTarget,
  onRepairWithAI,
  onRollbackLastSnapshot,
  onAskAI,
  onHide,
  onErrorChange,
}: SharedModuleActions) {
  const [hovered, setHovered] = useState(false);
  const pointTarget = useMemo<PointTarget>(
    () => ({
      moduleId: mod.id,
      title: mod.title,
      filePath: mod.filePath,
      ...(mod.kvKeys?.length ? { kvKeys: mod.kvKeys } : {}),
      ...(mod.collections?.length ? { collections: mod.collections } : {}),
    }),
    [mod.id, mod.title, mod.filePath, mod.kvKeys, mod.collections]
  );
  const ModuleComp = resolveModuleComponent(mod);
  const pointHighlight = altPressed && hovered;

  return (
    <CanvasGlassSurface
      zoom={1}
      moving={false}
      data-module-id={mod.id}
      data-file-path={mod.filePath}
      data-point-hover={pointHighlight ? 'true' : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClickCapture={(e) => {
        if (e.altKey || altPressed) {
          e.preventDefault();
          e.stopPropagation();
          onSelectPointTarget(pointTarget);
        }
      }}
      style={{ cursor: pointHighlight ? 'crosshair' : undefined }}
      className="relative h-full w-full overflow-hidden"
    >
      {pointHighlight && (
        <div className="pointer-events-none absolute top-4 left-4 z-20 inline-flex items-center gap-1 rounded-full bg-[var(--accent-blue)] px-2.5 py-0.5 text-[11px] font-medium text-white shadow-sm">
          <Wand2 className="h-3 w-3" />
          <span>点击改造 · {mod.title}</span>
        </div>
      )}

      <ModuleErrorBoundary
        moduleId={mod.id}
        title={mod.title}
        filePath={mod.filePath}
        quarantinedInfo={quarantinedInfo}
        onErrorChange={onErrorChange}
        onRepairWithAI={onRepairWithAI}
        onRollbackLastSnapshot={onRollbackLastSnapshot}
        onHide={onHide}
      >
        <Suspense fallback={<ModuleLoadingFallback title={mod.title} />}>
          <ModuleComp
            moduleId={mod.id}
            onAskAI={onAskAI}
            onRequestPointEdit={() => onSelectPointTarget(pointTarget)}
            onRequestHide={() => onHide(mod.id)}
            onRollbackLastSnapshot={onRollbackLastSnapshot}
          />
        </Suspense>
      </ModuleErrorBoundary>
    </CanvasGlassSurface>
  );
}

/** 无限画布世界坐标系中的自由可拖拽、可缩放模块卡片（亦支持 embedded 嵌入画布节点槽位） */
export function ModuleFrame({
  index,
  zIndex,
  onFocus,
  zoom = 1,
  worldSpace = true,
  embedded = false,
  selected = false,
  embeddedPosition,
  onEmbeddedMove,
  onLayoutChange,
  ...shared
}: ModuleFrameProps) {
  const { mod, altPressed } = shared;
  const safeZoom = normalizeZoom(zoom);
  const zoomRef = useRef(safeZoom);
  zoomRef.current = safeZoom;

  const defaultLayout = useMemo<ModuleLayout>(
    () => ({
      x: mod.defaultLayout?.x ?? 120 + (index % 3) * 48,
      y: mod.defaultLayout?.y ?? 110 + (index % 4) * 36,
      w: mod.defaultLayout?.w ?? 360,
      h: mod.defaultLayout?.h ?? 260,
    }),
    [mod.defaultLayout, index]
  );

  const [layout, setLayout] = useKV<ModuleLayout>(`__layout_${mod.id}`, defaultLayout);
  const [dragDelta, setDragDelta] = useState({ dx: 0, dy: 0 });
  const [resizeSize, setResizeSize] = useState<{ w: number; h: number } | null>(null);
  const [isInteracting, setIsInteracting] = useState(false);
  const [containerBounds, setContainerBounds] = useState<{ maxW: number; maxH: number } | undefined>(undefined);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (embedded || worldSpace) return;
    const syncBounds = () => {
      if (cardRef.current) setContainerBounds(readContainerBounds(cardRef.current));
    };
    syncBounds();
    window.addEventListener('resize', syncBounds);
    const parent = cardRef.current?.offsetParent as HTMLElement | null;
    const ro = typeof ResizeObserver !== 'undefined' && parent ? new ResizeObserver(syncBounds) : null;
    if (ro && parent) ro.observe(parent);
    return () => {
      window.removeEventListener('resize', syncBounds);
      ro?.disconnect();
    };
  }, [embedded, worldSpace]);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const resizeRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originW: number;
    originH: number;
  } | null>(null);

  // 内嵌模式：位于 InfiniteCanvas 节点容器内，复用精密轨道铆钉卡壳、悬停跟手拖拽与独立自愈沙盒
  if (embedded) {
    const handleEmbeddedDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || altPressed || !onEmbeddedMove || !embeddedPosition) return;
      e.preventDefault();
      e.stopPropagation();
      onFocus(mod.id);
      setIsInteracting(true);
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: embeddedPosition.x,
        originY: embeddedPosition.y,
      };
    };

    const handleEmbeddedDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const active = dragRef.current;
      if (!active || active.pointerId !== e.pointerId || !onEmbeddedMove) return;
      const z = zoomRef.current;
      onEmbeddedMove(
        Math.round(active.originX + (e.clientX - active.startX) / z),
        Math.round(active.originY + (e.clientY - active.startY) / z)
      );
    };

    const handleEmbeddedDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
      const active = dragRef.current;
      if (!active || active.pointerId !== e.pointerId) return;
      dragRef.current = null;
      setIsInteracting(false);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    };

    return (
      <ModuleCardShell
        {...shared}
        zoom={safeZoom}
        moving={isInteracting}
        cardRef={cardRef}
        selected={selected}
        onPointerDownCard={() => onFocus(mod.id)}
        className="group relative flex h-full w-full flex-col overflow-visible"
        headerClassName={`flex h-8.5 shrink-0 items-center justify-between gap-2 px-3 ${
          onEmbeddedMove ? 'cursor-grab active:cursor-grabbing' : ''
        }`}
        headerHandlers={
          onEmbeddedMove
            ? {
                onPointerDown: handleEmbeddedDragStart,
                onPointerMove: handleEmbeddedDragMove,
                onPointerUp: handleEmbeddedDragEnd,
                onPointerCancel: handleEmbeddedDragEnd,
              }
            : undefined
        }
        bodyPaddingClass="p-3.5"
      />
    );
  }

  const resolvedPos = resolvePosition(layout.x, layout.y, 0, 0, worldSpace, containerBounds);

  const handleDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || altPressed) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus(mod.id);
    setIsInteracting(true);
    e.currentTarget.setPointerCapture(e.pointerId);
    const curBounds = worldSpace ? undefined : readContainerBounds(cardRef.current);
    const startPos = resolvePosition(layout.x, layout.y, 0, 0, worldSpace, curBounds);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: startPos.x,
      originY: startPos.y,
    };
  };

  const handleDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    const z = zoomRef.current;
    const worldDx = (e.clientX - active.startX) / z;
    const worldDy = (e.clientY - active.startY) / z;
    const pos = resolvePosition(
      active.originX,
      active.originY,
      worldDx,
      worldDy,
      worldSpace,
      worldSpace ? undefined : readContainerBounds(cardRef.current)
    );
    setDragDelta({ dx: pos.x - active.originX, dy: pos.y - active.originY });
  };

  const handleDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setIsInteracting(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if already released
    }
    const z = zoomRef.current;
    const worldDx = (e.clientX - active.startX) / z;
    const worldDy = (e.clientY - active.startY) / z;
    const pos = resolvePosition(
      active.originX,
      active.originY,
      worldDx,
      worldDy,
      worldSpace,
      worldSpace ? undefined : readContainerBounds(cardRef.current)
    );
    setDragDelta({ dx: 0, dy: 0 });
    if (pos.x !== layout.x || pos.y !== layout.y) {
      const next = { ...layout, x: pos.x, y: pos.y };
      setLayout(next);
      onLayoutChange?.(next);
    }
  };

  const handleResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || altPressed) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus(mod.id);
    setIsInteracting(true);
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originW: layout.w,
      originH: layout.h,
    };
  };

  const handleResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const active = resizeRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    const z = zoomRef.current;
    setResizeSize(
      resolveSize(
        resolvedPos.x,
        resolvedPos.y,
        active.originW,
        active.originH,
        (e.clientX - active.startX) / z,
        (e.clientY - active.startY) / z,
        worldSpace,
        worldSpace ? undefined : readContainerBounds(cardRef.current)
      )
    );
  };

  const handleResizeEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const active = resizeRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    resizeRef.current = null;
    setIsInteracting(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const z = zoomRef.current;
    const nextSize = resolveSize(
      resolvedPos.x,
      resolvedPos.y,
      active.originW,
      active.originH,
      (e.clientX - active.startX) / z,
      (e.clientY - active.startY) / z,
      worldSpace,
      worldSpace ? undefined : readContainerBounds(cardRef.current)
    );
    setResizeSize(null);
    if (nextSize.w !== layout.w || nextSize.h !== layout.h) {
      const next = { ...layout, w: nextSize.w, h: nextSize.h };
      setLayout(next);
      onLayoutChange?.(next);
    }
  };

  const activeW = resizeSize?.w ?? layout.w;
  const activeH = resizeSize?.h ?? layout.h;

  return (
    <ModuleCardShell
      {...shared}
      zoom={safeZoom}
      moving={isInteracting || dragDelta.dx !== 0 || dragDelta.dy !== 0 || resizeSize !== null}
      cardRef={cardRef}
      resetLabel="重置位置与大小"
      onReset={() => {
        setLayout(defaultLayout);
        onLayoutChange?.(defaultLayout);
      }}
      onPointerDownCard={(e) => {
        e.stopPropagation();
        onFocus(mod.id);
      }}
      style={{
        position: 'absolute',
        left: `${resolvedPos.x}px`,
        top: `${resolvedPos.y}px`,
        width: `${activeW}px`,
        height: `${activeH}px`,
        zIndex,
        transform:
          dragDelta.dx !== 0 || dragDelta.dy !== 0
            ? `translate3d(${dragDelta.dx}px, ${dragDelta.dy}px, 0)`
            : undefined,
      }}
      className="group flex h-full w-full flex-col overflow-visible"
      headerClassName="flex h-8.5 shrink-0 cursor-grab items-center justify-between gap-2 px-3 active:cursor-grabbing"
      headerHandlers={{
        onPointerDown: handleDragStart,
        onPointerMove: handleDragMove,
        onPointerUp: handleDragEnd,
        onPointerCancel: handleDragEnd,
      }}
      bodyPaddingClass="p-4"
      overlay={
        <div
          onPointerDown={handleResizeStart}
          onPointerMove={handleResizeMove}
          onPointerUp={handleResizeEnd}
          onPointerCancel={handleResizeEnd}
          title="拖拽调整尺寸"
          className="absolute right-0 bottom-0 h-5 w-5 cursor-nwse-resize opacity-0 transition-opacity duration-150 group-hover:opacity-100"
        >
          <svg
            viewBox="0 0 12 12"
            className="absolute right-1.5 bottom-1.5 h-2.5 w-2.5 text-[var(--text-tertiary)]"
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
      }
    />
  );
}
