import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAttachmentBlocks,
  createAntigravityBrain,
  detectAgyPath,
  estimateTokens,
  evaluatePermission,
  normalizeTargetPath,
  parseAgyModelMetadata,
  parseAgyUsageOutput,
  queryAgyUsage,
} from './antigravity.ts';
import { buildAnthropicUserBlocks, createAnthropicBrain, normalizeAnthropicBaseUrl } from './anthropic.ts';
import { buildAttachmentParts, createGeminiBrain, trimGeminiHistory } from './gemini.ts';
import { buildOpenAIUserContent, createOpenAIBrain, normalizeOpenAIBaseUrl } from './openai.ts';
import type { BrainContext, BrainEvent, ToolRunner } from './types.ts';

function makeSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('Soft-Guard Permission Gate (evaluatePermission)', () => {
  const repoRoot = path.resolve(os.tmpdir(), 'dabaike-perm-test');
  const growDir = path.join(repoRoot, 'grow');
  const scope = { growDir, repoRoot };

  test('normalizes Windows ACP leading-slash paths', () => {
    if (process.platform === 'win32') {
      expect(normalizeTargetPath('/C:/Users/demo/grow/a.ts', growDir).toLowerCase()).toBe(
        path.resolve('C:/Users/demo/grow/a.ts').toLowerCase(),
      );
    }
  });

  test('allows writes strictly inside growDir', () => {
    const inside = path.join(growDir, 'ui', 'src', 'App.tsx');
    expect(
      evaluatePermission({ kind: 'edit', name: 'write_file', args: { Path: inside } }, scope).allow,
    ).toBe(true);
    expect(
      evaluatePermission(
        { kind: 'edit', name: 'edit_file', locations: [{ path: 'ui/src/modules/Clock.tsx' }] },
        scope,
      ).allow,
    ).toBe(true);
    // Regression: edit_file Target/Replacement code snippets starting with //, /, or .. must NOT be treated as file paths
    expect(
      evaluatePermission(
        {
          kind: 'edit',
          name: 'edit_file',
          args: {
            Path: inside,
            Target: '// old comment\nconst a = 1;',
            Replacement: 'const a = 2;',
          },
        },
        scope,
      ).allow,
    ).toBe(true);
    expect(
      evaluatePermission(
        {
          kind: 'edit',
          name: 'edit_file',
          args: { Path: inside, Target: '../relative/snippet', Replacement: '/new/snippet' },
        },
        scope,
      ).allow,
    ).toBe(true);
  });

  test('still rejects forbidden TargetFile / TargetPath even after narrowing path key matching', () => {
    expect(
      evaluatePermission(
        { kind: 'edit', name: 'replace_file_content', args: { TargetFile: path.join(repoRoot, 'core', 'index.ts') } },
        scope,
      ).allow,
    ).toBe(false);
  });

  test('hard-rejects writes to core/, shell-rust/, data/config.json, traversal, and sibling prefix', () => {
    const forbidden = [
      path.join(repoRoot, 'core', 'index.ts'),
      path.join(repoRoot, 'shell-rust', 'src', 'main.rs'),
      path.join(repoRoot, 'data', 'config.json'),
      path.join(growDir, '..', 'core', 'loop.ts'),
      path.join(repoRoot, 'grow-evil', 'hack.ts'),
      path.resolve(os.tmpdir(), 'outside.txt'),
    ];
    for (const target of forbidden) {
      const res = evaluatePermission(
        { kind: 'edit', name: 'write_file', args: { Path: target } },
        scope,
      );
      expect(res.allow).toBe(false);
    }
    // Missing path on write must be rejected
    expect(evaluatePermission({ kind: 'edit', name: 'write_file', args: {} }, scope).allow).toBe(false);
  });

  test('allows normal reads and blocks data/config.json secrets', () => {
    expect(
      evaluatePermission(
        { kind: 'read', name: 'read_file', args: { Path: path.join(repoRoot, 'core', 'index.ts') } },
        scope,
      ).allow,
    ).toBe(true);
    expect(
      evaluatePermission(
        { kind: 'read', name: 'read_file', args: { Path: path.join(repoRoot, 'data', 'config.json') } },
        scope,
      ).allow,
    ).toBe(false);
    expect(
      evaluatePermission(
        { kind: 'read', name: 'read_file', locations: [{ path: '../data/config.json' }] },
        scope,
      ).allow,
    ).toBe(false);
  });

  test('allows normal commands and hard-rejects catastrophic or protected-path commands', () => {
    const safeCmds = ['bun test', 'Write-Output hello', 'Get-ChildItem ui', 'rm -rf ./tmp-cache'];
    for (const CommandLine of safeCmds) {
      expect(
        evaluatePermission({ kind: 'execute', name: 'run_command', args: { CommandLine } }, scope).allow,
      ).toBe(true);
    }

    const blockedCmds = [
      'rm -rf /',
      'rm -fr /*',
      'format C:',
      'del /s /q C:\\',
      'del C:\\ /s /q',
      'Remove-Item -Recurse -Force C:\\',
      'Remove-Item C:\\ -Recurse -Force',
      'ri -fo -r C:\\',
      'echo pwn > ../core/index.ts',
      'Set-Content ..\\shell-rust\\src\\main.rs bad',
      'Get-Content ../data/config.json',
    ];
    for (const CommandLine of blockedCmds) {
      expect(
        evaluatePermission({ kind: 'execute', name: 'run_command', args: { CommandLine } }, scope).allow,
      ).toBe(false);
    }
  });

  test('readOnly mode hard-locks writes, commands, and unclassified tools while keeping safe reads', () => {
    const roScope = { growDir, repoRoot, readOnly: true };
    const inside = path.join(growDir, 'ui', 'src', 'App.tsx');
    expect(evaluatePermission({ kind: 'edit', name: 'write_file', args: { Path: inside } }, roScope).allow).toBe(false);
    expect(evaluatePermission({ kind: 'edit', name: 'edit_file', args: { Path: inside } }, roScope).allow).toBe(false);
    expect(
      evaluatePermission({ kind: 'execute', name: 'run_command', args: { CommandLine: 'Write-Output hi' } }, roScope).allow,
    ).toBe(false);
    expect(evaluatePermission({ kind: 'other', name: 'custom_mutate', args: {} }, roScope).allow).toBe(false);
    expect(evaluatePermission({ kind: 'read', name: 'read_file', args: { Path: inside } }, roScope).allow).toBe(true);
    expect(
      evaluatePermission({ kind: 'read', name: 'read_file', args: { Path: path.join(repoRoot, 'data', 'config.json') } }, roScope).allow,
    ).toBe(false);
    expect(
      evaluatePermission({ kind: 'read', name: 'read_file', args: { Path: path.join(repoRoot, 'data', 'bots.db') } }, roScope).allow,
    ).toBe(false);
  });
});

