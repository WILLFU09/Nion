import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { BlobStore } from './blobs';
import type { CollectionStore } from './collections';
import type { Scheduler } from './scheduler';
import type { SnapshotManager } from './snapshot';
import { atomicWriteFile, type Store, type WorkspacePaths } from './store';
import { isInsideDir } from './tools';

const MAGIC = Buffer.from('DBKBAK01', 'ascii');
const MAX_COMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const BLOB_HASH_RE = /^[a-f0-9]{64}$/;
const SAFE_KV_FILE_RE = /^[a-zA-Z0-9._-]{1,160}\.json$/;
const EXCLUDED_NAMES_LOWER = new Set(['node_modules', '.git', 'config.json', 'data']);

export interface BackupManifestEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface BackupManifest {
  format: 'dabaike-backup-v1';
  createdAt: string;
  appVersion: string;
  excludedSecrets: true;
  counts: {
    databases: number;
    modules: number;
    kv: number;
    blobs: number;
    echoIncluded: boolean;
  };
  entries: BackupManifestEntry[];
}

export interface BackupExportResult {
  bytes: Uint8Array;
  filename: string;
  manifest: BackupManifest;
}

export interface BackupLiveHandles {
  paths: WorkspacePaths;
  store: Store;
  snapshots: SnapshotManager;
  collections: CollectionStore;
  scheduler: Scheduler;
  blobs: BlobStore;
}

export interface StagedBackupEntry {
  path: string;
  kind: 'db' | 'echo' | 'module' | 'kv' | 'blob' | 'agents';
  targetAbs: string;
  bytes: Uint8Array;
}

export interface StagedBackup {
  manifest: BackupManifest;
  entries: StagedBackupEntry[];
}

export function formatTimestampTag(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function sha256Hex(data: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(data).digest('hex');
}

function dbTargetMap(paths: WorkspacePaths): Record<string, string> {
  return {
    'db/memory.db': paths.memoryDbPath,
    'db/snapshots.db': paths.snapshotsDbPath,
    'db/collections.db': paths.collectionsDbPath,
    'db/jobs.db': paths.jobsDbPath,
    'db/blobs-index.db': join(paths.blobsDir, 'index.db'),
  };
}

export function validateBackupEntryPath(rawPath: string, paths: WorkspacePaths): { kind: StagedBackupEntry['kind']; targetAbs: string } {
  if (typeof rawPath !== 'string' || !rawPath || /[\x00-\x1f\x7f\\:]/.test(rawPath) || rawPath.startsWith('/') || rawPath.endsWith('/')) {
    throw new Error(`备份包包含非法路径：${String(rawPath)}`);
  }
  const segs = rawPath.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') throw new Error(`备份包存在路径穿越风险：${rawPath}`);
    const low = seg.toLowerCase();
    if (low === 'config.json' || low.startsWith('.env')) {
      throw new Error(`备份包禁止包含密钥配置文件：${rawPath}`);
    }
  }

  const dbTargets = dbTargetMap(paths);
  if (rawPath in dbTargets) {
    return { kind: 'db', targetAbs: dbTargets[rawPath]! };
  }
  if (rawPath === 'grow/memory/ECHO.md') {
    return { kind: 'echo', targetAbs: paths.echoPath };
  }
  if (rawPath === 'data/agents.json') {
    return { kind: 'agents', targetAbs: paths.agentsConfigPath };
  }
  if (rawPath.startsWith('grow/ui/src/modules/')) {
    const subSegs = segs.slice(4);
    if (subSegs.length === 0) throw new Error(`非法模块路径：${rawPath}`);
    for (const s of subSegs) {
      const low = s.toLowerCase();
      if (EXCLUDED_NAMES_LOWER.has(low) || low.endsWith('.bak')) {
        throw new Error(`备份包包含禁止的模块路径：${rawPath}`);
      }
    }
    const modRoot = join(paths.growDir, 'ui', 'src', 'modules');
    const abs = resolve(modRoot, ...subSegs);
    if (!isInsideDir(abs, modRoot)) throw new Error(`模块路径越界：${rawPath}`);
    return { kind: 'module', targetAbs: abs };
  }
  if (rawPath.startsWith('data/kv/')) {
    if (segs.length !== 3 || !SAFE_KV_FILE_RE.test(segs[2]!)) {
      throw new Error(`备份包包含非法 KV 文件路径：${rawPath}`);
    }
    const abs = resolve(paths.kvDir, segs[2]!);
    if (!isInsideDir(abs, paths.kvDir)) throw new Error(`KV 路径越界：${rawPath}`);
    return { kind: 'kv', targetAbs: abs };
  }
  if (rawPath.startsWith('data/blobs/')) {
    if (segs.length !== 3 || !BLOB_HASH_RE.test(segs[2]!)) {
      throw new Error(`备份包包含非法 Blob 路径：${rawPath}`);
    }
    const abs = resolve(paths.blobsDir, segs[2]!);
    if (!isInsideDir(abs, paths.blobsDir)) throw new Error(`Blob 路径越界：${rawPath}`);
    return { kind: 'blob', targetAbs: abs };
  }

  throw new Error(`备份包包含不在白名单内的路径：${rawPath}`);
}

