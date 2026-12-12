import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eraser,
  FolderOpen,
  Link2,
  Loader2,
  OctagonX,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Square,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  CanvasGlassSurface,
  GlassActionButton,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassInput,
  GlassSelect,
  RailPanel,
  useCanvasGlassScale,
  type GlassSelectOption,
} from '@/lib/glass';
import {
  attachCodegStream,
  codegRpc,
  subscribeCodegChannel,
  useCodegStatus,
} from '../../lib/codeg';
import type { CodegApprovalTicket } from '../../lib/types';
import {
  ApprovalCapsule,
  extractStringId,
  formatCodegError,
  isImeComposing,
  stopCanvasEvent,
  type CodegFriendlyError,
  type CodegNodeCommonProps,
} from './ApprovalCapsule';

export interface AcpAgentNodeProps extends CodegNodeCommonProps {
  /** 初始/受控选定的 Agent 类型标识（如 claude_code / codex / opencode / gemini） */
  agentId?: string;
  onAgentIdChange?: (agentId: string) => void;
  /** 从外部或连线注入的任务指令（与 wiredPrompt 协同） */
  initialPrompt?: string;
}

interface NormalizedAcpAgent {
  id: string;
  name: string;
  description: string;
  available: boolean;
  enabled: boolean;
  installedVersion: string | null;
  registryVersion: string | null;
}

interface AcpToolItem {
  id: string;
  name: string;
  status: 'running' | 'done' | 'error';
  summary: string;
}

interface AcpPermissionPrompt {
  requestId: string;
  title: string;
  detail?: string;
  optionIdAllow?: string;
  optionIdDeny?: string;
}

type AcpFeedEntry =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'thought'; text: string }
  | { id: string; kind: 'tool'; tool: AcpToolItem }
  | { id: string; kind: 'assistant'; text: string }
  | { id: string; kind: 'system'; text: string; tone?: 'info' | 'warn' | 'error' };

interface PendingApprovalAction {
  ticket: CodegApprovalTicket;
  retry: (ticketId: string) => Promise<void>;
}

const PREFERRED_AGENT_ORDER = [
  'claude_code',
  'claude',
  'codex',
  'opencode',
  'gemini',
  'gemini_cli',
  'cursor',
  'aider',
  'goose',
];

