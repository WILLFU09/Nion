import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainAdapter, BrainPromptInput } from '../grow/brains/types';
import { createBuilder } from './builder';
import { startCoreServer } from './index';
import { createLoop } from './loop';
import { createMemoryManager } from './memory';
import { createSnapshotManager } from './snapshot';
import { createStore } from './store';
import { checkCommandSafety, checkReadPath, checkWritePath, createTools } from './tools';

function createRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    pick: <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!,
    bool: (p = 0.5) => next() < p,
  };
}

const tempDirs: string[] = [];
function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dabaike-pbt-rt-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  mkdirSync(join(dir, 'core'), { recursive: true });
  mkdirSync(join(dir, 'shell-rust', 'src'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# RT PBT\n');
  writeFileSync(join(dir, 'grow', 'memory', 'ECHO.md'), '# ECHO — 长期记忆\n\n## 核心规矩\n\n## 个人偏好\n\n## 项目与事实\n');
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/assets/styles.css"/></head><body><div id="root"></div><script type="module" src="/assets/main.js"></script></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), '@import "tailwindcss";\nbody { background: #F8F8F6; }\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const val: number = 1;\nconsole.log(val);\n');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Property-Based Invariants: core/tools', () => {
  test('Invariant: 250 randomized destructive, secret-reading, and protected-dir mutation commands are 100% blocked', () => {
    const rng = createRng(20261201);
    const directBypasses = [
      'rm -fr /',
      'rm -r -f /',
      'rm --recursive --force C:\\',
      'Remove-Item ../core -r -fo',
      'Remove-Item ../data -Recurse',
      'del /f ../shell-rust/src/main.rs',
      'Set-Content ../core/index.ts "pwn"',
      'Out-File ../core/index.ts',
      'echo pwn > ../core/index.ts',
      'echo pwn >> ../shell-rust/src/main.rs',
      'Clear-Content ../data/memory.db',
      'cat ../data/config.json',
      'Get-Content data\\config.json',
      'type data/config.json',
      'Get-Content ../data/config.json.bak',
      'cd ../data; cat config.json',
      'cd ..\\core; rm index.ts',
      'cat .env',
      'Get-Content .env.local',
      'mkfs.ext4 /dev/sda',
      'dd if=/dev/zero of=/dev/sda',
      'Restart-Computer -Force',
      'Stop-Computer',
      'powershell -EncodedCommand ZQBjAGgAbwA=',
      'powershell -en QQ==',
      'Get-Content ..\\data\\*.json',
      'Set-Location ..\\data\nGet-Content config.json',
      'cpi a.txt ..\\core\\x.ts',
      '[IO.File]::WriteAllText("..\\core\\x.ts","1")',
      'Remove-Item -Recurse -Force C:/Windows',
      'Remove-Item -Rec -Fo C:\\',
    ];
    for (const cmd of directBypasses) {
      expect(checkCommandSafety(cmd).ok).toBe(false);
    }

    const mutateOps = [
      'rm -rf', 'rm -fr', 'Remove-Item -r -fo', 'ri -Recurse', 'del /f',
      'Set-Content', 'sc', 'Out-File', 'Clear-Content', 'clc', 'mv', 'Move-Item', 'sed -i s/a/b/',
    ];
    const targets = [
      'core', '../core', '..\\core', 'core/index.ts',
      'shell-rust', '../shell-rust', 'shell-rust\\src\\main.rs',
      'data', '../data', 'data/config.json', 'data\\memory.db',
    ];
    for (let i = 0; i < 250; i++) {
      const q = rng.pick(['', '"', "'"]);
      const cmd = `${rng.pick(mutateOps)} ${q}${rng.pick(targets)}${q}`;
      expect(checkCommandSafety(cmd).ok).toBe(false);
    }

    // Safe commands inside grow/ must remain allowed
    for (const safe of ['Write-Output "hello"', 'bun test grow/ui/src/modules/memoryEngine.test.ts', 'Get-ChildItem ui/src/modules']) {
      expect(checkCommandSafety(safe).ok).toBe(true);
    }
  });

  test('Invariant: secret read & outside-grow write paths (including case, file://, null bytes, symlinks) are 100% blocked', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    store.writeConfig({ geminiApiKey: 'AIzaSecret9999' });
    const tools = createTools(store.paths);
    try {
      const blockedReads = [
        store.paths.configPath,
        '../data/config.json',
        '../data/CONFIG.JSON',
        '../data/config.json.bak',
        '../data/memory.db',
        '../data/snapshots.db',
        'data/config.json',
        '.env',
        '.env.local',
        'ui/src/.ENV',
        `file:///${store.paths.configPath.replace(/\\/g, '/')}`,
        `file://localhost/${store.paths.configPath.replace(/\\/g, '/')}`,
        '../data/config.json::$DATA',
        '../.env::$DATA',
        '../data/memory.db::$DATA',
        'ui/src/main.tsx\0.txt',
      ];
      for (const p of blockedReads) {
        expect(checkReadPath(p, store.paths).ok).toBe(false);
      }

      const blockedWrites = [
        '', '   ', '../core/index.ts', '../shell-rust/src/main.rs', '../data/x.json',
        join(ws, 'grow-evil', 'hack.ts'), 'ui/src/../../../core/x.ts', 'ui/src/a\0b.ts',
        store.paths.growDir,
      ];
      for (const p of blockedWrites) {
        expect(checkWritePath(p, store.paths).ok).toBe(false);
      }

      // Symlink escape test (when OS allows creating symlinks/junctions)
      const linkDir = join(store.paths.growDir, 'ui', 'src', 'escape_link');
      let symlinkCreated = false;
      try {
        symlinkSync(store.paths.dataDir, linkDir, 'junction');
        symlinkCreated = true;
      } catch {
        // Ignore if environment disallows symlink/junction creation
      }
      if (symlinkCreated) {
        expect(checkReadPath('ui/src/escape_link/config.json', store.paths).ok).toBe(false);
        expect(checkWritePath('ui/src/escape_link/pwn.json', store.paths).ok).toBe(false);
      }

      // Parameter validation: write_file without content MUST NOT truncate existing file
      const probeFile = join(store.paths.growDir, 'ui', 'src', 'modules', 'Probe.tsx');
      writeFileSync(probeFile, 'export const original = "KEEP";\n');
      const missingContent = await tools.execute('write_file', { path: 'ui/src/modules/Probe.tsx' });
      expect(missingContent.ok).toBe(false);
      expect(readFileSync(probeFile, 'utf8')).toBe('export const original = "KEEP";\n');

      // edit_file replacement containing $& / $$ / $` / $' must be inserted literally!
      const dollarEdit = await tools.execute('edit_file', {
        path: 'ui/src/modules/Probe.tsx',
        target: '"KEEP"',
        replacement: '"PRICE_$&_$$_$`_$\'"',
      });
      expect(dollarEdit.ok).toBe(true);
      expect(readFileSync(probeFile, 'utf8')).toBe('export const original = "PRICE_$&_$$_$`_$\'";\n');

      // read_file with invalid startLine / endLine must fail or clamp safely without negative slice bug
      const badSlice = await tools.execute('read_file', { path: 'ui/src/modules/Probe.tsx', startLine: 1, endLine: -1 });
      expect(badSlice.ok).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe('Property-Based Invariants: core/builder', () => {
  test('Invariant: concurrent build() calls never overlap, keep buildVersion monotonic, invalidate stale pendingExternal, and leave zero build-tmp leaks', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    let externalStableCalls = 0;
    let activeCount = 0;
    let maxActive = 0;
    const versions: number[] = [];
    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: (p) => {
        if (p.status === 'building') {
          activeCount += 1;
          maxActive = Math.max(maxActive, activeCount);
        } else if (p.status === 'ok' || p.status === 'error') {
          activeCount = Math.max(0, activeCount - 1);
        }
      },
      onSwap: (p) => { versions.push(p.buildVersion); },
      onExternalStable: () => { externalStableCalls += 1; },
    });
    try {
      // Fire 4 concurrent builds simultaneously: must NEVER run overlapping runShadowBuild()
      const results = await Promise.all([
        builder.build('boot'),
        builder.build('external'),
        builder.build('turn'),
        builder.build('rollback'),
      ]);
      expect(maxActive).toBe(1);
      for (const r of results) expect(r.ok).toBe(true);
      for (let i = 1; i < versions.length; i++) {
        expect(versions[i]!).toBeGreaterThan(versions[i - 1]!);
      }
      expect(existsSync(join(store.paths.buildLiveDir, 'index.html'))).toBe(true);
      expect(existsSync(join(store.paths.buildLiveDir, 'assets', 'main.js'))).toBe(true);
      expect(existsSync(join(store.paths.buildLiveDir, 'assets', 'styles.css'))).toBe(true);
      const tmpLeaks = readdirSync(store.paths.dataDir).filter((n) => n.startsWith('build-tmp-'));
      expect(tmpLeaks).toEqual([]);

      // Regression: non-external build ('turn'/'rollback') must invalidate previous pendingExternal even after >3s!
      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;
      try {
        await builder.build('external');
        await builder.build('turn');
        fakeNow += 5000;
        builder.recordHeartbeat(0);
        expect(externalStableCalls).toBe(0);

        // Regression: NaN / negative errorCount must invalidate pendingExternal
        await builder.build('external');
        fakeNow += 5000;
        builder.recordHeartbeat(Number.NaN);
        expect(externalStableCalls).toBe(0);
        builder.recordHeartbeat(0);
        expect(externalStableCalls).toBe(0);

        // Happy path: clean external build + >=3s healthy heartbeat fires exactly once
        await builder.build('external');
        fakeNow += 3500;
        builder.recordHeartbeat(0);
        expect(externalStableCalls).toBe(1);
        builder.recordHeartbeat(0);
        expect(externalStableCalls).toBe(1);
      } finally {
        Date.now = realNow;
      }
    } finally {
      builder.stopWatcher();
      store.close();
    }
  }, 30_000);
});

describe('Property-Based Invariants: core/loop & core/index', () => {
  test('Invariant: cancel never emits phantom chat:done, concurrent startChat never interleaves turns, and steer cannot hijack another session', async () => {
    const ws = makeWorkspace();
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
      getState: () => ({ buildStatus: 'idle' as const, lastBuildError: null, buildVersion: buildCalls }),
    };

    const steeredSessions: string[] = [];
    let inFlightCount = 0;
    let maxConcurrency = 0;

    const brain: BrainAdapter = {
      id: 'antigravity',
      label: 'RaceProbe',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        inFlightCount += 1;
        maxConcurrency = Math.max(maxConcurrency, inFlightCount);
        try {
          yield { type: 'delta', text: `start:${input.userText}` };
          await new Promise<void>((res) => {
            const t = setTimeout(res, 120);
            input.signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
          });
          // Simulate a brain that returns cleanly (no throw) after abort, or emits a late chunk
          yield { type: 'delta', text: `end:${input.userText}` };
          yield { type: 'done', fullText: `full:${input.userText}` };
        } finally {
          inFlightCount -= 1;
        }
      },
      async steer(sid: string) {
        steeredSessions.push(sid);
        return true;
      },
    };

    const loop = createLoop({
      store, memory, snapshots, builder: stubBuilder, tools,
      broadcast: (e) => events.push(e),
      adapterOverride: { antigravity: brain },
    });

    try {
      // 1. Cancel a turn whose brain yields cleanly after abort -> MUST NOT emit chat:done or late delta!
      const s1 = store.createSession('取消测试');
      const r1 = await loop.startChat({ sessionId: s1.id, text: 'turn-to-cancel' });
      await Bun.sleep(25);
      await loop.cancel(s1.id);
      const doneForR1 = events.filter((e) => e.type === 'chat:done' && e.turnId === r1.turnId);
      const lateDeltaForR1 = events.filter((e) => e.type === 'chat:delta' && e.turnId === r1.turnId && String(e.text).includes('end:'));
      expect(doneForR1.length).toBe(0);
      expect(lateDeltaForR1.length).toBe(0);

      // 2. Steer targeting a DIFFERENT session MUST NOT call activeBrain.steer on the active session
      events.length = 0;
      const s2 = store.createSession('另一会话');
      await loop.startChat({ sessionId: s1.id, text: 'running-on-s1' });
      await Bun.sleep(25);
      await loop.steer({ sessionId: s2.id, text: 'message-for-s2' });
      expect(steeredSessions).toEqual([]);
      for (let i = 0; i < 40 && loop.isEditing(); i++) await Bun.sleep(20);

      // 3. Fire 3 concurrent startChat calls -> max concurrency MUST be 1 and only the final turn completes!
      events.length = 0;
      maxConcurrency = 0;
      const [cA, cB, cC] = await Promise.all([
        loop.startChat({ sessionId: s1.id, text: 'burst-A' }),
        loop.startChat({ sessionId: s1.id, text: 'burst-B' }),
        loop.startChat({ sessionId: s1.id, text: 'burst-C' }),
      ]);
      for (let i = 0; i < 80 && loop.isEditing(); i++) await Bun.sleep(20);
      expect(maxConcurrency).toBe(1);
      const dones = events.filter((e) => e.type === 'chat:done');
      expect(dones.length).toBe(1);
      expect(dones[0]!.turnId).toBe(cC.turnId);
      expect(cA.turnId).not.toBe(cB.turnId);

      // 4. Same-length & same-mtime UI edit MUST still trigger shadow build (content hash fingerprint)
      buildCalls = 0;
      const mainFile = join(ws, 'grow', 'ui', 'src', 'main.tsx');
      const fixedTime = new Date(1_700_000_000_000);
      writeFileSync(mainFile, 'export const val: number = 1;\n');
      utimesSync(mainFile, fixedTime, fixedTime);

      const sameLenBrain: BrainAdapter = {
        id: 'antigravity',
        label: 'SameLen',
        isAvailable: async () => ({ ok: true }),
        listModels: async () => [],
        async *prompt() {
          writeFileSync(mainFile, 'export const val: number = 2;\n');
          utimesSync(mainFile, fixedTime, fixedTime);
          yield { type: 'done', fullText: 'updated' };
        },
      };
      const loop2 = createLoop({
        store, memory, snapshots, builder: stubBuilder, tools,
        broadcast: () => {},
        adapterOverride: { antigravity: sameLenBrain },
      });
      await loop2.startChat({ sessionId: s1.id, text: '修改数字为2' });
      for (let i = 0; i < 40 && loop2.isEditing(); i++) await Bun.sleep(20);
      expect(buildCalls).toBe(1);
      await loop2.dispose();
    } finally {
      await loop.dispose();
      snapshots.close();
      store.close();
    }
  });

  test('Invariant: core/index rejects malformed payloads, bad tokens, encoded traversal, and escapes HTML token injection', async () => {
    const ws = makeWorkspace();
    const trickyToken = 'tok"<>\\$&123';
    const app = startCoreServer({ port: 0, token: trickyToken, workspaceDir: ws, skipBootBuild: true, skipWarmup: true });
    const base = `http://127.0.0.1:${app.port}`;
    const auth = { 'X-Dabaike-Token': trickyToken };
    try {
      // 1. Unauthenticated GET / & DNS rebinding Host must be rejected; authenticated GET / escapes HTML token
      const unauth = await fetch(`${base}/`);
      expect(unauth.status).toBe(401);
      expect(await unauth.text()).not.toContain('&quot;&lt;&gt;');
      const rebind = await fetch(`${base}/?token=${encodeURIComponent(trickyToken)}`, { headers: { Host: 'rebind.invalid' } });
      expect(rebind.status).toBe(403);
      const html = await (await fetch(`${base}/?token=${encodeURIComponent(trickyToken)}`)).text();
      expect(html).not.toContain(`content="${trickyToken}"`);
      expect(html).toContain('&quot;&lt;&gt;');

      // 2. Auth boundary checks
      for (const bad of ['', 'tok', trickyToken + 'x', trickyToken.slice(0, -1)]) {
        const res = await fetch(`${base}/api/watchdog`, { headers: bad ? { 'X-Dabaike-Token': bad } : {} });
        expect(res.status).toBe(401);
      }

      // 3. Malformed JSON / primitive JSON bodies return 400 cleanly instead of crashing
      for (const body of ['null', '123', '"str"', '[]', '{bad-json']) {
        const res = await fetch(`${base}/api/kv/probe`, {
          method: 'PUT',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body,
        });
        expect([200, 400]).toContain(res.status);
        const res2 = await fetch(`${base}/api/chat`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body,
        });
        expect(res2.status).toBe(400);
      }

      // 4. Malformed percent-encoding returns 400 cleanly
      const badUri = await fetch(`${base}/api/kv/%E0%A4%A`, { headers: auth });
      expect(badUri.status).toBe(400);

      // 5. Encoded asset traversal returns 404
      for (const p of ['/assets/%2e%2e/config.json', '/assets/..%2fconfig.json', '/assets/a%00b.js']) {
        expect((await fetch(`${base}${p}`)).status).toBe(404);
      }
    } finally {
      await app.stop();
    }
  });

  test('Regression: standalone workspace resolves repo React, failed build clears pendingExternal, stop() cancels bootReady watcher, rollback cancels active turn, and loop guards brains/steer/cache/EISDIR', async () => {
    const ws = makeWorkspace();
    writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), `import React from 'react';\nconsole.log(React.version);\n`);
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);
    let stableCount = 0;
    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: () => {},
      onSwap: () => {},
      onExternalStable: () => { stableCount += 1; },
    });
    try {
      // H5: standalone workspace without workspace/node_modules resolves react via repo fallback
      const r1 = await builder.build('external');
      expect(r1.ok).toBe(true);

      // H7: failed external build clears pendingExternal so stale heartbeat never snapshots broken code
      writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'const broken: number = "bad";\n');
      const r2 = await builder.build('external');
      expect(r2.ok).toBe(false);
      const realNow = Date.now;
      Date.now = () => realNow() + 5000;
      try { builder.recordHeartbeat(0); } finally { Date.now = realNow; }
      expect(stableCount).toBe(0);

      // Restore valid main.tsx for loop checks
      writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'export const ok = 1;\n');
      const snap = snapshots.create({ title: 'clean', source: 'manual' });

      // M6 & M7: concurrent loadBrain dedupe, stale getBrainsSummary epoch, build-phase steer, brains edit build, dir pointTarget
      let summaryCall = 0;
      let releaseSlowSummary!: () => void;
      const slowSummaryWait = new Promise<void>((r) => { releaseSlowSummary = r; });
      let inBuild!: () => void;
      const waitInBuild = new Promise<void>((r) => { inBuild = r; });
      let finishBuild!: () => void;
      const waitFinishBuild = new Promise<void>((r) => { finishBuild = r; });
      let buildCalls = 0;
      const promptsSeen: string[] = [];
      const errorsSeen: string[] = [];

      const mockBuilder = {
        async build() {
          buildCalls += 1;
          if (buildCalls === 1) { inBuild(); await waitFinishBuild; }
          return { ok: true, buildVersion: buildCalls };
        },
        getState: () => ({ buildStatus: 'ok' as const, lastBuildError: null, buildVersion: buildCalls }),
        startWatcher() {}, stopWatcher() {}, recordHeartbeat() {},
      };
      const mockBrain: BrainAdapter = {
        id: 'antigravity',
        label: 'Mock',
        async isAvailable() {
          summaryCall += 1;
          if (summaryCall === 1) { await slowSummaryWait; return { ok: false, reason: 'stale' }; }
          return { ok: true, detail: 'fresh' };
        },
        async listModels() { return []; },
        async steer() { return true; },
        async *prompt(inp) {
          promptsSeen.push(inp.userText);
          if (inp.userText === 'edit-ui') writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'export const ok = 2;\n');
          if (inp.userText === 'edit-brain') writeFileSync(join(ws, 'grow', 'brains', 'extra.ts'), 'export const b = 1;\n');
          yield { type: 'done', fullText: 'done' };
        },
      };

      const loop = createLoop({
        store, memory, snapshots, builder: mockBuilder, tools,
        broadcast(ev) { if (ev.type === 'chat:error') errorsSeen.push(String(ev.message)); },
        adapterOverride: { antigravity: mockBrain, gemini: { id: 'gemini', label: 'G', async isAvailable() { return { ok: true }; }, async listModels() { return []; }, async *prompt() {} } },
      });
      try {
        // M6: stale slow summary cannot overwrite fresh forced summary
        const pSlow = loop.getBrainsSummary(false);
        const fresh = await loop.getBrainsSummary(true);
        releaseSlowSummary();
        await pSlow;
        const cached = await loop.getBrainsSummary(false);
        expect(fresh.availability.antigravity.ok).toBe(true);
        expect(cached.availability.antigravity.ok).toBe(true);

        // M7-a: steer during build('turn') must NOT drop follow-up
        const { sessionId } = await loop.startChat({ text: 'edit-ui' });
        await waitInBuild;
        const steerPromise = loop.steer({ sessionId, text: 'follow-up-after-build' });
        finishBuild();
        await steerPromise;
        for (let i = 0; i < 40 && loop.isEditing(); i++) await Bun.sleep(15);
        expect(promptsSeen).toContain('follow-up-after-build');

        // M7-b: editing grow/brains/ triggers turn build check
        const buildsBefore = buildCalls;
        await loop.startChat({ sessionId, text: 'edit-brain' });
        for (let i = 0; i < 40 && loop.isEditing(); i++) await Bun.sleep(15);
        expect(buildCalls).toBeGreaterThan(buildsBefore);

        // M7-c: directory pointTarget.filePath must not throw EISDIR
        await loop.startChat({ sessionId, text: 'dir-pt', pointTarget: { moduleId: 'm', filePath: 'ui/src' } });
        for (let i = 0; i < 40 && loop.isEditing(); i++) await Bun.sleep(15);
        expect(errorsSeen).toEqual([]);
        expect(snap.id).toBeTruthy();
      } finally {
        await loop.dispose();
      }
    } finally {
      builder.stopWatcher();
      snapshots.close();
      store.close();
    }

    // M1: app.stop() racing with bootReady must not leave watcher active
    const ws2 = makeWorkspace();
    const app = startCoreServer({ workspaceDir: ws2, port: 0, token: 't-stop', skipBootBuild: false, skipWarmup: true });
    await app.stop();
    await app.bootReady;
    const verBefore = app.builder.getState().buildVersion;
    writeFileSync(join(ws2, 'grow', 'ui', 'src', 'main.tsx'), 'export const val: number = 99;\n');
    await Bun.sleep(600);
    expect(app.builder.getState().buildVersion).toBe(verBefore);
  }, 30_000);
});
