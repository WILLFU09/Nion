import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  Gauge,
  Globe,
  KeyRound,
  RefreshCw,
  Upload,
} from 'lucide-react';
import {
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassInput,
  GlassSelect,
  GlassTabs,
  RailDivider,
  RailPanel,
  RailSectionHeader,
  type GlassSelectOption,
  type GlassTabOption,
} from '@/lib/glass';
import {
  downloadBackup,
  getConfig,
  importBackup,
  openWorkspaceDir,
  patchConfig,
  testBrainConnection,
} from '../lib/api';
import type {
  AppConfig,
  BrainId,
  BrainModelInfo,
  BrainTestResult,
  UsageReport,
} from '../lib/types';
import { usePresence } from '../lib/usePresence';

export interface BrainPopoverProps {
  open: boolean;
  onClose: () => void;
  config: AppConfig | null;
  onConfigUpdated: (next: AppConfig) => void;
  onOpenDiagnostics: () => void;
  diagnosticsAlert?: boolean;
  usage?: UsageReport | null;
  refreshingUsage?: boolean;
  onRefreshUsage?: () => void;
  onNotify?: (msg: string) => void;
}

const BRAIN_TAB_OPTIONS: readonly GlassTabOption<BrainId>[] = [
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'openai', label: 'OpenAI/通用' },
  { value: 'anthropic', label: 'Claude' },
  { value: 'gemini', label: 'Gemini' },
];

type OpenAiPresetId = 'openai' | 'deepseek' | 'openrouter' | 'ollama';

const OPENAI_PRESETS: Array<{
  id: OpenAiPresetId;
  label: string;
  baseUrl: string;
  model: string;
  models: string[];
  localNoKey: boolean;
}> = [
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1',
    models: ['gpt-4.1', 'o4-mini', 'gpt-4o'],
    localNoKey: false,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    localNoKey: false,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-sonnet-4',
    models: ['anthropic/claude-sonnet-4', 'openai/gpt-4.1', 'deepseek/deepseek-r1'],
    localNoKey: false,
  },
  {
    id: 'ollama',
    label: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5-coder:14b',
    models: ['qwen2.5-coder:14b', 'deepseek-r1:14b', 'llama3.2'],
    localNoKey: true,
  },
];

const OPENAI_PRESET_TABS: readonly GlassTabOption<OpenAiPresetId>[] = OPENAI_PRESETS.map((p) => ({
  value: p.id,
  label: p.label,
}));

const FALLBACK_MODELS: Record<BrainId, BrainModelInfo[]> = {
  antigravity: [],
  gemini: [
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', brain: 'gemini' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', brain: 'gemini' },
    { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite', brain: 'gemini' },
  ],
  openai: [
    { id: 'gpt-4.1', label: 'GPT-4.1', brain: 'openai' },
    { id: 'o4-mini', label: 'o4-mini', brain: 'openai' },
    { id: 'deepseek-chat', label: 'DeepSeek Chat', brain: 'openai' },
    { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', brain: 'openai' },
  ],
  anthropic: [
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', brain: 'anthropic' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', brain: 'anthropic' },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', brain: 'anthropic' },
  ],
};

function resolveModels(config: AppConfig | null, brain: BrainId): BrainModelInfo[] {
  const list = config?.brains?.[brain]?.models ?? [];
  return list.length > 0 ? list : FALLBACK_MODELS[brain];
}

function isLocalEndpoint(url: string): boolean {
  const s = url.trim().toLowerCase();
  return s.includes('127.0.0.1') || s.includes('localhost');
}

function formatResetShort(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffMin = Math.round((d.getTime() - Date.now()) / 60000);
  if (diffMin <= 0) return '即将重置';
  if (diffMin < 60) return `${diffMin} 分钟后重置`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return m > 0 ? `${h} 小时 ${m} 分后重置` : `${h} 小时后重置`;
}

