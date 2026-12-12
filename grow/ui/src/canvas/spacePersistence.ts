import { DEFAULT_SPACE_ID, getSpaceStorageKeys } from '../lib/spaces';
import {
  normalizeCanvasNode,
  normalizeCanvasWire,
  type CanvasNode,
  type CanvasWire,
  type ViewportState,
} from './types';

export const STAGE1_SEED_KV_KEY = 'baijing:stage1_master_seeded_v1';
export const STAGE1_STARTER_PLAN_A_KV_KEY = 'baijing:stage1_starter_plan_a_v2';

export type StarterSeedState = 'seeding' | 'done' | boolean;

export interface RawCollectionDoc {
  id: string;
  data: Record<string, unknown>;
}

export type CollectionPageQueryFn = <T = Record<string, unknown>>(
  collection: string,
  opts: { limit: number; offset: number; orderBy?: string; order?: 'asc' | 'desc' }
) => Promise<{ items: Array<{ id: string; data: T }>; total: number }>;

/**
 * 完整分页读取本地集合直至真实 total，无硬截断上限；
 * 若服务端在未达 total 前返回空页则显式报错，绝不静默截断遗漏旧数据。
 */
export async function loadAllCollectionDocsFromQuery<T = Record<string, unknown>>(
  queryPage: CollectionPageQueryFn,
  collection: string,
  pageSize = 500
): Promise<Array<{ id: string; data: T }>> {
  const safePageSize = Math.max(1, Math.min(500, Math.floor(pageSize)));
  const all: Array<{ id: string; data: T }> = [];
  const seenIds = new Set<string>();
  let offset = 0;
  let pagesRead = 0;

  while (true) {
    const res = await queryPage<T>(collection, {
      limit: safePageSize,
      offset,
      orderBy: 'createdAt',
      order: 'asc',
    });
    const items = Array.isArray(res.items) ? res.items : [];
    const total =
      typeof res.total === 'number' && Number.isFinite(res.total) && res.total >= 0
        ? Math.floor(res.total)
        : items.length;

    for (const doc of items) {
      if (!seenIds.has(doc.id)) {
        seenIds.add(doc.id);
        all.push({ id: doc.id, data: doc.data });
      }
    }

    offset += items.length;
    pagesRead += 1;

    if (offset >= total && all.length >= total) {
      break;
    }
    if (items.length === 0) {
      if (all.length < total) {
        throw new Error(`读取本地集合「${collection}」不完整（已读 ${all.length} / 共 ${total} 条）`);
      }
      break;
    }
    const maxPages = Math.max(200, Math.ceil(total / safePageSize) + 8);
    if (pagesRead >= maxPages) {
      throw new Error(`读取本地集合「${collection}」分页超出安全步数（已读 ${all.length} / 共 ${total} 条）`);
    }
  }

  return all;
}

export interface ReplaceCollectionBatchEntry {
  collection: string;
  items: Array<{ id?: string; data: Record<string, unknown> }>;
}

export interface SpacePersistenceAdapter {
  loadAllCollectionDocs: (collection: string) => Promise<RawCollectionDoc[]>;
  bulkUpsertCollectionDocs: (
    collection: string,
    items: Array<{ id: string; data: Record<string, unknown> }>
  ) => Promise<unknown>;
  deleteCollectionDoc: (collection: string, id: string) => Promise<unknown>;
  /** 生产单 SQLite 事务多集合原子替换（节点+连线同事务提交/回滚） */
  replaceCollections?: (entries: ReplaceCollectionBatchEntry[]) => Promise<unknown>;
  getKV: <T>(key: string) => Promise<{ found: boolean; value?: T }>;
  putKV: (key: string, value: unknown) => Promise<unknown>;
}

export interface ReplaceSpaceContentResult {
  viewportSaveError: string | null;
}

export interface SpacePendingBatch {
  spaceId: string;
  nodesCollection: string;
  wiresCollection: string;
  dirtyNodeIds: Set<string>;
  deletedNodeIds: Set<string>;
  dirtyWireIds: Set<string>;
  deletedWireIds: Set<string>;
  nodeSnapshots: Map<string, CanvasNode>;
  wireSnapshots: Map<string, CanvasWire>;
}

export interface SpaceLiveState {
  nodes: readonly CanvasNode[];
  wires: readonly CanvasWire[];
}

export class ReplaceSpacePartialMutationError extends Error {
  readonly partialMutation: boolean;

