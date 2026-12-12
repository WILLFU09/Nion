import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainAdapter } from '../grow/brains/types';
import { createAgentStore } from '../core/agents';
import { createBlobStore } from '../core/blobs';
import type { Builder } from '../core/builder';
import { formatResetCountdown, startCoreServer } from '../core/index';
import { createLoop, estimateTextTokens, type TimelineSegment, type TurnMetrics } from '../core/loop';
import { createMemoryManager } from '../core/memory';
import { createSnapshotManager } from '../core/snapshot';
import { createStore, DEFAULT_FAVORITE_MODELS } from '../core/store';
import { countLineDiff, createTools } from '../core/tools';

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

const EMPTY_REGISTRY = `export interface CanvasModuleDef { id: string; title: string; filePath: string; }
export const modules: CanvasModuleDef[] = [];
`;

function makeTempWorkspace(prefix = 'dabaike-v103-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# v1.0.3 test\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'modules', 'registry.ts'), EMPTY_REGISTRY);
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const version = "v0";\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), 'body { margin: 0; }\n');
  return dir;
}

const stubBuilder = (): Builder => ({
  build: async () => ({ ok: true, buildVersion: 1, durationMs: 4 }),
  startWatcher: () => {},
  stop: () => {},
  recordHeartbeat: () => {},
  getState: () => ({
    buildStatus: 'ok' as const,
    lastBuildError: null,
    buildVersion: 1,
    lastBuildDurationMs: 4,
    quarantinedModules: [],
  }),
});

