import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cosineSimilarity,
  createMemoryManager,
  ECHO_SECTIONS,
  isLowValueDebugNoise,
  reciprocalRankFusion,
  selectDistillCandidates,
} from './memory';
import { createStore } from './store';

const tempDirs: string[] = [];

function makeWorkspace(legacyThreeSectionEcho = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'baijing-mem-v2-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# Memory V2 Test\n');
  if (legacyThreeSectionEcho) {
    writeFileSync(
      join(dir, 'grow', 'memory', 'ECHO.md'),
      '# ECHO — 老三分区记忆\n\n## 核心规矩\n- 永远使用简体中文 <!-- id:e_old1 -->\n\n## 个人偏好\n- 喜欢瓷白极简 <!-- id:e_old2 -->\n\n## 项目与事实\n- 本地端口 17890 <!-- id:e_old3 -->\n',
    );
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('L1: Rolling Summary & Session Context', () => {
  test('compacts older messages into rolling summary while keeping 100% of raw messages intact', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    try {
      const sess = store.createSession('长会话滚动测试');
      const ids: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const m = mem.addMessage(sess.id, i % 2 === 1 ? 'user' : 'assistant', `第 ${i} 轮讨论：决定采用瓷白画布架构方案_${i}`);
        ids.push(m.id);
      }

      // Under maxRecent threshold -> no compaction
      const noOp = await mem.compactSessionIfNeeded(sess.id, { maxRecent: 12 });
      expect(noOp.compacted).toBe(false);
      expect(noOp.compactedCount).toBe(0);
      const ctxBefore = mem.getSessionContext(sess.id, { recentLimit: 12 });
      expect(ctxBefore.summary).toBe('');
      expect(ctxBefore.recentMessages.length).toBe(10);

      // Add 20 more messages -> 30 total, compact with maxRecent=10 using deterministic offline summarizer
      for (let i = 11; i <= 30; i++) {
        const m = mem.addMessage(sess.id, i % 2 === 1 ? 'user' : 'assistant', `第 ${i} 轮结论：确认模块_${i} 接口契约已完成。`);
        ids.push(m.id);
      }

      const c1 = await mem.compactSessionIfNeeded(sess.id, { maxRecent: 10 });
      expect(c1.compacted).toBe(true);
      expect(c1.newlyCompacted).toBe(20);
      expect(c1.compactedCount).toBe(20);
      expect(c1.compactedUntilMsgId).toBe(ids[19]!);
      expect(c1.summary).toContain('会话滚动摘要');

      // Raw messages table MUST remain 100% intact (all 30 messages preserved)
      const rawAll = store.listMessages(sess.id, 100);
      expect(rawAll.length).toBe(30);
      expect(rawAll[0]!.id).toBe(ids[0]!);
      expect(rawAll[29]!.id).toBe(ids[29]!);

      // Session context returns rolling summary + only the 10 uncompacted recent messages
      const ctxAfter1 = mem.getSessionContext(sess.id, { recentLimit: 24 });
      expect(ctxAfter1.compactedCount).toBe(20);
      expect(ctxAfter1.summary).toBe(c1.summary);
      expect(ctxAfter1.recentMessages.length).toBe(10);
      expect(ctxAfter1.recentMessages[0]!.id).toBe(ids[20]!);
      expect(ctxAfter1.recentMessages[9]!.id).toBe(ids[29]!);

      // Snowball round 2 with custom summarizer
      for (let i = 31; i <= 42; i++) {
        ids.push(mem.addMessage(sess.id, i % 2 === 1 ? 'user' : 'assistant', `第二阶段第 ${i} 轮：新增 Codeg 审批状态机`).id);
      }
      let seenPrevSummary = '';
      let seenOlderLen = 0;
      const c2 = await mem.compactSessionIfNeeded(sess.id, {
        maxRecent: 10,
        summarizer: async (older, prevSummary) => {
          seenPrevSummary = prevSummary;
          seenOlderLen = older.length;
          return `${prevSummary}\n- 增量总结：已合并 ${older.length} 条第二阶段消息`;
        },
      });
      expect(c2.compacted).toBe(true);
      expect(seenPrevSummary).toBe(c1.summary);
      expect(seenOlderLen).toBe(12);
      expect(c2.compactedCount).toBe(32);
      expect(c2.summary).toContain('已合并 12 条第二阶段消息');
      expect(store.listMessages(sess.id, 100).length).toBe(42);

      // Custom summarizer error must gracefully fall back to deterministic summary
      for (let i = 43; i <= 55; i++) {
        ids.push(mem.addMessage(sess.id, 'user', `第三阶段第 ${i} 轮：拍板采用 RRF 融合排序`).id);
      }
      const c3 = await mem.compactSessionIfNeeded(sess.id, {
        maxRecent: 10,
        summarizer: async () => {
          throw new Error('upstream 503');
        },
      });
      expect(c3.compacted).toBe(true);
      expect(c3.compactedCount).toBe(45);
      expect(c3.summary.length).toBeGreaterThan(20);

      // Truncating before compacted_until_msg_id invalidates stale summary gracefully
      store.truncateFromMessage(sess.id, ids[5]!);
      const ctxReverted = mem.getSessionContext(sess.id, { recentLimit: 24 });
      expect(ctxReverted.summary).toBe('');
      expect(ctxReverted.compactedCount).toBe(0);
      expect(ctxReverted.recentMessages.length).toBe(5);
    } finally {
      mem.close();
      store.close();
    }
  });
});

