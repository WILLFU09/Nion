import { describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollectionStore, type CollectionStore } from './collections';
import { startCoreServer } from './index';
import { resolveWorkspacePaths } from './store';

function testWorkspace() {
  const directory = mkdtempSync(join(tmpdir(), 'baijing-replace-collections-'));
  const paths = resolveWorkspacePaths(directory);
  mkdirSync(paths.dataDir, { recursive: true });
  return { directory, paths };
}

function seedCanvas(store: CollectionStore) {
  const oldNodes = store.bulkUpsert('nodes', [
    { id: 'oldA', data: { title: 'oldnorth' } },
    { id: 'oldB', data: { title: 'oldsouth' } },
  ]);
  const oldWire = store.upsert('wires', 'oldWire', { label: 'oldbridge', fromNodeId: 'oldA', toNodeId: 'oldB' });
  // Compare timestamps and the full contents as well as each FTS hit.
  return () => {
    expect(store.query('nodes', { orderBy: 'id', order: 'asc' }).items).toEqual(oldNodes);
    expect(store.query('nodes', { q: 'oldnorth' }).items).toEqual([oldNodes[0]]);
    expect(store.query('nodes', { q: 'oldsouth' }).items).toEqual([oldNodes[1]]);
    expect(store.query('wires').items).toEqual([oldWire]);
    expect(store.query('wires', { q: 'oldbridge' }).items).toEqual([oldWire]);
    expect(store.query('nodes', { q: 'newcanvas' }).total).toBe(0);
    expect(store.query('wires', { q: 'newbridge' }).total).toBe(0);
  };
}

function replacement() {
  return [
    { collection: 'nodes', items: [{ id: 'newA', data: { title: 'newcanvas' } }] },
    { collection: 'wires', items: [{ id: 'newWire', data: { label: 'newbridge', fromNodeId: 'newA' } }] },
  ];
}

