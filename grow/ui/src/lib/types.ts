export type BrainId = 'antigravity' | 'gemini' | 'openai' | 'anthropic';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';

export interface BrainModelInfo {
  id: string;
  label: string;
  brain: BrainId;
  familyId?: string;
  baseLabel?: string;
  effort?: EffortLevel;
  providerLabel?: string;
}

export interface BrainStatusInfo {
  ok: boolean;
  reason?: string;
  detail?: string;
  models: BrainModelInfo[];
}

export interface SmartRoutingConfig {
  chatFallbackProviderId?: string;
  imageProviderId?: string;
  imageModel?: string;
  imageFallbackProviderId?: string;
  agyImageEnabled?: boolean;
  codeProviderId?: string;
  codeModel?: string;
}

export interface LocalProviderScanItem {
  id: string;
  kind: 'cli' | 'local_service' | 'env_key' | 'driver_file';
  label: string;
  detail: string;
  detected: boolean;
  alreadyConnected: boolean;
  providerId?: string;
  envVar?: string;
  filePath?: string;
}

export interface AppConfig {
  brain: BrainId;
  model: string;
  effort?: EffortLevel;
  activeProviderId?: string;
  providers?: PublicProviderProfile[];
  smartRouting?: SmartRoutingConfig;
  favoriteModels?: string[];
  hasGeminiApiKey: boolean;
  geminiApiKeyMasked?: string;
  hasOpenaiApiKey?: boolean;
  openaiApiKeyMasked?: string;
  openaiBaseUrl?: string;
  openaiModel?: string;
  hasAnthropicApiKey?: boolean;
  anthropicApiKeyMasked?: string;
  anthropicBaseUrl?: string;
  anthropicModel?: string;
  agyPath?: string;
  hotkey?: string;
  codegMode?: CodegMode;
  codegAttachUrl?: string;
  hasCodegAttachToken?: boolean;
  codegAttachTokenMasked?: string;
  codegDataDir?: string;
  memoryEmbeddingEnabled?: boolean;
  memoryEmbeddingModel?: string;
  workspaceDir?: string;
  growDir?: string;
  brains: Record<BrainId, BrainStatusInfo>;
}

export interface Attachment {
  id: string;
  kind: 'file' | 'image';
  name: string;
  path?: string;
  dataUrl?: string;
  url?: string;
  hash?: string;
  mimeType?: string;
  textContent?: string;
  size?: number;
  uploading?: boolean;
  progress?: number;
}

export interface PointTarget {
  moduleId: string;
  title: string;
  filePath: string;
  nodeId?: string;
  nodeKind?: 'live_widget' | 'module';
  kvKeys?: string[];
  collections?: string[];
}

export interface GrowTargetInput {
  nodeId: string;
  title?: string;
  kind?: 'placeholder' | 'live_widget' | 'module';
  width?: number;
  height?: number;
}

export interface RecallHit {
  id?: string | number;
  snippet: string;
  score?: number;
  role?: string;
  createdAt?: string;
}

export interface ToolActivity {
  id: string;
  name: string;
  status: 'running' | 'done' | 'error';
  summary?: string;
  targetFile?: string;
  addedLines?: number;
  removedLines?: number;
  input?: unknown;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
}

export type TimelineSegment =
  | {
      kind: 'thought';
      id?: string;
      text: string;
      durationMs?: number;
      startedAt?: number;
    }
  | {
      kind: 'tool';
      id: string;
      name: string;
      status: 'running' | 'done' | 'error';
      phase?: 'start' | 'end';
      ok?: boolean;
      summary?: string;
      targetFile?: string;
      addedLines?: number;
      removedLines?: number;
      input?: unknown;
      durationMs?: number;
      startedAt?: number;
    }
  | {
      kind: 'text';
      id?: string;
      text: string;
    };

export interface MessageMetrics {
  totalMs: number;
  ttftMs?: number;
  thoughtMs?: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  exactTokens: boolean;
  model?: string;
  brain?: BrainId;
  providerId?: string;
  providerName?: string;
}

export type AgentAvatarKind =
  | 'animated_robot'
  | 'custom_media'
  | 'ai_generated'
  | 'dynamic_spirit';

export type AgentAccentTint =
  | 'mist_blue'
  | 'sage_green'
  | 'warm_sand'
  | 'pale_lavender'
  | 'cool_gray'
  | 'pure_white';

