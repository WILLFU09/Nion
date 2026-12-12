import { afterEach, describe, expect, test } from 'bun:test';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { upgradeApp } from '../scripts/upgrade-app';
import { exportWorkspaceBackup, validateAndStageBackup } from './backup';
import { createBuilder } from './builder';
import { assertValidFieldPath, createCollectionStore } from './collections';
import { startCoreServer } from './index';
import { createStore } from './store';

const tempDirs: string[] = [];
function makeWorkspace(prefix = 'dabaike-harden-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# Hardening Test\n');
  writeFileSync(join(dir, 'grow', 'memory', 'ECHO.md'), '# ECHO — 长期记忆\n\n## 核心规矩\n\n## 个人偏好\n\n## 项目与事实\n');
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/assets/styles.css"/></head><body><div id="root"></div><script type="module" src="/assets/main.js"></script></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), '@import "tailwindcss";\n');
  writeFileSync(
    join(dir, 'grow', 'ui', 'src', 'modules', 'registry.ts'),
    `import type { ComponentType } from 'react';
export interface CanvasModuleProps { moduleId: string; onAskAI?: (prompt: string) => void; }
export interface CanvasModuleDef { id: string; title: string; filePath: string; component?: ComponentType<CanvasModuleProps>; loader?: () => Promise<{ default: ComponentType<CanvasModuleProps> }>; }
export const modules: CanvasModuleDef[] = [];
`
  );
  writeFileSync(
    join(dir, 'grow', 'ui', 'src', 'main.tsx'),
    `import { modules } from './modules/registry';\nconsole.log('BOOT_MODULES', modules.length);\n`
  );
  return dir;
}

function writeFakeBrains(ws: string, modelId = 'v1-model'): void {
  writeFileSync(
    join(ws, 'grow', 'brains', 'antigravity.ts'),
    `import type { BrainAdapter, BrainContext } from './types';
export function createAntigravityBrain(_ctx: BrainContext): BrainAdapter {
  return {
    id: 'antigravity',
    label: 'FakeAgy',
    isAvailable: async () => ({ ok: true, detail: '${modelId}' }),
    listModels: async () => [{ id: '${modelId}', label: '${modelId}', brain: 'antigravity' }],
    async *prompt() { yield { type: 'done', fullText: 'ok' }; },
  };
}
`
  );
  writeFileSync(
    join(ws, 'grow', 'brains', 'gemini.ts'),
    `import type { BrainAdapter, BrainContext } from './types';
export function createGeminiBrain(_ctx: BrainContext): BrainAdapter {
  return {
    id: 'gemini',
    label: 'FakeGemini',
    isAvailable: async () => ({ ok: false, reason: 'no key' }),
    listModels: async () => [],
    async *prompt() { yield { type: 'done', fullText: 'ok' }; },
  };
}
`
  );
  writeFileSync(
    join(ws, 'grow', 'brains', 'types.ts'),
    readFileSync(join(import.meta.dir, '..', 'grow', 'brains', 'types.ts'), 'utf8')
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Hardening 1: 20,000-Doc SQL Pushdown & Auto JSON Expression Indexes', () => {
  test('20,000 Chinese docs with where + custom orderBy uses SQLite index pushdown in < 20ms and blocks unsafe field paths', () => {
    const ws = makeWorkspace('dabaike-20k-');
    const store = createStore(ws);
    const cols = createCollectionStore(store.paths);
    try {
      // Field path security validation
      for (const bad of ['', '__proto__', 'a.__proto__', 'constructor.x', 'prototype', "a') OR 1=1--", 'a..b', 'a;DROP', 'a b']) {
        expect(() => assertValidFieldPath(bad)).toThrow();
      }
      expect(assertValidFieldPath('nested.score_1')).toBe('nested.score_1');

      const cats = ['餐饮', '交通', '办公', '学习', '娱乐', '医疗', '旅行', '居家'];
      const items = Array.from({ length: 20_000 }, (_, i) => ({
        id: `doc_${i}`,
        data: {
          title: `第${i}笔中文账单_${cats[i % cats.length]}`,
          category: cats[i % cats.length],
          amount: (i * 37) % 10_000,
          done: i % 3 === 0,
          tags: [cats[i % cats.length], i % 10 === 0 ? '重要报销' : '常规'],
          nested: { city: i % 5 === 0 ? '上海' : '北京', score: (i * 13) % 500 },
        },
      }));
      cols.bulkUpsert('ledger', items);

      const q1 = { where: { category: '餐饮', amount: { $gte: 8000 } }, orderBy: 'amount', order: 'desc' as const, limit: 20, offset: 0 };
      const first = cols.query('ledger', q1);
      expect(first.total).toBe(500);
      expect(first.items.length).toBe(20);
      expect(first.items.every((d) => d.data.category === '餐饮' && Number(d.data.amount) >= 8000)).toBe(true);
      for (let i = 1; i < first.items.length; i++) {
        expect(Number(first.items[i - 1]!.data.amount)).toBeGreaterThanOrEqual(Number(first.items[i]!.data.amount));
      }

      // Warm indexed query MUST be < 20ms and EXPLAIN QUERY PLAN must show SQLite expression index
      const t0 = performance.now();
      const warm = cols.query('ledger', q1);
      const elapsedMs = performance.now() - t0;
      expect(warm.total).toBe(500);
      expect(elapsedMs).toBeLessThan(20);
      const plan = cols.explainQuery('ledger', q1);
      expect(plan.some((line) => line.includes('USING INDEX idx_cdocs_auto_'))).toBe(true);

      // Nested boolean + $in + $contains (array) + FTS5 combined with SQL where pushdown
      const nested = cols.query('ledger', {
        where: { 'nested.city': '上海', done: true, category: { $in: ['餐饮', '办公'] }, tags: { $contains: '重要报销' } },
        orderBy: 'nested.score',
        order: 'desc',
        limit: 10,
      });
      expect(nested.total).toBeGreaterThan(0);
      expect(nested.items.every((d) => (d.data.nested as { city: string }).city === '上海' && d.data.done === true)).toBe(true);

      const ftsCombined = cols.query('ledger', {
        q: '中文账单',
        where: { category: '餐饮', amount: { $gte: 9500 } },
        orderBy: 'amount',
        order: 'desc',
        limit: 10,
      });
      expect(ftsCombined.total).toBeGreaterThan(0);
      expect(ftsCombined.items.every((d) => d.data.category === '餐饮' && Number(d.data.amount) >= 9500)).toBe(true);
    } finally {
      cols.close();
      store.close();
    }
  }, 30_000);
});

