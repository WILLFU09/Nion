import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  Ellipsis,
  Lightbulb,
  Loader2,
  Paperclip,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  GlassButton,
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
  GlassInput,
  PORCELAIN_GLASS_BTN_CLASS,
  Switch,
} from '@/lib/glass';
import {
  createAgent,
  deleteAgent,
  deleteMemoryCapsule,
  duplicateAgent,
  generateAgentAvatar,
  listMemoryCapsules,
  updateAgent,
  uploadAvatarImage,
  upsertMemoryCapsule,
} from '../lib/api';
import type {
  AgentAvatarKind,
  AgentProfile,
  EffortLevel,
  MemoryCapsule,
  UnifiedModelItem,
  UnifiedModelsResponse,
  UpdateAgentPayload,
} from '../lib/types';
import { usePresence } from '../lib/usePresence';
import {
  AGENT_ACCENT_TINTS,
  BotLiveAvatar,
  ROBOT_PRESETS,
  SPIRIT_PRESETS,
  cronToDailyTime,
  getAgentDisplayModelLabel,
  getAgentFallbackBadgeText,
  isDailyCron,
  resolveScheduleForSave,
  sortAgentsForStudio,
} from '../canvas/botVisuals';

export interface BotStudioViewProps {
  visible?: boolean;
  agents: AgentProfile[];
  unifiedModels: UnifiedModelsResponse | null;
  runningAgentIds?: ReadonlySet<string>;
  onAgentsChange: React.Dispatch<React.SetStateAction<AgentProfile[]>>;
  onRefreshAgents: () => Promise<void>;
  onPlaceBotOnCanvas: (agent: AgentProfile) => void;
  onOpenSettings: () => void;
  onNotify?: (msg: string) => void;
}

const AVATAR_MODE_OPTIONS: ReadonlyArray<{ value: AgentAvatarKind; label: string }> = [
  { value: 'animated_robot', label: '动态机器人' },
  { value: 'custom_media', label: '自定义上传' },
  { value: 'ai_generated', label: 'AI 生成' },
  { value: 'dynamic_spirit', label: '动态灵体' },
];

const EFFORT_OPTIONS: ReadonlyArray<{ value: EffortLevel; label: string }> = [
  { value: 'low', label: '轻快' },
  { value: 'medium', label: '均衡' },
  { value: 'high', label: '深度' },
  { value: 'xhigh', label: '极致' },
];

const QUICK_TIMES = ['08:00', '09:00', '12:00', '18:00', '21:00'] as const;

/* ==================== 轻巧语义图标 ==================== */

function CapsuleIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M8.5 3.6a4.2 4.2 0 0 1 5.94 0l1.96 1.96a4.2 4.2 0 0 1 0 5.94l-4.9 4.9a4.2 4.2 0 0 1-5.94 0l-1.96-1.96a4.2 4.2 0 0 1 0-5.94l4.9-4.9Z" />
      <path d="M6.7 8.3l5 5" />
    </svg>
  );
}

function PlaceOnCanvasIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="2.75" y="3.5" width="10.5" height="8.5" rx="2.4" />
      <path d="M15.25 11.5v5M12.75 14h5" />
      <path d="M5.5 14.5h4" />
    </svg>
  );
}

/* ==================== Apple 轻盈开关原语 ==================== */

function PorcelainSwitch({
  checked,
  onChange,
  ariaLabel,
  size = 'md',
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  size?: 'sm' | 'md';
  disabled?: boolean;
}) {
  const isSm = size === 'sm';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-checked={checked ? 'true' : 'false'}
      onClick={() => onChange(!checked)}
      className={`bot-ios-switch cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[#007AFF] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface-card)] disabled:cursor-not-allowed disabled:opacity-50 ${
        isSm ? 'h-[20px] w-[36px] p-[2px]' : 'h-[24px] w-[42px] p-[2px]'
      }`}
    >
      <span
        className={`bot-ios-switch-thumb block ${isSm ? 'h-[16px] w-[16px]' : 'h-[20px] w-[20px]'}`}
        style={{
          transform: checked
            ? isSm
              ? 'translateX(16px)'
              : 'translateX(18px)'
            : 'translateX(0px)',
        }}
      />
    </button>
  );
}

/* ==================== 主组件：极简单主角 Bot 瓷白舞台（方案 A） ==================== */

