import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowUpLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  FolderPlus,
  History,
  Layers,
  Pencil,
  Plus,
  Settings,
  ShieldCheck,
  Trash2,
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
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTrigger,
  GlassTabs,
  RailDivider,
  RailPanel,
  RailSectionHeader,
} from '@/lib/glass';
import {
  DEFAULT_SPACE_ID,
  getSpaceBreadcrumbChain,
  type CanvasSpace,
} from '../lib/spaces';
import type { BuildPhase } from '../lib/types';
import type { WsStatus } from '../lib/api';

export type WorkspaceMode = 'canvas' | 'bot';

export interface CanvasTopBarProps {
  mode: WorkspaceMode;
  onModeChange: (mode: WorkspaceMode) => void;
  spaces: CanvasSpace[];
  activeSpace: CanvasSpace;
  spacesStatus?: 'loading' | 'ready' | 'error';
  spacesBusy?: boolean;
  onRetryLoadSpaces?: () => void;
  onSelectSpace: (
    spaceId: string,
    triggerElement?: HTMLElement | null,
    direction?: 'in' | 'out' | 'lateral'
  ) => void | Promise<void>;
  onCreateSpace: (name: string, parentSpaceId?: string | null) => Promise<boolean>;
  onRenameSpace: (spaceId: string, name: string) => Promise<boolean>;
  onDeleteSpace: (spaceId: string) => Promise<boolean>;
  buildPhase: BuildPhase;
  wsStatus: WsStatus;
  runningCount: number;
  hasAlert?: boolean;
  statusDrawerOpen: boolean;
  snapshotDrawerOpen: boolean;
  onToggleStatusDrawer: () => void;
  onToggleSnapshotDrawer: () => void;
  canExportBlueprint?: boolean;
  canImportCurrentSpace?: boolean;
  onExportBlueprint: () => void;
  onImportBlueprintFile: (file: File, target: 'current' | 'new_space') => Promise<boolean>;
  onOpenSettings: () => void;
}

import { BRAND_NAME, NionBrandMark } from '../lib/brandMark';
import { FramelessCanvasDragStrip, WindowControls } from './WindowChrome';

/** 左上角 Nion 透明底水墨圆相标识 */
function BaijingMarkIcon({ className }: { className?: string }) {
  return <NionBrandMark className={className} />;
}

/** 右上「蓝图」极简向上导出图标 */
function BlueprintShareIcon({ className }: { className?: string }) {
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
      <path d="M10 12.5V3.5" />
      <path d="M6.8 6.5L10 3.3l3.2 3.2" />
      <path d="M4.2 10.5v4.3a1.7 1.7 0 0 0 1.7 1.7h8.2a1.7 1.7 0 0 0 1.7-1.7v-4.3" />
    </svg>
  );
}

const MODE_TAB_OPTIONS = [
  { value: 'canvas' as const, label: '画布' },
  { value: 'bot' as const, label: 'Bot' },
] as const;

const IMPORT_TARGET_OPTIONS = [
  { value: 'new_space' as const, label: '新建空间' },
  { value: 'current' as const, label: '覆写当前' },
] as const;

interface SpaceTreeItem {
  space: CanvasSpace;
  depth: number;
}

/** 将扁平空间列表按 parentSpaceId 构造成带层级的树形遍历顺序 */
function buildSpaceTreeOrder(spaces: readonly CanvasSpace[]): SpaceTreeItem[] {
  const childrenByParent = new Map<string | null, CanvasSpace[]>();
  const idSet = new Set(spaces.map((s) => s.id));
  for (const sp of spaces) {
    const pid = sp.parentSpaceId && idSet.has(sp.parentSpaceId) ? sp.parentSpaceId : null;
    const list = childrenByParent.get(pid) ?? [];
    list.push(sp);
    childrenByParent.set(pid, list);
  }
  const result: SpaceTreeItem[] = [];
  const visited = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    const list = childrenByParent.get(parentId) ?? [];
    for (const sp of list) {
      if (visited.has(sp.id)) continue;
      visited.add(sp.id);
      result.push({ space: sp, depth });
      walk(sp.id, Math.min(depth + 1, 6));
    }
  };
  walk(null, 0);
  for (const sp of spaces) {
    if (!visited.has(sp.id)) {
      result.push({ space: sp, depth: 0 });
    }
  }
  return result;
}

