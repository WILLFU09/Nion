import { scheduleSafeReload } from './draftKeeper';
import type {
  AgentAccentTint,
  AgentAvatarKind,
  AgentCapabilities,
  AgentProfile,
  AgentProgressItem,
  AgentScheduleConfig,
  AppConfig,
  AskBrainInput,
  AskBrainResult,
  Attachment,
  BackupImportResult,
  BlobGcResult,
  BlobMeta,
  BrainId,
  BrainModelInfo,
  BrainStatusInfo,
  BrainTestResult,
  BuildStatusSnapshot,
  CaptureScreenResult,
  ChatMessage,
  CodegBridgeStatus,
  CodegMode,
  CollectionDoc,
  CollectionSummary,
  CreateAgentPayload,
  DiagnosticsData,
  EchoData,
  EchoItem,
  EffortLevel,
  GenerateAgentAvatarResult,
  GrowTargetInput,
  IndexMemoryArtifactInput,
  JobRunRecord,
  JobSchedule,
  JobStatus,
  LocalProviderScanItem,
  MemoryArtifact,
  MemoryCapsule,
  MemoryCapsuleScopeType,
  MemoryConsolidationReport,
  MemoryEpisode,
  MemorySearchHit,
  MemorySearchItemType,
  MemorySearchV2Hit,
  QuarantinedModuleInfo,
  MemorySearchV2Result,
  MessageMetrics,
  ModulePkgImportResult,
  PointTarget,
  ProviderCategory,
  ProviderKind,
  ProviderModelEntry,
  ProviderPresetId,
  ProviderPresetMeta,
  ProviderTestResult,
  PublicProviderProfile,
  RecordMemoryEpisodeInput,
  RevertSessionResult,
  ScheduledJob,
  SessionMemoryContext,
  SessionSummary,
  ShellInfo,
  SmartRoutingConfig,
  SnapshotItem,
  TimelineSegment,
  UnifiedModelItem,
  UnifiedModelsResponse,
  UpdateAgentPayload,
  UpsertMemoryCapsuleInput,
  UpsertProviderInput,
  UsageGroupInfo,
  UsageReport,
  WiredContextPayload,
  WsMessage,
} from './types';

const TOKEN_STORAGE_KEY = 'dabaike:token';
export const SESSION_STORAGE_KEY = 'dabaike:sessionId';
export const ACTIVE_SESSION_LOCAL_KEY = 'dabaike:activeSessionId';
export const DRAFT_STORAGE_KEY = 'dabaike:draft';
export const CHAT_COLLAPSED_STORAGE_KEY = 'dabaike:chatCollapsed';
const DEFAULT_ECHO_SECTIONS = ['核心规矩', '踩坑纠错', '个人偏好', '项目与事实'];

let cachedToken: string | null = null;

function storeSessionToken(tok: string): void {
  cachedToken = tok;
  try { sessionStorage.setItem(TOKEN_STORAGE_KEY, tok); } catch { /* ignore */ }
}

function stripTokenQueryParam(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const queryToken = params.get('token')?.trim() || null;
  if (params.has('token')) {
    params.delete('token');
    const nextSearch = params.toString();
    try {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`
      );
    } catch { /* ignore history restrictions */ }
  }
  return queryToken;
}

export function invalidateAuthToken(): void {
  cachedToken = null;
  try { sessionStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* ignore */ }
}

export function getAuthToken(): string {
  // Always strip ?token= from the address bar even when <meta name="dabaike-token"> is present.
  const queryToken = stripTokenQueryParam();
  const metaToken =
    typeof document !== 'undefined'
      ? document.querySelector<HTMLMetaElement>('meta[name="dabaike-token"], meta[name="baijing-token"]')?.content?.trim() || ''
      : '';

  if (metaToken) {
    if (metaToken !== cachedToken) storeSessionToken(metaToken);
    return metaToken;
  }

  if (queryToken) {
    storeSessionToken(queryToken);
    return queryToken;
  }

  if (cachedToken) return cachedToken;

  if (typeof window !== 'undefined') {
    try {
      const stored = sessionStorage.getItem(TOKEN_STORAGE_KEY);
      if (stored) {
        cachedToken = stored;
        return stored;
      }
    } catch { /* ignore */ }
  }
  return '';
}

export function extractClipboardFiles(clipboardData: DataTransfer | null): File[] {
  const items = clipboardData?.items;
  if (!items) return [];
  const files: File[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].kind === 'file') {
      const f = items[i].getAsFile();
      if (f) files.push(f);
    }
  }
  return files;
}

export class ApiError extends Error {
  status: number;
  detail?: unknown;

  constructor(status: number, message: string, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

export async function apiFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('X-Dabaike-Token', token);
  if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...init, headers, cache: 'no-store' });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }

  if (!res.ok) {
    if (res.status === 401) invalidateAuthToken();
    const rec = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
    const msg = rec && 'error' in rec
      ? String(rec.error)
      : rec && 'message' in rec
        ? String(rec.message)
        : `请求失败 (${res.status})`;
    throw new ApiError(res.status, msg, parsed);
  }
  return parsed as T;
}

export async function fetchImageBlob(src: string): Promise<Blob> {
  const trimmed = src.trim();
  const headers = new Headers();
  const isSameOriginApi =
    trimmed.startsWith('/api/') ||
    (typeof window !== 'undefined' &&
      trimmed.startsWith(`${window.location.origin}/api/`));
  if (isSameOriginApi) {
    const token = getAuthToken();
    if (token) headers.set('X-Dabaike-Token', token);
  }
  const res = await fetch(trimmed, { headers, cache: 'no-store' });
  if (!res.ok) {
    if (isSameOriginApi && res.status === 401) invalidateAuthToken();
    throw new ApiError(res.status, `读取图片失败 (${res.status})`);
  }
  const ct = (res.headers.get('Content-Type') || '').toLowerCase();
  if (ct.includes('application/json') || ct.includes('text/html')) {
    throw new ApiError(res.status, '图片资源返回异常格式，无法保存');
  }
  const blob = await res.blob();
  if (blob.size === 0) throw new Error('图片内容为空');
  return blob;
}

function unwrapList<T>(res: unknown, ...keys: string[]): T[] {
  if (Array.isArray(res)) return res as T[];
  if (res && typeof res === 'object') {
    const rec = res as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(rec[k])) return rec[k] as T[];
    }
  }
  return [];
}

export function parseBrainId(val: unknown): BrainId {
  if (val === 'gemini' || val === 'openai' || val === 'anthropic' || val === 'antigravity') {
    return val;
  }
  return 'antigravity';
}

export function parseEffortLevel(val: unknown): EffortLevel | undefined {
  if (val === 'low' || val === 'medium' || val === 'high' || val === 'xhigh') return val;
  return undefined;
}

export function normalizeTimeline(raw: unknown): TimelineSegment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: TimelineSegment[] = [];
  raw.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const rec = item as Record<string, unknown>;
    if (rec.kind === 'thought') {
      const text = String(rec.text ?? '');
      if (text) {
        out.push({
          kind: 'thought',
          id: typeof rec.id === 'string' ? rec.id : `tl_th_${idx}`,
          text,
          durationMs: typeof rec.durationMs === 'number' ? rec.durationMs : undefined,
        });
      }
    } else if (rec.kind === 'tool') {
      const phase = rec.phase === 'start' ? 'start' : 'end';
      const status: 'running' | 'done' | 'error' =
        rec.status === 'running' || rec.status === 'done' || rec.status === 'error'
          ? rec.status
          : phase === 'start'
            ? 'running'
            : rec.ok === false
              ? 'error'
              : 'done';
      out.push({
        kind: 'tool',
        id: String(rec.id ?? `tl_tool_${idx}`),
        name: String(rec.name ?? '工具'),
        status,
        phase,
        ok: typeof rec.ok === 'boolean' ? rec.ok : status !== 'error',
        summary: typeof rec.summary === 'string' ? rec.summary : undefined,
        targetFile: typeof rec.targetFile === 'string' ? rec.targetFile : undefined,
        addedLines: typeof rec.addedLines === 'number' ? rec.addedLines : undefined,
        removedLines: typeof rec.removedLines === 'number' ? rec.removedLines : undefined,
        input: rec.input,
        durationMs: typeof rec.durationMs === 'number' ? rec.durationMs : undefined,
      });
    } else if (rec.kind === 'text') {
      const text = String(rec.text ?? '');
      if (text) {
        out.push({
          kind: 'text',
          id: typeof rec.id === 'string' ? rec.id : `tl_txt_${idx}`,
          text,
        });
      }
    }
  });
  return out.length > 0 ? out : undefined;
}

export function normalizeMetrics(raw: unknown): MessageMetrics | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const totalMs = Number(rec.totalMs ?? 0);
  const inputTokens = Number(rec.inputTokens ?? 0);
  const outputTokens = Number(rec.outputTokens ?? 0);
  const totalTokens = Number(rec.totalTokens ?? inputTokens + outputTokens);
  if (!Number.isFinite(totalMs) && !Number.isFinite(totalTokens)) return undefined;
  return {
    totalMs: Number.isFinite(totalMs) ? Math.max(0, totalMs) : 0,
    ttftMs: typeof rec.ttftMs === 'number' && Number.isFinite(rec.ttftMs) ? Math.max(0, rec.ttftMs) : undefined,
    thoughtMs: typeof rec.thoughtMs === 'number' && Number.isFinite(rec.thoughtMs) ? Math.max(0, rec.thoughtMs) : undefined,
    inputTokens: Number.isFinite(inputTokens) ? Math.max(0, Math.round(inputTokens)) : 0,
    outputTokens: Number.isFinite(outputTokens) ? Math.max(0, Math.round(outputTokens)) : 0,
    totalTokens: Number.isFinite(totalTokens) ? Math.max(0, Math.round(totalTokens)) : 0,
    cachedTokens: typeof rec.cachedTokens === 'number' ? Math.max(0, Math.round(rec.cachedTokens)) : undefined,
    exactTokens: Boolean(rec.exactTokens),
    model: typeof rec.model === 'string' ? rec.model : undefined,
    brain: rec.brain ? parseBrainId(rec.brain) : undefined,
    ...(typeof rec.providerId === 'string' ? { providerId: rec.providerId } : {}),
    ...(typeof rec.providerName === 'string' ? { providerName: rec.providerName } : {}),
  };
}

/* ==================== Heartbeat ==================== */

export function startHeartbeat(getErrorCount: () => number, intervalMs = 1500): () => void {
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    const token = getAuthToken();
    fetch('/api/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Dabaike-Token': token } : {}) },
      body: JSON.stringify({ moduleErrors: Math.max(0, getErrorCount()), ts: Date.now() }),
      cache: 'no-store',
    }).catch(() => { /* 内核重启或短暂断开时静默等待下一次心跳 */ });
  };
  tick();
  const id = window.setInterval(tick, intervalMs);
  return () => {
    stopped = true;
    window.clearInterval(id);
  };
}

/* ==================== WebSocket & Hot Swap ==================== */

export type WsStatus = 'connecting' | 'open' | 'reconnecting';
type WsListener = (event: WsMessage) => void;
type StatusListener = (status: WsStatus) => void;
type ConfigListener = (config: AppConfig) => void;

class DabaikeSocket {
  private ws: WebSocket | null = null;
  private listeners = new Set<WsListener>();
  private statusListeners = new Set<StatusListener>();
  private configListeners = new Set<ConfigListener>();
  private reconnectTimer: number | null = null;
  private attempt = 0;
  private status: WsStatus = 'connecting';
  private started = false;
  private swapScheduled = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    this.connect();
  }

  subscribe(fn: WsListener): () => void {
    this.listeners.add(fn);
    this.start();
    return () => { this.listeners.delete(fn); };
  }

  subscribeSession(sessionId: string, fn: WsListener): () => void {
    const target = sessionId.trim();
    if (!target) return () => {};
    const wrapped: WsListener = (ev) => {
      if (ev.sessionId === target) fn(ev);
    };
    return this.subscribe(wrapped);
  }

  subscribeStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    fn(this.status);
    this.start();
    return () => { this.statusListeners.delete(fn); };
  }

  subscribeConfig(fn: ConfigListener): () => void {
    this.configListeners.add(fn);
    this.start();
    return () => { this.configListeners.delete(fn); };
  }

  private setStatus(next: WsStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const fn of this.statusListeners) {
      try { fn(next); } catch { /* isolate listener failure */ }
    }
  }

  private connect(): void {
    if (typeof window === 'undefined') return;
    const token = getAuthToken();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.attempt = 0;
        this.setStatus('open');
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let data: WsMessage;
        try { data = JSON.parse(String(ev.data)) as WsMessage; } catch { return; }
        if (data.type === 'ui:swap') this.handleUiSwap();
        if (data.type === 'brains:reloaded') this.handleBrainsReloaded();
        for (const fn of this.listeners) {
          try { fn(data); } catch { /* isolate listener failure */ }
        }
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.scheduleReconnect();
      };

      ws.onerror = () => {
        if (this.ws === ws) ws.close();
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    this.setStatus('reconnecting');
    const delay = Math.min(8000, 500 * Math.pow(2, this.attempt)) + Math.round(Math.random() * 250);
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private handleUiSwap(): void {
    if (this.swapScheduled) return;
    this.swapScheduled = true;
    scheduleSafeReload(() => {
      document.documentElement.classList.add('ui-swapping');
      window.setTimeout(() => window.location.reload(), 110);
    });
  }

  private handleBrainsReloaded(): void {
    getConfig()
      .then((cfg) => {
        for (const fn of this.configListeners) {
          try { fn(cfg); } catch { /* isolate listener failure */ }
        }
      })
      .catch(() => { /* ignore transient refresh failure */ });
  }
}

export const socket = new DabaikeSocket();

/** 按 sessionId 独立订阅单个画布会话节点的流式事件（绝不跨会话串消息） */
export function subscribeSessionEvents(sessionId: string, fn: (event: WsMessage) => void): () => void {
  return socket.subscribeSession(sessionId, fn);
}

/* ==================== Sessions & Chat ==================== */

export async function listSessions(): Promise<SessionSummary[]> {
  const list = unwrapList<Record<string, unknown>>(await apiFetch('/api/sessions'), 'sessions');
  return list.map((s) => ({
    id: String(s.id ?? ''),
    title: typeof s.title === 'string' ? s.title : undefined,
    createdAt: String(s.createdAt ?? s.created_at ?? new Date().toISOString()),
    updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : typeof s.updated_at === 'string' ? s.updated_at : undefined,
    messageCount: typeof s.messageCount === 'number' ? s.messageCount : typeof s.message_count === 'number' ? s.message_count : undefined,
    preview: typeof s.preview === 'string' ? s.preview : undefined,
  }));
}

export async function createSession(title?: string): Promise<SessionSummary> {
  const res = await apiFetch<SessionSummary | { session: SessionSummary }>('/api/sessions', {
    method: 'POST',
    body: JSON.stringify(title ? { title } : {}),
  });
  if ('session' in res && res.session) return res.session;
  return {
    id: (res as SessionSummary).id,
    title: (res as SessionSummary).title,
    createdAt: (res as SessionSummary).createdAt ?? new Date().toISOString(),
  };
}

export async function renameSession(sessionId: string, title: string): Promise<SessionSummary> {
  const res = await apiFetch<{ session?: SessionSummary } & Partial<SessionSummary>>(
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'PATCH', body: JSON.stringify({ title }) }
  );
  if (res.session) return res.session;
  return {
    id: res.id || sessionId,
    title: res.title || title,
    createdAt: res.createdAt || new Date().toISOString(),
    updatedAt: res.updatedAt,
  };
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  const res = await apiFetch<{ deleted?: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
  return res?.deleted !== false;
}

export async function revertSession(
  sessionId: string,
  messageId: string,
  restoreCode = true
): Promise<RevertSessionResult> {
  const res = await apiFetch<{
    ok?: boolean;
    restoredDraft?: {
      text?: string;
      attachments?: Array<Record<string, unknown>>;
      pointTarget?: Partial<PointTarget> | null;
    };
    rolledBackSnapshotId?: string | null;
  }>(`/api/sessions/${encodeURIComponent(sessionId)}/revert`, {
    method: 'POST',
    body: JSON.stringify({ messageId, restoreCode }),
  });

  const rawAtts = Array.isArray(res?.restoredDraft?.attachments)
    ? res.restoredDraft!.attachments!
    : [];
  const attachments: Attachment[] = rawAtts.map((a, idx) => ({
    id: String(a.id ?? `att_rev_${idx}_${Date.now().toString(36)}`),
    kind: a.kind === 'image' ? 'image' : 'file',
    name: String(a.name ?? (a.kind === 'image' ? '图片' : '附件')),
    path: typeof a.path === 'string' ? a.path : undefined,
    mimeType: typeof a.mimeType === 'string' ? a.mimeType : undefined,
    hash: typeof a.hash === 'string' ? a.hash : undefined,
    url: typeof a.url === 'string' ? a.url : typeof a.hash === 'string' ? `/api/blobs/${a.hash}` : undefined,
    dataUrl: typeof a.dataUrl === 'string' ? a.dataUrl : undefined,
    textContent: typeof a.textContent === 'string' ? a.textContent : undefined,
  }));

  const rawPt = res?.restoredDraft?.pointTarget;
  const pointTarget: PointTarget | null =
    rawPt && typeof rawPt.moduleId === 'string' && typeof rawPt.title === 'string' && typeof rawPt.filePath === 'string'
      ? {
          moduleId: rawPt.moduleId,
          title: rawPt.title,
          filePath: rawPt.filePath,
          ...(Array.isArray(rawPt.kvKeys) ? { kvKeys: rawPt.kvKeys.map(String) } : {}),
          ...(Array.isArray(rawPt.collections) ? { collections: rawPt.collections.map(String) } : {}),
        }
      : null;

  return {
    ok: res?.ok !== false,
    restoredDraft: {
      text: String(res?.restoredDraft?.text ?? ''),
      attachments,
      pointTarget,
    },
    rolledBackSnapshotId: res?.rolledBackSnapshotId ?? null,
  };
}

export async function getSessionMessages(sessionId: string): Promise<ChatMessage[]> {
  const list = unwrapList<Record<string, unknown>>(
    await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages`),
    'messages'
  );
  return list.map((raw, idx) => {
    const rawMeta = raw.meta && typeof raw.meta === 'object' ? (raw.meta as Record<string, unknown>) : null;
    const rawPt = rawMeta?.pointTarget && typeof rawMeta.pointTarget === 'object'
      ? (rawMeta.pointTarget as Partial<PointTarget>)
      : null;
    const pointTarget: PointTarget | undefined =
      rawPt && typeof rawPt.moduleId === 'string' && typeof rawPt.title === 'string' && typeof rawPt.filePath === 'string'
        ? {
            moduleId: rawPt.moduleId,
            title: rawPt.title,
            filePath: rawPt.filePath,
            ...(Array.isArray(rawPt.kvKeys) ? { kvKeys: rawPt.kvKeys.map(String) } : {}),
          }
        : undefined;
    const rawAtts = Array.isArray(rawMeta?.attachments)
      ? (rawMeta.attachments as Array<Record<string, unknown>>)
      : [];
    const attachments: Attachment[] | undefined =
      rawAtts.length > 0
        ? rawAtts.map((a, aIdx) => ({
            id: String(a.id ?? `att-${idx}-${aIdx}`),
            kind: a.kind === 'image' ? 'image' : 'file',
            name: String(a.name ?? (a.kind === 'image' ? '图片' : '附件')),
            mimeType: typeof a.mimeType === 'string' ? a.mimeType : undefined,
            hash: typeof a.hash === 'string' ? a.hash : undefined,
            url: typeof a.url === 'string' ? a.url : typeof a.hash === 'string' ? `/api/blobs/${a.hash}` : undefined,
            dataUrl: typeof a.dataUrl === 'string' ? a.dataUrl : undefined,
          }))
        : undefined;
    const rawReports = Array.isArray(rawMeta?.agentReports)
      ? (rawMeta.agentReports as Array<Record<string, unknown>>)
      : [];
    const agentReports: AgentProgressItem[] | undefined =
      rawReports.length > 0
        ? rawReports.map((r, rIdx) => ({
            agentId: String(r.agentId ?? r.id ?? `agent-${rIdx}`),
            name: String(r.name ?? '专家'),
            role: typeof r.role === 'string' ? r.role : undefined,
            brain: parseBrainId(r.brain),
            model: String(r.model ?? ''),
            status: r.status === 'error' ? 'error' : r.status === 'running' ? 'running' : 'done',
            output: typeof r.output === 'string' ? r.output : undefined,
            error: typeof r.error === 'string' ? r.error : undefined,
            elapsedMs: typeof r.elapsedMs === 'number' ? r.elapsedMs : undefined,
          }))
        : undefined;
    const snapshotId =
      typeof rawMeta?.snapshotId === 'string' && rawMeta.snapshotId.trim()
        ? rawMeta.snapshotId.trim()
        : undefined;
    const timeline = normalizeTimeline(rawMeta?.timeline);
    const metrics = normalizeMetrics(rawMeta?.metrics);
    return {
      id: String(raw.id ?? `msg-${idx}`),
      role: raw.role === 'user' ? 'user' : 'assistant',
      content: String(raw.content ?? raw.text ?? ''),
      createdAt: String(raw.createdAt ?? raw.created_at ?? new Date().toISOString()),
      ...(snapshotId ? { snapshotId } : {}),
      ...(pointTarget ? { pointTarget } : {}),
      ...(attachments ? { attachments } : {}),
      ...(agentReports ? { agentReports } : {}),
      ...(timeline ? { timeline } : {}),
      ...(metrics ? { metrics } : {}),
    };
  });
}

