import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  FolderLock,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  CanvasGlassSurface,
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassSlideToConfirm,
  RailPanel,
  useCanvasGlassScale,
} from '@/lib/glass';
import { resolveCodegApproval } from '../../lib/codeg';
import { usePresence } from '../../lib/usePresence';
import type {
  CodegApprovalDecision,
  CodegApprovalTicket,
  CodegRpcResult,
} from '../../lib/types';

/**
 * Codeg 重型活节点通用 Props 契约（供画布与主壳统一挂载）
 */
export interface CodegNodeCommonProps {
  nodeId: string;
  sessionId?: string;
  workingDir: string;
  onWorkingDirChange?: (nextDir: string) => void;
  wiredPrompt?: string;
  compact?: boolean;
  zoom?: number;
  moving?: boolean;
  onClose?: () => void;
  /** 绑定到卡片唯一顶栏的画布拖动手柄（由 InfiniteCanvas / App 透传，避免双重外框与双顶栏） */
  onStartDrag?: (e: React.PointerEvent<HTMLElement>) => void;
  className?: string;
}

export interface CodegFriendlyError {
  kind: 'path_forbidden' | 'disabled' | 'engine_offline' | 'cli_missing' | 'general';
  title: string;
  detail: string;
}

export interface ApprovalCapsuleProps {
  ticket: CodegApprovalTicket | null;
  /** 审批通过后回调：携带已批准的 ticketId 与决策，方便调用方自动重发原 RPC */
  onApproved?: (
    ticketId: string,
    decision: 'allow_once' | 'allow_session_dir',
    ticket: CodegApprovalTicket,
  ) => void | Promise<void>;
  /** 用户拒绝后回调 */
  onDenied?: (ticketId: string, ticket: CodegApprovalTicket) => void;
  /** 胶囊关闭或完成决策后回调 */
  onDismiss?: () => void;
  /** 可选额外定位样式 */
  className?: string;
  /** 紧凑排布模式 */
  compact?: boolean;
  /** 因果展开原点：节点下方默认 top，视口底部全局兜底可用 bottom */
  origin?: 'top' | 'bottom';
}

const HIGH_RISK_CMD_RE =
  /^(?:git_push|git_force_push|git_merge|merge|git_rebase|git_reset|computer_|desktop_)/i;

/**
 * 判定是否为需要每次独立滑动确认的 L2 高危审批票据：
 * - `riskLevel` 为 `'L2_STRICT'` 或 `'L2'`
 * - 或命令属于 `git_push` / `merge` / `computer_*` 等对外写推或桌面控制高危指令
 */
export function isHighRiskApprovalTicket(
  ticket: Pick<CodegApprovalTicket, 'riskLevel' | 'cmd'>,
): boolean {
  const level = String(ticket.riskLevel || '').toUpperCase();
  if (level === 'L2' || level === 'L2_STRICT' || level.startsWith('L2')) {
    return true;
  }
  return HIGH_RISK_CMD_RE.test((ticket.cmd || '').trim());
}

/** 保护中文拼音/日韩输入法选词：组合态时绝不误触 Enter/Escape */
export function isImeComposing(
  e: React.KeyboardEvent | KeyboardEvent,
): boolean {
  const native = 'nativeEvent' in e ? e.nativeEvent : e;
  const legacyKeyCode = (native as KeyboardEvent & { keyCode?: number }).keyCode;
  return Boolean(native.isComposing || legacyKeyCode === 229);
}

/** 阻止滚轮或指针事件冒泡至无限画布，避免误缩放/误拖拽画布 */
export function stopCanvasEvent(e: React.SyntheticEvent): void {
  e.stopPropagation();
}

/** 从各种 Codeg RPC 返回结构中安全提取字符串 ID */
export function extractStringId(
  data: unknown,
  candidateKeys: readonly string[],
): string | null {
  if (typeof data === 'string' && data.trim()) {
    return data.trim();
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    for (const key of candidateKeys) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
  }
  return null;
}

