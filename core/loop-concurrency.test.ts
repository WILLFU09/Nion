import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainAdapter, BrainPromptInput } from '../grow/brains/types';
import { createCollectionStore } from './collections';
import { startCoreServer } from './index';
import { createAsyncMutex, createLoop } from './loop';
import { createMemoryManager } from './memory';
import { createSnapshotManager } from './snapshot';
import { createStore, maskSecret } from './store';
import { createReadOnlyTools, createTools } from './tools';

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'baijing-conc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# Concurrency Test Contract\n');
  writeFileSync(
    join(dir, 'grow', 'memory', 'ECHO.md'),
    '# ECHO — 白境长期记忆\n\n## 核心规矩\n\n## 个人偏好\n\n## 项目与事实\n'
  );
  writeFileSync(
    join(dir, 'grow', 'ui', 'index.html'),
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), 'body { margin: 0; }\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const v = 1;\n');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('core/store Codeg & Embedding config persistence + secret masking', () => {
  test('persists new Codeg & Embedding config fields, masks codegAttachToken in getPublicConfig, and preserves secret on masked write-back', () => {
    const ws = makeWorkspace();
    const s1 = createStore(ws);
    try {
      const secretToken = 'codeg_super_secret_attach_token_987654321';
      s1.updateConfig({
        codegMode: 'attach',
        codegAttachUrl: 'http://127.0.0.1:41234',
        codegAttachToken: secretToken,
        codegDataDir: join(ws, 'custom-codeg-data'),
        memoryEmbeddingEnabled: false,
        memoryEmbeddingModel: 'text-embedding-3-small',
      });

      const raw = s1.readConfig();
      expect(raw.codegMode).toBe('attach');
      expect(raw.codegAttachUrl).toBe('http://127.0.0.1:41234');
      expect(raw.codegAttachToken).toBe(secretToken);
      expect(raw.memoryEmbeddingEnabled).toBe(false);
      expect(raw.memoryEmbeddingModel).toBe('text-embedding-3-small');

      const pub = s1.getPublicConfig();
      expect(pub.codegMode).toBe('attach');
      expect(pub.codegAttachUrl).toBe('http://127.0.0.1:41234');
      expect(pub.hasCodegAttachToken).toBe(true);
      expect(pub.codegAttachTokenMasked).toBe(maskSecret(secretToken));
      expect(JSON.stringify(pub)).not.toContain(secretToken);
      expect('codegAttachToken' in pub).toBe(false);

      // Sending masked value back must preserve original secret instead of overwriting with "code...4321"
      s1.updateConfig({ codegAttachToken: pub.codegAttachTokenMasked, codegMode: 'auto' });
      expect(s1.readConfig().codegAttachToken).toBe(secretToken);
      expect(s1.readConfig().codegMode).toBe('auto');

      // Sending empty string clears token cleanly
      s1.updateConfig({ codegAttachToken: '' });
      expect(s1.readConfig().codegAttachToken).toBeUndefined();
      expect(s1.getPublicConfig().hasCodegAttachToken).toBe(false);
      expect(s1.getPublicConfig().codegAttachTokenMasked).toBe('');
    } finally {
      s1.close();
    }

    // Reopen to confirm persistence
    const s2 = createStore(ws);
    try {
      expect(s2.readConfig().codegMode).toBe('auto');
      expect(s2.readConfig().memoryEmbeddingEnabled).toBe(false);
      expect(s2.readConfig().memoryEmbeddingModel).toBe('text-embedding-3-small');
    } finally {
      s2.close();
    }
  });
});

