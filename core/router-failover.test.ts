import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { diffAcpSystemContextSections } from '../grow/brains/acp-generic';
import { diffSystemContextSections } from '../grow/brains/antigravity';
import type { BrainAdapter, BrainPromptInput, EffortLevel } from '../grow/brains/types';
import { createAgentStore } from './agents';
import type { BuildResult } from './builder';
import { createLoop, isFailoverEligibleError, isLightweightEcoTurn, shouldRunMemoryDistill } from './loop';
import { createMemoryManager } from './memory';
import {
  BUILTIN_PROVIDER_IDS,
  buildProviderRouteChain,
  createDefaultProviders,
  inferProviderCapabilities,
  providerHasCapability,
  sanitizeProviderProfile,
  toPublicProviderProfile,
  upsertProviderInList,
  type ProviderProfile,
} from './providers';
import { createSnapshotManager } from './snapshot';
import { createStore } from './store';
import { createTools } from './tools';

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'baijing-router-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  mkdirSync(join(dir, 'data'), { recursive: true });
  const bigContract = [
    '# 白境（Baijing）自生长契约',
    'LARGE_AGENTS_MD_SENTINEL_DO_NOT_RESEND_TO_ACP_LOCAL',
    ...Array.from({ length: 180 }, (_, idx) => `- 规则条款 #${idx + 1}：保持温润瓷白与液态玻璃单海拔层次，严禁越界写受保护目录。`),
  ].join('\n');
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), bigContract, 'utf8');
  writeFileSync(
    join(dir, 'grow', 'memory', 'ECHO.md'),
    '# ECHO — 白境长期记忆\n\n## 核心规矩\n- 始终使用简体中文回答并给出清晰结论\n\n## 踩坑纠错\n\n## 个人偏好\n\n## 项目与事实\n',
    'utf8',
  );
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), 'body { margin: 0; }\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const CLEAN_MAIN = 1;\n');
  return dir;
}

function writeInspectableMockAcpScript(dir: string, logPath: string): string {
  const scriptPath = join(dir, 'inspect-acp-mock.ts');
  const escapedLogPath = JSON.stringify(logPath);
  const src = `import fs from 'node:fs';
import readline from 'node:readline';

const logFile = ${escapedLogPath};
const rl = readline.createInterface({ input: process.stdin });

function send(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: 'inspect-acp', version: '2.0.0' } },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp_sess_inspect_1',
        models: {
          currentModelId: 'gpt-5-codex-high',
          availableModels: [
            { modelId: 'gpt-5-codex-low', name: 'GPT-5 Codex (Low)' },
            { modelId: 'gpt-5-codex-medium', name: 'GPT-5 Codex (Medium)' },
            { modelId: 'gpt-5-codex-high', name: 'GPT-5 Codex (High)' },
          ],
        },
        modes: { currentModeId: 'default' },
      },
    });
    return;
  }

  if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
    fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n', 'utf8');
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId ?? 'acp_sess_inspect_1';
    const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    fs.appendFileSync(logFile, JSON.stringify({ method: 'session/prompt', prompt: promptBlocks }) + '\\n', 'utf8');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ACP_OK_TURN_' + promptBlocks.length },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 32, outputTokens: 12, totalTokens: 44 } },
    });
  }
});
`;
  writeFileSync(scriptPath, src, 'utf8');
  return scriptPath;
}

