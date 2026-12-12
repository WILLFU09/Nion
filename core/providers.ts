import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AcpGenericKind, BrainAdapter, BrainContext, BrainId, BrainModelInfo, EffortLevel } from '../grow/brains/types';

export type ProviderKind =
  | 'acp_antigravity'
  | 'acp_claude_code'
  | 'acp_codex'
  | 'acp_gemini_cli'
  | 'acp_opencode'
  | 'acp_custom'
  | 'openai_compat'
  | 'anthropic_api'
  | 'gemini_api';

export type ProviderCategory = 'acp_local' | 'api_cloud' | 'local_llm';

export type ProviderCapability = 'vision' | 'ui_frontend' | 'heavy_code' | 'low_cost';

export type ProviderPresetId =
  | 'antigravity'
  | 'claude_code'
  | 'codex'
  | 'gemini_cli'
  | 'opencode'
  | 'acp_custom'
  | 'openai'
  | 'deepseek'
  | 'openrouter'
  | 'custom_openai'
  | 'anthropic'
  | 'gemini'
  | 'ollama'
  | 'lmstudio';

export type ProviderModelModality = 'chat' | 'image';

export interface ProviderModelEntry {
  id: string;
  label: string;
  modality?: ProviderModelModality;
  familyId?: string;
  baseLabel?: string;
  effort?: EffortLevel;
  defaultEffort?: EffortLevel;
  enabled?: boolean;
  starred?: boolean;
  tags?: string[];
  contextWindow?: number;
}

export interface ProviderProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  category: ProviderCategory;
  preset?: ProviderPresetId;
  enabled: boolean;
  builtin: boolean;
  baseUrl?: string;
  apiKey?: string;
  binaryPath?: string;
  acpArgs?: string[];
  defaultModel?: string;
  models?: ProviderModelEntry[];
  removedModelIds?: string[];
  capabilities?: ProviderCapability[];
  /** 路由顺位（数值越小越优先，例如 1 优先于 2；未设置时按列表顺序） */
  priority?: number;
  notes?: string;
  updatedAt: string;
}

export interface PublicProviderProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  category: ProviderCategory;
  preset?: ProviderPresetId;
  enabled: boolean;
  builtin: boolean;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  binaryPath: string;
  acpArgs: string[];
  defaultModel: string;
  models: ProviderModelEntry[];
  capabilities?: ProviderCapability[];
  priority?: number;
  notes: string;
  available: boolean;
  connectionState?: 'unchecked' | 'reachable' | 'unreachable';
  statusDetail: string;
  latencyMs?: number;
  updatedAt: string;
}

export interface ProviderPresetMeta {
  id: ProviderPresetId;
  name: string;
  kind: ProviderKind;
  category: ProviderCategory;
  description: string;
  requiresKey: boolean;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultBinary?: string;
  defaultAcpArgs?: string[];
  suggestedModels: ProviderModelEntry[];
  capabilities?: ProviderCapability[];
  priority?: number;
  placeholderBaseUrl?: string;
  placeholderKey?: string;
  placeholderModel?: string;
}

export interface UpsertProviderInput {
  id?: string;
  name?: string;
  kind?: ProviderKind;
  category?: ProviderCategory;
  preset?: ProviderPresetId;
  enabled?: boolean;
  baseUrl?: string;
  apiKey?: string;
  binaryPath?: string;
  acpArgs?: string[];
  defaultModel?: string;
  models?: ProviderModelEntry[];
  capabilities?: ProviderCapability[];
  priority?: number;
  notes?: string;
  setAsActive?: boolean;
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  detail: string;
  models: ProviderModelEntry[];
  provider?: PublicProviderProfile;
}

export interface UnifiedModelItem {
  key: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  category: ProviderCategory;
  brain: BrainId;
  modelId: string;
  label: string;
  modality?: ProviderModelModality;
  familyId?: string;
  baseLabel?: string;
  effort?: EffortLevel;
  defaultEffort?: EffortLevel;
  enabled?: boolean;
  starred?: boolean;
  tags?: string[];
  contextWindow?: number;
  available: boolean;
  requiresKey: boolean;
  isDefault?: boolean;
}

export interface UnifiedModelsResponse {
  activeProviderId: string;
  activeModelId: string;
  effort: EffortLevel;
  favoriteModels: string[];
  providers: PublicProviderProfile[];
  models: UnifiedModelItem[];
  groups: {
    acp_local: UnifiedModelItem[];
    api_cloud: UnifiedModelItem[];
    local_llm: UnifiedModelItem[];
  };
}

export const BUILTIN_PROVIDER_IDS = {
  antigravity: 'builtin_antigravity',
  claude_code: 'builtin_claude_code',
  codex: 'builtin_codex',
  gemini_cli: 'builtin_gemini_cli',
  opencode: 'builtin_opencode',
  openai: 'builtin_openai',
  anthropic: 'builtin_anthropic',
  gemini: 'builtin_gemini',
  ollama: 'builtin_ollama',
} as const;

export const VALID_PROVIDER_KINDS = new Set<ProviderKind>([
  'acp_antigravity',
  'acp_claude_code',
  'acp_codex',
  'acp_gemini_cli',
  'acp_opencode',
  'acp_custom',
  'openai_compat',
  'anthropic_api',
  'gemini_api',
]);

export const VALID_PROVIDER_CATEGORIES = new Set<ProviderCategory>(['acp_local', 'api_cloud', 'local_llm']);

export const VALID_PROVIDER_CAPABILITIES = new Set<ProviderCapability>([
  'vision',
  'ui_frontend',
  'heavy_code',
  'low_cost',
]);

export const VALID_PROVIDER_PRESETS = new Set<ProviderPresetId>([
  'antigravity',
  'claude_code',
  'codex',
  'gemini_cli',
  'opencode',
  'acp_custom',
  'openai',
  'deepseek',
  'openrouter',
  'custom_openai',
  'anthropic',
  'gemini',
  'ollama',
  'lmstudio',
]);

const VALID_EFFORTS = new Set<EffortLevel>(['low', 'medium', 'high', 'xhigh']);
const VALID_MODALITIES = new Set<ProviderModelModality>(['chat', 'image']);
const IMAGE_MODEL_ID_RE = /(?:nano-banana|gpt-image|dall-e|imagen|-image\b|^image-|flux|midjourney|recraft|ideogram|seedream|kolors)/i;

export function inferModelModality(
  entry: Pick<ProviderModelEntry, 'id' | 'label' | 'tags' | 'modality'>,
): ProviderModelModality {
  if (entry.modality === 'image' || entry.modality === 'chat') return entry.modality;
  if (IMAGE_MODEL_ID_RE.test(entry.id) || IMAGE_MODEL_ID_RE.test(entry.label || '')) return 'image';
  if (entry.tags?.some((t) => /^(?:image|图像|生图|绘图)$/i.test(t.trim()))) return 'image';
  return 'chat';
}

export const MAX_PROVIDER_MODELS = 200;
export const MAX_REMOVED_PROVIDER_MODELS = 1_000;
const MAX_MODEL_ID_LENGTH = 160;
const MODEL_ID_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SAFE_PROVIDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const PROVIDER_PRESETS: readonly ProviderPresetMeta[] = [
  {
    id: 'antigravity',
    name: 'Antigravity CLI',
    kind: 'acp_antigravity',
    category: 'acp_local',
    description: '本机免 Key 订阅（agy acp），直接复用已登录的 Antigravity 额度。',
    requiresKey: false,
    defaultBaseUrl: '',
    defaultModel: '',
    defaultBinary: 'agy',
    defaultAcpArgs: ['acp'],
    suggestedModels: [],
    capabilities: ['vision', 'ui_frontend'],
    placeholderModel: '自动读取本机可用模型',
  },
  {
    id: 'claude_code',
    name: 'Claude Code CLI',
    kind: 'acp_claude_code',
    category: 'acp_local',
    description: '本机免 Key 订阅，通过 ACP stdio 驱动 Claude Code。',
    requiresKey: false,
    defaultBaseUrl: '',
    defaultModel: 'claude-sonnet-4-6',
    defaultBinary: 'claude',
    defaultAcpArgs: ['acp'],
    suggestedModels: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200_000 },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 200_000 },
    ],
    capabilities: ['heavy_code', 'vision'],
    placeholderModel: 'claude-sonnet-4-6',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    kind: 'acp_codex',
    category: 'acp_local',
    description: '本机免 Key 订阅，通过 ACP stdio 驱动 OpenAI Codex CLI。',
    requiresKey: false,
    defaultBaseUrl: '',
    defaultModel: 'gpt-5-codex',
    defaultBinary: 'codex',
    defaultAcpArgs: ['acp'],
    suggestedModels: [
      { id: 'gpt-5-codex', label: 'GPT-5 Codex', contextWindow: 256_000 },
      { id: 'o4-mini', label: 'o4-mini', contextWindow: 200_000 },
    ],
    capabilities: ['heavy_code', 'vision'],
    placeholderModel: 'gpt-5-codex',
  },
  {
    id: 'gemini_cli',
    name: 'Gemini CLI',
    kind: 'acp_gemini_cli',
    category: 'acp_local',
    description: '本机免 Key Google 账号登录，通过 `--experimental-acp` 运行。',
    requiresKey: false,
    defaultBaseUrl: '',
    defaultModel: 'gemini-2.5-pro',
    defaultBinary: 'gemini',
    defaultAcpArgs: ['--experimental-acp'],
    suggestedModels: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: 1_000_000 },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextWindow: 1_000_000 },
    ],
    capabilities: ['vision', 'ui_frontend'],
    placeholderModel: 'gemini-2.5-pro',
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    kind: 'acp_opencode',
    category: 'acp_local',
    description: '本机开源 CLI 代理，通过 `opencode acp` 无头运行。',
    requiresKey: false,
    defaultBaseUrl: '',
    defaultModel: 'opencode-default',
    defaultBinary: 'opencode',
    defaultAcpArgs: ['acp'],
    suggestedModels: [{ id: 'opencode-default', label: 'OpenCode 默认模型' }],
    capabilities: ['heavy_code', 'vision'],
    placeholderModel: 'opencode-default',
  },
  {
    id: 'acp_custom',
    name: '自定义 ACP CLI',
    kind: 'acp_custom',
    category: 'acp_local',
    description: '连接任意支持标准 ACP JSON-RPC 2.0 stdio 协议的本地智能体可执行文件。',
    requiresKey: false,
    defaultBaseUrl: '',
    defaultModel: '',
    defaultBinary: '',
    defaultAcpArgs: [],
    suggestedModels: [],
    capabilities: ['heavy_code', 'vision'],
    placeholderModel: '可选默认模型 ID',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    kind: 'openai_compat',
    category: 'api_cloud',
    description: '深度求索官方 OpenAI 兼容接口，支持 DeepSeek Chat 与 Reasoner 推理链。',
    requiresKey: true,
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat', contextWindow: 128_000 },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', contextWindow: 128_000 },
    ],
    capabilities: ['low_cost'],
    placeholderBaseUrl: 'https://api.deepseek.com/v1',
    placeholderKey: 'sk-...',
    placeholderModel: 'deepseek-chat',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai_compat',
    category: 'api_cloud',
    description: 'OpenAI 官方接口（GPT-4.1 / GPT-4o / o4-mini）。',
    requiresKey: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    suggestedModels: [
      { id: 'gpt-4.1', label: 'GPT-4.1', contextWindow: 1_000_000 },
      { id: 'o4-mini', label: 'o4-mini', contextWindow: 200_000 },
      { id: 'gpt-4o', label: 'GPT-4o', contextWindow: 128_000 },
    ],
    capabilities: ['vision', 'ui_frontend', 'heavy_code'],
    placeholderBaseUrl: 'https://api.openai.com/v1',
    placeholderKey: 'sk-...',
    placeholderModel: 'gpt-4.1',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    kind: 'openai_compat',
    category: 'api_cloud',
    description: '统一聚合数百个顶级开源与闭源模型的 OpenAI 兼容网关。',
    requiresKey: true,
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    suggestedModels: [
      { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4 (OR)' },
      { id: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro (OR)' },
      { id: 'deepseek/deepseek-r1', label: 'DeepSeek R1 (OR)' },
    ],
    capabilities: ['vision', 'ui_frontend', 'heavy_code'],
    placeholderBaseUrl: 'https://openrouter.ai/api/v1',
    placeholderKey: 'sk-or-v1-...',
    placeholderModel: 'anthropic/claude-sonnet-4',
  },
  {
    id: 'custom_openai',
    name: '自定义中转站 (OpenAI 兼容)',
    kind: 'openai_compat',
    category: 'api_cloud',
    description: '适配任意 New API / One API / 硅基流动 / 火山方舟等 OpenAI 兼容服务。',
    requiresKey: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: '',
    suggestedModels: [],
    capabilities: ['vision', 'ui_frontend', 'heavy_code'],
    placeholderBaseUrl: 'https://your-relay.example.com/v1',
    placeholderKey: 'sk-...',
    placeholderModel: '输入模型 ID 或点测试自动拉取',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    kind: 'anthropic_api',
    category: 'api_cloud',
    description: '原生 Anthropic Messages API，支持 Extended Thinking 与原生工具调用。',
    requiresKey: true,
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-6',
    suggestedModels: [
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 200_000 },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200_000 },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', contextWindow: 200_000 },
    ],
    capabilities: ['vision', 'ui_frontend', 'heavy_code'],
    placeholderBaseUrl: 'https://api.anthropic.com',
    placeholderKey: 'sk-ant-...',
    placeholderModel: 'claude-sonnet-4-6',
  },
  {
    id: 'gemini',
    name: 'Google Gemini API',
    kind: 'gemini_api',
    category: 'api_cloud',
    description: 'Google AI Studio 原生 Gemini API，支持思考预算与多模态看图。',
    requiresKey: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: 1_000_000 },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextWindow: 1_000_000 },
      { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', contextWindow: 1_000_000 },
    ],
    capabilities: ['vision', 'ui_frontend'],
    placeholderBaseUrl: 'https://generativelanguage.googleapis.com',
    placeholderKey: 'AIza...',
    placeholderModel: 'gemini-2.5-flash',
  },
  {
    id: 'ollama',
    name: '本地 Ollama',
    kind: 'openai_compat',
    category: 'local_llm',
    description: '免填 API Key 直连本机 Ollama 推理服务，自动发现本地已拉取模型。',
    requiresKey: false,
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: '',
    suggestedModels: [],
    capabilities: ['low_cost'],
    placeholderBaseUrl: 'http://127.0.0.1:11434/v1',
    placeholderModel: '点击测试自动发现本机模型',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    kind: 'openai_compat',
    category: 'local_llm',
    description: '免填 API Key 直连本机 LM Studio Local Server。',
    requiresKey: false,
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: '',
    suggestedModels: [],
    capabilities: ['low_cost'],
    placeholderBaseUrl: 'http://127.0.0.1:1234/v1',
    placeholderModel: '点击测试自动发现本机模型',
  },
];

