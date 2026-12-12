import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Flame, Plus, RotateCcw, ShieldAlert, Sparkles, Wand2, X } from 'lucide-react';
import {
  CanvasGlassSurface,
  GlassButton,
  GlassInput,
  useCanvasGlassScale,
} from '@/lib/glass';
import type { PointTarget, QuarantinedModuleInfo } from '../lib/types';
import { computeWidgetChartBars } from './growthEngine';
import type { LiveWidgetItem, LiveWidgetItemStage, LiveWidgetNode } from './types';

export interface LiveWidgetNodeProps {
  node: LiveWidgetNode;
  selected: boolean;
  zoom?: number;
  moving?: boolean;
  altPressed?: boolean;
  isPointLocked?: boolean;
  matchedQuarantine?: QuarantinedModuleInfo | null;
  onUpdateNode: (patch: Partial<LiveWidgetNode>) => void;
  onRemoveNode: () => void;
  onFocusNode: () => void;
  onStartDrag: (e: React.PointerEvent<HTMLElement>) => void;
  onRequestPointEdit?: (target: PointTarget) => void;
  onRollbackWidget?: (nodeId: string) => Promise<void>;
}

const KANBAN_STAGE_META: Record<
  LiveWidgetItemStage,
  { label: string; next: LiveWidgetItemStage; chipClass: string }
> = {
  todo: {
    label: '待办',
    next: 'doing',
    chipClass: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
  },
  doing: {
    label: '进行中',
    next: 'done',
    chipClass: 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]',
  },
  done: {
    label: '已完成',
    next: 'todo',
    chipClass: 'bg-[var(--status-ok-soft)] text-[var(--status-ok)]',
  },
};

/* ==================== 单组件独立隔离自愈舱（仅保护此卡片，主画布零受累） ==================== */

interface QuarantineCardProps {
  title: string;
  errorText: string;
  hasPreviousVersion: boolean;
  rollingBack: boolean;
  rollbackError: string | null;
  onRollback: () => void;
  onRequestRepair?: () => void;
  onStartDrag: (e: React.PointerEvent<HTMLElement>) => void;
  onRemove: () => void;
  width: number;
  minHeight: number;
  selected: boolean;
}

function WidgetQuarantineCard({
  title,
  errorText,
  hasPreviousVersion,
  rollingBack,
  rollbackError,
  onRollback,
  onRequestRepair,
  onStartDrag,
  onRemove,
  width,
  minHeight,
  selected,
}: QuarantineCardProps) {
  return (
    <div
      data-selected={selected ? 'true' : undefined}
      data-testid="live-widget-quarantine-card"
      className={`canvas-apple-card quarantine-card group flex flex-col justify-between overflow-visible px-4.5 pt-4 pb-4 ${
        selected ? 'ring-1 ring-[var(--accent-blue)]' : ''
      }`}
      style={{ width: `${width}px`, minHeight: `${minHeight}px` }}
    >
      <div
        onPointerDown={onStartDrag}
        className="flex cursor-grab items-start justify-between gap-2 border-b border-[var(--hairline)] pb-3 active:cursor-grabbing"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
            <ShieldAlert className="h-4 w-4 text-[var(--status-warn)]" />
          </span>
          <div className="min-w-0">
            <h3 className="display-title truncate text-[14px] text-[var(--text-primary)]">
              「{title || '活组件'}」已隔离保护
            </h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
              仅此组件异常，画布其余卡片与 Bot 完全不受影响
            </p>
          </div>
        </div>
        <div onPointerDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            title="移除卡片"
            aria-label="移除隔离组件"
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <pre
        onPointerDown={(e) => e.stopPropagation()}
        onWheelCapture={(e) => e.stopPropagation()}
        data-canvas-scrollable="true"
        className="porcelain-scroll selectable mt-3 max-h-[86px] overflow-auto rounded-[14px] border border-[var(--hairline)] bg-[var(--bg-subtle)]/90 px-3 py-2 font-mono text-[11px] leading-[1.55] whitespace-pre-wrap text-[var(--text-secondary)]"
      >
        {errorText}
      </pre>

      {rollbackError && (
        <div className="mt-2 rounded-[12px] bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-danger)]">
          {rollbackError}
        </div>
      )}

      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="mt-3.5 flex flex-wrap items-center justify-between gap-2"
      >
        <GlassButton
          size="sm"
          material="tinted"
          disabled={rollingBack}
          data-testid="widget-quarantine-rollback-btn"
          icon={<RotateCcw className={`h-3.5 w-3.5 ${rollingBack ? 'animate-spin' : ''}`} />}
          iconPosition="start"
          onClick={onRollback}
          title={
            hasPreviousVersion
              ? '仅恢复此组件的上一版状态，不影响画布其他卡片与工作区源码'
              : '此组件尚无本地上一版记录，点击查看恢复说明'
          }
          className="!h-7 !px-3 !text-[12px] bg-[var(--accent-blue)] text-white"
        >
          {rollingBack ? '正在回退…' : hasPreviousVersion ? '一键回退上一版' : '查看恢复方式'}
        </GlassButton>

        {onRequestRepair && (
          <GlassButton
            size="sm"
            material="clear"
            icon={<Wand2 className="h-3 w-3" />}
            iconPosition="start"
            onClick={onRequestRepair}
            className="!h-7 !px-3 !text-[12px]"
          >
            点我微调修复
          </GlassButton>
        )}
      </div>
    </div>
  );
}