export function CanvasTopBar({
  mode,
  onModeChange,
  spaces,
  activeSpace,
  spacesStatus = 'ready',
  spacesBusy = false,
  onRetryLoadSpaces,
  onSelectSpace,
  onCreateSpace,
  onRenameSpace,
  onDeleteSpace,
  buildPhase,
  wsStatus,
  runningCount,
  hasAlert = false,
  statusDrawerOpen,
  snapshotDrawerOpen,
  onToggleStatusDrawer,
  onToggleSnapshotDrawer,
  canExportBlueprint = true,
  canImportCurrentSpace = true,
  onExportBlueprint,
  onImportBlueprintFile,
  onOpenSettings,
}: CanvasTopBarProps) {
  const [spaceMenuOpen, setSpaceMenuOpen] = useState(false);
  const [blueprintMenuOpen, setBlueprintMenuOpen] = useState(false);
  const [newSpaceName, setNewSpaceName] = useState('');
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [createParentId, setCreateParentId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [importTarget, setImportTarget] = useState<'current' | 'new_space'>('new_space');
  const [importing, setImporting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const breadcrumbs = useMemo(
    () => getSpaceBreadcrumbChain(spaces, activeSpace.id),
    [spaces, activeSpace.id]
  );
  const isNestedSubCanvas = breadcrumbs.length > 1;
  const parentSpace = isNestedSubCanvas ? breadcrumbs[breadcrumbs.length - 2]! : null;
  const orderedSpaces = useMemo(() => buildSpaceTreeOrder(spaces), [spaces]);

  const statusMeta = (() => {
    if (wsStatus === 'reconnecting') {
      return { dotClass: 'bg-[var(--status-warn)] stream-dot', label: '重连中' };
    }
    if (buildPhase === 'healing') {
      return { dotClass: 'bg-[var(--accent-blue)] stream-dot', label: '自愈中' };
    }
    if (buildPhase === 'building') {
      return { dotClass: 'bg-[var(--accent-blue)] stream-dot', label: '编译中' };
    }
    if (buildPhase === 'error') {
      return { dotClass: 'bg-[var(--status-warn)]', label: '待检查' };
    }
    if (runningCount > 0) {
      return { dotClass: 'bg-[var(--accent-blue)] stream-dot', label: `运行中 (${runningCount})` };
    }
    return { dotClass: 'bg-[var(--status-ok)]', label: '就绪' };
  })();

  const canMutateSpaces = spacesStatus === 'ready' && !spacesBusy;

  const commitCreateSpace = async () => {
    if (!canMutateSpaces) return;
    const clean = newSpaceName.trim();
    if (!clean) {
      setCreatingSpace(false);
      setCreateParentId(null);
      return;
    }
    const ok = await onCreateSpace(clean, createParentId);
    if (ok) {
      setNewSpaceName('');
      setCreatingSpace(false);
      setCreateParentId(null);
      setSpaceMenuOpen(false);
    }
  };

  const commitRenameSpace = async (id: string) => {
    if (!canMutateSpaces) {
      setRenamingId(null);
      return;
    }
    const clean = renameDraft.trim();
    if (!clean) {
      setRenamingId(null);
      setRenameDraft('');
      return;
    }
    const ok = await onRenameSpace(id, clean);
    if (ok) {
      setRenamingId(null);
      setRenameDraft('');
    }
  };

  const handleBlueprintFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || importing) return;
    setImporting(true);
    try {
      const ok = await onImportBlueprintFile(file, importTarget);
      if (ok) setBlueprintMenuOpen(false);
    } finally {
      setImporting(false);
    }
  };

  const isNonDefaultSpace = activeSpace.id !== DEFAULT_SPACE_ID;

  return (
    <>
    <FramelessCanvasDragStrip />
    <header
      data-sweep-above=""
      className="pointer-events-none fixed top-3.5 right-4 left-4 z-30 flex items-center justify-between gap-3 max-[1020px]:inset-x-3 max-[1020px]:grid max-[1020px]:grid-cols-[minmax(0,1fr)_auto] max-[1020px]:gap-2"
    >
      {/* 左上：空间选择器 + 纵向嵌套子画布层级面包屑（父空间 › 子画布） */}
      <div className="pointer-events-auto flex min-w-0 items-center gap-2">
        {isNestedSubCanvas && (
          <GlassButtonGroup
            size="md"
            material="clear"
            tempo="quick"
            aria-label="画布层级面包屑"
            className="max-w-[340px]"
          >
            {parentSpace && (
              <GlassButtonGroupItem
                onClick={(e) => void onSelectSpace(parentSpace.id, e.currentTarget, 'out')}
                title={`返回上级「${parentSpace.name}」`}
                className="px-2.5! text-[12.5px]!"
              >
                <ArrowUpLeft className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
              </GlassButtonGroupItem>
            )}
            <GlassButtonGroupSeparator className="max-[900px]:hidden" />
            {breadcrumbs.slice(0, -1).map((ancestor, idx) => (
              <React.Fragment key={ancestor.id}>
                <GlassButtonGroupItem
                  onClick={(e) => void onSelectSpace(ancestor.id, e.currentTarget, 'out')}
                  title={`返回「${ancestor.name}」`}
                  className="max-w-[112px] px-2.5! text-[12.5px]! max-[900px]:hidden!"
                >
                  {idx === 0 && <BaijingMarkIcon className="h-4 w-4 shrink-0" />}
                  <span className="min-w-0 truncate">{ancestor.name}</span>
                </GlassButtonGroupItem>
                <ChevronRight className="h-3 w-3 shrink-0 opacity-45 max-[900px]:hidden" aria-hidden="true" />
              </React.Fragment>
            ))}
          </GlassButtonGroup>
        )}

        <GlassPopover
          open={spaceMenuOpen}
          onOpenChange={(next) => {
            setSpaceMenuOpen(next);
            if (next) setBlueprintMenuOpen(false);
            if (!next) {
              setCreatingSpace(false);
              setCreateParentId(null);
              setRenamingId(null);
            }
          }}
          from="top"
          tempo="quick"
        >
          <GlassPopoverTrigger
            data-testid="space-switcher-trigger"
            className="h-10! px-4! text-[14px]! font-semibold! max-[900px]:min-w-0 max-[900px]:shrink! max-[900px]:gap-1! max-[900px]:px-2.5! max-[900px]:[&>span]:min-w-0"
          >
            {!isNestedSubCanvas && <BaijingMarkIcon className="h-[22px] w-[22px] shrink-0" />}
            {isNestedSubCanvas ? (
              <span className="max-w-[140px] truncate">{activeSpace.name}</span>
            ) : (
              <>
                <span
                  className={`inline-flex items-baseline text-[14.5px] font-[660] tracking-[0.015em] text-[var(--text-primary)] ${
                    isNonDefaultSpace ? 'max-[900px]:hidden' : ''
                  }`}
                >
                  {BRAND_NAME}
                </span>
                {isNonDefaultSpace && (
                  <span className="max-w-[104px] truncate rounded-full bg-black/[0.06] px-2 py-0.5 text-[11.5px] font-medium dark:bg-white/[0.12]">
                    {activeSpace.name}
                  </span>
                )}
              </>
            )}
            <ChevronDown
              className={`h-3.5 w-3.5 opacity-65 transition-transform duration-150 ${
                spaceMenuOpen ? 'rotate-180' : ''
              }`}
            />
          </GlassPopoverTrigger>

          <GlassPopoverContent
            over="edge"
            side="bottom"
            align="start"
            sideOffset={10}
            className="w-[336px] max-w-[calc(100vw_-_1.5rem)] p-1.5! text-[13px]"
          >
            <RailPanel
              rivets
              padded={false}
              className="overflow-hidden rounded-[20px] bg-transparent!"
            >
              <RailSectionHeader
                eyebrow="横向平行 × 纵向嵌套"
                title="多维画布空间目录"
                trailing={
                  <GlassBadge speed={0} tint={0.78} className="w-14! bg-[var(--accent-blue)]">
                    {`${spaces.length} 空间`}
                  </GlassBadge>
                }
              />

              <div className="max-h-[264px] space-y-0.5 overflow-y-auto p-2 porcelain-scroll">
                {orderedSpaces.map(({ space: sp, depth }) => {
                  const isActive = sp.id === activeSpace.id;
                  const isRenaming = renamingId === sp.id;
                  return (
                    <div
                      key={sp.id}
                      style={depth > 0 ? { paddingLeft: `${Math.min(depth, 4) * 14 + 8}px` } : undefined}
                      className={`group flex items-center gap-2 rounded-xl px-2.5 py-1.5 transition-colors ${
                        isActive
                          ? 'bg-[var(--accent-blue-soft)] text-[var(--accent-blue)]'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {depth > 0 ? (
                        <CornerDownRight className="h-3.5 w-3.5 shrink-0 opacity-60" />
                      ) : (
                        <Layers className="h-3.5 w-3.5 shrink-0 opacity-75" />
                      )}

                      {isRenaming ? (
                        <div className="min-w-0 flex-1" onPointerDown={(e) => e.stopPropagation()}>
                          <GlassInput
                            autoFocus
                            size="sm"
                            clearable={false}
                            disabled={spacesBusy}
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onBlur={() => void commitRenameSpace(sp.id)}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void commitRenameSpace(sp.id);
                              } else if (e.key === 'Escape') {
                                e.stopPropagation();
                                setRenamingId(null);
                              }
                            }}
                            className="w-full!"
                          />
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={spacesBusy}
                          onClick={(e) => {
                            const dir =
                              sp.parentSpaceId === activeSpace.id
                                ? 'in'
                                : breadcrumbs.some((b) => b.id === sp.id)
                                  ? 'out'
                                  : 'lateral';
                            void onSelectSpace(sp.id, e.currentTarget, dir);
                            setSpaceMenuOpen(false);
                          }}
                          className="min-w-0 flex-1 cursor-pointer text-left disabled:opacity-50"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium">{sp.name}</span>
                            {depth > 0 && (
                              <span className="shrink-0 rounded-full border border-rail px-1.5 py-0.2 text-[10px] text-[var(--text-tertiary)]">
                                子画布
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-[var(--text-tertiary)]">
                            {sp.scopeKey}
                          </div>
                        </button>
                      )}

                      {!isRenaming && (
                        <div className="flex shrink-0 items-center gap-0.5">
                          {isActive && <Check className="mr-0.5 h-3.5 w-3.5 text-[var(--accent-blue)]" />}
                          <button
                            type="button"
                            disabled={!canMutateSpaces}
                            onClick={(e) => {
                              e.stopPropagation();
                              setCreateParentId(sp.id);
                              setCreatingSpace(true);
                              setNewSpaceName('');
                            }}
                            title={`在「${sp.name}」下新建子画布`}
                            className="btn-press flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--surface-card)] hover:text-[var(--accent-blue)] disabled:pointer-events-none disabled:opacity-30"
                          >
                            <FolderPlus className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            disabled={!canMutateSpaces}
                            onClick={(e) => {
                              e.stopPropagation();
                              setRenamingId(sp.id);
                              setRenameDraft(sp.name);
                            }}
                            title="重命名空间"
                            className="btn-press flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--surface-card)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-30"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          {sp.id !== DEFAULT_SPACE_ID && (
                            <button
                              type="button"
                              disabled={!canMutateSpaces}
                              onClick={(e) => {
                                e.stopPropagation();
                                void onDeleteSpace(sp.id);
                              }}
                              title="删除空间"
                              className="btn-press flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--surface-card)] hover:text-[var(--status-danger)] disabled:pointer-events-none disabled:opacity-30"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <RailDivider />

              <div className="p-2">
                {spacesStatus === 'error' ? (
                  <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
                    <span>空间目录读取失败</span>
                    <GlassButton size="sm" pull={false} onClick={() => onRetryLoadSpaces?.()}>
                      重试
                    </GlassButton>
                  </div>
                ) : creatingSpace ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between px-1 text-[11px] text-[var(--text-secondary)]">
                      <span>
                        {createParentId
                          ? `新建嵌套子画布（隶属「${spaces.find((s) => s.id === createParentId)?.name || '当前空间'}」）`
                          : '新建横向平行空间'}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setCreateParentId((cur) => (cur ? null : activeSpace.id))
                        }
                        className="cursor-pointer font-medium text-[var(--accent-blue)] hover:underline"
                      >
                        {createParentId ? '改为平行空间' : '改为当前子画布'}
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <GlassInput
                        autoFocus
                        size="sm"
                        clearable={false}
                        disabled={spacesBusy}
                        value={newSpaceName}
                        onChange={(e) => setNewSpaceName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void commitCreateSpace();
                          } else if (e.key === 'Escape') {
                            e.stopPropagation();
                            setCreatingSpace(false);
                            setCreateParentId(null);
                            setNewSpaceName('');
                          }
                        }}
                        placeholder={createParentId ? '输入子画布名称，回车创建' : '输入新空间名称，回车创建'}
                        className="min-w-0 flex-1 w-auto!"
                      />
                      <GlassButton
                        size="sm"
                        material="tinted"
                        pull={false}
                        disabled={!canMutateSpaces}
                        onClick={() => void commitCreateSpace()}
                        className="bg-[var(--accent-blue)] text-white"
                      >
                        {spacesBusy ? '保存中…' : '创建'}
                      </GlassButton>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <GlassButton
                      size="sm"
                      material="clear"
                      pull={false}
                      disabled={!canMutateSpaces}
                      icon={<Plus />}
                      iconPosition="start"
                      onClick={() => {
                        setCreateParentId(null);
                        setCreatingSpace(true);
                      }}
                      className="flex-1 text-[12.5px]!"
                    >
                      {spacesStatus === 'loading' ? '同步中…' : '新建平行空间'}
                    </GlassButton>
                    <GlassButton
                      size="sm"
                      material="clear"
                      pull={false}
                      disabled={!canMutateSpaces}
                      icon={<FolderPlus />}
                      iconPosition="start"
                      onClick={() => {
                        setCreateParentId(activeSpace.id);
                        setCreatingSpace(true);
                      }}
                      className="flex-1 text-[12.5px]!"
                    >
                      新建子画布
                    </GlassButton>
                  </div>
                )}
              </div>
            </RailPanel>
          </GlassPopoverContent>
        </GlassPopover>
      </div>

      {/* 中段：真 WebGL2 光学透镜游走 GlassTabs（画布 | Bot）；窄窗下与右上无边框窗口控制同处第一行 */}
      <div className="pointer-events-auto absolute left-1/2 -translate-x-1/2 flex items-center gap-1.5 max-[1020px]:static max-[1020px]:translate-x-0">
        <GlassTabs<WorkspaceMode>
          aria-label="主工作区切换"
          size="md"
          value={mode}
          onValueChange={onModeChange}
          options={MODE_TAB_OPTIONS}
          className="h-10 items-center px-1"
        />
        <div className="hidden max-[1020px]:inline-flex">
          <WindowControls />
        </div>
      </div>

      {/* 右上：同高 WebGL2 GlassButtonGroup + 蓝图 GlassPopover + 设置 GlassButton + 无边框窗口控制 */}
      <nav
        aria-label="状态与系统控制"
        className="pointer-events-auto flex items-center gap-2 max-[1020px]:col-span-2 max-[1020px]:justify-self-end"
      >
        <GlassButtonGroup size="md" material="clear" tempo="quick" aria-label="实时状态与时光机">
          <GlassButtonGroupItem
            data-testid="status-drawer-trigger"
            data-active={statusDrawerOpen ? 'true' : undefined}
            onClick={() => {
              setBlueprintMenuOpen(false);
              setSpaceMenuOpen(false);
              onToggleStatusDrawer();
            }}
            title="查看实时运行状态与诊断日志"
            className="text-[13px]! max-[900px]:px-2.5!"
          >
            <span className={`h-2 w-2 shrink-0 rounded-full ${statusMeta.dotClass}`} />
            <span className="tabular-nums max-[900px]:max-w-17 max-[900px]:truncate">{statusMeta.label}</span>
          </GlassButtonGroupItem>

          <GlassButtonGroupSeparator />

          <GlassButtonGroupItem
            data-active={snapshotDrawerOpen ? 'true' : undefined}
            onClick={() => {
              setBlueprintMenuOpen(false);
              setSpaceMenuOpen(false);
              onToggleSnapshotDrawer();
            }}
            title="时光机快照与 15ms 回滚"
            className="text-[13px]! max-[900px]:px-2.5!"
          >
            <History className="h-4 w-4" />
            <span>快照</span>
          </GlassButtonGroupItem>
        </GlassButtonGroup>

        <GlassPopover
          open={blueprintMenuOpen}
          onOpenChange={(next) => {
            setBlueprintMenuOpen(next);
            if (next) setSpaceMenuOpen(false);
          }}
          from="top"
          tempo="quick"
        >
          <GlassPopoverTrigger
            title="导出或导入 .baijing.json 画布蓝图"
            className="h-10! px-4! text-[13px]! font-semibold! max-[900px]:px-2.5!"
          >
            <BlueprintShareIcon className="h-4 w-4" />
            <span>蓝图</span>
          </GlassPopoverTrigger>

          <GlassPopoverContent
            over="edge"
            side="bottom"
            align="end"
            sideOffset={10}
            className="w-[324px] max-w-[calc(100vw_-_1.5rem)] p-1.5! text-[12.5px]"
          >
            <RailPanel
              rivets
              padded={false}
              className="overflow-hidden rounded-[20px] bg-transparent!"
            >
              <RailSectionHeader
                eyebrow="BLUEPRINT IO"
                title="画布蓝图 (.baijing.json)"
                description={`当前空间：${activeSpace.name}`}
              />

              <div className="space-y-3 p-3">
                <div className="rounded-xl border border-rail bg-black/[0.03] px-3 py-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)] dark:bg-white/[0.04]">
                  <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                    <span>导出自动脱敏保护</span>
                  </div>
                  <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                    自动剥离全部 API Key、令牌、历史会话记录与个人记忆卡片，可安全分享画布与子画布编排。
                  </p>
                </div>

                <div className="flex justify-center">
                  <GlassActionButton
                    size="sm"
                    material="tinted"
                    disabled={!canExportBlueprint}
                    pendingLabel="正在脱敏导出"
                    successLabel="蓝图已导出"
                    resetAfter={900}
                    onAction={() => {
                      onExportBlueprint();
                      window.setTimeout(() => setBlueprintMenuOpen(false), 320);
                    }}
                    title={canExportBlueprint ? '导出脱敏蓝图文件' : '当前画布尚未加载完成，暂不可导出'}
                    className="w-full justify-start bg-[var(--accent-blue)] text-white"
                  >
                    {canExportBlueprint ? '导出当前空间蓝图' : '画布未就绪，暂不可导出'}
                  </GlassActionButton>
                </div>

                <RailDivider label="导入蓝图" />

                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                      目标位置
                    </span>
                    <GlassTabs<'new_space' | 'current'>
                      aria-label="蓝图导入目标"
                      size="sm"
                      value={importTarget}
                      onValueChange={setImportTarget}
                      options={IMPORT_TARGET_OPTIONS}
                    />
                  </div>

                  <GlassButton
                    size="sm"
                    material="clear"
                    pull={false}
                    icon={<Upload />}
                    iconPosition="start"
                    disabled={
                      importing ||
                      (importTarget === 'new_space' && !canMutateSpaces) ||
                      (importTarget === 'current' && !canImportCurrentSpace)
                    }
                    onClick={() => fileInputRef.current?.click()}
                    className="w-full"
                  >
                    {importing
                      ? '正在导入蓝图…'
                      : importTarget === 'new_space' && !canMutateSpaces
                        ? '等待空间目录就绪…'
                        : importTarget === 'current' && !canImportCurrentSpace
                          ? '当前画布未就绪，暂不可覆写'
                          : '选择 .baijing.json 导入'}
                  </GlassButton>
                </div>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.baijing.json,application/json"
                onChange={(e) => void handleBlueprintFileChange(e)}
                className="hidden"
              />
            </RailPanel>
          </GlassPopoverContent>
        </GlassPopover>

        <div className="relative">
          <GlassButton
            size="md"
            material="clear"
            pull={false}
            tempo="quick"
            data-testid="open-settings-btn"
            onClick={() => {
              setSpaceMenuOpen(false);
              setBlueprintMenuOpen(false);
              onOpenSettings();
            }}
            title="设置（模型供应商、默认大脑、五层记忆与外观）"
            aria-label="设置"
            className="w-10! px-0!"
          >
            <Settings className="h-[17px] w-[17px]" />
          </GlassButton>
          {hasAlert && (
            <span className="pointer-events-none absolute top-1.5 right-1.5 z-20 h-2 w-2 rounded-full bg-[var(--status-warn)] ring-2 ring-[var(--bg-canvas)]" />
          )}
        </div>

        <div className="inline-flex max-[1020px]:hidden">
          <WindowControls />
        </div>
      </nav>
    </header>
    </>
  );
}