export interface AgentCapabilities {
  canvasGrow: boolean;
  memorySearch: boolean;
  scheduledCheck: boolean;
}

export interface AgentScheduleConfig {
  enabled: boolean;
  cron: string;
  label: string;
  prompt?: string;
  jobId?: string;
}

export interface AgentProfile {
  id: string;
  name: string;
  role: string;
  tagline: string;
  description: string;
  brain: BrainId;
  providerId?: string;
  model: string;
  effort?: EffortLevel;
  fallbackProviderId?: string;
  fallbackModel?: string;
  systemPrompt: string;
  enabled: boolean;
  builtin?: boolean;
  avatarKind: AgentAvatarKind;
  avatarPreset: string;
  avatarBlobUrl?: string;
  accentTint: AgentAccentTint;
  breathingMotion: boolean;
  memoryIsolated: boolean;
  memoryScopeKey: string;
  memoryCount?: number;
  capabilities: AgentCapabilities;
  schedule: AgentScheduleConfig;
  scheduleJobStatus?: JobStatus | null;
  bindingStatus?: 'ready' | 'fallback' | 'unavailable';
}

export interface CreateAgentPayload {
  id?: string;
  name: string;
  role?: string;
  tagline?: string;
  description?: string;
  brain?: BrainId;
  providerId?: string;
  model?: string;
  effort?: EffortLevel;
  fallbackProviderId?: string;
  fallbackModel?: string;
  systemPrompt: string;
  enabled?: boolean;
  avatarKind?: AgentAvatarKind;
  avatarPreset?: string;
  avatarBlobUrl?: string;
  accentTint?: AgentAccentTint;
  breathingMotion?: boolean;
  memoryIsolated?: boolean;
  capabilities?: Partial<AgentCapabilities>;
  schedule?: Partial<AgentScheduleConfig>;
}

export type UpdateAgentPayload = Partial<Omit<CreateAgentPayload, 'id'>>;

export interface GenerateAgentAvatarResult {
  ok: boolean;
  blob?: BlobMeta;
  avatarBlobUrl?: string;
  agent?: AgentProfile;
  code?: string;
  error?: string;
  hint?: string;
}

export interface AgentProgressItem {
  agentId: string;
  name: string;
  role?: string;
  brain: BrainId;
  model: string;
  status: 'running' | 'done' | 'error';
  output?: string;
  error?: string;
  elapsedMs?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  snapshotId?: string;
  attachments?: Attachment[];
  pointTarget?: PointTarget;
  recalls?: RecallHit[];
  thoughts?: string;
  thoughtStartedAt?: number;
  thoughtDurationSec?: number;
  tools?: ToolActivity[];
  timeline?: TimelineSegment[];
  metrics?: MessageMetrics;
  agentReports?: AgentProgressItem[];
  buildNote?: string;
  buildPct?: number;
  streaming?: boolean;
  error?: string;
}

export interface SessionSummary {
  id: string;
  title?: string;
  createdAt: string;
  updatedAt?: string;
  messageCount?: number;
  preview?: string;
}

export interface EchoItem {
  id: string;
  section: string;
  text: string;
  createdAt?: string;
}

export interface EchoData {
  raw: string;
  items: EchoItem[];
  sections: string[];
}

export interface MemorySearchHit {
  id: number | string;
  sessionId?: string;
  role?: string;
  content: string;
  snippet?: string;
  tags?: string;
  createdAt?: string;
}

export interface SnapshotItem {
  id: string;
  title: string;
  source: 'auto' | 'external' | 'manual';
  pinned: boolean;
  createdAt: string;
  fileCount?: number;
  durationMs?: number;
}

export interface BuildStatusSnapshot {
  buildStatus: string;
  lastBuildError: string | null;
  buildVersion: number;
  lastBuildDurationMs: number | null;
  quarantinedModules: QuarantinedModuleInfo[];
  latestSnapshot?: SnapshotItem | null;
}

export type BuildPhase = 'idle' | 'building' | 'healing' | 'ok' | 'error';

export interface WsMessage {
  type: string;
  sessionId?: string;
  [key: string]: unknown;
}

export interface BlobMeta {
  hash: string;
  mimeType: string;
  size: number;
  name: string;
  url: string;
  createdAt: string;
}

export interface CollectionDoc<T = Record<string, unknown>> {
  id: string;
  collection: string;
  data: T;
  createdAt: string;
  updatedAt: string;
}

