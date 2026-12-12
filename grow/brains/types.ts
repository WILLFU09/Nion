export type BrainId = 'antigravity' | 'gemini' | 'openai' | 'anthropic';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';

export type AcpGenericKind =
  | 'acp_claude_code'
  | 'acp_codex'
  | 'acp_gemini_cli'
  | 'acp_opencode'
  | 'acp_custom';

export interface BrainTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  exact: boolean;
}

export interface BrainModelInfo {
  id: string;
  label: string;
  brain: BrainId;
  providerId?: string;
  familyId?: string;
  baseLabel?: string;
  effort?: EffortLevel;
  providerLabel?: string;
  contextWindow?: number;
}

export interface BrainAttachment {
  kind: 'file' | 'image';
  name: string;
  path?: string;
  dataUrl?: string;
  mimeType?: string;
}

export interface BrainPromptInput {
  sessionId: string;
  userText: string;
  systemContext: string;
  attachments?: BrainAttachment[];
  providerId?: string;
  model?: string;
  effort?: EffortLevel;
  /** 只读安全模式标志（供自制 Bot `/api/brain/ask` 与无人值守定时任务共用）：开启后禁止任何文件写入与命令执行 */
  readOnly?: boolean;
  signal: AbortSignal;
}

export type BrainEvent =
  | { type: 'delta'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'tool_start'; name: string; input?: unknown }
  | { type: 'tool_end'; name: string; ok: boolean; summary?: string }
  | { type: 'error'; message: string }
  | { type: 'done'; fullText: string; usage?: BrainTokenUsage };

export interface ToolRunner {
  definitions(): any[];
  execute(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string }>;
}

export interface BrainContext {
  growDir: string;
  repoRoot: string;
  getConfig: () => {
    agyPath?: string;
    geminiApiKey?: string;
    geminiBaseUrl?: string;
    openaiApiKey?: string;
    openaiBaseUrl?: string;
    openaiModel?: string;
    anthropicApiKey?: string;
    anthropicBaseUrl?: string;
    anthropicModel?: string;
    model?: string;
    effort?: EffortLevel;
    providerId?: string;
    acpBinaryPath?: string;
    acpArgs?: string[];
  };
  tools?: ToolRunner;
}

export interface AgyUsageGroup {
  name: string;
  family: 'gemini' | 'claude' | 'other';
  fiveHourRemainingPct: number | null;
  fiveHourResetsAt: string | null;
  weeklyRemainingPct: number | null;
  weeklyResetsAt: string | null;
}

export interface AgyUsageReport {
  ok: boolean;
  fetchedAt: string;
  groups: AgyUsageGroup[];
  error?: string;
}

export interface BrainAdapter {
  readonly id: BrainId;
  readonly label: string;
  isAvailable(): Promise<{ ok: boolean; reason?: string; detail?: string }>;
  listModels(): Promise<BrainModelInfo[]>;
  warmup?(): Promise<void>;
  prompt(input: BrainPromptInput): AsyncIterable<BrainEvent>;
  steer?(sessionId: string, text: string): Promise<boolean>;
  cancel?(sessionId: string): Promise<void>;
  dispose?(): Promise<void>;
}
