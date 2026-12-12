import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileUp,
  FolderOpen,
  GitBranch,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Laptop,
  Loader2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  deleteProvider,
  exportProvidersJson,
  getUsage,
  importLocalProviders,
  importProvidersFile,
  listProviders,
  patchConfig,
  patchProviderModel,
  scanLocalProviders,
  testProvider,
  upsertProvider,
} from '../lib/api';
import type {
  AppConfig,
  EffortLevel,
  LocalProviderScanItem,
  ProviderModelEntry,
  ProviderModelModality,
  ProviderPresetId,
  ProviderPresetMeta,
  PublicProviderProfile,
  SmartRoutingConfig,
  UnifiedModelsResponse,
  UsageReport,
} from '../lib/types';

export const SMART_ROUTING_VIEW_ID = '__smart_routing__';
const MERGED_GEMINI_PRIMARY_ID = 'builtin_antigravity';
const MERGED_GEMINI_API_ID = 'builtin_gemini';

export interface ProvidersStudioPanelProps {
  open: boolean;
  initialSelectionId?: string;
  config: AppConfig | null;
  unifiedModels: UnifiedModelsResponse | null;
  usage: UsageReport | null;
  onConfigUpdated: (next: AppConfig) => void;
  onProvidersChanged: () => void;
  onPulseSaved: (label?: string) => void;
  onNotify?: (msg: string) => void;
  exportTriggerTick?: number;
}

type ModalityFilter = 'all' | 'chat' | 'image';

interface DisplayRow {
  id: string;
  familyKey: string;
  label: string;
  modality: ProviderModelModality;
  groupName: string;
  groupFamily: 'image' | 'gemini' | 'claude' | 'openai' | 'other';
  enabled: boolean;
  starred: boolean;
  defaultEffort: EffortLevel;
  contextWindow?: number;
  specText?: string;
  qualityLabel?: string;
  badgeText?: string;
  badgeTone?: 'blue' | 'green' | 'neutral';
  sourceProviderId: string;
  rawIds: string[];
  isAgyNanoBanana?: boolean;
  isDefaultImage?: boolean;
  requiresGeminiApiKey?: boolean;
}

const IMAGE_MODEL_RE =
  /(?:nano-banana|gpt-image|dall-e|imagen|-image\b|^image-|flux|midjourney|recraft|ideogram|seedream|kolors)/i;

const EFFORT_LABELS: Record<EffortLevel, string> = {
  xhigh: '超高',
  high: '高',
  medium: '中',
  low: '低',
};

const EFFORT_OPTIONS: ReadonlyArray<{ id: EffortLevel; label: string }> = [
  { id: 'xhigh', label: '超高' },
  { id: 'high', label: '高' },
  { id: 'medium', label: '中' },
  { id: 'low', label: '低' },
];

const ADD_PROVIDER_PRESETS: ReadonlyArray<{
  id: ProviderPresetId;
  label: string;
  needsUrl: boolean;
  needsKey: boolean;
}> = [
  { id: 'custom_openai', label: 'OpenAI 兼容接口 / 中转站', needsUrl: true, needsKey: true },
  { id: 'deepseek', label: 'DeepSeek 官方 API', needsUrl: true, needsKey: true },
  { id: 'openrouter', label: 'OpenRouter 聚合路由', needsUrl: true, needsKey: true },
  { id: 'lmstudio', label: 'LM Studio 本地服务', needsUrl: true, needsKey: false },
  { id: 'claude_code', label: 'Claude Code 本机 CLI', needsUrl: false, needsKey: false },
  { id: 'gemini_cli', label: 'Gemini CLI 本机订阅', needsUrl: false, needsKey: false },
  { id: 'opencode', label: 'OpenCode 本机 CLI', needsUrl: false, needsKey: false },
];

const CORE_ROSTER_ORDER = [
  MERGED_GEMINI_PRIMARY_ID,
  'builtin_codex',
  'builtin_anthropic',
  'builtin_openai',
] as const;

function inferModality(m: Pick<ProviderModelEntry, 'id' | 'label' | 'tags' | 'modality'>): ProviderModelModality {
  if (m.modality === 'image' || m.modality === 'chat') return m.modality;
  if (IMAGE_MODEL_RE.test(m.id) || IMAGE_MODEL_RE.test(m.label || '')) return 'image';
  if (m.tags?.some((t) => /^(?:image|图像|生图|绘图)$/i.test(t.trim()))) return 'image';
  return 'chat';
}

function formatContextWindow(cw?: number): string {
  if (typeof cw !== 'number' || !Number.isFinite(cw) || cw <= 0) return '—';
  return cw.toLocaleString('en-US');
}

function inferModelContextWindow(id: string, cw?: number): number | undefined {
  if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) return cw;
  const low = id.toLowerCase();
  if (low.includes('gemini-4') || low.includes('gemini-3') || low.includes('gemini-2.5')) return 1_000_000;
  if (low.includes('claude-')) return 200_000;
  if (low.includes('gpt-6.2-sol') || low.includes('gpt-6.1-sol')) return 500_000;
  if (low.includes('gpt-6') || low.includes('gpt-5') || low.includes('codex')) return 272_000;
  if (low.includes('gpt-4.1')) return 1_000_000;
  if (low.includes('o4-mini') || low.includes('o3')) return 200_000;
  if (low.includes('gpt-4o')) return 128_000;
  return undefined;
}

function getProviderCardName(prov: PublicProviderProfile): string {
  if (prov.id === MERGED_GEMINI_PRIMARY_ID || prov.id === MERGED_GEMINI_API_ID) return 'Google Gemini';
  if (prov.id === 'builtin_codex') return 'OpenAI Codex';
  if (prov.id === 'builtin_anthropic') return 'Anthropic API';
  if (prov.id === 'builtin_openai') return 'OpenAI 兼容 / 中转';
  if (prov.id === 'builtin_ollama') return '本地 Ollama';
  return prov.name;
}

function ProviderGlyph({ providerId, kind, size = 18 }: { providerId: string; kind: string; size?: number }) {
  const cls = 'shrink-0';
  if (
    providerId === MERGED_GEMINI_PRIMARY_ID ||
    providerId === MERGED_GEMINI_API_ID ||
    kind === 'acp_antigravity' ||
    kind === 'gemini_api' ||
    kind === 'acp_gemini_cli'
  ) {
    return (
      <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={cls} aria-hidden="true">
        <path
          d="M14 3.2C15.1 10.1 17.9 12.9 24.8 14C17.9 15.1 15.1 17.9 14 24.8C12.9 17.9 10.1 15.1 3.2 14C10.1 12.9 12.9 10.1 14 3.2Z"
          fill="#007AFF"
        />
      </svg>
    );
  }
  if (providerId === 'builtin_codex' || kind === 'acp_codex') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        className={cls}
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="3" />
        <path d="M12 4.5a4 4 0 0 1 4 4v1M18.5 8.2a4 4 0 0 1-1.5 5.5l-.8.5M18.5 15.8a4 4 0 0 1-5.5 1.5l-.8-.5M12 19.5a4 4 0 0 1-4-4v-1M5.5 15.8a4 4 0 0 1 1.5-5.5l.8-.5M5.5 8.2a4 4 0 0 1 5.5-1.5l.8.5" />
      </svg>
    );
  }
  if (providerId === 'builtin_anthropic' || kind === 'anthropic_api' || kind === 'acp_claude_code') {
    return (
      <svg width={size} height={size} viewBox="0 0 28 28" fill="currentColor" className={cls} aria-hidden="true">
        <path d="M5.5 21.5L10.7 7.5H13.5L18.7 21.5H15.8L14.6 18.2H9.6L8.4 21.5H5.5ZM10.4 15.8H13.8L12.1 10.9L10.4 15.8Z" />
        <path d="M18.6 7.5H21.3L24.5 21.5H21.8L18.6 7.5Z" />
      </svg>
    );
  }
  if (providerId === 'builtin_ollama' || kind === 'acp_opencode') {
    return <Cpu style={{ width: size, height: size }} className={cls} aria-hidden="true" />;
  }
  return <Globe style={{ width: size, height: size }} className={cls} aria-hidden="true" />;
}

/** 零重绘轻量苹果开关（无默认占位文字，列表滚动满帧） */
function AppleToggle({
  checked,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  ariaLabel: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-checked={checked}
      onClick={() => onChange(!checked)}
      className="apple-switch shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] focus-visible:ring-offset-2"
    >
      <span aria-hidden="true" className="apple-switch-thumb" />
    </button>
  );
}