  constructor(message: string, partialMutation: boolean) {
    super(message);
    this.name = 'ReplaceSpacePartialMutationError';
    this.partialMutation = partialMutation;
  }
}

export interface SpacePersistenceCoordinatorCallbacks {
  onPersistError?: (spaceId: string, message: string | null) => void;
  onToastError?: (message: string) => void;
}

export interface ReplaceSpaceContentOptions {
  spaceId: string;
  nextNodes: CanvasNode[];
  nextWires: CanvasWire[];
  nextViewport?: ViewportState;
  visibleNodeIds: readonly string[];
  visibleWireIds: readonly string[];
  getLiveState?: (spaceId: string) => SpaceLiveState | null;
  onRestorePendingBatch?: () => void;
}

function batchHasWork(batch: SpacePendingBatch): boolean {
  return (
    batch.dirtyNodeIds.size > 0 ||
    batch.deletedNodeIds.size > 0 ||
    batch.dirtyWireIds.size > 0 ||
    batch.deletedWireIds.size > 0
  );
}

function snapshotBatch(
  batch: SpacePendingBatch,
  latestNodes?: readonly CanvasNode[],
  latestWires?: readonly CanvasWire[]
): void {
  if (latestNodes) {
    const nodeMap = new Map<string, CanvasNode>();
    for (const n of latestNodes) nodeMap.set(n.id, n);
    for (const id of batch.dirtyNodeIds) {
      const hit = nodeMap.get(id);
      if (hit) batch.nodeSnapshots.set(id, hit);
    }
  }
  if (latestWires) {
    const wireMap = new Map<string, CanvasWire>();
    for (const w of latestWires) wireMap.set(w.id, w);
    for (const id of batch.dirtyWireIds) {
      const hit = wireMap.get(id);
      if (hit) batch.wireSnapshots.set(id, hit);
    }
  }
}

function serializeNodeForStorage(doc: CanvasNode): Record<string, unknown> {
  const cleanDoc = doc.kind === 'session' ? { ...doc, isRunning: false } : { ...doc };
  return cleanDoc as unknown as Record<string, unknown>;
}

