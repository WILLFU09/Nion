import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  Check,
  ChevronDown,
  Cloud,
  Cpu,
  Gauge,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Star,
  Terminal,
} from 'lucide-react';
import {
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassInput,
  GlassSlider,
  GlassTabs,
  PORCELAIN_GLASS_BTN_CLASS,
  type GlassTabOption,
} from '@/lib/glass';
import { getUnifiedModels, patchConfig, patchProviderModel, testProvider } from '../lib/api';
import {
  ModelVendorGlyph,
  detectModelVendorFamily,
  extractPureModelLabel,
  type ModelVendorFamily,
} from '../lib/modelDisplay';
import {
  BRAIN_DISPLAY_NAMES,
  DEFAULT_FAVORITE_FAMILIES,
  EFFORT_ORDER,
  buildModelFamilies,
  formatCountdownShort,
} from '../lib/modelFamilies';
import type {
  AppConfig,
  BrainId,
  EffortLevel,
  ProviderCategory,
  ProviderKind,
  UnifiedModelItem,
  UnifiedModelPick,
  UnifiedModelsResponse,
  UsageGroupInfo,
  UsageReport,
} from '../lib/types';
import { usePresence } from '../lib/usePresence';

export type { UnifiedModelPick } from '../lib/types';

export interface AnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface ModelPickerPopoverProps {
  open: boolean;
  onClose: () => void;
  anchor?: 'top-header' | 'bottom-capsule' | 'session-node';
  anchorRect?: AnchorRect | null;
  placement?: 'top' | 'bottom' | 'auto';
  compact?: boolean;
  portal?: boolean;
  triggerId?: string;
  unifiedModels?: UnifiedModelsResponse | null;
  onUnifiedModelsRefresh?: (next: UnifiedModelsResponse) => void;
  selectedProviderId?: string;
  selectedModelId?: string;
  selectedEffort?: EffortLevel;
  onSelectUnified?: (pick: UnifiedModelPick) => void;
  allowResetToGlobal?: boolean;
  onResetToGlobal?: () => void;
  onOpenManageProviders?: () => void;
  config?: AppConfig | null;
  usage?: UsageReport | null;
  onConfigUpdated?: (next: AppConfig) => void;
  onOpenModelConfig?: (initialBrain?: BrainId) => void;
  onOpenDiagnostics?: () => void;
  diagnosticsAlert?: boolean;
  onNotify?: (msg: string) => void;
}

type GroupFilterKey = 'all' | 'fav' | ProviderCategory;

const EFFORT_SEGMENT_LABELS: Record<EffortLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
};

const EFFORT_META: Record<
  EffortLevel,
  { short: string; desc: string; color: string; pillBg: string; pillText: string }
> = {
  low: {
    short: '低',
    desc: '极速响应',
    color: '#5AC8FA',
    pillBg: 'rgba(90, 200, 250, 0.14)',
    pillText: '#0A84B8',
  },
  medium: {
    short: '中',
    desc: '日常均衡',
    color: '#007AFF',
    pillBg: 'rgba(0, 122, 255, 0.12)',
    pillText: '#007AFF',
  },
  high: {
    short: '高',
    desc: '深度推理',
    color: '#4F6EF7',
    pillBg: 'rgba(79, 110, 247, 0.13)',
    pillText: '#4F6EF7',
  },
  xhigh: {
    short: '极高',
    desc: '极限思考',
    color: '#7C5CFC',
    pillBg: 'rgba(124, 92, 252, 0.14)',
    pillText: '#7C5CFC',
  },
};

function effortToPos(eff: EffortLevel): number {
  const idx = EFFORT_ORDER.indexOf(eff);
  return Math.max(0, idx) * 100;
}

function posToEffort(pos: number): EffortLevel {
  const idx = Math.min(EFFORT_ORDER.length - 1, Math.max(0, Math.round(pos / 100)));
  return EFFORT_ORDER[idx] ?? 'high';
}

/**
 * 推理档位苹果液态玻璃滑块模块（左→右连续跟手拖拽 + WebGL2 水滴折射挤压 + 松手磁吸四档）
 */