describe('DABAIKE v1.0.3 Core Integration & Invariants', () => {
  test('countLineDiff, write_file/edit_file (+N -M) reporting & formatResetCountdown', async () => {
    expect(countLineDiff('a\nb\nc', 'a\nb2\nb3\nc')).toEqual({ added: 2, removed: 1 });
    expect(countLineDiff('', 'line1\nline2')).toEqual({ added: 2, removed: 0 });
    expect(countLineDiff('same\nlines', 'same\nlines')).toEqual({ added: 0, removed: 0 });

    const dir = makeTempWorkspace('dabaike-v103-diff-');
    try {
      const store = createStore(dir);
      const tools = createTools(store.paths);
      const wRes = await tools.execute('write_file', {
        path: 'ui/src/modules/Note.tsx',
        content: 'line1\nline2\nline3\n',
      });
      expect(wRes.ok).toBe(true);
      expect(wRes.output).toContain('(+4 -0)');

      const eRes = await tools.execute('edit_file', {
        path: 'ui/src/modules/Note.tsx',
        target: 'line2',
        replacement: 'line2a\nline2b',
      });
      expect(eRes.ok).toBe(true);
      expect(eRes.output).toContain('(+2 -1)');
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Countdown normalization across ISO, English relative, and Chinese strings
    const baseNow = Date.parse('2026-12-08T10:00:00Z');
    expect(formatResetCountdown('2026-12-12T16:00:00Z', baseNow)).toBe('4天 6小时');
    expect(formatResetCountdown('2026-12-08T12:14:00Z', baseNow)).toBe('2小时 14分');
    expect(formatResetCountdown('2026-12-08T10:35:00Z', baseNow)).toBe('35分钟');
    expect(formatResetCountdown('2026-12-08T09:59:00Z', baseNow)).toBe('即将重置');
    expect(formatResetCountdown('4d 6h')).toBe('4天 6小时');
    expect(formatResetCountdown('2h 14m')).toBe('2小时 14分');
    expect(formatResetCountdown('45m')).toBe('45分钟');
    expect(formatResetCountdown('3天 2小时')).toBe('3天 2小时');
    expect(formatResetCountdown(null)).toBeNull();
    expect(estimateTextTokens('你好世界 hello world')).toBeGreaterThan(3);
  });

  test('Interleaved timeline, tool line diffs, Google metrics & multi-agent token aggregation persist across reload', async () => {
    const dir = makeTempWorkspace('dabaike-v103-tl-');
    try {
      const store = createStore(dir);
      const memory = createMemoryManager(store);
      const snapshots = createSnapshotManager(store.paths);
      const blobs = createBlobStore(store.paths);
      const agents = createAgentStore(store.paths);
      const tools = createTools(store.paths, () => blobs);
      const events: Record<string, unknown>[] = [];

      let seenEffort: string | undefined;
      const interleavedBrain: BrainAdapter = {
        id: 'antigravity',
        label: 'Mock Interleaved',
        isAvailable: async () => ({ ok: true }),
        listModels: async () => [{ id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', brain: 'antigravity' }],
        async *prompt(input) {
          seenEffort = input.effort;
          yield { type: 'thought', text: '先查看目标文件结构…' };
          await Bun.sleep(15);
          yield { type: 'delta', text: '我先检查一下模块文件。' };
          yield { type: 'tool_start', name: 'read_file', input: { path: 'grow/ui/src/main.tsx' } };
          await Bun.sleep(10);
          yield { type: 'tool_end', name: 'read_file', ok: true, summary: '已读取 main.tsx' };
          yield { type: 'tool_start', name: 'edit_file', input: { path: 'grow/ui/src/main.tsx' } };
          await Bun.sleep(10);
          yield { type: 'tool_end', name: 'edit_file', ok: true, summary: '已更新 ui/src/main.tsx (+12 -3)' };
          yield { type: 'thought', text: '确认改动干净无副作用。' };
          await Bun.sleep(10);
          yield { type: 'delta', text: '已为你完成修改！' };
          yield {
            type: 'done',
            fullText: '我先检查一下模块文件。已为你完成修改！',
            usage: { inputTokens: 1200, outputTokens: 350, totalTokens: 1550, cachedTokens: 400, exact: true },
          };
        },
      };

      const fallbackNoUsageBrain: BrainAdapter = {
        id: 'openai',
        label: 'Mock OpenAI NoUsage',
        isAvailable: async () => ({ ok: true }),
        listModels: async () => [{ id: 'gpt-4.1', label: 'GPT-4.1', brain: 'openai' }],
        async *prompt() {
          yield { type: 'delta', text: '这是不返回 usage 的兼容端点回复。' };
          yield { type: 'done', fullText: '这是不返回 usage 的兼容端点回复。' };
        },
      };

      store.writeConfig({ brain: 'antigravity', model: 'gemini-4-neon-xhigh', effort: 'xhigh' });

      const loop = createLoop({
        store,
        memory,
        snapshots,
        builder: stubBuilder(),
        tools,
        blobs,
        agents,
        broadcast: (ev) => events.push(ev),
        adapterOverride: { antigravity: interleavedBrain, openai: fallbackNoUsageBrain },
      });

      // 1. Standard turn with exact usage + interleaved timeline + chat:user_saved snapshotId
      const startRes = await loop.startChat({ text: '帮我重构 main.tsx' });
      expect(startRes.messageId).toBeTruthy();
      expect(startRes.snapshotId).toBeTruthy();

      const deadline = Date.now() + 4000;
      while (!events.some((e) => e.type === 'chat:done') && Date.now() < deadline) {
        await Bun.sleep(15);
      }

      expect(seenEffort).toBe('xhigh');
      const userSavedEv = events.find((e) => e.type === 'chat:user_saved');
      expect(userSavedEv?.messageId).toBe(startRes.messageId);
      expect(userSavedEv?.snapshotId).toBe(startRes.snapshotId);

      const editToolEnd = events.find((e) => e.type === 'chat:tool' && e.phase === 'end' && e.name === 'edit_file');
      expect(editToolEnd?.targetFile).toBe('grow/ui/src/main.tsx');
      expect(editToolEnd?.addedLines).toBe(12);
      expect(editToolEnd?.removedLines).toBe(3);
      expect(Number(editToolEnd?.durationMs)).toBeGreaterThanOrEqual(5);

      const msgs = store.listMessages(startRes.sessionId);
      expect(msgs.length).toBe(2);
      expect((msgs[0]!.meta as { snapshotId?: string })?.snapshotId).toBe(startRes.snapshotId);

      const asstMeta = msgs[1]!.meta as { timeline?: TimelineSegment[]; metrics?: TurnMetrics };
      expect(asstMeta.timeline?.map((s) => s.kind)).toEqual(['thought', 'text', 'tool', 'tool', 'thought', 'text']);
      expect(asstMeta.timeline?.[1]).toEqual({ kind: 'text', text: '我先检查一下模块文件。' });
      expect(asstMeta.timeline?.[5]).toEqual({ kind: 'text', text: '已为你完成修改！' });
      const editSeg = asstMeta.timeline?.[3];
      expect(editSeg?.kind === 'tool' && editSeg.addedLines).toBe(12);
      expect(editSeg?.kind === 'tool' && editSeg.removedLines).toBe(3);

      expect(asstMeta.metrics?.inputTokens).toBe(1200);
      expect(asstMeta.metrics?.outputTokens).toBe(350);
      expect(asstMeta.metrics?.totalTokens).toBe(1550);
      expect(asstMeta.metrics?.cachedTokens).toBe(400);
      expect(asstMeta.metrics?.exactTokens).toBe(true);
      expect(asstMeta.metrics?.thoughtMs).toBeGreaterThanOrEqual(10);
      expect(asstMeta.metrics?.ttftMs).toBeGreaterThanOrEqual(1);
      expect(asstMeta.metrics?.totalMs).toBeGreaterThanOrEqual(asstMeta.metrics!.ttftMs);

      // 2. Fallback token estimation when brain omits usage
      store.writeConfig({ brain: 'openai', model: 'gpt-4.1' });
      events.length = 0;
      const r2 = await loop.startChat({ sessionId: startRes.sessionId, text: '测试估算兜底' });
      const d2 = Date.now() + 3000;
      while (!events.some((e) => e.type === 'chat:done') && Date.now() < d2) await Bun.sleep(15);
      const msgsAfter2 = store.listMessages(r2.sessionId);
      const m2 = (msgsAfter2[msgsAfter2.length - 1]!.meta as { metrics?: TurnMetrics }).metrics!;
      expect(m2.exactTokens).toBe(false);
      expect(m2.inputTokens).toBeGreaterThan(0);
      expect(m2.outputTokens).toBeGreaterThan(0);
      expect(m2.totalTokens).toBe(m2.inputTokens + m2.outputTokens);

      // 3. Multi-agent collaborate aggregates specialist + Phase 2 usage AND binds snapshotId
      store.writeConfig({ brain: 'antigravity', model: 'gemini-4-neon-xhigh' });
      agents.create({ id: 'architect', name: '规划 Bot', brain: 'antigravity', model: 'gemini-4-neon-xhigh', systemPrompt: '规划', enabled: true });
      agents.create({ id: 'critic', name: '审查 Bot', brain: 'antigravity', model: 'gemini-4-neon-xhigh', systemPrompt: '审查', enabled: true });
      events.length = 0;
      const coopRes = await loop.collaborateAgents({
        sessionId: startRes.sessionId,
        text: '多Agent协同汇总Token测试',
        agentIds: ['architect', 'critic'],
      });
      expect(coopRes.snapshotId).toBeTruthy();
      expect(coopRes.messageId).toBeTruthy();
      const d3 = Date.now() + 4000;
      while (!events.some((e) => e.type === 'chat:done') && Date.now() < d3) await Bun.sleep(15);
      const msgsAfter3 = store.listMessages(coopRes.sessionId);
      const coopAsstMeta = msgsAfter3[msgsAfter3.length - 1]!.meta as {
        agentReports?: unknown[];
        timeline?: TimelineSegment[];
        metrics?: TurnMetrics;
      };
      expect(coopAsstMeta.agentReports?.length).toBe(2);
      // 2 specialists (1550 each) + 1 Phase-2 synthesis (1550) = 4650 exact totalTokens!
      expect(coopAsstMeta.metrics?.totalTokens).toBe(4650);
      expect(coopAsstMeta.metrics?.exactTokens).toBe(true);
      expect(coopAsstMeta.timeline?.length).toBeGreaterThan(0);

      await loop.dispose();
      memory.close();
      snapshots.close();
      blobs.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('HTTP E2E: POST /api/sessions/:id/revert (code rollback + message/FTS truncate + draft restore + ECHO safe), Cindy config & /api/brains/test', async () => {
    const dir = makeTempWorkspace('dabaike-v103-http-');
    const mainTsxPath = join(dir, 'grow', 'ui', 'src', 'main.tsx');

    // Stub brains inside temp workspace: antigravity edits main.tsx on turn 2; openai is unavailable
    writeFileSync(
      join(dir, 'grow', 'brains', 'antigravity.ts'),
      `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function queryAgyUsage() {
  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    groups: [
      { name: 'Gemini Models', family: 'gemini', fiveHourRemainingPct: 82, fiveHourResetsAt: '2h 14m', weeklyRemainingPct: 61, weeklyResetsAt: '4d 6h' },
      { name: 'Claude and GPT', family: 'claude', fiveHourRemainingPct: 100, fiveHourResetsAt: '4h 50m', weeklyRemainingPct: 37, weeklyResetsAt: '2d 13h' },
    ],
  };
}
export function createAntigravityBrain(ctx: any) {
  return {
    id: 'antigravity',
    label: 'Stub AGY',
    isAvailable: async () => ({ ok: true }),
    listModels: async () => [
      { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', brain: 'antigravity', familyId: 'gemini-4-neon', baseLabel: 'Gemini 4 Neon', effort: 'xhigh', providerLabel: 'Google Gemini' },
    ],
    async *prompt(input: any) {
      if (input.userText.includes('MUTATE_V2')) {
        writeFileSync(join(ctx.growDir, 'ui', 'src', 'main.tsx'), 'export const version = "v2_mutated";\\n');
      } else if (input.userText.includes('MUTATE_V1')) {
        writeFileSync(join(ctx.growDir, 'ui', 'src', 'main.tsx'), 'export const version = "v1_kept";\\n');
      }
      const reply = 'OK: ' + input.userText;
      yield { type: 'delta', text: reply };
      yield { type: 'done', fullText: reply, usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, exact: true } };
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
    isAvailable: async () => ({ ok: Boolean(ctx.getConfig().${id}ApiKey), reason: '未配置 ${id} Key' }),
    listModels: async () => [{ id: '${id}-m1', label: '${id}-m1', brain: '${id}' }],
    async *prompt() {
      yield { type: 'delta', text: 'OK' };
      yield { type: 'done', fullText: 'OK' };
    },
  };
}
`
      );
    }

    const token = 'v103-http-test-token';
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
      // 1. Default Cindy config (effort + favoriteModels) & PATCH persistence
      const cfg1 = await (await fetch(`${baseUrl}/api/config`, { headers: hdr })).json() as {
        config: { effort: string; favoriteModels: string[] };
      };
      expect(cfg1.config.effort).toBe('high');
      expect(cfg1.config.favoriteModels).toEqual([...DEFAULT_FAVORITE_MODELS]);

      const cfg2 = await (await fetch(`${baseUrl}/api/config`, {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({ effort: 'xhigh', favoriteModels: ['gemini-4-neon', 'claude-opus-5-5'] }),
      })).json() as { config: { effort: string; favoriteModels: string[] } };
      expect(cfg2.config.effort).toBe('xhigh');
      expect(cfg2.config.favoriteModels).toEqual(['gemini-4-neon', 'claude-opus-5-5']);

      // 2. GET /api/usage returns fiveHourResetText & weeklyResetText per group and top-level
      const usageRes = await (await fetch(`${baseUrl}/api/usage`, { headers: hdr })).json() as {
        fiveHourResetText: string;
        weeklyResetText: string;
        groups: Array<{ family: string; fiveHourResetText: string; weeklyResetText: string }>;
      };
      expect(usageRes.fiveHourResetText).toBe('2小时 14分');
      expect(usageRes.weeklyResetText).toBe('4天 6小时');
      expect(usageRes.groups.find((g) => g.family === 'claude')?.weeklyResetText).toBe('2天 13小时');

      // 3. POST /api/brains/test (connected channel vs unconfigured channel)
      const pingOk = await (await fetch(`${baseUrl}/api/brains/test`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ brain: 'antigravity', model: 'gemini-4-neon-xhigh' }),
      })).json() as { ok: boolean; latencyMs: number; model?: string };
      expect(pingOk.ok).toBe(true);
      expect(pingOk.latencyMs).toBeGreaterThanOrEqual(1);
      expect(pingOk.model).toBe('gemini-4-neon-xhigh');

      const pingFail = await (await fetch(`${baseUrl}/api/brains/test`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ brain: 'openai' }),
      })).json() as { ok: boolean; error?: string };
      expect(pingFail.ok).toBe(false);
      expect(pingFail.error).toContain('未配置');

      // 4. Add a precious ECHO.md item BEFORE revert to prove revert NEVER touches ECHO.md
      await fetch(`${baseUrl}/api/memory/echo/items`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ section: '核心规矩', text: '回退时绝对不能丢掉的长期规矩' }),
      });

      // Turn 1: mutates main.tsx -> v1_kept
      const t1 = await (await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ text: '第一轮保留对话 MUTATE_V1 ALPHA_TOKEN_111' }),
      })).json() as { sessionId: string; messageId: string; snapshotId: string };
      expect(t1.messageId).toBeTruthy();
      expect(t1.snapshotId).toBeTruthy();

      const waitIdle = async () => {
        const dl = Date.now() + 4000;
        while (Date.now() < dl) {
          const wd = await (await fetch(`${baseUrl}/api/watchdog`, { headers: hdr })).json() as { isEditing: boolean };
          if (!wd.isEditing) return;
          await Bun.sleep(25);
        }
      };
      await waitIdle();
      expect(readFileSync(mainTsxPath, 'utf8')).toContain('v1_kept');

      // Turn 2: mutates main.tsx -> v2_mutated, includes image attachment & pointTarget
      const t2 = await (await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          sessionId: t1.sessionId,
          text: '第二轮要撤回的对话 MUTATE_V2 OMEGA_TOKEN_999',
          attachments: [{ kind: 'image', name: 'ref.png', dataUrl: TINY_PNG_DATA_URL, mimeType: 'image/png' }],
          pointTarget: { moduleId: 'demo-card', title: '演示卡', filePath: 'grow/ui/src/main.tsx' },
        }),
      })).json() as { sessionId: string; messageId: string; snapshotId: string };
      await waitIdle();
      expect(readFileSync(mainTsxPath, 'utf8')).toContain('v2_mutated');

      // Verify cross-session revert returns 404
      const otherSess = await (await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ title: '隔离会话' }),
      })).json() as { session: { id: string } };
      const crossRevert = await fetch(`${baseUrl}/api/sessions/${otherSess.session.id}/revert`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ messageId: t2.messageId }),
      });
      expect(crossRevert.status).toBe(404);

      // Revert Turn 2 WITH restoreCode: true
      const revRes = await (await fetch(`${baseUrl}/api/sessions/${t1.sessionId}/revert`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ messageId: t2.messageId, restoreCode: true }),
      })).json() as {
        ok: boolean;
        deletedCount: number;
        rolledBackSnapshotId: string | null;
        restoredDraft: { text: string; attachments: Array<{ url?: string; name?: string }>; pointTarget: { moduleId?: string } | null };
      };
      expect(revRes.ok).toBe(true);
      expect(revRes.deletedCount).toBe(2); // Turn 2 user + assistant truncated
      expect(revRes.rolledBackSnapshotId).toBe(t2.snapshotId);
      expect(revRes.restoredDraft.text).toBe('第二轮要撤回的对话 MUTATE_V2 OMEGA_TOKEN_999');
      expect(revRes.restoredDraft.attachments.length).toBe(1);
      expect(revRes.restoredDraft.attachments[0]?.url).toMatch(/^\/api\/blobs\/[a-f0-9]{64}$/);
      expect(revRes.restoredDraft.pointTarget?.moduleId).toBe('demo-card');

      // 1) grow/ code atomically rolled back to v1_kept!
      expect(readFileSync(mainTsxPath, 'utf8')).toContain('v1_kept');

      // 2) Turn 1 remains intact; Turn 2 truncated from messages AND FTS5!
      const msgsAfterRev = await (await fetch(`${baseUrl}/api/sessions/${t1.sessionId}/messages`, { headers: hdr })).json() as {
        messages: Array<{ id: string; content: string }>;
      };
      expect(msgsAfterRev.messages.length).toBe(2);
      expect(msgsAfterRev.messages[0]!.id).toBe(t1.messageId);

      const ftsOmega = await (await fetch(`${baseUrl}/api/memory/search?q=${encodeURIComponent('OMEGA_TOKEN_999')}`, { headers: hdr })).json() as { hits: unknown[] };
      expect(ftsOmega.hits.length).toBe(0);
      const ftsAlpha = await (await fetch(`${baseUrl}/api/memory/search?q=${encodeURIComponent('ALPHA_TOKEN_111')}`, { headers: hdr })).json() as { hits: unknown[] };
      expect(ftsAlpha.hits.length).toBeGreaterThan(0);

      // 3) ECHO.md 100% preserved!
      const echoAfter = await (await fetch(`${baseUrl}/api/memory/echo`, { headers: hdr })).json() as { raw: string };
      expect(echoAfter.raw).toContain('回退时绝对不能丢掉的长期规矩');

      // 4) Revert Turn 1 with restoreCode: false keeps current file untouched while truncating conversation
      const revChatOnly = await (await fetch(`${baseUrl}/api/sessions/${t1.sessionId}/revert`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ messageId: t1.messageId, restoreCode: false }),
      })).json() as { ok: boolean; rolledBackSnapshotId: string | null; deletedCount: number };
      expect(revChatOnly.ok).toBe(true);
      expect(revChatOnly.rolledBackSnapshotId).toBeNull();
      expect(revChatOnly.deletedCount).toBe(2);
      expect(readFileSync(mainTsxPath, 'utf8')).toContain('v1_kept');
    } finally {
      await srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