describe('L2: Core Law Elevation & Scoped Capsule Isolation', () => {
  test('supports 4 ECHO sections, reads legacy 3-section ECHO.md, and never evicts 核心规矩 or 踩坑纠错 under heavy fact load', () => {
    const ws = makeWorkspace(true);
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    try {
      expect([...ECHO_SECTIONS]).toEqual(['核心规矩', '踩坑纠错', '个人偏好', '项目与事实']);

      // Legacy 3-section ECHO.md parses seamlessly
      const initial = mem.readEcho();
      expect(initial.items.length).toBe(3);
      expect(initial.items.find((i) => i.id === 'e_old1')?.section).toBe('核心规矩');

      // Add core rules + lessons + 100 ordinary facts/preferences
      for (let i = 1; i <= 6; i++) mem.addEchoItem('核心规矩', `绝对核心规矩_${i}：绝不越界写内核`);
      for (let i = 1; i <= 5; i++) mem.addEchoItem('踩坑纠错', `血泪踩坑纠错_${i}：不要省略 windowsHide`);
      mem.addEchoItem('项目与事实', '早期关键档案：秘密咖啡豆配方是瑰夏手冲90度');
      for (let i = 1; i <= 95; i++) {
        mem.addEchoItem(i % 2 === 0 ? '项目与事实' : '个人偏好', `普通日常记录_${i}：这是一段用于测试冷热淘汰边界的填充文本内容`);
      }

      // Force tight hot budget
      const ctx = mem.buildEchoPromptContext('帮我找一下瑰夏手冲咖啡配方', {
        maxHotItems: 14,
        maxHotChars: 1200,
        maxColdRecall: 5,
      });

      // Every single 核心规矩 (1 legacy + 6 new) AND 踩坑纠错 (5 new) MUST stay hot
      expect(ctx.coreLawCount).toBe(12);
      expect(ctx.text).toContain('永远使用简体中文');
      for (let i = 1; i <= 6; i++) expect(ctx.text).toContain(`绝对核心规矩_${i}`);
      for (let i = 1; i <= 5; i++) expect(ctx.text).toContain(`血泪踩坑纠错_${i}`);

      // Ordinary facts are archived, while query-matched cold item is dynamically recalled
      expect(ctx.archivedCount).toBeGreaterThan(60);
      expect(ctx.coldRecalled).toBeGreaterThanOrEqual(1);
      expect(ctx.text).toContain('瑰夏手冲90度');
    } finally {
      mem.close();
      store.close();
    }
  });

  test('isolates space and project capsules strictly without cross-contamination', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    try {
      const capA = mem.upsertCapsule({
        scopeType: 'space',
        scopeKey: 'space-backend',
        title: '后端架构约束',
        content: '全部数据库迁移必须幂等并启用 WAL 模式',
        pinned: true,
      });
      const capB = mem.upsertCapsule({
        scopeType: 'space',
        scopeKey: 'space-travel',
        title: '京都旅行清单',
        content: '预订鸭川旁温泉旅馆与新干线车票',
        pinned: false,
      });
      const capProj = mem.upsertCapsule({
        scopeType: 'project',
        scopeKey: 'D:\\ExternalProjA',
        title: '构建规范',
        content: 'ExternalProjA 使用 Vite 6 与 Vitest，禁止修改 lockfile',
        pinned: true,
      });
      mem.upsertCapsule({
        scopeType: 'project',
        scopeKey: 'D:\\ExternalProjB',
        title: '私有秘密',
        content: 'ExternalProjB 独有内容绝不能出现在其他项目',
      });

      // CRUD & Windows path canonical matching
      expect(mem.listCapsules({ scopeType: 'space' }).length).toBe(2);
      expect(mem.listCapsules({ scopeType: 'project', scopeKey: 'd:/externalproja/' }).length).toBe(1);
      expect(mem.getScopedMemories(['space-backend']).map((c) => c.id)).toEqual([capA.id]);
      expect(mem.getScopedMemories(['d:/externalproja']).map((c) => c.id)).toEqual([capProj.id]);

      // In-place update preserves id
      const updatedA = mem.upsertCapsule({
        id: capA.id,
        scopeType: 'space',
        scopeKey: 'space-backend',
        title: '后端架构约束（已更新）',
        content: '幂等建表 + WAL + 严禁裸拼 SQL',
        pinned: true,
      });
      expect(updatedA.id).toBe(capA.id);
      expect(mem.listCapsules({ scopeKey: 'space-backend' })[0]!.title).toBe('后端架构约束（已更新）');

      // buildEchoPromptContext with scopeKeys injects ONLY requested scope
      mem.addEchoItem('核心规矩', '全局铁律：代码必须可读');
      const ctxBackend = mem.buildEchoPromptContext('讨论后端迁移', { scopeKeys: ['space-backend'] });
      expect(ctxBackend.capsuleCount).toBe(1);
      expect(ctxBackend.text).toContain('严禁裸拼 SQL');
      expect(ctxBackend.text).not.toContain('京都旅行');
      expect(ctxBackend.text).not.toContain('ExternalProjB');

      // Without scopeKeys -> zero local capsules leaked
      const ctxGlobal = mem.buildEchoPromptContext('普通问答');
      expect(ctxGlobal.capsuleCount).toBe(0);
      expect(ctxGlobal.text).not.toContain('京都旅行');
      expect(ctxGlobal.text).not.toContain('ExternalProjA');

      // Delete capsule removes it cleanly
      expect(mem.deleteCapsule(capB.id)).toBe(true);
      expect(mem.deleteCapsule(capB.id)).toBe(false);
      expect(mem.listCapsules({ scopeKey: 'space-travel' })).toEqual([]);

      // Prefixed scopeKey ("space:shared") must NOT bleed into ("project:shared")
      const capSpaceShared = mem.upsertCapsule({ scopeType: 'space', scopeKey: 'shared', title: '空间共享名', content: '仅空间可见内容' });
      const capProjShared = mem.upsertCapsule({ scopeType: 'project', scopeKey: 'shared', title: '项目共享名', content: '仅项目可见内容' });
      expect(mem.getScopedMemories(['space:shared']).map((c) => c.id)).toEqual([capSpaceShared.id]);
      expect(mem.getScopedMemories(['project:shared']).map((c) => c.id)).toEqual([capProjShared.id]);
    } finally {
      mem.close();
      store.close();
    }
  });
});

