import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  Check,
  Code2,
  FolderGit2,
  Layers,
  MoonStar,
  Pencil,
  Pin,
  Plus,
  Search,
  ShieldAlert,
  Sparkles,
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
  GlassSelect,
  GlassTabs,
  RailDivider,
  RailPanel,
  RailSectionHeader,
  Switch,
  type GlassSelectOption,
  type GlassTabOption,
} from '@/lib/glass';
import {
  addEchoItem,
  consolidateMemory,
  deleteEchoItem,
  deleteMemoryCapsule,
  deleteMemoryEpisode,
  deleteMemoryHistory,
  getEchoMemory,
  listMemoryCapsules,
  listMemoryEpisodes,
  patchConfig,
  recordMemoryEpisode,
  saveEchoRaw,
  searchMemoryV2,
  updateEchoItem,
  upsertMemoryCapsule,
} from '../lib/api';
import type {
  AppConfig,
  EchoData,
  EchoItem,
  MemoryCapsule,
  MemoryConsolidationReport,
  MemoryEpisode,
  MemorySearchItemType,
  MemorySearchV2Hit,
} from '../lib/types';
import { usePresence } from '../lib/usePresence';

export interface MemoryCanvasPayload {
  kind: 'capsule' | 'episode';
  title: string;
  content: string;
  capsuleId?: string;
  episodeId?: string;
  scopeKey?: string;
  scopeType?: 'space' | 'project' | 'bot';
  projectPath?: string | null;
  decisions?: string[];
  tags?: string;
}

export interface MemoryDrawerProps {
  open: boolean;
  onClose: () => void;
  refreshTick: number;
  config?: AppConfig | null;
  embedded?: boolean;
  onPlaceOnCanvas?: (item: MemoryCanvasPayload) => void;
  onOpenModelConfig?: () => void;
  onNotify?: (msg: string) => void;
}

type MemoryTab = 'echo' | 'capsules' | 'episodes' | 'search' | 'sleep';

const DEFAULT_SECTIONS = ['核心规矩', '踩坑纠错', '个人偏好', '项目与事实'];
const CORE_LAW_SECTIONS = new Set(['核心规矩', '踩坑纠错']);

const TAB_OPTIONS: readonly GlassTabOption<MemoryTab>[] = [
  { value: 'echo', label: 'ECHO 铁律' },
  { value: 'capsules', label: '空间胶囊' },
  { value: 'episodes', label: '情景日记' },
  { value: 'search', label: '混合档案' },
  { value: 'sleep', label: '睡眠整理' },
];

const HIT_TYPE_LABELS: Record<MemorySearchItemType, string> = {
  echo: '核心记忆',
  capsule: '空间胶囊',
  episode: '情景日记',
  artifact: '画布产物',
  message: '历史对话',
};

const CAPSULE_FILTER_OPTIONS: GlassSelectOption[] = [
  { value: 'all', label: '全部作用域' },
  { value: 'space', label: '画布空间 (space)' },
  { value: 'project', label: '外部项目 (project)' },
  { value: 'bot', label: '专属智能体 (bot)' },
];

const CAPSULE_SCOPE_OPTIONS: GlassSelectOption[] = [
  { value: 'space', label: '画布空间 (space)' },
  { value: 'project', label: '项目目录 (project)' },
  { value: 'bot', label: '专属智能体 (bot)' },
];

const SEARCH_TYPE_FILTER_OPTIONS: GlassSelectOption[] = [
  { value: 'all', label: '全部五层档案' },
  { value: 'echo', label: 'ECHO 核心铁律' },
  { value: 'capsule', label: '空间记忆胶囊' },
  { value: 'episode', label: '情景日记时间线' },
  { value: 'artifact', label: '画布与工程产物' },
  { value: 'message', label: '过往历史对话' },
];

function formatShortTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? `今天 ${hhmm}` : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
}

