import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createBuilder } from '../core/builder';
import { startCoreServer } from '../core/index';
import { createLoop } from '../core/loop';
import { createMemoryManager } from '../core/memory';
import { createSnapshotManager } from '../core/snapshot';
import { createStore } from '../core/store';
import { createTools } from '../core/tools';
import type { BrainAdapter, BrainPromptInput } from '../grow/brains/types';

const workspaces: string[] = [];

function put(workspace: string, path: string, source: string) {
  const file = join(workspace, 'grow', path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  return file;
}

function makeWorkspace() {
  const workspace = mkdtempSync(join(tmpdir(), 'baijing-stage3-'));
  workspaces.push(workspace);
  put(workspace, 'AGENTS.md', '# Stage 3 fixture');
  put(workspace, 'ui/index.html', '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/assets/main.js"></script></body></html>');
  put(workspace, 'ui/src/main.tsx', 'console.log("CANVAS_V1");');
  return workspace;
}

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

type CoreEvent = Record<string, unknown>;

async function waitForEvent(events: CoreEvent[], matches: (event: CoreEvent) => boolean): Promise<CoreEvent> {
  const deadline = performance.now() + 5_000;
  do {
    const event = events.find(matches);
    if (event) return event;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error(`Expected event missing. Received: ${events.map((event) => event.type).join(', ')}`);
}

test('orders and prunes 20 snapshots per round across three rounds at the same millisecond', () => {
  const store = createStore(makeWorkspace());
  const cappedStore = createStore(makeWorkspace());
  const all = createSnapshotManager(store.paths);
  const capped = createSnapshotManager(cappedStore.paths, { maxUnpinned: 7 });
  const clock = spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const ids: string[] = [];
  const cappedIds: string[] = [];
  try {
    const pin = capped.create({ pinned: true });
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 20; i++) {
        const snapshot = all.create({ source: 'auto' });
        expect(snapshot.createdAt).toBe('2027-01-15T08:00:00.000Z');
        expect(snapshot.durationMs).toBeGreaterThanOrEqual(0);
        ids.push(snapshot.id);
        cappedIds.push(capped.create({ source: 'auto' }).id);
      }
      expect(all.list().map((item) => item.id)).toEqual([...ids].reverse());
      expect(capped.list().map((item) => item.id)).toEqual([...cappedIds.slice(-7).reverse(), pin.id]);
      expect(all.latestStable()?.id).toBe(ids.at(-1));
      expect(all.latestStable(ids.at(-1))?.id).toBe(ids.at(-2));
    }
    const laterPin = capped.create({ pinned: true });
    expect(capped.list().map((item) => item.id)).toEqual([laterPin.id, ...cappedIds.slice(-7).reverse(), pin.id]);
    expect(new Set([...ids, ...cappedIds, pin.id, laterPin.id]).size).toBe(122);
  } finally {
    clock.mockRestore();
    all.close();
    capped.close();
    store.close();
    cappedStore.close();
  }
});

test('undoes a partial file rollback when a target directory contains excluded files', () => {
  const workspace = makeWorkspace();
  const store = createStore(workspace);
  const snapshots = createSnapshotManager(store.paths);
  try {
    const blocked = put(workspace, 'ui/src/modules/Widget.tsx', 'export const widget = "original";');
    const addedByRollback = put(workspace, 'brains/feature/marker.ts', 'export const marker = "restored";');
    const snapshot = snapshots.create();
    rmSync(blocked);
    rmSync(addedByRollback);
    const preserved = put(workspace, 'ui/src/modules/Widget.tsx/keep.bak', 'excluded fixture data');
    const nested = put(workspace, 'ui/src/modules/Widget.tsx/draft.ts', 'export const draft = true;');
    const extra = put(workspace, 'ui/src/modules/drafts/Draft.tsx', 'export const unpublished = true;');
    const current = put(workspace, 'ui/src/main.tsx', 'console.log("CURRENT_CANVAS");');
    const contract = put(workspace, 'AGENTS.md', '# Changed after the snapshot');

    expect(() => snapshots.rollback(snapshot.id)).toThrow('工作区已恢复到回滚前状态');
    expect(readFileSync(current, 'utf8')).toContain('CURRENT_CANVAS');
    expect(readFileSync(contract, 'utf8')).toContain('Changed after the snapshot');
    expect(readFileSync(extra, 'utf8')).toContain('unpublished');
    expect(readFileSync(nested, 'utf8')).toContain('draft');
    expect(readFileSync(preserved, 'utf8')).toBe('excluded fixture data');
    expect(existsSync(addedByRollback)).toBe(false);
    expect(readdirSync(store.paths.growDir).some((name) => name.startsWith('.snapshot-rollback-'))).toBe(false);

    rmSync(preserved);
    const result = snapshots.rollback(snapshot.id);
    expect(result).toMatchObject({ snapshot: { id: snapshot.id }, restoredCount: snapshot.fileCount, removedCount: 2 });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(readFileSync(blocked, 'utf8')).toContain('original');
    expect(readFileSync(current, 'utf8')).toContain('CANVAS_V1');
    expect(readFileSync(addedByRollback, 'utf8')).toContain('restored');
    expect(existsSync(extra)).toBe(false);
  } finally {
    snapshots.close();
    store.close();
  }
});

