import React, {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { followGlass } from '@/components/liquid-glass/glass-layer';
import { getGlassEngine, type GlassView } from '@/components/liquid-glass/engine';
import {
  GlassBadge as UpstreamGlassFlowBadge,
  type GlassBadgeProps as UpstreamGlassFlowBadgeProps,
} from '@/components/liquid-glass/glass-badge';

const glassOutputSelector = [
  '[data-glass-host] > canvas[aria-hidden]',
  '[data-glass-popup] > canvas[aria-hidden]',
  '[data-glass-anchor] > canvas[aria-hidden]',
  '[role="switch"] > canvas[aria-hidden]',
  '[role="checkbox"] > canvas[aria-hidden]',
].join(', ');

/** 实底面板内的 WebGL2 瓷白液态玻璃按钮统一样式：保留高光边、光标随动与微弹簧按压，零 DOM 采样开销。 */
export const PORCELAIN_GLASS_BTN_CLASS =
  'bg-white/95 text-neutral-900 border border-black/[0.08] dark:bg-white/[0.12] dark:text-white dark:border-white/[0.14]';

let glassFrostWarmed = false;

/**
 * 空闲期单帧离屏预热 WebGL2 共享画布（≥ 560×420）与双通道毛玻璃模糊 FBO，
 * 避免首次点击「蓝图菜单 / 空间切换 / 人设弹窗」时触发 500ms 级 GPU 冷启动扩表与着色器编译卡顿。
 */
export function prewarmGlassFrost(): void {
  if (glassFrostWarmed || typeof document === 'undefined') return;
  const engine = getGlassEngine();
  if (!engine) return;
  glassFrostWarmed = true;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const W = 680;
  const H = 560;
  let removed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    engine.remove(view);
    canvas.width = 0;
    canvas.height = 0;
  };

  const view: GlassView = {
    canvas,
    ctx,
    dirty: true,
    visible: true,
    step: () => false,
    lens: () => ({
      left: 0,
      top: 0,
      width: W,
      height: H,
      unit: 1,
      cx: W / 2,
      cy: H / 2,
      hx: W / 2 - 20,
      hy: H / 2 - 20,
      radius: 26,
      bodyX: 0,
      bevel: 42,
      shadow: 0,
      shadowSoftness: 1,
      shadowOffset: 0,
      strength: 1,
      color: [1, 1, 1],
      surface: [0.96, 0.96, 0.97],
      edgeClear: 0.2,
      cursorLight: false,
      pointerLight: false,
      screenX: W / 2,
      screenY: H / 2,
      refraction: {
        paint: (back) => {
          back.fillStyle = '#f5f5f7';
          back.fillRect(0, 0, W, H);
        },
        refract: 1,
        magnify: 0,
        dispersion: 0.12,
        blurCenter: 0.35,
        blurEdge: 2.2,
        frost: 0.6,
        blur: 10.25,
        blurMix: 0.89,
      },
    }),
    drawn: cleanup,
    lost: cleanup,
  };

  engine.add(view);
  engine.wake();
  window.setTimeout(cleanup, 1200);
}

/** Keep optical output out of subsequent backdrop captures; text and content canvases still refract. */
export function useExcludeGlassOutputFromBackdrops(): void {
  useLayoutEffect(() => {
    const mark = (element: Element) => {
      if (!element.hasAttribute('data-glass-skip')) {
        element.setAttribute('data-glass-skip', '');
      }
    };
    document.body.querySelectorAll(glassOutputSelector).forEach(mark);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.tagName === 'CANVAS') {
            if (node.hasAttribute('aria-hidden') && node.matches(glassOutputSelector)) {
              mark(node);
            }
            continue;
          }
          // 高频消息流纯文本/单层内联元素跳过整棵子树选择器扫描
          if (node.childElementCount === 0) continue;
          node.querySelectorAll(glassOutputSelector).forEach(mark);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
}

/* ==========================================================================
 * 1. 主题同步守护（让 Liquid Glass WebGL2 控件自动识别 flexoki-dark / dark）
 * ==========================================================================
 * 上游 controls/glass/runtime.ts 通过 `el.closest('[data-theme]') === 'dark'`
 * 或 `document.documentElement.classList.contains('dark')` 判定暗色。
 * 白境暗色轨在 <html> 上使用 `data-theme="flexoki-dark"`；
 * 此同步器在客户端将 <body data-theme="dark"> 与 <html class="dark"> 自动对齐，
 * 既不改动 <html> 的 dataset.theme，又使全套 21 个组件与 Tailwind `dark:` 零侵入识别深浅色。
 */

function syncDocumentDarkBridge(): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const body = document.body;
  const theme = root.getAttribute('data-theme') ?? '';
  const isDark = theme === 'dark' || theme === 'flexoki-dark';

  if (isDark) {
    if (!root.classList.contains('dark')) {
      root.classList.add('dark');
    }
    if (body && body.getAttribute('data-theme') !== 'dark') {
      body.setAttribute('data-theme', 'dark');
    }
  } else {
    if (root.classList.contains('dark')) {
      root.classList.remove('dark');
    }
    if (body && body.hasAttribute('data-theme')) {
      body.removeAttribute('data-theme');
    }
  }
}

