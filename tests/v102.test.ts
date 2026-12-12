import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainAdapter, BrainPromptInput } from '../grow/brains/types';
import { createAgentStore } from '../core/agents';
import { validateAndStageBackup } from '../core/backup';
import { createBlobStore } from '../core/blobs';
import type { Builder } from '../core/builder';
import { startCoreServer } from '../core/index';
import { createLoop, ingestLocalImagesInText } from '../core/loop';
import { createMemoryManager } from '../core/memory';
import { exportModulePackage, importModulePackage, parseRegistryModules, validateModulePackage } from '../core/module-pkg';
import { createSnapshotManager } from '../core/snapshot';
import { createStore, resolveWorkspacePaths } from '../core/store';
import { createTools } from '../core/tools';
import { mergeUserTypeExtensions } from '../scripts/upgrade-app';

// 1x1 transparent PNG bytes
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);
const TINY_PNG_DATA_URL = `data:image/png;base64,${Buffer.from(TINY_PNG).toString('base64')}`;

const EMPTY_REGISTRY = `export interface CanvasModuleDef {
  id: string;
  title: string;
  filePath: string;
  loader?: () => Promise<any>;
  dock?: 'free' | 'left' | 'companion' | 'full';
  space?: string;
  spaceLabel?: string;
  kvKeys?: string[];
  collections?: string[];
  defaultLayout?: { x?: number; y?: number; w?: number; h?: number };
}

export const modules: CanvasModuleDef[] = [];
`;

function makeTempWorkspace(prefix = 'dabaike-v102-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# test contract\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'modules', 'registry.ts'), EMPTY_REGISTRY);
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const ok = true;\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), 'body { margin: 0; }\n');
  return dir;
}

const stubBuilder = (): Builder => ({
  build: async () => ({ ok: true, buildVersion: 1, durationMs: 5 }),
  startWatcher: () => {},
  stop: () => {},
  recordHeartbeat: () => {},
  getState: () => ({
    buildStatus: 'ok' as const,
    lastBuildError: null,
    buildVersion: 1,
    lastBuildDurationMs: 5,
    quarantinedModules: [],
  }),
});

