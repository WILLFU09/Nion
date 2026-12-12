import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  applyLegacyPatchToProviders,
  brainIdToBuiltinProviderId,
  BUILTIN_PROVIDER_IDS,
  collectProviderSecrets,
  deleteProviderFromList,
  migrateLegacyConfigToProviders,
  providerKindToBrainId,
  sanitizeModelEntries,
  toPublicProviderProfile,
  upsertProviderInList,
  type ProviderModelEntry,
  type ProviderProfile,
  type PublicProviderProfile,
  type UpsertProviderInput,
} from './providers';

export type { ProviderModelEntry, ProviderProfile, PublicProviderProfile, UpsertProviderInput };

export type BrainId = 'antigravity' | 'gemini' | 'openai' | 'anthropic';
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';
export type CodegMode = 'auto' | 'managed' | 'attach' | 'off';

export interface SmartRoutingConfig {
  chatFallbackProviderId?: string;
  imageProviderId?: string;
  imageModel?: string;
  imageFallbackProviderId?: string;
  agyImageEnabled?: boolean;
  codeProviderId?: string;
  codeModel?: string;
}

export const DEFAULT_FAVORITE_MODELS: readonly string[] = [
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
];

export interface AppConfig {
  brain: BrainId;
  model: string;
  effort: EffortLevel;
  favoriteModels: string[];
  activeProviderId?: string;
  providers?: ProviderProfile[];
  smartRouting?: SmartRoutingConfig;
  geminiApiKey?: string;
  agyPath?: string;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  openaiModel?: string;
  anthropicApiKey?: string;
  anthropicBaseUrl?: string;
  anthropicModel?: string;
  hotkey: string;
  codegMode?: CodegMode;
  codegAttachUrl?: string;
  codegAttachToken?: string;
  codegDataDir?: string;
  memoryEmbeddingEnabled?: boolean;
  memoryEmbeddingModel?: string;
}

export interface PublicAppConfig {
  brain: BrainId;
  model: string;
  effort: EffortLevel;
  favoriteModels: string[];
  activeProviderId: string;
  providers: PublicProviderProfile[];
  smartRouting: SmartRoutingConfig;
  hasGeminiApiKey: boolean;
  geminiApiKeyMasked: string;
  agyPath: string | null;
  hasOpenaiApiKey: boolean;
  openaiApiKeyMasked: string;
  openaiBaseUrl: string;
  openaiModel: string;
  hasAnthropicApiKey: boolean;
  anthropicApiKeyMasked: string;
  anthropicBaseUrl: string;
  anthropicModel: string;
  hotkey: string;
  codegMode: CodegMode;
  codegAttachUrl: string;
  hasCodegAttachToken: boolean;
  codegAttachTokenMasked: string;
  codegDataDir: string;
  memoryEmbeddingEnabled: boolean;
  memoryEmbeddingModel: string;
  workspaceDir: string;
  growDir: string;
}

const VALID_BRAIN_IDS = new Set<BrainId>(['antigravity', 'gemini', 'openai', 'anthropic']);
const VALID_EFFORTS = new Set<EffortLevel>(['low', 'medium', 'high', 'xhigh']);
const VALID_CODEG_MODES = new Set<CodegMode>(['auto', 'managed', 'attach', 'off']);
const DEFAULT_CFG: AppConfig = {
  brain: 'antigravity',
  model: '',
  effort: 'high',
  favoriteModels: [...DEFAULT_FAVORITE_MODELS],
  hotkey: 'Alt+Space',
};
const SAFE_PLAIN_KV_RE = /^[a-z0-9][a-z0-9._-]{0,119}$|^_[a-z0-9._-]{1,119}$/;
const SAFE_ROUTING_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;