async function waitLoopIdle(loop: { isRunning: (sid?: string) => boolean }, sessionId?: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (loop.isRunning(sessionId) && Date.now() < deadline) {
    await Bun.sleep(15);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('1. Generic 1..N Multi-Tank Provider Capabilities & Priority Route Chain', () => {
  test('infers capabilities across all presets/kinds, persists custom capabilities & priority, and builds 1..N route chains', () => {
    const defaults = createDefaultProviders('2026-12-10T00:00:00.000Z');
    const byId = new Map(defaults.map((p) => [p.id, p]));

    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.antigravity)!)).toEqual(['vision', 'ui_frontend']);
    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.gemini)!)).toEqual(['vision', 'ui_frontend']);
    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.gemini_cli)!)).toEqual(['vision', 'ui_frontend']);
    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.codex)!)).toEqual(['heavy_code', 'vision']);
    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.claude_code)!)).toEqual(['heavy_code', 'vision']);
    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.opencode)!)).toEqual(['heavy_code', 'vision']);
    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.ollama)!)).toEqual(['low_cost']);
    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.openai)!)).toEqual(['vision', 'ui_frontend', 'heavy_code']);
    expect(inferProviderCapabilities(byId.get(BUILTIN_PROVIDER_IDS.anthropic)!)).toEqual(['vision', 'ui_frontend', 'heavy_code']);

    // Custom DeepSeek & LM Studio without explicit capabilities infer low_cost
    const deepseek = sanitizeProviderProfile({
      id: 'prov_ds',
      name: 'DeepSeek Official',
      kind: 'openai_compat',
      preset: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds-test',
    })!;
    expect(inferProviderCapabilities(deepseek)).toEqual(['low_cost']);
    expect(providerHasCapability(deepseek, 'low_cost')).toBe(true);
    expect(providerHasCapability(deepseek, 'vision')).toBe(false);

    // Explicit capabilities & priority round-trip through upsertProviderInList and toPublicProviderProfile
    const upserted = upsertProviderInList([], {
      id: 'prov_custom_heavy',
      name: 'Custom Heavy Coder',
      kind: 'openai_compat',
      baseUrl: 'https://coder.example.test/v1',
      apiKey: 'sk-heavy-123456789',
      capabilities: ['heavy_code', 'low_cost'],
      priority: 1,
    });
    expect(upserted.provider.capabilities).toEqual(['heavy_code', 'low_cost']);
    expect(upserted.provider.priority).toBe(1);
    const pub = toPublicProviderProfile(upserted.provider);
    expect(pub.capabilities).toEqual(['heavy_code', 'low_cost']);
    expect(pub.priority).toBe(1);

    // 1-channel steady operation
    const singlePool: ProviderProfile[] = [
      { ...byId.get(BUILTIN_PROVIDER_IDS.antigravity)!, enabled: true },
      { ...byId.get(BUILTIN_PROVIDER_IDS.codex)!, enabled: false },
    ];
    expect(buildProviderRouteChain({ providers: singlePool, activeProviderId: BUILTIN_PROVIDER_IDS.antigravity }).map((p) => p.id)).toEqual([
      BUILTIN_PROVIDER_IDS.antigravity,
    ]);

    // N-channel intelligent routing (e.g. antigravity + codex + ollama + custom relay with priorities)
    const agy: ProviderProfile = { ...byId.get(BUILTIN_PROVIDER_IDS.antigravity)!, enabled: true, priority: 2 };
    const codex: ProviderProfile = { ...byId.get(BUILTIN_PROVIDER_IDS.codex)!, enabled: true, priority: 3 };
    const ollama: ProviderProfile = { ...byId.get(BUILTIN_PROVIDER_IDS.ollama)!, enabled: true, priority: 4 };
    const claudeCode: ProviderProfile = { ...byId.get(BUILTIN_PROVIDER_IDS.claude_code)!, enabled: true, priority: 1 };
    const multiCfg = {
      providers: [agy, codex, ollama, claudeCode],
      activeProviderId: ollama.id,
    };

    // Regular request: activeProvider (ollama) first, then remaining enabled ordered by priority (1, 2, 3)
    expect(buildProviderRouteChain(multiCfg, {}).map((p) => p.id)).toEqual([
      ollama.id,
      claudeCode.id,
      agy.id,
      codex.id,
    ]);

    // hasImages: promotes highest-priority 'vision' channel ahead of non-vision activeProvider (ollama)
    expect(buildProviderRouteChain(multiCfg, { hasImages: true }).map((p) => p.id)).toEqual([
      claudeCode.id,
      agy.id,
      codex.id,
      ollama.id,
    ]);

    // preferHeavyCode: promotes highest-priority 'heavy_code' channels (claude_code priority 1, codex priority 3) first, then remaining by priority (agy priority 2, ollama priority 4)
    expect(buildProviderRouteChain(multiCfg, { preferHeavyCode: true }).map((p) => p.id)).toEqual([
      claudeCode.id,
      codex.id,
      agy.id,
      ollama.id,
    ]);

    // preferLowCost: keeps 'low_cost' ollama #1
    expect(buildProviderRouteChain({ providers: [agy, codex, ollama], activeProviderId: agy.id }, { preferLowCost: true }).map((p) => p.id)).toEqual([
      ollama.id,
      agy.id,
      codex.id,
    ]);

    // explicitProviderId: locks codex #1 and attaches rest as failover chain; excludeProviderIds removes excluded ones
    expect(
      buildProviderRouteChain(multiCfg, {
        explicitProviderId: codex.id,
        excludeProviderIds: [claudeCode.id],
      }).map((p) => p.id),
    ).toEqual([codex.id, ollama.id, agy.id]);
  });
});

