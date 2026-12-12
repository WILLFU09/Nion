import { existsSync, readFileSync } from 'node:fs';
import { brainIdToBuiltinProviderId, BUILTIN_PROVIDER_IDS } from './providers';
import { validateSchedule, type JobSchedule } from './scheduler';
import { atomicWriteFile, type BrainId, type EffortLevel, type WorkspacePaths } from './store';

const VALID_AGENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const VALID_BRAINS = new Set<BrainId>(['antigravity', 'gemini', 'openai', 'anthropic']);
const AVATAR_KINDS = new Set<AgentAvatarKind>(['animated_robot', 'custom_media', 'ai_generated', 'dynamic_spirit']);
const ACCENT_TINTS = new Set<AgentAccentTint>(['mist_blue', 'sage_green', 'warm_sand', 'pale_lavender', 'cool_gray', 'pure_white']);
const EFFORTS = new Set<EffortLevel>(['low', 'medium', 'high', 'xhigh']);
const AGENTS_CONFIG_VERSION = 3;

const RETIRED_LEGACY_BUILTIN_NAMES: Record<string, ReadonlySet<string>> = {
  architect: new Set(['规划 Bot', '架构与规划官']),
  critic: new Set(['审查 Bot', '毒舌挑刺与审查官']),
  researcher: new Set(['情报 Bot', '资料与情报分析员']),
};

export type AgentAvatarKind = 'animated_robot' | 'custom_media' | 'ai_generated' | 'dynamic_spirit';
export type AgentAccentTint = 'mist_blue' | 'sage_green' | 'warm_sand' | 'pale_lavender' | 'cool_gray' | 'pure_white';

export interface AgentCapabilities {
  canvasGrow: boolean;
  memorySearch: boolean;
  scheduledCheck: boolean;
}

export interface AgentScheduleConfig {
  enabled: boolean;
  cron: string;
  label: string;
  prompt?: string;
  jobId?: string;
}

export interface AgentProfile {
  id: string;
  name: string;
  role: string;
  tagline: string;
  description: string;
  brain: BrainId;
  providerId?: string;
  model: string;
  effort?: EffortLevel;
  fallbackProviderId?: string;
  fallbackModel?: string;
  systemPrompt: string;
  avatarKind: AgentAvatarKind;
  avatarPreset: string;
  avatarBlobUrl?: string;
  accentTint: AgentAccentTint;
  breathingMotion: boolean;
  memoryIsolated: boolean;
  memoryScopeKey: string;
  capabilities: AgentCapabilities;
  schedule: AgentScheduleConfig;
  enabled: boolean;
  builtin: boolean;
}

export interface UpdateAgentInput extends Partial<Omit<AgentProfile, 'id' | 'builtin' | 'capabilities' | 'schedule' | 'effort'>> {
  effort?: EffortLevel | '';
  capabilities?: Partial<AgentCapabilities>;
  schedule?: Partial<AgentScheduleConfig>;
}

export interface CreateAgentInput extends UpdateAgentInput {
  id?: string;
  name: string;
  systemPrompt: string;
}

const DEFAULT_CAPABILITIES: AgentCapabilities = { canvasGrow: false, memorySearch: true, scheduledCheck: false };
const DEFAULT_SCHEDULE: AgentScheduleConfig = { enabled: false, cron: '0 9 * * *', label: '每天 09:00', prompt: '' };

export const BUILTIN_AGENTS: readonly AgentProfile[] = [
  {
    id: 'builder',
    name: '我的 Bot',
    role: '白板实时生长',
    tagline: '白板实时生长 · 专属 AI 伙伴',
    description: '白板实时生长',
    brain: 'antigravity',
    providerId: BUILTIN_PROVIDER_IDS.antigravity,
    model: 'gemini-4-neon-high',
    fallbackProviderId: BUILTIN_PROVIDER_IDS.anthropic,
    fallbackModel: 'claude-sonnet-4-6',
    systemPrompt:
      '简洁直给、处女座美学洁癖，优先给出可交互结果而非长篇大论。专注高质量 React / TypeScript / Tailwind 实现与 Apple 级克制微动效细节，在白板上实时生长出直接可用的活组件。',
    avatarKind: 'custom_media',
    avatarPreset: 'sketch_maker',
    accentTint: 'sage_green',
    breathingMotion: true,
    memoryIsolated: true,
    memoryScopeKey: 'bot:builder',
    capabilities: { ...DEFAULT_CAPABILITIES, canvasGrow: true },
    schedule: { ...DEFAULT_SCHEDULE, prompt: '汇总今日白板生长与待完成组件进度，输出简洁巡检摘要。' },
    enabled: true,
    builtin: true,
  },
];