describe('v1.0.2 Antigravity Usage Quota Parser & Data Blobs Image Attachments', () => {
  test('parseAgyUsageOutput parses TSV groups, percentages, and reset timestamps', () => {
    const sample = [
      'Gemini Models\tWeekly Limit Remaining\t61%\t2026-12-12T22:22:18Z',
      'Gemini Models\tFive Hour Limit Remaining\t82%\t2026-12-08T10:25:09Z',
      'Claude and GPT models\tWeekly Limit Remaining\t37%\t2026-12-11T04:57:32Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    ].join('\n');

    const groups = parseAgyUsageOutput(sample);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({
      name: 'Gemini Models',
      family: 'gemini',
      fiveHourRemainingPct: 82,
      fiveHourResetsAt: '2026-12-08T10:25:09Z',
      weeklyRemainingPct: 61,
      weeklyResetsAt: '2026-12-12T22:22:18Z',
    });
    expect(groups[1]).toEqual({
      name: 'Claude and GPT models',
      family: 'claude',
      fiveHourRemainingPct: 100,
      fiveHourResetsAt: null,
      weeklyRemainingPct: 37,
      weeklyResetsAt: '2026-12-11T04:57:32Z',
    });
  });

  test('reads extensionless data/blobs/<64-hex> images for both brains while blocking data/config.json & DBs', () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dabaike-blob-att-'));
    try {
      const blobsDir = path.join(tmpWs, 'data', 'blobs');
      fs.mkdirSync(blobsDir, { recursive: true });
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      );
      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
      const pngBlob = path.join(blobsDir, 'a'.repeat(64));
      const jpgBlob = path.join(blobsDir, 'b'.repeat(64));
      const secretCfg = path.join(tmpWs, 'data', 'config.json');
      const secretDb = path.join(tmpWs, 'data', 'bots.db');
      fs.writeFileSync(pngBlob, pngBytes);
      fs.writeFileSync(jpgBlob, jpegBytes);
      fs.writeFileSync(secretCfg, '{"geminiApiKey":"SECRET"}');
      fs.writeFileSync(secretDb, 'SQLite format 3');

      const atts = [
        { kind: 'image' as const, name: 'screenshot.png', path: pngBlob, mimeType: 'image/png' },
        { kind: 'image' as const, name: 'sniffed-no-mime', path: jpgBlob },
        { kind: 'image' as const, name: 'evil-cfg', path: secretCfg, mimeType: 'image/png' },
        { kind: 'image' as const, name: 'evil-db', path: secretDb, mimeType: 'image/png' },
      ];

      const agyBlocks = buildAttachmentBlocks(atts, tmpWs);
      expect(agyBlocks).toHaveLength(2);
      expect(agyBlocks[0]).toEqual({ type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') });
      expect(agyBlocks[1]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: jpegBytes.toString('base64') });

      const gemParts = buildAttachmentParts(atts, tmpWs);
      expect(gemParts).toHaveLength(2);
      expect(gemParts[0]).toEqual({ inlineData: { mimeType: 'image/png', data: pngBytes.toString('base64') } });
      expect(gemParts[1]).toEqual({ inlineData: { mimeType: 'image/jpeg', data: jpegBytes.toString('base64') } });
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});

describe('v1.0.3 Model Family Metadata & Token Estimator', () => {
  test('parseAgyModelMetadata extracts familyId, baseLabel, effort, and providerLabel', () => {
    expect(parseAgyModelMetadata('gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)')).toEqual({
      id: 'gemini-4-neon-xhigh',
      label: 'Gemini 4 Neon (XHigh)',
      brain: 'antigravity',
      familyId: 'gemini-4-neon',
      baseLabel: 'Gemini 4 Neon',
      effort: 'xhigh',
      providerLabel: 'Google Gemini',
    });
    expect(parseAgyModelMetadata('claude-opus-5-5-high', 'Claude Opus 5.5 (High)')).toEqual({
      id: 'claude-opus-5-5-high',
      label: 'Claude Opus 5.5 (High)',
      brain: 'antigravity',
      familyId: 'claude-opus-5-5',
      baseLabel: 'Claude Opus 5.5',
      effort: 'high',
      providerLabel: 'Anthropic Claude',
    });
    expect(parseAgyModelMetadata('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)')).toEqual({
      id: 'gemini-pro-orchestrator-neon',
      label: 'Orchestrator (Neon)',
      brain: 'antigravity',
      familyId: 'gemini-pro-orchestrator-neon',
      baseLabel: 'Orchestrator (Neon)',
      providerLabel: 'Google Gemini',
    });
  });

  test('estimateTokens handles empty, CJK, English, and code symbols sensibly', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('   ')).toBe(0);
    expect(estimateTokens('你好世界大白壳')).toBeGreaterThanOrEqual(5);
    expect(estimateTokens('const total = computeUsage(input, output);')).toBeGreaterThanOrEqual(8);
  });
});

describe('Gemini Brain Adapter (mocked fetch)', () => {
  const originalFetch = globalThis.fetch;

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test('availability & model list', async () => {
    let key = '';
    const brain = createGeminiBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ geminiApiKey: key }),
    });
    expect((await brain.isAvailable()).ok).toBe(false);
    key = 'test-key';
    expect((await brain.isAvailable()).ok).toBe(true);
    const models = await brain.listModels();
    expect(models.map((m) => m.id)).toEqual([
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
    ]);
  });

  test('streams SSE chunks, runs ReAct tool loop, handles image attachments, and falls back from agy model IDs', async () => {
    const seenRequests: Array<{ url: string; body: any }> = [];
    let callNum = 0;

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      callNum++;
      seenRequests.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')),
      });

      if (callNum === 1) {
        return makeSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"先调用工具"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_note","args":{"id":"n1"}}}]}}]}\n\n',
        ]);
      }
      // Split a single SSE JSON event across two chunks to test buffering
      const ev1 = 'data: {"candidates":[{"content":{"parts":[{"text":"你好，"}]}}]}\n\n';
      const ev2 = 'data: {"candidates":[{"content":{"parts":[{"text":"大白壳！"}]}}]}\n\n';
      return makeSseResponse([ev1.slice(0, 20), ev1.slice(20) + ev2]);
    }) as typeof fetch;

    const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
    const tools: ToolRunner = {
      definitions: () => [
        {
          name: 'read_note',
          description: 'Read a note',
          parameters: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
      execute: async (name, args) => {
        executed.push({ name, args });
        return { ok: true, output: 'note_content_42' };
      },
    };

    const brain = createGeminiBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ geminiApiKey: 'AIza-mock', model: 'gemini-4-neon-high' }),
      tools,
    });

    const events: BrainEvent[] = [];
    const ac = new AbortController();
    for await (const ev of brain.prompt({
      sessionId: 'sess-gem-1',
      userText: '帮我查一下笔记',
      systemContext: '你是大白壳',
      attachments: [
        {
          kind: 'image',
          name: 'dot.png',
          dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        },
      ],
      signal: ac.signal,
    })) {
      events.push(ev);
    }

    expect(seenRequests.length).toBe(2);
    // Antigravity model ID fell back to gemini-2.5-flash
    expect(seenRequests[0].url).toContain('/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    // Image inlineData was sent
    expect(seenRequests[0].body.contents[0].parts[0].inlineData.mimeType).toBe('image/png');
    // Tool was executed and functionResponse sent back
    expect(executed).toEqual([{ name: 'read_note', args: { id: 'n1' } }]);
    expect(seenRequests[1].body.contents.at(-1).parts[0].functionResponse.name).toBe('read_note');

    expect(events.some((e) => e.type === 'thought' && e.text === '先调用工具')).toBe(true);
    expect(events.some((e) => e.type === 'tool_start' && e.name === 'read_note')).toBe(true);
    expect(events.some((e) => e.type === 'tool_end' && e.name === 'read_note' && e.ok)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'done', fullText: '你好，大白壳！' });
    await brain.dispose?.();
  });

  test('extracts exact usageMetadata, maps effort to thinkingConfig, and falls back gracefully on 400', async () => {
    const payloads: any[] = [];
    let call = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      call++;
      payloads.push(JSON.parse(String(init?.body ?? '{}')));
      if (call === 1) {
        return new Response(JSON.stringify({ error: { message: 'thinkingConfig not supported' } }), { status: 400 });
      }
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"精确计数"}]}}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":30,"thoughtsTokenCount":15,"totalTokenCount":165,"cachedContentTokenCount":40}}\n\n',
      ]);
    }) as typeof fetch;

    const brain = createGeminiBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ geminiApiKey: 'AIza-usage' }),
    });

    const models = await brain.listModels();
    expect(models[0]).toMatchObject({ familyId: 'gemini-2.5-pro', baseLabel: 'Gemini 2.5 Pro', providerLabel: 'Google Gemini' });

    const events: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'gem-usage-1',
      userText: '测试用量',
      systemContext: '',
      model: 'gemini-2.5-pro',
      effort: 'xhigh',
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(payloads).toHaveLength(2);
    expect(payloads[0].generationConfig?.thinkingConfig?.thinkingBudget).toBe(16384);
    expect(payloads[1].generationConfig).toBeUndefined();
    expect(events.at(-1)).toEqual({
      type: 'done',
      fullText: '精确计数',
      usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165, cachedTokens: 40, exact: true },
    });
  });

  test('supports AbortSignal cancellation cleanly and rolls back unanswered user turn', async () => {
    const sentHistories: any[][] = [];
    let call = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      call++;
      sentHistories.push(JSON.parse(String(init?.body ?? '{}')).contents);
      if (call === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"after-abort"}]}}]}\n\n',
      ]);
    }) as typeof fetch;

    const brain = createGeminiBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ geminiApiKey: 'AIza-mock' }),
    });

    // Already-aborted entry must not pollute history
    const preAborted = new AbortController();
    preAborted.abort();
    for await (const _ev of brain.prompt({
      sessionId: 'sess-abort',
      userText: 'pre-aborted',
      systemContext: '',
      signal: preAborted.signal,
    })) { /* drain */ }

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);

    const events: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'sess-abort',
      userText: 'will-abort',
      systemContext: '',
      signal: ac.signal,
    })) {
      events.push(ev);
    }
    expect(events.at(-1)).toEqual({ type: 'done', fullText: '' });

    // Next turn must NOT contain consecutive user entries from the aborted turns
    const nextEvents: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'sess-abort',
      userText: 'follow-up',
      systemContext: '',
      signal: new AbortController().signal,
    })) {
      nextEvents.push(ev);
    }
    expect(nextEvents.at(-1)).toMatchObject({ type: 'done', fullText: 'after-abort' });
    expect(sentHistories[1]).toEqual([{ role: 'user', parts: [{ text: 'follow-up' }] }]);
  });

  test('trimGeminiHistory always starts on a clean non-functionResponse user turn', () => {
    const hist: any[] = [
      { role: 'user', parts: [{ text: 'u1' }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] },
      { role: 'model', parts: [{ text: 'm1' }] },
      { role: 'user', parts: [{ text: 'u2' }] },
      { role: 'model', parts: [{ text: 'm2' }] },
    ];
    trimGeminiHistory(hist, 4);
    expect(hist.length).toBe(2);
    expect(hist[0]).toEqual({ role: 'user', parts: [{ text: 'u2' }] });
  });

  test('surfaces HTTP errors cleanly and rolls back dangling turn', async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call++;
      if (call === 1) {
        return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 400 });
      }
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"recovered"}]}}]}\n\n',
      ]);
    }) as unknown as typeof fetch;

    const brain = createGeminiBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ geminiApiKey: 'bad-key' }),
    });

    const errEvents: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'sess-err',
      userText: 'first',
      systemContext: '',
      signal: new AbortController().signal,
    })) {
      errEvents.push(ev);
    }
    expect(errEvents).toEqual([{ type: 'error', message: 'Gemini API 错误 (400): API key not valid' }]);

    const okEvents: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'sess-err',
      userText: 'second',
      systemContext: '',
      signal: new AbortController().signal,
    })) {
      okEvents.push(ev);
    }
    expect(okEvents.at(-1)).toMatchObject({ type: 'done', fullText: 'recovered' });
  });

  test('readOnly mode strips write/command tools from payload and blocks hallucinated write calls', async () => {
    const payloads: any[] = [];
    let call = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      call++;
      payloads.push(JSON.parse(String(init?.body ?? '{}')));
      if (call === 1) {
        return makeSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"write_file","args":{"path":"x.ts","content":"bad"}}}]}}]}\n\n',
        ]);
      }
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"readonly-safe"}]}}]}\n\n',
      ]);
    }) as typeof fetch;

    const executed: string[] = [];
    const tools: ToolRunner = {
      definitions: () => [
        { name: 'read_file', description: 'read', parameters: { type: 'OBJECT', properties: {} } },
        { name: 'write_file', description: 'write', parameters: { type: 'OBJECT', properties: {} } },
        { name: 'edit_file', description: 'edit', parameters: { type: 'OBJECT', properties: {} } },
        { name: 'run_command', description: 'exec', parameters: { type: 'OBJECT', properties: {} } },
      ],
      execute: async (name) => {
        executed.push(name);
        return { ok: true, output: 'should-not-run' };
      },
    };

    const brain = createGeminiBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ geminiApiKey: 'AIza-mock' }),
      tools,
    });

    const events: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'sess-ro-gem',
      userText: '帮我改代码',
      systemContext: 'bot',
      readOnly: true,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    const declNames = (payloads[0].tools?.[0]?.functionDeclarations ?? []).map((d: any) => d.name);
    expect(declNames).toEqual(['read_file']);
    expect(executed).toEqual([]);
    expect(events.some((e) => e.type === 'tool_end' && e.name === 'write_file' && e.ok === false)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'done', fullText: 'readonly-safe' });
  });
});