/** 将 Codeg RPC 错误收敛为温和清晰的简体中文提示，绝不暴露丑陋堆栈 */
export function formatCodegError(
  input: Pick<CodegRpcResult, 'status' | 'code' | 'error'> | string | null | undefined,
): CodegFriendlyError {
  if (!input) {
    return {
      kind: 'general',
      title: '操作未能完成',
      detail: '请稍后重试，或检查外部项目目录是否可访问。',
    };
  }

  const status = typeof input === 'string' ? 0 : input.status;
  const code = typeof input === 'string' ? '' : (input.code ?? '');
  const rawErr = typeof input === 'string' ? input : (input.error ?? '');
  const firstLine = rawErr
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0 && !s.startsWith('at ')) ?? '';

  if (
    status === 403 &&
    (code === 'PATH_FORBIDDEN' || /受保护|白境|baijing|forbidden/i.test(rawErr))
  ) {
    return {
      kind: 'path_forbidden',
      title: '已由安全护栏拦截',
      detail:
        '为保护白境受保护内核与本地配置，Codeg 引擎不可访问 D:\\BaiJing 及其受保护子目录，请改选其他外部项目路径。',
    };
  }

  if (code === 'CODEG_DISABLED' || /mode=off|已关闭/i.test(rawErr)) {
    return {
      kind: 'disabled',
      title: 'Codeg 引擎已关闭',
      detail: '当前设置已停用本地 Codeg 动力引擎，可在右上角设置中切回「自动按需」模式。',
    };
  }

  if (
    code === 'ENGINE_UNAVAILABLE' ||
    /未就绪|启动失败|ECONNREFUSED|Failed to fetch/i.test(rawErr)
  ) {
    return {
      kind: 'engine_offline',
      title: 'Codeg 引擎尚未就绪',
      detail: '点击「唤醒引擎」即可在 1 秒内无黑窗拉起本地服务，完成后自动恢复操作。',
    };
  }

  if (
    /not installed|not found|ENOENT|not authenticated|login|unauthorized|api key|未安装|未登录/i.test(
      rawErr,
    )
  ) {
    return {
      kind: 'cli_missing',
      title: '目标 CLI 工具尚未就绪',
      detail:
        '本机尚未安装或尚未登录该 CLI Agent。请先在终端完成安装与登录，或切换其他已就绪的 Agent。',
    };
  }

  return {
    kind: 'general',
    title: '操作未成功',
    detail: firstLine
      ? firstLine.slice(0, 180)
      : '请检查外部目录路径与引擎状态后重试。',
  };
}

/**
 * WebGL2 Liquid Glass + 精密轨道铆钉页内分级审批胶囊：
 * - 轻浮于触发审批的节点下方，不锁死整张画布；
 * - L1 常规外部写/执行操作：采用 `<GlassButton>` + `<GlassButtonGroup>` 提供 `允许本次`、`本目录免问`、`拒绝`；
 * - L2 高危操作（`L2_STRICT` / `L2` 或 `git_push` / `merge` / `computer_*`）：提供真液态玻璃 `<GlassSlideToConfirm>` 滑动到底确认放行 + 显著 `<GlassButton>` 拒绝按钮，并完整兼容键盘无障碍确认（End / 按住空格或回车确认，Esc 拒绝）。
 */