export function createSpacePersistenceCoordinator(
  adapter: SpacePersistenceAdapter,
  callbacks: SpacePersistenceCoordinatorCallbacks = {}
) {
  const pendingBatches = new Map<string, SpacePendingBatch>();
  const inFlightOps = new Map<string, Promise<boolean>>();
  const replacingSpaces = new Set<string>();

  function getOrCreateBatch(spaceId: string): SpacePendingBatch {
    let batch = pendingBatches.get(spaceId);
    if (!batch) {
      const keys = getSpaceStorageKeys(spaceId);
      batch = {
        spaceId,
        nodesCollection: keys.nodesCollection,
        wiresCollection: keys.wiresCollection,
        dirtyNodeIds: new Set<string>(),
        deletedNodeIds: new Set<string>(),
        dirtyWireIds: new Set<string>(),
        deletedWireIds: new Set<string>(),
        nodeSnapshots: new Map<string, CanvasNode>(),
        wireSnapshots: new Map<string, CanvasWire>(),
      };
      pendingBatches.set(spaceId, batch);
    }
    return batch;
  }

  function mergeRestoredBatch(spaceId: string, restored: SpacePendingBatch): void {
    const existing = pendingBatches.get(spaceId);
    if (!existing) {
      pendingBatches.set(spaceId, restored);
      return;
    }
    for (const id of restored.dirtyNodeIds) {
      if (!existing.deletedNodeIds.has(id) && !existing.dirtyNodeIds.has(id)) {
        existing.dirtyNodeIds.add(id);
        const snap = restored.nodeSnapshots.get(id);
        if (snap) existing.nodeSnapshots.set(id, snap);
      }
    }
    for (const id of restored.deletedNodeIds) {
      if (!existing.dirtyNodeIds.has(id)) {
        existing.deletedNodeIds.add(id);
      }
    }
    for (const id of restored.dirtyWireIds) {
      if (!existing.deletedWireIds.has(id) && !existing.dirtyWireIds.has(id)) {
        existing.dirtyWireIds.add(id);
        const snap = restored.wireSnapshots.get(id);
        if (snap) existing.wireSnapshots.set(id, snap);
      }
    }
    for (const id of restored.deletedWireIds) {
      if (!existing.dirtyWireIds.has(id)) {
        existing.deletedWireIds.add(id);
      }
    }
  }

  function markNodesDirty(
    spaceId: string,
    ids: Iterable<string>,
    latestNodes?: readonly CanvasNode[]
  ): boolean {
    if (replacingSpaces.has(spaceId)) return false;
    const batch = getOrCreateBatch(spaceId);
    for (const id of ids) {
      batch.deletedNodeIds.delete(id);
      batch.dirtyNodeIds.add(id);
    }
    if (latestNodes) snapshotBatch(batch, latestNodes, undefined);
    return true;
  }

  function markNodesDeleted(spaceId: string, ids: Iterable<string>): boolean {
    if (replacingSpaces.has(spaceId)) return false;
    const batch = getOrCreateBatch(spaceId);
    for (const id of ids) {
      batch.dirtyNodeIds.delete(id);
      batch.nodeSnapshots.delete(id);
      batch.deletedNodeIds.add(id);
    }
    return true;
  }

  function markWiresDirty(
    spaceId: string,
    ids: Iterable<string>,
    latestWires?: readonly CanvasWire[]
  ): boolean {
    if (replacingSpaces.has(spaceId)) return false;
    const batch = getOrCreateBatch(spaceId);
    for (const id of ids) {
      batch.deletedWireIds.delete(id);
      batch.dirtyWireIds.add(id);
    }
    if (latestWires) snapshotBatch(batch, undefined, latestWires);
    return true;
  }

  function markWiresDeleted(spaceId: string, ids: Iterable<string>): boolean {
    if (replacingSpaces.has(spaceId)) return false;
    const batch = getOrCreateBatch(spaceId);
    for (const id of ids) {
      batch.dirtyWireIds.delete(id);
      batch.wireSnapshots.delete(id);
      batch.deletedWireIds.add(id);
    }
    return true;
  }

  function syncSnapshots(
    spaceId: string,
    latestNodes?: readonly CanvasNode[],
    latestWires?: readonly CanvasWire[]
  ): void {
    if (replacingSpaces.has(spaceId)) return;
    const batch = pendingBatches.get(spaceId);
    if (batch) snapshotBatch(batch, latestNodes, latestWires);
  }

  async function runSingleFlushPass(
    spaceId: string,
    batch: SpacePendingBatch,
    getLiveState?: (spaceId: string) => SpaceLiveState | null
  ): Promise<boolean> {
    const live = getLiveState?.(spaceId);
    if (live) snapshotBatch(batch, live.nodes, live.wires);

    const toUpsertNodeIds = Array.from(batch.dirtyNodeIds);
    const toDeleteNodeIds = Array.from(batch.deletedNodeIds);
    const toUpsertWireIds = Array.from(batch.dirtyWireIds);
    const toDeleteWireIds = Array.from(batch.deletedWireIds);

    if (
      toUpsertNodeIds.length === 0 &&
      toDeleteNodeIds.length === 0 &&
      toUpsertWireIds.length === 0 &&
      toDeleteWireIds.length === 0
    ) {
      return true;
    }

    const upsertNodePayload: Array<{ id: string; doc: CanvasNode; data: Record<string, unknown> }> = [];
    for (const id of toUpsertNodeIds) {
      const doc = batch.nodeSnapshots.get(id);
      if (!doc) continue;
      upsertNodePayload.push({
        id,
        doc,
        data: serializeNodeForStorage(doc),
      });
    }

    const upsertWirePayload: Array<{ id: string; wire: CanvasWire; data: Record<string, unknown> }> = [];
    for (const id of toUpsertWireIds) {
      const w = batch.wireSnapshots.get(id);
      if (!w) continue;
      upsertWirePayload.push({
        id,
        wire: w,
        data: w as unknown as Record<string, unknown>,
      });
    }

    for (const id of toUpsertNodeIds) batch.dirtyNodeIds.delete(id);
    for (const id of toDeleteNodeIds) batch.deletedNodeIds.delete(id);
    for (const id of toUpsertWireIds) batch.dirtyWireIds.delete(id);
    for (const id of toDeleteWireIds) batch.deletedWireIds.delete(id);

    const errors: string[] = [];

    if (upsertNodePayload.length > 0) {
      try {
        await adapter.bulkUpsertCollectionDocs(
          batch.nodesCollection,
          upsertNodePayload.map((item) => ({ id: item.id, data: item.data }))
        );
        for (const item of upsertNodePayload) {
          if (!batch.dirtyNodeIds.has(item.id)) batch.nodeSnapshots.delete(item.id);
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : '保存画布卡片失败');
        for (const item of upsertNodePayload) {
          if (!batch.deletedNodeIds.has(item.id) && !batch.dirtyNodeIds.has(item.id)) {
            batch.dirtyNodeIds.add(item.id);
            batch.nodeSnapshots.set(item.id, item.doc);
          }
        }
      }
    }

    if (toDeleteNodeIds.length > 0) {
      const delResults = await Promise.allSettled(
        toDeleteNodeIds.map((id) => adapter.deleteCollectionDoc(batch.nodesCollection, id))
      );
      delResults.forEach((r, idx) => {
        if (r.status === 'rejected') {
          const id = toDeleteNodeIds[idx]!;
          errors.push(r.reason instanceof Error ? r.reason.message : '删除画布卡片失败');
          if (!batch.dirtyNodeIds.has(id)) batch.deletedNodeIds.add(id);
        }
      });
    }

    if (upsertWirePayload.length > 0) {
      try {
        await adapter.bulkUpsertCollectionDocs(
          batch.wiresCollection,
          upsertWirePayload.map((item) => ({ id: item.id, data: item.data }))
        );
        for (const item of upsertWirePayload) {
          if (!batch.dirtyWireIds.has(item.id)) batch.wireSnapshots.delete(item.id);
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : '保存连线失败');
        for (const item of upsertWirePayload) {
          if (!batch.deletedWireIds.has(item.id) && !batch.dirtyWireIds.has(item.id)) {
            batch.dirtyWireIds.add(item.id);
            batch.wireSnapshots.set(item.id, item.wire);
          }
        }
      }
    }

    if (toDeleteWireIds.length > 0) {
      const delResults = await Promise.allSettled(
        toDeleteWireIds.map((id) => adapter.deleteCollectionDoc(batch.wiresCollection, id))
      );
      delResults.forEach((r, idx) => {
        if (r.status === 'rejected') {
          const id = toDeleteWireIds[idx]!;
          errors.push(r.reason instanceof Error ? r.reason.message : '删除连线失败');
          if (!batch.dirtyWireIds.has(id)) batch.deletedWireIds.add(id);
        }
      });
    }

    if (!batchHasWork(batch)) {
      pendingBatches.delete(spaceId);
    }

    if (errors.length > 0) {
      const msg = errors[0] || '本地保存未完成，请点击重试';
      callbacks.onPersistError?.(spaceId, msg);
      callbacks.onToastError?.(`画布保存失败：${msg}`);
      return false;
    }

    callbacks.onPersistError?.(spaceId, null);
    return true;
  }

  /**
   * 按空间串行排空：若已有飞行中的持久化请求，严格等待其完成并继承其失败结果；
   * 若飞行期间又产生新编辑，持续排空直至无挂起改动才返回 true。
   */
  async function flushSpace(
    spaceId: string,
    getLiveState?: (spaceId: string) => SpaceLiveState | null
  ): Promise<boolean> {
    while (true) {
      if (inFlightOps.has(spaceId)) {
        const prevOk = await inFlightOps.get(spaceId)!;
        if (!prevOk) return false;
        continue;
      }

      const batch = pendingBatches.get(spaceId);
      if (!batch) return true;
      const live = getLiveState?.(spaceId);
      if (live) snapshotBatch(batch, live.nodes, live.wires);
      if (!batchHasWork(batch)) {
        pendingBatches.delete(spaceId);
        return true;
      }

      const passPromise = runSingleFlushPass(spaceId, batch, getLiveState);
      inFlightOps.set(spaceId, passPromise);
      let passOk = false;
      try {
        passOk = await passPromise;
      } finally {
        if (inFlightOps.get(spaceId) === passPromise) {
          inFlightOps.delete(spaceId);
        }
      }

      if (!passOk) return false;
    }
  }

  async function flushAll(
    onlySpaceId?: string,
    getLiveState?: (spaceId: string) => SpaceLiveState | null
  ): Promise<boolean> {
    if (onlySpaceId) {
      return flushSpace(onlySpaceId, getLiveState);
    }
    const ids = new Set<string>([...pendingBatches.keys(), ...inFlightOps.keys()]);
    if (ids.size === 0) return true;
    const results = await Promise.all(
      Array.from(ids).map((sid) => flushSpace(sid, getLiveState))
    );
    return results.every(Boolean);
  }

  /**
   * 覆写替换整个空间的持久化内容（导入蓝图到当前空间）：
   * 1) 同步进入 replacingSpaces 互斥锁，导入期间拒绝同空间新脏写/快照漂移，彻底避免 UI 与存储分叉；
   * 2) 等待旧飞行请求结束；
   * 3) 生产路径使用单 SQLite 事务 `adapter.replaceCollections([nodes, wires])` 原子替换节点与连线：
   *    无论新节点还是新连线写入失败，SQLite 整笔回滚，100% 保留原有节点、连线、内容与旧视口，
   *    且 `partialMutation=false`，还原旧待写批次而不触发前端重读清历史；
   * 4) 同次导入的视口 KV 仅在节点+连线原子提交成功后写入；若视口保存单独失败，不回滚已提交画布，
   *    通过 `viewportSaveError` 显式上报前端提示用户，绝不静默吞错。
   */
  async function replaceSpaceContent(
    opts: ReplaceSpaceContentOptions
  ): Promise<ReplaceSpaceContentResult> {
    const { spaceId, nextNodes, nextWires, nextViewport, visibleNodeIds, visibleWireIds } = opts;
    if (replacingSpaces.has(spaceId)) {
      throw new Error('当前空间正在导入覆写，请等待本次导入完成');
    }
    replacingSpaces.add(spaceId);

    let gatePromise: Promise<boolean> | null = null;
    let resolveGate: (ok: boolean) => void = () => {};
    let detachedBatch: SpacePendingBatch | null = null;
    let dbMutated = false;

    try {
      while (inFlightOps.has(spaceId)) {
        await inFlightOps.get(spaceId)!.catch(() => false);
      }

      gatePromise = new Promise<boolean>((resolve) => {
        resolveGate = resolve;
      });
      inFlightOps.set(spaceId, gatePromise);

      const targetKeys = getSpaceStorageKeys(spaceId);
      detachedBatch = pendingBatches.get(spaceId) ?? null;
      if (detachedBatch) {
        const live = opts.getLiveState?.(spaceId);
        if (live) snapshotBatch(detachedBatch, live.nodes, live.wires);
        pendingBatches.delete(spaceId);
      }

      const serializedNodes = nextNodes.map((n) => ({
        id: n.id,
        data: serializeNodeForStorage(n),
      }));
      const serializedWires = nextWires.map((w) => ({
        id: w.id,
        data: w as unknown as Record<string, unknown>,
      }));

      if (adapter.replaceCollections) {
        // 单 SQLite 事务原子替换节点与连线集合：任意失败均整笔回滚，dbMutated 保持 false
        await adapter.replaceCollections([
          { collection: targetKeys.nodesCollection, items: serializedNodes },
          { collection: targetKeys.wiresCollection, items: serializedWires },
        ]);
        dbMutated = true;
      } else {
        const [dbNodes, dbWires] = await Promise.all([
          adapter.loadAllCollectionDocs(targetKeys.nodesCollection),
          adapter.loadAllCollectionDocs(targetKeys.wiresCollection),
        ]);

        const existingNodeIds = new Set<string>(visibleNodeIds);
        for (const doc of dbNodes) existingNodeIds.add(doc.id);
        if (detachedBatch) {
          for (const id of detachedBatch.deletedNodeIds) existingNodeIds.add(id);
          for (const id of detachedBatch.dirtyNodeIds) existingNodeIds.add(id);
        }

        const existingWireIds = new Set<string>(visibleWireIds);
        for (const doc of dbWires) existingWireIds.add(doc.id);
        if (detachedBatch) {
          for (const id of detachedBatch.deletedWireIds) existingWireIds.add(id);
          for (const id of detachedBatch.dirtyWireIds) existingWireIds.add(id);
        }

        const nextNodeSet = new Set(nextNodes.map((n) => n.id));
        const nextWireSet = new Set(nextWires.map((w) => w.id));
        const removedNodes = Array.from(existingNodeIds).filter((id) => !nextNodeSet.has(id));
        const removedWires = Array.from(existingWireIds).filter((id) => !nextWireSet.has(id));

        if (serializedNodes.length > 0) {
          await adapter.bulkUpsertCollectionDocs(targetKeys.nodesCollection, serializedNodes);
          dbMutated = true;
        }

        if (serializedWires.length > 0) {
          await adapter.bulkUpsertCollectionDocs(targetKeys.wiresCollection, serializedWires);
          dbMutated = true;
        }

        if (removedNodes.length > 0) {
          const delNodes = await Promise.allSettled(
            removedNodes.map((id) => adapter.deleteCollectionDoc(targetKeys.nodesCollection, id))
          );
          if (delNodes.some((r) => r.status === 'fulfilled')) dbMutated = true;
          const failedNodeDel = delNodes.find((r) => r.status === 'rejected');
          if (failedNodeDel && failedNodeDel.status === 'rejected') {
            throw new Error(
              failedNodeDel.reason instanceof Error
                ? `清理旧画布节点失败：${failedNodeDel.reason.message}`
                : '清理旧画布节点失败'
            );
          }
        }

        if (removedWires.length > 0) {
          const delWires = await Promise.allSettled(
            removedWires.map((id) => adapter.deleteCollectionDoc(targetKeys.wiresCollection, id))
          );
          if (delWires.some((r) => r.status === 'fulfilled')) dbMutated = true;
          const failedWireDel = delWires.find((r) => r.status === 'rejected');
          if (failedWireDel && failedWireDel.status === 'rejected') {
            throw new Error(
              failedWireDel.reason instanceof Error
                ? `清理旧画布连线失败：${failedWireDel.reason.message}`
                : '清理旧画布连线失败'
            );
          }
        }
      }

      // 视口仅在节点与连线完整落盘成功后写入；若视口保存单独失败，显式回报而不破坏已提交的新画布
      let viewportSaveError: string | null = null;
      if (nextViewport) {
        try {
          await adapter.putKV(targetKeys.viewportKvKey, nextViewport);
        } catch (vpErr) {
          viewportSaveError =
            vpErr instanceof Error ? vpErr.message : '保存导入后的视口位置失败';
        }
      }

      callbacks.onPersistError?.(spaceId, null);
      resolveGate(true);
      return { viewportSaveError };
    } catch (err) {
      if (!dbMutated && detachedBatch) {
        mergeRestoredBatch(spaceId, detachedBatch);
        opts.onRestorePendingBatch?.();
      }
      resolveGate(false);
      const msg = err instanceof Error ? err.message : '导入覆盖画布保存失败';
      throw new ReplaceSpacePartialMutationError(msg, dbMutated);
    } finally {
      if (gatePromise && inFlightOps.get(spaceId) === gatePromise) {
        inFlightOps.delete(spaceId);
      }
      replacingSpaces.delete(spaceId);
    }
  }

  return {
    pendingBatches,
    inFlightOps,
    replacingSpaces,
    markNodesDirty,
    markNodesDeleted,
    markWiresDirty,
    markWiresDeleted,
    syncSnapshots,
    flushSpace,
    flushAll,
    replaceSpaceContent,
    isReplacing: (spaceId: string) => replacingSpaces.has(spaceId),
    hasPendingWork: (spaceId: string) => {
      const b = pendingBatches.get(spaceId);
      return Boolean(b && batchHasWork(b));
    },
    hasInFlight: (spaceId: string) => inFlightOps.has(spaceId),
  };
}

