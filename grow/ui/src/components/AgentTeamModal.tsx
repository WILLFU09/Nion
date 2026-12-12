import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Plus,
  Sparkles,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  Checkbox,
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
  GlassInput,
  GlassTabs,
  RailPanel,
  type GlassTabOption,
} from '@/lib/glass';
import { createAgent, deleteAgent, listAgents, updateAgent } from '../lib/api';
import type { AgentProfile, AppConfig, BrainId, BrainModelInfo } from '../lib/types';

export interface AgentTeamModalProps {
  open: boolean;
  config: AppConfig | null;
  agents: AgentProfile[];
  onAgentsChange: (next: AgentProfile[]) => void;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

const BRAIN_OPTIONS: readonly GlassTabOption<BrainId>[] = [
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'openai', label: 'OpenAI / 通用' },
  { value: 'anthropic', label: 'Claude' },
  { value: 'gemini', label: 'Gemini' },
];

const BRAIN_LABEL_MAP: Record<BrainId, string> = {
  antigravity: 'Antigravity',
  openai: 'OpenAI / 通用',
  anthropic: 'Claude',
  gemini: 'Gemini',
};

const FALLBACK_MODELS_BY_BRAIN: Record<BrainId, BrainModelInfo[]> = {
  antigravity: [
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5', brain: 'antigravity' },
    { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5', brain: 'antigravity' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon', brain: 'antigravity' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen', brain: 'antigravity' },
  ],
  openai: [
    { id: 'gpt-4.1', label: 'GPT-4.1', brain: 'openai' },
    { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', brain: 'openai' },
    { id: 'deepseek-chat', label: 'DeepSeek Chat', brain: 'openai' },
    { id: 'o4-mini', label: 'o4-mini', brain: 'openai' },
  ],
  anthropic: [
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', brain: 'anthropic' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', brain: 'anthropic' },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', brain: 'anthropic' },
  ],
  gemini: [
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', brain: 'gemini' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', brain: 'gemini' },
  ],
};

function getBrainLabel(brain: BrainId): string {
  return BRAIN_LABEL_MAP[brain] ?? brain;
}

function getModelSuggestions(config: AppConfig | null, brain: BrainId): BrainModelInfo[] {
  const fromCfg = config?.brains?.[brain]?.models ?? [];
  return fromCfg.length > 0 ? fromCfg : FALLBACK_MODELS_BY_BRAIN[brain];
}

interface AgentDraft {
  name: string;
  role: string;
  description: string;
  brain: BrainId;
  model: string;
  systemPrompt: string;
}

const EMPTY_DRAFT: AgentDraft = {
  name: '',
  role: 'specialist',
  description: '',
  brain: 'antigravity',
  model: 'claude-sonnet-5-5-high',
  systemPrompt: '',
};