let themeBridgeInstalled = false;

function ensureGlobalThemeBridge(): void {
  if (themeBridgeInstalled || typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return;
  }
  themeBridgeInstalled = true;
  syncDocumentDarkBridge();
  const observer = new MutationObserver(() => {
    syncDocumentDarkBridge();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureGlobalThemeBridge, { once: true });
  } else {
    ensureGlobalThemeBridge();
  }
}

/**
 * 显式在顶层组件挂载主题桥接同步（模块加载时亦会自动激活，幂等零额外开销）。
 */
export function useSyncLiquidGlassTheme(): void {
  useEffect(() => {
    ensureGlobalThemeBridge();
    syncDocumentDarkBridge();
  }, []);
}

/* ==========================================================================
 * 2. 无限画布缩放自适应原语（1:1 满血 WebGL2 折射 ↔ 缩放/拖拽 0 GPU 高清 CSS 玻璃退化）
 * ========================================================================== */

/** 判定画布处于 1:1 比例的容差阈值（2% 以内视为 100% 满血折射态） */
export const CANVAS_GLASS_ZOOM_EPSILON = 0.02;

/** 容器或节点退化属性类型 */
export type GlassOffProps = {
  'data-glass-off'?: '';
};

const GLASS_OFF_ON: GlassOffProps = Object.freeze({ 'data-glass-off': '' });
const GLASS_OFF_NONE: GlassOffProps = Object.freeze({});

/**
 * 根据画布当前 `zoom` 与 `moving`（拖拽/惯性平移/缩放动画中）计算是否应关闭 WebGL2 折射。
 * WebGL2 屏幕空间折射采样要求宿主未处于非 1:1 CSS `scale()` 变换中。
 */
export function isCanvasGlassOff(zoom = 1, moving = false): boolean {
  const safeZoom = Number.isFinite(zoom) ? zoom : 1;
  return Math.abs(safeZoom - 1) > CANVAS_GLASS_ZOOM_EPSILON || Boolean(moving);
}

/**
 * 生成可直接展开到 DOM 元素的 `{ 'data-glass-off': '' }` 属性包。
 */
export function getGlassOffProps(glassOff: boolean): GlassOffProps {
  return glassOff ? GLASS_OFF_ON : GLASS_OFF_NONE;
}

export interface CanvasGlassScaleState {
  /** 当前画布缩放倍率（视口固定层默认为 1） */
  zoom: number;
  /** 当前画布是否处于拖拽平移或连续缩放中 */
  moving: boolean;
  /** 是否退化为 0 GPU 开销的高清 CSS 玻璃态（`Math.abs(zoom - 1) > 0.02 || moving`） */
  glassOff: boolean;
  /** 可直接展开到宿主容器的 data 属性（退化时为 `{ 'data-glass-off': '' }`，否则为 `{}`） */
  glassOffProps: GlassOffProps;
}

const DEFAULT_CANVAS_GLASS_STATE: CanvasGlassScaleState = Object.freeze({
  zoom: 1,
  moving: false,
  glassOff: false,
  glassOffProps: GLASS_OFF_NONE,
});

const CanvasGlassScaleContext = createContext<CanvasGlassScaleState>(DEFAULT_CANVAS_GLASS_STATE);

export interface CanvasGlassScaleProviderProps {
  zoom?: number;
  moving?: boolean;
  /** 显式强制关闭或开启（默认按 `Math.abs(zoom - 1) > 0.02 || moving` 自动计算） */
  forceOff?: boolean;
  children?: ReactNode;
}

/**
 * 向子树广播无限画布当前 `zoom` / `moving` / `glassOff` 状态。
 * 视口固定层（顶栏、底栏、抽屉、弹窗、浮层）位于此 Provider 之外或独立 `zoom={1}`，始终 100% 满血运行 WebGL2 折射。
 */
