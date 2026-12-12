import React, { useEffect, useId, useState } from 'react';
import type {
  AgentAccentTint,
  AgentAvatarKind,
  AgentProfile,
  UnifiedModelsResponse,
} from '../lib/types';
import type { BotAvatarVariant, BotCardNode } from './types';

/* ==================== 6 档低饱和莫兰迪色晕元数据（对齐图 2） ==================== */

export interface AccentTintOption {
  id: AgentAccentTint;
  label: string;
  swatchColor: string;
  swatchBorder: string;
  cssVarBg: string;
  cssVarRing: string;
}

export const AGENT_ACCENT_TINTS: readonly AccentTintOption[] = [
  {
    id: 'mist_blue',
    label: '雾蓝',
    swatchColor: '#C9DCEF',
    swatchBorder: 'rgba(122, 158, 194, 0.45)',
    cssVarBg: 'var(--bot-tint-mist-blue-bg)',
    cssVarRing: 'var(--bot-tint-mist-blue-ring)',
  },
  {
    id: 'sage_green',
    label: '鼠尾草绿',
    swatchColor: '#C8DEC9',
    swatchBorder: 'rgba(118, 160, 122, 0.45)',
    cssVarBg: 'var(--bot-tint-sage-green-bg)',
    cssVarRing: 'var(--bot-tint-sage-green-ring)',
  },
  {
    id: 'warm_sand',
    label: '暖砂',
    swatchColor: '#E5D1B4',
    swatchBorder: 'rgba(176, 144, 102, 0.45)',
    cssVarBg: 'var(--bot-tint-warm-sand-bg)',
    cssVarRing: 'var(--bot-tint-warm-sand-ring)',
  },
  {
    id: 'pale_lavender',
    label: '淡薰衣草',
    swatchColor: '#D6CEEE',
    swatchBorder: 'rgba(146, 132, 196, 0.45)',
    cssVarBg: 'var(--bot-tint-pale-lavender-bg)',
    cssVarRing: 'var(--bot-tint-pale-lavender-ring)',
  },
  {
    id: 'cool_gray',
    label: '冷灰',
    swatchColor: '#CFD5DD',
    swatchBorder: 'rgba(130, 140, 154, 0.45)',
    cssVarBg: 'var(--bot-tint-cool-gray-bg)',
    cssVarRing: 'var(--bot-tint-cool-gray-ring)',
  },
  {
    id: 'pure_white',
    label: '纯白',
    swatchColor: '#FFFFFF',
    swatchBorder: 'rgba(29, 29, 31, 0.16)',
    cssVarBg: 'var(--bot-tint-pure-white-bg)',
    cssVarRing: 'var(--bot-tint-pure-white-ring)',
  },
] as const;

export const ROBOT_PRESETS = [
  { id: 'robot_mist', label: '瓷白小机' },
  { id: 'robot_porcelain', label: '领航微笑' },
  { id: 'robot_sand', label: '工坊护目' },
  { id: 'robot_slate', label: '静谧扫描' },
] as const;

export const SPIRIT_PRESETS = [
  { id: 'spirit_orb', label: '星环灵体' },
  { id: 'spirit_shield', label: '守护徽章' },
  { id: 'spirit_prism', label: '青瓷棱镜' },
  { id: 'spirit_wave', label: '极光涟漪' },
] as const;

export function getAccentTintMeta(tint?: AgentAccentTint): AccentTintOption {
  return AGENT_ACCENT_TINTS.find((t) => t.id === tint) ?? AGENT_ACCENT_TINTS[0]!;
}

/* ==================== 排序、旧节点映射与模型标签精炼 ==================== */

const STUDIO_BUILTIN_ORDER: readonly string[] = ['builder', 'architect', 'researcher', 'critic'];

export function sortAgentsForStudio(agents: readonly AgentProfile[]): AgentProfile[] {
  const rank = new Map<string, number>(STUDIO_BUILTIN_ORDER.map((id, idx) => [id, idx]));
  return [...agents].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id)! : 100;
    const rb = rank.has(b.id) ? rank.get(b.id)! : 100;
    if (ra !== rb) return ra - rb;
    return 0;
  });
}

