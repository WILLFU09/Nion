import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, apiFetch, getAuthToken, invalidateAuthToken, socket } from './api';
import type {
  CodegApprovalDecision,
  CodegApprovalTicket,
  CodegBridgeStatus,
  CodegMode,
  CodegRpcResult,
} from './types';

export interface CodegChannelFrame {
  channel: string;
  payload: unknown;
}

export interface CodegEmergencyStopResult {
  ok: boolean;
  killedTerminals: string[];
  cancelledTickets: number;
  errors: string[];
}

export interface UseCodegStatusResult {
  status: CodegBridgeStatus | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<CodegBridgeStatus | null>;
  start: () => Promise<CodegBridgeStatus>;
  stop: () => Promise<{ ok: boolean }>;
  emergencyStop: () => Promise<CodegEmergencyStopResult>;
}

export interface UseCodegApprovalsResult {
  approvals: CodegApprovalTicket[];
  pendingApprovals: CodegApprovalTicket[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<CodegApprovalTicket[]>;
  resolve: (
    ticketId: string,
    decision: CodegApprovalDecision
  ) => Promise<{ ok: boolean; ticket?: CodegApprovalTicket; error?: string }>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function normalizeCodegMode(raw: unknown): CodegMode {
  if (raw === 'managed' || raw === 'attach' || raw === 'off' || raw === 'auto') return raw;
  return 'auto';
}

function normalizeBridgeStatus(raw: unknown): CodegBridgeStatus {
  const rec = isPlainRecord(raw) ? raw : {};
  const activeSource =
    rec.activeSource === 'managed' || rec.activeSource === 'attach' ? rec.activeSource : 'none';
  const state =
    rec.state === 'starting' || rec.state === 'ready' || rec.state === 'error' ? rec.state : 'stopped';
  return {
    mode: normalizeCodegMode(rec.mode),
    activeSource,
    state,
    version: typeof rec.version === 'string' ? rec.version : null,
    port: typeof rec.port === 'number' && Number.isFinite(rec.port) ? rec.port : null,
    pid: typeof rec.pid === 'number' && Number.isFinite(rec.pid) ? rec.pid : null,
    engineAvailable: Boolean(rec.engineAvailable),
    pendingApprovals: typeof rec.pendingApprovals === 'number' ? Math.max(0, rec.pendingApprovals) : 0,
    activeTerminals: typeof rec.activeTerminals === 'number' ? Math.max(0, rec.activeTerminals) : 0,
    lastError: typeof rec.lastError === 'string' ? rec.lastError : null,
  };
}

function normalizeApprovalTicket(raw: unknown): CodegApprovalTicket | null {
  if (!isPlainRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  const status =
    raw.status === 'approved_once' ||
    raw.status === 'approved_session' ||
    raw.status === 'denied' ||
    raw.status === 'expired'
      ? raw.status
      : 'pending';
  return {
    id: raw.id,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : 'default',
    cmd: typeof raw.cmd === 'string' ? raw.cmd : '',
    riskLevel: raw.riskLevel === 'L2_STRICT' ? 'L2_STRICT' : 'L1',
    projectRoot: typeof raw.projectRoot === 'string' ? raw.projectRoot : null,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    paramsPreview: isPlainRecord(raw.paramsPreview) ? raw.paramsPreview : {},
    status,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    ...(typeof raw.resolvedAt === 'string' ? { resolvedAt: raw.resolvedAt } : {}),
  };
}

async function rawAuthedJsonFetch(
  path: string,
  init: RequestInit = {}
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | null; text: string }> {
  const token = getAuthToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('X-Dabaike-Token', token);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, { ...init, headers, cache: 'no-store' });
  if (res.status === 401) invalidateAuthToken();
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (isPlainRecord(parsed)) body = parsed;
    } catch {
      body = null;
    }
  }
  return { status: res.status, ok: res.ok, body, text };
}

/* ==================== HTTP Bridge Primitives ==================== */

