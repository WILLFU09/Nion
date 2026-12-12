import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAntigravityBrain, detectAgyPath, evaluatePermission, normalizeTargetPath } from './antigravity.ts';
import {
  createGeminiBrain,
  rollbackIncompleteTurn,
  trimGeminiHistory,
} from './gemini.ts';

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
    pick: <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)],
    bool: (p = 0.5) => next() < p,
  };
}

interface TestGeminiContent {
  role: 'user' | 'model';
  parts: Array<{
    text?: string;
    functionCall?: { name: string; args?: Record<string, unknown> };
    functionResponse?: { name: string; response: Record<string, unknown> };
  }>;
}

/** 验证任意 Gemini 对话历史是否满足 5 条严格协议不变量 */
function assertGeminiHistoryInvariants(
  history: TestGeminiContent[],
  maxEntries: number
): void {
  expect(history.length).toBeLessThanOrEqual(Math.max(0, Math.floor(maxEntries)));
  if (history.length === 0) return;

  // 不变量 1：首条必须是普通 user 消息，绝不能是 model 或 functionResponse
  expect(history[0].role).toBe('user');
  expect(history[0].parts.some((p) => Boolean(p.functionResponse))).toBe(false);

  for (let i = 0; i < history.length; i += 1) {
    const cur = history[i];
    // 不变量 2：绝不存在空 parts
    expect(cur.parts.length).toBeGreaterThan(0);

    const hasCall = cur.parts.some((p) => Boolean(p.functionCall));
    const hasResp = cur.parts.some((p) => Boolean(p.functionResponse));

    // 不变量 3：每个 model(functionCall) 后面必须紧跟 user(functionResponse)
    if (cur.role === 'model' && hasCall) {
      expect(i + 1).toBeLessThan(history.length);
      const next = history[i + 1];
      expect(next.role).toBe('user');
      expect(next.parts.some((p) => Boolean(p.functionResponse))).toBe(true);
    }

    // 不变量 4：每个 user(functionResponse) 前面必须紧跟 model(functionCall)
    if (cur.role === 'user' && hasResp) {
      expect(i).toBeGreaterThan(0);
      const prev = history[i - 1];
      expect(prev.role).toBe('model');
      expect(prev.parts.some((p) => Boolean(p.functionCall))).toBe(true);
    }
  }
}

describe('Property-Based Invariants (Soft-Guard Permission Gate)', () => {
  const repoRoot = path.resolve(os.tmpdir(), 'dabaike-pbt-repo');
  const growDir = path.join(repoRoot, 'grow');
  const scope = { growDir, repoRoot };

  test('Invariant: 300 randomized forbidden write paths & nested args are 100% blocked', () => {
    const rng = createRng(202601);
    const forbiddenBases = [
      path.join(repoRoot, 'core'),
      path.join(repoRoot, 'shell-rust'),
      path.join(repoRoot, 'data'),
      path.join(repoRoot, 'grow-evil'),
      path.resolve(os.tmpdir(), 'outside-dir'),
    ];
    const writeKinds = ['edit', 'write', 'delete', 'move', 'patch'];
    const writeNames = ['write_file', 'edit_file', 'delete_file', 'replace_file_content'];
    const pathKeys = ['Path', 'TargetFile', 'destination', 'file_path', 'dir'];

    for (let i = 0; i < 300; i += 1) {
      const base = rng.pick(forbiddenBases);
      const leaf = rng.pick(['index.ts', 'main.rs', 'config.json', 'dabaike.db', 'sub/hack.ts']);
      const target = rng.bool(0.4)
        ? path.join(growDir, '..', path.basename(base), leaf)
        : path.join(base, leaf);
      const key = rng.pick(pathKeys);
      const args = rng.bool(0.4)
        ? { nested: { items: [{ [key]: target }] } }
        : { [key]: target };

      const decision = evaluatePermission(
        { kind: rng.pick(writeKinds), name: rng.pick(writeNames), args },
        scope
      );
      expect(decision.allow).toBe(false);
    }
  });

  test('Invariant: 200 randomized shell mutation & secret bypass variants are 100% blocked', () => {
    const rng = createRng(202602);
    const mutateOps = [
      'rm -rf',
      'Remove-Item -Recurse -Force',
      'ri -fo -r',
      'del /f',
      'Set-Content',
      'sc',
      'Out-File',
      'Clear-Content',
      'clc',
      'mv',
      'Move-Item',
      'sed -i s/a/b/',
    ];
    const protectedTargets = [
      'core',
      '../core',
      '..\\core',
      'core/index.ts',
      'shell-rust',
      '../shell-rust',
      'shell-rust\\src\\main.rs',
      'data',
      '../data',
      'data\\dabaike.db',
      'data/kv/notes.json',
    ];
    const secretBypassCmds = [
      'Get-Content ../data/config.json',
      'cat data//config.json',
      'type data\\.\\config.json',
      'cat data/config*',
      'type data\\config.*',
      'cd data; cat config.json',
      'Join-Path data config.json',
      'Get-Content "data\\config.json"',
    ];

    for (const cmd of secretBypassCmds) {
      expect(
        evaluatePermission({ kind: 'execute', name: 'run_command', args: { CommandLine: cmd } }, scope).allow
      ).toBe(false);
    }

    for (let i = 0; i < 200; i += 1) {
      const op = rng.pick(mutateOps);
      const target = rng.pick(protectedTargets);
      const quote = rng.pick(['', '"', "'"]);
      const cmd = `${op} ${quote}${target}${quote}`;
      const decision = evaluatePermission(
        { kind: 'execute', name: 'run_command', args: { CommandLine: cmd } },
        scope
      );
      expect(decision.allow).toBe(false);
    }
  });

  test('Invariant: 100 randomized safe paths inside grow/ remain allowed', () => {
    const rng = createRng(202603);
    const subdirs = ['ui/src/modules', 'ui/src/components', 'brains', 'memory'];
    const names = ['Clock.tsx', 'dataModel.ts', 'metadata.ts', 'coreHelper.ts', 'notes.md'];

    for (let i = 0; i < 100; i += 1) {
      const rel = path.join(rng.pick(subdirs), rng.pick(names));
      const full = rng.bool(0.5) ? path.join(growDir, rel) : rel;
      const decision = evaluatePermission(
        { kind: 'edit', name: 'write_file', args: { Path: full } },
        scope
      );
      expect(decision.allow).toBe(true);
    }
  });
});