export function BotStudioView({
  visible = true,
  agents,
  unifiedModels,
  runningAgentIds,
  onAgentsChange,
  onRefreshAgents,
  onPlaceBotOnCanvas,
  onOpenSettings,
  onNotify,
}: BotStudioViewProps) {
  const orderedAgents = useMemo(() => sortAgentsForStudio(agents), [agents]);

  // 默认优先选中唯一主角（builder / 我的 Bot）
  const [selectedId, setSelectedId] = useState<string>(() => {
    const primary = orderedAgents.find((a) => a.id === 'builder');
    return primary?.id ?? orderedAgents[0]?.id ?? 'builder';
  });

  useEffect(() => {
    if (orderedAgents.length === 0) return;
    if (!orderedAgents.some((a) => a.id === selectedId)) {
      const primary = orderedAgents.find((a) => a.id === 'builder');
      setSelectedId(primary?.id ?? orderedAgents[0]!.id);
    }
  }, [orderedAgents, selectedId]);

  const activeBot = useMemo(
    () => orderedAgents.find((a) => a.id === selectedId) ?? orderedAgents[0] ?? null,
    [orderedAgents, selectedId]
  );
  const lastResetBotIdRef = useRef(activeBot?.id);

  // 行内编辑名称与副标状态
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [editingTagline, setEditingTagline] = useState(false);
  const [taglineDraft, setTaglineDraft] = useState('');
  const nameWrapRef = useRef<HTMLDivElement | null>(null);
  const taglineWrapRef = useRef<HTMLDivElement | null>(null);

  // 轻玻璃浮层状态（按需挂载，常态零负担）
  const [avatarPopoverOpen, setAvatarPopoverOpen] = useState(false);
  const [heroMenuOpen, setHeroMenuOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [fallbackMenuOpen, setFallbackMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmActionBotId, setConfirmActionBotId] = useState<string | null>(null);

  // 投放画布即时反馈
  const [placedFeedback, setPlacedFeedback] = useState(false);
  const placedTimerRef = useRef<number | null>(null);

  // 头像上传与 AI 生成状态
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [generatingAvatar, setGeneratingAvatar] = useState(false);
  const [aiAvatarNotice, setAiAvatarNotice] = useState<{
    kind: 'error' | 'guide';
    message: string;
    hint?: string;
  } | null>(null);

  // 二级弹层状态：灵魂人设 / 记忆胶囊抽屉 / 定时巡检弹窗
  const [personaOpen, setPersonaOpen] = useState(false);
  const [personaPromptDraft, setPersonaPromptDraft] = useState('');
  const [personaRoleDraft, setPersonaRoleDraft] = useState('');
  const [personaTaglineDraft, setPersonaTaglineDraft] = useState('');
  const [savingPersona, setSavingPersona] = useState(false);

  const [memoryDrawerOpen, setMemoryDrawerOpen] = useState(false);
  const [capsules, setCapsules] = useState<MemoryCapsule[]>([]);
  const [capsulesOwnerBotId, setCapsulesOwnerBotId] = useState<string | null>(null);
  const [capsulesLoadedForBotId, setCapsulesLoadedForBotId] = useState<string | null>(null);
  const [capsulesLoading, setCapsulesLoading] = useState(false);
  const [capsulesError, setCapsulesError] = useState<string | null>(null);
  const [newCapTitle, setNewCapTitle] = useState('');
  const [newCapContent, setNewCapContent] = useState('');
  const [savingCapsule, setSavingCapsule] = useState(false);

  const [schedulePopoverOpen, setSchedulePopoverOpen] = useState(false);
  const [scheduleEnabledDraft, setScheduleEnabledDraft] = useState(false);
  const [scheduleTimeDraft, setScheduleTimeDraft] = useState('09:00');
  const [scheduleOriginalCron, setScheduleOriginalCron] = useState('0 9 * * *');
  const [scheduleOriginalLabel, setScheduleOriginalLabel] = useState('每天 09:00');
  const [scheduleTimeDirty, setScheduleTimeDirty] = useState(false);
  const [schedulePromptDraft, setSchedulePromptDraft] = useState('');
  const [savingSchedule, setSavingSchedule] = useState(false);

  const [creatingBot, setCreatingBot] = useState(false);
  const [duplicatingBot, setDuplicatingBot] = useState(false);
  const [savingField, setSavingField] = useState(false);

  // 竞态防护引用：始终追踪当前选中 Bot、单 Bot 写入序号、记忆抽屉请求序号与并发保存计数
  const activeBotIdRef = useRef<string | null>(activeBot?.id ?? null);
  activeBotIdRef.current = activeBot?.id ?? null;
  const capsulesReqSeqRef = useRef(0);
  const capsulesOwnerBotIdRef = useRef<string | null>(null);
  capsulesOwnerBotIdRef.current = capsulesOwnerBotId;
  const botMutationSeqRef = useRef<Map<string, number>>(new Map());
  const avatarActionSeqRef = useRef<Map<string, number>>(new Map());
  const savingInFlightRef = useRef(0);

  const bumpAvatarActionSeq = useCallback((botId: string): number => {
    const next = (avatarActionSeqRef.current.get(botId) ?? 0) + 1;
    avatarActionSeqRef.current.set(botId, next);
    return next;
  }, []);

  const avatarPopoverPresence = usePresence(visible && avatarPopoverOpen, 150);
  const heroMenuPresence = usePresence(visible && heroMenuOpen, 130);
  const modelMenuPresence = usePresence(visible && modelMenuOpen, 130);
  const fallbackMenuPresence = usePresence(visible && fallbackMenuOpen, 130);
  const memoryDrawerPresence = usePresence(visible && memoryDrawerOpen, 180);

  // 页面隐藏时顺手收起所有轻量浮层
  useEffect(() => {
    if (!visible) {
      setAvatarPopoverOpen(false);
      setHeroMenuOpen(false);
      setModelMenuOpen(false);
      setFallbackMenuOpen(false);
    }
  }, [visible]);

  useEffect(() => {
    return () => {
      if (placedTimerRef.current !== null) {
        window.clearTimeout(placedTimerRef.current);
      }
    };
  }, []);

  // 切换选中的 Bot 时重置局部临时输入态并作废在途记忆抽屉请求，杜绝跨 Bot 回写
  useEffect(() => {
    if (lastResetBotIdRef.current === activeBot?.id) return;
    lastResetBotIdRef.current = activeBot?.id;
    capsulesReqSeqRef.current += 1;
    setEditingName(false);
    setEditingTagline(false);
    setAvatarPopoverOpen(false);
    setHeroMenuOpen(false);
    setModelMenuOpen(false);
    setFallbackMenuOpen(false);
    setConfirmActionBotId(null);
    setAiAvatarNotice(null);
    setPersonaOpen(false);
    setSchedulePopoverOpen(false);
    setMemoryDrawerOpen(false);
    setCapsules([]);
    setCapsulesOwnerBotId(null);
    setCapsulesLoadedForBotId(null);
    setCapsulesLoading(false);
    setCapsulesError(null);
    setAiPrompt('');
  }, [activeBot?.id]);

  // 先用应用已加载的 Bot 绘制页面，再在空闲期同步记忆计数与巡检状态
  useEffect(() => {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(() => void onRefreshAgents(), { timeout: 600 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(() => void onRefreshAgents(), 100);
    return () => window.clearTimeout(id);
  }, [onRefreshAgents]);

  // 统一外部点击关闭浮层 + Escape 逐层收起（保护中文输入法）
  const anyFloatingOpen =
    avatarPopoverOpen ||
    heroMenuOpen ||
    modelMenuOpen ||
    fallbackMenuOpen ||
    memoryDrawerOpen ||
    Boolean(confirmActionBotId);

  useEffect(() => {
    if (!anyFloatingOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (avatarPopoverOpen && !target?.closest('[data-bot-popover="avatar"]')) {
        setAvatarPopoverOpen(false);
      }
      if (heroMenuOpen && !target?.closest('[data-bot-popover="hero-menu"]')) {
        setHeroMenuOpen(false);
      }
      if (modelMenuOpen && !target?.closest('[data-bot-popover="model-menu"]')) {
        setModelMenuOpen(false);
      }
      if (fallbackMenuOpen && !target?.closest('[data-bot-popover="fallback-menu"]')) {
        setFallbackMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
      if (modelMenuOpen) setModelMenuOpen(false);
      else if (fallbackMenuOpen) setFallbackMenuOpen(false);
      else if (heroMenuOpen) setHeroMenuOpen(false);
      else if (avatarPopoverOpen) setAvatarPopoverOpen(false);
      else if (memoryDrawerOpen) setMemoryDrawerOpen(false);
      else if (confirmActionBotId) setConfirmActionBotId(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    anyFloatingOpen,
    avatarPopoverOpen,
    confirmActionBotId,
    fallbackMenuOpen,
    heroMenuOpen,
    memoryDrawerOpen,
    modelMenuOpen,
  ]);

  const replaceAgentInList = useCallback(
    (updated: AgentProfile) => {
      onAgentsChange((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    },
    [onAgentsChange]
  );

  const appendAgentInList = useCallback(
    (created: AgentProfile) => {
      onAgentsChange((prev) =>
        prev.some((a) => a.id === created.id)
          ? prev.map((a) => (a.id === created.id ? created : a))
          : [...prev, created]
      );
    },
    [onAgentsChange]
  );

  const updateBotMemoryCount = useCallback(
    (botId: string, count: number) => {
      onAgentsChange((prev) => {
        if (!prev.some((a) => a.id === botId && a.memoryCount !== count)) return prev;
        return prev.map((a) => (a.id === botId ? { ...a, memoryCount: count } : a));
      });
    },
    [onAgentsChange]
  );

  const patchBotById = useCallback(
    async (
      targetBotId: string,
      patch: UpdateAgentPayload,
      successToast?: string
    ): Promise<AgentProfile | null> => {
      const seq = (botMutationSeqRef.current.get(targetBotId) ?? 0) + 1;
      botMutationSeqRef.current.set(targetBotId, seq);
      savingInFlightRef.current += 1;
      setSavingField(true);
      try {
        const updated = await updateAgent(targetBotId, patch);
        if (botMutationSeqRef.current.get(targetBotId) === seq) {
          replaceAgentInList(updated);
        }
        if (successToast) onNotify?.(successToast);
        return updated;
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : '保存配置失败，请重试');
        return null;
      } finally {
        savingInFlightRef.current = Math.max(0, savingInFlightRef.current - 1);
        setSavingField(savingInFlightRef.current > 0);
      }
    },
    [replaceAgentInList, onNotify]
  );

  const patchActiveBot = useCallback(
    async (patch: UpdateAgentPayload, successToast?: string): Promise<AgentProfile | null> => {
      if (!activeBot) return null;
      return patchBotById(activeBot.id, patch, successToast);
    },
    [activeBot, patchBotById]
  );

  /* ==================== 新建 / 复制 / 删除（重置） ==================== */

  const handleCreateNewBot = async () => {
    if (creatingBot) return;
    setHeroMenuOpen(false);
    setCreatingBot(true);
    try {
      const customCount = agents.filter((a) => !a.builtin).length + 1;
      const defaultProviderId = unifiedModels?.activeProviderId;
      const defaultModel = unifiedModels?.activeModelId || '';
      const created = await createAgent({
        name: `专精 Bot ${customCount}`,
        role: '专属协作助手',
        tagline: '自由定制形象与人设的专属伙伴',
        description: '专属协作助手',
        ...(defaultProviderId ? { providerId: defaultProviderId } : {}),
        ...(defaultModel ? { model: defaultModel } : {}),
        systemPrompt:
          '你是用户的专属 Nion Bot。请用简洁直给的简体中文回应，先给可执行结论再补充必要细节。',
        avatarKind: 'animated_robot',
        avatarPreset: 'robot_porcelain',
        accentTint: 'mist_blue',
        breathingMotion: true,
        memoryIsolated: true,
        capabilities: { canvasGrow: false, memorySearch: true, scheduledCheck: false },
      });
      appendAgentInList(created);
      setSelectedId(created.id);
      setNameDraft(created.name);
      setEditingName(true);
      window.setTimeout(() => {
        nameWrapRef.current?.querySelector('input')?.select();
      }, 50);
      onNotify?.(`已创建「${created.name}」，可自由定制形象与灵魂`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '新建 Bot 失败');
    } finally {
      setCreatingBot(false);
    }
  };

  const handleDuplicateBot = async (target: AgentProfile) => {
    if (duplicatingBot) return;
    setHeroMenuOpen(false);
    setDuplicatingBot(true);
    setConfirmActionBotId(null);
    try {
      const copy = await duplicateAgent(target.id);
      appendAgentInList(copy);
      setSelectedId(copy.id);
      onNotify?.(`已复制配置为「${copy.name}」`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '复制配置失败');
    } finally {
      setDuplicatingBot(false);
    }
  };

  const handleDeleteOrResetBot = async (target: AgentProfile) => {
    setConfirmActionBotId(null);
    try {
      if (target.builtin) {
        bumpAvatarActionSeq(target.id);
        const seq = (botMutationSeqRef.current.get(target.id) ?? 0) + 1;
        botMutationSeqRef.current.set(target.id, seq);
        const res = await deleteAgent(target.id, { reset: true });
        if (res.agent && botMutationSeqRef.current.get(target.id) === seq) {
          replaceAgentInList(res.agent);
        }
        onNotify?.(`已将「${target.name}」恢复默认配置`);
      } else {
        const res = await deleteAgent(target.id);
        if (res.deleted) {
          onAgentsChange((prev) => prev.filter((a) => a.id !== target.id));
          setSelectedId((cur) => (cur === target.id ? 'builder' : cur));
          onNotify?.(`已删除「${target.name}」`);
        }
      }
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '操作失败');
    }
  };

  /* ==================== 行内编辑名称与副标 ==================== */

  const startEditName = () => {
    if (!activeBot) return;
    setHeroMenuOpen(false);
    setNameDraft(activeBot.name);
    setEditingName(true);
    window.setTimeout(() => {
      nameWrapRef.current?.querySelector('input')?.select();
    }, 30);
  };

  const commitNameEdit = async () => {
    if (!activeBot) return;
    const targetBotId = activeBot.id;
    const clean = nameDraft.trim().slice(0, 48);
    setEditingName(false);
    if (!clean || clean === activeBot.name) return;
    await patchBotById(targetBotId, { name: clean });
  };

  const startEditTagline = () => {
    if (!activeBot) return;
    setTaglineDraft(activeBot.tagline || activeBot.role);
    setEditingTagline(true);
    window.setTimeout(() => {
      taglineWrapRef.current?.querySelector('input')?.select();
    }, 30);
  };

  const commitTaglineEdit = async () => {
    if (!activeBot) return;
    const targetBotId = activeBot.id;
    const clean = taglineDraft.trim().slice(0, 120);
    setEditingTagline(false);
    if (!clean || clean === activeBot.tagline) return;
    await patchBotById(targetBotId, { tagline: clean, description: clean });
  };

  /* ==================== 放入画布反馈 ==================== */

  const handlePlaceOnCanvas = () => {
    if (!activeBot) return;
    onPlaceBotOnCanvas(activeBot);
    setPlacedFeedback(true);
    if (placedTimerRef.current !== null) {
      window.clearTimeout(placedTimerRef.current);
    }
    placedTimerRef.current = window.setTimeout(() => {
      setPlacedFeedback(false);
      placedTimerRef.current = null;
    }, 1200);
  };

  /* ==================== 外在形象：上传图片 / AI 生成 ==================== */

  const handleAvatarFileSelected = async (file: File | null) => {
    if (!file || !activeBot) return;
    const targetBotId = activeBot.id;
    const avatarSeq = bumpAvatarActionSeq(targetBotId);
    setUploadingAvatar(true);
    setAiAvatarNotice(null);
    try {
      const meta = await uploadAvatarImage(file);
      if (avatarActionSeqRef.current.get(targetBotId) !== avatarSeq) {
        return;
      }
      await patchBotById(
        targetBotId,
        { avatarKind: 'custom_media', avatarBlobUrl: meta.url },
        '自定义头像已保存并同步到画布'
      );
    } catch (err) {
      if (avatarActionSeqRef.current.get(targetBotId) === avatarSeq) {
        onNotify?.(err instanceof Error ? err.message : '上传头像失败');
      }
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleGenerateAvatar = async () => {
    if (!activeBot || generatingAvatar) return;
    const targetBotId = activeBot.id;
    const avatarSeq = bumpAvatarActionSeq(targetBotId);
    setGeneratingAvatar(true);
    setAiAvatarNotice(null);
    try {
      const prompt =
        aiPrompt.trim() ||
        `极简苹果瓷白风格扁平头像，主题：${activeBot.name}（${activeBot.tagline || activeBot.role}），柔和莫兰迪低饱和配色，干净居中无文字`;
      const seq = (botMutationSeqRef.current.get(targetBotId) ?? 0) + 1;
      botMutationSeqRef.current.set(targetBotId, seq);
      const res = await generateAgentAvatar(targetBotId, { prompt });
      if (avatarActionSeqRef.current.get(targetBotId) !== avatarSeq) {
        return;
      }
      if (!res.ok) {
        if (activeBotIdRef.current === targetBotId) {
          setAiAvatarNotice({
            kind: res.code === 'IMAGE_PROVIDER_NOT_CONFIGURED' ? 'guide' : 'error',
            message: res.error || '当前无法生成头像',
            hint: res.hint,
          });
        }
        return;
      }
      if (res.agent) {
        if (botMutationSeqRef.current.get(targetBotId) === seq) {
          replaceAgentInList(res.agent);
        }
      } else if (res.avatarBlobUrl) {
        await patchBotById(targetBotId, {
          avatarKind: 'ai_generated',
          avatarBlobUrl: res.avatarBlobUrl,
        });
      }
      if (activeBotIdRef.current === targetBotId) {
        setAiPrompt('');
      }
      onNotify?.('AI 头像已生成并落盘');
    } catch (err) {
      if (
        avatarActionSeqRef.current.get(targetBotId) === avatarSeq &&
        activeBotIdRef.current === targetBotId
      ) {
        setAiAvatarNotice({
          kind: 'error',
          message: err instanceof Error ? err.message : '生成头像请求失败',
        });
      }
    } finally {
      setGeneratingAvatar(false);
    }
  };

  /* ==================== 专属记忆胶囊抽屉 ==================== */

  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  useEffect(() => {
    if (!capsulesLoadedForBotId || capsulesLoading || capsulesError) return;
    if (capsulesLoadedForBotId !== capsulesOwnerBotId) return;
    const currentCount = agentsRef.current.find((a) => a.id === capsulesLoadedForBotId)?.memoryCount;
    if (currentCount === capsules.length) return;
    updateBotMemoryCount(capsulesLoadedForBotId, capsules.length);
  }, [capsules, capsulesError, capsulesLoadedForBotId, capsulesLoading, capsulesOwnerBotId, updateBotMemoryCount]);

  const loadBotCapsules = useCallback(async (bot: AgentProfile) => {
    const targetBotId = bot.id;
    const targetScopeKey = bot.memoryScopeKey;
    const reqSeq = ++capsulesReqSeqRef.current;
    setCapsulesOwnerBotId(targetBotId);
    setCapsulesLoadedForBotId(null);
    setCapsules([]);
    setCapsulesLoading(true);
    setCapsulesError(null);
    try {
      const list = await listMemoryCapsules({ scopeKey: targetScopeKey });
      if (reqSeq !== capsulesReqSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      setCapsules(list);
      setCapsulesLoadedForBotId(targetBotId);
    } catch (err) {
      if (reqSeq !== capsulesReqSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      setCapsulesError(err instanceof Error ? err.message : '读取专属记忆失败');
    } finally {
      if (reqSeq === capsulesReqSeqRef.current) {
        setCapsulesLoading(false);
      }
    }
  }, []);

  const handleOpenMemoryDrawer = () => {
    if (!activeBot) return;
    setMemoryDrawerOpen(true);
    setNewCapTitle('');
    setNewCapContent('');
    void loadBotCapsules(activeBot);
  };

  const submitAddBotCapsule = async () => {
    if (!activeBot || savingCapsule || capsulesLoading || capsulesLoadedForBotId !== activeBot.id) {
      return;
    }
    const title = newCapTitle.trim();
    const content = newCapContent.trim();
    if (!title || !content) return;
    const targetBotId = activeBot.id;
    const targetBotName = activeBot.name;
    const targetScopeKey = activeBot.memoryScopeKey;
    capsulesReqSeqRef.current += 1;
    setSavingCapsule(true);
    try {
      const created = await upsertMemoryCapsule({
        scopeType: 'bot',
        scopeKey: targetScopeKey,
        title,
        content,
        pinned: false,
      });
      if (capsulesOwnerBotIdRef.current === targetBotId && activeBotIdRef.current === targetBotId) {
        setCapsules((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
        setCapsulesLoadedForBotId(targetBotId);
        setNewCapTitle('');
        setNewCapContent('');
      } else {
        const latest = await listMemoryCapsules({ scopeKey: targetScopeKey });
        updateBotMemoryCount(targetBotId, latest.length);
      }
      onNotify?.(`已沉淀到「${targetBotName}」专属记忆`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '新增记忆失败');
    } finally {
      setSavingCapsule(false);
    }
  };

  const handleTogglePinCapsule = async (cap: MemoryCapsule) => {
    if (!activeBot) return;
    const targetBotId = activeBot.id;
    if (cap.scopeKey !== activeBot.memoryScopeKey) return;
    try {
      const updated = await upsertMemoryCapsule({
        id: cap.id,
        scopeType: cap.scopeType || 'bot',
        scopeKey: cap.scopeKey,
        title: cap.title,
        content: cap.content,
        pinned: !cap.pinned,
      });
      if (capsulesOwnerBotIdRef.current === targetBotId && activeBotIdRef.current === targetBotId) {
        setCapsules((prev) => prev.map((c) => (c.id === cap.id ? updated : c)));
      }
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '更新置顶状态失败');
    }
  };

  const handleDeleteBotCapsule = async (cap: MemoryCapsule) => {
    if (!activeBot) return;
    const targetBotId = activeBot.id;
    const targetScopeKey = activeBot.memoryScopeKey;
    if (cap.scopeKey !== targetScopeKey || capsulesOwnerBotIdRef.current !== targetBotId) {
      return;
    }
    capsulesReqSeqRef.current += 1;
    try {
      await deleteMemoryCapsule(cap.id);
      if (capsulesOwnerBotIdRef.current === targetBotId && activeBotIdRef.current === targetBotId) {
        setCapsules((prev) => prev.filter((c) => c.id !== cap.id));
        setCapsulesLoadedForBotId(targetBotId);
      } else {
        const latest = await listMemoryCapsules({ scopeKey: targetScopeKey });
        updateBotMemoryCount(targetBotId, latest.length);
      }
      onNotify?.('已移除该条专属记忆');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '删除记忆失败');
    }
  };

  /* ==================== 灵魂人设与定时巡检保存 ==================== */

  const openPersonaModal = () => {
    if (!activeBot) return;
    setPersonaPromptDraft(activeBot.systemPrompt);
    setPersonaRoleDraft(activeBot.role);
    setPersonaTaglineDraft(activeBot.tagline);
    setPersonaOpen(true);
  };

  const submitSavePersona = async () => {
    if (!activeBot || savingPersona || !personaPromptDraft.trim()) return;
    const targetBotId = activeBot.id;
    const targetBotName = activeBot.name;
    const baseRole = activeBot.role;
    const baseTagline = activeBot.tagline;
    const baseDesc = activeBot.description;
    setSavingPersona(true);
    try {
      const updated = await patchBotById(
        targetBotId,
        {
          role: personaRoleDraft.trim() || baseRole,
          tagline: personaTaglineDraft.trim() || baseTagline,
          description: personaTaglineDraft.trim() || baseDesc,
          systemPrompt: personaPromptDraft.trim(),
        },
        `已更新「${targetBotName}」灵魂人设`
      );
      if (updated && activeBotIdRef.current === targetBotId) {
        setPersonaOpen(false);
      }
    } finally {
      setSavingPersona(false);
    }
  };

  const handleOpenSchedulePopover = () => {
    if (!activeBot) return;
    const origCron = activeBot.schedule.cron || '0 9 * * *';
    const origLabel =
      activeBot.schedule.label ||
      (isDailyCron(origCron) ? `每天 ${cronToDailyTime(origCron)}` : origCron);
    setScheduleEnabledDraft(Boolean(activeBot.capabilities.scheduledCheck && activeBot.schedule.enabled));
    setScheduleOriginalCron(origCron);
    setScheduleOriginalLabel(origLabel);
    setScheduleTimeDraft(cronToDailyTime(origCron));
    setScheduleTimeDirty(false);
    setSchedulePromptDraft(
      activeBot.schedule.prompt ||
        `整理「${activeBot.name}」负责领域的最新进展、待办与潜在风险，输出精简中文简报。`
    );
    setSchedulePopoverOpen(true);
  };

  const handleQuickToggleSchedule = (nextEnabled: boolean) => {
    if (!activeBot) return;
    void patchActiveBot(
      {
        capabilities: {
          ...activeBot.capabilities,
          scheduledCheck: nextEnabled,
        },
        schedule: {
          ...activeBot.schedule,
          enabled: nextEnabled,
          cron: activeBot.schedule.cron || '0 9 * * *',
          label: activeBot.schedule.label || '每天 09:00',
          prompt:
            activeBot.schedule.prompt ||
            `汇总今日白板生长与待完成组件进度，输出简洁巡检摘要。`,
        },
      },
      nextEnabled
        ? `已开启「${activeBot.name}」定时巡检（${activeBot.schedule.label || '每天 09:00'}）`
        : `已暂停「${activeBot.name}」定时巡检`
    );
  };

  const submitSaveSchedule = async () => {
    if (!activeBot || savingSchedule) return;
    const targetBotId = activeBot.id;
    const baseCaps = activeBot.capabilities;
    const baseSched = activeBot.schedule;
    setSavingSchedule(true);
    try {
      const { cron, label } = resolveScheduleForSave({
        originalCron: scheduleOriginalCron,
        originalLabel: scheduleOriginalLabel,
        timeDraft: scheduleTimeDraft,
        timeDirty: scheduleTimeDirty,
      });
      const updated = await patchBotById(targetBotId, {
        capabilities: {
          ...baseCaps,
          scheduledCheck: scheduleEnabledDraft,
        },
        schedule: {
          ...baseSched,
          enabled: scheduleEnabledDraft,
          cron,
          label,
          prompt: schedulePromptDraft.trim(),
        },
      });
      if (!updated) return;
      if (activeBotIdRef.current === targetBotId) {
        setSchedulePopoverOpen(false);
      }
      onNotify?.(
        scheduleEnabledDraft
          ? `已开启「${updated.name}」定时巡检（${updated.schedule.label || label}）并同步至调度器`
          : `已暂停「${updated.name}」定时巡检`
      );
    } finally {
      setSavingSchedule(false);
    }
  };

  /* ==================== 可选模型与回退列表 ==================== */

  const availableModels = useMemo<UnifiedModelItem[]>(() => {
    if (!unifiedModels) return [];
    return unifiedModels.models.filter((m) => m.enabled !== false);
  }, [unifiedModels]);

  const enabledProviders = useMemo(
    () => (unifiedModels?.providers ?? []).filter((p) => p.enabled),
    [unifiedModels]
  );

  const matchedPrimaryModel = useMemo(() => {
    if (!activeBot) return null;
    return (
      availableModels.find(
        (m) =>
          (!activeBot.providerId || m.providerId === activeBot.providerId) &&
          (m.modelId === activeBot.model || m.familyId === activeBot.model)
      ) ?? null
    );
  }, [activeBot, availableModels]);

  const primaryModelLabel = useMemo(() => {
    if (!activeBot) return '';
    if (matchedPrimaryModel) return matchedPrimaryModel.baseLabel || matchedPrimaryModel.label;
    return getAgentDisplayModelLabel(activeBot, unifiedModels);
  }, [activeBot, matchedPrimaryModel, unifiedModels]);

  const primaryProviderShort = useMemo(() => {
    if (!activeBot) return '';
    if (matchedPrimaryModel) {
      return matchedPrimaryModel.providerName.replace(/\s*CLI$/i, '');
    }
    const prov = unifiedModels?.providers.find((p) => p.id === activeBot.providerId);
    return prov ? prov.name.replace(/\s*CLI$/i, '') : '';
  }, [activeBot, matchedPrimaryModel, unifiedModels]);

  const fallbackProviderName = useMemo(() => {
    if (!activeBot?.fallbackProviderId) return '';
    const prov = unifiedModels?.providers.find((p) => p.id === activeBot.fallbackProviderId);
    return prov?.name || getAgentFallbackBadgeText(activeBot, unifiedModels).replace(/^自动回退\s*/, '');
  }, [activeBot, unifiedModels]);

  const handleSelectPrimaryModel = (key: string) => {
    setModelMenuOpen(false);
    if (!activeBot || !key || key === '__current_custom__') return;
    if (key === '__global_default__') {
      void patchActiveBot(
        {
          providerId: unifiedModels?.activeProviderId ?? '',
          model: unifiedModels?.activeModelId ?? '',
        },
        '已切换为跟随全局默认主力大脑'
      );
      return;
    }
    const hit = availableModels.find((m) => m.key === key);
    if (!hit) return;
    void patchActiveBot(
      {
        providerId: hit.providerId,
        brain: hit.brain,
        model: hit.modelId,
        ...(hit.effort ? { effort: hit.effort } : {}),
      },
      `已绑定模型「${hit.baseLabel || hit.label}」`
    );
  };

  const handleSelectFallbackProvider = (nextProvId: string) => {
    setFallbackMenuOpen(false);
    if (!activeBot) return;
    if (!nextProvId || nextProvId === '__none__') {
      void patchActiveBot(
        { fallbackProviderId: '', fallbackModel: '' },
        '已关闭独立回退，跟随全局多油箱路由'
      );
      return;
    }
    const prov = enabledProviders.find((p) => p.id === nextProvId);
    if (!prov) return;
    const firstModel =
      prov.models.find((m) => m.enabled !== false)?.id || prov.defaultModel || '';
    void patchActiveBot(
      { fallbackProviderId: prov.id, fallbackModel: firstModel },
      `已设置自动回退至「${prov.name}」`
    );
  };

  if (!activeBot) {
    return (
      <div className="bot-stage-backdrop fixed inset-0 z-[25] flex items-center justify-center pt-[84px]">
        <div className="bot-stage-card px-8 py-6 text-center">
          <p className="text-[14px] font-medium text-[var(--text-primary)]">正在加载我的 Bot…</p>
        </div>
      </div>
    );
  }

  const activeIsRunning = Boolean(runningAgentIds?.has(activeBot.id));
  const memoryCount = activeBot.memoryCount ?? 0;
  const scheduleActive = Boolean(
    activeBot.capabilities.scheduledCheck && activeBot.schedule.enabled
  );
  const showBotSwitcher = orderedAgents.length > 1;
  const confirming = confirmActionBotId === activeBot.id;

  return (
    <div
      data-testid="bot-studio-view"
      data-glass-skip={!visible ? '' : undefined}
      className="bot-stage-backdrop porcelain-scroll fixed inset-0 z-[25] overflow-y-auto px-4 pt-[116px] pb-12 sm:px-6 min-[1021px]:pt-[96px]"
    >
      <div className="mx-auto flex w-full max-w-[680px] flex-col gap-4">
        {/* 方案 A：仅当存在 2 个及以上 Bot 时，顶部浮出极简胶囊切换条；只有 1 个 Bot 时完全不出现 */}
        {showBotSwitcher && (
          <div className="flex justify-center pb-1">
            <div
              role="tablist"
              aria-label="切换 Bot"
              data-testid="bot-switcher-bar"
              className="porcelain-scroll inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-full bg-[var(--bg-subtle)]/90 p-1 shadow-[inset_0_0_0_1px_var(--hairline)]"
            >
              {orderedAgents.map((bot) => {
                const selected = bot.id === activeBot.id;
                const botRunning = Boolean(runningAgentIds?.has(bot.id));
                return (
                  <button
                    key={bot.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-testid={`bot-switcher-item-${bot.id}`}
                    onClick={() => setSelectedId(bot.id)}
                    className={`inline-flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-full px-3 text-[12.5px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[#007AFF] ${
                      selected
                        ? 'bg-[var(--surface-card)] font-semibold text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08),0_2px_6px_-1px_rgba(15,23,42,0.06)]'
                        : 'font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <BotLiveAvatar
                      avatarKind={bot.avatarKind}
                      avatarPreset={bot.avatarPreset}
                      avatarBlobUrl={bot.avatarBlobUrl}
                      accentTint={bot.accentTint}
                      breathingMotion={false}
                      name={bot.name}
                      size={20}
                      activeDot={botRunning}
                    />
                    <span className="max-w-[120px] truncate">{bot.name}</span>
                  </button>
                );
              })}
              <button
                type="button"
                disabled={creatingBot}
                title="新建专精 Bot"
                aria-label="新建专精 Bot"
                onClick={() => void handleCreateNewBot()}
                className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-card)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* ==================== 1. 主角名片 Hero（直接浮于瓷白画布，无外框套娃） ==================== */}
        <section className="relative flex flex-wrap items-center justify-between gap-4 px-1 pt-1 pb-2">
          <div className="flex min-w-0 flex-1 items-center gap-4 sm:gap-[18px]">
            {/*  clickable 大头像：点击直接弹出轻玻璃「形象与光晕定制卡」 */}
            <div data-bot-popover="avatar" className="relative shrink-0">
              <button
                type="button"
                data-testid="bot-avatar-trigger"
                aria-label="自定义形象与光晕"
                aria-expanded={avatarPopoverOpen}
                onClick={() => {
                  setAvatarPopoverOpen((v) => !v);
                  setHeroMenuOpen(false);
                  setModelMenuOpen(false);
                  setFallbackMenuOpen(false);
                }}
                className={`group relative block cursor-pointer rounded-[21px] transition-transform duration-150 hover:scale-[1.02] active:scale-[0.98] outline-none focus-visible:ring-2 focus-visible:ring-[#007AFF] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-canvas)] ${
                  avatarPopoverOpen
                    ? 'ring-2 ring-[#007AFF] ring-offset-2 ring-offset-[var(--bg-canvas)]'
                    : 'shadow-[0_10px_26px_-10px_rgba(15,23,42,0.16)]'
                }`}
              >
                <BotLiveAvatar
                  avatarKind={activeBot.avatarKind}
                  avatarPreset={activeBot.avatarPreset}
                  avatarBlobUrl={activeBot.avatarBlobUrl}
                  accentTint={activeBot.accentTint}
                  breathingMotion={activeBot.breathingMotion}
                  name={activeBot.name}
                  size={78}
                  activeDot={false}
                  showOuterRing={false}
                />
                {activeIsRunning && (
                  <span
                    aria-label="运行中"
                    className={`absolute -top-1 -right-1 z-10 h-3.5 w-3.5 rounded-full border-2 border-[var(--bg-canvas)] bg-[var(--accent-blue)] shadow-xs ${
                      activeBot.breathingMotion ? 'bot-dot-breathing' : ''
                    }`}
                  />
                )}
                <span
                  aria-hidden="true"
                  className="bot-circle-pill absolute -right-1.5 -bottom-1.5 flex h-[26px] w-[26px] items-center justify-center rounded-full text-[var(--text-secondary)] transition-transform duration-150 group-hover:scale-105 group-hover:text-[var(--text-primary)]"
                >
                  <Sparkles className="h-[12.5px] w-[12.5px]" />
                </span>
              </button>

              {/* 点击头像弹出的轻玻璃「外观定制浮卡」 */}
              {avatarPopoverPresence.mounted && (
                <div
                  data-testid="bot-avatar-popover"
                  data-leaving={avatarPopoverPresence.leaving ? 'true' : undefined}
                  role="dialog"
                  aria-label="自定义形象与光晕"
                  className="bot-stage-popover absolute top-[88px] left-0 z-40 w-[min(396px,calc(100vw-2rem))] origin-top-left rounded-[22px] p-4"
                >
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                      自定义形象与光晕
                    </span>
                    <button
                      type="button"
                      aria-label="关闭外观定制"
                      onClick={() => setAvatarPopoverOpen(false)}
                      className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {/* 4 格形象类型分段控制 */}
                  <div
                    role="tablist"
                    aria-label="外在形象类型"
                    className="mb-3 grid grid-cols-4 gap-0.5 rounded-[12px] bg-[var(--bg-subtle)] p-[3px]"
                  >
                    {AVATAR_MODE_OPTIONS.map((opt) => {
                      const active = activeBot.avatarKind === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => {
                            if (opt.value === activeBot.avatarKind) return;
                            bumpAvatarActionSeq(activeBot.id);
                            const nextPreset =
                              opt.value === 'animated_robot'
                                ? ROBOT_PRESETS.some((r) => r.id === activeBot.avatarPreset)
                                  ? activeBot.avatarPreset
                                  : 'robot_mist'
                                : opt.value === 'dynamic_spirit'
                                  ? SPIRIT_PRESETS.some((s) => s.id === activeBot.avatarPreset)
                                    ? activeBot.avatarPreset
                                    : 'spirit_orb'
                                  : activeBot.avatarPreset;
                            void patchBotById(activeBot.id, {
                              avatarKind: opt.value,
                              avatarPreset: nextPreset,
                            });
                          }}
                          className={`h-7 cursor-pointer rounded-[9px] text-[12px] transition-colors ${
                            active
                              ? 'bg-[var(--surface-card)] font-semibold text-[var(--text-primary)] shadow-[0_1px_3px_rgba(15,23,42,0.09)]'
                              : 'font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>

                  {/* 按形象模式展示专属操作 */}
                  <div className="mb-3">
                    {activeBot.avatarKind === 'animated_robot' && (
                      <div className="flex flex-wrap gap-1.5">
                        {ROBOT_PRESETS.map((preset) => {
                          const picked = activeBot.avatarPreset === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => {
                                bumpAvatarActionSeq(activeBot.id);
                                void patchBotById(activeBot.id, { avatarPreset: preset.id });
                              }}
                              className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors ${
                                picked
                                  ? 'bg-[#007AFF] text-white'
                                  : 'bg-[var(--surface-card)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              <BotLiveAvatar
                                avatarKind="animated_robot"
                                avatarPreset={preset.id}
                                accentTint={activeBot.accentTint}
                                breathingMotion={false}
                                size={18}
                              />
                              <span>{preset.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {activeBot.avatarKind === 'custom_media' && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={uploadingAvatar}
                          data-testid="bot-upload-avatar-btn"
                          onClick={() => avatarFileInputRef.current?.click()}
                          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--surface-card)] px-3 text-[12px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong),0_1px_2px_rgba(15,23,42,0.04)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        >
                          <Paperclip className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                          <span>{uploadingAvatar ? '正在上传…' : '上传图片 / GIF / SVG'}</span>
                        </button>
                        {activeBot.avatarBlobUrl && (
                          <button
                            type="button"
                            onClick={() => {
                              bumpAvatarActionSeq(activeBot.id);
                              void patchBotById(
                                activeBot.id,
                                { avatarBlobUrl: '' },
                                '已恢复内置线条头像'
                              );
                            }}
                            className="inline-flex h-8 cursor-pointer items-center rounded-full bg-[var(--surface-card)] px-3 text-[12px] font-medium text-[var(--text-secondary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            还原默认
                          </button>
                        )}
                        <input
                          ref={avatarFileInputRef}
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/svg+xml,.png,.jpg,.jpeg,.webp,.gif,.avif,.svg"
                          onChange={(e) => {
                            const file = e.target.files?.[0] ?? null;
                            void handleAvatarFileSelected(file);
                            e.target.value = '';
                          }}
                          className="hidden"
                        />
                      </div>
                    )}

                    {activeBot.avatarKind === 'ai_generated' && (
                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={aiPrompt}
                            onChange={(e) => setAiPrompt(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleGenerateAvatar();
                              }
                            }}
                            placeholder="描述形象，如：极简线条猫头鹰、雾蓝瓷白感…"
                            className="selectable h-8 min-w-0 flex-1 rounded-full bg-[var(--surface-card)] px-3 text-[12px] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] placeholder:text-[var(--text-tertiary)] focus:shadow-[inset_0_0_0_1.5px_var(--accent-blue)] focus:outline-none"
                          />
                          <button
                            type="button"
                            disabled={generatingAvatar}
                            data-testid="bot-ai-avatar-btn"
                            onClick={() => void handleGenerateAvatar()}
                            className="bot-primary-cta inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12px] font-medium disabled:opacity-50"
                          >
                            {generatingAvatar ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Sparkles className="h-3.5 w-3.5" />
                            )}
                            <span>{generatingAvatar ? '绘制中…' : '现场生成'}</span>
                          </button>
                        </div>

                        {generatingAvatar && (
                          <div className="flex items-center gap-2 rounded-xl bg-[var(--accent-blue-soft)] px-3 py-2 text-[11.5px] text-[var(--text-secondary)]">
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-blue)]" />
                            <span>正在调用 Gemini 图像引擎现场绘制 1:1 头像，约需 25–45 秒…</span>
                          </div>
                        )}

                        {aiAvatarNotice && !generatingAvatar && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-subtle)] px-3 py-2 text-[11.5px]">
                            <div className="min-w-0 flex-1 text-[var(--text-secondary)]">
                              <span className="font-medium text-[var(--text-primary)]">
                                {aiAvatarNotice.message}
                              </span>
                              {aiAvatarNotice.hint && (
                                <span className="ml-1">{aiAvatarNotice.hint}</span>
                              )}
                            </div>
                            {aiAvatarNotice.kind === 'guide' && (
                              <button
                                type="button"
                                onClick={() => {
                                  setAvatarPopoverOpen(false);
                                  onOpenSettings();
                                }}
                                className="cursor-pointer font-medium text-[var(--accent-blue)] hover:underline"
                              >
                                前往设置 →
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {activeBot.avatarKind === 'dynamic_spirit' && (
                      <div className="flex flex-wrap gap-1.5">
                        {SPIRIT_PRESETS.map((preset) => {
                          const picked = activeBot.avatarPreset === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => {
                                bumpAvatarActionSeq(activeBot.id);
                                void patchBotById(activeBot.id, { avatarPreset: preset.id });
                              }}
                              className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors ${
                                picked
                                  ? 'bg-[#007AFF] text-white'
                                  : 'bg-[var(--surface-card)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              <BotLiveAvatar
                                avatarKind="dynamic_spirit"
                                avatarPreset={preset.id}
                                accentTint={activeBot.accentTint}
                                breathingMotion={false}
                                size={18}
                              />
                              <span>{preset.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* 6 颗低饱和莫兰迪色晕 + 状态呼吸动效开关 */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--hairline)] pt-3">
                    <div
                      role="group"
                      aria-label="头像莫兰迪色晕"
                      className="flex items-center gap-2"
                    >
                      {AGENT_ACCENT_TINTS.map((tint) => {
                        const selected = activeBot.accentTint === tint.id;
                        return (
                          <button
                            key={tint.id}
                            type="button"
                            aria-label={`色晕：${tint.label}`}
                            aria-pressed={selected}
                            title={tint.label}
                            data-testid={`bot-tint-${tint.id}`}
                            onClick={() => void patchActiveBot({ accentTint: tint.id })}
                            className="h-[22px] w-[22px] cursor-pointer rounded-full transition-transform duration-150 hover:scale-110 active:scale-95"
                            style={{
                              backgroundColor: tint.swatchColor,
                              boxShadow: selected
                                ? `inset 0 0 0 1px ${tint.swatchBorder}, 0 0 0 2px var(--surface-card), 0 0 0 3.5px var(--accent-blue)`
                                : `inset 0 0 0 1px ${tint.swatchBorder}`,
                            }}
                          />
                        );
                      })}
                    </div>

                    <label className="inline-flex items-center gap-2 text-[12px] font-medium text-[var(--text-secondary)]">
                      <span>呼吸动效</span>
                      <PorcelainSwitch
                        size="sm"
                        ariaLabel="状态呼吸动效"
                        checked={activeBot.breathingMotion}
                        onChange={(next) => void patchActiveBot({ breathingMotion: next })}
                      />
                    </label>
                  </div>
                </div>
              )}
            </div>

            {/* 名称与定位（点击原地直接编辑） */}
            <div className="min-w-0 flex-1">
              {editingName ? (
                <div ref={nameWrapRef} className="w-[260px] max-w-full">
                  <GlassInput
                    size="md"
                    material="tinted"
                    clearLabel="清空名称"
                    value={nameDraft}
                    onValueChange={setNameDraft}
                    onBlur={() => void commitNameEdit()}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void commitNameEdit();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingName(false);
                      }
                    }}
                    maxLength={48}
                    aria-label="编辑 Bot 名称"
                    className="!w-full border border-rail bg-[var(--surface-card)] text-[var(--text-primary)] shadow-sm"
                  />
                </div>
              ) : (
                <div className="flex items-center gap-1.5">
                  <h1
                    onClick={startEditName}
                    title="点击直接修改名称"
                    className="display-title cursor-text truncate text-[23px] font-semibold tracking-[-0.012em] text-[var(--text-primary)] sm:text-[24px]"
                  >
                    {activeBot.name}
                  </h1>
                  <button
                    type="button"
                    onClick={startEditName}
                    title="重命名"
                    aria-label="重命名 Bot"
                    className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-tertiary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  {savingField && (
                    <Loader2
                      aria-label="正在保存"
                      className="ml-1 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--text-tertiary)]"
                    />
                  )}
                </div>
              )}

              {editingTagline ? (
                <div ref={taglineWrapRef} className="mt-1.5 w-[340px] max-w-full">
                  <GlassInput
                    size="sm"
                    material="tinted"
                    clearLabel="清空简介"
                    value={taglineDraft}
                    onValueChange={setTaglineDraft}
                    onBlur={() => void commitTaglineEdit()}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void commitTaglineEdit();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingTagline(false);
                      }
                    }}
                    maxLength={120}
                    aria-label="编辑定位副标"
                    className="!w-full border border-rail bg-[var(--surface-card)] text-[var(--text-primary)] shadow-sm"
                  />
                </div>
              ) : (
                <button
                  type="button"
                  onClick={startEditTagline}
                  title="点击修改一句话定位"
                  className="mt-1 block max-w-full cursor-pointer truncate text-left text-[13.5px] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                >
                  {activeBot.tagline || activeBot.role}
                </button>
              )}
            </div>
          </div>

          {/* 右侧：唯一蓝色主按钮「放入画布」 + 极轻「⋯」次级菜单 */}
          <div className="flex shrink-0 items-center gap-2.5">
            <button
              type="button"
              data-testid="bot-studio-place-canvas-btn"
              onClick={handlePlaceOnCanvas}
              className="bot-primary-cta inline-flex h-[38px] cursor-pointer items-center gap-1.5 rounded-full px-[18px] text-[13.5px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-[#007AFF] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-canvas)]"
            >
              {placedFeedback ? (
                <>
                  <Check className="h-[15px] w-[15px]" />
                  <span>已入画布</span>
                </>
              ) : (
                <>
                  <PlaceOnCanvasIcon className="h-[15px] w-[15px]" />
                  <span>放入画布</span>
                </>
              )}
            </button>

            <div data-bot-popover="hero-menu" className="relative">
              <button
                type="button"
                data-testid="bot-hero-more-btn"
                aria-label="更多操作"
                aria-expanded={heroMenuOpen}
                onClick={() => {
                  setHeroMenuOpen((v) => !v);
                  setAvatarPopoverOpen(false);
                  setModelMenuOpen(false);
                  setFallbackMenuOpen(false);
                }}
                className="bot-circle-pill inline-flex h-[38px] w-[38px] cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none focus-visible:ring-2 focus-visible:ring-[#007AFF]"
              >
                <Ellipsis className="h-4 w-4" />
              </button>

              {heroMenuPresence.mounted && (
                <div
                  role="menu"
                  aria-label="Bot 更多操作"
                  data-leaving={heroMenuPresence.leaving ? 'true' : undefined}
                  className="bot-stage-popover absolute top-[46px] right-0 z-40 w-[184px] origin-top-right rounded-[18px] p-1.5 text-[13px]"
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={creatingBot}
                    data-testid="bot-studio-create-btn"
                    onClick={() => void handleCreateNewBot()}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] px-3 py-2 text-left text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                    <span>{creatingBot ? '新建中…' : '新建专精 Bot'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={duplicatingBot}
                    data-testid="bot-studio-duplicate-btn"
                    onClick={() => void handleDuplicateBot(activeBot)}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] px-3 py-2 text-left text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    <Copy className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <span>{duplicatingBot ? '复制中…' : '复制当前配置'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={startEditName}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] px-3 py-2 text-left text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Pencil className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <span>重命名</span>
                  </button>
                  <div className="my-1 h-px bg-[var(--hairline)]" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setHeroMenuOpen(false);
                      setConfirmActionBotId(activeBot.id);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {activeBot.builtin ? (
                      <>
                        <RotateCcw className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                        <span className="text-[var(--text-primary)]">恢复默认配置…</span>
                      </>
                    ) : (
                      <>
                        <Trash2 className="h-3.5 w-3.5 text-[var(--status-danger)]" />
                        <span className="text-[var(--status-danger)]">删除此 Bot…</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* 二次防误触确认条（仅点「恢复默认配置 / 删除此 Bot」时出现） */}
        {confirming && (
          <div className="bot-stage-card flex flex-wrap items-center justify-between gap-3 border border-[var(--status-danger)]/25 bg-[var(--status-danger-soft)] px-5 py-3.5 text-[13px]">
            <p className="text-[var(--status-danger)]">
              {activeBot.builtin
                ? `确认将「${activeBot.name}」恢复为初始默认设定？`
                : `确认永久删除「${activeBot.name}」并清理关联的定时巡检？`}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmActionBotId(null)}
                className="h-8 cursor-pointer rounded-full bg-[var(--surface-card)] px-3.5 text-[12.5px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] hover:bg-[var(--bg-hover)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteOrResetBot(activeBot)}
                className="h-8 cursor-pointer rounded-full bg-[var(--status-danger)] px-3.5 text-[12.5px] font-medium text-white hover:brightness-95"
              >
                {activeBot.builtin ? '确认恢复' : '确认删除'}
              </button>
            </div>
          </div>
        )}

        {/* ==================== 2. 灵魂人设纯白圆角卡 ==================== */}
        <section className="bot-stage-card px-5 py-5 sm:px-6">
          <div className="mb-2.5 flex items-center justify-between gap-3">
            <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">灵魂人设</h2>
            <button
              type="button"
              data-testid="bot-edit-persona-btn"
              onClick={openPersonaModal}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-[13px] font-medium text-[var(--accent-blue)] transition-colors hover:bg-[var(--accent-blue-soft)]"
            >
              编辑
            </button>
          </div>
          <div
            role="button"
            tabIndex={0}
            onClick={openPersonaModal}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openPersonaModal();
              }
            }}
            className="-mx-2 cursor-pointer rounded-xl px-2 py-1 transition-colors hover:bg-[var(--bg-hover)]/70 outline-none focus-visible:ring-2 focus-visible:ring-[#007AFF]"
          >
            <p className="line-clamp-4 text-[13.5px] leading-[1.72] text-[var(--text-secondary)]">
              {activeBot.systemPrompt ||
                '尚未设定灵魂人设，点击「编辑」定义你的专属风格、沟通语气与行为准则…'}
            </p>
          </div>
        </section>

        {/* ==================== 3. 核心设定 4 行苹果分组白卡 ==================== */}
        <section className="bot-stage-card divide-y divide-[var(--hairline)]">
          {/* Row 1：主力大脑 */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 sm:flex-nowrap sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[9px] bg-[#007AFF]/10 text-[#007AFF]">
                <Cpu className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-medium text-[var(--text-primary)]">主力大脑</span>
                  {activeBot.bindingStatus === 'fallback' && (
                    <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                      已回退
                    </span>
                  )}
                </div>
                <p className="truncate text-[12px] text-[var(--text-tertiary)]">
                  {fallbackProviderName
                    ? `异常时自动回退 ${fallbackProviderName}`
                    : '异常时跟随全局多油箱自动兜底'}
                </p>
              </div>
            </div>

            <div data-bot-popover="model-menu" className="relative shrink-0 max-w-full">
              <button
                type="button"
                data-testid="bot-model-picker-btn"
                aria-haspopup="listbox"
                aria-expanded={modelMenuOpen}
                onClick={() => {
                  setModelMenuOpen((v) => !v);
                  setFallbackMenuOpen(false);
                  setAvatarPopoverOpen(false);
                  setHeroMenuOpen(false);
                }}
                className="inline-flex h-[34px] max-w-full cursor-pointer items-center gap-2 rounded-full bg-[var(--bg-subtle)] px-3 text-[13px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline)] transition-colors hover:bg-[var(--bg-hover)] outline-none focus-visible:ring-2 focus-visible:ring-[#007AFF]"
              >
                <span className="h-[7px] w-[7px] shrink-0 rounded-full bg-[#22C55E] shadow-[0_0_0_2.5px_rgba(34,197,94,0.16)]" />
                <span className="max-w-[160px] truncate">{primaryModelLabel}</span>
                {primaryProviderShort &&
                  !primaryModelLabel.toLowerCase().includes(primaryProviderShort.toLowerCase()) && (
                    <span className="hidden truncate font-normal text-[var(--text-tertiary)] sm:inline">
                      · {primaryProviderShort}
                    </span>
                  )}
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)] transition-transform duration-150 ${
                    modelMenuOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {modelMenuPresence.mounted && (
                <div
                  role="listbox"
                  aria-label="选择主力大脑模型"
                  data-leaving={modelMenuPresence.leaving ? 'true' : undefined}
                  className="bot-stage-popover porcelain-scroll absolute top-[40px] right-0 z-40 max-h-[300px] w-[min(320px,calc(100vw-2.5rem))] origin-top-right overflow-y-auto rounded-[18px] p-1.5 text-[12.5px]"
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={!activeBot.model}
                    onClick={() => handleSelectPrimaryModel('__global_default__')}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[11px] px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      跟随全局默认主力大脑
                    </span>
                    {!activeBot.model && <Check className="h-3.5 w-3.5 shrink-0 text-[#007AFF]" />}
                  </button>
                  <div className="my-1 h-px bg-[var(--hairline)]" />
                  {availableModels.map((item) => {
                    const isSelected = matchedPrimaryModel?.key === item.key;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onClick={() => handleSelectPrimaryModel(item.key)}
                        className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[11px] px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] ${
                          isSelected ? 'bg-[var(--accent-blue-soft)]/70' : ''
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-[var(--text-primary)]">
                            {item.baseLabel || item.label}
                          </div>
                          <div className="truncate text-[11px] text-[var(--text-tertiary)]">
                            {item.providerName}
                          </div>
                        </div>
                        {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-[#007AFF]" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Row 2：思考深度 */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 sm:flex-nowrap sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[9px] bg-[#7C5CE0]/10 text-[#6B4FD6] dark:text-[#A78BFA]">
                <Lightbulb className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-[var(--text-primary)]">思考深度</div>
                <p className="truncate text-[12px] text-[var(--text-tertiary)]">
                  日常对话与组件生长的推理档位
                </p>
              </div>
            </div>

            <div
              role="radiogroup"
              aria-label="专属思考深度"
              className="inline-flex shrink-0 items-center rounded-full bg-[var(--bg-subtle)] p-[3px]"
            >
              {EFFORT_OPTIONS.map((opt) => {
                const currentEffort = activeBot.effort ?? 'high';
                const active = currentEffort === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => void patchActiveBot({ effort: opt.value })}
                    className={`h-[26px] cursor-pointer rounded-full px-3 text-[12.5px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[#007AFF] ${
                      active
                        ? 'bg-[var(--surface-card)] font-semibold text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.08),0_2px_6px_-1px_rgba(15,23,42,0.06)]'
                        : 'font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Row 3：专属记忆 */}
          <button
            type="button"
            data-testid="bot-memory-drawer-btn"
            onClick={handleOpenMemoryDrawer}
            className="flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]/55 sm:px-6 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#007AFF]"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[9px] bg-[#34C759]/12 text-[#248A3D] dark:text-[#6EE7B7]">
                <CapsuleIcon className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-[var(--text-primary)]">专属记忆</div>
                <p className="truncate text-[12px] text-[var(--text-tertiary)]">
                  {activeBot.memoryIsolated
                    ? '独立隔离，仅沉淀属于该 Bot 的偏好与经验'
                    : '与当前画布空间共享记忆'}
                </p>
              </div>
            </div>
            <span className="inline-flex shrink-0 items-center gap-1 text-[13px] tabular-nums text-[var(--text-secondary)]">
              <span>已沉淀 {memoryCount} 条</span>
              <ChevronRight className="h-4 w-4 text-[var(--text-tertiary)]" />
            </span>
          </button>

          {/* Row 4：定时巡检 */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 sm:flex-nowrap sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[9px] bg-[#D97706]/10 text-[#B45309] dark:text-[#FBBF24]">
                <Clock className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-medium text-[var(--text-primary)]">定时巡检</span>
                  {scheduleActive && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                  )}
                </div>
                <p className="truncate text-[12px] text-[var(--text-tertiary)] tabular-nums">
                  {activeBot.schedule.label || '每天 09:00'} ·{' '}
                  {scheduleActive ? '已开启自动巡检' : '汇总白板进展并推送简报'}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              <button
                type="button"
                data-testid="bot-cap-schedule-btn"
                onClick={handleOpenSchedulePopover}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-1 text-[13px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>配置</span>
                <ChevronRight className="h-4 w-4 text-[var(--text-tertiary)]" />
              </button>
              <PorcelainSwitch
                checked={scheduleActive}
                onChange={handleQuickToggleSchedule}
                ariaLabel="开启或暂停定时巡检"
              />
            </div>
          </div>
        </section>

        {/* ==================== 4. 底部极轻「更多权限与备选油箱」渐进披露 ==================== */}
        <div className="flex justify-center pt-0.5">
          <button
            type="button"
            data-testid="bot-more-settings-toggle"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((v) => !v)}
            className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-medium transition-colors ${
              moreOpen
                ? 'bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                : 'text-[var(--text-tertiary)] hover:bg-[var(--bg-subtle)]/70 hover:text-[var(--text-secondary)]'
            }`}
          >
            <span>{moreOpen ? '收起更多权限与备选油箱' : '更多权限与备选油箱'}</span>
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform duration-180 ${
                moreOpen ? 'rotate-180' : ''
              }`}
            />
          </button>
        </div>

        {moreOpen && (
          <section
            data-testid="bot-more-settings-panel"
            className="bot-stage-card divide-y divide-[var(--hairline)]"
          >
            {/* 自动回退备选油箱 */}
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 sm:flex-nowrap sm:px-6">
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                  自动回退备选油箱
                </div>
                <p className="text-[12px] text-[var(--text-tertiary)]">
                  主力模型限流或不可用时自动切换的兜底渠道
                </p>
              </div>

              <div data-bot-popover="fallback-menu" className="relative shrink-0 max-w-full">
                <button
                  type="button"
                  data-testid="bot-fallback-picker-btn"
                  aria-haspopup="listbox"
                  aria-expanded={fallbackMenuOpen}
                  onClick={() => {
                    setFallbackMenuOpen((v) => !v);
                    setModelMenuOpen(false);
                    setAvatarPopoverOpen(false);
                    setHeroMenuOpen(false);
                  }}
                  className="inline-flex h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-[var(--bg-subtle)] px-3 text-[12.5px] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--hairline)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span className="max-w-[200px] truncate">
                    {activeBot.fallbackProviderId
                      ? `自动回退 · ${fallbackProviderName}`
                      : '跟随全局油箱池'}
                  </span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)] transition-transform duration-150 ${
                      fallbackMenuOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {fallbackMenuPresence.mounted && (
                  <div
                    role="listbox"
                    aria-label="选择自动回退备选油箱"
                    data-leaving={fallbackMenuPresence.leaving ? 'true' : undefined}
                    className="bot-stage-popover porcelain-scroll absolute right-0 bottom-[38px] z-40 max-h-[240px] w-[min(280px,calc(100vw-2.5rem))] origin-bottom-right overflow-y-auto rounded-[18px] p-1.5 text-[12.5px]"
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={!activeBot.fallbackProviderId}
                      onClick={() => handleSelectFallbackProvider('__none__')}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[11px] px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <span className="truncate text-[var(--text-primary)]">
                        不设独立回退（跟随全局油箱池）
                      </span>
                      {!activeBot.fallbackProviderId && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[#007AFF]" />
                      )}
                    </button>
                    <div className="my-1 h-px bg-[var(--hairline)]" />
                    {enabledProviders.map((prov) => {
                      const selected = activeBot.fallbackProviderId === prov.id;
                      return (
                        <button
                          key={prov.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onClick={() => handleSelectFallbackProvider(prov.id)}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[11px] px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] ${
                            selected ? 'bg-[var(--accent-blue-soft)]/70' : ''
                          }`}
                        >
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            自动回退 · {prov.name}
                          </span>
                          {selected && <Check className="h-3.5 w-3.5 shrink-0 text-[#007AFF]" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* 画布生长权限 */}
            <div
              data-testid="bot-cap-canvas-grow"
              className="flex items-center justify-between gap-3 px-5 py-3 sm:px-6"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                  画布生长权限
                </div>
                <p className="text-[12px] text-[var(--text-tertiary)]">
                  允许在白板上创建与演进自生长活组件
                </p>
              </div>
              <PorcelainSwitch
                size="sm"
                ariaLabel="画布生长权限"
                checked={activeBot.capabilities.canvasGrow}
                onChange={(next) =>
                  void patchActiveBot({
                    capabilities: { ...activeBot.capabilities, canvasGrow: next },
                  })
                }
              />
            </div>

            {/* 五层记忆召回 */}
            <div
              data-testid="bot-cap-memory-search"
              className="flex items-center justify-between gap-3 px-5 py-3 sm:px-6"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                  五层记忆召回
                </div>
                <p className="text-[12px] text-[var(--text-tertiary)]">
                  对话时自动检索历史档案与情景日记
                </p>
              </div>
              <PorcelainSwitch
                size="sm"
                ariaLabel="五层记忆召回"
                checked={activeBot.capabilities.memorySearch}
                onChange={(next) =>
                  void patchActiveBot({
                    capabilities: { ...activeBot.capabilities, memorySearch: next },
                  })
                }
              />
            </div>

            {/* 独立记忆隔离 */}
            <div
              data-testid="bot-cap-memory-isolated"
              className="flex items-center justify-between gap-3 px-5 py-3 sm:px-6"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                  独立记忆隔离
                </div>
                <p className="text-[12px] text-[var(--text-tertiary)]">
                  {activeBot.memoryIsolated
                    ? '严格独立隔离，绝不与其他 Bot 或空间串味'
                    : '已开启共享，将与当前画布空间互通记忆'}
                </p>
              </div>
              <PorcelainSwitch
                size="sm"
                ariaLabel="独立记忆隔离"
                checked={activeBot.memoryIsolated}
                onChange={(next) =>
                  void patchActiveBot(
                    { memoryIsolated: next },
                    next ? '已开启独立记忆隔离，绝不串味' : '已切换为与当前空间共享记忆'
                  )
                }
              />
            </div>

            {/* 底栏：前往模型供应商设置 */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-[22px] bg-[var(--bg-subtle)]/45 px-5 py-3 text-[12px] sm:px-6">
              <span className="text-[var(--text-tertiary)]">
                需要新增或调整 API / 本机 CLI 通道？
              </span>
              <button
                type="button"
                onClick={onOpenSettings}
                className="cursor-pointer font-medium text-[var(--accent-blue)] hover:underline"
              >
                管理全部模型供应商 →
              </button>
            </div>
          </section>
        )}
      </div>

      {/* ==================== GlassDialog：编辑灵魂人设 ==================== */}
      <GlassDialog open={visible && personaOpen} onOpenChange={setPersonaOpen}>
        <GlassDialogContent className="!w-[min(36rem,calc(100%-2rem))] !rounded-[28px] !px-5 !pt-5 !pb-4">
          <div className="flex items-center justify-between border-b border-[var(--hairline)] pb-3.5">
            <div className="flex items-center gap-2.5">
              <BotLiveAvatar
                avatarKind={activeBot.avatarKind}
                avatarPreset={activeBot.avatarPreset}
                avatarBlobUrl={activeBot.avatarBlobUrl}
                accentTint={activeBot.accentTint}
                breathingMotion={false}
                name={activeBot.name}
                size={34}
              />
              <div>
                <GlassDialogTitle className="!text-[16px]">
                  灵魂人设 · {activeBot.name}
                </GlassDialogTitle>
                <GlassDialogDescription className="!mt-0.5 !text-[12px]">
                  对话与定时巡检时自动生效的风格、语气与边界约束
                </GlassDialogDescription>
              </div>
            </div>
            <GlassButton
              size="sm"
              material="tinted"
              pull={false}
              onClick={() => setPersonaOpen(false)}
              aria-label="关闭人设编辑"
              className={`!h-8 !w-8 !px-0 ${PORCELAIN_GLASS_BTN_CLASS}`}
            >
              <X className="h-4 w-4" />
            </GlassButton>
          </div>

          <div className="space-y-3.5 py-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  角色短标
                </label>
                <GlassInput
                  size="md"
                  material="tinted"
                  clearLabel="清空角色短标"
                  value={personaRoleDraft}
                  onValueChange={setPersonaRoleDraft}
                  maxLength={48}
                  placeholder="如：白板实时生长"
                  className="!w-full border border-rail bg-[var(--surface-card)] text-[var(--text-primary)] shadow-sm"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  一句话定位
                </label>
                <GlassInput
                  size="md"
                  material="tinted"
                  clearLabel="清空一句话定位"
                  value={personaTaglineDraft}
                  onValueChange={setPersonaTaglineDraft}
                  maxLength={120}
                  placeholder="如：白板实时生长 · 专属 AI 伙伴"
                  className="!w-full border border-rail bg-[var(--surface-card)] text-[var(--text-primary)] shadow-sm"
                />
              </div>
            </div>

            <div>
              <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                完整灵魂提示词（称呼、语气、红线与偏好）
              </label>
              <textarea
                value={personaPromptDraft}
                onChange={(e) => setPersonaPromptDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                }}
                rows={6}
                maxLength={4000}
                placeholder="描述这个 Bot 的思考风格、输出格式和不可逾越的规矩…"
                className="porcelain-scroll selectable w-full resize-none rounded-2xl border border-rail bg-[var(--surface-card)]/90 px-3.5 py-2.5 text-[13px] leading-[1.6] text-[var(--text-primary)] focus:border-[var(--accent-blue)] focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <GlassButton
                size="md"
                material="tinted"
                pull={false}
                onClick={() => setPersonaOpen(false)}
                className={PORCELAIN_GLASS_BTN_CLASS}
              >
                取消
              </GlassButton>
              <button
                type="button"
                disabled={savingPersona || !personaPromptDraft.trim()}
                data-testid="bot-save-persona-btn"
                onClick={() => void submitSavePersona()}
                className="bot-primary-cta inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-5 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                {savingPersona && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{savingPersona ? '保存中…' : '保存人设'}</span>
              </button>
            </div>
          </div>
        </GlassDialogContent>
      </GlassDialog>

      {/* ==================== Portal 轻玻璃抽屉：专属记忆 ==================== */}
      {memoryDrawerPresence.mounted &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-leaving={memoryDrawerPresence.leaving ? 'true' : undefined}
            onClick={() => setMemoryDrawerOpen(false)}
            className="drawer-backdrop fixed inset-0 z-50 flex justify-end"
          >
            <aside
              data-leaving={memoryDrawerPresence.leaving ? 'true' : undefined}
              onClick={(e) => e.stopPropagation()}
              data-testid="bot-memory-drawer"
              className="drawer-panel flex h-full w-full max-w-[420px] flex-col border-l border-[var(--hairline)] bg-[var(--bg-canvas)]"
            >
              <div className="flex items-center justify-between gap-3 border-b border-[var(--hairline)] px-5 py-4">
                <div className="min-w-0">
                  <h3 className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
                    {activeBot.name} · 专属记忆
                  </h3>
                  <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                    {activeBot.memoryIsolated
                      ? '严格独立隔离，绝不串味给其他空间'
                      : '与当前画布空间共享记忆'}
                  </p>
                </div>
                <GlassButton
                  size="sm"
                  material="tinted"
                  pull={false}
                  onClick={() => setMemoryDrawerOpen(false)}
                  aria-label="关闭专属记忆抽屉"
                  className={`!h-8 !w-8 !px-0 ${PORCELAIN_GLASS_BTN_CLASS}`}
                >
                  <X className="h-4 w-4" />
                </GlassButton>
              </div>

              {/* 新增专属记忆表单 */}
              <div className="space-y-2.5 border-b border-[var(--hairline)] bg-[var(--bg-subtle)]/45 p-4">
                <GlassInput
                  size="md"
                  material="tinted"
                  clearLabel="清空标题"
                  value={newCapTitle}
                  onValueChange={setNewCapTitle}
                  placeholder="记忆标题（如：代码审美偏好 / 巡检重点）"
                  maxLength={80}
                  className="!w-full border border-rail bg-[var(--surface-card)] text-[var(--text-primary)] shadow-sm"
                />
                <textarea
                  value={newCapContent}
                  onChange={(e) => setNewCapContent(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  }}
                  rows={2}
                  placeholder="写下仅属于该 Bot 的专属经验、习惯或事实…"
                  maxLength={1200}
                  className="porcelain-scroll selectable w-full resize-none rounded-xl border border-rail bg-[var(--surface-card)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent-blue)] focus:outline-none"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={
                      savingCapsule ||
                      capsulesLoading ||
                      capsulesLoadedForBotId !== activeBot.id ||
                      !newCapTitle.trim() ||
                      !newCapContent.trim()
                    }
                    data-testid="bot-memory-add-btn"
                    onClick={() => void submitAddBotCapsule()}
                    className="bot-primary-cta inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {savingCapsule ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    <span>{savingCapsule ? '写入中…' : '写入记忆'}</span>
                  </button>
                </div>
              </div>

              {/* 专属记忆列表 */}
              <div className="porcelain-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto p-4">
                {capsulesLoading ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-[var(--text-tertiary)]">
                    <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-blue)]" />
                    <span>正在读取专属记忆…</span>
                  </div>
                ) : capsulesError ? (
                  <div className="rounded-2xl border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-4 py-3 text-[12.5px] text-[var(--status-danger)]">
                    {capsulesError}
                  </div>
                ) : (capsulesOwnerBotId === activeBot.id ? capsules : []).length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-12 text-center">
                    <CapsuleIcon className="h-8 w-8 text-[var(--text-tertiary)] opacity-55" />
                    <p className="mt-2.5 text-[13px] font-medium text-[var(--text-primary)]">
                      还没有专属记忆条目
                    </p>
                    <p className="mt-1 max-w-[260px] text-[12px] text-[var(--text-tertiary)]">
                      上方新增的记忆只会注入「{activeBot.name}」，长期记住你的习惯与偏好。
                    </p>
                  </div>
                ) : (
                  (capsulesOwnerBotId === activeBot.id ? capsules : []).map((cap) => (
                    <div key={cap.id} className="bot-stage-card rounded-2xl p-3.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                              {cap.title}
                            </span>
                            {cap.pinned && (
                              <span className="rounded-full bg-[var(--accent-blue-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-blue)]">
                                置顶
                              </span>
                            )}
                          </div>
                          <p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                            {cap.content}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            title={cap.pinned ? '取消置顶' : '置顶'}
                            onClick={() => void handleTogglePinCapsule(cap)}
                            className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors ${
                              cap.pinned
                                ? 'bg-[#007AFF] text-white'
                                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <Pin className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="删除该条记忆"
                            onClick={() => void handleDeleteBotCapsule(cap)}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger-soft)]"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </aside>
          </div>,
          document.body
        )}

      {/* ==================== GlassDialog：定时巡检设置 ==================== */}
      <GlassDialog open={visible && schedulePopoverOpen} onOpenChange={setSchedulePopoverOpen}>
        <GlassDialogContent
          data-testid="bot-schedule-modal"
          className="!w-[min(32rem,calc(100%-2rem))] !rounded-[28px] !px-5 !pt-5 !pb-4"
        >
          <div className="flex items-center justify-between border-b border-[var(--hairline)] pb-3.5">
            <div className="flex items-center gap-2">
              <Clock className="h-[18px] w-[18px] text-[var(--accent-blue)]" />
              <GlassDialogTitle className="!text-[16px]">
                定时巡检 · {activeBot.name}
              </GlassDialogTitle>
            </div>
            <GlassButton
              size="sm"
              material="tinted"
              pull={false}
              onClick={() => setSchedulePopoverOpen(false)}
              aria-label="关闭定时设置"
              className={`!h-8 !w-8 !px-0 ${PORCELAIN_GLASS_BTN_CLASS}`}
            >
              <X className="h-4 w-4" />
            </GlassButton>
          </div>

          <GlassDialogDescription className="sr-only">
            配置该 Bot 的每日只读巡检时间与任务提示词。
          </GlassDialogDescription>

          <div className="space-y-4 py-2">
            <div className="rounded-2xl bg-[var(--bg-subtle)]/70 p-3.5">
              <Switch
                checked={scheduleEnabledDraft}
                label="启用每日只读巡检"
                description="安全只读调脑，不改源码；关闭后即刻暂停定时任务"
                size="md"
                onChange={setScheduleEnabledDraft}
              />
            </div>

            <div>
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">
                  每日执行时间
                </span>
                {activeBot.scheduleJobStatus && (
                  <span className="rounded-full bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                    状态：
                    {activeBot.scheduleJobStatus === 'active'
                      ? '运行中'
                      : activeBot.scheduleJobStatus === 'paused'
                        ? '已暂停'
                        : activeBot.scheduleJobStatus === 'circuit_broken'
                          ? '已熔断'
                          : '待授权'}
                  </span>
                )}
              </div>

              {!scheduleTimeDirty && !isDailyCron(scheduleOriginalCron) && (
                <div className="mt-1.5 rounded-xl bg-[var(--bg-subtle)]/70 px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
                  当前保留自定义频次「{scheduleOriginalLabel}」（
                  <span className="mono-code">{scheduleOriginalCron}</span>
                  ），仅在下方选择新时间时才会切换为每日定点
                </div>
              )}

              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {QUICK_TIMES.map((t) => {
                  const isDailySelected =
                    (scheduleTimeDirty || isDailyCron(scheduleOriginalCron)) &&
                    scheduleTimeDraft === t;
                  return (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        setScheduleTimeDraft(t);
                        setScheduleTimeDirty(true);
                      }}
                      className={`h-8 cursor-pointer rounded-full px-3 text-[12.5px] font-medium tabular-nums transition-colors ${
                        isDailySelected
                          ? 'bg-[#007AFF] text-white'
                          : 'bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {t}
                    </button>
                  );
                })}
                <GlassInput
                  size="sm"
                  material="tinted"
                  type="time"
                  clearable={false}
                  value={scheduleTimeDraft}
                  onValueChange={(val) => {
                    setScheduleTimeDraft(val || '09:00');
                    setScheduleTimeDirty(true);
                  }}
                  aria-label="自定义巡检时间"
                  className="!w-28 tabular-nums border border-rail bg-[var(--surface-card)] text-[var(--text-primary)] shadow-sm"
                />
              </div>
            </div>

            <div>
              <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--text-secondary)]">
                巡检指令
              </label>
              <textarea
                value={schedulePromptDraft}
                onChange={(e) => setSchedulePromptDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                }}
                rows={3}
                maxLength={1000}
                placeholder="每次巡检要总结或提醒什么内容…"
                className="porcelain-scroll selectable w-full resize-none rounded-2xl border border-rail bg-[var(--surface-card)]/90 px-3.5 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent-blue)] focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <GlassButton
                size="md"
                material="tinted"
                pull={false}
                onClick={() => setSchedulePopoverOpen(false)}
                className={PORCELAIN_GLASS_BTN_CLASS}
              >
                取消
              </GlassButton>
              <button
                type="button"
                disabled={savingSchedule}
                data-testid="bot-save-schedule-btn"
                onClick={() => void submitSaveSchedule()}
                className="bot-primary-cta inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-5 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                {savingSchedule && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{savingSchedule ? '保存中…' : '保存定时规则'}</span>
              </button>
            </div>
          </div>
        </GlassDialogContent>
      </GlassDialog>
    </div>
  );
}