export function isValidAvatarBlobUrl(url: string): boolean {
  return typeof url === 'string' && url.length === '/api/blobs/'.length + 64 && /^\/api\/blobs\/[a-f0-9]{64}$/.test(url);
}

export function parseAgentCronToJobSchedule(cron: string): { schedule: JobSchedule; label: string; normalizedCron: string } {
  const spec = typeof cron === 'string' ? cron.trim().replace(/\s+/g, ' ') : '';
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(spec);
  if (daily) {
    const minute = Number(daily[1]);
    const hour = Number(daily[2]);
    if (minute > 59 || hour > 23) throw new Error('定时巡检 Cron 的小时须为 0～23，分钟须为 0～59');
    const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    return { schedule: { kind: 'daily', time }, label: `每天 ${time}`, normalizedCron: `${minute} ${hour} * * *` };
  }
  const interval = /^\*\/(\d+) \* \* \* \*$/.exec(spec);
  if (interval) {
    const everyMinutes = Number(interval[1]);
    if (!Number.isSafeInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > 43_200) {
      throw new Error('定时巡检 Cron 的间隔须在 1～43200 分钟之间');
    }
    return {
      schedule: { kind: 'interval', everyMinutes },
      label: `每 ${everyMinutes} 分钟`,
      normalizedCron: `*/${everyMinutes} * * * *`,
    };
  }
  throw new Error('定时巡检 Cron 仅支持每日（如 0 9 * * *）或固定分钟间隔（如 */30 * * * *）');
}

function normalizeBrain(raw: unknown, fallback: BrainId = 'antigravity'): BrainId {
  return typeof raw === 'string' && VALID_BRAINS.has(raw as BrainId) ? (raw as BrainId) : fallback;
}

function cleanText(value: unknown, maxLength: number, fallback = ''): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : fallback;
}

function sanitizeAgent(raw: unknown, legacy = false): AgentProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<AgentProfile>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const name = cleanText(r.name, 48);
  if (!VALID_AGENT_ID_RE.test(id) || !name) return null;

  const brain = normalizeBrain(r.brain);
  const role = cleanText(r.role, 48) || '专家助手';
  const description = cleanText(r.description, 200);
  const defaults = r.builtin ? BUILTIN_AGENTS.find((agent) => agent.id === id) : undefined;
  const scheduleDefaults = defaults?.schedule ?? DEFAULT_SCHEDULE;
  const capabilityDefaults = defaults?.capabilities ?? DEFAULT_CAPABILITIES;
  return {
    id,
    name,
    role,
    description,
    tagline: cleanText(r.tagline, 200) || description || role,
    brain,
    providerId: cleanText(r.providerId, 64) || (legacy && r.providerId === undefined ? brainIdToBuiltinProviderId(brain) : undefined),
    model: cleanText(r.model, 160),
    effort: r.effort && EFFORTS.has(r.effort) ? r.effort : undefined,
    fallbackProviderId: cleanText(r.fallbackProviderId, 64, legacy ? defaults?.fallbackProviderId : undefined) || undefined,
    fallbackModel: cleanText(r.fallbackModel, 160, legacy ? defaults?.fallbackModel : undefined) || undefined,
    systemPrompt: cleanText(r.systemPrompt, 4000),
    avatarKind: r.avatarKind && AVATAR_KINDS.has(r.avatarKind) ? r.avatarKind : defaults?.avatarKind ?? 'animated_robot',
    avatarPreset: cleanText(r.avatarPreset, 64) || defaults?.avatarPreset || 'robot_mist',
    avatarBlobUrl: r.avatarBlobUrl && isValidAvatarBlobUrl(r.avatarBlobUrl) ? r.avatarBlobUrl : undefined,
    accentTint: r.accentTint && ACCENT_TINTS.has(r.accentTint) ? r.accentTint : defaults?.accentTint ?? 'cool_gray',
    breathingMotion: r.breathingMotion !== false,
    memoryIsolated: r.memoryIsolated !== false,
    memoryScopeKey: `bot:${id}`,
    capabilities: {
      canvasGrow: typeof r.capabilities?.canvasGrow === 'boolean' ? r.capabilities.canvasGrow : capabilityDefaults.canvasGrow,
      memorySearch: typeof r.capabilities?.memorySearch === 'boolean' ? r.capabilities.memorySearch : capabilityDefaults.memorySearch,
      scheduledCheck: typeof r.capabilities?.scheduledCheck === 'boolean' ? r.capabilities.scheduledCheck : capabilityDefaults.scheduledCheck,
    },
    schedule: {
      enabled: r.schedule?.enabled === true,
      cron: cleanText(r.schedule?.cron, 80) || scheduleDefaults.cron,
      label: cleanText(r.schedule?.label, 80) || scheduleDefaults.label,
      prompt: cleanText(r.schedule?.prompt, 4000, scheduleDefaults.prompt),
      jobId: cleanText(r.schedule?.jobId, 80) || undefined,
    },
    enabled: r.enabled !== false,
    builtin: Boolean(r.builtin),
  };
}

