import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Cpu,
  Database,
  Download,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import {
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassTabs,
  RailPanel,
  RailSectionHeader,
  type GlassTabOption,
} from '@/lib/glass';
import { getDiagnostics, runBlobGc, socket } from '../lib/api';
import type {
  BuildPhase,
  DiagnosticsData,
  DiagnosticsEvent,
  QuarantinedModuleInfo,
  WsMessage,
} from '../lib/types';
import { usePresence } from '../lib/usePresence';

export interface StatusLogsDrawerProps {
  open: boolean;
  onClose: () => void;
  buildPhase: BuildPhase;
  buildDurationMs: number | null;
  runningCount: number;
  activeProviderLabel?: string;
  activeModelLabel: string;
  onRepairQuarantined: (mod: QuarantinedModuleInfo) => void;
  onNotify?: (msg: string) => void;
}

type LogLevelFilter = 'all' | 'warn' | 'error';

const LOG_FILTER_TABS: readonly GlassTabOption<LogLevelFilter>[] = [
  { value: 'all', label: '全部' },
  { value: 'warn', label: '告警' },
  { value: 'error', label: '错误' },
];

const SUBSYSTEM_LABELS: Record<string, string> = {
  builder: '画布编译',
  memory: '五层记忆',
  scheduler: '定时任务',
  brain: '大脑连接',
  brains: '大脑连接',
  blob_gc: '附件清理',
  backup: '数据备份',
  codeg: 'Codeg 动力',
  system: '内核',
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatClock(ts: string | number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function StatusLogsDrawer({
  open,
  onClose,
  buildPhase,
  buildDurationMs,
  runningCount,
  activeProviderLabel,
  activeModelLabel,
  onRepairQuarantined,
  onNotify,
}: StatusLogsDrawerProps) {
  const { mounted, leaving } = usePresence(open, 170);
  const [diag, setDiag] = useState<DiagnosticsData | null>(null);
  const [liveEvents, setLiveEvents] = useState<DiagnosticsEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>('all');

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getDiagnostics();
      setDiag(data);
      return data;
    } catch {
      /* ignore transient */
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, refresh, onClose]);

  // 实时捕获 WS 关键运行日志
  useEffect(() => {
    return socket.subscribe((ev: WsMessage) => {
      const now = new Date().toISOString();
      if (ev.type === 'build:status' && (ev.status === 'ok' || ev.status === 'error')) {
        setLiveEvents((prev) => [
          {
            ts: now,
            subsystem: 'builder',
            level: ev.status === 'error' ? 'error' : 'info',
            message:
              ev.status === 'ok'
                ? `画布热编译完成（耗时 ${typeof ev.durationMs === 'number' ? Math.round(ev.durationMs) : '—'}ms）`
                : `编译未通过：${String(ev.error ?? '请查看详情')}`,
          },
          ...prev.slice(0, 29),
        ]);
      } else if (ev.type === 'memory:added') {
        setLiveEvents((prev) => [
          {
            ts: now,
            subsystem: 'memory',
            level: 'info',
            message: `已沉淀长期记忆：${String(ev.text ?? '').slice(0, 48)}`,
          },
          ...prev.slice(0, 29),
        ]);
      } else if (ev.type === 'snapshot:created') {
        setLiveEvents((prev) => [
          {
            ts: now,
            subsystem: 'system',
            level: 'info',
            message: '已自动拍下 15ms 内容寻址快照',
          },
          ...prev.slice(0, 29),
        ]);
      }
    });
  }, []);

  const mergedEvents = useMemo(() => {
    const all = [...liveEvents, ...(diag?.recentEvents ?? [])];
    if (levelFilter === 'error') {
      return all.filter((e) => e.level === 'error');
    }
    if (levelFilter === 'warn') {
      return all.filter((e) => e.level === 'warn' || e.level === 'error');
    }
    return all.slice(0, 50);
  }, [diag?.recentEvents, levelFilter, liveEvents]);

  const handleCleanBlobs = async () => {
    if (cleaning) return;
    setCleaning(true);
    try {
      const res = await runBlobGc({ dryRun: false });
      onNotify?.(
        res.deleted > 0
          ? `已清理 ${res.deleted} 个过期孤儿附件，释放 ${formatBytes(res.freedBytes)}`
          : '当前附件库干净，无需清理'
      );
      await refresh();
    } catch (err) {
      onNotify?.('清理附件失败');
      throw err;
    } finally {
      setCleaning(false);
    }
  };

  const handleExportDiagnostics = async () => {
    const latestDiag = diag ?? (await refresh());
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const filename = `baijing-diagnostics-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.json`;
    const payload = {
      exportedAt: d.toISOString(),
      activeProviderLabel: activeProviderLabel || '',
      activeModelLabel,
      buildPhase,
      buildDurationMs,
      runningCount,
      diagnostics: latestDiag,
      liveEvents,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    }
    onNotify?.(`已导出脱敏诊断报告：${filename}`);
  };

  const { providerTitle, modelSubtitle } = useMemo(() => {
    const rawProvider = (activeProviderLabel || '').trim();
    const rawModel = (activeModelLabel || '').trim();
    if (rawProvider) {
      const stripped = rawModel.startsWith(`${rawProvider} · `)
        ? rawModel.slice(rawProvider.length + 3).trim()
        : rawModel === rawProvider
          ? ''
          : rawModel;
      return { providerTitle: rawProvider, modelSubtitle: stripped };
    }
    const sepIdx = rawModel.indexOf(' · ');
    if (sepIdx > 0) {
      return {
        providerTitle: rawModel.slice(0, sepIdx).trim(),
        modelSubtitle: rawModel.slice(sepIdx + 3).trim(),
      };
    }
    return { providerTitle: rawModel || '连接中…', modelSubtitle: '' };
  }, [activeProviderLabel, activeModelLabel]);

  if (!mounted) return null;

  const dbCount = diag?.storage.databases.length ?? 0;
  const dbHealthy = diag?.storage.databases.filter((d) => d.healthy).length ?? 0;
  const totalDbBytes = diag?.storage.databases.reduce((s, d) => s + d.sizeBytes, 0) ?? 0;
  const codegState = diag?.background.codeg?.state ?? 'stopped';

  const healthBadge =
    buildPhase === 'error'
      ? { label: '需关注', cls: 'w-16 bg-amber-600' }
      : runningCount > 0 || buildPhase === 'building'
        ? { label: '运行中', cls: 'w-16 bg-[#007AFF]' }
        : { label: '运行平稳', cls: 'w-18 bg-emerald-600' };

  return (
    <RailPanel
      rivets
      elevated
      padded={false}
      role="dialog"
      aria-label="实时状态与运行日志"
      data-leaving={leaving ? 'true' : undefined}
      onPointerDown={(e) => e.stopPropagation()}
      className="drawer-panel fixed top-16 right-5 bottom-20 z-40 flex w-[412px] max-w-[calc(100vw-2.5rem)] flex-col backdrop-blur-2xl"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* 顶栏 */}
      <RailSectionHeader
        rivets={['bl', 'br']}
        eyebrow="RUNTIME DIAGNOSTICS & TELEMETRY"
        title={
          <span className="inline-flex items-center gap-2">
            <span>实时状态与运行日志</span>
            <GlassBadge className={healthBadge.cls}>{healthBadge.label}</GlassBadge>
          </span>
        }
        trailing={
          <GlassButtonGroup size="sm" material="clear" aria-label="状态抽屉控制">
            <GlassButtonGroupItem
              disabled={loading}
              onClick={() => void refresh()}
              title="刷新实时状态"
              aria-label="刷新实时状态"
            >
              <RefreshCw className={loading ? 'animate-spin' : ''} />
            </GlassButtonGroupItem>
            <GlassButtonGroupSeparator />
            <GlassButtonGroupItem
              onClick={onClose}
              aria-label="关闭日志抽屉"
              title="关闭"
            >
              <X />
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        }
      />

      <div className="porcelain-scroll min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 py-3.5">
        {/* 实时概览双轨卡 */}
        <div className="grid grid-cols-2 gap-2.5">
          <RailPanel rivets padded={false} bodyClassName="p-3">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-tertiary)]">
              <Cpu className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
              <span>当前大脑</span>
            </div>
            <div className="mt-1.5 truncate text-[13px] leading-snug font-semibold text-[var(--text-primary)]">
              {providerTitle}
            </div>
            {modelSubtitle && (
              <div className="mt-0.5 truncate text-[11.5px] leading-snug font-medium text-[var(--text-secondary)]">
                {modelSubtitle}
              </div>
            )}
            <div className="tabular-nums mt-1 text-[11px] text-[var(--text-tertiary)]">
              {runningCount > 0 ? `${runningCount} 个智能体运行中` : '空闲就绪'}
            </div>
          </RailPanel>

          <RailPanel rivets padded={false} bodyClassName="p-3">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-tertiary)]">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--status-ok)]" />
              <span>Codeg 动力引擎</span>
            </div>
            <div className="mt-1.5 text-[13px] font-semibold text-[var(--text-primary)]">
              {codegState === 'ready'
                ? '运行中（已唤醒）'
                : codegState === 'starting'
                  ? '按需唤醒中…'
                  : '休眠中（零内存）'}
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
              按需懒启动 · 路径 403 硬锁
            </div>
          </RailPanel>
        </div>

        {/* 存储与热编译状态 */}
        <RailPanel
          rivets
          padded={false}
          header={
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                <Database className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>本地存储与热编译</span>
              </div>
              {diag && diag.storage.blobs.orphanCount > 0 && (
                <GlassActionButton
                  size="sm"
                  material="clear"
                  disabled={cleaning}
                  pendingLabel="清理中"
                  successLabel="已清理"
                  resetAfter={1600}
                  icon={<Trash2 />}
                  onAction={handleCleanBlobs}
                >
                  {`清理 ${diag.storage.blobs.orphanCount} 孤儿`}
                </GlassActionButton>
              )}
            </div>
          }
          bodyClassName="space-y-3 p-3.5 text-[12.5px]"
        >
          <div className="tabular-nums grid grid-cols-3 gap-2 text-[11.5px] text-[var(--text-secondary)]">
            <div className="border border-rail bg-[var(--bg-canvas-subtle)] px-2.5 py-2">
              <div className="text-[10.5px] text-[var(--text-tertiary)]">SQLite WAL</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {dbCount > 0 ? `${dbHealthy}/${dbCount} 正常` : '检测中'}
              </div>
              <div className="text-[10.5px] text-[var(--text-tertiary)]">
                {formatBytes(totalDbBytes)}
              </div>
            </div>
            <div className="border border-rail bg-[var(--bg-canvas-subtle)] px-2.5 py-2">
              <div className="text-[10.5px] text-[var(--text-tertiary)]">快照时光机</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {diag ? `${diag.storage.snapshotsCount} 个` : '—'}
              </div>
              <div className="text-[10.5px] text-[var(--text-tertiary)]">内容寻址</div>
            </div>
            <div className="border border-rail bg-[var(--bg-canvas-subtle)] px-2.5 py-2">
              <div className="text-[10.5px] text-[var(--text-tertiary)]">最近编译</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {buildDurationMs !== null
                  ? `${buildDurationMs}ms`
                  : diag?.build.lastBuildDurationMs
                    ? `${Math.round(diag.build.lastBuildDurationMs)}ms`
                    : '就绪'}
              </div>
              <div className="text-[10.5px] text-[var(--text-tertiary)]">
                v{diag?.build.buildVersion ?? 1}
              </div>
            </div>
          </div>

          {diag && diag.build.quarantinedModules.length > 0 && (
            <div className="space-y-2 border border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] p-2.5">
              <div className="text-[11.5px] font-semibold text-[var(--status-warn)]">
                隔离舱保留了 {diag.build.quarantinedModules.length} 个异常模块（其余画布正常）
              </div>
              {diag.build.quarantinedModules.map((mod) => (
                <div
                  key={mod.filePath}
                  className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-primary)]"
                >
                  <span className="truncate font-mono">{mod.filePath}</span>
                  <GlassButton
                    size="sm"
                    material="tinted"
                    className="!h-7 bg-neutral-900 !px-2.5 !text-[11px] text-white dark:bg-white dark:text-neutral-900"
                    icon={<Wrench />}
                    iconPosition="start"
                    onClick={() => {
                      onClose();
                      onRepairQuarantined(mod);
                    }}
                  >
                    一键修复
                  </GlassButton>
                </div>
              ))}
            </div>
          )}
        </RailPanel>

        {/* 实时运行日志流 + GlassTabs 过滤 */}
        <RailPanel
          rivets
          padded={false}
          header={
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                <Activity className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                <span>运行事件日志</span>
              </div>
              <GlassTabs<LogLevelFilter>
                aria-label="运行日志级别过滤"
                size="sm"
                value={levelFilter}
                onValueChange={setLevelFilter}
                options={LOG_FILTER_TABS}
              />
            </div>
          }
          bodyClassName="p-3"
        >
          {mergedEvents.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-[var(--text-tertiary)]">
              {levelFilter !== 'all'
                ? '当前没有任何异常或告警日志'
                : '内核运行平稳，暂无新的运行事件'}
            </div>
          ) : (
            <div className="space-y-1.5">
              {mergedEvents.map((ev, idx) => (
                <div
                  key={`${ev.ts}_${idx}`}
                  className="border border-rail bg-[var(--bg-canvas-subtle)] px-3 py-2 text-[12px]"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span
                      className={`font-semibold ${
                        ev.level === 'error'
                          ? 'text-[var(--status-danger)]'
                          : ev.level === 'warn'
                            ? 'text-[var(--status-warn)]'
                            : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      {SUBSYSTEM_LABELS[ev.subsystem] ?? ev.subsystem}
                    </span>
                    <span className="tabular-nums text-[var(--text-tertiary)]">
                      {formatClock(ev.ts)}
                    </span>
                  </div>
                  <p className="selectable mt-0.5 leading-relaxed text-[var(--text-primary)]">
                    {ev.message}
                  </p>
                </div>
              ))}
            </div>
          )}
        </RailPanel>
      </div>

      {/* 底部脱敏诊断导出一栏 */}
      <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-rail bg-[var(--bg-canvas-subtle)] px-4 py-2.5">
        <span className="text-[11px] text-[var(--text-tertiary)]">
          零密钥脱敏运行快照（JSON）
        </span>
        <GlassActionButton
          size="sm"
          material="clear"
          pendingLabel="导出中"
          successLabel="已导出"
          resetAfter={1600}
          icon={<Download />}
          onAction={handleExportDiagnostics}
        >
          导出诊断
        </GlassActionButton>
      </footer>
    </RailPanel>
  );
}