describe('DABAIKE v1.0.2 Core Integration & Invariants', () => {
  test('Bidirectional images: ingestLocalImagesInText, read_file image awareness & chat attachment persistence', async () => {
    const dir = makeTempWorkspace('dabaike-v102-img-');
    try {
      const store = createStore(dir);
      const memory = createMemoryManager(store);
      const snapshots = createSnapshotManager(store.paths);
      const blobs = createBlobStore(store.paths);
      const tools = createTools(store.paths, () => blobs);

      const diskPng = join(dir, 'grow', 'chart.png');
      writeFileSync(diskPng, TINY_PNG);

      // 1. read_file on .png ingests into blobs and returns /api/blobs/<hash>
      const readRes = await tools.execute('read_file', { path: diskPng });
      expect(readRes.ok).toBe(true);
      const hashMatch = /\/api\/blobs\/([a-f0-9]{64})/.exec(readRes.output);
      expect(hashMatch).not.toBeNull();
      const expectedHash = hashMatch![1]!;
      expect(blobs.getMeta(expectedHash)?.mimeType).toBe('image/png');

      // 2. ingestLocalImagesInText rewrites Markdown image + bare disk path, skips fenced code blocks & secrets
      const rawReply = [
        `看下这张图：![统计图](${diskPng})`,
        `另外原图保存在 \`${diskPng}\``,
        '```ts',
        `const example = "${diskPng}";`,
        '```',
        `密钥路径不该被转存：${store.paths.configPath}`,
      ].join('\n');

      const transformed = ingestLocalImagesInText(rawReply, blobs, store.paths);
      expect(transformed).toContain(`![统计图](/api/blobs/${expectedHash})`);
      expect(transformed).toContain(`const example = "${diskPng}";`);
      expect(transformed).not.toContain(`![config.json]`);

      // Bare path without prior markdown link appends markdown preview
      const bareOnly = `我刚刚把图片生成到了 ${diskPng}，请查看。`;
      const bareTransformed = ingestLocalImagesInText(bareOnly, blobs, store.paths);
      expect(bareTransformed).toContain(`![chart.png](/api/blobs/${expectedHash})`);

      // 3. Chat with dataUrl attachment persists compact meta.attachments & passes real disk path to brain
      let seenInput: BrainPromptInput | null = null;
      const events: Record<string, unknown>[] = [];
      const mockBrain: BrainAdapter = {
        id: 'antigravity',
        label: 'Mock AGY',
        isAvailable: async () => ({ ok: true }),
        listModels: async () => [{ id: 'mock-1', label: 'Mock 1', brain: 'antigravity' }],
        async *prompt(input) {
          seenInput = input;
          yield { type: 'delta', text: `已收到图片，输出图表：![结果](${diskPng})` };
          yield { type: 'done', fullText: `已收到图片，输出图表：![结果](${diskPng})` };
        },
      };

      const loop = createLoop({
        store,
        memory,
        snapshots,
        builder: stubBuilder(),
        tools,
        blobs,
        broadcast: (ev) => events.push(ev),
        adapterOverride: { antigravity: mockBrain },
      });

      const { sessionId } = await loop.startChat({
        text: '帮我分析这张图',
        attachments: [{ kind: 'image', name: 'paste.png', dataUrl: TINY_PNG_DATA_URL, mimeType: 'image/png' }],
      });

      // Wait for async turn completion
      const deadline = Date.now() + 3000;
      while (!events.some((e) => e.type === 'chat:done') && Date.now() < deadline) {
        await Bun.sleep(20);
      }

      expect(seenInput).not.toBeNull();
      expect(seenInput!.attachments?.[0]?.path).toBe(join(store.paths.blobsDir, expectedHash));
      const msgs = store.listMessages(sessionId);
      expect(msgs.length).toBe(2);
      const userMeta = msgs[0]!.meta as { attachments?: Array<{ hash?: string; url?: string; dataUrl?: string }> };
      expect(userMeta.attachments?.[0]?.hash).toBe(expectedHash);
      expect(userMeta.attachments?.[0]?.url).toBe(`/api/blobs/${expectedHash}`);
      expect(userMeta.attachments?.[0]?.dataUrl).toBeUndefined();
      expect(msgs[1]!.content).toContain(`![结果](/api/blobs/${expectedHash})`);

      await loop.dispose();
      memory.close();
      snapshots.close();
      blobs.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Single-module package (.dabaike-mod.json): export/import single-file & subdir modules + security rejection', () => {
    const srcDir = makeTempWorkspace('dabaike-v102-modsrc-');
    const dstDir = makeTempWorkspace('dabaike-v102-moddst-');
    try {
      const srcStore = createStore(srcDir);
      const dstStore = createStore(dstDir);

      // Seed both a single-file module and a multi-file subdirectory module in srcDir
      const srcMods = join(srcDir, 'grow', 'ui', 'src', 'modules');
      writeFileSync(join(srcMods, 'QuickCalc.tsx'), 'export default function QuickCalc() { return null; }\n');
      mkdirSync(join(srcMods, 'image-studio'), { recursive: true });
      writeFileSync(join(srcMods, 'image-studio', 'index.tsx'), 'import { tag } from "./helper"; export default function ImageStudio() { return tag; }\n');
      writeFileSync(join(srcMods, 'image-studio', 'helper.ts'), 'export const tag = "shared-gallery";\n');
      writeFileSync(
        join(srcMods, 'registry.ts'),
        `export const modules = [
  {
    id: 'quick-calc',
    title: '极速计算器',
    filePath: 'grow/ui/src/modules/QuickCalc.tsx',
    loader: () => import('./QuickCalc'),
    dock: 'free',
    kvKeys: ['calc_state'],
  },
  {
    id: 'image-studio',
    title: '共享图库',
    filePath: 'grow/ui/src/modules/image-studio/index.tsx',
    loader: () => import('./image-studio'),
    dock: 'full',
    space: 'images',
    spaceLabel: '图库',
    collections: ['image_library'],
  },
];
`
      );

      // Export both modules
      const expSingle = exportModulePackage(srcStore.paths, 'quick-calc');
      expect(expSingle.filename).toBe('quick-calc.dabaike-mod.json');
      expect(expSingle.pkg.format).toBe('dabaike-module-v1');
      expect(expSingle.pkg.files.length).toBe(1);

      const expSubdir = exportModulePackage(srcStore.paths, 'image-studio');
      expect(expSubdir.filename).toBe('image-studio.dabaike-mod.json');
      expect(expSubdir.pkg.files.map((f) => f.relPath).sort()).toEqual([
        'grow/ui/src/modules/image-studio/helper.ts',
        'grow/ui/src/modules/image-studio/index.tsx',
      ]);

      // Import into clean dstDir + verify idempotency on re-import
      const imp1 = importModulePackage(dstStore.paths, expSubdir.pkg);
      expect(imp1.filesWritten).toBe(2);
      expect(existsSync(join(dstDir, 'grow', 'ui', 'src', 'modules', 'image-studio', 'helper.ts'))).toBe(true);

      const imp2 = importModulePackage(dstStore.paths, expSingle.pkg);
      expect(imp2.filesWritten).toBe(1);

      // Re-importing same module ID updates in place rather than duplicating
      const updatedSingle = { ...expSingle.pkg, meta: { ...expSingle.pkg.meta, title: '极速计算器 v2' } };
      importModulePackage(dstStore.paths, updatedSingle);

      const parsedDst = parseRegistryModules(readFileSync(join(dstDir, 'grow', 'ui', 'src', 'modules', 'registry.ts'), 'utf8'));
      expect(parsedDst.entries.map((e) => e.meta.id)).toEqual(['image-studio', 'quick-calc']);
      expect(parsedDst.entries.find((e) => e.meta.id === 'quick-calc')?.meta.title).toBe('极速计算器 v2');

      // Security rejection tests
      const badPayloads = [
        { format: 'wrong', meta: { id: 'x', title: 'x', filePath: 'grow/ui/src/modules/x.tsx' }, files: [{ relPath: 'grow/ui/src/modules/x.tsx', content: 'x' }] },
        { format: 'dabaike-module-v1', meta: { id: 'evil', title: 'Evil', filePath: 'grow/ui/src/modules/evil.tsx' }, files: [{ relPath: 'grow/ui/src/modules/../../core/index.ts', content: 'pwn' }] },
        { format: 'dabaike-module-v1', meta: { id: 'evil', title: 'Evil', filePath: 'grow/ui/src/modules/registry.ts' }, files: [{ relPath: 'grow/ui/src/modules/registry.ts', content: 'pwn' }] },
        { format: 'dabaike-module-v1', meta: { id: 'evil', title: 'Evil', filePath: 'grow/ui/src/modules/x.tsx' }, files: [{ relPath: 'C:/Windows/win.ini', content: 'pwn' }] },
        { format: 'dabaike-module-v1', meta: { id: 'evil', title: 'Evil', filePath: 'grow/ui/src/modules/missing.tsx' }, files: [{ relPath: 'grow/ui/src/modules/other.tsx', content: 'ok' }] },
      ];
      for (const bad of badPayloads) {
        expect(() => validateModulePackage(dstStore.paths, bad)).toThrow();
      }

      srcStore.close();
      dstStore.close();
    } finally {
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(dstDir, { recursive: true, force: true });
    }
  });

  test('Heterogeneous Multi-Agent collaboration: true parallel read-only Phase 1, fallback, & persisted agentReports', async () => {
    const dir = makeTempWorkspace('dabaike-v102-agents-');
    try {
      const store = createStore(dir);
      const memory = createMemoryManager(store);
      const snapshots = createSnapshotManager(store.paths);
      const blobs = createBlobStore(store.paths);
      const agents = createAgentStore(store.paths);
      const tools = createTools(store.paths, () => blobs);

      // Default single primary built-in Bot seeded (我的 Bot)
      const initial = agents.list();
      expect(initial.map((a) => a.id)).toEqual(['builder']);
      expect(initial[0]?.name).toBe('我的 Bot');

      // Custom agent CRUD & on-demand specialist creation
      const custom = agents.create({
        id: 'sec-reviewer',
        name: '安全红队',
        role: '安全审计',
        description: '排查权限与越界风险',
        brain: 'openai',
        model: 'deepseek-reasoner',
        systemPrompt: '找出最致命的安全漏洞',
        enabled: true,
      });
      expect(custom.id).toBe('sec-reviewer');
      expect(agents.update('sec-reviewer', { model: 'gpt-4.1' })?.model).toBe('gpt-4.1');

      // Create on-demand specialists for parallel council test
      agents.create({ id: 'architect', name: '规划 Bot', role: '构思', brain: 'anthropic', model: 'claude-opus-4-6', systemPrompt: '架构分析', enabled: true });
      agents.create({ id: 'critic', name: '审查 Bot', role: '审查', brain: 'openai', model: 'deepseek-chat', systemPrompt: '安全审查', enabled: true });
      agents.create({ id: 'researcher', name: '情报 Bot', role: '情报', brain: 'gemini', model: 'gemini-2.5-flash', systemPrompt: '情报整理', enabled: true });
      agents.update('builder', { brain: 'gemini', model: 'gemini-2.5-pro', enabled: false });

      const phaseCalls: Array<{ brain: string; readOnly?: boolean; startMs: number; endMs: number }> = [];
      const events: Record<string, unknown>[] = [];
      const tOrigin = performance.now();

      const makeMockBrain = (id: 'antigravity' | 'anthropic' | 'openai' | 'gemini', avail: boolean, delayMs: number): BrainAdapter => ({
        id,
        label: id,
        isAvailable: async () => ({ ok: avail }),
        listModels: async () => [{ id: `${id}-m1`, label: `${id}-m1`, brain: id }],
        async *prompt(input) {
          const s = performance.now() - tOrigin;
          await Bun.sleep(delayMs);
          const e = performance.now() - tOrigin;
          phaseCalls.push({ brain: id, readOnly: input.readOnly, startMs: s, endMs: e });
          const text = `[${id}] ${input.readOnly ? '只读会诊意见' : '最终整合拍板'}`;
          yield { type: 'delta', text };
          yield { type: 'done', fullText: text };
        },
      });

      const loop = createLoop({
        store,
        memory,
        snapshots,
        builder: stubBuilder(),
        tools,
        blobs,
        agents,
        broadcast: (ev) => events.push(ev),
        adapterOverride: {
          antigravity: makeMockBrain('antigravity', true, 30),
          anthropic: makeMockBrain('anthropic', true, 120),
          openai: makeMockBrain('openai', true, 120),
          gemini: makeMockBrain('gemini', false, 10), // unavailable to test fallback
        },
      });

      // Enable a role pointing to unavailable gemini to verify graceful fallback
      agents.update('researcher', { brain: 'gemini', model: 'gemini-2.5-flash', enabled: true });

      const tStart = performance.now();
      const { sessionId } = await loop.collaborateAgents({
        text: '评审这个多模块插件架构的安全性与扩展性',
        agentIds: ['architect', 'critic', 'researcher'],
      });

      const deadline = Date.now() + 4000;
      while (!events.some((e) => e.type === 'chat:done') && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      const totalElapsed = performance.now() - tStart;

      // Phase 1 had 3 specialists, ALL strictly readOnly: true
      const readOnlyCalls = phaseCalls.filter((c) => c.readOnly === true);
      expect(readOnlyCalls.length).toBe(3);

      // Parallelism proof: anthropic (120ms) and openai (120ms) overlapped in time!
      const anthCall = readOnlyCalls.find((c) => c.brain === 'anthropic')!;
      const oaiCall = readOnlyCalls.find((c) => c.brain === 'openai')!;
      expect(anthCall).toBeDefined();
      expect(oaiCall).toBeDefined();
      expect(Math.max(anthCall.startMs, oaiCall.startMs)).toBeLessThan(Math.min(anthCall.endMs, oaiCall.endMs));
      expect(totalElapsed).toBeLessThan(500);

      // Phase 2 synthesis ran AFTER Phase 1 without readOnly lock
      const synthCall = phaseCalls.find((c) => !c.readOnly);
      expect(synthCall).toBeDefined();

      // Verify WS agent:progress events and persisted meta.agentReports
      const progressEvents = events.filter((e) => e.type === 'agent:progress');
      expect(progressEvents.some((e) => e.agentId === 'architect' && e.status === 'running')).toBe(true);
      expect(progressEvents.some((e) => e.agentId === 'architect' && e.status === 'done')).toBe(true);
      const fallbackEv = progressEvents.find((e) => e.agentId === 'researcher' && e.status === 'done');
      expect(fallbackEv?.fallbackFrom).toContain('gemini');

      const msgs = store.listMessages(sessionId);
      const asstMeta = msgs[msgs.length - 1]!.meta as { agentReports?: Array<{ agentId: string; status: string; fallbackFrom?: string }> };
      expect(asstMeta.agentReports?.length).toBe(3);
      expect(asstMeta.agentReports?.every((r) => r.status === 'done')).toBe(true);
      expect(asstMeta.agentReports?.find((r) => r.agentId === 'researcher')?.fallbackFrom).toContain('gemini');

      // Regression #72: when global config.brain is 'openai' and built-in 'builder' (antigravity) is enabled
      // but NOT included in explicit agentIds, Phase 2 MUST use user's active primary brain ('openai'), NEVER antigravity!
      agents.update('builder', { brain: 'antigravity', model: 'gemini-4-neon-high', enabled: true });
      store.writeConfig({ brain: 'openai', model: 'deepseek-chat', openaiModel: 'deepseek-chat' });
      phaseCalls.length = 0;
      events.length = 0;
      await loop.collaborateAgents({
        text: '验证主脑不被未选中的内置 builder 劫持',
        agentIds: ['architect', 'critic'],
      });
      const deadline2 = Date.now() + 4000;
      while (!events.some((e) => e.type === 'chat:done') && Date.now() < deadline2) {
        await Bun.sleep(20);
      }
      const synth2 = phaseCalls.find((c) => !c.readOnly);
      expect(synth2?.brain).toBe('openai');
      expect(phaseCalls.some((c) => c.brain === 'antigravity')).toBe(false);
      store.writeConfig({ brain: 'antigravity', model: '' });

      // Delete custom agent succeeds; deleting builtin disables/resets safely
      expect(agents.remove('sec-reviewer').deleted).toBe(true);
      expect(agents.get('sec-reviewer')).toBeNull();
      agents.update('builder', { brain: 'openai', model: 'gpt-4.1' });
      const resetRes = agents.remove('builder', { reset: true });
      expect(resetRes.reset).toBe(true);
      expect(agents.get('builder')?.brain).toBe('antigravity');

      await loop.dispose();
      memory.close();
      snapshots.close();
      blobs.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('HTTP API end-to-end: /api/config 4-brain masking, /api/backup zero secret leak, /api/usage, sessions CRUD, /api/brain/ask (JSON+SSE), /api/agents & /api/modules/*', async () => {
    const dir = makeTempWorkspace('dabaike-v102-http-');
    // Stub lightweight brains inside temp workspace so startCoreServer runs 100% isolated & instant
    writeFileSync(
      join(dir, 'grow', 'brains', 'antigravity.ts'),
      `let calls = 0;
export async function queryAgyUsage() {
  calls += 1;
  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    groups: [
      { name: 'Claude / GPT', family: 'claude', fiveHourRemainingPct: Math.max(10, 90 - calls), fiveHourResetsAt: '2h 10m', weeklyRemainingPct: 80, weeklyResetsAt: '4d' },
      { name: 'Gemini', family: 'gemini', fiveHourRemainingPct: 95, fiveHourResetsAt: '3h', weeklyRemainingPct: 92, weeklyResetsAt: '5d' },
    ],
  };
}
export function createAntigravityBrain() {
  return {
    id: 'antigravity',
    label: 'Stub AGY',
    isAvailable: async () => ({ ok: true }),
    listModels: async () => [{ id: 'claude-opus-5-5-high', label: 'Opus', brain: 'antigravity' }],
    async *prompt(input: any) {
      const marker = input.readOnly ? 'RO_OK' : 'RW_MODE';
      const reply = \`[\${marker}] \${input.userText} | sys:\${input.systemContext.includes('专属 Bot 人设') ? 'AGENT' : 'PLAIN'}\`;
      yield { type: 'delta', text: reply.slice(0, 12) };
      yield { type: 'delta', text: reply.slice(12) };
      yield { type: 'done', fullText: reply };
    },
  };
}
`
    );
    for (const [file, fn, id] of [
      ['gemini.ts', 'createGeminiBrain', 'gemini'],
      ['openai.ts', 'createOpenAIBrain', 'openai'],
      ['anthropic.ts', 'createAnthropicBrain', 'anthropic'],
    ] as const) {
      writeFileSync(
        join(dir, 'grow', 'brains', file),
        `export function ${fn}(ctx: any) {
  return {
    id: '${id}',
    label: 'Stub ${id}',
    isAvailable: async () => ({ ok: Boolean(ctx.getConfig().${id}ApiKey) }),
    listModels: async () => [{ id: '${id}-stub', label: '${id}-stub', brain: '${id}' }],
    async *prompt(input: any) {
      const reply = \`[${id}:\${input.readOnly ? 'RO' : 'RW'}] \${input.userText}\`;
      yield { type: 'delta', text: reply };
      yield { type: 'done', fullText: reply };
    },
  };
}
`
      );
    }

    const token = 'v102-test-token-secret';
    const srv = startCoreServer({
      port: 0,
      token,
      workspaceDir: dir,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    const hdr = { 'X-Dabaike-Token': token, 'Content-Type': 'application/json' };

    try {
      // 1. 4-brain config PATCH & masked GET (never leaks raw API keys)
      const oaiSecret = 'sk-proj-ULTRASECRET-OPENAI-9999';
      const anthSecret = 'sk-ant-ULTRASECRET-CLAUDE-8888';
      const gemSecret = 'AIzaSyULTRASECRET-GEMINI-7777';
      const patchRes = await fetch(`${baseUrl}/api/config`, {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({
          brain: 'antigravity',
          model: 'claude-opus-5-5-high',
          geminiApiKey: gemSecret,
          openaiApiKey: oaiSecret,
          openaiBaseUrl: 'https://api.deepseek.com/v1',
          openaiModel: 'deepseek-reasoner',
          anthropicApiKey: anthSecret,
          anthropicBaseUrl: 'https://api.anthropic.com',
          anthropicModel: 'claude-sonnet-4-6',
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchText = await patchRes.text();
      expect(patchText).not.toContain(oaiSecret);
      expect(patchText).not.toContain(anthSecret);
      expect(patchText).not.toContain(gemSecret);
      const cfgJson = JSON.parse(patchText) as { config: Record<string, unknown>; brains: Record<string, { ok: boolean }> };
      expect(cfgJson.config.hasOpenaiApiKey).toBe(true);
      expect(cfgJson.config.hasAnthropicApiKey).toBe(true);
      expect(cfgJson.config.openaiBaseUrl).toBe('https://api.deepseek.com/v1');
      expect(cfgJson.config.anthropicModel).toBe('claude-sonnet-4-6');
      expect(cfgJson.brains.openai.ok).toBe(true);
      expect(cfgJson.brains.anthropic.ok).toBe(true);

      // 2. /api/diagnostics reports all 4 brains
      const diagRes = await (await fetch(`${baseUrl}/api/diagnostics`, { headers: hdr })).json() as { diagnostics: { brains: Record<string, unknown> } };
      expect(diagRes.diagnostics.brains.openai).toBeDefined();
      expect(diagRes.diagnostics.brains.anthropic).toBeDefined();

      // 3. /api/agents CRUD via HTTP + /api/backup/export NEVER contains any of the 3 API keys, DOES include agents.json
      const agList = await (await fetch(`${baseUrl}/api/agents`, { headers: hdr })).json() as { agents: Array<{ id: string }> };
      expect(agList.agents.length).toBe(1);
      const agCreate = await (await fetch(`${baseUrl}/api/agents`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ name: '文案顾问', role: '文案打磨', brain: 'anthropic', model: 'claude-sonnet-4-6', systemPrompt: '简明中文' }),
      })).json() as { ok: boolean; agent: { id: string; name: string } };
      expect(agCreate.ok).toBe(true);

      const bkRes = await fetch(`${baseUrl}/api/backup/export`, { headers: { 'X-Dabaike-Token': token } });
      expect(bkRes.status).toBe(200);
      const bkBytes = new Uint8Array(await bkRes.arrayBuffer());
      const staged = validateAndStageBackup(bkBytes, resolveWorkspacePaths(dir));
      const allArchiveText = staged.entries.map((e) => Buffer.from(e.bytes).toString('utf8')).join('\n');
      expect(allArchiveText).not.toContain(oaiSecret);
      expect(allArchiveText).not.toContain(anthSecret);
      expect(allArchiveText).not.toContain(gemSecret);
      expect(staged.entries.some((e) => e.path === 'data/agents.json')).toBe(true);
      expect(allArchiveText).toContain('文案顾问');

      const agDel = await (await fetch(`${baseUrl}/api/agents/${agCreate.agent.id}`, { method: 'DELETE', headers: hdr })).json() as { deleted: boolean };
      expect(agDel.deleted).toBe(true);

      // 4. /api/usage caching + ?refresh=1 + non-antigravity mode
      const u1 = await (await fetch(`${baseUrl}/api/usage`, { headers: hdr })).json() as { fiveHourPct: number; weeklyPct: number; groups: unknown[] };
      expect(u1.fiveHourPct).toBe(89);
      expect(u1.weeklyPct).toBe(80);
      expect(u1.groups.length).toBe(2);
      const uCached = await (await fetch(`${baseUrl}/api/usage`, { headers: hdr })).json() as { fiveHourPct: number };
      expect(uCached.fiveHourPct).toBe(89); // served from 45s cache
      const uRefreshed = await (await fetch(`${baseUrl}/api/usage?refresh=1`, { headers: hdr })).json() as { fiveHourPct: number };
      expect(uRefreshed.fiveHourPct).toBe(88); // force refreshed

      // 5. Sessions CRUD (create -> message -> list with preview/messageCount -> rename -> delete)
      const createdSess = await (await fetch(`${baseUrl}/api/sessions`, { method: 'POST', headers: hdr, body: JSON.stringify({ title: '测试会话' }) })).json() as { session: { id: string } };
      const sid = createdSess.session.id;
      const renamed = await (await fetch(`${baseUrl}/api/sessions/${sid}`, { method: 'PATCH', headers: hdr, body: JSON.stringify({ title: '已重命名会话' }) })).json() as { ok: boolean; session: { title: string } };
      expect(renamed.ok).toBe(true);
      expect(renamed.session.title).toBe('已重命名会话');

      const sessList = await (await fetch(`${baseUrl}/api/sessions`, { headers: hdr })).json() as { sessions: Array<{ id: string; title: string; messageCount: number; preview: string }> };
      const foundSess = sessList.sessions.find((s) => s.id === sid);
      expect(foundSess?.title).toBe('已重命名会话');
      expect(foundSess?.messageCount).toBe(0);
      expect(foundSess?.preview).toBe('');

      const delRes = await (await fetch(`${baseUrl}/api/sessions/${sid}`, { method: 'DELETE', headers: hdr })).json() as { ok: boolean; deleted: boolean };
      expect(delRes.deleted).toBe(true);
      const sessAfter = await (await fetch(`${baseUrl}/api/sessions`, { headers: hdr })).json() as { sessions: Array<{ id: string }> };
      expect(sessAfter.sessions.some((s) => s.id === sid)).toBe(false);

      // 6. POST /api/brain/ask (JSON + SSE + agentId + strictly readOnly & no session/snapshot side effects)
      const snapsBefore = (await (await fetch(`${baseUrl}/api/snapshots`, { headers: hdr })).json() as { snapshots: unknown[] }).snapshots.length;
      const sessBefore = (await (await fetch(`${baseUrl}/api/sessions`, { headers: hdr })).json() as { sessions: unknown[] }).sessions.length;

      const askJson = await (await fetch(`${baseUrl}/api/brain/ask`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ prompt: '给我一条建议', agentId: 'builder', stream: false }),
      })).json() as { ok: boolean; text: string; brain: string };
      expect(askJson.ok).toBe(true);
      expect(askJson.text).toContain('[RO_OK]');
      expect(askJson.text).toContain('sys:AGENT');

      const askSseRes = await fetch(`${baseUrl}/api/brain/ask`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ prompt: '流式测试', brain: 'openai', stream: true }),
      });
      expect(askSseRes.headers.get('content-type')).toContain('text/event-stream');
      const sseBody = await askSseRes.text();
      expect(sseBody).toContain('"type":"delta"');
      expect(sseBody).toContain('[openai:RO]');
      expect(sseBody).toContain('"type":"done"');

      const snapsAfter = (await (await fetch(`${baseUrl}/api/snapshots`, { headers: hdr })).json() as { snapshots: unknown[] }).snapshots.length;
      const sessAfterAsk = (await (await fetch(`${baseUrl}/api/sessions`, { headers: hdr })).json() as { sessions: unknown[] }).sessions.length;
      expect(snapsAfter).toBe(snapsBefore);
      expect(sessAfterAsk).toBe(sessBefore);

      // 7. /api/modules/import rejects path traversal BEFORE taking snapshot
      const badImp = await fetch(`${baseUrl}/api/modules/import`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          format: 'dabaike-module-v1',
          meta: { id: 'bad', title: 'Bad', filePath: 'grow/ui/src/modules/bad.tsx' },
          files: [{ relPath: 'grow/ui/src/modules/../App.tsx', content: 'evil' }],
        }),
      });
      expect(badImp.status).toBe(400);
      const snapsAfterBadImp = (await (await fetch(`${baseUrl}/api/snapshots`, { headers: hdr })).json() as { snapshots: unknown[] }).snapshots.length;
      expect(snapsAfterBadImp).toBe(snapsBefore);

      // 8. /favicon.ico returns 204 to eliminate browser console 404 noise
      const favRes = await fetch(`${baseUrl}/favicon.ico`);
      expect(favRes.status).toBe(204);
    } finally {
      await srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('scripts/upgrade-app mergeUserTypeExtensions preserves user interfaces, extra fields & multiline union aliases idempotently', () => {
    const newBase = `export interface LightboxImageItem {
  src: string;
  alt?: string;
}
`;
    const oldTarget = `export interface LightboxImageItem {
  id: string;
  src: string;
  width?: number;
}

export interface LibraryImageDoc {
  hash: string;
  source: 'user' | 'assistant';
}

export type MessageBlock =
  | { id: string; kind: 'markdown'; text: string }
  | { id: string; kind: 'steps'; items: string[] };
`;
    const mergedOnce = mergeUserTypeExtensions(newBase, oldTarget);
    expect(mergedOnce).toContain('export interface LibraryImageDoc');
    expect(mergedOnce).toContain('id?: string;');
    expect(mergedOnce).toContain('width?: number;');
    expect(mergedOnce).toContain("| { id: string; kind: 'steps'; items: string[] };");

    // Re-running upgrade merge is strictly idempotent
    const mergedTwice = mergeUserTypeExtensions(newBase, mergedOnce);
    expect(mergedTwice).toBe(mergedOnce);
  });
});