describe('2. acp_local AGENTS.md Deduplication, Section-Level Delta Cache & Collection Schema Hints', () => {
  test('skips 10KB+ AGENTS.md on acp_local, sends 0-byte system_context on stable follow-up turns, sends only new delta sections, and prints collection schemaHint', async () => {
    // Unit-level diffSystemContextSections verification for both antigravity.ts & acp-generic.ts
    const sent = new Set<string>();
    const s1 = ['锚点契约', '## 用户长期记忆 (ECHO.md)\n- 规矩A', '## 画布连线绑定上下文 (Wired Context)\n- 节点1'].join('\n\n---\n\n');
    const d1 = diffSystemContextSections(s1, sent);
    expect(d1.newCacheableSections.length).toBe(3);
    expect(d1.deltaText).toBe(s1);
    d1.newCacheableSections.forEach((sec) => sent.add(sec));

    // Turn 2 identical -> 0 bytes!
    expect(diffSystemContextSections(s1, sent).deltaText).toBe('');
    expect(diffAcpSystemContextSections(s1, sent).deltaText).toBe('');

    // Turn 3 adds dynamic FTS5 recall + @Point-to-Grow -> ONLY sends the 2 new sections, 0 bytes re-sent for static prefix!
    const recallSec = '## 相关历史回忆 (FTS5)\n- [2026-12-10] (user) 历史预算记录';
    const pointSec = '## 当前指向改造目标 (@Point-to-Grow)\n- 模块 ID：budget';
    const s3 = [s1, recallSec, pointSec].join('\n\n---\n\n');
    const d3 = diffSystemContextSections(s3, sent);
    expect(d3.deltaText).toBe([recallSec, pointSec].join('\n\n---\n\n'));
    expect(d3.deltaText).not.toContain('锚点契约');
    expect(d3.deltaText).not.toContain('画布连线绑定上下文');
    d3.newCacheableSections.forEach((sec) => sent.add(sec));

    // Turn 4 back to base static context -> still 0 bytes!
    expect(diffSystemContextSections(s1, sent).deltaText).toBe('');

    // End-to-end real ACP stdio test through createLoop + acp_codex mock script
    const ws = makeWorkspace('baijing-acp-dedup-');
    const rpcLogPath = join(ws, 'acp-rpc-log.jsonl');
    writeFileSync(rpcLogPath, '', 'utf8');
    const mockAcpScript = writeInspectableMockAcpScript(ws, rpcLogPath);

    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);

    // Configure builtin_codex to point to our inspectable mock ACP script and make it active
    store.upsertProvider({
      id: BUILTIN_PROVIDER_IDS.codex,
      binaryPath: mockAcpScript,
      acpArgs: [],
      enabled: true,
    });
    store.updateConfig({ activeProviderId: BUILTIN_PROVIDER_IDS.codex });

    // Stub collection store returning core-guard's schemaHint / fieldSchema
    const stubCollections = {
      summarize(name: string) {
        return {
          name,
          count: 42,
          sample: [{ id: '1', data: { amount: 199, title: '咖啡豆' }, updatedAt: new Date().toISOString() }],
          fieldSchema: { amount: 'number(40), string(2)', title: 'string(42)' },
          schemaHint: '存量字段结构: amount[number(40), string(2)], title[string(42)] — 修改模块时必须兼容既有字段与历史类型',
        };
      },
    } as any;

    const loop = createLoop({
      store,
      memory,
      snapshots,
      builder: { build: async () => ({ ok: true, buildVersion: 1 }) },
      tools,
      collections: stubCollections,
      broadcast: () => {},
    });

    try {
      const sess = store.createSession('ACP 极致省流多轮验证');
      const wired = {
        scopeKeys: ['space:ledger'],
        nodes: [
          {
            id: 'node_ledger',
            kind: 'module',
            title: '账本卡片',
            summary: '家庭日常开销统计',
            collections: ['ledger_records'],
          },
        ],
      };

      // Turn 1: sends contract anchor + ECHO + wiredContext (with schemaHint), NEVER sends 12KB AGENTS.md body!
      await loop.startChat({
        sessionId: sess.id,
        text: '你好，帮我看看账本结构',
        wiredContext: wired,
      });
      await waitLoopIdle(loop, sess.id);

      // Turn 2: same static context -> 0 <system_context> blocks sent!
      await loop.startChat({
        sessionId: sess.id,
        text: '那目前总共有多少条记录？',
        wiredContext: wired,
      });
      await waitLoopIdle(loop, sess.id);

      // Turn 3: user clicks @点我微调 (growTarget) -> ONLY growTarget section sent in <system_context>!
      await loop.startChat({
        sessionId: sess.id,
        text: '帮我加一个筛选按钮',
        wiredContext: wired,
        growTarget: { nodeId: 'node_ledger', title: '账本卡片', kind: 'module', width: 360, height: 240 },
      });
      await waitLoopIdle(loop, sess.id);

      // Turn 4: normal follow-up again -> back to 0 <system_context> blocks!
      await loop.startChat({
        sessionId: sess.id,
        text: '好的收到',
        wiredContext: wired,
      });
      await waitLoopIdle(loop, sess.id);

      const rpcLines = readFileSync(rpcLogPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method: string; prompt?: Array<{ type: string; text?: string }>; params?: any });
      const prompts = rpcLines.filter((r) => r.method === 'session/prompt');
      expect(prompts.length).toBe(4);

      const turn1Texts = (prompts[0]!.prompt ?? []).map((b) => b.text ?? '').join('\n');
      expect(turn1Texts).toContain('<system_context>');
      expect(turn1Texts).toContain('白境（Baijing）自生长契约锚点');
      expect(turn1Texts).not.toContain('LARGE_AGENTS_MD_SENTINEL_DO_NOT_RESEND_TO_ACP_LOCAL');
      expect(turn1Texts).toContain('始终使用简体中文回答');
      expect(turn1Texts).toContain('存量字段结构: amount[number(40), string(2)]');

      // Turn 2: no <system_context> block at all!
      const turn2Texts = (prompts[1]!.prompt ?? []).map((b) => b.text ?? '').join('\n');
      expect(turn2Texts).not.toContain('<system_context>');
      expect(turn2Texts).toBe('那目前总共有多少条记录？');

      // Turn 3: <system_context> contains ONLY growTarget, NOT ECHO.md or wiredContext again!
      const turn3Texts = (prompts[2]!.prompt ?? []).map((b) => b.text ?? '').join('\n');
      expect(turn3Texts).toContain('<system_context>');
      expect(turn3Texts).toContain('当前画布生长目标');
      expect(turn3Texts).not.toContain('白境（Baijing）自生长契约锚点');
      expect(turn3Texts).not.toContain('家庭日常开销统计');

      // Turn 4: back to 0 <system_context> blocks!
      const turn4Texts = (prompts[3]!.prompt ?? []).map((b) => b.text ?? '').join('\n');
      expect(turn4Texts).not.toContain('<system_context>');
      expect(turn4Texts).toBe('好的收到');
    } finally {
      await loop.dispose();
      snapshots.close();
      memory.close();
      store.close();
    }
  }, 15_000);
});