export interface SendChatPayload {
  sessionId: string;
  text: string;
  agentId?: string;
  providerId?: string;
  model?: string;
  effort?: EffortLevel;
  attachments?: Array<{
    id?: string;
    kind: 'file' | 'image';
    name: string;
    path?: string;
    dataUrl?: string;
    url?: string;
    hash?: string;
    mimeType?: string;
    textContent?: string;
  }>;
  pointTarget?: PointTarget;
  growTarget?: GrowTargetInput;
  wiredContext?: WiredContextPayload;
}

export function serializeAttachments(attachments?: Attachment[]): SendChatPayload['attachments'] {
  if (!attachments?.length) return undefined;
  return attachments.map(({ id, kind, name, path, dataUrl, url, hash, mimeType, textContent }) => ({
    id,
    kind,
    name,
    path,
    // 已通过 uploadBlob 落盘为 hash/url 时省略大体积 base64 dataUrl，加速传输与持久化
    dataUrl: hash && url ? undefined : dataUrl,
    url,
    hash,
    mimeType,
    textContent,
  }));
}

export const sendChat = (payload: SendChatPayload): Promise<unknown> =>
  apiFetch('/api/chat', { method: 'POST', body: JSON.stringify(payload) });

export const steerChat = (payload: SendChatPayload): Promise<unknown> =>
  apiFetch('/api/chat/steer', { method: 'POST', body: JSON.stringify(payload) });

export const cancelChat = (sessionId?: string): Promise<unknown> =>
  apiFetch('/api/chat/cancel', {
    method: 'POST',
    body: JSON.stringify(sessionId ? { sessionId } : {}),
  });

export const stopChat = cancelChat;

/* ==================== Config & Brain ==================== */

type RawConfigResponse = {
  ok?: boolean;
  config?: Record<string, unknown>;
  brains?: Partial<Record<BrainId, Partial<BrainStatusInfo>>>;
};

function normalizeBrainStatus(brain: BrainId, raw?: Partial<BrainStatusInfo>): BrainStatusInfo {
  const models: BrainModelInfo[] = Array.isArray(raw?.models)
    ? raw.models.map((m) => ({
        id: String(m.id),
        label: String(m.label || m.id),
        brain: m.brain || brain,
        ...(typeof m.familyId === 'string' ? { familyId: m.familyId } : {}),
        ...(typeof m.baseLabel === 'string' ? { baseLabel: m.baseLabel } : {}),
        ...(parseEffortLevel(m.effort) ? { effort: parseEffortLevel(m.effort) } : {}),
        ...(typeof m.providerLabel === 'string' ? { providerLabel: m.providerLabel } : {}),
      }))
    : [];
  return { ok: Boolean(raw?.ok), reason: raw?.reason, detail: raw?.detail, models };
}

function parseCodegMode(val: unknown): CodegMode | undefined {
  if (val === 'auto' || val === 'managed' || val === 'attach' || val === 'off') return val;
  return undefined;
}

