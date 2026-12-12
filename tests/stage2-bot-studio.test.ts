import { describe, expect, test } from 'bun:test';
import {
  AGENT_ACCENT_TINTS,
  ROBOT_PRESETS,
  SPIRIT_PRESETS,
  agentToLegacyAvatarVariant,
  cronToDailyTime,
  dailyTimeToCron,
  formatRawModelId,
  getAgentDisplayModelLabel,
  getAgentFallbackBadgeText,
  getAgentShortModelLabel,
  isDailyCron,
  resolveAgentForCanvasNode,
  resolveScheduleForSave,
  sortAgentsForStudio,
} from '../grow/ui/src/canvas/botVisuals';
import { normalizeCanvasNode } from '../grow/ui/src/canvas/types';
import { buildSanitizedBlueprint, parseBlueprintJson } from '../grow/ui/src/lib/spaces';
import type { AgentProfile, UnifiedModelsResponse } from '../grow/ui/src/lib/types';

function makeAgent(overrides: Partial<AgentProfile> = {}): AgentProfile {
  const id = overrides.id ?? 'builder';
  return {
    id,
    name: overrides.name ?? '造物 Bot',
    role: overrides.role ?? '白板实时生长',
    tagline: overrides.tagline ?? '白板实时生长 · 专属造物伙伴',
    description: overrides.description ?? '白板实时生长',
    brain: overrides.brain ?? 'antigravity',
    providerId: overrides.providerId ?? 'builtin_antigravity',
    model: overrides.model ?? 'gemini-4-neon-high',
    systemPrompt: overrides.systemPrompt ?? '简洁直给',
    enabled: overrides.enabled ?? true,
    builtin: overrides.builtin ?? true,
    avatarKind: overrides.avatarKind ?? 'custom_media',
    avatarPreset: overrides.avatarPreset ?? 'sketch_maker',
    accentTint: overrides.accentTint ?? 'sage_green',
    breathingMotion: overrides.breathingMotion ?? true,
    memoryIsolated: overrides.memoryIsolated ?? true,
    memoryScopeKey: overrides.memoryScopeKey ?? `bot:${id}`,
    capabilities: overrides.capabilities ?? {
      canvasGrow: true,
      memorySearch: true,
      scheduledCheck: false,
    },
    schedule: overrides.schedule ?? {
      enabled: false,
      cron: '0 9 * * *',
      label: '每天 09:00',
    },
    ...overrides,
  };
}

