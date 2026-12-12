import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainAdapter, BrainPromptInput } from '../grow/brains/types';
import { createBuilder } from '../core/builder';
import { startCoreServer } from '../core/index';
import { createLoop } from '../core/loop';
import { createMemoryManager, isShortContinuation, parseDistillJson, resolveGeminiDistillModel, tokenizeCJK } from '../core/memory';
import { createSnapshotManager } from '../core/snapshot';
import { createStore, maskSecret } from '../core/store';
import { checkCommandSafety, checkReadPath, checkWritePath, createTools } from '../core/tools';

const tempDirs: string[] = [];
function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dabaike-test-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# Test Contract\n');
  writeFileSync(join(dir, 'grow', 'memory', 'ECHO.md'), '# ECHO — 长期记忆\n\n## 核心规矩\n\n## 个人偏好\n\n## 项目与事实\n');
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/assets/styles.css"/></head><body><div id="root"></div><script type="module" src="/assets/main.js"></script></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), '@import "tailwindcss";\nbody { background: #F8F8F6; }\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const appTitle: string = "DABAIKE_OK";\nconsole.log(appTitle);\n');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('core/store & KV persistence', () => {
  it('persists config, sessions, and KV across restarts', () => {
    const ws = makeTempWorkspace();
    const s1 = createStore(ws);
    expect(s1.readConfig().brain).toBe('antigravity');
    s1.writeConfig({ brain: 'gemini', model: 'gemini-2.5-flash', geminiApiKey: 'AIzaTestSecret1234' });
    expect(maskSecret(s1.readConfig().geminiApiKey)).toBe('AIza...1234');

    const sess = s1.createSession('测试会话');
    s1.writeKV('pomodoro_state', { minutes: 25, running: false });
    expect(s1.readKV('pomodoro_state')).toEqual({ exists: true, found: true, value: { minutes: 25, running: false } });
    expect(() => s1.readKV('..')).toThrow();
    s1.close();

    const s2 = createStore(ws);
    expect(s2.readConfig().brain).toBe('gemini');
    expect(s2.readConfig().geminiApiKey).toBe('AIzaTestSecret1234');
    expect(s2.getSession(sess.id)?.title).toBe('测试会话');
    expect(s2.readKV('pomodoro_state').value).toEqual({ minutes: 25, running: false });
    expect(s2.deleteKV('pomodoro_state')).toBe(true);
    expect(s2.readKV('pomodoro_state').exists).toBe(false);
    s2.close();
  });
});

describe('core/tools security confinement', () => {
  it('enforces grow/-only writes, blocks config secrets read, and rejects destructive commands', async () => {
    const ws = makeTempWorkspace();
    const store = createStore(ws);
    store.writeConfig({ geminiApiKey: 'SECRET_KEY' });
    const tools = createTools(store.paths);

    expect(checkReadPath(store.paths.configPath, store.paths).ok).toBe(false);
    expect(checkReadPath(join(ws, '.env'), store.paths).ok).toBe(false);
    expect(checkWritePath('ui/src/modules/Demo.tsx', store.paths).ok).toBe(true);
    expect(checkWritePath('../core/index.ts', store.paths).ok).toBe(false);
    expect(checkWritePath('../shell-rust/src/main.rs', store.paths).ok).toBe(false);
    expect(checkWritePath('../data/config.json', store.paths).ok).toBe(false);

    expect(checkCommandSafety('rm -rf /').ok).toBe(false);
    expect(checkCommandSafety('format C:').ok).toBe(false);
    expect(checkCommandSafety('del /s /q C:\\Windows').ok).toBe(false);
    expect(checkCommandSafety('Remove-Item -Recurse -Force C:\\').ok).toBe(false);
    expect(checkCommandSafety('Remove-Item C:\\Windows -Force -Recurse').ok).toBe(false);
    expect(checkCommandSafety('Remove-Item ../core -Recurse').ok).toBe(false);
    expect(checkCommandSafety('Write-Output "safe"').ok).toBe(true);

    const wRes = await tools.execute('write_file', { path: 'ui/src/modules/Hello.tsx', content: 'export const x = 1;' });
    expect(wRes.ok).toBe(true);
    const eRes = await tools.execute('edit_file', { path: 'ui/src/modules/Hello.tsx', target: 'x = 1', replacement: 'x = 2' });
    expect(eRes.ok).toBe(true);
    const rRes = await tools.execute('read_file', { path: 'ui/src/modules/Hello.tsx' });
    expect(rRes.ok && rRes.output.includes('x = 2')).toBe(true);

    const badWrite = await tools.execute('write_file', { path: '../core/evil.ts', content: 'hack' });
    expect(badWrite.ok).toBe(false);
    const badRead = await tools.execute('read_file', { path: store.paths.configPath });
    expect(badRead.ok).toBe(false);
    const cmdOk = await tools.execute('run_command', { command: 'Write-Output "HELLO_GROW"' });
    expect(cmdOk.ok && cmdOk.output.includes('HELLO_GROW')).toBe(true);
    store.close();
  });
});