interface WidgetBoundaryProps {
  title: string;
  width: number;
  minHeight: number;
  selected: boolean;
  hasPreviousVersion: boolean;
  onStartDrag: (e: React.PointerEvent<HTMLElement>) => void;
  onRemove: () => void;
  onRollback: () => Promise<void>;
  onRequestRepair?: () => void;
  resetKey: string;
  children: React.ReactNode;
}

interface WidgetBoundaryState {
  hasError: boolean;
  errorText: string;
  rollingBack: boolean;
  rollbackError: string | null;
}

class LiveWidgetErrorBoundary extends React.Component<WidgetBoundaryProps, WidgetBoundaryState> {
  state: WidgetBoundaryState = {
    hasError: false,
    errorText: '',
    rollingBack: false,
    rollbackError: null,
  };

  static getDerivedStateFromError(error: Error): Partial<WidgetBoundaryState> {
    return {
      hasError: true,
      errorText: error?.message || error?.stack || '组件渲染发生未知异常',
    };
  }

  componentDidUpdate(prevProps: WidgetBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorText: '', rollingBack: false, rollbackError: null });
    }
  }

  handleRollback = async () => {
    if (this.state.rollingBack) return;
    this.setState({ rollingBack: true, rollbackError: null });
    try {
      await this.props.onRollback();
      this.setState({ hasError: false, errorText: '', rollingBack: false, rollbackError: null });
    } catch (err) {
      this.setState({
        rollingBack: false,
        rollbackError: err instanceof Error ? err.message : '回退失败，请重试',
      });
    }
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <WidgetQuarantineCard
        title={this.props.title}
        errorText={this.state.errorText}
        hasPreviousVersion={this.props.hasPreviousVersion}
        rollingBack={this.state.rollingBack}
        rollbackError={this.state.rollbackError}
        onRollback={() => void this.handleRollback()}
        onRequestRepair={this.props.onRequestRepair}
        onStartDrag={this.props.onStartDrag}
        onRemove={this.props.onRemove}
        width={this.props.width}
        minHeight={this.props.minHeight}
        selected={this.props.selected}
      />
    );
  }
}

/* ==================== 活组件从零生长编舞（四幕纯 GPU 合成层时间轴） ==================== */

type GrowChoreoStage = 'seed' | 'unfold' | 'weave' | 'crystallize' | 'tweak' | 'ready';

interface GrowChoreography {
  stage: GrowChoreoStage;
  isBirthAnim: boolean;
  visibleTitleChars: number;
  showTitleCaret: boolean;
  badgeVisible: boolean;
  revealedItems: number;
  barsSprouted: boolean;
  footerControlsVisible: boolean;
  showSheen: boolean;
}