describe('Hardening 2 & 3 & 5: Online Backup Export/Import, Blob GC & Diagnostics API', () => {
  test('exports consistent archive excluding config.json secrets, imports cleanly into fresh workspace, runs Blob GC, and serves /api/diagnostics', async () => {
    const wsA = makeWorkspace('dabaike-bak-a-');
    const wsB = makeWorkspace('dabaike-bak-b-');
    writeFakeBrains(wsA, 'src-model-a');
    writeFakeBrains(wsB, 'dst-model-b');

    const appA = startCoreServer({ port: 0, token: 'tok-a', workspaceDir: wsA, skipBootBuild: true, skipWarmup: true, skipScheduler: true });
    const appB = startCoreServer({ port: 0, token: 'tok-b', workspaceDir: wsB, skipBootBuild: true, skipWarmup: true, skipScheduler: true });
    await Promise.all([appA.bootReady, appB.bootReady]);
    const baseA = `http://127.0.0.1:${appA.port}`;
    const baseB = `http://127.0.0.1:${appB.port}`;
    const hA = { 'X-Dabaike-Token': 'tok-a' };
    const hB = { 'X-Dabaike-Token': 'tok-b' };

    try {
      // Populate Workspace A with secrets (must NOT leak!), ECHO, collections, KV, grown module, referenced & orphan blobs
      appA.store.writeConfig({ geminiApiKey: 'AIzaSECRET_SOURCE_KEY_9999' });
      appA.memory.addEchoItem('核心规矩', '搬家后依然保留的铁律');
      const sA = appA.store.createSession('迁移会话');
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
      const blobMsg = appA.blobs.put(pngBytes, 'image/png', 'in-msg.png');
      const blobCol = appA.blobs.put(new Uint8Array([1, 2, 3, 4, 5]), 'image/png', 'in-col.png');
      const blobKv = appA.blobs.put(new Uint8Array([6, 7, 8, 9, 10]), 'image/png', 'in-kv.png');
      const blobSrc = appA.blobs.put(new Uint8Array([11, 12, 13, 14, 15]), 'image/png', 'in-src.png');
      const blobOrphan = appA.blobs.put(new Uint8Array([99, 98, 97, 96, 95]), 'image/png', 'orphan.png');

      appA.memory.addMessage(sA.id, 'user', `参考图片 /api/blobs/${blobMsg.hash}`);
      appA.collections.insert('notes', { title: '重要笔记', cover: blobCol.hash }, 'note_1');
      appA.store.writeKV('poster_cfg', { bg: blobKv.hash });
      writeFileSync(
        join(wsA, 'grow', 'ui', 'src', 'modules', 'DemoWidget.tsx'),
        `export default function DemoWidget() { return "${blobSrc.hash}"; }\n`
      );
      writeFileSync(
        join(wsA, 'grow', 'ui', 'src', 'modules', 'registry.ts'),
        `import type { ComponentType } from 'react';
import DemoWidget from './DemoWidget';
export interface CanvasModuleProps { moduleId: string; onAskAI?: (prompt: string) => void; }
export interface CanvasModuleDef { id: string; title: string; filePath: string; component?: ComponentType<CanvasModuleProps>; }
export const modules: CanvasModuleDef[] = [{ id: 'demo', title: '演示模块', filePath: 'ui/src/modules/DemoWidget.tsx', component: DemoWidget as unknown as ComponentType<CanvasModuleProps> }];
`
      );

      // Blob GC test on A: dryRun & grace period & real deletion
      const gcDry = await (await fetch(`${baseA}/api/blobs/gc`, {
        method: 'POST', headers: { ...hA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true, minAgeMs: 0 }),
      })).json() as Record<string, unknown>;
      expect(gcDry.ok).toBe(true);
      expect(gcDry.scanned).toBe(5);
      expect(gcDry.referenced).toBe(4);
      expect(gcDry.orphanCount).toBe(1);
      expect(gcDry.deleted).toBe(0);

      const gcGrace = await (await fetch(`${baseA}/api/blobs/gc`, {
        method: 'POST', headers: { ...hA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, minAgeMs: 60_000 }),
      })).json() as Record<string, unknown>;
      expect(gcGrace.deleted).toBe(0);

      const gcReal = await (await fetch(`${baseA}/api/blobs/gc`, {
        method: 'POST', headers: { ...hA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, minAgeMs: 0 }),
      })).json() as Record<string, unknown>;
      expect(gcReal.deleted).toBe(1);
      expect(Number(gcReal.freedBytes)).toBe(5);
      expect(appA.blobs.getMeta(blobOrphan.hash)).toBeNull();
      for (const keep of [blobMsg, blobCol, blobKv, blobSrc]) {
        expect(appA.blobs.getMeta(keep.hash)).not.toBeNull();
      }

      // Export online backup from A
      const expRes = await fetch(`${baseA}/api/backup/export`, { headers: hA });
      expect(expRes.status).toBe(200);
      expect(expRes.headers.get('content-disposition')).toMatch(/attachment;\s*filename="dabaike-backup-\d{8}-\d{6}\.dabaike"/);
      const archiveBuf = new Uint8Array(await expRes.arrayBuffer());
      const staged = validateAndStageBackup(archiveBuf, appB.store.paths);
      expect(staged.manifest.excludedSecrets).toBe(true);
      expect(staged.entries.some((e) => e.path.toLowerCase().includes('config.json'))).toBe(false);
      // Confirm source secret never appears anywhere inside uncompressed archive
      const uncompressed = new TextDecoder('latin1').decode(Bun.gunzipSync(archiveBuf));
      expect(uncompressed).not.toContain('AIzaSECRET_SOURCE_KEY_9999');

      // Set distinct secret on B to verify import NEVER overwrites target config.json
      appB.store.writeConfig({ geminiApiKey: 'AIzaKEEP_TARGET_B_KEY' });

      // Corrupt archive must be rejected with 400
      const badForm = new FormData();
      badForm.append('file', new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])]), 'corrupt.dabaike');
      const badRes = await fetch(`${baseB}/api/backup/import`, { method: 'POST', headers: hB, body: badForm });
      expect(badRes.status).toBe(400);

      // Import valid archive into B via multipart FormData
      const form = new FormData();
      form.append('file', new Blob([archiveBuf]), 'backup.dabaike');
      const impRes = await fetch(`${baseB}/api/backup/import`, { method: 'POST', headers: hB, body: form });
      expect(impRes.status).toBe(200);
      const impJson = await impRes.json() as { ok: boolean; summary: { modules: number; collections: number; blobs: number; echoItems: number } };
      expect(impJson.ok).toBe(true);
      expect(impJson.summary.modules).toBe(1);
      expect(impJson.summary.collections).toBe(1);
      expect(impJson.summary.blobs).toBe(4);
      expect(impJson.summary.echoItems).toBe(1);

      // Verify B's restored data, preserved secret, emergency backup, and diagnostics
      expect(appB.store.readConfig().geminiApiKey).toBe('AIzaKEEP_TARGET_B_KEY');
      expect(appB.memory.readEcho().items.some((i) => i.text === '搬家后依然保留的铁律')).toBe(true);
      expect(appB.collections.get('notes', 'note_1')?.data.title).toBe('重要笔记');
      expect(appB.store.readKV('poster_cfg').value).toEqual({ bg: blobKv.hash });
      expect(existsSync(join(wsB, 'grow', 'ui', 'src', 'modules', 'DemoWidget.tsx'))).toBe(true);
      const emergencyFiles = readdirSync(join(wsB, 'data', 'upgrade-backups')).filter((f) => f.startsWith('pre-import-'));
      expect(emergencyFiles.length).toBeGreaterThanOrEqual(1);

      // Verify GET /api/diagnostics on B
      const diagRes = await fetch(`${baseB}/api/diagnostics`, { headers: hB });
      expect(diagRes.status).toBe(200);
      const diagJson = await diagRes.json() as { ok: boolean; diagnostics: { storage: { databases: Array<{ name: string; healthy: boolean }>; blobs: { totalCount: number } }; build: { status: string }; recentEvents: unknown[] } };
      expect(diagJson.ok).toBe(true);
      expect(diagJson.diagnostics.storage.databases.length).toBe(5);
      expect(diagJson.diagnostics.storage.databases.every((d) => d.healthy)).toBe(true);
      expect(diagJson.diagnostics.storage.blobs.totalCount).toBe(4);
      expect(diagJson.diagnostics.build.status).toBe('ok');
      expect(diagJson.diagnostics.recentEvents.length).toBeGreaterThan(0);

      // Also verify direct exportWorkspaceBackup helper
      const directExp = exportWorkspaceBackup({
        paths: appB.store.paths,
        store: appB.store,
        snapshots: appB.snapshots,
        collections: appB.collections,
        scheduler: appB.scheduler,
        blobs: appB.blobs,
      });
      expect(directExp.manifest.counts.databases).toBe(5);
    } finally {
      await appA.stop();
      await appB.stop();
    }
  }, 30_000);
});