describe('core/memory three-layer hippocampus', () => {
  it('supports CJK bigram FTS5, semantic tag boost, short-phrase skip, and incremental ECHO.md patching with .bak', async () => {
    const ws = makeTempWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);

    expect(tokenizeCJK('瓷白毛玻璃')).toContain('瓷白');
    expect(tokenizeCJK('瓷白毛玻璃')).toContain('毛玻');
    expect(isShortContinuation('继续')).toBe(true);
    expect(isShortContinuation('改短点')).toBe(true);
    expect(isShortContinuation('ok')).toBe(true);
    expect(isShortContinuation('帮我做一个瓷白番茄钟模块')).toBe(false);

    const sess = store.createSession();
    const m1 = mem.addMessage(sess.id, 'user', '我想要一个温润瓷白毛玻璃风格的界面');
    const m2 = mem.addMessage(sess.id, 'assistant', '好的，已为你准备极简计时器模块');
    mem.updateTags(m2.id, ['番茄钟', '专注工作流']);

    expect(mem.recall('继续')).toEqual([]);
    expect(mem.recall('不对')).toEqual([]);

    const hitsCjk = mem.recall('之前提过的毛玻璃风格是什么');
    expect(hitsCjk.some((h) => h.id === m1.id)).toBe(true);

    const hitsTag = mem.recall('帮我找一下番茄钟专注记录');
    expect(hitsTag.some((h) => h.id === m2.id)).toBe(true);

    expect(mem.deleteHistory(m1.id)).toBe(true);
    expect(mem.searchHistory('毛玻璃').some((h) => h.id === m1.id)).toBe(false);

    // L2 ECHO.md incremental patch engine
    const r1 = mem.applyEchoOps([
      { op: 'add', section: '核心规矩', text: '所有回复使用简体中文' },
      { op: 'add', section: '个人偏好', text: '喜欢瓷白极简风格' },
      { op: 'noop' },
    ]);
    expect(r1.added.length).toBe(2);
    expect(existsSync(`${store.paths.echoPath}.bak`)).toBe(true);

    const prefId = r1.items.find((i) => i.section === '个人偏好')!.id;
    const r2 = mem.applyEchoOps([
      { op: 'supersede', targetId: prefId, section: '个人偏好', text: '偏好瓷白与苹果级微动效' },
    ]);
    expect(r2.superseded.length).toBe(1);
    expect(r2.items.length).toBe(2);
    expect(r2.items.find((i) => i.id === prefId)?.text).toBe('偏好瓷白与苹果级微动效');
    expect(r2.items.some((i) => i.text === '所有回复使用简体中文')).toBe(true);

    const removed = mem.removeEchoItem(prefId);
    expect(removed.removed).toBe(true);
    expect(removed.items.length).toBe(1);

    // Real agy.exe JSON envelope parser & Gemini distiller model filter + header check
    expect(resolveGeminiDistillModel('gemini-4-hydrogen-low')).toBe('gemini-2.5-flash');
    expect(resolveGeminiDistillModel('claude-opus-5-5-thinking')).toBe('gemini-2.5-flash');
    expect(resolveGeminiDistillModel('gemini-pro-orchestrator')).toBe('gemini-2.5-flash');
    expect(resolveGeminiDistillModel('gemini-2.5-pro')).toBe('gemini-2.5-pro');

    const origFetch = globalThis.fetch;
    let seenUrl = '', seenKeyHeader = '';
    try {
      store.writeConfig({ brain: 'gemini', model: 'gemini-4-hydrogen-low', geminiApiKey: 'AIzaHeaderOnlyKey' });
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(input);
        seenKeyHeader = new Headers(init?.headers).get('x-goog-api-key') || '';
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ tags: ['测试标签'], ops: [{ op: 'noop' }] }) }] } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;
      const m3 = mem.addMessage(sess.id, 'user', '这是一条需要蒸馏器生成标签的完整长句子');
      const m4 = mem.addMessage(sess.id, 'assistant', '好的，这里有一段足够长的回复内容用于验证蒸馏器不会把密钥拼在 URL 上。'.repeat(2));
      await mem.ingestAndDistill({ userMsgId: m3.id, assistantMsgId: m4.id, userText: '这是一条需要蒸馏器生成标签的完整长句子', assistantText: '好的，这里有一段足够长的回复内容用于验证蒸馏器不会把密钥拼在 URL 上。'.repeat(2) });
      expect(seenUrl).toContain('/models/gemini-2.5-flash:generateContent');
      expect(seenUrl).not.toContain('key=');
      expect(seenKeyHeader).toBe('AIzaHeaderOnlyKey');
    } finally {
      globalThis.fetch = origFetch;
      store.writeConfig({ brain: 'antigravity', model: '' });
    }

    const parsedAgy = parseDistillJson(JSON.stringify({
      status: 'SUCCESS',
      structured_output: { tags: ['简体中文', '偏好'], ops: [{ op: 'add', section: '核心规矩', text: '默认用中文' }] },
    }));
    expect(parsedAgy?.tags).toEqual(['简体中文', '偏好']);
    expect(parsedAgy?.ops.length).toBe(1);

    for (let i = 0; i < 12; i++) {
      mem.addMessage(sess.id, 'assistant', `关于瓷白设计系统规范第${i}条：` + '毛玻璃层次与苹果级克制动效规范说明。'.repeat(28));
    }
    const capped = mem.recall('瓷白设计系统毛玻璃苹果级克制动效');
    expect(capped.length).toBeGreaterThan(0);
    expect(capped.length).toBeLessThan(12);
    store.close();
  });
});

