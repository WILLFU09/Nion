import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { tokenizeCJK } from './memory';
import type { WorkspacePaths } from './store';

const VALID_COLLECTION_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const VALID_FIELD_PATH_RE = /^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BUILTIN_FIELDS = new Set(['id', 'createdAt', 'updatedAt']);
const MAX_DOC_BYTES = 1024 * 1024;
const MAX_SEARCH_TEXT = 8000;
const MAX_AUTO_INDEXES = 48;

export interface CollectionDoc<T = Record<string, unknown>> {
  id: string;
  collection: string;
  data: T;
  createdAt: string;
  updatedAt: string;
}

export interface CollectionQuery {
  q?: string;
  where?: Record<string, unknown>;
  orderBy?: string;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface CollectionSummary {
  name: string;
  count: number;
  updatedAt: string | null;
}

export interface CollectionFieldSummary {
  name: string;
  count: number;
  sample: CollectionDoc[];
  fieldSchema: Record<string, string>;
  schemaHint: string;
}

type RuntimeFieldType = 'number' | 'string' | 'boolean' | 'array' | 'object' | 'null';

function classifyRuntimeFieldType(val: unknown): RuntimeFieldType {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  switch (typeof val) {
    case 'number':
      return Number.isFinite(val) ? 'number' : 'null';
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'object':
      return 'object';
    default:
      return 'null';
  }
}

type CollectionWriteItem = { id?: string; data: Record<string, unknown> };
type CollectionReplacement = { collection: string; items: CollectionWriteItem[] };

type DocRow = {
  rowid: number;
  collection: string;
  id: string;
  data: string;
  created_at: number;
  updated_at: number;
};

export function assertValidCollectionName(name: string): string {
  if (typeof name !== 'string' || !VALID_COLLECTION_RE.test(name.trim())) {
    throw new Error(`非法集合名称：${String(name)}（需以字母开头，仅含字母/数字/_/-，长度 ≤ 64）`);
  }
  return name.trim();
}

export function assertValidFieldPath(fieldPath: string): string {
  if (typeof fieldPath !== 'string') throw new Error('字段路径必须为字符串');
  const t = fieldPath.trim();
  if (!t || t.length > 128 || !VALID_FIELD_PATH_RE.test(t)) {
    throw new Error(`非法字段路径：${String(fieldPath)}`);
  }
  const segs = t.split('.');
  if (segs.length > 8) throw new Error(`字段路径层级过深：${t}`);
  for (const seg of segs) {
    if (FORBIDDEN_FIELD_KEYS.has(seg)) {
      throw new Error(`禁止访问保留字段路径：${t}`);
    }
  }
  return t;
}

function assertValidDocId(id: string): string {
  if (typeof id !== 'string') throw new Error('文档 ID 必须为字符串');
  const t = id.trim();
  if (!t || t.length > 128 || CONTROL_CHAR_RE.test(t)) {
    throw new Error('文档 ID 非法（不能为空、不可含控制字符、长度 ≤ 128）');
  }
  return t;
}

function assertValidDocData(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('文档内容必须为 JSON 对象');
  }
  return data as Record<string, unknown>;
}

function extractSearchText(value: unknown, out: string[] = [], budget = { left: MAX_SEARCH_TEXT }, depth = 0): string {
  if (depth > 6 || budget.left <= 0 || value == null) return out.join(' ');
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s || /^data:[^;]+;base64,/i.test(s)) return out.join(' ');
    const clipped = s.slice(0, budget.left);
    out.push(clipped);
    budget.left -= clipped.length + 1;
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    const s = String(value);
    out.push(s);
    budget.left -= s.length + 1;
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (budget.left <= 0) break;
      extractSearchText(item, out, budget, depth + 1);
    }
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (budget.left <= 0) break;
      if (FORBIDDEN_FIELD_KEYS.has(k)) continue;
      extractSearchText(v, out, budget, depth + 1);
    }
  }
  return out.join(' ');
}