export function AgentTeamModal({
  open,
  config,
  agents,
  onAgentsChange,
  onClose,
  onNotify,
}: AgentTeamModalProps) {
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<AgentDraft | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [createDraft, setCreateDraft] = useState<AgentDraft>(EMPTY_DRAFT);
  const [creating, setCreating] = useState(false);

  const refreshAgents = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await listAgents();
      onAgentsChange(list);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载多 Agent 编队失败');
    } finally {
      setLoading(false);
    }
  }, [onAgentsChange]);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setConfirmDeleteId(null);
    void refreshAgents();
  }, [open, refreshAgents]);

  const enabledCount = useMemo(() => agents.filter((a) => a.enabled).length, [agents]);

  const handleToggleEnabled = async (agent: AgentProfile, nextEnabled: boolean) => {
    if (savingId) return;
    setSavingId(agent.id);
    setErrorMsg(null);
    try {
      const updated = await updateAgent(agent.id, { enabled: nextEnabled });
      onAgentsChange(agents.map((a) => (a.id === agent.id ? updated : a)));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '更新启用状态失败');
    } finally {
      setSavingId(null);
    }
  };

  const openEditor = (agent: AgentProfile) => {
    if (expandedId === agent.id) {
      setExpandedId(null);
      setEditDraft(null);
      return;
    }
    setShowCreate(false);
    setConfirmDeleteId(null);
    setExpandedId(agent.id);
    setEditDraft({
      name: agent.name,
      role: agent.role,
      description: agent.description,
      brain: agent.brain,
      model: agent.model,
      systemPrompt: agent.systemPrompt,
    });
  };

  const handleSaveEdit = async (agentId: string) => {
    if (!editDraft || !editDraft.name.trim()) {
      setErrorMsg('请填写专家角色名称');
      throw new Error('角色名称不能为空');
    }
    if (savingId) return;
    setSavingId(agentId);
    setErrorMsg(null);
    try {
      const updated = await updateAgent(agentId, {
        name: editDraft.name.trim(),
        role: editDraft.role.trim() || 'specialist',
        description: editDraft.description.trim(),
        brain: editDraft.brain,
        model: editDraft.model.trim(),
        systemPrompt: editDraft.systemPrompt.trim(),
      });
      onAgentsChange(agents.map((a) => (a.id === agentId ? updated : a)));
      setExpandedId(null);
      setEditDraft(null);
      onNotify?.(`已更新专家「${updated.name}」配置`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存角色配置失败';
      setErrorMsg(msg);
      throw err;
    } finally {
      setSavingId(null);
    }
  };

  const handleCreate = async () => {
    if (!createDraft.name.trim()) {
      setErrorMsg('请先输入自定义专家名称');
      throw new Error('角色名称不能为空');
    }
    if (creating) return;
    setCreating(true);
    setErrorMsg(null);
    try {
      const created = await createAgent({
        name: createDraft.name.trim(),
        role: createDraft.role.trim() || 'custom',
        description: createDraft.description.trim() || '自定义专家角色',
        brain: createDraft.brain,
        model:
          createDraft.model.trim() ||
          getModelSuggestions(config, createDraft.brain)[0]?.id ||
          '',
        systemPrompt:
          createDraft.systemPrompt.trim() ||
          `你是「${createDraft.name.trim()}」，请从你的专业视角给出简洁、可落地的建议。`,
        enabled: true,
      });
      onAgentsChange([...agents, created]);
      setCreateDraft(EMPTY_DRAFT);
      setShowCreate(false);
      onNotify?.(`已创建专家「${created.name}」并加入协同编队`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '新建角色失败';
      setErrorMsg(msg);
      throw err;
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (agent: AgentProfile) => {
    if (deletingId || agent.builtin) return;
    setDeletingId(agent.id);
    setErrorMsg(null);
    try {
      await deleteAgent(agent.id);
      onAgentsChange(agents.filter((a) => a.id !== agent.id));
      setConfirmDeleteId(null);
      if (expandedId === agent.id) {
        setExpandedId(null);
        setEditDraft(null);
      }
      onNotify?.(`已删除角色「${agent.name}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '删除角色失败');
    } finally {
      setDeletingId(null);
    }
  };

  const renderBrainAndModelPicker = (
    draft: AgentDraft,
    setDraft: (next: AgentDraft) => void
  ) => {
    const suggestions = getModelSuggestions(config, draft.brain);
    const brainReady = config?.brains?.[draft.brain]?.ok;
    return (
      <div className="space-y-3">
        <div>
          <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
            绑定模型通道（可跨厂商混搭）
          </label>
          <GlassTabs<BrainId>
            aria-label="绑定模型通道"
            size="md"
            value={draft.brain}
            options={BRAIN_OPTIONS}
            onValueChange={(nextBrain) => {
              const nextModels = getModelSuggestions(config, nextBrain);
              setDraft({
                ...draft,
                brain: nextBrain,
                model: nextModels[0]?.id ?? '',
              });
            }}
            className="w-full justify-between"
          />
          {config && !brainReady && (
            <p className="mt-1.5 text-[11px] text-[var(--status-warn)]">
              当前通道尚未配置密钥，运行时会自动回退到已就绪的活跃大脑。
            </p>
          )}
        </div>

        <div>
          <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
            绑定模型 ID（支持点选或手填任意模型）
          </label>
          <GlassInput
            size="md"
            clearLabel="清空模型"
            value={draft.model}
            onValueChange={(val) => setDraft({ ...draft, model: val })}
            placeholder="例如 claude-opus-5-5-high / deepseek-reasoner / gpt-4.1"
            className="!w-full"
            inputClassName="font-mono text-[12.5px]"
          />
          {suggestions.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {suggestions.slice(0, 6).map((m) => {
                const picked = draft.model === m.id;
                return (
                  <GlassButton
                    key={m.id}
                    size="sm"
                    pull={false}
                    material={picked ? 'tinted' : 'clear'}
                    onClick={() => setDraft({ ...draft, model: m.id })}
                    className={
                      picked
                        ? '!h-7 !px-3 !text-[11.5px] bg-[#007AFF] text-white'
                        : '!h-7 !px-3 !text-[11.5px]'
                    }
                  >
                    {m.label}
                  </GlassButton>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <GlassDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <GlassDialogContent className="!w-[min(42rem,calc(100%-2rem))] !rounded-[28px] !px-5 !pt-5 !pb-4">
        {/* 顶部标题栏 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rail pb-3.5">
          <div className="flex items-center gap-2.5">
            <Users className="h-4.5 w-4.5 text-[var(--accent-blue)]" />
            <GlassDialogTitle id="agent-team-modal-title" className="!text-[16px]">
              多 Agent 协同编队
            </GlassDialogTitle>
            <GlassBadge
              speed={0.3}
              tint={0.85}
              className="!w-20 !bg-[#007AFF] text-white tabular-nums"
            >
              {`已选 ${enabledCount} 位`}
            </GlassBadge>
          </div>

          <div className="flex items-center gap-2">
            <GlassButton
              size="sm"
              icon={<Plus className="h-3.5 w-3.5" />}
              iconPosition="start"
              onClick={() => {
                setExpandedId(null);
                setEditDraft(null);
                setShowCreate((v) => !v);
              }}
            >
              {showCreate ? '收起新建' : '新建专属角色'}
            </GlassButton>
            <GlassButton
              size="sm"
              pull={false}
              onClick={onClose}
              aria-label="关闭多 Agent 编队"
              className="!w-8 !px-0"
            >
              <X className="h-4 w-4" />
            </GlassButton>
          </div>
        </div>

        <GlassDialogDescription className="sr-only">
          勾选参与并行分析与挑刺的专家角色，可为每位专家独立绑定跨厂商模型通道与专属提示词。
        </GlassDialogDescription>

        {/* 独立滚动内容区（GlassDialogContent 自身不滚动，以保护玻璃外沿光学采样） */}
        <div className="porcelain-scroll min-h-0 max-h-[60dvh] flex-1 space-y-3 overflow-y-auto py-1 pr-1">
          {errorMsg && (
            <div className="border border-[var(--status-danger)]/25 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
              {errorMsg}
            </div>
          )}

          {showCreate && (
            <RailPanel rivets className="space-y-3">
              <div className="flex items-center justify-between border-b border-rail pb-2.5">
                <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                  <span>新建自定义专家 Agent</span>
                </span>
                <GlassButton
                  size="sm"
                  pull={false}
                  onClick={() => setShowCreate(false)}
                  className="!h-7 !px-3 !text-[12px]"
                >
                  取消
                </GlassButton>
              </div>

              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                    角色名称
                  </label>
                  <GlassInput
                    size="md"
                    clearLabel="清空名称"
                    value={createDraft.name}
                    onValueChange={(val) => setCreateDraft({ ...createDraft, name: val })}
                    placeholder="例如：产品文案官"
                    className="!w-full"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                    一句话职责
                  </label>
                  <GlassInput
                    size="md"
                    clearLabel="清空职责"
                    value={createDraft.description}
                    onValueChange={(val) => setCreateDraft({ ...createDraft, description: val })}
                    placeholder="例如：打磨界面文案与交互体验"
                    className="!w-full"
                  />
                </div>
              </div>

              <div className="mt-3">
                {renderBrainAndModelPicker(createDraft, setCreateDraft)}
              </div>

              <div className="mt-3">
                <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  系统提示词（角色性格与分析视角）
                </label>
                <textarea
                  rows={3}
                  value={createDraft.systemPrompt}
                  onChange={(e) => setCreateDraft({ ...createDraft, systemPrompt: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  }}
                  placeholder="说明这位专家擅长什么、输出应该关注哪些要点…"
                  className="porcelain-scroll selectable w-full resize-none border border-rail bg-[var(--surface-card)]/80 px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent-blue)] focus:outline-none"
                />
              </div>

              <div className="mt-3.5 flex items-center justify-end gap-2.5">
                <GlassButton size="sm" onClick={() => setShowCreate(false)}>
                  取消
                </GlassButton>
                <GlassActionButton
                  size="sm"
                  material="tinted"
                  className="bg-[#007AFF] text-white"
                  pendingLabel="创建中"
                  successLabel="已加入"
                  errorLabel="重试创建"
                  resetAfter={1400}
                  disabled={creating || !createDraft.name.trim()}
                  onAction={handleCreate}
                >
                  创建并加入编队
                </GlassActionButton>
              </div>
            </RailPanel>
          )}

          {loading && agents.length === 0 ? (
            <div className="py-12 text-center text-[12.5px] text-[var(--text-tertiary)]">
              正在加载专家编队…
            </div>
          ) : (
            agents.map((agent) => {
              const isExpanded = expandedId === agent.id && editDraft !== null;
              const isConfirmDelete = confirmDeleteId === agent.id;
              return (
                <RailPanel
                  key={agent.id}
                  rivets
                  padded={false}
                  bodyClassName="p-3.5"
                  className={!agent.enabled ? 'opacity-75' : ''}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <div className="pt-0.5">
                        <Checkbox
                          checked={agent.enabled}
                          label=""
                          size="md"
                          disabled={savingId === agent.id}
                          onChange={(next) => void handleToggleEnabled(agent, next)}
                        />
                      </div>

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                            {agent.name}
                          </span>
                          <span className="border border-rail bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                            {getBrainLabel(agent.brain)} · {agent.model || '默认模型'}
                          </span>
                        </div>
                        {agent.description && (
                          <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                            {agent.description}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <GlassButton
                        size="sm"
                        pull={false}
                        icon={
                          isExpanded ? (
                            <ChevronUp className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )
                        }
                        onClick={() => openEditor(agent)}
                        className="!h-8 !px-3 !text-[12px]"
                      >
                        {isExpanded ? '收起' : '配模型'}
                      </GlassButton>
                      {!agent.builtin && (
                        <GlassButton
                          size="sm"
                          pull={false}
                          onClick={() => setConfirmDeleteId(isConfirmDelete ? null : agent.id)}
                          aria-label={`删除 ${agent.name}`}
                          className="!h-8 !w-8 !px-0"
                        >
                          <Trash2 className="h-3.5 w-3.5 text-[var(--status-danger)]" />
                        </GlassButton>
                      )}
                    </div>
                  </div>

                  {isConfirmDelete && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border border-[var(--status-danger)]/25 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px]">
                      <span className="text-[var(--status-danger)]">
                        确认删除自定义角色「{agent.name}」？
                      </span>
                      <div className="flex items-center gap-2">
                        <GlassButton
                          size="sm"
                          pull={false}
                          onClick={() => setConfirmDeleteId(null)}
                          className="!h-7 !px-3 !text-[11.5px]"
                        >
                          取消
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          pull={false}
                          material="tinted"
                          disabled={deletingId === agent.id}
                          onClick={() => void handleDelete(agent)}
                          className="!h-7 !px-3 !text-[11.5px] bg-[var(--status-danger)] text-white"
                        >
                          {deletingId === agent.id ? '删除中…' : '确认删除'}
                        </GlassButton>
                      </div>
                    </div>
                  )}

                  {isExpanded && editDraft && (
                    <div className="mt-3.5 space-y-3 border-t border-rail pt-3.5">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                            角色名称
                          </label>
                          <GlassInput
                            size="md"
                            clearLabel="清空名称"
                            value={editDraft.name}
                            onValueChange={(val) => setEditDraft({ ...editDraft, name: val })}
                            className="!w-full"
                          />
                        </div>
                        <div>
                          <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                            职责说明
                          </label>
                          <GlassInput
                            size="md"
                            clearLabel="清空职责"
                            value={editDraft.description}
                            onValueChange={(val) => setEditDraft({ ...editDraft, description: val })}
                            className="!w-full"
                          />
                        </div>
                      </div>

                      {renderBrainAndModelPicker(editDraft, setEditDraft)}

                      <div>
                        <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                          系统提示词
                        </label>
                        <textarea
                          rows={3}
                          value={editDraft.systemPrompt}
                          onChange={(e) => setEditDraft({ ...editDraft, systemPrompt: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          }}
                          className="porcelain-scroll selectable w-full resize-none border border-rail bg-[var(--surface-card)]/80 px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent-blue)] focus:outline-none"
                        />
                      </div>

                      <div className="flex items-center justify-end gap-2.5">
                        <GlassButton
                          size="sm"
                          onClick={() => {
                            setExpandedId(null);
                            setEditDraft(null);
                          }}
                        >
                          取消
                        </GlassButton>
                        <GlassActionButton
                          size="sm"
                          material="tinted"
                          className="bg-[#007AFF] text-white"
                          pendingLabel="保存中"
                          successLabel="已保存"
                          errorLabel="重试保存"
                          resetAfter={1400}
                          disabled={savingId === agent.id || !editDraft.name.trim()}
                          onAction={() => handleSaveEdit(agent.id)}
                        >
                          保存配置
                        </GlassActionButton>
                      </div>
                    </div>
                  )}
                </RailPanel>
              );
            })
          )}
        </div>

        <footer className="border-t border-rail pt-3 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
          开启多 Agent 协同后，已勾选的专家会使用各自绑定的模型并行分析与挑刺，最后由主大脑汇总并原子落盘。
        </footer>
      </GlassDialogContent>
    </GlassDialog>
  );
}