describe('core/snapshot 15ms whitelist time machine', () => {
  it('captures whitelisted source fast, excludes node_modules & ECHO.md, and rolls back without touching ECHO.md/data/', () => {
    const ws = makeTempWorkspace();
    const store = createStore(ws);
    const snaps = createSnapshotManager(store.paths);

    // Plant excluded files
    mkdirSync(join(ws, 'grow', 'ui', 'src', 'node_modules', 'fake'), { recursive: true });
    writeFileSync(join(ws, 'grow', 'ui', 'src', 'node_modules', 'fake', 'pkg.js'), 'ignored');
    writeFileSync(join(ws, 'grow', 'memory', 'ECHO.md'), '# ECHO\n## 核心规矩\n- 原始记忆 <!-- id:e_keep01 -->\n');

    const t0 = performance.now();
    const s1 = snaps.create({ title: '稳定基线', source: 'manual', pinned: true });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(150);
    expect(s1.pinned).toBe(true);
    expect(s1.fileCount).toBeGreaterThanOrEqual(4);

    // Corrupt UI, add unwanted file, AND add precious new memory + KV data
    writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'BROKEN SYNTAX {{{{');
    writeFileSync(join(ws, 'grow', 'ui', 'src', 'modules', 'BadModule.tsx'), 'export default () => null;');
    writeFileSync(join(ws, 'grow', 'memory', 'ECHO.md'), '# ECHO\n## 核心规矩\n- 原始记忆 <!-- id:e_keep01 -->\n- 珍贵的新增记忆 <!-- id:e_new02 -->\n');
    store.writeKV('important_note', { text: '永不丢失' });

    const rb = snaps.rollback(s1.id);
    expect(rb.removedCount).toBe(1);
    expect(readFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'utf8')).toContain('DABAIKE_OK');
    expect(existsSync(join(ws, 'grow', 'ui', 'src', 'modules', 'BadModule.tsx'))).toBe(false);
    // Precious memory & KV must remain 100% untouched!
    expect(readFileSync(join(ws, 'grow', 'memory', 'ECHO.md'), 'utf8')).toContain('珍贵的新增记忆');
    expect(store.readKV('important_note').value).toEqual({ text: '永不丢失' });

    expect(snaps.patch(s1.id, { title: '已重命名', pinned: false })?.title).toBe('已重命名');
    expect(snaps.remove(s1.id)).toBe(true);
    snaps.close();
    store.close();
  });
});