export function getPresetMeta(id?: ProviderPresetId | string): ProviderPresetMeta | undefined {
  if (!id) return undefined;
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

export function maskSecretValue(v?: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
  return !s ? '' : s.length <= 8 ? '***' : `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function isAcpProviderKind(kind: ProviderKind): boolean {
  return (
    kind === 'acp_antigravity' ||
    kind === 'acp_claude_code' ||
    kind === 'acp_codex' ||
    kind === 'acp_gemini_cli' ||
    kind === 'acp_opencode' ||
    kind === 'acp_custom'
  );
}

export function isGenericAcpKind(kind: ProviderKind): kind is AcpGenericKind {
  return (
    kind === 'acp_claude_code' ||
    kind === 'acp_codex' ||
    kind === 'acp_gemini_cli' ||
    kind === 'acp_opencode' ||
    kind === 'acp_custom'
  );
}

export function providerKindToBrainId(kind: ProviderKind): BrainId {
  if (isAcpProviderKind(kind)) return 'antigravity';
  if (kind === 'openai_compat') return 'openai';
  if (kind === 'anthropic_api') return 'anthropic';
  return 'gemini';
}

export function brainIdToBuiltinProviderId(brain: BrainId): string {
  if (brain === 'openai') return BUILTIN_PROVIDER_IDS.openai;
  if (brain === 'anthropic') return BUILTIN_PROVIDER_IDS.anthropic;
  if (brain === 'gemini') return BUILTIN_PROVIDER_IDS.gemini;
  return BUILTIN_PROVIDER_IDS.antigravity;
}

export function isLocalUrl(rawUrl?: string): boolean {
  const s = (rawUrl ?? '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function normalizeOpenAICompatBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://api.openai.com/v1';
  return trimmed.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '') || 'https://api.openai.com/v1';
}

export function normalizeAnthropicCompatBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://api.anthropic.com';
  return trimmed
    .replace(/\/v1\/messages$/i, '')
    .replace(/\/messages$/i, '')
    .replace(/\/v1$/i, '')
    .replace(/\/+$/, '') || 'https://api.anthropic.com';
}

export function normalizeGeminiCompatBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://generativelanguage.googleapis.com';
  return trimmed.replace(/\/v1beta(?:\/models)?$/i, '').replace(/\/+$/, '') || 'https://generativelanguage.googleapis.com';
}

export function inferCategory(kind: ProviderKind, preset?: ProviderPresetId, baseUrl?: string, explicit?: ProviderCategory): ProviderCategory {
  if (isAcpProviderKind(kind)) return 'acp_local';
  if (explicit && VALID_PROVIDER_CATEGORIES.has(explicit) && explicit !== 'acp_local') return explicit;
  if (preset === 'ollama' || preset === 'lmstudio') return 'local_llm';
  if (kind === 'openai_compat' && isLocalUrl(baseUrl)) return 'local_llm';
  return 'api_cloud';
}

export function sanitizeProviderCapabilities(raw: unknown): ProviderCapability[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<ProviderCapability>();
  const out: ProviderCapability[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim() as ProviderCapability;
    if (!VALID_PROVIDER_CAPABILITIES.has(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

export function sanitizeProviderPriority(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.max(-10_000, Math.min(100_000, Math.trunc(raw)));
}

/**
 * 推导通用多油箱能力标签：优先采用显式配置的 capabilities，未显式配置时按 preset / kind / category 自动推导。
 */
export function inferProviderCapabilities(
  profile: Pick<ProviderProfile, 'kind' | 'preset' | 'category' | 'baseUrl' | 'defaultModel' | 'capabilities'>,
): ProviderCapability[] {
  const explicit = sanitizeProviderCapabilities(profile.capabilities);
  if (explicit) return explicit;

  switch (profile.preset) {
    case 'antigravity':
    case 'gemini':
    case 'gemini_cli':
      return ['vision', 'ui_frontend'];
    case 'codex':
    case 'claude_code':
    case 'opencode':
      return ['heavy_code', 'vision'];
    case 'ollama':
    case 'lmstudio':
    case 'deepseek':
      return ['low_cost'];
    case 'openai':
    case 'anthropic':
    case 'openrouter':
    case 'custom_openai':
      return ['vision', 'ui_frontend', 'heavy_code'];
    default:
      break;
  }

  if (profile.kind === 'acp_antigravity' || profile.kind === 'gemini_api' || profile.kind === 'acp_gemini_cli') {
    return ['vision', 'ui_frontend'];
  }
  if (
    profile.kind === 'acp_codex' ||
    profile.kind === 'acp_claude_code' ||
    profile.kind === 'acp_opencode' ||
    profile.kind === 'acp_custom'
  ) {
    return ['heavy_code', 'vision'];
  }
  if (profile.kind === 'anthropic_api') {
    return ['vision', 'ui_frontend', 'heavy_code'];
  }
  if (
    profile.category === 'local_llm' ||
    isLocalUrl(profile.baseUrl) ||
    /deepseek/i.test(profile.baseUrl ?? '') ||
    /deepseek/i.test(profile.defaultModel ?? '')
  ) {
    return ['low_cost'];
  }
  return ['vision', 'ui_frontend', 'heavy_code'];
}

export function providerHasCapability(
  profile: Pick<ProviderProfile, 'kind' | 'preset' | 'category' | 'baseUrl' | 'defaultModel' | 'capabilities'>,
  capability: ProviderCapability,
): boolean {
  return inferProviderCapabilities(profile).includes(capability);
}

export interface ProviderRouteConfigLike {
  providers?: readonly ProviderProfile[];
  activeProviderId?: string;
  brain?: BrainId;
}

export interface ProviderRouteHint {
  explicitProviderId?: string;
  hasImages?: boolean;
  preferHeavyCode?: boolean;
  preferLowCost?: boolean;
  excludeProviderIds?: string[];
}

function isProviderConfiguredForRouting(profile: ProviderProfile): boolean {
  if (isAcpProviderKind(profile.kind) || profile.category === 'local_llm' || isLocalUrl(profile.baseUrl)) {
    return true;
  }
  return Boolean(profile.apiKey?.trim());
}

/**
 * 构建通用 1～N 多油箱智能选路与故障转移兜底链 `[primary, fallback1, fallback2, ...]`。
 */
export function buildProviderRouteChain(
  cfg: ProviderRouteConfigLike,
  hint: ProviderRouteHint = {},
): ProviderProfile[] {
  const providers = cfg.providers ?? [];
  if (providers.length === 0) return [];

  const excluded = new Set((hint.excludeProviderIds ?? []).map((id) => id.trim()).filter(Boolean));
  const indexById = new Map<string, number>();
  providers.forEach((p, idx) => indexById.set(p.id, idx));

  const activeId =
    (typeof cfg.activeProviderId === 'string' && cfg.activeProviderId.trim())
      ? cfg.activeProviderId.trim()
      : (cfg.brain ? brainIdToBuiltinProviderId(cfg.brain) : '');
  const explicitId =
    typeof hint.explicitProviderId === 'string' && hint.explicitProviderId.trim()
      ? hint.explicitProviderId.trim()
      : undefined;

  const hasCapPreference = Boolean(hint.hasImages || hint.preferHeavyCode || hint.preferLowCost);
  const scoreCapabilities = (p: ProviderProfile): number => {
    if (!hasCapPreference) return 0;
    const caps = new Set(inferProviderCapabilities(p));
    let score = 0;
    if (hint.hasImages && caps.has('vision')) score += 4;
    if (hint.preferHeavyCode && caps.has('heavy_code')) score += 4;
    if (hint.preferLowCost && caps.has('low_cost')) score += 4;
    return score;
  };

  const compareByRank = (a: ProviderProfile, b: ProviderProfile, honorActiveBeforePriority: boolean): number => {
    if (hasCapPreference) {
      const capDiff = scoreCapabilities(b) - scoreCapabilities(a);
      if (capDiff !== 0) return capDiff;
    }

    if (honorActiveBeforePriority) {
      const aActive = a.id === activeId ? 1 : 0;
      const bActive = b.id === activeId ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
    }

    const aPrio = sanitizeProviderPriority(a.priority);
    const bPrio = sanitizeProviderPriority(b.priority);
    if (aPrio !== undefined || bPrio !== undefined) {
      const prioDiff = (aPrio ?? Number.MAX_SAFE_INTEGER) - (bPrio ?? Number.MAX_SAFE_INTEGER);
      if (prioDiff !== 0) return prioDiff;
    }

    if (!honorActiveBeforePriority) {
      const aActive = a.id === activeId ? 1 : 0;
      const bActive = b.id === activeId ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
    }

    const aCfg = isProviderConfiguredForRouting(a) ? 1 : 0;
    const bCfg = isProviderConfiguredForRouting(b) ? 1 : 0;
    if (aCfg !== bCfg) return bCfg - aCfg;

    return (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0);
  };

  const enabledPool = providers.filter((p) => p.enabled && !excluded.has(p.id));

  if (explicitId) {
    const explicitProv = providers.find((p) => p.id === explicitId && p.enabled && !excluded.has(p.id));
    const rest = enabledPool
      .filter((p) => p.id !== explicitId)
      .sort((a, b) => compareByRank(a, b, !hasCapPreference));
    return explicitProv ? [explicitProv, ...rest] : rest;
  }

  return [...enabledPool].sort((a, b) => compareByRank(a, b, !hasCapPreference));
}

function sanitizeModelTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t !== 'string') continue;
    const clean = t.trim().slice(0, 24).trimEnd();
    if (!clean || MODEL_ID_CONTROL_RE.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

function validModelId(value: unknown): string | undefined {
  if (typeof value !== 'string' || MODEL_ID_CONTROL_RE.test(value)) return undefined;
  const id = value.trim();
  return id && id.length <= MAX_MODEL_ID_LENGTH ? id : undefined;
}

export function sanitizeModelEntries(raw: unknown): ProviderModelEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProviderModelEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<ProviderModelEntry>;
    const id = validModelId(rec.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 160) : id;
    const entry: ProviderModelEntry = { id, label };
    if (typeof rec.modality === 'string' && VALID_MODALITIES.has(rec.modality as ProviderModelModality)) {
      entry.modality = rec.modality as ProviderModelModality;
    } else if (IMAGE_MODEL_ID_RE.test(id)) {
      entry.modality = 'image';
    }
    if (typeof rec.familyId === 'string' && rec.familyId.trim()) entry.familyId = rec.familyId.trim().slice(0, 160);
    if (typeof rec.baseLabel === 'string' && rec.baseLabel.trim()) entry.baseLabel = rec.baseLabel.trim().slice(0, 160);
    if (typeof rec.effort === 'string' && VALID_EFFORTS.has(rec.effort as EffortLevel)) entry.effort = rec.effort as EffortLevel;
    if (typeof rec.defaultEffort === 'string' && VALID_EFFORTS.has(rec.defaultEffort as EffortLevel)) {
      entry.defaultEffort = rec.defaultEffort as EffortLevel;
    }
    if (typeof rec.enabled === 'boolean') entry.enabled = rec.enabled;
    if (typeof rec.starred === 'boolean') entry.starred = rec.starred;
    const tags = sanitizeModelTags(rec.tags);
    if (tags) entry.tags = tags;
    if (Number.isSafeInteger(rec.contextWindow) && rec.contextWindow! > 0) entry.contextWindow = rec.contextWindow;
    out.push(entry);
    if (out.length >= MAX_PROVIDER_MODELS) break;
  }
  return out;
}

/**
 * 合并自动发现的模型列表与用户已保存的单模型精细元数据（开关/星标/默认思考力度/标签/自定义模型）。
 * 确保连接测试或运行时探测不会抹除用户对单个模型的个性化设置。
 */
export function mergeDiscoveredModelEntries(
  discovered: readonly ProviderModelEntry[],
  existing?: readonly ProviderModelEntry[],
): ProviderModelEntry[] {
  const newEntries = sanitizeModelEntries(discovered);
  const byId = new Map(newEntries.map((m) => [m.id, m]));
  const saved = sanitizeModelEntries(existing).map((entry) => ({ ...byId.get(entry.id), ...entry }));
  // 保证目录达到容量上限时，发现结果不会挤掉手工设置或停用记录。
  return sanitizeModelEntries([...saved, ...newEntries]);
}

export interface PatchProviderModelInput {
  action?: 'upsert' | 'patch' | 'remove';
  modelId?: string;
  model?: Partial<ProviderModelEntry>;
}

export function parseProviderModelPatch(raw: unknown): {
  action: NonNullable<PatchProviderModelInput['action']>;
  modelId: string;
  model?: Partial<ProviderModelEntry>;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('模型修改必须是 JSON 对象');
  const { action = 'patch', modelId, model } = raw as PatchProviderModelInput;
  if (action !== 'patch' && action !== 'upsert' && action !== 'remove') throw new Error('不支持的模型操作');
  if (model !== undefined && (!model || typeof model !== 'object' || Array.isArray(model))) {
    throw new Error('model 必须是 JSON 对象');
  }
  const targetId = validModelId(modelId === undefined ? model?.id : modelId);
  if (!targetId) throw new Error('缺少有效的模型 ID（长度 ≤ 160，且不可含控制字符）');
  if (model?.id !== undefined && validModelId(model.id) !== targetId) throw new Error('modelId 与 model.id 不一致');
  if (model) {
    for (const field of ['enabled', 'starred'] as const) {
      if (model[field] !== undefined && typeof model[field] !== 'boolean') throw new Error(`${field} 必须是布尔值`);
    }
    for (const field of ['effort', 'defaultEffort'] as const) {
      if (model[field] !== undefined && !VALID_EFFORTS.has(model[field])) throw new Error(`${field} 必须是有效的思考力度`);
    }
    if (model.modality !== undefined && !VALID_MODALITIES.has(model.modality)) {
      throw new Error('modality 必须是 chat 或 image');
    }
    for (const field of ['label', 'familyId', 'baseLabel'] as const) {
      if (model[field] !== undefined && typeof model[field] !== 'string') throw new Error(`${field} 必须是字符串`);
    }
    if (model.tags !== undefined && (!Array.isArray(model.tags) || model.tags.some((tag) => typeof tag !== 'string'))) {
      throw new Error('tags 必须是字符串数组');
    }
    if (model.contextWindow !== undefined && (!Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0)) {
      throw new Error('contextWindow 必须是正整数');
    }
  }
  return { action, modelId: targetId, ...(model ? { model } : {}) };
}

/**
 * 对单个供应商的模型清单执行局部精细变更（单模型开关/星标/默认思考力度/能力标签/新增/删除）。
 */
export function patchProviderModelEntries(
  current: readonly ProviderModelEntry[],
  input: PatchProviderModelInput,
): { models: ProviderModelEntry[]; target?: ProviderModelEntry; removedId?: string } {
  const { action, modelId: targetId, model: patch = {} } = parseProviderModelPatch(input);
  const list = sanitizeModelEntries(current);
  const idx = list.findIndex((m) => m.id === targetId);
  if (action === 'remove') {
    if (idx < 0) return { models: list };
    list.splice(idx, 1);
    return { models: list, removedId: targetId };
  }
  if (idx < 0 && action === 'patch') throw new Error('模型不存在，请先添加模型');
  if (idx < 0 && list.length >= MAX_PROVIDER_MODELS) throw new Error('供应商模型数量已达 200 个上限');

  const previous = list[idx];
  const fields = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined &&
    (typeof value !== 'string' || value.trim() !== '')));
  const [target] = sanitizeModelEntries([{ ...previous, ...fields, id: targetId }]);
  if (!target) throw new Error('无效的模型记录');
  if (idx >= 0) list[idx] = target;
  else list.push(target);
  return { models: list, target };
}

type ModelSelectionProfile = Pick<ProviderProfile, 'enabled' | 'kind' | 'defaultModel' | 'models' | 'removedModelIds'>;

/** Both model catalogs and prompt callers use the same provider-local fallback order. */
export function selectProviderModel(
  profile: ModelSelectionProfile,
  preferredModel: string | undefined,
  globalEffort: EffortLevel,
  requestedEffort?: EffortLevel,
): { model: string | undefined; effort: EffortLevel } | null {
  if (!profile.enabled) return null;
  const entries = profile.models ?? [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const removed = new Set(profile.removedModelIds);
  const blocked = (id: string) => removed.has(id) || byId.get(id)?.enabled === false;
  const preferred = preferredModel?.trim();
  const variants = preferred ? entries.filter((entry) => entry.familyId === preferred && entry.id !== preferred) : [];
  const preferredEffort = requestedEffort ?? globalEffort;
  const familyChoices = [...variants.filter((entry) => entry.effort === preferredEffort), ...variants];
  // A family-only alias must resolve to a concrete enabled variant before reaching ACP.
  const requestedId = preferred && (byId.has(preferred) || variants.length === 0) ? preferred : undefined;
  const candidates = new Set([requestedId, ...familyChoices.map((entry) => entry.id), profile.defaultModel, ...byId.keys()]);
  for (const id of candidates) {
    if (!id || blocked(id)) continue;
    const entry = byId.get(id);
    if (entry && inferModelModality(entry) === 'image' && id !== requestedId) continue;
    const effort = requestedEffort ?? entry?.defaultEffort ?? entry?.effort ?? globalEffort;
    if (isAcpProviderKind(profile.kind) && !/-(?:xhigh|high|medium|low)$/i.test(id)) {
      const variant = `${id}-${effort}`;
      if (blocked(variant)) continue;
      if (byId.has(variant)) return { model: variant, effort };
    }
    return { model: id, effort };
  }
  // Legacy ACP/HTTP adapters can choose their own default only when no configured model is blocked.
  return removed.size > 0 || entries.some((entry) => entry.enabled === false)
    ? null
    : { model: undefined, effort: preferredEffort };
}

function sanitizeAcpArgs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, 32);
  return out.length > 0 ? out : undefined;
}

export interface LegacyBrainConfigFields {
  brain?: BrainId;
  model?: string;
  agyPath?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  openaiModel?: string;
  anthropicApiKey?: string;
  anthropicBaseUrl?: string;
  anthropicModel?: string;
}

export function createDefaultProviders(nowIso = new Date().toISOString()): ProviderProfile[] {
  return [
    {
      id: BUILTIN_PROVIDER_IDS.antigravity,
      name: 'Antigravity CLI',
      kind: 'acp_antigravity',
      category: 'acp_local',
      preset: 'antigravity',
      enabled: true,
      builtin: true,
      acpArgs: ['acp'],
      models: [],
      notes: '本机免 Key 订阅（agy acp）',
      updatedAt: nowIso,
    },
    {
      id: BUILTIN_PROVIDER_IDS.claude_code,
      name: 'Claude Code CLI',
      kind: 'acp_claude_code',
      category: 'acp_local',
      preset: 'claude_code',
      enabled: true,
      builtin: true,
      acpArgs: ['acp'],
      defaultModel: 'claude-sonnet-4-6',
      models: [
        { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200_000 },
        { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 200_000 },
      ],
      notes: '本机免 Key Claude Code CLI',
      updatedAt: nowIso,
    },
    {
      id: BUILTIN_PROVIDER_IDS.codex,
      name: 'OpenAI Codex CLI',
      kind: 'acp_codex',
      category: 'acp_local',
      preset: 'codex',
      enabled: true,
      builtin: true,
      acpArgs: ['acp'],
      defaultModel: 'gpt-5-codex',
      models: [
        { id: 'gpt-5-codex', label: 'GPT-5 Codex', contextWindow: 256_000 },
        { id: 'o4-mini', label: 'o4-mini', contextWindow: 200_000 },
      ],
      notes: '本机免 Key Codex CLI',
      updatedAt: nowIso,
    },
    {
      id: BUILTIN_PROVIDER_IDS.gemini_cli,
      name: 'Gemini CLI',
      kind: 'acp_gemini_cli',
      category: 'acp_local',
      preset: 'gemini_cli',
      enabled: true,
      builtin: true,
      acpArgs: ['--experimental-acp'],
      defaultModel: 'gemini-2.5-pro',
      models: [
        { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: 1_000_000 },
        { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextWindow: 1_000_000 },
      ],
      notes: '本机免 Key Gemini CLI',
      updatedAt: nowIso,
    },
    {
      id: BUILTIN_PROVIDER_IDS.opencode,
      name: 'OpenCode CLI',
      kind: 'acp_opencode',
      category: 'acp_local',
      preset: 'opencode',
      enabled: true,
      builtin: true,
      acpArgs: ['acp'],
      defaultModel: 'opencode-default',
      models: [{ id: 'opencode-default', label: 'OpenCode 默认模型' }],
      notes: '本机免 Key OpenCode CLI',
      updatedAt: nowIso,
    },
    {
      id: BUILTIN_PROVIDER_IDS.openai,
      name: 'OpenAI / 通用兼容',
      kind: 'openai_compat',
      category: 'api_cloud',
      preset: 'openai',
      enabled: true,
      builtin: true,
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1',
      models: [
        { id: 'gpt-4.1', label: 'GPT-4.1', contextWindow: 1_000_000 },
        { id: 'o4-mini', label: 'o4-mini', contextWindow: 200_000 },
        { id: 'gpt-4o', label: 'GPT-4o', contextWindow: 128_000 },
      ],
      notes: '兼容 OpenAI / DeepSeek / 中转站 / 本地服务',
      updatedAt: nowIso,
    },
    {
      id: BUILTIN_PROVIDER_IDS.anthropic,
      name: 'Anthropic Claude',
      kind: 'anthropic_api',
      category: 'api_cloud',
      preset: 'anthropic',
      enabled: true,
      builtin: true,
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-6',
      models: [
        { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 200_000 },
        { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200_000 },
        { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', contextWindow: 200_000 },
      ],
      notes: 'Anthropic 原生 Messages API',
      updatedAt: nowIso,
    },
    {
      id: BUILTIN_PROVIDER_IDS.gemini,
      name: 'Google Gemini API',
      kind: 'gemini_api',
      category: 'api_cloud',
      preset: 'gemini',
      enabled: true,
      builtin: true,
      baseUrl: 'https://generativelanguage.googleapis.com',
      defaultModel: 'gemini-2.5-flash',
      models: [
        { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: 1_000_000 },
        { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextWindow: 1_000_000 },
        { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', contextWindow: 1_000_000 },
      ],
      notes: 'Google AI Studio REST API',
      updatedAt: nowIso,
    },
    {
      id: BUILTIN_PROVIDER_IDS.ollama,
      name: '本地 Ollama',
      kind: 'openai_compat',
      category: 'local_llm',
      preset: 'ollama',
      enabled: false,
      builtin: true,
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: '',
      models: [],
      notes: '本地离线免 Key Ollama 服务（启用后自动探测本机模型）',
      updatedAt: nowIso,
    },
  ];
}

export function sanitizeProviderProfile(raw: unknown, nowIso = new Date().toISOString()): ProviderProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<ProviderProfile>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (!SAFE_PROVIDER_ID_RE.test(id)) return null;
  const kind: ProviderKind = typeof r.kind === 'string' && VALID_PROVIDER_KINDS.has(r.kind as ProviderKind)
    ? (r.kind as ProviderKind)
    : 'openai_compat';
  const preset: ProviderPresetId | undefined =
    typeof r.preset === 'string' && VALID_PROVIDER_PRESETS.has(r.preset as ProviderPresetId)
      ? (r.preset as ProviderPresetId)
      : undefined;
  const baseUrl = typeof r.baseUrl === 'string' && r.baseUrl.trim() ? r.baseUrl.trim().slice(0, 500) : undefined;
  const category = inferCategory(kind, preset, baseUrl, r.category);
  const name = typeof r.name === 'string' && r.name.trim()
    ? r.name.trim().slice(0, 80)
    : (getPresetMeta(preset)?.name ?? id);
  const apiKey = typeof r.apiKey === 'string' && r.apiKey.trim() ? r.apiKey.trim() : undefined;
  const binaryPath = typeof r.binaryPath === 'string' && r.binaryPath.trim() ? r.binaryPath.trim().slice(0, 500) : undefined;
  const acpArgs = sanitizeAcpArgs(r.acpArgs);
  const defaultModel = typeof r.defaultModel === 'string' && r.defaultModel.trim() ? r.defaultModel.trim().slice(0, 160) : undefined;
  const removedModelIds = new Set<string>();
  if (Array.isArray(r.removedModelIds)) {
    for (const rawId of r.removedModelIds) {
      const modelId = validModelId(rawId);
      if (modelId) removedModelIds.add(modelId);
      if (removedModelIds.size === MAX_REMOVED_PROVIDER_MODELS) break;
    }
  }
  const models = sanitizeModelEntries(r.models).filter((model) => !removedModelIds.has(model.id));
  const capabilities = sanitizeProviderCapabilities(r.capabilities);
  const priority = sanitizeProviderPriority(r.priority);
  const notes = typeof r.notes === 'string' && r.notes.trim() ? r.notes.trim().slice(0, 400) : undefined;
  const updatedAt = typeof r.updatedAt === 'string' && r.updatedAt.trim() ? r.updatedAt : nowIso;

  return {
    id,
    name,
    kind,
    category,
    ...(preset ? { preset } : {}),
    enabled: r.enabled !== false,
    builtin: Boolean(r.builtin),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(binaryPath ? { binaryPath } : {}),
    ...(acpArgs ? { acpArgs } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    models,
    ...(removedModelIds.size > 0 ? { removedModelIds: [...removedModelIds] } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(notes ? { notes } : {}),
    updatedAt,
  };
}

/**
 * 将老版本四通道 config 字段自动迁移/补齐到多 Provider 池
 */
export function migrateLegacyConfigToProviders(
  legacy: LegacyBrainConfigFields,
  existingRawProviders?: unknown,
  existingActiveProviderId?: unknown,
): { providers: ProviderProfile[]; activeProviderId: string } {
  const nowIso = new Date().toISOString();
  const defaults = createDefaultProviders(nowIso);
  const hasStoredPool = Array.isArray(existingRawProviders) && existingRawProviders.length > 0;

  const list: ProviderProfile[] = [];
  const byId = new Map<string, ProviderProfile>();

  if (hasStoredPool) {
    for (const item of existingRawProviders) {
      const clean = sanitizeProviderProfile(item, nowIso);
      if (clean && !byId.has(clean.id)) {
        byId.set(clean.id, clean);
        list.push(clean);
      }
    }
    // 补齐缺失的内建槽位，保留用户已有顺序与配置
    for (const def of defaults) {
      if (!byId.has(def.id)) {
        byId.set(def.id, def);
        list.push(def);
      }
    }
  } else {
    for (const def of defaults) {
      const clone = { ...def, models: [...(def.models ?? [])], ...(def.acpArgs ? { acpArgs: [...def.acpArgs] } : {}) };
      byId.set(clone.id, clone);
      list.push(clone);
    }
    // 从老字段迁移到对应内建槽
    const agy = byId.get(BUILTIN_PROVIDER_IDS.antigravity);
    if (agy && legacy.agyPath?.trim()) agy.binaryPath = legacy.agyPath.trim();

    const openai = byId.get(BUILTIN_PROVIDER_IDS.openai);
    if (openai) {
      if (legacy.openaiApiKey?.trim()) openai.apiKey = legacy.openaiApiKey.trim();
      if (legacy.openaiBaseUrl?.trim()) {
        openai.baseUrl = legacy.openaiBaseUrl.trim();
        openai.category = inferCategory('openai_compat', openai.preset, openai.baseUrl);
      }
      if (legacy.openaiModel?.trim()) openai.defaultModel = legacy.openaiModel.trim();
    }

    const anthropic = byId.get(BUILTIN_PROVIDER_IDS.anthropic);
    if (anthropic) {
      if (legacy.anthropicApiKey?.trim()) anthropic.apiKey = legacy.anthropicApiKey.trim();
      if (legacy.anthropicBaseUrl?.trim()) anthropic.baseUrl = legacy.anthropicBaseUrl.trim();
      if (legacy.anthropicModel?.trim()) anthropic.defaultModel = legacy.anthropicModel.trim();
    }

    const gemini = byId.get(BUILTIN_PROVIDER_IDS.gemini);
    if (gemini && legacy.geminiApiKey?.trim()) gemini.apiKey = legacy.geminiApiKey.trim();
  }

  let activeProviderId =
    typeof existingActiveProviderId === 'string' && byId.has(existingActiveProviderId.trim())
      ? existingActiveProviderId.trim()
      : brainIdToBuiltinProviderId(legacy.brain ?? 'antigravity');

  if (!byId.has(activeProviderId)) {
    activeProviderId = BUILTIN_PROVIDER_IDS.antigravity;
  }

  return { providers: list, activeProviderId };
}

/**
 * 当用户通过老字段 PATCH /api/config 修改密钥/URL/模型时，反向同步到对应内建 Provider 槽
 */
export function applyLegacyPatchToProviders(
  providers: ProviderProfile[],
  patch: Partial<LegacyBrainConfigFields>,
  resolvedLegacy: LegacyBrainConfigFields,
): ProviderProfile[] {
  const nowIso = new Date().toISOString();
  return providers.map((p) => {
    if (p.id === BUILTIN_PROVIDER_IDS.antigravity && 'agyPath' in patch) {
      const next = { ...p, updatedAt: nowIso };
      if (resolvedLegacy.agyPath) next.binaryPath = resolvedLegacy.agyPath;
      else delete next.binaryPath;
      return next;
    }
    if (p.id === BUILTIN_PROVIDER_IDS.openai && ('openaiApiKey' in patch || 'openaiBaseUrl' in patch || 'openaiModel' in patch)) {
      const next = { ...p, updatedAt: nowIso };
      if ('openaiApiKey' in patch) {
        if (resolvedLegacy.openaiApiKey) next.apiKey = resolvedLegacy.openaiApiKey;
        else delete next.apiKey;
      }
      if ('openaiBaseUrl' in patch) {
        next.baseUrl = resolvedLegacy.openaiBaseUrl || 'https://api.openai.com/v1';
        next.category = inferCategory('openai_compat', next.preset, next.baseUrl);
      }
      if ('openaiModel' in patch) {
        if (resolvedLegacy.openaiModel) next.defaultModel = resolvedLegacy.openaiModel;
        else delete next.defaultModel;
      }
      return next;
    }
    if (p.id === BUILTIN_PROVIDER_IDS.anthropic && ('anthropicApiKey' in patch || 'anthropicBaseUrl' in patch || 'anthropicModel' in patch)) {
      const next = { ...p, updatedAt: nowIso };
      if ('anthropicApiKey' in patch) {
        if (resolvedLegacy.anthropicApiKey) next.apiKey = resolvedLegacy.anthropicApiKey;
        else delete next.apiKey;
      }
      if ('anthropicBaseUrl' in patch) {
        next.baseUrl = resolvedLegacy.anthropicBaseUrl || 'https://api.anthropic.com';
      }
      if ('anthropicModel' in patch) {
        if (resolvedLegacy.anthropicModel) next.defaultModel = resolvedLegacy.anthropicModel;
        else delete next.defaultModel;
      }
      return next;
    }
    if (p.id === BUILTIN_PROVIDER_IDS.gemini && 'geminiApiKey' in patch) {
      const next = { ...p, updatedAt: nowIso };
      if (resolvedLegacy.geminiApiKey) next.apiKey = resolvedLegacy.geminiApiKey;
      else delete next.apiKey;
      return next;
    }
    return p;
  });
}

/**
 * 从内建 Provider 槽提取向后兼容的老字段视图（当通过 /api/providers 编辑内建槽时同步写回老字段）
 */
export function extractLegacyFieldsFromBuiltinProviders(providers: ProviderProfile[]): Partial<LegacyBrainConfigFields> {
  const out: Partial<LegacyBrainConfigFields> = {};
  const byId = new Map(providers.map((p) => [p.id, p]));
  const agy = byId.get(BUILTIN_PROVIDER_IDS.antigravity);
  if (agy) out.agyPath = agy.binaryPath;

  const openai = byId.get(BUILTIN_PROVIDER_IDS.openai);
  if (openai) {
    out.openaiApiKey = openai.apiKey;
    out.openaiBaseUrl = openai.baseUrl && openai.baseUrl !== 'https://api.openai.com/v1' ? openai.baseUrl : undefined;
    out.openaiModel = openai.defaultModel;
  }

  const anthropic = byId.get(BUILTIN_PROVIDER_IDS.anthropic);
  if (anthropic) {
    out.anthropicApiKey = anthropic.apiKey;
    out.anthropicBaseUrl = anthropic.baseUrl && anthropic.baseUrl !== 'https://api.anthropic.com' ? anthropic.baseUrl : undefined;
    out.anthropicModel = anthropic.defaultModel;
  }

  const gemini = byId.get(BUILTIN_PROVIDER_IDS.gemini);
  if (gemini) {
    out.geminiApiKey = gemini.apiKey;
  }
  return out;
}

function generateProviderId(name: string, preset?: ProviderPresetId, kind?: ProviderKind): string {
  const rawSlug = (preset || name || kind || 'custom')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20) || 'custom';
  const rand = Math.random().toString(36).slice(2, 7);
  return `prov_${rawSlug}_${rand}`;
}

export function upsertProviderInList(
  current: ProviderProfile[],
  input: UpsertProviderInput,
): { provider: ProviderProfile; providers: ProviderProfile[] } {
  const nowIso = new Date().toISOString();
  const reqId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : '';
  const existingIdx = reqId ? current.findIndex((p) => p.id === reqId) : -1;
  const existing = existingIdx >= 0 ? current[existingIdx]! : null;

  const presetMeta = getPresetMeta(input.preset ?? existing?.preset);
  const kind: ProviderKind =
    input.kind && VALID_PROVIDER_KINDS.has(input.kind)
      ? input.kind
      : existing?.kind ?? presetMeta?.kind ?? 'openai_compat';

  // 不允许修改已有内建槽的 kind 破坏映射
  const finalKind: ProviderKind = existing?.builtin ? existing.kind : kind;
  const preset: ProviderPresetId | undefined =
    input.preset && VALID_PROVIDER_PRESETS.has(input.preset)
      ? input.preset
      : existing?.preset ?? presetMeta?.id;

  const name =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim().slice(0, 80)
      : existing?.name ?? presetMeta?.name ?? '';
  if (!name) throw new Error('供应商名称不能为空');

  let id = existing ? existing.id : reqId;
  if (!id) {
    id = generateProviderId(name, preset, finalKind);
    while (current.some((p) => p.id === id)) {
      id = generateProviderId(name, preset, finalKind);
    }
  } else if (!existing && !SAFE_PROVIDER_ID_RE.test(id)) {
    throw new Error(`非法供应商 ID：${id}（仅支持字母/数字/_/-，长度 ≤ 64）`);
  }

  let nextApiKey: string | undefined = existing?.apiKey;
  if (typeof input.apiKey === 'string') {
    const trimmed = input.apiKey.trim();
    if (!trimmed) {
      nextApiKey = undefined;
    } else if (existing?.apiKey && trimmed === maskSecretValue(existing.apiKey)) {
      nextApiKey = existing.apiKey;
    } else {
      nextApiKey = trimmed;
    }
  }

  let nextBaseUrl: string | undefined = existing?.baseUrl;
  if (typeof input.baseUrl === 'string') {
    nextBaseUrl = input.baseUrl.trim() ? input.baseUrl.trim().slice(0, 500) : undefined;
  } else if (!existing && presetMeta?.defaultBaseUrl) {
    nextBaseUrl = presetMeta.defaultBaseUrl;
  }

  let nextBinaryPath: string | undefined = existing?.binaryPath;
  if (typeof input.binaryPath === 'string') {
    nextBinaryPath = input.binaryPath.trim() ? input.binaryPath.trim().slice(0, 500) : undefined;
  }

  let nextAcpArgs: string[] | undefined = existing?.acpArgs;
  if (input.acpArgs !== undefined) {
    nextAcpArgs = sanitizeAcpArgs(input.acpArgs);
  } else if (!existing && presetMeta?.defaultAcpArgs?.length) {
    nextAcpArgs = [...presetMeta.defaultAcpArgs];
  }

  let nextDefaultModel: string | undefined = existing?.defaultModel;
  if (typeof input.defaultModel === 'string') {
    nextDefaultModel = input.defaultModel.trim() ? input.defaultModel.trim().slice(0, 160) : undefined;
  } else if (!existing && presetMeta?.defaultModel) {
    nextDefaultModel = presetMeta.defaultModel;
  }

  let nextModels: ProviderModelEntry[] = existing?.models ? [...existing.models] : [];
  if (input.models !== undefined) {
    const previousById = new Map(nextModels.map((model) => [model.id, model]));
    nextModels = sanitizeModelEntries(input.models).map((model) => ({ ...previousById.get(model.id), ...model }));
  } else if (!existing && presetMeta?.suggestedModels?.length) {
    nextModels = presetMeta.suggestedModels.map((m) => ({ ...m }));
  }

  let nextNotes: string | undefined = existing?.notes;
  if (typeof input.notes === 'string') {
    nextNotes = input.notes.trim() ? input.notes.trim().slice(0, 400) : undefined;
  }

  let nextCapabilities: ProviderCapability[] | undefined = existing?.capabilities;
  if (input.capabilities !== undefined) {
    nextCapabilities = sanitizeProviderCapabilities(input.capabilities);
  }

  let nextPriority: number | undefined = existing?.priority;
  if (input.priority !== undefined) {
    nextPriority = sanitizeProviderPriority(input.priority);
  }

  const nextCategory = inferCategory(finalKind, preset, nextBaseUrl, input.category ?? existing?.category);

  const nextProfile: ProviderProfile = {
    id,
    name,
    kind: finalKind,
    category: nextCategory,
    ...(preset ? { preset } : {}),
    enabled: typeof input.enabled === 'boolean' ? input.enabled : (existing ? existing.enabled : true),
    builtin: existing ? existing.builtin : false,
    ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
    ...(nextApiKey ? { apiKey: nextApiKey } : {}),
    ...(nextBinaryPath ? { binaryPath: nextBinaryPath } : {}),
    ...(nextAcpArgs ? { acpArgs: nextAcpArgs } : {}),
    ...(nextDefaultModel ? { defaultModel: nextDefaultModel } : {}),
    models: nextModels,
    ...(existing?.removedModelIds?.length ? { removedModelIds: existing.removedModelIds } : {}),
    ...(nextCapabilities ? { capabilities: nextCapabilities } : {}),
    ...(nextPriority !== undefined ? { priority: nextPriority } : {}),
    ...(nextNotes ? { notes: nextNotes } : {}),
    updatedAt: nowIso,
  };

  const nextList = [...current];
  if (existingIdx >= 0) nextList[existingIdx] = nextProfile;
  else nextList.push(nextProfile);

  return { provider: nextProfile, providers: nextList };
}

export function deleteProviderFromList(
  current: ProviderProfile[],
  id: string,
): { ok: true; providers: ProviderProfile[] } | { ok: false; status: number; error: string } {
  const idx = current.findIndex((p) => p.id === id);
  if (idx < 0) return { ok: false, status: 404, error: `供应商不存在：${id}` };
  const target = current[idx]!;
  if (target.builtin) {
    return { ok: false, status: 400, error: '核心内建供应商不可删除，可关闭其启用开关停用' };
  }
  const next = current.filter((p) => p.id !== id);
  return { ok: true, providers: next };
}

/**
 * 同步静态可用性估算（不阻塞 I/O，用于 store.getPublicConfig()）
 */
type ProviderRuntimeStatus = {
  available: boolean;
  connectionState?: PublicProviderProfile['connectionState'];
  statusDetail: string;
  latencyMs?: number;
};

export function estimateStaticProviderAvailability(profile: ProviderProfile): ProviderRuntimeStatus {
  if (!profile.enabled) return { available: false, statusDetail: '已停用' };
  if (isAcpProviderKind(profile.kind)) {
    if (profile.binaryPath && existsSync(profile.binaryPath)) {
      return { available: true, statusDetail: `已指定路径 (${profile.binaryPath})` };
    }
    return { available: false, statusDetail: '待探测本机 CLI' };
  }
  if (profile.kind === 'openai_compat') {
    const base = normalizeOpenAICompatBaseUrl(profile.baseUrl);
    if (isLocalUrl(base)) return { available: false, connectionState: 'unchecked', statusDetail: '本地服务尚未探测' };
    if (profile.apiKey?.trim()) return { available: true, connectionState: 'unchecked', statusDetail: '已配置 API Key，尚未验证连接' };
    return { available: false, statusDetail: '未填写 API Key' };
  }
  if (profile.kind === 'anthropic_api') {
    return profile.apiKey?.trim()
      ? { available: true, connectionState: 'unchecked', statusDetail: '已配置 Anthropic API Key，尚未验证连接' }
      : { available: false, statusDetail: '未填写 Anthropic API Key' };
  }
  return profile.apiKey?.trim()
    ? { available: true, connectionState: 'unchecked', statusDetail: '已配置 Gemini API Key，尚未验证连接' }
    : { available: false, statusDetail: '未填写 Gemini API Key' };
}

/**
 * 严格脱敏转换为 PublicProviderProfile（严禁包含明文 apiKey！）
 */
export function toPublicProviderProfile(
  profile: ProviderProfile,
  runtimeStatus?: ProviderRuntimeStatus & { models?: ProviderModelEntry[] },
): PublicProviderProfile {
  const status = runtimeStatus ?? estimateStaticProviderAvailability(profile);
  const removed = new Set(profile.removedModelIds);
  const models = sanitizeModelEntries((runtimeStatus?.models ?? profile.models ?? []).filter((m) => !removed.has(m.id)));
  const capabilities = inferProviderCapabilities(profile);
  const priority = sanitizeProviderPriority(profile.priority);
  return {
    id: profile.id,
    name: profile.name,
    kind: profile.kind,
    category: profile.category,
    ...(profile.preset ? { preset: profile.preset } : {}),
    enabled: profile.enabled,
    builtin: profile.builtin,
    baseUrl: profile.baseUrl ?? '',
    hasApiKey: Boolean(profile.apiKey?.trim()),
    apiKeyMasked: maskSecretValue(profile.apiKey),
    binaryPath: profile.binaryPath ?? '',
    acpArgs: profile.acpArgs ? [...profile.acpArgs] : [],
    defaultModel: profile.defaultModel ?? '',
    models,
    capabilities,
    ...(priority !== undefined ? { priority } : {}),
    notes: profile.notes ?? '',
    available: status.available,
    statusDetail: status.statusDetail,
    ...(status.connectionState ? { connectionState: status.connectionState } : {}),
    ...(typeof runtimeStatus?.latencyMs === 'number' && Number.isFinite(runtimeStatus.latencyMs) && runtimeStatus.latencyMs >= 0
      ? { latencyMs: Math.round(runtimeStatus.latencyMs) }
      : {}),
    updatedAt: profile.updatedAt,
  };
}

export function collectProviderSecrets(providers?: readonly ProviderProfile[]): string[] {
  const out: string[] = [];
  if (!providers?.length) return out;
  for (const p of providers) {
    const k = p.apiKey?.trim();
    if (k) out.push(k);
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 全局密钥清洗：清除全部 Provider 池中的明文 apiKey + 常见 Header/Query 密钥模式
 */
export function sanitizeSecretsText(text: string, secrets?: Iterable<string>): string {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  if (secrets) {
    const uniq = Array.from(new Set(Array.from(secrets).map((s) => s.trim()).filter((s) => s.length >= 4)));
    uniq.sort((a, b) => b.length - a.length);
    for (const secret of uniq) {
      if (out.includes(secret)) {
        out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]');
      }
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret && encoded.length >= 6 && out.includes(encoded)) {
        out = out.replace(new RegExp(escapeRegExp(encoded), 'g'), '[REDACTED]');
      }
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]');
  out = out.replace(/(x-api-key\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED]');
  out = out.replace(/(x-goog-api-key\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED]');
  out = out.replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  out = out.replace(/\bsk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[REDACTED]');
  return out;
}

/* ==================== 动态适配器加载、连通性探测与统一模型聚合 ==================== */

function resolveBrainModulePath(activeBrainsDir: string, filename: string): string {
  const fromActive = join(activeBrainsDir, filename);
  if (existsSync(fromActive)) return fromActive;
  const fromRepo = resolve(import.meta.dir, '..', 'grow', 'brains', filename);
  if (existsSync(fromRepo)) return fromRepo;
  return fromActive;
}

export interface InstantiateProviderAdapterDeps {
  profile: ProviderProfile;
  growDir: string;
  repoRoot: string;
  activeBrainsDir: string;
  brainVersion: number;
  tools: BrainContext['tools'];
  getGlobalConfig: () => { model?: string; effort?: EffortLevel };
  adapterOverride?: Partial<Record<BrainId, BrainAdapter>>;
}

/**
 * 为任意 ProviderProfile 构建独立隔离的 BrainAdapter 实例：
 * - HTTP 供应商直接复用 grow/brains/openai.ts / anthropic.ts / gemini.ts，传入仅绑定该供应商自身 Key/BaseURL 的 BrainContext
 * - Antigravity 复用 grow/brains/antigravity.ts
 * - 其他 ACP 引擎使用 grow/brains/acp-generic.ts
 */
export async function instantiateProviderAdapter(deps: InstantiateProviderAdapterDeps): Promise<BrainAdapter> {
  const { profile, growDir, repoRoot, activeBrainsDir, brainVersion, tools, getGlobalConfig, adapterOverride } = deps;

  // 向后兼容现有单测注入的 adapterOverride（针对 4 个核心内建槽位）
  if (adapterOverride) {
    if (profile.id === BUILTIN_PROVIDER_IDS.antigravity && adapterOverride.antigravity) return adapterOverride.antigravity;
    if (profile.id === BUILTIN_PROVIDER_IDS.openai && adapterOverride.openai) return adapterOverride.openai;
    if (profile.id === BUILTIN_PROVIDER_IDS.anthropic && adapterOverride.anthropic) return adapterOverride.anthropic;
    if (profile.id === BUILTIN_PROVIDER_IDS.gemini && adapterOverride.gemini) return adapterOverride.gemini;
  }

  const makeIsolatedContext = (): BrainContext => ({
    growDir,
    repoRoot,
    tools,
    getConfig: () => {
      const globalCfg = getGlobalConfig();
      const base = {
        providerId: profile.id,
        effort: globalCfg.effort,
        model: profile.defaultModel || globalCfg.model || '',
      };
      if (profile.kind === 'acp_antigravity') {
        return { ...base, agyPath: profile.binaryPath };
      }
      if (isGenericAcpKind(profile.kind)) {
        return { ...base, acpBinaryPath: profile.binaryPath, acpArgs: profile.acpArgs };
      }
      if (profile.kind === 'openai_compat') {
        return {
          ...base,
          openaiApiKey: profile.apiKey,
          openaiBaseUrl: profile.baseUrl || 'https://api.openai.com/v1',
          openaiModel: profile.defaultModel,
        };
      }
      if (profile.kind === 'anthropic_api') {
        return {
          ...base,
          anthropicApiKey: profile.apiKey,
          anthropicBaseUrl: profile.baseUrl || 'https://api.anthropic.com',
          anthropicModel: profile.defaultModel,
        };
      }
      return {
        ...base,
        geminiApiKey: profile.apiKey,
        geminiBaseUrl: profile.baseUrl || 'https://generativelanguage.googleapis.com',
      };
    },
  });

  const ctx = makeIsolatedContext();

  if (profile.kind === 'acp_antigravity') {
    const file = resolveBrainModulePath(activeBrainsDir, 'antigravity.ts');
    const mod = (await import(`${pathToFileURL(file).href}?v=${brainVersion}`)) as {
      createAntigravityBrain?: (c: BrainContext) => BrainAdapter;
    };
    if (typeof mod.createAntigravityBrain !== 'function') {
      throw new Error(`未找到 createAntigravityBrain 工厂函数：${file}`);
    }
    return mod.createAntigravityBrain(ctx);
  }

  if (isGenericAcpKind(profile.kind)) {
    const file = resolveBrainModulePath(activeBrainsDir, 'acp-generic.ts');
    const mod = (await import(`${pathToFileURL(file).href}?v=${brainVersion}`)) as {
      createGenericAcpBrain?: (c: BrainContext, o: Record<string, unknown>) => BrainAdapter;
    };
    if (typeof mod.createGenericAcpBrain !== 'function') {
      throw new Error(`未找到 createGenericAcpBrain 工厂函数：${file}`);
    }
    return mod.createGenericAcpBrain(ctx, {
      providerId: profile.id,
      kind: profile.kind,
      label: profile.name,
      binaryPath: profile.binaryPath,
      acpArgs: profile.acpArgs,
      defaultModel: profile.defaultModel,
      cachedModels: profile.models,
    });
  }

  if (profile.kind === 'openai_compat') {
    const file = resolveBrainModulePath(activeBrainsDir, 'openai.ts');
    const mod = (await import(`${pathToFileURL(file).href}?v=${brainVersion}`)) as {
      createOpenAIBrain?: (c: BrainContext) => BrainAdapter;
    };
    if (typeof mod.createOpenAIBrain !== 'function') {
      throw new Error(`未找到 createOpenAIBrain 工厂函数：${file}`);
    }
    return mod.createOpenAIBrain(ctx);
  }

  if (profile.kind === 'anthropic_api') {
    const file = resolveBrainModulePath(activeBrainsDir, 'anthropic.ts');
    const mod = (await import(`${pathToFileURL(file).href}?v=${brainVersion}`)) as {
      createAnthropicBrain?: (c: BrainContext) => BrainAdapter;
    };
    if (typeof mod.createAnthropicBrain !== 'function') {
      throw new Error(`未找到 createAnthropicBrain 工厂函数：${file}`);
    }
    return mod.createAnthropicBrain(ctx);
  }

  const file = resolveBrainModulePath(activeBrainsDir, 'gemini.ts');
  const mod = (await import(`${pathToFileURL(file).href}?v=${brainVersion}`)) as {
    createGeminiBrain?: (c: BrainContext) => BrainAdapter;
  };
  if (typeof mod.createGeminiBrain !== 'function') {
    throw new Error(`未找到 createGeminiBrain 工厂函数：${file}`);
  }
  return mod.createGeminiBrain(ctx);
}

export function fingerprintProviderProfile(p: ProviderProfile): string {
  const keyHash = p.apiKey ? Bun.hash(p.apiKey).toString(36) : '';
  return [
    p.id,
    p.kind,
    p.baseUrl ?? '',
    keyHash,
    p.binaryPath ?? '',
    (p.acpArgs ?? []).join('\0'),
    p.defaultModel ?? '',
  ].join('|');
}

function brainModelsToEntries(list: BrainModelInfo[]): ProviderModelEntry[] {
  const seen = new Set<string>();
  const out: ProviderModelEntry[] = [];
  for (const m of list) {
    const id = m.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: m.label?.trim() || id,
      ...(m.familyId ? { familyId: m.familyId } : {}),
      ...(m.baseLabel ? { baseLabel: m.baseLabel } : {}),
      ...(m.effort ? { effort: m.effort } : {}),
      ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
    });
  }
  return out;
}

function mergeWithDefaultModel(models: ProviderModelEntry[], defaultModel?: string): ProviderModelEntry[] {
  const def = defaultModel?.trim();
  if (!def) return models;
  if (models.length >= MAX_PROVIDER_MODELS || models.some((m) => m.id === def)) return models;
  return [{ id: def, label: def, familyId: def, baseLabel: def }, ...models];
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, outerSignal?: AbortSignal): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onOuter = () => ctrl.abort();
  if (outerSignal?.aborted) ctrl.abort();
  else outerSignal?.addEventListener('abort', onOuter, { once: true });
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuter);
  }
}

async function extractHttpErrorDetail(res: Response, secrets: string[]): Promise<string> {
  let body = '';
  try { body = await res.text(); } catch { body = ''; }
  let detail = body.slice(0, 260);
  if (body.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(body);
      if (typeof parsed?.error?.message === 'string') detail = parsed.error.message;
      else if (typeof parsed?.message === 'string') detail = parsed.message;
    } catch { /* ignore */ }
  }
  const msg = detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status} ${res.statusText}`;
  return sanitizeSecretsText(msg, secrets);
}

async function fetchOpenAIModelList(baseUrl: string, apiKey: string, timeoutMs: number, signal?: AbortSignal) {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined;
  const response = await fetchWithTimeout(`${baseUrl}/models`, { method: 'GET', headers }, timeoutMs, signal);
  if (response.status === 404 && isLocalUrl(baseUrl)) {
    const origin = new URL(baseUrl).origin;
    return fetchWithTimeout(`${origin}/api/tags`, { method: 'GET', headers }, timeoutMs, signal);
  }
  return response;
}

async function readOpenAIModelEntries(response: Response): Promise<ProviderModelEntry[]> {
  const data = await response.json() as { data?: unknown[]; models?: unknown[] } | null;
  const rows = Array.isArray(data?.data) ? data.data : data?.models;
  if (!Array.isArray(rows)) throw new Error('模型服务没有返回有效的模型列表');
  const byId = new Map<string, ProviderModelEntry>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    const id = validModelId(item.id ?? item.name);
    if (!id || byId.has(id)) continue;
    const name = item.display_name ?? item.name;
    const label = typeof name === 'string' ? name.trim() || id : id;
    const contextWindow = item.context_length ?? item.context_window;
    byId.set(id, {
      id, label, familyId: id, baseLabel: label,
      ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
    });
    if (byId.size === MAX_PROVIDER_MODELS) break;
  }
  return sanitizeModelEntries([...byId.values()]);
}