export function BrainPopover({
  open,
  onClose,
  config,
  onConfigUpdated,
  onOpenDiagnostics,
  diagnosticsAlert = false,
  usage = null,
  refreshingUsage = false,
  onRefreshUsage,
  onNotify,
}: BrainPopoverProps) {
  const { mounted, leaving } = usePresence(open, 170);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  const [activeTab, setActiveTab] = useState<BrainId>(config?.brain ?? 'antigravity');

  // Gemini 表单
  const [pendingGeminiModel, setPendingGeminiModel] = useState('');
  const [geminiKeyDraft, setGeminiKeyDraft] = useState('');

  // OpenAI / 通用兼容协议表单
  const [openaiBaseUrl, setOpenaiBaseUrl] = useState('https://api.openai.com/v1');
  const [openaiKeyDraft, setOpenaiKeyDraft] = useState('');
  const [openaiModelDraft, setOpenaiModelDraft] = useState('gpt-4.1');

  // Anthropic Claude 表单
  const [anthropicBaseUrl, setAnthropicBaseUrl] = useState('');
  const [anthropicKeyDraft, setAnthropicKeyDraft] = useState('');
  const [anthropicModelDraft, setAnthropicModelDraft] = useState('claude-sonnet-4-6');

  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testingBrain, setTestingBrain] = useState(false);
  const [testResult, setTestResult] = useState<BrainTestResult | null>(null);
  const [dirFeedback, setDirFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [exportingBackup, setExportingBackup] = useState(false);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<File | null>(null);
  const [importingBackup, setImportingBackup] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(
    () => () => {
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    },
    []
  );

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      if (config) {
        setActiveTab(config.brain);
        setOpenaiBaseUrl(config.openaiBaseUrl || 'https://api.openai.com/v1');
        setOpenaiModelDraft(
          config.openaiModel ||
            (config.brain === 'openai' && config.model ? config.model : 'gpt-4.1')
        );
        setAnthropicBaseUrl(config.anthropicBaseUrl || '');
        setAnthropicModelDraft(
          config.anthropicModel ||
            (config.brain === 'anthropic' && config.model ? config.model : 'claude-sonnet-4-6')
        );
      }
      setPendingGeminiModel('');
      setGeminiKeyDraft('');
      setOpenaiKeyDraft('');
      setAnthropicKeyDraft('');
      setPendingRestoreFile(null);
      setTestResult(null);
      setErrorMsg(null);
    }
    wasOpenRef.current = open;
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (importingBackup) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('[data-brain-trigger="true"]')) return;
      if (target?.closest?.('[data-glass-popup], [role="listbox"]')) return;
      if (panelRef.current && !panelRef.current.contains(target)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (pendingRestoreFile && !importingBackup) setPendingRestoreFile(null);
        else if (!importingBackup) onClose();
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, pendingRestoreFile, importingBackup, onClose]);

  const brainStatus = config?.brains?.[activeTab];
  const models = useMemo(() => resolveModels(config, activeTab), [config, activeTab]);

  const modelSelectOptions = useMemo<GlassSelectOption[]>(
    () => models.map((m) => ({ value: m.id, label: m.label })),
    [models]
  );

  const currentModelInfo = useMemo(() => {
    if (!config) return null;
    if (activeTab === 'gemini' && !config.hasGeminiApiKey && pendingGeminiModel) {
      return (
        models.find((m) => m.id === pendingGeminiModel) ?? {
          id: pendingGeminiModel,
          label: pendingGeminiModel,
          brain: 'gemini' as const,
        }
      );
    }
    if (config.brain === activeTab) {
      return (
        models.find((m) => m.id === config.model) ??
        (config.model
          ? { id: config.model, label: config.model, brain: activeTab }
          : models[0] ?? null)
      );
    }
    return models[0] ?? null;
  }, [config, activeTab, models, pendingGeminiModel]);

  const matchedOpenAiPreset = useMemo<OpenAiPresetId | null>(() => {
    const clean = openaiBaseUrl.trim().toLowerCase();
    const hit = OPENAI_PRESETS.find((p) => p.baseUrl.toLowerCase() === clean);
    return hit ? hit.id : null;
  }, [openaiBaseUrl]);

  const applyConfigPatch = async (
    patch: Parameters<typeof patchConfig>[0],
    okMsg: string,
    errFallback: string,
    onSuccess?: () => void
  ) => {
    setSaving(true);
    setErrorMsg(null);
    try {
      const updated = await patchConfig(patch);
      onConfigUpdated(updated);
      onSuccess?.();
      onNotify?.(okMsg);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : errFallback);
      throw err;
    } finally {
      setSaving(false);
    }
  };

  const handleSwitchBrain = async (nextBrain: BrainId) => {
    setActiveTab(nextBrain);
    setTestResult(null);
    setErrorMsg(null);
    if (!config || config.brain === nextBrain) return;

    if (!config.brains?.[nextBrain]?.ok) return;

    const defaultModel =
      nextBrain === 'openai'
        ? config.openaiModel || resolveModels(config, 'openai')[0]?.id || 'gpt-4.1'
        : nextBrain === 'anthropic'
          ? config.anthropicModel ||
            resolveModels(config, 'anthropic')[0]?.id ||
            'claude-sonnet-4-6'
          : resolveModels(config, nextBrain)[0]?.id ?? '';

    const label = BRAIN_TAB_OPTIONS.find((t) => t.value === nextBrain)?.label || nextBrain;
    try {
      await applyConfigPatch(
        { brain: nextBrain, model: defaultModel },
        `已切换至 ${label}`,
        '切换失败'
      );
    } catch {
      /* 错误已写入 errorMsg */
    }
  };

  const handleSelectModel = async (modelId: string) => {
    if (activeTab === 'gemini' && !config?.hasGeminiApiKey) {
      setPendingGeminiModel(modelId);
      setErrorMsg(null);
      onNotify?.('已预选模型，填写并保存 Gemini API Key 后生效');
      return;
    }
    try {
      await applyConfigPatch({ brain: activeTab, model: modelId }, '已切换模型', '切换模型失败');
    } catch {
      /* 错误已写入 errorMsg */
    }
  };

  const handleTestBrain = async () => {
    if (testingBrain) return;
    setTestingBrain(true);
    setErrorMsg(null);
    const targetModel =
      activeTab === 'openai'
        ? openaiModelDraft.trim() || undefined
        : activeTab === 'anthropic'
          ? anthropicModelDraft.trim() || undefined
          : currentModelInfo?.id;
    try {
      const res = await testBrainConnection(activeTab, targetModel);
      setTestResult(res);
      if (res.ok) {
        onNotify?.(`通道测速通过（${res.latencyMs}ms）`);
      } else if (res.error) {
        setErrorMsg(res.error);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '测速请求失败');
    } finally {
      setTestingBrain(false);
    }
  };

  const handleSaveGeminiKey = async () => {
    const trimmed = geminiKeyDraft.trim();
    if (!trimmed || saving) return;
    const targetModel =
      pendingGeminiModel ||
      (config?.brain === 'gemini' && config.model
        ? config.model
        : models[0]?.id || 'gemini-2.5-pro');
    await applyConfigPatch(
      { brain: 'gemini', geminiApiKey: trimmed, model: targetModel },
      '已保存并切换至 Gemini API',
      '保存 API Key 失败',
      () => {
        setGeminiKeyDraft('');
        setPendingGeminiModel('');
      }
    );
  };

  const handleSaveOpenAI = async () => {
    if (saving) return;
    const baseUrl = openaiBaseUrl.trim() || 'https://api.openai.com/v1';
    const modelId = openaiModelDraft.trim() || 'gpt-4.1';
    const key = openaiKeyDraft.trim();
    if (!key && !config?.hasOpenaiApiKey && !isLocalEndpoint(baseUrl)) {
      setErrorMsg('远端接口需要填写 API Key（或改用本地 Ollama 地址）');
      throw new Error('缺少 API Key');
    }
    await applyConfigPatch(
      {
        brain: 'openai',
        openaiBaseUrl: baseUrl,
        openaiModel: modelId,
        model: modelId,
        ...(key ? { openaiApiKey: key } : {}),
      },
      `已切换至 ${modelId}`,
      '保存 OpenAI/通用接口配置失败',
      () => setOpenaiKeyDraft('')
    );
  };

  const handleSaveAnthropic = async () => {
    if (saving) return;
    const modelId = anthropicModelDraft.trim() || 'claude-sonnet-4-6';
    const key = anthropicKeyDraft.trim();
    const baseUrl = anthropicBaseUrl.trim();
    if (!key && !config?.hasAnthropicApiKey) {
      setErrorMsg('请先填写 Anthropic API Key');
      throw new Error('缺少 API Key');
    }
    await applyConfigPatch(
      {
        brain: 'anthropic',
        anthropicModel: modelId,
        model: modelId,
        ...(key ? { anthropicApiKey: key } : {}),
        ...(baseUrl ? { anthropicBaseUrl: baseUrl } : {}),
      },
      `已切换至 ${modelId}`,
      '保存 Claude 接口配置失败',
      () => setAnthropicKeyDraft('')
    );
  };

  const handleOpenDir = async () => {
    const dir = config?.growDir || config?.workspaceDir || '';
    const res = await openWorkspaceDir(dir);
    setDirFeedback(
      res === 'opened' ? '已打开目录' : res === 'copied' ? '已复制路径' : dir || '未获取路径'
    );
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      setDirFeedback(null);
    }, 2200);
  };

  const handleExportBackup = async () => {
    if (exportingBackup) return;
    setExportingBackup(true);
    setErrorMsg(null);
    try {
      const { filename } = await downloadBackup();
      onNotify?.(`已导出备份：${filename}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '打包备份失败');
    } finally {
      setExportingBackup(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!pendingRestoreFile || importingBackup) return;
    setImportingBackup(true);
    setErrorMsg(null);
    try {
      const res = await importBackup(pendingRestoreFile);
      const { modules: modCount, echoItems, collections, blobs } = res.summary;
      setPendingRestoreFile(null);
      onClose();
      getConfig().then(onConfigUpdated).catch(() => {});
      onNotify?.(
        `备份已恢复（${modCount} 个模块 · ${echoItems} 条记忆 · ${collections} 条记录 · ${blobs} 个附件），正在同步画布…`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '恢复备份失败');
      throw err;
    } finally {
      setImportingBackup(false);
    }
  };

  if (!mounted) return null;

  const showUsageBars =
    activeTab === 'antigravity' &&
    usage &&
    (usage.fiveHourPct !== null || usage.weeklyPct !== null);

  const statusHeadline =
    activeTab === 'antigravity'
      ? brainStatus?.ok
        ? 'Antigravity 已就绪（内置 Claude + Gemini）'
        : brainStatus?.reason || '未检测到本地 agy CLI'
      : activeTab === 'openai'
        ? brainStatus?.ok
          ? isLocalEndpoint(openaiBaseUrl)
            ? '本地模型通道已连通（免 Key）'
            : 'OpenAI 兼容接口已连接'
          : '填写 OpenAI / DeepSeek / Ollama 地址即可使用'
        : activeTab === 'anthropic'
          ? brainStatus?.ok
            ? 'Claude API 已连接'
            : '尚未配置 Anthropic API Key'
          : brainStatus?.ok
            ? 'Gemini API 已连接'
            : '尚未配置 Gemini API Key';

  const keyRevealToggle = (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setShowKey((v) => !v);
      }}
      aria-label={showKey ? '隐藏密钥' : '显示密钥'}
      className="flex cursor-pointer items-center justify-center p-0.5 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
    >
      {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
    </button>
  );

  return (
    <RailPanel
      ref={panelRef}
      rivets
      elevated
      padded={false}
      role="dialog"
      aria-label="四通道大脑配置与备份"
      data-leaving={leaving ? 'true' : undefined}
      className="porcelain-scroll pop-surface fixed top-12 right-5 z-50 max-h-[calc(100vh-4rem)] w-[396px] max-w-[calc(100vw-2rem)] overflow-y-auto backdrop-blur-2xl"
      bodyClassName="space-y-3.5 p-4"
    >
      <RailSectionHeader
        bordered={false}
        className="!px-0 !pt-0 !pb-1"
        eyebrow="FOUR-BRAIN ADAPTER"
        title={
          <span className="inline-flex items-center gap-2">
            <span>大脑通道与工作台数据</span>
            {config?.brain === activeTab && (
              <GlassBadge className="w-16 bg-[#007AFF]">使用中</GlassBadge>
            )}
          </span>
        }
        trailing={
          <GlassButton
            size="sm"
            material="clear"
            pull={false}
            disabled={testingBrain}
            icon={<Gauge className={testingBrain ? 'animate-spin' : ''} />}
            iconPosition="start"
            onClick={() => void handleTestBrain()}
            className="!h-7 !px-2.5 !text-[11.5px]"
          >
            {testingBrain
              ? '测速中…'
              : testResult?.ok
                ? `${testResult.latencyMs}ms`
                : '连通测速'}
          </GlassButton>
        }
      />

      {/* 四通道切换透镜游走 GlassTabs */}
      <div className="overflow-x-auto [scrollbar-width:none]">
        <GlassTabs<BrainId>
          aria-label="大脑通道切换"
          size="sm"
          value={activeTab}
          onValueChange={(next) => void handleSwitchBrain(next)}
          options={BRAIN_TAB_OPTIONS}
          className="w-full justify-between"
        />
      </div>

      {/* 连接状态条 */}
      <div className="flex items-center justify-between gap-2 border border-rail bg-[var(--bg-canvas-subtle)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              brainStatus?.ok ? 'bg-[var(--status-ok)]' : 'bg-[var(--status-warn)]'
            }`}
          />
          <span className="truncate text-[12px] text-[var(--text-primary)]">{statusHeadline}</span>
        </div>
        {testResult?.ok && (
          <span className="tabular-nums shrink-0 text-[11px] font-medium text-[var(--status-ok)]">
            {testResult.latencyMs}ms
          </span>
        )}
      </div>

      {/* Antigravity 与 Gemini 的拉丝 GlassSelect 模型选择 */}
      {(activeTab === 'antigravity' || activeTab === 'gemini') && (
        <GlassSelect
          label="当前模型"
          options={modelSelectOptions}
          value={currentModelInfo?.id ?? null}
          placeholder={activeTab === 'antigravity' ? '暂无可用模型' : '选择 Gemini 模型'}
          disabled={saving || models.length === 0}
          onValueChange={(next) => {
            if (next) void handleSelectModel(next);
          }}
          tempo="quick"
          className="w-full"
        />
      )}

      {/* Antigravity 真实双额度进度条 */}
      {showUsageBars && (
        <RailPanel
          rivets
          padded={false}
          header={
            <div className="flex items-center justify-between text-[11.5px]">
              <span className="font-semibold text-[var(--text-primary)]">当前额度余量</span>
              <div className="flex items-center gap-2">
                {usage?.resetsAt && (
                  <span className="tabular-nums text-[10.5px] text-[var(--text-tertiary)]">
                    {formatResetShort(usage.resetsAt)}
                  </span>
                )}
                {onRefreshUsage && (
                  <GlassButton
                    size="sm"
                    material="clear"
                    pull={false}
                    disabled={refreshingUsage}
                    onClick={onRefreshUsage}
                    title="刷新额度余量"
                    aria-label="刷新额度余量"
                    className="!h-6 !px-2"
                  >
                    <RefreshCw className={refreshingUsage ? 'animate-spin' : ''} />
                  </GlassButton>
                )}
              </div>
            </div>
          }
          bodyClassName="space-y-2.5 p-3"
        >
          {usage?.fiveHourPct !== null && usage?.fiveHourPct !== undefined && (
            <div>
              <div className="mb-1 flex items-center justify-between text-[11px]">
                <span className="text-[var(--text-secondary)]">5 小时额度</span>
                <span
                  className={`tabular-nums font-medium ${
                    usage.fiveHourPct <= 20
                      ? 'text-[var(--status-warn)]'
                      : 'text-[var(--text-primary)]'
                  }`}
                >
                  {usage.fiveHourPct}%
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                <div
                  className={`h-full rounded-full transition-[width] duration-300 ${
                    usage.fiveHourPct <= 20
                      ? 'bg-[var(--status-warn)]'
                      : 'bg-[var(--text-primary)]'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(2, usage.fiveHourPct))}%` }}
                />
              </div>
            </div>
          )}

          {usage?.weeklyPct !== null && usage?.weeklyPct !== undefined && (
            <div>
              <div className="mb-1 flex items-center justify-between text-[11px]">
                <span className="text-[var(--text-secondary)]">周额度</span>
                <span
                  className={`tabular-nums font-medium ${
                    usage.weeklyPct <= 20
                      ? 'text-[var(--status-warn)]'
                      : 'text-[var(--text-primary)]'
                  }`}
                >
                  {usage.weeklyPct}%
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                <div
                  className={`h-full rounded-full transition-[width] duration-300 ${
                    usage.weeklyPct <= 20 ? 'bg-[var(--status-warn)]' : 'bg-[var(--status-ok)]'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(2, usage.weeklyPct))}%` }}
                />
              </div>
            </div>
          )}
        </RailPanel>
      )}

      {/* OpenAI / DeepSeek / OpenRouter / 本地 Ollama 配置面板 */}
      {activeTab === 'openai' && (
        <div className="space-y-3">
          <GlassTabs<OpenAiPresetId>
            aria-label="OpenAI 兼容接口预设"
            size="sm"
            value={matchedOpenAiPreset}
            onValueChange={(presetId) => {
              const preset = OPENAI_PRESETS.find((p) => p.id === presetId);
              if (!preset) return;
              setOpenaiBaseUrl(preset.baseUrl);
              setOpenaiModelDraft(preset.model);
              setErrorMsg(null);
            }}
            options={OPENAI_PRESET_TABS}
            className="w-full justify-between"
          />

          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              接口地址 (Base URL)
            </label>
            <GlassInput
              size="sm"
              start={<Globe />}
              value={openaiBaseUrl}
              onValueChange={setOpenaiBaseUrl}
              clearLabel="清空接口地址"
              placeholder="https://api.openai.com/v1"
              className="w-full"
              inputClassName="font-mono text-[12px]"
            />
            {isLocalEndpoint(openaiBaseUrl) && (
              <p className="mt-1 text-[11px] text-[var(--status-ok)]">
                本地地址支持免 API Key 直连（适用于 Ollama / LM Studio）
              </p>
            )}
          </div>

          <div>
            <label className="mb-1 flex items-center justify-between text-[11.5px] font-medium text-[var(--text-secondary)]">
              <span>API Key{isLocalEndpoint(openaiBaseUrl) ? '（本地可留空）' : ''}</span>
              {config?.hasOpenaiApiKey && config.openaiApiKeyMasked && (
                <span className="tabular-nums font-mono text-[10.5px] text-[var(--text-tertiary)]">
                  {config.openaiApiKeyMasked}
                </span>
              )}
            </label>
            <GlassInput
              size="sm"
              type={showKey ? 'text' : 'password'}
              start={<KeyRound />}
              end={keyRevealToggle}
              clearable={false}
              value={openaiKeyDraft}
              onValueChange={setOpenaiKeyDraft}
              placeholder={
                config?.hasOpenaiApiKey
                  ? '已保存密钥，输入新 Key 可覆盖'
                  : isLocalEndpoint(openaiBaseUrl)
                    ? '本地模型无需填写'
                    : '粘贴 sk-... API Key'
              }
              className="w-full"
            />
          </div>

          {models.length > 0 && (
            <GlassSelect
              label="常用模型快选"
              options={modelSelectOptions}
              value={models.some((m) => m.id === openaiModelDraft) ? openaiModelDraft : null}
              placeholder="从推荐模型中选择…"
              onValueChange={(next) => {
                if (next) setOpenaiModelDraft(next);
              }}
              tempo="quick"
              className="w-full"
            />
          )}

          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              自定义模型 ID
            </label>
            <div className="flex items-center gap-2">
              <GlassInput
                size="sm"
                value={openaiModelDraft}
                onValueChange={setOpenaiModelDraft}
                clearLabel="清空模型 ID"
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') void handleSaveOpenAI().catch(() => {});
                }}
                placeholder="gpt-4.1 / deepseek-reasoner"
                className="min-w-0 flex-1 !w-auto"
                inputClassName="font-mono text-[12px]"
              />
              <GlassActionButton
                size="sm"
                material="tinted"
                className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                disabled={saving}
                pendingLabel="保存中"
                successLabel="已切换"
                resetAfter={1600}
                onAction={handleSaveOpenAI}
              >
                保存切换
              </GlassActionButton>
            </div>
          </div>
        </div>
      )}

      {/* Anthropic Claude 原生面板 */}
      {activeTab === 'anthropic' && (
        <div className="space-y-3">
          <div>
            <label className="mb-1 flex items-center justify-between text-[11.5px] font-medium text-[var(--text-secondary)]">
              <span>Anthropic API Key</span>
              {config?.hasAnthropicApiKey && config.anthropicApiKeyMasked && (
                <span className="tabular-nums font-mono text-[10.5px] text-[var(--text-tertiary)]">
                  {config.anthropicApiKeyMasked}
                </span>
              )}
            </label>
            <GlassInput
              size="sm"
              type={showKey ? 'text' : 'password'}
              start={<KeyRound />}
              end={keyRevealToggle}
              clearable={false}
              value={anthropicKeyDraft}
              onValueChange={setAnthropicKeyDraft}
              placeholder={
                config?.hasAnthropicApiKey
                  ? '已保存密钥，输入新 Key 可覆盖'
                  : '粘贴 sk-ant-... API Key'
              }
              className="w-full"
            />
          </div>

          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              自定义接口地址（可选，默认官方）
            </label>
            <GlassInput
              size="sm"
              start={<Globe />}
              value={anthropicBaseUrl}
              onValueChange={setAnthropicBaseUrl}
              clearLabel="清空接口地址"
              placeholder="https://api.anthropic.com"
              className="w-full"
              inputClassName="font-mono text-[12px]"
            />
          </div>

          {models.length > 0 && (
            <GlassSelect
              label="Claude 模型选择"
              options={modelSelectOptions}
              value={models.some((m) => m.id === anthropicModelDraft) ? anthropicModelDraft : null}
              placeholder="选择 Claude 模型"
              onValueChange={(next) => {
                if (next) setAnthropicModelDraft(next);
              }}
              tempo="quick"
              className="w-full"
            />
          )}

          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              模型 ID
            </label>
            <div className="flex items-center gap-2">
              <GlassInput
                size="sm"
                value={anthropicModelDraft}
                onValueChange={setAnthropicModelDraft}
                clearLabel="清空模型 ID"
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') void handleSaveAnthropic().catch(() => {});
                }}
                placeholder="claude-sonnet-4-6"
                className="min-w-0 flex-1 !w-auto"
                inputClassName="font-mono text-[12px]"
              />
              <GlassActionButton
                size="sm"
                material="tinted"
                className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                disabled={saving}
                pendingLabel="保存中"
                successLabel="已切换"
                resetAfter={1600}
                onAction={handleSaveAnthropic}
              >
                保存切换
              </GlassActionButton>
            </div>
          </div>
        </div>
      )}

      {/* Gemini API Key 输入 */}
      {activeTab === 'gemini' && (
        <div>
          <label className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-[var(--text-secondary)]">
            <span>Gemini API Key</span>
            {config?.hasGeminiApiKey && config.geminiApiKeyMasked && (
              <span className="tabular-nums font-mono text-[11px] text-[var(--text-tertiary)]">
                {config.geminiApiKeyMasked}
              </span>
            )}
          </label>
          <div className="flex items-center gap-2">
            <GlassInput
              size="sm"
              type={showKey ? 'text' : 'password'}
              start={<KeyRound />}
              end={keyRevealToggle}
              clearable={false}
              value={geminiKeyDraft}
              onValueChange={setGeminiKeyDraft}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') void handleSaveGeminiKey().catch(() => {});
              }}
              placeholder={
                config?.hasGeminiApiKey ? '输入新 Key 以更新' : '粘贴 AIza... API Key'
              }
              className="min-w-0 flex-1 !w-auto"
            />
            <GlassActionButton
              size="sm"
              material="tinted"
              className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
              disabled={saving || !geminiKeyDraft.trim()}
              pendingLabel="保存中"
              successLabel="已保存"
              resetAfter={1600}
              onAction={handleSaveGeminiKey}
            >
              保存
            </GlassActionButton>
          </div>
        </div>
      )}

      {errorMsg && (
        <p className="border border-[var(--status-danger)]/25 bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-danger)]">
          {errorMsg}
        </p>
      )}

      <RailDivider rivets label="工作台目录 · 备份 · 体检" />

      {/* 底部精密实用工具组 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <GlassButton
            size="sm"
            material="clear"
            icon={<FolderOpen />}
            iconPosition="start"
            onClick={() => void handleOpenDir()}
            className="flex-1 justify-center"
          >
            {dirFeedback || '打开生长目录'}
          </GlassButton>
          <GlassButton
            size="sm"
            material="clear"
            icon={<Activity />}
            iconPosition="start"
            onClick={() => {
              onClose();
              onOpenDiagnostics();
            }}
          >
            <span className="inline-flex items-center gap-1.5">
              <span>底座体检</span>
              {diagnosticsAlert && (
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-warn)]" />
              )}
            </span>
          </GlassButton>
        </div>

        <GlassButtonGroup
          size="sm"
          material="clear"
          aria-label="工作台打包备份与恢复"
          className="w-full justify-between"
        >
          <GlassButtonGroupItem
            disabled={exportingBackup || importingBackup}
            onClick={() => void handleExportBackup()}
            className="flex-1"
          >
            <Download />
            <span>{exportingBackup ? '打包中…' : '打包备份'}</span>
          </GlassButtonGroupItem>
          <GlassButtonGroupSeparator />
          <GlassButtonGroupItem
            disabled={exportingBackup || importingBackup}
            onClick={() => restoreInputRef.current?.click()}
            className="flex-1"
          >
            <Upload />
            <span>从备份恢复</span>
          </GlassButtonGroupItem>
        </GlassButtonGroup>

        <input
          ref={restoreInputRef}
          type="file"
          accept=".dabaike,.gz,.tar.gz,application/gzip,application/octet-stream"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) {
              setErrorMsg(null);
              setPendingRestoreFile(f);
            }
            e.target.value = '';
          }}
        />

        {pendingRestoreFile && (
          <RailPanel rivets padded={false} bodyClassName="space-y-2 p-3">
            <p className="truncate text-[11.5px] font-semibold text-[var(--text-primary)]">
              已选文件：{pendingRestoreFile.name}
            </p>
            <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
              恢复将覆盖当前记忆与模块（系统会先自动留存当前备份），确定恢复吗？
            </p>
            <div className="flex items-center justify-end gap-2 pt-0.5">
              <GlassButton
                size="sm"
                material="clear"
                disabled={importingBackup}
                onClick={() => setPendingRestoreFile(null)}
              >
                取消
              </GlassButton>
              <GlassActionButton
                size="sm"
                material="tinted"
                className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                disabled={importingBackup}
                pendingLabel="正在恢复"
                successLabel="已恢复"
                onAction={handleConfirmImport}
              >
                确认恢复
              </GlassActionButton>
            </div>
          </RailPanel>
        )}
      </div>
    </RailPanel>
  );
}
