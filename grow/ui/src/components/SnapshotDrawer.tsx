import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, History, Pin, RotateCcw, Trash2, X } from 'lucide-react';
import {
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassInput,
  RailPanel,
  RailSectionHeader,
} from '@/lib/glass';
import {
  createSnapshot,
  deleteSnapshot,
  listSnapshots,
  patchSnapshot,
  rollbackSnapshot,
} from '../lib/api';
import type { SnapshotItem } from '../lib/types';
import { usePresence } from '../lib/usePresence';

export interface SnapshotDrawerProps {
  open: boolean;
  onClose: () => void;
  refreshTick: number;
  onNotify?: (msg: string) => void;
}

const SOURCE_LABELS: Record<SnapshotItem['source'], string> = {
  auto: '对话前',
  external: '外部稳定',
  manual: '手动',
};

function formatRelativeTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function SnapshotDrawer({
  open,
  onClose,
  refreshTick,
  onNotify,
}: SnapshotDrawerProps) {
  const { mounted, leaving } = usePresence(open, 170);
  const [snapshots, setSnapshots] = useState<SnapshotItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionAlert, setActionAlert] = useState<{
    tone: 'error' | 'warn';
    text: string;
  } | null>(null);
  const [creating, setCreating] = useState(false);
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(null);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const loadSnapshots = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const list = await listSnapshots();
      if (seq === loadSeqRef.current) setSnapshots(list);
    } catch (err) {
      if (seq === loadSeqRef.current) {
        setLoadError(err instanceof Error ? err.message : '加载还原点失败');
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadSnapshots();
  }, [open, refreshTick, loadSnapshots]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
      if (showCreateInput) setShowCreateInput(false);
      else if (confirmRollbackId) setConfirmRollbackId(null);
      else onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, showCreateInput, confirmRollbackId, onClose]);

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    setActionAlert(null);
    try {
      const created = await createSnapshot(newTitle.trim() || '手动保存', 'manual');
      setSnapshots((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      setNewTitle('');
      setShowCreateInput(false);
      onNotify?.(
        typeof created.durationMs === 'number'
          ? `已保存当前快照（${created.durationMs}ms）`
          : '已保存当前快照'
      );
    } catch (err) {
      setActionAlert({
        tone: 'error',
        text: err instanceof Error ? err.message : '创建快照失败',
      });
      throw err;
    } finally {
      setCreating(false);
    }
  };

  const handleTogglePin = async (snap: SnapshotItem) => {
    try {
      setActionAlert(null);
      await patchSnapshot(snap.id, { pinned: !snap.pinned });
      setSnapshots((prev) =>
        prev.map((it) => (it.id === snap.id ? { ...it, pinned: !snap.pinned } : it))
      );
      onNotify?.(snap.pinned ? '已取消基线固定' : '已固定为基线版本');
    } catch (err) {
      setActionAlert({
        tone: 'error',
        text: err instanceof Error ? err.message : '更新基线失败',
      });
    }
  };

  const handleRollback = async (id: string) => {
    if (rollingBackId) return;
    setRollingBackId(id);
    setActionAlert(null);
    try {
      const res = await rollbackSnapshot(id);
      if (!res?.build || res.build.ok !== true) {
        const errText =
          res?.build?.error || '回退后的快照编译未通过，当前画布保持上一稳定版';
        setActionAlert({
          tone: 'error',
          text: errText,
        });
        throw new Error(errText);
      }
      setConfirmRollbackId(null);
      const msHint =
        typeof res?.durationMs === 'number'
          ? `（${Math.max(1, Math.round(res.durationMs))}ms）`
          : '';
      const qCount = Array.isArray(res.build.quarantinedModules)
        ? res.build.quarantinedModules.length
        : 0;
      if (qCount > 0) {
        setActionAlert({
          tone: 'warn',
          text: `已恢复工作区源码${msHint}，但该快照仍包含 ${qCount} 个隔离模块，建议选择更早的基线还原点`,
        });
      } else {
        onNotify?.(
          `已将工作区源码退回到所选版本${msHint}，编译全部通过，正在热同步刷新画面…`
        );
      }
      void loadSnapshots();
    } catch (err) {
      if (!actionAlert) {
        setActionAlert({
          tone: 'error',
          text: err instanceof Error ? err.message : '退回版本失败',
        });
      }
      throw err;
    } finally {
      setRollingBackId(null);
    }
  };

  const handleDelete = async (snap: SnapshotItem) => {
    if (snap.pinned) return;
    try {
      setActionAlert(null);
      await deleteSnapshot(snap.id);
      setSnapshots((prev) => prev.filter((it) => it.id !== snap.id));
    } catch (err) {
      setActionAlert({
        tone: 'error',
        text: err instanceof Error ? err.message : '删除还原点失败',
      });
    }
  };

  if (!mounted) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        data-leaving={leaving ? 'true' : undefined}
        onClick={onClose}
        className="drawer-backdrop fixed inset-0"
      />
      <aside
        data-leaving={leaving ? 'true' : undefined}
        className="drawer-panel relative z-10 flex h-full w-full max-w-[448px] flex-col p-2.5"
      >
        <RailPanel
          rivets
          elevated
          padded={false}
          className="flex h-full min-h-0 w-full flex-col"
          bodyClassName="flex min-h-0 flex-1 flex-col"
        >
          <RailSectionHeader
            rivets={['bl', 'br']}
            eyebrow="15MS CONTENT-ADDRESSED TIME MACHINE"
            title={
              <span className="inline-flex items-center gap-2.5">
                <span>快照时光机</span>
                <GlassBadge className="w-16 bg-[#007AFF]">
                  {`${snapshots.length} 个`}
                </GlassBadge>
              </span>
            }
            trailing={
              <div className="flex items-center gap-1.5">
                <GlassButton
                  size="sm"
                  material={showCreateInput ? 'clear' : 'tinted'}
                  className={
                    showCreateInput
                      ? ''
                      : 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-900'
                  }
                  icon={<Camera />}
                  iconPosition="start"
                  onClick={() => setShowCreateInput((v) => !v)}
                >
                  {showCreateInput ? '收起' : '拍快照'}
                </GlassButton>
                <GlassButton
                  size="sm"
                  material="clear"
                  aria-label="关闭还原点抽屉"
                  onClick={onClose}
                  className="!px-2.5"
                >
                  <X />
                </GlassButton>
              </div>
            }
          />

          <div className="border-b border-rail bg-[var(--bg-canvas-subtle)] px-4 py-2.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
            每次造物与微调前自动留档，退回仅恢复界面与大脑源码，不影响已保存的空间记忆。
          </div>

          {showCreateInput && (
            <div className="border-b border-rail px-4 py-3">
              <div className="flex items-center gap-2">
                <GlassInput
                  size="md"
                  autoFocus
                  value={newTitle}
                  onValueChange={setNewTitle}
                  clearLabel="清空备注"
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') void handleCreate().catch(() => {});
                    if (e.key === 'Escape') setShowCreateInput(false);
                  }}
                  placeholder="备注名（可留空，如：新增番茄钟前）"
                  className="min-w-0 flex-1 !w-auto"
                />
                <GlassActionButton
                  size="md"
                  material="tinted"
                  className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                  disabled={creating}
                  pendingLabel="保存中"
                  successLabel="已保存"
                  resetAfter={1600}
                  icon={<Camera />}
                  onAction={handleCreate}
                >
                  保存
                </GlassActionButton>
              </div>
            </div>
          )}

          {actionAlert && (
            <div
              role="alert"
              className={`mx-4 mt-3 border px-3 py-2 text-[12px] ${
                actionAlert.tone === 'warn'
                  ? 'border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] text-[var(--status-warn)]'
                  : 'border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] text-[var(--status-danger)]'
              }`}
            >
              {actionAlert.text}
            </div>
          )}

          {loadError && (
            <div
              role="alert"
              className="mx-4 mt-3 border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]"
            >
              {loadError}
            </div>
          )}

          <div className="porcelain-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
            {loading && snapshots.length === 0 ? (
              <p className="py-10 text-center text-[12.5px] text-[var(--text-tertiary)]">
                正在读取时间线…
              </p>
            ) : snapshots.length === 0 ? (
              <div className="py-12 text-center">
                <History className="mx-auto mb-2.5 h-6 w-6 text-[var(--text-tertiary)] opacity-60" />
                <p className="text-[13px] text-[var(--text-secondary)]">暂无还原点</p>
                <p className="mt-1 text-[12px] text-[var(--text-tertiary)]">
                  每次改造界面前会自动留存一份，也可随时手动保存基线。
                </p>
              </div>
            ) : (
              <div className="relative space-y-3 pl-4 pb-4 before:absolute before:top-2 before:bottom-4 before:left-[5px] before:w-px before:bg-[var(--rail-color-strong)]">
                {snapshots.map((snap) => {
                  const isConfirming = confirmRollbackId === snap.id;
                  const isRolling = rollingBackId === snap.id;
                  return (
                    <RailPanel
                      key={snap.id}
                      rivets
                      padded={false}
                      className="group relative"
                      bodyClassName="p-3.5"
                    >
                      <span
                        className={`absolute top-5 -left-[15px] h-2.5 w-2.5 rounded-full border-2 border-[var(--bg-canvas)] ${
                          snap.pinned ? 'bg-[var(--accent-blue)]' : 'bg-[var(--rail-node)]'
                        }`}
                      />
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                              {snap.title}
                            </span>
                            <span className="border border-rail bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                              {SOURCE_LABELS[snap.source]}
                            </span>
                            {snap.pinned && (
                              <GlassBadge className="w-14 bg-[#007AFF]">基线</GlassBadge>
                            )}
                          </div>
                          <div className="tabular-nums mt-1 flex items-center gap-2 text-[11.5px] text-[var(--text-tertiary)]">
                            <span>{formatRelativeTime(snap.createdAt)}</span>
                            {typeof snap.fileCount === 'number' && (
                              <span>· {snap.fileCount} 个文件</span>
                            )}
                            {typeof snap.durationMs === 'number' && (
                              <span>· {snap.durationMs}ms</span>
                            )}
                          </div>
                        </div>

                        <GlassButtonGroup size="sm" material="clear" aria-label="快照操作">
                          <GlassButtonGroupItem
                            title={snap.pinned ? '取消固定基线' : '固定为基线'}
                            aria-label={snap.pinned ? '取消固定基线' : '固定为基线'}
                            onClick={() => void handleTogglePin(snap)}
                            className={snap.pinned ? 'text-[var(--accent-blue)]' : ''}
                          >
                            <Pin />
                          </GlassButtonGroupItem>
                          {!snap.pinned && (
                            <>
                              <GlassButtonGroupSeparator />
                              <GlassButtonGroupItem
                                title="删除还原点"
                                aria-label="删除还原点"
                                onClick={() => void handleDelete(snap)}
                                className="text-[var(--status-danger)]"
                              >
                                <Trash2 />
                              </GlassButtonGroupItem>
                            </>
                          )}
                        </GlassButtonGroup>
                      </div>

                      {isConfirming ? (
                        <div className="mt-3 border border-rail bg-[var(--bg-canvas-subtle)] p-3">
                          <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
                            确定退回到此版本？仅恢复界面与大脑代码，
                            <strong className="font-semibold text-[var(--text-primary)]">
                              不影响已保存的记忆
                            </strong>
                            。
                          </p>
                          <div className="mt-2.5 flex items-center justify-end gap-2">
                            <GlassButton
                              size="sm"
                              material="clear"
                              disabled={isRolling}
                              onClick={() => setConfirmRollbackId(null)}
                            >
                              取消
                            </GlassButton>
                            <GlassActionButton
                              size="sm"
                              material="tinted"
                              className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                              disabled={isRolling}
                              pendingLabel="正在退回"
                              successLabel="已退回"
                              onAction={() => handleRollback(snap.id)}
                            >
                              确认退回
                            </GlassActionButton>
                          </div>
                        </div>
                      ) : (
                        <div className="mt-3 flex justify-end border-t border-rail pt-2.5">
                          <GlassButton
                            size="sm"
                            material="clear"
                            icon={<RotateCcw />}
                            iconPosition="start"
                            onClick={() => setConfirmRollbackId(snap.id)}
                          >
                            一键回滚到此版
                          </GlassButton>
                        </div>
                      )}
                    </RailPanel>
                  );
                })}
              </div>
            )}
          </div>
        </RailPanel>
      </aside>
    </div>
  );
}
