import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBlobStore, isSafeInlineMime } from './blobs';
import { createBuilder } from './builder';
import { createCollectionStore } from './collections';
import { startCoreServer } from './index';
import { createLoop } from './loop';
import { createMemoryManager } from './memory';
import { computeNextRunAt, createScheduler, type JobSchedule } from './scheduler';
import { createSnapshotManager } from './snapshot';
import { createStore } from './store';
import { createReadOnlyTools, createTools } from './tools';
import { evaluatePermission } from '../grow/brains/antigravity';
import type { BrainAdapter, BrainPromptInput } from '../grow/brains/types';
import { clearBus, emit, on, once } from '../grow/ui/src/lib/bus';
import { collectSpaces, isModuleInSpace, type CanvasModuleDef } from '../grow/ui/src/modules/registry';

function createRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => Math.floor(next() * (max - min + 1)) + min,
    pick: <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!,
  };
}

const tempDirs: string[] = [];
function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dabaike-skyscraper-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# Skyscraper Test\n');
  writeFileSync(join(dir, 'grow', 'memory', 'ECHO.md'), '# ECHO — 长期记忆\n\n## 核心规矩\n\n## 个人偏好\n\n## 项目与事实\n');
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/main.js"></script></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), '@import "tailwindcss";\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const boot = 1;\n');
  return dir;
}

afterEach(() => {
  clearBus();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Skyscraper Foundation: Content-Addressed Deduplicating Snapshots', () => {
  test('Invariant: 25 snapshots with 1 mutated file deduplicate blobs, GC orphans on prune/remove, and read legacy rows', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const snaps = createSnapshotManager(store.paths, { maxUnpinned: 10 });
    try {
      const staticFile = join(ws, 'grow', 'ui', 'src', 'modules', 'StaticBig.tsx');
      const mutFile = join(ws, 'grow', 'ui', 'src', 'modules', 'Changing.tsx');
      writeFileSync(staticFile, `export const STATIC = "${'A'.repeat(4000)}";\n`);

      const ids: string[] = [];
      for (let i = 0; i < 20; i++) {
        writeFileSync(mutFile, `export const ver = ${i};\n`);
        ids.push(snaps.create({ title: `v${i}`, source: 'auto' }).id);
      }

      // Max 10 unpinned retained; unchanged static files share 1 single blob across all snapshots
      const st = snaps.stats();
      expect(st.snapshotCount).toBe(10);
      // 4 static files (AGENTS, index.html, main.tsx, styles.css + StaticBig = 5) + 10 distinct Changing.tsx blobs = 15 blobs total (far below 10 * 6 = 60!)
      expect(st.blobCount).toBeLessThanOrEqual(16);

      // Rollback to oldest retained snapshot restores exact content
      const oldestRetained = ids[10]!;
      snaps.rollback(oldestRetained);
      expect(readFileSync(mutFile, 'utf8')).toBe('export const ver = 10;\n');

      // Delete all snapshots -> orphan blobs GC back to 0
      for (const s of snaps.list()) snaps.remove(s.id);
      expect(snaps.stats().blobCount).toBe(0);

      // Legacy snapshot_files compatibility check
      const rawDb = new Database(store.paths.snapshotsDbPath);
      try {
        const legId = 'snap_legacy_v1';
        rawDb.query('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?, ?)').run(legId, 'legacy', 'manual', 1, 1, Date.now());
        rawDb.query('INSERT INTO snapshot_files VALUES (?, ?, ?)').run(legId, 'AGENTS.md', Buffer.from('# LEGACY RESTORED\n'));
      } finally {
        rawDb.close();
      }
      snaps.rollback('snap_legacy_v1');
      expect(readFileSync(join(ws, 'grow', 'AGENTS.md'), 'utf8')).toBe('# LEGACY RESTORED\n');
    } finally {
      snaps.close();
      store.close();
    }
  });
});