/**
 * 真实探测指定 Provider 连通性并自动拉取可用模型列表（全部报错经全池密钥清洗）
 */
export async function testProviderConnection(opts: {
  profile: ProviderProfile;
  growDir: string;
  activeBrainsDir: string;
  brainVersion: number;
  allSecrets: string[];
  getAdapter?: () => Promise<BrainAdapter>;
  signal?: AbortSignal;
}): Promise<ProviderTestResult> {
  const { profile, growDir, activeBrainsDir, brainVersion, allSecrets, getAdapter, signal } = opts;
  const secrets = [...allSecrets, ...(profile.apiKey ? [profile.apiKey] : [])];
  const t0 = performance.now();
  const latency = () => Math.max(1, Math.round(performance.now() - t0));

  try {
    if (profile.kind === 'acp_antigravity') {
      if (getAdapter) {
        const adapter = await getAdapter();
        const av = await adapter.isAvailable();
        if (!av.ok) {
          return {
            ok: false,
            latencyMs: latency(),
            detail: sanitizeSecretsText(av.reason || '未检测到 Antigravity CLI (agy.exe)', secrets),
            models: [],
          };
        }
        const discovered = brainModelsToEntries(await adapter.listModels());
        const models = mergeWithDefaultModel(discovered, profile.defaultModel);
        return {
          ok: true,
          latencyMs: latency(),
          detail: sanitizeSecretsText(
            av.detail ? `已就绪 · ${av.detail}${models.length ? `（${models.length} 个模型）` : ''}` : `已就绪（${models.length} 个模型）`,
            secrets,
          ),
          models,
        };
      }
      const file = resolveBrainModulePath(activeBrainsDir, 'antigravity.ts');
      const mod = (await import(`${pathToFileURL(file).href}?v=${brainVersion}`)) as {
        detectAgyPath?: (override?: string) => Promise<string | null>;
      };
      const found = typeof mod.detectAgyPath === 'function' ? await mod.detectAgyPath(profile.binaryPath) : null;
      if (!found) {
        return { ok: false, latencyMs: latency(), detail: '未检测到本地 Antigravity CLI (agy.exe)', models: [] };
      }
      return { ok: true, latencyMs: latency(), detail: `已检测到 ${found}`, models: profile.models ?? [] };
    }

    if (isGenericAcpKind(profile.kind)) {
      const file = resolveBrainModulePath(activeBrainsDir, 'acp-generic.ts');
      const mod = (await import(`${pathToFileURL(file).href}?v=${brainVersion}`)) as {
        probeAcpBinary?: (p: {
          kind: AcpGenericKind;
          binaryPath?: string;
          acpArgs?: string[];
          growDir: string;
        }) => Promise<{
          ok: boolean;
          binaryPath: string | null;
          version?: string;
          acpReady: boolean;
          detail: string;
          models: ProviderModelEntry[];
        }>;
      };
      if (typeof mod.probeAcpBinary !== 'function') {
        return { ok: false, latencyMs: latency(), detail: '通用 ACP 探测模块不可用', models: [] };
      }
      const res = await mod.probeAcpBinary({
        kind: profile.kind,
        binaryPath: profile.binaryPath,
        acpArgs: profile.acpArgs,
        growDir,
      });
      const models = mergeWithDefaultModel(res.models, profile.defaultModel);
      return {
        ok: res.ok,
        latencyMs: latency(),
        detail: sanitizeSecretsText(res.detail, secrets),
        models,
      };
    }

    if (profile.kind === 'openai_compat') {
      const baseUrl = normalizeOpenAICompatBaseUrl(profile.baseUrl);
      const apiKey = profile.apiKey?.trim() || '';
      const local = isLocalUrl(baseUrl);
      if (!apiKey && !local) {
        return {
          ok: false,
          latencyMs: 0,
          detail: '未填写 API Key（仅 localhost / 127.0.0.1 本地模型支持免 Key）',
          models: [],
        };
      }
      const res = await fetchOpenAIModelList(baseUrl, apiKey, 8_000, signal);
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: latency(),
          detail: await extractHttpErrorDetail(res, secrets),
          models: [],
        };
      }
      const models = await readOpenAIModelEntries(res);
      const merged = mergeWithDefaultModel(models, profile.defaultModel);
      return {
        ok: true,
        latencyMs: latency(),
        detail: merged.length > 0
          ? `连接成功，发现 ${merged.length} 个模型 (${baseUrl})`
          : `连接成功 (${baseUrl})，服务未返回模型清单，可手动填写默认模型`,
        models: merged,
      };
    }

    if (profile.kind === 'anthropic_api') {
      const apiKey = profile.apiKey?.trim() || '';
      if (!apiKey) {
        return { ok: false, latencyMs: 0, detail: '未填写 Anthropic API Key', models: [] };
      }
      const baseUrl = normalizeAnthropicCompatBaseUrl(profile.baseUrl);
      const headers: Record<string, string> = {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      };
      const res = await fetchWithTimeout(`${baseUrl}/v1/models`, { method: 'GET', headers }, 8_000, signal);
      if (res.ok) {
        const data = (await res.json()) as { data?: unknown[] };
        const rawList = Array.isArray(data?.data) ? data.data : [];
        const seen = new Set<string>();
        const models: ProviderModelEntry[] = [];
        for (const item of rawList) {
          const rec = item as Record<string, unknown>;
          const id = String(rec?.id ?? '').trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const label = String(rec?.display_name ?? id).trim() || id;
          models.push({ id, label, familyId: id, baseLabel: label });
          if (models.length >= 100) break;
        }
        const fallback = models.length > 0
          ? models
          : (getPresetMeta('anthropic')?.suggestedModels.map((m) => ({ ...m })) ?? []);
        const merged = mergeWithDefaultModel(fallback, profile.defaultModel);
        return {
          ok: true,
          latencyMs: latency(),
          detail: `连接成功，发现 ${merged.length} 个模型 (${baseUrl})`,
          models: merged,
        };
      }
      if (res.status === 404 || res.status === 405) {
        const selected = selectProviderModel(profile, undefined, 'medium');
        if (!selected) return { ok: false, latencyMs: latency(), detail: '该供应商没有已启用的模型可供连接测试', models: [] };
        const probeModel = selected.model ?? 'claude-sonnet-4-6';
        const msgRes = await fetchWithTimeout(
          `${baseUrl}/v1/messages`,
          {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: probeModel,
              max_tokens: 1,
              messages: [{ role: 'user', content: 'ping' }],
            }),
          },
          8_000,
          signal,
        );
        if (msgRes.ok) {
          const models = mergeWithDefaultModel(
            getPresetMeta('anthropic')?.suggestedModels.map((m) => ({ ...m })) ?? [],
            profile.defaultModel,
          );
          return {
            ok: true,
            latencyMs: latency(),
            detail: `Messages 接口连接正常 (${baseUrl})`,
            models,
          };
        }
        return { ok: false, latencyMs: latency(), detail: await extractHttpErrorDetail(msgRes, secrets), models: [] };
      }
      return { ok: false, latencyMs: latency(), detail: await extractHttpErrorDetail(res, secrets), models: [] };
    }

    // gemini_api
    const apiKey = profile.apiKey?.trim() || '';
    if (!apiKey) {
      return { ok: false, latencyMs: 0, detail: '未填写 Gemini API Key', models: [] };
    }
    const baseUrl = normalizeGeminiCompatBaseUrl(profile.baseUrl);
    const res = await fetchWithTimeout(
      `${baseUrl}/v1beta/models`,
      { method: 'GET', headers: { 'x-goog-api-key': apiKey } },
      8_000,
      signal,
    );
    if (!res.ok) {
      return { ok: false, latencyMs: latency(), detail: await extractHttpErrorDetail(res, secrets), models: [] };
    }
    const data = (await res.json()) as { models?: unknown[] };
    const rawList = Array.isArray(data?.models) ? data.models : [];
    const seen = new Set<string>();
    const models: ProviderModelEntry[] = [];
    for (const item of rawList) {
      const rec = item as Record<string, unknown>;
      const rawName = String(rec?.name ?? '').trim();
      const id = rawName.replace(/^models\//i, '').trim();
      if (!id || seen.has(id)) continue;
      const methods = Array.isArray(rec?.supportedGenerationMethods) ? rec.supportedGenerationMethods : null;
      if (methods && !methods.includes('generateContent')) continue;
      seen.add(id);
      const label = String(rec?.displayName ?? id).trim() || id;
      const cw = typeof rec?.inputTokenLimit === 'number' ? rec.inputTokenLimit : undefined;
      models.push({ id, label, familyId: id, baseLabel: label, ...(cw ? { contextWindow: cw } : {}) });
      if (models.length >= 100) break;
    }
    const fallback = models.length > 0
      ? models
      : (getPresetMeta('gemini')?.suggestedModels.map((m) => ({ ...m })) ?? []);
    const merged = mergeWithDefaultModel(fallback, profile.defaultModel);
    return {
      ok: true,
      latencyMs: latency(),
      detail: `连接成功，发现 ${merged.length} 个 Gemini 模型`,
      models: merged,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      latencyMs: latency(),
      detail: sanitizeSecretsText(isAbort ? '连接探测超时' : `连接失败：${rawMsg}`, secrets),
      models: [],
    };
  }
}