function prefersReducedMotionNow(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  );
}

function useGrowChoreography(
  isGrowing: boolean,
  isFreshBirth: boolean,
  titleLength: number,
  itemCount: number
): { choreo: GrowChoreography; justSettled: boolean } {
  const [phaseTick, setPhaseTick] = useState<number>(() =>
    isGrowing && isFreshBirth && !prefersReducedMotionNow() ? 0 : 2500
  );
  const [justSettled, setJustSettled] = useState(false);
  const wasGrowingRef = useRef(isGrowing);

  useEffect(() => {
    const prevGrowing = wasGrowingRef.current;
    wasGrowingRef.current = isGrowing;

    if (prevGrowing && !isGrowing && !prefersReducedMotionNow()) {
      setJustSettled(true);
      const settleTimer = window.setTimeout(() => setJustSettled(false), 360);
      return () => window.clearTimeout(settleTimer);
    }
    return undefined;
  }, [isGrowing]);

  useEffect(() => {
    if (!isGrowing) {
      setPhaseTick(2500);
      return undefined;
    }
    if (!isFreshBirth || prefersReducedMotionNow()) {
      setPhaseTick(2500);
      return undefined;
    }

    // 只在离散编舞节点触发轻量提交（整个 2.5s 约 12 次提交），连续流畅动效全交由 GPU 合成层
    setPhaseTick(0);
    const milestones = new Set<number>([360, 640, 860, 1160, 1680, 1980]);
    const chars = Math.max(1, titleLength);
    for (let i = 1; i <= chars; i++) {
      const t = Math.round(380 + (i / chars) * 440);
      milestones.add(t);
    }
    const rows = Math.max(1, itemCount);
    const rowStep = Math.min(260, Math.max(150, Math.floor(820 / rows)));
    for (let r = 0; r < rows; r++) {
      milestones.add(880 + r * rowStep);
    }

    const timers: number[] = [];
    for (const ms of Array.from(milestones).sort((a, b) => a - b)) {
      const id = window.setTimeout(() => {
        setPhaseTick((cur) => (ms > cur ? ms : cur));
      }, ms);
      timers.push(id);
    }

    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [isGrowing, isFreshBirth, titleLength, itemCount]);

  const choreo = useMemo<GrowChoreography>(() => {
    if (!isGrowing) {
      return {
        stage: 'ready',
        isBirthAnim: false,
        visibleTitleChars: titleLength,
        showTitleCaret: false,
        badgeVisible: true,
        revealedItems: itemCount,
        barsSprouted: true,
        footerControlsVisible: true,
        showSheen: false,
      };
    }

    // 原地微调：保留原有内容不坍缩回种子，仅覆一层柔光扫过
    if (!isFreshBirth || prefersReducedMotionNow()) {
      return {
        stage: isFreshBirth ? 'crystallize' : 'tweak',
        isBirthAnim: false,
        visibleTitleChars: titleLength,
        showTitleCaret: false,
        badgeVisible: true,
        revealedItems: itemCount,
        barsSprouted: true,
        footerControlsVisible: true,
        showSheen: !prefersReducedMotionNow(),
      };
    }

    const t = phaseTick;
    const stage: GrowChoreoStage =
      t < 360 ? 'seed' : t < 860 ? 'unfold' : t < 1980 ? 'weave' : 'crystallize';

    const titleProgress = t <= 380 ? 0 : Math.min(1, (t - 380) / 440);
    const visibleTitleChars =
      stage === 'seed'
        ? 0
        : stage === 'unfold'
          ? Math.max(1, Math.round(titleLength * titleProgress))
          : titleLength;

    const rows = Math.max(1, itemCount);
    const rowStep = Math.min(260, Math.max(150, Math.floor(820 / rows)));
    const revealedItems =
      t < 880
        ? 0
        : Math.min(itemCount, Math.floor((t - 880) / rowStep) + 1);

    return {
      stage,
      isBirthAnim: true,
      visibleTitleChars,
      showTitleCaret: stage === 'unfold' && visibleTitleChars < titleLength,
      badgeVisible: t >= 640,
      revealedItems,
      barsSprouted: t >= 1160,
      footerControlsVisible: t >= 1680,
      showSheen: stage === 'crystallize',
    };
  }, [isGrowing, isFreshBirth, phaseTick, titleLength, itemCount]);

  return { choreo, justSettled };
}

/* ==================== 活组件核心视图（精密轨道铆钉画廊 + WebGL2 Liquid Glass 控件条） ==================== */

function LiveWidgetCardInner({
  node,
  selected,
  altPressed = false,
  isPointLocked = false,
  matchedQuarantine,
  onUpdateNode,
  onRemoveNode,
  onFocusNode,
  onStartDrag,
  onRequestPointEdit,
  onRollbackWidget,
}: LiveWidgetNodeProps) {
  const [adding, setAdding] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [hovered, setHovered] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  const items = node.items ?? [];
  const doneCount = items.filter((it) => it.done || it.stage === 'done').length;
  const pct = items.length > 0 ? Math.round((doneCount / items.length) * 100) : 0;
  const isGrowing = node.growState === 'growing';
  const isFreshBirth = isGrowing && !node.previousSnapshot;
  const fullTitle = node.title || '每日推进复盘';
  const titleChars = useMemo(() => Array.from(fullTitle), [fullTitle]);
  const { choreo, justSettled } = useGrowChoreography(
    isGrowing,
    isFreshBirth,
    titleChars.length,
    items.length
  );
  const effectiveQuarantineError =
    node.growState === 'quarantined'
      ? node.quarantineError || '组件在最近一次微调中出现渲染异常，已自动隔离保护。'
      : matchedQuarantine?.error || node.quarantineError || null;

  const pointTarget = useMemo<PointTarget>(
    () => ({
      moduleId: node.id,
      nodeId: node.id,
      nodeKind: 'live_widget',
      title: node.title || '活组件',
      filePath: node.sourceFilePath || `canvas://live_widget/${node.id}`,
    }),
    [node.id, node.title, node.sourceFilePath]
  );

  const bars = useMemo(
    () => computeWidgetChartBars(items, node.bars),
    [items, node.bars]
  );

  const chartStyle = node.chartStyle ?? (node.id === 'widget_rhythm_starter' ? 'progress' : 'bars');

  const triggerRollback = async () => {
    if (rollingBack) return;
    setRollingBack(true);
    setRollbackError(null);
    try {
      if (onRollbackWidget) {
        await onRollbackWidget(node.id);
      } else if (node.previousSnapshot) {
        const snap = node.previousSnapshot;
        onUpdateNode({
          title: snap.title,
          badgeLabel: snap.badgeLabel,
          widgetKind: snap.widgetKind,
          chartStyle: snap.chartStyle,
          items: snap.items,
          bars: snap.bars,
          growState: 'ready',
          quarantineError: undefined,
        });
      }
    } catch (err) {
      setRollbackError(err instanceof Error ? err.message : '一键回退失败，请重试');
    } finally {
      setRollingBack(false);
    }
  };

  if (effectiveQuarantineError) {
    return (
      <WidgetQuarantineCard
        title={node.title}
        errorText={effectiveQuarantineError}
        hasPreviousVersion={Boolean(node.previousSnapshot)}
        rollingBack={rollingBack}
        rollbackError={rollbackError}
        onRollback={() => void triggerRollback()}
        onRequestRepair={
          onRequestPointEdit ? () => onRequestPointEdit(pointTarget) : undefined
        }
        onStartDrag={onStartDrag}
        onRemove={onRemoveNode}
        width={node.w}
        minHeight={node.h}
        selected={selected}
      />
    );
  }

  const toggleItem = (id: string) => {
    const next: LiveWidgetItem[] = items.map((it) => {
      if (it.id !== id) return it;
      if (node.widgetKind === 'kanban') {
        const curStage: LiveWidgetItemStage = it.stage ?? (it.done ? 'done' : 'todo');
        const nextStage = KANBAN_STAGE_META[curStage].next;
        return { ...it, stage: nextStage, done: nextStage === 'done' };
      }
      const nextDone = !it.done;
      if (node.widgetKind === 'habit') {
        const curStreak = it.streak ?? 0;
        return {
          ...it,
          done: nextDone,
          streak: nextDone ? curStreak + 1 : Math.max(0, curStreak - 1),
        };
      }
      return { ...it, done: nextDone };
    });
    onUpdateNode({
      items: next,
      bars: computeWidgetChartBars(next, node.bars),
    });
  };

  const commitAddItem = () => {
    const text = draftText.trim();
    if (!text) {
      setAdding(false);
      return;
    }
    const next: LiveWidgetItem[] = [
      ...items,
      {
        id: `rw_${Date.now().toString(36)}`,
        text,
        done: false,
        ...(node.widgetKind === 'kanban' ? { stage: 'todo' as const } : {}),
        ...(node.widgetKind === 'habit' ? { streak: 0 } : {}),
      },
    ];
    onUpdateNode({
      items: next,
      bars: computeWidgetChartBars(next, node.bars),
    });
    setDraftText('');
    setAdding(false);
  };

  const pointHover = altPressed && hovered && !isGrowing;
  const displayedTitle = choreo.isBirthAnim
    ? titleChars.slice(0, choreo.visibleTitleChars).join('')
    : fullTitle;
  const skeletonWidths = ['72%', '86%', '62%', '78%', '68%'];

  const cardBody = (
    <div
      data-selected={selected ? 'true' : undefined}
      data-point-hover={pointHover || isPointLocked ? 'true' : undefined}
      data-growing={isGrowing ? 'true' : undefined}
      data-grow-stage={choreo.stage}
      data-testid={`live-widget-card-${node.id}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onPointerDown={() => onFocusNode()}
      onClickCapture={(e) => {
        if ((e.altKey || altPressed) && onRequestPointEdit && !isGrowing) {
          e.preventDefault();
          e.stopPropagation();
          onRequestPointEdit(pointTarget);
        }
      }}
      className={`canvas-apple-card group flex flex-col justify-between overflow-visible px-5 pt-4.5 pb-4.5 ${
        isGrowing ? 'live-widget-growing-inner' : ''
      } ${justSettled ? 'grow-settle-ready' : ''} ${
        isPointLocked
          ? '!border-[var(--accent-blue)] ring-2 ring-[var(--accent-blue)]/25'
          : ''
      }`}
      style={{
        width: `${node.w}px`,
        minHeight: `${node.h}px`,
        cursor: pointHover ? 'crosshair' : undefined,
      }}
    >
      {/* 第 4 幕结晶斜向玻璃扫光 / 原地微调流光 */}
      {choreo.showSheen && <div className="grow-crystallize-sheen" aria-hidden="true" />}

      {/* Alt 悬停微调徽标 */}
      {pointHover && (
        <div className="pointer-events-none absolute -top-3.5 left-4 z-20 inline-flex items-center gap-1 rounded-full bg-[var(--accent-blue)] px-2.5 py-0.5 text-[11px] font-medium text-white shadow-sm">
          <Wand2 className="h-3 w-3" />
          <span>点击微调 · {node.title}</span>
        </div>
      )}

      {/* 顶部柔和拖拽区：无硬分割线，标题逐字生长 + 克制浅蓝「活组件」胶囊 + 悬停移除 */}
      <div
        onPointerDown={onStartDrag}
        className="flex cursor-grab items-center justify-between gap-2 pb-3 active:cursor-grabbing"
      >
        <h3 className="display-title min-h-[23px] truncate text-[15.5px] font-[660] tracking-[-0.015em] text-[var(--text-primary)]">
          {displayedTitle}
          {choreo.showTitleCaret && <span className="grow-title-caret" aria-hidden="true" />}
        </h3>

        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="flex shrink-0 items-center gap-1.5"
        >
          {choreo.badgeVisible ? (
            <span
              className={`inline-flex items-center rounded-full bg-[var(--accent-blue-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--accent-blue)] ${
                choreo.isBirthAnim ? 'grow-badge-sprout' : ''
              }`}
            >
              {(node.badgeLabel || '活组件').slice(0, 10)}
            </span>
          ) : (
            <span className="h-[20px] w-[48px] rounded-full bg-[var(--accent-blue-soft)]/45" aria-hidden="true" />
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemoveNode();
            }}
            title="移除卡片"
            aria-label="移除活组件"
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:bg-[rgba(255,59,48,0.12)] hover:text-[var(--status-danger)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 清单主体：生长时先呈呼吸微光骨架，再逐行从虚到实发芽浮现（零高度跳动） */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="flex flex-1 flex-col gap-1.5"
      >
        {items.map((item, idx) => {
          if (choreo.isBirthAnim && idx >= choreo.revealedItems) {
            return (
              <div
                key={`skel_${item.id}`}
                aria-hidden="true"
                data-testid={`live-widget-skeleton-row-${idx}`}
                className="grow-skeleton-row flex h-[36px] w-full items-center gap-2.5 px-2.5"
              >
                <span className="h-[18px] w-[18px] shrink-0 rounded-[6px] bg-[var(--accent-blue)]/14" />
                <span
                  className="h-[10px] rounded-full bg-[var(--accent-blue)]/14"
                  style={{ width: skeletonWidths[idx % skeletonWidths.length] }}
                />
              </div>
            );
          }

          const isKanban = node.widgetKind === 'kanban';
          const stage: LiveWidgetItemStage = item.stage ?? (item.done ? 'done' : 'todo');
          const stageMeta = KANBAN_STAGE_META[stage];
          const useBlueSquareCheck = chartStyle === 'bars';
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => toggleItem(item.id)}
              className={`flex w-full cursor-pointer items-center gap-2.5 rounded-[13px] px-2.5 py-2 text-left transition-colors duration-150 ${
                choreo.isBirthAnim ? 'grow-row-sprout' : ''
              } ${
                item.done && !useBlueSquareCheck
                  ? 'bg-transparent hover:bg-[var(--bg-subtle)]/60'
                  : 'bg-[var(--bg-subtle)]/72 hover:bg-[var(--bg-subtle)]'
              }`}
            >
              {isKanban ? (
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium transition-colors duration-150 ${stageMeta.chipClass}`}
                >
                  {stageMeta.label}
                </span>
              ) : (
                <span
                  className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center border transition-colors duration-150 ${
                    useBlueSquareCheck ? 'rounded-[6px]' : 'rounded-full'
                  } ${
                    item.done
                      ? useBlueSquareCheck
                        ? 'border-transparent bg-[var(--accent-blue)] text-white'
                        : 'border-transparent bg-[var(--status-ok)] text-white'
                      : 'border-[var(--hairline-strong)] bg-[var(--surface-card)] text-transparent'
                  }`}
                >
                  <Check className="h-2.5 w-2.5 stroke-[3]" />
                </span>
              )}

              <span
                className={`min-w-0 flex-1 truncate text-[13.5px] leading-[1.4] transition-colors duration-150 ${
                  item.done && !useBlueSquareCheck
                    ? 'text-[var(--text-secondary)]'
                    : 'font-medium text-[var(--text-primary)]'
                }`}
              >
                {item.text}
              </span>

              {node.widgetKind === 'habit' && typeof item.streak === 'number' && (
                <span className="tabular-nums inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--surface-card)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] shadow-2xs">
                  <Flame className="h-2.5 w-2.5 text-[var(--accent-blue)]" />
                  <span>{item.streak}天</span>
                </span>
              )}
            </button>
          );
        })}

        {adding && (
          <div className="pt-1">
            <GlassInput
              autoFocus
              size="sm"
              clearable={false}
              value={draftText}
              onValueChange={(next) => setDraftText(next)}
              onBlur={commitAddItem}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitAddItem();
                } else if (e.key === 'Escape') {
                  setDraftText('');
                  setAdding(false);
                }
              }}
              aria-label="新增推进条目"
              placeholder={
                node.widgetKind === 'habit'
                  ? '输入习惯名称，回车添加…'
                  : node.widgetKind === 'kanban'
                    ? '输入任务卡片，回车添加…'
                    : '输入推进项，回车添加…'
              }
              className="!w-full"
            />
          </div>
        )}
      </div>

      {/* 底部轻盈进度与微调胶囊区：柱状图/进度条从 0 错峰拔节长高 */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="mt-4 flex items-center justify-between gap-3"
      >
        {chartStyle === 'bars' ? (
          <div
            aria-label={`近 7 期推进完成率 ${pct}%`}
            className="flex h-[24px] items-end gap-[5px]"
          >
            {bars.map((heightPct, idx) => {
              const isAccent = idx === bars.length - 1 || idx === 2 || idx === 5;
              const isSoftMid = idx === 1 || idx === 3;
              const barActive = !choreo.isBirthAnim || choreo.barsSprouted;
              return (
                <span
                  key={idx}
                  className="w-[9px] rounded-t-[3px] rounded-b-[1px]"
                  style={{
                    height: `${Math.max(5, Math.round((heightPct / 100) * 22))}px`,
                    transformOrigin: 'bottom center',
                    transform: barActive ? 'scaleY(1)' : 'scaleY(0.12)',
                    opacity: barActive ? 1 : 0.24,
                    transition: choreo.isBirthAnim
                      ? `transform 480ms cubic-bezier(0.22, 1, 0.36, 1) ${idx * 58}ms, opacity 320ms ease ${idx * 45}ms`
                      : 'height 300ms ease-out, background-color 300ms ease-out',
                    backgroundColor: isAccent
                      ? idx === 5
                        ? 'var(--accent-blue)'
                        : 'color-mix(in srgb, var(--accent-blue) 42%, transparent)'
                      : isSoftMid
                        ? 'color-mix(in srgb, var(--accent-blue) 28%, transparent)'
                        : 'color-mix(in srgb, var(--accent-blue) 56%, transparent)',
                  }}
                />
              );
            })}
          </div>
        ) : (
          <div className="flex flex-1 items-center gap-2.5">
            <div className="h-[6px] flex-1 overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.12]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[var(--accent-blue)] to-[#34AADC]"
                style={{
                  width: `${pct}%`,
                  transformOrigin: 'left center',
                  transform: !choreo.isBirthAnim || choreo.barsSprouted ? 'scaleX(1)' : 'scaleX(0)',
                  transition: choreo.isBirthAnim
                    ? 'transform 560ms cubic-bezier(0.22, 1, 0.36, 1)'
                    : 'width 300ms ease-out',
                }}
              />
            </div>
            <span className="tabular-nums shrink-0 text-[12px] font-semibold text-[var(--text-secondary)]">
              {!choreo.isBirthAnim || choreo.barsSprouted ? `${pct}%` : '0%'}
            </span>
          </div>
        )}

        <div
          className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--bg-subtle)] p-0.5 transition-[opacity,transform] duration-300 ease-out"
          style={{
            opacity: choreo.footerControlsVisible ? 1 : 0,
            transform: choreo.footerControlsVisible ? 'translateY(0)' : 'translateY(4px)',
          }}
        >
          {!adding && !isGrowing && (
            <button
              type="button"
              onClick={() => setAdding(true)}
              title="新增条目"
              aria-label="新增条目"
              className="btn-press flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-card)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}

          {onRequestPointEdit && (
            <button
              type="button"
              data-testid={`live-widget-point-tweak-${node.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onRequestPointEdit(pointTarget);
              }}
              title="点我微调（锁定底部召唤栏精准改此组件，也可 Alt+点击）"
              className={`btn-press inline-flex h-6.5 cursor-pointer items-center rounded-full px-2.5 text-[11.5px] font-medium transition-colors ${
                isPointLocked
                  ? 'bg-[var(--accent-blue)] text-white shadow-xs'
                  : 'text-[var(--text-primary)] hover:bg-[var(--surface-card)]'
              }`}
            >
              点我微调
            </button>
          )}
        </div>
      </div>
    </div>
  );

  // 实时生长态：四幕从零长出来（奇点发芽 → 壳层舒展与骨架吐字 → 逐行编织与图表拔节 → 结晶落定）
  if (isGrowing) {
    const botLabel = node.growBotName || '造物 Bot';
    const snapSuffix =
      typeof node.growSnapshotMs === 'number'
        ? ` · ${node.growSnapshotMs}ms 快照已就绪`
        : ' · 本地撤销可用';
    const statusText = (() => {
      if (!choreo.isBirthAnim) {
        return (
          node.growMessage ||
          `${botLabel} 正在编织组件${snapSuffix}`
        );
      }
      if (choreo.stage === 'seed') return `${botLabel} 正在白纸播下灵感种子…`;
      if (choreo.stage === 'unfold') return `${botLabel} 正在展开组件骨架…`;
      if (choreo.stage === 'weave') return `${botLabel} 正在逐行编织组件${snapSuffix}`;
      return `${botLabel} 编织完成 · 即将落定`;
    })();

    const isSeedStage = choreo.stage === 'seed';
    return (
      <div
        className="relative"
        data-testid={`live-widget-growing-wrapper-${node.id}`}
        data-grow-stage={choreo.stage}
        data-grow-revealed={choreo.revealedItems}
        style={{
          width: `${node.w}px`,
          minHeight: `${node.h}px`,
        }}
      >
        <div
          data-testid="live-widget-grow-badge"
          className="liquid-glass-elevated pointer-events-none absolute -top-12 left-1/2 z-30 inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] font-medium whitespace-nowrap text-[var(--text-primary)] transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]"
          style={{
            transform: isSeedStage
              ? 'translate3d(-50%, 62px, 0)'
              : 'translate3d(-50%, 0, 0)',
          }}
        >
          <span className="grow-spinner-ring" aria-hidden="true" />
          <span className="tabular-nums">{statusText}</span>
        </div>

        {isSeedStage ? (
          <div
            data-testid={`live-widget-seed-stage-${node.id}`}
            onPointerDown={onStartDrag}
            className="grow-seed-stage cursor-grab active:cursor-grabbing"
            style={{
              width: `${node.w}px`,
              minHeight: `${node.h}px`,
            }}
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
        ) : (
          <div
            className={`live-widget-growing-shell -m-[6px] p-[6px] ${
              choreo.isBirthAnim ? 'grow-shell-unfold' : ''
            }`}
          >
            {cardBody}
          </div>
        )}
      </div>
    );
  }

  return cardBody;
}