function collectModuleFiles(modulesDir: string): Array<{ rel: string; abs: string }> {
  const out: Array<{ rel: string; abs: string }> = [];
  if (!existsSync(modulesDir)) return out;
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const low = ent.name.toLowerCase();
      if (EXCLUDED_NAMES_LOWER.has(low) || low.endsWith('.bak') || low.startsWith('.env')) continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && !ent.name.includes(':')) {
        const rel = `grow/ui/src/modules/${relative(modulesDir, abs).replace(/\\/g, '/')}`;
        out.push({ rel, abs });
      }
    }
  };
  walk(modulesDir);
  return out;
}

function pruneEmptyDirs(dir: string, stopDir: string): void {
  for (let cur = dir; cur.length > stopDir.length && existsSync(cur); cur = dirname(cur)) {
    try {
      if (readdirSync(cur).length > 0) break;
      rmdirSync(cur);
    } catch {
      break;
    }
  }
}

export function exportWorkspaceBackup(handles: BackupLiveHandles, appVersion = '1.0.3'): BackupExportResult {
  const { paths, store, snapshots, collections, scheduler, blobs } = handles;
  const stageDir = mkdtempSync(join(tmpdir(), 'dabaike-export-'));
  try {
    const rawItems: Array<{ path: string; bytes: Uint8Array }> = [];
    let databasesCount = 0;
    let modulesCount = 0;
    let kvCount = 0;
    let blobsCount = 0;
    let echoIncluded = false;

    // 1. Consistent online SQLite snapshots via VACUUM INTO (all 5 WAL databases)
    const dbSpecs: Array<{ archivePath: string; tmpName: string; vacuum: (dest: string) => void }> = [
      { archivePath: 'db/memory.db', tmpName: 'memory.db', vacuum: (d) => store.vacuumInto(d) },
      { archivePath: 'db/snapshots.db', tmpName: 'snapshots.db', vacuum: (d) => snapshots.vacuumInto(d) },
      { archivePath: 'db/collections.db', tmpName: 'collections.db', vacuum: (d) => collections.vacuumInto(d) },
      { archivePath: 'db/jobs.db', tmpName: 'jobs.db', vacuum: (d) => scheduler.vacuumInto(d) },
      { archivePath: 'db/blobs-index.db', tmpName: 'blobs-index.db', vacuum: (d) => blobs.vacuumInto(d) },
    ];
    for (const spec of dbSpecs) {
      const dest = join(stageDir, spec.tmpName);
      spec.vacuum(dest);
      const bytes = new Uint8Array(readFileSync(dest));
      rawItems.push({ path: spec.archivePath, bytes });
      databasesCount += 1;
    }

    // 2. grow/memory/ECHO.md
    if (existsSync(paths.echoPath)) {
      try {
        if (lstatSync(paths.echoPath).isFile()) {
          rawItems.push({ path: 'grow/memory/ECHO.md', bytes: new Uint8Array(readFileSync(paths.echoPath)) });
          echoIncluded = true;
        }
      } catch { /* ignore */ }
    }

    // 3. grow/ui/src/modules/**
    const modsDir = join(paths.growDir, 'ui', 'src', 'modules');
    for (const f of collectModuleFiles(modsDir)) {
      rawItems.push({ path: f.rel, bytes: new Uint8Array(readFileSync(f.abs)) });
      modulesCount += 1;
    }

    // 4. data/kv/*.json (NEVER data/config.json!)
    if (existsSync(paths.kvDir)) {
      for (const ent of readdirSync(paths.kvDir, { withFileTypes: true })) {
        if (!ent.isFile() || !SAFE_KV_FILE_RE.test(ent.name)) continue;
        rawItems.push({ path: `data/kv/${ent.name}`, bytes: new Uint8Array(readFileSync(join(paths.kvDir, ent.name))) });
        kvCount += 1;
      }
    }

    // 5. data/blobs/<64-hex>
    if (existsSync(paths.blobsDir)) {
      for (const ent of readdirSync(paths.blobsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !BLOB_HASH_RE.test(ent.name)) continue;
        const hash = ent.name.toLowerCase();
        rawItems.push({ path: `data/blobs/${hash}`, bytes: new Uint8Array(readFileSync(join(paths.blobsDir, ent.name))) });
        blobsCount += 1;
      }
    }

    // 6. data/agents.json (user-defined multi-agent roles; contains zero API keys!)
    if (existsSync(paths.agentsConfigPath)) {
      try {
        if (lstatSync(paths.agentsConfigPath).isFile()) {
          rawItems.push({ path: 'data/agents.json', bytes: new Uint8Array(readFileSync(paths.agentsConfigPath)) });
        }
      } catch { /* ignore */ }
    }

    const entries: BackupManifestEntry[] = rawItems.map((it) => ({
      path: it.path,
      size: it.bytes.byteLength,
      sha256: sha256Hex(it.bytes),
    }));

    const manifest: BackupManifest = {
      format: 'dabaike-backup-v1',
      createdAt: new Date().toISOString(),
      appVersion,
      excludedSecrets: true,
      counts: {
        databases: databasesCount,
        modules: modulesCount,
        kv: kvCount,
        blobs: blobsCount,
        echoIncluded,
      },
      entries,
    };

    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const totalDataBytes = rawItems.reduce((sum, it) => sum + it.bytes.byteLength, 0);
    const rawArchive = new Uint8Array(MAGIC.byteLength + 4 + manifestBytes.byteLength + totalDataBytes);
    rawArchive.set(MAGIC, 0);
    new DataView(rawArchive.buffer, rawArchive.byteOffset, rawArchive.byteLength).setUint32(MAGIC.byteLength, manifestBytes.byteLength, false);
    rawArchive.set(manifestBytes, MAGIC.byteLength + 4);

    let offset = MAGIC.byteLength + 4 + manifestBytes.byteLength;
    for (const it of rawItems) {
      rawArchive.set(it.bytes, offset);
      offset += it.bytes.byteLength;
    }

    const compressed = Bun.gzipSync(rawArchive, { level: 6 });
    const filename = `dabaike-backup-${formatTimestampTag()}.dabaike`;
    return { bytes: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength), filename, manifest };
  } finally {
    try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function validateAndStageBackup(archiveBytes: Uint8Array, paths: WorkspacePaths): StagedBackup {
  if (!(archiveBytes instanceof Uint8Array) || archiveBytes.byteLength < 16) {
    throw new Error('备份文件为空或格式损坏');
  }
  if (archiveBytes.byteLength > MAX_COMPRESSED_BYTES) {
    throw new Error('备份文件体积超过 256MB 上限');
  }

  let raw: Uint8Array;
  try {
    const copied = new Uint8Array(archiveBytes.byteLength);
    copied.set(archiveBytes);
    const out = Bun.gunzipSync(copied);
    raw = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch {
    throw new Error('备份文件解压失败，请确认这是有效的大白壳备份包');
  }
  if (raw.byteLength > MAX_UNCOMPRESSED_BYTES || raw.byteLength < MAGIC.byteLength + 4) {
    throw new Error('备份包解压后体积异常');
  }
  for (let i = 0; i < MAGIC.byteLength; i++) {
    if (raw[i] !== MAGIC[i]) throw new Error('无效的大白壳备份包头标识');
  }

  const manifestLen = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(MAGIC.byteLength, false);
  if (manifestLen === 0 || manifestLen > MAX_MANIFEST_BYTES || MAGIC.byteLength + 4 + manifestLen > raw.byteLength) {
    throw new Error('备份包清单长度损坏');
  }

  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(raw.subarray(MAGIC.byteLength + 4, MAGIC.byteLength + 4 + manifestLen))) as BackupManifest;
  } catch {
    throw new Error('备份包清单 JSON 解析失败');
  }

  if (!manifest || manifest.format !== 'dabaike-backup-v1' || !Array.isArray(manifest.entries)) {
    throw new Error('不支持的备份包格式版本');
  }
  if (manifest.entries.length > MAX_ENTRIES) {
    throw new Error('备份包文件数超出安全上限');
  }

  const seenPaths = new Set<string>();
  const stagedEntries: StagedBackupEntry[] = [];
  let cursor = MAGIC.byteLength + 4 + manifestLen;

  const verifyDir = mkdtempSync(join(tmpdir(), 'dabaike-verify-'));
  try {
    for (let i = 0; i < manifest.entries.length; i++) {
      const ent = manifest.entries[i]!;
      if (!ent || typeof ent.path !== 'string' || typeof ent.size !== 'number' || !Number.isInteger(ent.size) || ent.size < 0) {
        throw new Error(`备份清单条目 #${i} 非法`);
      }
      if (seenPaths.has(ent.path)) throw new Error(`备份包包含重复路径：${ent.path}`);
      seenPaths.add(ent.path);

      const { kind, targetAbs } = validateBackupEntryPath(ent.path, paths);
      if (cursor + ent.size > raw.byteLength) {
        throw new Error(`备份包数据截断：${ent.path}`);
      }
      const slice = raw.slice(cursor, cursor + ent.size);
      cursor += ent.size;

      const actualHash = sha256Hex(slice);
      if (actualHash !== String(ent.sha256 || '').toLowerCase()) {
        throw new Error(`备份文件 SHA-256 校验失败：${ent.path}`);
      }

      if (kind === 'db') {
        const tmpDb = join(verifyDir, `verify_${i}.db`);
        atomicWriteFile(tmpDb, slice);
        let checkDb: Database | null = null;
        try {
          checkDb = new Database(tmpDb, { readonly: true });
          const row = checkDb.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
          if (row?.quick_check !== 'ok') {
            throw new Error(`数据库完整性检查未通过：${ent.path}`);
          }
        } catch (err) {
          throw new Error(`数据库校验失败 (${ent.path})：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          try { checkDb?.close(); } catch { /* ignore */ }
        }
      }

      stagedEntries.push({ path: ent.path, kind, targetAbs, bytes: slice });
    }

    if (cursor !== raw.byteLength) {
      throw new Error('备份包末尾存在未声明的多余数据');
    }
  } finally {
    try { rmSync(verifyDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  return { manifest, entries: stagedEntries };
}

/**
 * Applies a pre-validated backup onto disk.
 * MUST ONLY BE CALLED while all 5 live SQLite DB handles are CLOSED.
 * NEVER modifies data/config.json.
 */
export function applyStagedBackup(staged: StagedBackup, paths: WorkspacePaths): void {
  const dbEntries = staged.entries.filter((e) => e.kind === 'db');
  const modEntries = staged.entries.filter((e) => e.kind === 'module');
  const kvEntries = staged.entries.filter((e) => e.kind === 'kv');
  const blobEntries = staged.entries.filter((e) => e.kind === 'blob');
  const echoEntry = staged.entries.find((e) => e.kind === 'echo');
  const agentsEntry = staged.entries.find((e) => e.kind === 'agents');

  // 1. Replace SQLite databases and remove stale -wal / -shm sidecars
  for (const e of dbEntries) {
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${e.targetAbs}${suffix}`;
      if (existsSync(sidecar)) {
        try { unlinkSync(sidecar); } catch { /* ignore */ }
      }
    }
    atomicWriteFile(e.targetAbs, e.bytes);
  }

  // 2. Restore ECHO.md (keep .bak of previous ECHO.md)
  if (echoEntry) {
    if (existsSync(paths.echoPath)) {
      try { copyFileSync(paths.echoPath, `${paths.echoPath}.bak`); } catch { /* ignore */ }
    }
    atomicWriteFile(paths.echoPath, echoEntry.bytes);
  }

  // 3. Synchronize grow/ui/src/modules/**
  const modsRoot = join(paths.growDir, 'ui', 'src', 'modules');
  mkdirSync(modsRoot, { recursive: true });
  const wantedModSet = new Set(modEntries.map((e) => e.path));
  for (const cur of collectModuleFiles(modsRoot)) {
    if (!wantedModSet.has(cur.rel)) {
      try {
        unlinkSync(cur.abs);
        pruneEmptyDirs(dirname(cur.abs), modsRoot);
      } catch { /* ignore */ }
    }
  }
  for (const e of modEntries) {
    atomicWriteFile(e.targetAbs, e.bytes);
  }

  // 4. Synchronize data/kv/*.json (NEVER touches data/config.json)
  mkdirSync(paths.kvDir, { recursive: true });
  const wantedKvFiles = new Set(kvEntries.map((e) => e.path.slice('data/kv/'.length)));
  for (const ent of readdirSync(paths.kvDir, { withFileTypes: true })) {
    if (ent.isFile() && SAFE_KV_FILE_RE.test(ent.name) && !wantedKvFiles.has(ent.name)) {
      try { unlinkSync(join(paths.kvDir, ent.name)); } catch { /* ignore */ }
    }
  }
  for (const e of kvEntries) {
    atomicWriteFile(e.targetAbs, e.bytes);
  }

  // 5. Synchronize data/blobs/<64-hex>
  mkdirSync(paths.blobsDir, { recursive: true });
  const wantedBlobHashes = new Set(blobEntries.map((e) => e.path.slice('data/blobs/'.length)));
  for (const ent of readdirSync(paths.blobsDir, { withFileTypes: true })) {
    if (ent.isFile() && BLOB_HASH_RE.test(ent.name) && !wantedBlobHashes.has(ent.name.toLowerCase())) {
      try { unlinkSync(join(paths.blobsDir, ent.name)); } catch { /* ignore */ }
    }
  }
  for (const e of blobEntries) {
    atomicWriteFile(e.targetAbs, e.bytes);
  }

  // 6. Restore data/agents.json if present in backup
  if (agentsEntry) {
    atomicWriteFile(agentsEntry.targetAbs, agentsEntry.bytes);
  }
}

export function saveEmergencyBackupFile(handles: BackupLiveHandles, prefix = 'pre-import'): string {
  const backupDir = join(handles.paths.dataDir, 'upgrade-backups');
  mkdirSync(backupDir, { recursive: true });
  const exported = exportWorkspaceBackup(handles);
  const dest = join(backupDir, `${prefix}-${formatTimestampTag()}.dabaike`);
  atomicWriteFile(dest, exported.bytes);
  return dest;
}