describe('Skyscraper Foundation: Splitting + External Sourcemap + Incremental tsc', () => {
  test('Invariant: builder splits dynamic imports into chunks, writes external .map, and persists grow.tsbuildinfo', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    writeFileSync(join(ws, 'grow', 'ui', 'src', 'modules', 'LazyWidget.tsx'), 'export default function LazyWidget() { return "LAZY_OK"; }\n');
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'main.tsx'),
      'export const loadLazy = () => import("./modules/LazyWidget");\nconsole.log(loadLazy);\n'
    );
    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: () => {},
      onSwap: () => {},
      onExternalStable: () => {},
    });
    try {
      const r1 = await builder.build('boot');
      expect(r1.ok).toBe(true);
      const assets = readdirSync(join(store.paths.buildLiveDir, 'assets'));
      expect(assets).toContain('main.js');
      expect(assets).toContain('main.js.map');
      expect(assets.some((f) => f.startsWith('chunk-') && f.endsWith('.js'))).toBe(true);
      // External sourcemap keeps main.js free of giant inline base64 map payload
      const mainJs = readFileSync(join(store.paths.buildLiveDir, 'assets', 'main.js'), 'utf8');
      expect(mainJs).not.toContain('data:application/json;base64,');
      expect(existsSync(store.paths.tsBuildInfoPath)).toBe(true);

      // Incremental second build succeeds cleanly
      writeFileSync(join(ws, 'grow', 'ui', 'src', 'modules', 'LazyWidget.tsx'), 'export default function LazyWidget() { return "LAZY_V2"; }\n');
      const r2 = await builder.build('turn');
      expect(r2.ok).toBe(true);
      expect(r2.buildVersion).toBe(2);
    } finally {
      store.close();
    }
  }, 30_000);
});

describe('Skyscraper Foundation: Light Event Bus & Multi-Space Sockets', () => {
  test('Invariant: bus isolates throwing listeners and supports once/wildcard/unsubscribe', () => {
    const seen: string[] = [];
    const offBad = on('task:done', () => { throw new Error('broken module'); });
    const offGood = on<{ id: string }>('task:done', (p) => seen.push(`good:${p.id}`));
    const offStar = on('*', (_p, topic) => seen.push(`star:${topic}`));
    once<{ id: string }>('task:done', (p) => seen.push(`once:${p.id}`));

    expect(emit('task:done', { id: '1' })).toBe(4);
    expect(seen).toEqual(['good:1', 'once:1', 'star:task:done']);

    seen.length = 0;
    offBad();
    offGood();
    expect(emit('task:done', { id: '2' })).toBe(1);
    expect(seen).toEqual(['star:task:done']);
    offStar();
  });

  test('Invariant: collectSpaces hides multi-space UI on Day-1 / companion-only, isolates non-companions per space', () => {
    const dummyComp = () => null;
    const companionMod: CanvasModuleDef = { id: 'pet', title: '伴侣', filePath: 'a.tsx', component: dummyComp, dock: 'companion' };
    expect(collectSpaces([]).length).toBe(1);
    expect(collectSpaces([companionMod]).length).toBe(1);

    const mods: CanvasModuleDef[] = [
      companionMod,
      { id: 'todo', title: '待办', filePath: 'b.tsx', component: dummyComp, dock: 'free' },
      { id: 'board', title: '白板', filePath: 'c.tsx', loader: async () => ({ default: dummyComp }), dock: 'full', space: 'board', spaceLabel: '自由白板' },
      { id: 'ledger', title: '账本', filePath: 'd.tsx', component: dummyComp, dock: 'free', space: 'finance', spaceLabel: '理财' },
    ];
    const spaces = collectSpaces(mods);
    expect(spaces.map((s) => `${s.id}:${s.label}`)).toEqual(['main:主画布', 'board:自由白板', 'finance:理财']);
    // Companion follows across all rooms; room-scoped modules only active in their room
    expect(isModuleInSpace(companionMod, 'board')).toBe(true);
    expect(isModuleInSpace(mods[1]!, 'main')).toBe(true);
    expect(isModuleInSpace(mods[1]!, 'board')).toBe(false);
    expect(isModuleInSpace(mods[2]!, 'board')).toBe(true);
    expect(isModuleInSpace(mods[2]!, 'main')).toBe(false);
  });
});