export async function getCodegStatus(): Promise<CodegBridgeStatus> {
  const res = await apiFetch<{ ok?: boolean; status?: unknown }>('/api/codeg/status');
  return normalizeBridgeStatus(res?.status ?? res);
}

export async function startCodeg(): Promise<CodegBridgeStatus> {
  try {
    const res = await apiFetch<{ ok?: boolean; status?: unknown }>('/api/codeg/start', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    return normalizeBridgeStatus(res?.status ?? res);
  } catch (err) {
    // 内核在启动失败或 mode=off 时可能返回 503 并携带结构化 status；直接透出供界面清晰展示状态与报错
    if (err instanceof ApiError && err.status !== 401 && isPlainRecord(err.detail) && isPlainRecord(err.detail.status)) {
      return normalizeBridgeStatus(err.detail.status);
    }
    throw err;
  }
}

export async function stopCodeg(): Promise<{ ok: boolean }> {
  const res = await apiFetch<{ ok?: boolean }>('/api/codeg/stop', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  return { ok: res?.ok !== false };
}

export async function codegRpc<T = unknown>(
  cmd: string,
  params?: Record<string, unknown>,
  opts?: { sessionId?: string; approvalTicketId?: string }
): Promise<CodegRpcResult<T>> {
  const cleanCmd = cmd.trim();
  if (!cleanCmd) {
    return { ok: false, status: 400, code: 'INVALID_CMD', error: 'Codeg RPC 命令名不能为空' };
  }
  try {
    const { status, ok, body, text } = await rawAuthedJsonFetch(
      `/api/codeg/rpc/${encodeURIComponent(cleanCmd)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          params: params ?? {},
          ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(opts?.approvalTicketId ? { approvalTicketId: opts.approvalTicketId } : {}),
        }),
      }
    );

    if (body) {
      const approvalTicket = body.approvalRequired ? normalizeApprovalTicket(body.approvalRequired) : null;
      const resultOk = typeof body.ok === 'boolean' ? body.ok : ok;
      const resultStatus = typeof body.status === 'number' ? body.status : status;
      const errorText =
        typeof body.error === 'string'
          ? body.error
          : !resultOk
            ? `Codeg 操作失败 (${resultStatus})`
            : undefined;
      return {
        ok: resultOk,
        status: resultStatus,
        ...(body.data !== undefined ? { data: body.data as T } : {}),
        ...(errorText ? { error: errorText } : {}),
        ...(typeof body.code === 'string' ? { code: body.code } : {}),
        ...(approvalTicket ? { approvalRequired: approvalTicket } : {}),
      };
    }

    return {
      ok,
      status,
      ...(!ok ? { error: text.trim().slice(0, 200) || `Codeg 请求失败 (${status})` } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      error: err instanceof Error ? err.message : '无法连接白境本地内核',
    };
  }
}

export async function listCodegApprovals(sessionId?: string): Promise<CodegApprovalTicket[]> {
  const qs = sessionId?.trim() ? `?sessionId=${encodeURIComponent(sessionId.trim())}` : '';
  const res = await apiFetch<{ approvals?: unknown[] }>(`/api/codeg/approvals${qs}`);
  if (!Array.isArray(res?.approvals)) return [];
  return res.approvals
    .map(normalizeApprovalTicket)
    .filter((t): t is CodegApprovalTicket => t !== null);
}

export async function resolveCodegApproval(
  ticketId: string,
  decision: CodegApprovalDecision
): Promise<{ ok: boolean; ticket?: CodegApprovalTicket; error?: string }> {
  try {
    const { status, ok, body } = await rawAuthedJsonFetch(
      `/api/codeg/approvals/${encodeURIComponent(ticketId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ decision }),
      }
    );
    const ticket = body?.ticket ? normalizeApprovalTicket(body.ticket) ?? undefined : undefined;
    const resultOk = typeof body?.ok === 'boolean' ? body.ok : ok;
    const error =
      typeof body?.error === 'string'
        ? body.error
        : !resultOk
          ? `提交审批决定失败 (${status})`
          : undefined;
    return {
      ok: resultOk,
      ...(ticket ? { ticket } : {}),
      ...(error ? { error } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '提交审批决定失败',
    };
  }
}

export async function emergencyStopCodeg(): Promise<CodegEmergencyStopResult> {
  const res = await apiFetch<Partial<CodegEmergencyStopResult>>('/api/codeg/emergency-stop', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  return {
    ok: res?.ok !== false,
    killedTerminals: Array.isArray(res?.killedTerminals) ? res.killedTerminals.map(String) : [],
    cancelledTickets: typeof res?.cancelledTickets === 'number' ? res.cancelledTickets : 0,
    errors: Array.isArray(res?.errors) ? res.errors.map(String) : [],
  };
}

/* ==================== Shared Multiplexed /ws/codeg Client ==================== */

function channelMatchesSubscription(subscription: string, channel: string): boolean {
  if (!subscription) return false;
  if (subscription === '*') return true;
  if (subscription === channel) return true;
  if (subscription.endsWith('*')) return channel.startsWith(subscription.slice(0, -1));
  if (subscription.endsWith('/')) return channel.startsWith(subscription);
  return false;
}

interface ChannelSubscriberEntry {
  channels: string[];
  onFrame: (frame: CodegChannelFrame) => void;
}

interface StreamAttachmentEntry {
  subId: string;
  connectionId: string;
  lastSeq: number;
  onEvent: (frame: Record<string, unknown>) => void;
}

class CodegMultiplexSocket {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private idleCloseTimer: number | null = null;
  private attempt = 0;
  private subSeq = 0;
  private coreUnsub: (() => void) | null = null;

  private channelSubscribers = new Set<ChannelSubscriberEntry>();
  private channelRefCounts = new Map<string, number>();
  private streams = new Map<string, StreamAttachmentEntry>();

  private hasActiveConsumers(): boolean {
    return this.channelSubscribers.size > 0 || this.streams.size > 0;
  }

  private ensureCoreListener(): void {
    if (this.coreUnsub || typeof window === 'undefined') return;
    this.coreUnsub = socket.subscribe((ev) => {
      if (ev.type === 'codeg:ws_ready' && this.hasActiveConsumers()) {
        if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
          this.clearReconnectTimer();
          this.connect();
        }
      }
    });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearIdleCloseTimer(): void {
    if (this.idleCloseTimer !== null) {
      window.clearTimeout(this.idleCloseTimer);
      this.idleCloseTimer = null;
    }
  }

  private scheduleIdleCloseIfUnused(): void {
    if (typeof window === 'undefined' || this.hasActiveConsumers()) return;
    this.clearReconnectTimer();
    this.clearIdleCloseTimer();
    this.idleCloseTimer = window.setTimeout(() => {
      this.idleCloseTimer = null;
      if (!this.hasActiveConsumers() && this.ws) {
        const cur = this.ws;
        this.ws = null;
        try {
          cur.close(1000, 'idle');
        } catch {
          /* ignore */
        }
      }
    }, 8000);
  }

  private ensureConnected(): void {
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;
    this.clearIdleCloseTimer();
    this.ensureCoreListener();
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.clearReconnectTimer();
    this.connect();
  }

  private sendFrame(frame: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(frame));
    } catch {
      /* 等待重连后自动重放 */
    }
  }

  private connect(): void {
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;
    if (!this.hasActiveConsumers()) return;

    const token = getAuthToken();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws/codeg${token ? `?token=${encodeURIComponent(token)}` : ''}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.attempt = 0;

        // 重连后自动重订全部活跃频道与 WebEventStream（携带最新 since_seq 无损补帧）
        const activeChannels = Array.from(this.channelRefCounts.keys());
        if (activeChannels.length > 0) {
          this.sendFrame({ action: 'subscribe', channels: activeChannels });
        }
        for (const entry of this.streams.values()) {
          this.sendFrame({
            action: 'ws_attach',
            subscription_id: entry.subId,
            connection_id: entry.connectionId,
            since_seq: entry.lastSeq,
          });
        }
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (!isPlainRecord(parsed)) return;

        // 轨道 1：频道帧 { channel, payload }
        if (typeof parsed.channel === 'string') {
          const frame: CodegChannelFrame = { channel: parsed.channel, payload: parsed.payload };
          for (const sub of Array.from(this.channelSubscribers)) {
            if (sub.channels.some((pattern) => channelMatchesSubscription(pattern, frame.channel))) {
              try {
                sub.onFrame(frame);
              } catch {
                /* 隔离单个订阅者异常 */
              }
            }
          }
          return;
        }

        // 轨道 2：WebEventStream 帧 { type, subscription_id, seq?, event?, ... }
        if (typeof parsed.subscription_id === 'string') {
          const entry = this.streams.get(parsed.subscription_id);
          if (!entry) return;
          const seqCand =
            typeof parsed.seq === 'number'
              ? parsed.seq
              : isPlainRecord(parsed.event) && typeof parsed.event.seq === 'number'
                ? parsed.event.seq
                : null;
          if (seqCand !== null && Number.isFinite(seqCand) && seqCand > entry.lastSeq) {
            entry.lastSeq = seqCand;
          }
          try {
            entry.onEvent(parsed);
          } catch {
            /* 隔离单个流订阅者异常 */
          }
        }
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (this.hasActiveConsumers()) {
          this.scheduleReconnect();
        }
      };

      ws.onerror = () => {
        if (this.ws === ws) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        }
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (typeof window === 'undefined' || this.reconnectTimer !== null || !this.hasActiveConsumers()) return;
    const delay = Math.min(5000, 300 * Math.pow(2, this.attempt)) + Math.round(Math.random() * 200);
    this.attempt = Math.min(this.attempt + 1, 6);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  subscribeChannel(channels: string[], onFrame: (frame: CodegChannelFrame) => void): () => void {
    const normalized = Array.from(new Set(channels.map((c) => c.trim()).filter(Boolean)));
    if (normalized.length === 0) return () => {};

    const entry: ChannelSubscriberEntry = { channels: normalized, onFrame };
    this.channelSubscribers.add(entry);

    const newlyAdded: string[] = [];
    for (const ch of normalized) {
      const prev = this.channelRefCounts.get(ch) ?? 0;
      this.channelRefCounts.set(ch, prev + 1);
      if (prev === 0) newlyAdded.push(ch);
    }

    this.ensureConnected();
    if (newlyAdded.length > 0 && this.ws?.readyState === WebSocket.OPEN) {
      this.sendFrame({ action: 'subscribe', channels: newlyAdded });
    }

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.channelSubscribers.delete(entry);
      const removed: string[] = [];
      for (const ch of normalized) {
        const cur = this.channelRefCounts.get(ch) ?? 0;
        if (cur <= 1) {
          this.channelRefCounts.delete(ch);
          removed.push(ch);
        } else {
          this.channelRefCounts.set(ch, cur - 1);
        }
      }
      if (removed.length > 0 && this.ws?.readyState === WebSocket.OPEN) {
        this.sendFrame({ action: 'unsubscribe', channels: removed });
      }
      this.scheduleIdleCloseIfUnused();
    };
  }

  attachStream(opts: {
    connectionId: string;
    sinceSeq?: number;
    onEvent: (frame: Record<string, unknown>) => void;
  }): () => void {
    const connectionId = opts.connectionId.trim();
    if (!connectionId) return () => {};

    const subId = `cgsub_${++this.subSeq}_${Math.random().toString(36).slice(2, 7)}`;
    const sinceSeq =
      typeof opts.sinceSeq === 'number' && Number.isFinite(opts.sinceSeq) && opts.sinceSeq >= 0
        ? Math.floor(opts.sinceSeq)
        : 0;

    const entry: StreamAttachmentEntry = {
      subId,
      connectionId,
      lastSeq: sinceSeq,
      onEvent: opts.onEvent,
    };
    this.streams.set(subId, entry);
    this.ensureConnected();

    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendFrame({
        action: 'ws_attach',
        subscription_id: subId,
        connection_id: connectionId,
        since_seq: sinceSeq,
      });
    }

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.streams.delete(subId);
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.sendFrame({ action: 'ws_detach', subscription_id: subId });
      }
      this.scheduleIdleCloseIfUnused();
    };
  }
}