describe('OpenAI / Compatible Brain Adapter (mocked fetch)', () => {
  const originalFetch = globalThis.fetch;

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test('supports keyless local Ollama endpoint, remote model discovery, and rejects remote without key', async () => {
    expect(normalizeOpenAIBaseUrl('https://api.deepseek.com/v1/chat/completions')).toBe('https://api.deepseek.com/v1');

    const remoteNoKey = createOpenAIBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ openaiBaseUrl: 'https://api.openai.com/v1' }),
    });
    expect((await remoteNoKey.isAvailable()).ok).toBe(false);

    let seenAuth: string | null = 'UNSET';
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const headers = new Headers(init?.headers);
      seenAuth = headers.get('authorization');
      if (u.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-coder:14b' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"本地模型已响应"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as typeof fetch;

    const ollama = createOpenAIBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ openaiBaseUrl: 'http://127.0.0.1:11434/v1', openaiModel: 'qwen2.5-coder:14b' }),
    });
    expect((await ollama.isAvailable()).ok).toBe(true);
    const models = await ollama.listModels();
    expect(models[0]?.id).toBe('qwen2.5-coder:14b');

    const evs: BrainEvent[] = [];
    for await (const ev of ollama.prompt({
      sessionId: 'ollama-1',
      userText: 'hi local',
      systemContext: '',
      signal: new AbortController().signal,
    })) {
      evs.push(ev);
    }
    expect(seenAuth).toBeNull();
    expect(evs.at(-1)).toMatchObject({ type: 'done', fullText: '本地模型已响应', usage: { exact: false } });
    expect(models[0]).toMatchObject({ familyId: 'qwen2.5-coder:14b', baseLabel: 'qwen2.5-coder:14b', providerLabel: 'Qwen' });
  });

  test('streams DeepSeek reasoning_content, runs ReAct tool_calls loop, converts schemas to lowercase, and reads data/blobs images', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dabaike-oai-blob-'));
    try {
      const blobsDir = path.join(tmpWs, 'data', 'blobs');
      fs.mkdirSync(blobsDir, { recursive: true });
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      );
      const blobFile = path.join(blobsDir, 'c'.repeat(64));
      const secretFile = path.join(tmpWs, 'data', 'config.json');
      fs.writeFileSync(blobFile, pngBytes);
      fs.writeFileSync(secretFile, '{"openaiApiKey":"SECRET"}');

      const built = buildOpenAIUserContent(
        '看图',
        [
          { kind: 'image', name: 'snap.png', path: blobFile, mimeType: 'image/png' },
          { kind: 'image', name: 'evil.png', path: secretFile, mimeType: 'image/png' },
        ],
        tmpWs,
      );
      expect(Array.isArray(built)).toBe(true);
      if (Array.isArray(built)) {
        expect(built.filter((p) => p.type === 'image_url')).toHaveLength(1);
        expect(built[0].image_url?.url).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
      }

      const requests: any[] = [];
      let call = 0;
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        call++;
        requests.push(JSON.parse(String(init?.body ?? '{}')));
        if (call === 1) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"reasoning_content":"深度推理中"}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\""}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"a.ts\\"}"}}]}}]}\n\n',
            'data: [DONE]\n\n',
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"DeepSeek "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"回答完成"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }) as typeof fetch;

      const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
      const tools: ToolRunner = {
        definitions: () => [
          {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] },
          },
          {
            name: 'write_file',
            description: 'Write a file',
            parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } },
          },
        ],
        execute: async (name, args) => {
          executed.push({ name, args });
          return { ok: true, output: 'export const x = 1;' };
        },
      };

      const brain = createOpenAIBrain({
        growDir: path.join(tmpWs, 'grow'),
        repoRoot: tmpWs,
        getConfig: () => ({ openaiApiKey: 'sk-ds', openaiBaseUrl: 'https://api.deepseek.com/v1', openaiModel: 'deepseek-reasoner' }),
        tools,
      });

      const events: BrainEvent[] = [];
      for await (const ev of brain.prompt({
        sessionId: 'ds-1',
        userText: '分析这个文件',
        systemContext: '系统指令',
        attachments: [{ kind: 'image', name: 'snap.png', path: blobFile, mimeType: 'image/png' }],
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }

      expect(requests).toHaveLength(2);
      expect(requests[0].model).toBe('deepseek-reasoner');
      // Schema types must be normalized to lowercase for OpenAI/DeepSeek compatibility
      expect(requests[0].tools[0].function.parameters.type).toBe('object');
      expect(requests[0].tools[0].function.parameters.properties.path.type).toBe('string');
      expect(executed).toEqual([{ name: 'read_file', args: { path: 'a.ts' } }]);
      expect(requests[1].messages.at(-1).role).toBe('tool');
      expect(requests[1].messages.at(-1).tool_call_id).toBe('call_1');
      expect(events.some((e) => e.type === 'thought' && e.text === '深度推理中')).toBe(true);
      expect(events.some((e) => e.type === 'tool_start' && e.name === 'read_file')).toBe(true);
      expect(events.some((e) => e.type === 'tool_end' && e.name === 'read_file' && e.ok)).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: 'done', fullText: 'DeepSeek 回答完成' });
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test('collects exact OpenAI stream usage, maps reasoning_effort, and retries cleanly when stream_options unsupported', async () => {
    const payloads: any[] = [];
    let call = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      call++;
      payloads.push(JSON.parse(String(init?.body ?? '{}')));
      if (call === 1) {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"exact-oai"}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":55,"total_tokens":255,"prompt_cache_hit_tokens":80}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      if (call === 2) {
        return new Response(JSON.stringify({ error: { message: 'Unknown field: stream_options' } }), { status: 400 });
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"compat-fallback"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as typeof fetch;

    const brain = createOpenAIBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ openaiApiKey: 'sk-usage' }),
    });

    const evs1: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'oai-usage-1',
      userText: 'hello reasoning',
      systemContext: '',
      model: 'o4-mini',
      effort: 'xhigh',
      signal: new AbortController().signal,
    })) {
      evs1.push(ev);
    }
    expect(payloads[0].stream_options).toEqual({ include_usage: true });
    expect(payloads[0].reasoning_effort).toBe('high');
    expect(evs1.at(-1)).toEqual({
      type: 'done',
      fullText: 'exact-oai',
      usage: { inputTokens: 200, outputTokens: 55, totalTokens: 255, cachedTokens: 80, exact: true },
    });

    const evs2: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'oai-usage-2',
      userText: 'compat test',
      systemContext: '',
      model: 'gpt-4o',
      signal: new AbortController().signal,
    })) {
      evs2.push(ev);
    }
    expect(payloads[1].stream_options).toEqual({ include_usage: true });
    expect(payloads[2].stream_options).toBeUndefined();
    const done2 = evs2.at(-1);
    expect(done2).toMatchObject({ type: 'done', fullText: 'compat-fallback', usage: { exact: false } });
    if (done2?.type === 'done') {
      expect(done2.usage!.totalTokens).toBeGreaterThan(0);
    }
  });

  test('enforces readOnly lock and AbortSignal rollback cleanly', async () => {
    const payloads: any[] = [];
    let call = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      call++;
      payloads.push(JSON.parse(String(init?.body ?? '{}')));
      if (call === 1) {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_w","type":"function","function":{"name":"write_file","arguments":"{\\"path\\":\\"x.ts\\"}"}}]}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      if (call === 2) {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"ro-ok"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
      });
    }) as typeof fetch;

    const executed: string[] = [];
    const brain = createOpenAIBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ openaiApiKey: 'sk-test' }),
      tools: {
        definitions: () => [
          { name: 'read_file', description: 'r', parameters: { type: 'OBJECT', properties: {} } },
          { name: 'write_file', description: 'w', parameters: { type: 'OBJECT', properties: {} } },
          { name: 'run_command', description: 'c', parameters: { type: 'OBJECT', properties: {} } },
        ],
        execute: async (name) => {
          executed.push(name);
          return { ok: true, output: 'bad' };
        },
      },
    });

    const evs: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'oai-ro',
      userText: '改文件',
      systemContext: '',
      readOnly: true,
      signal: new AbortController().signal,
    })) {
      evs.push(ev);
    }
    expect(payloads[0].tools.map((t: any) => t.function.name)).toEqual(['read_file']);
    expect(executed).toEqual([]);
    expect(evs.some((e) => e.type === 'tool_end' && e.name === 'write_file' && e.ok === false)).toBe(true);
    expect(evs.at(-1)).toMatchObject({ type: 'done', fullText: 'ro-ok' });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 25);
    const cancelEvs: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'oai-ro',
      userText: 'will-cancel',
      systemContext: '',
      signal: ac.signal,
    })) {
      cancelEvs.push(ev);
    }
    expect(cancelEvs.at(-1)).toEqual({ type: 'done', fullText: '' });
  });
});