describe('Skyscraper Foundation: Local SQLite Collections & Binary Blob Store', () => {
  test('Invariant: collections block bad names/IDs/prototype keys, bulk-index 1500 CJK docs, and resist 100 adversarial FTS queries', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const cols = createCollectionStore(store.paths);
    const rng = createRng(20261208);
    try {
      for (const bad of ['', '123bad', '../evil', 'a; DROP TABLE collection_docs;--', 'col\0name', 'a'.repeat(65)]) {
        expect(() => cols.insert(bad, { x: 1 })).toThrow();
      }
      for (const badId of ['', '   ', 'bad\nid', 'bad\0id', 'x'.repeat(129)]) {
        expect(() => cols.insert('ledger', { x: 1 }, badId)).toThrow();
      }

      const batch = Array.from({ length: 1500 }, (_, i) => ({
        id: `row_${i}`,
        data: {
          amount: (i % 500) + 1,
          category: i % 3 === 0 ? '餐饮' : i % 3 === 1 ? '交通' : '数码',
          note: i === 777 ? '特殊记账：购买温润瓷白机械键盘' : `第 ${i} 笔日常开销记录`,
        },
      }));
      cols.bulkUpsert('ledger', batch);

      // Indexed fast-path pagination
      const page = cols.query('ledger', { limit: 20, offset: 40 });
      expect(page.total).toBe(1500);
      expect(page.items.length).toBe(20);

      // CJK FTS5 search + where filter
      const hit = cols.query('ledger', { q: '瓷白机械键盘' });
      expect(hit.items.length).toBeGreaterThanOrEqual(1);
      expect(hit.items[0]!.id).toBe('row_777');

      const filtered = cols.query('ledger', { where: { category: '餐饮', amount: { $gte: 490 } }, orderBy: 'amount', order: 'desc' });
      expect(filtered.total).toBeGreaterThan(0);
      expect(filtered.items.every((d) => d.data.category === '餐饮' && Number(d.data.amount) >= 490)).toBe(true);

      // 100 adversarial FTS5 queries never crash
      const toks = ['AND', 'OR', 'NOT', 'NEAR/3', '"', "'", '*', '(', ')', ':', '^', '?', '[]', '\0', '瓷白', '餐饮'];
      for (let i = 0; i < 100; i++) {
        const q = Array.from({ length: rng.int(1, 5) }, () => rng.pick(toks)).join(' ');
        const r = cols.query('ledger', { q });
        expect(Array.isArray(r.items)).toBe(true);
      }

      expect(cols.remove('ledger', 'row_777')).toBe(true);
      expect(cols.get('ledger', 'row_777')).toBeNull();
    } finally {
      cols.close();
      store.close();
    }
  });

  test('Invariant: blob store deduplicates by SHA-256, rejects oversize/traversal, and forces attachment on HTML/SVG XSS payloads', async () => {
    const ws = makeWorkspace();
    const srv = startCoreServer({ port: 0, token: 'blob_secret_token', workspaceDir: ws, skipBootBuild: true, skipWarmup: true, skipScheduler: true });
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const dataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;

      const up1 = await fetch(`${base}/api/blobs`, {
        method: 'POST',
        headers: { 'X-Dabaike-Token': srv.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl, name: 'avatar.png' }),
      }).then((r) => r.json() as Promise<{ ok: boolean; blob: { hash: string; url: string } }>);
      const up2 = await fetch(`${base}/api/blobs`, {
        method: 'POST',
        headers: { 'X-Dabaike-Token': srv.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl, name: 'duplicate.png' }),
      }).then((r) => r.json() as Promise<{ ok: boolean; blob: { hash: string; url: string } }>);
      expect(up1.ok && up2.ok).toBe(true);
      expect(up1.blob.hash).toBe(up2.blob.hash);

      // Unauthenticated GET blocked (401)
      expect((await fetch(`${base}${up1.blob.url}`)).status).toBe(401);

      // Cookie-authenticated GET serves raster PNG inline with nosniff
      const pngRes = await fetch(`${base}${up1.blob.url}`, { headers: { Cookie: `dabaike_auth=${srv.token}` } });
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-type')).toBe('image/png');
      expect(pngRes.headers.get('content-disposition')).toContain('inline');
      expect(pngRes.headers.get('x-content-type-options')).toBe('nosniff');

      // SVG / HTML XSS payloads MUST NEVER be served inline!
      expect(isSafeInlineMime('text/html')).toBe(false);
      expect(isSafeInlineMime('image/svg+xml')).toBe(false);
      const svgUp = await fetch(`${base}/api/blobs`, {
        method: 'POST',
        headers: { 'X-Dabaike-Token': srv.token, 'Content-Type': 'image/svg+xml', 'X-Filename': 'xss.svg' },
        body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      }).then((r) => r.json() as Promise<{ ok: boolean; blob: { url: string } }>);
      const svgRes = await fetch(`${base}${svgUp.blob.url}`, { headers: { Cookie: `dabaike_auth=${srv.token}` } });
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get('content-type')).toBe('application/octet-stream');
      expect(svgRes.headers.get('content-disposition')).toContain('attachment');

      // Invalid hash / traversal rejected
      expect((await fetch(`${base}/api/blobs/..%2Fconfig.json`, { headers: { 'X-Dabaike-Token': srv.token } })).status).toBe(400);
    } finally {
      await srv.stop();
    }
  });
});