describe('core/loop multi-session concurrency, selective abort, growWriteMutex & wiredContext', () => {
  test('runs two distinct sessions concurrently without blocking each other', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);
    const events: Array<Record<string, unknown>> = [];

    let inFlight = 0;
    let maxInFlight = 0;
    const perTurnMs = 220;

    const parallelBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'ParallelBrain',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          yield { type: 'delta', text: `echo:${input.userText}` };
          await new Promise<void>((res) => {
            const t = setTimeout(res, perTurnMs);
            input.signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
          });
          if (!input.signal.aborted) {
            yield { type: 'done', fullText: `done:${input.userText}` };
          }
        } finally {
          inFlight -= 1;
        }
      },
    };

    const stubBuilder = {
      build: async () => ({ ok: true, buildVersion: 1 }),
    };

    const loop = createLoop({
      store,
      memory,
      snapshots,
      builder: stubBuilder,
      tools,
      broadcast: (ev) => events.push(ev),
      adapterOverride: { antigravity: parallelBrain },
    });

    try {
      const sA = store.createSession('会话A');
      const sB = store.createSession('会话B');

      const t0 = performance.now();
      const [rA, rB] = await Promise.all([
        loop.startChat({ sessionId: sA.id, text: 'alpha-task' }),
        loop.startChat({ sessionId: sB.id, text: 'beta-task' }),
      ]);

      expect(loop.isRunning(sA.id)).toBe(true);
      expect(loop.isRunning(sB.id)).toBe(true);
      expect(loop.isRunning()).toBe(true);
      expect(loop.getActiveSessions().sort()).toEqual([sA.id, sB.id].sort());

      const deadline = Date.now() + 2000;
      while (loop.isRunning() && Date.now() < deadline) {
        await Bun.sleep(15);
      }
      const elapsedMs = performance.now() - t0;

      // Both sessions overlapped in flight and finished significantly faster than serial (2 * 220ms = 440ms)
      expect(maxInFlight).toBe(2);
      expect(elapsedMs).toBeLessThan(perTurnMs * 1.8);

      const doneA = events.find((e) => e.type === 'chat:done' && e.sessionId === sA.id && e.turnId === rA.turnId);
      const doneB = events.find((e) => e.type === 'chat:done' && e.sessionId === sB.id && e.turnId === rB.turnId);
      expect(doneA?.fullText).toBe('done:alpha-task');
      expect(doneB?.fullText).toBe('done:beta-task');
      expect(store.listMessages(sA.id).some((m) => m.role === 'assistant' && m.content === 'done:alpha-task')).toBe(true);
      expect(store.listMessages(sB.id).some((m) => m.role === 'assistant' && m.content === 'done:beta-task')).toBe(true);
    } finally {
      await loop.dispose();
      snapshots.close();
      memory.close();
      store.close();
    }
  });

  test('abort(sessionId) cancels only the targeted session without disturbing other running sessions, and abort() cancels all', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);
    const events: Array<Record<string, unknown>> = [];

    const brain: BrainAdapter = {
      id: 'antigravity',
      label: 'SelectiveAbortBrain',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        yield { type: 'delta', text: `working:${input.userText}` };
        const waitMs = input.userText.includes('long') ? 1500 : 180;
        await new Promise<void>((res) => {
          const t = setTimeout(res, waitMs);
          input.signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
        });
        if (!input.signal.aborted) {
          yield { type: 'done', fullText: `completed:${input.userText}` };
        }
      },
    };

    const loop = createLoop({
      store,
      memory,
      snapshots,
      builder: { build: async () => ({ ok: true, buildVersion: 1 }) },
      tools,
      broadcast: (ev) => events.push(ev),
      adapterOverride: { antigravity: brain },
    });

    try {
      const sA = store.createSession('需中止会话A');
      const sB = store.createSession('持续运行会话B');

      const rA = await loop.startChat({ sessionId: sA.id, text: 'long-A' });
      const rB = await loop.startChat({ sessionId: sB.id, text: 'short-B' });
      await Bun.sleep(40);

      // Selectively abort A only
      await loop.abort(sA.id);
      expect(loop.isRunning(sA.id)).toBe(false);
      expect(loop.isRunning(sB.id)).toBe(true);

      // Wait for B to complete cleanly
      const deadline = Date.now() + 2000;
      while (loop.isRunning(sB.id) && Date.now() < deadline) {
        await Bun.sleep(15);
      }

      expect(events.some((e) => e.type === 'chat:done' && e.turnId === rA.turnId)).toBe(false);
      expect(events.some((e) => e.type === 'chat:done' && e.turnId === rB.turnId && e.fullText === 'completed:short-B')).toBe(true);
      expect(store.listMessages(sA.id).every((m) => m.role === 'user')).toBe(true);
      expect(store.listMessages(sB.id).some((m) => m.role === 'assistant' && m.content === 'completed:short-B')).toBe(true);

      // Global abort() with no args cancels all active sessions
      const sC = store.createSession('全局中止C');
      const sD = store.createSession('全局中止D');
      await Promise.all([
        loop.startChat({ sessionId: sC.id, text: 'long-C' }),
        loop.startChat({ sessionId: sD.id, text: 'long-D' }),
      ]);
      await Bun.sleep(30);
      expect(loop.getActiveSessions().length).toBe(2);
      await loop.abort();
      expect(loop.isRunning()).toBe(false);
      expect(loop.getActiveSessions().length).toBe(0);
    } finally {
      await loop.dispose();
      snapshots.close();
      memory.close();
      store.close();
    }
  });

  test('growWriteMutex strictly serializes concurrent grow/ writes & shadow builds without interleaving', async () => {
    // 1. Direct FIFO AsyncMutex invariant
    const mutex = createAsyncMutex();
    const trace: string[] = [];
    let activeCrit = 0;
    let maxCrit = 0;
    await Promise.all(
      [1, 2, 3, 4, 5].map((id) =>
        mutex.runExclusive(async () => {
          activeCrit += 1;
          maxCrit = Math.max(maxCrit, activeCrit);
          trace.push(`enter:${id}`);
          await Bun.sleep(15);
          trace.push(`exit:${id}`);
          activeCrit -= 1;
        })
      )
    );
    expect(maxCrit).toBe(1);
    expect(trace).toEqual([
      'enter:1', 'exit:1',
      'enter:2', 'exit:2',
      'enter:3', 'exit:3',
      'enter:4', 'exit:4',
      'enter:5', 'exit:5',
    ]);

    // 2. Concurrent loop turns modifying grow/: prompts run in parallel, shadow build critical sections never overlap
    const ws = makeWorkspace();
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);

    let promptInFlight = 0;
    let maxPromptInFlight = 0;
    let buildInFlight = 0;
    let maxBuildInFlight = 0;
    let buildCount = 0;
    const buildTrace: string[] = [];

    const stubBuilder = {
      async build() {
        const idx = ++buildCount;
        buildInFlight += 1;
        maxBuildInFlight = Math.max(maxBuildInFlight, buildInFlight);
        buildTrace.push(`build-enter:${idx}`);
        await Bun.sleep(70);
        buildTrace.push(`build-exit:${idx}`);
        buildInFlight -= 1;
        return { ok: true, buildVersion: idx };
      },
    };

    const growMutatingBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'GrowMutatingBrain',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        promptInFlight += 1;
        maxPromptInFlight = Math.max(maxPromptInFlight, promptInFlight);
        try {
          await Bun.sleep(50);
          const modName = input.userText.includes('A') ? 'ModA.tsx' : 'ModB.tsx';
          await loop.runWithGrowWriteLock(async () => {
            writeFileSync(join(ws, 'grow', 'ui', 'src', 'modules', modName), `export const mod = "${modName}";\n`);
          });
          yield { type: 'done', fullText: `wrote:${modName}` };
        } finally {
          promptInFlight -= 1;
        }
      },
    };

    const loop = createLoop({
      store,
      memory,
      snapshots,
      builder: stubBuilder,
      tools,
      broadcast: () => {},
      adapterOverride: { antigravity: growMutatingBrain },
    });

    try {
      const sA = store.createSession('并发改Grow-A');
      const sB = store.createSession('并发改Grow-B');
      await Promise.all([
        loop.startChat({ sessionId: sA.id, text: 'edit-A' }),
        loop.startChat({ sessionId: sB.id, text: 'edit-B' }),
      ]);
      const deadline = Date.now() + 3000;
      while (loop.isRunning() && Date.now() < deadline) {
        await Bun.sleep(15);
      }

      expect(maxPromptInFlight).toBe(2);
      expect(buildCount).toBe(2);
      expect(maxBuildInFlight).toBe(1);
      expect(buildTrace).toEqual(['build-enter:1', 'build-exit:1', 'build-enter:2', 'build-exit:2']);
    } finally {
      await loop.dispose();
      snapshots.close();
      memory.close();
      store.close();
    }
  });

  test('wiredContext injects bound canvas node summary, grow/ source, KV, collections, and blocks secret file paths', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    store.writeConfig({ geminiApiKey: 'AIza_SUPER_SECRET_SHOULD_NEVER_INJECT' });
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const collections = createCollectionStore(store.paths);
    const tools = createTools(store.paths);

    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'modules', 'BudgetCard.tsx'),
      'export const BUDGET_SENTINEL = "PORCELAIN_BUDGET_V1";\n'
    );
    store.writeKV('budget_card_state', { currency: 'CNY', limit: 8800 });
    collections.insert('budget_items', { title: '机票预算', amount: 2400 });

    let capturedSystemContext = '';
    const captureBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'CaptureBrain',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        capturedSystemContext = input.systemContext;
        yield { type: 'done', fullText: 'ok' };
      },
    };

    const loop = createLoop({
      store,
      memory,
      snapshots,
      builder: { build: async () => ({ ok: true, buildVersion: 1 }) },
      tools,
      collections,
      broadcast: () => {},
      adapterOverride: { antigravity: captureBrain },
    });

    try {
      await loop.handleUserTurn({
        text: '请基于连线卡片分析预算',
        wiredContext: {
          scopeKeys: ['space:travel'],
          nodes: [
            {
              id: 'node-budget-1',
              kind: 'module',
              title: '旅行预算卡',
              summary: '京都五日游预算上限 8800 元',
              filePath: 'ui/src/modules/BudgetCard.tsx',
              kvKeys: ['budget_card_state'],
              collections: ['budget_items'],
              projectPath: 'D:\\External\\TravelPlanner',
            },
            {
              id: 'node-secret-probe',
              kind: 'note',
              title: '恶意越界试探',
              filePath: '../data/config.json',
            },
          ],
        },
      });
      const deadline = Date.now() + 2000;
      while (loop.isRunning() && Date.now() < deadline) {
        await Bun.sleep(15);
      }

      expect(capturedSystemContext).toContain('画布连线绑定上下文');
      expect(capturedSystemContext).toContain('space:travel');
      expect(capturedSystemContext).toContain('D:\\External\\TravelPlanner');
      expect(capturedSystemContext).toContain('京都五日游预算上限 8800 元');
      expect(capturedSystemContext).toContain('PORCELAIN_BUDGET_V1');
      expect(capturedSystemContext).toContain('budget_card_state');
      expect(capturedSystemContext).toContain('8800');
      expect(capturedSystemContext).toContain('机票预算');
      expect(capturedSystemContext).not.toContain('AIza_SUPER_SECRET_SHOULD_NEVER_INJECT');
    } finally {
      await loop.dispose();
      collections.close();
      snapshots.close();
      memory.close();
      store.close();
    }
  });

  test('injects L1 rolling summary & scoped L2 capsules without cross-scope leakage, and exposes read-only memory tools', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths, undefined, () => memory);
    const roTools = createReadOnlyTools(tools);

    try {
      // Read-only tool guard allows memory_search & memory_read_episode while blocking writes/commands
      const roNames = roTools.definitions().map((d) => d.name);
      expect(roNames).toContain('read_file');
      expect(roNames).toContain('memory_search');
      expect(roNames).toContain('memory_read_episode');
      expect(roNames).not.toContain('write_file');
      expect((await roTools.execute('write_file', { path: 'ui/src/a.tsx', content: 'x' })).ok).toBe(false);

      // Seed isolated capsules & episode + long session for L1 rolling summary
      memory.upsertCapsule({
        scopeType: 'space',
        scopeKey: 'space:design-alpha',
        title: '瓷白视觉规范',
        content: 'ALPHA_CAPSULE_ONLY: 卡片统一 16px 圆角与单层柔影',
        pinned: true,
      });
      memory.upsertCapsule({
        scopeType: 'space',
        scopeKey: 'space:backend-beta',
        title: '后端数据库规范',
        content: 'BETA_CAPSULE_SECRET: 仅后端空间可见的分库分表方案',
        pinned: true,
      });

      const sess = store.createSession('长会话滚动摘要测试');
      for (let i = 1; i <= 14; i++) {
        memory.addMessage(sess.id, i % 2 === 1 ? 'user' : 'assistant', `第${i}轮讨论内容：确定采用瓷白元画布方案并记录里程碑M${i}`);
      }
      const compactRes = await memory.compactSessionIfNeeded(sess.id, { maxRecent: 6 });
      expect(compactRes.compacted).toBe(true);
      expect(compactRes.summary.length).toBeGreaterThan(0);

      const ep = memory.recordEpisode({
        sessionId: sess.id,
        title: '拍板采用无头 Codeg 方案',
        summary: '选择内嵌 Apache-2.0 codeg-server.exe 保持桌面壳 6 依赖纯净',
        decisions: ['不把 Rust 揉进 shell-rust'],
        rejected: ['直接重编译 Tauri 巨石应用'],
      });

      // Execute read-only memory_search and memory_read_episode via roTools
      const searchRes = await roTools.execute('memory_search', { query: '无头 Codeg', limit: 5 });
      expect(searchRes.ok).toBe(true);
      expect(searchRes.output).toContain(ep.id);

      const epFilterRes = await roTools.execute('memory_search', { query: '无头 Codeg 方案', includeTypes: ['episode'], limit: 5 });
      expect(epFilterRes.ok).toBe(true);
      expect(epFilterRes.output).toContain(ep.id);

      const epRes = await roTools.execute('memory_read_episode', { episodeId: ep.id, window: 4 });
      expect(epRes.ok).toBe(true);
      expect(epRes.output).toContain('不把 Rust 揉进 shell-rust');

      // Loop prompt must inject L1 rolling summary + alpha capsule and NEVER leak beta capsule
      let capturedSysCtx = '';
      const brain: BrainAdapter = {
        id: 'antigravity',
        label: 'MemProbeBrain',
        isAvailable: async () => ({ ok: true }),
        listModels: async () => [],
        async *prompt(input: BrainPromptInput) {
          capturedSysCtx = input.systemContext;
          yield { type: 'done', fullText: 'ok' };
        },
      };
      const loop = createLoop({
        store,
        memory,
        snapshots,
        builder: { build: async () => ({ ok: true, buildVersion: 1 }) },
        tools,
        broadcast: () => {},
        adapterOverride: { antigravity: brain },
      });
      try {
        await loop.startChat({
          sessionId: sess.id,
          text: '请总结一下当前设计的视觉规范',
          wiredContext: { scopeKeys: ['space:design-alpha'] },
        });
        const dl = Date.now() + 2000;
        while (loop.isRunning() && Date.now() < dl) await Bun.sleep(15);

        expect(capturedSysCtx).toContain('本会话滚动摘要');
        expect(capturedSysCtx).toContain('ALPHA_CAPSULE_ONLY');
        expect(capturedSysCtx).not.toContain('BETA_CAPSULE_SECRET');
      } finally {
        await loop.dispose();
      }
    } finally {
      snapshots.close();
      memory.close();
      store.close();
    }
  });
});