function buildSafeFtsExpr(rawQuery: string): string | null {
  const q = rawQuery.trim();
  if (!q) return null;
  const terms = new Set<string>();
  const ascii = q.match(/[a-zA-Z0-9_-]{2,}/g) ?? [];
  for (const t of ascii) terms.add(t.toLowerCase());
  const cjk = tokenizeCJK(q).split(/\s+/).filter(Boolean);
  for (const t of cjk) terms.add(t);
  if (terms.size === 0) {
    const fallback = q.replace(/["'*\x00-\x1f]/g, ' ').trim();
    if (!fallback) return null;
    terms.add(fallback);
  }
  const safeTerms = Array.from(terms)
    .slice(0, 12)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  return safeTerms.join(' OR ');
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function fieldSqlExpr(validField: string, alias?: string): string {
  const p = alias ? `${alias}.` : '';
  if (validField === 'id') return `${p}id`;
  if (validField === 'createdAt') return `${p}created_at`;
  if (validField === 'updatedAt') return `${p}updated_at`;
  return `json_extract(${p}data, '$.${validField}')`;
}

function isTimestampField(validField: string): boolean {
  return validField === 'createdAt' || validField === 'updatedAt';
}

function normalizeTsValue(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

interface CompiledWhere {
  clauses: string[];
  params: SQLQueryBindings[];
  eqJsonFields: string[];
  rangeJsonFields: string[];
}

function compileScalarEquality(field: string, target: unknown, alias: string, negate: boolean, params: SQLQueryBindings[]): string {
  const expr = fieldSqlExpr(field, alias);
  const isBuiltin = BUILTIN_FIELDS.has(field);

  if (target === null) {
    if (isBuiltin) return negate ? `${expr} IS NOT NULL` : `${expr} IS NULL`;
    return negate ? `json_type(${alias}.data, '$.${field}') IS NOT 'null'` : `json_type(${alias}.data, '$.${field}') = 'null'`;
  }
  if (typeof target === 'boolean') {
    if (isBuiltin) return negate ? '1 = 1' : '1 = 0';
    params.push(target ? 1 : 0, target ? 'true' : 'false');
    const cond = `(${expr} = ? AND json_type(${alias}.data, '$.${field}') = ?)`;
    return negate ? `NOT ${cond}` : cond;
  }
  if (typeof target === 'number') {
    if (!Number.isFinite(target)) return negate ? '1 = 1' : '1 = 0';
    if (isTimestampField(field)) {
      params.push(target);
      return negate ? `${expr} != ?` : `${expr} = ?`;
    }
    if (field === 'id') return negate ? '1 = 1' : '1 = 0';
    params.push(target);
    const cond = `(${expr} = ? AND typeof(${expr}) IN ('integer', 'real'))`;
    return negate ? `NOT ${cond}` : cond;
  }
  if (typeof target === 'string') {
    if (isTimestampField(field)) {
      const ms = normalizeTsValue(target);
      if (ms === null) return negate ? '1 = 1' : '1 = 0';
      params.push(ms);
      return negate ? `${expr} != ?` : `${expr} = ?`;
    }
    if (field === 'id') {
      params.push(target);
      return negate ? `${expr} != ?` : `${expr} = ?`;
    }
    params.push(target);
    const cond = `(${expr} = ? AND typeof(${expr}) = 'text')`;
    return negate ? `NOT ${cond}` : cond;
  }
  return negate ? '1 = 1' : '1 = 0';
}

function compileWhere(where: Record<string, unknown> | undefined, alias = 'd'): CompiledWhere {
  const clauses: string[] = [];
  const params: SQLQueryBindings[] = [];
  const eqSet = new Set<string>();
  const rangeSet = new Set<string>();
  if (!where || typeof where !== 'object') {
    return { clauses, params, eqJsonFields: [], rangeJsonFields: [] };
  }

  for (const [rawField, cond] of Object.entries(where)) {
    const field = assertValidFieldPath(rawField);
    const expr = fieldSqlExpr(field, alias);
    const isJson = !BUILTIN_FIELDS.has(field);

    if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
      const ops = cond as Record<string, unknown>;
      for (const [op, target] of Object.entries(ops)) {
        if (op === '$eq') {
          clauses.push(compileScalarEquality(field, target, alias, false, params));
          if (isJson && (typeof target === 'string' || typeof target === 'number' || typeof target === 'boolean')) eqSet.add(field);
        } else if (op === '$ne') {
          clauses.push(compileScalarEquality(field, target, alias, true, params));
        } else if (op === '$gt' || op === '$gte' || op === '$lt' || op === '$lte') {
          const sqlOp = op === '$gt' ? '>' : op === '$gte' ? '>=' : op === '$lt' ? '<' : '<=';
          if (isTimestampField(field)) {
            const ms = normalizeTsValue(target);
            if (ms === null) clauses.push('1 = 0');
            else { params.push(ms); clauses.push(`${expr} ${sqlOp} ?`); }
          } else if (typeof target === 'number' && Number.isFinite(target)) {
            params.push(target);
            clauses.push(`(${expr} ${sqlOp} ? AND typeof(${expr}) IN ('integer', 'real'))`);
            if (isJson) rangeSet.add(field);
          } else if (typeof target === 'string') {
            params.push(target);
            clauses.push(field === 'id' ? `${expr} ${sqlOp} ?` : `(${expr} ${sqlOp} ? AND typeof(${expr}) = 'text')`);
            if (isJson) rangeSet.add(field);
          } else {
            clauses.push('1 = 0');
          }
        } else if (op === '$in') {
          if (!Array.isArray(target) || target.length === 0) {
            clauses.push('1 = 0');
          } else if (target.every((x) => typeof x === 'string') && isJson) {
            const ph = target.map(() => '?').join(', ');
            for (const x of target) params.push(x as string);
            clauses.push(`(${expr} IN (${ph}) AND typeof(${expr}) = 'text')`);
            eqSet.add(field);
          } else if (target.every((x) => typeof x === 'number' && Number.isFinite(x)) && isJson) {
            const ph = target.map(() => '?').join(', ');
            for (const x of target) params.push(x as number);
            clauses.push(`(${expr} IN (${ph}) AND typeof(${expr}) IN ('integer', 'real'))`);
            eqSet.add(field);
          } else {
            const ors: string[] = [];
            for (const item of target) {
              ors.push(compileScalarEquality(field, item, alias, false, params));
            }
            clauses.push(`(${ors.join(' OR ')})`);
          }
        } else if (op === '$contains') {
          const pattern = `%${escapeLike(String(target ?? '').toLowerCase())}%`;
          if (field === 'id') {
            params.push(pattern);
            clauses.push(`lower(${expr}) LIKE ? ESCAPE '\\'`);
          } else if (isTimestampField(field)) {
            clauses.push('1 = 0');
          } else {
            params.push(pattern, pattern);
            clauses.push(
              `((typeof(${expr}) = 'text' AND lower(${expr}) LIKE ? ESCAPE '\\') OR (json_type(${alias}.data, '$.${field}') = 'array' AND EXISTS (SELECT 1 FROM json_each(${alias}.data, '$.${field}') WHERE lower(CAST(value AS TEXT)) LIKE ? ESCAPE '\\')))`
            );
          }
        } else {
          throw new Error(`不支持的查询操作符：${op}`);
        }
      }
    } else {
      clauses.push(compileScalarEquality(field, cond, alias, false, params));
      if (isJson && (typeof cond === 'string' || typeof cond === 'number' || typeof cond === 'boolean')) eqSet.add(field);
    }
  }

  return {
    clauses,
    params,
    eqJsonFields: Array.from(eqSet).sort(),
    rangeJsonFields: Array.from(rangeSet).sort(),
  };
}

function mapDocRow<T = Record<string, unknown>>(r: DocRow): CollectionDoc<T> {
  let data: unknown = {};
  try { data = JSON.parse(r.data); } catch { data = {}; }
  return {
    id: r.id,
    collection: r.collection,
    data: data as T,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function escapeSqlLiteral(val: string): string {
  return val.replace(/'/g, "''");
}

export function createCollectionStore(paths: WorkspacePaths) {
  const db = new Database(paths.collectionsDbPath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS collection_docs (
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      data TEXT NOT NULL,
      search_text TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (collection, id)
    );
    CREATE INDEX IF NOT EXISTS idx_cdocs_col_updated ON collection_docs(collection, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cdocs_col_created ON collection_docs(collection, created_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS collection_fts USING fts5(
      collection UNINDEXED, doc_id UNINDEXED, content, cjk_tokens
    );
  `);

  const autoIndexes = new Set<string>(
    (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_cdocs_auto_%'").all() as Array<{ name: string }>).map((r) => r.name)
  );

  function ensureJsonExpressionIndex(eqJsonFields: string[], rangeJsonFields: string[], orderByField: string | null): void {
    const keyFields: string[] = [];
    const seen = new Set<string>();
    const addField = (f: string | null) => {
      if (!f || BUILTIN_FIELDS.has(f) || seen.has(f) || keyFields.length >= 3) return;
      seen.add(f);
      keyFields.push(f);
    };
    for (const f of eqJsonFields.slice(0, 2)) addField(f);
    if (orderByField && !BUILTIN_FIELDS.has(orderByField)) addField(orderByField);
    for (const f of rangeJsonFields.slice(0, 1)) addField(f);
    if (keyFields.length === 0) return;

    const sig = keyFields.join('|');
    const hash = new Bun.CryptoHasher('sha256').update(sig).digest('hex').slice(0, 12);
    const idxName = `idx_cdocs_auto_${hash}`;
    if (autoIndexes.has(idxName) || autoIndexes.size >= MAX_AUTO_INDEXES) return;

    const exprs = ['collection', ...keyFields.map((f) => fieldSqlExpr(f))];
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS ${idxName} ON collection_docs(${exprs.join(', ')})`);
      autoIndexes.add(idxName);
    } catch {
      // Non-fatal: query still executes via SQL pushdown even if index creation is skipped
    }
  }

  const stmtListCols = db.prepare<{ name: string; count: number; max_upd: number | null }, []>(
    'SELECT collection AS name, COUNT(*) AS count, MAX(updated_at) AS max_upd FROM collection_docs GROUP BY collection ORDER BY max_upd DESC'
  );
  const stmtGet = db.prepare<DocRow, [string, string]>(
    'SELECT rowid, collection, id, data, created_at, updated_at FROM collection_docs WHERE collection = ? AND id = ?'
  );
  const stmtUpsert = db.prepare(
    'INSERT INTO collection_docs (collection, id, data, search_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(collection, id) DO UPDATE SET data = excluded.data, search_text = excluded.search_text, updated_at = excluded.updated_at'
  );
  const stmtDeleteFtsByRowid = db.prepare('DELETE FROM collection_fts WHERE rowid = ?');
  const stmtInsertFts = db.prepare('INSERT INTO collection_fts (rowid, collection, doc_id, content, cjk_tokens) VALUES (?, ?, ?, ?, ?)');
  const stmtDeleteDoc = db.prepare('DELETE FROM collection_docs WHERE collection = ? AND id = ?');
  const stmtClearDocs = db.prepare('DELETE FROM collection_docs WHERE collection = ?');
  const stmtClearFts = db.prepare('DELETE FROM collection_fts WHERE rowid IN (SELECT rowid FROM collection_docs WHERE collection = ?)');
  const stmtCountCol = db.prepare<{ cnt: number }, [string]>('SELECT COUNT(*) AS cnt FROM collection_docs WHERE collection = ?');
  const stmtFastPageUpdatedDesc = db.prepare<DocRow, [string, number, number]>(
    'SELECT rowid, collection, id, data, created_at, updated_at FROM collection_docs WHERE collection = ? ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?'
  );
  const stmtFastPageUpdatedAsc = db.prepare<DocRow, [string, number, number]>(
    'SELECT rowid, collection, id, data, created_at, updated_at FROM collection_docs WHERE collection = ? ORDER BY updated_at ASC, rowid ASC LIMIT ? OFFSET ?'
  );
  const stmtFastPageCreatedDesc = db.prepare<DocRow, [string, number, number]>(
    'SELECT rowid, collection, id, data, created_at, updated_at FROM collection_docs WHERE collection = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?'
  );
  const stmtFastPageCreatedAsc = db.prepare<DocRow, [string, number, number]>(
    'SELECT rowid, collection, id, data, created_at, updated_at FROM collection_docs WHERE collection = ? ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?'
  );
  const stmtRecentData = db.prepare<{ data: string }, [string, number]>(
    'SELECT data FROM collection_docs WHERE collection = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?'
  );

  function buildSqlQuery(col: string, opts: CollectionQuery, useLikeFallback = false): {
    selectSql: string;
    countSql: string;
    selectParams: SQLQueryBindings[];
    countParams: SQLQueryBindings[];
    emptyResult: boolean;
  } {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const explicitOrderBy = typeof opts.orderBy === 'string' && opts.orderBy.trim() ? assertValidFieldPath(opts.orderBy.trim()) : null;
    const orderBy = explicitOrderBy ?? 'updatedAt';
    const dir = opts.order === 'asc' ? 'ASC' : 'DESC';
    const q = typeof opts.q === 'string' ? opts.q.trim() : '';

    const compiled = compileWhere(opts.where, 'd');
    if (!q) {
      ensureJsonExpressionIndex(compiled.eqJsonFields, compiled.rangeJsonFields, orderBy);
    }

    const orderExpr = fieldSqlExpr(orderBy, 'd');
    const orderClause =
      q && !explicitOrderBy
        ? (useLikeFallback ? `ORDER BY d.updated_at DESC, d.rowid DESC` : `ORDER BY bm25(collection_fts) ASC, d.rowid DESC`)
        : BUILTIN_FIELDS.has(orderBy)
          ? `ORDER BY ${orderExpr} ${dir}, d.rowid ${dir}`
          : dir === 'DESC'
            ? `ORDER BY ${orderExpr} DESC, d.rowid DESC`
            : `ORDER BY ${orderExpr} ASC NULLS LAST, d.rowid ASC`;

    if (q && !useLikeFallback) {
      const ftsExpr = buildSafeFtsExpr(q);
      if (!ftsExpr) {
        return { selectSql: '', countSql: '', selectParams: [], countParams: [], emptyResult: true };
      }
      const whereParts = ['collection_fts MATCH ?', 'f.collection = ?', 'd.collection = ?', ...compiled.clauses];
      const baseParams: SQLQueryBindings[] = [ftsExpr, col, col, ...compiled.params];
      const fromJoin = 'FROM collection_fts f JOIN collection_docs d ON d.rowid = f.rowid';
      const whereSql = `WHERE ${whereParts.join(' AND ')}`;
      return {
        selectSql: `SELECT d.rowid, d.collection, d.id, d.data, d.created_at, d.updated_at ${fromJoin} ${whereSql} ${orderClause} LIMIT ? OFFSET ?`,
        countSql: `SELECT COUNT(*) AS cnt ${fromJoin} ${whereSql}`,
        selectParams: [...baseParams, limit, offset],
        countParams: baseParams,
        emptyResult: false,
      };
    }

    const whereParts = ['d.collection = ?', ...compiled.clauses];
    const baseParams: SQLQueryBindings[] = [col, ...compiled.params];
    if (q && useLikeFallback) {
      const likePat = `%${escapeLike(q.toLowerCase())}%`;
      whereParts.push(`(lower(d.search_text) LIKE ? ESCAPE '\\' OR lower(d.data) LIKE ? ESCAPE '\\')`);
      baseParams.push(likePat, likePat);
    }
    const whereSql = `WHERE ${whereParts.join(' AND ')}`;
    return {
      selectSql: `SELECT d.rowid, d.collection, d.id, d.data, d.created_at, d.updated_at FROM collection_docs d ${whereSql} ${orderClause} LIMIT ? OFFSET ?`,
      countSql: `SELECT COUNT(*) AS cnt FROM collection_docs d ${whereSql}`,
      selectParams: [...baseParams, limit, offset],
      countParams: baseParams,
      emptyResult: false,
    };
  }

  const upsertOne = (col: string, id: string, data: Record<string, unknown>, now: number): CollectionDoc => {
    const raw = JSON.stringify(data);
    if (raw.length > MAX_DOC_BYTES) throw new Error('单条文档体积超过 1MB 上限');
    const searchText = extractSearchText(data);
    const cjk = tokenizeCJK(searchText);
    const existing = stmtGet.get(col, id);
    const createdAt = existing ? existing.created_at : now;
    stmtUpsert.run(col, id, raw, searchText, createdAt, now);
    const row = stmtGet.get(col, id)!;
    if (existing) stmtDeleteFtsByRowid.run(existing.rowid);
    stmtInsertFts.run(row.rowid, col, id, searchText, cjk);
    return mapDocRow(row);
  };

  const txUpsert = db.transaction((col: string, id: string, data: Record<string, unknown>, now: number) => upsertOne(col, id, data, now));

  function upsertItem(col: string, item: CollectionWriteItem, now: number, index: number): CollectionDoc {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('文档条目必须为 JSON 对象');
    }
    const docId = item.id === undefined
      ? `doc_${now.toString(36)}_${index.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
      : assertValidDocId(item.id);
    return upsertOne(col, docId, assertValidDocData(item.data), now + index);
  }

  const txBulkUpsert = db.transaction((col: string, items: CollectionWriteItem[]) => {
    const now = Date.now();
    const out: CollectionDoc[] = [];
    for (let i = 0; i < items.length; i++) {
      out.push(upsertItem(col, items[i]!, now, i));
    }
    return out;
  });

  const txRemove = db.transaction((col: string, id: string) => {
    const existing = stmtGet.get(col, id);
    if (!existing) return false;
    stmtDeleteFtsByRowid.run(existing.rowid);
    return stmtDeleteDoc.run(col, id).changes > 0;
  });

  function clearCollectionRows(col: string): number {
    stmtClearFts.run(col);
    return stmtClearDocs.run(col).changes;
  }

  const txClear = db.transaction(clearCollectionRows);
  const txReplaceMany = db.transaction((entries: CollectionReplacement[]) => {
    const now = Date.now();
    return entries.map(({ collection, items }) => {
      const cleared = clearCollectionRows(collection);
      for (let i = 0; i < items.length; i++) {
        upsertItem(collection, items[i]!, now, i);
      }
      const count = stmtCountCol.get(collection)!.cnt;
      return { collection, cleared, count };
    });
  });

  return {
    listCollections(): CollectionSummary[] {
      return stmtListCols.all().map((r) => ({
        name: r.name,
        count: r.count,
        updatedAt: r.max_upd ? new Date(r.max_upd).toISOString() : null,
      }));
    },

    insert<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, data: T, id?: string): CollectionDoc<T> {
      const col = assertValidCollectionName(collection);
      const docId = id !== undefined ? assertValidDocId(id) : `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      return txUpsert(col, docId, assertValidDocData(data), Date.now()) as CollectionDoc<T>;
    },

    upsert<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, id: string, data: T): CollectionDoc<T> {
      const col = assertValidCollectionName(collection);
      const docId = assertValidDocId(id);
      return txUpsert(col, docId, assertValidDocData(data), Date.now()) as CollectionDoc<T>;
    },

    update<T extends Record<string, unknown> = Record<string, unknown>>(
      collection: string,
      id: string,
      patch: Partial<T>,
      replace = false
    ): CollectionDoc<T> | null {
      const col = assertValidCollectionName(collection);
      const docId = assertValidDocId(id);
      const existing = stmtGet.get(col, docId);
      if (!existing) return null;
      const patchObj = assertValidDocData(patch);
      const merged = replace ? patchObj : { ...mapDocRow(existing).data, ...patchObj };
      return txUpsert(col, docId, merged, Date.now()) as CollectionDoc<T>;
    },

    bulkUpsert<T extends Record<string, unknown> = Record<string, unknown>>(
      collection: string,
      items: Array<{ id?: string; data: T }>
    ): CollectionDoc<T>[] {
      const col = assertValidCollectionName(collection);
      if (!Array.isArray(items) || items.length > 20_000) {
        throw new Error('批量写入条目必须为数组且单次不超过 20,000 条');
      }
      return txBulkUpsert(col, items) as CollectionDoc<T>[];
    },

    get<T = Record<string, unknown>>(collection: string, id: string): CollectionDoc<T> | null {
      const col = assertValidCollectionName(collection);
      const docId = assertValidDocId(id);
      const row = stmtGet.get(col, docId);
      return row ? mapDocRow<T>(row) : null;
    },

    remove(collection: string, id: string): boolean {
      const col = assertValidCollectionName(collection);
      const docId = assertValidDocId(id);
      return txRemove(col, docId);
    },

    clear(collection: string): number {
      const col = assertValidCollectionName(collection);
      return txClear(col);
    },

    replaceCollections(entries: CollectionReplacement[]): Array<{ collection: string; cleared: number; count: number }> {
      if (!Array.isArray(entries) || entries.length < 1 || entries.length > 10) {
        throw new Error('待替换集合必须为数组且包含 1 至 10 个集合');
      }
      const seen = new Set<string>();
      const validated: CollectionReplacement[] = [];
      let total = 0;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.collection !== 'string') {
          throw new Error('替换条目必须包含字符串类型的集合名称');
        }
        const collection = assertValidCollectionName(entry.collection);
        if (seen.has(collection)) throw new Error(`待替换集合重复：${collection}`);
        if (!Array.isArray(entry.items)) throw new Error(`集合 ${collection} 的文档条目必须为数组`);
        total += entry.items.length;
        if (total > 20_000) throw new Error('替换文档合计不得超过 20,000 条');
        seen.add(collection);
        validated.push({ collection, items: entry.items });
      }
      return txReplaceMany(validated);
    },

    query<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, opts: CollectionQuery = {}): { items: CollectionDoc<T>[]; total: number } {
      const col = assertValidCollectionName(collection);
      const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
      const offset = Math.max(0, Math.floor(opts.offset ?? 0));
      const orderBy = typeof opts.orderBy === 'string' && opts.orderBy.trim() ? assertValidFieldPath(opts.orderBy.trim()) : 'updatedAt';
      const order = opts.order === 'asc' ? 'asc' : 'desc';
      const q = typeof opts.q === 'string' ? opts.q.trim() : '';
      const hasWhere = Boolean(opts.where && typeof opts.where === 'object' && Object.keys(opts.where).length > 0);

      // Indexed static fast path for default listing
      if (!q && !hasWhere && (orderBy === 'updatedAt' || orderBy === 'createdAt')) {
        const total = stmtCountCol.get(col)?.cnt ?? 0;
        const stmt =
          orderBy === 'createdAt'
            ? order === 'asc' ? stmtFastPageCreatedAsc : stmtFastPageCreatedDesc
            : order === 'asc' ? stmtFastPageUpdatedAsc : stmtFastPageUpdatedDesc;
        const items = stmt.all(col, limit, offset).map((r) => mapDocRow<T>(r));
        return { items, total };
      }

      const plan = buildSqlQuery(col, opts, false);
      if (plan.emptyResult) return { items: [], total: 0 };

      try {
        const total = (db.query<{ cnt: number }, SQLQueryBindings[]>(plan.countSql).get(...plan.countParams))?.cnt ?? 0;
        if (total === 0) return { items: [], total: 0 };
        const rows = db.query<DocRow, SQLQueryBindings[]>(plan.selectSql).all(...plan.selectParams);
        return { items: rows.map((r) => mapDocRow<T>(r)), total };
      } catch (err) {
        if (!q) throw err;
        // Graceful SQL LIKE fallback when query contains unsupported FTS punctuation
        const fb = buildSqlQuery(col, opts, true);
        const total = (db.query<{ cnt: number }, SQLQueryBindings[]>(fb.countSql).get(...fb.countParams))?.cnt ?? 0;
        if (total === 0) return { items: [], total: 0 };
        const rows = db.query<DocRow, SQLQueryBindings[]>(fb.selectSql).all(...fb.selectParams);
        return { items: rows.map((r) => mapDocRow<T>(r)), total };
      }
    },

    explainQuery(collection: string, opts: CollectionQuery = {}): string[] {
      const col = assertValidCollectionName(collection);
      const plan = buildSqlQuery(col, opts, false);
      if (plan.emptyResult) return [];
      const rows = db.query<{ detail: string }, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${plan.selectSql}`).all(...plan.selectParams);
      return rows.map((r) => r.detail);
    },

    listAutoIndexes: () => Array.from(autoIndexes).sort(),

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

    summarize(rawName: string, sampleLimit = 2): CollectionFieldSummary {
      const col = assertValidCollectionName(rawName);
      const count = stmtCountCol.get(col)?.cnt ?? 0;
      if (count === 0) {
        return { name: col, count: 0, sample: [], fieldSchema: {}, schemaHint: '' };
      }
      const clampedSample = Math.max(1, Math.min(5, Math.floor(sampleLimit) || 2));
      const sample = stmtFastPageUpdatedDesc.all(col, clampedSample, 0).map((r) => mapDocRow(r));
      const recentRows = stmtRecentData.all(col, 200);
      const fieldCounts = new Map<string, Map<RuntimeFieldType, number>>();

      for (const row of recentRows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.data);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          if (!key || FORBIDDEN_FIELD_KEYS.has(key)) continue;
          const valType = classifyRuntimeFieldType(val);
          let dist = fieldCounts.get(key);
          if (!dist) {
            dist = new Map<RuntimeFieldType, number>();
            fieldCounts.set(key, dist);
          }
          dist.set(valType, (dist.get(valType) ?? 0) + 1);
        }
      }

      const fieldSchema: Record<string, string> = {};
      const sortedFields = Array.from(fieldCounts.entries()).sort((a, b) => {
        let totalA = 0;
        for (const n of a[1].values()) totalA += n;
        let totalB = 0;
        for (const n of b[1].values()) totalB += n;
        if (totalB !== totalA) return totalB - totalA;
        return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
      });

      for (const [fieldName, dist] of sortedFields) {
        fieldSchema[fieldName] = Array.from(dist.entries())
          .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
          .map(([t, cnt]) => `${t}(${cnt})`)
          .join(', ');
      }

      const schemaEntries = Object.entries(fieldSchema);
      const schemaHint =
        schemaEntries.length > 0
          ? `存量字段结构: ${schemaEntries.map(([k, v]) => `${k}[${v}]`).join(', ')} — 修改模块时必须兼容既有字段与历史类型`
          : '';

      return { name: col, count, sample, fieldSchema, schemaHint };
    },

    close() {
      for (const s of [
        stmtListCols, stmtGet, stmtUpsert, stmtDeleteFtsByRowid, stmtInsertFts,
        stmtDeleteDoc, stmtClearDocs, stmtClearFts, stmtCountCol,
        stmtFastPageUpdatedDesc, stmtFastPageUpdatedAsc, stmtFastPageCreatedDesc, stmtFastPageCreatedAsc,
        stmtRecentData,
      ]) {
        try { s.finalize(); } catch { /* ignore */ }
      }
      db.close(false);
    },
  };
}

export type CollectionStore = ReturnType<typeof createCollectionStore>;