const LEGACY_AGENT_ID_ALIASES: Record<string, string> = {
  coder: 'builder',
  maker: 'builder',
  plan: 'architect',
  intel: 'researcher',
  review: 'critic',
  reviewer: 'critic',
};

export function resolveAgentForCanvasNode(
  node: Pick<BotCardNode, 'agentId' | 'title'>,
  agents?: readonly AgentProfile[]
): AgentProfile | null {
  if (!agents || agents.length === 0) return null;
  const rawId = node.agentId?.trim();
  if (rawId) {
    const direct = agents.find((a) => a.id === rawId);
    if (direct) return direct;
    const mapped = LEGACY_AGENT_ID_ALIASES[rawId.toLowerCase()];
    if (mapped) {
      const aliased = agents.find((a) => a.id === mapped);
      if (aliased) return aliased;
    }
  }
  const title = node.title?.trim();
  if (title) {
    const byName = agents.find((a) => a.name === title);
    if (byName) return byName;
  }
  return null;
}

export function agentToLegacyAvatarVariant(agent: Pick<AgentProfile, 'avatarKind' | 'avatarPreset'>): BotAvatarVariant {
  if (agent.avatarKind === 'animated_robot') return 'robot';
  if (agent.avatarKind === 'custom_media' || agent.avatarKind === 'ai_generated') return 'sketch';
  if (agent.avatarPreset === 'spirit_shield') return 'shield';
  return 'orb';
}

export function legacyVariantToVisual(variant: BotAvatarVariant): {
  avatarKind: AgentAvatarKind;
  avatarPreset: string;
  accentTint: AgentAccentTint;
} {
  switch (variant) {
    case 'sketch':
      return { avatarKind: 'custom_media', avatarPreset: 'sketch_maker', accentTint: 'sage_green' };
    case 'orb':
      return { avatarKind: 'dynamic_spirit', avatarPreset: 'spirit_orb', accentTint: 'pale_lavender' };
    case 'shield':
      return { avatarKind: 'dynamic_spirit', avatarPreset: 'spirit_shield', accentTint: 'warm_sand' };
    case 'robot':
    default:
      return { avatarKind: 'animated_robot', avatarPreset: 'robot_mist', accentTint: 'mist_blue' };
  }
}

export function shortenModelBrandLabel(rawModel?: string, providerName?: string, brain?: string): string {
  const hay = `${rawModel ?? ''} ${providerName ?? ''} ${brain ?? ''}`.toLowerCase();
  if (hay.includes('claude')) return 'Claude';
  if (hay.includes('gemini')) return 'Gemini';
  if (hay.includes('gpt') || hay.includes('codex') || hay.includes('o3') || hay.includes('o4')) {
    return hay.includes('codex') ? 'Codex' : 'OpenAI';
  }
  if (hay.includes('deepseek')) return 'DeepSeek';
  if (hay.includes('ollama')) return 'Ollama';
  if (hay.includes('qwen')) return 'Qwen';
  if (providerName?.trim()) return providerName.trim().slice(0, 16);
  if (rawModel?.trim()) return rawModel.trim().slice(0, 18);
  if (brain === 'anthropic') return 'Claude';
  if (brain === 'gemini') return 'Gemini';
  if (brain === 'openai') return 'OpenAI';
  return 'Antigravity';
}

export function getAgentShortModelLabel(
  agent: Pick<AgentProfile, 'providerId' | 'model' | 'brain'>,
  unifiedModels?: UnifiedModelsResponse | null
): string {
  const matchedModel = unifiedModels?.models.find(
    (m) =>
      (!agent.providerId || m.providerId === agent.providerId) &&
      (m.modelId === agent.model || m.familyId === agent.model)
  );
  const matchedProvider = agent.providerId
    ? unifiedModels?.providers.find((p) => p.id === agent.providerId)
    : undefined;
  return shortenModelBrandLabel(
    matchedModel?.baseLabel || matchedModel?.label || agent.model,
    matchedModel?.providerName || matchedProvider?.name,
    agent.brain
  );
}

