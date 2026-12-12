import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearCollection,
  deleteCollectionDoc,
  insertCollectionDoc,
  queryCollection,
  socket,
  updateCollectionDoc,
  type CollectionQueryOptions,
} from './api';
import type { CollectionDoc } from './types';

export interface UseCollectionResult<T> {
  items: CollectionDoc<T>[];
  total: number;
  loading: boolean;
  error: string | null;
  refresh: (override?: CollectionQueryOptions) => Promise<void>;
  insert: (data: T, id?: string) => Promise<CollectionDoc<T>>;
  update: (id: string, patch: Partial<T>) => Promise<CollectionDoc<T> | null>;
  remove: (id: string) => Promise<boolean>;
  clear: () => Promise<void>;
}

/**
 * 一行使用本地 SQLite 集合表（支持万级数据条件筛选、排序、分页与中文全文秒搜）：
 * - 切集合名时自动隔离旧状态，防跨集合污染
 * - 自动订阅内核 db:changed 广播实时同步
 */
export function useCollection<T extends Record<string, unknown> = Record<string, unknown>>(
  collection: string,
  options: CollectionQueryOptions = {}
): UseCollectionResult<T> {
  const [state, setState] = useState<{
    col: string;
    items: CollectionDoc<T>[];
    total: number;
    loading: boolean;
    error: string | null;
  }>({ col: collection, items: [], total: 0, loading: true, error: null });

  const optsJson = JSON.stringify(options);
  const optsRef = useRef(options);
  optsRef.current = options;
  const reqSeqRef = useRef(0);

  const refresh = useCallback(async (override?: CollectionQueryOptions) => {
    const seq = ++reqSeqRef.current;
    const targetCol = collection;
    setState((prev) => ({
      col: targetCol,
      items: prev.col === targetCol ? prev.items : [],
      total: prev.col === targetCol ? prev.total : 0,
      loading: true,
      error: null,
    }));
    try {
      const res = await queryCollection<T>(targetCol, override ?? optsRef.current);
      if (reqSeqRef.current !== seq) return;
      setState({ col: targetCol, items: res.items, total: res.total, loading: false, error: null });
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      setState((prev) => ({
        col: targetCol,
        items: prev.col === targetCol ? prev.items : [],
        total: prev.col === targetCol ? prev.total : 0,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [collection]);

  useEffect(() => {
    void refresh();
  }, [collection, optsJson, refresh]);

  useEffect(() => {
    return socket.subscribe((ev) => {
      if (ev.type === 'db:changed' && ev.collection === collection) {
        void refresh();
      }
    });
  }, [collection, refresh]);

  const insert = useCallback(async (data: T, id?: string) => {
    const created = await insertCollectionDoc<T>(collection, data, id);
    await refresh();
    return created;
  }, [collection, refresh]);

  const update = useCallback(async (id: string, patch: Partial<T>) => {
    const updated = await updateCollectionDoc<T>(collection, id, patch);
    await refresh();
    return updated;
  }, [collection, refresh]);

  const remove = useCallback(async (id: string) => {
    const ok = await deleteCollectionDoc(collection, id);
    await refresh();
    return ok;
  }, [collection, refresh]);

  const clear = useCallback(async () => {
    await clearCollection(collection);
    await refresh();
  }, [collection, refresh]);

  const activeItems = state.col === collection ? state.items : [];
  const activeTotal = state.col === collection ? state.total : 0;
  const activeLoading = state.col === collection ? state.loading : true;
  const activeError = state.col === collection ? state.error : null;

  return {
    items: activeItems,
    total: activeTotal,
    loading: activeLoading,
    error: activeError,
    refresh,
    insert,
    update,
    remove,
    clear,
  };
}