export interface LegacyStarterUpgradeOptions {
  versionKey: string;
  createStarterScene: () => { nodes: CanvasNode[]; wires: CanvasWire[] };
}

export interface HydrateSpaceOptions {
  spaceId: string;
  adapter: SpacePersistenceAdapter;
  createStarterScene: () => { nodes: CanvasNode[]; wires: CanvasWire[] };
  seedKvKey?: string;
  /** 可选：对尚未修改过的旧版双 Bot 演示画布做一次性无损升级（绝不碰用户自建内容或已删母版） */
  upgradeLegacyStarter?: LegacyStarterUpgradeOptions;
}

export interface HydrateSpaceResult {
  nodes: CanvasNode[];
  wires: CanvasWire[];
  maxZ: number;
  seeded: boolean;
}

function resolveSeedState(seedKv: { found: boolean; value?: StarterSeedState }): 'none' | 'seeding' | 'done' {
  if (!seedKv.found) return 'none';
  if (seedKv.value === true || seedKv.value === 'done') return 'done';
  if (seedKv.value === 'seeding') return 'seeding';
  return 'none';
}

/**
 * 空间水合与可恢复的幂等母版播种状态机：
 * - 首次主空间为空时，先写入 `'seeding'` 标记，再按固定模板 ID 补齐缺失节点与连线，全部落盘成功后才写 `'done'`；
 * - 若任意一步（例如节点成功、连线失败）中断，重试时命中 `'seeding'`，自动补全缺失连线/节点并最终落盘 `'done'`，绝不会停留在缺连线的残缺模板态。
 */