const sharedCodegSocket = new CodegMultiplexSocket();

/**
 * 订阅 Codeg 实时频道（如 `terminal://output/<id>`、`terminal://exit/<id>`），
 * 内部复用单一 `/ws/codeg` 连接，支持引用计数与断线重连自动重订。
 */
export function subscribeCodegChannel(
  channels: string[],
  onFrame: (frame: { channel: string; payload: unknown }) => void
): () => void {
  return sharedCodegSocket.subscribeChannel(channels, onFrame);
}

/**
 * 挂载 Codeg WebEventStream（用于 ACP Agent 实时思考/工具/输出流），
 * 内置 seq 追踪与断线无损续传。
 */
export function attachCodegStream(opts: {
  connectionId: string;
  sinceSeq?: number;
  onEvent: (frame: Record<string, unknown>) => void;
}): () => void {
  return sharedCodegSocket.attachStream(opts);
}

/* ==================== React Hooks ==================== */

/**
 * 订阅 Codeg 引擎实时状态（结合主 `/ws` 推送 + 可选轮询），并附带一键启停与全局急停操作。
 */
export function useCodegStatus(pollMs = 15_000): UseCodegStatusResult {
  const [status, setStatus] = useState<CodegBridgeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<CodegBridgeStatus | null> => {
    try {
      const next = await getCodegStatus();
      if (!mountedRef.current) return next;
      setStatus(next);
      setError(null);
      setLoading(false);
      return next;
    } catch (err) {
      if (!mountedRef.current) return null;
      setError(err instanceof Error ? err.message : '读取 Codeg 状态失败');
      setLoading(false);
      return null;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const offEvents = socket.subscribe((ev) => {
      if (ev.type === 'codeg:status' && ev.status) {
        setStatus(normalizeBridgeStatus(ev.status));
        setError(null);
        setLoading(false);
      } else if (
        ev.type === 'codeg:approval_required' ||
        ev.type === 'codeg:approval_resolved' ||
        ev.type === 'codeg:emergency_stop'
      ) {
        void refresh();
      }
    });

    let wasOpen = false;
    const offWsStatus = socket.subscribeStatus((wsState) => {
      if (wsState === 'open') {
        if (wasOpen) void refresh();
        wasOpen = true;
      }
    });

    return () => {
      offEvents();
      offWsStatus();
    };
  }, [refresh]);

  useEffect(() => {
    if (typeof window === 'undefined' || !pollMs || pollMs <= 0) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, Math.max(2000, pollMs));
    return () => window.clearInterval(timer);
  }, [pollMs, refresh]);

  const start = useCallback(async () => {
    setError(null);
    const next = await startCodeg();
    if (mountedRef.current) {
      setStatus(next);
      setLoading(false);
      if (next.state === 'error' && next.lastError) setError(next.lastError);
    }
    return next;
  }, []);

  const stop = useCallback(async () => {
    setError(null);
    const res = await stopCodeg();
    await refresh();
    return res;
  }, [refresh]);

  const emergencyStop = useCallback(async () => {
    setError(null);
    const res = await emergencyStopCodeg();
    await refresh();
    return res;
  }, [refresh]);

  return { status, loading, error, refresh, start, stop, emergencyStop };
}