function EffortGlassSlider({
  value,
  onChange,
}: {
  value: EffortLevel;
  onChange: (next: EffortLevel) => void;
}) {
  const [rawPos, setRawPos] = useState<number>(() => effortToPos(value));
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const rawPosRef = useRef(rawPos);
  rawPosRef.current = rawPos;

  const isDarkTheme =
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-theme') === 'flexoki-dark';

  useEffect(() => {
    if (!draggingRef.current) {
      setRawPos(effortToPos(value));
    }
  }, [value]);

  const commitSnap = useCallback(() => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    const snappedEff = posToEffort(rawPosRef.current);
    setRawPos(effortToPos(snappedEff));
    if (snappedEff !== value) {
      onChange(snappedEff);
    }
  }, [onChange, value]);

  useEffect(() => {
    if (!dragging) return;
    const onWinUp = () => commitSnap();
    window.addEventListener('pointerup', onWinUp);
    window.addEventListener('pointercancel', onWinUp);
    return () => {
      window.removeEventListener('pointerup', onWinUp);
      window.removeEventListener('pointercancel', onWinUp);
    };
  }, [dragging, commitSnap]);

  const previewEffort = posToEffort(rawPos);
  const previewMeta = EFFORT_META[previewEffort];

  const handleSelectStop = (eff: EffortLevel) => {
    draggingRef.current = false;
    setDragging(false);
    setRawPos(effortToPos(eff));
    if (eff !== value) onChange(eff);
  };

  return (
    <div
      data-testid="effort-glass-slider"
      data-effort={previewEffort}
      className="effort-glass-module px-3.5 pt-2.5 pb-2 select-none"
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-semibold tracking-[0.01em] text-[var(--text-secondary)]">
          推理档位
        </span>
        <span
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold transition-colors duration-200"
          style={{
            backgroundColor: previewMeta.pillBg,
            color: isDarkTheme ? '#E8E6DF' : previewMeta.pillText,
          }}
        >
          <span>{previewMeta.short}</span>
          <span className="opacity-55">·</span>
          <span className="font-medium opacity-90">{previewMeta.desc}</span>
        </span>
      </div>

      {/* 真·内置 WebGL2 Apple Liquid Glass 光学折射滑轨（按住化水滴、左→右跟手拉伸、松手磁吸） */}
      <div
        onPointerDown={() => {
          draggingRef.current = true;
          setDragging(true);
        }}
        onPointerUp={commitSnap}
        onPointerCancel={commitSnap}
        className="relative px-1"
      >
        <GlassSlider
          value={rawPos}
          onChange={(nextVal) => {
            setRawPos(nextVal);
            rawPosRef.current = nextVal;
            if (!draggingRef.current) {
              const snapped = posToEffort(nextVal);
              setRawPos(effortToPos(snapped));
              if (snapped !== value) onChange(snapped);
            }
          }}
          min={0}
          max={300}
          step={1}
          label=""
          showValue={false}
          size="sm"
          theme={isDarkTheme ? 'dark' : 'light'}
          color={previewMeta.color}
          restFrost={0.38}
          lensScale={0.82}
          dispersion={0.16}
          rimIntensity={0.68}
          motionStretch={3.6}
          motionSmoothing={28}
          pressSpeed={32}
          pressBounce={0.26}
        />
      </div>

      {/* 四档精准刻度（严格对齐滑块物理中心 0% / 34.5% / 65.5% / 100%） */}
      <div className="relative mt-0.5 h-5">
        {EFFORT_ORDER.map((eff, idx) => {
          const active = previewEffort === eff;
          const posStyle: React.CSSProperties =
            idx === 0
              ? { left: '2px' }
              : idx === 1
                ? { left: '34.5%', transform: 'translateX(-50%)' }
                : idx === 2
                  ? { left: '65.5%', transform: 'translateX(-50%)' }
                  : { right: '2px' };
          return (
            <button
              key={eff}
              type="button"
              data-testid={`effort-stop-${eff}`}
              aria-pressed={active}
              onClick={() => handleSelectStop(eff)}
              style={posStyle}
              className={`absolute top-0 inline-flex cursor-pointer items-center gap-1 py-0.5 text-[11px] whitespace-nowrap transition-colors duration-150 ${
                active
                  ? 'font-semibold text-[var(--text-primary)]'
                  : 'font-medium text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1 w-1 rounded-full transition-transform duration-180 ${
                  active ? 'scale-125' : 'scale-90 opacity-40'
                }`}
                style={{ backgroundColor: active ? previewMeta.color : 'currentColor' }}
              />
              <span>{EFFORT_SEGMENT_LABELS[eff]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface ModelAccordionGroup {
  id: string;
  title: string;
  vendor: ModelVendorFamily;
  order: number;
  rows: DisplayModelRow[];
  readyCount: number;
  quotaHint?: string;
  quotaWarn?: boolean;
  isKeyless?: boolean;
}

function resolveAccordionBucket(row: DisplayModelRow): {
  id: string;
  title: string;
  vendor: ModelVendorFamily;
  order: number;
} {
  const vendor = detectModelVendorFamily(row.baseLabel, row.defaultItem.modelId, row.providerId);
  if (vendor === 'gemini') {
    return { id: 'family:gemini', title: 'Google Gemini', vendor: 'gemini', order: 1 };
  }
  if (vendor === 'claude') {
    return { id: 'family:claude', title: 'Anthropic Claude', vendor: 'claude', order: 2 };
  }
  if (vendor === 'openai') {
    return { id: 'family:openai', title: 'OpenAI · Codex', vendor: 'openai', order: 3 };
  }
  if (row.category === 'local_llm') {
    return { id: 'family:local', title: '本地离线模型', vendor: 'generic', order: 4 };
  }
  return {
    id: `provider:${row.providerId}`,
    title: row.providerName,
    vendor: 'generic',
    order: 5,
  };
}

const GROUP_TAB_OPTIONS: readonly GlassTabOption<GroupFilterKey>[] = [
  { value: 'all', label: '全部' },
  { value: 'fav', label: '收藏' },
  { value: 'acp_local', label: 'ACP' },
  { value: 'api_cloud', label: '云端' },
  { value: 'local_llm', label: '离线' },
];

const GROUP_META: Array<{
  id: ProviderCategory;
  title: string;
  emptyTag: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'acp_local', title: '本机免 Key 订阅（ACP）', emptyTag: '未安装', icon: Terminal },
  { id: 'api_cloud', title: '自定义 API 供应商', emptyTag: '待配置', icon: Cloud },
  { id: 'local_llm', title: '本地离线模型', emptyTag: '未连接', icon: Cpu },
];

interface DisplayModelRow {
  rowKey: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  category: ProviderCategory;
  brain: BrainId;
  familyId: string;
  baseLabel: string;
  defaultItem: UnifiedModelItem;
  variants: Partial<Record<EffortLevel, UnifiedModelItem>>;
  available: boolean;
  requiresKey: boolean;
  quotaSubline?: string;
  quotaPct?: number | null;
}

function matchUsageQuota(
  familyId: string,
  baseLabel: string,
  groups: UsageGroupInfo[]
): { subline?: string; pct?: number | null } {
  if (!groups.length) return {};
  const low = `${familyId} ${baseLabel}`.toLowerCase();
  const isGemini = low.includes('gemini');
  const isClaudeOrGpt =
    low.includes('claude') ||
    low.includes('gpt') ||
    low.includes('sonnet') ||
    low.includes('opus');

  let grp: UsageGroupInfo | null = null;
  for (const g of groups) {
    const gName = g.name.toLowerCase();
    if (isGemini && (g.family === 'gemini' || gName.includes('gemini'))) {
      grp = g;
      break;
    }
    if (
      isClaudeOrGpt &&
      (g.family === 'claude' || gName.includes('claude') || gName.includes('gpt'))
    ) {
      grp = g;
      break;
    }
  }
  if (!grp) grp = groups[0] ?? null;
  if (!grp) return {};

  const pct = grp.weeklyRemainingPct ?? grp.fiveHourRemainingPct;
  if (pct === null) return {};
  const reset =
    (grp.weeklyRemainingPct !== null
      ? grp.weeklyResetText || formatCountdownShort(grp.weeklyResetsAt)
      : grp.fiveHourResetText || formatCountdownShort(grp.fiveHourResetsAt)) || '';
  return {
    pct,
    subline: reset ? `${reset} · ${pct}%` : `剩余 ${pct}%`,
  };
}

function buildFallbackUnifiedFromConfig(
  config: AppConfig | null | undefined,
  usage: UsageReport | null | undefined
): UnifiedModelsResponse {
  const families = buildModelFamilies(config ?? null, usage ?? null);
  const items: UnifiedModelItem[] = [];
  for (const fam of families) {
    const category: ProviderCategory =
      fam.brain === 'antigravity'
        ? 'acp_local'
        : fam.brain === 'openai' &&
            (config?.openaiBaseUrl?.includes('127.0.0.1') ||
              config?.openaiBaseUrl?.includes('localhost'))
          ? 'local_llm'
          : 'api_cloud';
    const providerKind: ProviderKind =
      fam.brain === 'antigravity'
        ? 'acp_antigravity'
        : fam.brain === 'anthropic'
          ? 'anthropic_api'
          : fam.brain === 'gemini'
            ? 'gemini_api'
            : 'openai_compat';
    const providerId = `builtin_${fam.brain}`;
    const providerName = BRAIN_DISPLAY_NAMES[fam.brain];
    if (fam.variants.length > 0) {
      for (const v of fam.variants) {
        items.push({
          key: `${providerId}::${v.modelId}`,
          providerId,
          providerName,
          providerKind,
          category,
          brain: fam.brain,
          modelId: v.modelId,
          label: v.label,
          familyId: fam.familyId,
          baseLabel: fam.baseLabel,
          effort: v.effort,
          available: fam.ready,
          requiresKey: category === 'api_cloud',
        });
      }
    } else {
      items.push({
        key: `${providerId}::${fam.defaultModelId}`,
        providerId,
        providerName,
        providerKind,
        category,
        brain: fam.brain,
        modelId: fam.defaultModelId,
        label: fam.baseLabel,
        familyId: fam.familyId,
        baseLabel: fam.baseLabel,
        available: fam.ready,
        requiresKey: category === 'api_cloud',
      });
    }
  }
  return {
    activeProviderId: config?.activeProviderId || `builtin_${config?.brain || 'antigravity'}`,
    activeModelId: config?.model || '',
    effort: config?.effort ?? 'high',
    favoriteModels: config?.favoriteModels ?? DEFAULT_FAVORITE_FAMILIES,
    providers: config?.providers ?? [],
    models: items,
    groups: {
      acp_local: items.filter((i) => i.category === 'acp_local'),
      api_cloud: items.filter((i) => i.category === 'api_cloud'),
      local_llm: items.filter((i) => i.category === 'local_llm'),
    },
  };
}

function collapseItemsToRows(
  items: UnifiedModelItem[],
  usageGroups: UsageGroupInfo[]
): DisplayModelRow[] {
  const map = new Map<string, DisplayModelRow>();
  for (const item of items) {
    const inferredEffortMatch = /^(.*?)-(xhigh|high|medium|low)$/i.exec(item.modelId);
    const effort: EffortLevel | undefined =
      item.effort ??
      (inferredEffortMatch ? (inferredEffortMatch[2].toLowerCase() as EffortLevel) : undefined);
    const familyId =
      item.familyId?.trim() || (inferredEffortMatch ? inferredEffortMatch[1] : item.modelId);
    const baseLabel =
      item.baseLabel?.trim() ||
      item.label.replace(/\s*\((XHigh|High|Medium|Low)\)\s*$/i, '').trim() ||
      item.modelId;
    const rowKey = `${item.providerId}::${familyId}`;

    let row = map.get(rowKey);
    if (!row) {
      const quota =
        item.providerKind === 'acp_antigravity'
          ? matchUsageQuota(familyId, baseLabel, usageGroups)
          : {};
      row = {
        rowKey,
        providerId: item.providerId,
        providerName: item.providerName,
        providerKind: item.providerKind,
        category: item.category,
        brain: item.brain,
        familyId,
        baseLabel,
        defaultItem: item,
        variants: {},
        available: item.available,
        requiresKey: item.requiresKey,
        quotaSubline: quota.subline,
        quotaPct: quota.pct,
      };
      map.set(rowKey, row);
    }

    if (item.available) row.available = true;
    if (effort) {
      row.variants[effort] = item;
      if (effort === 'high' || !row.variants.high) {
        if (effort === 'high') row.defaultItem = item;
      }
    } else if (item.isDefault) {
      row.defaultItem = item;
    }
  }
  return Array.from(map.values());
}

function resolveRowVariant(row: DisplayModelRow, effort: EffortLevel): UnifiedModelItem {
  return (
    row.variants[effort] ??
    row.variants.high ??
    row.variants.medium ??
    row.variants.low ??
    row.variants.xhigh ??
    row.defaultItem
  );
}

function stopCanvasPropagation(e: React.SyntheticEvent): void {
  e.stopPropagation();
}

export function ModelPickerPopover({
  open,
  onClose,
  anchor = 'top-header',
  anchorRect = null,
  placement = 'auto',
  compact = false,
  portal = true,
  triggerId,
  unifiedModels = null,
  onUnifiedModelsRefresh,
  selectedProviderId,
  selectedModelId,
  selectedEffort,
  onSelectUnified,
  allowResetToGlobal = false,
  onResetToGlobal,
  onOpenManageProviders,
  config = null,
  usage = null,
  onConfigUpdated,
  onOpenModelConfig,
  onOpenDiagnostics,
  diagnosticsAlert = false,
  onNotify,
}: ModelPickerPopoverProps) {
  const { mounted, leaving } = usePresence(open, 170);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);

  const [fetchedUnified, setFetchedUnified] = useState<UnifiedModelsResponse | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [testingProviderId, setTestingProviderId] = useState<string | null>(null);
  const [latencyByProvider, setLatencyByProvider] = useState<Record<string, number>>({});
  const [query, setQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState<GroupFilterKey>('all');
  const [saving, setSaving] = useState(false);
  const [localFavs, setLocalFavs] = useState<string[] | null>(null);
  const [highlightIndex, setHighlightIndex] = useState<number>(-1);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const isControlledSession = Boolean(onSelectUnified);

  const effectiveUnified = useMemo<UnifiedModelsResponse>(() => {
    if (unifiedModels && (unifiedModels.models.length > 0 || unifiedModels.providers.length > 0)) {
      return unifiedModels;
    }
    if (fetchedUnified && (fetchedUnified.models.length > 0 || fetchedUnified.providers.length > 0)) {
      return fetchedUnified;
    }
    return buildFallbackUnifiedFromConfig(config, usage);
  }, [unifiedModels, fetchedUnified, config, usage]);

  const initialEffort: EffortLevel =
    selectedEffort ?? effectiveUnified.effort ?? config?.effort ?? 'high';
  const [draftEffort, setDraftEffort] = useState<EffortLevel>(initialEffort);

  // 打开时同步初始状态并在缺少外部 unifiedModels 时懒拉取
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setGroupFilter('all');
    setLocalFavs(null);
    setHighlightIndex(-1);
    setExpandedGroups({});
    setDraftEffort(selectedEffort ?? effectiveUnified.effort ?? config?.effort ?? 'high');
    window.setTimeout(() => {
      searchWrapRef.current?.querySelector('input')?.focus();
    }, 36);

    if (!unifiedModels) {
      let alive = true;
      setRefreshing(true);
      getUnifiedModels(false)
        .then((res) => {
          if (!alive) return;
          setFetchedUnified(res);
          onUnifiedModelsRefresh?.(res);
        })
        .catch(() => {
          /* 已内置 config 回退，静默忽略 */
        })
        .finally(() => {
          if (alive) setRefreshing(false);
        });
      return () => {
        alive = false;
      };
    }
  }, [
    open,
    unifiedModels,
    selectedEffort,
    effectiveUnified.effort,
    config?.effort,
    onUnifiedModelsRefresh,
  ]);

  const handleRefreshUnified = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const next = await getUnifiedModels(true);
      setFetchedUnified(next);
      onUnifiedModelsRefresh?.(next);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '刷新模型列表失败');
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, onUnifiedModelsRefresh, onNotify]);

  const handlePingProvider = useCallback(
    async (providerId: string, providerName: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      if (!providerId || testingProviderId) return;
      setTestingProviderId(providerId);
      try {
        const res = await testProvider(providerId);
        if (res.ok && res.latencyMs > 0) {
          setLatencyByProvider((prev) => ({ ...prev, [providerId]: res.latencyMs }));
        }
        onNotify?.(
          res.ok
            ? `${providerName} 测速通过（${res.latencyMs}ms）`
            : `${providerName} 测速未通过：${res.detail}`
        );
        const next = await getUnifiedModels(false);
        setFetchedUnified(next);
        onUnifiedModelsRefresh?.(next);
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : '供应商连通测速失败');
      } finally {
        setTestingProviderId(null);
      }
    },
    [testingProviderId, onNotify, onUnifiedModelsRefresh]
  );

  const usageGroups = useMemo(() => usage?.groups ?? [], [usage]);

  const allGroupedRows = useMemo(() => {
    const acpRows = collapseItemsToRows(effectiveUnified.groups.acp_local, usageGroups);
    const apiRows = collapseItemsToRows(effectiveUnified.groups.api_cloud, usageGroups);
    const localRows = collapseItemsToRows(effectiveUnified.groups.local_llm, usageGroups);
    return {
      acp_local: acpRows,
      api_cloud: apiRows,
      local_llm: localRows,
    };
  }, [effectiveUnified.groups, usageGroups]);

  const allRowsFlat = useMemo(
    () => [
      ...allGroupedRows.acp_local,
      ...allGroupedRows.api_cloud,
      ...allGroupedRows.local_llm,
    ],
    [allGroupedRows]
  );

  const providerLatencyLookup = useMemo(() => {
    const map: Record<string, number> = { ...latencyByProvider };
    for (const p of effectiveUnified.providers) {
      if (typeof p.latencyMs === 'number' && p.latencyMs > 0 && map[p.id] === undefined) {
        map[p.id] = p.latencyMs;
      }
    }
    return map;
  }, [effectiveUnified.providers, latencyByProvider]);

  const activeProviderIdEff = selectedProviderId || effectiveUnified.activeProviderId || '';
  const activeModelIdEff =
    selectedModelId || effectiveUnified.activeModelId || config?.model || '';

  const isRowSelected = useCallback(
    (row: DisplayModelRow): boolean => {
      if (activeProviderIdEff && row.providerId !== activeProviderIdEff) return false;
      if (!activeModelIdEff)
        return Boolean(
          activeProviderIdEff && row.providerId === activeProviderIdEff && row.defaultItem.isDefault
        );
      if (row.defaultItem.modelId === activeModelIdEff || row.familyId === activeModelIdEff)
        return true;
      return Object.values(row.variants).some((v) => v?.modelId === activeModelIdEff);
    },
    [activeProviderIdEff, activeModelIdEff]
  );

  const activeRow = useMemo(
    () => allRowsFlat.find((r) => isRowSelected(r)) ?? null,
    [allRowsFlat, isRowSelected]
  );

  const favoriteIds = useMemo(() => {
    const src =
      localFavs ??
      (effectiveUnified.favoriteModels.length > 0
        ? effectiveUnified.favoriteModels
        : config?.favoriteModels ?? DEFAULT_FAVORITE_FAMILIES);
    return new Set(src);
  }, [localFavs, effectiveUnified.favoriteModels, config?.favoriteModels]);

  const isRowFavorite = useCallback(
    (row: DisplayModelRow): boolean => {
      const explicitStates = [
        row.defaultItem.starred,
        ...Object.values(row.variants).map((v) => v?.starred),
      ].filter((v): v is boolean => typeof v === 'boolean');
      if (explicitStates.length > 0) {
        return explicitStates.some(Boolean);
      }
      return (
        favoriteIds.has(row.rowKey) ||
        favoriteIds.has(row.defaultItem.key) ||
        favoriteIds.has(row.familyId) ||
        favoriteIds.has(row.defaultItem.modelId)
      );
    },
    [favoriteIds]
  );

  const matchesQuery = useCallback((row: DisplayModelRow, q: string): boolean => {
    if (!q) return true;
    if (
      row.baseLabel.toLowerCase().includes(q) ||
      row.familyId.toLowerCase().includes(q) ||
      row.providerName.toLowerCase().includes(q) ||
      row.defaultItem.modelId.toLowerCase().includes(q)
    ) {
      return true;
    }
    if (
      row.category === 'acp_local' &&
      (q.includes('acp') || q.includes('免key') || q.includes('本机'))
    ) {
      return true;
    }
    if (
      row.category === 'local_llm' &&
      (q.includes('本地') || q.includes('离线') || q.includes('ollama'))
    ) {
      return true;
    }
    return Object.values(row.variants).some((v) => v?.modelId.toLowerCase().includes(q));
  }, []);

  const qNorm = query.trim().toLowerCase();

  const filteredSections = useMemo(() => {
    return GROUP_META.filter(
      (meta) => groupFilter === 'all' || groupFilter === meta.id
    ).map((meta) => ({
      ...meta,
      rows: allGroupedRows[meta.id].filter((r) => matchesQuery(r, qNorm)),
    }));
  }, [allGroupedRows, groupFilter, matchesQuery, qNorm]);

  const favoriteRows = useMemo(
    () => allRowsFlat.filter((r) => isRowFavorite(r) && matchesQuery(r, qNorm)),
    [allRowsFlat, isRowFavorite, matchesQuery, qNorm]
  );

  // 将模型按厂商/家族聚合成紧凑折叠卡（Google Gemini / Anthropic Claude / OpenAI · Codex / 本地离线 / 自定义）
  const accordionGroups = useMemo<ModelAccordionGroup[]>(() => {
    const map = new Map<string, ModelAccordionGroup>();
    for (const sec of filteredSections) {
      for (const row of sec.rows) {
        const bucket = resolveAccordionBucket(row);
        let group = map.get(bucket.id);
        if (!group) {
          group = {
            id: bucket.id,
            title: bucket.title,
            vendor: bucket.vendor,
            order: bucket.order,
            rows: [],
            readyCount: 0,
            isKeyless: false,
          };
          map.set(bucket.id, group);
        }
        group.rows.push(row);
        if (row.available) {
          group.readyCount += 1;
          if (row.category === 'acp_local' || row.category === 'local_llm') {
            group.isKeyless = true;
          }
        }
        if (typeof row.quotaPct === 'number') {
          if (group.quotaHint === undefined || row.quotaPct < Number.parseInt(group.quotaHint, 10)) {
            group.quotaHint = `${row.quotaPct}%`;
            group.quotaWarn = row.quotaPct <= 20;
          }
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => a.order - b.order || b.readyCount - a.readyCount);
  }, [filteredSections]);

  const activeAccordionGroupId = useMemo(() => {
    for (const g of accordionGroups) {
      if (g.rows.some((r) => isRowSelected(r))) return g.id;
    }
    return accordionGroups[0]?.id ?? null;
  }, [accordionGroups, isRowSelected]);

  const isAccordionGroupOpen = useCallback(
    (groupId: string): boolean => {
      if (qNorm.length > 0) return true;
      if (groupId in expandedGroups) return Boolean(expandedGroups[groupId]);
      if (groupId === 'fav') return true;
      if (groupFilter === 'all' && favoriteRows.length > 0) {
        // 有收藏置顶时：若当前选中模型不在收藏里，则自动展开它所在家族卡；其余全部默认折叠保持清爽
        const activeInFav = favoriteRows.some((r) => isRowSelected(r));
        if (!activeInFav && groupId === activeAccordionGroupId) return true;
        return false;
      }
      return groupId === activeAccordionGroupId;
    },
    [qNorm, expandedGroups, groupFilter, favoriteRows, isRowSelected, activeAccordionGroupId]
  );

  const toggleAccordionGroup = useCallback(
    (groupId: string) => {
      setExpandedGroups((prev) => {
        const cur = groupId in prev ? Boolean(prev[groupId]) : isAccordionGroupOpen(groupId);
        return { ...prev, [groupId]: !cur };
      });
    },
    [isAccordionGroupOpen]
  );

  const visibleSelectableRows = useMemo(() => {
    if (groupFilter === 'fav') return favoriteRows;
    const out: DisplayModelRow[] = [];
    if (groupFilter === 'all' && favoriteRows.length > 0 && isAccordionGroupOpen('fav')) {
      for (const r of favoriteRows) out.push(r);
    }
    for (const g of accordionGroups) {
      if (isAccordionGroupOpen(g.id)) {
        for (const r of g.rows) out.push(r);
      }
    }
    return out;
  }, [groupFilter, favoriteRows, accordionGroups, isAccordionGroupOpen]);

  const openProviderManager = useCallback(
    (fallbackBrain?: BrainId) => {
      onClose();
      if (onOpenManageProviders) {
        onOpenManageProviders();
      } else {
        onOpenModelConfig?.(fallbackBrain);
      }
    },
    [onClose, onOpenManageProviders, onOpenModelConfig]
  );

  const handleSelectRow = useCallback(
    async (row: DisplayModelRow, effortOverride?: EffortLevel) => {
      if (saving) return;
      if (!row.available) {
        openProviderManager(row.brain);
        onNotify?.(
          row.category === 'acp_local'
            ? `未检测到「${row.providerName}」，请前往供应商管理台配置路径`
            : row.category === 'local_llm'
              ? `未连上「${row.providerName}」，请确认本地服务已启动并测试连接`
              : `请先为「${row.providerName}」填写 API Key 或地址`
        );
        return;
      }

      const chosenEffort = effortOverride ?? draftEffort;
      const targetItem = resolveRowVariant(row, chosenEffort);

      if (onSelectUnified) {
        onSelectUnified({
          providerId: row.providerId,
          providerName: row.providerName,
          modelId: targetItem.modelId,
          label: row.baseLabel,
          effort: chosenEffort,
          brain: row.brain,
          providerKind: row.providerKind,
          category: row.category,
        });
        onClose();
        return;
      }

      setSaving(true);
      try {
        const updated = await patchConfig({
          activeProviderId: row.providerId,
          brain: row.brain,
          model: targetItem.modelId,
          effort: chosenEffort,
        });
        onConfigUpdated?.(updated);
        onNotify?.(
          `已切换至 ${row.providerName} · ${row.baseLabel}（${EFFORT_SEGMENT_LABELS[chosenEffort]}）`
        );
        onClose();
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : '切换模型失败');
      } finally {
        setSaving(false);
      }
    },
    [saving, draftEffort, onSelectUnified, openProviderManager, onNotify, onClose, onConfigUpdated]
  );

  const handleChangeEffort = useCallback(
    async (nextEffort: EffortLevel) => {
      setDraftEffort(nextEffort);
      if (saving) return;
      if (!activeRow || !activeRow.available) return;

      const resolved = resolveRowVariant(activeRow, nextEffort);
      if (onSelectUnified) {
        onSelectUnified({
          providerId: activeRow.providerId,
          providerName: activeRow.providerName,
          modelId: resolved.modelId,
          label: activeRow.baseLabel,
          effort: nextEffort,
          brain: activeRow.brain,
          providerKind: activeRow.providerKind,
          category: activeRow.category,
        });
        return;
      }

      try {
        const updated = await patchConfig({
          effort: nextEffort,
          ...(resolved.modelId !== activeModelIdEff ? { model: resolved.modelId } : {}),
        });
        onConfigUpdated?.(updated);
      } catch {
        /* 静默保留草稿档位，点选模型时一并提交 */
      }
    },
    [saving, activeRow, activeModelIdEff, onSelectUnified, onConfigUpdated]
  );

  const handleToggleFavorite = useCallback(
    async (row: DisplayModelRow, e: React.MouseEvent) => {
      e.stopPropagation();
      const nextStarred = !isRowFavorite(row);
      const baseList =
        localFavs ??
        (effectiveUnified.favoriteModels.length > 0
          ? effectiveUnified.favoriteModels
          : config?.favoriteModels ?? DEFAULT_FAVORITE_FAMILIES);
      const nextList = nextStarred
        ? [row.rowKey, ...baseList]
        : baseList.filter(
            (id) =>
              id !== row.rowKey &&
              id !== row.defaultItem.key &&
              id !== row.familyId &&
              id !== row.defaultItem.modelId
          );
      setLocalFavs(nextList);
      try {
        await patchProviderModel(row.providerId, {
          action: 'patch',
          modelId: row.defaultItem.modelId,
          model: {
            label: row.defaultItem.label,
            familyId: row.familyId,
            baseLabel: row.baseLabel,
            starred: nextStarred,
          },
        });
        const next = await getUnifiedModels(false);
        setFetchedUnified(next);
        onUnifiedModelsRefresh?.(next);
        setLocalFavs(null);
      } catch (err) {
        setLocalFavs(null);
        onNotify?.(err instanceof Error ? err.message : '保存收藏失败');
      }
    },
    [
      isRowFavorite,
      localFavs,
      effectiveUnified.favoriteModels,
      config?.favoriteModels,
      onUnifiedModelsRefresh,
      onNotify,
    ]
  );

  // 外部点击与键盘快捷键（完整中文 IME 选词保护）
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('[data-glass-popup], [role="listbox"]')) return;
      const triggerEl = target?.closest?.(
        '[data-model-picker-trigger="true"]'
      ) as HTMLElement | null;
      if (triggerEl) {
        if (!triggerId || triggerEl.dataset.modelPickerId === triggerId) return;
      }
      if (panelRef.current && !panelRef.current.contains(target)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (query) setQuery('');
        else onClose();
      } else if (e.key === 'ArrowDown') {
        if (visibleSelectableRows.length === 0) return;
        e.preventDefault();
        setHighlightIndex((i) => (i + 1) % visibleSelectableRows.length);
      } else if (e.key === 'ArrowUp') {
        if (visibleSelectableRows.length === 0) return;
        e.preventDefault();
        setHighlightIndex((i) => (i <= 0 ? visibleSelectableRows.length - 1 : i - 1));
      } else if (
        e.key === 'Enter' &&
        highlightIndex >= 0 &&
        highlightIndex < visibleSelectableRows.length
      ) {
        e.preventDefault();
        void handleSelectRow(visibleSelectableRows[highlightIndex]);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, query, onClose, triggerId, visibleSelectableRows, highlightIndex, handleSelectRow]);

  // 精确视口定位与防裁切（支持 720x800 窄窗及任意画布缩放）
  const panelStyle = useMemo<React.CSSProperties>(() => {
    const targetW = compact ? 356 : 412;
    if (typeof window === 'undefined') {
      return { width: `${targetW}px` };
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popW = Math.min(targetW, Math.max(272, vw - 24));
    const margin = 12;

    if (anchorRect) {
      const spaceAbove = anchorRect.top - margin - 8;
      const spaceBelow = vh - anchorRect.bottom - margin - 8;

      let openUpward: boolean;
      if (placement === 'top') {
        openUpward = spaceAbove >= 230 || spaceAbove >= spaceBelow;
      } else if (placement === 'bottom') {
        openUpward = !(spaceBelow >= 230 || spaceBelow >= spaceAbove);
      } else {
        openUpward =
          anchor === 'bottom-capsule' ||
          (anchor === 'session-node'
            ? spaceAbove >= 280 || spaceAbove > spaceBelow
            : anchorRect.top > vh * 0.52);
      }

      const alignRight = anchor === 'top-header' || anchor === 'bottom-capsule';
      const rawLeft = alignRight ? anchorRect.right - popW : anchorRect.left;
      const clampedLeft = Math.min(vw - popW - margin, Math.max(margin, rawLeft));
      const maxH = Math.min(540, Math.max(240, openUpward ? spaceAbove : spaceBelow));

      if (openUpward) {
        const bottomOffset = Math.max(margin, vh - anchorRect.top + 8);
        return {
          position: 'fixed',
          left: `${clampedLeft}px`,
          bottom: `${bottomOffset}px`,
          width: `${popW}px`,
          maxHeight: `${maxH}px`,
          transformOrigin: alignRight ? 'bottom right' : 'bottom left',
        };
      }
      const topOffset = Math.min(vh - 180, Math.max(margin, anchorRect.bottom + 8));
      return {
        position: 'fixed',
        left: `${clampedLeft}px`,
        top: `${topOffset}px`,
        width: `${popW}px`,
        maxHeight: `${maxH}px`,
        transformOrigin: alignRight ? 'top right' : 'top left',
      };
    }

    if (anchor === 'bottom-capsule') {
      return {
        position: 'fixed',
        right: '20px',
        bottom: '84px',
        width: `${popW}px`,
        maxHeight: 'min(540px, calc(100vh - 104px))',
        transformOrigin: 'bottom right',
      };
    }
    return {
      position: 'fixed',
      top: '52px',
      right: '20px',
      width: `${popW}px`,
      maxHeight: 'min(540px, calc(100vh - 72px))',
      transformOrigin: 'top right',
    };
  }, [anchor, anchorRect, placement, compact]);

  if (!mounted) return null;

  const totalMatches =
    groupFilter === 'fav'
      ? favoriteRows.length
      : filteredSections.reduce((acc, s) => acc + s.rows.length, 0);

  const renderRow = (row: DisplayModelRow, sectionKey: string, showChannelSub = false) => {
    const selected = isRowSelected(row);
    const fav = isRowFavorite(row);
    const flatIdx = visibleSelectableRows.indexOf(row);
    const highlighted = flatIdx >= 0 && flatIdx === highlightIndex;
    const latency = providerLatencyLookup[row.providerId];
    const isTesting = testingProviderId === row.providerId;

    const statusDotClass = row.available
      ? 'bg-[var(--status-ok)]'
      : row.category === 'api_cloud'
        ? 'bg-[var(--status-warn)] opacity-75'
        : 'bg-[var(--text-tertiary)] opacity-45';

    const unavailableLabel =
      row.category === 'acp_local'
        ? '未安装'
        : row.category === 'local_llm'
          ? '未启动'
          : '待配置';

    return (
      <div
        key={`${sectionKey}:${row.rowKey}`}
        className={`group flex items-center gap-1.5 rounded-[11px] px-2 py-1.5 transition-colors duration-150 ${
          selected
            ? 'bg-[var(--accent-blue-soft)] ring-1 ring-[var(--accent-blue)]/25'
            : highlighted
              ? 'bg-[var(--bg-active)]'
              : 'hover:bg-[var(--bg-hover)]'
        }`}
      >
        <button
          type="button"
          onClick={(e) => void handleToggleFavorite(row, e)}
          title={fav ? '取消收藏' : '收藏置顶'}
          aria-label={fav ? `取消收藏 ${row.baseLabel}` : `收藏 ${row.baseLabel}`}
          className={`flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
            fav
              ? 'text-[var(--status-warn)]'
              : 'text-[var(--text-tertiary)] opacity-35 hover:text-[var(--status-warn)] hover:opacity-100'
          }`}
        >
          <Star className={`h-3 w-3 ${fav ? 'fill-current' : ''}`} />
        </button>

        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSelectRow(row)}
          title={`${row.providerName} · ${row.baseLabel}${row.quotaSubline ? ` · ${row.quotaSubline}` : ''}`}
          className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 text-left focus:outline-none"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {showChannelSub ? (
              <ModelVendorGlyph
                label={row.baseLabel}
                modelId={row.defaultItem.modelId}
                providerId={row.providerId}
                className="h-3.5 w-3.5 shrink-0"
              />
            ) : (
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass}`} />
            )}
            <span
              className={`truncate text-[12.5px] ${
                selected
                  ? 'font-semibold text-[var(--accent-blue)]'
                  : row.available
                    ? 'font-medium text-[var(--text-primary)]'
                    : 'font-normal text-[var(--text-secondary)]'
              }`}
            >
              {row.baseLabel}
            </span>
            {selected && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 text-[10.5px] text-[var(--text-tertiary)]">
            {typeof latency === 'number' && latency > 0 && (
              <span className="tabular-nums text-[var(--status-ok)]">{latency}ms</span>
            )}
            {typeof row.quotaPct === 'number' ? (
              <span
                className={`tabular-nums rounded-full px-1.5 py-[1px] text-[10px] font-medium ${
                  row.quotaPct <= 20
                    ? 'bg-[var(--status-warn-soft)] text-[var(--status-warn)]'
                    : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                }`}
              >
                {row.quotaPct}%
              </span>
            ) : row.available && (row.category === 'acp_local' || row.category === 'local_llm') ? (
              <span className="text-[10px] text-[var(--status-ok)] opacity-85">
                {row.category === 'local_llm' ? '离线' : '免 Key'}
              </span>
            ) : !row.available ? (
              <span className="text-[10px] text-[var(--status-warn)]">{unavailableLabel}</span>
            ) : null}
          </div>
        </button>

        {row.available ? (
          <button
            type="button"
            disabled={Boolean(testingProviderId)}
            title={`测试 ${row.providerName} 连通延迟`}
            aria-label={`测速 ${row.baseLabel}`}
            onClick={(e) => void handlePingProvider(row.providerId, row.providerName, e)}
            className="flex h-5.5 w-5.5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:bg-[var(--surface-card)] hover:text-[var(--text-primary)] focus-visible:opacity-100"
          >
            <Gauge className={`h-3 w-3 ${isTesting ? 'animate-spin text-[var(--accent-blue)]' : ''}`} />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => openProviderManager(row.brain)}
            className="shrink-0 cursor-pointer rounded-full bg-[var(--accent-blue-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-blue)] hover:brightness-95"
          >
            去配置
          </button>
        )}
      </div>
    );
  };

  const popoverNode = (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="统一模型与供应商选择器"
      data-model-picker-popover="true"
      data-leaving={leaving ? 'true' : undefined}
      onPointerDown={stopCanvasPropagation}
      onMouseDown={stopCanvasPropagation}
      onWheel={stopCanvasPropagation}
      style={panelStyle}
      className="canvas-apple-card pop-surface z-[60] flex flex-col overflow-visible rounded-[22px] backdrop-blur-2xl"
    >
      {/* 顶部搜索 + 分组胶囊 + 跟手拖拽苹果液态玻璃推理档位滑块 */}
      <div ref={searchWrapRef} className="shrink-0 space-y-2.5 border-b border-[var(--hairline)] p-3">
        <GlassInput
          size="sm"
          material="tinted"
          start={<Search />}
          value={query}
          onValueChange={(next) => {
            setQuery(next);
            setHighlightIndex(-1);
          }}
          clearLabel="清空搜索"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape') {
              e.stopPropagation();
              if (query) setQuery('');
              else onClose();
            }
          }}
          placeholder="搜索供应商、模型家族或名称…"
          className="w-full rounded-full border border-[var(--hairline)] bg-[var(--surface-card)] text-[var(--text-primary)] shadow-2xs"
        />

        <div className="overflow-x-auto [scrollbar-width:none]">
          <GlassTabs<GroupFilterKey>
            aria-label="供应商与模型分组"
            size="sm"
            value={groupFilter}
            onValueChange={(next) => {
              setGroupFilter(next);
              setHighlightIndex(-1);
            }}
            options={GROUP_TAB_OPTIONS}
            className="w-full justify-between"
          />
        </div>

        <EffortGlassSlider
          value={draftEffort}
          onChange={(eff) => void handleChangeEffort(eff)}
        />
      </div>

      {/* 中部模型折叠卡画廊（按家族折叠展开，60fps 丝滑过渡） */}
      <div className="porcelain-scroll min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2.5">
        {totalMatches === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
            <p className="text-[12.5px] text-[var(--text-secondary)]">
              {qNorm
                ? '没有匹配的供应商或模型'
                : groupFilter === 'fav'
                  ? '还没有收藏置顶的模型，点亮星标即可置顶'
                  : '暂无可用模型，请先添加供应商'}
            </p>
            {qNorm ? (
              <GlassButton
                size="sm"
                material="tinted"
                pull={false}
                onClick={() => setQuery('')}
                className={PORCELAIN_GLASS_BTN_CLASS}
              >
                清空搜索
              </GlassButton>
            ) : groupFilter === 'fav' ? (
              <GlassButton
                size="sm"
                material="tinted"
                pull={false}
                onClick={() => setGroupFilter('all')}
                className={PORCELAIN_GLASS_BTN_CLASS}
              >
                查看全部模型
              </GlassButton>
            ) : (
              <GlassButton
                size="sm"
                material="tinted"
                className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                icon={<Plus />}
                iconPosition="start"
                onClick={() => openProviderManager()}
              >
                添加供应商
              </GlassButton>
            )}
          </div>
        ) : groupFilter === 'fav' ? (
          <div className="apple-accordion-card p-1.5" data-open="true">
            <div className="space-y-0.5">
              {favoriteRows.map((row) => renderRow(row, 'fav_only', true))}
            </div>
          </div>
        ) : (
          <>
            {groupFilter === 'all' && favoriteRows.length > 0 && (() => {
              const favOpen = isAccordionGroupOpen('fav');
              const hasActiveInFav = favoriteRows.some((r) => isRowSelected(r));
              return (
                <section
                  data-testid="model-accordion-card-fav"
                  data-open={favOpen ? 'true' : undefined}
                  className="apple-accordion-card"
                >
                  <button
                    type="button"
                    data-testid="model-accordion-trigger-fav"
                    aria-expanded={favOpen}
                    onClick={() => toggleAccordionGroup('fav')}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Star className="h-3.5 w-3.5 shrink-0 fill-current text-[var(--status-warn)]" />
                      <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                        收藏置顶
                      </span>
                      <span className="tabular-nums rounded-full bg-[var(--bg-subtle)] px-1.5 py-[1px] text-[10.5px] font-medium text-[var(--text-secondary)]">
                        {favoriteRows.length}
                      </span>
                      {!favOpen && hasActiveInFav && (
                        <span
                          aria-label="当前使用中"
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-blue)]"
                        />
                      )}
                    </span>
                    <ChevronDown className="apple-accordion-chevron h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                  </button>

                  <div className="apple-accordion-grid" data-open={favOpen ? 'true' : undefined}>
                    <div className="apple-accordion-inner">
                      <div className="space-y-0.5 border-t border-[var(--hairline)] px-1.5 py-1.5">
                        {favoriteRows.map((row) => renderRow(row, 'fav', true))}
                      </div>
                    </div>
                  </div>
                </section>
              );
            })()}

            {accordionGroups.map((group) => {
              const isOpen = isAccordionGroupOpen(group.id);
              const hasActive = group.rows.some((r) => isRowSelected(r));
              return (
                <section
                  key={group.id}
                  data-testid={`model-accordion-card-${group.id}`}
                  data-open={isOpen ? 'true' : undefined}
                  className="apple-accordion-card"
                >
                  <button
                    type="button"
                    data-testid={`model-accordion-trigger-${group.id}`}
                    aria-expanded={isOpen}
                    onClick={() => toggleAccordionGroup(group.id)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ModelVendorGlyph
                        label={group.title}
                        providerId={group.id}
                        className="h-3.5 w-3.5 shrink-0"
                      />
                      <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                        {group.title}
                      </span>
                      <span className="tabular-nums rounded-full bg-[var(--bg-subtle)] px-1.5 py-[1px] text-[10.5px] font-medium text-[var(--text-secondary)]">
                        {group.rows.length}
                      </span>
                      {!isOpen && hasActive && (
                        <span
                          aria-label="当前使用中"
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-blue)]"
                        />
                      )}
                    </span>

                    <span className="flex shrink-0 items-center gap-1.5">
                      {group.quotaHint ? (
                        <span
                          className={`tabular-nums rounded-full px-1.5 py-[1px] text-[10px] font-medium ${
                            group.quotaWarn
                              ? 'bg-[var(--status-warn-soft)] text-[var(--status-warn)]'
                              : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                          }`}
                        >
                          余量 {group.quotaHint}
                        </span>
                      ) : group.isKeyless ? (
                        <span className="text-[10px] font-medium text-[var(--status-ok)] opacity-85">
                          免 Key
                        </span>
                      ) : group.readyCount === 0 ? (
                        <span className="text-[10px] text-[var(--text-tertiary)]">待配置</span>
                      ) : null}
                      <ChevronDown className="apple-accordion-chevron h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                    </span>
                  </button>

                  <div className="apple-accordion-grid" data-open={isOpen ? 'true' : undefined}>
                    <div className="apple-accordion-inner">
                      <div className="space-y-0.5 border-t border-[var(--hairline)] px-1.5 py-1.5">
                        {group.rows.map((row) => renderRow(row, group.id, false))}
                      </div>
                    </div>
                  </div>
                </section>
              );
            })}
          </>
        )}
      </div>

      {/* 底部动作栏 */}
      <footer className="flex shrink-0 items-center justify-between gap-2 rounded-b-[22px] border-t border-[var(--hairline)] bg-[var(--bg-canvas-subtle)]/80 px-3 py-2">
        <GlassButton
          size="sm"
          material="tinted"
          pull={false}
          icon={<Plus />}
          iconPosition="start"
          onClick={() => openProviderManager()}
          className={`!h-7 !px-3 !text-[11.5px] ${PORCELAIN_GLASS_BTN_CLASS}`}
        >
          供应商管理
        </GlassButton>

        <div className="flex items-center gap-1.5">
          {diagnosticsAlert && <GlassBadge className="w-14 bg-amber-600">可关注</GlassBadge>}
          <GlassButtonGroup
            size="sm"
            material="tinted"
            aria-label="模型浮层工具"
            className={PORCELAIN_GLASS_BTN_CLASS}
          >
            {isControlledSession &&
              allowResetToGlobal &&
              selectedProviderId &&
              onResetToGlobal && (
                <>
                  <GlassButtonGroupItem
                    title="恢复跟随全局默认大脑"
                    onClick={() => {
                      onResetToGlobal();
                      onClose();
                    }}
                  >
                    <RotateCcw />
                    <span>默认</span>
                  </GlassButtonGroupItem>
                  <GlassButtonGroupSeparator />
                </>
              )}

            {activeRow && activeRow.available && (
              <>
                <GlassButtonGroupItem
                  disabled={Boolean(testingProviderId)}
                  title={`测速当前通道（${activeRow.providerName}）`}
                  aria-label="测速当前通道"
                  onClick={() =>
                    void handlePingProvider(activeRow.providerId, activeRow.providerName)
                  }
                >
                  <Gauge
                    className={
                      testingProviderId === activeRow.providerId ? 'animate-spin' : ''
                    }
                  />
                </GlassButtonGroupItem>
                <GlassButtonGroupSeparator />
              </>
            )}

            <GlassButtonGroupItem
              disabled={refreshing}
              onClick={() => void handleRefreshUnified()}
              title="刷新本机 ACP 与供应商模型"
              aria-label="刷新模型列表"
            >
              <RefreshCw className={refreshing ? 'animate-spin' : ''} />
            </GlassButtonGroupItem>

            {onOpenDiagnostics && (
              <>
                <GlassButtonGroupSeparator />
                <GlassButtonGroupItem
                  title="打开实时状态与运行体检"
                  onClick={() => {
                    onClose();
                    onOpenDiagnostics();
                  }}
                >
                  <Activity />
                  <span>体检</span>
                </GlassButtonGroupItem>
              </>
            )}
          </GlassButtonGroup>
        </div>
      </footer>
    </div>
  );

  if (portal && typeof document !== 'undefined') {
    return createPortal(popoverNode, document.body);
  }
  return popoverNode;
}

/* ==================== 轻巧独立受控选脑触发器（供画布 SessionNode 直接复用） ==================== */

export interface UnifiedModelPickerProps {
  unifiedModels?: UnifiedModelsResponse | null;
  onUnifiedModelsRefresh?: (next: UnifiedModelsResponse) => void;
  selectedProviderId?: string;
  selectedModelId?: string;
  selectedEffort?: EffortLevel;
  displayLabel?: string;
  /** 悬停 Tooltip 显示的完整通道与模型名称（如 `Antigravity CLI · Gemini 4 Neon`） */
  tooltipLabel?: string;
  fallbackLabel?: string;
  compact?: boolean;
  placement?: 'top' | 'bottom' | 'auto';
  disabled?: boolean;
  allowResetToGlobal?: boolean;
  onSelectUnified: (pick: UnifiedModelPick) => void;
  onResetToGlobal?: () => void;
  onOpenManageProviders?: () => void;
  config?: AppConfig | null;
  usage?: UsageReport | null;
  onConfigUpdated?: (next: AppConfig) => void;
  onNotify?: (msg: string) => void;
  className?: string;
}

export function UnifiedModelPicker({
  unifiedModels = null,
  onUnifiedModelsRefresh,
  selectedProviderId,
  selectedModelId,
  selectedEffort,
  displayLabel,
  tooltipLabel,
  fallbackLabel = '默认模型',
  compact = true,
  placement = 'top',
  disabled = false,
  allowResetToGlobal = true,
  onSelectUnified,
  onResetToGlobal,
  onOpenManageProviders,
  config = null,
  usage = null,
  onConfigUpdated,
  onNotify,
  className = '',
}: UnifiedModelPickerProps) {
  const triggerWrapRef = useRef<HTMLSpanElement | null>(null);
  const pickerInstanceId = useRef(`ump_${Math.random().toString(36).slice(2, 9)}`).current;
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<AnchorRect | null>(null);

  const resolvedTrigger = useMemo(() => {
    const models = unifiedModels?.models ?? [];
    const targetPid = selectedProviderId || unifiedModels?.activeProviderId || '';
    const hasExplicitEmptyActive =
      !selectedModelId &&
      unifiedModels !== null &&
      unifiedModels !== undefined &&
      unifiedModels.activeModelId === '';
    const targetMid = selectedModelId || unifiedModels?.activeModelId || '';
    const matched = hasExplicitEmptyActive
      ? null
      : models.find(
          (m) =>
            (!targetPid || m.providerId === targetPid) &&
            (!targetMid || m.modelId === targetMid || m.familyId === targetMid)
        ) ?? null;
    const fallbackRawModelId =
      (selectedModelId && selectedModelId !== 'default' ? selectedModelId : '') ||
      (unifiedModels?.activeModelId && unifiedModels.activeModelId !== 'default'
        ? unifiedModels.activeModelId
        : '') ||
      config?.model ||
      '';
    const rawMatchedLabel = matched ? matched.baseLabel || matched.label : '';
    const pureModelName =
      extractPureModelLabel(displayLabel, fallbackRawModelId) ||
      (matched
        ? extractPureModelLabel(rawMatchedLabel, matched.modelId !== 'default' ? matched.modelId : fallbackRawModelId)
        : hasExplicitEmptyActive
          ? '无可用模型'
          : extractPureModelLabel(fallbackLabel, fallbackRawModelId) || fallbackLabel);
    const fullTooltip =
      tooltipLabel ||
      (matched
        ? `${matched.providerName} · ${pureModelName}`
        : displayLabel || fallbackLabel);
    const ready = hasExplicitEmptyActive ? false : matched ? matched.available : true;
    return {
      label: pureModelName,
      tooltip: fullTooltip,
      modelId: (matched?.modelId && matched.modelId !== 'default' ? matched.modelId : '') || fallbackRawModelId || targetMid,
      providerId: matched?.providerId || targetPid,
      ready,
    };
  }, [unifiedModels, selectedProviderId, selectedModelId, displayLabel, tooltipLabel, fallbackLabel, config?.model]);

  const handleToggle = (e: React.MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    if (disabled) return;
    if (open) {
      setOpen(false);
      return;
    }
    const rect = triggerWrapRef.current?.getBoundingClientRect();
    if (rect) {
      setAnchorRect({
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      });
    }
    setOpen(true);
  };

  return (
    <>
      <span
        ref={triggerWrapRef}
        data-model-picker-trigger="true"
        data-model-picker-id={pickerInstanceId}
        onPointerDown={stopCanvasPropagation}
        className="inline-flex min-w-0 max-w-full"
      >
        <GlassButton
          size="sm"
          material="clear"
          pull={false}
          tempo="quick"
          disabled={disabled}
          onClick={handleToggle}
          title={`切换本会话模型（当前：${resolvedTrigger.tooltip}）`}
          className={`h-7! min-w-0! shrink! max-w-[220px] px-2.5! text-[11.5px]! font-medium! ${className}`}
        >
          <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
            {!resolvedTrigger.ready && (
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-warn)]"
              />
            )}
            <ModelVendorGlyph
              label={resolvedTrigger.label}
              modelId={resolvedTrigger.modelId}
              providerId={resolvedTrigger.providerId}
              className="h-3.5 w-3.5 shrink-0"
            />
            <span className="min-w-0 truncate">{resolvedTrigger.label}</span>
            <ChevronDown
              className={`h-2.5 w-2.5 shrink-0 opacity-65 transition-transform duration-150 ${
                open ? 'rotate-180' : ''
              }`}
            />
          </span>
        </GlassButton>
      </span>

      <ModelPickerPopover
        open={open}
        onClose={() => setOpen(false)}
        anchor="session-node"
        anchorRect={anchorRect}
        placement={placement}
        compact={compact}
        portal
        triggerId={pickerInstanceId}
        unifiedModels={unifiedModels}
        onUnifiedModelsRefresh={onUnifiedModelsRefresh}
        selectedProviderId={selectedProviderId}
        selectedModelId={selectedModelId}
        selectedEffort={selectedEffort}
        onSelectUnified={onSelectUnified}
        allowResetToGlobal={allowResetToGlobal}
        onResetToGlobal={onResetToGlobal}
        onOpenManageProviders={onOpenManageProviders}
        config={config}
        usage={usage}
        onConfigUpdated={onConfigUpdated}
        onNotify={onNotify}
      />
    </>
  );
}