function normalizeAgents(raw: unknown): NormalizedAcpAgent[] {
  if (!Array.isArray(raw)) return [];
  const list: NormalizedAcpAgent[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawId =
      (typeof rec.agent_type === 'string' && rec.agent_type.trim()) ||
      (typeof rec.agentType === 'string' && rec.agentType.trim()) ||
      (typeof rec.id === 'string' && rec.id.trim()) ||
      '';
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);

    const name =
      (typeof rec.name === 'string' && rec.name.trim()) || rawId;
    const description =
      typeof rec.description === 'string' ? rec.description.trim() : '';
    const available = rec.available !== false;
    const enabled = rec.enabled !== false;
    const installedVersion =
      typeof rec.installed_version === 'string' && rec.installed_version.trim()
        ? rec.installed_version.trim()
        : typeof rec.installedVersion === 'string' && rec.installedVersion.trim()
          ? rec.installedVersion.trim()
          : null;
    const registryVersion =
      typeof rec.registry_version === 'string' && rec.registry_version.trim()
        ? rec.registry_version.trim()
        : typeof rec.registryVersion === 'string' && rec.registryVersion.trim()
          ? rec.registryVersion.trim()
          : null;

    list.push({
      id: rawId,
      name,
      description,
      available,
      enabled,
      installedVersion,
      registryVersion,
    });
  }

  return list.sort((a, b) => {
    const ai = PREFERRED_AGENT_ORDER.indexOf(a.id.toLowerCase());
    const bi = PREFERRED_AGENT_ORDER.indexOf(b.id.toLowerCase());
    const aRank = ai === -1 ? 999 : ai;
    const bRank = bi === -1 ? 999 : bi;
    if (aRank !== bRank) return aRank - bRank;
    if (a.available !== b.available) return a.available ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function readTextFromUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(readTextFromUnknown).filter(Boolean).join('\n');
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (typeof rec.delta === 'string') return rec.delta;
    if (typeof rec.content === 'string') return rec.content;
    if (rec.content) return readTextFromUnknown(rec.content);
    if (typeof rec.message === 'string') return rec.message;
  }
  return '';
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * 多 CLI Agent 协作指挥工程舱（精密轨道铆钉画廊 + WebGL2 Liquid Glass）：
 * - 外壳采用 `<RailPanel rivets>` 精密工程舱顶栏与 `1px border-rail` 结构边框；
 * - CLI Agent 选择器采用真液态玻璃拉丝弹窗 `<GlassSelect>`（彻底摒弃原生下拉框）；
 * - 工具调用正文块保持 `.flexoki-code-surface` 纸墨暗色高对比可读性；
 * - 完整保留连线任务注入、`attachCodegStream` 实时追踪、一键急停与下挂 `ApprovalCapsule`。
 */
export function AcpAgentNode({
  nodeId,
  sessionId,
  workingDir,
  onWorkingDirChange,
  wiredPrompt,
  initialPrompt,
  compact = false,
  zoom,
  moving = false,
  onClose,
  onStartDrag,
  className = '',
  agentId: controlledAgentId,
  onAgentIdChange,
}: AcpAgentNodeProps) {
  const effectiveSessionId = sessionId?.trim() || `acp:${nodeId}`;
  const incomingPrompt = (wiredPrompt ?? initialPrompt ?? '').trim();
  const canvasScale = useCanvasGlassScale();
  const effectiveZoom = typeof zoom === 'number' ? zoom : canvasScale.zoom;
  const effectiveMoving = Boolean(moving) || canvasScale.moving;
  const glassForceOff = canvasScale.glassOff ? true : undefined;

  const {
    status: bridgeStatus,
    refresh: refreshBridgeStatus,
    start: startBridge,
    emergencyStop: triggerEmergencyStop,
  } = useCodegStatus(15_000);

  const [dirInput, setDirInput] = useState(workingDir);
  const [wakingEngine, setWakingEngine] = useState(false);

  const [agents, setAgents] = useState<NormalizedAcpAgent[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(
    controlledAgentId?.trim() || '',
  );

  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [connectedMeta, setConnectedMeta] = useState<{
    agentId: string;
    workingDir: string;
  } | null>(null);

  const [promptInput, setPromptInput] = useState(incomingPrompt);
  const [lastAppliedWire, setLastAppliedWire] = useState(incomingPrompt);
  const [pendingWireBanner, setPendingWireBanner] = useState<string | null>(null);

  const [feed, setFeed] = useState<AcpFeedEntry[]>([]);
  const [thoughtExpanded, setThoughtExpanded] = useState<Record<string, boolean>>(
    {},
  );
  const [isRunning, setIsRunning] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [emergencyBusy, setEmergencyBusy] = useState(false);

  const [errorInfo, setErrorInfo] = useState<CodegFriendlyError | null>(null);
  const [missingCliNotice, setMissingCliNotice] = useState<{
    agentName: string;
    detail: string;
  } | null>(null);
  const [pendingApproval, setPendingApproval] =
    useState<PendingApprovalAction | null>(null);
  const [pendingPermission, setPendingPermission] =
    useState<AcpPermissionPrompt | null>(null);

  const mountedRef = useRef(true);
  const agentsFetchedRef = useRef(false);
  const lastSeqRef = useRef(0);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const scrollBoxRef = useRef<HTMLDivElement | null>(null);
  const connectionIdRef = useRef<string | null>(connectionId);
  const pendingApprovalRef = useRef<PendingApprovalAction | null>(null);
  connectionIdRef.current = connectionId;

  const updatePendingApproval = useCallback(
    (next: PendingApprovalAction | null) => {
      pendingApprovalRef.current = next;
      setPendingApproval(next);
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDirInput(workingDir);
  }, [workingDir]);

  useEffect(() => {
    if (controlledAgentId && controlledAgentId.trim()) {
      setSelectedAgentId(controlledAgentId.trim());
    }
  }, [controlledAgentId]);

  // 连线注入 prompt 时：输入框为空则直接带入，有草稿则以温和胶囊提示一键填入
  useEffect(() => {
    if (!incomingPrompt || incomingPrompt === lastAppliedWire) return;
    setLastAppliedWire(incomingPrompt);
    setPromptInput((prev) => {
      if (!prev.trim()) {
        setPendingWireBanner(null);
        return incomingPrompt;
      }
      setPendingWireBanner(incomingPrompt);
      return prev;
    });
  }, [incomingPrompt, lastAppliedWire]);

  // 仅当用户在底部附近时平滑跟随新消息
  useEffect(() => {
    const box = scrollBoxRef.current;
    if (!box) return;
    const distanceFromBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
    if (distanceFromBottom < 120) {
      feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [feed]);

  const commitWorkingDir = useCallback(
    (raw: string): string => {
      const trimmed = raw.trim();
      if (trimmed !== workingDir) {
        onWorkingDirChange?.(trimmed);
      }
      return trimmed;
    },
    [workingDir, onWorkingDirChange],
  );

  const selectAgent = useCallback(
    (id: string) => {
      setSelectedAgentId(id);
      setMissingCliNotice(null);
      setErrorInfo(null);
      onAgentIdChange?.(id);
    },
    [onAgentIdChange],
  );

  const loadAgents = useCallback(
    async (allowAutoWake = false): Promise<NormalizedAcpAgent[]> => {
      setAgentsLoading(true);
      try {
        const st = await refreshBridgeStatus();
        if (!mountedRef.current) return [];
        if (st && st.state === 'stopped' && !allowAutoWake) {
          setAgentsLoading(false);
          return [];
        }
        const res = await codegRpc<unknown[]>('acp_list_agents', undefined, {
          sessionId: effectiveSessionId,
        });
        if (!mountedRef.current) return [];
        if (!res.ok) {
          setErrorInfo(formatCodegError(res));
          return [];
        }
        const normalized = normalizeAgents(res.data);
        agentsFetchedRef.current = true;
        setAgents(normalized);
        setErrorInfo(null);
        setSelectedAgentId((prev) => {
          if (prev && normalized.some((a) => a.id === prev)) return prev;
          const firstReady =
            normalized.find((a) => a.enabled && a.available) ?? normalized[0];
          const next = firstReady?.id ?? '';
          if (next) onAgentIdChange?.(next);
          return next;
        });
        void refreshBridgeStatus();
        return normalized;
      } catch (err) {
        if (mountedRef.current) {
          setErrorInfo(
            formatCodegError(err instanceof Error ? err.message : String(err)),
          );
        }
        return [];
      } finally {
        if (mountedRef.current) setAgentsLoading(false);
      }
    },
    [effectiveSessionId, onAgentIdChange, refreshBridgeStatus],
  );

  useEffect(() => {
    if (bridgeStatus?.state === 'ready' && !agentsFetchedRef.current) {
      void loadAgents(false);
    }
  }, [bridgeStatus?.state, loadAgents]);

  const handleWakeEngine = useCallback(async () => {
    if (wakingEngine) return;
    setWakingEngine(true);
    setErrorInfo(null);
    try {
      const st = await startBridge();
      if (!mountedRef.current) return;
      if (st.state === 'ready') {
        await loadAgents(true);
      } else {
        setErrorInfo(formatCodegError(st.lastError || 'Codeg 引擎启动失败'));
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorInfo(
          formatCodegError(err instanceof Error ? err.message : String(err)),
        );
      }
    } finally {
      if (mountedRef.current) setWakingEngine(false);
    }
  }, [wakingEngine, startBridge, loadAgents]);

  // 解析单条 ACP 事件并并入实时流
  const applyAcpEvent = useCallback((rawEvent: Record<string, unknown>) => {
    const inner =
      rawEvent.event && typeof rawEvent.event === 'object'
        ? (rawEvent.event as Record<string, unknown>)
        : rawEvent.payload && typeof rawEvent.payload === 'object'
          ? (rawEvent.payload as Record<string, unknown>)
          : rawEvent;

    const seqCandidate =
      typeof rawEvent.seq === 'number'
        ? rawEvent.seq
        : typeof inner.seq === 'number'
          ? inner.seq
          : null;
    if (seqCandidate !== null) {
      if (seqCandidate <= lastSeqRef.current) return;
      lastSeqRef.current = seqCandidate;
    }

    const frameType = typeof rawEvent.type === 'string' ? rawEvent.type : '';
    if (frameType === 'pong') return;
    if (frameType === 'detached') {
      const reason =
        typeof rawEvent.reason === 'string' ? rawEvent.reason : 'disconnected';
      setIsRunning(false);
      if (reason === 'connection_gone') {
        setConnectionId(null);
        setConnectedMeta(null);
      }
      return;
    }

    if (Array.isArray(rawEvent.events)) {
      for (const ev of rawEvent.events) {
        if (ev && typeof ev === 'object') {
          applyAcpEvent(ev as Record<string, unknown>);
        }
      }
      return;
    }

    const kind = String(
      inner.kind ?? inner.type ?? inner.update_type ?? inner.sessionUpdate ?? '',
    ).toLowerCase();

    if (
      kind.includes('permission') &&
      (typeof inner.request_id === 'string' || typeof inner.requestId === 'string')
    ) {
      const reqId = String(inner.requestId ?? inner.request_id);
      const title =
        readTextFromUnknown(inner.title ?? inner.tool_call ?? inner.summary) ||
        'Agent 请求执行敏感工具';
      const detail = readTextFromUnknown(inner.detail ?? inner.description ?? inner.input);
      setPendingPermission({
        requestId: reqId,
        title,
        detail: detail || undefined,
      });
      return;
    }

    if (kind.includes('thought') || kind.includes('reason')) {
      const text = readTextFromUnknown(inner.content ?? inner.text ?? inner.delta);
      if (!text) return;
      setFeed((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.kind === 'thought') {
          return [...prev.slice(0, -1), { ...last, text: last.text + text }];
        }
        return [...prev, { id: uid('thought'), kind: 'thought', text }];
      });
      return;
    }

    if (kind.includes('tool')) {
      const toolId = String(
        inner.tool_call_id ?? inner.toolCallId ?? inner.call_id ?? inner.id ?? uid('tool'),
      );
      const toolName = String(
        inner.title ?? inner.name ?? inner.tool_name ?? inner.tool ?? '工具调用',
      );
      const rawStatus = String(inner.status ?? '').toLowerCase();
      const status: AcpToolItem['status'] =
        rawStatus.includes('err') || rawStatus.includes('fail')
          ? 'error'
          : rawStatus.includes('comp') ||
              rawStatus.includes('done') ||
              rawStatus.includes('ok') ||
              kind.includes('result')
            ? 'done'
            : 'running';
      const summary =
        readTextFromUnknown(
          inner.output ?? inner.result ?? inner.rawOutput ?? inner.rawInput ?? inner.content ?? inner.args,
        ).slice(0, 320);

      setFeed((prev) => {
        const idx = prev.findIndex(
          (e) => e.kind === 'tool' && e.tool.id === toolId,
        );
        if (idx >= 0) {
          const existing = prev[idx] as Extract<AcpFeedEntry, { kind: 'tool' }>;
          const updated: AcpFeedEntry = {
            ...existing,
            tool: {
              ...existing.tool,
              name: toolName || existing.tool.name,
              status,
              summary: summary || existing.tool.summary,
            },
          };
          return [...prev.slice(0, idx), updated, ...prev.slice(idx + 1)];
        }
        return [
          ...prev,
          {
            id: uid('tool-entry'),
            kind: 'tool',
            tool: { id: toolId, name: toolName, status, summary },
          },
        ];
      });
      return;
    }

    if (
      kind.includes('complete') ||
      kind.includes('done') ||
      kind.includes('finish') ||
      kind === 'idle' ||
      kind === 'turn_end'
    ) {
      setIsRunning(false);
      return;
    }

    if (kind.includes('error') || kind === 'failed') {
      setIsRunning(false);
      const msg =
        readTextFromUnknown(inner.error ?? inner.message ?? inner.detail) ||
        'Agent 执行发生错误';
      setFeed((prev) => [
        ...prev,
        { id: uid('sys'), kind: 'system', text: msg.slice(0, 240), tone: 'error' },
      ]);
      return;
    }

    const chunk = readTextFromUnknown(
      inner.content ?? inner.delta ?? inner.text ?? inner.message,
    );
    if (chunk) {
      setFeed((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.kind === 'assistant') {
          return [...prev.slice(0, -1), { ...last, text: last.text + chunk }];
        }
        return [...prev, { id: uid('asst'), kind: 'assistant', text: chunk }];
      });
    }
  }, []);

  // 订阅当前 ACP 连接的 WebEventStream + 广播频道兜底，卸载彻底释放
  useEffect(() => {
    if (!connectionId) return;
    lastSeqRef.current = 0;

    const detachStream = attachCodegStream({
      connectionId,
      sinceSeq: 0,
      onEvent: (frame) => {
        if (!mountedRef.current || connectionIdRef.current !== connectionId) return;
        applyAcpEvent(frame);
      },
    });

    const unsubChannels = subscribeCodegChannel(
      ['acp://event', `acp://event/${connectionId}`],
      (frame) => {
        if (!mountedRef.current || connectionIdRef.current !== connectionId) return;
        const payload = frame.payload;
        if (!payload || typeof payload !== 'object') return;
        const rec = payload as Record<string, unknown>;
        const targetConn =
          (typeof rec.connection_id === 'string' && rec.connection_id) ||
          (typeof rec.connectionId === 'string' && rec.connectionId) ||
          null;
        if (targetConn && targetConn !== connectionId) return;
        applyAcpEvent(rec);
      },
    );

    return () => {
      detachStream();
      unsubChannels();
    };
  }, [connectionId, applyAcpEvent]);

  const activeAgent = useMemo(
    () => agents.find((a) => a.id === selectedAgentId) ?? null,
    [agents, selectedAgentId],
  );

  const agentSelectOptions = useMemo<GlassSelectOption[]>(() => {
    return agents.map((agent) => ({
      value: agent.id,
      label: (
        <span className="inline-flex items-center gap-2">
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{
              backgroundColor: agent.installedVersion
                ? '#879A39'
                : agent.available
                  ? '#3AA99F'
                  : '#878580',
            }}
          />
          <span>{agent.name}</span>
          {agent.installedVersion && (
            <span className="font-mono text-[10.5px] opacity-60">
              {agent.installedVersion}
            </span>
          )}
        </span>
      ),
      disabled: !agent.enabled,
    }));
  }, [agents]);

  // 发送指令至已选 ACP Agent（必要时先连 acp_connect，再发 acp_prompt，完整支持 409 审批自动续跑）
  const dispatchPrompt = useCallback(
    async (
      promptText: string,
      opts?: {
        connectTicketId?: string;
        promptTicketId?: string;
        existingConnId?: string;
        alreadyAppendedUser?: boolean;
      },
    ) => {
      const cleanPrompt = promptText.trim();
      const targetDir = commitWorkingDir(dirInput);
      if (!cleanPrompt) return;
      if (
        !opts?.connectTicketId &&
        !opts?.promptTicketId &&
        pendingApprovalRef.current
      ) {
        return;
      }

      if (!targetDir) {
        setErrorInfo({
          kind: 'general',
          title: '请先指定外部项目目录',
          detail: '输入外部仓库路径（例如 D:\\Projects\\app）后再派发任务。',
        });
        return;
      }

      let agentType = selectedAgentId || agents[0]?.id;
      if (!agentType) {
        const discovered = await loadAgents(true);
        if (!mountedRef.current) return;
        const picked =
          discovered.find((a) => a.enabled && a.available) ?? discovered[0];
        agentType = picked?.id ?? '';
      }
      if (!agentType) {
        setErrorInfo({
          kind: 'cli_missing',
          title: '尚未发现可用的 CLI Agent',
          detail: '请检查本机是否安装了 Claude Code / Codex / OpenCode / Gemini CLI。',
        });
        return;
      }

      setErrorInfo(null);
      setMissingCliNotice(null);

      if (!opts?.alreadyAppendedUser) {
        setFeed((prev) => [
          ...prev,
          { id: uid('user'), kind: 'user', text: cleanPrompt },
        ]);
        setPromptInput('');
      }

      let connId =
        opts?.existingConnId ??
        (connectedMeta &&
        connectedMeta.agentId === agentType &&
        connectedMeta.workingDir === targetDir
          ? connectionIdRef.current
          : null);

      if (!connId) {
        setIsConnecting(true);
        const connRes = await codegRpc<
          string | { connectionId?: string; connection_id?: string; id?: string }
        >(
          'acp_connect',
          { agentType, workingDir: targetDir },
          {
            sessionId: effectiveSessionId,
            ...(opts?.connectTicketId
              ? { approvalTicketId: opts.connectTicketId }
              : {}),
          },
        );
        if (!mountedRef.current) return;
        setIsConnecting(false);

        if (connRes.status === 409 && connRes.approvalRequired) {
          const ticket = connRes.approvalRequired;
          updatePendingApproval({
            ticket,
            retry: async (approvedId) => {
              updatePendingApproval(null);
              await dispatchPrompt(cleanPrompt, {
                connectTicketId: approvedId,
                alreadyAppendedUser: true,
              });
            },
          });
          return;
        }

        if (!connRes.ok) {
          const friendly = formatCodegError(connRes);
          if (friendly.kind === 'cli_missing') {
            setMissingCliNotice({
              agentName: activeAgent?.name ?? agentType,
              detail: connRes.error || friendly.detail,
            });
          } else {
            setErrorInfo(friendly);
          }
          return;
        }

        connId = extractStringId(connRes.data, [
          'connectionId',
          'connection_id',
          'id',
        ]);
        if (!connId) {
          setErrorInfo({
            kind: 'general',
            title: '未能建立 Agent 会话连接',
            detail: '引擎未返回有效的 connectionId，请重试。',
          });
          return;
        }

        setConnectionId(connId);
        setConnectedMeta({ agentId: agentType, workingDir: targetDir });
      }

      setIsRunning(true);
      const promptRes = await codegRpc(
        'acp_prompt',
        {
          connectionId: connId,
          blocks: [{ type: 'text', text: cleanPrompt }],
        },
        {
          sessionId: effectiveSessionId,
          ...(opts?.promptTicketId
            ? { approvalTicketId: opts.promptTicketId }
            : {}),
        },
      );
      if (!mountedRef.current) return;

      if (promptRes.status === 409 && promptRes.approvalRequired) {
        setIsRunning(false);
        const ticket = promptRes.approvalRequired;
        const capturedConnId = connId;
        updatePendingApproval({
          ticket,
          retry: async (approvedId) => {
            updatePendingApproval(null);
            await dispatchPrompt(cleanPrompt, {
              existingConnId: capturedConnId,
              promptTicketId: approvedId,
              alreadyAppendedUser: true,
            });
          },
        });
        return;
      }

      if (!promptRes.ok) {
        setIsRunning(false);
        const friendly = formatCodegError(promptRes);
        if (friendly.kind === 'cli_missing') {
          setMissingCliNotice({
            agentName: activeAgent?.name ?? agentType,
            detail: promptRes.error || friendly.detail,
          });
        } else {
          setErrorInfo(friendly);
        }
        return;
      }

      if (promptRes.data && typeof promptRes.data === 'object') {
        const text = readTextFromUnknown(promptRes.data);
        if (text) {
          setFeed((prev) => [
            ...prev,
            { id: uid('asst'), kind: 'assistant', text },
          ]);
          setIsRunning(false);
        }
      }
    },
    [
      activeAgent?.name,
      agents,
      commitWorkingDir,
      connectedMeta,
      dirInput,
      effectiveSessionId,
      loadAgents,
      selectedAgentId,
      updatePendingApproval,
    ],
  );

  // 停止当前 Agent 回合（acp_cancel）
  const handleCancelRun = useCallback(
    async (approvalTicketId?: string) => {
      const cid = connectionIdRef.current;
      if (!cid) {
        setIsRunning(false);
        return;
      }
      const res = await codegRpc(
        'acp_cancel',
        { connectionId: cid },
        {
          sessionId: effectiveSessionId,
          ...(approvalTicketId ? { approvalTicketId } : {}),
        },
      );
      if (!mountedRef.current) return;

      if (res.status === 409 && res.approvalRequired) {
        const ticket = res.approvalRequired;
        updatePendingApproval({
          ticket,
          retry: async (approvedId) => {
            updatePendingApproval(null);
            await handleCancelRun(approvedId);
          },
        });
        return;
      }

      setIsRunning(false);
      setFeed((prev) => [
        ...prev,
        { id: uid('sys'), kind: 'system', text: '已向 Agent 发送停止指令', tone: 'info' },
      ]);
    },
    [effectiveSessionId, updatePendingApproval],
  );

  // 响应 ACP 原生工具权限请求
  const handleRespondPermission = useCallback(
    async (approved: boolean, approvalTicketId?: string) => {
      const perm = pendingPermission;
      const cid = connectionIdRef.current;
      if (!perm || !cid) return;
      const res = await codegRpc(
        'acp_respond_permission',
        {
          connectionId: cid,
          requestId: perm.requestId,
          approved,
          ...(approved && perm.optionIdAllow
            ? { optionId: perm.optionIdAllow }
            : !approved && perm.optionIdDeny
              ? { optionId: perm.optionIdDeny }
              : {}),
        },
        {
          sessionId: effectiveSessionId,
          ...(approvalTicketId ? { approvalTicketId } : {}),
        },
      );
      if (!mountedRef.current) return;

      if (res.status === 409 && res.approvalRequired) {
        const ticket = res.approvalRequired;
        updatePendingApproval({
          ticket,
          retry: async (approvedId) => {
            updatePendingApproval(null);
            await handleRespondPermission(approved, approvedId);
          },
        });
        return;
      }

      setPendingPermission(null);
    },
    [effectiveSessionId, pendingPermission, updatePendingApproval],
  );

  // 全局急停
  const handleEmergencyStop = useCallback(async () => {
    if (emergencyBusy) return;
    setEmergencyBusy(true);
    updatePendingApproval(null);
    setPendingPermission(null);
    try {
      await triggerEmergencyStop();
      if (!mountedRef.current) return;
      setIsRunning(false);
      setIsConnecting(false);
      setConnectionId(null);
      setConnectedMeta(null);
      setFeed((prev) => [
        ...prev,
        {
          id: uid('sys'),
          kind: 'system',
          text: '已执行全局急停，所有运行中的 Agent 与终端已终止。',
          tone: 'warn',
        },
      ]);
    } catch (err) {
      if (mountedRef.current) {
        setErrorInfo(
          formatCodegError(err instanceof Error ? err.message : String(err)),
        );
      }
    } finally {
      if (mountedRef.current) setEmergencyBusy(false);
    }
  }, [emergencyBusy, triggerEmergencyStop, updatePendingApproval]);

  const engineStopped = bridgeStatus?.state === 'stopped';
  const statusLabel = isConnecting
    ? '连接中'
    : isRunning
      ? '协作中'
      : connectionId
        ? '已就绪'
        : engineStopped
          ? '休眠态'
          : '待命';

  const statusBadgeClass =
    isRunning || isConnecting
      ? '!bg-[#3AA99F]'
      : connectionId
        ? '!bg-[#879A39]'
        : '!bg-neutral-700 dark:!bg-neutral-600';

  return (
    <CanvasGlassSurface
      zoom={effectiveZoom}
      moving={effectiveMoving}
      forceOff={glassForceOff}
      data-codeg-node="acp"
      data-node-id={nodeId}
      onWheel={stopCanvasEvent}
      className={`relative flex h-full w-full flex-col overflow-visible ${className}`}
    >
      <RailPanel
        rivets
        padded={false}
        elevated
        className="flex min-h-0 flex-1 flex-col overflow-visible"
        bodyClassName="flex min-h-0 flex-1 flex-col"
      >
        {/* 精密轨道顶栏（承接唯一画布拖动手柄） */}
        <div
          onPointerDown={onStartDrag}
          className={`flex shrink-0 items-center justify-between gap-2 border-b border-rail ${
            onStartDrag ? 'cursor-grab active:cursor-grabbing' : ''
          } ${compact ? 'px-3 py-2' : 'px-3.5 py-2.5'}`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="flex h-6 w-6 shrink-0 items-center justify-center border border-rail"
              style={{
                backgroundColor: '#1C1B1A',
                color: '#3AA99F',
              }}
            >
              <Bot className="h-3.5 w-3.5" />
            </span>
            <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              多 Agent 协作舱
            </span>
            <GlassBadge
              speed={isRunning || isConnecting ? 0.6 : 0.25}
              tint={0.82}
              className={`!h-[20px] !w-[64px] shrink-0 !text-[10.5px] ${statusBadgeClass}`}
            >
              {statusLabel}
            </GlassBadge>
          </div>

          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            onMouseDown={stopCanvasEvent}
            className="flex shrink-0 items-center gap-1"
          >
            <GlassButtonGroup
              size="sm"
              material="clear"
              aria-label="多 Agent 协作舱控制"
              className="!p-0.5"
            >
              {engineStopped ? (
                <GlassButtonGroupItem
                  disabled={wakingEngine}
                  onClick={() => void handleWakeEngine()}
                  title="唤醒本地 Codeg 引擎"
                  className="!h-6.5 !px-2 !text-[11px] text-[var(--accent-blue)]"
                >
                  {wakingEngine ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Zap className="h-3 w-3" />
                  )}
                  <span>唤醒</span>
                </GlassButtonGroupItem>
              ) : (
                <GlassButtonGroupItem
                  disabled={agentsLoading}
                  onClick={() => void loadAgents(true)}
                  title="重新扫描本机 CLI Agent"
                  aria-label="刷新 Agent 列表"
                  className="!h-6.5 !min-w-6.5 !px-1.5"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${agentsLoading ? 'animate-spin' : ''}`}
                  />
                </GlassButtonGroupItem>
              )}

              {feed.length > 0 && (
                <GlassButtonGroupItem
                  onClick={() => setFeed([])}
                  title="清空当前输出记录"
                  aria-label="清空记录"
                  className="!h-6.5 !min-w-6.5 !px-1.5"
                >
                  <Eraser className="h-3 w-3" />
                </GlassButtonGroupItem>
              )}

              <GlassButtonGroupSeparator />

              <GlassButtonGroupItem
                disabled={emergencyBusy}
                onClick={() => void handleEmergencyStop()}
                title="立即中止全部 Codeg 任务与审批"
                className="!h-6.5 !px-2 !text-[11px] text-[#D14D41]"
              >
                {emergencyBusy ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <OctagonX className="h-3 w-3" />
                )}
                <span>急停</span>
              </GlassButtonGroupItem>

              {onClose && (
                <GlassButtonGroupItem
                  onClick={onClose}
                  title="移除此协作卡"
                  aria-label="移除此协作卡"
                  className="!h-6.5 !min-w-6.5 !px-1.5"
                >
                  <X className="h-3.5 w-3.5" />
                </GlassButtonGroupItem>
              )}
            </GlassButtonGroup>
          </div>
        </div>

        {/* 外部目录栏 + 拉丝液态玻璃 CLI Agent 选择器（零原生 select） */}
        <div
          data-no-canvas-drag="true"
          onPointerDown={stopCanvasEvent}
          onMouseDown={stopCanvasEvent}
          className={`flex shrink-0 flex-wrap items-center gap-2 border-b border-rail bg-[var(--bg-subtle)] ${
            compact ? 'px-3 py-1.5' : 'px-3.5 py-2'
          }`}
        >
          <div className="min-w-[160px] flex-1">
            <GlassInput
              size="sm"
              clearable={false}
              start={<FolderOpen className="h-3.5 w-3.5" />}
              value={dirInput}
              onValueChange={(next) => setDirInput(next)}
              onBlur={() => commitWorkingDir(dirInput)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitWorkingDir(dirInput);
                }
              }}
              aria-label="外部项目路径"
              placeholder="输入外部项目路径，例如 D:\Projects\my-repo"
              className="!h-8 !w-full font-mono !text-[12px]"
            />
          </div>

          {agentsLoading && agents.length === 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 px-2 text-[11.5px] text-[var(--text-tertiary)]">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>识别 CLI…</span>
            </span>
          ) : agents.length > 0 ? (
            <GlassSelect
              label="Agent"
              tempo="quick"
              placeholder="选择 CLI Agent"
              value={selectedAgentId || null}
              onValueChange={(next) => {
                if (next) selectAgent(next);
              }}
              options={agentSelectOptions}
              className="!w-auto !flex-row !items-center !gap-1.5 [&>:first-child]:shrink-0 [&>:first-child]:!text-[11px] [&>:first-child]:!font-medium [&>:first-child]:!text-[var(--text-tertiary)] [&>[data-glass-host]]:!h-8 [&>[data-glass-host]]:!min-w-[144px] [&>[data-glass-host]]:!px-3 [&>[data-glass-host]]:!text-[12px]"
            />
          ) : (
            <GlassButton
              size="sm"
              material="clear"
              disabled={wakingEngine}
              onClick={() => void handleWakeEngine()}
              className="!h-8 !px-3 !text-[11.5px]"
            >
              {engineStopped ? '唤醒并扫描 CLI' : '扫描 CLI 列表'}
            </GlassButton>
          )}
        </div>

        {/* 安全护栏 403 / 通用异常横幅 */}
        {errorInfo && (
          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            className="flex shrink-0 items-start gap-2 border-b border-rail px-3.5 py-2 text-[12px]"
            style={{
              backgroundColor:
                errorInfo.kind === 'path_forbidden'
                  ? 'rgba(180, 105, 14, 0.1)'
                  : 'rgba(191, 54, 44, 0.09)',
              color:
                errorInfo.kind === 'path_forbidden'
                  ? 'var(--color-warning, var(--status-warn, #b4690e))'
                  : 'var(--color-danger, var(--status-danger, #bf362c))',
            }}
          >
            {errorInfo.kind === 'path_forbidden' ? (
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              <div className="font-medium">{errorInfo.title}</div>
              <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                {errorInfo.detail}
              </div>
            </div>
            <GlassButton
              size="sm"
              material="clear"
              pull={false}
              onClick={() => setErrorInfo(null)}
              aria-label="关闭提示"
              className="!h-6 !w-6 !px-0"
            >
              <X className="h-3.5 w-3.5" />
            </GlassButton>
          </div>
        )}

        {/* 主协作流区域 */}
        <div
          ref={scrollBoxRef}
          data-no-canvas-drag="true"
          onPointerDown={stopCanvasEvent}
          onMouseDown={stopCanvasEvent}
          onWheel={stopCanvasEvent}
          className="porcelain-scroll min-h-[160px] flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3"
        >
          {/* 未安装/未登录 CLI 优雅空态引导卡 */}
          {missingCliNotice && (
            <div className="border border-rail bg-[var(--bg-subtle)] p-3.5">
              <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--text-primary)]">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--status-warn)]" />
                <span>「{missingCliNotice.agentName}」尚未在本机安装或登录</span>
              </div>
              <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                在画布终端卡中完成该 CLI 的安装与登录后即可直接调度；也可以在上方选择器立即切换其他已就绪的 Agent。
              </p>
              <div className="mt-2 border border-rail bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-tertiary)]">
                {missingCliNotice.detail.slice(0, 180)}
              </div>
            </div>
          )}

          {/* 空流引导 */}
          {feed.length === 0 && !missingCliNotice && (
            <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-2 px-4 text-center">
              <div className="flex h-9 w-9 items-center justify-center border border-rail bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                <Sparkles className="h-4 w-4" />
              </div>
              <p className="text-[12.5px] font-medium text-[var(--text-primary)]">
                {activeAgent
                  ? `已选定 ${activeAgent.name}，随时可下达工程任务`
                  : '选择 CLI Agent 并指定外部项目目录即可开工'}
              </p>
              <p className="max-w-[280px] text-[11.5px] text-[var(--text-tertiary)]">
                支持把画布上的草图、便签或记忆卡拉线连进来，直接组装任务指令并实时流式追踪工具调用。
              </p>
            </div>
          )}

          {/* 实时流条目 */}
          {feed.map((entry) => {
            if (entry.kind === 'user') {
              return (
                <div key={entry.id} className="msg-enter flex justify-end">
                  <div className="selectable max-w-[88%] border border-rail bg-[var(--bg-subtle)] px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
                    {entry.text}
                  </div>
                </div>
              );
            }

            if (entry.kind === 'thought') {
              const open = Boolean(thoughtExpanded[entry.id]);
              return (
                <div
                  key={entry.id}
                  className="msg-enter border border-rail bg-[var(--bg-subtle)]/70 px-2.5 py-1.5"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setThoughtExpanded((prev) => ({
                        ...prev,
                        [entry.id]: !open,
                      }))
                    }
                    className="flex w-full items-center gap-1.5 text-left text-[11.5px] font-medium text-[var(--text-secondary)]"
                  >
                    {open ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>思考过程</span>
                    <span className="tabular-nums ml-auto text-[10.5px] text-[var(--text-tertiary)]">
                      {entry.text.length} 字
                    </span>
                  </button>
                  {open && (
                    <div className="selectable mt-1.5 border-t border-rail pt-1.5 text-[11.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
                      {entry.text}
                    </div>
                  )}
                </div>
              );
            }

            if (entry.kind === 'tool') {
              const { tool } = entry;
              return (
                <div
                  key={entry.id}
                  className="msg-enter flexoki-code-surface overflow-hidden rounded-lg px-3 py-2 text-[11.5px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Wrench
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: '#3AA99F' }}
                      />
                      <span className="truncate font-mono font-medium">
                        {tool.name}
                      </span>
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px]">
                      {tool.status === 'running' ? (
                        <>
                          <Loader2
                            className="h-3 w-3 animate-spin"
                            style={{ color: '#DA702C' }}
                          />
                          <span style={{ color: '#DA702C' }}>执行中</span>
                        </>
                      ) : tool.status === 'error' ? (
                        <span style={{ color: '#D14D41' }}>失败</span>
                      ) : (
                        <>
                          <CheckCircle2
                            className="h-3 w-3"
                            style={{ color: '#879A39' }}
                          />
                          <span style={{ color: '#879A39' }}>完成</span>
                        </>
                      )}
                    </span>
                  </div>
                  {tool.summary && (
                    <pre
                      className="flexoki-scroll selectable mt-1.5 max-h-24 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap"
                      style={{ color: '#878580' }}
                    >
                      {tool.summary}
                    </pre>
                  )}
                </div>
              );
            }

            if (entry.kind === 'system') {
              return (
                <div
                  key={entry.id}
                  className="msg-enter border border-rail px-2.5 py-1.5 text-[11.5px]"
                  style={{
                    backgroundColor:
                      entry.tone === 'error'
                        ? 'rgba(191, 54, 44, 0.09)'
                        : entry.tone === 'warn'
                          ? 'rgba(180, 105, 14, 0.09)'
                          : 'var(--bg-subtle)',
                    color:
                      entry.tone === 'error'
                        ? 'var(--color-danger, var(--status-danger, #bf362c))'
                        : entry.tone === 'warn'
                          ? 'var(--color-warning, var(--status-warn, #b4690e))'
                          : 'var(--text-secondary)',
                  }}
                >
                  {entry.text}
                </div>
              );
            }

            return (
              <div
                key={entry.id}
                className="msg-enter selectable text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]"
              >
                {entry.text}
              </div>
            );
          })}

          {/* ACP 原生权限请求内联确认卡 */}
          {pendingPermission && (
            <div className="msg-enter border border-rail bg-[rgba(180,105,14,0.09)] p-3">
              <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                {pendingPermission.title}
              </div>
              {pendingPermission.detail && (
                <div className="mt-1 font-mono text-[11px] text-[var(--text-secondary)]">
                  {pendingPermission.detail.slice(0, 200)}
                </div>
              )}
              <div className="mt-2.5 flex items-center gap-2">
                <GlassButtonGroup size="sm" material="clear" aria-label="工具执行确认" className="!p-0.5">
                  <GlassButtonGroupItem
                    onClick={() => void handleRespondPermission(true)}
                    className="!h-7 !px-3 !text-[11.5px] font-semibold"
                  >
                    允许执行
                  </GlassButtonGroupItem>
                  <GlassButtonGroupSeparator />
                  <GlassButtonGroupItem
                    onClick={() => void handleRespondPermission(false)}
                    className="!h-7 !px-3 !text-[11.5px] text-[var(--status-danger)]"
                  >
                    拒绝
                  </GlassButtonGroupItem>
                </GlassButtonGroup>
              </div>
            </div>
          )}

          <div ref={feedEndRef} />
        </div>

        {/* 连线新任务提示条（避免覆盖用户正在编写的草稿） */}
        {pendingWireBanner && (
          <div
            data-no-canvas-drag="true"
            onPointerDown={stopCanvasEvent}
            className="flex shrink-0 items-center justify-between gap-2 border-t border-rail bg-[var(--accent-blue-soft)] px-3.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <Link2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
              <span className="truncate">连线新任务：{pendingWireBanner}</span>
            </div>
            <GlassButtonGroup size="sm" material="clear" aria-label="连线任务操作" className="!p-0.5">
              <GlassButtonGroupItem
                onClick={() => {
                  setPromptInput(pendingWireBanner);
                  setPendingWireBanner(null);
                }}
                className="!h-6 !px-2 !text-[11px]"
              >
                填入
              </GlassButtonGroupItem>
              <GlassButtonGroupItem
                onClick={() => setPendingWireBanner(null)}
                aria-label="忽略连线任务"
                className="!h-6 !min-w-6 !px-1"
              >
                <X className="h-3 w-3" />
              </GlassButtonGroupItem>
            </GlassButtonGroup>
          </div>
        )}

        {/* 底部任务输入框（完整 IME 选词保护 + 液态玻璃水滴派发按钮） */}
        <div
          data-no-canvas-drag="true"
          onPointerDown={stopCanvasEvent}
          onMouseDown={stopCanvasEvent}
          className="flex shrink-0 items-end gap-2 border-t border-rail bg-[var(--bg-surface)] px-3 py-2.5"
        >
          <textarea
            rows={compact ? 1 : 2}
            value={promptInput}
            onChange={(e) => setPromptInput(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (!isRunning && !isConnecting && promptInput.trim()) {
                  void dispatchPrompt(promptInput);
                }
              }
            }}
            placeholder={
              activeAgent
                ? `给 ${activeAgent.name} 下达任务，Enter 发送…`
                : '输入要交给 CLI Agent 的开发任务…'
            }
            className="porcelain-scroll selectable max-h-28 min-h-[34px] flex-1 resize-none border border-rail bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[13px] leading-snug text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
          />

          {isRunning ? (
            <GlassButton
              size="sm"
              material="clear"
              icon={<Square className="h-3 w-3 fill-current" />}
              iconPosition="start"
              onClick={() => void handleCancelRun()}
              title="停止当前 Agent 回合"
              className="shrink-0 text-[var(--status-danger)]"
            >
              停止
            </GlassButton>
          ) : (
            <GlassActionButton
              size="sm"
              material="tinted"
              resetAfter={850}
              pendingLabel="派发中"
              successLabel="已派发"
              disabled={isConnecting || !promptInput.trim()}
              onAction={() => dispatchPrompt(promptInput)}
              title="发送任务（Enter）"
              className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
            >
              派发
            </GlassActionButton>
          )}
        </div>
      </RailPanel>

      {/* 下挂页内 Liquid Glass 审批胶囊（脱离卡片高度流轻浮于节点正下方，不压扁内容区） */}
      <ApprovalCapsule
        ticket={pendingApproval?.ticket ?? null}
        compact={compact}
        origin="top"
        className="absolute top-full right-0 left-0 z-40 mt-2"
        onApproved={(ticketId) => pendingApproval?.retry(ticketId)}
        onDenied={() => {
          updatePendingApproval(null);
          setIsRunning(false);
          setIsConnecting(false);
          setFeed((prev) => [
            ...prev,
            {
              id: uid('sys'),
              kind: 'system',
              text: '已拒绝本次 Agent 执行请求。',
              tone: 'info',
            },
          ]);
        }}
        onDismiss={() => updatePendingApproval(null)}
      />
    </CanvasGlassSurface>
  );
}

export default AcpAgentNode;