export function MemoryDrawer({
  open,
  onClose,
  refreshTick,
  config,
  embedded = false,
  onPlaceOnCanvas,
  onOpenModelConfig,
  onNotify,
}: MemoryDrawerProps) {
  const { mounted, leaving } = usePresence(open, 170);
  const [tab, setTab] = useState<MemoryTab>('echo');

  // L2: ECHO.md（全局铁律 + 个人偏好与事实）
  const [echo, setEcho] = useState<EchoData>({ raw: '', items: [], sections: DEFAULT_SECTIONS });
  const [loadingEcho, setLoadingEcho] = useState(false);
  const [rawMode, setRawMode] = useState(false);
  const [rawDraft, setRawDraft] = useState('');
  const [savingRaw, setSavingRaw] = useState(false);
  const [newSection, setNewSection] = useState<string>(DEFAULT_SECTIONS[0]);
  const [newText, setNewText] = useState('');
  const [addingEcho, setAddingEcho] = useState(false);
  const [editingEchoId, setEditingEchoId] = useState<string | null>(null);
  const [editingEchoText, setEditingEchoText] = useState('');

  // L2: 空间/项目记忆胶囊
  const [capsules, setCapsules] = useState<MemoryCapsule[]>([]);
  const [loadingCapsules, setLoadingCapsules] = useState(false);
  const [capsuleFilter, setCapsuleFilter] = useState<'all' | 'space' | 'project' | 'bot'>('all');
  const [capsuleFormOpen, setCapsuleFormOpen] = useState(false);
  const [editingCapsuleId, setEditingCapsuleId] = useState<string | null>(null);
  const [capScopeType, setCapScopeType] = useState<'space' | 'project' | 'bot'>('space');
  const [capScopeKey, setCapScopeKey] = useState('main');
  const [capTitle, setCapTitle] = useState('');
  const [capContent, setCapContent] = useState('');
  const [capPinned, setCapPinned] = useState(false);
  const [savingCapsule, setSavingCapsule] = useState(false);

  // L3: 情景日记时间线
  const [episodes, setEpisodes] = useState<MemoryEpisode[]>([]);
  const [loadingEpisodes, setLoadingEpisodes] = useState(false);
  const [episodeFormOpen, setEpisodeFormOpen] = useState(false);
  const [epTitle, setEpTitle] = useState('');
  const [epSummary, setEpSummary] = useState('');
  const [epDecisions, setEpDecisions] = useState('');
  const [epProjectPath, setEpProjectPath] = useState('');
  const [savingEpisode, setSavingEpisode] = useState(false);

  // L4: 五层联合混合检索 + 向量开关
  const [query, setQuery] = useState('');
  const [searchTypeFilter, setSearchTypeFilter] = useState<'all' | MemorySearchItemType>('all');
  const [hits, setHits] = useState<MemorySearchV2Hit[]>([]);
  const [searchMode, setSearchMode] = useState<'fts' | 'hybrid'>('fts');
  const [searching, setSearching] = useState(false);
  const [expandedHitId, setExpandedHitId] = useState<string | null>(null);
  const [embeddingEnabledLocal, setEmbeddingEnabledLocal] = useState<boolean>(
    config?.memoryEmbeddingEnabled !== false
  );
  const [togglingEmbedding, setTogglingEmbedding] = useState(false);

  // L5: 睡眠整理
  const [consolidating, setConsolidating] = useState(false);
  const [lastConsolidation, setLastConsolidation] = useState<MemoryConsolidationReport | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const searchHostRef = useRef<HTMLDivElement | null>(null);
  const echoReqSeqRef = useRef(0);
  const capsuleReqSeqRef = useRef(0);
  const episodeReqSeqRef = useRef(0);
  const echoRawRef = useRef(echo.raw);
  const rawDraftRef = useRef(rawDraft);
  echoRawRef.current = echo.raw;
  rawDraftRef.current = rawDraft;

  useEffect(() => {
    setEmbeddingEnabledLocal(config?.memoryEmbeddingEnabled !== false);
  }, [config?.memoryEmbeddingEnabled]);

  const applyEchoData = useCallback((data: EchoData, forceRaw = true) => {
    const hasUnsavedRaw = rawDraftRef.current !== echoRawRef.current;
    setEcho(data);
    echoRawRef.current = data.raw;
    if (forceRaw || !hasUnsavedRaw) {
      setRawDraft(data.raw);
      rawDraftRef.current = data.raw;
    }
  }, []);

  const loadEcho = useCallback(
    async (forceRaw = true) => {
      const seq = ++echoReqSeqRef.current;
      setLoadingEcho(true);
      try {
        const data = await getEchoMemory();
        if (seq === echoReqSeqRef.current) applyEchoData(data, forceRaw);
      } catch (err) {
        if (seq === echoReqSeqRef.current) {
          setErrorMsg(err instanceof Error ? err.message : '加载核心记忆失败');
        }
      } finally {
        if (seq === echoReqSeqRef.current) setLoadingEcho(false);
      }
    },
    [applyEchoData]
  );

  const loadCapsules = useCallback(async () => {
    const seq = ++capsuleReqSeqRef.current;
    setLoadingCapsules(true);
    try {
      const list = await listMemoryCapsules();
      if (seq === capsuleReqSeqRef.current) setCapsules(list);
    } catch (err) {
      if (seq === capsuleReqSeqRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '加载空间记忆胶囊失败');
      }
    } finally {
      if (seq === capsuleReqSeqRef.current) setLoadingCapsules(false);
    }
  }, []);

  const loadEpisodes = useCallback(async () => {
    const seq = ++episodeReqSeqRef.current;
    setLoadingEpisodes(true);
    try {
      const list = await listMemoryEpisodes({ limit: 80 });
      if (seq === episodeReqSeqRef.current) setEpisodes(list);
    } catch (err) {
      if (seq === episodeReqSeqRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '加载情景日记失败');
      }
    } finally {
      if (seq === episodeReqSeqRef.current) setLoadingEpisodes(false);
    }
  }, []);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open) {
      const justOpened = !wasOpenRef.current;
      setErrorMsg(null);
      void loadEcho(justOpened);
      void loadCapsules();
      void loadEpisodes();
    }
    wasOpenRef.current = open;
  }, [open, refreshTick, loadEcho, loadCapsules, loadEpisodes]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
      if (editingEchoId) setEditingEchoId(null);
      else if (capsuleFormOpen) setCapsuleFormOpen(false);
      else if (episodeFormOpen) setEpisodeFormOpen(false);
      else onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, editingEchoId, capsuleFormOpen, episodeFormOpen, onClose]);

  useEffect(() => {
    if (!open || tab !== 'search') return;
    const id = window.setTimeout(() => {
      searchHostRef.current?.querySelector('input')?.focus();
    }, 60);
    return () => window.clearTimeout(id);
  }, [open, tab]);

  // 联合混合检索防抖 + 取消竞态保护
  useEffect(() => {
    if (!open || tab !== 'search') return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setSearching(false);
      setErrorMsg(null);
      return;
    }
    let cancelled = false;
    setSearching(true);
    setErrorMsg(null);
    const timer = window.setTimeout(() => {
      searchMemoryV2({
        query: trimmed,
        limit: 30,
        ...(searchTypeFilter !== 'all' ? { types: [searchTypeFilter] } : {}),
      })
        .then((res) => {
          if (!cancelled) {
            setErrorMsg(null);
            setSearchMode(res.mode);
            setHits(res.hits);
          }
        })
        .catch((err) => {
          if (!cancelled) setErrorMsg(err instanceof Error ? err.message : '联合检索失败');
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, searchTypeFilter, open, tab]);

  const sections = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const s of [...DEFAULT_SECTIONS, ...(echo.sections ?? [])]) {
      if (s && !seen.has(s)) {
        seen.add(s);
        ordered.push(s);
      }
    }
    for (const it of echo.items) {
      if (it.section && !seen.has(it.section)) {
        seen.add(it.section);
        ordered.push(it.section);
      }
    }
    return ordered;
  }, [echo]);

  const sectionSelectOptions = useMemo<GlassSelectOption[]>(
    () => sections.map((sec) => ({ value: sec, label: sec })),
    [sections]
  );

  const groupedItems = useMemo(() => {
    const map = new Map<string, EchoItem[]>(sections.map((sec) => [sec, []]));
    echo.items.forEach((it) => {
      const list = map.get(it.section) ?? [];
      list.push(it);
      map.set(it.section, list);
    });
    return map;
  }, [echo.items, sections]);

  const lawSections = useMemo(
    () => sections.filter((s) => CORE_LAW_SECTIONS.has(s)),
    [sections]
  );
  const otherSections = useMemo(
    () => sections.filter((s) => !CORE_LAW_SECTIONS.has(s)),
    [sections]
  );

  const filteredCapsules = useMemo(() => {
    const list =
      capsuleFilter === 'all'
        ? capsules
        : capsules.filter((c) => c.scopeType === capsuleFilter);
    return [...list].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [capsules, capsuleFilter]);

  const filteredHits = useMemo(() => {
    if (searchTypeFilter === 'all') return hits;
    return hits.filter((h) => h.type === searchTypeFilter);
  }, [hits, searchTypeFilter]);

  const embeddingState = useMemo(() => {
    const hasCloudKey = Boolean(config?.hasGeminiApiKey || config?.hasOpenaiApiKey);
    if (!embeddingEnabledLocal) {
      return {
        active: false,
        badge: 'FTS5',
        badgeClass: 'w-16 bg-neutral-700',
        tone: 'muted' as const,
        label: '纯本地 FTS5 词面检索（语义向量增强已关闭）',
      };
    }
    if (hasCloudKey) {
      return {
        active: true,
        badge: 'HYBRID',
        badgeClass: 'w-20 bg-[#007AFF]',
        tone: 'ok' as const,
        label: config?.memoryEmbeddingModel
          ? `混合语义增强已就绪 · ${config.memoryEmbeddingModel}`
          : '混合语义增强已就绪（FTS5 + 云端向量异步召回）',
      };
    }
    return {
      active: false,
      badge: 'FTS5',
      badgeClass: 'w-16 bg-amber-600',
      tone: 'fallback' as const,
      label: '当前本地 FTS5 检索 · 配置 Gemini / OpenAI 密钥自动开启向量召回',
    };
  }, [config?.hasGeminiApiKey, config?.hasOpenaiApiKey, config?.memoryEmbeddingModel, embeddingEnabledLocal]);

  const handleToggleEmbedding = async (next: boolean) => {
    if (togglingEmbedding) return;
    const prev = embeddingEnabledLocal;
    setEmbeddingEnabledLocal(next);
    setTogglingEmbedding(true);
    setErrorMsg(null);
    try {
      await patchConfig({ memoryEmbeddingEnabled: next });
      onNotify?.(next ? '已开启异步语义向量混合召回' : '已切换为纯本地 FTS5 检索');
    } catch (err) {
      setEmbeddingEnabledLocal(prev);
      setErrorMsg(err instanceof Error ? err.message : '切换语义向量开关失败');
    } finally {
      setTogglingEmbedding(false);
    }
  };

  const handleAddEcho = async () => {
    const trimmed = newText.trim();
    if (!trimmed || addingEcho) return;
    setAddingEcho(true);
    setErrorMsg(null);
    try {
      applyEchoData(await addEchoItem(newSection, trimmed));
      setNewText('');
      onNotify?.(`已记入「${newSection}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '添加失败');
      throw err;
    } finally {
      setAddingEcho(false);
    }
  };

  const handleSaveEchoEdit = async (item: EchoItem) => {
    const trimmed = editingEchoText.trim();
    if (!trimmed) return;
    if (trimmed === item.text) {
      setEditingEchoId(null);
      return;
    }
    try {
      applyEchoData(await updateEchoItem(item.id, item.section, trimmed));
      setEditingEchoId(null);
      onNotify?.('已更新记忆条目');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '更新失败');
    }
  };

  const handleDeleteEcho = async (id: string) => {
    try {
      applyEchoData(await deleteEchoItem(id));
      onNotify?.('已删除该条记忆');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleSaveRaw = async () => {
    setSavingRaw(true);
    setErrorMsg(null);
    try {
      applyEchoData(await saveEchoRaw(rawDraft));
      onNotify?.('已保存 ECHO.md 原文');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存原文失败');
      throw err;
    } finally {
      setSavingRaw(false);
    }
  };

  const openNewCapsuleForm = () => {
    setEditingCapsuleId(null);
    const initialScope =
      capsuleFilter === 'project' ? 'project' : capsuleFilter === 'bot' ? 'bot' : 'space';
    setCapScopeType(initialScope);
    setCapScopeKey(initialScope === 'space' ? 'main' : '');
    setCapTitle('');
    setCapContent('');
    setCapPinned(false);
    setCapsuleFormOpen(true);
  };

  const openEditCapsuleForm = (cap: MemoryCapsule) => {
    setEditingCapsuleId(cap.id);
    setCapScopeType(cap.scopeType);
    setCapScopeKey(cap.scopeKey);
    setCapTitle(cap.title);
    setCapContent(cap.content);
    setCapPinned(cap.pinned);
    setCapsuleFormOpen(true);
  };

  const handleSaveCapsule = async () => {
    const title = capTitle.trim();
    const content = capContent.trim();
    const scopeKey = capScopeKey.trim() || (capScopeType === 'space' ? 'main' : '');
    if (!title || !content || !scopeKey || savingCapsule) {
      setErrorMsg('请填写胶囊标题、所属空间/目录与正文内容');
      throw new Error('表单未填完整');
    }
    setSavingCapsule(true);
    setErrorMsg(null);
    try {
      const saved = await upsertMemoryCapsule({
        ...(editingCapsuleId ? { id: editingCapsuleId } : {}),
        scopeType: capScopeType,
        scopeKey,
        title,
        content,
        pinned: capPinned,
      });
      setCapsules((prev) => [saved, ...prev.filter((c) => c.id !== saved.id)]);
      setCapsuleFormOpen(false);
      setEditingCapsuleId(null);
      onNotify?.(editingCapsuleId ? `已更新胶囊「${saved.title}」` : `已创建胶囊「${saved.title}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存空间胶囊失败');
      throw err;
    } finally {
      setSavingCapsule(false);
    }
  };

  const handleTogglePinCapsule = async (cap: MemoryCapsule) => {
    try {
      const saved = await upsertMemoryCapsule({
        id: cap.id,
        scopeType: cap.scopeType,
        scopeKey: cap.scopeKey,
        title: cap.title,
        content: cap.content,
        pinned: !cap.pinned,
      });
      setCapsules((prev) => prev.map((c) => (c.id === saved.id ? saved : c)));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '更新置顶状态失败');
    }
  };

  const handleDeleteCapsule = async (cap: MemoryCapsule) => {
    try {
      await deleteMemoryCapsule(cap.id);
      setCapsules((prev) => prev.filter((c) => c.id !== cap.id));
      onNotify?.(`已移除胶囊「${cap.title}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '删除胶囊失败');
    }
  };

  const handleSaveEpisode = async () => {
    const title = epTitle.trim();
    const summary = epSummary.trim();
    if (!title || !summary || savingEpisode) {
      setErrorMsg('请填写情景标题与摘要');
      throw new Error('表单未填完整');
    }
    setSavingEpisode(true);
    setErrorMsg(null);
    try {
      const decisions = epDecisions
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const created = await recordMemoryEpisode({
        title,
        summary,
        ...(decisions.length > 0 ? { decisions } : {}),
        ...(epProjectPath.trim() ? { projectPath: epProjectPath.trim() } : {}),
      });
      setEpisodes((prev) => [created, ...prev.filter((e) => e.id !== created.id)]);
      setEpisodeFormOpen(false);
      setEpTitle('');
      setEpSummary('');
      setEpDecisions('');
      setEpProjectPath('');
      onNotify?.(`已记录情景「${created.title}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '记录情景失败');
      throw err;
    } finally {
      setSavingEpisode(false);
    }
  };

  const handleDeleteEpisode = async (ep: MemoryEpisode) => {
    try {
      await deleteMemoryEpisode(ep.id);
      setEpisodes((prev) => prev.filter((e) => e.id !== ep.id));
      onNotify?.(`已删除情景「${ep.title}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '删除情景失败');
    }
  };

  const handleDeleteHistory = async (id: string) => {
    try {
      await deleteMemoryHistory(id);
      setHits((prev) => prev.filter((h) => h.id !== id));
      onNotify?.('已移除该条历史记录');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '删除历史记录失败');
    }
  };

  const handleConsolidate = async () => {
    if (consolidating) return;
    setConsolidating(true);
    setErrorMsg(null);
    try {
      const report = await consolidateMemory();
      setLastConsolidation(report);
      await Promise.all([loadEcho(false), loadCapsules(), loadEpisodes()]);
      const cleaned =
        report.deduplicatedEcho + report.deduplicatedCapsules + report.prunedEmbeddings;
      onNotify?.(
        cleaned > 0
          ? `睡眠整理完成：合并去重 ${cleaned} 处，当前留存 ${report.totalEcho} 条核心记忆、${report.totalCapsules} 个胶囊、${report.totalEpisodes} 条情景`
          : `睡眠整理完成：记忆库已保持整洁（${report.totalEcho} 条核心 · ${report.totalCapsules} 胶囊 · ${report.totalEpisodes} 情景）`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '睡眠整理失败');
      throw err;
    } finally {
      setConsolidating(false);
    }
  };

  const handlePlaceCapsule = (cap: MemoryCapsule) => {
    if (!onPlaceOnCanvas) return;
    onPlaceOnCanvas({
      kind: 'capsule',
      title: cap.title,
      content: cap.content,
      capsuleId: cap.id,
      scopeKey: cap.scopeKey,
      scopeType: cap.scopeType,
      projectPath: cap.scopeType === 'project' ? cap.scopeKey : null,
    });
  };

  const handlePlaceEpisode = (ep: MemoryEpisode) => {
    if (!onPlaceOnCanvas) return;
    const decisionLines = ep.decisions.length
      ? `\n\n关键拍板：\n${ep.decisions.map((d) => `• ${d}`).join('\n')}`
      : '';
    onPlaceOnCanvas({
      kind: 'episode',
      title: ep.title,
      content: `${ep.summary}${decisionLines}`,
      episodeId: ep.id,
      scopeKey: ep.projectPath || undefined,
      projectPath: ep.projectPath,
      decisions: ep.decisions,
      tags: ep.tags,
    });
  };

  const attachDragPayload = (e: React.DragEvent, payload: MemoryCanvasPayload) => {
    try {
      e.dataTransfer.effectAllowed = 'copy';
      const dropItem = {
        kind: payload.kind === 'episode' ? 'memory_episode' : 'memory_capsule',
        title: payload.title,
        content: payload.content,
        ...(payload.capsuleId ? { capsuleId: payload.capsuleId } : {}),
        ...(payload.episodeId ? { episodeId: payload.episodeId } : {}),
        ...(payload.scopeType ? { scopeType: payload.scopeType } : {}),
        ...(payload.scopeKey ? { scopeKey: payload.scopeKey } : {}),
        ...(payload.projectPath ? { projectPath: payload.projectPath } : {}),
        ...(payload.tags ? { tags: payload.tags } : {}),
      };
      e.dataTransfer.setData('application/x-baijing-canvas-item', JSON.stringify(dropItem));
      e.dataTransfer.setData('text/plain', `${payload.title}\n${payload.content}`);
    } catch {
      /* ignore drag serialization restrictions */
    }
  };

  if (!embedded && !mounted) return null;
  if (embedded && !open) return null;

  const totalLawCount = lawSections.reduce((sum, s) => sum + (groupedItems.get(s)?.length ?? 0), 0);
  const totalCount = echo.items.length + capsules.length + episodes.length;

  const renderEchoList = (list: EchoItem[]) => (
    <ul className="space-y-2">
      {list.map((item) => {
        const isEditing = editingEchoId === item.id;
        return (
          <li
            key={item.id}
            className="group border border-rail bg-[var(--surface-card)] px-3.5 py-2.5 transition-colors hover:border-[var(--rail-color-strong)]"
          >
            {isEditing ? (
              <div className="flex items-center gap-2">
                <GlassInput
                  size="sm"
                  autoFocus
                  clearable={false}
                  value={editingEchoText}
                  onValueChange={setEditingEchoText}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') void handleSaveEchoEdit(item);
                    else if (e.key === 'Escape') setEditingEchoId(null);
                  }}
                  className="min-w-0 flex-1 !w-auto"
                />
                <GlassButtonGroup size="sm" material="clear" aria-label="编辑记忆操作">
                  <GlassButtonGroupItem
                    aria-label="保存修改"
                    title="保存"
                    onClick={() => void handleSaveEchoEdit(item)}
                  >
                    <Check className="text-[var(--status-ok)]" />
                  </GlassButtonGroupItem>
                  <GlassButtonGroupSeparator />
                  <GlassButtonGroupItem
                    aria-label="取消修改"
                    title="取消"
                    onClick={() => setEditingEchoId(null)}
                  >
                    <X />
                  </GlassButtonGroupItem>
                </GlassButtonGroup>
              </div>
            ) : (
              <div className="flex items-start justify-between gap-2.5">
                <p className="selectable flex-1 pt-0.5 text-[13px] leading-relaxed text-[var(--text-primary)]">
                  {item.text}
                </p>
                <div className="shrink-0 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
                  <GlassButtonGroup size="sm" material="clear" aria-label="条目操作">
                    <GlassButtonGroupItem
                      aria-label="编辑条目"
                      title="编辑"
                      onClick={() => {
                        setEditingEchoId(item.id);
                        setEditingEchoText(item.text);
                      }}
                    >
                      <Pencil />
                    </GlassButtonGroupItem>
                    <GlassButtonGroupSeparator />
                    <GlassButtonGroupItem
                      aria-label="删除条目"
                      title="删除"
                      onClick={() => void handleDeleteEcho(item.id)}
                      className="text-[var(--status-danger)]"
                    >
                      <Trash2 />
                    </GlassButtonGroupItem>
                  </GlassButtonGroup>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );

  const content = (
    <aside
      data-leaving={!embedded && leaving ? 'true' : undefined}
      className={
        embedded
          ? 'flex h-full w-full flex-col'
          : 'drawer-panel relative z-10 flex h-full w-full max-w-[496px] flex-col p-2.5'
      }
    >
      <RailPanel
        rivets
        padded={false}
        elevated={!embedded}
        className="flex h-full min-h-0 w-full flex-col"
        bodyClassName="flex min-h-0 flex-1 flex-col"
      >
        {/* 顶栏：精密画廊分区标题栏 */}
        <RailSectionHeader
          rivets={['bl', 'br']}
          eyebrow={`L1–L5 SPATIAL MEMORY · ${totalCount} 项记忆`}
          title={
            <span className="inline-flex items-center gap-2.5">
              <span>{embedded ? '五层空间记忆画廊' : '空间记忆'}</span>
              <GlassBadge className={embeddingState.badgeClass}>
                {embeddingState.badge}
              </GlassBadge>
            </span>
          }
          trailing={
            <div className="flex items-center gap-2">
              {tab === 'echo' && (
                <GlassButton
                  size="sm"
                  material={rawMode ? 'tinted' : 'clear'}
                  className={rawMode ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-900' : ''}
                  icon={<Code2 />}
                  iconPosition="start"
                  onClick={() => setRawMode((v) => !v)}
                >
                  {rawMode ? '条目视图' : 'ECHO 原文'}
                </GlassButton>
              )}
              {!embedded && (
                <GlassButton
                  size="sm"
                  material="clear"
                  aria-label="关闭记忆抽屉"
                  onClick={onClose}
                  className="!px-2.5"
                >
                  <X />
                </GlassButton>
              )}
            </div>
          }
        />

        {/* Embedding 语义向量增强开关与状态细轨 */}
        <div className="flex items-center justify-between gap-3 border-b border-rail bg-[var(--bg-canvas-subtle)] px-4 py-2 text-[11.5px]">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-[var(--text-secondary)]">
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                embeddingState.tone === 'ok'
                  ? 'bg-[var(--status-ok)]'
                  : embeddingState.tone === 'fallback'
                    ? 'bg-[var(--accent-blue)]'
                    : 'bg-[var(--text-tertiary)]'
              }`}
            />
            <span className="truncate">{embeddingState.label}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            {!embeddingState.active && embeddingEnabledLocal && onOpenModelConfig && (
              <GlassButton
                size="sm"
                material="clear"
                onClick={() => {
                  onClose();
                  onOpenModelConfig();
                }}
                className="!h-6 !px-2.5 !text-[11px]"
              >
                配置密钥
              </GlassButton>
            )}
            <Switch
              size="sm"
              label="向量增强"
              labelSide="left"
              checked={embeddingEnabledLocal}
              disabled={togglingEmbedding}
              onChange={(next) => void handleToggleEmbedding(next)}
            />
          </div>
        </div>

        {/* 五层记忆透镜游走 GlassTabs */}
        <div className="overflow-x-auto border-b border-rail px-4 py-2.5 [scrollbar-width:none]">
          <GlassTabs<MemoryTab>
            aria-label="五层空间记忆分栏"
            size="sm"
            value={tab}
            onValueChange={setTab}
            options={TAB_OPTIONS}
            className="w-full justify-between"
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

        {/* Tab 1: L2 全局铁律 + 个人偏好与事实 (ECHO.md) */}
        {tab === 'echo' &&
          (rawMode ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-3.5">
              <textarea
                value={rawDraft}
                onChange={(e) => setRawDraft(e.target.value)}
                spellCheck={false}
                className="porcelain-scroll min-h-0 flex-1 resize-none border border-rail bg-[var(--surface-card)] p-3.5 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:border-[var(--rail-color-strong)] focus:outline-none"
              />
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] text-[var(--text-tertiary)]">
                  保存前自动留存 ECHO.md.bak 备份
                </span>
                <GlassActionButton
                  size="sm"
                  material="tinted"
                  className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                  disabled={savingRaw || rawDraft === echo.raw}
                  pendingLabel="保存中"
                  successLabel="已保存"
                  errorLabel="保存失败"
                  resetAfter={1600}
                  onAction={handleSaveRaw}
                >
                  保存原文
                </GlassActionButton>
              </div>
            </div>
          ) : (
            <div className="porcelain-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3.5">
              <RailPanel rivets padded className="mb-4" bodyClassName="space-y-3">
                <GlassSelect
                  label="写入记忆分区"
                  options={sectionSelectOptions}
                  value={newSection}
                  onValueChange={(next) => {
                    if (next) setNewSection(next);
                  }}
                  tempo="quick"
                  className="w-full"
                />
                <div className="flex items-center gap-2">
                  <GlassInput
                    size="md"
                    value={newText}
                    onValueChange={setNewText}
                    clearLabel="清空输入"
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') void handleAddEcho().catch(() => {});
                    }}
                    placeholder={`记一条「${newSection}」…`}
                    className="min-w-0 flex-1 !w-auto"
                  />
                  <GlassActionButton
                    size="md"
                    material="tinted"
                    className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                    disabled={addingEcho || !newText.trim()}
                    pendingLabel="记录中"
                    successLabel="已记住"
                    resetAfter={1400}
                    icon={<Plus />}
                    onAction={handleAddEcho}
                  >
                    记住
                  </GlassActionButton>
                </div>
              </RailPanel>

              {loadingEcho && echo.items.length === 0 ? (
                <p className="py-8 text-center text-[12.5px] text-[var(--text-tertiary)]">
                  正在读取核心记忆…
                </p>
              ) : echo.items.length === 0 ? (
                <div className="py-10 text-center">
                  <p className="text-[13px] text-[var(--text-secondary)]">还没有沉淀核心记忆</p>
                  <p className="mt-1 text-[12px] text-[var(--text-tertiary)]">
                    长期规矩与偏好会在对话后自动沉淀到这里，也可以随时手动添加。
                  </p>
                </div>
              ) : (
                <div className="space-y-4 pb-6">
                  {/* 全局铁律置顶区（核心规矩 + 踩坑纠错） */}
                  {totalLawCount > 0 && (
                    <RailPanel
                      rivets
                      padded={false}
                      header={
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                            <ShieldAlert className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                            <span>全局铁律（常驻最高优先级）</span>
                          </div>
                          <GlassBadge className="w-20 bg-[#D93829]">
                            {`${totalLawCount} 条铁律`}
                          </GlassBadge>
                        </div>
                      }
                      bodyClassName="space-y-3 p-3.5"
                    >
                      {lawSections.map((sec) => {
                        const list = groupedItems.get(sec) ?? [];
                        if (list.length === 0) return null;
                        return (
                          <div key={sec}>
                            <h3 className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                              {sec}
                            </h3>
                            {renderEchoList(list)}
                          </div>
                        );
                      })}
                    </RailPanel>
                  )}

                  {/* 个人偏好与项目事实 */}
                  {otherSections.map((sec) => {
                    const list = groupedItems.get(sec) ?? [];
                    if (list.length === 0) return null;
                    return (
                      <section key={sec} className="space-y-2">
                        <RailDivider label={`${sec} (${list.length})`} rivets />
                        {renderEchoList(list)}
                      </section>
                    );
                  })}
                </div>
              )}
            </div>
          ))}

        {/* Tab 2: L2 空间/项目记忆胶囊 */}
        {tab === 'capsules' && (
          <div className="porcelain-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3.5">
            <div className="mb-3.5 flex items-end justify-between gap-2.5">
              <GlassSelect
                label="筛选胶囊作用域"
                options={CAPSULE_FILTER_OPTIONS}
                value={capsuleFilter}
                onValueChange={(next) => {
                  if (
                    next === 'all' ||
                    next === 'space' ||
                    next === 'project' ||
                    next === 'bot'
                  ) {
                    setCapsuleFilter(next);
                  }
                }}
                tempo="quick"
                className="min-w-0 flex-1 !w-auto"
              />
              <GlassButton
                size="md"
                material="tinted"
                className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                icon={<Plus />}
                iconPosition="start"
                onClick={openNewCapsuleForm}
              >
                新建胶囊
              </GlassButton>
            </div>

            {capsuleFormOpen && (
              <RailPanel
                rivets
                padded={false}
                className="mb-4"
                header={
                  <div className="flex items-center justify-between">
                    <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {editingCapsuleId ? '编辑记忆胶囊' : '新建空间 / 项目记忆胶囊'}
                    </span>
                    <GlassButton
                      size="sm"
                      material="clear"
                      aria-label="收起胶囊表单"
                      onClick={() => {
                        setCapsuleFormOpen(false);
                        setEditingCapsuleId(null);
                      }}
                      className="!h-7 !px-2"
                    >
                      <X />
                    </GlassButton>
                  </div>
                }
                bodyClassName="space-y-3 p-3.5"
              >
                <GlassSelect
                  label="所属作用域类型"
                  options={CAPSULE_SCOPE_OPTIONS}
                  value={capScopeType}
                  onValueChange={(next) => {
                    if (next === 'space' || next === 'project' || next === 'bot') {
                      setCapScopeType(next);
                      if (next === 'space' && !capScopeKey.trim()) {
                        setCapScopeKey('main');
                      } else if (next !== 'space' && capScopeKey.trim() === 'main') {
                        setCapScopeKey('');
                      }
                    }
                  }}
                  tempo="quick"
                  className="w-full"
                />

                <GlassInput
                  size="md"
                  value={capTitle}
                  onValueChange={setCapTitle}
                  clearLabel="清空标题"
                  placeholder="胶囊标题（如：京都行程偏好 / 支付网关重构约束）"
                  className="w-full"
                />

                <GlassInput
                  size="md"
                  value={capScopeKey}
                  onValueChange={setCapScopeKey}
                  clearLabel="清空标识"
                  placeholder={
                    capScopeType === 'space'
                      ? '空间标识（如 main / travel / design）'
                      : capScopeType === 'project'
                        ? '外部项目路径（如 D:\\Projects\\shop-api）'
                        : '智能体作用域标识（如 bot:architect）'
                  }
                  className="w-full"
                  inputClassName="font-mono text-[12.5px]"
                />

                <textarea
                  rows={3}
                  value={capContent}
                  onChange={(e) => setCapContent(e.target.value)}
                  placeholder="沉淀在这个空间或项目里的背景、约定与关键事实…"
                  className="porcelain-scroll w-full resize-none border border-rail bg-[var(--surface-card)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--rail-color-strong)] focus:outline-none"
                />

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <Switch
                    size="sm"
                    checked={capPinned}
                    onChange={setCapPinned}
                    label="置顶该胶囊"
                  />
                  <div className="flex items-center gap-2">
                    <GlassButton
                      size="sm"
                      material="clear"
                      onClick={() => {
                        setCapsuleFormOpen(false);
                        setEditingCapsuleId(null);
                      }}
                    >
                      取消
                    </GlassButton>
                    <GlassActionButton
                      size="sm"
                      material="tinted"
                      className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                      disabled={savingCapsule || !capTitle.trim() || !capContent.trim()}
                      pendingLabel="保存中"
                      successLabel="已保存"
                      resetAfter={1500}
                      onAction={handleSaveCapsule}
                    >
                      保存胶囊
                    </GlassActionButton>
                  </div>
                </div>
              </RailPanel>
            )}

            {loadingCapsules && capsules.length === 0 ? (
              <p className="py-10 text-center text-[12.5px] text-[var(--text-tertiary)]">
                正在读取空间记忆胶囊…
              </p>
            ) : filteredCapsules.length === 0 ? (
              <div className="py-10 text-center">
                <Layers className="mx-auto mb-2 h-5 w-5 text-[var(--text-tertiary)] opacity-60" />
                <p className="text-[13px] text-[var(--text-secondary)]">暂无记忆胶囊</p>
                <p className="mt-1 text-[12px] text-[var(--text-tertiary)]">
                  按项目目录或主题空间隔离记忆，可一键放到白布上连线给任意会话。
                </p>
              </div>
            ) : (
              <div className="space-y-3 pb-6">
                {filteredCapsules.map((cap) => {
                  const dragPayload: MemoryCanvasPayload = {
                    kind: 'capsule',
                    title: cap.title,
                    content: cap.content,
                    capsuleId: cap.id,
                    scopeKey: cap.scopeKey,
                    scopeType: cap.scopeType,
                    projectPath: cap.scopeType === 'project' ? cap.scopeKey : null,
                  };
                  return (
                    <RailPanel
                      key={cap.id}
                      rivets
                      padded={false}
                      draggable={Boolean(onPlaceOnCanvas)}
                      onDragStart={(e) => attachDragPayload(e, dragPayload)}
                      className="group"
                      bodyClassName="p-3.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                              {cap.title}
                            </span>
                            {cap.pinned && (
                              <GlassBadge className="w-14 bg-[#007AFF]">置顶</GlassBadge>
                            )}
                            <span className="inline-flex items-center gap-1 border border-rail bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                              {cap.scopeType === 'project' ? (
                                <FolderGit2 className="h-2.5 w-2.5" />
                              ) : (
                                <Layers className="h-2.5 w-2.5" />
                              )}
                              <span className="max-w-[150px] truncate font-mono">{cap.scopeKey}</span>
                            </span>
                          </div>
                        </div>
                        <GlassButtonGroup size="sm" material="clear" aria-label="胶囊管理">
                          <GlassButtonGroupItem
                            aria-label={cap.pinned ? '取消置顶' : '置顶胶囊'}
                            title={cap.pinned ? '取消置顶' : '置顶'}
                            onClick={() => void handleTogglePinCapsule(cap)}
                            className={cap.pinned ? 'text-[var(--accent-blue)]' : ''}
                          >
                            <Pin />
                          </GlassButtonGroupItem>
                          <GlassButtonGroupItem
                            aria-label="编辑胶囊"
                            title="编辑胶囊"
                            onClick={() => openEditCapsuleForm(cap)}
                          >
                            <Pencil />
                          </GlassButtonGroupItem>
                          <GlassButtonGroupSeparator />
                          <GlassButtonGroupItem
                            aria-label="删除胶囊"
                            title="删除胶囊"
                            onClick={() => void handleDeleteCapsule(cap)}
                            className="text-[var(--status-danger)]"
                          >
                            <Trash2 />
                          </GlassButtonGroupItem>
                        </GlassButtonGroup>
                      </div>

                      <p className="selectable mt-2 line-clamp-4 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                        {cap.content}
                      </p>

                      <div className="mt-3 flex items-center justify-between gap-2 border-t border-rail pt-2.5">
                        <span className="tabular-nums text-[11px] text-[var(--text-tertiary)]">
                          更新于 {formatShortTime(cap.updatedAt)}
                        </span>
                        {onPlaceOnCanvas && (
                          <GlassButton
                            size="sm"
                            material="clear"
                            icon={<ArrowUpRight className="text-[var(--accent-blue)]" />}
                            iconPosition="start"
                            onClick={() => handlePlaceCapsule(cap)}
                          >
                            放到白布上
                          </GlassButton>
                        )}
                      </div>
                    </RailPanel>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Tab 3: L3 情景日记时间线 (Episodes) */}
        {tab === 'episodes' && (
          <div className="porcelain-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3.5">
            <div className="mb-3.5 flex items-center justify-between gap-2">
              <span className="text-[12px] text-[var(--text-secondary)]">
                记录阶段里程碑与拍板前因后果
              </span>
              <GlassButton
                size="sm"
                material="tinted"
                className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                icon={<Plus />}
                iconPosition="start"
                onClick={() => setEpisodeFormOpen((v) => !v)}
              >
                记一条情景
              </GlassButton>
            </div>

            {episodeFormOpen && (
              <RailPanel
                rivets
                padded={false}
                className="mb-4"
                header={
                  <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                    记录里程碑与拍板结论
                  </span>
                }
                bodyClassName="space-y-2.5 p-3.5"
              >
                <GlassInput
                  size="md"
                  value={epTitle}
                  onValueChange={setEpTitle}
                  clearLabel="清空标题"
                  placeholder="情景标题（如：拍板瓷白 × Flexoki 双轨视觉）"
                  className="w-full"
                />
                <textarea
                  rows={2}
                  value={epSummary}
                  onChange={(e) => setEpSummary(e.target.value)}
                  placeholder="背景与核心结论摘要…"
                  className="porcelain-scroll w-full resize-none border border-rail bg-[var(--surface-card)] px-3 py-2 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--rail-color-strong)] focus:outline-none"
                />
                <textarea
                  rows={2}
                  value={epDecisions}
                  onChange={(e) => setEpDecisions(e.target.value)}
                  placeholder="关键拍板（可选，每行一条）"
                  className="porcelain-scroll w-full resize-none border border-rail bg-[var(--surface-card)] px-3 py-2 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--rail-color-strong)] focus:outline-none"
                />
                <GlassInput
                  size="sm"
                  value={epProjectPath}
                  onValueChange={setEpProjectPath}
                  clearLabel="清空项目路径"
                  placeholder="关联项目目录（可选）"
                  className="w-full"
                  inputClassName="font-mono text-[12px]"
                />
                <div className="flex justify-end gap-2 pt-1">
                  <GlassButton
                    size="sm"
                    material="clear"
                    onClick={() => setEpisodeFormOpen(false)}
                  >
                    取消
                  </GlassButton>
                  <GlassActionButton
                    size="sm"
                    material="tinted"
                    className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                    disabled={savingEpisode || !epTitle.trim() || !epSummary.trim()}
                    pendingLabel="保存中"
                    successLabel="已留档"
                    resetAfter={1500}
                    onAction={handleSaveEpisode}
                  >
                    保存情景
                  </GlassActionButton>
                </div>
              </RailPanel>
            )}

            {loadingEpisodes && episodes.length === 0 ? (
              <p className="py-10 text-center text-[12.5px] text-[var(--text-tertiary)]">
                正在读取情景时间线…
              </p>
            ) : episodes.length === 0 ? (
              <div className="py-10 text-center">
                <BookOpen className="mx-auto mb-2 h-5 w-5 text-[var(--text-tertiary)] opacity-60" />
                <p className="text-[13px] text-[var(--text-secondary)]">暂无情景日记</p>
                <p className="mt-1 text-[12px] text-[var(--text-tertiary)]">
                  重要阶段结论与取舍会沉淀在这里，放上白布连线即可帮新会话快速回忆前因后果。
                </p>
              </div>
            ) : (
              <div className="relative space-y-3 pl-4 pb-6 before:absolute before:top-2 before:bottom-6 before:left-[5px] before:w-px before:bg-[var(--rail-color-strong)]">
                {episodes.map((ep) => {
                  const decisionLines = ep.decisions.length
                    ? `\n\n关键拍板：\n${ep.decisions.map((d) => `• ${d}`).join('\n')}`
                    : '';
                  const dragPayload: MemoryCanvasPayload = {
                    kind: 'episode',
                    title: ep.title,
                    content: `${ep.summary}${decisionLines}`,
                    episodeId: ep.id,
                    scopeKey: ep.projectPath || undefined,
                    projectPath: ep.projectPath,
                    decisions: ep.decisions,
                    tags: ep.tags,
                  };
                  return (
                    <RailPanel
                      key={ep.id}
                      rivets
                      padded={false}
                      draggable={Boolean(onPlaceOnCanvas)}
                      onDragStart={(e) => attachDragPayload(e, dragPayload)}
                      className="group relative"
                      bodyClassName="p-3.5"
                    >
                      <span className="absolute top-5 -left-[15px] h-2.5 w-2.5 rounded-full border-2 border-[var(--bg-canvas)] bg-[var(--accent-blue)]" />
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                            {ep.title}
                          </h3>
                          <div className="tabular-nums mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-tertiary)]">
                            <span>{formatShortTime(ep.createdAt)}</span>
                            {ep.projectPath && (
                              <span className="max-w-[180px] truncate font-mono">
                                · {ep.projectPath}
                              </span>
                            )}
                          </div>
                        </div>
                        <GlassButtonGroup size="sm" material="clear" aria-label="情景操作">
                          <GlassButtonGroupItem
                            aria-label="删除情景"
                            title="删除情景"
                            onClick={() => void handleDeleteEpisode(ep)}
                            className="text-[var(--status-danger)]"
                          >
                            <Trash2 />
                          </GlassButtonGroupItem>
                        </GlassButtonGroup>
                      </div>

                      <p className="selectable mt-2 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                        {ep.summary}
                      </p>

                      {ep.decisions.length > 0 && (
                        <ul className="mt-2.5 space-y-1 border border-rail bg-[var(--bg-canvas-subtle)] px-2.5 py-2 text-[12px] text-[var(--text-primary)]">
                          {ep.decisions.slice(0, 4).map((d, idx) => (
                            <li key={idx} className="flex items-start gap-1.5">
                              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-ok)]" />
                              <span className="selectable">{d}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      {ep.rejected.length > 0 && (
                        <p className="mt-1.5 text-[11.5px] text-[var(--text-tertiary)]">
                          已否决：{ep.rejected.slice(0, 2).join('；')}
                        </p>
                      )}

                      <div className="mt-3 flex items-center justify-between gap-2 border-t border-rail pt-2.5">
                        <div className="flex flex-wrap gap-1">
                          {ep.tags
                            .split(/[,，\s]+/)
                            .filter(Boolean)
                            .slice(0, 4)
                            .map((tag) => (
                              <span
                                key={tag}
                                className="border border-rail bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                              >
                                {tag}
                              </span>
                            ))}
                        </div>
                        {onPlaceOnCanvas && (
                          <GlassButton
                            size="sm"
                            material="clear"
                            icon={<ArrowUpRight className="text-[var(--accent-blue)]" />}
                            iconPosition="start"
                            onClick={() => handlePlaceEpisode(ep)}
                          >
                            放到白布上
                          </GlassButton>
                        )}
                      </div>
                    </RailPanel>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Tab 4: L4 五层混合档案联合检索 */}
        {tab === 'search' && (
          <div className="flex min-h-0 flex-1 flex-col px-4 py-3.5">
            <div ref={searchHostRef} className="mb-3 space-y-2.5">
              <GlassInput
                size="md"
                start={<Search />}
                value={query}
                onValueChange={setQuery}
                clearLabel="清空检索词"
                placeholder="检索铁律、胶囊、情景、画布产物与过往对话…"
                className="w-full"
              />
              <GlassSelect
                label="限定档案层级"
                options={SEARCH_TYPE_FILTER_OPTIONS}
                value={searchTypeFilter}
                onValueChange={(next) => {
                  if (
                    next === 'all' ||
                    next === 'echo' ||
                    next === 'capsule' ||
                    next === 'episode' ||
                    next === 'artifact' ||
                    next === 'message'
                  ) {
                    setSearchTypeFilter(next);
                  }
                }}
                tempo="quick"
                className="w-full"
              />
            </div>

            {query.trim() && !searching && filteredHits.length > 0 && (
              <div className="mb-2.5 flex items-center justify-between text-[11px] text-[var(--text-tertiary)]">
                <span className="tabular-nums">找到 {filteredHits.length} 条相关记忆</span>
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles className="h-3 w-3 text-[var(--accent-blue)]" />
                  <GlassBadge className="w-24 bg-[#007AFF]">
                    {searchMode === 'hybrid' ? '向量混合重排' : 'FTS5 检索'}
                  </GlassBadge>
                </span>
              </div>
            )}

            <div className="porcelain-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto pb-6">
              {!query.trim() ? (
                <p className="py-10 text-center text-[12.5px] text-[var(--text-tertiary)]">
                  输入关键词或换种说法，一次性检索全部五层记忆档案。
                </p>
              ) : searching ? (
                <p className="py-8 text-center text-[12.5px] text-[var(--text-tertiary)]">
                  检索中…
                </p>
              ) : filteredHits.length === 0 ? (
                <p className="py-10 text-center text-[12.5px] text-[var(--text-tertiary)]">
                  没有找到与「{query.trim()}」相关的记忆
                </p>
              ) : (
                filteredHits.map((hit) => {
                  const key = `${hit.type}:${hit.id}`;
                  const isExpanded = expandedHitId === key;
                  const displayText = isExpanded ? hit.content : hit.snippet || hit.content;
                  const canPlace =
                    Boolean(onPlaceOnCanvas) &&
                    (hit.type === 'capsule' || hit.type === 'episode');
                  return (
                    <RailPanel
                      key={key}
                      rivets
                      padded={false}
                      className="group"
                      bodyClassName="p-3"
                    >
                      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-[var(--text-tertiary)]">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="border border-rail bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                            {HIT_TYPE_LABELS[hit.type]}
                          </span>
                          {hit.title && (
                            <span className="truncate font-semibold text-[var(--text-primary)]">
                              {hit.title}
                            </span>
                          )}
                          <span className="tabular-nums shrink-0">
                            {formatShortTime(hit.createdAt)}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {canPlace && (
                            <GlassButton
                              size="sm"
                              material="clear"
                              icon={<ArrowUpRight className="text-[var(--accent-blue)]" />}
                              iconPosition="start"
                              onClick={() =>
                                onPlaceOnCanvas?.({
                                  kind: hit.type === 'episode' ? 'episode' : 'capsule',
                                  title: hit.title || HIT_TYPE_LABELS[hit.type],
                                  content: hit.content || hit.snippet,
                                  ...(hit.type === 'capsule'
                                    ? { capsuleId: hit.id }
                                    : { episodeId: hit.id }),
                                  scopeKey: hit.scopeKey,
                                })
                              }
                            >
                              放上白布
                            </GlassButton>
                          )}
                          {hit.type === 'message' && (
                            <GlassButtonGroup size="sm" material="clear" aria-label="历史操作">
                              <GlassButtonGroupItem
                                aria-label="删除该条历史"
                                title="删除该条历史"
                                onClick={() => void handleDeleteHistory(hit.id)}
                                className="text-[var(--status-danger)]"
                              >
                                <Trash2 />
                              </GlassButtonGroupItem>
                            </GlassButtonGroup>
                          )}
                        </div>
                      </div>
                      <p
                        onClick={() => setExpandedHitId(isExpanded ? null : key)}
                        className={`selectable cursor-pointer text-[13px] leading-relaxed text-[var(--text-primary)] ${
                          isExpanded ? 'whitespace-pre-wrap' : 'line-clamp-3'
                        }`}
                      >
                        {displayText}
                      </p>
                      {hit.tags && hit.tags.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {hit.tags.slice(0, 6).map((tag) => (
                            <span
                              key={tag}
                              className="border border-rail bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </RailPanel>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Tab 5: L5 睡眠整理与冷热沉降 */}
        {tab === 'sleep' && (
          <div className="porcelain-scroll flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-4">
            <RailPanel
              rivets
              padded={false}
              header={
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-primary)]">
                    <MoonStar className="h-4 w-4 text-[var(--accent-blue)]" />
                    <span>L5 增量睡眠整理</span>
                  </span>
                  <GlassBadge className="w-20 bg-emerald-600">O(1) 整理</GlassBadge>
                </div>
              }
              bodyClassName="space-y-3.5 p-4"
            >
              <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                自动对 ECHO 铁律与空间胶囊做近似去重、清理孤儿语义向量并重建 FTS5 全文索引，让长期记忆保持清爽零膨胀。
              </p>

              <div className="tabular-nums grid grid-cols-3 gap-2 text-center">
                <div className="border border-rail bg-[var(--bg-canvas-subtle)] px-2.5 py-2.5">
                  <div className="text-[11px] text-[var(--text-tertiary)]">ECHO 铁律</div>
                  <div className="mt-0.5 text-[15px] font-semibold text-[var(--text-primary)]">
                    {echo.items.length}
                  </div>
                </div>
                <div className="border border-rail bg-[var(--bg-canvas-subtle)] px-2.5 py-2.5">
                  <div className="text-[11px] text-[var(--text-tertiary)]">空间胶囊</div>
                  <div className="mt-0.5 text-[15px] font-semibold text-[var(--text-primary)]">
                    {capsules.length}
                  </div>
                </div>
                <div className="border border-rail bg-[var(--bg-canvas-subtle)] px-2.5 py-2.5">
                  <div className="text-[11px] text-[var(--text-tertiary)]">情景日记</div>
                  <div className="mt-0.5 text-[15px] font-semibold text-[var(--text-primary)]">
                    {episodes.length}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-rail pt-3">
                <Switch
                  size="sm"
                  checked={embeddingEnabledLocal}
                  disabled={togglingEmbedding}
                  onChange={(next) => void handleToggleEmbedding(next)}
                  label="启用异步向量语义索引"
                />
                <GlassActionButton
                  size="md"
                  material="tinted"
                  className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                  disabled={consolidating}
                  pendingLabel="正在睡眠整理"
                  successLabel="整理已完成"
                  errorLabel="整理失败，重试"
                  resetAfter={2200}
                  icon={<MoonStar />}
                  onAction={handleConsolidate}
                >
                  立即睡眠整理
                </GlassActionButton>
              </div>
            </RailPanel>

            {lastConsolidation && (
              <RailPanel
                rivets
                padded={false}
                header={
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    本次睡眠整理报告
                  </span>
                }
                bodyClassName="tabular-nums grid grid-cols-2 gap-2 p-3.5 text-[12px]"
              >
                <div className="border border-rail bg-[var(--surface-card)] px-3 py-2">
                  <span className="text-[var(--text-tertiary)]">去重核心记忆</span>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {lastConsolidation.deduplicatedEcho} 条
                  </div>
                </div>
                <div className="border border-rail bg-[var(--surface-card)] px-3 py-2">
                  <span className="text-[var(--text-tertiary)]">去重空间胶囊</span>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {lastConsolidation.deduplicatedCapsules} 个
                  </div>
                </div>
                <div className="border border-rail bg-[var(--surface-card)] px-3 py-2">
                  <span className="text-[var(--text-tertiary)]">回收过期向量</span>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {lastConsolidation.prunedEmbeddings} 项
                  </div>
                </div>
                <div className="border border-rail bg-[var(--surface-card)] px-3 py-2">
                  <span className="text-[var(--text-tertiary)]">有效向量索引</span>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {lastConsolidation.totalEmbeddings} 项
                  </div>
                </div>
              </RailPanel>
            )}
          </div>
        )}
      </RailPanel>
    </aside>
  );

  if (embedded) return content;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        data-leaving={leaving ? 'true' : undefined}
        onClick={onClose}
        className="drawer-backdrop fixed inset-0"
      />
      {content}
    </div>
  );
}