describe('L3 & L4: Episodes, Artifacts, Math Primitives, Hybrid RRF & Silent Fallback', () => {
  test('cosineSimilarity and reciprocalRankFusion compute exact, finite, NaN-free rankings', () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 6);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 6);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
    expect(cosineSimilarity([Number.NaN, 1], [1, 1])).toBe(0);

    const fused = reciprocalRankFusion(['docA', 'docB', 'docC'], ['docB', 'docD', 'docA'], 60);
    // docA: 1/61 + 1/63, docB: 1/62 + 1/61 -> docB beats docA!
    expect(fused[0]!.id).toBe('docB');
    expect(fused[1]!.id).toBe('docA');
    expect(fused[0]!.score).toBeCloseTo(1 / 62 + 1 / 61, 5);
    expect(fused[0]!.ftsRank).toBe(2);
    expect(fused[0]!.vecRank).toBe(1);
    expect(fused.find((x) => x.id === 'docD')?.ftsRank).toBeNull();
  });

  test('manages L3 episodes and idempotent L4 canvas/codeg artifacts with FTS5 search', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    try {
      const sess = store.createSession('架构拍板会');
      const ep = mem.recordEpisode({
        sessionId: sess.id,
        title: '白境画布引擎技术选型',
        summary: '确定自研零依赖无限画布，仅终端引入 xterm',
        decisions: ['采用 CSS transform 合成层缩放', '仅 PTY 终端引入 @xterm/xterm'],
        rejected: ['放弃整套 ReactFlow 重依赖', '放弃桌面宠物形态'],
        nodeIds: ['node_canvas_1', 'node_term_2'],
        projectPath: 'D:\\ExternalLab',
        tags: ['画布', '选型'],
      });

      expect(mem.getEpisode(ep.id)?.decisions).toEqual(['采用 CSS transform 合成层缩放', '仅 PTY 终端引入 @xterm/xterm']);
      expect(mem.listEpisodes({ projectPath: 'd:/externallab/' }).length).toBe(1);
      expect(mem.listEpisodes({ sessionId: sess.id }).length).toBe(1);

      // Idempotent Canvas & Codeg artifact indexing
      const a1 = mem.indexCanvasArtifact({
        nodeId: 'sticky_01',
        scopeKey: 'space-ui',
        title: '瓷白卡片圆角笔记',
        content: '主卡片圆角 16px，边框 1px 半透明暖灰',
        tags: ['瓷白', 'UI'],
      });
      const a1Updated = mem.indexCanvasArtifact({
        nodeId: 'sticky_01',
        scopeKey: 'space-ui',
        title: '瓷白卡片圆角笔记 v2',
        content: '主卡片圆角 18px，液态玻璃顶条仅用于控制层',
        tags: ['瓷白', '液态玻璃'],
      });
      expect(a1Updated.id).toBe(a1.id);

      const c1 = mem.indexCodegOutcome({
        taskId: 'codeg_job_99',
        projectPath: 'D:\\ExternalLab',
        title: '完成登录接口单元测试修复',
        summary: '修复了 JWT 时钟偏移并补充 12 个回归用例',
        tags: ['JWT', '单测'],
      });
      const c1Again = mem.indexCodegOutcome({
        taskId: 'codeg_job_99',
        projectPath: 'D:\\ExternalLab',
        title: '完成登录接口单元测试修复',
        summary: '修复了 JWT 时钟偏移并补充 14 个回归用例，全绿通过',
        tags: ['JWT', '单测'],
      });
      expect(c1Again.id).toBe(c1.id);

      // Search across episode + artifacts
      const epHits = await mem.toolMemorySearch({ query: 'ReactFlow 放弃', includeTypes: ['episode'] });
      expect(epHits.hits.some((h) => h.id === ep.id)).toBe(true);

      const artHits = await mem.toolMemorySearch({ query: 'JWT 时钟偏移', scopeKey: 'd:/externallab', includeTypes: ['artifact'] });
      expect(artHits.hits.length).toBe(1);
      expect(artHits.hits[0]!.id).toBe(c1.id);

      // Wrong scopeKey MUST NOT leak artifact from another project
      const wrongScopeHits = await mem.toolMemorySearch({ query: 'JWT 时钟偏移', scopeKey: 'D:\\OtherRepo', includeTypes: ['artifact'] });
      expect(wrongScopeHits.hits).toEqual([]);

      expect(mem.deleteEpisode(ep.id)).toBe(true);
      expect(mem.getEpisode(ep.id)).toBeNull();
    } finally {
      mem.close();
      store.close();
    }
  });

  test('executes async mock embedFn + RRF hybrid reranking and boosts semantically matched items with zero lexical overlap', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    // Semantic mock embedding: maps topics into 3D unit-like vectors
    const mockEmbedFn = async (text: string): Promise<number[] | null> => {
      if (/(?:夜间|护眼|熄灯|暗色|dark|moonlight)/i.test(text)) return [0.98, 0.1, 0.05];
      if (/(?:咖啡|拿铁|烘焙|espresso)/i.test(text)) return [0.05, 0.98, 0.1];
      if (/(?:数据库|SQLite|索引|WAL)/i.test(text)) return [0.05, 0.1, 0.98];
      return [0.33, 0.33, 0.33];
    };
    const mem = createMemoryManager(store, { embedFn: mockEmbedFn, embeddingModel: 'mock-vec-3d' });
    try {
      const sess = store.createSession('语义向量测试');
      const mNight = mem.addMessage(sess.id, 'user', '晚上写代码的时候请自动切到熄灯模式，眼睛会舒服很多');
      const mCoffee = mem.addMessage(sess.id, 'user', '早上喜欢喝中浅烘焙的手冲拿铁');
      const capDb = mem.upsertCapsule({
        scopeType: 'space',
        scopeKey: 'space-core',
        title: '存储引擎备忘',
        content: '全部元数据放 SQLite WAL 表里以保证断电不丢',
      });

      await mem.flushEmbeddings();
      const embCount = store.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM memory_embeddings').get()?.cnt ?? 0;
      expect(embCount).toBe(3);

      // Query uses completely different vocabulary ("moonlight") that has ZERO FTS overlap with "熄灯模式"
      const res = await mem.toolMemorySearch({ query: 'moonlight', limit: 5 });
      expect(res.mode).toBe('hybrid');
      expect(res.hits.length).toBeGreaterThanOrEqual(1);
      expect(res.hits[0]!.id).toBe(mNight.id);
      expect(res.hits[0]!.source).toBe('vector');
      expect(res.hits.some((h) => h.id === mCoffee.id && h.score >= res.hits[0]!.score)).toBe(false);

      // Query with BOTH lexical + vector match produces source='hybrid'
      const hybridRes = await mem.toolMemorySearch({ query: 'SQLite WAL 存储', limit: 5 });
      expect(hybridRes.mode).toBe('hybrid');
      const dbHit = hybridRes.hits.find((h) => h.id === capDb.id);
      expect(dbHit).toBeDefined();
      expect(dbHit!.source).toBe('hybrid');
    } finally {
      mem.close();
      store.close();
    }
  });

  test('silently falls back to pure FTS5 on HTTP 500, network error, missing key, or disabled switch; honors Gemini header auth when enabled', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const origFetch = globalThis.fetch;

    try {
      // Case 1: Gemini key configured + HTTP 500 -> zero throw, FTS5 still succeeds
      store.writeConfig({ brain: 'gemini', geminiApiKey: 'AIzaTest500Key' });
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response('Internal Server Error', { status: 500 });
      }) as unknown as typeof fetch;

      const mem500 = createMemoryManager(store);
      const sess = store.createSession('降级测试');
      const m1 = mem500.addMessage(sess.id, 'user', '降级回归关键词：量子瓷白网格布局');
      await mem500.flushEmbeddings();
      expect(fetchCalls).toBeGreaterThanOrEqual(1);
      const hits500 = await mem500.toolMemorySearch({ query: '量子瓷白网格' });
      expect(hits500.mode).toBe('fts');
      expect(hits500.hits.some((h) => h.id === m1.id)).toBe(true);
      mem500.close();

      // Case 2: OpenAI key configured + network disconnect exception -> zero throw, FTS5 succeeds
      store.writeConfig({ brain: 'openai', openaiApiKey: 'sk-test-offline', geminiApiKey: '' });
      globalThis.fetch = (async () => {
        throw new TypeError('Failed to fetch: network unreachable');
      }) as unknown as typeof fetch;
      const memNet = createMemoryManager(store);
      const m2 = memNet.addMessage(sess.id, 'user', '断网回归关键词：星云工作台快捷键');
      await memNet.flushEmbeddings();
      const hitsNet = await memNet.toolMemorySearch({ query: '星云工作台' });
      expect(hitsNet.mode).toBe('fts');
      expect(hitsNet.hits.some((h) => h.id === m2.id)).toBe(true);
      memNet.close();

      // Case 3: memoryEmbeddingEnabled = false -> NEVER calls fetch even with valid key
      fetchCalls = 0;
      store.writeConfig({ brain: 'gemini', geminiApiKey: 'AIzaDisabledKey' });
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ embedding: { values: [1, 0, 0] } }), { status: 200 });
      }) as unknown as typeof fetch;
      const memOff = createMemoryManager(store, { embeddingEnabled: false });
      memOff.addMessage(sess.id, 'user', '关闭向量开关后绝不应发起远程 embedding 请求');
      await memOff.flushEmbeddings();
      expect(fetchCalls).toBe(0);
      memOff.close();

      // Case 4: Gemini embedding success -> sends x-goog-api-key header (never in URL) and stores vector
      let seenUrl = '';
      let seenHeader = '';
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(input);
        seenHeader = new Headers(init?.headers).get('x-goog-api-key') || '';
        return new Response(JSON.stringify({ embedding: { values: [0.5, 0.5, 0.707] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      const memGem = createMemoryManager(store, { embeddingEnabled: true });
      const m3 = memGem.addMessage(sess.id, 'user', '测试通过 Gemini 端点安全异步写入向量表');
      await memGem.flushEmbeddings();
      expect(seenUrl).toContain(':embedContent');
      expect(seenUrl).not.toContain('key=');
      expect(seenHeader).toBe('AIzaDisabledKey');
      const row = store.db.query<{ dim: number }, [string]>('SELECT dim FROM memory_embeddings WHERE source_type = \'message\' AND source_id = ?').get(m3.id);
      expect(row?.dim).toBe(3);
      memGem.close();
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });
});