function parseAppConfig(res: RawConfigResponse): AppConfig {
  const cfg = (res.config ?? res) as Record<string, unknown>;
  const optStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const rawProviders = Array.isArray(cfg.providers)
    ? cfg.providers
    : Array.isArray((res as Record<string, unknown>).providers)
      ? ((res as Record<string, unknown>).providers as unknown[])
      : undefined;
  const providers = rawProviders
    ? rawProviders.map(normalizePublicProvider).filter((p): p is PublicProviderProfile => p !== null)
    : undefined;
  const rawRouting = cfg.smartRouting && typeof cfg.smartRouting === 'object' && !Array.isArray(cfg.smartRouting)
    ? (cfg.smartRouting as Record<string, unknown>)
    : null;
  const smartRouting: SmartRoutingConfig = {
    agyImageEnabled: typeof rawRouting?.agyImageEnabled === 'boolean' ? rawRouting.agyImageEnabled : true,
    ...(optStr(rawRouting?.chatFallbackProviderId) ? { chatFallbackProviderId: optStr(rawRouting?.chatFallbackProviderId) } : {}),
    ...(optStr(rawRouting?.imageProviderId) ? { imageProviderId: optStr(rawRouting?.imageProviderId) } : {}),
    ...(optStr(rawRouting?.imageModel) ? { imageModel: optStr(rawRouting?.imageModel) } : {}),
    ...(optStr(rawRouting?.imageFallbackProviderId) ? { imageFallbackProviderId: optStr(rawRouting?.imageFallbackProviderId) } : {}),
    ...(optStr(rawRouting?.codeProviderId) ? { codeProviderId: optStr(rawRouting?.codeProviderId) } : {}),
    ...(optStr(rawRouting?.codeModel) ? { codeModel: optStr(rawRouting?.codeModel) } : {}),
  };
  return {
    brain: parseBrainId(cfg.brain),
    model: String(cfg.model ?? ''),
    effort: parseEffortLevel(cfg.effort) ?? 'high',
    activeProviderId: optStr(cfg.activeProviderId) ?? optStr((res as Record<string, unknown>).activeProviderId),
    ...(providers ? { providers } : {}),
    smartRouting,
    favoriteModels: Array.isArray(cfg.favoriteModels)
      ? cfg.favoriteModels.map(String).filter(Boolean)
      : undefined,
    hasGeminiApiKey: Boolean(cfg.hasGeminiApiKey),
    geminiApiKeyMasked: optStr(cfg.geminiApiKeyMasked),
    hasOpenaiApiKey: Boolean(cfg.hasOpenaiApiKey),
    openaiApiKeyMasked: optStr(cfg.openaiApiKeyMasked),
    openaiBaseUrl: optStr(cfg.openaiBaseUrl),
    openaiModel: optStr(cfg.openaiModel),
    hasAnthropicApiKey: Boolean(cfg.hasAnthropicApiKey),
    anthropicApiKeyMasked: optStr(cfg.anthropicApiKeyMasked),
    anthropicBaseUrl: optStr(cfg.anthropicBaseUrl),
    anthropicModel: optStr(cfg.anthropicModel),
    agyPath: optStr(cfg.agyPath),
    hotkey: optStr(cfg.hotkey),
    codegMode: parseCodegMode(cfg.codegMode),
    codegAttachUrl: optStr(cfg.codegAttachUrl),
    hasCodegAttachToken: typeof cfg.hasCodegAttachToken === 'boolean' ? cfg.hasCodegAttachToken : undefined,
    codegAttachTokenMasked: optStr(cfg.codegAttachTokenMasked),
    codegDataDir: optStr(cfg.codegDataDir),
    memoryEmbeddingEnabled:
      typeof cfg.memoryEmbeddingEnabled === 'boolean' ? cfg.memoryEmbeddingEnabled : undefined,
    memoryEmbeddingModel: optStr(cfg.memoryEmbeddingModel),
    workspaceDir: optStr(cfg.workspaceDir),
    growDir: optStr(cfg.growDir),
    brains: {
      antigravity: normalizeBrainStatus('antigravity', res.brains?.antigravity),
      gemini: normalizeBrainStatus('gemini', res.brains?.gemini),
      openai: normalizeBrainStatus('openai', res.brains?.openai),
      anthropic: normalizeBrainStatus('anthropic', res.brains?.anthropic),
    },
  };
}

export async function getConfig(): Promise<AppConfig> {
  return parseAppConfig(await apiFetch<RawConfigResponse>('/api/config'));
}

export async function patchConfig(
  patch: Partial<{
    brain: BrainId;
    model: string;
    effort: EffortLevel;
    activeProviderId: string;
    smartRouting: Partial<SmartRoutingConfig>;
    favoriteModels: string[];
    geminiApiKey: string;
    openaiApiKey: string;
    openaiBaseUrl: string;
    openaiModel: string;
    anthropicApiKey: string;
    anthropicBaseUrl: string;
    anthropicModel: string;
    agyPath: string;
    hotkey: string;
    codegMode: CodegMode;
    codegAttachUrl: string;
    codegAttachToken: string;
    codegDataDir: string;
    memoryEmbeddingEnabled: boolean;
    memoryEmbeddingModel: string;
  }>
): Promise<AppConfig> {
  const res = await apiFetch<RawConfigResponse>('/api/config', { method: 'PATCH', body: JSON.stringify(patch) });
  return res?.config && res?.brains ? parseAppConfig(res) : getConfig();
}

export async function testBrainConnection(brain: BrainId, model?: string): Promise<BrainTestResult> {
  const res = await apiFetch<Partial<BrainTestResult>>('/api/brains/test', {
    method: 'POST',
    body: JSON.stringify({ brain, ...(model ? { model } : {}) }),
  });
  return {
    ok: Boolean(res?.ok),
    latencyMs: typeof res?.latencyMs === 'number' ? Math.max(0, Math.round(res.latencyMs)) : 0,
    model: typeof res?.model === 'string' ? res.model : model,
    error: typeof res?.error === 'string' ? res.error : undefined,
  };
}

/* ==================== Multi-Provider Pool & Unified Models ==================== */

const VALID_PROVIDER_KINDS = new Set<ProviderKind>([
  'acp_antigravity',
  'acp_claude_code',
  'acp_codex',
  'acp_gemini_cli',
  'acp_opencode',
  'acp_custom',
  'openai_compat',
  'anthropic_api',
  'gemini_api',
]);

const VALID_PROVIDER_CATEGORIES = new Set<ProviderCategory>(['acp_local', 'api_cloud', 'local_llm']);

const VALID_PROVIDER_PRESETS = new Set<ProviderPresetId>([
  'antigravity',
  'claude_code',
  'codex',
  'gemini_cli',
  'opencode',
  'acp_custom',
  'openai',
  'deepseek',
  'openrouter',
  'custom_openai',
  'anthropic',
  'gemini',
  'ollama',
  'lmstudio',
]);

function parseProviderKind(val: unknown): ProviderKind {
  if (typeof val === 'string' && VALID_PROVIDER_KINDS.has(val as ProviderKind)) {
    return val as ProviderKind;
  }
  return 'openai_compat';
}

function parseProviderCategory(val: unknown, kind: ProviderKind, baseUrl?: string): ProviderCategory {
  if (typeof val === 'string' && VALID_PROVIDER_CATEGORIES.has(val as ProviderCategory)) {
    return val as ProviderCategory;
  }
  if (kind.startsWith('acp_')) return 'acp_local';
  const lowUrl = (baseUrl ?? '').toLowerCase();
  if (lowUrl.includes('127.0.0.1') || lowUrl.includes('localhost')) return 'local_llm';
  return 'api_cloud';
}

function parseProviderPresetId(val: unknown): ProviderPresetId | undefined {
  if (typeof val === 'string' && VALID_PROVIDER_PRESETS.has(val as ProviderPresetId)) {
    return val as ProviderPresetId;
  }
  return undefined;
}

function normalizeProviderModelEntry(raw: unknown): ProviderModelEntry | null {
  if (typeof raw === 'string') {
    const id = raw.trim();
    return id ? { id, label: id } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (!id) return null;
  const effort = parseEffortLevel(r.effort);
  const defaultEffort = parseEffortLevel(r.defaultEffort);
  const tags = Array.isArray(r.tags)
    ? r.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
    : undefined;
  const modality = r.modality === 'image' || r.modality === 'chat' ? r.modality : undefined;
  return {
    id,
    label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : id,
    ...(modality ? { modality } : {}),
    ...(typeof r.familyId === 'string' && r.familyId.trim() ? { familyId: r.familyId.trim() } : {}),
    ...(typeof r.baseLabel === 'string' && r.baseLabel.trim() ? { baseLabel: r.baseLabel.trim() } : {}),
    ...(effort ? { effort } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(typeof r.enabled === 'boolean' ? { enabled: r.enabled } : {}),
    ...(typeof r.starred === 'boolean' ? { starred: r.starred } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(typeof r.contextWindow === 'number' && Number.isFinite(r.contextWindow)
      ? { contextWindow: r.contextWindow }
      : {}),
  };
}

function normalizePublicProvider(raw: unknown): PublicProviderProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (!id) return null;
  const kind = parseProviderKind(r.kind);
  const baseUrl = typeof r.baseUrl === 'string' ? r.baseUrl : '';
  const category = parseProviderCategory(r.category, kind, baseUrl);
  const models = Array.isArray(r.models)
    ? r.models.map(normalizeProviderModelEntry).filter((m): m is ProviderModelEntry => m !== null)
    : [];
  const acpArgs = Array.isArray(r.acpArgs) ? r.acpArgs.map(String).filter(Boolean) : [];
  return {
    id,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : id,
    kind,
    category,
    ...(parseProviderPresetId(r.preset) ? { preset: parseProviderPresetId(r.preset) } : {}),
    enabled: r.enabled !== false,
    builtin: Boolean(r.builtin),
    baseUrl,
    hasApiKey: Boolean(r.hasApiKey),
    apiKeyMasked: typeof r.apiKeyMasked === 'string' ? r.apiKeyMasked : '',
    binaryPath: typeof r.binaryPath === 'string' ? r.binaryPath : '',
    acpArgs,
    defaultModel: typeof r.defaultModel === 'string' ? r.defaultModel : models[0]?.id ?? '',
    models,
    notes: typeof r.notes === 'string' ? r.notes : '',
    available: Boolean(r.available),
    ...(r.connectionState === 'unchecked' ||
    r.connectionState === 'reachable' ||
    r.connectionState === 'unreachable'
      ? { connectionState: r.connectionState }
      : {}),
    statusDetail: typeof r.statusDetail === 'string' ? r.statusDetail : '',
    ...(typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs) && r.latencyMs > 0
      ? { latencyMs: Math.round(r.latencyMs) }
      : {}),
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
  };
}

function normalizeProviderPreset(raw: unknown): ProviderPresetMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = parseProviderPresetId(r.id);
  if (!id) return null;
  const kind = parseProviderKind(r.kind);
  const defaultBaseUrl =
    typeof r.defaultBaseUrl === 'string'
      ? r.defaultBaseUrl
      : typeof r.baseUrl === 'string'
        ? r.baseUrl
        : '';
  const category = parseProviderCategory(r.category, kind, defaultBaseUrl);
  const rawSuggested = Array.isArray(r.suggestedModels)
    ? r.suggestedModels
    : Array.isArray(r.sampleModels)
      ? r.sampleModels
      : Array.isArray(r.models)
        ? r.models
        : [];
  const suggestedModels = rawSuggested
    .map(normalizeProviderModelEntry)
    .filter((m): m is ProviderModelEntry => m !== null);
  const defaultAcpArgs = Array.isArray(r.defaultAcpArgs)
    ? r.defaultAcpArgs.map(String)
    : Array.isArray(r.defaultArgs)
      ? r.defaultArgs.map(String)
      : Array.isArray(r.acpArgs)
        ? r.acpArgs.map(String)
        : undefined;
  return {
    id,
    name:
      typeof r.name === 'string' && r.name.trim()
        ? r.name.trim()
        : typeof r.label === 'string' && r.label.trim()
          ? r.label.trim()
          : id,
    kind,
    category,
    description: typeof r.description === 'string' ? r.description : '',
    requiresKey: typeof r.requiresKey === 'boolean' ? r.requiresKey : category === 'api_cloud',
    defaultBaseUrl,
    defaultModel: typeof r.defaultModel === 'string' ? r.defaultModel : '',
    ...(typeof r.defaultBinary === 'string'
      ? { defaultBinary: r.defaultBinary }
      : typeof r.binaryPath === 'string'
        ? { defaultBinary: r.binaryPath }
        : {}),
    ...(defaultAcpArgs ? { defaultAcpArgs } : {}),
    suggestedModels,
    ...(typeof r.placeholderBaseUrl === 'string' ? { placeholderBaseUrl: r.placeholderBaseUrl } : {}),
    ...(typeof r.placeholderKey === 'string' ? { placeholderKey: r.placeholderKey } : {}),
    ...(typeof r.placeholderModel === 'string' ? { placeholderModel: r.placeholderModel } : {}),
  };
}