export function getAgentDisplayModelLabel(
  agent: Pick<AgentProfile, 'providerId' | 'model' | 'brain'>,
  unifiedModels?: UnifiedModelsResponse | null
): string {
  if (unifiedModels) {
    const exact = unifiedModels.models.find(
      (m) =>
        (!agent.providerId || m.providerId === agent.providerId) &&
        (m.modelId === agent.model || m.familyId === agent.model)
    );
    if (exact) return exact.baseLabel || exact.label;
    if (agent.providerId) {
      const prov = unifiedModels.providers.find((p) => p.id === agent.providerId);
      if (prov) {
        if (agent.model) return formatRawModelId(agent.model);
        return prov.defaultModel ? formatRawModelId(prov.defaultModel) : prov.name;
      }
    }
  }
  if (agent.model) return formatRawModelId(agent.model);
  return '跟随全局默认模型';
}

export function getAgentFallbackBadgeText(
  agent: Pick<AgentProfile, 'fallbackProviderId' | 'fallbackModel'>,
  unifiedModels?: UnifiedModelsResponse | null
): string {
  if (!agent.fallbackProviderId && !agent.fallbackModel) return '未设回退';
  const matchedModel = unifiedModels?.models.find(
    (m) =>
      (!agent.fallbackProviderId || m.providerId === agent.fallbackProviderId) &&
      (!agent.fallbackModel || m.modelId === agent.fallbackModel || m.familyId === agent.fallbackModel)
  );
  const prov = agent.fallbackProviderId
    ? unifiedModels?.providers.find((p) => p.id === agent.fallbackProviderId)
    : undefined;
  const short = shortenModelBrandLabel(
    matchedModel?.baseLabel || matchedModel?.label || agent.fallbackModel,
    prov?.name
  );
  return `自动回退 ${short}`;
}

export function formatRawModelId(raw: string): string {
  const s = raw.trim();
  if (!s) return '自动模型';
  return s
    .replace(/-(?:xhigh|high|medium|low)$/i, '')
    .split(/[-_/]+/)
    .filter(Boolean)
    .map((seg) => {
      if (/^(gpt|o\d|ai|cli|pro|max|mini|flash|nano|lite|sonnet|opus|haiku|neon|hydrogen|argon|carbon|codex|claude|gemini|deepseek)$/i.test(seg)) {
        if (/^gpt$/i.test(seg)) return 'GPT';
        if (/^o\d/i.test(seg)) return seg.toLowerCase();
        return seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase();
      }
      return seg;
    })
    .join(' ');
}