describe('atomic SQLite collection replacement', () => {
  test('rolls back node and wire write failures and succeeds after removing both triggers', () => {
    const { directory, paths } = testWorkspace();
    const store = createCollectionStore(paths);
    const database = new Database(paths.collectionsDbPath);
    try {
      const assertOldCanvas = seedCanvas(store);
      for (const collection of ['nodes', 'wires']) {
        database.exec(`
          CREATE TRIGGER reject_canvas_insert BEFORE INSERT ON collection_docs
          WHEN NEW.collection = '${collection}'
          BEGIN
            SELECT RAISE(ABORT, 'fixture insert rejected');
          END
        `);
        expect(() => store.replaceCollections(replacement())).toThrow('fixture insert rejected');
        assertOldCanvas();
        database.exec('DROP TRIGGER reject_canvas_insert');
      }

      for (const index of [0, 1]) {
        const request = replacement();
        // Shape validation deliberately fails inside the transaction, after clearing this collection.
        Object.assign(request[index]!.items[0]!, { data: [] });
        expect(() => store.replaceCollections(request)).toThrow('文档内容必须为 JSON 对象');
        assertOldCanvas();
      }
      const tooLarge = replacement();
      Object.assign(tooLarge[1]!.items[0]!, { data: { text: 'x'.repeat(1024 * 1024) } });
      expect(() => store.replaceCollections(tooLarge)).toThrow('体积超过');
      assertOldCanvas();

      expect(store.replaceCollections(replacement())).toEqual([
        { collection: 'nodes', cleared: 2, count: 1 },
        { collection: 'wires', cleared: 1, count: 1 },
      ]);
      expect(store.query('nodes').items.map((item) => item.id)).toEqual(['newA']);
      expect(store.query('wires').items.map((item) => item.id)).toEqual(['newWire']);
      expect(store.query('nodes', { q: 'newcanvas' }).items.map((item) => item.id)).toEqual(['newA']);
      expect(store.query('wires', { q: 'newbridge' }).items.map((item) => item.id)).toEqual(['newWire']);
      expect(store.query('nodes', { q: 'oldnorth' }).total).toBe(0);
      expect(store.query('nodes', { q: 'oldsouth' }).total).toBe(0);
      expect(store.query('wires', { q: 'oldbridge' }).total).toBe(0);
      // Check the FTS table itself because a join against removed documents would hide orphan rows.
      expect(database.query('SELECT doc_id FROM collection_fts ORDER BY doc_id').all()).toEqual([
        { doc_id: 'newA' }, { doc_id: 'newWire' },
      ]);
    } finally {
      database.close();
      store.close();
      rmSync(directory, { recursive: true });
    }
  });

  test('a query_only error on the store connection leaves all documents and FTS entries intact', () => {
    const paths = { ...resolveWorkspacePaths(), collectionsDbPath: ':memory:' };
    // SQLite's query_only flag belongs to a connection, so capture the real one used by the store.
    const originalExec = Database.prototype.exec;
    let writer: Database | undefined;
    const capture = spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, sql: string) {
      writer = this;
      return originalExec.call(this, sql);
    });
    let store: CollectionStore;
    try {
      store = createCollectionStore(paths);
    } finally {
      capture.mockRestore();
    }
    try {
      const assertOldCanvas = seedCanvas(store);
      expect(writer).toBeDefined();
      writer!.exec('PRAGMA query_only = ON');
      expect(() => store.replaceCollections(replacement())).toThrow(/readonly|read.only/i);
      assertOldCanvas();
      writer!.exec('PRAGMA query_only = OFF');
      expect(store.replaceCollections(replacement()).map(({ count }) => count)).toEqual([1, 1]);
    } finally {
      store.close();
    }
  });

  test('atomically clears more than 10,000 documents and all associated search rows', () => {
    const store = createCollectionStore({ ...resolveWorkspacePaths(), collectionsDbPath: ':memory:' });
    try {
      store.bulkUpsert('nodes', Array.from({ length: 10_001 }, (_, index) =>
        ({ id: `old${index}`, data: { title: 'oldcanvas' } })));
      expect(store.query('nodes').total).toBe(10_001);
      expect(store.query('nodes', { q: 'oldcanvas' }).total).toBe(10_001);
      expect(store.replaceCollections([{ collection: 'nodes', items: [] }])).toEqual([
        { collection: 'nodes', cleared: 10_001, count: 0 },
      ]);
      expect(store.query('nodes').total).toBe(0);
      expect(store.query('nodes', { q: 'oldcanvas' }).total).toBe(0);
    } finally {
      store.close();
    }
  });

  test('validates the HTTP request and publishes changes only for a committed replacement', async () => {
    const { directory, paths } = testWorkspace();
    const app = startCoreServer({ port: 0, workspaceDir: directory, skipBootBuild: true, skipWarmup: true, skipScheduler: true });
    const database = new Database(paths.collectionsDbPath);
    const headers = { 'Content-Type': 'application/json', 'X-Baijing-Token': app.token };
    const send = (body: unknown) => fetch(`http://127.0.0.1:${app.port}/api/db-ops/replace`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws?token=${encodeURIComponent(app.token)}`);
    try {
      const assertOldCanvas = seedCanvas(app.collections);
      const changes: string[] = [];
      const bothChanges = Promise.withResolvers<void>();
      ws.addEventListener('message', ({ data }) => {
        const event = JSON.parse(String(data)) as { type: string; collection: string };
        if (event.type === 'db:changed') {
          changes.push(event.collection);
          if (changes.length === 2) bothChanges.resolve();
        }
      });
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', reject, { once: true });
      });

      const oneItem = { data: {} };
      const oversized = [
        { collection: 'nodes', items: Array(10_001).fill(oneItem) },
        { collection: 'wires', items: Array(10_000).fill(oneItem) },
      ];
      for (const collections of [
        undefined, {}, [], [null], [{ collection: 1, items: [] }], [{ collection: '../nodes', items: [] }],
        [{ collection: 'nodes', items: {} }], [{ collection: 'nodes', items: [null] }],
        [{ collection: 'nodes', items: [{ id: 5, data: {} }] }],
        [{ collection: 'nodes', items: [] }, { collection: ' nodes ', items: [] }],
        Array.from({ length: 11 }, (_, index) => ({ collection: `collection${index}`, items: [] })),
        oversized,
      ]) {
        const response = await send({ collections });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ ok: false });
      }
      database.exec(`
        CREATE TRIGGER reject_http_wires BEFORE INSERT ON collection_docs
        WHEN NEW.collection = 'wires'
        BEGIN
          SELECT RAISE(ABORT, 'fixture wire rejected');
        END
      `);
      const failure = await send({ collections: replacement() });
      expect(failure.status).toBe(400);
      expect(await failure.json()).toMatchObject({ ok: false, error: 'fixture wire rejected' });
      assertOldCanvas();
      database.exec('DROP TRIGGER reject_http_wires');

      const success = await send({ collections: replacement() });
      expect(success.status).toBe(200);
      expect(await success.json()).toEqual({ ok: true, results: [
        { collection: 'nodes', cleared: 2, count: 1 },
        { collection: 'wires', cleared: 1, count: 1 },
      ] });
      await bothChanges.promise;
      expect(changes).toEqual(['nodes', 'wires']);
      expect(app.collections.get('nodes', 'newA')?.data).toEqual({ title: 'newcanvas' });
      expect(app.collections.get('wires', 'newWire')?.data).toEqual({ label: 'newbridge', fromNodeId: 'newA' });
    } finally {
      ws.close();
      database.close();
      await app.stop();
      rmSync(directory, { recursive: true });
    }
  });
  test('preserves single and bulk writes for a collection named replace', async () => {
    const { directory } = testWorkspace();
    const app = startCoreServer({ port: 0, workspaceDir: directory, skipBootBuild: true, skipWarmup: true, skipScheduler: true });
    const headers = { 'Content-Type': 'application/json', 'X-Baijing-Token': app.token };
    const send = (path: string, body: unknown) => fetch(`http://127.0.0.1:${app.port}${path}`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    try {
      const single = await send('/api/db/replace', { id: 'one', data: { title: 'first' } });
      expect(single.status).toBe(200);
      expect(await single.json()).toMatchObject({ ok: true, doc: { id: 'one', data: { title: 'first' } } });
      expect(app.collections.query('replace').total).toBe(1);

      const bulk = await send('/api/db/replace', { items: [{ id: 'two', data: { title: 'second' } }] });
      expect(bulk.status).toBe(200);
      expect(await bulk.json()).toMatchObject({ ok: true, count: 1, items: [{ id: 'two', data: { title: 'second' } }] });
      expect(app.collections.query('replace').items.map((doc) => doc.id).sort()).toEqual(['one', 'two']);

      const atomic = await send('/api/db-ops/replace', {
        collections: [{ collection: 'replace', items: [{ id: 'three', data: { title: 'third' } }] }],
      });
      expect(atomic.status).toBe(200);
      expect(await atomic.json()).toEqual({ ok: true, results: [{ collection: 'replace', cleared: 2, count: 1 }] });
      expect(app.collections.query('replace').items.map(({ id, data }) => ({ id, data }))).toEqual([
        { id: 'three', data: { title: 'third' } },
      ]);
    } finally {
      await app.stop();
      rmSync(directory, { recursive: true });
    }
  });
});
