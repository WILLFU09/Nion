import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { createCollectionStore } from '../core/collections';
import { resolveWorkspacePaths } from '../core/store';
import {
  ReplaceSpacePartialMutationError,
  STAGE1_SEED_KV_KEY,
  STAGE1_STARTER_PLAN_A_KV_KEY,
  createSpacePersistenceCoordinator,
  hydrateSpaceWithRecoverableSeed,
  loadAllCollectionDocsFromQuery,
  type RawCollectionDoc,
  type SpacePersistenceAdapter,
} from '../grow/ui/src/canvas/spacePersistence';
import type { BotCardNode, CanvasNode, CanvasWire, StickyNode } from '../grow/ui/src/canvas/types';
import { DEFAULT_SPACE_ID, getSpaceStorageKeys } from '../grow/ui/src/lib/spaces';

function makeSticky(id: string, title: string, content = ''): StickyNode {
  const now = '2026-12-09T10:00:00.000Z';
  return {
    id,
    kind: 'sticky',
    title,
    content,
    x: 100,
    y: 120,
    w: 240,
    h: 160,
    zIndex: 11,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWire(id: string, fromNodeId: string, toNodeId: string): CanvasWire {
  return {
    id,
    fromNodeId,
    toNodeId,
    kind: 'context',
    createdAt: '2026-12-09T10:00:00.000Z',
  };
}

function createMemoryStorage() {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();
  const kv = new Map<string, unknown>();

  function getCol(name: string): Map<string, Record<string, unknown>> {
    let map = collections.get(name);
    if (!map) {
      map = new Map<string, Record<string, unknown>>();
      collections.set(name, map);
    }
    return map;
  }

  const adapter: SpacePersistenceAdapter = {
    async loadAllCollectionDocs(collection: string): Promise<RawCollectionDoc[]> {
      const col = getCol(collection);
      return Array.from(col.entries()).map(([id, data]) => ({
        id,
        data: structuredClone(data),
      }));
    },
    async bulkUpsertCollectionDocs(collection, items) {
      const col = getCol(collection);
      for (const item of items) {
        col.set(item.id, structuredClone(item.data));
      }
      return { ok: true, count: items.length };
    },
    async deleteCollectionDoc(collection, id) {
      const col = getCol(collection);
      col.delete(id);
      return { ok: true };
    },
    async getKV<T>(key: string) {
      if (!kv.has(key)) return { found: false };
      return { found: true, value: structuredClone(kv.get(key)) as T };
    },
    async putKV(key: string, value: unknown) {
      kv.set(key, structuredClone(value));
      return { ok: true };
    },
  };

  return { collections, kv, getCol, adapter };
}

function createDeferred<T>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStarterSceneFixture(): { nodes: CanvasNode[]; wires: CanvasWire[] } {
  const n1 = makeSticky('bot_plan_starter', '规划 Bot');
  const n2 = makeSticky('bot_maker_starter', '造物 Bot');
  const n3 = makeSticky('widget_rhythm_starter', '今日节奏');
  const n4 = makeSticky('grow_zone_starter', '');
  const w1 = makeWire('wire_plan_to_rhythm', n1.id, n3.id);
  const w2 = makeWire('wire_maker_to_rhythm', n2.id, n3.id);
  return { nodes: [n1, n2, n3, n4], wires: [w1, w2] };
}

describe('阶段 1 画布持久化协调器与水合状态机回归', () => {
  test('并发 flushSpace 必须等待飞行中的写请求并继承其失败结果，绝不提前返回 true', async () => {
    const mem = createMemoryStorage();
    const firstWrite = createDeferred<unknown>();
    let upsertCalls = 0;

    const adapter: SpacePersistenceAdapter = {
      ...mem.adapter,
      async bulkUpsertCollectionDocs(col, items) {
        upsertCalls += 1;
        if (upsertCalls === 1) {
          return firstWrite.promise;
        }
        return mem.adapter.bulkUpsertCollectionDocs(col, items);
      },
    };

    const persistErrors: Array<string | null> = [];
    const coordinator = createSpacePersistenceCoordinator(adapter, {
      onPersistError: (_sid, msg) => persistErrors.push(msg),
    });

    const nodeA = makeSticky('note_a', '未落盘草稿', 'v1');
    coordinator.markNodesDirty(DEFAULT_SPACE_ID, [nodeA.id], [nodeA]);

    const firstFlushPromise = coordinator.flushSpace(DEFAULT_SPACE_ID);

    let secondSettled = false;
    const secondFlushPromise = coordinator.flushSpace(DEFAULT_SPACE_ID).then((ok) => {
      secondSettled = true;
      return ok;
    });

    // 让微任务队列排空，验证第二个 flush 仍在等待第一个飞行请求
    await Promise.resolve();
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    // 令第一个飞行请求失败
    firstWrite.reject(new Error('SQLITE_BUSY'));

    const [firstOk, secondOk] = await Promise.all([firstFlushPromise, secondFlushPromise]);
    expect(firstOk).toBe(false);
    expect(secondOk).toBe(false);
    expect(coordinator.hasPendingWork(DEFAULT_SPACE_ID)).toBe(true);
    expect(persistErrors[persistErrors.length - 1]).toBe('SQLITE_BUSY');

    // 用户点击「重试保存」后，下一次 flush 可完整落盘并清除错误态
    const retryOk = await coordinator.flushSpace(DEFAULT_SPACE_ID);
    expect(retryOk).toBe(true);
    expect(coordinator.hasPendingWork(DEFAULT_SPACE_ID)).toBe(false);
    expect(persistErrors[persistErrors.length - 1]).toBeNull();

    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    expect(Array.from(mem.getCol(keys.nodesCollection).keys())).toEqual(['note_a']);
  });

  test('飞行写请求期间新增编辑 v2：成功时第二个 flush 持续排空 v2；失败时绝不用旧 v1 覆盖新 v2', async () => {
    const mem = createMemoryStorage();
    const firstWrite = createDeferred<unknown>();
    let calls = 0;

    const adapter: SpacePersistenceAdapter = {
      ...mem.adapter,
      async bulkUpsertCollectionDocs(col, items) {
        calls += 1;
        if (calls === 1) {
          await firstWrite.promise;
        }
        return mem.adapter.bulkUpsertCollectionDocs(col, items);
      },
    };

    const coordinator = createSpacePersistenceCoordinator(adapter);
    const v1 = makeSticky('note_edit', '卡片', 'v1');
    const v2 = makeSticky('note_edit', '卡片', 'v2-latest');
    coordinator.markNodesDirty(DEFAULT_SPACE_ID, [v1.id], [v1]);

    // 场景 A：v1 失败时，飞行中已写入脏集的 v2 必须保留不被 v1 覆盖
    const p1 = coordinator.flushSpace(DEFAULT_SPACE_ID);
    coordinator.markNodesDirty(DEFAULT_SPACE_ID, [v2.id], [v2]);
    firstWrite.reject(new Error('disk full'));
    expect(await p1).toBe(false);

    const retryOk = await coordinator.flushSpace(DEFAULT_SPACE_ID);
    expect(retryOk).toBe(true);

    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    const saved = mem.getCol(keys.nodesCollection).get('note_edit') as unknown as StickyNode;
    expect(saved.content).toBe('v2-latest');

    // 场景 B：v3 飞行中产生 v4，等待中的第二个 flush 必须排空 v4 后才返回 true
    const gate = createDeferred<unknown>();
    let stage = 0;
    const adapter2: SpacePersistenceAdapter = {
      ...mem.adapter,
      async bulkUpsertCollectionDocs(col, items) {
        stage += 1;
        if (stage === 1) {
          await gate.promise;
        }
        return mem.adapter.bulkUpsertCollectionDocs(col, items);
      },
    };
    const coord2 = createSpacePersistenceCoordinator(adapter2);
    const v3 = makeSticky('note_drain', '卡片', 'v3');
    const v4 = makeSticky('note_drain', '卡片', 'v4-final');
    coord2.markNodesDirty(DEFAULT_SPACE_ID, [v3.id], [v3]);

    const flush1 = coord2.flushSpace(DEFAULT_SPACE_ID);
    coord2.markNodesDirty(DEFAULT_SPACE_ID, [v4.id], [v4]);
    const flush2 = coord2.flushSpace(DEFAULT_SPACE_ID);

    gate.resolve(undefined);
    const [ok1, ok2] = await Promise.all([flush1, flush2]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(coord2.hasPendingWork(DEFAULT_SPACE_ID)).toBe(false);

    const drained = mem.getCol(keys.nodesCollection).get('note_drain') as unknown as StickyNode;
    expect(drained.content).toBe('v4-final');
  });

  test('蓝图覆写导入当前空间必须清理「UI 已删除但尚未落盘」的旧节点与旧连线，杜绝刷新后复活', async () => {
    const mem = createMemoryStorage();
    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);

    // 初始数据库已有 old 节点与 old_wire 连线
    const oldNode = makeSticky('old', '旧卡片');
    const keepHelper = makeSticky('old_b', '旧卡片B');
    const oldWire = makeWire('wire_old', oldNode.id, keepHelper.id);
    mem.getCol(keys.nodesCollection).set(oldNode.id, oldNode as unknown as Record<string, unknown>);
    mem.getCol(keys.nodesCollection).set(keepHelper.id, keepHelper as unknown as Record<string, unknown>);
    mem.getCol(keys.wiresCollection).set(oldWire.id, oldWire as unknown as Record<string, unknown>);

    const coordinator = createSpacePersistenceCoordinator(mem.adapter);

    // 用户在 UI 删除了 old 和 wire_old，尚在 280 ms 防抖窗口内未落盘
    coordinator.markNodesDeleted(DEFAULT_SPACE_ID, ['old']);
    coordinator.markWiresDeleted(DEFAULT_SPACE_ID, ['wire_old']);

    // 此时 UI 可见节点仅有 ['old_b']，用户立刻导入仅含 ['new'] 的蓝图覆盖当前空间
    const newNode = makeSticky('new', '蓝图新卡');
    await coordinator.replaceSpaceContent({
      spaceId: DEFAULT_SPACE_ID,
      nextNodes: [newNode],
      nextWires: [],
      visibleNodeIds: ['old_b'],
      visibleWireIds: [],
    });

    // 数据库必须严格只剩 ['new']，被 UI 删除但未落盘的 old 和 wire_old 彻底清除
    expect(Array.from(mem.getCol(keys.nodesCollection).keys())).toEqual(['new']);
    expect(Array.from(mem.getCol(keys.wiresCollection).keys())).toEqual([]);
    expect(coordinator.pendingBatches.size).toBe(0);
  });

  test('蓝图覆写导入失败语义：首个写失败前完整还原旧待写批次；发生部分写入后标记 partialMutation', async () => {
    const mem = createMemoryStorage();
    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    const oldNode = makeSticky('old_card', '旧卡片');
    mem.getCol(keys.nodesCollection).set(oldNode.id, oldNode as unknown as Record<string, unknown>);

    // 1. 首个写盘失败：还原旧待写批次且 partialMutation === false
    let restoredCalled = false;
    const failBeforeMutateAdapter: SpacePersistenceAdapter = {
      ...mem.adapter,
      async bulkUpsertCollectionDocs() {
        throw new Error('storage offline');
      },
    };
    const coord1 = createSpacePersistenceCoordinator(failBeforeMutateAdapter);
    const unsaved = makeSticky('unsaved_edit', '未保存草稿');
    coord1.markNodesDirty(DEFAULT_SPACE_ID, [unsaved.id], [unsaved]);

    let caught1: unknown;
    try {
      await coord1.replaceSpaceContent({
        spaceId: DEFAULT_SPACE_ID,
        nextNodes: [makeSticky('imported', '导入卡')],
        nextWires: [],
        visibleNodeIds: ['old_card'],
        visibleWireIds: [],
        onRestorePendingBatch: () => {
          restoredCalled = true;
        },
      });
    } catch (err) {
      caught1 = err;
    }
    expect(caught1).toBeInstanceOf(ReplaceSpacePartialMutationError);
    expect((caught1 as ReplaceSpacePartialMutationError).partialMutation).toBe(false);
    expect(restoredCalled).toBe(true);
    expect(coord1.hasPendingWork(DEFAULT_SPACE_ID)).toBe(true);

    // 2. 新节点已写盘后清理旧节点失败：标记 partialMutation === true 供前端重载对齐
    const failOnDeleteAdapter: SpacePersistenceAdapter = {
      ...mem.adapter,
      async deleteCollectionDoc() {
        throw new Error('delete lock timeout');
      },
    };
    const coord2 = createSpacePersistenceCoordinator(failOnDeleteAdapter);
    let caught2: unknown;
    try {
      await coord2.replaceSpaceContent({
        spaceId: DEFAULT_SPACE_ID,
        nextNodes: [makeSticky('imported_2', '导入卡2')],
        nextWires: [],
        visibleNodeIds: ['old_card'],
        visibleWireIds: [],
      });
    } catch (err) {
      caught2 = err;
    }
    expect(caught2).toBeInstanceOf(ReplaceSpacePartialMutationError);
    expect((caught2 as ReplaceSpacePartialMutationError).partialMutation).toBe(true);
  });

  test('首次主空间播种可恢复状态机：节点成功但连线失败后，重试可按固定模板 ID 自动补齐缺失连线并完成标记', async () => {
    const mem = createMemoryStorage();
    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    let failWireOnce = true;
    const nodeUpsertCalls: number[] = [];
    const wireUpsertCalls: number[] = [];

    const flakyAdapter: SpacePersistenceAdapter = {
      ...mem.adapter,
      async bulkUpsertCollectionDocs(col, items) {
        if (col === keys.nodesCollection) {
          nodeUpsertCalls.push(items.length);
        } else if (col === keys.wiresCollection) {
          wireUpsertCalls.push(items.length);
          if (failWireOnce) {
            failWireOnce = false;
            throw new Error('wires write timeout');
          }
        }
        return mem.adapter.bulkUpsertCollectionDocs(col, items);
      },
    };

    // 第一次水合：节点落盘成功（4 条），连线落盘失败
    await expect(
      hydrateSpaceWithRecoverableSeed({
        spaceId: DEFAULT_SPACE_ID,
        adapter: flakyAdapter,
        createStarterScene: createStarterSceneFixture,
      })
    ).rejects.toThrow('wires write timeout');

    expect(mem.kv.get(STAGE1_SEED_KV_KEY)).toBe('seeding');
    expect(mem.getCol(keys.nodesCollection).size).toBe(4);
    expect(mem.getCol(keys.wiresCollection).size).toBe(0);

    // 用户点击「重新加载画布」重试：即便已有 4 张节点，仍能识别 seeding 态并精准补齐 2 条连线（不重复写节点）
    const recovered = await hydrateSpaceWithRecoverableSeed({
      spaceId: DEFAULT_SPACE_ID,
      adapter: flakyAdapter,
      createStarterScene: createStarterSceneFixture,
    });

    expect(recovered.seeded).toBe(true);
    expect(recovered.nodes.map((n) => n.id)).toEqual([
      'bot_plan_starter',
      'bot_maker_starter',
      'widget_rhythm_starter',
      'grow_zone_starter',
    ]);
    expect(recovered.wires.map((w) => w.id)).toEqual([
      'wire_plan_to_rhythm',
      'wire_maker_to_rhythm',
    ]);
    expect(nodeUpsertCalls).toEqual([4]); // 重试未重复写入节点
    expect(wireUpsertCalls).toEqual([2, 2]);
    expect(mem.kv.get(STAGE1_SEED_KV_KEY)).toBe('done');

    // 播种完成后即使用户清空画布，再次水合也绝不重新播种
    mem.getCol(keys.nodesCollection).clear();
    mem.getCol(keys.wiresCollection).clear();
    const emptyAfterDelete = await hydrateSpaceWithRecoverableSeed({
      spaceId: DEFAULT_SPACE_ID,
      adapter: flakyAdapter,
      createStarterScene: createStarterSceneFixture,
    });
    expect(emptyAfterDelete.seeded).toBe(false);
    expect(emptyAfterDelete.nodes).toEqual([]);
    expect(emptyAfterDelete.wires).toEqual([]);
  });

  test('母版播种边界：节点失败/标记 done 失败均可恢复，且既有老用户画布绝不被母版覆盖', async () => {
    // 场景 A：已写入 seeding 且仅落盘了 2 条连线（节点写入失败）→ 重试自动补齐 4 张节点并保留 2 条连线
    const memA = createMemoryStorage();
    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    const starter = createStarterSceneFixture();
    memA.kv.set(STAGE1_SEED_KV_KEY, 'seeding');
    for (const w of starter.wires) {
      memA.getCol(keys.wiresCollection).set(w.id, w as unknown as Record<string, unknown>);
    }
    const resA = await hydrateSpaceWithRecoverableSeed({
      spaceId: DEFAULT_SPACE_ID,
      adapter: memA.adapter,
      createStarterScene: createStarterSceneFixture,
    });
    expect(resA.seeded).toBe(true);
    expect(resA.nodes.length).toBe(4);
    expect(resA.wires.length).toBe(2);
    expect(memA.kv.get(STAGE1_SEED_KV_KEY)).toBe('done');

    // 场景 B：节点与连线全部落盘成功但 putKV('done') 失败 → 重试不重复写盘，直接落盘 done 并完整返回
    const memB = createMemoryStorage();
    let failDoneOnce = true;
    const bulkCallsB: string[] = [];
    const adapterB: SpacePersistenceAdapter = {
      ...memB.adapter,
      async bulkUpsertCollectionDocs(col, items) {
        bulkCallsB.push(`${col}:${items.length}`);
        return memB.adapter.bulkUpsertCollectionDocs(col, items);
      },
      async putKV(k, v) {
        if (k === STAGE1_SEED_KV_KEY && v === 'done' && failDoneOnce) {
          failDoneOnce = false;
          throw new Error('kv write failed');
        }
        return memB.adapter.putKV(k, v);
      },
    };
    await expect(
      hydrateSpaceWithRecoverableSeed({
        spaceId: DEFAULT_SPACE_ID,
        adapter: adapterB,
        createStarterScene: createStarterSceneFixture,
      })
    ).rejects.toThrow('kv write failed');
    expect(bulkCallsB.length).toBe(2);

    const resB = await hydrateSpaceWithRecoverableSeed({
      spaceId: DEFAULT_SPACE_ID,
      adapter: adapterB,
      createStarterScene: createStarterSceneFixture,
    });
    expect(resB.seeded).toBe(true);
    expect(resB.nodes.length).toBe(4);
    expect(resB.wires.length).toBe(2);
    expect(bulkCallsB.length).toBe(2); // 重试零重复写盘
    expect(memB.kv.get(STAGE1_SEED_KV_KEY)).toBe('done');

    // 场景 C：升级前老用户主空间已有自定义卡片且无 seeding 标记 → 原样保留绝不覆盖
    const memC = createMemoryStorage();
    const legacy = makeSticky('legacy_user_card', '老用户卡片');
    memC.getCol(keys.nodesCollection).set(legacy.id, legacy as unknown as Record<string, unknown>);
    const resC = await hydrateSpaceWithRecoverableSeed({
      spaceId: DEFAULT_SPACE_ID,
      adapter: memC.adapter,
      createStarterScene: createStarterSceneFixture,
    });
    expect(resC.seeded).toBe(false);
    expect(resC.nodes.map((n) => n.id)).toEqual(['legacy_user_card']);
  });

  test('蓝图导入期间互斥锁：并发脏写与快照同步被拒绝，导入结束后 UI 与存储严格一致（不残留 late）', async () => {
    const mem = createMemoryStorage();
    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    const readGate = createDeferred<void>();

    const pausedAdapter: SpacePersistenceAdapter = {
      ...mem.adapter,
      async loadAllCollectionDocs(col) {
        await readGate.promise;
        return mem.adapter.loadAllCollectionDocs(col);
      },
    };

    const coordinator = createSpacePersistenceCoordinator(pausedAdapter);
    const importedNode = makeSticky('imported', '导入卡片');
    const lateNode = makeSticky('late', '导入途中误触新卡');

    // 启动覆写导入并停在读取门控处
    const importPromise = coordinator.replaceSpaceContent({
      spaceId: DEFAULT_SPACE_ID,
      nextNodes: [importedNode],
      nextWires: [],
      visibleNodeIds: [],
      visibleWireIds: [],
    });

    expect(coordinator.isReplacing(DEFAULT_SPACE_ID)).toBe(true);

    // 模拟导入期间并发编辑与快照同步：必须被互斥锁拦截，不得进入待写批次
    const accepted = coordinator.markNodesDirty(DEFAULT_SPACE_ID, [lateNode.id], [lateNode]);
    coordinator.syncSnapshots(DEFAULT_SPACE_ID, [lateNode], []);
    expect(accepted).toBe(false);
    expect(coordinator.hasPendingWork(DEFAULT_SPACE_ID)).toBe(false);

    // 模拟重入并发导入：立即报错拒绝
    await expect(
      coordinator.replaceSpaceContent({
        spaceId: DEFAULT_SPACE_ID,
        nextNodes: [],
        nextWires: [],
        visibleNodeIds: [],
        visibleWireIds: [],
      })
    ).rejects.toThrow('正在导入覆写');

    // 释放读取完成导入
    readGate.resolve();
    await importPromise;
    expect(coordinator.isReplacing(DEFAULT_SPACE_ID)).toBe(false);

    // 导入完成后以 UI 仅含 imported 的状态刷盘：存储必须严格只剩 ['imported']，绝不混入 late
    const flushed = await coordinator.flushSpace(DEFAULT_SPACE_ID, () => ({
      nodes: [importedNode],
      wires: [],
    }));
    expect(flushed).toBe(true);
    expect(Array.from(mem.getCol(keys.nodesCollection).keys())).toEqual(['imported']);
    expect(coordinator.pendingBatches.size).toBe(0);
  });

  test('超大画布（10,001 节点）分页全量读取与覆写空蓝图：两种路径均零遗漏，且不完整分页显式报错', async () => {
    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    const totalCount = 10_001;

    // 1. 构造含 10,001 条节点的内存集合并通过 500 条/页分页查询
    const memPaginated = createMemoryStorage();
    const nodesCol = memPaginated.getCol(keys.nodesCollection);
    for (let i = 0; i < totalCount; i += 1) {
      const id = `n${i}`;
      nodesCol.set(id, { id, kind: 'sticky', title: id, x: 0, y: 0, w: 200, h: 120, zIndex: 10 });
    }

    const queryPage = async <T = Record<string, unknown>>(
      collection: string,
      opts: { limit: number; offset: number }
    ) => {
      const entries = Array.from(memPaginated.getCol(collection).entries());
      const slice = entries.slice(opts.offset, opts.offset + opts.limit).map(([id, data]) => ({
        id,
        data: data as T,
      }));
      return { items: slice, total: entries.length };
    };

    // 验证 loadAllCollectionDocsFromQuery 读满全部 10,001 条（突破旧 20×500=10,000 截断）
    const loadedAll = await loadAllCollectionDocsFromQuery(queryPage, keys.nodesCollection, 500);
    expect(loadedAll.length).toBe(totalCount);
    expect(loadedAll[totalCount - 1]?.id).toBe('n10000');

    // 验证无 clearCollection 降级路径下，覆写合法空蓝图彻底清除全部 10,001 条（不残留 n10000）
    const paginatedAdapter: SpacePersistenceAdapter = {
      ...memPaginated.adapter,
      loadAllCollectionDocs: (col) => loadAllCollectionDocsFromQuery(queryPage, col, 500),
    };
    const coordFallback = createSpacePersistenceCoordinator(paginatedAdapter);
    await coordFallback.replaceSpaceContent({
      spaceId: DEFAULT_SPACE_ID,
      nextNodes: [],
      nextWires: [],
      visibleNodeIds: [],
      visibleWireIds: [],
    });
    expect(memPaginated.getCol(keys.nodesCollection).size).toBe(0);

    // 2. 验证生产单 SQLite 事务 replaceCollections 路径：
    //    在真实 SQLite 数据库中分别对新节点写入、新连线写入与视口写入注入故障，验证失败时 100% 保留旧画布，重试后原子落盘，并验证 10,001 条原子清零
    const tmpDir = mkdtempSync(join(tmpdir(), 'bj-sqlite-replace-'));
    const paths = resolveWorkspacePaths(tmpDir);
    const colStore = createCollectionStore(paths);
    const adminDb = new Database(paths.collectionsDbPath);
    const kvStore = new Map<string, unknown>();
    let failNextKvWrite = false;

    try {
      const sqliteAdapter: SpacePersistenceAdapter = {
        loadAllCollectionDocs: (col) =>
          loadAllCollectionDocsFromQuery(
            async <T = Record<string, unknown>>(c: string, opts: { limit: number; offset: number }) =>
              colStore.query<T & Record<string, unknown>>(c, opts),
            col,
            500
          ),
        bulkUpsertCollectionDocs: async (col, items) => colStore.bulkUpsert(col, items),
        deleteCollectionDoc: async (col, id) => colStore.remove(col, id),
        replaceCollections: async (entries) => colStore.replaceCollections(entries),
        getKV: async <T>(k: string) =>
          kvStore.has(k) ? { found: true, value: structuredClone(kvStore.get(k)) as T } : { found: false },
        putKV: async (k: string, v: unknown) => {
          if (failNextKvWrite) {
            failNextKvWrite = false;
            throw new Error('kv write offline');
          }
          kvStore.set(k, structuredClone(v));
          return { ok: true };
        },
      };

      const oldA = makeSticky('oldA', '旧卡片A', '重要内容A');
      const oldB = makeSticky('oldB', '旧卡片B', '重要内容B');
      const oldWire = makeWire('oldWire', oldA.id, oldB.id);
      const oldViewport = { x: 12, y: 34, zoom: 1.1 };
      colStore.bulkUpsert(keys.nodesCollection, [
        { id: oldA.id, data: oldA as unknown as Record<string, unknown> },
        { id: oldB.id, data: oldB as unknown as Record<string, unknown> },
      ]);
      colStore.bulkUpsert(keys.wiresCollection, [
        { id: oldWire.id, data: oldWire as unknown as Record<string, unknown> },
      ]);
      kvStore.set(keys.viewportKvKey, oldViewport);

      const coordAtomic = createSpacePersistenceCoordinator(sqliteAdapter);
      const unsavedDraft = makeSticky('draft_before_import', '导入前未落盘草稿', '保留草稿');
      coordAtomic.markNodesDirty(DEFAULT_SPACE_ID, [unsavedDraft.id], [unsavedDraft]);

      const newA = makeSticky('newA', '新蓝图卡片A', '全新内容A');
      const newB = makeSticky('newB', '新蓝图卡片B', '全新内容B');
      const newWire = makeWire('newWire', newA.id, newB.id);
      const newViewport = { x: 200, y: 180, zoom: 0.9 };

      // 故障注入 #1：新节点写入触发 SQLite 错误 → 整笔事务回滚，旧节点/旧连线/旧视口/旧待写批次 100% 保留
      adminDb.exec(`
        CREATE TRIGGER fail_new_node BEFORE INSERT ON collection_docs
        WHEN NEW.collection = '${keys.nodesCollection}' AND NEW.id = 'newB'
        BEGIN SELECT RAISE(ABORT, 'injected node write failure'); END;
      `);
      let restoredOnNodeFail = false;
      let errNodeFail: unknown;
      try {
        await coordAtomic.replaceSpaceContent({
          spaceId: DEFAULT_SPACE_ID,
          nextNodes: [newA, newB],
          nextWires: [newWire],
          nextViewport: newViewport,
          visibleNodeIds: [oldA.id, oldB.id],
          visibleWireIds: [oldWire.id],
          onRestorePendingBatch: () => {
            restoredOnNodeFail = true;
          },
        });
      } catch (e) {
        errNodeFail = e;
      }
      adminDb.exec('DROP TRIGGER fail_new_node;');

      expect(errNodeFail).toBeInstanceOf(ReplaceSpacePartialMutationError);
      expect((errNodeFail as ReplaceSpacePartialMutationError).partialMutation).toBe(false);
      expect(restoredOnNodeFail).toBe(true);
      expect(coordAtomic.hasPendingWork(DEFAULT_SPACE_ID)).toBe(true);
      expect(colStore.query(keys.nodesCollection, { limit: 100 }).items.map((d) => d.id).sort()).toEqual(['oldA', 'oldB']);
      expect((colStore.get(keys.nodesCollection, 'oldA')?.data as unknown as StickyNode).content).toBe('重要内容A');
      expect(colStore.query(keys.wiresCollection, { limit: 100 }).items.map((d) => d.id)).toEqual(['oldWire']);
      expect(kvStore.get(keys.viewportKvKey)).toEqual(oldViewport);

      // 故障注入 #2：新节点已写入同事务后，新连线写入触发 SQLite 错误 → 整笔事务回滚（含新节点与清空操作），旧画布 100% 完整保留
      adminDb.exec(`
        CREATE TRIGGER fail_new_wire BEFORE INSERT ON collection_docs
        WHEN NEW.collection = '${keys.wiresCollection}' AND NEW.id = 'newWire'
        BEGIN SELECT RAISE(ABORT, 'injected wire write failure'); END;
      `);
      let errWireFail: unknown;
      try {
        await coordAtomic.replaceSpaceContent({
          spaceId: DEFAULT_SPACE_ID,
          nextNodes: [newA, newB],
          nextWires: [newWire],
          nextViewport: newViewport,
          visibleNodeIds: [oldA.id, oldB.id],
          visibleWireIds: [oldWire.id],
        });
      } catch (e) {
        errWireFail = e;
      }
      adminDb.exec('DROP TRIGGER fail_new_wire;');

      expect(errWireFail).toBeInstanceOf(ReplaceSpacePartialMutationError);
      expect((errWireFail as ReplaceSpacePartialMutationError).partialMutation).toBe(false);
      expect(colStore.query(keys.nodesCollection, { limit: 100 }).items.map((d) => d.id).sort()).toEqual(['oldA', 'oldB']);
      expect((colStore.get(keys.nodesCollection, 'oldB')?.data as unknown as StickyNode).content).toBe('重要内容B');
      expect(colStore.query(keys.wiresCollection, { limit: 100 }).items.map((d) => d.id)).toEqual(['oldWire']);
      expect(kvStore.get(keys.viewportKvKey)).toEqual(oldViewport);

      // 故障解除后重试 → 原子替换成功，得到完整新画布与新视口
      const retryRes = await coordAtomic.replaceSpaceContent({
        spaceId: DEFAULT_SPACE_ID,
        nextNodes: [newA, newB],
        nextWires: [newWire],
        nextViewport: newViewport,
        visibleNodeIds: [oldA.id, oldB.id],
        visibleWireIds: [oldWire.id],
      });
      expect(retryRes.viewportSaveError).toBeNull();
      expect(colStore.query(keys.nodesCollection, { limit: 100 }).items.map((d) => d.id).sort()).toEqual(['newA', 'newB']);
      expect((colStore.get(keys.nodesCollection, 'newA')?.data as unknown as StickyNode).content).toBe('全新内容A');
      expect(colStore.query(keys.wiresCollection, { limit: 100 }).items.map((d) => d.id)).toEqual(['newWire']);
      expect(kvStore.get(keys.viewportKvKey)).toEqual(newViewport);

      // 故障注入 #3：同次导入节点与连线已原子提交，仅视口 KV 写入失败 → 显式上报 viewportSaveError，不破坏已提交新画布
      failNextKvWrite = true;
      const vpFailRes = await coordAtomic.replaceSpaceContent({
        spaceId: DEFAULT_SPACE_ID,
        nextNodes: [newA],
        nextWires: [],
        nextViewport: { x: 500, y: 400, zoom: 1.5 },
        visibleNodeIds: [newA.id, newB.id],
        visibleWireIds: [newWire.id],
      });
      expect(vpFailRes.viewportSaveError).toBe('kv write offline');
      expect(colStore.query(keys.nodesCollection, { limit: 100 }).items.map((d) => d.id)).toEqual(['newA']);
      expect(colStore.query(keys.wiresCollection, { limit: 100 }).items).toEqual([]);

      // 超大画布 10,001 条节点原子替换为空蓝图 → 剩余严格 0 条
      const bigItems: Array<{ id: string; data: Record<string, unknown> }> = [];
      for (let i = 0; i < totalCount; i += 1) {
        bigItems.push({ id: `big_${i}`, data: { id: `big_${i}`, title: `t${i}` } });
      }
      colStore.bulkUpsert(keys.nodesCollection, bigItems);
      expect(colStore.query(keys.nodesCollection, { limit: 1 }).total).toBeGreaterThanOrEqual(totalCount);

      await coordAtomic.replaceSpaceContent({
        spaceId: DEFAULT_SPACE_ID,
        nextNodes: [],
        nextWires: [],
        visibleNodeIds: [],
        visibleWireIds: [],
      });
      expect(colStore.query(keys.nodesCollection, { limit: 10 }).total).toBe(0);
      expect(colStore.query(keys.wiresCollection, { limit: 10 }).total).toBe(0);
    } finally {
      adminDb.close(false);
      colStore.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. 验证服务端声称 total=1500 但提前返回空页时必须显式报错，绝不静默截断
    await expect(
      loadAllCollectionDocsFromQuery(
        async (_col, opts) =>
          opts.offset === 0
            ? { items: [{ id: 'only_1', data: {} as Record<string, unknown> }], total: 1500 }
            : { items: [], total: 1500 },
        keys.nodesCollection,
        500
      )
    ).rejects.toThrow('不完整');
  });

  test('静态 AST 契约回归：App 与 InfiniteCanvas 回调稳定且水合 effect 彻底与父组件通知回调解耦（杜绝重载闭环）', () => {
    const repoRoot = join(import.meta.dir, '..');
    const appPath = join(repoRoot, 'grow', 'ui', 'src', 'App.tsx');
    const canvasPath = join(repoRoot, 'grow', 'ui', 'src', 'canvas', 'InfiniteCanvas.tsx');

    const appSrc = readFileSync(appPath, 'utf8');
    const canvasSrc = readFileSync(canvasPath, 'utf8');

    const appAst = ts.createSourceFile(appPath, appSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const canvasAst = ts.createSourceFile(canvasPath, canvasSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

    // 1. 检查 App.tsx 中 <InfiniteCanvas /> 的关键回调 prop 不使用内联箭头函数
    let foundInfiniteCanvasJsx = false;
    const inlineForbiddenProps: string[] = [];
    const checkedProps = new Set([
      'onToast',
      'onHydrationChange',
      'onRunningChange',
      'onOpenProviderSettings',
      'onViewportChange',
      'onNodesChange',
    ]);

    function visitApp(node: ts.Node) {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        node.tagName.getText(appAst) === 'InfiniteCanvas'
      ) {
        foundInfiniteCanvasJsx = true;
        for (const prop of node.attributes.properties) {
          if (ts.isJsxAttribute(prop) && checkedProps.has(prop.name.getText(appAst))) {
            const init = prop.initializer;
            if (
              init &&
              ts.isJsxExpression(init) &&
              init.expression &&
              (ts.isArrowFunction(init.expression) || ts.isFunctionExpression(init.expression))
            ) {
              inlineForbiddenProps.push(prop.name.getText(appAst));
            }
          }
        }
      }
      ts.forEachChild(node, visitApp);
    }
    visitApp(appAst);

    expect(foundInfiniteCanvasJsx).toBe(true);
    expect(inlineForbiddenProps).toEqual([]);

    // 2. 检查 InfiniteCanvas.tsx 中调用 hydrateSpaceWithRecoverableSeed 的 useEffect 依赖列表
    let hydrationDeps: string[] | null = null;
    let flushPersistenceDeps: string[] | null = null;
    let emitHydrationDeps: string[] | null = null;

    function extractArrayIdentifiers(expr: ts.Expression, sf: ts.SourceFile): string[] {
      if (!ts.isArrayLiteralExpression(expr)) return ['<non-array>'];
      return expr.elements.map((el) => el.getText(sf));
    }

    function visitCanvas(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(canvasAst) === 'useEffect') {
        const bodyText = node.arguments[0]?.getText(canvasAst) ?? '';
        if (bodyText.includes('hydrateSpaceWithRecoverableSeed') && node.arguments[1]) {
          hydrationDeps = extractArrayIdentifiers(node.arguments[1], canvasAst);
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer)) {
        const varName = node.name.text;
        if (node.initializer.expression.getText(canvasAst) === 'useCallback' && node.initializer.arguments[1]) {
          if (varName === 'flushPersistence') {
            flushPersistenceDeps = extractArrayIdentifiers(node.initializer.arguments[1], canvasAst);
          } else if (varName === 'emitHydrationChange') {
            emitHydrationDeps = extractArrayIdentifiers(node.initializer.arguments[1], canvasAst);
          }
        }
      }
      ts.forEachChild(node, visitCanvas);
    }
    visitCanvas(canvasAst);

    expect(hydrationDeps).toEqual(['spaceId', 'loadAttempt', 'emitHydrationChange', 'flushPersistence']);
    expect(emitHydrationDeps).toEqual([]);
    expect(flushPersistenceDeps).toEqual(['getLiveSpaceState']);
  });

  test('旧版双 Bot 演示母版一次性无损升级到方案 A，保留用户自建便签且不覆盖已改动画布', async () => {
    const now = '2026-12-10T10:00:00.000Z';
    const makePlanAScene = (): { nodes: CanvasNode[]; wires: CanvasWire[] } => {
      const maker: BotCardNode = {
        id: 'bot_maker_starter',
        kind: 'bot_card',
        agentId: 'builder',
        title: '我的 Bot',
        subtitle: '专属 AI 伙伴 · 随时对话与搭工具',
        avatarVariant: 'orb',
        providerLabel: 'Gemini',
        botStatus: 'idle',
        sessionId: '',
        chatOpen: false,
        x: 94,
        y: 172,
        w: 304,
        h: 156,
        zIndex: 12,
        createdAt: now,
        updatedAt: now,
      };
      const guide = makeSticky('sticky_guide_starter', '随手试试这样玩', '点上方长成组件');
      return {
        nodes: [maker, guide],
        wires: [],
      };
    };

    const mem = createMemoryStorage();
    const keys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    mem.kv.set(STAGE1_SEED_KV_KEY, 'done');

    const legacyPlan: BotCardNode = {
      id: 'bot_plan_starter',
      kind: 'bot_card',
      agentId: 'architect',
      title: '规划 Bot',
      subtitle: '动态形象 · 构思与拆解',
      avatarVariant: 'robot',
      providerLabel: 'Claude',
      botStatus: 'idle',
      sessionId: '',
      chatOpen: false,
      x: 96,
      y: 189,
      w: 318,
      h: 152,
      zIndex: 11,
      createdAt: now,
      updatedAt: now,
    };
    const legacyMaker: BotCardNode = {
      id: 'bot_maker_starter',
      kind: 'bot_card',
      agentId: 'builder',
      title: '造物 Bot',
      subtitle: '正在为「今日节奏」同步本地存储…',
      avatarVariant: 'sketch',
      providerLabel: 'Gemini',
      botStatus: 'running',
      sessionId: '',
      chatOpen: false,
      x: 96,
      y: 415,
      w: 318,
      h: 156,
      zIndex: 12,
      createdAt: now,
      updatedAt: now,
    };
    const userNote = makeSticky('sticky_user_custom', '我的自定义便签', '绝不能丢');
    mem.getCol(keys.nodesCollection).set(legacyPlan.id, legacyPlan as unknown as Record<string, unknown>);
    mem.getCol(keys.nodesCollection).set(legacyMaker.id, legacyMaker as unknown as Record<string, unknown>);
    mem.getCol(keys.nodesCollection).set(userNote.id, userNote as unknown as Record<string, unknown>);

    const upgraded = await hydrateSpaceWithRecoverableSeed({
      spaceId: DEFAULT_SPACE_ID,
      adapter: mem.adapter,
      createStarterScene: makePlanAScene,
      upgradeLegacyStarter: {
        versionKey: STAGE1_STARTER_PLAN_A_KV_KEY,
        createStarterScene: makePlanAScene,
      },
    });

    expect(upgraded.seeded).toBe(true);
    expect(upgraded.nodes.some((n) => n.id === 'bot_plan_starter')).toBe(false);
    expect(upgraded.nodes.some((n) => n.id === 'sticky_guide_starter')).toBe(true);
    expect(upgraded.nodes.some((n) => n.id === 'sticky_user_custom')).toBe(true);
    const makerAfter = upgraded.nodes.find((n) => n.id === 'bot_maker_starter') as BotCardNode;
    expect(makerAfter.botStatus).toBe('idle');
    expect(mem.kv.get(STAGE1_STARTER_PLAN_A_KV_KEY)).toBe('done');

    // 删除新引导便签后重新水合，绝不重复复活
    mem.getCol(keys.nodesCollection).delete('sticky_guide_starter');
    const secondLoad = await hydrateSpaceWithRecoverableSeed({
      spaceId: DEFAULT_SPACE_ID,
      adapter: mem.adapter,
      createStarterScene: makePlanAScene,
      upgradeLegacyStarter: {
        versionKey: STAGE1_STARTER_PLAN_A_KV_KEY,
        createStarterScene: makePlanAScene,
      },
    });
    expect(secondLoad.seeded).toBe(false);
    expect(secondLoad.nodes.some((n) => n.id === 'sticky_guide_starter')).toBe(false);
    expect(secondLoad.nodes.some((n) => n.id === 'sticky_user_custom')).toBe(true);
  });
});