export function CanvasGlassScaleProvider({
  zoom = 1,
  moving = false,
  forceOff,
  children,
}: CanvasGlassScaleProviderProps) {
  useSyncLiquidGlassTheme();

  const glassOff = forceOff !== undefined ? Boolean(forceOff) : isCanvasGlassOff(zoom, moving);

  const value = useMemo<CanvasGlassScaleState>(
    () => ({
      zoom,
      moving,
      glassOff,
      glassOffProps: getGlassOffProps(glassOff),
    }),
    [zoom, moving, glassOff],
  );

  return (
    <CanvasGlassScaleContext.Provider value={value}>
      {children}
    </CanvasGlassScaleContext.Provider>
  );
}

/**
 * 读取当前上下文是否应退化关闭 WebGL2 折射（`boolean`）。
 * - 在视口固定层（顶栏/底栏/抽屉/设置/弹窗）或 `100%` 静止画布中返回 `false`（满血 WebGL2）。
 * - 在非 `100%` 缩放鸟瞰或高速拖拽画布中返回 `true`（0 GPU 高清 CSS 玻璃态）。
 */
export function useCanvasGlassOff(): boolean {
  return useContext(CanvasGlassScaleContext).glassOff;
}

/**
 * 读取完整画布玻璃自适应状态：`{ zoom, moving, glassOff, glassOffProps }`。
 */
export function useCanvasGlassScale(): CanvasGlassScaleState {
  return useContext(CanvasGlassScaleContext);
}

/**
 * 读取可直接展开至容器的 `glassOffProps`（`{ 'data-glass-off': '' }` 或 `{}`）。
 */
export function useCanvasGlassOffProps(): GlassOffProps {
  return useContext(CanvasGlassScaleContext).glassOffProps;
}

export interface CanvasGlassSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  /** 当前无限画布缩放比例（默认 `1`） */
  zoom?: number;
  /** 是否正在平移或连续缩放中（默认 `false`） */
  moving?: boolean;
  /** 可选显式覆盖退化开关 */
  forceOff?: boolean;
  children?: ReactNode;
}

/**
 * 无限画布缩放自适应宿主层：
 * - 自动注入 `CanvasGlassScaleProvider`；
 * - 当 `Math.abs(zoom - 1) > 0.02 || moving` 时自动挂载 `data-glass-off=""`，驱动子树平滑切换至 0 GPU 开销的高清 CSS 玻璃态；
 * - 当画布回到 `100%` 静止态时，自动通知内部所有 `[data-glass-host]` 重新测量新坐标并唤醒 WebGL2 实时折射。
 */
export const CanvasGlassSurface = forwardRef<HTMLDivElement, CanvasGlassSurfaceProps>(
  function CanvasGlassSurface(
    { zoom = 1, moving = false, forceOff, children, className = '', ...rest },
    forwardedRef,
  ) {
    useSyncLiquidGlassTheme();

    const innerRef = useRef<HTMLDivElement | null>(null);
    const glassOff = forceOff !== undefined ? Boolean(forceOff) : isCanvasGlassOff(zoom, moving);
    const glassOffProps = getGlassOffProps(glassOff);
    const wasOffRef = useRef<boolean>(glassOff);

    const state = useMemo<CanvasGlassScaleState>(
      () => ({
        zoom,
        moving,
        glassOff,
        glassOffProps,
      }),
      [zoom, moving, glassOff, glassOffProps],
    );

    // 从缩放/拖拽退化态恢复到 1:1 静止态时，立即刷新子树中所有玻璃宿主的位置快照
    useLayoutEffect(() => {
      const root = innerRef.current;
      const wasOff = wasOffRef.current;
      wasOffRef.current = glassOff;
      if (!glassOff && wasOff && root) {
        const hosts = root.querySelectorAll<HTMLElement>('[data-glass-host]');
        hosts.forEach((host) => {
          host.dispatchEvent(new Event('glass-measure'));
        });
        followGlass(root);
      }
    }, [glassOff]);

    return (
      <CanvasGlassScaleContext.Provider value={state}>
        <div
          ref={(node) => {
            innerRef.current = node;
            if (typeof forwardedRef === 'function') {
              forwardedRef(node);
            } else if (forwardedRef) {
              forwardedRef.current = node;
            }
          }}
          data-canvas-glass-surface=""
          {...glassOffProps}
          className={className || undefined}
          {...rest}
        >
          {children}
        </div>
      </CanvasGlassScaleContext.Provider>
    );
  },
);

