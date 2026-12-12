import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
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
import { deleteSession, listSessions, renameSession } from '../lib/api';
import type { SessionSummary } from '../lib/types';
import { usePresence } from '../lib/usePresence';

export interface SessionDrawerProps {
  open: boolean;
  activeSessionId: string | null;
  refreshTick: number;
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onDeletedActiveSession: () => void;
  onNotify?: (msg: string) => void;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function SessionDrawer({
  open,
  activeSessionId,
  refreshTick,
  onClose,
  onSelectSession,
  onNewSession,
  onDeletedActiveSession,
  onNotify,
}: SessionDrawerProps) {
  const { mounted, leaving } = usePresence(open, 170);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const renameWrapRef = useRef<HTMLDivElement | null>(null);

  const loadSessions = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await listSessions();
      if (seq === loadSeqRef.current) setSessions(list);
    } catch (err) {
      if (seq === loadSeqRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '加载历史会话失败');
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadSessions();
  }, [open, refreshTick, loadSessions]);

  useEffect(() => {
    if (editingId) {
      window.setTimeout(() => {
        renameWrapRef.current?.querySelector('input')?.focus();
      }, 20);
    }
  }, [editingId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
      if (editingId) {
        setEditingId(null);
      } else if (confirmDeleteId) {
        setConfirmDeleteId(null);
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, editingId, confirmDeleteId, onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) => {
      const t = (s.title || '新对话').toLowerCase();
      const p = (s.preview || '').toLowerCase();
      return t.includes(q) || p.includes(q);
    });
  }, [sessions, query]);

  const startRename = (s: SessionSummary) => {
    setConfirmDeleteId(null);
    setEditingId(s.id);
    setEditingTitle(s.title || '');
  };

  const commitRename = async (id: string) => {
    const next = editingTitle.trim();
    if (!next || savingId) {
      setEditingId(null);
      return;
    }
    setSavingId(id);
    setErrorMsg(null);
    try {
      const updated = await renameSession(id, next);
      setSessions((prev) =>
        prev.map((it) => (it.id === id ? { ...it, title: updated.title || next } : it))
      );
      setEditingId(null);
      onNotify?.('已重命名会话');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '重命名失败');
    } finally {
      setSavingId(null);
    }
  };

  const handleConfirmDelete = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    setErrorMsg(null);
    try {
      await deleteSession(id);
      setSessions((prev) => prev.filter((it) => it.id !== id));
      setConfirmDeleteId(null);
      onNotify?.('已删除会话');
      if (id === activeSessionId) {
        onDeletedActiveSession();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '删除会话失败');
      throw err;
    } finally {
      setDeletingId(null);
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
        className="drawer-panel relative z-10 flex h-full w-full max-w-[432px] flex-col p-2.5"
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
            eyebrow="CANVAS SESSION ARCHIVE"
            title={
              <span className="inline-flex items-center gap-2.5">
                <span>历史会话</span>
                <GlassBadge className="w-16 bg-[#007AFF]">
                  {`${sessions.length} 段`}
                </GlassBadge>
              </span>
            }
            trailing={
              <div className="flex items-center gap-1.5">
                <GlassButton
                  size="sm"
                  material="tinted"
                  className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                  icon={<Plus />}
                  iconPosition="start"
                  onClick={() => {
                    onNewSession();
                    onClose();
                  }}
                >
                  新对话
                </GlassButton>
                <GlassButton
                  size="sm"
                  material="clear"
                  aria-label="关闭会话抽屉"
                  onClick={onClose}
                  className="!px-2.5"
                >
                  <X />
                </GlassButton>
              </div>
            }
          />

          <div className="border-b border-rail px-4 py-3">
            <GlassInput
              size="md"
              start={<Search />}
              value={query}
              onValueChange={setQuery}
              clearLabel="清空搜索"
              placeholder="搜索历史会话标题或内容…"
              className="w-full"
            />
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="mx-4 mt-3 border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]"
            >
              {errorMsg}
            </div>
          )}

          <div className="porcelain-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3.5">
            {loading && sessions.length === 0 ? (
              <div className="py-12 text-center text-[12.5px] text-[var(--text-tertiary)]">
                正在读取会话记录…
              </div>
            ) : filtered.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-14 text-center">
                <MessageSquare className="h-5 w-5 text-[var(--text-tertiary)]" />
                <p className="text-[12.5px] text-[var(--text-secondary)]">
                  {query ? '没有匹配的会话' : '还没有历史会话'}
                </p>
              </div>
            ) : (
              filtered.map((s) => {
                const isActive = s.id === activeSessionId;
                const isEditing = editingId === s.id;
                const isConfirmingDelete = confirmDeleteId === s.id;
                const title = s.title?.trim() || '新对话';
                const timeStr = formatRelativeTime(s.updatedAt || s.createdAt);

                return (
                  <RailPanel
                    key={s.id}
                    rivets
                    padded={false}
                    className={`group transition-colors ${
                      isActive ? 'border-[var(--accent-blue-ring)]' : ''
                    }`}
                    bodyClassName="p-3.5"
                  >
                    {isEditing ? (
                      <div ref={renameWrapRef} className="flex items-center gap-2">
                        <GlassInput
                          size="sm"
                          clearable={false}
                          value={editingTitle}
                          onValueChange={setEditingTitle}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void commitRename(s.id);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingId(null);
                            }
                          }}
                          placeholder="输入会话名称"
                          className="min-w-0 flex-1 !w-auto"
                        />
                        <GlassButtonGroup size="sm" material="clear" aria-label="重命名确认">
                          <GlassButtonGroupItem
                            onClick={() => void commitRename(s.id)}
                            disabled={savingId === s.id}
                            aria-label="保存名称"
                            title="保存名称"
                          >
                            <Check className="text-[var(--status-ok)]" />
                          </GlassButtonGroupItem>
                          <GlassButtonGroupSeparator />
                          <GlassButtonGroupItem
                            onClick={() => setEditingId(null)}
                            aria-label="取消重命名"
                            title="取消"
                          >
                            <X />
                          </GlassButtonGroupItem>
                        </GlassButtonGroup>
                      </div>
                    ) : (
                      <div className="flex items-start justify-between gap-2.5">
                        <button
                          type="button"
                          onClick={() => {
                            onSelectSession(s.id);
                            onClose();
                          }}
                          className="min-w-0 flex-1 cursor-pointer text-left"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                              {title}
                            </span>
                            {isActive && (
                              <GlassBadge className="w-16 bg-[#007AFF]">当前会话</GlassBadge>
                            )}
                          </div>
                          {s.preview && (
                            <p className="mt-1 truncate text-[12px] text-[var(--text-secondary)]">
                              {s.preview}
                            </p>
                          )}
                          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--text-tertiary)]">
                            {timeStr && <span className="tabular-nums">{timeStr}</span>}
                            {typeof s.messageCount === 'number' && (
                              <span className="tabular-nums">· {s.messageCount} 条消息</span>
                            )}
                          </div>
                        </button>

                        <GlassButtonGroup size="sm" material="clear" aria-label="会话管理">
                          <GlassButtonGroupItem
                            onClick={() => {
                              onSelectSession(s.id);
                              onClose();
                            }}
                            title="切换到该会话"
                            aria-label="切换到该会话"
                          >
                            <ArrowUpRight className="text-[var(--accent-blue)]" />
                          </GlassButtonGroupItem>
                          <GlassButtonGroupItem
                            onClick={(e) => {
                              e.stopPropagation();
                              startRename(s);
                            }}
                            title="重命名"
                            aria-label="重命名会话"
                          >
                            <Pencil />
                          </GlassButtonGroupItem>
                          <GlassButtonGroupSeparator />
                          <GlassButtonGroupItem
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingId(null);
                              setConfirmDeleteId(isConfirmingDelete ? null : s.id);
                            }}
                            title="删除"
                            aria-label="删除会话"
                            className="text-[var(--status-danger)]"
                          >
                            <Trash2 />
                          </GlassButtonGroupItem>
                        </GlassButtonGroup>
                      </div>
                    )}

                    {isConfirmingDelete && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px]">
                        <span className="font-medium text-[var(--status-danger)]">
                          删除这段会话记录？
                        </span>
                        <div className="flex items-center gap-2">
                          <GlassButton
                            size="sm"
                            material="clear"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            取消
                          </GlassButton>
                          <GlassActionButton
                            size="sm"
                            material="tinted"
                            className="bg-[#D93829] text-white"
                            disabled={deletingId === s.id}
                            pendingLabel="删除中"
                            successLabel="已删除"
                            onAction={() => handleConfirmDelete(s.id)}
                          >
                            确认删除
                          </GlassActionButton>
                        </div>
                      </div>
                    )}
                  </RailPanel>
                );
              })
            )}
          </div>

          <footer className="border-t border-rail bg-[var(--bg-canvas-subtle)] px-4 py-2.5 text-[11px] text-[var(--text-tertiary)]">
            快捷键 <span className="font-mono text-[var(--text-secondary)]">Ctrl+H</span> 随时唤出或收起会话列表
          </footer>
        </RailPanel>
      </aside>
    </div>
  );
}