describe('core/builder shadow compile & loop self-heal', () => {
  it('preserves build-live on compile error and self-heals broken UI automatically', async () => {
    const ws = makeTempWorkspace();
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);
    const events: Array<Record<string, unknown>> = [];

    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: (p) => events.push({ type: 'build:status', ...p }),
      onSwap: (p) => events.push({ type: 'ui:swap', ...p }),
      onExternalStable: () => {},
    });

    const firstBuild = await builder.build('boot');
    expect(firstBuild.ok).toBe(true);
    expect(existsSync(join(store.paths.buildLiveDir, 'assets', 'main.js'))).toBe(true);
    expect(existsSync(join(store.paths.buildLiveDir, 'assets', 'styles.css'))).toBe(true);
    const liveBefore = readFileSync(join(store.paths.buildLiveDir, 'assets', 'main.js'), 'utf8');

    // Break main.tsx -> shadow build MUST fail AND leave build-live intact
    writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'export const bad: number = "not_a_number";\n');
    const brokenBuild = await builder.build('turn');
    expect(brokenBuild.ok).toBe(false);
    expect(brokenBuild.error).toContain('TypeScript');
    expect(readFileSync(join(store.paths.buildLiveDir, 'assets', 'main.js'), 'utf8')).toBe(liveBefore);

    // Restore valid baseline then test Loop automatic self-heal + Point-to-Grow context injection
    writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'export const appTitle: string = "V1";\n');
    writeFileSync(join(ws, 'grow', 'ui', 'src', 'modules', 'Timer.tsx'), 'export const Timer = () => "TimerSource";\n');
    store.writeKV('__layout_timer', { x: 10, y: 20 });

    let callCount = 0;
    let capturedSysCtx = '';
    const fakeBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'Fake',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [{ id: 'fake-1', label: 'Fake 1', brain: 'antigravity' }],
      async *prompt(input: BrainPromptInput) {
        callCount += 1;
        if (callCount === 1) {
          capturedSysCtx = input.systemContext;
          writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'export const brokenNum: number = "oops";\n');
          yield { type: 'delta', text: '正在修改画布…' };
          yield { type: 'done', fullText: '正在修改画布…' };
        } else {
          expect(input.userText).toContain('TypeScript');
          writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'export const healedNum: number = 42;\nconsole.log(healedNum);\n');
          yield { type: 'delta', text: '已自动修复类型错误。' };
          yield { type: 'done', fullText: '已自动修复类型错误。' };
        }
      },
    };

    const loop = createLoop({
      store, memory, snapshots, builder, tools,
      broadcast: (e) => events.push(e),
      adapterOverride: { antigravity: fakeBrain },
    });

    await loop.startChat({
      text: '把计时器改一下',
      pointTarget: { moduleId: 'timer', title: '番茄钟', filePath: 'ui/src/modules/Timer.tsx' },
    });
    // Wait for turn completion
    for (let i = 0; i < 80 && loop.isEditing(); i++) await Bun.sleep(100);

    expect(callCount).toBe(2);
    expect(capturedSysCtx).toContain('TimerSource');
    expect(capturedSysCtx).toContain('__layout_timer');
    expect(events.some((e) => e.type === 'build:status' && e.status === 'healing')).toBe(true);
    expect(events.some((e) => e.type === 'chat:done')).toBe(true);
    expect(readFileSync(join(store.paths.buildLiveDir, 'assets', 'main.js'), 'utf8')).toContain('42');

    await loop.dispose();
    snapshots.close();
    store.close();
  }, 30_000);

  it('skips chat:done/distill/empty-assistant on stream error or empty cancel, and persists native steer()', async () => {
    const ws = makeTempWorkspace();
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);
    const events: Array<Record<string, unknown>> = [];
    let buildCalls = 0;
    const stubBuilder = {
      build: async () => { buildCalls += 1; return { ok: true, buildVersion: buildCalls }; },
      startWatcher: () => {},
      stopWatcher: () => {},
      recordHeartbeat: () => {},
      getState: () => ({ buildStatus: 'idle' as const, lastBuildError: null, buildVersion: 0 }),
    };

    // Case 1: partial delta + error -> NO chat:done, NO builder.build
    const errBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'ErrBrain',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt() {
        writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'export const touched = true;\n');
        yield { type: 'delta', text: 'partial reply ' };
        yield { type: 'error', message: 'upstream failed' };
      },
    };
    const loop1 = createLoop({ store, memory, snapshots, builder: stubBuilder, tools, broadcast: (e) => events.push(e), adapterOverride: { antigravity: errBrain } });
    const c1 = await loop1.startChat({ text: '触发错误流测试' });
    for (let i = 0; i < 40 && loop1.isEditing(); i++) await Bun.sleep(25);
    expect(events.some((e) => e.type === 'chat:error')).toBe(true);
    expect(events.some((e) => e.type === 'chat:done')).toBe(false);
    expect(buildCalls).toBe(0);

    // Case 2: error BEFORE first token -> NO empty assistant row persisted
    events.length = 0;
    const emptyErrBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'EmptyErr',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt() {
        yield { type: 'error', message: 'immediate fail' };
      },
    };
    const loop2 = createLoop({ store, memory, snapshots, builder: stubBuilder, tools, broadcast: (e) => events.push(e), adapterOverride: { antigravity: emptyErrBrain } });
    const c2 = await loop2.startChat({ text: '首字前失败测试' });
    for (let i = 0; i < 40 && loop2.isEditing(); i++) await Bun.sleep(25);
    const msgs2 = store.listMessages(c2.sessionId);
    expect(msgs2.length).toBe(1);
    expect(msgs2[0]?.role).toBe('user');
    expect(events.some((e) => e.type === 'chat:done')).toBe(false);

    // Case 3: native steer() persists user steer message into memory.db
    let releaseTurn!: () => void;
    const gate = new Promise<void>((res) => { releaseTurn = res; });
    const steerBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'SteerBrain',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt() {
        yield { type: 'delta', text: 'working...' };
        await gate;
        yield { type: 'done', fullText: 'working... done' };
      },
      steer: async () => true,
    };
    const loop3 = createLoop({ store, memory, snapshots, builder: stubBuilder, tools, broadcast: (e) => events.push(e), adapterOverride: { antigravity: steerBrain } });
    const c3 = await loop3.startChat({ text: '初始任务指令' });
    await Bun.sleep(40);
    const steerRes = await loop3.steer({ sessionId: c3.sessionId, text: 'STEER_USER_MSG' });
    expect(steerRes.steered).toBe(true);
    releaseTurn();
    for (let i = 0; i < 40 && loop3.isEditing(); i++) await Bun.sleep(25);
    const msgs3 = store.listMessages(c3.sessionId);
    expect(msgs3.some((m) => m.role === 'user' && m.content === 'STEER_USER_MSG')).toBe(true);

    await loop1.dispose();
    await loop2.dispose();
    await loop3.dispose();
    snapshots.close();
    store.close();
  });
});

