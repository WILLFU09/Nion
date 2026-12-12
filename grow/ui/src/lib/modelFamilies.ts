import type {
  AppConfig,
  BrainId,
  BrainModelInfo,
  EffortLevel,
  UsageGroupInfo,
  UsageReport,
} from './types';

export const EFFORT_ORDER: EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];

export const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
};

export const BRAIN_DISPLAY_NAMES: Record<BrainId, string> = {
  antigravity: 'Antigravity',
  openai: 'OpenAI / 通用',
  anthropic: 'Claude',
  gemini: 'Gemini',
};

export const DEFAULT_FAVORITE_FAMILIES = [
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
];

const FALLBACK_MODELS_BY_BRAIN: Record<BrainId, BrainModelInfo[]> = {
  antigravity: [],
  openai: [
    { id: 'gpt-4.1', label: 'GPT-4.1', brain: 'openai', familyId: 'gpt-4.1', baseLabel: 'GPT-4.1', providerLabel: 'OpenAI / 通用' },
    { id: 'o4-mini', label: 'o4-mini', brain: 'openai', familyId: 'o4-mini', baseLabel: 'o4-mini', providerLabel: 'OpenAI / 通用' },
    { id: 'deepseek-chat', label: 'DeepSeek Chat', brain: 'openai', familyId: 'deepseek-chat', baseLabel: 'DeepSeek Chat', providerLabel: 'DeepSeek' },
    { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', brain: 'openai', familyId: 'deepseek-reasoner', baseLabel: 'DeepSeek Reasoner', providerLabel: 'DeepSeek' },
  ],
  anthropic: [
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', brain: 'anthropic', familyId: 'claude-opus-4-6', baseLabel: 'Claude Opus 4.6', providerLabel: 'Anthropic Claude' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', brain: 'anthropic', familyId: 'claude-sonnet-4-6', baseLabel: 'Claude Sonnet 4.6', providerLabel: 'Anthropic Claude' },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', brain: 'anthropic', familyId: 'claude-haiku-4-5', baseLabel: 'Claude Haiku 4.5', providerLabel: 'Anthropic Claude' },
  ],
  gemini: [
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', brain: 'gemini', familyId: 'gemini-2.5-pro', baseLabel: 'Gemini 2.5 Pro', providerLabel: 'Google Gemini' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', brain: 'gemini', familyId: 'gemini-2.5-flash', baseLabel: 'Gemini 2.5 Flash', providerLabel: 'Google Gemini' },
    { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite', brain: 'gemini', familyId: 'gemini-2.5-flash-lite', baseLabel: 'Gemini 2.5 Flash-Lite', providerLabel: 'Google Gemini' },
  ],
};

export interface ModelVariantInfo {
  effort: EffortLevel;
  modelId: string;
  label: string;
}

export interface ModelFamilyItem {
  key: string;
  familyId: string;
  brain: BrainId;
  baseLabel: string;
  providerLabel: string;
  variants: ModelVariantInfo[];
  defaultModelId: string;
  ready: boolean;
  quotaSubline?: string;
  quotaPct?: number | null;
}

export function inferModelMeta(m: BrainModelInfo): {
  familyId: string;
  baseLabel: string;
  effort?: EffortLevel;
  providerLabel: string;
} {
  let effort: EffortLevel | undefined = m.effort;
  let familyId = m.familyId?.trim() || m.id;
  let baseLabel = m.baseLabel?.trim() || m.label || m.id;

  const idMatch = /^(.*?)-(xhigh|high|medium|low)$/i.exec(m.id);
  if (!effort && idMatch) {
    effort = idMatch[2].toLowerCase() as EffortLevel;
  }
  if (!m.familyId && idMatch) {
    familyId = idMatch[1];
  }
  if (!m.baseLabel) {
    baseLabel = baseLabel.replace(/\s*\((XHigh|High|Medium|Low)\)\s*$/i, '').trim() || familyId;
  }

  let providerLabel = m.providerLabel?.trim() || '';
  if (!providerLabel) {
    const lower = `${familyId} ${baseLabel}`.toLowerCase();
    if (lower.includes('claude')) providerLabel = 'Anthropic Claude';
    else if (lower.includes('gemini')) providerLabel = 'Google Gemini';
    else if (lower.includes('deepseek')) providerLabel = 'DeepSeek';
    else if (lower.includes('gpt') || /^o[134]/.test(lower)) providerLabel = 'OpenAI';
    else providerLabel = BRAIN_DISPLAY_NAMES[m.brain];
  }

  return { familyId, baseLabel, effort, providerLabel };
}

