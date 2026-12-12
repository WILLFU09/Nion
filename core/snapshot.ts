import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkspacePaths } from './store';
import { isInsideDir, resolveRealPath } from './tools';

export type SnapshotSource = 'auto' | 'external' | 'manual';
export interface SnapshotMeta { id: string; title: string; source: SnapshotSource; pinned: boolean; fileCount: number; createdAt: string; durationMs?: number; }

const EXCLUDED_LOWER = new Set(['node_modules', '.git', 'data', 'echo.md', 'config.json']);
const SNAPSHOT_PROCESS_ID = crypto.randomUUID().slice(0, 8);
const IS_WIN = process.platform === 'win32';
let snapshotSequence = 0;

export function isWhitelistedRelPath(relPosix: string): boolean {
  if (typeof relPosix !== 'string' || !relPosix || /[\x00-\x1f\x7f:]/.test(relPosix)) return false;
  const norm = relPosix.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.endsWith('/')) return false;
  const segs = norm.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return false;
    const low = seg.toLowerCase();
    if (EXCLUDED_LOWER.has(low) || low.endsWith('.bak') || low.startsWith('.env')) return false;
  }
  return norm === 'AGENTS.md' || norm === 'ui/index.html' || norm.startsWith('ui/src/') || norm.startsWith('brains/');
}

type WorkspaceFile = { rel: string; abs: string };

function lstatIfPresent(path: string) {
  try {
    return lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    return undefined;
  }
}

function collectWhitelistedFiles(growDir: string): WorkspaceFile[] {
  const out: WorkspaceFile[] = [];
  const walk = (dir: string, relPrefix: string) => {
    if (!lstatIfPresent(dir)?.isDirectory()) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const rel = `${relPrefix}/${ent.name}`;
      if (!isWhitelistedRelPath(rel) || ent.name.includes('\\')) continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) out.push({ rel, abs });
    }
  };
  const addFile = (rel: string) => {
    const abs = join(growDir, rel);
    if (lstatIfPresent(abs)?.isFile()) out.push({ rel, abs });
  };
  if (!lstatIfPresent(growDir)?.isDirectory()) throw new Error('自生长目录不可用');
  addFile('AGENTS.md');
  if (lstatIfPresent(join(growDir, 'ui'))?.isDirectory()) {
    addFile('ui/index.html');
    walk(join(growDir, 'ui', 'src'), 'ui/src');
  }
  walk(join(growDir, 'brains'), 'brains');
  return out;
}

type SnapRow = { id: string; title: string; source: string; pinned: number; file_count: number; created_at: number };
type SnapFileRow = { rel_path: string; content: Uint8Array };
const pathKey = (rel: string) => IS_WIN ? rel.toLowerCase() : rel;

