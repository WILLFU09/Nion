import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_AGENTS, createAgentStore, parseAgentCronToJobSchedule, type AgentProfile } from './agents';
import { isSafeInlineMime, MAX_AVATAR_BYTES, type BlobMeta } from './blobs';
import { startCoreServer } from './index';
import { BUILTIN_PROVIDER_IDS } from './providers';
import { createScheduler, type JobRunRecord, type ScheduledJob } from './scheduler';
import { resolveWorkspacePaths } from './store';

const TOKEN = 'stage2-local-test-token';
const PROVIDER_KEY = 'stage2-synthetic-api-key';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=', 'base64');
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const WEBP = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');

type TestApp = ReturnType<typeof startCoreServer>;
type HttpCall = (path: string, method?: string, body?: unknown) => Promise<Response>;
type PublicAgent = AgentProfile & {
  memoryCount: number;
  scheduleJobStatus: ScheduledJob['status'] | null;
  bindingStatus: 'ready' | 'fallback' | 'unavailable';
};
type PromptObservation = {
  system: string;
  model: string;
  effort: string;
  providerId: string;
  readOnly: boolean;
  brainSession: string;
  memorySearchVisible: boolean;
  foreignSearchOk: boolean;
  userText: string;
};
type CoreEvent = {
  type: string;
  turnId?: string;
  fullText?: string;
  fallbackFrom?: string;
  agentId?: string;
  message?: string;
};

const MOCK_OPENAI_ADAPTER = `
export function createOpenAIBrain(ctx) {
  const waiting = new Map();
  return {
    id: 'openai',
    label: 'Stage 2 mock',
    isAvailable: async () => ({ ok: Boolean(ctx.getConfig().openaiApiKey), reason: 'No key' }),
    listModels: async () => [],
    async *prompt(input) {
      let userText = input.userText;
      if (userText === '等待引导') {
        const next = new Promise((resolve) => {
          waiting.set(input.sessionId, resolve);
          input.signal.addEventListener('abort', () => resolve(''), { once: true });
        });
        yield { type: 'delta', text: '正在等待' };
        userText = await next;
        waiting.delete(input.sessionId);
        if (input.signal.aborted) return;
      }
      const foreign = await ctx.tools.execute('memory_search', { query: 'capsule', scopeKey: 'bot:b' });
      const fullText = JSON.stringify({
        system: input.systemContext, model: input.model, effort: input.effort,
        providerId: ctx.getConfig().providerId, readOnly: Boolean(input.readOnly),
        brainSession: input.sessionId, userText,
        memorySearchVisible: ctx.tools.definitions().some((item) => item.name === 'memory_search'),
        foreignSearchOk: foreign.ok,
      });
      yield { type: 'done', fullText };
    },
    async steer(id, text) {
      const resolve = waiting.get(id);
      if (!resolve) return false;
      resolve(text);
      return true;
    },
  };
}
`;

async function withCore(run: (app: TestApp, call: HttpCall) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'baijing-agents-stage2-'));
  const brainsDir = join(dir, 'grow', 'brains');
  mkdirSync(brainsDir, { recursive: true });
  writeFileSync(join(brainsDir, 'openai.ts'), MOCK_OPENAI_ADAPTER);
  const app = startCoreServer({ port: 0, token: TOKEN, workspaceDir: dir, skipBootBuild: true, skipWarmup: true, skipScheduler: true });
  const call: HttpCall = (path, method = 'GET', body) => fetch(`http://127.0.0.1:${app.port}${path}`, {
    method,
    headers: { 'x-baijing-token': TOKEN, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    await app.bootReady;
    await run(app, call);
  } finally {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function readJson<T>(response: Response, status = 200): Promise<T> {
  const payload = await response.json();
  expect(response.status).toBe(status);
  return payload as T;
}

async function readAgent(response: Response): Promise<PublicAgent> {
  const payload = await readJson<{ ok: boolean; agent: PublicAgent }>(response);
  expect(payload.ok).toBe(true);
  return payload.agent;
}

function mockProvider(app: TestApp, id: string, model: string) {
  return app.store.upsertProvider({
    id, name: id, kind: 'openai_compat', apiKey: PROVIDER_KEY,
    defaultModel: model, models: [{ id: model, label: model }],
  }).provider;
}

async function collectEvents(app: TestApp) {
  const socket = new WebSocket(`ws://127.0.0.1:${app.port}/ws?token=${TOKEN}`);
  const events: CoreEvent[] = [];
  socket.onmessage = (event) => events.push(JSON.parse(event.data) as CoreEvent);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error('测试 WebSocket 未连接'));
  });
  return {
    events,
    close: () => socket.close(),
    async waitFor(type: string, turnId?: string): Promise<CoreEvent> {
      const deadline = Date.now() + 1800;
      do {
        const found = events.find((entry) => entry.type === type && (turnId === undefined || entry.turnId === turnId));
        if (found) return found;
        const failed = events.find((entry) => entry.type === 'chat:error' && entry.turnId === turnId);
        if (failed) throw new Error(failed.message);
        await Bun.sleep(5);
      } while (Date.now() < deadline);
      throw new Error(`未收到 ${type}，对话轮次 ${turnId ?? ''}`);
    },
  };
}