describe('core/index HTTP auth, routes, and WS broadcast', () => {
  it('enforces 127.0.0.1 token auth on /api/* and /ws and serves injected HTML/assets', async () => {
    const ws = makeTempWorkspace();
    const app = startCoreServer({ port: 0, token: 'secret-tok-123', workspaceDir: ws, skipWarmup: true });
    await app.bootReady;
    const base = `http://127.0.0.1:${app.port}`;
    const authHeaders = { 'X-Dabaike-Token': 'secret-tok-123' };

    try {
      // /api/health is public
      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, status: 'ready' });

      // Protected endpoints & /ws reject missing/wrong token with 401
      expect((await fetch(`${base}/api/watchdog`)).status).toBe(401);
      expect((await fetch(`${base}/api/snapshots`, { headers: { 'X-Dabaike-Token': 'wrong' } })).status).toBe(401);
      expect((await fetch(`${base}/api/kv/foo`)).status).toBe(401);
      expect((await fetch(`${base}/ws`)).status).toBe(401);

      // Authenticated routes succeed; lastHeartbeatMs starts at 0 until first POST /api/heartbeat
      const wd0 = await (await fetch(`${base}/api/watchdog`, { headers: authHeaders })).json() as Record<string, unknown>;
      expect(wd0.ok).toBe(true);
      expect(wd0.buildStatus).toBe('ok');
      expect(wd0.lastHeartbeatMs).toBe(0);
      await fetch(`${base}/api/heartbeat`, { method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ errorCount: 0 }) });
      const wd = await (await fetch(`${base}/api/watchdog`, { headers: authHeaders })).json() as Record<string, unknown>;
      expect(Number(wd.lastHeartbeatMs)).toBeGreaterThan(1_000_000_000_000);

      // Unauthenticated GET / & foreign Host must never leak token; authenticated GET / sets HttpOnly cookie & injects token
      const unauthRoot = await fetch(`${base}/`);
      expect(unauthRoot.status).toBe(401);
      expect(await unauthRoot.text()).not.toContain('secret-tok-123');
      const badHost = await fetch(`${base}/?token=secret-tok-123`, { headers: { Host: 'rebind.invalid' } });
      expect(badHost.status).toBe(403);
      const authRoot = await fetch(`${base}/?token=secret-tok-123`);
      expect(authRoot.status).toBe(200);
      const html = await authRoot.text();
      expect(html).toContain('<meta name="dabaike-token" content="secret-tok-123" />');
      const setCookie = authRoot.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('dabaike_auth=');
      const cookieReload = await fetch(`${base}/`, { headers: { Cookie: setCookie.split(';')[0]! } });
      expect(cookieReload.status).toBe(200);
      expect(await cookieReload.text()).toContain('<meta name="dabaike-token" content="secret-tok-123" />');
      expect((await fetch(`${base}/assets/main.js`)).status).toBe(200);
      expect((await fetch(`${base}/assets/styles.css`)).status).toBe(200);
      expect((await fetch(`${base}/assets/../config.json`)).status).toBe(404);

      // KV over HTTP
      await fetch(`${base}/api/kv/demo`, { method: 'PUT', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ value: { a: 1 } }) });
      const kvGet = await (await fetch(`${base}/api/kv/demo?token=secret-tok-123`)).json() as Record<string, unknown>;
      expect(kvGet.value).toEqual({ a: 1 });

      // WS broadcast check
      const received: Array<Record<string, unknown>> = [];
      const sock = new WebSocket(`ws://127.0.0.1:${app.port}/ws?token=secret-tok-123`);
      await new Promise<void>((res, rej) => { sock.onopen = () => res(); sock.onerror = () => rej(new Error('ws err')); });
      sock.onmessage = (ev) => received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);

      const snapRes = await fetch(`${base}/api/snapshots`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'WS广播测试', source: 'manual' }),
      });
      expect(snapRes.status).toBe(200);
      await Bun.sleep(100);
      expect(received.some((e) => e.type === 'snapshot:created')).toBe(true);
      sock.close();
    } finally {
      await app.stop();
    }
  }, 30_000);
});