test('serves the restored canvas and brain, reports rollback over WebSocket, and leaves Codeg stopped', async () => {
  const workspace = makeWorkspace();
  const brainSource = (version: string) => `
    export function createAntigravityBrain() {
      return {
        id: 'antigravity',
        label: 'Stage 3 fixture',
        async isAvailable() { return { ok: true }; },
        async listModels() { return []; },
        async *prompt(input: { systemContext: string }) {
          if (!input.systemContext.includes('宽 640 px，高 360 px')) {
            yield { type: 'error', message: '生长尺寸未传入' };
            return;
          }
          yield { type: 'done', fullText: ${JSON.stringify(version)} };
        },
      };
    }
  `;
  put(workspace, 'brains/antigravity.ts', brainSource('BRAIN_V1'));
  const token = 'stage3-fixture-token';
  const app = startCoreServer({
    workspaceDir: workspace, port: 0, token, skipWarmup: true, skipScheduler: true, codegEngineBinPath: process.execPath,
  });
  const base = `http://127.0.0.1:${app.port}`;
  const request = (path: string, method: 'GET' | 'POST' = 'GET', body?: unknown) => fetch(base + path, {
    method,
    headers: { 'X-Dabaike-Token': token, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const events: CoreEvent[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws?token=${token}`);
  ws.addEventListener('message', (event) => events.push(JSON.parse(String(event.data))));
  try {
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('WebSocket fixture failed to connect')), { once: true });
    });
    await app.bootReady;
    app.builder.stopWatcher();

    expect((await fetch(base + '/api/build/status')).status).toBe(401);
    expect(await (await request('/api/build/status')).json()).toMatchObject({ ok: true, buildStatus: 'ok', latestSnapshot: null });
    expect((await request('/api/snapshots/rollback-latest', 'POST')).status).toBe(404);
    expect(await (await request('/api/codeg/status')).json()).toMatchObject({
      ok: true,
      status: { state: 'stopped', activeSource: 'none', engineAvailable: true, pid: null, port: null, activeTerminals: 0 },
    });

    const first = (await (await request('/api/snapshots', 'POST')).json()).snapshot;
    expect((await request('/api/snapshots/rollback-latest', 'POST', { excludeId: first.id })).status).toBe(404);
    put(workspace, 'ui/src/main.tsx', 'console.log("CANVAS_V2");');
    put(workspace, 'brains/antigravity.ts', brainSource('BRAIN_V2'));
    const second = (await (await request('/api/snapshots', 'POST')).json()).snapshot;
    await app.loop.reloadBrainsIfChanged();
    put(workspace, 'ui/src/main.tsx', 'console.log("UNSAVED_CANVAS");');
    const latestPath = '/api/snapshots/rollback-latest';
    expect((await request(latestPath, 'POST', { snapshotId: 'missing' })).status).toBe(404);

    const rolled = await (await request(latestPath, 'POST', { excludeId: second.id })).json();
    expect(rolled).toMatchObject({ ok: true, snapshot: { id: first.id }, build: { ok: true } });
    expect(rolled.durationMs).toBeGreaterThanOrEqual(0);
    expect(await (await fetch(base + '/assets/main.js')).text()).toContain('CANVAS_V1');
    expect(readFileSync(join(app.loop.getActiveBrainsDir(), 'antigravity.ts'), 'utf8')).toContain('BRAIN_V1');
    expect(await (await request('/api/build/status')).json()).toMatchObject({
      ok: true, buildStatus: 'ok', buildVersion: rolled.build.buildVersion, latestSnapshot: { id: second.id },
    });
    expect(await waitForEvent(events, (event) => event.type === 'snapshot:rolled_back' && event.snapshotId === first.id))
      .toMatchObject({ snapshot: { id: first.id }, durationMs: rolled.durationMs, build: rolled.build });

    const response = await request('/api/chat', 'POST', {
      text: '微调目标', agentId: 'builder',
      pointTarget: { moduleId: 'old-module-id', title: '旧标题' },
      growTarget: { nodeId: 'canvas-node-1', title: '灵感板', kind: 'live_widget', width: 640, height: 360 },
    });
    expect(response.status).toBe(200);
    const turn = await response.json();
    expect(turn.snapshotDurationMs).toBeGreaterThanOrEqual(1);
    expect(await waitForEvent(events, (event) => event.type === 'snapshot:created' &&
      (event.snapshot as { id: string }).id === turn.snapshotId)).toMatchObject({ snapshotDurationMs: turn.snapshotDurationMs });
    const isTurnGrowth = (event: CoreEvent) => event.type === 'grow:status' && event.turnId === turn.turnId;
    expect(await waitForEvent(events, (event) => isTurnGrowth(event) && event.phase === 'weaving')).toMatchObject({
      sessionId: turn.sessionId, turnId: turn.turnId, botName: '我的 Bot',
      targetNodeId: 'canvas-node-1', targetTitle: '灵感板', snapshotId: turn.snapshotId, snapshotDurationMs: turn.snapshotDurationMs,
      message: `我的 Bot 正在编织组件 · ${turn.snapshotDurationMs}ms 快照已就绪`,
    });
    expect(await waitForEvent(events, (event) => isTurnGrowth(event) && event.phase === 'done')).toMatchObject({ targetNodeId: 'canvas-node-1' });
    expect(await waitForEvent(events, (event) => event.type === 'chat:done' && event.turnId === turn.turnId)).toMatchObject({ fullText: 'BRAIN_V1' });

    const explicit = await (await request(latestPath, 'POST', { snapshotId: second.id, excludeId: second.id })).json();
    expect(explicit).toMatchObject({ ok: true, snapshot: { id: second.id }, build: { ok: true } });
    expect(await (await fetch(base + '/assets/main.js')).text()).toContain('CANVAS_V2');
    const legacyRoute = await (await request(`/api/snapshots/${first.id}/rollback`, 'POST')).json();
    expect(legacyRoute).toMatchObject({ ok: true, snapshot: { id: first.id }, build: { ok: true } });
    expect(await waitForEvent(events, (event) => event.type === 'snapshot:rolled_back' &&
      (event.build as { buildVersion: number }).buildVersion === legacyRoute.build.buildVersion))
      .toMatchObject({ snapshotId: first.id, durationMs: legacyRoute.durationMs });

    put(workspace, 'ui/src/main.tsx', 'const invalid: number = "invalid"; console.log(invalid);');
    const bad = (await (await request('/api/snapshots', 'POST')).json()).snapshot;
    const failureResponse = await request(latestPath, 'POST');
    expect(failureResponse.status).toBe(200);
    const failed = await failureResponse.json();
    expect(failed).toMatchObject({ ok: true, snapshot: { id: bad.id }, build: { ok: false } });
    expect(failed.build.error).toContain('TypeScript');
    expect(await (await request('/api/build/status')).json()).toMatchObject({ buildStatus: 'error', latestSnapshot: { id: bad.id } });
    expect(await (await fetch(base + '/assets/main.js')).text()).toContain('CANVAS_V1');
  } finally {
    ws.close();
    await app.stop();
  }
}, 45_000);

test('quarantines only the broken component and publishes the recovery card and healthy canvas', async () => {
  const workspace = makeWorkspace();
  put(workspace, 'ui/src/styles.css', '@import "tailwindcss";');
  put(workspace, 'ui/src/modules/registry.ts', `
    export interface CanvasModuleProps { onAskAI?: (prompt: string) => void }
    export { Broken } from './Broken';
    export { default as Good } from './Good';
  `);
  const broken = put(workspace, 'ui/src/modules/Broken.ts', `
    export function Broken() { const invalid: number = 'BROKEN_FIXTURE'; return String(invalid); }
  `);
  put(workspace, 'ui/src/modules/Good.tsx', 'export default function Good() { return <div>HEALTHY_WIDGET</div>; }');
  put(workspace, 'ui/src/main.tsx', `
    import { createRoot } from 'react-dom/client';
    import { Broken, Good } from './modules/registry';
    createRoot(document.getElementById('root')!).render(<main>HEALTHY_CANVAS<Good /><Broken /></main>);
  `);
  const store = createStore(workspace);
  const onExternalStable = spyOn({ save() {} }, 'save');
  const builder = createBuilder(store.paths, {
    isInternalBusy: () => false, onStatus: () => {}, onSwap: () => {}, onExternalStable,
  });
  try {
    const result = await builder.build('external');
    if (!result.ok) throw new Error(result.error);
    expect(result.quarantinedModules?.map((mod) => mod.filePath)).toEqual(['grow/ui/src/modules/Broken.ts']);
    expect(result.quarantinedModules?.[0]?.error).toContain('TS2322');
    const assets = join(store.paths.buildLiveDir, 'assets');
    const output = readFileSync(join(assets, 'main.js'), 'utf8');
    expect(output).toContain('HEALTHY_CANVAS');
    expect(output).toContain('HEALTHY_WIDGET');
    expect(existsSync(join(assets, 'styles.css'))).toBe(true);
    const { sourcesContent } = JSON.parse(readFileSync(join(assets, 'main.js.map'), 'utf8')) as { sourcesContent: string[] };
    const stub = sourcesContent.find((source) => source?.includes('一键回退上一版'));
    expect(stub).toContain('onRollbackLastSnapshot');
    expect(stub).toContain('/api/snapshots/rollback-latest');
    expect(stub).toContain('让 AI 修复');
    expect(readFileSync(broken, 'utf8')).toContain('BROKEN_FIXTURE');
    const later = spyOn(Date, 'now').mockReturnValue(Date.now() + 4_000);
    try {
      builder.recordHeartbeat(0);
      expect(onExternalStable).not.toHaveBeenCalled();
    } finally {
      later.mockRestore();
    }
  } finally {
    builder.stopWatcher();
    store.close();
  }
}, 30_000);

test('streams build, heal and terminal phases for pointed and collaborative turns', async () => {
  const workspace = makeWorkspace();
  const store = createStore(workspace);
  const memory = createMemoryManager(store);
  const snapshots = createSnapshotManager(store.paths);
  const events: CoreEvent[] = [];
  const contexts: string[] = [];
  let mode: 'done' | 'quarantined' | 'error' = 'quarantined';
  let revision = 0;
  let healed = false;
  const failure = '类型校验失败，Bearer example-test-secret';
  const brain: BrainAdapter = {
    id: 'antigravity', label: 'Stage 3 fixture',
    isAvailable: async () => ({ ok: true }), listModels: async () => [],
    async *prompt(input: BrainPromptInput) {
      contexts.push(input.systemContext);
      if (input.userText.startsWith('上次修改 grow/')) {
        if (mode === 'done') {
          put(workspace, 'ui/src/main.tsx', `console.log("HEALED_${++revision}");`);
          healed = true;
        }
      } else {
        healed = false;
        put(workspace, 'ui/src/main.tsx', `console.log("EDIT_${++revision}");`);
      }
      yield { type: 'done', fullText: '' };
    },
  };
  const loop = createLoop({
    store, memory, snapshots, tools: createTools(store.paths),
    adapterOverride: { antigravity: brain },
    broadcast: (event) => events.push(event),
    builder: {
      async build(_reason, options) {
        if (healed) return { ok: true, buildVersion: 1 };
        if (options?.allowQuarantine && mode === 'quarantined') {
          return { ok: true, buildVersion: 1, quarantinedModules: [{ filePath: 'grow/ui/src/modules/Widget.tsx', error: failure }] };
        }
        return { ok: false, buildVersion: 0, error: failure };
      },
    },
  });
  const growth = (turnId: string) => events.filter((event) => event.type === 'grow:status' && event.turnId === turnId);
  const finish = (turnId: string) => waitForEvent(events, (event) => event.type === 'chat:done' && event.turnId === turnId);
  try {
    const collab = await loop.collaborateAgents({ text: '协同微调', pointTarget: { moduleId: 'timer', title: '番茄钟' } });
    await finish(collab.turnId);
    expect(collab.snapshotDurationMs).toBeGreaterThanOrEqual(1);
    expect(growth(collab.turnId).map((event) => event.phase)).toEqual(['weaving', 'building', 'healing', 'building', 'quarantined']);
    expect(growth(collab.turnId)[0]).toMatchObject({ targetNodeId: 'timer', targetTitle: '番茄钟', snapshotId: collab.snapshotId });
    expect(growth(collab.turnId).at(-1)).toMatchObject({
      quarantinedModules: [{ filePath: 'grow/ui/src/modules/Widget.tsx', error: '类型校验失败，Bearer [REDACTED]' }],
    });

    mode = 'done';
    const target = { nodeId: 'widget-31', title: '记录卡', kind: 'placeholder', width: 340, height: 220 } as const;
    const chat = await loop.startChat({ text: '从占位框生长', growTarget: target });
    await finish(chat.turnId);
    expect(growth(chat.turnId).map((event) => event.phase)).toEqual(['weaving', 'building', 'healing', 'building', 'done']);
    expect(contexts.at(-1)).toContain('记录卡');
    expect(contexts.at(-1)).toContain('placeholder');
    expect(contexts.at(-1)).toContain('宽 340 px，高 220 px');
    expect(contexts.at(-1)).toContain('在目标节点原地生长或微调');

    mode = 'error';
    const broken = await loop.steer({ text: '再改一下', sessionId: chat.sessionId, growTarget: target });
    await finish(broken.turnId);
    expect(growth(broken.turnId).at(-1)).toMatchObject({ phase: 'error', error: '类型校验失败，Bearer [REDACTED]' });
  } finally {
    await loop.dispose();
    snapshots.close();
    memory.close();
    store.close();
  }
});
