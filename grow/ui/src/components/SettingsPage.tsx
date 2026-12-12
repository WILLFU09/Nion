import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Box,
  Check,
  Database,
  Download,
  Keyboard,
  Lock,
  OctagonX,
  Power,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import {
  GlassAccordion,
  GlassAccordionContent,
  GlassAccordionItem,
  GlassAccordionTrigger,
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassTabs,
  PORCELAIN_GLASS_BTN_CLASS,
  RailFrame,
  RailPanel,
  RailSectionHeader,
  RangeSlider,
  Switch,
  type GlassTabOption,
} from '@/lib/glass';
import { downloadBackup, importBackup, patchConfig } from '../lib/api';
import { BRAND_NAME, NionBrandMark } from '../lib/brandMark';
import { useCodegStatus } from '../lib/codeg';
import type {
  AppConfig,
  CodegMode,
  ThemeTrack,
  UnifiedModelsResponse,
  UsageReport,
} from '../lib/types';
import { MemoryDrawer, type MemoryCanvasPayload } from './MemoryDrawer';
import { ProvidersStudioPanel, SMART_ROUTING_VIEW_ID } from './ProvidersStudioPanel';
import { handleWindowDragMouseDown, WindowControls } from './WindowChrome';

export type SettingsNavKey = 'providers' | 'routing' | 'memory' | 'privacy' | 'appearance';

export interface SettingsPageProps {
  open: boolean;
  /** 搭配 React `<Activity>` 保活挂载，避免开关设置页反复销毁重建全部玻璃控件 */
  keepMounted?: boolean;
  initialNav?: SettingsNavKey;
  initialProviderId?: string;
  onClose: () => void;
  config: AppConfig | null;
  unifiedModels: UnifiedModelsResponse | null;
  usage: UsageReport | null;
  onConfigUpdated: (next: AppConfig) => void;
  onProvidersChanged: () => void;
  themeTrack: ThemeTrack;
  onSelectThemeTrack: (track: ThemeTrack) => void;
  followSystemTheme: boolean;
  onToggleFollowSystemTheme: (follow: boolean) => void;
  memoryRefreshTick: number;
  onPlaceMemoryOnCanvas?: (item: MemoryCanvasPayload) => void;
  onNotify?: (msg: string) => void;
}

type VisibleNavKey = 'providers' | 'memory' | 'privacy' | 'appearance';

const NAV_TAB_OPTIONS: readonly GlassTabOption<VisibleNavKey>[] = [
  { value: 'providers', label: '模型供应商', icon: <Box className="h-4 w-4" /> },
  { value: 'memory', label: '五层记忆管理', icon: <Database className="h-4 w-4" /> },
  { value: 'privacy', label: '终端与安全', icon: <Lock className="h-4 w-4" /> },
  { value: 'appearance', label: '外观与快捷键', icon: <Keyboard className="h-4 w-4" /> },
];

const THEME_OPTIONS: ReadonlyArray<{ id: ThemeTrack; label: string; desc: string }> = [
  { id: 'porcelain', label: '冷净画廊瓷白', desc: '默认精密画廊白 #FBFBFC + WebGL2 液态玻璃控制层' },
  { id: 'flexoki-light', label: 'Flexoki 暖纸亮', desc: '护眼暖纸 #FFFCF0 + 沉稳墨色阶发丝分层' },
  { id: 'flexoki-dark', label: 'Flexoki 纸墨暗', desc: '深墨曜黑 #08090A + 柔亮墨色阶暗夜画廊' },
];

const THEME_TAB_OPTIONS: readonly GlassTabOption<ThemeTrack>[] = [
  { value: 'porcelain', label: '冷净画廊瓷白' },
  { value: 'flexoki-light', label: 'Flexoki 暖纸亮' },
  { value: 'flexoki-dark', label: 'Flexoki 纸墨暗' },
];

type SelectableCodegMode = 'auto' | 'managed' | 'off';

const CODEG_MODE_TABS: readonly GlassTabOption<SelectableCodegMode>[] = [
  { value: 'auto', label: '自动按需（推荐）' },
  { value: 'managed', label: '仅内置托管' },
  { value: 'off', label: '彻底关闭' },
];