function normalizeUnifiedModelItem(raw: unknown): UnifiedModelItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const providerId = typeof r.providerId === 'string' ? r.providerId.trim() : '';
  const modelId = typeof r.modelId === 'string' ? r.modelId.trim() : '';
  if (!providerId || !modelId) return null;
  const providerKind = parseProviderKind(r.providerKind);
  const category = parseProviderCategory(r.category, providerKind);
  const effort = parseEffortLevel(r.effort);
  const defaultEffort = parseEffortLevel(r.defaultEffort);
  const tags = Array.isArray(r.tags)
    ? r.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
    : undefined;
  return {
    key: typeof r.key === 'string' && r.key.trim() ? r.key.trim() : `${providerId}::${modelId}`,
    providerId,
    providerName: typeof r.providerName === 'string' && r.providerName.trim() ? r.providerName.trim() : providerId,
    providerKind,
    category,
    brain: parseBrainId(r.brain),
    modelId,
    label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : modelId,
    ...(typeof r.familyId === 'string' && r.familyId.trim() ? { familyId: r.familyId.trim() } : {}),
    ...(typeof r.baseLabel === 'string' && r.baseLabel.trim() ? { baseLabel: r.baseLabel.trim() } : {}),
    ...(effort ? { effort } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(typeof r.enabled === 'boolean' ? { enabled: r.enabled } : {}),
    ...(typeof r.starred === 'boolean' ? { starred: r.starred } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(typeof r.contextWindow === 'number' && Number.isFinite(r.contextWindow)
      ? { contextWindow: r.contextWindow }
      : {}),
    available: Boolean(r.available),
    requiresKey: Boolean(r.requiresKey),
    ...(typeof r.isDefault === 'boolean' ? { isDefault: r.isDefault } : {}),
  };
}

export async function listProviders(refresh = false): Promise<{
  activeProviderId: string;
  providers: PublicProviderProfile[];
  presets: ProviderPresetMeta[];
}> {
  const res = await apiFetch<{
    activeProviderId?: string;
    providers?: unknown[];
    presets?: unknown[];
  }>(refresh ? '/api/providers?refresh=1' : '/api/providers');
  const providers = Array.isArray(res?.providers)
    ? res.providers.map(normalizePublicProvider).filter((p): p is PublicProviderProfile => p !== null)
    : [];
  const presets = Array.isArray(res?.presets)
    ? res.presets.map(normalizeProviderPreset).filter((p): p is ProviderPresetMeta => p !== null)
    : [];
  return {
    activeProviderId: typeof res?.activeProviderId === 'string' ? res.activeProviderId : '',
    providers,
    presets,
  };
}

export async function upsertProvider(input: UpsertProviderInput): Promise<{
  ok: boolean;
  activeProviderId?: string;
  provider: PublicProviderProfile;
  providers: PublicProviderProfile[];
}> {
  const res = await apiFetch<{
    ok?: boolean;
    activeProviderId?: string;
    provider?: unknown;
    providers?: unknown[];
  }>('/api/providers', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  const providers = Array.isArray(res?.providers)
    ? res.providers.map(normalizePublicProvider).filter((p): p is PublicProviderProfile => p !== null)
    : [];
  const provider = normalizePublicProvider(res?.provider) ?? providers[0];
  if (!provider) {
    throw new ApiError(500, '服务端未返回有效的供应商配置');
  }
  return {
    ok: res?.ok !== false,
    ...(typeof res?.activeProviderId === 'string' ? { activeProviderId: res.activeProviderId } : {}),
    provider,
    providers,
  };
}

export async function patchProviderModel(
  providerId: string,
  input: {
    action?: 'upsert' | 'patch' | 'remove';
    modelId?: string;
    model?: Partial<ProviderModelEntry>;
  }
): Promise<{
  ok: boolean;
  activeProviderId?: string;
  provider?: PublicProviderProfile;
  providers: PublicProviderProfile[];
}> {
  const res = await apiFetch<{
    ok?: boolean;
    activeProviderId?: string;
    provider?: unknown;
    providers?: unknown[];
  }>(`/api/providers/${encodeURIComponent(providerId)}/models`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  const providers = Array.isArray(res?.providers)
    ? res.providers.map(normalizePublicProvider).filter((p): p is PublicProviderProfile => p !== null)
    : [];
  const provider = normalizePublicProvider(res?.provider) ?? providers.find((p) => p.id === providerId);
  return {
    ok: res?.ok !== false,
    ...(typeof res?.activeProviderId === 'string' ? { activeProviderId: res.activeProviderId } : {}),
    ...(provider ? { provider } : {}),
    providers,
  };
}

export async function deleteProvider(id: string): Promise<{
  ok: boolean;
  activeProviderId?: string;
  providers: PublicProviderProfile[];
}> {
  const res = await apiFetch<{
    ok?: boolean;
    activeProviderId?: string;
    providers?: unknown[];
  }>(`/api/providers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  const providers = Array.isArray(res?.providers)
    ? res.providers.map(normalizePublicProvider).filter((p): p is PublicProviderProfile => p !== null)
    : [];
  return {
    ok: res?.ok !== false,
    ...(typeof res?.activeProviderId === 'string' ? { activeProviderId: res.activeProviderId } : {}),
    providers,
  };
}

export async function scanLocalProviders(): Promise<{
  items: LocalProviderScanItem[];
  providersDir: string;
}> {
  const res = await apiFetch<{
    items?: unknown[];
    providersDir?: string;
  }>('/api/providers/scan-local');
  const items: LocalProviderScanItem[] = Array.isArray(res?.items)
    ? res.items
        .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object'))
        .map((r): LocalProviderScanItem => ({
          id: String(r.id ?? ''),
          kind:
            r.kind === 'cli' || r.kind === 'local_service' || r.kind === 'env_key' || r.kind === 'driver_file'
              ? r.kind
              : 'cli',
          label: String(r.label ?? ''),
          detail: String(r.detail ?? ''),
          detected: Boolean(r.detected),
          alreadyConnected: Boolean(r.alreadyConnected),
          ...(typeof r.providerId === 'string' ? { providerId: r.providerId } : {}),
          ...(typeof r.envVar === 'string' ? { envVar: r.envVar } : {}),
          ...(typeof r.filePath === 'string' ? { filePath: r.filePath } : {}),
        }))
        .filter((it) => it.id.length > 0)
    : [];
  return {
    items,
    providersDir: typeof res?.providersDir === 'string' ? res.providersDir : 'grow/providers',
  };
}

export async function importLocalProviders(itemIds: string[]): Promise<{
  ok: boolean;
  importedCount: number;
  providers: PublicProviderProfile[];
  config?: AppConfig;
}> {
  const res = await apiFetch<{
    ok?: boolean;
    importedCount?: number;
    providers?: unknown[];
    config?: Record<string, unknown>;
  }>('/api/providers/import-local', {
    method: 'POST',
    body: JSON.stringify({ itemIds }),
  });
  const providers = Array.isArray(res?.providers)
    ? res.providers.map(normalizePublicProvider).filter((p): p is PublicProviderProfile => p !== null)
    : [];
  return {
    ok: res?.ok !== false,
    importedCount: typeof res?.importedCount === 'number' ? res.importedCount : 0,
    providers,
    ...(res?.config ? { config: parseAppConfig({ config: res.config }) } : {}),
  };
}

export async function exportProvidersJson(): Promise<void> {
  const token = getAuthToken();
  const headers = new Headers();
  if (token) headers.set('X-Dabaike-Token', token);
  const res = await fetch('/api/providers/export', { headers, cache: 'no-store' });
  if (!res.ok) throw new ApiError(res.status, `导出供应商配置失败 (${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'nion-providers.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function importProvidersFile(rawJsonText: string): Promise<{
  ok: boolean;
  importedCount: number;
  providers: PublicProviderProfile[];
  config?: AppConfig;
}> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    throw new Error('JSON 文件格式错误，无法解析');
  }
  const res = await apiFetch<{
    ok?: boolean;
    importedCount?: number;
    providers?: unknown[];
    config?: Record<string, unknown>;
  }>('/api/providers/import-file', {
    method: 'POST',
    body: JSON.stringify(parsed),
  });
  const providers = Array.isArray(res?.providers)
    ? res.providers.map(normalizePublicProvider).filter((p): p is PublicProviderProfile => p !== null)
    : [];
  return {
    ok: res?.ok !== false,
    importedCount: typeof res?.importedCount === 'number' ? res.importedCount : 0,
    providers,
    ...(res?.config ? { config: parseAppConfig({ config: res.config }) } : {}),
  };
}

export async function testProvider(id: string): Promise<ProviderTestResult> {
  const res = await apiFetch<{
    ok?: boolean;
    latencyMs?: number;
    detail?: string;
    error?: string;
    models?: unknown[];
    provider?: unknown;
  }>(`/api/providers/${encodeURIComponent(id)}/test`, {
    method: 'POST',
  });
  const models = Array.isArray(res?.models)
    ? res.models.map(normalizeProviderModelEntry).filter((m): m is ProviderModelEntry => m !== null)
    : [];
  const provider = normalizePublicProvider(res?.provider) ?? undefined;
  return {
    ok: Boolean(res?.ok),
    latencyMs: typeof res?.latencyMs === 'number' && Number.isFinite(res.latencyMs) ? Math.max(0, Math.round(res.latencyMs)) : 0,
    detail:
      typeof res?.detail === 'string' && res.detail.trim()
        ? res.detail.trim()
        : typeof res?.error === 'string' && res.error.trim()
          ? res.error.trim()
          : res?.ok
            ? '连通正常'
            : '探测失败',
    models,
    ...(provider ? { provider } : {}),
  };
}

export async function getUnifiedModels(refresh = false): Promise<UnifiedModelsResponse> {
  const res = await apiFetch<{
    activeProviderId?: string;
    activeModelId?: string;
    effort?: unknown;
    favoriteModels?: unknown[];
    providers?: unknown[];
    models?: unknown[];
    groups?: {
      acp_local?: unknown[];
      api_cloud?: unknown[];
      local_llm?: unknown[];
    };
  }>(refresh ? '/api/models/unified?refresh=1' : '/api/models/unified');

  const providers = Array.isArray(res?.providers)
    ? res.providers.map(normalizePublicProvider).filter((p): p is PublicProviderProfile => p !== null)
    : [];
  const models = Array.isArray(res?.models)
    ? res.models.map(normalizeUnifiedModelItem).filter((m): m is UnifiedModelItem => m !== null)
    : [];

  const normGroup = (arr: unknown[] | undefined, fallbackCat: ProviderCategory): UnifiedModelItem[] => {
    if (Array.isArray(arr)) {
      return arr.map(normalizeUnifiedModelItem).filter((m): m is UnifiedModelItem => m !== null);
    }
    return models.filter((m) => m.category === fallbackCat);
  };

  const groups = {
    acp_local: normGroup(res?.groups?.acp_local, 'acp_local'),
    api_cloud: normGroup(res?.groups?.api_cloud, 'api_cloud'),
    local_llm: normGroup(res?.groups?.local_llm, 'local_llm'),
  };

  return {
    activeProviderId: typeof res?.activeProviderId === 'string' ? res.activeProviderId : '',
    activeModelId: typeof res?.activeModelId === 'string' ? res.activeModelId : '',
    effort: parseEffortLevel(res?.effort) ?? 'high',
    favoriteModels: Array.isArray(res?.favoriteModels)
      ? res.favoriteModels.map(String).filter(Boolean)
      : [],
    providers,
    models: models.length > 0 ? models : [...groups.acp_local, ...groups.api_cloud, ...groups.local_llm],
    groups,
  };
}

/* ==================== Real Model Usage Quota ==================== */

export async function getUsage(refresh = false, provider?: string): Promise<UsageReport> {
  const params = new URLSearchParams();
  if (refresh) params.set('refresh', '1');
  if (provider?.trim()) params.set('provider', provider.trim());
  const qs = params.toString();
  const res = await apiFetch<Partial<UsageReport> & { ok?: boolean }>(
    qs ? `/api/usage?${qs}` : '/api/usage'
  );
  const groups: UsageGroupInfo[] = Array.isArray(res?.groups)
    ? res.groups.map((g) => ({
        name: String(g.name ?? ''),
        family: g.family === 'gemini' || g.family === 'claude' ? g.family : 'other',
        fiveHourRemainingPct: typeof g.fiveHourRemainingPct === 'number' ? g.fiveHourRemainingPct : null,
        weeklyRemainingPct: typeof g.weeklyRemainingPct === 'number' ? g.weeklyRemainingPct : null,
        fiveHourResetsAt: g.fiveHourResetsAt ?? null,
        weeklyResetsAt: g.weeklyResetsAt ?? null,
        fiveHourResetText: typeof g.fiveHourResetText === 'string' ? g.fiveHourResetText : null,
        weeklyResetText: typeof g.weeklyResetText === 'string' ? g.weeklyResetText : null,
      }))
    : [];
  return {
    brain: parseBrainId(res?.brain),
    model: String(res?.model ?? ''),
    fiveHourPct: typeof res?.fiveHourPct === 'number' ? res.fiveHourPct : null,
    weeklyPct: typeof res?.weeklyPct === 'number' ? res.weeklyPct : null,
    resetsAt: res?.resetsAt ?? null,
    fiveHourResetText: typeof res?.fiveHourResetText === 'string' ? res.fiveHourResetText : null,
    weeklyResetText: typeof res?.weeklyResetText === 'string' ? res.weeklyResetText : null,
    groups,
  };
}

/* ==================== Heterogeneous Multi-Agent Team ==================== */

const VALID_AVATAR_KINDS = new Set<AgentAvatarKind>([
  'animated_robot',
  'custom_media',
  'ai_generated',
  'dynamic_spirit',
]);

const VALID_ACCENT_TINTS = new Set<AgentAccentTint>([
  'mist_blue',
  'sage_green',
  'warm_sand',
  'pale_lavender',
  'cool_gray',
  'pure_white',
]);

const VALID_BLOB_AVATAR_URL_RE = /^\/api\/blobs\/[a-f0-9]{64}$/i;
export const MAX_AVATAR_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_RASTER_AVATAR_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

function parseAgentAvatarKind(val: unknown): AgentAvatarKind {
  return typeof val === 'string' && VALID_AVATAR_KINDS.has(val as AgentAvatarKind)
    ? (val as AgentAvatarKind)
    : 'animated_robot';
}

function parseAgentAccentTint(val: unknown): AgentAccentTint {
  return typeof val === 'string' && VALID_ACCENT_TINTS.has(val as AgentAccentTint)
    ? (val as AgentAccentTint)
    : 'mist_blue';
}

function parseAgentCapabilities(raw: unknown): AgentCapabilities {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    canvasGrow: Boolean(rec.canvasGrow),
    memorySearch: rec.memorySearch !== false,
    scheduledCheck: Boolean(rec.scheduledCheck),
  };
}

function parseAgentSchedule(raw: unknown): AgentScheduleConfig {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const cron = typeof rec.cron === 'string' && rec.cron.trim() ? rec.cron.trim() : '0 9 * * *';
  const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : '每天 09:00';
  return {
    enabled: Boolean(rec.enabled),
    cron,
    label,
    ...(typeof rec.prompt === 'string' ? { prompt: rec.prompt } : {}),
    ...(typeof rec.jobId === 'string' && rec.jobId.trim() ? { jobId: rec.jobId.trim() } : {}),
  };
}

function parseJobStatusOrNull(raw: unknown): JobStatus | null | undefined {
  if (raw === null) return null;
  if (raw === 'pending_approval' || raw === 'active' || raw === 'paused' || raw === 'circuit_broken') {
    return raw;
  }
  return undefined;
}

function parseAgentProfile(raw: Record<string, unknown>): AgentProfile {
  const id = String(raw.id ?? '');
  const role = String(raw.role ?? '专家助手');
  const description = String(raw.description ?? '');
  const tagline =
    typeof raw.tagline === 'string' && raw.tagline.trim()
      ? raw.tagline.trim()
      : description || role;
  const rawBlobUrl = typeof raw.avatarBlobUrl === 'string' ? raw.avatarBlobUrl.trim() : '';
  const avatarBlobUrl = VALID_BLOB_AVATAR_URL_RE.test(rawBlobUrl) ? rawBlobUrl : undefined;
  const effort = parseEffortLevel(raw.effort);
  const scheduleJobStatus = parseJobStatusOrNull(raw.scheduleJobStatus);
  const bindingStatus =
    raw.bindingStatus === 'ready' || raw.bindingStatus === 'fallback' || raw.bindingStatus === 'unavailable'
      ? raw.bindingStatus
      : undefined;

  return {
    id,
    name: String(raw.name ?? '未命名 Bot'),
    role,
    tagline,
    description,
    brain: parseBrainId(raw.brain),
    ...(typeof raw.providerId === 'string' && raw.providerId.trim() ? { providerId: raw.providerId.trim() } : {}),
    model: String(raw.model ?? ''),
    ...(effort ? { effort } : {}),
    ...(typeof raw.fallbackProviderId === 'string' && raw.fallbackProviderId.trim()
      ? { fallbackProviderId: raw.fallbackProviderId.trim() }
      : {}),
    ...(typeof raw.fallbackModel === 'string' && raw.fallbackModel.trim()
      ? { fallbackModel: raw.fallbackModel.trim() }
      : {}),
    systemPrompt: String(raw.systemPrompt ?? ''),
    enabled: raw.enabled !== false,
    builtin: Boolean(raw.builtin),
    avatarKind: parseAgentAvatarKind(raw.avatarKind),
    avatarPreset:
      typeof raw.avatarPreset === 'string' && raw.avatarPreset.trim()
        ? raw.avatarPreset.trim()
        : 'robot_mist',
    ...(avatarBlobUrl ? { avatarBlobUrl } : {}),
    accentTint: parseAgentAccentTint(raw.accentTint),
    breathingMotion: raw.breathingMotion !== false,
    memoryIsolated: raw.memoryIsolated !== false,
    memoryScopeKey:
      typeof raw.memoryScopeKey === 'string' && raw.memoryScopeKey.trim()
        ? raw.memoryScopeKey.trim()
        : `bot:${id}`,
    ...(typeof raw.memoryCount === 'number' && Number.isFinite(raw.memoryCount)
      ? { memoryCount: Math.max(0, Math.floor(raw.memoryCount)) }
      : {}),
    capabilities: parseAgentCapabilities(raw.capabilities),
    schedule: parseAgentSchedule(raw.schedule),
    ...(scheduleJobStatus !== undefined ? { scheduleJobStatus } : {}),
    ...(bindingStatus ? { bindingStatus } : {}),
  };
}

export async function listAgents(): Promise<AgentProfile[]> {
  const list = unwrapList<Record<string, unknown>>(await apiFetch('/api/agents'), 'agents');
  return list.map(parseAgentProfile);
}

export async function getAgent(id: string): Promise<AgentProfile> {
  const res = await apiFetch<{ agent?: Record<string, unknown> } & Record<string, unknown>>(
    `/api/agents/${encodeURIComponent(id)}`
  );
  return parseAgentProfile((res.agent ?? res) as Record<string, unknown>);
}

export async function createAgent(input: CreateAgentPayload): Promise<AgentProfile> {
  const res = await apiFetch<{ agent?: Record<string, unknown> } & Record<string, unknown>>('/api/agents', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return parseAgentProfile((res.agent ?? res) as Record<string, unknown>);
}

export async function updateAgent(id: string, patch: UpdateAgentPayload): Promise<AgentProfile> {
  const res = await apiFetch<{ agent?: Record<string, unknown> } & Record<string, unknown>>(
    `/api/agents/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }
  );
  return parseAgentProfile((res.agent ?? res) as Record<string, unknown>);
}

export async function duplicateAgent(id: string, name?: string): Promise<AgentProfile> {
  const res = await apiFetch<{ agent?: Record<string, unknown> } & Record<string, unknown>>(
    `/api/agents/${encodeURIComponent(id)}/duplicate`,
    {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    }
  );
  return parseAgentProfile((res.agent ?? res) as Record<string, unknown>);
}

export async function deleteAgent(
  id: string,
  opts?: { reset?: boolean }
): Promise<{ deleted: boolean; reset?: boolean; protected?: boolean; agent?: AgentProfile }> {
  const qs = opts?.reset ? '?reset=1' : '';
  const res = await apiFetch<{
    deleted?: boolean;
    reset?: boolean;
    protected?: boolean;
    agent?: Record<string, unknown>;
  }>(`/api/agents/${encodeURIComponent(id)}${qs}`, {
    method: 'DELETE',
  });
  return {
    deleted: Boolean(res?.deleted),
    ...(typeof res?.reset === 'boolean' ? { reset: res.reset } : {}),
    ...(typeof res?.protected === 'boolean' ? { protected: res.protected } : {}),
    ...(res?.agent ? { agent: parseAgentProfile(res.agent) } : {}),
  };
}

export async function generateAgentAvatar(
  id: string,
  input: { prompt?: string; style?: string }
): Promise<GenerateAgentAvatarResult> {
  const token = getAuthToken();
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (token) headers.set('X-Dabaike-Token', token);

  const res = await fetch(`/api/agents/${encodeURIComponent(id)}/generate-avatar`, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
    cache: 'no-store',
  });

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      const val = JSON.parse(text);
      if (val && typeof val === 'object') parsed = val as Record<string, unknown>;
    } catch {
      parsed = { error: text };
    }
  }

  if (res.status === 401) invalidateAuthToken();
  if (!res.ok) {
    return {
      ok: false,
      code: typeof parsed.code === 'string' ? parsed.code : `HTTP_${res.status}`,
      error:
        typeof parsed.error === 'string' && parsed.error.trim()
          ? parsed.error.trim()
          : `生成头像失败 (${res.status})`,
      ...(typeof parsed.hint === 'string' && parsed.hint.trim() ? { hint: parsed.hint.trim() } : {}),
    };
  }

  const rawAgent = parsed.agent && typeof parsed.agent === 'object'
    ? parseAgentProfile(parsed.agent as Record<string, unknown>)
    : undefined;
  const rawBlob = parsed.blob && typeof parsed.blob === 'object'
    ? (parsed.blob as BlobMeta)
    : undefined;
  return {
    ok: true,
    blob: rawBlob,
    avatarBlobUrl:
      typeof parsed.avatarBlobUrl === 'string'
        ? parsed.avatarBlobUrl
        : rawBlob?.url ?? rawAgent?.avatarBlobUrl,
    agent: rawAgent,
  };
}

/**
 * 将本地 SVG 头像在隔离的 <img> + 离屏 Canvas 中安全光栅化为 256×256 PNG，
 * 彻底阻断 SVG 内嵌脚本 XSS 且兼容内核禁止内联 SVG 的安全铁律。
 */
async function rasterizeSvgAvatarToPng(file: File): Promise<File> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法解析该 SVG 图像，请确认 SVG 格式有效'));
      el.src = objectUrl;
    });
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法初始化头像画布');
    const iw = img.naturalWidth || size;
    const ih = img.naturalHeight || size;
    const scale = Math.min(size / iw, size / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png', 0.96));
    if (!blob || blob.size === 0) throw new Error('SVG 头像安全转换失败');
    const baseName = file.name.replace(/\.svg$/i, '') || 'avatar';
    return new File([blob], `${baseName}.png`, { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * 安全上传 Bot 自定义头像（支持 PNG / JPG / WebP / GIF 动图 / SVG）：
 * - 校验体积 ≤ 5 MB 与图片类型
 * - SVG 自动在本地安全光栅化为 PNG，杜绝 SVG XSS
 * - 统一走 uploadBlob 落 /api/blobs/<hash>，严禁把 Base64 塞进配置
 */
export async function uploadAvatarImage(file: File): Promise<BlobMeta> {
  if (!file || file.size <= 0) throw new Error('请选择有效的图片文件');
  if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
    throw new Error('头像图片体积不能超过 5 MB');
  }
  const lowerName = file.name.toLowerCase();
  const mime = (file.type || '').toLowerCase();
  const isSvg = mime === 'image/svg+xml' || lowerName.endsWith('.svg');
  if (isSvg) {
    const pngFile = await rasterizeSvgAvatarToPng(file);
    return uploadBlob(pngFile, pngFile.name);
  }
  const isAllowedExt = /\.(png|jpe?g|webp|gif|avif)$/i.test(lowerName);
  if (!ALLOWED_RASTER_AVATAR_MIMES.has(mime) && !isAllowedExt) {
    throw new Error('仅支持 PNG、JPG、WebP、GIF 或 SVG 格式头像');
  }
  return uploadBlob(file, file.name);
}

export interface CollaborateAgentsPayload extends SendChatPayload {
  agentIds?: string[];
}

export const collaborateAgents = (
  payload: CollaborateAgentsPayload
): Promise<{ ok?: boolean; sessionId?: string; turnId?: string }> =>
  apiFetch('/api/agents/collaborate', { method: 'POST', body: JSON.stringify(payload) });

/* ==================== Standalone Read-Only Brain Primitive (Custom Bots) ==================== */

export async function askBrain(input: AskBrainInput, signal?: AbortSignal): Promise<AskBrainResult> {
  const res = await apiFetch<{ ok?: boolean; text?: string; brain?: BrainId; model?: string }>('/api/brain/ask', {
    method: 'POST',
    body: JSON.stringify({ ...input, stream: false }),
    signal,
  });
  return {
    text: String(res?.text ?? ''),
    brain: parseBrainId(res?.brain),
    model: String(res?.model ?? input.model ?? ''),
  };
}

export async function streamBrain(
  input: AskBrainInput,
  onDelta: (chunk: string) => void,
  signal?: AbortSignal
): Promise<AskBrainResult> {
  const token = getAuthToken();
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (token) headers.set('X-Dabaike-Token', token);

  const res = await fetch('/api/brain/ask', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...input, stream: true }),
    cache: 'no-store',
    signal,
  });

  if (!res.ok) {
    if (res.status === 401) invalidateAuthToken();
    const errText = await res.text().catch(() => '');
    throw new ApiError(res.status, errText || `请求大脑失败 (${res.status})`);
  }

  const contentType = res.headers.get('Content-Type') || '';
  if (!contentType.includes('text/event-stream') || !res.body) {
    const json = (await res.json().catch(() => ({}))) as { text?: string; brain?: BrainId; model?: string };
    const text = String(json.text ?? '');
    if (text) onDelta(text);
    return {
      text,
      brain: parseBrainId(json.brain),
      model: String(json.model ?? input.model ?? ''),
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';
  let resBrain: BrainId = input.brain ?? 'antigravity';
  let resModel = input.model ?? '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop() ?? '';
    for (const part of parts) {
      for (const line of part.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const ev = JSON.parse(payload) as {
            type?: string;
            text?: string;
            fullText?: string;
            message?: string;
            brain?: BrainId;
            model?: string;
          };
          if (ev.type === 'delta' && ev.text) {
            fullText += ev.text;
            onDelta(ev.text);
          } else if (ev.type === 'done') {
            if (typeof ev.fullText === 'string' && ev.fullText) fullText = ev.fullText;
            if (ev.brain) resBrain = ev.brain;
            if (ev.model) resModel = ev.model;
          } else if (ev.type === 'error') {
            throw new ApiError(500, ev.message || '调用大脑失败');
          }
        } catch (err) {
          if (err instanceof ApiError) throw err;
        }
      }
    }
  }

  return { text: fullText, brain: resBrain, model: resModel };
}

/* ==================== Single Module Package Export / Import ==================== */

export async function exportModulePkg(moduleId: string): Promise<{ filename: string }> {
  const token = getAuthToken();
  const headers = new Headers();
  if (token) headers.set('X-Dabaike-Token', token);

  const res = await fetch(`/api/modules/${encodeURIComponent(moduleId)}/export`, {
    method: 'GET',
    headers,
    cache: 'no-store',
  });
  if (!res.ok) {
    if (res.status === 401) invalidateAuthToken();
    const errText = await res.text().catch(() => '');
    let msg = `导出模块失败 (${res.status})`;
    try {
      const parsed = JSON.parse(errText) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch { /* ignore */ }
    throw new ApiError(res.status, msg);
  }

  const disposition = res.headers.get('Content-Disposition') || '';
  const match = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(disposition);
  const filename = match?.[1] ? decodeURIComponent(match[1]) : `${moduleId}.dabaike-mod.json`;
  const blob = await res.blob();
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
  return { filename };
}

export async function importModulePkg(file: File | Record<string, unknown>): Promise<ModulePkgImportResult> {
  if (file instanceof File) {
    const text = await file.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(400, '模块包不是有效的 JSON 格式');
    }
    return apiFetch<ModulePkgImportResult>('/api/modules/import', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }
  return apiFetch<ModulePkgImportResult>('/api/modules/import', {
    method: 'POST',
    body: JSON.stringify(file),
  });
}

/* ==================== Memory (ECHO.md & FTS5) ==================== */

type RawEchoResponse = Partial<EchoData> & { markdown?: string; content?: string; item?: EchoItem | null };

function parseEchoData(res: RawEchoResponse): EchoData & { item?: EchoItem | null } {
  const items: EchoItem[] = Array.isArray(res.items)
    ? res.items.map((it) => ({
        id: String(it.id),
        section: String(it.section || '核心规矩'),
        text: String(it.text || ''),
        createdAt: it.createdAt,
      }))
    : [];
  const item =
    res.item && typeof res.item === 'object' && res.item.id
      ? {
          id: String(res.item.id),
          section: String(res.item.section || '核心规矩'),
          text: String(res.item.text || ''),
          createdAt: res.item.createdAt,
        }
      : null;
  return {
    raw: res.raw ?? res.markdown ?? res.content ?? '',
    items,
    sections: Array.isArray(res.sections) && res.sections.length > 0 ? res.sections : DEFAULT_ECHO_SECTIONS,
    ...(item ? { item } : {}),
  };
}

function hasEchoPayload(res: RawEchoResponse | null | undefined): res is RawEchoResponse {
  return Boolean(res && Array.isArray(res.items) && typeof (res.raw ?? res.markdown ?? res.content) === 'string');
}

export async function getEchoMemory(): Promise<EchoData> {
  return parseEchoData(await apiFetch<RawEchoResponse>('/api/memory/echo'));
}

export async function saveEchoRaw(raw: string): Promise<EchoData> {
  const res = await apiFetch<RawEchoResponse>('/api/memory/echo', { method: 'PUT', body: JSON.stringify({ raw }) });
  return hasEchoPayload(res) ? parseEchoData(res) : getEchoMemory();
}

export async function addEchoItem(
  section: string,
  text: string,
  supersedeId?: string
): Promise<EchoData & { item?: EchoItem | null }> {
  const res = await apiFetch<RawEchoResponse>('/api/memory/echo/items', {
    method: 'POST',
    body: JSON.stringify(supersedeId ? { section, text, supersedeId } : { section, text }),
  });
  return hasEchoPayload(res) ? parseEchoData(res) : getEchoMemory();
}

export async function updateEchoItem(id: string, section: string, text: string): Promise<EchoData> {
  const res = await apiFetch<RawEchoResponse>(`/api/memory/echo/items/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ section, text }),
  });
  return hasEchoPayload(res) ? parseEchoData(res) : getEchoMemory();
}

export async function deleteEchoItem(id: string): Promise<EchoData> {
  const res = await apiFetch<RawEchoResponse>(`/api/memory/echo/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
  return hasEchoPayload(res) ? parseEchoData(res) : getEchoMemory();
}

export async function searchMemory(q: string): Promise<MemorySearchHit[]> {
  return unwrapList<MemorySearchHit>(await apiFetch(`/api/memory/search?q=${encodeURIComponent(q)}`), 'hits', 'results');
}

export async function deleteMemoryHistory(id: number | string): Promise<void> {
  await apiFetch(`/api/memory/history/${encodeURIComponent(String(id))}`, { method: 'DELETE' });
}

/* ==================== Five-Layer Spatial Memory (L1–L5) ==================== */

function parseMemoryCapsule(raw: Record<string, unknown>): MemoryCapsule {
  const scopeType: MemoryCapsuleScopeType =
    raw.scopeType === 'project' ? 'project' : raw.scopeType === 'bot' ? 'bot' : 'space';
  return {
    id: String(raw.id ?? ''),
    scopeType,
    scopeKey: String(raw.scopeKey ?? ''),
    title: String(raw.title ?? ''),
    content: String(raw.content ?? ''),
    pinned: Boolean(raw.pinned),
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
  };
}

function parseMemoryEpisode(raw: Record<string, unknown>): MemoryEpisode {
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map(String).filter(Boolean).join(' ')
    : typeof raw.tags === 'string'
      ? raw.tags
      : '';
  return {
    id: String(raw.id ?? ''),
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    title: String(raw.title ?? ''),
    summary: String(raw.summary ?? ''),
    decisions: Array.isArray(raw.decisions) ? raw.decisions.map(String) : [],
    rejected: Array.isArray(raw.rejected) ? raw.rejected.map(String) : [],
    nodeIds: Array.isArray(raw.nodeIds) ? raw.nodeIds.map(String) : [],
    projectPath: typeof raw.projectPath === 'string' ? raw.projectPath : null,
    tags,
    createdAt: String(raw.createdAt ?? new Date().toISOString()),
  };
}

function parseMemoryArtifact(raw: Record<string, unknown>): MemoryArtifact {
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map(String).filter(Boolean)
    : typeof raw.tags === 'string'
      ? raw.tags.split(/\s+/).filter(Boolean)
      : [];
  return {
    id: String(raw.id ?? ''),
    sourceType: String(raw.sourceType ?? 'canvas'),
    sourceId: String(raw.sourceId ?? ''),
    scopeKey: String(raw.scopeKey ?? ''),
    title: String(raw.title ?? ''),
    content: String(raw.content ?? ''),
    tags,
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
  };
}

export async function listMemoryCapsules(filter?: {
  scopeType?: MemoryCapsuleScopeType;
  scopeKey?: string;
}): Promise<MemoryCapsule[]> {
  const qs = new URLSearchParams();
  if (filter?.scopeType) qs.set('scopeType', filter.scopeType);
  if (filter?.scopeKey?.trim()) qs.set('scopeKey', filter.scopeKey.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const list = unwrapList<Record<string, unknown>>(await apiFetch(`/api/memory/capsules${suffix}`), 'capsules');
  return list.map(parseMemoryCapsule);
}

export async function upsertMemoryCapsule(input: UpsertMemoryCapsuleInput): Promise<MemoryCapsule> {
  const res = await apiFetch<{ capsule?: Record<string, unknown> } & Record<string, unknown>>(
    '/api/memory/capsules',
    { method: 'POST', body: JSON.stringify(input) }
  );
  return parseMemoryCapsule((res.capsule ?? res) as Record<string, unknown>);
}

export async function deleteMemoryCapsule(id: string): Promise<boolean> {
  const res = await apiFetch<{ deleted?: boolean }>(`/api/memory/capsules/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return Boolean(res?.deleted);
}

export async function listMemoryEpisodes(filter?: {
  sessionId?: string;
  projectPath?: string;
  limit?: number;
}): Promise<MemoryEpisode[]> {
  const qs = new URLSearchParams();
  if (filter?.sessionId?.trim()) qs.set('sessionId', filter.sessionId.trim());
  if (filter?.projectPath?.trim()) qs.set('projectPath', filter.projectPath.trim());
  if (typeof filter?.limit === 'number' && Number.isFinite(filter.limit)) {
    qs.set('limit', String(Math.max(1, Math.floor(filter.limit))));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const list = unwrapList<Record<string, unknown>>(await apiFetch(`/api/memory/episodes${suffix}`), 'episodes');
  return list.map(parseMemoryEpisode);
}

export async function getMemoryEpisode(id: string): Promise<MemoryEpisode | null> {
  try {
    const res = await apiFetch<{ episode?: Record<string, unknown> }>(
      `/api/memory/episodes/${encodeURIComponent(id)}`
    );
    return res?.episode ? parseMemoryEpisode(res.episode) : null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function recordMemoryEpisode(input: RecordMemoryEpisodeInput): Promise<MemoryEpisode> {
  const res = await apiFetch<{ episode?: Record<string, unknown> } & Record<string, unknown>>(
    '/api/memory/episodes',
    { method: 'POST', body: JSON.stringify(input) }
  );
  return parseMemoryEpisode((res.episode ?? res) as Record<string, unknown>);
}

export async function deleteMemoryEpisode(id: string): Promise<boolean> {
  const res = await apiFetch<{ deleted?: boolean }>(`/api/memory/episodes/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return Boolean(res?.deleted);
}

export interface SearchMemoryV2Input {
  query: string;
  scopeKey?: string;
  limit?: number;
  includeTypes?: MemorySearchItemType[];
}

export async function searchMemoryV2(input: SearchMemoryV2Input | string): Promise<MemorySearchV2Result> {
  const body: SearchMemoryV2Input = typeof input === 'string' ? { query: input } : input;
  const res = await apiFetch<{
    query?: string;
    mode?: 'fts' | 'hybrid';
    hits?: Array<Record<string, unknown>>;
    results?: Array<Record<string, unknown>>;
  }>('/api/memory/search', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const rawHits = Array.isArray(res?.hits) ? res.hits : Array.isArray(res?.results) ? res.results : [];
  const hits: MemorySearchV2Hit[] = rawHits.map((h) => ({
    id: String(h.id ?? ''),
    type:
      h.type === 'episode' || h.type === 'capsule' || h.type === 'artifact' || h.type === 'echo'
        ? h.type
        : 'message',
    title: String(h.title ?? ''),
    snippet: String(h.snippet ?? ''),
    content: String(h.content ?? ''),
    score: typeof h.score === 'number' ? h.score : 0,
    source: h.source === 'vector' || h.source === 'hybrid' ? h.source : 'fts',
    ...(typeof h.sessionId === 'string' ? { sessionId: h.sessionId } : {}),
    ...(typeof h.scopeKey === 'string' ? { scopeKey: h.scopeKey } : {}),
    ...(Array.isArray(h.tags) ? { tags: h.tags.map(String) } : {}),
    ...(typeof h.createdAt === 'string' ? { createdAt: h.createdAt } : {}),
  }));
  return {
    query: String(res?.query ?? body.query),
    mode: res?.mode === 'hybrid' ? 'hybrid' : 'fts',
    hits,
  };
}

export async function consolidateMemory(): Promise<MemoryConsolidationReport> {
  const res = await apiFetch<{ report?: Partial<MemoryConsolidationReport> }>('/api/memory/consolidate', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const r = res?.report ?? {};
  return {
    deduplicatedEcho: Number(r.deduplicatedEcho ?? 0),
    deduplicatedCapsules: Number(r.deduplicatedCapsules ?? 0),
    prunedEmbeddings: Number(r.prunedEmbeddings ?? 0),
    repairedFts: Number(r.repairedFts ?? 0),
    coldFactCount: Number(r.coldFactCount ?? 0),
    hotFactCount: Number(r.hotFactCount ?? 0),
    totalEcho: Number(r.totalEcho ?? 0),
    totalCapsules: Number(r.totalCapsules ?? 0),
    totalEpisodes: Number(r.totalEpisodes ?? 0),
    totalArtifacts: Number(r.totalArtifacts ?? 0),
    totalEmbeddings: Number(r.totalEmbeddings ?? 0),
  };
}

export async function getMemorySessionContext(
  sessionId: string,
  opts?: { recentLimit?: number }
): Promise<SessionMemoryContext> {
  const qs =
    typeof opts?.recentLimit === 'number' && Number.isFinite(opts.recentLimit)
      ? `?recentLimit=${Math.max(1, Math.floor(opts.recentLimit))}`
      : '';
  const res = await apiFetch<{
    summary?: string;
    compactedCount?: number;
    compactedUntilMsgId?: string | null;
    recentMessages?: Array<Record<string, unknown>>;
  }>(`/api/memory/session-context/${encodeURIComponent(sessionId)}${qs}`);
  return {
    summary: String(res?.summary ?? ''),
    compactedCount: Number(res?.compactedCount ?? 0),
    ...(res?.compactedUntilMsgId !== undefined ? { compactedUntilMsgId: res.compactedUntilMsgId } : {}),
    recentMessages: Array.isArray(res?.recentMessages)
      ? res.recentMessages.map((m) => ({
          id: String(m.id ?? ''),
          role: String(m.role ?? 'assistant'),
          content: String(m.content ?? ''),
          createdAt: String(m.createdAt ?? ''),
        }))
      : [],
  };
}

export async function indexMemoryArtifact(input: IndexMemoryArtifactInput): Promise<MemoryArtifact> {
  const res = await apiFetch<{ artifact?: Record<string, unknown> } & Record<string, unknown>>(
    '/api/memory/artifacts',
    { method: 'POST', body: JSON.stringify(input) }
  );
  return parseMemoryArtifact((res.artifact ?? res) as Record<string, unknown>);
}

/* ==================== Snapshots ==================== */

export async function listSnapshots(): Promise<SnapshotItem[]> {
  const list = unwrapList<SnapshotItem & { created_at?: string }>(await apiFetch('/api/snapshots'), 'snapshots');
  return list.map((s) => ({
    id: String(s.id),
    title: String(s.title || '未命名快照'),
    source: s.source === 'external' || s.source === 'manual' ? s.source : 'auto',
    pinned: Boolean(s.pinned),
    createdAt: String(s.createdAt ?? s.created_at ?? new Date().toISOString()),
    fileCount: s.fileCount,
    ...(typeof s.durationMs === 'number' && Number.isFinite(s.durationMs)
      ? { durationMs: Math.max(1, Math.round(s.durationMs)) }
      : {}),
  }));
}

export async function createSnapshot(
  title?: string,
  source: 'manual' | 'auto' = 'manual'
): Promise<SnapshotItem> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const res = await apiFetch<
    SnapshotItem | { snapshot: SnapshotItem; durationMs?: number }
  >('/api/snapshots', {
    method: 'POST',
    body: JSON.stringify({ title: title?.trim() || (source === 'auto' ? '造物前自动快照' : '手动保存'), source }),
  });
  const measuredMs = Math.max(
    1,
    Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0)
  );
  if ('snapshot' in res && res.snapshot) {
    const serverMs =
      typeof res.durationMs === 'number'
        ? res.durationMs
        : typeof res.snapshot.durationMs === 'number'
          ? res.snapshot.durationMs
          : measuredMs;
    return { ...res.snapshot, durationMs: Math.max(1, Math.round(serverMs)) };
  }
  const snap = res as SnapshotItem;
  return {
    ...snap,
    durationMs:
      typeof snap.durationMs === 'number' ? Math.max(1, Math.round(snap.durationMs)) : measuredMs,
  };
}

export interface RollbackSnapshotResult {
  ok?: boolean;
  snapshot?: SnapshotItem;
  restoredCount?: number;
  removedCount?: number;
  durationMs?: number;
  build?: {
    ok?: boolean;
    error?: string;
    buildVersion?: number;
    quarantinedModules?: QuarantinedModuleInfo[];
  };
}

export const rollbackSnapshot = (id: string): Promise<RollbackSnapshotResult> =>
  apiFetch<RollbackSnapshotResult>(`/api/snapshots/${encodeURIComponent(id)}/rollback`, { method: 'POST' });

export const rollbackLatestSnapshot = (opts?: {
  snapshotId?: string;
  excludeId?: string;
}): Promise<RollbackSnapshotResult> =>
  apiFetch<RollbackSnapshotResult>('/api/snapshots/rollback-latest', {
    method: 'POST',
    body: JSON.stringify(opts ?? {}),
  });

export async function getBuildStatus(): Promise<BuildStatusSnapshot> {
  const res = await apiFetch<Partial<BuildStatusSnapshot>>('/api/build/status');
  return {
    buildStatus: String(res?.buildStatus ?? 'idle'),
    lastBuildError: typeof res?.lastBuildError === 'string' ? res.lastBuildError : null,
    buildVersion: typeof res?.buildVersion === 'number' ? res.buildVersion : 0,
    lastBuildDurationMs:
      typeof res?.lastBuildDurationMs === 'number' ? res.lastBuildDurationMs : null,
    quarantinedModules: Array.isArray(res?.quarantinedModules)
      ? res.quarantinedModules.map((q) => ({
          filePath: String(q.filePath || ''),
          error: String(q.error || ''),
        }))
      : [],
    latestSnapshot: res?.latestSnapshot ?? null,
  };
}

export const patchSnapshot = (id: string, patch: Partial<{ pinned: boolean; title: string }>): Promise<unknown> =>
  apiFetch(`/api/snapshots/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });

export async function deleteSnapshot(id: string): Promise<void> {
  await apiFetch(`/api/snapshots/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ==================== KV Store ==================== */

export async function getKV<T>(key: string): Promise<{ found: boolean; value?: T }> {
  try {
    const res = await apiFetch<{ found?: boolean; exists?: boolean; value?: T }>(`/api/kv/${encodeURIComponent(key)}`);
    if (res && typeof res === 'object') {
      if ('found' in res) return { found: Boolean(res.found), value: res.value };
      if ('exists' in res) return { found: Boolean(res.exists), value: res.value };
      if ('value' in res) return { found: res.value !== undefined, value: res.value };
    }
    return { found: false };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return { found: false };
    throw err;
  }
}

export async function putKV<T>(key: string, value: T, keepalive = false): Promise<void> {
  if (keepalive && typeof fetch !== 'undefined') {
    const token = getAuthToken();
    fetch(`/api/kv/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Dabaike-Token': token } : {}) },
      body: JSON.stringify({ value }),
      keepalive: true,
    }).catch(() => { /* ignore on unload */ });
    return;
  }
  await apiFetch(`/api/kv/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ value }) });
}

export async function deleteKV(key: string): Promise<void> {
  await apiFetch(`/api/kv/${encodeURIComponent(key)}`, { method: 'DELETE' });
}

/* ==================== Local SQLite Collections ==================== */

export interface CollectionQueryOptions {
  q?: string;
  where?: Record<string, unknown>;
  orderBy?: string;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export async function listCollections(): Promise<CollectionSummary[]> {
  const res = await apiFetch<{ collections?: CollectionSummary[] }>('/api/db/collections');
  return Array.isArray(res?.collections) ? res.collections : [];
}

export async function queryCollection<T = Record<string, unknown>>(
  collection: string,
  opts: CollectionQueryOptions = {}
): Promise<{ items: CollectionDoc<T>[]; total: number }> {
  const res = await apiFetch<{ items?: CollectionDoc<T>[]; total?: number }>(
    `/api/db/${encodeURIComponent(collection)}/query`,
    { method: 'POST', body: JSON.stringify(opts) }
  );
  return {
    items: Array.isArray(res?.items) ? res.items : [],
    total: typeof res?.total === 'number' ? res.total : 0,
  };
}

export async function insertCollectionDoc<T extends Record<string, unknown> = Record<string, unknown>>(
  collection: string,
  data: T,
  id?: string
): Promise<CollectionDoc<T>> {
  const res = await apiFetch<{ doc: CollectionDoc<T> }>(`/api/db/${encodeURIComponent(collection)}`, {
    method: 'POST',
    body: JSON.stringify(id ? { id, data } : { data }),
  });
  return res.doc;
}

export async function upsertCollectionDoc<T extends Record<string, unknown> = Record<string, unknown>>(
  collection: string,
  id: string,
  data: T
): Promise<CollectionDoc<T>> {
  const res = await apiFetch<{ doc: CollectionDoc<T> }>(
    `/api/db/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ data }),
    }
  );
  return res.doc;
}