function upsertTicketList(
  prev: CodegApprovalTicket[],
  incoming: CodegApprovalTicket
): CodegApprovalTicket[] {
  const idx = prev.findIndex((t) => t.id === incoming.id);
  if (idx < 0) return [incoming, ...prev];
  const next = prev.slice();
  next[idx] = incoming;
  return next;
}

/**
 * 订阅指定会话（或全局）Codeg 审批票据，实时响应 `/ws` 推送并支持直接提交审批决定。
 */
export function useCodegApprovals(sessionId?: string): UseCodegApprovalsResult {
  const cleanSessionId = sessionId?.trim() || undefined;
  const [state, setState] = useState<{
    scope: string | undefined;
    approvals: CodegApprovalTicket[];
    loading: boolean;
    error: string | null;
  }>({
    scope: cleanSessionId,
    approvals: [],
    loading: true,
    error: null,
  });

  const reqSeqRef = useRef(0);
  const scopeRef = useRef(cleanSessionId);
  scopeRef.current = cleanSessionId;

  const refresh = useCallback(async (): Promise<CodegApprovalTicket[]> => {
    const seq = ++reqSeqRef.current;
    const targetScope = cleanSessionId;
    try {
      const list = await listCodegApprovals(targetScope);
      if (reqSeqRef.current !== seq) return list;
      setState({ scope: targetScope, approvals: list, loading: false, error: null });
      return list;
    } catch (err) {
      if (reqSeqRef.current !== seq) return [];
      setState((prev) => ({
        scope: targetScope,
        approvals: prev.scope === targetScope ? prev.approvals : [],
        loading: false,
        error: err instanceof Error ? err.message : '加载审批列表失败',
      }));
      return [];
    }
  }, [cleanSessionId]);

  useEffect(() => {
    setState((prev) => ({
      scope: cleanSessionId,
      approvals: prev.scope === cleanSessionId ? prev.approvals : [],
      loading: true,
      error: null,
    }));
    void refresh();
  }, [cleanSessionId, refresh]);

  useEffect(() => {
    const offEvents = socket.subscribe((ev) => {
      const targetScope = scopeRef.current;
      if (ev.type === 'codeg:approval_required') {
        const ticket = normalizeApprovalTicket(ev.ticket ?? ev.payload);
        if (ticket && (!targetScope || ticket.sessionId === targetScope)) {
          setState((prev) => ({
            scope: targetScope,
            approvals: upsertTicketList(prev.scope === targetScope ? prev.approvals : [], ticket),
            loading: false,
            error: null,
          }));
        }
      } else if (ev.type === 'codeg:approval_resolved') {
        const ticket = normalizeApprovalTicket(ev.ticket ?? ev.payload);
        if (ticket && (!targetScope || ticket.sessionId === targetScope)) {
          setState((prev) => ({
            scope: targetScope,
            approvals: upsertTicketList(prev.scope === targetScope ? prev.approvals : [], ticket),
            loading: false,
            error: null,
          }));
        }
      } else if (ev.type === 'codeg:emergency_stop') {
        void refresh();
      }
    });

    let wasOpen = false;
    const offWsStatus = socket.subscribeStatus((wsState) => {
      if (wsState === 'open') {
        if (wasOpen) void refresh();
        wasOpen = true;
      }
    });

    const pollTimer =
      typeof window !== 'undefined'
        ? window.setInterval(() => {
            void refresh();
          }, 20_000)
        : null;

    return () => {
      offEvents();
      offWsStatus();
      if (pollTimer !== null) window.clearInterval(pollTimer);
    };
  }, [refresh]);

  const resolve = useCallback(
    async (ticketId: string, decision: CodegApprovalDecision) => {
      const res = await resolveCodegApproval(ticketId, decision);
      if (res.ticket) {
        const targetScope = scopeRef.current;
        setState((prev) => ({
          scope: targetScope,
          approvals: upsertTicketList(prev.scope === targetScope ? prev.approvals : [], res.ticket!),
          loading: false,
          error: null,
        }));
      } else {
        await refresh();
      }
      return res;
    },
    [refresh]
  );

  const activeApprovals = state.scope === cleanSessionId ? state.approvals : [];
  const pendingApprovals = useMemo(
    () => activeApprovals.filter((t) => t.status === 'pending'),
    [activeApprovals]
  );

  return {
    approvals: activeApprovals,
    pendingApprovals,
    loading: state.scope === cleanSessionId ? state.loading : true,
    error: state.scope === cleanSessionId ? state.error : null,
    refresh,
    resolve,
  };
}