const AMBIENT_STORAGE_KEY = 'baijing:ambient_glow_pct';

function applyAmbientGlowScale(pct: number): void {
  if (typeof document === 'undefined') return;
  const clamped = Math.min(100, Math.max(0, pct));
  const style = document.documentElement.style;
  const primary = clamped === 100 ? '' : `rgba(14, 116, 244, ${Number((0.042 * (clamped / 100)).toFixed(4))})`;
  const secondary = clamped === 100 ? '' : `rgba(217, 119, 6, ${Number((0.032 * (clamped / 100)).toFixed(4))})`;
  if (style.getPropertyValue('--ambient-glow') !== primary) {
    style.setProperty('--ambient-glow', primary);
  }
  if (style.getPropertyValue('--ambient-glow-secondary') !== secondary) {
    style.setProperty('--ambient-glow-secondary', secondary);
  }
}

function normalizeNav(raw: SettingsNavKey): VisibleNavKey {
  return raw === 'routing' ? 'providers' : raw;
}

export function SettingsPage({
  open,
  keepMounted = false,
  initialNav = 'providers',
  initialProviderId,
  onClose,
  config,
  unifiedModels,
  usage,
  onConfigUpdated,
  onProvidersChanged,
  themeTrack,
  onSelectThemeTrack,
  followSystemTheme,
  onToggleFollowSystemTheme,
  memoryRefreshTick,
  onPlaceMemoryOnCanvas,
  onNotify,
}: SettingsPageProps) {
  const [nav, setNav] = useState<VisibleNavKey>(() => normalizeNav(initialNav));
  const [providerSelectionOverride, setProviderSelectionOverride] = useState<string | undefined>(() =>
    initialNav === 'routing' ? SMART_ROUTING_VIEW_ID : initialProviderId,
  );
  const [saveBadgeText, setSaveBadgeText] = useState('本地实时生效');
  const [exportProvidersTick, setExportProvidersTick] = useState(0);

  const [isDesktopWide, setIsDesktopWide] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(min-width: 1024px)');
    const sync = () => setIsDesktopWide(mql.matches);
    sync();
    mql.addEventListener('change', sync);
    return () => mql.removeEventListener('change', sync);
  }, []);

  const [ambientPct, setAmbientPct] = useState<number>(() => {
    if (typeof window === 'undefined') return 100;
    const saved = Number(window.localStorage.getItem(AMBIENT_STORAGE_KEY));
    return Number.isFinite(saved) && saved >= 0 && saved <= 100 ? saved : 100;
  });

  const codeg = useCodegStatus(0);
  const [codegBusy, setCodegBusy] = useState<'start' | 'stop' | 'emergency' | null>(null);
  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const backupFileRef = useRef<HTMLInputElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    applyAmbientGlowScale(ambientPct);
  }, [ambientPct]);

  const handleAmbientChange = useCallback((nextVal: number) => {
    setAmbientPct(nextVal);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(AMBIENT_STORAGE_KEY, String(nextVal));
    }
  }, []);

  const pulseSavedBadge = useCallback((label = '已实时保存') => {
    setSaveBadgeText(label);
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      setSaveBadgeText('本地实时生效');
      saveTimerRef.current = null;
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setNav(normalizeNav(initialNav));
    if (initialNav === 'routing') {
      setProviderSelectionOverride(SMART_ROUTING_VIEW_ID);
    } else if (initialProviderId) {
      setProviderSelectionOverride(initialProviderId);
    }
  }, [open, initialNav, initialProviderId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleUpdateCodegMode = async (mode: CodegMode) => {
    try {
      const next = await patchConfig({ codegMode: mode });
      onConfigUpdated(next);
      await codeg.refresh();
      pulseSavedBadge('Codeg 模式已更新');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '更新 Codeg 模式失败');
    }
  };

  const handleExportBackup = async () => {
    if (backupBusy) return;
    setBackupBusy('export');
    try {
      const info = await downloadBackup();
      onNotify?.(`已导出整库备份：${info.filename}`);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '导出备份失败');
      throw err;
    } finally {
      setBackupBusy(null);
    }
  };

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || backupBusy) return;
    setBackupBusy('import');
    try {
      const res = await importBackup(file);
      onNotify?.(
        `备份已恢复（模块 ${res.summary.modules} · 集合 ${res.summary.collections} · 记忆 ${res.summary.echoItems}）`,
      );
      onProvidersChanged();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '恢复备份失败');
    } finally {
      setBackupBusy(null);
    }
  };

  if (!open && !keepMounted) return null;

  const currentCodegTabValue: SelectableCodegMode =
    config?.codegMode === 'managed' || config?.codegMode === 'off' ? config.codegMode : 'auto';

  const navLabel = NAV_TAB_OPTIONS.find((o) => o.value === nav)?.label ?? '设置';

  return (
    <div
      data-testid="settings-page"
      data-glass-skip={!open ? '' : undefined}
      className="fixed inset-0 z-40 flex flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      {/* 顶部极简沉浸导航眉栏（空白处支持原生拖窗与双击最大化，右侧融入无边框窗口控制） */}
      <header
        onMouseDown={handleWindowDragMouseDown}
        className="shrink-0 select-none border-b border-rail bg-[var(--bg-canvas)]/90 backdrop-blur-md"
      >
        <div className="mx-auto flex h-[54px] w-full max-w-[1360px] items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              data-testid="settings-back-btn"
              onClick={onClose}
              className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--surface-card)] px-3 text-[12.5px] font-semibold text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.06),inset_0_0_0_1px_var(--hairline-strong)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>返回画布</span>
            </button>
            <span className="hidden h-4 w-[1px] bg-[var(--hairline-strong)] sm:inline-block" />
            <div className="hidden min-w-0 items-center gap-2 sm:flex">
              <NionBrandMark className="h-5 w-5 shrink-0" />
              <span className="text-[14px] font-[660] tracking-[0.015em] text-[var(--text-primary)]">{BRAND_NAME}</span>
              <span className="text-[12px] text-[var(--text-tertiary)]">/</span>
              <span className="truncate text-[13px] font-medium text-[var(--text-secondary)]">
                设置 · {navLabel}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {nav === 'providers' && (
              <button
                type="button"
                data-testid="providers-export-json-btn"
                onClick={() => setExportProvidersTick((t) => t + 1)}
                className="hidden h-8 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--surface-card)] px-3 text-[12px] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.05),inset_0_0_0_1px_var(--hairline-strong)] transition-colors hover:bg-[var(--bg-hover)] sm:inline-flex"
              >
                <Download className="h-3.5 w-3.5" />
                <span>导出配置 JSON</span>
              </button>
            )}
            <span className="inline-flex h-7 items-center rounded-full bg-[rgba(52,199,89,0.12)] px-2.5 text-[11.5px] font-semibold text-[#248A3D] dark:text-[#4CD964]">
              {saveBadgeText}
            </span>
            <WindowControls />
          </div>
        </div>
      </header>

      {/* 主体：左侧精简导航 + 右侧内容画廊 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <div className="mx-auto flex h-full w-full max-w-[1360px] min-h-0 flex-col lg:flex-row">
          {!isDesktopWide ? (
            <nav
              aria-label="设置分区"
              className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-rail px-3 py-2.5"
            >
              {NAV_TAB_OPTIONS.map((opt) => {
                const active = nav === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setNav(opt.value)}
                    className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-semibold whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-[#007AFF] text-white shadow-xs'
                        : 'rail-surface text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {opt.icon}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </nav>
          ) : (
            <aside className="flex w-[204px] shrink-0 flex-col border-r border-rail px-3 py-4">
              <div className="space-y-1">
                {NAV_TAB_OPTIONS.map((opt) => {
                  const active = nav === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setNav(opt.value)}
                      className={`flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 text-[13px] transition-all duration-150 ${
                        active
                          ? 'bg-[var(--surface-card)] font-semibold text-[var(--text-primary)] shadow-[0_1px_2px_rgba(15,23,42,0.06),0_4px_12px_-4px_rgba(15,23,42,0.08)]'
                          : 'font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <span className={active ? 'text-[var(--accent-blue)]' : 'opacity-75'}>{opt.icon}</span>
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </aside>
          )}

          {/* 右侧画廊内容 */}
          <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-3 sm:p-4 lg:p-5">
            {nav === 'providers' && (
              <ProvidersStudioPanel
                open={open}
                initialSelectionId={providerSelectionOverride}
                config={config}
                unifiedModels={unifiedModels}
                usage={usage}
                onConfigUpdated={onConfigUpdated}
                onProvidersChanged={onProvidersChanged}
                onPulseSaved={pulseSavedBadge}
                onNotify={onNotify}
                exportTriggerTick={exportProvidersTick}
              />
            )}

            {nav === 'memory' && (
              <RailFrame rivets className="h-full min-h-0 min-w-0 flex-1 overflow-hidden">
                <MemoryDrawer
                  open
                  embedded
                  onClose={onClose}
                  refreshTick={memoryRefreshTick}
                  config={config}
                  onPlaceOnCanvas={(payload) => {
                    onPlaceMemoryOnCanvas?.(payload);
                    onClose();
                  }}
                  onOpenModelConfig={() => {
                    setNav('providers');
                    setProviderSelectionOverride('builtin_gemini');
                  }}
                  onNotify={onNotify}
                />
              </RailFrame>
            )}

            {nav === 'privacy' && (
              <RailPanel
                rivets
                padded={false}
                bodyClassName="porcelain-scroll flex h-full flex-col overflow-y-auto"
                className="flex h-full min-w-0 flex-1 flex-col"
              >
                <RailSectionHeader
                  rivets
                  title="终端与安全"
                  description="所有密钥、五层记忆与画布空间 100% 留存本机；受保护内核目录与前端外联 CSP 实施零妥协硬拦截。"
                />

                <div className="space-y-4 p-5">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <RailPanel rivets className="space-y-1.5">
                      <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--text-primary)]">
                        <ShieldCheck className="h-4 w-4 text-[var(--status-ok)]" />
                        <span>密钥零泄露与蓝图脱敏</span>
                      </div>
                      <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                        API Key 与 Codeg 令牌仅存本机受保护内存与配置文件，前端永不接收明文；导出蓝图与供应商配置时自动剥离密钥。
                      </p>
                    </RailPanel>

                    <RailPanel rivets className="space-y-1.5">
                      <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--text-primary)]">
                        <Lock className="h-4 w-4 text-[var(--accent-blue)]" />
                        <span>受保护工作区 403 硬锁</span>
                      </div>
                      <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                        动态锁定当前 Nion 内核工作区（{config?.workspaceDir || '本机工作区'}），任何外部代理或终端访问受保护基座目录一律 403 硬拒绝。
                      </p>
                    </RailPanel>
                  </div>

                  {/* Codeg 按需懒启动状态与控制 */}
                  <RailPanel rivets className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2.5 text-[14px] font-semibold text-[var(--text-primary)]">
                          <span>Codeg 重型工程动力引擎（按需懒启动）</span>
                          <GlassBadge
                            speed={codeg.status?.state === 'ready' ? 0.45 : 0.2}
                            tint={0.84}
                            className={`!w-24 tabular-nums ${
                              codeg.status?.state === 'ready'
                                ? '!bg-emerald-600 text-white'
                                : '!bg-neutral-500/80 text-white'
                            }`}
                          >
                            {codeg.status?.state === 'ready'
                              ? `端口 ${codeg.status.port ?? ''}`
                              : codeg.status?.state === 'starting'
                                ? '唤醒中'
                                : '零占休眠'}
                          </GlassBadge>
                        </div>
                        <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">
                          默认绝不随 Nion 启动自动拉起，仅在显式唤起外部终端或项目工程舱时静默启动，无黑窗、零孤儿进程。
                        </p>
                      </div>

                      <div className="flex items-center gap-2">
                        {codeg.status?.state === 'ready' ? (
                          <GlassButtonGroup size="md" material="clear" aria-label="Codeg 引擎控制">
                            <GlassButtonGroupItem
                              disabled={codegBusy !== null}
                              onClick={async () => {
                                setCodegBusy('stop');
                                try {
                                  await codeg.stop();
                                  pulseSavedBadge('Codeg 已休眠');
                                } finally {
                                  setCodegBusy(null);
                                }
                              }}
                            >
                              <Power className="h-4 w-4" />
                              <span>休眠引擎</span>
                            </GlassButtonGroupItem>
                            <GlassButtonGroupSeparator />
                            <GlassButtonGroupItem
                              disabled={codegBusy !== null}
                              onClick={async () => {
                                setCodegBusy('emergency');
                                try {
                                  await codeg.emergencyStop();
                                  onNotify?.('已执行 Codeg 全局急停');
                                } finally {
                                  setCodegBusy(null);
                                }
                              }}
                              className="text-[var(--status-danger)]"
                            >
                              <OctagonX className="h-4 w-4" />
                              <span>全局急停</span>
                            </GlassButtonGroupItem>
                          </GlassButtonGroup>
                        ) : (
                          <GlassButton
                            size="md"
                            material="tinted"
                            pull={false}
                            icon={<Power className="h-4 w-4" />}
                            iconPosition="start"
                            disabled={codegBusy !== null || codeg.status?.mode === 'off'}
                            onClick={async () => {
                              setCodegBusy('start');
                              try {
                                await codeg.start();
                                pulseSavedBadge('Codeg 已唤醒');
                              } finally {
                                setCodegBusy(null);
                              }
                            }}
                            className={PORCELAIN_GLASS_BTN_CLASS}
                          >
                            {codegBusy === 'start' ? '唤醒中…' : '按需唤醒测试'}
                          </GlassButton>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 border-t border-rail pt-3.5">
                      <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">
                        启动策略
                      </span>
                      <GlassTabs<SelectableCodegMode>
                        aria-label="Codeg 启动策略"
                        size="md"
                        value={currentCodegTabValue}
                        options={CODEG_MODE_TABS}
                        onValueChange={(mode) => void handleUpdateCodegMode(mode)}
                      />
                    </div>
                  </RailPanel>

                  {/* 整库备份导出 / 恢复 */}
                  <RailPanel rivets>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                          本机完整数据备份与恢复
                        </div>
                        <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                          包含全部画布空间、五层记忆、快照与本地去重附件（导出为校验归档包）。
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2.5">
                        <GlassActionButton
                          size="md"
                          material="tinted"
                          className={PORCELAIN_GLASS_BTN_CLASS}
                          icon={<Download className="h-4 w-4" />}
                          pendingLabel="导出中"
                          successLabel="已导出"
                          errorLabel="重试导出"
                          resetAfter={1600}
                          disabled={backupBusy !== null}
                          onAction={handleExportBackup}
                        >
                          导出备份
                        </GlassActionButton>
                        <GlassButton
                          size="md"
                          material="tinted"
                          pull={false}
                          icon={<Upload className="h-4 w-4" />}
                          iconPosition="start"
                          disabled={backupBusy !== null}
                          onClick={() => backupFileRef.current?.click()}
                          className={PORCELAIN_GLASS_BTN_CLASS}
                        >
                          {backupBusy === 'import' ? '恢复中…' : '从备份恢复'}
                        </GlassButton>
                        <input
                          ref={backupFileRef}
                          type="file"
                          accept=".dabaike,.baijing,.zip"
                          onChange={(e) => void handleImportBackup(e)}
                          className="hidden"
                        />
                      </div>
                    </div>
                  </RailPanel>

                  <GlassAccordion variant="tiles" tempo="quick">
                    <GlassAccordionItem value="guardrails">
                      <GlassAccordionTrigger>
                        查看 L0 / L1 / L2 分级审批与影子编译静态门禁细则
                      </GlassAccordionTrigger>
                      <GlassAccordionContent>
                        <ul className="list-disc space-y-1.5 pl-4 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                          <li>L0 只读操作自动放行；L1 外部目录写入/执行需经卡片审批胶囊授权；L2 高危对外推送或控制须每次滑动到底独立确认。</li>
                          <li>自生长模块先在隔离影子目录通过 TypeScript、Bun.build 与静态 UI 规范门禁，单模块异常自动移入隔离舱，绝不拖垮主画布。</li>
                          <li>前端严格执行本地 Content-Security-Policy，阻断一切未经授权的公网脚本或隐蔽外联。</li>
                        </ul>
                      </GlassAccordionContent>
                    </GlassAccordionItem>
                  </GlassAccordion>
                </div>
              </RailPanel>
            )}

            {nav === 'appearance' && (
              <RailPanel
                rivets
                padded={false}
                bodyClassName="porcelain-scroll flex h-full flex-col overflow-y-auto"
                className="flex h-full min-w-0 flex-1 flex-col"
              >
                <RailSectionHeader
                  rivets
                  title="外观与快捷键"
                  description="切换冷净画廊瓷白与 Flexoki 纸墨双轨皮肤，调节天光漫射柔和度与查阅高频快捷键。"
                />

                <div className="space-y-5 p-5">
                  <RailPanel rivets className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                        界面皮肤轨道
                      </div>
                      <GlassTabs<ThemeTrack>
                        aria-label="界面皮肤轨道"
                        size="md"
                        value={themeTrack}
                        options={THEME_TAB_OPTIONS}
                        onValueChange={(nextTrack) => {
                          onSelectThemeTrack(nextTrack);
                          const hit = THEME_OPTIONS.find((o) => o.id === nextTrack);
                          pulseSavedBadge(hit ? `已切至${hit.label}` : '皮肤已切换');
                        }}
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      {THEME_OPTIONS.map((opt) => {
                        const active = themeTrack === opt.id;
                        return (
                          <RailPanel
                            key={opt.id}
                            rivets
                            padded={false}
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              onSelectThemeTrack(opt.id);
                              pulseSavedBadge(`已切至${opt.label}`);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                onSelectThemeTrack(opt.id);
                                pulseSavedBadge(`已切至${opt.label}`);
                              }
                            }}
                            bodyClassName="p-3.5"
                            className={`cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[#3291FF] ${
                              active
                                ? '!border-[var(--accent-blue)] bg-[var(--accent-blue-soft)]/50'
                                : 'hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            <div className="flex items-center justify-between">
                              <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                                {opt.label}
                              </span>
                              {active && <Check className="h-4 w-4 text-[var(--accent-blue)]" />}
                            </div>
                            <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                              {opt.desc}
                            </p>
                          </RailPanel>
                        );
                      })}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-4 border-t border-rail pt-4">
                      <Switch
                        checked={followSystemTheme}
                        label="跟随系统深浅色自动切换"
                        description="系统进入深色模式时自动切入 Flexoki 纸墨暗色轨"
                        size="md"
                        onChange={(next) => {
                          onToggleFollowSystemTheme(next);
                          pulseSavedBadge();
                        }}
                      />
                    </div>

                    <div className="border-t border-rail pt-4">
                      <RangeSlider
                        label="画布天光漫射柔和度（瓷白轨）"
                        value={ambientPct}
                        min={0}
                        max={100}
                        step={5}
                        size="md"
                        onChange={handleAmbientChange}
                      />
                    </div>
                  </RailPanel>

                  <RailPanel rivets className="space-y-3">
                    <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                      画布高频快捷键
                    </div>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {[
                        { key: 'V / P / B / F / N', desc: '切换画布 5 颗核心工具（选择/笔/Bot/框选/便签）' },
                        { key: 'Ctrl + Z / Ctrl + Y', desc: '画布撤销与重做' },
                        { key: 'Ctrl + V', desc: '粘贴截图/图片（自动去重）或文本落成白板卡片' },
                        { key: 'Space + 拖动', desc: '任意工具下临时抓手平移无限画布' },
                        { key: 'Shift + 拖动', desc: '框选多张卡片进行理顺对齐或收纳进子画布' },
                        { key: config?.hotkey || 'Alt + Space', desc: '桌面端全局呼出 Nion 窗口' },
                      ].map((item) => (
                        <div
                          key={item.key}
                          className="flex items-center justify-between gap-2 border border-rail bg-[var(--surface-card)]/75 px-3 py-2 text-[12.5px]"
                        >
                          <span className="text-[var(--text-secondary)]">{item.desc}</span>
                          <kbd className="tabular-nums shrink-0 border border-rail bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--text-primary)]">
                            {item.key}
                          </kbd>
                        </div>
                      ))}
                    </div>
                  </RailPanel>
                </div>
              </RailPanel>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