describe('Hardening 4: Brain Hot-Reload & Single Bad Module Quarantine Build', () => {
  test('reloads modified grow/brains adapter without restart and broadcasts brains:reloaded', async () => {
    const ws = makeWorkspace('dabaike-hotbrain-');
    writeFakeBrains(ws, 'hot-v1');
    const app = startCoreServer({ port: 0, token: 'tok-hb', workspaceDir: ws, skipBootBuild: true, skipWarmup: true, skipScheduler: true });
    await app.bootReady;
    const base = `http://127.0.0.1:${app.port}`;
    const h = { 'X-Dabaike-Token': 'tok-hb' };

    try {
      const cfg1 = await (await fetch(`${base}/api/config`, { headers: h })).json() as { models: Array<{ id: string }> };
      expect(cfg1.models.some((m) => m.id === 'hot-v1')).toBe(true);

      const wsEvents: Array<Record<string, unknown>> = [];
      const sock = new WebSocket(`ws://127.0.0.1:${app.port}/ws?token=tok-hb`);
      await new Promise<void>((res, rej) => { sock.onopen = () => res(); sock.onerror = () => rej(new Error('ws err')); });
      sock.onmessage = (ev) => wsEvents.push(JSON.parse(String(ev.data)) as Record<string, unknown>);

      // Mutate brain adapter on disk
      writeFakeBrains(ws, 'hot-v2-reloaded');
      const reloaded = await app.loop.reloadBrainsIfChanged();
      expect(reloaded.reloaded).toBe(true);
      expect(reloaded.reloadCount).toBe(1);
      await Bun.sleep(80);
      expect(wsEvents.some((e) => e.type === 'brains:reloaded')).toBe(true);

      const cfg2 = await (await fetch(`${base}/api/config`, { headers: h })).json() as { models: Array<{ id: string }> };
      expect(cfg2.models.some((m) => m.id === 'hot-v2-reloaded')).toBe(true);

      const diag = await (await fetch(`${base}/api/diagnostics`, { headers: h })).json() as { diagnostics: { brains: { reloadCount: number } } };
      expect(diag.diagnostics.brains.reloadCount).toBeGreaterThanOrEqual(1);
      sock.close();
    } finally {
      await app.stop();
    }
  }, 20_000);

  test('quarantines single broken module so healthy module builds live, preserves user source untouched, and clears on fix', async () => {
    const ws = makeWorkspace('dabaike-quarantine-');
    const store = createStore(ws);
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'modules', 'GoodWidget.tsx'),
      `import React from 'react';
export default function GoodWidget() { return <div>GOOD_WIDGET_ALIVE</div>; }
`
    );
    const brokenSource = `import React from 'react';
export function BrokenNamed() {
  const brokenVal: number = "NOT_A_NUMBER_TYPE_ERROR";
  return <div>{brokenVal}</div>;
}
export default BrokenNamed;
`;
    const brokenPath = join(ws, 'grow', 'ui', 'src', 'modules', 'BrokenWidget.tsx');
    writeFileSync(brokenPath, brokenSource);
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'modules', 'registry.ts'),
      `import type { ComponentType } from 'react';
import GoodWidget from './GoodWidget';
import { BrokenNamed } from './BrokenWidget';
export interface CanvasModuleProps { moduleId: string; onAskAI?: (prompt: string) => void; }
export interface CanvasModuleDef { id: string; title: string; filePath: string; component?: ComponentType<CanvasModuleProps>; }
export const modules: CanvasModuleDef[] = [
  { id: 'good', title: '正常模块', filePath: 'ui/src/modules/GoodWidget.tsx', component: GoodWidget },
  { id: 'broken', title: '损坏模块', filePath: 'ui/src/modules/BrokenWidget.tsx', component: BrokenNamed },
];
`
    );

    const statuses: Array<Record<string, unknown>> = [];
    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: (p) => statuses.push(p),
      onSwap: () => {},
      onExternalStable: () => {},
    });

    try {
      const r1 = await builder.build('boot');
      expect(r1.ok).toBe(true);
      const st1 = builder.getState();
      expect(st1.quarantinedModules.length).toBe(1);
      expect(st1.quarantinedModules[0]!.filePath).toBe('grow/ui/src/modules/BrokenWidget.tsx');
      // User's actual source file on disk MUST remain 100% untouched
      expect(readFileSync(brokenPath, 'utf8')).toBe(brokenSource);
      // Built live bundle contains GoodWidget AND quarantine UI
      const mainJs = readFileSync(join(store.paths.buildLiveDir, 'assets', 'main.js'), 'utf8');
      expect(mainJs).toContain('GOOD_WIDGET_ALIVE');
      expect(mainJs).toContain('该模块编译异常，已自动隔离保护');

      // Now fix BrokenWidget.tsx -> normal build passes and quarantine clears
      writeFileSync(
        brokenPath,
        `import React from 'react';\nexport function BrokenNamed() { return <div>FIXED_NOW</div>; }\nexport default BrokenNamed;\n`
      );
      const r2 = await builder.build('external');
      expect(r2.ok).toBe(true);
      expect(builder.getState().quarantinedModules).toEqual([]);

      // Breaking main.tsx (core shell, not under modules/) MUST fail and keep build-live untouched
      const liveBeforeShellErr = readFileSync(join(store.paths.buildLiveDir, 'assets', 'main.js'), 'utf8');
      writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'export const badShell: number = "boom";\n');
      const r3 = await builder.build('external');
      expect(r3.ok).toBe(false);
      expect(readFileSync(join(store.paths.buildLiveDir, 'assets', 'main.js'), 'utf8')).toBe(liveBeforeShellErr);
    } finally {
      store.close();
    }
  }, 30_000);
});