function restoreWorkspace(growDir: string, rows: SnapFileRow[]) {
  const currentFiles = new Map(collectWhitelistedFiles(growDir).map((f) => [pathKey(f.rel), f]));
  const realGrow = resolveRealPath(growDir);
  const desiredPaths = new Set<string>();
  const desiredDirs = new Set<string>();
  const writes: Array<WorkspaceFile & { content: Uint8Array }> = [];
  const replaced: WorkspaceFile[] = [];

  for (const { rel_path: rel, content } of rows) {
    if (rel.startsWith('/') || rel.includes('\\') || !isWhitelistedRelPath(rel) || !(content instanceof Uint8Array)) {
      throw new Error(`快照文件条目无效：${rel}`);
    }
    const key = pathKey(rel);
    if (desiredPaths.has(key)) throw new Error(`快照包含重复路径：${rel}`);
    desiredPaths.add(key);

    let abs = growDir;
    for (const segment of rel.split('/')) {
      abs = join(abs, segment);
      if (lstatIfPresent(abs)?.isSymbolicLink()) throw new Error(`回滚路径包含符号链接或目录联接：${rel}`);
    }
    if (!isInsideDir(abs, growDir) || !isInsideDir(resolveRealPath(abs), realGrow)) {
      throw new Error(`回滚路径超出自生长目录：${rel}`);
    }
    for (let dir = dirname(abs); dir !== growDir; dir = dirname(dir)) desiredDirs.add(pathKey(dir));

    const current = currentFiles.get(key);
    if (current?.rel === rel && Buffer.compare(readFileSync(current.abs), content) === 0) continue;
    if (current) replaced.push(current);
    writes.push({ rel, abs, content });
  }

  const removed = Array.from(currentFiles).filter(([key]) => !desiredPaths.has(key)).map(([, file]) => file);
  if (removed.length === 0 && writes.length === 0) return 0;

  // Stage new files on the same volume and keep the originals by rename until the whole restore succeeds.
  const stagingDir = mkdtempSync(join(growDir, '.snapshot-rollback-'));
  const undo: Array<() => void> = [];
  let keepBackups = false;
  const removeEmptyDir = (dir: string) => {
    rmdirSync(dir);
    undo.push(() => mkdirSync(dir));
  };
  try {
    const staged = writes.map((file, i) => {
      const source = join(stagingDir, `new-${i}`);
      writeFileSync(source, file.content);
      return { ...file, source };
    });

    for (const { rel, abs } of [...replaced, ...removed]) {
      const backup = join(stagingDir, 'original', rel);
      mkdirSync(dirname(backup), { recursive: true });
      renameSync(abs, backup);
      undo.push(() => renameSync(backup, abs));
    }
    for (const { abs } of removed) {
      for (let dir = dirname(abs); dir !== growDir && lstatIfPresent(dir)?.isDirectory(); dir = dirname(dir)) {
        if (desiredDirs.has(pathKey(dir)) || readdirSync(dir).length > 0) break;
        removeEmptyDir(dir);
      }
    }
    for (const { rel, abs, source } of staged) {
      let parent = growDir;
      for (const segment of rel.split('/').slice(0, -1)) {
        parent = join(parent, segment);
        const existing = lstatIfPresent(parent);
        if (!existing) {
          const dir = parent;
          mkdirSync(dir);
          undo.push(() => rmdirSync(dir));
        } else if (!existing.isDirectory()) {
          throw new Error(`回滚目录被占用：${rel}`);
        }
      }
      const existing = lstatIfPresent(abs);
      // An empty directory can be replaced with a file. Any excluded contents stay in place.
      if (existing?.isDirectory()) removeEmptyDir(abs);
      else if (existing) throw new Error(`回滚目标出现未备份的文件：${rel}`);
      renameSync(source, abs);
      undo.push(() => renameSync(abs, source));
    }
  } catch (err) {
    const failures: string[] = [];
    for (const revert of undo.reverse()) {
      try {
        revert();
      } catch (undoErr) {
        failures.push(String(undoErr));
      }
    }
    if (failures.length > 0) {
      keepBackups = true;
      throw new Error(`工作区自动恢复未完成，备份保留于 ${stagingDir}。原因：${String(err)}；恢复错误：${failures.join('；')}`, { cause: err });
    }
    throw new Error(`工作区已恢复到回滚前状态。原因：${String(err)}`, { cause: err });
  } finally {
    if (!keepBackups) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[snapshot] 无法清理回滚临时目录 ${stagingDir}：${String(err)}`);
      }
    }
  }
  return removed.length;
}

const mapSnap = (r: SnapRow): SnapshotMeta => ({
  id: r.id,
  title: r.title,
  source: r.source === 'external' || r.source === 'manual' ? r.source : 'auto',
  pinned: Boolean(r.pinned),
  fileCount: r.file_count,
  createdAt: new Date(r.created_at).toISOString(),
});

export interface SnapshotManagerOptions {
  /** 自动保留的非固定快照上限（默认 200，内容去重后磁盘占用极低） */
  maxUnpinned?: number;
}

export function createSnapshotManager(paths: WorkspacePaths, opts: SnapshotManagerOptions = {}) {
  const maxUnpinned = Math.max(1, Math.floor(opts.maxUnpinned ?? 200));
  const db = new Database(paths.snapshotsDbPath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS snapshots (id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, file_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_snapshots_pinned_created ON snapshots(pinned, created_at DESC);
    CREATE TABLE IF NOT EXISTS snapshot_blobs (hash TEXT PRIMARY KEY, content BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS snapshot_entries (snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE, rel_path TEXT NOT NULL, hash TEXT NOT NULL REFERENCES snapshot_blobs(hash), PRIMARY KEY (snapshot_id, rel_path));
    CREATE INDEX IF NOT EXISTS idx_snapshot_entries_hash ON snapshot_entries(hash);
    CREATE TABLE IF NOT EXISTS snapshot_files (snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE, rel_path TEXT NOT NULL, content BLOB NOT NULL, PRIMARY KEY (snapshot_id, rel_path));
  `);

  const stmtList = db.prepare<SnapRow, []>('SELECT * FROM snapshots ORDER BY created_at DESC, rowid DESC');
  const stmtGet = db.prepare<SnapRow, [string]>('SELECT * FROM snapshots WHERE id = ?');
  const stmtLatest = db.prepare<SnapRow, [string | null, string | null]>(
    'SELECT * FROM snapshots WHERE (? IS NULL OR id != ?) ORDER BY created_at DESC, rowid DESC LIMIT 1'
  );
  const stmtInsertSnap = db.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?, ?)');
  const stmtInsertBlob = db.prepare('INSERT OR IGNORE INTO snapshot_blobs (hash, content) VALUES (?, ?)');
  const stmtInsertEntry = db.prepare('INSERT INTO snapshot_entries (snapshot_id, rel_path, hash) VALUES (?, ?, ?)');
  const stmtPrune = db.prepare('DELETE FROM snapshots WHERE id IN (SELECT id FROM snapshots WHERE pinned = 0 AND id != ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)');
  const stmtGcBlobs = db.prepare('DELETE FROM snapshot_blobs WHERE hash NOT IN (SELECT DISTINCT hash FROM snapshot_entries)');
  const stmtPatch = db.prepare('UPDATE snapshots SET title = ?, pinned = ? WHERE id = ?');
  const stmtRemove = db.prepare('DELETE FROM snapshots WHERE id = ?');
  const stmtGetEntries = db.prepare<SnapFileRow, [string]>(
    'SELECT e.rel_path AS rel_path, b.content AS content FROM snapshot_entries e JOIN snapshot_blobs b ON b.hash = e.hash WHERE e.snapshot_id = ?'
  );
  const stmtGetLegacyFiles = db.prepare<SnapFileRow, [string]>('SELECT rel_path, content FROM snapshot_files WHERE snapshot_id = ?');
  const stmtStats = db.prepare<{ snap_cnt: number; blob_cnt: number; blob_bytes: number }, []>(
    'SELECT (SELECT COUNT(*) FROM snapshots) AS snap_cnt, (SELECT COUNT(*) FROM snapshot_blobs) AS blob_cnt, COALESCE((SELECT SUM(LENGTH(content)) FROM snapshot_blobs), 0) AS blob_bytes'
  );

  const txCreate = db.transaction((id: string, title: string, source: SnapshotSource, pinned: number, now: number, files: Array<{ rel: string; hash: string; buf: Buffer }>) => {
    stmtInsertSnap.run(id, title, source, pinned, files.length, now);
    for (const f of files) {
      stmtInsertBlob.run(f.hash, f.buf);
      stmtInsertEntry.run(id, f.rel, f.hash);
    }
    const pruned = stmtPrune.run(id, maxUnpinned - (pinned ? 0 : 1));
    if (pruned.changes > 0) stmtGcBlobs.run();
  });

  const txRemove = db.transaction((id: string) => {
    const res = stmtRemove.run(id);
    if (res.changes > 0) stmtGcBlobs.run();
    return res.changes > 0;
  });

  const get = (id: string) => {
    const r = stmtGet.get(id);
    return r ? mapSnap(r) : null;
  };

  const readForRollback = db.transaction((id: string) => {
    const snapshot = get(id);
    if (!snapshot) throw new Error(`Snapshot not found: ${id}`);
    const entries = stmtGetEntries.all(id);
    const rows = entries.length > 0 ? entries : stmtGetLegacyFiles.all(id);
    if (rows.length !== snapshot.fileCount) {
      throw new Error(`Snapshot corrupted: expected ${snapshot.fileCount} files, got ${rows.length}`);
    }
    return { snapshot, rows };
  });

  return {
    list: () => stmtList.all().map(mapSnap),
    get,
    latestStable(excludeId?: string): SnapshotMeta | null {
      const excluded = excludeId ?? null;
      const row = stmtLatest.get(excluded, excluded);
      return row ? mapSnap(row) : null;
    },
    stats() {
      const r = stmtStats.get();
      return {
        snapshotCount: r?.snap_cnt ?? 0,
        blobCount: r?.blob_cnt ?? 0,
        totalBlobBytes: r?.blob_bytes ?? 0,
      };
    },
    create(opts: { title?: string; source?: SnapshotSource; pinned?: boolean } = {}): SnapshotMeta {
      const startedAt = performance.now();
      const now = Date.now();
      const id = `snap_${now.toString(36)}_${SNAPSHOT_PROCESS_ID}_${(++snapshotSequence).toString(36)}`;
      const source: SnapshotSource = opts.source ?? 'manual';
      const title = opts.title?.trim() || (source === 'auto' ? '对话前自动快照' : source === 'external' ? '外部编辑稳定快照' : '手动快照');
      const pinned = opts.pinned ? 1 : 0;
      const files = collectWhitelistedFiles(paths.growDir).map((f) => {
        const buf = readFileSync(f.abs);
        const hash = new Bun.CryptoHasher('sha256').update(buf).digest('hex');
        return { rel: f.rel, hash, buf };
      });
      txCreate(id, title, source, pinned, now, files);
      return { id, title, source, pinned: Boolean(pinned), fileCount: files.length, createdAt: new Date(now).toISOString(), durationMs: performance.now() - startedAt };
    },
    patch(id: string, u: { title?: string; pinned?: boolean }) {
      const cur = get(id);
      if (!cur) return null;
      const nextTitle = typeof u.title === 'string' && u.title.trim() ? u.title.trim() : cur.title;
      const nextPinned = u.pinned !== undefined ? (u.pinned ? 1 : 0) : (cur.pinned ? 1 : 0);
      stmtPatch.run(nextTitle, nextPinned, id);
      return get(id);
    },
    remove: (id: string) => txRemove(id),
    rollback(id: string) {
      const startedAt = performance.now();
      const { snapshot, rows } = readForRollback(id);
      const removedCount = restoreWorkspace(paths.growDir, rows);
      return { snapshot, restoredCount: rows.length, removedCount, durationMs: performance.now() - startedAt };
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
        stmtList, stmtGet, stmtLatest, stmtInsertSnap, stmtInsertBlob, stmtInsertEntry, stmtPrune,
        stmtGcBlobs, stmtPatch, stmtRemove, stmtGetEntries, stmtGetLegacyFiles, stmtStats,
      ]) {
        try { s.finalize(); } catch { /* ignore */ }
      }
      db.close(false);
    },
  };
}

export type SnapshotManager = ReturnType<typeof createSnapshotManager>;