/**
 * 轻量运行时状态探测（用于 /api/providers 与 /api/models/unified）
 * - 默认严格控制耗时，不让单个慢速外部 CLI（如冷启动 agy models）阻塞全池接口
 */
export async function probeProviderRuntimeStatus(opts: {
  profile: ProviderProfile;
  activeBrainsDir: string;
  brainVersion: number;
  refresh: boolean;
  allSecrets: string[];
  getAdapter?: () => Promise<BrainAdapter>;
  cachedModels?: ProviderModelEntry[];
  skipSlowCliModelFetch?: boolean;
  onAsyncModelsResolved?: (models: ProviderModelEntry[]) => void;
  onProbeWarning?: (message: string) => void;
}): Promise<ProviderRuntimeStatus & { models: ProviderModelEntry[] }> {
  const {
    profile,
    activeBrainsDir,
    brainVersion,
    refresh,
    allSecrets,
    getAdapter,
    cachedModels,
    skipSlowCliModelFetch,
    onAsyncModelsResolved,
    onProbeWarning,
  } = opts;
  const secrets = [...allSecrets, ...(profile.apiKey ? [profile.apiKey] : [])];
  if (!profile.enabled) {
    return { available: false, statusDetail: '已停用', models: profile.models ?? [] };
  }

  if (profile.kind === 'acp_antigravity') {
    try {
      if (getAdapter) {
        const adapter = await getAdapter();
        const av = await adapter.isAvailable();
        const fallback = cachedModels && cachedModels.length > 0 ? cachedModels : (profile.models ?? []);
        let list: ProviderModelEntry[] = fallback;
        let modelWarning: string | undefined;
        if (av.ok && !skipSlowCliModelFetch && (refresh || fallback.length === 0)) {
          const fetchPromise = adapter
            .listModels()
            .then((raw) => {
              const entries = brainModelsToEntries(raw);
              if (entries.length > 0) onAsyncModelsResolved?.(entries);
              return entries;
            })
            .catch((err: unknown) => {
              modelWarning = sanitizeSecretsText(`获取模型列表失败：${err instanceof Error ? err.message : String(err)}`, secrets);
              onProbeWarning?.(modelWarning);
              return null;
            });
          // 软超时 1200ms：快路径（缓存/本地快速响应/测试桩）立即返回，慢路径后台回填缓存不阻塞 UI
          let timer: ReturnType<typeof setTimeout>;
          const raced = await Promise.race([
            fetchPromise,
            new Promise<null>((res) => { timer = setTimeout(() => res(null), 1_200); }),
          ]).finally(() => clearTimeout(timer));
          if (raced && raced.length > 0) list = raced;
        }
        const mergedList = mergeDiscoveredModelEntries(list, profile.models);
        const models = mergeWithDefaultModel(mergedList, profile.defaultModel);
        return {
          available: av.ok,
          statusDetail: modelWarning ?? sanitizeSecretsText(av.ok ? (av.detail || '已就绪免 Key') : (av.reason || '未检测到本地 CLI'), secrets),
          models,
        };
      }
    } catch (err) {
      return {
        available: false,
        statusDetail: sanitizeSecretsText(err instanceof Error ? err.message : String(err), secrets),
        models: profile.models ?? [],
      };
    }
  }

  if (isGenericAcpKind(profile.kind)) {
    try {
      const file = resolveBrainModulePath(activeBrainsDir, 'acp-generic.ts');
      const mod = (await import(`${pathToFileURL(file).href}?v=${brainVersion}`)) as {
        detectAcpBinary?: (p: { kind: AcpGenericKind; binaryPath?: string }) => Promise<{
          found: boolean;
          path: string | null;
          launch?: { ok: boolean; reason?: string };
        }>;
      };
      if (typeof mod.detectAcpBinary === 'function') {
        const det = await mod.detectAcpBinary({ kind: profile.kind, binaryPath: profile.binaryPath });
        const fallbackModels =
          profile.models && profile.models.length > 0
            ? profile.models
            : (getPresetMeta(profile.preset)?.suggestedModels.map((m) => ({ ...m })) ?? []);
        const models = mergeWithDefaultModel(fallbackModels, profile.defaultModel);
        if (!det.found || !det.path) {
          return { available: false, statusDetail: '未检测到本机 CLI', models };
        }
        if (det.launch && !det.launch.ok) {
          return { available: false, statusDetail: det.launch.reason || '包装脚本无法静默解壳', models };
        }
        return { available: true, statusDetail: `已就绪免 Key · ${det.path}`, models };
      }
    } catch (err) {
      return {
        available: false,
        statusDetail: sanitizeSecretsText(`本地 CLI 探测失败：${err instanceof Error ? err.message : String(err)}`, secrets),
        models: profile.models ?? [],
      };
    }
    return { available: false, statusDetail: '未检测到本机 CLI', models: profile.models ?? [] };
  }

  const baseModels = mergeWithDefaultModel(
    profile.models?.length ? profile.models : [...(getPresetMeta(profile.preset)?.suggestedModels ?? [])],
    profile.defaultModel,
  );
  const configured = estimateStaticProviderAvailability(profile);
  if (profile.kind !== 'openai_compat') return { ...configured, models: baseModels };

  const baseUrl = normalizeOpenAICompatBaseUrl(profile.baseUrl);
  const local = isLocalUrl(baseUrl);
  const apiKey = profile.apiKey?.trim() ?? '';
  if (!local && (!apiKey || !refresh)) return { ...configured, models: baseModels };

  const startedAt = performance.now();
  try {
    const res = await fetchOpenAIModelList(baseUrl, apiKey, refresh ? 2_500 : 800);
    if (!local && (res.status === 404 || res.status === 405)) {
      return { ...configured, statusDetail: '服务未提供模型列表接口', models: baseModels };
    }
    if (!res.ok) {
      return {
        available: false,
        connectionState: 'unreachable',
        statusDetail: await extractHttpErrorDetail(res, secrets),
        models: baseModels,
      };
    }
    const discovered = await readOpenAIModelEntries(res);
    return {
      available: true,
      connectionState: 'reachable',
      statusDetail: local && !apiKey ? '本地服务已连通 · 免 Key' : '模型服务已连通',
      latencyMs: Math.round(performance.now() - startedAt),
      models: discovered.length
        ? mergeWithDefaultModel(mergeDiscoveredModelEntries(discovered, profile.models), profile.defaultModel)
        : baseModels,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      connectionState: 'unreachable',
      statusDetail: sanitizeSecretsText(`连接探测失败：${detail}`, secrets),
      models: baseModels,
    };
  }
}