describe('3. Zero-Cost Memory Distill Pre-Filter & Auto Eco Effort Downshift', () => {
  test('skips ingestAndDistill on UI pointTarget/growTarget tweaks & short greetings, runs on memory keywords/long turns, and downshifts effort on lightweight Q&A', async () => {
    // Pure predicate checks
    expect(shouldRunMemoryDistill('调大圆角到 16px 并微调阴影层次', '已调整完毕', { pointTarget: { moduleId: 'card' } })).toBe(false);
    expect(shouldRunMemoryDistill('在这里长出一个待办清单模块', '已生成组件', { growTarget: { nodeId: 'n1' } })).toBe(false);
    expect(shouldRunMemoryDistill('你好呀', '你好！有什么可以帮你？')).toBe(false);
    expect(shouldRunMemoryDistill('  谢谢，继续  ', '好的')).toBe(false);
    expect(shouldRunMemoryDistill('记住我喜欢深色', '已记住你的深色偏好')).toBe(true);
    expect(shouldRunMemoryDistill('以后不要弹窗', '收到，将改用页内轻量提示')).toBe(true);
    expect(shouldRunMemoryDistill('我们团队的外部后端工程目录统一放在 D:\\Work\\ServiceCore 下', '已记录工程目录信息')).toBe(true);

    expect(isLightweightEcoTurn({ text: '今天适合喝什么手冲咖啡？' })).toBe(true);
    expect(isLightweightEcoTurn({ text: '今天适合喝什么手冲咖啡？', effort: 'high' })).toBe(false);
    expect(isLightweightEcoTurn({ text: '请帮我重构这个 TypeScript 状态管理模块' })).toBe(false);
    expect(isLightweightEcoTurn({ text: '调一下颜色', pointTarget: { moduleId: 'm1' } })).toBe(false);

    // End-to-end verification in createLoop
    const ws = makeWorkspace('baijing-distill-eco-');
    const store = createStore(ws);
    store.updateConfig({ effort: 'high' });
    const realMemory = createMemoryManager(store);
    let distillCalls = 0;
    const spiedMemory: typeof realMemory = {
      ...realMemory,
      async ingestAndDistill() {
        distillCalls += 1;
      },
    };
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);

    const observedEfforts: Array<{ text: string; effort?: EffortLevel }> = [];
    const probeBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'EcoProbeBrain',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        observedEfforts.push({ text: input.userText, effort: input.effort });
        yield { type: 'done', fullText: '回答完毕' };
      },
    };

    const loop = createLoop({
      store,
      memory: spiedMemory,
      snapshots,
      builder: { build: async () => ({ ok: true, buildVersion: 1 }) },
      tools,
      broadcast: () => {},
      adapterOverride: { antigravity: probeBrain },
    });

    try {
      const sess = store.createSession('蒸馏预筛与省流挂挡');

      // 1) Short greeting (< 12 chars, no memory keyword): skipped distill + eco effort ('low' or 'medium')
      await loop.startChat({ sessionId: sess.id, text: '早上好呀！' });
      await waitLoopIdle(loop, sess.id);
      expect(distillCalls).toBe(0);
      expect(['low', 'medium']).toContain(observedEfforts.at(-1)?.effort as string);

      // 2) Point-to-Grow UI tweak (even > 12 chars): skipped distill + keeps global 'high' effort
      await loop.startChat({
        sessionId: sess.id,
        text: '请把这个卡片的主标题字重调整为 650 并优化内边距呼吸感',
        pointTarget: { moduleId: 'hero_card', title: '主视觉卡' },
      });
      await waitLoopIdle(loop, sess.id);
      expect(distillCalls).toBe(0);
      expect(observedEfforts.at(-1)?.effort).toBe('high');

      // 3) Short message WITH memory keyword ('记住' / '偏好'): triggers distill!
      await loop.startChat({ sessionId: sess.id, text: '记住我喜欢极简' });
      await waitLoopIdle(loop, sess.id);
      expect(distillCalls).toBe(1);
    } finally {
      await loop.dispose();
      snapshots.close();
      realMemory.close();
      store.close();
    }
  });
});