const DAILY_CRON_RE = /^\s*(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*\s*$/;

export function isDailyCron(cron?: string): boolean {
  return DAILY_CRON_RE.test(cron ?? '');
}

export function cronToDailyTime(cron?: string): string {
  const m = DAILY_CRON_RE.exec(cron ?? '');
  if (!m) return '09:00';
  const min = Math.min(59, Math.max(0, Number(m[1])));
  const hr = Math.min(23, Math.max(0, Number(m[2])));
  return `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export function dailyTimeToCron(hhmm: string): { cron: string; label: string } {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(hhmm.trim());
  const hr = m ? Math.min(23, Math.max(0, Number(m[1]))) : 9;
  const min = m ? Math.min(59, Math.max(0, Number(m[2]))) : 0;
  const timeStr = `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  return {
    cron: `${min} ${hr} * * *`,
    label: `每天 ${timeStr}`,
  };
}

/**
 * 解析工坊定时巡检保存时的最终 cron 与展示标签：
 * - 若用户未改动频率且原 cron 非空，则完整保留原 cron（含每 N 分钟/每小时等间隔规则），绝不静默改写成每天 09:00；
 * - 仅当用户显式修改了时间或原 cron 为空时，才按每日定点时间重编码。
 */
export function resolveScheduleForSave(input: {
  originalCron?: string;
  originalLabel?: string;
  timeDraft: string;
  timeDirty: boolean;
}): { cron: string; label: string } {
  const rawCron = (input.originalCron ?? '').trim();
  if (!input.timeDirty && rawCron) {
    const rawLabel = (input.originalLabel ?? '').trim();
    const fallbackLabel = isDailyCron(rawCron) ? `每天 ${cronToDailyTime(rawCron)}` : rawCron;
    return {
      cron: rawCron,
      label: rawLabel || fallbackLabel,
    };
  }
  return dailyTimeToCron(input.timeDraft);
}

/* ==================== 精致矢量图形渲染器（唯一渐变 ID，杜绝多实例冲突） ==================== */

function RobotGlyph({ preset, size, uid }: { preset: string; size: number; uid: string }) {
  const gHead = `${uid}_rh`;
  const dim = Math.round(size * 0.74);

  if (preset === 'robot_porcelain') {
    return (
      <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <path d="M20 5.5V10.5" stroke="#8E9AAE" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="20" cy="4.5" r="2.2" fill="#60A5FA" />
        <rect x="6.5" y="10.5" width="27" height="21" rx="10" fill={`url(#${gHead})`} stroke="#D0DAE6" strokeWidth="1" />
        <rect x="11" y="15.5" width="18" height="11" rx="5.5" fill="#1E293B" />
        <path d="M14.5 21.2C15.1 19.6 17.1 19.6 17.7 21.2" stroke="#7DD3FC" strokeWidth="1.9" strokeLinecap="round" />
        <path d="M22.3 21.2C22.9 19.6 24.9 19.6 25.5 21.2" stroke="#7DD3FC" strokeWidth="1.9" strokeLinecap="round" />
        <circle cx="20" cy="23.7" r="1" fill="#93C5FD" />
        <defs>
          <linearGradient id={gHead} x1="20" y1="10.5" x2="20" y2="31.5" gradientUnits="userSpaceOnUse">
            <stop stopColor="#FFFFFF" />
            <stop offset="1" stopColor="#DFE7F0" />
          </linearGradient>
        </defs>
      </svg>
    );
  }

  if (preset === 'robot_sand') {
    return (
      <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <rect x="15" y="6" width="10" height="4" rx="2" fill="#C4B094" />
        <rect x="7" y="10" width="26" height="21.5" rx="8.5" fill={`url(#${gHead})`} stroke="#D8C9B5" strokeWidth="1" />
        <circle cx="15.5" cy="20.5" r="4.3" fill="#292524" stroke="#E5D4BD" strokeWidth="1.2" />
        <circle cx="24.5" cy="20.5" r="4.3" fill="#292524" stroke="#E5D4BD" strokeWidth="1.2" />
        <circle cx="15.5" cy="20.5" r="1.8" fill="#FBBF24" />
        <circle cx="24.5" cy="20.5" r="1.8" fill="#FBBF24" />
        <path d="M17.5 27.2H22.5" stroke="#9C876C" strokeWidth="1.6" strokeLinecap="round" />
        <defs>
          <linearGradient id={gHead} x1="20" y1="10" x2="20" y2="31.5" gradientUnits="userSpaceOnUse">
            <stop stopColor="#FFFDF9" />
            <stop offset="1" stopColor="#ECE1D1" />
          </linearGradient>
        </defs>
      </svg>
    );
  }

  if (preset === 'robot_slate') {
    return (
      <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <rect x="7" y="10" width="26" height="21" rx="8" fill={`url(#${gHead})`} stroke="#CBD5E1" strokeWidth="1" />
        <rect x="10.5" y="15.5" width="19" height="9" rx="4.5" fill="#0F172A" />
        <rect x="13.5" y="18.8" width="13" height="2.4" rx="1.2" fill="#38BDF8" />
        <circle cx="20" cy="20" r="2.2" fill="#BAE6FD" />
        <rect x="4" y="16.5" width="2.5" height="7" rx="1.25" fill="#94A3B8" />
        <rect x="33.5" y="16.5" width="2.5" height="7" rx="1.25" fill="#94A3B8" />
        <defs>
          <linearGradient id={gHead} x1="20" y1="10" x2="20" y2="31" gradientUnits="userSpaceOnUse">
            <stop stopColor="#FFFFFF" />
            <stop offset="1" stopColor="#D6DFE9" />
          </linearGradient>
        </defs>
      </svg>
    );
  }

  // 默认 robot_mist：1:1 对齐图 1 / 图 2「规划 Bot」
  return (
    <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <line x1="20" y1="5" x2="20" y2="11" stroke="#9AA5B4" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="20" cy="4.5" r="2" fill="#9AA5B4" />
      <rect x="7" y="11" width="26" height="20" rx="8.5" fill={`url(#${gHead})`} stroke="#D4DCE6" strokeWidth="1" />
      <rect x="11.5" y="16" width="17" height="10" rx="5" fill="#1E293B" />
      <circle cx="16.5" cy="21" r="2.2" fill="#7DD3FC" />
      <circle cx="23.5" cy="21" r="2.2" fill="#7DD3FC" />
      <circle cx="16.1" cy="20.4" r="0.7" fill="#FFFFFF" />
      <circle cx="23.1" cy="20.4" r="0.7" fill="#FFFFFF" />
      <rect x="4.5" y="18" width="2.5" height="6" rx="1.25" fill="#CBD5E1" />
      <rect x="33" y="18" width="2.5" height="6" rx="1.25" fill="#CBD5E1" />
      <defs>
        <linearGradient id={gHead} x1="20" y1="11" x2="20" y2="31" gradientUnits="userSpaceOnUse">
          <stop stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#DCE4EE" />
        </linearGradient>
      </defs>
    </svg>
  );
}

function SketchMakerGlyph({ size }: { size: number }) {
  const dim = Math.round(size * 0.84);
  return (
    <svg width={dim} height={dim} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      {/* 极简衣领与肩线（对齐图 2 造物 Bot 侧三分之二文艺钢笔素描） */}
      <path
        d="M11 43C12.2 37.4 16.2 34.4 23.6 34.4C30.8 34.4 35.1 37.4 36.4 43"
        stroke="#1D1D1F"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M18.6 34.8C20.2 37.6 22.8 39 26 38.6C28.4 38.3 29.8 36.8 30.8 35"
        stroke="#1D1D1F"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      {/* 颈部线条 */}
      <path
        d="M20.4 29.6L20.4 34.8M27.4 28.4L27.8 34.5"
        stroke="#1D1D1F"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      {/* 3/4 侧颜脸型与微翘耳廓 */}
      <path
        d="M17.2 19.6C16.8 25.4 19 30.4 23.4 30.8C27.2 31.1 30.4 27.6 31.2 22.4C31.9 17.5 29.4 13.4 24.4 13.2C19.8 13 17.5 15.6 17.2 19.6Z"
        fill="#FFFFFF"
        stroke="#1D1D1F"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
      <path
        d="M30.9 21.8C32.3 21.4 33.1 22.5 32.8 24.1C32.5 25.6 31.4 26.4 30.2 26.2"
        fill="#FFFFFF"
        stroke="#1D1D1F"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      {/* 蓬松自然黑发与侧分刘海 */}
      <path
        d="M16.2 20.6C14.7 16.5 16.5 11.4 21.6 9.8C26.4 8.3 31.6 10.2 33.4 14.8C34.5 17.7 33.7 21.4 31.7 22.8C31.7 19.6 30.8 17.5 29 16.6C27.2 15.7 25.3 16.7 23.7 17.7C23.9 15.7 22.5 14.8 20.6 15.6C18.8 16.3 17.6 18.2 16.9 20.8L16.2 20.6Z"
        fill="#1D1D1F"
      />
      <path
        d="M22.2 11.6C25.2 10.6 28.6 11.4 30.4 13.8"
        stroke="rgba(255,255,255,0.42)"
        strokeWidth="1.05"
        strokeLinecap="round"
      />
      {/* 眉眼、鼻梁与克制微笑 */}
      <path d="M18.6 19.2C19.5 18.7 20.6 18.7 21.4 19.1" stroke="#1D1D1F" strokeWidth="1.15" strokeLinecap="round" />
      <path d="M23.6 19.1C24.7 18.6 26.1 18.7 27.1 19.3" stroke="#1D1D1F" strokeWidth="1.15" strokeLinecap="round" />
      <circle cx="19.9" cy="21.2" r="1.05" fill="#1D1D1F" />
      <circle cx="25.1" cy="21.3" r="1.05" fill="#1D1D1F" />
      <path d="M21.8 21.4L21.2 24.1L22.3 24.4" stroke="#1D1D1F" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M20.6 26.6C21.8 27.3 23.4 27.2 24.5 26.4" stroke="#1D1D1F" strokeWidth="1.15" strokeLinecap="round" />
    </svg>
  );
}

function AiSparkGlyph({ size, uid }: { size: number; uid: string }) {
  const gStar = `${uid}_ai`;
  const dim = Math.round(size * 0.68);
  return (
    <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <path
        d="M20 5.5L23.5 16.5L34.5 20L23.5 23.5L20 34.5L16.5 23.5L5.5 20L16.5 16.5L20 5.5Z"
        fill={`url(#${gStar})`}
        stroke="rgba(0, 122, 255, 0.35)"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx="30.5" cy="9.5" r="2" fill="#93C5FD" />
      <circle cx="10" cy="30" r="1.5" fill="#A5B4FC" />
      <defs>
        <linearGradient id={gStar} x1="10" y1="8" x2="31" y2="32" gradientUnits="userSpaceOnUse">
          <stop stopColor="#FFFFFF" />
          <stop offset="0.55" stopColor="#BFDBFE" />
          <stop offset="1" stopColor="#93C5FD" />
        </linearGradient>
      </defs>
    </svg>
  );
}

function SpiritGlyph({ preset, size, uid }: { preset: string; size: number; uid: string }) {
  const gMain = `${uid}_sp`;
  const dim = Math.round(size * 0.7);

  if (preset === 'spirit_shield') {
    return (
      <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <path
          d="M20 6L31 10.6V19.8C31 26.7 26.3 32.1 20 34.4C13.7 32.1 9 26.7 9 19.8V10.6L20 6Z"
          fill="#FFFFFF"
          stroke="#9C8464"
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
        <path
          d="M15.2 20.2L18.5 23.5L25.2 16.5"
          stroke="#6B5840"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (preset === 'spirit_prism') {
    return (
      <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <polygon
          points="20,5.5 32.5,20 20,34.5 7.5,20"
          fill={`url(#${gMain})`}
          stroke="#79B4AE"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <path d="M20 5.5V34.5M7.5 20H32.5" stroke="rgba(255,255,255,0.75)" strokeWidth="1.1" />
        <defs>
          <linearGradient id={gMain} x1="10" y1="8" x2="30" y2="32" gradientUnits="userSpaceOnUse">
            <stop stopColor="#FFFFFF" />
            <stop offset="0.5" stopColor="#C7EAE4" />
            <stop offset="1" stopColor="#86CFC7" />
          </linearGradient>
        </defs>
      </svg>
    );
  }

  if (preset === 'spirit_wave') {
    return (
      <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <circle cx="20" cy="20" r="14" stroke="#93C5FD" strokeWidth="1.2" strokeOpacity="0.45" />
        <circle cx="20" cy="20" r="10" stroke="#60A5FA" strokeWidth="1.4" strokeOpacity="0.65" />
        <circle cx="20" cy="20" r="6" fill={`url(#${gMain})`} />
        <circle cx="18.2" cy="18.2" r="1.8" fill="rgba(255,255,255,0.85)" />
        <defs>
          <radialGradient id={gMain} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(18 17) rotate(45) scale(9)">
            <stop stopColor="#FFFFFF" />
            <stop offset="1" stopColor="#60A5FA" />
          </radialGradient>
        </defs>
      </svg>
    );
  }

  // 默认 spirit_orb：1:1 对齐图 2「情报 Bot」星环灵体
  return (
    <svg width={dim} height={dim} viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <circle cx="20" cy="20" r="10.5" fill={`url(#${gMain})`} />
      <ellipse
        cx="20"
        cy="20"
        rx="16"
        ry="5.8"
        transform="rotate(-24 20 20)"
        stroke="#A5B4FC"
        strokeWidth="1.6"
      />
      <circle cx="16.5" cy="16.5" r="2.6" fill="rgba(255,255,255,0.78)" />
      <defs>
        <radialGradient
          id={gMain}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(16 15) rotate(48) scale(16)"
        >
          <stop stopColor="#FFFFFF" />
          <stop offset="0.55" stopColor="#C7D2FE" />
          <stop offset="1" stopColor="#93C5FD" />
        </radialGradient>
      </defs>
    </svg>
  );
}

/* ==================== 统一 Bot 活体头像组件（工坊与画布 100% 共享） ==================== */

export interface BotLiveAvatarProps {
  avatarKind?: AgentAvatarKind;
  avatarPreset?: string;
  avatarBlobUrl?: string;
  accentTint?: AgentAccentTint;
  breathingMotion?: boolean;
  /** 兼容旧画布节点字段 */
  legacyVariant?: BotAvatarVariant;
  name?: string;
  size?: number;
  activeDot?: boolean;
  showOuterRing?: boolean;
  /** 是否在四角叠加精密画廊轨道微铆钉 */
  railRivets?: boolean;
}

export function BotLiveAvatar({
  avatarKind,
  avatarPreset,
  avatarBlobUrl,
  accentTint,
  breathingMotion = true,
  legacyVariant,
  name = 'Bot',
  size = 52,
  activeDot = false,
  showOuterRing = false,
  railRivets: _railRivets = false,
}: BotLiveAvatarProps) {
  const uid = useId().replace(/:/g, '_');
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [avatarBlobUrl]);

  const fallback = legacyVariant ? legacyVariantToVisual(legacyVariant) : null;
  const kind: AgentAvatarKind = avatarKind ?? fallback?.avatarKind ?? 'animated_robot';
  const preset = avatarPreset ?? fallback?.avatarPreset ?? 'robot_mist';
  const tintMeta = getAccentTintMeta(accentTint ?? fallback?.accentTint ?? 'mist_blue');

  const validImgUrl =
    avatarBlobUrl && /^\/api\/blobs\/[a-f0-9]{64}$/i.test(avatarBlobUrl.trim()) && !imgFailed
      ? avatarBlobUrl.trim()
      : null;

  const radius = size >= 64 ? 18 : size >= 44 ? 14 : 10;
  const shouldBreathe = breathingMotion && (activeDot || showOuterRing);

  return (
    <div
      className="relative shrink-0"
      style={{ width: `${size}px`, height: `${size}px` }}
    >
      {/* 预览框/运行态外呼吸光环（大预览框柔蓝双环 + 运行态呼吸） */}
      {(showOuterRing || (activeDot && breathingMotion)) && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute -inset-[5px] ${
            shouldBreathe ? 'bot-avatar-halo-breathe' : ''
          }`}
          style={{
            borderRadius: `${radius + 5}px`,
            border: showOuterRing
              ? '1.5px solid var(--accent-blue-ring)'
              : `1.5px solid ${tintMeta.cssVarRing}`,
            boxShadow: showOuterRing
              ? '0 0 0 3px var(--accent-blue-soft), 0 6px 18px -6px var(--accent-blue-glow, rgba(0, 122, 255, 0.22))'
              : undefined,
            opacity: showOuterRing ? 0.92 : 0.65,
          }}
        />
      )}

      {/* 莫兰迪色晕头像容器 */}
      <div
        className="relative flex h-full w-full items-center justify-center overflow-hidden border border-rail"
        style={{
          borderRadius: `${radius}px`,
          background: tintMeta.cssVarBg,
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.68)',
        }}
      >
        {(kind === 'custom_media' || kind === 'ai_generated') && validImgUrl ? (
          <img
            src={validImgUrl}
            alt={name}
            draggable={false}
            onError={() => setImgFailed(true)}
            className="h-full w-full object-cover"
          />
        ) : kind === 'custom_media' ? (
          <SketchMakerGlyph size={size} />
        ) : kind === 'ai_generated' ? (
          <AiSparkGlyph size={size} uid={uid} />
        ) : kind === 'dynamic_spirit' ? (
          <SpiritGlyph preset={preset} size={size} uid={uid} />
        ) : (
          <RobotGlyph preset={preset} size={size} uid={uid} />
        )}
      </div>

      {/* 状态蓝点（运行中且开启呼吸动效时呈现柔和呼吸波纹） */}
      {activeDot && (
        <span
          aria-hidden="true"
          className={`absolute -right-1 -bottom-1 z-10 h-3.5 w-3.5 rounded-full border-2 border-[var(--surface-card)] bg-[var(--accent-blue)] shadow-xs ${
            breathingMotion ? 'bot-dot-breathing' : ''
          }`}
        />
      )}
    </div>
  );
}