/**
 * 组装三分组统一模型目录（UnifiedModelsResponse）
 */
export function buildUnifiedModelsResponse(params: {
  activeProviderId: string;
  activeModelId: string;
  effort: EffortLevel;
  favoriteModels: string[];
  publicProviders: PublicProviderProfile[];
  removedModelsByProvider?: ReadonlyMap<string, readonly string[]>;
}): UnifiedModelsResponse {
  const { activeProviderId, activeModelId, effort, favoriteModels, publicProviders, removedModelsByProvider } = params;
  const models: UnifiedModelItem[] = [];
  const groups: UnifiedModelsResponse['groups'] = {
    acp_local: [],
    api_cloud: [],
    local_llm: [],
  };

  const favSet = new Set(favoriteModels);
  for (const prov of publicProviders) {
    if (!prov.enabled) continue;
    const brain = providerKindToBrainId(prov.kind);
    const requiresKey = !isAcpProviderKind(prov.kind) && prov.category !== 'local_llm' && !isLocalUrl(prov.baseUrl);
    const removed = new Set(removedModelsByProvider?.get(prov.id));
    let entries = prov.models;
    if (!entries.length && prov.defaultModel) {
      entries = [{ id: prov.defaultModel, label: prov.defaultModel }];
    }
    if (!entries.length) {
      const presetSuggested = getPresetMeta(prov.preset)?.suggestedModels ?? [];
      if (presetSuggested.length > 0) entries = presetSuggested;
    }
    // 即使尚无具体模型（如未检测到本机 CLI 或未填写默认模型），也至少给一个占位引导条目，方便 UI 呈现该供应商并引导配置
    if (!entries.length && removed.size === 0) {
      entries = [{ id: prov.defaultModel || 'default', label: `${prov.name} (默认)` }];
    }

    const seen = new Set<string>();
    for (const m of entries) {
      const mid = m.id.trim();
      if (!mid || seen.has(mid)) continue;
      seen.add(mid);
      if (m.enabled === false || removed.has(mid)) continue;
      const modality = inferModelModality(m);
      // 统一对话模型选择器（底栏 / Bot 大脑）仅展示对话模型，图像模型在「设置 → 模型供应商 → 图像」与智能路由中配置
      if (modality === 'image') continue;
      const isStarred =
        m.starred ?? (favSet.has(mid) ||
        favSet.has(`${prov.id}::${mid}`) ||
        Boolean(m.familyId && favSet.has(m.familyId)));
      const item: UnifiedModelItem = {
        key: `${prov.id}::${mid}`,
        providerId: prov.id,
        providerName: prov.name,
        providerKind: prov.kind,
        category: prov.category,
        brain,
        modelId: mid,
        label: m.label || mid,
        ...(m.familyId ? { familyId: m.familyId } : {}),
        ...(m.baseLabel ? { baseLabel: m.baseLabel } : {}),
        ...(m.effort ? { effort: m.effort } : {}),
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        enabled: true,
        ...(m.starred !== undefined || isStarred ? { starred: isStarred } : {}),
        ...(m.tags?.length ? { tags: [...m.tags] } : {}),
        ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
        available: prov.available,
        requiresKey,
        ...(prov.defaultModel && mid === prov.defaultModel ? { isDefault: true } : {}),
      };
      models.push(item);
      if (prov.category === 'acp_local') groups.acp_local.push(item);
      else if (prov.category === 'local_llm') groups.local_llm.push(item);
      else groups.api_cloud.push(item);
    }
  }

  const activeProvider = publicProviders.find((provider) => provider.id === activeProviderId);
  const selection = activeProvider && selectProviderModel({
    ...activeProvider,
    removedModelIds: [...(removedModelsByProvider?.get(activeProviderId) ?? [])],
  }, activeModelId, effort);
  return {
    activeProviderId,
    activeModelId: selection?.model ?? '',
    effort,
    favoriteModels: [...favoriteModels],
    providers: publicProviders,
    models,
    groups,
  };
}
