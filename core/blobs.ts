import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteFile, type WorkspacePaths } from './store';
import { isInsideDir } from './tools';

const HASH_RE = /^[a-f0-9]{64}$/;
const HEX64_GLOBAL_RE = /[a-f0-9]{64}/gi;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
export const SAFE_AVATAR_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const SAFE_INLINE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/webm',
  'video/mp4',
  'video/webm',
  'application/pdf',
  'text/plain',
]);

export interface BlobMeta {
  hash: string;
  mimeType: string;
  size: number;
  name: string;
  url: string;
  createdAt: string;
}

export interface BlobGcOptions {
  minAgeMs?: number;
  dryRun?: boolean;
}

export interface BlobGcResult {
  scanned: number;
  referenced: number;
  orphanCount: number;
  orphanBytes: number;
  deleted: number;
  freedBytes: number;
}

type BlobRow = {
  hash: string;
  mime_type: string;
  size: number;
  name: string;
  created_at: number;
};

function sanitizeFilename(raw?: string): string {
  const cleaned = (raw ?? '')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_')
    .trim()
    .slice(0, 120);
  return cleaned || 'file.bin';
}

function normalizeMime(raw?: string): string {
  const base = (raw ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(base) ? base : 'application/octet-stream';
}

export function isSafeInlineMime(mimeType: string): boolean {
  return SAFE_INLINE_MIMES.has(normalizeMime(mimeType));
}

export function assertValidBlobHash(hash: string): string {
  const h = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
  if (!HASH_RE.test(h)) throw new Error('非法的二进制文件哈希');
  return h;
}

const mapBlob = (r: BlobRow): BlobMeta => ({
  hash: r.hash,
  mimeType: r.mime_type,
  size: r.size,
  name: r.name,
  url: `/api/blobs/${r.hash}`,
  createdAt: new Date(r.created_at).toISOString(),
});

function escapeSqlLiteral(val: string): string {
  return val.replace(/'/g, "''");
}

function scanTextForHashes(text: string | null | undefined, candidates: Set<string>, found: Set<string>): void {
  if (!text || found.size === candidates.size) return;
  HEX64_GLOBAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HEX64_GLOBAL_RE.exec(text)) !== null) {
    const h = m[0].toLowerCase();
    if (candidates.has(h)) {
      found.add(h);
      if (found.size === candidates.size) return;
    }
  }
}

function collectReferencedBlobHashes(paths: WorkspacePaths, candidates: Set<string>): Set<string> {
  const found = new Set<string>();
  if (candidates.size === 0) return found;

  if (existsSync(paths.agentsConfigPath)) {
    scanTextForHashes(readFileSync(paths.agentsConfigPath, 'utf8'), candidates, found);
    if (found.size === candidates.size) return found;
  }

  // 1. memory.db (messages content + meta)
  if (existsSync(paths.memoryDbPath)) {
    let mdb: Database | null = null;
    try {
      mdb = new Database(paths.memoryDbPath, { readonly: true });
      const rows = mdb.query<{ content: string; meta: string | null }, []>('SELECT content, meta FROM messages').all();
      for (const r of rows) {
        scanTextForHashes(r.content, candidates, found);
        scanTextForHashes(r.meta, candidates, found);
        if (found.size === candidates.size) return found;
      }
    } catch { /* ignore if db uninitialized */ } finally {
      try { mdb?.close(); } catch { /* ignore */ }
    }
  }

  // 2. collections.db (collection_docs.data)
  if (existsSync(paths.collectionsDbPath)) {
    let cdb: Database | null = null;
    try {
      cdb = new Database(paths.collectionsDbPath, { readonly: true });
      const rows = cdb.query<{ data: string }, []>('SELECT data FROM collection_docs').all();
      for (const r of rows) {
        scanTextForHashes(r.data, candidates, found);
        if (found.size === candidates.size) return found;
      }
    } catch { /* ignore */ } finally {
      try { cdb?.close(); } catch { /* ignore */ }
    }
  }

  // 3. jobs.db (jobs prompt + notify_text)
  if (existsSync(paths.jobsDbPath)) {
    let jdb: Database | null = null;
    try {
      jdb = new Database(paths.jobsDbPath, { readonly: true });
      const rows = jdb.query<{ prompt: string | null; notify_text: string | null }, []>('SELECT prompt, notify_text FROM jobs').all();
      for (const r of rows) {
        scanTextForHashes(r.prompt, candidates, found);
        scanTextForHashes(r.notify_text, candidates, found);
        if (found.size === candidates.size) return found;
      }
    } catch { /* ignore */ } finally {
      try { jdb?.close(); } catch { /* ignore */ }
    }
  }

  // 4. data/kv/*.json
  if (existsSync(paths.kvDir)) {
    try {
      for (const ent of readdirSync(paths.kvDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
        try {
          scanTextForHashes(readFileSync(join(paths.kvDir, ent.name), 'utf8'), candidates, found);
          if (found.size === candidates.size) return found;
        } catch { /* ignore unreadable kv file */ }
      }
    } catch { /* ignore */ }
  }

  // 5. grow/memory/ECHO.md
  if (existsSync(paths.echoPath)) {
    try {
      scanTextForHashes(readFileSync(paths.echoPath, 'utf8'), candidates, found);
      if (found.size === candidates.size) return found;
    } catch { /* ignore */ }
  }

  // 6. grow/ui/src/**
  const uiSrcDir = join(paths.growDir, 'ui', 'src');
  if (existsSync(uiSrcDir)) {
    const walk = (dir: string) => {
      if (found.size === candidates.size) return;
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.isSymbolicLink() || ent.name === 'node_modules') continue;
        const abs = join(dir, ent.name);
        if (ent.isDirectory()) walk(abs);
        else if (ent.isFile()) {
          try {
            const st = statSync(abs);
            if (st.size > 4 * 1024 * 1024) continue;
            scanTextForHashes(readFileSync(abs, 'utf8'), candidates, found);
            if (found.size === candidates.size) return;
          } catch { /* ignore */ }
        }
      }
    };
    try { walk(uiSrcDir); } catch { /* ignore */ }
  }

  return found;
}