describe('core subprocess background hiding on Windows', () => {
  it('passes windowsHide: true for builder, tools, and memory distiller spawns and bypasses .bin shims', async () => {
    const ws = makeTempWorkspace();
    const store = createStore(ws);
    const tools = createTools(store.paths);
    const mem = createMemoryManager(store);
    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: () => {},
      onSwap: () => {},
      onExternalStable: () => {},
    });

    const origSpawn = Bun.spawn;
    const recorded: Array<{ cmd: string[]; windowsHide: unknown }> = [];

    try {
      // 1 & 2: Spy on real Bun.spawn for tools.run_command and builder.build
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((cmd: unknown, opts?: Record<string, unknown>) => {
        const argv = Array.isArray(cmd) ? cmd.map(String) : [];
        recorded.push({ cmd: argv, windowsHide: opts?.windowsHide });
        return origSpawn(cmd as Parameters<typeof Bun.spawn>[0], opts as Parameters<typeof Bun.spawn>[1]);
      }) as typeof Bun.spawn;

      const cmdRes = await tools.execute('run_command', { command: 'Write-Output "HIDDEN_OK"' });
      expect(cmdRes.ok && cmdRes.output.includes('HIDDEN_OK')).toBe(true);

      const buildRes = await builder.build('boot');
      expect(buildRes.ok).toBe(true);

      expect(recorded.length).toBeGreaterThanOrEqual(3);
      for (const entry of recorded) {
        expect(entry.windowsHide).toBe(true);
      }
      const builderCalls = recorded.filter((r) => r.cmd.some((a) => a.includes('tsc') || a.includes('tailwindcss')));
      expect(builderCalls.length).toBe(2);
      for (const bc of builderCalls) {
        expect(bc.cmd[0]).toBe(process.execPath);
        expect(bc.cmd[1]).not.toContain('.bin');
      }

      // 3: Spy on Bun.spawn for Antigravity memory distiller without invoking real agy CLI
      recorded.length = 0;
      store.writeConfig({ brain: 'antigravity', agyPath: process.execPath });
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((cmd: unknown, opts?: Record<string, unknown>) => {
        const argv = Array.isArray(cmd) ? cmd.map(String) : [];
        recorded.push({ cmd: argv, windowsHide: opts?.windowsHide });
        const payload = JSON.stringify({ status: 'SUCCESS', structured_output: { tags: ['隐藏窗口'], ops: [{ op: 'noop' }] } });
        return {
          stdout: new Response(payload).body,
          stderr: new Response('').body,
          exited: Promise.resolve(0),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as typeof Bun.spawn;

      const sess = store.createSession('隐藏窗口测试');
      const u = mem.addMessage(sess.id, 'user', '这是一条用于验证后台记忆蒸馏隐藏窗口的完整长消息内容');
      const a = mem.addMessage(sess.id, 'assistant', '好的，这里有一段足够长的回复内容用于触发记忆蒸馏流程并检查隐藏窗口选项。'.repeat(2));
      await mem.ingestAndDistill({
        userMsgId: u.id,
        assistantMsgId: a.id,
        userText: '这是一条用于验证后台记忆蒸馏隐藏窗口的完整长消息内容',
        assistantText: '好的，这里有一段足够长的回复内容用于触发记忆蒸馏流程并检查隐藏窗口选项。'.repeat(2),
      });

      expect(recorded.length).toBe(1);
      expect(recorded[0]!.cmd[0]).toBe(process.execPath);
      expect(recorded[0]!.windowsHide).toBe(true);
      expect(mem.searchHistory('隐藏窗口').some((h) => h.id === u.id)).toBe(true);
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = origSpawn;
      store.close();
    }
  }, 30_000);
});