/* ==========================================================================
 * 3. 官网同款精密画廊布局积木（1px border-rail 细轨道 + 交点十字微铆钉 Rivet）
 *    严格对齐 liquidglass.onemorethink.dev 极净画廊面板质感，自动适配亮暗主题
 * ========================================================================== */

export type RivetCorner = 'tl' | 'tr' | 'bl' | 'br';
export type RivetVariant = 'cross' | 'node';

export interface RivetProps extends Omit<HTMLAttributes<HTMLElement>, 'children'> {
  /** 铆钉在轨道交点处的四角方位（不传时可由外部 style/className 自由定位） */
  position?: RivetCorner;
  /** `cross`：精密微十字交点铆钉（默认）；`node`：官网极简方点铆钉 */
  variant?: RivetVariant;
}

/**
 * 兼容保留的空铆钉占位组件（已按苹果极简规范全局隐藏四角十字小加号装饰，避免干扰视觉和增加无用 DOM）。
 */
export function Rivet(_props: RivetProps) {
  return null;
}

export interface CornerRivetsProps {
  /** `true` 渲染全部四角；也可传入如 `['tl', 'tr']` 或 `['bl', 'br']` 仅标记指定交点 */
  corners?: boolean | readonly RivetCorner[];
  variant?: RivetVariant;
}

/**
 * 兼容保留的空角钉占位组件（全局不渲染四角十字小加号）。
 */
export function CornerRivets(_props: CornerRivetsProps) {
  return null;
}

export type RailEdges = 'all' | 'x' | 'y' | 'top' | 'bottom' | 'none';
export type RailSurfaceTone = 'transparent' | 'canvas' | 'panel' | 'stage';

const RAIL_EDGE_CLASSES: Record<RailEdges, string> = {
  all: 'border border-rail',
  x: 'border-x border-rail',
  y: 'border-y border-rail',
  top: 'border-t border-rail',
  bottom: 'border-b border-rail',
  none: '',
};

const RAIL_SURFACE_CLASSES: Record<RailSurfaceTone, string> = {
  transparent: '',
  canvas: 'bg-[var(--bg-canvas)]',
  panel: 'rail-surface',
  stage: 'bg-[var(--stage,var(--bg-canvas-subtle))]',
};

export interface RailFrameProps extends HTMLAttributes<HTMLDivElement> {
  /** 轨道边线方向（默认 `'all'` 四周 `1px border-rail`；官网通栏画廊常用 `'x'`） */
  edges?: RailEdges;
  /** 底面材质（默认 `'transparent'`） */
  surface?: RailSurfaceTone;
  /** 是否在四角交点渲染精密微十字铆钉（默认 `true`，也可传指定角数组如 `['tl', 'tr']`） */
  rivets?: boolean | readonly RivetCorner[];
  /** 铆钉样式（默认 `'cross'`） */
  rivetVariant?: RivetVariant;
  children?: ReactNode;
}

/**
 * 精密画廊轨道外框（`<RailFrame>`）：`1px` `border-rail` 结构细线 + 可选四角交点微铆钉。
 */
export const RailFrame = forwardRef<HTMLDivElement, RailFrameProps>(function RailFrame(
  {
    edges = 'all',
    surface = 'transparent',
    rivets: _rivets = false,
    rivetVariant: _rivetVariant = 'cross',
    className = '',
    children,
    ...rest
  },
  ref,
) {
  return (
    <div
      ref={ref}
      className={`rail-frame relative ${RAIL_EDGE_CLASSES[edges]} ${RAIL_SURFACE_CLASSES[surface]} ${className}`.trim()}
      {...rest}
    >
      {children}
    </div>
  );
});

export interface RailPanelProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  /** 是否在四角渲染精密微十字铆钉（默认 `true`，圆角面板时可传 `false`） */
  rivets?: boolean | readonly RivetCorner[];
  rivetVariant?: RivetVariant;
  /** 可选顶部轨道标题栏内容 */
  header?: ReactNode;
  /** 可选底部轨道操作栏内容 */
  footer?: ReactNode;
  /** 是否默认附带舒适内边距（默认 `true`） */
  padded?: boolean;
  /** 是否叠加轻柔单层重力阴影（默认 `false`，保持画廊纯平精密感） */
  elevated?: boolean;
  /** 内容区附加类名 */
  bodyClassName?: string;
  children?: ReactNode;
}