export function ApprovalCapsule({
  ticket,
  onApproved,
  onDenied,
  onDismiss,
  className = '',
  compact = false,
  origin = 'top',
}: ApprovalCapsuleProps) {
  const { mounted, leaving } = usePresence(Boolean(ticket), 170);
  const lastTicketRef = useRef<CodegApprovalTicket | null>(ticket);
  if (ticket) {
    lastTicketRef.current = ticket;
  }
  const activeTicket = ticket ?? lastTicketRef.current;

  const canvasScale = useCanvasGlassScale();
  const [submitting, setSubmitting] = useState<CodegApprovalDecision | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showParams, setShowParams] = useState(false);

  useEffect(() => {
    setSubmitting(null);
    setErrorMsg(null);
    setShowParams(false);
  }, [ticket?.id]);

  const previewEntries = useMemo(() => {
    if (!activeTicket?.paramsPreview) return [];
    return Object.entries(activeTicket.paramsPreview).filter(
      ([, v]) => v !== undefined && v !== null && v !== '',
    );
  }, [activeTicket]);

  if (!mounted || !activeTicket) return null;

  const isStrict = isHighRiskApprovalTicket(activeTicket);
  const canGrantSessionDir = !isStrict && Boolean(activeTicket.projectRoot);
  const busy = submitting !== null;

  const executeApprovalDecision = async (
    decision: CodegApprovalDecision,
    throwOnError = false,
  ) => {
    if (busy) return;
    setSubmitting(decision);
    setErrorMsg(null);
    try {
      const res = await resolveCodegApproval(activeTicket.id, decision);
      if (!res.ok) {
        const msg = res.error || '审批提交失败，该请求可能已过期。';
        setErrorMsg(msg);
        setSubmitting(null);
        if (throwOnError) {
          throw new Error(msg);
        }
        return;
      }
      const resolvedTicket = res.ticket ?? activeTicket;
      if (decision === 'deny') {
        onDenied?.(activeTicket.id, resolvedTicket);
        onDismiss?.();
      } else if (onApproved) {
        await onApproved(activeTicket.id, decision, resolvedTicket);
      } else {
        onDismiss?.();
      }
      setSubmitting(null);
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : '无法提交审批结果，请检查本地内核连接。';
      setErrorMsg(msg);
      setSubmitting(null);
      if (throwOnError) {
        throw err instanceof Error ? err : new Error(msg);
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Escape' && !busy) {
      e.stopPropagation();
      void executeApprovalDecision('deny');
    }
  };

  const hasCustomPosition = /\b(?:absolute|fixed|sticky|static|relative)\b/.test(
    className,
  );
  const hasCustomZ = /\bz-/.test(className);

  return (
    <CanvasGlassSurface
      zoom={canvasScale.zoom}
      moving={canvasScale.moving}
      forceOff={canvasScale.glassOff ? true : undefined}
      role="region"
      aria-label="外部项目操作审批"
      aria-live="polite"
      data-no-canvas-drag="true"
      data-leaving={leaving ? 'true' : undefined}
      onPointerDown={stopCanvasEvent}
      onMouseDown={stopCanvasEvent}
      onWheel={stopCanvasEvent}
      onKeyDown={handleKeyDown}
      style={{
        transformOrigin: origin === 'bottom' ? 'bottom center' : 'top center',
      }}
      className={`${hasCustomPosition ? '' : 'relative'} ${
        hasCustomZ ? '' : 'z-30'
      } w-full select-none ${className}`}
    >
      <RailPanel
        rivets
        padded={false}
        elevated
        data-leaving={leaving ? 'true' : undefined}
        className="approval-capsule overflow-visible shadow-[var(--shadow-popover)]"
        bodyClassName={compact ? 'px-3 py-2.5' : 'px-3.5 py-3'}
      >
        {/* 顶行：风险等级徽标 + 简洁白话说明 + 折叠参数/关闭 */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <GlassBadge
                speed={isStrict ? 0.55 : 0.3}
                tint={0.85}
                className={`!h-[20px] !w-[76px] shrink-0 !text-[10.5px] ${
                  isStrict ? '!bg-[#D14D41]' : '!bg-[#DA702C]'
                }`}
              >
                {isStrict ? '高危需滑块' : '操作需确认'}
              </GlassBadge>

              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-secondary)]">
                {isStrict ? (
                  <ShieldAlert className="h-3 w-3 shrink-0 text-[#D14D41]" />
                ) : (
                  <ShieldCheck className="h-3 w-3 shrink-0 text-[#DA702C]" />
                )}
                <span>{isStrict ? 'L2 高危每次独立确认' : 'L1 外部写/执行审批'}</span>
              </span>

              <code className="border border-rail bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                {activeTicket.cmd}
              </code>
            </div>

            <p className="text-[13px] leading-snug font-semibold text-[var(--text-primary)]">
              {activeTicket.summary || `确认执行 ${activeTicket.cmd}`}
            </p>

            {activeTicket.projectRoot && (
              <div
                className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]"
                title={activeTicket.projectRoot}
              >
                <FolderLock className="h-3 w-3 shrink-0 opacity-75" />
                <span className="truncate font-mono">{activeTicket.projectRoot}</span>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {previewEntries.length > 0 && (
              <GlassButton
                size="sm"
                material="clear"
                pull={false}
                onClick={() => setShowParams((v) => !v)}
                title={showParams ? '收起参数摘要' : '查看参数摘要'}
                className="!h-6 !px-2 !text-[11px]"
              >
                <span>参数</span>
                {showParams ? (
                  <ChevronUp className="h-3 w-3" />
                ) : (
                  <ChevronDown className="h-3 w-3" />
                )}
              </GlassButton>
            )}
            <GlassButton
              size="sm"
              material="clear"
              pull={false}
              disabled={busy}
              onClick={() => void executeApprovalDecision('deny')}
              title="拒绝并关闭"
              aria-label="拒绝并关闭"
              className="!h-6 !w-6 !px-0 hover:text-[var(--status-danger)]"
            >
              <X className="h-3.5 w-3.5" />
            </GlassButton>
          </div>
        </div>

        {/* 按需展开的参数摘要（默认收起减少视觉噪音） */}
        {showParams && previewEntries.length > 0 && (
          <div className="porcelain-scroll selectable mt-2 max-h-24 overflow-auto border border-rail bg-[var(--bg-subtle)] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {previewEntries.map(([k, v]) => (
              <div key={k} className="truncate">
                <span className="text-[var(--text-tertiary)]">{k}: </span>
                <span>{typeof v === 'string' ? v : JSON.stringify(v)}</span>
              </div>
            ))}
          </div>
        )}

        {/* 审批异常轻量提示 */}
        {errorMsg && (
          <div className="mt-2 flex items-center gap-1.5 border border-rail bg-[rgba(191,54,44,0.1)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-danger)]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{errorMsg}</span>
          </div>
        )}

        {/* 分级决策操作区：L2 真液态玻璃滑动到底确认 vs L1 快捷按钮组 */}
        {isStrict ? (
          <div className="mt-3 space-y-1.5">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <GlassSlideToConfirm
                  key={activeTicket.id}
                  size={compact ? 'sm' : 'md'}
                  disabled={busy}
                  fillClassName="bg-[#D14D41] text-white"
                  pendingLabel="正在核准放行…"
                  successLabel="已核准放行"
                  errorLabel="核准未通过，请重滑重试"
                  onConfirm={() => executeApprovalDecision('allow_once', true)}
                  className="w-full"
                >
                  {`滑动到底确认放行 ${activeTicket.cmd}`}
                </GlassSlideToConfirm>
              </div>

              <GlassButton
                size={compact ? 'sm' : 'md'}
                material="clear"
                disabled={busy}
                onClick={() => void executeApprovalDecision('deny')}
                title="拒绝执行该高危操作（Esc）"
                aria-label="拒绝高危操作"
                className="shrink-0 font-semibold text-[#D14D41]"
              >
                {submitting === 'deny' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                <span>拒绝</span>
              </GlassButton>
            </div>

            <p className="text-[10.5px] text-[var(--text-tertiary)]">
              无障碍提示：聚焦滑块后可按 End 键或长按空格 / 回车键确认，按 Esc 键立即拒绝。
            </p>
          </div>
        ) : (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <GlassButton
                size="sm"
                material="tinted"
                disabled={busy}
                icon={
                  submitting === 'allow_once' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )
                }
                iconPosition="start"
                onClick={() => void executeApprovalDecision('allow_once')}
                className="!h-7.5 !px-3.5 !text-[12px] bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
              >
                允许本次
              </GlassButton>

              <GlassButtonGroup
                size="sm"
                material="clear"
                aria-label="目录免问与拒绝"
                className="!p-0.5"
              >
                {canGrantSessionDir && (
                  <>
                    <GlassButtonGroupItem
                      disabled={busy}
                      onClick={() => void executeApprovalDecision('allow_session_dir')}
                      className="!h-6.5 !px-3 !text-[12px]"
                    >
                      {submitting === 'allow_session_dir' && (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      )}
                      <span>本目录免问</span>
                    </GlassButtonGroupItem>
                    <GlassButtonGroupSeparator />
                  </>
                )}

                <GlassButtonGroupItem
                  disabled={busy}
                  onClick={() => void executeApprovalDecision('deny')}
                  className="!h-6.5 !px-3 !text-[12px] text-[var(--status-danger)]"
                >
                  {submitting === 'deny' && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                  <span>拒绝</span>
                </GlassButtonGroupItem>
              </GlassButtonGroup>
            </div>
          </div>
        )}
      </RailPanel>
    </CanvasGlassSurface>
  );
}

export default ApprovalCapsule;