export async function hydrateSpaceWithRecoverableSeed(
  opts: HydrateSpaceOptions
): Promise<HydrateSpaceResult> {
  const {
    spaceId,
    adapter,
    createStarterScene,
    seedKvKey = STAGE1_SEED_KV_KEY,
    upgradeLegacyStarter,
  } = opts;
  const boundKeys = getSpaceStorageKeys(spaceId);
  const isMainSpace = spaceId === DEFAULT_SPACE_ID;

  const [rawNodes, rawWires, seedKv, upgradeKv] = await Promise.all([
    adapter.loadAllCollectionDocs(boundKeys.nodesCollection),
    adapter.loadAllCollectionDocs(boundKeys.wiresCollection),
    isMainSpace
      ? adapter.getKV<StarterSeedState>(seedKvKey)
      : Promise.resolve<{ found: boolean; value?: StarterSeedState }>({ found: true, value: 'done' }),
    isMainSpace && upgradeLegacyStarter
      ? adapter.getKV<StarterSeedState>(upgradeLegacyStarter.versionKey)
      : Promise.resolve<{ found: boolean; value?: StarterSeedState }>({ found: true, value: 'done' }),
  ]);

  const parsedNodes: CanvasNode[] = [];
  let maxZ = 20;
  for (const item of rawNodes) {
    const n = normalizeCanvasNode(item.data, item.id);
    if (n) {
      parsedNodes.push(n);
      if (n.zIndex > maxZ) maxZ = n.zIndex;
    }
  }

  const seedState = resolveSeedState(seedKv);
  const shouldStartFreshSeed =
    isMainSpace && seedState === 'none' && parsedNodes.length === 0 && rawWires.length === 0;
  const shouldRecoverSeed = isMainSpace && seedState === 'seeding';

  if (shouldStartFreshSeed || shouldRecoverSeed) {
    if (shouldStartFreshSeed) {
      await adapter.putKV(seedKvKey, 'seeding');
    }

    const starter = createStarterScene();
    const existingNodeIds = new Set(parsedNodes.map((n) => n.id));
    const missingNodes = starter.nodes.filter((n) => !existingNodeIds.has(n.id));
    const mergedNodes = [...parsedNodes, ...missingNodes];
    const mergedNodeIds = new Set(mergedNodes.map((n) => n.id));

    const existingWires: CanvasWire[] = [];
    const existingWireIds = new Set<string>();
    for (const item of rawWires) {
      const w = normalizeCanvasWire(item.data, item.id);
      if (w && mergedNodeIds.has(w.fromNodeId) && mergedNodeIds.has(w.toNodeId)) {
        existingWires.push(w);
        existingWireIds.add(w.id);
      }
    }
    const missingWires = starter.wires.filter((w) => !existingWireIds.has(w.id));
    const mergedWires = [...existingWires, ...missingWires];

    if (missingNodes.length > 0) {
      await adapter.bulkUpsertCollectionDocs(
        boundKeys.nodesCollection,
        missingNodes.map((n) => ({
          id: n.id,
          data: serializeNodeForStorage(n),
        }))
      );
    }
    if (missingWires.length > 0) {
      await adapter.bulkUpsertCollectionDocs(
        boundKeys.wiresCollection,
        missingWires.map((w) => ({
          id: w.id,
          data: w as unknown as Record<string, unknown>,
        }))
      );
    }

    await adapter.putKV(seedKvKey, 'done');
    if (upgradeLegacyStarter) {
      await adapter.putKV(upgradeLegacyStarter.versionKey, 'done');
    }

    let mergedMaxZ = 20;
    for (const n of mergedNodes) {
      if (n.zIndex > mergedMaxZ) mergedMaxZ = n.zIndex;
    }
    return {
      nodes: mergedNodes,
      wires: mergedWires,
      maxZ: mergedMaxZ,
      seeded: true,
    };
  }

  const nodeIdSet = new Set(parsedNodes.map((n) => n.id));
  const parsedWires: CanvasWire[] = [];
  for (const item of rawWires) {
    const w = normalizeCanvasWire(item.data, item.id);
    if (w && nodeIdSet.has(w.fromNodeId) && nodeIdSet.has(w.toNodeId)) {
      parsedWires.push(w);
    }
  }

  // 一次性无损升级：仅当主空间仍保留未动过的旧双 Bot 演示母版时，平滑演进为「方案 A」单主角活白板；
  // 任何用户新增的便签/卡片/会话 100% 保留，若用户已删或改过旧母版则绝不干预。
  if (isMainSpace && seedState === 'done' && upgradeLegacyStarter && resolveSeedState(upgradeKv) !== 'done') {
    const legacyPlanBot = parsedNodes.find(
      (n) => n.id === 'bot_plan_starter' && n.kind === 'bot_card' && !n.sessionId && n.title === '规划 Bot'
    );
    const legacyMakerBot = parsedNodes.find(
      (n) =>
        n.id === 'bot_maker_starter' &&
        n.kind === 'bot_card' &&
        !n.sessionId &&
        (n.botStatus === 'running' || n.subtitle.includes('同步本地存储') || n.title === '造物 Bot')
    );
    const alreadyHasGuideSticky = parsedNodes.some((n) => n.id === 'sticky_guide_starter');

    if (legacyPlanBot && legacyMakerBot && !alreadyHasGuideSticky) {
      const fresh = upgradeLegacyStarter.createStarterScene();
      const freshById = new Map(fresh.nodes.map((n) => [n.id, n]));
      const nextNodes: CanvasNode[] = [];
      const upsertNodes: CanvasNode[] = [];
      const deleteNodeIds: string[] = ['bot_plan_starter'];

      for (const node of parsedNodes) {
        if (node.id === 'bot_plan_starter') continue;
        if (node.id === 'bot_maker_starter') {
          const upgraded = freshById.get('bot_maker_starter');
          if (upgraded) {
            nextNodes.push(upgraded);
            upsertNodes.push(upgraded);
            continue;
          }
        }
        if (
          node.id === 'widget_rhythm_starter' &&
          node.kind === 'live_widget' &&
          node.items.length === 3 &&
          node.items[0]?.id === 'rw_1' &&
          node.items[0]?.text === '核心设计方案确认'
        ) {
          const upgraded = freshById.get('widget_rhythm_starter');
          if (upgraded) {
            nextNodes.push(upgraded);
            upsertNodes.push(upgraded);
            continue;
          }
        }
        if (
          node.id === 'grow_zone_starter' &&
          node.kind === 'placeholder' &&
          !node.title.trim() &&
          !node.prompt.trim()
        ) {
          const upgraded = freshById.get('grow_zone_starter');
          if (upgraded) {
            nextNodes.push(upgraded);
            upsertNodes.push(upgraded);
            continue;
          }
        }
        nextNodes.push(node);
      }

      const guideSticky = freshById.get('sticky_guide_starter');
      if (guideSticky) {
        nextNodes.push(guideSticky);
        upsertNodes.push(guideSticky);
      }

      const nextNodeIds = new Set(nextNodes.map((n) => n.id));
      const deleteWireIds: string[] = [];
      const nextWires: CanvasWire[] = [];
      const existingWireIds = new Set<string>();
      for (const w of parsedWires) {
        if (w.id === 'wire_plan_to_rhythm' || !nextNodeIds.has(w.fromNodeId) || !nextNodeIds.has(w.toNodeId)) {
          deleteWireIds.push(w.id);
          continue;
        }
        nextWires.push(w);
        existingWireIds.add(w.id);
      }
      const upsertWires: CanvasWire[] = [];
      for (const fw of fresh.wires) {
        if (!existingWireIds.has(fw.id) && nextNodeIds.has(fw.fromNodeId) && nextNodeIds.has(fw.toNodeId)) {
          nextWires.push(fw);
          upsertWires.push(fw);
        }
      }

      if (upsertNodes.length > 0) {
        await adapter.bulkUpsertCollectionDocs(
          boundKeys.nodesCollection,
          upsertNodes.map((n) => ({ id: n.id, data: serializeNodeForStorage(n) }))
        );
      }
      for (const nid of deleteNodeIds) {
        await adapter.deleteCollectionDoc(boundKeys.nodesCollection, nid);
      }
      if (upsertWires.length > 0) {
        await adapter.bulkUpsertCollectionDocs(
          boundKeys.wiresCollection,
          upsertWires.map((w) => ({ id: w.id, data: w as unknown as Record<string, unknown> }))
        );
      }
      for (const wid of deleteWireIds) {
        await adapter.deleteCollectionDoc(boundKeys.wiresCollection, wid);
      }
      await adapter.putKV(upgradeLegacyStarter.versionKey, 'done');

      let upgradedMaxZ = 20;
      for (const n of nextNodes) {
        if (n.zIndex > upgradedMaxZ) upgradedMaxZ = n.zIndex;
      }
      return {
        nodes: nextNodes,
        wires: nextWires,
        maxZ: upgradedMaxZ,
        seeded: true,
      };
    }

    await adapter.putKV(upgradeLegacyStarter.versionKey, 'done');
  }

  return {
    nodes: parsedNodes,
    wires: parsedWires,
    maxZ,
    seeded: false,
  };
}