/**
 * 精密画廊内容面板（`<RailPanel>`）：带 `.rail-surface` 画廊表面、`1px border-rail` 细框与四角微十字铆钉。
 */
export const RailPanel = forwardRef<HTMLDivElement, RailPanelProps>(function RailPanel(
  {
    rivets: _rivets = false,
    rivetVariant: _rivetVariant = 'cross',
    header,
    footer,
    padded = true,
    elevated = false,
    bodyClassName = '',
    className = '',
    children,
    ...rest
  },
  ref,
) {
  return (
    <div
      ref={ref}
      className={`rail-surface relative ${elevated ? 'shadow-[var(--shadow-card)]' : ''} ${className}`.trim()}
      {...rest}
    >
      {header ? (
        <div className="relative border-b border-rail px-4 py-2.5">{header}</div>
      ) : null}
      <div className={`${padded ? 'p-4' : ''} ${bodyClassName}`.trim()}>{children}</div>
      {footer ? (
        <div className="relative border-t border-rail px-4 py-2.5">{footer}</div>
      ) : null}
    </div>
  );
});

export interface RailSectionHeaderProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  /** 顶部微标签 / 分类眉题（可选） */
  eyebrow?: ReactNode;
  /** 主标题 */
  title: ReactNode;
  /** 辅助说明文案（可选） */
  description?: ReactNode;
  /** 右侧操作区（兼容 `action` 或 `trailing` 命名） */
  action?: ReactNode;
  trailing?: ReactNode;
  /** 是否渲染底部分隔轨道线（默认 `true`） */
  bordered?: boolean;
  /** 是否在底边左右轨道交点渲染微铆钉（默认 `false`） */
  rivets?: boolean | readonly RivetCorner[];
  rivetVariant?: RivetVariant;
}

/**
 * 精密画廊分区标题栏（`<RailSectionHeader>`）：对齐官网极净排印层级与 `1px` 轨道分隔线。
 */
export function RailSectionHeader({
  eyebrow,
  title,
  description,
  action,
  trailing,
  bordered = true,
  rivets: _rivets = false,
  rivetVariant: _rivetVariant = 'cross',
  className = '',
  ...rest
}: RailSectionHeaderProps) {
  const rightSlot = action ?? trailing;

  return (
    <div
      className={`relative flex items-center justify-between gap-4 px-4 py-3 ${bordered ? 'border-b border-rail' : ''} ${className}`.trim()}
      {...rest}
    >
      <div className="min-w-0 flex-1">
        {eyebrow ? (
          <div className="mb-0.5 text-[11px] font-medium tracking-[0.04em] text-[var(--text-tertiary)] uppercase tabular-nums">
            {eyebrow}
          </div>
        ) : null}
        <div className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
          {title}
        </div>
        {description ? (
          <div className="mt-0.5 text-[12px] leading-snug text-[var(--text-secondary)]">
            {description}
          </div>
        ) : null}
      </div>
      {rightSlot ? <div className=" flex shrink-0 items-center gap-2">{rightSlot}</div> : null}
    </div>
  );
}

export interface RailDividerProps extends HTMLAttributes<HTMLDivElement> {
  /** 分割线方向（默认 `'horizontal'`） */
  orientation?: 'horizontal' | 'vertical';
  /** 是否在两端交点渲染精密微铆钉（默认 `false`） */
  rivets?: boolean;
  rivetVariant?: RivetVariant;
  /** 可选居中微文案标签 */
  label?: ReactNode;
}

/**
 * 精密画廊 `1px` 轨道分割线（`<RailDivider>`）。
 */
export function RailDivider({
  orientation = 'horizontal',
  rivets: _rivets = false,
  rivetVariant: _rivetVariant = 'cross',
  label,
  className = '',
  ...rest
}: RailDividerProps) {
  if (orientation === 'vertical') {
    return (
      <div
        role="separator"
        aria-orientation="vertical"
        className={`rail-divider relative w-px self-stretch shrink-0 ${className}`.trim()}
        {...rest}
      />
    );
  }

  if (label) {
    return (
      <div
        role="separator"
        aria-orientation="horizontal"
        className={`relative flex w-full items-center gap-3 ${className}`.trim()}
        {...rest}
      >
        <span className="rail-divider h-px flex-1" />
        <span className="shrink-0 text-[11px] font-medium tracking-[0.03em] text-[var(--text-tertiary)]">
          {label}
        </span>
        <span className="rail-divider h-px flex-1" />
      </div>
    );
  }

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      className={`rail-divider relative h-px w-full shrink-0 ${className}`.trim()}
      {...rest}
    />
  );
}