export function formatCountdownShort(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffMin = Math.round((d.getTime() - Date.now()) / 60_000);
  if (diffMin <= 0) return '即将重置';
  if (diffMin < 60) return `${diffMin}分`;
  const totalHours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (totalHours < 24) {
    return mins > 0 ? `${totalHours}小时 ${mins}分` : `${totalHours}小时`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}天 ${remHours}小时` : `${days}天`;
}

function matchUsageGroup(familyId: string, providerLabel: string, groups: UsageGroupInfo[]): UsageGroupInfo | null {
  if (!groups.length) return null;
  const low = `${familyId} ${providerLabel}`.toLowerCase();
  const isGemini = low.includes('gemini');
  const isClaudeOrGpt = low.includes('claude') || low.includes('gpt') || low.includes('sonnet') || low.includes('opus');

  for (const g of groups) {
    const gName = g.name.toLowerCase();
    if (isGemini && (g.family === 'gemini' || gName.includes('gemini'))) return g;
    if (isClaudeOrGpt && (g.family === 'claude' || gName.includes('claude') || gName.includes('gpt'))) return g;
  }
  return groups[0] ?? null;
}

export function buildModelFamilies(
  config: AppConfig | null,
  usage: UsageReport | null
): ModelFamilyItem[] {
  const result: ModelFamilyItem[] = [];
  const brainOrder: BrainId[] = ['antigravity', 'openai', 'anthropic', 'gemini'];
  const usageGroups = usage?.groups ?? [];

  for (const brain of brainOrder) {
    const status = config?.brains?.[brain];
    const ready = Boolean(status?.ok);
    const rawList =
      status?.models && status.models.length > 0
        ? status.models
        : FALLBACK_MODELS_BY_BRAIN[brain];

    // 若用户自定义了活跃模型但不在列表中，补入
    const list = [...rawList];
    if (config?.brain === brain && config.model && !list.some((m) => m.id === config.model)) {
      list.unshift({ id: config.model, label: config.model, brain });
    }
    if (brain === 'openai' && config?.openaiModel && !list.some((m) => m.id === config.openaiModel)) {
      list.unshift({ id: config.openaiModel, label: config.openaiModel, brain: 'openai' });
    }
    if (brain === 'anthropic' && config?.anthropicModel && !list.some((m) => m.id === config.anthropicModel)) {
      list.unshift({ id: config.anthropicModel, label: config.anthropicModel, brain: 'anthropic' });
    }

    const familyMap = new Map<string, ModelFamilyItem>();
    for (const m of list) {
      const meta = inferModelMeta(m);
      const key = `${brain}:${meta.familyId}`;
      let item = familyMap.get(key);
      if (!item) {
        let quotaSubline: string | undefined;
        let quotaPct: number | null = null;
        if (brain === 'antigravity') {
          const grp = matchUsageGroup(meta.familyId, meta.providerLabel, usageGroups);
          if (grp) {
            const pct = grp.weeklyRemainingPct ?? grp.fiveHourRemainingPct;
            const reset =
              (grp.weeklyRemainingPct !== null
                ? grp.weeklyResetText || formatCountdownShort(grp.weeklyResetsAt)
                : grp.fiveHourResetText || formatCountdownShort(grp.fiveHourResetsAt)) || '';
            if (pct !== null) {
              quotaPct = pct;
              quotaSubline = reset ? `${reset} ${pct}%` : `剩余 ${pct}%`;
            }
          }
        }
        item = {
          key,
          familyId: meta.familyId,
          brain,
          baseLabel: meta.baseLabel,
          providerLabel: meta.providerLabel,
          variants: [],
          defaultModelId: m.id,
          ready,
          quotaSubline,
          quotaPct,
        };
        familyMap.set(key, item);
      }

      if (meta.effort) {
        if (!item.variants.some((v) => v.effort === meta.effort)) {
          item.variants.push({ effort: meta.effort, modelId: m.id, label: m.label });
        }
      } else if (item.variants.length === 0) {
        item.defaultModelId = m.id;
      }
    }

    for (const fam of familyMap.values()) {
      fam.variants.sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
      if (fam.variants.length > 0) {
        const high = fam.variants.find((v) => v.effort === 'high');
        fam.defaultModelId = high?.modelId ?? fam.variants[fam.variants.length - 1].modelId;
      }
      result.push(fam);
    }
  }

  return result;
}

export function resolveFamilyVariantId(family: ModelFamilyItem, effort: EffortLevel): string {
  if (family.variants.length === 0) return family.defaultModelId;
  const exact = family.variants.find((v) => v.effort === effort);
  if (exact) return exact.modelId;
  const high = family.variants.find((v) => v.effort === 'high');
  return high?.modelId ?? family.variants[family.variants.length - 1].modelId;
}

export function findActiveModelFamily(
  families: ModelFamilyItem[],
  config: AppConfig | null
): { family: ModelFamilyItem | null; activeEffort: EffortLevel } {
  const cfgEffort: EffortLevel = config?.effort ?? 'high';
  if (!config) return { family: null, activeEffort: cfgEffort };

  for (const fam of families) {
    if (fam.brain !== config.brain) continue;
    const matchedVar = fam.variants.find((v) => v.modelId === config.model);
    if (matchedVar) return { family: fam, activeEffort: matchedVar.effort };
    if (fam.defaultModelId === config.model || fam.familyId === config.model) {
      return { family: fam, activeEffort: cfgEffort };
    }
  }

  // 回退按当前模型 ID 解析
  const inferred = inferModelMeta({ id: config.model, label: config.model, brain: config.brain });
  const byFamily = families.find((f) => f.brain === config.brain && f.familyId === inferred.familyId);
  return {
    family: byFamily ?? null,
    activeEffort: inferred.effort ?? cfgEffort,
  };
}