describe('L5: Active Recall Tools, O(1) Incremental Distillation, Sleep Consolidation & Cross-Engine Facade', () => {
  test('toolMemoryReadEpisode expands by episodeId, aroundMsgId window, and sessionId', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    try {
      const sess = store.createSession('原文展开测试');
      const ids: string[] = [];
      for (let i = 1; i <= 10; i++) {
        ids.push(mem.addMessage(sess.id, i % 2 === 1 ? 'user' : 'assistant', `上下文原文消息_${i}`).id);
      }
      const ep = mem.recordEpisode({
        sessionId: sess.id,
        title: '里程碑一：完成五层记忆',
        summary: '落地滚动摘要与胶囊隔离',
        decisions: ['保持 SQLite 单文件可备份'],
        rejected: ['不引入外部向量数据库进程'],
      });

      // By aroundMsgId with window=2 -> 2 before + anchor + 2 after = 5 messages
      const around = mem.toolMemoryReadEpisode({ aroundMsgId: ids[4]!, window: 2 });
      expect(around.found).toBe(true);
      expect(around.messages.length).toBe(5);
      expect(around.messages[0]!.id).toBe(ids[2]!);
      expect(around.messages[2]!.id).toBe(ids[4]!);
      expect(around.messages[2]!.isAnchor).toBe(true);
      expect(around.messages[4]!.id).toBe(ids[6]!);
      expect(around.episode?.id).toBe(ep.id);

      // By episodeId
      const byEp = mem.toolMemoryReadEpisode({ episodeId: ep.id, window: 3 });
      expect(byEp.found).toBe(true);
      expect(byEp.episode?.title).toBe('里程碑一：完成五层记忆');
      expect(byEp.messages.length).toBe(6);

      // By sessionId
      const bySess = mem.toolMemoryReadEpisode({ sessionId: sess.id, window: 2 });
      expect(bySess.found).toBe(true);
      expect(bySess.messages.length).toBe(4);

      // Unknown id -> found: false
      expect(mem.toolMemoryReadEpisode({ episodeId: 'ep_nonexistent' }).found).toBe(false);
      expect(mem.toolMemoryReadEpisode({ aroundMsgId: 'm_nonexistent' }).found).toBe(false);
    } finally {
      mem.close();
      store.close();
    }
  });

  test('O(1) incremental distillation caps prompt ECHO candidates even with 160 items and filters one-off stack trace noise', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    try {
      // Seed 160 ECHO items (4 core laws + 156 facts, including 1 relevant fact buried early)
      for (let i = 1; i <= 4; i++) mem.addEchoItem('核心规矩', `核心规矩_${i}：保持零孤儿清理`);
      mem.addEchoItem('项目与事实', '早期关键配置：用户习惯用东京节点部署边缘函数');
      for (let i = 1; i <= 155; i++) {
        mem.addEchoItem('项目与事实', `历史普通条目_${i}：关于旧季度的普通业务记录编号 ${i}`);
      }

      // Pure unit check on selectDistillCandidates
      const all = mem.readEcho().items;
      expect(all.length).toBe(160);
      const candidates = selectDistillCandidates(all, '帮我检查东京节点边缘函数部署', '好的，我们核对部署配置', { topK: 15, maxCoreLaws: 20 });
      expect(candidates.length).toBeLessThanOrEqual(20);
      expect(candidates.some((c) => c.text.includes('东京节点'))).toBe(true);

      // One-off stack trace noise MUST be filtered out before calling distiller
      const stackTrace = [
        'TypeError: Cannot read properties of undefined (reading "map")',
        '    at renderList (D:\\proj\\src\\App.tsx:42:18)',
        '    at processWork (D:\\proj\\node_modules\\react-dom\\index.js:110:9)',
        '    at flushSync (D:\\proj\\node_modules\\react-dom\\index.js:211:4)',
      ].join('\n');
      expect(isLowValueDebugNoise(stackTrace, '这里少了一个空数组判空，已补上。')).toBe(true);

      let distillerCalls = 0;
      let capturedPrompt = '';
      const sess = store.createSession('O1蒸馏测试');
      const mNoiseU = mem.addMessage(sess.id, 'user', stackTrace);
      const mNoiseA = mem.addMessage(sess.id, 'assistant', '第 42 行加一个可选链即可解决。');
      await mem.ingestAndDistill({
        userMsgId: mNoiseU.id,
        assistantMsgId: mNoiseA.id,
        userText: stackTrace,
        assistantText: '第 42 行加一个可选链即可解决。',
        customDistiller: async (prompt) => {
          distillerCalls += 1;
          capturedPrompt = prompt;
          return { tags: ['noise'], ops: [] };
        },
      });
      expect(distillerCalls).toBe(0);

      // High-value long-term rule & topic triggers O(1) distillation and writes into 踩坑纠错
      const mValU = mem.addMessage(sess.id, 'user', '记住这个教训：东京节点部署边缘函数前务必先执行类型检查');
      const mValA = mem.addMessage(sess.id, 'assistant', '已记牢，以后东京节点部署前一定会先跑 typecheck。');
      await mem.ingestAndDistill({
        userMsgId: mValU.id,
        assistantMsgId: mValA.id,
        userText: '记住这个教训：东京节点部署边缘函数前务必先执行类型检查',
        assistantText: '已记牢，以后东京节点部署前一定会先跑 typecheck。',
        customDistiller: async (prompt) => {
          distillerCalls += 1;
          capturedPrompt = prompt;
          return {
            tags: ['东京节点', '踩坑'],
            ops: [{ op: 'add', section: '踩坑纠错', text: '东京节点部署前务必先运行 typecheck' }],
          };
        },
      });
      expect(distillerCalls).toBe(1);
      // Verify prompt only contains O(1) subset, NOT all 160 ECHO items
      const echoLineCount = capturedPrompt.split('\n').filter((l) => l.startsWith('[e_')).length;
      expect(echoLineCount).toBeLessThanOrEqual(25);
      expect(capturedPrompt).toContain('东京节点部署边缘函数');
      expect(mem.readEcho().items.some((i) => i.section === '踩坑纠错' && i.text.includes('typecheck'))).toBe(true);
    } finally {
      mem.close();
      store.close();
    }
  });

  test('runSleepConsolidation deduplicates ECHO & capsules, prunes orphan embeddings, repairs FTS, and reports totals', async () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    try {
      // Plant normalized-duplicate ECHO entries across different priority sections
      mem.writeEchoRaw([
        '# ECHO',
        '## 核心规矩',
        '- 所有回复使用简体中文！ <!-- id:e_law1 -->',
        '## 踩坑纠错',
        '- 调用 spawn 必须带 windowsHide <!-- id:e_les1 -->',
        '## 项目与事实',
        '- 所有回复使用简体中文 <!-- id:e_dup_fact -->',
        '- 独立有效事实条目 <!-- id:e_keep -->',
      ].join('\n'));

      // Duplicate capsules in same scope
      mem.upsertCapsule({ scopeType: 'project', scopeKey: 'D:\\RepoX', title: '架构笔记', content: '使用 Bun 运行时。', pinned: true });
      mem.upsertCapsule({ scopeType: 'project', scopeKey: 'd:/repox/', title: '架构笔记', content: '使用 Bun 运行时', pinned: false });

      mem.recordEpisode({ title: '情景1', summary: '完成初始化', projectPath: 'D:\\RepoX' });
      mem.indexCanvasArtifact({ nodeId: 'n1', title: '画布便签', content: '测试内容' });

      // Inject dangling orphan embedding + corrupt FTS table
      store.db.query(`INSERT INTO memory_embeddings(source_type, source_id, model, dim, vector_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run('message', 'm_ghost_deleted', 'test', 2, '[1,0]', Date.now());
      store.db.exec('DELETE FROM memory_artifacts_fts');

      const report = mem.runSleepConsolidation();
      expect(report.deduplicatedEcho).toBe(1);
      expect(report.deduplicatedCapsules).toBe(1);
      expect(report.prunedEmbeddings).toBe(1);
      expect(report.repairedFts).toBeGreaterThanOrEqual(1);
      expect(report.totalEcho).toBe(3);
      expect(report.totalCapsules).toBe(1);
      expect(report.totalEpisodes).toBe(1);
      expect(report.totalArtifacts).toBe(1);
      expect(report.totalEmbeddings).toBe(0);

      // Higher-priority section (核心规矩) must win deduplication over 项目与事实
      const afterEcho = mem.readEcho().items;
      expect(afterEcho.some((i) => i.id === 'e_law1' && i.section === '核心规矩')).toBe(true);
      expect(afterEcho.some((i) => i.id === 'e_dup_fact')).toBe(false);

      // Repaired FTS works again
      const artHits = await mem.toolMemorySearch({ query: '画布便签', includeTypes: ['artifact'] });
      expect(artHits.hits.length).toBe(1);
    } finally {
      mem.close();
      store.close();
    }
  });

  test('exportScopedContextForExternalAgent exports global laws + target project capsules & episodes only', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    try {
      mem.addEchoItem('核心规矩', '禁止输出泄露密钥');
      mem.addEchoItem('踩坑纠错', 'Windows 路径比较统一做规范化');
      mem.addEchoItem('个人偏好', '私人闲聊偏好：周末喜欢爬山');

      mem.upsertCapsule({ scopeType: 'project', scopeKey: 'D:\\ExternalApp', title: '测试命令', content: '运行 pnpm test --run', pinned: true });
      mem.upsertCapsule({ scopeType: 'project', scopeKey: 'D:\\SecretOtherApp', title: '他项目机密', content: '绝不能跨项目泄露给 ExternalApp' });
      mem.upsertCapsule({ scopeType: 'space', scopeKey: 'D:\\ExternalApp', title: '空间备注', content: '非项目型胶囊不混入外部项目导出' });

      mem.recordEpisode({
        title: 'API 鉴权改造',
        summary: '改为 Bearer Token 校验',
        decisions: ['统一通过中间件鉴权'],
        rejected: ['弃用 URL Query 传 token'],
        projectPath: 'D:\\ExternalApp',
      });
      mem.recordEpisode({
        title: '其他项目里程碑',
        summary: '属于 SecretOtherApp',
        projectPath: 'D:\\SecretOtherApp',
      });

      const md = mem.exportScopedContextForExternalAgent('d:/externalapp/');
      expect(md).toContain('禁止输出泄露密钥');
      expect(md).toContain('Windows 路径比较统一做规范化');
      expect(md).toContain('运行 pnpm test --run');
      expect(md).toContain('API 鉴权改造');
      expect(md).toContain('统一通过中间件鉴权');
      expect(md).toContain('弃用 URL Query 传 token');
      // Strict isolation checks
      expect(md).not.toContain('绝不能跨项目泄露');
      expect(md).not.toContain('其他项目里程碑');
      expect(md).not.toContain('周末喜欢爬山');
    } finally {
      mem.close();
      store.close();
    }
  });

  test('offline synonym recall, hostile FTS queries, config-level embedding disable, and restart FTS auto-repair', async () => {
    const ws = makeWorkspace();
    const s1 = createStore(ws);
    const m1 = createMemoryManager(s1);
    const sess = s1.createSession('离线同义与重启');
    try {
      m1.addMessage(sess.id, 'user', '希望编辑器内置护眼夜间 Flexoki 主题');
      const cap = m1.upsertCapsule({ scopeType: 'space', scopeKey: 's1', title: '终端规范', content: '使用 PTY 彩色输出' });
      m1.recordEpisode({ sessionId: sess.id, title: '快照回退策略', summary: '失败时立即触发快照还原' });
      m1.indexCanvasArtifact({ nodeId: 'canvas_9', title: '连线草图', content: '画布节点支持贝塞尔连线' });

      // Offline synonym expansion without any API key or embedding
      const synHits = await m1.toolMemorySearch({ query: '暗黑主题' });
      expect(synHits.mode).toBe('fts');
      expect(synHits.hits.some((h) => h.content.includes('Flexoki'))).toBe(true);

      // Hostile FTS queries never throw or yield NaN
      const hostile = ['"OR NOT NEAR()', 'content:"x*', 'AND OR NOT', '\0\r\n', 'a', '   ', '((()))***^^^'];
      for (const q of hostile) {
        const r = await m1.toolMemorySearch({ query: q, limit: 5 });
        expect(Array.isArray(r.hits)).toBe(true);
        for (const h of r.hits) {
          expect(Number.isFinite(h.score)).toBe(true);
          expect(h.score).toBeGreaterThanOrEqual(0);
        }
      }

      // Config-level memoryEmbeddingEnabled=false prevents fetch even when geminiApiKey exists
      const origFetch = globalThis.fetch;
      let calls = 0;
      try {
        writeFileSync(
          s1.paths.configPath,
          JSON.stringify({ brain: 'gemini', model: '', effort: 'high', favoriteModels: [], hotkey: 'Alt+Space', geminiApiKey: 'AIzaCfgOff', memoryEmbeddingEnabled: false }),
        );
        globalThis.fetch = (async () => {
          calls += 1;
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch;
        m1.addMessage(sess.id, 'user', '配置文件中关闭了向量增强开关后不应发网络请求');
        await m1.flushEmbeddings();
        expect(calls).toBe(0);
      } finally {
        globalThis.fetch = origFetch;
      }

      // Corrupt extension FTS tables before restart -> next createMemoryManager auto-repairs all of them
      s1.db.exec('DELETE FROM memory_capsules_fts; DELETE FROM memory_episodes_fts; DELETE FROM memory_artifacts_fts;');
      expect(cap.id.length).toBeGreaterThan(0);
    } finally {
      m1.close();
      s1.close();
    }

    const s2 = createStore(ws);
    const m2 = createMemoryManager(s2);
    try {
      const cHit = await m2.toolMemorySearch({ query: 'PTY 彩色', includeTypes: ['capsule'] });
      expect(cHit.hits.length).toBe(1);
      const eHit = await m2.toolMemorySearch({ query: '快照还原', includeTypes: ['episode'] });
      expect(eHit.hits.length).toBe(1);
      const aHit = await m2.toolMemorySearch({ query: '贝塞尔连线', includeTypes: ['artifact'] });
      expect(aHit.hits.length).toBe(1);
    } finally {
      m2.close();
      s2.close();
    }
  });
});