function validateAgentInput(input: UpdateAgentInput, agent: AgentProfile): void {
  if (input.avatarBlobUrl !== undefined && input.avatarBlobUrl !== '' && !isValidAvatarBlobUrl(input.avatarBlobUrl)) {
    throw new Error('Bot 头像地址必须为本地附件地址 /api/blobs/<64 位哈希>');
  }
  if (input.schedule?.cron !== undefined || (agent.capabilities.scheduledCheck && agent.schedule.enabled)) {
    const parsed = parseAgentCronToJobSchedule(input.schedule?.cron ?? agent.schedule.cron);
    if (agent.capabilities.scheduledCheck && agent.schedule.enabled) validateSchedule(parsed.schedule, 'brain_prompt');
    agent.schedule.cron = parsed.normalizedCron;
    agent.schedule.label = parsed.label;
  }
}

export function createAgentStore(paths: WorkspacePaths) {
  function writeAll(agents: readonly AgentProfile[]): void {
    atomicWriteFile(paths.agentsConfigPath, JSON.stringify({ version: AGENTS_CONFIG_VERSION, agents }, null, 2));
  }

  function seed(): AgentProfile[] {
    const seeded = BUILTIN_AGENTS.map((agent) => structuredClone(agent));
    writeAll(seeded);
    return seeded;
  }

  function readAll(): AgentProfile[] {
    if (!existsSync(paths.agentsConfigPath)) return seed();
    const parsed: unknown = JSON.parse(readFileSync(paths.agentsConfigPath, 'utf8'));
    const config = parsed as { version?: number; agents?: unknown[] } | null;
    const rawList = Array.isArray(parsed) ? parsed : config?.agents;
    if (!Array.isArray(rawList)) throw new Error('Bot 配置格式无效，无法读取角色列表');
    if (typeof config?.version === 'number' && config.version > AGENTS_CONFIG_VERSION) {
      throw new Error('Bot 配置版本高于当前内核支持的版本');
    }
    const version = typeof config?.version === 'number' ? config.version : 1;
    const legacyV1 = version < 2;
    const needsUpgrade = version < AGENTS_CONFIG_VERSION;
    const list: AgentProfile[] = [];
    const seen = new Set<string>();
    for (const item of rawList) {
      const clean = sanitizeAgent(item, legacyV1);
      if (!clean || seen.has(clean.id)) continue;

      if (needsUpgrade) {
        const retiredNames = RETIRED_LEGACY_BUILTIN_NAMES[clean.id];
        if (clean.builtin && retiredNames) {
          const untouched =
            !clean.avatarBlobUrl &&
            !clean.schedule.enabled &&
            retiredNames.has(clean.name);
          if (untouched) continue;
          // 用户曾深度定制过该旧角色：无损保留为普通自定义 Bot
          clean.builtin = false;
        }
        if (clean.id === 'builder' && clean.builtin) {
          if (clean.name === '造物 Bot') {
            clean.name = '我的 Bot';
          }
          if (clean.tagline === '白板实时生长 · 专属造物伙伴') {
            clean.tagline = '白板实时生长 · 专属 AI 伙伴';
          }
        }
      }

      seen.add(clean.id);
      list.push(clean);
    }
    if (list.length === 0 && needsUpgrade) return seed();
    if (needsUpgrade) writeAll(list);
    return list;
  }

  function create(input: CreateAgentInput): AgentProfile {
    const name = cleanText(input.name, 48);
    const systemPrompt = cleanText(input.systemPrompt, 4000);
    if (!name) throw new Error('Agent 名称不能为空');
    if (!systemPrompt) throw new Error('Agent 系统提示词不能为空');

    const id = (typeof input.id === 'string' && input.id.trim()) || `agent_${crypto.randomUUID()}`;
    if (!VALID_AGENT_ID_RE.test(id)) {
      throw new Error(`非法 Agent ID：${id}（仅支持字母/数字/_/-，长度 ≤ 48）`);
    }
    const cur = readAll();
    if (cur.some((a) => a.id === id)) throw new Error(`Agent ID 已存在：${id}`);

    const created = sanitizeAgent({
      ...input,
      id,
      name,
      role: cleanText(input.role, 48) || '自定义专家',
      systemPrompt,
      providerId: input.providerId ?? (input.brain ? brainIdToBuiltinProviderId(normalizeBrain(input.brain)) : undefined),
      builtin: false,
    })!;
    validateAgentInput(input, created);
    writeAll([...cur, created]);
    return created;
  }

  return {
    list: readAll,
    get(id: string): AgentProfile | null {
      const cleanId = typeof id === 'string' ? id.trim() : '';
      return readAll().find((a) => a.id === cleanId) ?? null;
    },
    create,
    update(id: string, patch: UpdateAgentInput): AgentProfile | null {
      const cur = readAll();
      const idx = cur.findIndex((a) => a.id === id);
      if (idx < 0) return null;
      const prev = cur[idx]!;
      const brain = normalizeBrain(patch.brain, prev.brain);
      const providerId = patch.providerId ?? (brain !== prev.brain &&
        (!prev.providerId || prev.providerId === brainIdToBuiltinProviderId(prev.brain))
        ? brainIdToBuiltinProviderId(brain)
        : prev.providerId);
      const next = sanitizeAgent({
        ...prev,
        ...patch,
        id: prev.id,
        builtin: prev.builtin,
        name: cleanText(patch.name, 48) || prev.name,
        role: cleanText(patch.role, 48) || prev.role,
        systemPrompt: cleanText(patch.systemPrompt, 4000) || prev.systemPrompt,
        brain,
        providerId,
        capabilities: { ...prev.capabilities, ...patch.capabilities },
        schedule: { ...prev.schedule, ...patch.schedule },
      })!;
      validateAgentInput(patch, next);
      cur[idx] = next;
      writeAll(cur);
      return next;
    },
    duplicate(sourceId: string, overrideName?: string): AgentProfile | null {
      const source = readAll().find((agent) => agent.id === sourceId);
      if (!source) return null;
      return create({
        ...source,
        id: undefined,
        providerId: source.providerId ?? '',
        name: cleanText(overrideName, 48) || `${source.name.slice(0, 45)} 副本`,
        enabled: true,
        schedule: { ...source.schedule, enabled: false, jobId: undefined },
      });
    },
    remove(id: string, opts: { reset?: boolean } = {}): { deleted: boolean; reset?: boolean; agent?: AgentProfile } {
      const cur = readAll();
      const idx = cur.findIndex((a) => a.id === id);
      if (idx < 0) return { deleted: false };
      const target = cur[idx]!;
      if (target.builtin) {
        const defaultDef = BUILTIN_AGENTS.find((b) => b.id === id);
        if (opts.reset && defaultDef) {
          cur[idx] = structuredClone(defaultDef);
          writeAll(cur);
          return { deleted: false, reset: true, agent: cur[idx]! };
        }
        cur[idx] = { ...target, enabled: false };
        writeAll(cur);
        return { deleted: false, reset: false, agent: cur[idx]! };
      }
      cur.splice(idx, 1);
      writeAll(cur);
      return { deleted: true };
    },
    resolveTeam(agentIds?: string[]): AgentProfile[] {
      const all = readAll();
      if (Array.isArray(agentIds) && agentIds.length > 0) {
        const picked: AgentProfile[] = [];
        const seen = new Set<string>();
        for (const id of agentIds) {
          if (typeof id !== 'string' || seen.has(id)) continue;
          const found = all.find((a) => a.id === id);
          if (found) {
            seen.add(id);
            picked.push(found);
          }
          if (picked.length >= 5) break;
        }
        if (picked.length > 0) return picked;
      }
      const enabled = all.filter((a) => a.enabled);
      if (enabled.length === 0) return all.slice(0, 2);
      const nonBuilder = enabled.filter((a) => a.id !== 'builder');
      return (nonBuilder.length >= 2 ? nonBuilder : enabled).slice(0, 3);
    },
  };
}

export type AgentStore = ReturnType<typeof createAgentStore>;