export async function bulkUpsertCollectionDocs<T extends Record<string, unknown> = Record<string, unknown>>(
  collection: string,
  items: Array<{ id?: string; data: T }>
): Promise<CollectionDoc<T>[]> {
  const res = await apiFetch<{ items?: CollectionDoc<T>[] }>(`/api/db/${encodeURIComponent(collection)}`, {
    method: 'POST',
    body: JSON.stringify({ items }),
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function updateCollectionDoc<T extends Record<string, unknown> = Record<string, unknown>>(
  collection: string,
  id: string,
  patch: Partial<T>,
  replace = false
): Promise<CollectionDoc<T> | null> {
  try {
    const res = await apiFetch<{ doc: CollectionDoc<T> }>(
      `/api/db/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify({ data: patch, replace }) }
    );
    return res.doc ?? null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function deleteCollectionDoc(collection: string, id: string): Promise<boolean> {
  const res = await apiFetch<{ deleted?: boolean }>(
    `/api/db/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
    { method: 'DELETE' }
  );
  return Boolean(res?.deleted);
}

export async function clearCollection(collection: string): Promise<number> {
  const res = await apiFetch<{ cleared?: number }>(`/api/db/${encodeURIComponent(collection)}`, {
    method: 'DELETE',
  });
  return Number(res?.cleared ?? 0);
}

export interface ReplaceCollectionEntry<T extends Record<string, unknown> = Record<string, unknown>> {
  collection: string;
  items: Array<{ id?: string; data: T }>;
}

export interface ReplaceCollectionResult {
  collection: string;
  cleared: number;
  count: number;
}

export async function replaceCollections(
  collections: ReplaceCollectionEntry[]
): Promise<ReplaceCollectionResult[]> {
  const res = await apiFetch<{ results?: ReplaceCollectionResult[] }>('/api/db-ops/replace', {
    method: 'POST',
    body: JSON.stringify({ collections }),
  });
  return Array.isArray(res?.results) ? res.results : [];
}

/* ==================== Local Binary Blob Store ==================== */

export async function uploadBlob(input: File | Blob | string, name?: string): Promise<BlobMeta> {
  if (typeof input === 'string') {
    const res = await apiFetch<{ blob: BlobMeta }>('/api/blobs', {
      method: 'POST',
      body: JSON.stringify({ dataUrl: input, ...(name ? { name } : {}) }),
    });
    return res.blob;
  }
  const form = new FormData();
  form.append('file', input, name || ('name' in input && typeof input.name === 'string' ? input.name : 'upload.bin'));
  const res = await apiFetch<{ blob: BlobMeta }>('/api/blobs', { method: 'POST', body: form });
  return res.blob;
}

export async function listBlobs(): Promise<BlobMeta[]> {
  const res = await apiFetch<{ blobs?: BlobMeta[] }>('/api/blobs');
  return Array.isArray(res?.blobs) ? res.blobs : [];
}

export async function deleteBlob(hash: string): Promise<boolean> {
  const res = await apiFetch<{ deleted?: boolean }>(`/api/blobs/${encodeURIComponent(hash)}`, { method: 'DELETE' });
  return Boolean(res?.deleted);
}

export async function runBlobGc(opts: { dryRun?: boolean; minAgeMs?: number } = {}): Promise<BlobGcResult> {
  const res = await apiFetch<Partial<BlobGcResult>>('/api/blobs/gc', {
    method: 'POST',
    body: JSON.stringify(opts),
  });
  return {
    scanned: Number(res?.scanned ?? 0),
    referenced: Number(res?.referenced ?? 0),
    orphanCount: Number(res?.orphanCount ?? 0),
    deleted: Number(res?.deleted ?? 0),
    freedBytes: Number(res?.freedBytes ?? 0),
  };
}

/* ==================== Backup Export / Import & Diagnostics ==================== */

function formatBackupTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export async function downloadBackup(): Promise<{ filename: string; size: number }> {
  const token = getAuthToken();
  const headers = new Headers();
  if (token) headers.set('X-Dabaike-Token', token);

  const res = await fetch('/api/backup/export', {
    method: 'GET',
    headers,
    cache: 'no-store',
  });

  if (!res.ok) {
    if (res.status === 401) invalidateAuthToken();
    const errText = await res.text().catch(() => '');
    let msg = `导出备份失败 (${res.status})`;
    if (errText) {
      try {
        const parsed = JSON.parse(errText) as { error?: string; message?: string };
        msg = parsed.error || parsed.message || msg;
      } catch {
        msg = errText.slice(0, 160);
      }
    }
    throw new ApiError(res.status, msg);
  }

  const disposition = res.headers.get('Content-Disposition') || '';
  const match = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(disposition);
  const filename = match?.[1] ? decodeURIComponent(match[1]) : `dabaike-backup-${formatBackupTimestamp()}.dabaike`;
  const blob = await res.blob();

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

  return { filename, size: blob.size };
}

export async function importBackup(file: File): Promise<BackupImportResult> {
  const form = new FormData();
  form.append('file', file, file.name || 'backup.dabaike');
  const res = await apiFetch<{ ok?: boolean; summary?: Partial<BackupImportResult['summary']> }>('/api/backup/import', {
    method: 'POST',
    body: form,
  });
  return {
    ok: res?.ok !== false,
    summary: {
      modules: Number(res?.summary?.modules ?? 0),
      collections: Number(res?.summary?.collections ?? 0),
      blobs: Number(res?.summary?.blobs ?? 0),
      echoItems: Number(res?.summary?.echoItems ?? 0),
    },
  };
}

export async function getDiagnostics(): Promise<DiagnosticsData> {
  const res = await apiFetch<{ diagnostics?: Partial<DiagnosticsData> } & Partial<DiagnosticsData>>('/api/diagnostics');
  const raw = (res.diagnostics ?? res) as Partial<DiagnosticsData>;
  return {
    timestamp: String(raw.timestamp ?? new Date().toISOString()),
    brains: {
      activeBrain: parseBrainId(raw.brains?.activeBrain),
      activeModel: String(raw.brains?.activeModel ?? ''),
      reloadCount: Number(raw.brains?.reloadCount ?? 0),
      antigravity: {
        ok: Boolean(raw.brains?.antigravity?.ok),
        reason: raw.brains?.antigravity?.reason,
        detail: raw.brains?.antigravity?.detail,
      },
      gemini: {
        ok: Boolean(raw.brains?.gemini?.ok),
        reason: raw.brains?.gemini?.reason,
      },
      ...(raw.brains?.openai
        ? { openai: { ok: Boolean(raw.brains.openai.ok), reason: raw.brains.openai.reason } }
        : {}),
      ...(raw.brains?.anthropic
        ? { anthropic: { ok: Boolean(raw.brains.anthropic.ok), reason: raw.brains.anthropic.reason } }
        : {}),
    },
    build: {
      status: String(raw.build?.status ?? 'idle'),
      buildVersion: Number(raw.build?.buildVersion ?? 0),
      lastBuildDurationMs:
        typeof raw.build?.lastBuildDurationMs === 'number' ? raw.build.lastBuildDurationMs : null,
      lastBuildError: raw.build?.lastBuildError ? String(raw.build.lastBuildError) : null,
      quarantinedModules: Array.isArray(raw.build?.quarantinedModules)
        ? raw.build!.quarantinedModules.map((q) => ({
            filePath: String(q.filePath || ''),
            error: String(q.error || ''),
          }))
        : [],
    },
    storage: {
      databases: Array.isArray(raw.storage?.databases)
        ? raw.storage!.databases.map((d) => ({
            name: String(d.name || ''),
            sizeBytes: Number(d.sizeBytes ?? 0),
            healthy: Boolean(d.healthy),
          }))
        : [],
      blobs: {
        totalCount: Number(raw.storage?.blobs?.totalCount ?? 0),
        totalBytes: Number(raw.storage?.blobs?.totalBytes ?? 0),
        orphanCount: Number(raw.storage?.blobs?.orphanCount ?? 0),
        orphanBytes: Number(raw.storage?.blobs?.orphanBytes ?? 0),
      },
      snapshotsCount: Number(raw.storage?.snapshotsCount ?? 0),
    },
    background: {
      memoryDistiller: {
        lastRunAt: raw.background?.memoryDistiller?.lastRunAt ?? null,
        lastStatus: String(raw.background?.memoryDistiller?.lastStatus ?? 'idle'),
        lastError: raw.background?.memoryDistiller?.lastError ?? null,
      },
      scheduler: {
        activeCount: Number(raw.background?.scheduler?.activeCount ?? 0),
        pendingApprovalCount: Number(raw.background?.scheduler?.pendingApprovalCount ?? 0),
        circuitBrokenCount: Number(raw.background?.scheduler?.circuitBrokenCount ?? 0),
      },
      ...(raw.background?.codeg ? { codeg: raw.background.codeg as CodegBridgeStatus } : {}),
    },
    recentEvents: Array.isArray(raw.recentEvents)
      ? raw.recentEvents.map((e) => ({
          ts: e.ts ?? '',
          subsystem: String(e.subsystem || 'system'),
          level: String(e.level || 'info'),
          message: String(e.message || ''),
        }))
      : [],
  };
}

/* ==================== Authorized Scheduled Jobs ==================== */

export interface CreateScheduledJobInput {
  title: string;
  description?: string;
  actionKind: 'notify' | 'brain_prompt';
  prompt?: string;
  notifyText?: string;
  targetCollection?: string;
  schedule: JobSchedule;
  timeoutSec?: number;
}

export async function listJobs(): Promise<ScheduledJob[]> {
  const res = await apiFetch<{ jobs?: ScheduledJob[] }>('/api/jobs');
  return Array.isArray(res?.jobs) ? res.jobs : [];
}

export async function createJob(input: CreateScheduledJobInput): Promise<ScheduledJob> {
  const res = await apiFetch<{ job: ScheduledJob }>('/api/jobs', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.job;
}

export async function approveJob(id: string): Promise<ScheduledJob> {
  const res = await apiFetch<{ job: ScheduledJob }>(`/api/jobs/${encodeURIComponent(id)}/approve`, { method: 'POST' });
  return res.job;
}

export async function pauseJob(id: string): Promise<ScheduledJob> {
  const res = await apiFetch<{ job: ScheduledJob }>(`/api/jobs/${encodeURIComponent(id)}/pause`, { method: 'POST' });
  return res.job;
}

export async function revokeJob(id: string): Promise<ScheduledJob> {
  const res = await apiFetch<{ job: ScheduledJob }>(`/api/jobs/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
  return res.job;
}

export async function deleteJob(id: string): Promise<boolean> {
  const res = await apiFetch<{ deleted?: boolean }>(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  return Boolean(res?.deleted);
}

export async function listJobRuns(id: string): Promise<JobRunRecord[]> {
  const res = await apiFetch<{ runs?: JobRunRecord[] }>(`/api/jobs/${encodeURIComponent(id)}/runs`);
  return Array.isArray(res?.runs) ? res.runs : [];
}

/* ==================== Tauri Shell Bridge ==================== */

interface TauriInvoke {
  (cmd: string, args?: Record<string, unknown>): Promise<unknown>;
}

function getTauriInvoke(): TauriInvoke | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: TauriInvoke };
    __TAURI__?: { core?: { invoke?: TauriInvoke } };
  };
  return w.__TAURI_INTERNALS__?.invoke ?? w.__TAURI__?.core?.invoke ?? null;
}

export const isTauriEnv = (): boolean => getTauriInvoke() !== null;

export async function getShellInfo(): Promise<ShellInfo | null> {
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      const info = (await invoke('get_shell_info')) as ShellInfo | null;
      if (info && typeof info === 'object') return info;
    } catch { /* fall through to injected meta */ }
  }
  if (typeof window !== 'undefined') {
    const injected = (window as unknown as { __DABAIKE_SHELL__?: ShellInfo }).__DABAIKE_SHELL__;
    if (injected && typeof injected === 'object') return injected;
  }
  return null;
}

export async function captureDesktopScreen(): Promise<CaptureScreenResult> {
  const invoke = getTauriInvoke();
  if (invoke) {
    const res = (await invoke('capture_screen')) as Partial<CaptureScreenResult> | null;
    if (res?.dataUrl) {
      return {
        ok: true,
        dataUrl: res.dataUrl,
        width: Number(res.width ?? window.screen.width),
        height: Number(res.height ?? window.screen.height),
      };
    }
  }

  // 非 Tauri 浏览器环境优雅回退 getDisplayMedia 抓取一帧
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('当前环境不支持屏幕截图，可直接按 Win+Shift+S 后 Ctrl+V 粘贴');
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: false,
  });
  try {
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => {
        video.play().then(() => resolve()).catch(reject);
      };
      video.onerror = () => reject(new Error('读取屏幕画面失败'));
    });
    // 等待首帧解码完成
    await new Promise((r) => window.requestAnimationFrame(() => window.requestAnimationFrame(r)));
    const w = video.videoWidth || window.innerWidth;
    const h = video.videoHeight || window.innerHeight;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法初始化画布');
    ctx.drawImage(video, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/png');
    return { ok: true, dataUrl, width: w, height: h };
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

export async function openWorkspaceDir(fallbackPath?: string): Promise<'opened' | 'copied' | 'failed'> {
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      await invoke('open_workspace_dir');
      return 'opened';
    } catch { /* fall through to clipboard copy */ }
  }
  const target = fallbackPath?.trim();
  if (target && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(target);
      return 'copied';
    } catch { return 'failed'; }
  }
  return 'failed';
}