describe('Anthropic Claude Brain Adapter (mocked fetch)', () => {
  const originalFetch = globalThis.fetch;

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test('availability, base URL normalization, and custom model list', async () => {
    expect(normalizeAnthropicBaseUrl('https://api.anthropic.com/v1/messages')).toBe('https://api.anthropic.com');
    expect(normalizeAnthropicBaseUrl('https://proxy.demo.com/claude/v1/')).toBe('https://proxy.demo.com/claude');

    let key = '';
    const brain = createAnthropicBrain({
      growDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      getConfig: () => ({ anthropicApiKey: key, anthropicModel: 'claude-custom-4' }),
    });
    expect((await brain.isAvailable()).ok).toBe(false);
    key = 'sk-ant-test';
    expect((await brain.isAvailable()).ok).toBe(true);
    const models = await brain.listModels();
    expect(models.map((m) => m.id)).toEqual([
      'claude-custom-4',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
    ]);
    expect(models[1]).toMatchObject({
      familyId: 'claude-opus-4-6',
      baseLabel: 'Claude Opus 4.6',
      providerLabel: 'Anthropic Claude',
    });
  });

  test('streams extended thinking + tool_use ReAct loop, reads data/blobs images, and enforces readOnly lock', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dabaike-ant-blob-'));
    try {
      const blobsDir = path.join(tmpWs, 'data', 'blobs');
      fs.mkdirSync(blobsDir, { recursive: true });
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      );
      const blobFile = path.join(blobsDir, 'd'.repeat(64));
      const secretFile = path.join(tmpWs, 'data', 'config.json');
      fs.writeFileSync(blobFile, pngBytes);
      fs.writeFileSync(secretFile, '{"anthropicApiKey":"SECRET"}');

      const userBlocks = buildAnthropicUserBlocks(
        '看图分析',
        [
          { kind: 'image', name: 'img.png', path: blobFile, mimeType: 'image/png' },
          { kind: 'image', name: 'bad.png', path: secretFile, mimeType: 'image/png' },
        ],
        tmpWs,
      );
      expect(userBlocks.filter((b) => b.type === 'image')).toHaveLength(1);
      expect(userBlocks[0]).toEqual({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: pngBytes.toString('base64') },
      });

      const seenHeaders: Array<Record<string, string>> = [];
      const seenBodies: any[] = [];
      let call = 0;
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        call++;
        const h = new Headers(init?.headers);
        seenHeaders.push({
          key: h.get('x-api-key') || '',
          ver: h.get('anthropic-version') || '',
        });
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')));

        if (call === 1) {
          return makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":310,"cache_read_input_tokens":50,"output_tokens":1}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先思考结构"}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"README.md\\"}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n',
          ]);
        }
        if (call === 2) {
          return makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":420,"output_tokens":1}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude 已完成审查"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":28}}\n\n',
          ]);
        }
        // Round 3: readOnly test trying to hallucinate write_file
        if (call === 3) {
          return makeSseResponse([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_w","name":"write_file","input":{"path":"bad.ts"}}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          ]);
        }
        return makeSseResponse([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"只读保护生效"}}\n\n',
        ]);
      }) as typeof fetch;

      const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
      const brain = createAnthropicBrain({
        growDir: path.join(tmpWs, 'grow'),
        repoRoot: tmpWs,
        getConfig: () => ({ anthropicApiKey: 'sk-ant-real', anthropicModel: 'claude-sonnet-4-6' }),
        tools: {
          definitions: () => [
            { name: 'read_file', description: 'read', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } },
            { name: 'write_file', description: 'write', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } },
          ],
          execute: async (name, args) => {
            executed.push({ name, args });
            return { ok: true, output: '# DABAIKE' };
          },
        },
      });

      const events: BrainEvent[] = [];
      for await (const ev of brain.prompt({
        sessionId: 'ant-1',
        userText: '帮我看 README',
        systemContext: '你是审查官',
        attachments: [{ kind: 'image', name: 'img.png', path: blobFile, mimeType: 'image/png' }],
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }

      expect(seenHeaders[0]).toEqual({ key: 'sk-ant-real', ver: '2023-06-01' });
      expect(seenBodies[0].tools[0].input_schema.type).toBe('object');
      expect(executed).toEqual([{ name: 'read_file', args: { path: 'README.md' } }]);
      expect(seenBodies[1].messages.at(-1).content[0].type).toBe('tool_result');
      expect(seenBodies[1].messages.at(-1).content[0].tool_use_id).toBe('toolu_1');
      expect(events.some((e) => e.type === 'thought' && e.text === '先思考结构')).toBe(true);
      expect(events.at(-1)).toEqual({
        type: 'done',
        fullText: 'Claude 已完成审查',
        usage: { inputTokens: 730, outputTokens: 70, totalTokens: 800, cachedTokens: 50, exact: true },
      });

      // Now test readOnly mode
      const roEvents: BrainEvent[] = [];
      for await (const ev of brain.prompt({
        sessionId: 'ant-ro',
        userText: '尝试写文件',
        systemContext: '',
        readOnly: true,
        signal: new AbortController().signal,
      })) {
        roEvents.push(ev);
      }
      expect(seenBodies[2].tools.map((t: any) => t.name)).toEqual(['read_file']);
      expect(executed).toHaveLength(1); // write_file was never executed
      expect(roEvents.some((e) => e.type === 'tool_end' && e.name === 'write_file' && e.ok === false)).toBe(true);
      expect(roEvents.at(-1)).toMatchObject({ type: 'done', fullText: '只读保护生效' });
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});