describe('stage2 Bot studio visuals & canvas synchronization helpers', () => {
  test('provides 6 Morandi accent tints and 4 robot / 4 spirit presets', () => {
    expect(AGENT_ACCENT_TINTS.map((t) => t.id)).toEqual([
      'mist_blue',
      'sage_green',
      'warm_sand',
      'pale_lavender',
      'cool_gray',
      'pure_white',
    ]);
    expect(ROBOT_PRESETS.length).toBe(4);
    expect(SPIRIT_PRESETS.length).toBe(4);
  });

  test('sorts builtin bots into 图 2 visual roster order while preserving custom bots after', () => {
    const raw = [
      makeAgent({ id: 'architect', name: '规划 Bot' }),
      makeAgent({ id: 'builder', name: '造物 Bot' }),
      makeAgent({ id: 'critic', name: '审查 Bot' }),
      makeAgent({ id: 'researcher', name: '情报 Bot' }),
      makeAgent({ id: 'custom_1', name: '灵感 Bot', builtin: false }),
    ];
    expect(sortAgentsForStudio(raw).map((a) => a.id)).toEqual([
      'builder',
      'architect',
      'researcher',
      'critic',
      'custom_1',
    ]);
  });

  test('resolves legacy canvas bot node aliases (coder/plan/intel/review) to live AgentProfiles', () => {
    const agents = [
      makeAgent({ id: 'architect', name: '规划 Bot' }),
      makeAgent({ id: 'builder', name: '造物 Bot' }),
      makeAgent({ id: 'researcher', name: '情报 Bot' }),
      makeAgent({ id: 'critic', name: '审查 Bot' }),
    ];
    expect(resolveAgentForCanvasNode({ agentId: 'coder', title: '造物 Bot' }, agents)?.id).toBe('builder');
    expect(resolveAgentForCanvasNode({ agentId: 'plan', title: '规划 Bot' }, agents)?.id).toBe('architect');
    expect(resolveAgentForCanvasNode({ agentId: 'intel', title: '情报 Bot' }, agents)?.id).toBe('researcher');
    expect(resolveAgentForCanvasNode({ agentId: 'reviewer', title: '审查 Bot' }, agents)?.id).toBe('critic');
    expect(resolveAgentForCanvasNode({ agentId: 'builder', title: '旧标题' }, agents)?.id).toBe('builder');
  });

  test('formats model labels, fallback badges, and daily cron round-trip cleanly', () => {
    const unified: UnifiedModelsResponse = {
      activeProviderId: 'builtin_antigravity',
      activeModelId: 'gemini-4-neon-high',
      effort: 'high',
      favoriteModels: [],
      providers: [
        {
          id: 'builtin_antigravity',
          name: 'Antigravity CLI',
          kind: 'acp_antigravity',
          category: 'acp_local',
          enabled: true,
          builtin: true,
          baseUrl: '',
          hasApiKey: false,
          apiKeyMasked: '',
          binaryPath: '',
          acpArgs: ['acp'],
          defaultModel: 'gemini-4-neon-high',
          models: [],
          notes: '',
          available: true,
          statusDetail: 'ok',
          updatedAt: new Date().toISOString(),
        },
        {
          id: 'builtin_anthropic',
          name: 'Anthropic Claude',
          kind: 'anthropic_api',
          category: 'api_cloud',
          enabled: true,
          builtin: true,
          baseUrl: 'https://api.anthropic.com',
          hasApiKey: true,
          apiKeyMasked: 'sk-a...1234',
          binaryPath: '',
          acpArgs: [],
          defaultModel: 'claude-sonnet-4-6',
          models: [],
          notes: '',
          available: true,
          statusDetail: 'ok',
          updatedAt: new Date().toISOString(),
        },
      ],
      models: [
        {
          key: 'builtin_antigravity::gemini-4-neon-high',
          providerId: 'builtin_antigravity',
          providerName: 'Antigravity CLI',
          providerKind: 'acp_antigravity',
          category: 'acp_local',
          brain: 'antigravity',
          modelId: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon',
          baseLabel: 'Gemini 4 Neon',
          available: true,
          requiresKey: false,
        },
      ],
      groups: { acp_local: [], api_cloud: [], local_llm: [] },
    };

    const maker = makeAgent({
      id: 'builder',
      providerId: 'builtin_antigravity',
      model: 'gemini-4-neon-high',
      fallbackProviderId: 'builtin_anthropic',
      fallbackModel: 'claude-sonnet-4-6',
    });

    expect(getAgentShortModelLabel(maker, unified)).toBe('Gemini');
    expect(getAgentDisplayModelLabel(maker, unified)).toBe('Gemini 4 Neon');
    expect(getAgentFallbackBadgeText(maker, unified)).toBe('自动回退 Claude');
    expect(formatRawModelId('claude-opus-5-5-high')).toBe('Claude Opus 5 5');

    const { cron, label } = dailyTimeToCron('08:30');
    expect(cron).toBe('30 8 * * *');
    expect(label).toBe('每天 08:30');
    expect(cronToDailyTime(cron)).toBe('08:30');
    expect(isDailyCron('30 8 * * *')).toBe(true);
    expect(isDailyCron('*/30 * * * *')).toBe(false);

    // 审计回归：未修改频率时必须完整保留合法的非每日间隔 cron，仅显式修改时间才重编码
    expect(
      resolveScheduleForSave({
        originalCron: '*/30 * * * *',
        originalLabel: '每 30 分钟',
        timeDraft: '09:00',
        timeDirty: false,
      })
    ).toEqual({ cron: '*/30 * * * *', label: '每 30 分钟' });
    expect(
      resolveScheduleForSave({
        originalCron: '*/30 * * * *',
        originalLabel: '每 30 分钟',
        timeDraft: '08:15',
        timeDirty: true,
      })
    ).toEqual({ cron: '15 8 * * *', label: '每天 08:15' });

    expect(agentToLegacyAvatarVariant({ avatarKind: 'dynamic_spirit', avatarPreset: 'spirit_shield' })).toBe('shield');
  });

  test('normalizeCanvasNode and blueprint sanitize preserve valid /api/blobs avatars and strip data: base64', () => {
    const validHash = 'a'.repeat(64);
    const validUrl = `/api/blobs/${validHash}`;
    const validNode = normalizeCanvasNode({
      id: 'bot_1',
      kind: 'bot_card',
      title: '造物 Bot',
      subtitle: '白板实时生长',
      avatarVariant: 'sketch',
      avatarKind: 'custom_media',
      avatarBlobUrl: validUrl,
      accentTint: 'sage_green',
      breathingMotion: true,
      providerLabel: 'Gemini',
      botStatus: 'idle',
      sessionId: '',
      x: 100,
      y: 100,
      w: 318,
      h: 156,
    });
    expect(validNode?.kind).toBe('bot_card');
    if (validNode?.kind === 'bot_card') {
      expect(validNode.avatarBlobUrl).toBe(validUrl);
      expect(validNode.accentTint).toBe('sage_green');
    }

    const base64Node = normalizeCanvasNode({
      id: 'bot_bad',
      kind: 'bot_card',
      title: '恶意图',
      subtitle: 'test',
      avatarVariant: 'sketch',
      avatarBlobUrl: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+',
      x: 10,
      y: 10,
      w: 300,
      h: 150,
    });
    expect(base64Node?.kind).toBe('bot_card');
    if (base64Node?.kind === 'bot_card') {
      expect(base64Node.avatarBlobUrl).toBeUndefined();
    }

    // Blueprint round-trip preserves valid /api/blobs avatar and strips running state
    const bp = buildSanitizedBlueprint({
      spaceName: '主空间',
      nodes: validNode ? [validNode] : [],
      wires: [],
    });
    const parsed = parseBlueprintJson(JSON.stringify(bp));
    const reNode = parsed.nodes[0];
    expect(reNode?.kind).toBe('bot_card');
    if (reNode?.kind === 'bot_card') {
      expect(reNode.avatarBlobUrl).toBe(validUrl);
      expect(reNode.botStatus).toBe('idle');
    }
  });
});