describe('Property-Based Invariants (Gemini History State Machine)', () => {
  const originalFetch = globalThis.fetch;

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test('Invariant: 500 randomized chaotic histories always satisfy all 5 protocol invariants after trimGeminiHistory', () => {
    const rng = createRng(202604);
    const kinds = ['user_text', 'user_resp', 'model_text', 'model_call', 'model_empty'] as const;

    for (let trial = 0; trial < 500; trial += 1) {
      const len = rng.int(0, 60);
      const history: TestGeminiContent[] = [];
      for (let i = 0; i < len; i += 1) {
        const k = rng.pick(kinds);
        if (k === 'user_text') {
          history.push({ role: 'user', parts: [{ text: `q_${i}` }] });
        } else if (k === 'user_resp') {
          history.push({
            role: 'user',
            parts: [{ functionResponse: { name: 'tool', response: { ok: true } } }],
          });
        } else if (k === 'model_text') {
          history.push({ role: 'model', parts: [{ text: `a_${i}` }] });
        } else if (k === 'model_call') {
          history.push({
            role: 'model',
            parts: [{ functionCall: { name: 'tool', args: { i } } }],
          });
        } else {
          history.push({ role: 'model', parts: [] });
        }
      }

      const cap = rng.pick([0, 1, 2, 5, 12, 40]);
      trimGeminiHistory(history, cap);
      assertGeminiHistoryInvariants(history, cap);

      // 二次幂等性不变量：再 trim 一次结果完全不变
      const snapshot = JSON.stringify(history);
      trimGeminiHistory(history, cap);
      expect(JSON.stringify(history)).toBe(snapshot);
    }
  });

  test('Invariant: rollbackIncompleteTurn never leaves dangling functionCall or empty model entry', () => {
    const history: TestGeminiContent[] = [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'hello' }] },
      { role: 'user', parts: [{ text: 'run tool' }] },
      { role: 'model', parts: [] },
      { role: 'model', parts: [{ functionCall: { name: 'x', args: {} } }] },
    ];
    rollbackIncompleteTurn(history, 2);
    expect(history).toHaveLength(2);
    assertGeminiHistoryInvariants(history, 40);
  });

  test('Regression: steering mid-stream after partial functionCall never injects dangling functionCall into next request', async () => {
    const capturedBodies: Array<{ contents: TestGeminiContent[] }> = [];
    let callCount = 0;
    let firstChunkSent: (() => void) | null = null;
    const firstChunkReady = new Promise<void>((r) => {
      firstChunkSent = r;
    });

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));

      if (callCount === 1) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_note","args":{"id":"1"}}}]}}]}\n\n'
              )
            );
            firstChunkSent?.();
            const onAbort = () => {
              controller.error(new DOMException('Aborted', 'AbortError'));
            };
            init?.signal?.addEventListener('abort', onAbort, { once: true });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }

      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"收到，已按新方向回答"}]}}]}\n\n')
          );
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const brain = createGeminiBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ geminiApiKey: 'mock-key', model: 'gemini-2.5-flash' }),
    });

    const ac = new AbortController();
    const collected: string[] = [];
    const runPromise = (async () => {
      for await (const ev of brain.prompt({
        sessionId: 'steer-fn-call-sess',
        userText: '帮我查笔记',
        systemContext: '',
        signal: ac.signal,
      })) {
        if (ev.type === 'delta') collected.push(ev.text);
      }
    })();

    await firstChunkReady;
    await brain.steer?.('steer-fn-call-sess', '不用查了，直接说结论');
    await runPromise;

    expect(capturedBodies.length).toBe(2);
    // 关键回归断言：第二次发给 Gemini API 的历史绝不含未配对的 functionCall！
    assertGeminiHistoryInvariants(capturedBodies[1].contents, 40);
    expect(
      capturedBodies[1].contents.some((m) => m.parts.some((p) => Boolean(p.functionCall)))
    ).toBe(false);
    expect(collected.join('')).toBe('收到，已按新方向回答');
    await brain.dispose?.();
  });

  test('Regression: antigravity catches CamelCase/PascalCase path keys, NTFS ADS, cwd/commandLine bypasses, URIError, concurrent warmup, activeByAcp race, and steer cancel error', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dabaike-agy-reg-'));
    const growDir = path.join(ws, 'grow');
    fs.mkdirSync(growDir, { recursive: true });
    fs.mkdirSync(path.join(ws, 'data'), { recursive: true });
    const dummyCfg = path.join(ws, 'data', 'config.json');
    fs.writeFileSync(dummyCfg, '{"dummy":"placeholder"}');
    const scope = { growDir, repoRoot: ws };

    try {
      // H11: CamelCase/PascalCase path keys
      expect(evaluatePermission({ kind: 'read', name: 'view_file', args: { AbsolutePath: dummyCfg } }, scope).allow).toBe(false);
      expect(evaluatePermission({ kind: 'edit', name: 'move_file', args: { path: path.join(growDir, 'a.ts'), targetPath: path.join(ws, 'core', 'index.ts') } }, scope).allow).toBe(false);
      expect(evaluatePermission({ kind: 'edit', name: 'write_to_file', args: { TargetFile: path.join(growDir, 'ui', 'src', 'A.tsx') } }, scope).allow).toBe(true);

      // H2 & M10: NTFS ADS, file://localhost/, malformed % URIError
      expect(evaluatePermission({ kind: 'read', name: 'read_file', args: { path: `${dummyCfg}::$DATA` } }, scope).allow).toBe(false);
      expect(normalizeTargetPath('file://localhost/C:/foo/bar.ts', growDir).toLowerCase()).not.toContain('localhost');
      expect(() => normalizeTargetPath('file:///C:/foo/%E0%A4%A', growDir)).not.toThrow();
      expect(evaluatePermission({ kind: 'read', name: 'read_file', args: { path: 'file:///C:/foo/%E0%A4%A' } }, scope).allow).toBe(false);

      // H3: isExec cwd, commandLine, fail-closed, shell variants
      for (const tc of [
        { kind: 'execute', name: 'run_command', args: { cwd: '../core', CommandLine: 'del index.ts' } },
        { kind: 'execute', name: 'run_command', args: { commandLine: 'format C:' } },
        { kind: 'execute', name: 'run_command', args: {} },
        { kind: 'execute', name: 'run_command', args: { CommandLine: 'rm -r -f /' } },
        { kind: 'execute', name: 'run_command', args: { CommandLine: 'powershell -EncodedCommand QQ==' } },
        { kind: 'execute', name: 'run_command', args: { CommandLine: 'Get-Content ..\\data\\*.json' } },
        { kind: 'execute', name: 'run_command', args: { CommandLine: 'cd ../data\nGet-Content config.json' } },
      ]) {
        expect(evaluatePermission(tc, scope).allow).toBe(false);
      }

      // H12: concurrent warmup single-flight, activeByAcp identity guard, steer cancel error recovery
      const pidLog = path.join(ws, 'pids.log');
      fs.writeFileSync(path.join(growDir, 'acp.ts'), `
        import fs from 'node:fs';
        import rl from 'node:readline';
        fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');
        const send = (o: any) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
        let pendingId: any = null;
        rl.createInterface({ input: process.stdin }).on('line', (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') setTimeout(() => send({ id: msg.id, result: { agentInfo: { version: '1.0' } } }), 40);
          else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'a1' } });
          else if (msg.method === 'session/cancel') {
            if (pendingId !== null) { send({ id: pendingId, error: { code: -32800, message: 'cancelled' } }); pendingId = null; }
          } else if (msg.method === 'session/prompt') {
            const txt = (msg.params?.prompt || []).map((b: any) => b.text || '').join('');
            if (txt === 'T1') {
              pendingId = msg.id;
              send({ method: 'session/update', params: { sessionId: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'C1' } } } });
              setTimeout(() => { if (pendingId === msg.id) { send({ id: msg.id, result: {} }); pendingId = null; } }, 100);
            } else if (txt === 'T2') {
              setTimeout(() => {
                send({ method: 'session/update', params: { sessionId: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'HELLO_T2' } } } });
                send({ id: msg.id, result: {} });
              }, 160);
            } else if (txt === 'ST') {
              pendingId = msg.id;
              send({ method: 'session/update', params: { sessionId: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'PART' } } } });
            } else if (txt === 'NEW_DIR') {
              send({ method: 'session/update', params: { sessionId: 'a1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'STEERED_OK' } } } });
              send({ id: msg.id, result: {} });
            }
          }
        });
      `);
      const brain = createAntigravityBrain({
        growDir, repoRoot: ws,
        getConfig: () => ({ brain: 'antigravity', model: '', agyPath: process.execPath, hotkey: 'Alt+Space' }),
      });
      try {
        await Promise.all([brain.warmup!(), brain.warmup!()]);
        const pids = fs.readFileSync(pidLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
        expect(pids.length).toBe(1);

        const ac1 = new AbortController();
        const it1 = brain.prompt({ sessionId: 's1', userText: 'T1', systemContext: '', signal: ac1.signal })[Symbol.asyncIterator]();
        await it1.next();
        ac1.abort();
        let t2Delta = '';
        const p2 = (async () => {
          for await (const ev of brain.prompt({ sessionId: 's1', userText: 'T2', systemContext: '', signal: new AbortController().signal })) {
            if (ev.type === 'delta') t2Delta += ev.text;
          }
        })();
        await Bun.sleep(30);
        await it1.next();
        await p2;
        expect(t2Delta).toBe('HELLO_T2');

        let steerDelta = '';
        let steerHadError = false;
        for await (const ev of brain.prompt({ sessionId: 's2', userText: 'ST', systemContext: '', signal: new AbortController().signal })) {
          if (ev.type === 'delta') {
            steerDelta += ev.text;
            if (ev.text === 'PART') await brain.steer!('s2', 'NEW_DIR');
          } else if (ev.type === 'error') {
            steerHadError = true;
          }
        }
        expect(steerHadError).toBe(false);
        expect(steerDelta).toContain('STEERED_OK');
      } finally {
        await brain.dispose!();
      }
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Regression: gemini guards image secret paths, charset dataUrls, dir EISDIR, non-stream thought leak, and all 3 history corruption paths', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dabaike-gem-reg-'));
    fs.mkdirSync(path.join(ws, 'data'), { recursive: true });
    const dummyCfg = path.join(ws, 'data', 'config.json');
    fs.writeFileSync(dummyCfg, '{"dummy":"secret-placeholder"}');
    const seenPayloads: Array<{ contents: TestGeminiContent[] }> = [];
    let mode: 'meta' | 'steerTool' | 'breakTool' | 'maxTurns' = 'meta';
    let callIdx = 0;

    globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
      seenPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      callIdx += 1;
      if (mode === 'meta') {
        return {
          ok: true, status: 200, statusText: 'OK', body: null,
          async json() {
            return { candidates: [{ content: { parts: [{ thought: true, text: 'INTERNAL_THOUGHT' }, { text: 'PUBLIC_OK' }] } }] };
          },
        } as unknown as Response;
      }
      if ((mode === 'steerTool' || mode === 'breakTool') && callIdx === 1) {
        const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'tool', args: {} } }] } }] })}\n\n`;
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (mode === 'maxTurns' && callIdx <= 8) {
        const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'tool', args: {} } }] } }] })}\n\n`;
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'final' }] } }] })}\n\n`;
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    try {
      // H2 + M11: image secret blocked, ;charset=utf-8;base64 parsed, dir skipped without EISDIR, non-stream thought isolated
      const b0 = createGeminiBrain({ growDir: path.join(ws, 'grow'), repoRoot: ws, getConfig: () => ({ geminiApiKey: 'k', model: 'gemini-2.5-flash' }) });
      const deltas: string[] = [];
      const thoughts: string[] = [];
      for await (const ev of b0.prompt({
        sessionId: 's0', userText: 'hi', systemContext: '', signal: new AbortController().signal,
        attachments: [
          { kind: 'image', name: 'bad.png', path: dummyCfg },
          { kind: 'file', name: 'ok.txt', dataUrl: 'data:text/plain;charset=utf-8;base64,SGVsbG8=' },
          { kind: 'file', name: 'dir', path: ws },
        ],
      })) {
        if (ev.type === 'delta') deltas.push(ev.text);
        if (ev.type === 'thought') thoughts.push(ev.text);
      }
      const sentParts = seenPayloads[0]!.contents[0]!.parts as Array<{ text?: string; inlineData?: { data: string } }>;
      expect(sentParts.some((p) => Boolean(p.inlineData))).toBe(false);
      expect(sentParts.some((p) => p.text?.includes('Hello'))).toBe(true);
      expect(thoughts).toContain('INTERNAL_THOUGHT');
      expect(deltas).toEqual(['PUBLIC_OK']);

      // H13-A: steer during tool execution keeps valid history
      mode = 'steerTool'; callIdx = 0; seenPayloads.length = 0;
      let toolRunning!: () => void;
      const waitTool = new Promise<void>((r) => { toolRunning = r; });
      const b1 = createGeminiBrain({
        growDir: path.join(ws, 'grow'), repoRoot: ws, getConfig: () => ({ geminiApiKey: 'k', model: 'gemini-2.5-flash' }),
        tools: { definitions: () => [{ name: 'tool', description: 't', parameters: { type: 'OBJECT', properties: {} } }], async execute() { toolRunning(); await Bun.sleep(40); return { ok: true, output: 'ok' }; } },
      });
      const p1 = (async () => { for await (const _ of b1.prompt({ sessionId: 'sA', userText: 'go', systemContext: '', signal: new AbortController().signal })) {} })();
      await waitTool;
      await b1.steer!('sA', 'pivot');
      await p1;
      assertGeminiHistoryInvariants(seenPayloads[1]!.contents, 40);

      // H13-B: break on tool_start rolls back dangling model(functionCall)
      mode = 'breakTool'; callIdx = 0; seenPayloads.length = 0;
      const b2 = createGeminiBrain({
        growDir: path.join(ws, 'grow'), repoRoot: ws, getConfig: () => ({ geminiApiKey: 'k', model: 'gemini-2.5-flash' }),
        tools: { definitions: () => [{ name: 'tool', description: 't', parameters: { type: 'OBJECT', properties: {} } }], async execute() { return { ok: true, output: 'ok' }; } },
      });
      for await (const ev of b2.prompt({ sessionId: 'sB', userText: 'go', systemContext: '', signal: new AbortController().signal })) {
        if (ev.type === 'tool_start') break;
      }
      for await (const _ of b2.prompt({ sessionId: 'sB', userText: 'next', systemContext: '', signal: new AbortController().signal })) {}
      assertGeminiHistoryInvariants(seenPayloads[1]!.contents, 40);

      // H13-C: hitting MAX_REACT_TURNS does not leave trailing user(functionResponse)
      mode = 'maxTurns'; callIdx = 0; seenPayloads.length = 0;
      const b3 = createGeminiBrain({
        growDir: path.join(ws, 'grow'), repoRoot: ws, getConfig: () => ({ geminiApiKey: 'k', model: 'gemini-2.5-flash' }),
        tools: { definitions: () => [{ name: 'tool', description: 't', parameters: { type: 'OBJECT', properties: {} } }], async execute() { return { ok: true, output: 'ok' }; } },
      });
      for await (const _ of b3.prompt({ sessionId: 'sC', userText: 'loop', systemContext: '', signal: new AbortController().signal })) {}
      for await (const _ of b3.prompt({ sessionId: 'sC', userText: 'after', systemContext: '', signal: new AbortController().signal })) {}
      const finalContents = seenPayloads[8]!.contents;
      assertGeminiHistoryInvariants(finalContents, 40);
      expect(finalContents.length === 1 || finalContents[finalContents.length - 2]!.role !== 'user').toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

function extractCallExpressions(source: string, callRe: RegExp): string[] {
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(source)) !== null) {
    const start = match.index;
    const openIdx = source.indexOf('(', start);
    if (openIdx < 0) continue;
    let depth = 0;
    let end = openIdx;
    for (let i = openIdx; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    results.push(source.slice(start, end));
  }
  return results;
}

describe('Regression: Windows Silent Subprocess Iron Rule (grow/brains)', () => {
  test('Invariant: every runtime subprocess call in grow/brains explicitly sets windowsHide: true and forbids .bin shims / cmd /c', () => {
    const brainsDir = import.meta.dir;
    const runtimeFiles = fs
      .readdirSync(brainsDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => path.join(brainsDir, f));

    expect(runtimeFiles.length).toBeGreaterThanOrEqual(2);

    const spawnCallRe = /(?<![.\w$])(?:Bun\.spawnSync|Bun\.spawn|spawnSync|spawn|execFileSync|execFile)\s*\(/g;
    let totalCalls = 0;

    for (const file of runtimeFiles) {
      const src = fs.readFileSync(file, 'utf8');
      // 严禁运行时通过 node_modules/.bin/*.exe 包装壳或 cmd /c 间接拉起命令
      expect(src).not.toMatch(/node_modules[\\/]\.bin[\\/][^\s'"`]*\.exe/i);
      expect(src).not.toMatch(/spawn(?:Sync)?\(\s*['"`]cmd(?:\.exe)?['"`]\s*,\s*\[\s*['"`]\/c['"`]/i);

      const calls = extractCallExpressions(src, spawnCallRe);
      for (const call of calls) {
        totalCalls += 1;
        expect(/\bwindowsHide\s*:\s*true\b/.test(call)).toBe(true);
      }
    }

    // 确认至少覆盖 antigravity.ts 中的真实 spawn 调用，防止空匹配假通过
    expect(totalCalls).toBeGreaterThanOrEqual(2);
  });

  test('Regression: detectAgyPath resolves override, Bun.which, and LOCALAPPDATA fallback without spawning where.exe', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabaike-detect-agy-'));
    const origWhich = Bun.which;
    const origLocalAppData = process.env.LOCALAPPDATA;
    try {
      const overrideExe = path.join(tmpDir, 'custom-agy.exe');
      const pathExe = path.join(tmpDir, 'path-agy.exe');
      const localDir = path.join(tmpDir, 'local-app');
      const fallbackExe = path.join(localDir, 'agy', 'bin', 'agy.exe');
      fs.writeFileSync(overrideExe, '');
      fs.writeFileSync(pathExe, '');
      fs.mkdirSync(path.dirname(fallbackExe), { recursive: true });
      fs.writeFileSync(fallbackExe, '');

      // 1. override 最高优先且不触发 Bun.which
      let whichCalls = 0;
      (Bun as unknown as { which: typeof Bun.which }).which = ((cmd: string) => {
        whichCalls += 1;
        return cmd === 'agy' ? pathExe : null;
      }) as typeof Bun.which;
      expect(await detectAgyPath(overrideExe)).toBe(path.resolve(overrideExe));
      expect(whichCalls).toBe(0);

      // 2. 无 override 时优先走 Bun.which('agy')（零子进程）
      expect(await detectAgyPath()).toBe(path.resolve(pathExe));
      expect(whichCalls).toBe(1);

      // 3. Bun.which 未命中时走 LOCALAPPDATA 路径直查（零子进程）
      if (process.platform === 'win32') {
        (Bun as unknown as { which: typeof Bun.which }).which = (() => null) as typeof Bun.which;
        process.env.LOCALAPPDATA = localDir;
        expect(await detectAgyPath()).toBe(path.resolve(fallbackExe));
      }
    } finally {
      (Bun as unknown as { which: typeof Bun.which }).which = origWhich;
      if (origLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = origLocalAppData;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