describe('Antigravity Brain Adapter (REAL local agy.exe ACP E2E)', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'dabaike-agy-e2e-'));
  const tmpGrow = path.join(tmpRepo, 'grow');
  fs.mkdirSync(tmpGrow, { recursive: true });

  const ctx: BrainContext = {
    growDir: tmpGrow,
    repoRoot: tmpRepo,
    getConfig: () => ({ model: 'gemini-4-hydrogen-low' }),
  };
  const brain = createAntigravityBrain(ctx);

  afterAll(async () => {
    await brain.dispose?.();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  test('detects local agy.exe, lists live models, handshakes, and completes a real prompt round-trip', async () => {
    const agyPath = await detectAgyPath();
    expect(agyPath).toBeTruthy();

    const avail = await brain.isAvailable();
    expect(avail.ok).toBe(true);

    const models = await brain.listModels();
    expect(models.length).toBeGreaterThan(5);
    expect(models.some((m) => m.id.startsWith('gemini-4-'))).toBe(true);
    expect(models.some((m) => m.id.startsWith('claude-'))).toBe(true);
    const neonHigh = models.find((m) => m.id === 'gemini-4-neon-high');
    expect(neonHigh).toMatchObject({
      familyId: 'gemini-4-neon',
      baseLabel: 'Gemini 4 Neon',
      effort: 'high',
      providerLabel: 'Google Gemini',
    });

    await brain.warmup?.();

    const events: BrainEvent[] = [];
    const ac = new AbortController();
    for await (const ev of brain.prompt({
      sessionId: 'e2e-session-1',
      userText: 'Reply with ONLY the exact token DABAIKE_ACP_OK and nothing else. Do not call any tools.',
      systemContext: 'You are a concise test assistant.',
      model: 'gemini-4-hydrogen-low',
      signal: ac.signal,
    })) {
      events.push(ev);
    }

    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents).toEqual([]);
    const done = events.find((e) => e.type === 'done');
    expect(done).toBeDefined();
    if (done?.type === 'done') {
      expect(done.fullText).toContain('DABAIKE_ACP_OK');
      expect(done.usage).toBeDefined();
      expect(done.usage!.inputTokens).toBeGreaterThan(0);
      expect(done.usage!.outputTokens).toBeGreaterThan(0);
      expect(done.usage!.totalTokens).toBeGreaterThan(0);
    }
    expect(events.some((e) => e.type === 'delta')).toBe(true);
  }, 45_000);

  test('cancels an in-flight ACP prompt cleanly via AbortSignal', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 800);

    const events: BrainEvent[] = [];
    for await (const ev of brain.prompt({
      sessionId: 'e2e-session-1',
      userText: 'Write a very long 1500 word story about space exploration.',
      systemContext: '',
      model: 'gemini-4-hydrogen-low',
      signal: ac.signal,
    })) {
      events.push(ev);
    }
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.at(-1)?.type).toBe('done');
  }, 20_000);

  test('queryAgyUsage returns live Antigravity quota percentages from local agy.exe', async () => {
    const report = await queryAgyUsage();
    expect(report.ok).toBe(true);
    expect(report.groups.length).toBeGreaterThanOrEqual(2);
    const geminiGroup = report.groups.find((g) => g.family === 'gemini');
    const claudeGroup = report.groups.find((g) => g.family === 'claude');
    expect(geminiGroup).toBeDefined();
    expect(claudeGroup).toBeDefined();
    expect(typeof geminiGroup?.fiveHourRemainingPct).toBe('number');
    expect(typeof geminiGroup?.weeklyRemainingPct).toBe('number');
    expect(typeof claudeGroup?.fiveHourRemainingPct).toBe('number');
    expect(typeof claudeGroup?.weeklyRemainingPct).toBe('number');
  }, 25_000);
});