export interface CollectionSummary {
  name: string;
  count: number;
  updatedAt: string | null;
}

export type JobSchedule =
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'daily'; time: string }
  | { kind: 'monthly'; day: number; time: string }
  | { kind: 'once'; runAt: number };

export type JobStatus = 'pending_approval' | 'active' | 'paused' | 'circuit_broken';
export type JobActionKind = 'notify' | 'brain_prompt';

export interface ScheduledJob {
  id: string;
  title: string;
  description?: string;
  actionKind: JobActionKind;
  prompt?: string;
  notifyText?: string;
  targetCollection?: string;
  schedule: JobSchedule;
  status: JobStatus;
  timeoutSec: number;
  consecutiveFailures: number;
  lastError?: string | null;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  approvedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobRunRecord {
  id: string;
  jobId: string;
  status: 'ok' | 'error' | 'timeout' | 'skipped';
  output?: string;
  error?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export interface QuarantinedModuleInfo {
  filePath: string;
  error: string;
}

export interface BackupImportSummary {
  modules: number;
  collections: number;
  blobs: number;
  echoItems: number;
}

export interface BackupImportResult {
  ok: boolean;
  summary: BackupImportSummary;
}

export interface BlobGcResult {
  scanned: number;
  referenced: number;
  orphanCount: number;
  deleted: number;
  freedBytes: number;
}

export interface DiagnosticsDatabaseInfo {
  name: string;
  sizeBytes: number;
  healthy: boolean;
}

export interface DiagnosticsEvent {
  ts: string | number;
  subsystem: string;
  level: string;
  message: string;
}

export interface DiagnosticsData {
  timestamp: string;
  brains: {
    activeBrain: BrainId;
    activeModel: string;
    reloadCount: number;
    antigravity: { ok: boolean; reason?: string; detail?: string };
    gemini: { ok: boolean; reason?: string };
    openai?: { ok: boolean; reason?: string };
    anthropic?: { ok: boolean; reason?: string };
  };
  build: {
    status: string;
    buildVersion: number;
    lastBuildDurationMs: number | null;
    lastBuildError: string | null;
    quarantinedModules: QuarantinedModuleInfo[];
  };
  storage: {
    databases: DiagnosticsDatabaseInfo[];
    blobs: {
      totalCount: number;
      totalBytes: number;
      orphanCount: number;
      orphanBytes: number;
    };
    snapshotsCount: number;
  };
  background: {
    memoryDistiller: {
      lastRunAt: string | null;
      lastStatus: string;
      lastError: string | null;
    };
    scheduler: {
      activeCount: number;
      pendingApprovalCount: number;
      circuitBrokenCount: number;
    };
    codeg?: CodegBridgeStatus;
  };
  recentEvents: DiagnosticsEvent[];
}

export interface ShellInfo {
  port?: number;
  workspaceDir?: string;
  reason?: string;
  bunFound?: boolean;
  isBootstrapping?: boolean;
  hotkeyRegistered?: boolean;
  hotkeyConflict?: string | null;
}

export interface UsageGroupInfo {
  name: string;
  family?: 'gemini' | 'claude' | 'other';
  fiveHourRemainingPct: number | null;
  weeklyRemainingPct: number | null;
  fiveHourResetsAt?: string | null;
  weeklyResetsAt?: string | null;
  fiveHourResetText?: string | null;
  weeklyResetText?: string | null;
}

export interface UsageReport {
  brain: BrainId;
  model: string;
  fiveHourPct: number | null;
  weeklyPct: number | null;
  resetsAt?: string | null;
  fiveHourResetText?: string | null;
  weeklyResetText?: string | null;
  groups: UsageGroupInfo[];
}

export interface RevertSessionResult {
  ok: boolean;
  restoredDraft: {
    text: string;
    attachments: Attachment[];
    pointTarget: PointTarget | null;
  };
  rolledBackSnapshotId?: string | null;
}

export interface BrainTestResult {
  ok: boolean;
  latencyMs: number;
  model?: string;
  error?: string;
}

export interface LightboxImageItem {
  src: string;
  alt?: string;
  name?: string;
}

export interface AskBrainAttachment {
  kind: 'file' | 'image';
  name: string;
  path?: string;
  dataUrl?: string;
  url?: string;
  hash?: string;
  mimeType?: string;
}

export interface AskBrainInput {
  prompt: string;
  systemPrompt?: string;
  providerId?: string;
  model?: string;
  brain?: BrainId;
  agentId?: string;
  attachments?: AskBrainAttachment[];
}

export interface AskBrainResult {
  text: string;
  brain: BrainId;
  model: string;
}

export interface CaptureScreenResult {
  ok: boolean;
  dataUrl: string;
  width: number;
  height: number;
}

export interface ModulePkgImportResult {
  ok: boolean;
  module: {
    id: string;
    title: string;
    filePath: string;
  };
  build?: {
    ok?: boolean;
    error?: string;
    buildVersion?: number;
  };
}

/* ==================== Theme Tracks & Spatial Canvas Wiring ==================== */

export type ThemeTrack = 'porcelain' | 'flexoki-light' | 'flexoki-dark';

export interface WiredNodeRef {
  id: string;
  kind: string;
  title: string;
  summary?: string;
  filePath?: string;
  kvKeys?: string[];
  collections?: string[];
  projectPath?: string;
  capsuleId?: string;
}

export interface WiredContextPayload {
  scopeKeys?: string[];
  nodes?: WiredNodeRef[];
}

/* ==================== Codeg Heavy Execution Bridge (Pipe #6) ==================== */

export type CodegMode = 'auto' | 'managed' | 'attach' | 'off';

export type CodegApprovalDecision = 'allow_once' | 'allow_session_dir' | 'deny';

export interface CodegApprovalTicket {
  id: string;
  sessionId: string;
  cmd: string;
  riskLevel: 'L1' | 'L2_STRICT';
  projectRoot: string | null;
  summary: string;
  paramsPreview: Record<string, unknown>;
  status: 'pending' | 'approved_once' | 'approved_session' | 'denied' | 'expired';
  createdAt: string;
  resolvedAt?: string;
}

export interface CodegBridgeStatus {
  mode: CodegMode;
  activeSource: 'none' | 'managed' | 'attach';
  state: 'stopped' | 'starting' | 'ready' | 'error';
  version: string | null;
  port: number | null;
  pid: number | null;
  engineAvailable: boolean;
  pendingApprovals: number;
  activeTerminals: number;
  lastError: string | null;
}

export interface CodegRpcResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: string;
  approvalRequired?: CodegApprovalTicket;
}

/* ==================== Five-Layer Spatial Memory ==================== */

export type MemoryCapsuleScopeType = 'space' | 'project' | 'bot';

export interface MemoryCapsule {
  id: string;
  scopeType: MemoryCapsuleScopeType;
  scopeKey: string;
  title: string;
  content: string;
  pinned: boolean;
  updatedAt: string;
}

export interface MemoryEpisode {
  id: string;
  sessionId?: string | null;
  title: string;
  summary: string;
  decisions: string[];
  rejected: string[];
  nodeIds: string[];
  projectPath?: string | null;
  tags: string;
  createdAt: string;
}

export interface SessionMemoryContext {
  summary: string;
  compactedCount: number;
  compactedUntilMsgId?: string | null;
  recentMessages: Array<{ id: string; role: string; content: string; createdAt: string }>;
}

export type MemorySearchItemType = 'message' | 'episode' | 'capsule' | 'artifact' | 'echo';

export interface MemorySearchV2Hit {
  id: string;
  type: MemorySearchItemType;
  title: string;
  snippet: string;
  content: string;
  score: number;
  source: 'fts' | 'vector' | 'hybrid';
  sessionId?: string;
  scopeKey?: string;
  tags?: string[];
  createdAt?: string;
}

export interface MemorySearchV2Result {
  query: string;
  mode: 'fts' | 'hybrid';
  hits: MemorySearchV2Hit[];
}

export interface MemoryConsolidationReport {
  deduplicatedEcho: number;
  deduplicatedCapsules: number;
  prunedEmbeddings: number;
  repairedFts: number;
  coldFactCount: number;
  hotFactCount: number;
  totalEcho: number;
  totalCapsules: number;
  totalEpisodes: number;
  totalArtifacts: number;
  totalEmbeddings: number;
}

export interface MemoryArtifact {
  id: string;
  sourceType: string;
  sourceId: string;
  scopeKey: string;
  title: string;
  content: string;
  tags: string[];
  updatedAt: string;
}

export interface UpsertMemoryCapsuleInput {
  id?: string;
  scopeType: MemoryCapsuleScopeType;
  scopeKey: string;
  title: string;
  content: string;
  pinned?: boolean;
}

export interface RecordMemoryEpisodeInput {
  id?: string;
  sessionId?: string | null;
  title: string;
  summary: string;
  decisions?: string[];
  rejected?: string[];
  nodeIds?: string[];
  projectPath?: string | null;
  tags?: string | string[];
}

export interface IndexMemoryArtifactInput {
  kind?: 'canvas' | 'codeg';
  sourceId?: string;
  nodeId?: string;
  taskId?: string;
  sourceType?: string;
  projectPath?: string;
  scopeKey?: string;
  title: string;
  content?: string;
  summary?: string;
  outcome?: string;
  tags?: string | string[];
}

/* ==================== Multi-Provider Pool & Unified Models ==================== */

export type ProviderKind =
  | 'acp_antigravity'
  | 'acp_claude_code'
  | 'acp_codex'
  | 'acp_gemini_cli'
  | 'acp_opencode'
  | 'acp_custom'
  | 'openai_compat'
  | 'anthropic_api'
  | 'gemini_api';

export type ProviderCategory = 'acp_local' | 'api_cloud' | 'local_llm';

export type ProviderPresetId =
  | 'antigravity'
  | 'claude_code'
  | 'codex'
  | 'gemini_cli'
  | 'opencode'
  | 'acp_custom'
  | 'openai'
  | 'deepseek'
  | 'openrouter'
  | 'custom_openai'
  | 'anthropic'
  | 'gemini'
  | 'ollama'
  | 'lmstudio';

export type ProviderModelModality = 'chat' | 'image';

export interface ProviderModelEntry {
  id: string;
  label: string;
  modality?: ProviderModelModality;
  familyId?: string;
  baseLabel?: string;
  effort?: EffortLevel;
  defaultEffort?: EffortLevel;
  enabled?: boolean;
  starred?: boolean;
  tags?: string[];
  contextWindow?: number;
}

export interface ProviderPresetMeta {
  id: ProviderPresetId;
  name: string;
  kind: ProviderKind;
  category: ProviderCategory;
  description: string;
  requiresKey: boolean;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultBinary?: string;
  defaultAcpArgs?: string[];
  suggestedModels: ProviderModelEntry[];
  placeholderBaseUrl?: string;
  placeholderKey?: string;
  placeholderModel?: string;
}

export type ProviderConnectionState = 'unchecked' | 'reachable' | 'unreachable';

export interface PublicProviderProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  category: ProviderCategory;
  preset?: ProviderPresetId;
  enabled: boolean;
  builtin: boolean;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  binaryPath: string;
  acpArgs: string[];
  defaultModel: string;
  models: ProviderModelEntry[];
  notes: string;
  available: boolean;
  connectionState?: ProviderConnectionState;
  statusDetail: string;
  latencyMs?: number;
  updatedAt: string;
}