export function createBlobStore(paths: WorkspacePaths, opts: { maxBytes?: number } = {}) {
  const maxBytes = Math.max(1024, Math.floor(opts.maxBytes ?? DEFAULT_MAX_BYTES));
  mkdirSync(paths.blobsDir, { recursive: true });
  const db = new Database(join(paths.blobsDir, 'index.db'), { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS blobs (
      hash TEXT PRIMARY KEY,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_blobs_created ON blobs(created_at DESC);
  `);

  const stmtList = db.prepare<BlobRow, [number]>('SELECT * FROM blobs ORDER BY created_at DESC LIMIT ?');
  const stmtAll = db.prepare<Pick<BlobRow, 'hash' | 'size' | 'created_at'>, []>('SELECT hash, size, created_at FROM blobs');
  const stmtStats = db.prepare<{ cnt: number; bytes: number }, []>('SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS bytes FROM blobs');
  const stmtGet = db.prepare<BlobRow, [string]>('SELECT * FROM blobs WHERE hash = ?');
  const stmtInsert = db.prepare('INSERT OR IGNORE INTO blobs (hash, mime_type, size, name, created_at) VALUES (?, ?, ?, ?, ?)');
  const stmtDelete = db.prepare('DELETE FROM blobs WHERE hash = ?');

  const blobPathFor = (hash: string): string => {
    const abs = resolve(paths.blobsDir, hash);
    if (!isInsideDir(abs, paths.blobsDir)) throw new Error('二进制文件路径越界');
    return abs;
  };

  function put(bytes: Uint8Array, mimeType?: string, name?: string): BlobMeta {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      throw new Error('文件内容不能为空');
    }
    if (bytes.byteLength > maxBytes) {
      throw new Error(`文件体积超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))}MB）`);
    }
    const hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    const safeMime = normalizeMime(mimeType);
    const safeName = sanitizeFilename(name);
    const filePath = blobPathFor(hash);

    if (!existsSync(filePath)) {
      atomicWriteFile(filePath, bytes);
    }
    stmtInsert.run(hash, safeMime, bytes.byteLength, safeName, Date.now());
    const row = stmtGet.get(hash);
    if (!row) {
      return { hash, mimeType: safeMime, size: bytes.byteLength, name: safeName, url: `/api/blobs/${hash}`, createdAt: new Date().toISOString() };
    }
    return mapBlob(row);
  }

  function putFromDataUrl(dataUrl: string, name?: string): BlobMeta {
    const m = /^data:([^;,]+)(?:;[^;,]+)*;base64,([\s\S]+)$/i.exec(dataUrl.trim());
    if (!m) throw new Error('无效的 Base64 DataURL 格式');
    const mime = m[1]!;
    const buf = Buffer.from(m[2]!.replace(/\s+/g, ''), 'base64');
    return put(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mime, name);
  }

  function gc(gcOpts: BlobGcOptions = {}): BlobGcResult {
    const minAgeMs = Math.max(0, Number.isFinite(gcOpts.minAgeMs) ? Number(gcOpts.minAgeMs) : 60_000);
    const dryRun = Boolean(gcOpts.dryRun);
    const now = Date.now();

    const dbRows = stmtAll.all();
    const entries = new Map<string, { size: number; createdAt: number; inDb: boolean }>();
    for (const r of dbRows) {
      entries.set(r.hash, { size: r.size, createdAt: r.created_at, inDb: true });
    }
    // Also include stray 64-hex files on disk missing from index.db
    if (existsSync(paths.blobsDir)) {
      for (const ent of readdirSync(paths.blobsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !HASH_RE.test(ent.name)) continue;
        const h = ent.name.toLowerCase();
        if (!entries.has(h)) {
          try {
            const st = statSync(join(paths.blobsDir, ent.name));
            entries.set(h, { size: st.size, createdAt: st.mtimeMs, inDb: false });
          } catch { /* ignore */ }
        }
      }
    }

    const scanned = entries.size;
    if (scanned === 0) {
      return { scanned: 0, referenced: 0, orphanCount: 0, orphanBytes: 0, deleted: 0, freedBytes: 0 };
    }

    const candidates = new Set(entries.keys());
    const referencedSet = collectReferencedBlobHashes(paths, candidates);
    let referenced = 0;
    let orphanCount = 0;
    let orphanBytes = 0;
    let deleted = 0;
    let freedBytes = 0;

    for (const [hash, info] of entries) {
      if (referencedSet.has(hash)) {
        referenced += 1;
        continue;
      }
      if (now - info.createdAt < minAgeMs) continue;
      orphanCount += 1;
      orphanBytes += info.size;
      if (!dryRun) {
        if (info.inDb) stmtDelete.run(hash);
        const fp = blobPathFor(hash);
        if (existsSync(fp)) {
          try { unlinkSync(fp); } catch { /* ignore */ }
        }
        deleted += 1;
        freedBytes += info.size;
      }
    }

    return { scanned, referenced, orphanCount, orphanBytes, deleted, freedBytes };
  }

  return {
    put,
    putFromDataUrl,
    list(limit = 200): BlobMeta[] {
      return stmtList.all(Math.max(1, Math.min(1000, Math.floor(limit)))).map(mapBlob);
    },
    stats(): { totalCount: number; totalBytes: number } {
      const r = stmtStats.get();
      return { totalCount: r?.cnt ?? 0, totalBytes: r?.bytes ?? 0 };
    },
    gc,
    getMeta(hash: string): BlobMeta | null {
      const h = assertValidBlobHash(hash);
      const row = stmtGet.get(h);
      return row ? mapBlob(row) : null;
    },
    getFile(hash: string): { meta: BlobMeta; filePath: string; safeInline: boolean } | null {
      const h = assertValidBlobHash(hash);
      const row = stmtGet.get(h);
      if (!row) return null;
      const filePath = blobPathFor(h);
      if (!existsSync(filePath)) return null;
      const meta = mapBlob(row);
      return { meta, filePath, safeInline: isSafeInlineMime(meta.mimeType) };
    },
    remove(hash: string): boolean {
      const h = assertValidBlobHash(hash);
      const filePath = blobPathFor(h);
      const deleted = stmtDelete.run(h).changes > 0;
      if (existsSync(filePath)) {
        try { unlinkSync(filePath); } catch { /* ignore */ }
      }
      return deleted;
    },
    vacuumInto(destPath: string): void {
      db.exec(`VACUUM INTO '${escapeSqlLiteral(destPath.replace(/\\/g, '/'))}'`);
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
      for (const s of [stmtList, stmtAll, stmtStats, stmtGet, stmtInsert, stmtDelete]) {
        try { s.finalize(); } catch { /* ignore */ }
      }
      db.close(false);
    },
  };
}

export type BlobStore = ReturnType<typeof createBlobStore>;