export function LiveWidgetNodeView(props: LiveWidgetNodeProps) {
  const {
    node,
    selected,
    zoom,
    moving = false,
    onStartDrag,
    onRemoveNode,
    onRollbackWidget,
    onRequestPointEdit,
  } = props;
  const canvasScale = useCanvasGlassScale();
  const effectiveZoom = typeof zoom === 'number' ? zoom : canvasScale.zoom;
  const effectiveMoving = Boolean(moving) || canvasScale.moving;
  const glassForceOff = canvasScale.glassOff ? true : undefined;

  const resetKey = `${node.updatedAt}_${node.growState ?? 'ready'}_${node.items.length}`;
  const pointTarget: PointTarget = {
    moduleId: node.id,
    nodeId: node.id,
    nodeKind: 'live_widget',
    title: node.title || '活组件',
    filePath: node.sourceFilePath || `canvas://live_widget/${node.id}`,
  };
  return (
    <CanvasGlassSurface
      zoom={effectiveZoom}
      moving={effectiveMoving}
      forceOff={glassForceOff}
    >
      <LiveWidgetErrorBoundary
        title={node.title}
        width={node.w}
        minHeight={node.h}
        selected={selected}
        hasPreviousVersion={Boolean(node.previousSnapshot)}
        onStartDrag={onStartDrag}
        onRemove={onRemoveNode}
        onRollback={async () => {
          if (onRollbackWidget) await onRollbackWidget(node.id);
        }}
        onRequestRepair={onRequestPointEdit ? () => onRequestPointEdit(pointTarget) : undefined}
        resetKey={resetKey}
      >
        <LiveWidgetCardInner {...props} />
      </LiveWidgetErrorBoundary>
    </CanvasGlassSurface>
  );
}