/** 自定义极简苹果浮层选择胶囊（零原生 <select>） */
function AppleSelectMenu({
  value,
  options,
  placeholder,
  accent = false,
  onChange,
  testId,
}: {
  value: string;
  options: ReadonlyArray<{ value: string; label: string; sub?: string }>;
  placeholder: string;
  accent?: boolean;
  onChange: (next: string) => void;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const current = options.find((o) => o.value === value);

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        data-testid={testId}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex h-9 max-w-[260px] cursor-pointer items-center gap-2 rounded-xl px-3 text-[12.5px] font-semibold transition-colors ${
          accent
            ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)] shadow-[inset_0_0_0_1px_rgba(0,122,255,0.22)] hover:brightness-95'
            : 'bg-[var(--bg-subtle)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] hover:bg-[var(--bg-hover)]'
        }`}
      >
        <span className="truncate">{current?.label || placeholder}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 opacity-65 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="porcelain-scroll absolute right-0 top-[calc(100%+6px)] z-[40] max-h-[260px] min-w-[230px] max-w-[300px] overflow-y-auto rounded-2xl bg-[var(--surface-card)] p-1.5 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22),0_0_0_1px_var(--hairline-strong)]">
          {options.map((opt) => {
            const active = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  setOpen(false);
                  onChange(opt.value);
                }}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                  active
                    ? 'bg-[var(--accent-blue-soft)] font-semibold text-[var(--accent-blue)]'
                    : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate">{opt.label}</div>
                  {opt.sub && <div className="truncate text-[11px] font-normal text-[var(--text-tertiary)]">{opt.sub}</div>}
                </div>
                {active && <Check className="h-3.5 w-3.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 构造某个供应商（或合并后的 Google Gemini 卡片）下的统一对话 + 图像模型清单 */
function buildCatalogRows(
  primaryProv: PublicProviderProfile,
  pairedGeminiApi: PublicProviderProfile | null,
  favoriteModels: readonly string[],
  globalEffort: EffortLevel,
  smartRouting: SmartRoutingConfig,
): DisplayRow[] {
  const favSet = new Set(favoriteModels);
  const rows: DisplayRow[] = [];
  const isMergedGemini = primaryProv.id === MERGED_GEMINI_PRIMARY_ID;

  // 1) 图像模型组
  if (isMergedGemini) {
    const agyImageOn = smartRouting.agyImageEnabled !== false;
    const geminiApiModels = pairedGeminiApi?.models ?? [];
    const findApiModel = (id: string) => geminiApiModels.find((m) => m.id === id);
    const hasApiKey = Boolean(pairedGeminiApi?.hasApiKey);
    const activeImgProv = smartRouting.imageProviderId || MERGED_GEMINI_PRIMARY_ID;
    const activeImgModel = smartRouting.imageModel || 'gemini-nano-banana-2.1';

    rows.push({
      id: 'gemini-nano-banana-2.1',
      familyKey: 'img:gemini-nano-banana-2.1',
      label: 'Nano Banana 2.1',
      modality: 'image',
      groupName: '图像生成 · IMAGE',
      groupFamily: 'image',
      enabled: agyImageOn,
      starred: true,
      defaultEffort: 'high',
      specText: '1K · 1:1 / 自由比',
      qualityLabel: '高画质',
      badgeText: '免 Key 订阅',
      badgeTone: 'green',
      sourceProviderId: MERGED_GEMINI_PRIMARY_ID,
      rawIds: ['gemini-nano-banana-2.1'],
      isAgyNanoBanana: true,
      isDefaultImage:
        (activeImgProv === MERGED_GEMINI_PRIMARY_ID || !smartRouting.imageProviderId) &&
        activeImgModel === 'gemini-nano-banana-2.1',
    });

    const proEntry = findApiModel('gemini-3-pro-image');
    rows.push({
      id: 'gemini-3-pro-image',
      familyKey: 'img:gemini-3-pro-image',
      label: 'Nano Banana Pro (gemini-3-pro-image)',
      modality: 'image',
      groupName: '图像生成 · IMAGE',
      groupFamily: 'image',
      enabled: proEntry ? proEntry.enabled !== false : hasApiKey,
      starred: Boolean(proEntry?.starred),
      defaultEffort: 'high',
      specText: '2K / 4K',
      qualityLabel: '精修',
      badgeText: hasApiKey ? 'API Key 就绪' : 'API Key 扩展',
      badgeTone: hasApiKey ? 'blue' : 'neutral',
      sourceProviderId: MERGED_GEMINI_API_ID,
      rawIds: ['gemini-3-pro-image'],
      isDefaultImage: activeImgProv === MERGED_GEMINI_API_ID && activeImgModel === 'gemini-3-pro-image',
      requiresGeminiApiKey: !hasApiKey,
    });

    const liteEntry = findApiModel('gemini-3.1-flash-lite-image');
    rows.push({
      id: 'gemini-3.1-flash-lite-image',
      familyKey: 'img:gemini-3.1-flash-lite-image',
      label: 'Gemini 3.1 Flash Lite Image',
      modality: 'image',
      groupName: '图像生成 · IMAGE',
      groupFamily: 'image',
      enabled: liteEntry ? liteEntry.enabled !== false : hasApiKey,
      starred: Boolean(liteEntry?.starred),
      defaultEffort: 'low',
      specText: '1K',
      qualityLabel: '极速',
      badgeText: '极速草图',
      badgeTone: 'neutral',
      sourceProviderId: MERGED_GEMINI_API_ID,
      rawIds: ['gemini-3.1-flash-lite-image'],
      isDefaultImage: activeImgProv === MERGED_GEMINI_API_ID && activeImgModel === 'gemini-3.1-flash-lite-image',
      requiresGeminiApiKey: !hasApiKey,
    });
  } else if (primaryProv.kind === 'openai_compat') {
    const imgEntries = primaryProv.models.filter((m) => inferModality(m) === 'image');
    const activeImgProv = smartRouting.imageProviderId;
    const activeImgModel = smartRouting.imageModel || 'gpt-image-1';
    if (imgEntries.length > 0) {
      for (const m of imgEntries) {
        rows.push({
          id: m.id,
          familyKey: `img:${m.id}`,
          label: m.label || m.id,
          modality: 'image',
          groupName: '图像生成 · IMAGE',
          groupFamily: 'image',
          enabled: m.enabled !== false,
          starred: Boolean(m.starred),
          defaultEffort: 'high',
          specText: '1024×1024',
          qualityLabel: '标准',
          badgeText: primaryProv.hasApiKey ? 'API 已配置' : '需 API Key',
          badgeTone: primaryProv.hasApiKey ? 'blue' : 'neutral',
          sourceProviderId: primaryProv.id,
          rawIds: [m.id],
          isDefaultImage: activeImgProv === primaryProv.id && activeImgModel === m.id,
        });
      }
    } else {
      rows.push({
        id: 'gpt-image-1',
        familyKey: 'img:gpt-image-1',
        label: 'GPT Image 1 (gpt-image-1)',
        modality: 'image',
        groupName: '图像生成 · IMAGE',
        groupFamily: 'image',
        enabled: Boolean(primaryProv.hasApiKey),
        starred: false,
        defaultEffort: 'high',
        specText: '1024×1024',
        qualityLabel: '标准',
        badgeText: primaryProv.hasApiKey ? 'API 已配置' : '需 API Key',
        badgeTone: primaryProv.hasApiKey ? 'blue' : 'neutral',
        sourceProviderId: primaryProv.id,
        rawIds: ['gpt-image-1'],
        isDefaultImage: activeImgProv === primaryProv.id && activeImgModel === 'gpt-image-1',
      });
    }
  } else {
    for (const m of primaryProv.models) {
      if (inferModality(m) !== 'image') continue;
      rows.push({
        id: m.id,
        familyKey: `img:${m.id}`,
        label: m.label || m.id,
        modality: 'image',
        groupName: '图像生成 · IMAGE',
        groupFamily: 'image',
        enabled: m.enabled !== false,
        starred: Boolean(m.starred),
        defaultEffort: 'high',
        specText: '1:1',
        qualityLabel: '默认',
        sourceProviderId: primaryProv.id,
        rawIds: [m.id],
      });
    }
  }

  // 2) 对话模型聚合（按 familyId 去重合并 effort 档位变体）
  const chatEntries = primaryProv.models.filter((m) => inferModality(m) !== 'image');
  const familyMap = new Map<string, ProviderModelEntry[]>();
  for (const m of chatEntries) {
    const fkey = (m.familyId || m.id).trim();
    const list = familyMap.get(fkey);
    if (list) list.push(m);
    else familyMap.set(fkey, [m]);
  }

  // 若合并 Gemini 卡片且用户还配置了 Gemini API Key，把 API 里独有的对话模型也补充进来
  if (isMergedGemini && pairedGeminiApi?.hasApiKey) {
    for (const m of pairedGeminiApi.models) {
      if (inferModality(m) === 'image') continue;
      const fkey = (m.familyId || m.id).trim();
      if (!familyMap.has(fkey)) {
        familyMap.set(fkey, [m]);
      }
    }
  }

  for (const [familyKey, members] of familyMap.entries()) {
    const rep = members.find((m) => m.effort === globalEffort) ?? members[0]!;
    const rawIds = members.map((m) => m.id);
    const label = (rep.baseLabel || rep.label || familyKey).replace(/\s*\((?:xhigh|high|medium|low)\)\s*$/i, '').trim();
    const hay = `${familyKey} ${label}`.toLowerCase();
    let groupName = getProviderCardName(primaryProv);
    let groupFamily: DisplayRow['groupFamily'] = 'other';
    if (hay.includes('gemini') || hay.includes('orchestrator')) {
      groupName = isMergedGemini ? 'GOOGLE GEMINI · 对话与界面生长' : 'GOOGLE GEMINI';
      groupFamily = 'gemini';
    } else if (hay.includes('claude')) {
      groupName = isMergedGemini ? 'ANTHROPIC CLAUDE · 经 Antigravity' : 'ANTHROPIC CLAUDE';
      groupFamily = 'claude';
    } else if (hay.includes('gpt-') || hay.includes('codex') || /^o[134]-/.test(hay)) {
      groupName = 'OPENAI · 对话与代码';
      groupFamily = 'openai';
    }

    const fromGeminiApi =
      isMergedGemini &&
      !primaryProv.models.some((m) => rawIds.includes(m.id)) &&
      Boolean(pairedGeminiApi?.models.some((m) => rawIds.includes(m.id)));

    const starred = members.some(
      (m) =>
        m.starred === true ||
        favSet.has(m.id) ||
        favSet.has(familyKey) ||
        favSet.has(`${primaryProv.id}::${m.id}`),
    );
    const enabled = members.some((m) => m.enabled !== false);
    const defaultEffort =
      members.find((m) => m.defaultEffort)?.defaultEffort ??
      rep.effort ??
      globalEffort;

    rows.push({
      id: rep.id,
      familyKey,
      label,
      modality: 'chat',
      groupName,
      groupFamily,
      enabled,
      starred,
      defaultEffort,
      contextWindow: inferModelContextWindow(familyKey, members.find((m) => m.contextWindow)?.contextWindow),
      sourceProviderId: fromGeminiApi ? MERGED_GEMINI_API_ID : primaryProv.id,
      rawIds,
      ...(fromGeminiApi ? { badgeText: 'API Key', badgeTone: 'neutral' as const } : {}),
    });
  }

  return rows;
}

function mergeProvidersPreservingModels(
  prev: PublicProviderProfile[],
  next: PublicProviderProfile[],
): PublicProviderProfile[] {
  if (!prev.length) return next;
  const prevById = new Map(prev.map((p) => [p.id, p]));
  return next.map((p) => {
    const old = prevById.get(p.id);
    if (old && old.models.length > 0 && p.models.length === 0) {
      return { ...p, models: old.models };
    }
    return p;
  });
}

export function ProvidersStudioPanel({
  open,
  initialSelectionId,
  config,
  unifiedModels,
  usage,
  onConfigUpdated,
  onProvidersChanged,
  onPulseSaved,
  onNotify,
  exportTriggerTick,
}: ProvidersStudioPanelProps) {
  const [providers, setProviders] = useState<PublicProviderProfile[]>(
    unifiedModels?.providers ?? config?.providers ?? [],
  );
  const [presets, setPresets] = useState<ProviderPresetMeta[]>([]);
  const [agyUsage, setAgyUsage] = useState<UsageReport | null>(usage);
  const [loadingProviders, setLoadingProviders] = useState(false);

  // 选中态：__smart_routing__ 或具体 providerId（builtin_gemini 自动映射到合并后的 builtin_antigravity）
  const normalizeSelectionId = (raw?: string): string => {
    if (!raw) return MERGED_GEMINI_PRIMARY_ID;
    if (raw === SMART_ROUTING_VIEW_ID) return SMART_ROUTING_VIEW_ID;
    if (raw === MERGED_GEMINI_API_ID) return MERGED_GEMINI_PRIMARY_ID;
    return raw;
  };
  const [selectedId, setSelectedId] = useState<string>(() =>
    normalizeSelectionId(initialSelectionId || unifiedModels?.activeProviderId || MERGED_GEMINI_PRIMARY_ID),
  );
  const [disabledFoldOpen, setDisabledFoldOpen] = useState(false);

  // 模型筛选与搜索
  const [modalityFilter, setModalityFilter] = useState<ModalityFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [openEffortRowKey, setOpenEffortRowKey] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  // 可选 Gemini API Key 折叠区（在合并后的 Google Gemini 卡片中按需展开）
  const [geminiApiDrawerOpen, setGeminiApiDrawerOpen] = useState(
    () => initialSelectionId === MERGED_GEMINI_API_ID,
  );
  const [geminiApiUrlDraft, setGeminiApiUrlDraft] = useState('https://generativelanguage.googleapis.com');
  const [geminiApiKeyDraft, setGeminiApiKeyDraft] = useState('');
  const [savingGeminiApi, setSavingGeminiApi] = useState(false);

  // 普通 API / 本地服务连接条
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [savingConn, setSavingConn] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [connFeedback, setConnFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // 新增自定义模型
  const [addingModel, setAddingModel] = useState(false);
  const [newModelId, setNewModelId] = useState('');
  const [newModelLabel, setNewModelLabel] = useState('');
  const [newModelModality, setNewModelModality] = useState<ProviderModelModality>('chat');
  const [newModelEffort, setNewModelEffort] = useState<EffortLevel>('high');
  const [savingNewModel, setSavingNewModel] = useState(false);

  // 底部三入口状态：+ 添加供应商 / 从文件导入 / 从本机应用导入
  const [addingProvider, setAddingProvider] = useState(false);
  const [newProvPreset, setNewProvPreset] = useState<ProviderPresetId>('custom_openai');
  const [newProvName, setNewProvName] = useState('自定义 OpenAI 兼容');
  const [newProvBaseUrl, setNewProvBaseUrl] = useState('');
  const [newProvKey, setNewProvKey] = useState('');
  const [creatingProvider, setCreatingProvider] = useState(false);

  const importFileInputRef = useRef<HTMLInputElement | null>(null);
  const [importingFile, setImportingFile] = useState(false);

  const [localScanOpen, setLocalScanOpen] = useState(false);
  const [localScanLoading, setLocalScanLoading] = useState(false);
  const [localScanItems, setLocalScanItems] = useState<LocalProviderScanItem[]>([]);
  const [localScanSelected, setLocalScanSelected] = useState<Set<string>>(new Set());
  const [providersDirPath, setProvidersDirPath] = useState('grow/providers');
  const [importingLocal, setImportingLocal] = useState(false);

  // 同步外部初始切换
  useEffect(() => {
    if (!open || !initialSelectionId) return;
    setSelectedId(normalizeSelectionId(initialSelectionId));
    if (initialSelectionId === MERGED_GEMINI_API_ID) {
      setGeminiApiDrawerOpen(true);
    }
  }, [open, initialSelectionId]);

  useEffect(() => {
    const incoming = unifiedModels?.providers?.length
      ? unifiedModels.providers
      : config?.providers?.length
        ? config.providers
        : null;
    if (!incoming) return;
    setProviders((prev) => {
      if (prev.length === 0) return incoming;
      // 当后台异步 CLI 探测补全了某供应商的模型目录时，自动合并进当前视图
      let changed = false;
      const byId = new Map(incoming.map((p) => [p.id, p]));
      const merged = prev.map((p) => {
        const fresh = byId.get(p.id);
        if (fresh && p.models.length === 0 && fresh.models.length > 0) {
          changed = true;
          return fresh;
        }
        return p;
      });
      return changed ? merged : prev;
    });
  }, [unifiedModels?.providers, config?.providers]);

  const autoProbedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!open || loadingProviders) return;
    const target = providers.find((p) => p.id === (selectedId === SMART_ROUTING_VIEW_ID ? MERGED_GEMINI_PRIMARY_ID : selectedId));
    if (!target || target.category !== 'acp_local' || !target.enabled || target.models.length > 0) return;
    if (autoProbedRef.current.has(target.id)) return;
    autoProbedRef.current.add(target.id);
    void (async () => {
      try {
        const tested = await testProvider(target.id);
        if (tested.provider && tested.provider.models.length > 0) {
          setProviders((prev) =>
            prev.map((p) => (p.id === target.id ? tested.provider! : p)),
          );
        }
        const listed = await listProviders(false);
        setProviders((prev) => mergeProvidersPreservingModels(prev, listed.providers));
        onProvidersChanged();
      } catch {
        /* ignore background probe failure */
      }
    })();
  }, [open, loadingProviders, providers, selectedId, onProvidersChanged]);

  const refreshAllProviders = useCallback(async (force = false) => {
    setLoadingProviders(true);
    try {
      const [listed, agyReport] = await Promise.all([
        listProviders(force),
        getUsage(force, 'antigravity').catch(() => null),
      ]);
      setProviders((prev) => mergeProvidersPreservingModels(prev, listed.providers));
      setPresets(listed.presets);
      if (agyReport) setAgyUsage(agyReport);
    } catch {
      /* retain existing */
    } finally {
      setLoadingProviders(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    if (!unifiedModels?.providers?.length || typeof window.requestIdleCallback !== 'function') {
      void refreshAllProviders(false);
      return;
    }
    const id = window.requestIdleCallback(() => void refreshAllProviders(false), { timeout: 500 });
    return () => window.cancelIdleCallback(id);
  }, [open, refreshAllProviders, unifiedModels?.providers?.length]);

  // 响应父级顶栏「导出配置 JSON」触发
  const lastExportTickRef = useRef(exportTriggerTick ?? 0);
  useEffect(() => {
    if (!exportTriggerTick || exportTriggerTick === lastExportTickRef.current) return;
    lastExportTickRef.current = exportTriggerTick;
    void (async () => {
      try {
        await exportProvidersJson();
        onNotify?.('已导出脱敏供应商配置（nion-providers.json）');
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : '导出供应商配置失败');
      }
    })();
  }, [exportTriggerTick, onNotify]);

  // 点击外部 / Escape 关闭小浮层
  useEffect(() => {
    if (!openEffortRowKey && !moreMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (openEffortRowKey && !t?.closest('[data-effort-menu="true"]')) setOpenEffortRowKey(null);
      if (moreMenuOpen && !t?.closest('[data-more-menu="true"]')) setMoreMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenEffortRowKey(null);
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openEffortRowKey, moreMenuOpen]);

  const effectiveUsage = agyUsage ?? usage;
  const activeProviderId =
    config?.activeProviderId || unifiedModels?.activeProviderId || MERGED_GEMINI_PRIMARY_ID;
  const smartRouting: SmartRoutingConfig = useMemo(
    () => ({
      agyImageEnabled: true,
      ...(config?.smartRouting ?? {}),
    }),
    [config?.smartRouting],
  );
  const globalEffort: EffortLevel = config?.effort ?? unifiedModels?.effort ?? 'high';
  const favoriteModels = useMemo(
    () => unifiedModels?.favoriteModels ?? config?.favoriteModels ?? [],
    [unifiedModels?.favoriteModels, config?.favoriteModels],
  );

  const geminiApiProvider = useMemo(
    () => providers.find((p) => p.id === MERGED_GEMINI_API_ID) ?? null,
    [providers],
  );

  // 左侧列表拆分：活跃主列表（合并 Google Gemini 后零重复） + 折叠「已停用」列表
  const { visibleActiveProviders, collapsedDisabledProviders, readyCount } = useMemo(() => {
    const byId = new Map(providers.map((p) => [p.id, p]));
    const active: PublicProviderProfile[] = [];
    const disabled: PublicProviderProfile[] = [];
    const placed = new Set<string>([MERGED_GEMINI_API_ID]);

    const pushClassified = (p: PublicProviderProfile) => {
      if (placed.has(p.id)) return;
      placed.add(p.id);
      const isCore = (CORE_ROSTER_ORDER as readonly string[]).includes(p.id);
      const isMergedGemini = p.id === MERGED_GEMINI_PRIMARY_ID;
      const isActiveCard =
        isMergedGemini ||
        (p.enabled && (isCore || !p.builtin || p.available || p.connectionState === 'reachable'));
      if (isActiveCard) active.push(p);
      else disabled.push(p);
    };

    for (const cid of CORE_ROSTER_ORDER) {
      const hit = byId.get(cid);
      if (hit) pushClassified(hit);
    }
    for (const p of providers) {
      pushClassified(p);
    }

    const ready = providers.filter(
      (p) =>
        p.id !== MERGED_GEMINI_API_ID &&
        p.enabled &&
        (p.available || p.connectionState === 'reachable' || (p.id === MERGED_GEMINI_PRIMARY_ID && geminiApiProvider?.hasApiKey)),
    ).length;

    return {
      visibleActiveProviders: active,
      collapsedDisabledProviders: disabled,
      readyCount: ready,
    };
  }, [providers, geminiApiProvider?.hasApiKey]);

  const isSmartRoutingView = selectedId === SMART_ROUTING_VIEW_ID;
  const selectedProvider = useMemo(() => {
    if (isSmartRoutingView) return null;
    return (
      providers.find((p) => p.id === selectedId) ??
      visibleActiveProviders[0] ??
      providers[0] ??
      null
    );
  }, [isSmartRoutingView, providers, visibleActiveProviders, selectedId]);

  const isMergedGeminiSelected = selectedProvider?.id === MERGED_GEMINI_PRIMARY_ID;

  // 切换供应商时重置输入框与筛选
  useEffect(() => {
    setModalityFilter('all');
    setSearchQuery('');
    setAddingModel(false);
    setConnFeedback(null);
    setMoreMenuOpen(false);
    if (selectedProvider) {
      setBaseUrlDraft(selectedProvider.baseUrl || '');
      setApiKeyDraft(selectedProvider.apiKeyMasked || '');
    }
  }, [selectedProvider?.id]);

  useEffect(() => {
    if (!geminiApiProvider) return;
    setGeminiApiUrlDraft(geminiApiProvider.baseUrl || 'https://generativelanguage.googleapis.com');
    setGeminiApiKeyDraft(geminiApiProvider.apiKeyMasked || '');
  }, [geminiApiProvider?.baseUrl, geminiApiProvider?.apiKeyMasked]);

  const allCatalogRows = useMemo(() => {
    if (!selectedProvider) return [];
    return buildCatalogRows(
      selectedProvider,
      isMergedGeminiSelected ? geminiApiProvider : null,
      favoriteModels,
      globalEffort,
      smartRouting,
    );
  }, [selectedProvider, isMergedGeminiSelected, geminiApiProvider, favoriteModels, globalEffort, smartRouting]);

  const counts = useMemo(() => {
    let chat = 0;
    let image = 0;
    for (const r of allCatalogRows) {
      if (r.modality === 'image') image += 1;
      else chat += 1;
    }
    return { all: allCatalogRows.length, chat, image };
  }, [allCatalogRows]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allCatalogRows.filter((row) => {
      if (modalityFilter === 'chat' && row.modality !== 'chat') return false;
      if (modalityFilter === 'image' && row.modality !== 'image') return false;
      if (!q) return true;
      return (
        row.label.toLowerCase().includes(q) ||
        row.id.toLowerCase().includes(q) ||
        row.groupName.toLowerCase().includes(q) ||
        (row.badgeText?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [allCatalogRows, modalityFilter, searchQuery]);

  const groupedRows = useMemo(() => {
    const map = new Map<string, { name: string; family: DisplayRow['groupFamily']; rows: DisplayRow[] }>();
    for (const r of filteredRows) {
      const cur = map.get(r.groupName);
      if (cur) cur.rows.push(r);
      else map.set(r.groupName, { name: r.groupName, family: r.groupFamily, rows: [r] });
    }
    return Array.from(map.values());
  }, [filteredRows]);

  // 实时配额解析（Gemini / Claude 百分比）
  const geminiQuotaPct = useMemo(() => {
    const g = effectiveUsage?.groups?.find((x) => x.family === 'gemini');
    const v = g?.weeklyRemainingPct ?? g?.fiveHourRemainingPct;
    return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
  }, [effectiveUsage]);

  const claudeQuotaPct = useMemo(() => {
    const g = effectiveUsage?.groups?.find((x) => x.family === 'claude');
    const v = g?.weeklyRemainingPct ?? g?.fiveHourRemainingPct;
    return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
  }, [effectiveUsage]);

  /* ==================== 动作处理 ==================== */

  const updateSmartRouting = async (patch: Partial<SmartRoutingConfig>, toastMsg: string) => {
    try {
      const updated = await patchConfig({
        smartRouting: { ...smartRouting, ...patch },
      });
      onConfigUpdated(updated);
      onProvidersChanged();
      onPulseSaved();
      onNotify?.(toastMsg);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '更新智能路由失败');
    }
  };

  const handleToggleProviderEnabled = async (prov: PublicProviderProfile, nextEnabled: boolean) => {
    try {
      const res = await upsertProvider({ id: prov.id, enabled: nextEnabled });
      setProviders(res.providers);
      onProvidersChanged();
      onPulseSaved();
      onNotify?.(`${getProviderCardName(prov)} 已${nextEnabled ? '连接并启用' : '断开停用'}`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '更新供应商状态失败');
    }
  };

  const handleSaveConnection = async () => {
    if (!selectedProvider || savingConn) return;
    setSavingConn(true);
    setConnFeedback(null);
    try {
      const res = await upsertProvider({
        id: selectedProvider.id,
        enabled: true,
        baseUrl: baseUrlDraft.trim(),
        ...(selectedProvider.category === 'api_cloud' ? { apiKey: apiKeyDraft.trim() } : {}),
      });
      setProviders(res.providers);
      onProvidersChanged();
      onPulseSaved();
      setConnFeedback({ ok: true, text: '连接配置已保存，可点击「测试连接」验证延迟与模型' });
    } catch (err) {
      setConnFeedback({ ok: false, text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSavingConn(false);
    }
  };

  const handleSaveGeminiApiKey = async () => {
    if (savingGeminiApi) return;
    setSavingGeminiApi(true);
    setConnFeedback(null);
    try {
      const res = await upsertProvider({
        id: MERGED_GEMINI_API_ID,
        enabled: true,
        baseUrl: geminiApiUrlDraft.trim() || 'https://generativelanguage.googleapis.com',
        apiKey: geminiApiKeyDraft.trim(),
      });
      setProviders(res.providers);
      onProvidersChanged();
      onPulseSaved();
      setConnFeedback({ ok: true, text: 'Gemini API Key 扩展已保存，现可使用 Nano Banana Pro 2K/4K 生图与直连 API' });
    } catch (err) {
      setConnFeedback({ ok: false, text: err instanceof Error ? err.message : '保存 Gemini API 失败' });
    } finally {
      setSavingGeminiApi(false);
    }
  };

  const handleTestSelected = async (targetId?: string) => {
    const id = targetId || selectedProvider?.id;
    if (!id || testingConn) return;
    setTestingConn(true);
    setConnFeedback(null);
    try {
      const res = await testProvider(id);
      await refreshAllProviders(true);
      onProvidersChanged();
      setConnFeedback({
        ok: res.ok,
        text: res.ok ? `连接正常 · 延迟 ${res.latencyMs}ms · 同步 ${res.models.length} 个模型` : res.detail || '连接失败',
      });
    } catch (err) {
      setConnFeedback({ ok: false, text: err instanceof Error ? err.message : '测试失败' });
    } finally {
      setTestingConn(false);
    }
  };

  const handleToggleRowEnabled = async (row: DisplayRow, next: boolean) => {
    if (row.isAgyNanoBanana) {
      await updateSmartRouting(
        { agyImageEnabled: next },
        next ? '已开启免 Key Nano Banana 图像生成' : '已关闭免 Key Nano Banana 图像生成',
      );
      return;
    }
    if (row.requiresGeminiApiKey && next) {
      setGeminiApiDrawerOpen(true);
      onNotify?.('使用 Nano Banana Pro (2K/4K) 需先展开下方填写可选 Gemini API Key');
      return;
    }
    try {
      let latestProviders = providers;
      for (const mid of row.rawIds) {
        const res = await patchProviderModel(row.sourceProviderId, {
          action: 'upsert',
          modelId: mid,
          model: {
            id: mid,
            label: row.label,
            modality: row.modality,
            enabled: next,
          },
        });
        latestProviders = res.providers;
      }
      setProviders(latestProviders);
      onProvidersChanged();
      onPulseSaved();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '切换模型状态失败');
    }
  };

  const handleRowEffortChange = async (row: DisplayRow, effort: EffortLevel) => {
    setOpenEffortRowKey(null);
    try {
      let latestProviders = providers;
      for (const mid of row.rawIds) {
        const res = await patchProviderModel(row.sourceProviderId, {
          action: 'upsert',
          modelId: mid,
          model: { id: mid, label: row.label, defaultEffort: effort, enabled: true },
        });
        latestProviders = res.providers;
      }
      setProviders(latestProviders);
      onProvidersChanged();
      onPulseSaved();
      onNotify?.(`${row.label} 默认推理档位已设为「${EFFORT_LABELS[effort]}」`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '修改推理档位失败');
    }
  };

  const handleSetRowAsPrimary = async (row: DisplayRow) => {
    if (row.modality === 'image') {
      if (row.requiresGeminiApiKey) {
        setGeminiApiDrawerOpen(true);
        onNotify?.('请先在上方填写可选 Gemini API Key 后再设为默认图像模型');
        return;
      }
      await updateSmartRouting(
        {
          imageProviderId: row.sourceProviderId,
          imageModel: row.id,
          ...(row.isAgyNanoBanana ? { agyImageEnabled: true } : {}),
        },
        `默认生图通道已切换为「${row.label}」`,
      );
      return;
    }
    try {
      const updated = await patchConfig({
        activeProviderId: row.sourceProviderId,
        model: row.id,
      });
      onConfigUpdated(updated);
      onProvidersChanged();
      onPulseSaved();
      onNotify?.(`主力对话模型已切换为「${row.label}」`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '切换主力模型失败');
    }
  };

  const handleAddCustomModel = async () => {
    if (!selectedProvider || !newModelId.trim() || savingNewModel) return;
    setSavingNewModel(true);
    try {
      const targetProvId =
        isMergedGeminiSelected && newModelModality === 'image' && geminiApiProvider?.hasApiKey
          ? MERGED_GEMINI_API_ID
          : selectedProvider.id;
      const res = await patchProviderModel(targetProvId, {
        action: 'upsert',
        modelId: newModelId.trim(),
        model: {
          id: newModelId.trim(),
          label: newModelLabel.trim() || newModelId.trim(),
          modality: newModelModality,
          defaultEffort: newModelEffort,
          enabled: true,
        },
      });
      setProviders(res.providers);
      setNewModelId('');
      setNewModelLabel('');
      setAddingModel(false);
      onProvidersChanged();
      onPulseSaved();
      onNotify?.(`已添加${newModelModality === 'image' ? '图像' : '对话'}模型「${newModelId.trim()}」`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '添加模型失败');
    } finally {
      setSavingNewModel(false);
    }
  };

  const handleCreateCustomProvider = async () => {
    if (creatingProvider) return;
    setCreatingProvider(true);
    try {
      const meta = presets.find((p) => p.id === newProvPreset);
      const res = await upsertProvider({
        preset: newProvPreset,
        kind: meta?.kind ?? 'openai_compat',
        name: newProvName.trim() || meta?.name || '自定义供应商',
        baseUrl: newProvBaseUrl.trim() || meta?.defaultBaseUrl || undefined,
        apiKey: newProvKey.trim() || undefined,
        enabled: true,
      });
      setProviders(res.providers);
      setSelectedId(res.provider.id);
      setAddingProvider(false);
      setNewProvKey('');
      onProvidersChanged();
      onPulseSaved();
      onNotify?.(`已添加供应商「${res.provider.name}」`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '添加供应商失败');
    } finally {
      setCreatingProvider(false);
    }
  };

  const handleDeleteCustom = async (prov: PublicProviderProfile) => {
    try {
      const res = await deleteProvider(prov.id);
      setProviders(res.providers);
      if (selectedId === prov.id) setSelectedId(MERGED_GEMINI_PRIMARY_ID);
      onProvidersChanged();
      onPulseSaved();
      onNotify?.(`已删除供应商「${prov.name}」`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '删除供应商失败');
    }
  };

  const handleImportFileSelected = async (file: File | null) => {
    if (!file || importingFile) return;
    setImportingFile(true);
    try {
      const text = await file.text();
      const res = await importProvidersFile(text);
      setProviders(res.providers);
      if (res.config) onConfigUpdated(res.config);
      onProvidersChanged();
      onPulseSaved('已从文件导入');
      onNotify?.(`已成功导入 ${res.importedCount} 个供应商配置`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '导入 JSON 文件失败');
    } finally {
      setImportingFile(false);
    }
  };

  const runLocalScan = useCallback(async () => {
    setLocalScanLoading(true);
    try {
      const res = await scanLocalProviders();
      setLocalScanItems(res.items);
      setProvidersDirPath(res.providersDir);
      setLocalScanSelected(new Set(res.items.filter((i) => i.detected).map((i) => i.id)));
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '扫描本机工具失败');
    } finally {
      setLocalScanLoading(false);
    }
  }, [onNotify]);

  const openLocalScanModal = () => {
    setLocalScanOpen(true);
    void runLocalScan();
  };

  const handleConfirmImportLocal = async () => {
    const ids = Array.from(localScanSelected);
    if (!ids.length || importingLocal) return;
    setImportingLocal(true);
    try {
      const res = await importLocalProviders(ids);
      setProviders(res.providers);
      if (res.config) onConfigUpdated(res.config);
      setLocalScanOpen(false);
      onProvidersChanged();
      onPulseSaved('已导入本机通道');
      onNotify?.(`已同步接入 ${res.importedCount} 个本机通道`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '导入本机通道失败');
    } finally {
      setImportingLocal(false);
    }
  };

  /* ==================== 智能路由选项计算 ==================== */

  const chatProviderOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: Array<{ value: string; label: string; sub?: string }> = [];
    for (const p of providers) {
      if (!p.enabled || p.id === MERGED_GEMINI_API_ID) continue;
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      const modelHint = p.id === activeProviderId && config?.model ? config.model : p.defaultModel || '默认模型';
      opts.push({
        value: p.id,
        label: getProviderCardName(p),
        sub: p.available ? `就绪 · ${modelHint}` : '未探测 / 待配置',
      });
    }
    return opts;
  }, [providers, activeProviderId, config?.model]);

  const activeChatProviderObj = useMemo(
    () => providers.find((p) => p.id === activeProviderId) ?? null,
    [providers, activeProviderId],
  );

  const activeChatModelOptions = useMemo(() => {
    const list = (activeChatProviderObj?.models ?? []).filter(
      (m) => m.enabled !== false && inferModality(m) !== 'image',
    );
    const seen = new Set<string>();
    const out: Array<{ value: string; label: string; sub?: string }> = [];
    for (const m of list) {
      const fkey = m.familyId || m.id;
      if (seen.has(fkey)) continue;
      seen.add(fkey);
      out.push({
        value: m.id,
        label: (m.baseLabel || m.label || m.id).replace(/\s*\((?:xhigh|high|medium|low)\)\s*$/i, '').trim(),
        sub: m.id,
      });
    }
    if (!out.length && config?.model) {
      out.push({ value: config.model, label: config.model });
    }
    return out;
  }, [activeChatProviderObj, config?.model]);

  const imageChannelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string; sub?: string }> = [
      {
        value: `${MERGED_GEMINI_PRIMARY_ID}::gemini-nano-banana-2.1`,
        label: 'Google Gemini · Nano Banana 2.1',
        sub: '本机 Antigravity 订阅 · 免 Key 生图（推荐）',
      },
      {
        value: `${MERGED_GEMINI_API_ID}::gemini-nano-banana-2.1`,
        label: 'Google Gemini API · Nano Banana 2.1',
        sub: geminiApiProvider?.hasApiKey ? 'Gemini API Key 已配置 · 1K/2K' : '需填写可选 Gemini API Key',
      },
      {
        value: `${MERGED_GEMINI_API_ID}::gemini-3-pro-image`,
        label: 'Google Gemini API · Nano Banana Pro',
        sub: geminiApiProvider?.hasApiKey ? 'Gemini API Key 已配置 · 2K/4K 精修' : '需填写可选 Gemini API Key',
      },
    ];
    for (const p of providers) {
      if (p.kind === 'openai_compat') {
        opts.push({
          value: `${p.id}::gpt-image-1`,
          label: `${getProviderCardName(p)} · gpt-image-1`,
          sub: p.hasApiKey ? '已配置 API Key' : '需填写 API Key',
        });
      }
    }
    return opts;
  }, [providers, geminiApiProvider?.hasApiKey]);

  const currentImageRouteValue = useMemo(() => {
    const pid = smartRouting.imageProviderId || MERGED_GEMINI_PRIMARY_ID;
    const mid = smartRouting.imageModel || (pid === 'builtin_openai' ? 'gpt-image-1' : 'gemini-nano-banana-2.1');
    return `${pid}::${mid}`;
  }, [smartRouting.imageProviderId, smartRouting.imageModel]);

  const fallbackProviderOptions = useMemo(
    () => [
      { value: '', label: '自动按顺位接力', sub: '依次尝试其余已启用通道' },
      ...providers
        .filter((p) => p.enabled && p.id !== MERGED_GEMINI_API_ID)
        .map((p) => ({
          value: p.id,
          label: getProviderCardName(p),
          sub: p.available ? '已就绪' : '待连接',
        })),
    ],
    [providers],
  );

  const imageFallbackOptions = useMemo(
    () => [
      { value: '', label: '自动降级', sub: '首选不可用时自动切其余可用图像通道' },
      { value: MERGED_GEMINI_API_ID, label: 'Google Gemini API', sub: geminiApiProvider?.hasApiKey ? '已配 Key' : '未配 Key' },
      ...providers
        .filter((p) => p.kind === 'openai_compat')
        .map((p) => ({
          value: p.id,
          label: getProviderCardName(p),
          sub: p.hasApiKey ? '已配 Key' : '未配 Key',
        })),
    ],
    [providers, geminiApiProvider?.hasApiKey],
  );

  const codeProviderOptions = useMemo(
    () => [
      { value: '', label: '跟随主力对话通道' },
      ...providers
        .filter((p) => p.enabled && p.id !== MERGED_GEMINI_API_ID)
        .map((p) => ({
          value: p.id,
          label: getProviderCardName(p),
          sub: p.defaultModel || undefined,
        })),
    ],
    [providers],
  );

  /* ==================== 渲染 ==================== */

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col gap-3 md:flex-row lg:gap-4">
      {/* 隐藏的 JSON 导入选择器 */}
      <input
        ref={importFileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          void handleImportFileSelected(f);
          e.target.value = '';
        }}
      />

      {/* ==================== 左侧供应商清单列（参考 Cindy） ==================== */}
      <aside className="flex max-h-[250px] w-full shrink-0 flex-col rounded-2xl bg-[var(--surface-card)]/85 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_8px_24px_-10px_rgba(15,23,42,0.07)] md:h-full md:max-h-none md:w-[244px] lg:w-[258px]">
        <div className="shrink-0 px-4 pb-3 pt-4">
          <h2 className="text-[16px] font-[650] tracking-[-0.01em] text-[var(--text-primary)]">
            模型供应商
          </h2>
          <p className="mt-0.5 text-[11.5px] leading-snug text-[var(--text-tertiary)]">
            统一管理订阅与 API，对话与生图自动分流
          </p>
        </div>

        {/* 顶置「智能路由」入口 */}
        <div className="shrink-0 px-3 pb-2.5">
          <button
            type="button"
            data-testid="provider-item-smart-routing"
            onClick={() => setSelectedId(SMART_ROUTING_VIEW_ID)}
            className={`flex w-full cursor-pointer items-center justify-between rounded-xl px-3 py-2.5 text-left transition-all duration-150 ${
              isSmartRoutingView
                ? 'bg-[var(--surface-card)] shadow-[inset_0_0_0_1.5px_var(--accent-blue),0_4px_14px_-6px_rgba(0,122,255,0.22)]'
                : 'bg-[var(--bg-subtle)]/75 hover:bg-[var(--bg-hover)]'
            }`}
          >
            <span className="inline-flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
              <GitBranch className="h-4 w-4 text-[var(--accent-blue)]" />
              <span>智能路由</span>
            </span>
            <span className="rounded-full bg-[var(--accent-blue-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent-blue)]">
              对话 + 图像
            </span>
          </button>
        </div>

        {/* 供应商列表滚动主体 */}
        <div className="porcelain-scroll min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pb-2">
          {visibleActiveProviders.map((prov) => {
            const isSelected = !isSmartRoutingView && selectedProvider?.id === prov.id;
            const isMergedGemini = prov.id === MERGED_GEMINI_PRIMARY_ID;
            const dotReady =
              prov.enabled &&
              (prov.available ||
                prov.connectionState === 'reachable' ||
                (isMergedGemini && Boolean(geminiApiProvider?.hasApiKey)));
            const chatCount = new Set(
              prov.models.filter((m) => inferModality(m) !== 'image').map((m) => m.familyId || m.id),
            ).size;
            const imgCount = isMergedGemini ? 3 : prov.kind === 'openai_compat' ? 1 : 0;
            const subText = !prov.enabled
              ? '已停用'
              : isMergedGemini
                ? chatCount > 0
                  ? `${chatCount} 对话 · ${imgCount} 图像`
                  : loadingProviders
                    ? `同步中 · ${imgCount} 图像`
                    : `已就绪 · ${imgCount} 图像`
                : prov.category === 'acp_local'
                  ? prov.available
                    ? `${chatCount} 个模型${prov.id === activeProviderId ? ' · 主力' : ''}`
                    : '未检测到 CLI'
                  : prov.hasApiKey
                    ? `${chatCount} 个模型${imgCount ? ` · ${imgCount} 图像` : ''}`
                    : prov.kind === 'openai_compat'
                      ? '支持对话与生图'
                      : '未填写 Key';
            const badgeText = isMergedGemini
              ? geminiApiProvider?.hasApiKey
                ? '订阅+Key'
                : '订阅'
              : prov.category === 'acp_local'
                ? '订阅'
                : prov.category === 'local_llm'
                  ? '本机'
                  : '密钥';

            return (
              <button
                key={prov.id}
                type="button"
                data-testid={`provider-item-${prov.id}`}
                onClick={() => setSelectedId(prov.id)}
                className={`group flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-all duration-150 ${
                  isSelected
                    ? 'bg-[var(--surface-card)] shadow-[0_1px_2px_rgba(15,23,42,0.05),0_6px_16px_-6px_rgba(15,23,42,0.12),inset_0_0_0_1px_var(--hairline-strong)]'
                    : 'hover:bg-[var(--bg-hover)]'
                }`}
              >
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-subtle)] text-[var(--text-primary)]">
                  <ProviderGlyph providerId={prov.id} kind={prov.kind} size={17} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                      {getProviderCardName(prov)}
                    </span>
                    <span
                      className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                        badgeText.includes('订阅')
                          ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                          : 'bg-[var(--bg-subtle)] text-[var(--text-tertiary)]'
                      }`}
                    >
                      {badgeText}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-secondary)]">
                    <span className="tabular-nums truncate">{subText}</span>
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        dotReady
                          ? 'bg-[#34C759] shadow-[0_0_0_2.5px_rgba(52,199,89,0.18)]'
                          : 'bg-[#C7C7CC]'
                      }`}
                    />
                  </div>
                </div>
              </button>
            );
          })}

          {/* 折叠「已停用 N」抽屉（单行极简，仿 Cindy） */}
          {collapsedDisabledProviders.length > 0 && (
            <div className="pt-1.5">
              <button
                type="button"
                data-testid="providers-disabled-toggle"
                onClick={() => setDisabledFoldOpen((v) => !v)}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-tertiary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
              >
                {disabledFoldOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>已停用 {collapsedDisabledProviders.length}</span>
              </button>

              {disabledFoldOpen && (
                <div className="mt-1 space-y-1 pl-1">
                  {collapsedDisabledProviders.map((prov) => {
                    const isSelected = !isSmartRoutingView && selectedProvider?.id === prov.id;
                    return (
                      <button
                        key={prov.id}
                        type="button"
                        data-testid={`provider-item-${prov.id}`}
                        onClick={() => setSelectedId(prov.id)}
                        className={`flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                          isSelected
                            ? 'bg-[var(--accent-blue-soft)] font-semibold text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <ProviderGlyph providerId={prov.id} kind={prov.kind} size={15} />
                        <span className="min-w-0 flex-1 truncate">{getProviderCardName(prov)}</span>
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#C7C7CC]" />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部三入口：+ 添加供应商 / 从文件导入 / 从本机应用导入 */}
        <div className="shrink-0 space-y-1.5 border-t border-[var(--rail-color)] p-3">
          <button
            type="button"
            data-testid="providers-add-btn"
            onClick={() => setAddingProvider(true)}
            className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[var(--bg-subtle)] text-[12px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>添加供应商</span>
          </button>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              data-testid="providers-import-file-btn"
              disabled={importingFile}
              onClick={() => importFileInputRef.current?.click()}
              className="flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[var(--bg-subtle)] text-[11.5px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <FileUp className="h-3.5 w-3.5" />
              <span>{importingFile ? '导入中…' : '从文件导入'}</span>
            </button>
            <button
              type="button"
              data-testid="providers-import-local-btn"
              onClick={openLocalScanModal}
              className="flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[var(--accent-blue-soft)] text-[11.5px] font-semibold text-[var(--accent-blue)] shadow-[inset_0_0_0_1px_rgba(0,122,255,0.2)] transition-colors hover:brightness-95"
            >
              <Laptop className="h-3.5 w-3.5" />
              <span>从本机导入</span>
            </button>
          </div>
        </div>
      </aside>

      {/* ==================== 右侧主画廊舞台 ==================== */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-3.5 overflow-hidden">
        {isSmartRoutingView ? (
          /* ---------- 视图 A：智能路由总览（图 2） ---------- */
          <div className="porcelain-scroll flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto pr-0.5">
            <div className="flex flex-wrap items-baseline justify-between gap-2 px-1">
              <div>
                <h3 className="text-[17px] font-[650] tracking-[-0.01em] text-[var(--text-primary)]">
                  智能路由
                </h3>
                <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                  把日常对话、图像生成与重型代码按场景分给最顺手的通道，遇限流无感接力
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-blue-soft)] px-3 py-1 text-[12px] font-semibold text-[var(--accent-blue)]">
                <Check className="h-3.5 w-3.5" />
                <span className="tabular-nums">{readyCount} 个主力通道就绪</span>
              </span>
            </div>

            {/* 路由卡 1：主力对话与画布自生长 */}
            <div className="rounded-2xl bg-[var(--surface-card)] p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_10px_26px_-10px_rgba(15,23,42,0.07)] sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-[220px] flex-1 items-start gap-3.5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-subtle)]">
                    <ProviderGlyph providerId={activeProviderId} kind={activeChatProviderObj?.kind || 'acp_antigravity'} size={18} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[14.5px] font-[650] text-[var(--text-primary)]">主力对话与画布自生长</div>
                    <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                      承接「我的 Bot」日常问答、白板组件生长与视觉编排；遇 429 限流自动切备用通道
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <AppleSelectMenu
                    testId="route-chat-primary"
                    accent
                    value={activeProviderId}
                    options={chatProviderOptions}
                    placeholder="选择主力通道"
                    onChange={async (pid) => {
                      const target = providers.find((p) => p.id === pid);
                      const firstChat = target?.models.find((m) => m.enabled !== false && inferModality(m) !== 'image');
                      try {
                        const updated = await patchConfig({
                          activeProviderId: pid,
                          ...(firstChat?.id ? { model: firstChat.id } : target?.defaultModel ? { model: target.defaultModel } : {}),
                        });
                        onConfigUpdated(updated);
                        onProvidersChanged();
                        onPulseSaved();
                        onNotify?.(`主力对话通道已切换为「${target ? getProviderCardName(target) : pid}」`);
                      } catch (err) {
                        onNotify?.(err instanceof Error ? err.message : '切换主力通道失败');
                      }
                    }}
                  />
                  <span className="text-[11.5px] text-[var(--text-tertiary)]">→ 备用</span>
                  <AppleSelectMenu
                    testId="route-chat-fallback"
                    value={smartRouting.chatFallbackProviderId || ''}
                    options={fallbackProviderOptions}
                    placeholder="自动顺位接力"
                    onChange={(pid) =>
                      void updateSmartRouting(
                        { chatFallbackProviderId: pid || '' },
                        pid ? '已更新对话限流备用通道' : '已设为自动顺位接力',
                      )
                    }
                  />
                </div>
              </div>

              {/* 默认对话模型与思考力度快选行 */}
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--rail-color)] pt-3.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">默认模型</span>
                  <AppleSelectMenu
                    testId="route-chat-model"
                    value={config?.model || activeChatModelOptions[0]?.value || ''}
                    options={activeChatModelOptions}
                    placeholder="跟随通道默认"
                    onChange={async (mid) => {
                      try {
                        const updated = await patchConfig({ activeProviderId, model: mid });
                        onConfigUpdated(updated);
                        onProvidersChanged();
                        onPulseSaved();
                        onNotify?.(`默认对话模型已设为 ${mid}`);
                      } catch (err) {
                        onNotify?.(err instanceof Error ? err.message : '切换默认模型失败');
                      }
                    }}
                  />
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">默认推理深度</span>
                  <div className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-0.5">
                    {EFFORT_OPTIONS.map((opt) => {
                      const active = globalEffort === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={async () => {
                            try {
                              const updated = await patchConfig({ effort: opt.id });
                              onConfigUpdated(updated);
                              onPulseSaved();
                            } catch (err) {
                              onNotify?.(err instanceof Error ? err.message : '更新推理深度失败');
                            }
                          }}
                          className={`h-7 cursor-pointer rounded-lg px-2.5 text-[12px] font-medium transition-all ${
                            active
                              ? 'bg-[var(--surface-card)] font-semibold text-[var(--text-primary)] shadow-xs'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            {/* 路由卡 2：图像与头像生成 */}
            <div className="rounded-2xl bg-[var(--surface-card)] p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_10px_26px_-10px_rgba(15,23,42,0.07)] sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-[220px] flex-1 items-start gap-3.5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]">
                    <ImageIcon className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[14.5px] font-[650] text-[var(--text-primary)]">图像与头像生成</div>
                    <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                      承接 Bot 形象「AI 生成」与画布配图，优先走免 Key Nano Banana 通道，支持自动降级
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <AppleSelectMenu
                    testId="route-image-primary"
                    accent
                    value={currentImageRouteValue}
                    options={imageChannelOptions}
                    placeholder="选择生图模型"
                    onChange={(val) => {
                      const [pid, mid] = val.split('::');
                      if (!pid) return;
                      void updateSmartRouting(
                        {
                          imageProviderId: pid,
                          imageModel: mid || '',
                          ...(pid === MERGED_GEMINI_PRIMARY_ID ? { agyImageEnabled: true } : {}),
                        },
                        `图像生成通道已更新为 ${mid || pid}`,
                      );
                    }}
                  />
                  <span className="text-[11.5px] text-[var(--text-tertiary)]">→ 备用</span>
                  <AppleSelectMenu
                    testId="route-image-fallback"
                    value={smartRouting.imageFallbackProviderId || ''}
                    options={imageFallbackOptions}
                    placeholder="自动降级"
                    onChange={(pid) =>
                      void updateSmartRouting(
                        { imageFallbackProviderId: pid || '' },
                        pid ? '已设置图像生成备用通道' : '已设为自动降级',
                      )
                    }
                  />
                </div>
              </div>
            </div>

            {/* 路由卡 3：重型工程代码与只读复核 */}
            <div className="rounded-2xl bg-[var(--surface-card)] p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_10px_26px_-10px_rgba(15,23,42,0.07)] sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-[220px] flex-1 items-start gap-3.5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-[var(--text-primary)]">
                    <ProviderGlyph providerId={smartRouting.codeProviderId || 'builtin_codex'} kind="acp_codex" size={18} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[14.5px] font-[650] text-[var(--text-primary)]">重型工程代码与只读复核</div>
                    <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                      承接终端项目舱攻坚、深度重构与只读审计时的首选通道
                    </p>
                  </div>
                </div>
                <AppleSelectMenu
                  testId="route-code-primary"
                  value={smartRouting.codeProviderId || ''}
                  options={codeProviderOptions}
                  placeholder="跟随主力对话通道"
                  onChange={(pid) =>
                    void updateSmartRouting(
                      { codeProviderId: pid || '' },
                      pid ? '已更新重型代码首选通道' : '重型代码已设为跟随主力通道',
                    )
                  }
                />
              </div>
            </div>

            {/* 轻量驱动扩展目录条（零插件商店包袱） */}
            <div className="mt-auto flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--surface-card)]/75 px-4 py-3 text-[12px] text-[var(--text-secondary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)]">
              <div className="flex min-w-0 items-center gap-2">
                <FolderOpen className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
                <span className="truncate">
                  轻量扩展协议已预留：外部供应商 JSON 驱动放入{' '}
                  <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11.5px] text-[var(--text-primary)]">
                    grow/providers/
                  </code>{' '}
                  即可在「从本机导入」自动发现
                </span>
              </div>
              <button
                type="button"
                onClick={openLocalScanModal}
                className="shrink-0 cursor-pointer font-semibold text-[var(--accent-blue)] hover:underline"
              >
                立即扫描 →
              </button>
            </div>
          </div>
        ) : selectedProvider ? (
          /* ---------- 视图 B：供应商详情卡 + 对话/图像分栏目录（图 1） ---------- */
          <>
            {/* 顶部供应商身份卡 */}
            <div className="shrink-0 space-y-3 rounded-2xl bg-[var(--surface-card)] p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_10px_28px_-10px_rgba(15,23,42,0.07)] sm:px-5 sm:py-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-[var(--text-primary)]">
                    <ProviderGlyph providerId={selectedProvider.id} kind={selectedProvider.kind} size={20} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[16.5px] font-[650] tracking-[-0.01em] text-[var(--text-primary)]">
                        {getProviderCardName(selectedProvider)}
                      </h3>
                      {isMergedGeminiSelected ? (
                        <>
                          <span className="rounded-lg bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                            Antigravity 订阅
                          </span>
                          <span className="rounded-lg bg-[rgba(52,199,89,0.12)] px-2 py-0.5 text-[11px] font-medium text-[#248A3D] dark:text-[#4CD964]">
                            {geminiApiProvider?.hasApiKey ? '免 Key 订阅 + API Key 已就绪' : '免 Key 订阅 + 可选 API Key'}
                          </span>
                        </>
                      ) : (
                        <span className="rounded-lg bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                          {selectedProvider.category === 'acp_local'
                            ? '本机免 Key CLI'
                            : selectedProvider.category === 'local_llm'
                              ? '本机离线服务'
                              : 'HTTP API 密钥'}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-[12px] text-[var(--text-secondary)]">
                      {isMergedGeminiSelected
                        ? '复用本机 Antigravity 订阅额度，同时提供 Gemini 4 对话推理与 Nano Banana 图像生成'
                        : selectedProvider.notes || selectedProvider.statusDetail || '可在下方按需启用或停用单个模型'}
                    </p>
                  </div>
                </div>

                {/* 右上状态 + 断开/启用 + ⋯ */}
                <div className="flex shrink-0 items-center gap-2">
                  {selectedProvider.enabled && (selectedProvider.available || selectedProvider.connectionState === 'reachable') && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[rgba(52,199,89,0.12)] px-2.5 py-1 text-[12px] font-semibold text-[#248A3D] dark:text-[#4CD964]">
                      <Check className="h-3.5 w-3.5" />
                      <span>已连接</span>
                    </span>
                  )}

                  {selectedProvider.id !== activeProviderId && selectedProvider.enabled && (
                    <button
                      type="button"
                      onClick={async () => {
                        const firstChat = selectedProvider.models.find(
                          (m) => m.enabled !== false && inferModality(m) !== 'image',
                        );
                        try {
                          const updated = await patchConfig({
                            activeProviderId: selectedProvider.id,
                            ...(firstChat?.id ? { model: firstChat.id } : {}),
                          });
                          onConfigUpdated(updated);
                          onProvidersChanged();
                          onPulseSaved();
                          onNotify?.(`已将「${getProviderCardName(selectedProvider)}」设为主力对话通道`);
                        } catch (err) {
                          onNotify?.(err instanceof Error ? err.message : '设为主力失败');
                        }
                      }}
                      className="h-8 cursor-pointer rounded-full bg-[var(--accent-blue-soft)] px-3 text-[12px] font-semibold text-[var(--accent-blue)] transition-colors hover:brightness-95"
                    >
                      设为主力
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleToggleProviderEnabled(selectedProvider, !selectedProvider.enabled)}
                    className="h-8 cursor-pointer rounded-full bg-[var(--bg-subtle)] px-3 text-[12px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {selectedProvider.enabled ? '断开' : '启用'}
                  </button>

                  <div className="relative" data-more-menu="true">
                    <button
                      type="button"
                      aria-label="更多操作"
                      onClick={() => setMoreMenuOpen((v) => !v)}
                      className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <MoreHorizontal className="h-4 w-4" />
                    </button>
                    {moreMenuOpen && (
                      <div className="absolute right-0 top-[calc(100%+6px)] z-[40] w-[196px] rounded-2xl bg-[var(--surface-card)] p-1.5 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22),0_0_0_1px_var(--hairline-strong)]">
                        {isMergedGeminiSelected && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreMenuOpen(false);
                              setGeminiApiDrawerOpen((v) => !v);
                            }}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                          >
                            <KeyRound className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                            <span>{geminiApiDrawerOpen ? '收起可选 API Key' : '配置可选 Gemini API Key'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            void handleTestSelected();
                          }}
                          className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                        >
                          <Zap className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                          <span>测试并同步模型目录</span>
                        </button>
                        {!selectedProvider.builtin && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreMenuOpen(false);
                              void handleDeleteCustom(selectedProvider);
                            }}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] text-[var(--status-danger)] hover:bg-[var(--bg-hover)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span>删除此供应商</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* 合并后的 Google Gemini 专属双格状态条（图 1 核心） */}
              {isMergedGeminiSelected ? (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                    <div className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-subtle)]/80 px-3.5 py-3">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                          本机订阅账号 · 实时余量
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11.5px] text-[var(--text-secondary)]">
                          <span className="inline-flex items-center gap-1.5">
                            <span>Gemini</span>
                            <span className="inline-block h-1.5 w-14 overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
                              <span
                                className="block h-full rounded-full bg-[#34C759]"
                                style={{ width: `${geminiQuotaPct ?? 100}%` }}
                              />
                            </span>
                            <strong className="tabular-nums text-[var(--text-primary)]">
                              {geminiQuotaPct !== null ? `${geminiQuotaPct}%` : '就绪'}
                            </strong>
                          </span>
                          {claudeQuotaPct !== null && (
                            <span className="inline-flex items-center gap-1.5">
                              <span>Claude</span>
                              <span className="inline-block h-1.5 w-14 overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
                                <span
                                  className="block h-full rounded-full bg-[#007AFF]"
                                  style={{ width: `${claudeQuotaPct}%` }}
                                />
                              </span>
                              <strong className="tabular-nums text-[var(--text-primary)]">{claudeQuotaPct}%</strong>
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={loadingProviders}
                        onClick={() => void refreshAllProviders(true)}
                        className="shrink-0 cursor-pointer rounded-full bg-[var(--surface-card)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.06),inset_0_0_0_1px_var(--hairline-strong)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      >
                        {loadingProviders ? '刷新中…' : '刷新额度'}
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-subtle)]/80 px-3.5 py-3">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                          免 Key 承接图像生成（Nano Banana）
                        </div>
                        <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                          开启后，Bot 头像与画布生图默认调用本通道，无需单独配 Key
                        </p>
                      </div>
                      <AppleToggle
                        checked={smartRouting.agyImageEnabled !== false}
                        ariaLabel="免 Key 承接图像生成"
                        onChange={(next) =>
                          void updateSmartRouting(
                            { agyImageEnabled: next },
                            next ? '已开启免 Key Gemini 图像生成' : '已关闭免 Key Gemini 图像生成',
                          )
                        }
                      />
                    </div>
                  </div>

                  {/* 可选 Gemini API Key 折叠条（用于 Nano Banana Pro 2K/4K 或官方 REST 直连） */}
                  {geminiApiDrawerOpen && (
                    <div className="rounded-xl bg-[var(--bg-subtle)]/75 p-3 shadow-[inset_0_0_0_1px_var(--hairline-strong)]">
                      <div className="mb-2 flex items-center justify-between">
                        <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                          可选 Gemini API Key 扩展（用于 Nano Banana Pro 2K/4K 及官方直连）
                        </span>
                        <button
                          type="button"
                          onClick={() => setGeminiApiDrawerOpen(false)}
                          className="cursor-pointer text-[11.5px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                        >
                          收起
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={geminiApiUrlDraft}
                          onChange={(e) => setGeminiApiUrlDraft(e.target.value)}
                          placeholder="https://generativelanguage.googleapis.com"
                          className="selectable h-9 min-w-[200px] flex-1 rounded-xl bg-[var(--surface-card)] px-3 text-[12.5px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
                        />
                        <input
                          type="password"
                          value={geminiApiKeyDraft}
                          onChange={(e) => setGeminiApiKeyDraft(e.target.value)}
                          placeholder={geminiApiProvider?.hasApiKey ? geminiApiProvider.apiKeyMasked : '粘贴 Gemini API Key (AIza...)'}
                          className="selectable h-9 min-w-[190px] flex-1 rounded-xl bg-[var(--surface-card)] px-3 text-[12.5px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={savingGeminiApi}
                          onClick={() => void handleSaveGeminiApiKey()}
                          className="h-9 cursor-pointer rounded-xl bg-[#007AFF] px-3.5 text-[12px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                        >
                          {savingGeminiApi ? '保存中…' : '保存密钥'}
                        </button>
                        <button
                          type="button"
                          disabled={testingConn}
                          onClick={() => void handleTestSelected(MERGED_GEMINI_API_ID)}
                          className="h-9 cursor-pointer rounded-xl bg-[var(--surface-card)] px-3 text-[12px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        >
                          测试 API
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : selectedProvider.category !== 'acp_local' ? (
                /* 普通 API / 本地服务紧凑连接条 */
                <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--bg-subtle)]/75 p-2.5">
                  <input
                    type="text"
                    value={baseUrlDraft}
                    onChange={(e) => setBaseUrlDraft(e.target.value)}
                    placeholder={
                      selectedProvider.category === 'local_llm'
                        ? 'http://127.0.0.1:11434/v1'
                        : '接口地址 Base URL'
                    }
                    className="selectable h-9 min-w-[200px] flex-1 rounded-xl bg-[var(--surface-card)] px-3 text-[12.5px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
                  />
                  {selectedProvider.category === 'api_cloud' ? (
                    <input
                      type="password"
                      value={apiKeyDraft}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                      placeholder={selectedProvider.hasApiKey ? selectedProvider.apiKeyMasked : '访问密钥 API Key'}
                      className="selectable h-9 min-w-[180px] flex-1 rounded-xl bg-[var(--surface-card)] px-3 text-[12.5px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
                    />
                  ) : (
                    <span className="inline-flex h-9 items-center rounded-xl bg-[var(--surface-card)] px-3 text-[12px] text-[var(--text-secondary)]">
                      本机直连 · 免密钥
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={savingConn}
                    onClick={() => void handleSaveConnection()}
                    className="h-9 cursor-pointer rounded-xl bg-[var(--surface-card)] px-3.5 text-[12px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    {savingConn ? '保存中…' : '保存'}
                  </button>
                  <button
                    type="button"
                    disabled={testingConn}
                    onClick={() => void handleTestSelected()}
                    className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl bg-[#007AFF] px-3.5 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    <Zap className="h-3.5 w-3.5" />
                    <span>{testingConn ? '测试中…' : '测试连接'}</span>
                  </button>
                </div>
              ) : null}

              {connFeedback && (
                <p
                  className={`text-[12px] ${
                    connFeedback.ok ? 'text-[var(--status-ok)]' : 'text-[var(--status-danger)]'
                  }`}
                >
                  {connFeedback.text}
                </p>
              )}
            </div>

            {/* 下半部分：模型目录卡（全部 | 对话 | 图像 分栏） */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-[var(--surface-card)] shadow-[0_1px_2px_rgba(15,23,42,0.04),0_10px_28px_-10px_rgba(15,23,42,0.07)]">
              <div className="shrink-0 space-y-2.5 border-b border-[var(--rail-color)] px-5 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-baseline gap-2">
                    <span className="text-[14.5px] font-[650] text-[var(--text-primary)]">模型目录</span>
                    <span className="tabular-nums text-[12px] text-[var(--text-tertiary)]">
                      显示 {filteredRows.length} 个 · 开关决定是否出现在画布与 Bot 选择器中
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={loadingProviders || testingConn}
                      onClick={() => void handleTestSelected()}
                      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--bg-subtle)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${loadingProviders || testingConn ? 'animate-spin' : ''}`} />
                      <span>同步</span>
                    </button>
                    {isMergedGeminiSelected && (
                      <button
                        type="button"
                        onClick={() => setGeminiApiDrawerOpen((v) => !v)}
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <KeyRound className="h-3 w-3" />
                        <span>{geminiApiProvider?.hasApiKey ? '管理 API Key' : '可选 API Key'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="providers-add-model-btn"
                      onClick={() => setAddingModel((v) => !v)}
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>添加模型</span>
                    </button>
                  </div>
                </div>

                {/* 全部 | 对话 | 图像 分段胶囊 + 搜索框 */}
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div
                    role="tablist"
                    aria-label="模型能力筛选"
                    className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-0.5"
                  >
                    {(
                      [
                        { id: 'all', label: '全部', count: counts.all },
                        { id: 'chat', label: '对话', count: counts.chat },
                        { id: 'image', label: '图像', count: counts.image },
                      ] as const
                    ).map((tab) => {
                      const active = modalityFilter === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          data-testid={`modality-tab-${tab.id}`}
                          onClick={() => setModalityFilter(tab.id)}
                          className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-[12px] transition-all ${
                            active
                              ? 'bg-[var(--surface-card)] font-semibold text-[var(--text-primary)] shadow-xs'
                              : 'font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <span>{tab.label}</span>
                          <span
                            className={`tabular-nums text-[11px] ${
                              active ? 'text-[var(--accent-blue)]' : 'text-[var(--text-tertiary)]'
                            }`}
                          >
                            {tab.count}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="relative min-w-[180px] max-w-[260px] flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-tertiary)]" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜索模型名称或能力…"
                      className="selectable h-8 w-full rounded-xl bg-[var(--bg-subtle)] pl-8 pr-7 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        aria-label="清空搜索"
                        onClick={() => setSearchQuery('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* 内联新增模型表单 */}
                {addingModel && (
                  <div className="rounded-xl bg-[var(--bg-subtle)]/80 p-3 shadow-[inset_0_0_0_1px_var(--hairline-strong)]">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <input
                        type="text"
                        value={newModelId}
                        onChange={(e) => setNewModelId(e.target.value)}
                        placeholder="模型 ID（如 gemini-3-pro-image）"
                        className="selectable h-8 rounded-lg bg-[var(--surface-card)] px-2.5 text-[12px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:outline-none"
                      />
                      <input
                        type="text"
                        value={newModelLabel}
                        onChange={(e) => setNewModelLabel(e.target.value)}
                        placeholder="展示名（可选）"
                        className="selectable h-8 rounded-lg bg-[var(--surface-card)] px-2.5 text-[12px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:outline-none"
                      />
                      <div className="flex items-center gap-1.5">
                        <div className="inline-flex rounded-lg bg-[var(--surface-card)] p-0.5 shadow-[inset_0_0_0_1px_var(--hairline-strong)]">
                          <button
                            type="button"
                            onClick={() => setNewModelModality('chat')}
                            className={`h-7 cursor-pointer rounded-md px-2.5 text-[11.5px] font-medium ${
                              newModelModality === 'chat'
                                ? 'bg-[#007AFF] text-white'
                                : 'text-[var(--text-secondary)]'
                            }`}
                          >
                            对话
                          </button>
                          <button
                            type="button"
                            onClick={() => setNewModelModality('image')}
                            className={`h-7 cursor-pointer rounded-md px-2.5 text-[11.5px] font-medium ${
                              newModelModality === 'image'
                                ? 'bg-[#007AFF] text-white'
                                : 'text-[var(--text-secondary)]'
                            }`}
                          >
                            图像
                          </button>
                        </div>
                        <button
                          type="button"
                          disabled={!newModelId.trim() || savingNewModel}
                          onClick={() => void handleAddCustomModel()}
                          className="ml-auto h-8 cursor-pointer rounded-lg bg-[#007AFF] px-3 text-[12px] font-semibold text-white disabled:opacity-45"
                        >
                          {savingNewModel ? '保存…' : '保存'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* 模型表格滚动体 */}
              <div className="porcelain-scroll min-h-0 flex-1 overflow-y-auto px-4 py-2">
                {groupedRows.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-14 text-center">
                    <p className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      {searchQuery
                        ? '没有匹配的模型'
                        : modalityFilter === 'image'
                          ? '该供应商暂未配置图像模型'
                          : '尚未发现可用模型'}
                    </p>
                    <p className="mt-1 max-w-[340px] text-[12px] text-[var(--text-tertiary)]">
                      {modalityFilter === 'image'
                        ? '点击右上角「+ 添加模型」并选「图像」即可挂载自定义图像模型，或在「Google Gemini」卡片免 Key 生图。'
                        : '点击「同步」自动拉取通道模型列表，或手动点击「+ 添加模型」。'}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2 pb-2">
                    <div className="grid grid-cols-[minmax(0,1fr)_110px_84px_46px] items-center border-b border-[var(--rail-color)] px-2.5 pb-1.5 text-[11px] font-medium text-[var(--text-tertiary)]">
                      <span>模型</span>
                      <span className="text-right pr-2">上下文 / 规格</span>
                      <span className="text-center">推理 / 画质</span>
                      <span className="text-right">启用</span>
                    </div>

                    {groupedRows.map((group) => (
                      <div key={group.name}>
                        <div className="flex items-center gap-2 px-2.5 pb-1 pt-2 text-[11px] font-[650] tracking-[0.02em] text-[var(--text-tertiary)]">
                          <span>{group.name}</span>
                          {group.family === 'image' && isMergedGeminiSelected && (
                            <span className="rounded-full bg-[var(--accent-blue-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent-blue)]">
                              Gemini 生图已打通
                            </span>
                          )}
                        </div>

                        <div className="space-y-0.5">
                          {group.rows.map((row) => {
                            const isPrimaryChat =
                              row.modality === 'chat' &&
                              row.sourceProviderId === activeProviderId &&
                              (config?.model === row.id || row.rawIds.includes(config?.model || ''));
                            const isFeatured = row.isDefaultImage || isPrimaryChat;
                            return (
                              <div
                                key={row.familyKey}
                                className={`group grid grid-cols-[minmax(0,1fr)_110px_84px_46px] items-center rounded-xl px-2.5 py-2 transition-colors ${
                                  isFeatured
                                    ? 'bg-[var(--accent-blue-soft)]/55'
                                    : 'hover:bg-[var(--bg-hover)]'
                                }`}
                              >
                                <div className="flex min-w-0 items-center gap-2.5 pr-2">
                                  <div
                                    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${
                                      row.modality === 'image'
                                        ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                                        : 'bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                                    }`}
                                  >
                                    {row.modality === 'image' ? (
                                      <ImageIcon className="h-3.5 w-3.5" />
                                    ) : row.groupFamily === 'claude' ? (
                                      <ProviderGlyph providerId="builtin_anthropic" kind="anthropic_api" size={14} />
                                    ) : (
                                      <ProviderGlyph
                                        providerId={row.sourceProviderId}
                                        kind={selectedProvider.kind}
                                        size={14}
                                      />
                                    )}
                                  </div>
                                  <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                                    {row.label}
                                  </span>
                                  {isPrimaryChat && (
                                    <span className="shrink-0 rounded-md bg-[var(--accent-blue-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-blue)]">
                                      主力对话
                                    </span>
                                  )}
                                  {row.isDefaultImage && (
                                    <span className="shrink-0 rounded-md bg-[var(--accent-blue-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-blue)]">
                                      默认生图
                                    </span>
                                  )}
                                  {row.badgeText && (
                                    <span
                                      className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                                        row.badgeTone === 'green'
                                          ? 'bg-[rgba(52,199,89,0.12)] text-[#248A3D] dark:text-[#4CD964]'
                                          : row.badgeTone === 'blue'
                                            ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                                            : 'bg-[var(--bg-subtle)] text-[var(--text-tertiary)]'
                                      }`}
                                    >
                                      {row.badgeText}
                                    </span>
                                  )}
                                  {!isFeatured && row.enabled && (
                                    <button
                                      type="button"
                                      onClick={() => void handleSetRowAsPrimary(row)}
                                      className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-blue)] opacity-0 transition-opacity hover:bg-[var(--accent-blue-soft)] group-hover:opacity-100 focus-visible:opacity-100"
                                    >
                                      {row.modality === 'image' ? '设为默认生图' : '设为主力'}
                                    </button>
                                  )}
                                </div>

                                <div className="tabular-nums truncate pr-2 text-right text-[12px] text-[var(--text-secondary)]">
                                  {row.specText || formatContextWindow(row.contextWindow)}
                                </div>

                                <div className="relative flex justify-center" data-effort-menu="true">
                                  {row.modality === 'image' ? (
                                    <span className="text-[11.5px] text-[var(--text-secondary)]">
                                      {row.qualityLabel || '默认'}
                                    </span>
                                  ) : (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setOpenEffortRowKey((cur) => (cur === row.familyKey ? null : row.familyKey))
                                        }
                                        className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg px-2 py-0.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                                      >
                                        <span>{EFFORT_LABELS[row.defaultEffort]}</span>
                                        <ChevronDown className="h-3 w-3 opacity-60" />
                                      </button>
                                      {openEffortRowKey === row.familyKey && (
                                        <div className="absolute right-0 top-[calc(100%+4px)] z-[35] w-24 rounded-xl bg-[var(--surface-card)] p-1 shadow-[0_10px_28px_-6px_rgba(15,23,42,0.22),0_0_0_1px_var(--hairline-strong)]">
                                          {EFFORT_OPTIONS.map((opt) => (
                                            <button
                                              key={opt.id}
                                              type="button"
                                              onClick={() => void handleRowEffortChange(row, opt.id)}
                                              className={`flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-[12px] ${
                                                row.defaultEffort === opt.id
                                                  ? 'bg-[var(--accent-blue-soft)] font-semibold text-[var(--accent-blue)]'
                                                  : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                                              }`}
                                            >
                                              <span>{opt.label}</span>
                                              {row.defaultEffort === opt.id && <Check className="h-3 w-3" />}
                                            </button>
                                          ))}
                                        </div>
                                      )}
                                    </>
                                  )}
                                </div>

                                <div className="flex justify-end">
                                  <AppleToggle
                                    checked={row.enabled}
                                    ariaLabel={`启用 ${row.label}`}
                                    onChange={(next) => void handleToggleRowEnabled(row, next)}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </>
        ) : null}
      </section>

      {/* ==================== 浮层 1：+ 添加供应商 ==================== */}
      {addingProvider && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/25 p-4 backdrop-blur-[4px]"
          onClick={() => setAddingProvider(false)}
        >
          <div
            data-testid="add-provider-modal"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[440px] rounded-2xl bg-[var(--surface-card)] p-5 shadow-[0_24px_60px_-14px_rgba(15,23,42,0.32),0_0_0_1px_var(--hairline-strong)]"
          >
            <div className="flex items-center justify-between">
              <h4 className="text-[15.5px] font-[650] text-[var(--text-primary)]">添加模型供应商</h4>
              <button
                type="button"
                aria-label="关闭"
                onClick={() => setAddingProvider(false)}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">选择通道类型</div>
                <div className="flex flex-wrap gap-1.5">
                  {ADD_PROVIDER_PRESETS.map((p) => {
                    const picked = newProvPreset === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setNewProvPreset(p.id);
                          const meta = presets.find((m) => m.id === p.id);
                          setNewProvName(meta?.name || p.label);
                          setNewProvBaseUrl(meta?.defaultBaseUrl || '');
                        }}
                        className={`cursor-pointer rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                          picked
                            ? 'bg-[#007AFF] text-white'
                            : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <input
                type="text"
                value={newProvName}
                onChange={(e) => setNewProvName(e.target.value)}
                placeholder="供应商名称（如 我的中转站）"
                className="selectable h-9 w-full rounded-xl bg-[var(--bg-subtle)] px-3 text-[12.5px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
              />

              {ADD_PROVIDER_PRESETS.find((p) => p.id === newProvPreset)?.needsUrl && (
                <input
                  type="text"
                  value={newProvBaseUrl}
                  onChange={(e) => setNewProvBaseUrl(e.target.value)}
                  placeholder="接口地址（如 https://api.example.com/v1）"
                  className="selectable h-9 w-full rounded-xl bg-[var(--bg-subtle)] px-3 text-[12.5px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
                />
              )}

              {ADD_PROVIDER_PRESETS.find((p) => p.id === newProvPreset)?.needsKey && (
                <input
                  type="password"
                  value={newProvKey}
                  onChange={(e) => setNewProvKey(e.target.value)}
                  placeholder="API Key（可稍后填写）"
                  className="selectable h-9 w-full rounded-xl bg-[var(--bg-subtle)] px-3 text-[12.5px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
                />
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAddingProvider(false)}
                  className="h-9 cursor-pointer rounded-xl bg-[var(--bg-subtle)] px-4 text-[12.5px] font-medium text-[var(--text-primary)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={creatingProvider}
                  onClick={() => void handleCreateCustomProvider()}
                  className="h-9 cursor-pointer rounded-xl bg-[#007AFF] px-4 text-[12.5px] font-semibold text-white disabled:opacity-50"
                >
                  {creatingProvider ? '添加中…' : '确认添加'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== 浮层 2：从本机应用导入（一键扫描本机 CLI / Ollama / 环境变量 / grow/providers） ==================== */}
      {localScanOpen && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/25 p-4 backdrop-blur-[4px]"
          onClick={() => setLocalScanOpen(false)}
        >
          <div
            data-testid="local-import-modal"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[680px] rounded-2xl bg-[var(--surface-card)] p-5 shadow-[0_24px_60px_-14px_rgba(15,23,42,0.32),0_0_0_1px_var(--hairline-strong)]"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h4 className="text-[15.5px] font-[650] text-[var(--text-primary)]">
                  从本机应用导入（一键扫描已安装工具与驱动）
                </h4>
                <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                  仅探测本机已装 CLI、Ollama 离线服务、标准环境变量与{' '}
                  <code
                    title={providersDirPath}
                    className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)]"
                  >
                    grow/providers/
                  </code>
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={localScanLoading}
                  onClick={() => void runLocalScan()}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--bg-subtle)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${localScanLoading ? 'animate-spin' : ''}`} />
                  <span>重新扫描</span>
                </button>
                <button
                  type="button"
                  aria-label="关闭"
                  onClick={() => setLocalScanOpen(false)}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="porcelain-scroll mt-4 max-h-[360px] overflow-y-auto">
              {localScanLoading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-[var(--text-secondary)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-blue)]" />
                  <span>正在扫描本机 CLI 与本地模型服务…</span>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {localScanItems.map((item) => {
                    const checked = localScanSelected.has(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        disabled={!item.detected}
                        onClick={() => {
                          if (!item.detected) return;
                          setLocalScanSelected((prev) => {
                            const next = new Set(prev);
                            if (next.has(item.id)) next.delete(item.id);
                            else next.add(item.id);
                            return next;
                          });
                        }}
                        className={`flex items-center justify-between gap-2.5 rounded-xl p-3 text-left transition-all ${
                          !item.detected
                            ? 'cursor-not-allowed bg-[var(--bg-subtle)]/45 opacity-65'
                            : checked
                              ? 'cursor-pointer bg-[var(--surface-card)] shadow-[inset_0_0_0_1.5px_var(--accent-blue),0_4px_12px_-4px_rgba(0,122,255,0.18)]'
                              : 'cursor-pointer bg-[var(--bg-subtle)]/70 shadow-[inset_0_0_0_1px_var(--hairline-strong)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div className="flex min-w-0 items-start gap-2.5">
                          <span
                            className={`mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md text-[11px] font-bold ${
                              checked && item.detected
                                ? 'bg-[#007AFF] text-white'
                                : 'border border-[var(--hairline-strong)] bg-[var(--surface-card)]'
                            }`}
                          >
                            {checked && item.detected ? '✓' : ''}
                          </span>
                          <div className="min-w-0">
                            <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                              {item.label}
                            </div>
                            <div
                              className={`mt-0.5 line-clamp-2 text-[11px] ${
                                item.detected ? 'text-[#248A3D] dark:text-[#4CD964]' : 'text-[var(--text-tertiary)]'
                              }`}
                            >
                              {item.detail}
                            </div>
                          </div>
                        </div>
                        <span
                          className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                            item.alreadyConnected
                              ? 'bg-[rgba(52,199,89,0.12)] text-[#248A3D] dark:text-[#4CD964]'
                              : item.detected
                                ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                                : 'bg-[var(--bg-subtle)] text-[var(--text-tertiary)]'
                          }`}
                        >
                          {item.alreadyConnected ? '已接入' : item.detected ? '可导入' : '未发现'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--rail-color)] pt-3.5">
              <span className="text-[11.5px] text-[var(--text-tertiary)]">
                不读取任何第三方聊天软件凭据，环境变量密钥仅在本机服务端导入
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setLocalScanOpen(false)}
                  className="h-9 cursor-pointer rounded-xl bg-[var(--bg-subtle)] px-4 text-[12.5px] font-medium text-[var(--text-primary)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="local-import-confirm-btn"
                  disabled={localScanSelected.size === 0 || importingLocal}
                  onClick={() => void handleConfirmImportLocal()}
                  className="h-9 cursor-pointer rounded-xl bg-[#007AFF] px-4 text-[12.5px] font-semibold text-white disabled:opacity-45"
                >
                  {importingLocal ? '导入中…' : `导入已选 ${localScanSelected.size} 项`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