function sanitizeSmartRouting(raw: unknown, fallback?: SmartRoutingConfig): SmartRoutingConfig {
  const base: SmartRoutingConfig = {
    ...(fallback ?? {}),
    agyImageEnabled: fallback?.agyImageEnabled ?? true,
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const r = raw as Record<string, unknown>;
  const pickId = (key: keyof SmartRoutingConfig): string | undefined => {
    if (!(key in r)) return base[key] as string | undefined;
    const v = r[key];
    if (v === null || v === '') return undefined;
    if (typeof v !== 'string') return base[key] as string | undefined;
    const trimmed = v.trim();
    if (!trimmed) return undefined;
    return SAFE_ROUTING_ID_RE.test(trimmed) ? trimmed : (base[key] as string | undefined);
  };
  const next: SmartRoutingConfig = {
    agyImageEnabled: typeof r.agyImageEnabled === 'boolean' ? r.agyImageEnabled : (base.agyImageEnabled ?? true),
  };
  const chatFallbackProviderId = pickId('chatFallbackProviderId');
  const imageProviderId = pickId('imageProviderId');
  const imageModel = pickId('imageModel');
  const imageFallbackProviderId = pickId('imageFallbackProviderId');
  const codeProviderId = pickId('codeProviderId');
  const codeModel = pickId('codeModel');
  if (chatFallbackProviderId) next.chatFallbackProviderId = chatFallbackProviderId;
  if (imageProviderId) next.imageProviderId = imageProviderId;
  if (imageModel) next.imageModel = imageModel;
  if (imageFallbackProviderId) next.imageFallbackProviderId = imageFallbackProviderId;
  if (codeProviderId) next.codeProviderId = codeProviderId;
  if (codeModel) next.codeModel = codeModel;
  return next;
}
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
let tmpSeq = 0;

function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function atomicWriteFile(filePath: string, data: string | Uint8Array): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
  writeFileSync(tmp, data);
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(tmp, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt < 4 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          sleepSyncMs(12 * (attempt + 1));
          continue;
        }
        if (code === 'EEXIST' && existsSync(filePath)) {
          unlinkSync(filePath);
          renameSync(tmp, filePath);
          return;
        }
        throw err;
      }
    }
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export const maskSecret = (v?: string): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  return !s ? '' : s.length <= 8 ? '***' : `${s.slice(0, 4)}...${s.slice(-4)}`;
};

export function resolveWorkspacePaths(override?: string) {
  const repoRoot = resolve(import.meta.dir, '..');
  const envWs = process.env.BAIJING_WORKSPACE?.trim() || process.env.DABAIKE_WORKSPACE?.trim();
  const workspaceDir = override ? resolve(override)
    : envWs ? resolve(envWs)
      : existsSync(join(repoRoot, 'grow')) ? repoRoot : join(process.env.USERPROFILE || homedir(), 'BaiJing');
  const growDir = join(workspaceDir, 'grow');
  const dataDir = join(workspaceDir, 'data');
  const kvDir = join(dataDir, 'kv');
  const blobsDir = join(dataDir, 'blobs');
  for (const d of [growDir, join(growDir, 'memory'), join(growDir, 'ui', 'src', 'modules'), dataDir, kvDir, blobsDir]) {
    mkdirSync(d, { recursive: true });
  }
  return {
    repoRoot, workspaceDir, growDir, dataDir, kvDir, blobsDir,
    agentsPath: join(growDir, 'AGENTS.md'),
    agentsConfigPath: join(dataDir, 'agents.json'),
    echoPath: join(growDir, 'memory', 'ECHO.md'),
    configPath: join(dataDir, 'config.json'),
    memoryDbPath: join(dataDir, 'memory.db'),
    snapshotsDbPath: join(dataDir, 'snapshots.db'),
    collectionsDbPath: join(dataDir, 'collections.db'),
    jobsDbPath: join(dataDir, 'jobs.db'),
    tsBuildInfoPath: join(dataDir, 'grow.tsbuildinfo'),
    buildLiveDir: join(dataDir, 'build-live'),
    buildPrevDir: join(dataDir, 'build-prev'),
  };
}

export type WorkspacePaths = ReturnType<typeof resolveWorkspacePaths>;
type SRow = { id: string; title: string; created_at: number; updated_at: number; message_count?: number; last_content?: string | null };
type MRow = { id: string; session_id: string; role: string; content: string; tags: string; meta: string | null; created_at: number };

const mapSession = (r: SRow) => ({
  id: r.id,
  title: r.title,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
  ...(typeof r.message_count === 'number' ? { messageCount: r.message_count } : {}),
  ...(r.last_content !== undefined
    ? { preview: r.last_content ? r.last_content.replace(/\s+/g, ' ').trim().slice(0, 60) : '' }
    : {}),
});