describe('Skyscraper Foundation: Authorized Scheduler, Read-Only Brain Lock, ECHO Metabolism & Multi-File Point-to-Grow', () => {
  test('Invariant: scheduler enforces explicit approval, anti-bait-and-switch revocation, 3-strike circuit breaker, and valid nextRunAt across 200 schedules', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const cols = createCollectionStore(store.paths);
    const events: Record<string, unknown>[] = [];
    let shouldFail = false;
    const sched = createScheduler(store.paths, {
      collections: cols,
      isChatBusy: () => false,
      runBrainPrompt: async ({ job }) => {
        if (shouldFail) throw new Error('simulated brain outage');
        return `简报完成：${job.title}`;
      },
      broadcast: (e) => events.push(e),
    });
    try {
      // 1. New job ALWAYS starts pending_approval and CANNOT execute until approved
      const job = sched.createJob({
        title: '每日晨间简报',
        actionKind: 'brain_prompt',
        prompt: '总结昨日要点',
        targetCollection: 'briefings',
        schedule: { kind: 'daily', time: '08:00' },
      });
      expect(job.status).toBe('pending_approval');
      await expect(sched.runJobNow(job.id)).rejects.toThrow();

      // 2. User approves -> active -> executes and writes to target collection
      const approved = sched.approveJob(job.id)!;
      expect(approved.status).toBe('active');
      expect(approved.nextRunAt).not.toBeNull();
      const run1 = await sched.runJobNow(job.id);
      expect(run1.status).toBe('ok');
      expect(cols.query('briefings').total).toBe(1);

      // 3. Anti bait-and-switch: modifying prompt revokes approval back to pending_approval
      const mutated = sched.updateJob(job.id, { prompt: '换一个完全不同的指令' })!;
      expect(mutated.status).toBe('pending_approval');
      await expect(sched.runJobNow(job.id)).rejects.toThrow();

      // 4. 3 consecutive failures trip circuit_broken
      sched.approveJob(job.id);
      shouldFail = true;
      await sched.runJobNow(job.id);
      await sched.runJobNow(job.id);
      expect(sched.get(job.id)!.status).toBe('active');
      await sched.runJobNow(job.id);
      expect(sched.get(job.id)!.status).toBe('circuit_broken');
      expect(events.some((e) => e.type === 'job:circuit_broken')).toBe(true);

      // 5. 200 randomized schedule calculations always yield a future timestamp
      const rng = createRng(20261209);
      for (let i = 0; i < 200; i++) {
        const baseMs = Date.UTC(2026, rng.int(0, 11), rng.int(1, 28), rng.int(0, 23), rng.int(0, 59));
        const kind = rng.pick(['interval', 'daily', 'monthly', 'once'] as const);
        const s: JobSchedule =
          kind === 'interval' ? { kind: 'interval', everyMinutes: rng.int(5, 720) }
            : kind === 'daily' ? { kind: 'daily', time: `${String(rng.int(0, 23)).padStart(2, '0')}:${String(rng.int(0, 59)).padStart(2, '0')}` }
              : kind === 'monthly' ? { kind: 'monthly', day: rng.int(1, 31), time: '09:30' }
                : { kind: 'once', runAt: baseMs + 60_000 };
        const next = computeNextRunAt(s, baseMs);
        expect(next).not.toBeNull();
        expect(next!).toBeGreaterThan(baseMs);
      }

      // 6. Read-only defense-in-depth blocks writes & shell in both ToolRunner and Antigravity permission gate
      const roTools = createReadOnlyTools(createTools(store.paths));
      expect(roTools.definitions().map((d) => d.name)).toEqual(['read_file']);
      expect((await roTools.execute('write_file', { path: 'grow/ui/src/main.tsx', content: 'x' })).ok).toBe(false);
      expect((await roTools.execute('run_command', { command: 'echo hi' })).ok).toBe(false);
      expect(
        evaluatePermission(
          { kind: 'write', name: 'write_file', args: { path: join(store.paths.growDir, 'ui', 'src', 'a.tsx') } },
          { growDir: store.paths.growDir, repoRoot: store.paths.repoRoot, readOnly: true }
        ).allow
      ).toBe(false);
      expect(
        evaluatePermission(
          { kind: 'execute', name: 'run_command', args: { command: 'echo safe' } },
          { growDir: store.paths.growDir, repoRoot: store.paths.repoRoot, readOnly: true }
        ).allow
      ).toBe(false);
    } finally {
      sched.stop();
      cols.close();
      store.close();
    }
  });

  test('Invariant: ECHO metabolism keeps all core rules hot, recalls archived items on query, and Point-to-Grow lists multi-file sibling modules', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    const snaps = createSnapshotManager(store.paths);
    const cols = createCollectionStore(store.paths);
    const tools = createTools(store.paths);
    try {
      // Populate 55 ECHO items (5 core rules + 50 older/newer facts)
      for (let i = 0; i < 5; i++) mem.addEchoItem('核心规矩', `铁律编号${i}：绝不破坏底座安全`);
      mem.addEchoItem('项目与事实', '早期归档事实：用户的神秘咖啡豆配方是耶加雪菲手冲92度');
      for (let i = 0; i < 49; i++) mem.addEchoItem('项目与事实', `常规历史记录第 ${i} 条：日常事务归档条目内容`);

      const ctx = mem.buildEchoPromptContext('帮我查一下耶加雪菲手冲咖啡配方', { maxHotItems: 20, maxHotChars: 2400, maxColdRecall: 5 });
      expect(ctx.archivedCount).toBeGreaterThan(20);
      // All 5 core rules must remain hot
      for (let i = 0; i < 5; i++) expect(ctx.text).toContain(`铁律编号${i}`);
      // Cold archive item matching query must be dynamically recalled
      expect(ctx.coldRecalled).toBeGreaterThanOrEqual(1);
      expect(ctx.text).toContain('耶加雪菲手冲92度');

      // Multi-file module directory + SQLite collection summary injection in Point-to-Grow
      const modDir = join(ws, 'grow', 'ui', 'src', 'modules', 'whiteboard');
      mkdirSync(modDir, { recursive: true });
      writeFileSync(join(modDir, 'index.tsx'), 'export default function WB() { return null; }\n');
      writeFileSync(join(modDir, 'canvasMath.ts'), 'export const zoom = 1;\n');
      cols.insert('wb_nodes', { label: '灵感便签A' });

      let seenSysCtx = '';
      const mockBrain: BrainAdapter = {
        id: 'antigravity',
        label: 'Mock Antigravity',
        isAvailable: async () => ({ ok: true }),
        listModels: async () => [],
        async *prompt(input: BrainPromptInput) {
          seenSysCtx = input.systemContext;
          yield { type: 'delta', text: '收到' };
          yield { type: 'done', fullText: '收到' };
        },
      };
      const builder = createBuilder(store.paths, { isInternalBusy: () => false, onStatus: () => {}, onSwap: () => {}, onExternalStable: () => {} });
      const loop = createLoop({
        store, memory: mem, snapshots: snaps, builder, tools, collections: cols,
        broadcast: () => {},
        adapterOverride: { antigravity: mockBrain },
      });
      await loop.startChat({
        text: '调整一下白板缩放手感',
        pointTarget: {
          moduleId: 'wb',
          title: '自由白板',
          filePath: 'grow/ui/src/modules/whiteboard/index.tsx',
          collections: ['wb_nodes'],
        },
      });
      await Bun.sleep(120);
      expect(seenSysCtx).toContain('模块目录文件结构');
      expect(seenSysCtx).toContain('grow/ui/src/modules/whiteboard/canvasMath.ts');
      expect(seenSysCtx).toContain('关联本地 SQLite 集合');
      expect(seenSysCtx).toContain('灵感便签A');
      await loop.dispose();
    } finally {
      cols.close();
      snaps.close();
      store.close();
    }
  });
});