/* ==========================================================================
 * 4. 光学玻璃胶囊徽章（默认静止自适应全宽 0 GPU 开销，flow={true} 委托上游跑马灯）
 * ========================================================================== */

export { UpstreamGlassFlowBadge as GlassFlowBadge };
export type GlassFlowBadgeProps = UpstreamGlassFlowBadgeProps;

export interface GlassBadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, 'children'> {
  children?: ReactNode;
  /** 分隔点或状态圆点颜色（CSS 颜色值） */
  dotColor?: string;
  /** 仅在 `flow={true}` 时生效：每秒跑马灯循环速度 */
  speed?: number;
  /** 背景光学着色浓度（0–1） */
  tint?: number;
  /** 开启后委托渲染上游 WebGL2 连续跑马灯 `GlassFlowBadge`；默认 `false` 渲染静止全宽光学玻璃胶囊（0 持续动画、静止 0 GPU 耗电） */
  flow?: boolean;
  className?: string;
}

/**
 * 过滤早先为适配上游固定窄框跑马灯而传入的硬编码固定宽度工具类（如 `w-16`、`!w-24`、`w-14!`、`!w-[64px]`），
 * 使静止徽章始终自适应完整包裹中文状态词，同时完整保留 `w-full` / `w-fit` / `min-w-*` / 颜色 / 字号 / 内边距等全部修饰类。
 */
const LEGACY_FIXED_BADGE_WIDTH_RE = /^!?(?:w-(?:\d+(?:\.\d+)?|\[\d+(?:\.\d+)?(?:px|rem)\]))!?$/;

function normalizeStaticBadgeClassName(className: string): string {
  if (!className) return '';
  return className
    .split(/\s+/)
    .filter((token) => token.length > 0 && !LEGACY_FIXED_BADGE_WIDTH_RE.test(token))
    .join(' ');
}

function flattenBadgeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenBadgeText).join('');
  return '';
}

const STATIC_BADGE_OPTICAL_STYLE: CSSProperties = {
  boxShadow:
    'inset 0 1px 0 rgba(255, 255, 255, 0.42), inset 0 -0.5px 0 rgba(0, 0, 0, 0.08), 0 1px 2.5px rgba(15, 23, 42, 0.12)',
  backdropFilter: 'saturate(180%) blur(12px)',
  WebkitBackdropFilter: 'saturate(180%) blur(12px)',
};

/**
 * 白境自适应光学玻璃胶囊徽章（`<GlassBadge>`）：
 * - 默认（`flow` 未开启）：静止、自适应全宽、绝不截断中文文案的光学玻璃胶囊，叠加顶部 `1px` 镜面内高光与微柔底影，静止态 **0 GPU 开销**；
 * - `flow={true}`：无缝委托上游 WebGL2 跑马灯 `<GlassFlowBadge>`。
 */
export const GlassBadge = forwardRef<HTMLSpanElement, GlassBadgeProps>(function GlassBadge(
  {
    children,
    dotColor,
    speed,
    tint,
    flow = false,
    className = '',
    style,
    ...rest
  },
  ref,
) {
  if (flow) {
    return (
      <UpstreamGlassFlowBadge
        dotColor={dotColor}
        speed={speed}
        tint={tint}
        className={className}
      >
        {flattenBadgeText(children)}
      </UpstreamGlassFlowBadge>
    );
  }

  const cleanedClass = normalizeStaticBadgeClassName(className);

  return (
    <span
      ref={ref}
      className={`whitespace-nowrap inline-flex w-auto shrink-0 select-none items-center justify-center [:where(&)]:rounded-full [:where(&)]:px-2.5 [:where(&)]:py-0.5 [:where(&)]:text-[11px] [:where(&)]:font-medium [:where(&)]:leading-tight [:where(&)]:tracking-tight [:where(&)]:bg-[#3291FF] [:where(&)]:text-white [:where(&)]:border [:where(&)]:border-white/22 dark:[:where(&)]:border-white/16 ${cleanedClass}`.trim()}
      style={style ? { ...STATIC_BADGE_OPTICAL_STYLE, ...style } : STATIC_BADGE_OPTICAL_STYLE}
      {...rest}
    >
      {dotColor ? (
        <span
          aria-hidden="true"
          className="mr-1.5 size-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: dotColor }}
        />
      ) : null}
      {children}
    </span>
  );
});