function safeParseJson<T>(raw: string): T | undefined {
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

function encodeKvFilename(rawKey: string): string {
  if (typeof rawKey !== 'string') throw new Error('Invalid KV key');
  const key = rawKey.trim();
  if (!key || key === '.' || key === '..' || key.includes('..') || /[\x00-\x1f\x7f]/.test(key)) {
    throw new Error('Invalid KV key');
  }
  // Keep strictly lowercase plain keys readable; route uppercase, k_-prefixed, and special keys through SHA-256 to prevent Windows case & namespace collisions.
  if (SAFE_PLAIN_KV_RE.test(key) && !key.startsWith('k_') && !key.endsWith('.') && !WIN_RESERVED_RE.test(key)) {
    return `${key}.json`;
  }
  const digest = new Bun.CryptoHasher('sha256').update(key).digest('hex').slice(0, 32);
  const hint = key.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase().slice(0, 16);
  return hint ? `k_${hint}_${digest}.json` : `k_${digest}.json`;
}

export function createStore(workspaceOverride?: string) {
  const paths = resolveWorkspacePaths(workspaceOverride);
  const db = new Database(paths.memoryDbPath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
    CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '', meta TEXT, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(msg_id UNINDEXED, content, cjk_tokens, tags);
  `);

  const stmtListSessions = db.prepare<SRow, []>(`
    SELECT s.id, s.title, s.created_at, s.updated_at,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count,
      (SELECT m.content FROM messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_content
    FROM sessions s
    ORDER BY s.updated_at DESC
    LIMIT 100
  `);
  const stmtInsertSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)');
  const stmtGetSession = db.prepare<SRow, [string]>(`
    SELECT s.id, s.title, s.created_at, s.updated_at,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count,
      (SELECT m.content FROM messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_content
    FROM sessions s
    WHERE s.id = ?
  `);
  const stmtTouchTitle = db.prepare("UPDATE sessions SET updated_at = ?, title = CASE WHEN title = '新对话' THEN ? ELSE title END WHERE id = ?");
  const stmtTouch = db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?');
  const stmtRenameSession = db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?');
  const stmtDeleteSessionFts = db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE session_id = ?)');
  const stmtDeleteSessionMsgs = db.prepare('DELETE FROM messages WHERE session_id = ?');
  const stmtDeleteSession = db.prepare('DELETE FROM sessions WHERE id = ?');
  const stmtListMessages = db.prepare<MRow, [string, number]>(
    'SELECT * FROM (SELECT rowid AS _rid, * FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at ASC, _rid ASC'
  );
  const stmtGetMessageWithRowid = db.prepare<MRow & { _rid: number }, [string, string]>(
    'SELECT rowid AS _rid, * FROM messages WHERE id = ? AND session_id = ?'
  );
  const stmtUpdateMessageMeta = db.prepare('UPDATE messages SET meta = ? WHERE id = ?');
  const stmtTruncateFtsFrom = db.prepare(
    'DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE session_id = ? AND rowid >= ?)'
  );
  const stmtTruncateMsgsFrom = db.prepare('DELETE FROM messages WHERE session_id = ? AND rowid >= ?');
  const stmtCountSessionMsgs = db.prepare<{ cnt: number }, [string]>('SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?');
  const stmtResetSessionTitle = db.prepare("UPDATE sessions SET title = '新对话', updated_at = ? WHERE id = ?");
  const txDeleteSession = db.transaction((id: string) => {
    stmtDeleteSessionFts.run(id);
    stmtDeleteSessionMsgs.run(id);
    return stmtDeleteSession.run(id).changes > 0;
  });
  const txTruncateFromMessage = db.transaction((sessionId: string, messageId: string) => {
    const row = stmtGetMessageWithRowid.get(messageId, sessionId);
    if (!row) return null;
    stmtTruncateFtsFrom.run(sessionId, row._rid);
    const deletedCount = stmtTruncateMsgsFrom.run(sessionId, row._rid).changes;
    const now = Date.now();
    const remainingCount = stmtCountSessionMsgs.get(sessionId)?.cnt ?? 0;
    if (remainingCount === 0) {
      stmtResetSessionTitle.run(now, sessionId);
    } else {
      stmtTouch.run(now, sessionId);
    }
    return {
      target: {
        id: row.id,
        sessionId: row.session_id,
        role: row.role === 'user' ? ('user' as const) : ('assistant' as const),
        content: row.content,
        tags: row.tags,
        meta: row.meta ? safeParseJson(row.meta) : undefined,
        createdAt: new Date(row.created_at).toISOString(),
      },
      deletedCount,
      remainingCount,
    };
  });

  function normalizeFavoriteModels(raw: unknown, fallback: string[]): string[] {
    if (!Array.isArray(raw)) return [...fallback];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const clean = item.trim().slice(0, 120);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= 40) break;
    }
    return out;
  }

  function readConfig(): AppConfig {
    const buildDefault = (): AppConfig => {
      const migrated = migrateLegacyConfigToProviders({ brain: DEFAULT_CFG.brain });
      return {
        ...DEFAULT_CFG,
        favoriteModels: [...DEFAULT_FAVORITE_MODELS],
        activeProviderId: migrated.activeProviderId,
        providers: migrated.providers,
        smartRouting: { agyImageEnabled: true },
      };
    };
    if (!existsSync(paths.configPath)) return buildDefault();
    const p = safeParseJson<Partial<AppConfig>>(readFileSync(paths.configPath, 'utf8'));
    if (!p || typeof p !== 'object') return buildDefault();
    const brain: BrainId = typeof p.brain === 'string' && VALID_BRAIN_IDS.has(p.brain as BrainId) ? (p.brain as BrainId) : 'antigravity';
    const effort: EffortLevel = typeof p.effort === 'string' && VALID_EFFORTS.has(p.effort as EffortLevel) ? (p.effort as EffortLevel) : 'high';
    const codegMode: CodegMode | undefined =
      typeof p.codegMode === 'string' && VALID_CODEG_MODES.has(p.codegMode as CodegMode) ? (p.codegMode as CodegMode) : undefined;
    const legacyFields = {
      brain,
      model: typeof p.model === 'string' ? p.model : '',
      geminiApiKey: typeof p.geminiApiKey === 'string' && p.geminiApiKey.trim() ? p.geminiApiKey.trim() : undefined,
      agyPath: typeof p.agyPath === 'string' && p.agyPath.trim() ? p.agyPath.trim() : undefined,
      openaiApiKey: typeof p.openaiApiKey === 'string' && p.openaiApiKey.trim() ? p.openaiApiKey.trim() : undefined,
      openaiBaseUrl: typeof p.openaiBaseUrl === 'string' && p.openaiBaseUrl.trim() ? p.openaiBaseUrl.trim() : undefined,
      openaiModel: typeof p.openaiModel === 'string' && p.openaiModel.trim() ? p.openaiModel.trim() : undefined,
      anthropicApiKey: typeof p.anthropicApiKey === 'string' && p.anthropicApiKey.trim() ? p.anthropicApiKey.trim() : undefined,
      anthropicBaseUrl: typeof p.anthropicBaseUrl === 'string' && p.anthropicBaseUrl.trim() ? p.anthropicBaseUrl.trim() : undefined,
      anthropicModel: typeof p.anthropicModel === 'string' && p.anthropicModel.trim() ? p.anthropicModel.trim() : undefined,
    };
    const { providers, activeProviderId } = migrateLegacyConfigToProviders(legacyFields, p.providers, p.activeProviderId);
    return {
      brain,
      model: legacyFields.model,
      effort,
      favoriteModels: normalizeFavoriteModels(p.favoriteModels, [...DEFAULT_FAVORITE_MODELS]),
      activeProviderId,
      providers,
      smartRouting: sanitizeSmartRouting(p.smartRouting),
      geminiApiKey: legacyFields.geminiApiKey,
      agyPath: legacyFields.agyPath,
      openaiApiKey: legacyFields.openaiApiKey,
      openaiBaseUrl: legacyFields.openaiBaseUrl,
      openaiModel: legacyFields.openaiModel,
      anthropicApiKey: legacyFields.anthropicApiKey,
      anthropicBaseUrl: legacyFields.anthropicBaseUrl,
      anthropicModel: legacyFields.anthropicModel,
      hotkey: typeof p.hotkey === 'string' && p.hotkey.trim() ? p.hotkey.trim() : DEFAULT_CFG.hotkey,
      ...(codegMode !== undefined ? { codegMode } : {}),
      ...(typeof p.codegAttachUrl === 'string' && p.codegAttachUrl.trim() ? { codegAttachUrl: p.codegAttachUrl.trim() } : {}),
      ...(typeof p.codegAttachToken === 'string' && p.codegAttachToken.trim() ? { codegAttachToken: p.codegAttachToken.trim() } : {}),
      ...(typeof p.codegDataDir === 'string' && p.codegDataDir.trim() ? { codegDataDir: p.codegDataDir.trim() } : {}),
      ...(typeof p.memoryEmbeddingEnabled === 'boolean' ? { memoryEmbeddingEnabled: p.memoryEmbeddingEnabled } : {}),
      ...(typeof p.memoryEmbeddingModel === 'string' && p.memoryEmbeddingModel.trim() ? { memoryEmbeddingModel: p.memoryEmbeddingModel.trim() } : {}),
    };
  }

  function writeConfig(patch: Partial<AppConfig>): AppConfig {
    const cur = readConfig();
    const p = patch && typeof patch === 'object' ? patch : {};
    const optStr = (val: unknown, fallback?: string): string | undefined =>
      typeof val === 'string' ? (val.trim() || undefined) : fallback;
    const optSecret = (val: unknown, fallback?: string): string | undefined => {
      if (typeof val !== 'string') return fallback;
      const trimmed = val.trim();
      if (!trimmed) return undefined;
      if (fallback && trimmed === maskSecret(fallback)) return fallback;
      return trimmed;
    };
    const nextCodegMode: CodegMode | undefined =
      typeof p.codegMode === 'string' && VALID_CODEG_MODES.has(p.codegMode as CodegMode)
        ? (p.codegMode as CodegMode)
        : cur.codegMode;
    const nextAttachUrl = optStr(p.codegAttachUrl, cur.codegAttachUrl);
    const nextAttachToken = optSecret(p.codegAttachToken, cur.codegAttachToken);
    const nextCodegDataDir = optStr(p.codegDataDir, cur.codegDataDir);
    const nextMemEmbEnabled =
      typeof p.memoryEmbeddingEnabled === 'boolean' ? p.memoryEmbeddingEnabled : cur.memoryEmbeddingEnabled;
    const nextMemEmbModel = optStr(p.memoryEmbeddingModel, cur.memoryEmbeddingModel);

    const nextLegacy = {
      geminiApiKey: optSecret(p.geminiApiKey, cur.geminiApiKey),
      agyPath: optStr(p.agyPath, cur.agyPath),
      openaiApiKey: optSecret(p.openaiApiKey, cur.openaiApiKey),
      openaiBaseUrl: optStr(p.openaiBaseUrl, cur.openaiBaseUrl),
      openaiModel: optStr(p.openaiModel, cur.openaiModel),
      anthropicApiKey: optSecret(p.anthropicApiKey, cur.anthropicApiKey),
      anthropicBaseUrl: optStr(p.anthropicBaseUrl, cur.anthropicBaseUrl),
      anthropicModel: optStr(p.anthropicModel, cur.anthropicModel),
    };

    const baseProviders = Array.isArray(p.providers)
      ? migrateLegacyConfigToProviders(nextLegacy, p.providers, p.activeProviderId ?? cur.activeProviderId).providers
      : (cur.providers ?? migrateLegacyConfigToProviders(nextLegacy).providers);

    const syncedProviders = applyLegacyPatchToProviders(baseProviders, p, nextLegacy);
    let nextBrain: BrainId =
      typeof p.brain === 'string' && VALID_BRAIN_IDS.has(p.brain as BrainId) ? (p.brain as BrainId) : cur.brain;
    let nextActiveProviderId = cur.activeProviderId || brainIdToBuiltinProviderId(nextBrain);

    if (typeof p.activeProviderId === 'string' && p.activeProviderId.trim()) {
      const target = syncedProviders.find((prov) => prov.id === p.activeProviderId!.trim());
      if (target) {
        nextActiveProviderId = target.id;
        nextBrain = providerKindToBrainId(target.kind);
      }
    } else if (typeof p.brain === 'string' && VALID_BRAIN_IDS.has(p.brain as BrainId)) {
      const curActive = syncedProviders.find((prov) => prov.id === nextActiveProviderId);
      if (!curActive || providerKindToBrainId(curActive.kind) !== nextBrain) {
        nextActiveProviderId = brainIdToBuiltinProviderId(nextBrain);
      }
    }

    if (!syncedProviders.some((prov) => prov.id === nextActiveProviderId)) {
      nextActiveProviderId = brainIdToBuiltinProviderId(nextBrain);
    }

    const next: AppConfig = {
      brain: nextBrain,
      model: typeof p.model === 'string' ? p.model : cur.model,
      effort: typeof p.effort === 'string' && VALID_EFFORTS.has(p.effort as EffortLevel) ? (p.effort as EffortLevel) : cur.effort,
      favoriteModels: p.favoriteModels !== undefined ? normalizeFavoriteModels(p.favoriteModels, cur.favoriteModels) : cur.favoriteModels,
      activeProviderId: nextActiveProviderId,
      providers: syncedProviders,
      smartRouting: p.smartRouting !== undefined ? sanitizeSmartRouting(p.smartRouting, cur.smartRouting) : sanitizeSmartRouting(cur.smartRouting),
      geminiApiKey: nextLegacy.geminiApiKey,
      agyPath: nextLegacy.agyPath,
      openaiApiKey: nextLegacy.openaiApiKey,
      openaiBaseUrl: nextLegacy.openaiBaseUrl,
      openaiModel: nextLegacy.openaiModel,
      anthropicApiKey: nextLegacy.anthropicApiKey,
      anthropicBaseUrl: nextLegacy.anthropicBaseUrl,
      anthropicModel: nextLegacy.anthropicModel,
      hotkey: typeof p.hotkey === 'string' && p.hotkey.trim() ? p.hotkey.trim() : cur.hotkey,
      ...(nextCodegMode !== undefined ? { codegMode: nextCodegMode } : {}),
      ...(nextAttachUrl !== undefined ? { codegAttachUrl: nextAttachUrl } : {}),
      ...(nextAttachToken !== undefined ? { codegAttachToken: nextAttachToken } : {}),
      ...(nextCodegDataDir !== undefined ? { codegDataDir: nextCodegDataDir } : {}),
      ...(nextMemEmbEnabled !== undefined ? { memoryEmbeddingEnabled: nextMemEmbEnabled } : {}),
      ...(nextMemEmbModel !== undefined ? { memoryEmbeddingModel: nextMemEmbModel } : {}),
    };
    atomicWriteFile(paths.configPath, JSON.stringify(next, null, 2));
    return next;
  }

  function getPublicConfig(): PublicAppConfig {
    const cfg = readConfig();
    const providers = cfg.providers ?? [];
    const activeProviderId = cfg.activeProviderId || brainIdToBuiltinProviderId(cfg.brain);
    return {
      brain: cfg.brain,
      model: cfg.model,
      effort: cfg.effort,
      favoriteModels: cfg.favoriteModels,
      activeProviderId,
      providers: providers.map((prov) => toPublicProviderProfile(prov)),
      smartRouting: sanitizeSmartRouting(cfg.smartRouting),
      hasGeminiApiKey: Boolean(cfg.geminiApiKey),
      geminiApiKeyMasked: maskSecret(cfg.geminiApiKey),
      agyPath: cfg.agyPath ?? null,
      hasOpenaiApiKey: Boolean(cfg.openaiApiKey),
      openaiApiKeyMasked: maskSecret(cfg.openaiApiKey),
      openaiBaseUrl: cfg.openaiBaseUrl ?? '',
      openaiModel: cfg.openaiModel ?? '',
      hasAnthropicApiKey: Boolean(cfg.anthropicApiKey),
      anthropicApiKeyMasked: maskSecret(cfg.anthropicApiKey),
      anthropicBaseUrl: cfg.anthropicBaseUrl ?? '',
      anthropicModel: cfg.anthropicModel ?? '',
      hotkey: cfg.hotkey,
      codegMode: cfg.codegMode ?? 'auto',
      codegAttachUrl: cfg.codegAttachUrl ?? '',
      hasCodegAttachToken: Boolean(cfg.codegAttachToken),
      codegAttachTokenMasked: maskSecret(cfg.codegAttachToken),
      codegDataDir: cfg.codegDataDir ?? '',
      memoryEmbeddingEnabled: cfg.memoryEmbeddingEnabled ?? true,
      memoryEmbeddingModel: cfg.memoryEmbeddingModel ?? '',
      workspaceDir: paths.workspaceDir,
      growDir: paths.growDir,
    };
  }

  function listProviders(): ProviderProfile[] {
    return readConfig().providers ?? [];
  }

  function getProvider(id: string): ProviderProfile | null {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) return null;
    return listProviders().find((p) => p.id === cleanId) ?? null;
  }

  function upsertProvider(input: UpsertProviderInput): {
    provider: ProviderProfile;
    providers: ProviderProfile[];
    activeProviderId: string;
  } {
    const cur = readConfig();
    const { provider, providers } = upsertProviderInList(cur.providers ?? [], input);
    const patch: Partial<AppConfig> = { providers };

    // 若编辑了对应老四通道的内建槽，同步反映到老配置字段以保持 100% 双向兼容
    if (provider.id === BUILTIN_PROVIDER_IDS.antigravity) {
      patch.agyPath = provider.binaryPath ?? '';
    } else if (provider.id === BUILTIN_PROVIDER_IDS.openai) {
      patch.openaiApiKey = provider.apiKey ?? '';
      patch.openaiBaseUrl = provider.baseUrl && provider.baseUrl !== 'https://api.openai.com/v1' ? provider.baseUrl : '';
      patch.openaiModel = provider.defaultModel ?? '';
    } else if (provider.id === BUILTIN_PROVIDER_IDS.anthropic) {
      patch.anthropicApiKey = provider.apiKey ?? '';
      patch.anthropicBaseUrl = provider.baseUrl && provider.baseUrl !== 'https://api.anthropic.com' ? provider.baseUrl : '';
      patch.anthropicModel = provider.defaultModel ?? '';
    } else if (provider.id === BUILTIN_PROVIDER_IDS.gemini) {
      patch.geminiApiKey = provider.apiKey ?? '';
    }

    if (input.setAsActive === true && provider.enabled) {
      patch.activeProviderId = provider.id;
      patch.brain = providerKindToBrainId(provider.kind);
      if (provider.defaultModel) patch.model = provider.defaultModel;
    }

    const saved = writeConfig(patch);
    const savedProvider = (saved.providers ?? []).find((p) => p.id === provider.id) ?? provider;
    return {
      provider: savedProvider,
      providers: saved.providers ?? [],
      activeProviderId: saved.activeProviderId || brainIdToBuiltinProviderId(saved.brain),
    };
  }

  function deleteProvider(id: string):
    | { ok: true; providers: ProviderProfile[]; activeProviderId: string }
    | { ok: false; status: number; error: string } {
    const cur = readConfig();
    const res = deleteProviderFromList(cur.providers ?? [], id);
    if (!res.ok) return res;
    const patch: Partial<AppConfig> = { providers: res.providers };
    if (cur.activeProviderId === id) {
      patch.activeProviderId = BUILTIN_PROVIDER_IDS.antigravity;
      patch.brain = 'antigravity';
    }
    const saved = writeConfig(patch);
    return {
      ok: true,
      providers: saved.providers ?? [],
      activeProviderId: saved.activeProviderId || BUILTIN_PROVIDER_IDS.antigravity,
    };
  }

  function updateProviderModels(id: string, models: ProviderModelEntry[]): ProviderProfile | null {
    const cur = readConfig();
    const list = cur.providers ?? [];
    const idx = list.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    const nextList = [...list];
    const cleanModels = sanitizeModelEntries(models);
    const updated: ProviderProfile = {
      ...nextList[idx]!,
      models: cleanModels,
      updatedAt: new Date().toISOString(),
    };
    nextList[idx] = updated;
    writeConfig({ providers: nextList });
    return updated;
  }

  function getAllSecrets(): string[] {
    const cfg = readConfig();
    const out: string[] = [];
    for (const s of [cfg.geminiApiKey, cfg.openaiApiKey, cfg.anthropicApiKey, cfg.codegAttachToken, ...collectProviderSecrets(cfg.providers)]) {
      if (typeof s === 'string' && s.trim()) out.push(s.trim());
    }
    return Array.from(new Set(out));
  }

  function kvPath(key: string): string {
    const target = resolve(paths.kvDir, encodeKvFilename(key));
    const rel = relative(paths.kvDir, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Invalid KV key path');
    return target;
  }

  return {
    paths,
    db,
    readConfig,
    writeConfig,
    updateConfig: writeConfig,
    getPublicConfig,
    listProviders,
    getProvider,
    upsertProvider,
    deleteProvider,
    updateProviderModels,
    getAllSecrets,
    listSessions: () => stmtListSessions.all().map(mapSession),
    createSession(title = '新对话') {
      const id = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const now = Date.now();
      const safeTitle = typeof title === 'string' && title.trim() ? title.trim() : '新对话';
      stmtInsertSession.run(id, safeTitle, now, now);
      return mapSession({ id, title: safeTitle, created_at: now, updated_at: now, message_count: 0, last_content: '' });
    },
    getSession(id: string) {
      const r = stmtGetSession.get(id);
      return r ? mapSession(r) : null;
    },
    renameSession(id: string, title: string) {
      const clean = typeof title === 'string' ? title.trim().slice(0, 80) : '';
      if (!clean) throw new Error('会话标题不能为空');
      const res = stmtRenameSession.run(clean, Date.now(), id);
      if (res.changes === 0) return null;
      const r = stmtGetSession.get(id);
      return r ? mapSession(r) : null;
    },
    deleteSession(id: string): boolean {
      return txDeleteSession(id);
    },
    touchSession(id: string, title?: string) {
      const now = Date.now();
      if (typeof title === 'string' && title.trim()) stmtTouchTitle.run(now, title.trim().slice(0, 36), id);
      else stmtTouch.run(now, id);
    },
    listMessages(sid: string, limit = 200) {
      const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(1000, Math.floor(limit)) : 200;
      return stmtListMessages.all(sid, safeLimit).map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        role: r.role === 'user' ? ('user' as const) : ('assistant' as const),
        content: r.content,
        tags: r.tags,
        meta: r.meta ? safeParseJson(r.meta) : undefined,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    },
    getMessage(sessionId: string, messageId: string) {
      const r = stmtGetMessageWithRowid.get(messageId, sessionId);
      if (!r) return null;
      return {
        id: r.id,
        sessionId: r.session_id,
        role: r.role === 'user' ? ('user' as const) : ('assistant' as const),
        content: r.content,
        tags: r.tags,
        meta: r.meta ? safeParseJson(r.meta) : undefined,
        createdAt: new Date(r.created_at).toISOString(),
      };
    },
    updateMessageMeta(messageId: string, meta: unknown): boolean {
      const jsonStr = meta === undefined || meta === null ? null : JSON.stringify(meta);
      return stmtUpdateMessageMeta.run(jsonStr, messageId).changes > 0;
    },
    truncateFromMessage(sessionId: string, messageId: string) {
      return txTruncateFromMessage(sessionId, messageId);
    },
    readKV(key: string) {
      const fp = kvPath(key);
      if (!existsSync(fp)) return { exists: false, found: false };
      const parsed = safeParseJson<{ value?: unknown }>(readFileSync(fp, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return { exists: false, found: false };
      return { exists: true, found: true, value: parsed.value };
    },
    writeKV: (key: string, value: unknown) =>
      atomicWriteFile(kvPath(key), JSON.stringify({ key, value, updatedAt: Date.now() }, null, 2)),
    deleteKV(key: string) {
      const fp = kvPath(key);
      if (!existsSync(fp)) return false;
      unlinkSync(fp);
      return true;
    },
    vacuumInto(destPath: string): void {
      db.exec(`VACUUM INTO '${destPath.replace(/\\/g, '/').replace(/'/g, "''")}'`);
    },
    quickCheck(): boolean {
      try {
        const row = db.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
        return row?.quick_check === 'ok';
      } catch {
        return false;
      }
    },
    close() {
      for (const s of [
        stmtListSessions, stmtInsertSession, stmtGetSession, stmtTouchTitle, stmtTouch,
        stmtRenameSession, stmtDeleteSessionFts, stmtDeleteSessionMsgs, stmtDeleteSession, stmtListMessages,
        stmtGetMessageWithRowid, stmtUpdateMessageMeta, stmtTruncateFtsFrom, stmtTruncateMsgsFrom,
        stmtCountSessionMsgs, stmtResetSessionTitle,
      ]) {
        try { s.finalize(); } catch { /* ignore */ }
      }
      db.close(false);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