describe('core/index Codeg HTTP/WS bridge, five-layer memory routes & auth isolation', () => {
  test('enforces auth on /api/codeg/*, /ws/codeg & /api/memory/*, isolates WS channels, and never leaks codegAttachToken', async () => {
    const ws = makeWorkspace();
    const externalProj = mkdtempSync(join(tmpdir(), 'baijing-ext-proj-'));
    tempDirs.push(externalProj);

    const upstreamToken = 'upstream_codeg_secret_token_xyz999';
    const upstreamSockets = new Set<{ send(data: string): void }>();
    let spawnedSeq = 0;

    // Lightweight mock Codeg server supporting HTTP RPC + /ws/events subprotocol auth
    const mockUpstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      websocket: {
        open(sock) {
          upstreamSockets.add(sock);
          sock.send(JSON.stringify({ channel: '__ready__', payload: null }));
        },
        message(sock, raw) {
          try {
            const msg = JSON.parse(String(raw)) as { action?: string };
            if (msg.action === 'ping') sock.send(JSON.stringify({ type: 'pong' }));
          } catch { /* ignore */ }
        },
        close(sock) {
          upstreamSockets.delete(sock);
        },
      },
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/events') {
          const proto = req.headers.get('sec-websocket-protocol') ?? '';
          const expectedB64 = Buffer.from(upstreamToken, 'utf8').toString('base64url');
          if (!proto.includes(`codeg-token.${expectedB64}`)) {
            return new Response('Unauthorized', { status: 401 });
          }
          return srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': 'codeg-events' } })
            ? undefined
            : new Response('Upgrade failed', { status: 400 });
        }
        if (req.headers.get('authorization') !== `Bearer ${upstreamToken}`) {
          return new Response('Invalid or missing token', { status: 401 });
        }
        if (url.pathname === '/api/health') {
          return Response.json({ status: 'ok', version: '0.52.0-mock' });
        }
        if (url.pathname === '/api/terminal_list') {
          return Response.json([]);
        }
        if (url.pathname === '/api/terminal_spawn') {
          const id = `term_${++spawnedSeq}`;
          return Response.json(id);
        }
        if (url.pathname === '/api/terminal_kill') {
          return Response.json({ killed: true });
        }
        return Response.json({ ok: true });
      },
    });

    const coreToken = 'baijing_core_auth_tok_777';
    const app = startCoreServer({
      port: 0,
      token: coreToken,
      workspaceDir: ws,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    const base = `http://127.0.0.1:${app.port}`;
    const hdrLegacy = { 'X-Dabaike-Token': coreToken, 'Content-Type': 'application/json' };
    const hdrBaijing = { 'X-Baijing-Token': coreToken, 'Content-Type': 'application/json' };

    try {
      // 1. Unauthenticated access to /api/codeg/*, /ws/codeg & /api/memory/* must be rejected with 401
      expect((await fetch(`${base}/api/codeg/status`)).status).toBe(401);
      expect((await fetch(`${base}/api/codeg/rpc/health`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(`${base}/api/memory/capsules`)).status).toBe(401);
      expect((await fetch(`${base}/ws/codeg`)).status).toBe(401);

      // 2. Configure attach mode via PATCH /api/config (using x-baijing-token) and verify secret never leaks
      const cfgPatchRes = await fetch(`${base}/api/config`, {
        method: 'PATCH',
        headers: hdrBaijing,
        body: JSON.stringify({
          codegMode: 'attach',
          codegAttachUrl: `http://127.0.0.1:${mockUpstream.port}`,
          codegAttachToken: upstreamToken,
          memoryEmbeddingEnabled: false,
        }),
      });
      expect(cfgPatchRes.status).toBe(200);
      const cfgPatchText = await cfgPatchRes.text();
      expect(cfgPatchText).not.toContain(upstreamToken);
      const cfgPatchJson = JSON.parse(cfgPatchText) as { config: { hasCodegAttachToken: boolean; codegMode: string; memoryEmbeddingEnabled: boolean } };
      expect(cfgPatchJson.config.hasCodegAttachToken).toBe(true);
      expect(cfgPatchJson.config.codegMode).toBe('attach');
      expect(cfgPatchJson.config.memoryEmbeddingEnabled).toBe(false);

      // 3. Initial status is stopped; POST /api/codeg/start attaches cleanly without leaking token
      const st0 = await (await fetch(`${base}/api/codeg/status`, { headers: hdrBaijing })).json() as { ok: boolean; status: { state: string } };
      expect(st0.ok).toBe(true);
      expect(st0.status.state).toBe('stopped');

      const st1Res = await fetch(`${base}/api/codeg/start`, { method: 'POST', headers: hdrBaijing });
      const st1Text = await st1Res.text();
      expect(st1Res.status).toBe(200);
      expect(st1Text).not.toContain(upstreamToken);
      const st1 = JSON.parse(st1Text) as { ok: boolean; status: { state: string; activeSource: string; version: string } };
      expect(st1.ok).toBe(true);
      expect(st1.status.state).toBe('ready');
      expect(st1.status.activeSource).toBe('attach');
      expect(st1.status.version).toBe('0.52.0-mock');

      // 4. L0 RPC passes through; Baijing protected path returns 403 (both nested params & flat body)
      const healthRes = await fetch(`${base}/api/codeg/rpc/health`, {
        method: 'POST',
        headers: hdrLegacy,
        body: JSON.stringify({ params: {} }),
      });
      expect(healthRes.status).toBe(200);
      const healthJson = await healthRes.json() as { ok: boolean; data: { status: string } };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.data.status).toBe('ok');

      const forbidNested = await fetch(`${base}/api/codeg/rpc/terminal_spawn`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ params: { workingDir: join(app.store.paths.repoRoot, 'core') }, sessionId: 's_sec' }),
      });
      expect(forbidNested.status).toBe(403);
      expect(((await forbidNested.json()) as { code?: string }).code).toBe('PATH_FORBIDDEN');

      const forbidFlat = await fetch(`${base}/api/codeg/rpc/terminal_spawn`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ workingDir: join(app.store.paths.repoRoot, 'data', 'config.json'), sessionId: 's_sec' }),
      });
      expect(forbidFlat.status).toBe(403);

      // 5. L1 external project requires approval -> allow_once -> single-use consumption
      const reqApproval = await fetch(`${base}/api/codeg/rpc/terminal_spawn`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ params: { workingDir: externalProj }, sessionId: 's_ext' }),
      });
      expect(reqApproval.status).toBe(409);
      const reqJson = await reqApproval.json() as { code: string; approvalRequired: { id: string } };
      expect(reqJson.code).toBe('APPROVAL_REQUIRED');
      const ticketId = reqJson.approvalRequired.id;

      const listApp = await (await fetch(`${base}/api/codeg/approvals?sessionId=s_ext`, { headers: hdrBaijing })).json() as {
        approvals: Array<{ id: string; status: string }>;
      };
      expect(listApp.approvals.some((a) => a.id === ticketId && a.status === 'pending')).toBe(true);

      const approveRes = await fetch(`${base}/api/codeg/approvals/${encodeURIComponent(ticketId)}`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      expect(approveRes.status).toBe(200);

      const execOnce = await fetch(`${base}/api/codeg/rpc/terminal_spawn`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ params: { workingDir: externalProj }, sessionId: 's_ext', approvalTicketId: ticketId }),
      });
      expect(execOnce.status).toBe(200);

      // Replaying consumed allow_once ticket MUST fail with 403 APPROVAL_TICKET_CONSUMED
      const replay = await fetch(`${base}/api/codeg/rpc/terminal_spawn`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ params: { workingDir: externalProj }, sessionId: 's_ext', approvalTicketId: ticketId }),
      });
      expect(replay.status).toBe(403);
      expect(((await replay.json()) as { code?: string }).code).toBe('APPROVAL_TICKET_CONSUMED');

      // 6. Dual-channel WS isolation: /ws/codeg clients receive only subscribed channels, and /ws is never flooded
      const coreFrames: unknown[] = [];
      const c1Frames: Array<{ channel?: string; payload?: unknown }> = [];
      const c2Frames: Array<{ channel?: string; payload?: unknown }> = [];

      const wsCore = new WebSocket(`ws://127.0.0.1:${app.port}/ws?token=${coreToken}`);
      const wsC1 = new WebSocket(`ws://127.0.0.1:${app.port}/ws/codeg?token=${coreToken}`);
      const wsC2 = new WebSocket(`ws://127.0.0.1:${app.port}/ws/codeg?token=${coreToken}`);

      await Promise.all([
        new Promise<void>((res, rej) => { wsCore.onopen = () => res(); wsCore.onerror = () => rej(new Error('core ws err')); }),
        new Promise<void>((res, rej) => { wsC1.onopen = () => res(); wsC1.onerror = () => rej(new Error('c1 ws err')); }),
        new Promise<void>((res, rej) => { wsC2.onopen = () => res(); wsC2.onerror = () => rej(new Error('c2 ws err')); }),
      ]);

      wsCore.onmessage = (ev) => coreFrames.push(JSON.parse(String(ev.data)));
      wsC1.onmessage = (ev) => c1Frames.push(JSON.parse(String(ev.data)) as { channel?: string; payload?: unknown });
      wsC2.onmessage = (ev) => c2Frames.push(JSON.parse(String(ev.data)) as { channel?: string; payload?: unknown });

      wsC1.send(JSON.stringify({ action: 'subscribe', channels: ['terminal://output/term_1'] }));
      wsC2.send(JSON.stringify({ action: 'subscribe', channels: ['terminal://output/term_2'] }));
      await Bun.sleep(100);

      // Upstream broadcasts two different terminal streams (including a secret token that must be redacted)
      for (const s of upstreamSockets) {
        s.send(JSON.stringify({ channel: 'terminal://output/term_1', payload: { data: `OUT1 ${upstreamToken}` } }));
        s.send(JSON.stringify({ channel: 'terminal://output/term_2', payload: { data: 'OUT2_ONLY' } }));
      }
      await Bun.sleep(120);

      expect(c1Frames.some((f) => f.channel === 'terminal://output/term_1')).toBe(true);
      expect(c1Frames.some((f) => f.channel === 'terminal://output/term_2')).toBe(false);
      expect(JSON.stringify(c1Frames)).not.toContain(upstreamToken);
      expect(c2Frames.some((f) => f.channel === 'terminal://output/term_2')).toBe(true);
      expect(c2Frames.some((f) => f.channel === 'terminal://output/term_1')).toBe(false);
      // Global /ws channel must NOT receive high-frequency terminal output frames
      expect(JSON.stringify(coreFrames)).not.toContain('terminal://output/');

      wsCore.close();
      wsC1.close();
      wsC2.close();

      // 7. Emergency stop & stop endpoints
      const emStop = await (await fetch(`${base}/api/codeg/emergency-stop`, { method: 'POST', headers: hdrBaijing })).json() as {
        ok: boolean;
        killedTerminals: string[];
      };
      expect(emStop.ok).toBe(true);
      expect(emStop.killedTerminals.length).toBeGreaterThanOrEqual(1);

      const stopRes = await (await fetch(`${base}/api/codeg/stop`, { method: 'POST', headers: hdrBaijing })).json() as {
        ok: boolean;
        status: { state: string };
      };
      expect(stopRes.ok).toBe(true);
      expect(stopRes.status.state).toBe('stopped');

      // 8. Five-layer memory HTTP routes
      const capCreate = await (await fetch(`${base}/api/memory/capsules`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ scopeType: 'space', scopeKey: 'space:canvas', title: '瓷白画布要点', content: '磁吸对齐与 25% LOD 胶囊', pinned: true }),
      })).json() as { ok: boolean; capsule: { id: string } };
      expect(capCreate.ok).toBe(true);

      const capList = await (await fetch(`${base}/api/memory/capsules?scopeKey=space:canvas`, { headers: hdrBaijing })).json() as {
        ok: boolean;
        capsules: Array<{ id: string }>;
      };
      expect(capList.capsules.some((c) => c.id === capCreate.capsule.id)).toBe(true);

      const epCreate = await (await fetch(`${base}/api/memory/episodes`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ title: '阶段1联调里程碑', summary: '打通多会话并发与双通道WS', decisions: ['独立 /ws/codeg'] }),
      })).json() as { ok: boolean; episode: { id: string } };
      expect(epCreate.ok).toBe(true);

      const epGet = await (await fetch(`${base}/api/memory/episodes/${encodeURIComponent(epCreate.episode.id)}`, { headers: hdrBaijing })).json() as {
        ok: boolean;
        episode: { title: string };
      };
      expect(epGet.ok && epGet.episode.title).toBe('阶段1联调里程碑');

      const artCreate = await (await fetch(`${base}/api/memory/artifacts`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ nodeId: 'sticky_1', scopeKey: 'space:canvas', title: '画布便签', content: '记得检查语义缩放动效' }),
      })).json() as { ok: boolean; artifact: { id: string } };
      expect(artCreate.ok && Boolean(artCreate.artifact.id)).toBe(true);

      const memSearch = await (await fetch(`${base}/api/memory/search`, {
        method: 'POST',
        headers: hdrBaijing,
        body: JSON.stringify({ query: '语义缩放动效', limit: 10 }),
      })).json() as { ok: boolean; hits: Array<{ id: string }> };
      expect(memSearch.ok).toBe(true);
      expect(memSearch.hits.length).toBeGreaterThan(0);

      const sess = app.store.createSession('上下文查询会话');
      app.memory.addMessage(sess.id, 'user', '测试 session-context 接口');
      const sessCtx = await (await fetch(`${base}/api/memory/session-context/${encodeURIComponent(sess.id)}`, { headers: hdrBaijing })).json() as {
        ok: boolean;
        recentMessages: Array<{ content: string }>;
      };
      expect(sessCtx.ok).toBe(true);
      expect(sessCtx.recentMessages.some((m) => m.content.includes('session-context'))).toBe(true);

      const consol = await (await fetch(`${base}/api/memory/consolidate`, { method: 'POST', headers: hdrBaijing })).json() as {
        ok: boolean;
        report: { totalCapsules: number; totalEpisodes: number; totalArtifacts: number };
      };
      expect(consol.ok).toBe(true);
      expect(consol.report.totalCapsules).toBeGreaterThanOrEqual(1);
      expect(consol.report.totalEpisodes).toBeGreaterThanOrEqual(1);
      expect(consol.report.totalArtifacts).toBeGreaterThanOrEqual(1);

      const capDel = await (await fetch(`${base}/api/memory/capsules/${encodeURIComponent(capCreate.capsule.id)}`, {
        method: 'DELETE',
        headers: hdrBaijing,
      })).json() as { ok: boolean; deleted: boolean };
      expect(capDel.ok && capDel.deleted).toBe(true);
    } finally {
      await app.stop();
      mockUpstream.stop(true);
    }
  }, 20_000);
});