describe('Hardening 2b: Lossless App Upgrade Script (scripts/upgrade-app.ts)', () => {
  test('upgrades base files while 100% preserving user ECHO.md, data/, grown modules, and custom registry.ts', async () => {
    const target = mkdtempSync(join(tmpdir(), 'dabaike-upgrade-target-'));
    tempDirs.push(target);
    mkdirSync(join(target, 'core'), { recursive: true });
    mkdirSync(join(target, 'data', 'kv'), { recursive: true });
    mkdirSync(join(target, 'grow', 'memory'), { recursive: true });
    mkdirSync(join(target, 'grow', 'ui', 'src', 'modules'), { recursive: true });

    const userEcho = '# ECHO — 长期记忆\n\n## 核心规矩\n- 用户的珍贵记忆绝对不能覆盖 <!-- id:e_precious -->\n';
    const userConfig = JSON.stringify({ brain: 'gemini', model: 'gemini-2.5-flash', geminiApiKey: 'AIzaUSER_LOCAL_KEY' }, null, 2);
    const userKv = JSON.stringify({ key: 'my_note', value: { text: '永不丢失' } });
    const userModule = 'export default function MyFinance() { return "MY_FINANCE_MODULE"; }\n';
    const userRegistry = `import MyFinance from './MyFinance';\nexport const modules = [{ id: 'fin', title: '记账', filePath: 'ui/src/modules/MyFinance.tsx', component: MyFinance }];\n`;

    writeFileSync(join(target, 'core', 'store.ts'), '// OLD_CORE_STUB\n');
    writeFileSync(join(target, 'grow', 'memory', 'ECHO.md'), userEcho);
    writeFileSync(join(target, 'data', 'config.json'), userConfig);
    writeFileSync(join(target, 'data', 'kv', 'my_note.json'), userKv);
    writeFileSync(join(target, 'grow', 'ui', 'src', 'modules', 'MyFinance.tsx'), userModule);
    writeFileSync(join(target, 'grow', 'ui', 'src', 'modules', 'registry.ts'), userRegistry);

    const repoRoot = resolve(import.meta.dir, '..');
    const sourceRoot = mkdtempSync(join(tmpdir(), 'baijing-upgrade-source-'));
    tempDirs.push(sourceRoot);
    cpSync(join(repoRoot, 'core'), join(sourceRoot, 'core'), { recursive: true });
    cpSync(join(repoRoot, 'grow'), join(sourceRoot, 'grow'), { recursive: true });
    for (const f of ['package.json', 'bun.lock', 'tsconfig.json', 'bunfig.toml', 'AGENTS.md']) {
      if (existsSync(join(repoRoot, f))) copyFileSync(join(repoRoot, f), join(sourceRoot, f));
    }
    mkdirSync(join(sourceRoot, 'shell-rust', 'target', 'release'), { recursive: true });
    writeFileSync(join(sourceRoot, 'shell-rust', 'target', 'release', 'baijing.exe'), 'STUB_BAIJING_EXE');

    const report = await upgradeApp({
      sourceRoot,
      targetDir: target,
      skipStop: true,
      skipInstall: true,
      skipTypecheck: true,
    });

    // Base files upgraded cleanly (excluding test files)
    expect(existsSync(join(target, 'baijing.exe'))).toBe(true);
    expect(existsSync(join(target, 'bun.exe'))).toBe(true);
    expect(existsSync(join(target, 'bunfig.toml'))).toBe(true);
    expect(existsSync(join(target, 'core', 'backup.ts'))).toBe(true);
    expect(existsSync(join(target, 'grow', 'ui', 'src', 'lib', 'draftKeeper.ts'))).toBe(true);
    expect(existsSync(join(target, 'grow', 'ui', 'src', 'components', 'StatusLogsDrawer.tsx'))).toBe(true);
    expect(readdirSync(join(target, 'core')).some((f) => f.includes('.test.'))).toBe(false);
    expect(readdirSync(join(target, 'grow', 'brains')).some((f) => f.includes('.test.'))).toBe(false);
    expect(existsSync(report.backupDir)).toBe(true);

    // User assets 100% untouched byte-for-byte!
    expect(readFileSync(join(target, 'grow', 'memory', 'ECHO.md'), 'utf8')).toBe(userEcho);
    expect(readFileSync(join(target, 'data', 'config.json'), 'utf8')).toBe(userConfig);
    expect(readFileSync(join(target, 'data', 'kv', 'my_note.json'), 'utf8')).toBe(userKv);
    expect(readFileSync(join(target, 'grow', 'ui', 'src', 'modules', 'MyFinance.tsx'), 'utf8')).toBe(userModule);
    expect(readFileSync(join(target, 'grow', 'ui', 'src', 'modules', 'registry.ts'), 'utf8')).toBe(userRegistry);
  }, 30_000);
});