export interface UpsertProviderInput {
  id?: string;
  name?: string;
  kind?: ProviderKind;
  category?: ProviderCategory;
  preset?: ProviderPresetId;
  enabled?: boolean;
  baseUrl?: string;
  apiKey?: string;
  binaryPath?: string;
  acpArgs?: string[];
  defaultModel?: string;
  models?: ProviderModelEntry[];
  notes?: string;
  setAsActive?: boolean;
}

export interface UnifiedModelItem {
  key: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  category: ProviderCategory;
  brain: BrainId;
  modelId: string;
  label: string;
  modality?: ProviderModelModality;
  familyId?: string;
  baseLabel?: string;
  effort?: EffortLevel;
  defaultEffort?: EffortLevel;
  enabled?: boolean;
  starred?: boolean;
  tags?: string[];
  contextWindow?: number;
  available: boolean;
  requiresKey: boolean;
  isDefault?: boolean;
}

export interface UnifiedModelsResponse {
  activeProviderId: string;
  activeModelId: string;
  effort: EffortLevel;
  favoriteModels: string[];
  providers: PublicProviderProfile[];
  models: UnifiedModelItem[];
  groups: {
    acp_local: UnifiedModelItem[];
    api_cloud: UnifiedModelItem[];
    local_llm: UnifiedModelItem[];
  };
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  detail: string;
  models: ProviderModelEntry[];
  provider?: PublicProviderProfile;
}

export interface UnifiedModelPick {
  providerId: string;
  providerName: string;
  modelId: string;
  label: string;
  effort?: EffortLevel;
  brain?: BrainId;
  providerKind?: ProviderKind;
  category?: ProviderCategory;
}