describe('4. Seamless 429 / Quota Failover with Atomic Snapshot Rollback & L1 Memory Continuity', () => {
  test('rolls back half-written dirty files when primary hits 429, seamlessly fails over to backup provider with L1 history, and suppresses premature error event', async () => {
    expect(isFailoverEligibleError('HTTP 429 Too Many Requests')).toBe(true);
    expect(isFailoverEligibleError('Error: RESOURCE_EXHAUSTED: quota exceeded')).toBe(true);
    expect(isFailoverEligibleError('当前账号额度已超限，请稍后重试')).toBe(true);
    expect(isFailoverEligibleError('SyntaxError: Unexpected token }')).toBe(false);

    const ws = makeWorkspace('baijing-failover-429-');
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const agents = createAgentStore(store.paths);
    const tools = createTools(store.paths);

    // Enable Antigravity (primary) + Codex (backup 1) + OpenAI (backup 2)
    store.upsertProvider({ id: BUILTIN_PROVIDER_IDS.antigravity, enabled: true, priority: 1 });
    store.upsertProvider({ id: BUILTIN_PROVIDER_IDS.codex, enabled: true, priority: 2 });
    store.updateConfig({ activeProviderId: BUILTIN_PROVIDER_IDS.antigravity });

    const dirtyModulePath = join(ws, 'grow', 'ui', 'src', 'modules', 'DirtyHalfWritten.tsx');
    const mainTsxPath = join(ws, 'grow', 'ui', 'src', 'main.tsx');

    let primaryCalls = 0;
    let backupSawDirtyFile = true;
    let backupSawCorruptedMain = true;
    let backupReceivedSystemCtx = '';

    const primary429Brain: BrainAdapter = {
      id: 'antigravity',
      label: 'Antigravity Primary',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt() {
        primaryCalls += 1;
        // Simulate writing half-finished dirty files before hitting 429 rate limit mid-turn!
        writeFileSync(dirtyModulePath, 'export const BROKEN = ;\n', 'utf8');
        writeFileSync(mainTsxPath, 'CORRUPTED_HALF_WRITE\n', 'utf8');
        yield { type: 'error', message: 'HTTP 429: Resource exhausted (rate_limit_exceeded)' };
      },
    };

    const codexBackupBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'Codex Backup',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        backupSawDirtyFile = existsSync(dirtyModulePath);
        backupSawCorruptedMain = readFileSync(mainTsxPath, 'utf8').includes('CORRUPTED_HALF_WRITE');
        backupReceivedSystemCtx = input.systemContext;
        yield { type: 'delta', text: '备用通道 Codex 已无缝接力完成回答' };
        yield { type: 'done', fullText: '备用通道 Codex 已无缝接力完成回答' };
      },
    };

    const events: Array<Record<string, unknown>> = [];
    const logs: Array<{ subsystem: string; level: string; message: string }> = [];

    const loop = createLoop({
      store,
      memory,
      snapshots,
      agents,
      builder: { build: async () => ({ ok: true, buildVersion: 1 }) },
      tools,
      broadcast: (ev) => events.push(ev),
      onEvent: (subsystem, level, message) => logs.push({ subsystem, level, message }),
      providerAdapterOverride: {
        [BUILTIN_PROVIDER_IDS.antigravity]: primary429Brain,
        [BUILTIN_PROVIDER_IDS.codex]: codexBackupBrain,
      },
    });

    try {
      const sess = store.createSession('429 限流无感换班测试');
      memory.addMessage(sess.id, 'user', '上一轮历史暗号：白境瓷白-8848');
      memory.addMessage(sess.id, 'assistant', '已记住暗号白境瓷白-8848');

      await loop.startChat({
        sessionId: sess.id,
        text: '请继续根据刚才的暗号推进任务',
      });
      await waitLoopIdle(loop, sess.id);

      expect(primaryCalls).toBe(1);
      // 1) Half-written dirty files MUST be rolled back cleanly BEFORE backup channel runs
      expect(backupSawDirtyFile).toBe(false);
      expect(backupSawCorruptedMain).toBe(false);
      expect(existsSync(dirtyModulePath)).toBe(false);
      expect(readFileSync(mainTsxPath, 'utf8')).toBe('export const CLEAN_MAIN = 1;\n');

      // 2) Backup channel received L1 cross-brain continuity history & switch notice
      expect(backupReceivedSystemCtx).toContain('白境瓷白-8848');
      expect(backupReceivedSystemCtx).toContain('Antigravity CLI');

      // 3) No premature chat:error broadcast; chat:done succeeded on Codex backup with fallbackFrom & warning log
      expect(events.some((e) => e.type === 'chat:error')).toBe(false);
      const doneEv = events.find((e) => e.type === 'chat:done' && e.sessionId === sess.id);
      expect(doneEv).toBeTruthy();
      expect(doneEv?.providerId).toBe(BUILTIN_PROVIDER_IDS.codex);
      expect(doneEv?.fullText).toBe('备用通道 Codex 已无缝接力完成回答');
      expect(String(doneEv?.fallbackFrom ?? '')).toContain(BUILTIN_PROVIDER_IDS.antigravity);
      expect(logs.some((l) => l.subsystem === 'brain' && l.level === 'warn' && l.message.includes('无感换班'))).toBe(true);
    } finally {
      await loop.dispose();
      snapshots.close();
      memory.close();
      store.close();
    }
  });
});