describe('阶段 2 Bot 后端', () => {
  test('迁移旧版角色，保留人设并清除不安全的头像地址，空绑定可以持久化', () => {
    const dir = mkdtempSync(join(tmpdir(), 'baijing-agent-migration-'));
    const paths = resolveWorkspacePaths(dir);
    try {
      expect(BUILTIN_AGENTS.map((agent) => agent.id)).toEqual(['builder']);
      expect(BUILTIN_AGENTS[0]!.name).toBe('我的 Bot');
      expect(BUILTIN_AGENTS[0]!.brain).toBe('antigravity');
      const legacy = {
        id: 'legacy',
        name: '照旧名称',
        role: '照旧职责',
        description: '旧简介',
        brain: 'anthropic',
        model: 'legacy-model',
        systemPrompt: '旧人设',
        enabled: false,
        builtin: false,
      };
      writeFileSync(paths.agentsConfigPath, JSON.stringify({
        version: 1,
        agents: [{ ...legacy, avatarBlobUrl: 'data:image/png;base64,AA==' }],
      }));
      const store = createAgentStore(paths);
      expect(store.get(legacy.id)).toMatchObject({
        ...legacy,
        providerId: BUILTIN_PROVIDER_IDS.anthropic,
        tagline: legacy.description,
        memoryScopeKey: 'bot:legacy',
        memoryIsolated: true,
        avatarKind: 'animated_robot',
        breathingMotion: true,
        capabilities: { canvasGrow: false, memorySearch: true, scheduledCheck: false },
        schedule: { enabled: false, cron: '0 9 * * *', label: '每天 09:00', prompt: '' },
      });
      expect(store.get(legacy.id)?.avatarBlobUrl).toBeUndefined();
      expect(JSON.parse(readFileSync(paths.agentsConfigPath, 'utf8')).version).toBe(3);

      // v2 -> v3 单 Bot 收敛迁移：清理未改动的旧预设，无损保留深度定制过的角色，并将未改名的 builder 升级为「我的 Bot」
      const v2Dir = mkdtempSync(join(tmpdir(), 'baijing-agent-v2-upgrade-'));
      try {
        const v2Paths = resolveWorkspacePaths(v2Dir);
        writeFileSync(v2Paths.agentsConfigPath, JSON.stringify({
          version: 2,
          agents: [
            { id: 'architect', name: '规划 Bot', role: '构思', description: '构思', brain: 'antigravity', model: 'm1', systemPrompt: 'p', enabled: true, builtin: true },
            { id: 'builder', name: '造物 Bot', role: '白板实时生长', tagline: '白板实时生长 · 专属造物伙伴', description: '白板实时生长', brain: 'antigravity', model: 'gemini-4-neon-high', systemPrompt: 'p', enabled: true, builtin: true },
            { id: 'critic', name: '我的毒舌顾问', role: '挑刺', description: '挑刺', brain: 'antigravity', model: 'm2', systemPrompt: '自定义', enabled: true, builtin: true },
            { id: 'researcher', name: '资料与情报分析员', role: '情报', description: '情报', brain: 'antigravity', model: 'm3', systemPrompt: 'p', enabled: false, builtin: true },
            { id: 'custom_bot', name: '财务助手', role: '财务', description: '财务', brain: 'openai', model: 'gpt-4.1', systemPrompt: '自定义', enabled: true, builtin: false },
          ],
        }));
        const upgraded = createAgentStore(v2Paths).list();
        expect(upgraded.map((a) => a.id)).toEqual(['builder', 'critic', 'custom_bot']);
        expect(upgraded[0]).toMatchObject({ id: 'builder', name: '我的 Bot', tagline: '白板实时生长 · 专属 AI 伙伴', builtin: true });
        expect(upgraded[1]).toMatchObject({ id: 'critic', name: '我的毒舌顾问', builtin: false });
        expect(upgraded[2]).toMatchObject({ id: 'custom_bot', name: '财务助手', builtin: false });
        expect(JSON.parse(readFileSync(v2Paths.agentsConfigPath, 'utf8')).version).toBe(3);
      } finally {
        rmSync(v2Dir, { recursive: true, force: true });
      }
      expect(() => store.create({
        name: '头像', systemPrompt: '人设', avatarBlobUrl: 'https://example.org/avatar.png',
      })).toThrow('头像地址');
      expect(() => store.update(legacy.id, { avatarBlobUrl: '/api/blobs/' + '0'.repeat(64) + '\n' })).toThrow('头像地址');

      store.update(legacy.id, {
        avatarBlobUrl: '/api/blobs/' + '0'.repeat(64),
        fallbackProviderId: BUILTIN_PROVIDER_IDS.openai,
        fallbackModel: '备用模型',
        effort: 'xhigh',
        schedule: { jobId: 'old-job' },
      });
      store.update(legacy.id, {
        avatarBlobUrl: '', fallbackProviderId: '', fallbackModel: '', effort: '', providerId: '', schedule: { jobId: '' },
      });
      const cleared = createAgentStore(paths).get(legacy.id)!;
      expect([
        cleared.avatarBlobUrl, cleared.fallbackProviderId, cleared.fallbackModel, cleared.effort,
        cleared.providerId, cleared.schedule.jobId,
      ]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
      expect(parseAgentCronToJobSchedule(' 05  9 * * * ')).toEqual({
        schedule: { kind: 'daily', time: '09:05' }, label: '每天 09:05', normalizedCron: '5 9 * * *',
      });
      expect(parseAgentCronToJobSchedule('*/015 * * * *').schedule).toEqual({ kind: 'interval', everyMinutes: 15 });
      expect(() => parseAgentCronToJobSchedule('0 24 * * *')).toThrow('小时');
      expect(() => parseAgentCronToJobSchedule('*/0 * * * *')).toThrow('间隔');
      expect(() => parseAgentCronToJobSchedule('* * * * 1')).toThrow('仅支持');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('头像 HTTP 校验、SVG 下载保护与头像垃圾回收引用', async () => {
    await withCore(async (app, call) => {
      const png = app.blobs.put(PNG, 'image/png', 'avatar.png');
      const gif = app.blobs.put(GIF, 'image/gif', 'avatar.gif');
      const webp = app.blobs.put(WEBP, 'image/webp', 'avatar.webp');
      const oversized = app.blobs.put(Buffer.concat([PNG, Buffer.alloc(MAX_AVATAR_BYTES)]), 'image/png', 'too-big.png');
      const svg = app.blobs.put(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml', 'avatar.svg');
      const html = app.blobs.put(Buffer.from('<!doctype html><title>Test</title>'), 'text/html', 'avatar.html');

      const agent = await readAgent(await call('/api/agents', 'POST', { id: 'avatar', name: '头像 Bot', systemPrompt: '人设', avatarBlobUrl: png.url }));
      expect(agent.avatarBlobUrl).toBe(png.url);
      for (const blob of [gif, webp]) {
        const updated = await readAgent(await call('/api/agents/avatar', 'PUT', { avatarBlobUrl: blob.url }));
        expect(updated.avatarBlobUrl).toBe(blob.url);
      }
      for (const url of [oversized.url, svg.url, html.url, '/api/blobs/' + '0'.repeat(64), 'data:image/png;base64,AA==', 'https://example.org/avatar.png']) {
        const error = await readJson<{ ok: boolean; error: string }>(await call('/api/agents/avatar', 'PATCH', { avatarBlobUrl: url }), 400);
        expect(error.error).toContain('头像');
      }
      expect(isSafeInlineMime('image/svg+xml')).toBe(false);
      const svgDownload = await call(svg.url);
      expect(svgDownload.headers.get('content-type')).toBe('application/octet-stream');
      expect(svgDownload.headers.get('content-disposition')).toStartWith('attachment');
      await svgDownload.arrayBuffer();
      expect(app.blobs.gc({ minAgeMs: 0 }).referenced).toBe(1);
      expect(app.blobs.getMeta(webp.hash)?.url).toBe(webp.url);
      expect(app.blobs.getMeta(gif.hash)).toBeNull();
      await readAgent(await call('/api/agents/avatar', 'PATCH', { avatarBlobUrl: '' }));
      expect(app.blobs.gc({ minAgeMs: 0 }).deleted).toBe(1);
    });
  });

  test('Bot 胶囊按 ID 隔离，兼容带 Bot 键的旧胶囊且返回真实数量', async () => {
    await withCore(async (app, call) => {
      for (const id of ['a', 'b']) {
        await readAgent(await call('/api/agents', 'POST', { id, name: id, systemPrompt: '人设' }));
        const inserted = await readJson<{ capsule: { scopeType: string; scopeKey: string } }>(
          await call('/api/memory/capsules', 'POST', { scopeType: 'bot', scopeKey: `bot:${id}`, title: 'capsule', content: `capsule ${id}` }),
        );
        expect(inserted.capsule).toMatchObject({ scopeType: 'bot', scopeKey: `bot:${id}` });
      }
      app.memory.upsertCapsule({ scopeType: 'space', scopeKey: 'bot:a', title: 'legacy capsule', content: 'capsule legacy alpha' });
      app.memory.upsertCapsule({ scopeType: 'space', scopeKey: 'a', title: 'shared', content: 'capsule shared' });
      const scoped = app.memory.getScopedMemories(['bot:a']);
      expect(scoped.map((capsule) => capsule.scopeKey)).toEqual(['bot:a', 'bot:a']);
      expect(app.memory.listCapsules({ scopeKey: 'bot:b' }).map((capsule) => capsule.scopeType)).toEqual(['bot']);
      const typed = await readJson<{ capsules: { scopeType: string; scopeKey: string }[] }>(await call('/api/memory/capsules?scopeType=bot&scopeKey=bot%3Aa'));
      expect(typed.capsules).toHaveLength(1);
      expect(typed.capsules[0]).toMatchObject({ scopeType: 'bot', scopeKey: 'bot:a' });
      const search = await app.memory.toolMemorySearch({ query: 'capsule', scopeKey: 'bot:b' });
      expect(search.hits.map((hit) => hit.content)).toEqual(['capsule b']);
      const list = await readJson<{ agents: PublicAgent[] }>(await call('/api/agents'));
      expect(list.agents.find((agent) => agent.id === 'a')?.memoryCount).toBe(2);
      expect(list.agents.find((agent) => agent.id === 'b')?.memoryCount).toBe(1);
    });
  });

  test('HTTP 聊天与引导使用 Bot 人设、主备模型和隔离记忆，并允许显式覆盖', async () => {
    await withCore(async (app, call) => {
      const primary = mockProvider(app, 'chat-primary', 'primary-model');
      const fallback = mockProvider(app, 'chat-fallback', 'fallback-model');
      await readAgent(await call('/api/agents', 'POST', {
        id: 'a', name: '甲 Bot', tagline: '甲副标', role: '甲职责', systemPrompt: '甲独立指令',
        providerId: primary.id, model: 'primary-model', effort: 'medium',
        fallbackProviderId: fallback.id, fallbackModel: 'fallback-model',
      }));
      app.memory.upsertCapsule({ scopeType: 'bot', scopeKey: 'bot:a', title: '甲胶囊', content: '仅甲可见' });
      app.memory.upsertCapsule({ scopeType: 'bot', scopeKey: 'bot:b', title: '乙胶囊', content: '乙的私有记忆' });
      app.memory.upsertCapsule({ scopeType: 'space', scopeKey: 'shared', title: '空间胶囊', content: '空间共享内容' });
      const sid = app.store.createSession('共用可见对话').id;
      const sidOld = app.store.createSession('历史召回').id;
      app.memory.addMessage(sidOld, 'assistant', 'cobalt 甲可召回历史', { agentId: 'a' });
      app.memory.addMessage(sid, 'assistant', 'cobalt 乙私有对话', { agentId: 'b' });

      const events = await collectEvents(app);
      try {
        const initial = await readJson<{ turnId: string }>(await call('/api/chat', 'POST', {
          sessionId: sid, agentId: 'a', text: 'cobalt',
          wiredContext: { scopeKeys: ['bot:b', 'space:shared'] },
        }));
        const first = await events.waitFor('chat:done', initial.turnId);
        const observed = JSON.parse(first.fullText!) as PromptObservation;
        expect(observed).toMatchObject({
          model: 'primary-model', effort: 'medium', providerId: primary.id, readOnly: true,
          memorySearchVisible: true, foreignSearchOk: false,
        });
        for (const marker of ['## 专属 Bot 人设（甲 Bot）', '甲副标', '甲职责', '甲独立指令', '白板只读约束', '仅甲可见', '甲可召回历史']) {
          expect(observed.system).toContain(marker);
        }
        for (const marker of ['乙的私有记忆', '乙私有对话', '空间共享内容']) expect(observed.system).not.toContain(marker);

        app.store.upsertProvider({ id: primary.id, enabled: false, kind: 'openai_compat' });
        const updated = await readAgent(await call('/api/agents/a', 'PATCH', { capabilities: { memorySearch: false }, memoryIsolated: false }));
        expect(updated.bindingStatus).toBe('fallback');
        const guided = await readJson<{ turnId: string; messageId: string }>(await call('/api/chat/steer', 'POST', {
          sessionId: sid, agentId: 'a', text: 'cobalt again',
          wiredContext: { scopeKeys: ['space:shared', 'bot:b'] },
        }));
        const done = await events.waitFor('chat:done', guided.turnId);
        expect(done.fallbackFrom).toBe(`${primary.id}:primary-model`);
        expect(app.store.listMessages(sid).find((message) => message.id === guided.messageId)?.meta)
          .toMatchObject({ agentId: 'a', providerId: fallback.id, fallbackFrom: done.fallbackFrom });
        const guidedObservation = JSON.parse(done.fullText!) as PromptObservation;
        expect(guidedObservation).toMatchObject({
          model: 'fallback-model', providerId: fallback.id, memorySearchVisible: false, foreignSearchOk: false,
        });
        expect(guidedObservation.system).toContain('空间共享内容');
        expect(guidedObservation.system).toContain('仅甲可见');
        expect(guidedObservation.system).not.toMatch(/^## 相关历史回忆/m);
        expect(guidedObservation.system).not.toContain('乙的私有记忆');
        expect(events.events.some((entry) => entry.type === 'chat:recall' && entry.turnId === guided.turnId)).toBe(false);

        const asked = await readJson<{ text: string; providerId: string; fallbackFrom?: string }>(await call('/api/brain/ask', 'POST', {
          agentId: 'a', prompt: '只读询问', providerId: fallback.id, model: 'explicit-model', effort: 'xhigh',
        }));
        expect(asked.providerId).toBe(fallback.id);
        expect(asked.fallbackFrom).toBeUndefined();
        const askObservation = JSON.parse(asked.text) as PromptObservation;
        expect(askObservation).toMatchObject({ readOnly: true, model: 'explicit-model', effort: 'xhigh' });
        expect(askObservation.system).toContain('仅甲可见');
        expect(askObservation.system).not.toContain('乙的私有记忆');
        const missing = await readJson<{ error: string }>(await call('/api/chat', 'POST', { agentId: 'missing', text: '不存在' }), 400);
        expect(missing.error).toContain('找不到指定的 Bot');
      } finally {
        events.close();
      }
    });
  });

  test('串流中的引导继续使用同一 Bot，换 Bot 时开启隔离的模型会话', async () => {
    await withCore(async (app, call) => {
      const provider = mockProvider(app, 'streaming', 'stream-model');
      for (const id of ['a', 'b']) {
        await readAgent(await call('/api/agents', 'POST', {
          id, name: id, systemPrompt: `${id} 系统指令`, providerId: provider.id, model: 'stream-model',
        }));
      }
      const events = await collectEvents(app);
      const sessionId = app.store.createSession('引导').id;
      try {
        const original = await readJson<{ turnId: string }>(await call('/api/chat', 'POST', { sessionId, agentId: 'a', text: '等待引导' }));
        await events.waitFor('chat:delta', original.turnId);
        const guide = await readJson<{ turnId: string }>(await call('/api/chat/steer', 'POST', { sessionId, agentId: 'a', text: '继续完成' }));
        expect(guide.turnId).toBe(original.turnId);
        const continued = JSON.parse((await events.waitFor('chat:done', guide.turnId)).fullText!) as PromptObservation;
        expect(continued.userText).toBe('继续完成');

        const hold = await readJson<{ turnId: string }>(await call('/api/chat', 'POST', { sessionId, agentId: 'a', text: '等待引导' }));
        await events.waitFor('chat:delta', hold.turnId);
        const switched = await readJson<{ turnId: string }>(await call('/api/chat/steer', 'POST', { sessionId, agentId: 'b', text: '换 Bot' }));
        expect(switched.turnId).not.toBe(hold.turnId);
        const next = JSON.parse((await events.waitFor('chat:done', switched.turnId)).fullText!) as PromptObservation;
        expect(next.brainSession).not.toBe(continued.brainSession);
        expect(next.system).toContain('b 系统指令');
        expect(next.system).not.toContain('继续完成');
      } finally {
        events.close();
      }
    });
  });

  test('旧 jobs SQLite 自动加列，关联变更撤销授权，删除中止任务且不留下运行记录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'baijing-old-jobs-'));
    const paths = resolveWorkspacePaths(dir);
    let signal: AbortSignal | undefined;
    const deps = {
      isChatBusy: () => false,
      broadcast() {},
      runBrainPrompt: ({ signal: activeSignal }: { signal: AbortSignal }) => {
        signal = activeSignal;
        return new Promise<string>((resolve) => activeSignal.addEventListener('abort', () => resolve('已取消'), { once: true }));
      },
    };
    const original = createScheduler(paths, deps);
    const legacy = original.createJob({ title: '旧提醒', actionKind: 'notify', schedule: { kind: 'daily', time: '09:00' } });
    original.stop();
    const legacyDb = new Database(paths.jobsDbPath);
    legacyDb.exec('DROP INDEX idx_jobs_agent; ALTER TABLE jobs DROP COLUMN agent_id');
    legacyDb.close();

    const migrated = createScheduler(paths, deps);
    try {
      expect(migrated.get(legacy.id)?.status).toBe('pending_approval');
      expect(migrated.get(legacy.id)?.agentId).toBeUndefined();
      const job = migrated.createJob({
        title: '巡检', actionKind: 'brain_prompt', prompt: '读取', schedule: { kind: 'daily', time: '09:00' }, agentId: 'a',
      });
      expect(migrated.findByAgent('a').map((item) => item.id)).toEqual([job.id]);
      migrated.approveJob(job.id);
      expect(migrated.updateJob(job.id, { agentId: 'b' })).toMatchObject({ status: 'pending_approval', agentId: 'b' });
      expect(migrated.findByAgent('a')).toHaveLength(0);
      migrated.approveJob(job.id);
      const running = migrated.runJobNow(job.id);
      expect(signal?.aborted).toBe(false);
      expect(migrated.deleteByAgent('b')).toBe(1);
      expect(signal?.aborted).toBe(true);
      expect((await running).status).toBe('skipped');
      expect(migrated.listRuns(job.id)).toHaveLength(0);
      expect(migrated.findByAgent('b')).toHaveLength(0);
    } finally {
      migrated.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('工坊巡检可授权执行、修改、暂停、复制及清理，原定时任务仍需审批', async () => {
    await withCore(async (app, call) => {
      const provider = mockProvider(app, 'scheduled-test', 'scheduled-model');
      const agent = await readAgent(await call('/api/agents', 'POST', {
        id: 'scheduled', name: '巡检员', systemPrompt: '巡检专属人设', providerId: provider.id, model: 'scheduled-model',
        capabilities: { scheduledCheck: true }, schedule: { enabled: true, cron: '00 08 * * *' },
      }));
      const jobId = agent.schedule.jobId!;
      expect(agent.schedule).toMatchObject({ jobId, cron: '0 8 * * *', label: '每天 08:00' });
      expect(agent.scheduleJobStatus).toBe('active');
      expect(app.scheduler.get(jobId)).toMatchObject({ agentId: agent.id, status: 'active', actionKind: 'brain_prompt' });
      app.memory.upsertCapsule({ scopeType: 'bot', scopeKey: 'bot:scheduled', title: '巡检胶囊', content: '独立巡检内容' });
      const result = await readJson<{ run: JobRunRecord }>(await call(`/api/jobs/${jobId}/run`, 'POST'));
      expect(result.run.status).toBe('ok');
      const observation = JSON.parse(result.run.output!) as PromptObservation;
      expect(observation).toMatchObject({ readOnly: true, model: 'scheduled-model', providerId: provider.id });
      expect(observation.system).toContain('巡检专属人设');
      expect(observation.system).toContain('独立巡检内容');
      expect(observation.userText).toContain('执行一次只读定时巡检');

      const invalid = await readJson<{ error: string }>(await call('/api/agents/scheduled', 'PATCH', { schedule: { cron: '*/1 * * * *' } }), 400);
      expect(invalid.error).toContain('间隔分钟数');
      expect(app.agents.get(agent.id)?.schedule.cron).toBe('0 8 * * *');
      const edited = await readAgent(await call('/api/agents/scheduled', 'PUT', { schedule: { cron: '*/15 * * * *' } }));
      expect(edited.schedule.jobId).toBe(jobId);
      expect(app.scheduler.get(jobId)).toMatchObject({ status: 'active', schedule: { kind: 'interval', everyMinutes: 15 } });
      const duplicate = await readAgent(await call('/api/agents/scheduled/duplicate', 'POST', { overrideName: '第二巡检员' }));
      expect(duplicate).toMatchObject({
        name: '第二巡检员', builtin: false, enabled: true, providerId: provider.id,
        memoryScopeKey: `bot:${duplicate.id}`, memoryCount: 0, scheduleJobStatus: null,
      });
      expect(duplicate.schedule).toMatchObject({ enabled: false, cron: edited.schedule.cron });
      expect(duplicate.schedule.jobId).toBeUndefined();
      const disabled = await readAgent(await call('/api/agents/scheduled', 'PATCH', { schedule: { enabled: false } }));
      expect(disabled.schedule.jobId).toBe(jobId);
      expect(disabled.scheduleJobStatus).toBe('paused');

      const ordinary = await readJson<{ job: ScheduledJob }>(await call('/api/jobs', 'POST', {
        title: '独立任务', actionKind: 'brain_prompt', prompt: '检查', agentId: agent.id,
        schedule: { kind: 'daily', time: '11:00' },
      }));
      expect(ordinary.job.status).toBe('pending_approval');
      await readJson(await call(`/api/jobs/${ordinary.job.id}/run`, 'POST'), 400);
      await readJson(await call(`/api/jobs/${ordinary.job.id}/pause`, 'POST'));
      await readJson(await call(`/api/jobs/${ordinary.job.id}/run`, 'POST'), 400);
      await readJson(await call('/api/agents/scheduled', 'PATCH', { schedule: { jobId: ordinary.job.id } }), 400);
      expect((await readJson<{ deleted: boolean }>(await call('/api/agents/scheduled', 'DELETE'))).deleted).toBe(true);
      expect(app.scheduler.findByAgent(agent.id)).toHaveLength(0);

      const builtIn = await readAgent(await call('/api/agents/builder', 'PATCH', { name: '已修改', capabilities: { scheduledCheck: true }, schedule: { enabled: true } }));
      const protectedResult = await readJson<{ protected: boolean; deleted: boolean; agent: PublicAgent }>(await call('/api/agents/builder', 'DELETE'));
      expect(protectedResult).toMatchObject({ protected: true, deleted: false, agent: { name: '已修改', enabled: true } });
      const reset = await readJson<{ reset: boolean; agent: PublicAgent }>(await call('/api/agents/builder?reset=1', 'DELETE'));
      expect(reset).toMatchObject({ reset: true, agent: { name: '我的 Bot', schedule: { enabled: false } } });
      expect(app.scheduler.get(builtIn.schedule.jobId!)).toBeNull();
    });
  });

  test('AI 头像接通真实 HTTP 接口，失败可读且只接收安全光栅图片', async () => {
    await withCore(async (app, call) => {
      const missing = await readJson<{ code: string; hint: string }>(await call('/api/agents/builder/generate-avatar', 'POST'), 422);
      expect(missing.code).toBe('IMAGE_PROVIDER_NOT_CONFIGURED');
      expect(missing.hint).toContain('供应商与模型');
      await readJson(await call('/api/agents/missing/generate-avatar', 'POST'), 404);

      const requests: { path: string; authorization: string | null; body: unknown }[] = [];
      let payload: unknown = { data: [{ b64_json: PNG.toString('base64') }] };
      let upstreamStatus = 200;
      const upstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          requests.push({ path: new URL(request.url).pathname, authorization: request.headers.get('authorization'), body: await request.json() });
          return Response.json(payload, { status: upstreamStatus });
        },
      });
      const events = await collectEvents(app);
      try {
        const avatarProvider = app.store.upsertProvider({
          id: 'local-image', name: '本机图像', kind: 'openai_compat',
          baseUrl: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
        }).provider;
        app.agents.update('builder', { providerId: avatarProvider.id });
        const generated = await readJson<{ agent: PublicAgent; blob: BlobMeta; avatarBlobUrl: string }>(
          await call('/api/agents/builder/generate-avatar', 'POST', { prompt: '机器人花园', style: '纸艺' }),
        );
        expect(requests[0]).toMatchObject({
          path: '/v1/images/generations', authorization: null,
          body: { model: 'gpt-image-1', size: '1024x1024', response_format: 'b64_json' },
        });
        expect((requests[0]!.body as { prompt: string }).prompt).toContain('纸艺');
        expect(generated.agent).toMatchObject({ avatarKind: 'ai_generated', avatarBlobUrl: generated.blob.url });
        expect(generated.avatarBlobUrl).toBe(generated.blob.url);
        expect(generated.blob.mimeType).toBe('image/png');
        expect(Buffer.from(await (await call(generated.blob.url)).arrayBuffer())).toEqual(PNG);
        expect((await events.waitFor('agents:updated')).agentId).toBe('builder');

        app.store.upsertProvider({ id: avatarProvider.id, kind: 'openai_compat', apiKey: PROVIDER_KEY });
        upstreamStatus = 429;
        payload = { error: { message: `模拟额度不足 ${PROVIDER_KEY}` } };
        const upstreamError = await readJson<{ error: string }>(await call('/api/agents/builder/generate-avatar', 'POST'), 502);
        expect(requests[1]?.authorization).toBe(`Bearer ${PROVIDER_KEY}`);
        expect(upstreamError.error).toContain('模拟额度不足');
        expect(upstreamError.error).not.toContain(PROVIDER_KEY);
        expect(upstreamError.error).toContain('[REDACTED]');

        upstreamStatus = 200;
        payload = { data: [{ b64_json: Buffer.from('<html>not an image</html>').toString('base64') }] };
        const wrongFormat = await readJson<{ error: string }>(await call('/api/agents/builder/generate-avatar', 'POST'), 502);
        expect(wrongFormat.error).toContain('有效的 PNG');
        payload = { data: [{ url: 'https://127.0.0.1/avatar.png' }] };
        const privateAddress = await readJson<{ error: string }>(await call('/api/agents/builder/generate-avatar', 'POST'), 502);
        expect(privateAddress.error).toContain('禁止访问内网或回环地址');
        expect(app.agents.get('builder')?.avatarBlobUrl).toBe(generated.avatarBlobUrl);

        const gemini = app.store.upsertProvider({
          id: 'gemini-image', name: 'Gemini 图片', kind: 'gemini_api', apiKey: PROVIDER_KEY,
          baseUrl: `http://127.0.0.1:${upstream.port}/v1beta`,
        }).provider;
        app.agents.update('builder', { providerId: gemini.id });
        payload = { predictions: [{ bytesBase64Encoded: GIF.toString('base64') }] };
        const geminiAvatar = await readJson<{ blob: BlobMeta }>(await call('/api/agents/builder/generate-avatar', 'POST'));
        expect(requests.at(-1)?.path).toBe('/v1beta/models/imagen-3.0-generate-002:predict');
        expect(geminiAvatar.blob.mimeType).toBe('image/gif');
      } finally {
        events.close();
        upstream.stop(true);
      }
    });
  });

  test('AI 头像生成期间同值往返切换（ABA）会作废迟到响应且不覆盖持久化头像', async () => {
    await withCore(async (app, call) => {
      let releaseUpstream!: () => void;
      let upstreamEntered!: () => void;
      const enteredPromise = new Promise<void>((r) => { upstreamEntered = r; });
      const holdPromise = new Promise<void>((r) => { releaseUpstream = r; });

      const upstream = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch() {
          upstreamEntered();
          await holdPromise;
          return Response.json({ data: [{ b64_json: GIF.toString('base64') }] });
        },
      });
      try {
        const avatarProvider = app.store.upsertProvider({
          id: 'aba-image',
          name: 'ABA 图像通道',
          kind: 'openai_compat',
          baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        }).provider;
        const initialBlob = app.blobs.put(PNG, 'image/png', 'initial.png');
        app.agents.update('builder', {
          providerId: avatarProvider.id,
          avatarKind: 'ai_generated',
          avatarBlobUrl: initialBlob.url,
        });

        // 发起 AI 头像生成并等待请求进入上游阻塞
        const lateGenPromise = call('/api/agents/builder/generate-avatar', 'POST', { prompt: '迟到头像' });
        await enteredPromise;

        // 模拟前端在生成期间执行同值往返切换：ai_generated -> custom_media -> ai_generated（不改 preset 和 blob）
        await readJson(await call('/api/agents/builder', 'PATCH', { avatarKind: 'custom_media' }));
        await readJson(await call('/api/agents/builder', 'PATCH', { avatarKind: 'ai_generated' }));

        // 释放上游迟到结果，应因服务端头像变更版本已推进而被 409 拒收
        releaseUpstream();
        const lateRes = await readJson<{ ok: boolean; error: string }>(await lateGenPromise, 409);
        expect(lateRes.ok).toBe(false);
        expect(lateRes.error).toContain('头像已更改');

        // 持久化头像与读取接口必须保持原图不被覆盖
        expect(app.agents.get('builder')?.avatarBlobUrl).toBe(initialBlob.url);
        const fetched = await readJson<{ agent: PublicAgent }>(await call('/api/agents/builder'));
        expect(fetched.agent.avatarBlobUrl).toBe(initialBlob.url);
      } finally {
        releaseUpstream?.();
        upstream.stop(true);
      }
    });
  });

  test('AI 头像免 Key 自动走 Antigravity CLI (Nano Banana) 且产物路径严格受限于会话脑目录', async () => {
    const { resolveAgyGeneratedImagePath } = await import('../grow/brains/antigravity.ts');
    const brainRoot = mkdtempSync(join(tmpdir(), 'baijing-agy-brain-'));
    try {
      const convId = 'conv-12345678-abcd';
      const convDir = join(brainRoot, convId);
      const outsideDir = mkdtempSync(join(tmpdir(), 'baijing-agy-outside-'));
      mkdirSync(convDir, { recursive: true });
      const insideImg = join(convDir, 'avatar.png');
      const outsideImg = join(outsideDir, 'secret.png');
      writeFileSync(insideImg, PNG);
      writeFileSync(outsideImg, PNG);
      try {
        // 恶意回复只指向脑目录外图片时，必须拒绝外部路径并仅返回会话目录内真实文件
        expect(resolveAgyGeneratedImagePath(convId, `路径：${outsideImg}`, brainRoot)).toBe(insideImg);
        // 含非法 conversationId 字符直接拒绝
        expect(resolveAgyGeneratedImagePath('../escape', insideImg, brainRoot)).toBeNull();
        // 删除目录内图片后，即使回复指向外部图片也必须返回 null
        rmSync(insideImg);
        expect(resolveAgyGeneratedImagePath(convId, `路径：${outsideImg}`, brainRoot)).toBeNull();
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(brainRoot, { recursive: true, force: true });
    }

    await withCore(async (app, call) => {
      const agyMockPath = join(app.store.paths.growDir, 'brains', 'antigravity.ts');
      writeFileSync(
        agyMockPath,
        `
        export async function detectAgyPath() { return 'C:\\\\mock\\\\agy.exe'; }
        export async function generateAgyImage(opts) {
          if (opts.prompt.includes('触发失败')) throw new Error('模拟 Nano Banana 限流 ' + '${TOKEN}');
          return {
            bytes: Buffer.from('${PNG.toString('base64')}', 'base64'),
            conversationId: 'conv-mock-123456',
            filePath: 'C:\\\\mock\\\\avatar.png',
          };
        }
        `,
      );
      const generated = await readJson<{ agent: PublicAgent; blob: BlobMeta; avatarBlobUrl: string }>(
        await call('/api/agents/builder/generate-avatar', 'POST', { prompt: '佐助' }),
      );
      expect(generated.agent).toMatchObject({ avatarKind: 'ai_generated', avatarBlobUrl: generated.blob.url });
      expect(generated.blob.mimeType).toBe('image/png');
      expect(Buffer.from(await (await call(generated.blob.url)).arrayBuffer())).toEqual(PNG);

      const failed = await readJson<{ error: string }>(
        await call('/api/agents/builder/generate-avatar', 'POST', { prompt: '触发失败' }),
        502,
      );
      expect(failed.error).toContain('模拟 Nano Banana 限流');
      expect(failed.error).not.toContain(TOKEN);
      expect(failed.error).toContain('[REDACTED]');
    });
  });
});