describe('5. Shadow Build 2nd-Attempt Cross-Channel Expert Consultation (heavy_code Failover)', () => {
  test('uses primary channel on heal attempt 1, then automatically switches to heavy_code backup channel on attempt 2 to fix compile errors', async () => {
    const ws = makeWorkspace('baijing-heal-expert-');
    const store = createStore(ws);
    const memory = createMemoryManager(store);
    const snapshots = createSnapshotManager(store.paths);
    const tools = createTools(store.paths);

    // Enable Antigravity (active, vision+ui_frontend), Ollama (low_cost, priority 1), and Codex (heavy_code+vision, priority 2)
    // Attempt 2 must prefer Codex ('heavy_code') over Ollama ('low_cost') even though Ollama has priority 1!
    store.upsertProvider({ id: BUILTIN_PROVIDER_IDS.antigravity, enabled: true });
    store.upsertProvider({ id: BUILTIN_PROVIDER_IDS.ollama, enabled: true, priority: 1 });
    store.upsertProvider({ id: BUILTIN_PROVIDER_IDS.codex, enabled: true, priority: 2 });
    store.updateConfig({ activeProviderId: BUILTIN_PROVIDER_IDS.antigravity });

    const widgetPath = join(ws, 'grow', 'ui', 'src', 'modules', 'BrokenWidget.tsx');
    const callOrder: string[] = [];

    const agyUiBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'Antigravity UI Brain',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        if (!input.userText.includes('校验失败')) {
          callOrder.push('agy:initial');
          writeFileSync(widgetPath, 'export const BrokenWidget = () => <div broken={unknownVar} />;\n', 'utf8');
          yield { type: 'done', fullText: '初版组件已生成' };
          return;
        }
        callOrder.push('agy:heal-attempt-1');
        // Attempt 1 on primary channel still leaves a TS error!
        writeFileSync(widgetPath, 'export const BrokenWidget = () => <div stillBroken={missingSym} />;\n', 'utf8');
        yield { type: 'done', fullText: '尝试修复第 1 次' };
      },
    };

    const ollamaLowCostBrain: BrainAdapter = {
      id: 'openai',
      label: 'Ollama Low Cost',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt() {
        callOrder.push('ollama:should-not-be-picked-over-heavy-code');
        yield { type: 'done', fullText: 'ollama' };
      },
    };

    const codexHeavyBrain: BrainAdapter = {
      id: 'antigravity',
      label: 'Codex Heavy Code Expert',
      isAvailable: async () => ({ ok: true }),
      listModels: async () => [],
      async *prompt(input: BrainPromptInput) {
        callOrder.push('codex:heal-attempt-2');
        expect(input.userText).toContain('TS2304');
        writeFileSync(widgetPath, 'export const BrokenWidget = () => <div>Fixed By Codex Expert</div>;\n', 'utf8');
        yield { type: 'done', fullText: '专家通道已精准修复类型错误' };
      },
    };

    let buildVersion = 0;
    const checkingBuilder = {
      async build(): Promise<BuildResult> {
        buildVersion += 1;
        const code = existsSync(widgetPath) ? readFileSync(widgetPath, 'utf8') : '';
        if (code.includes('unknownVar') || code.includes('missingSym')) {
          return {
            ok: false,
            buildVersion,
            error: 'grow/ui/src/modules/BrokenWidget.tsx(1,42): error TS2304: Cannot find name.',
          };
        }
        return { ok: true, buildVersion };
      },
    };

    const events: Array<Record<string, unknown>> = [];
    const logs: Array<{ subsystem: string; level: string; message: string }> = [];

    const loop = createLoop({
      store,
      memory,
      snapshots,
      builder: checkingBuilder,
      tools,
      broadcast: (ev) => events.push(ev),
      onEvent: (subsystem, level, message) => logs.push({ subsystem, level, message }),
      providerAdapterOverride: {
        [BUILTIN_PROVIDER_IDS.antigravity]: agyUiBrain,
        [BUILTIN_PROVIDER_IDS.ollama]: ollamaLowCostBrain,
        [BUILTIN_PROVIDER_IDS.codex]: codexHeavyBrain,
      },
    });

    try {
      const sess = store.createSession('二次编译跨通道专家会诊');
      await loop.startChat({
        sessionId: sess.id,
        text: '请创建一个数据看板小组件',
        growTarget: { nodeId: 'widget_1', title: '数据看板', kind: 'module' },
      });
      await waitLoopIdle(loop, sess.id);

      expect(callOrder).toEqual(['agy:initial', 'agy:heal-attempt-1', 'codex:heal-attempt-2']);
      expect(readFileSync(widgetPath, 'utf8')).toContain('Fixed By Codex Expert');

      const doneEv = events.find((e) => e.type === 'chat:done' && e.sessionId === sess.id);
      expect(doneEv).toBeTruthy();
      expect(doneEv?.providerId).toBe(BUILTIN_PROVIDER_IDS.codex);
      expect(String(doneEv?.fullText ?? '')).toContain('专家通道已精准修复类型错误');
      expect(events.some((e) => e.type === 'grow:status' && e.phase === 'done')).toBe(true);
      expect(logs.some((l) => l.message.includes('第 2 次自愈已自动切换至专家通道'))).toBe(true);
    } finally {
      await loop.dispose();
      snapshots.close();
      memory.close();
      store.close();
    }
  });

  test('windowsHide iron rule: every spawn / Bun.spawn in antigravity.ts, acp-generic.ts, providers.ts, and loop.ts sets windowsHide: true', () => {
    const targets = [
      resolve(import.meta.dir, '../grow/brains/antigravity.ts'),
      resolve(import.meta.dir, '../grow/brains/acp-generic.ts'),
      resolve(import.meta.dir, './providers.ts'),
      resolve(import.meta.dir, './loop.ts'),
    ];
    const spawnRe = /(?<![.\w$])(?:Bun\.spawnSync|Bun\.spawn|spawnSync|spawn|execFileSync|execFile)\s*\(/g;
    let count = 0;
    for (const file of targets) {
      const src = readFileSync(file, 'utf8');
      expect(src).not.toMatch(/\bcmd(?:\.exe)?\s+\/c\b/i);
      spawnRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = spawnRe.exec(src)) !== null) {
        count += 1;
        expect(src.slice(m.index, m.index + 320)).toMatch(/\bwindowsHide\s*:\s*true\b/);
      }
    }
    expect(count).toBeGreaterThanOrEqual(5);
  });
});
