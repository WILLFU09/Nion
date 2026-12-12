import { useCallback, useEffect, useRef, useState } from 'react';
import { getKV, putKV } from './api';
import { BEFORE_SWAP_EVENT } from './draftKeeper';

const WRITE_DEBOUNCE_MS = 240;

/**
 * 跨重启持久化 Hook：一行代码接入本地 `/api/kv/:key` 存储，支持乐观更新、防抖写入与安全切 key。
 */
export function useKV<T>(
  key: string,
  initialValue: T
): [T, (val: T | ((prev: T) => T)) => void, { loading: boolean }] {
  const initialRef = useRef(initialValue);
  initialRef.current = initialValue;

  const [state, setState] = useState<{ key: string; value: T }>({ key, value: initialValue });
  const [loading, setLoading] = useState(true);

  const dirtyRef = useRef(false);
  const activeKeyRef = useRef(key);
  const pendingRef = useRef<{ timer: number; key: string; value: T } | null>(null);

  const flushPending = useCallback((keepalive = false) => {
    const pending = pendingRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingRef.current = null;
    putKV(pending.key, pending.value, keepalive).catch(() => {
      // 网络暂不可用时保留本地乐观状态
    });
  }, []);

  useEffect(() => {
    activeKeyRef.current = key;
    dirtyRef.current = false;
    setState({ key, value: initialRef.current });
    setLoading(true);
    let cancelled = false;

    const onPageHide = () => flushPending(true);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener(BEFORE_SWAP_EVENT, onPageHide);

    getKV<T>(key)
      .then((res) => {
        if (cancelled || dirtyRef.current) return;
        setState({ key, value: res.found && res.value !== undefined ? res.value : initialRef.current });
      })
      .catch(() => {
        if (cancelled || dirtyRef.current) return;
        setState({ key, value: initialRef.current });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener(BEFORE_SWAP_EVENT, onPageHide);
      flushPending(false);
    };
  }, [key, flushPending]);

  const setValue = useCallback((updater: T | ((prev: T) => T)) => {
    dirtyRef.current = true;
    const targetKey = activeKeyRef.current;
    setState((prev) => {
      const baseValue = prev.key === targetKey ? prev.value : initialRef.current;
      const next = typeof updater === 'function' ? (updater as (p: T) => T)(baseValue) : updater;
      if (pendingRef.current) window.clearTimeout(pendingRef.current.timer);
      const timer = window.setTimeout(() => {
        pendingRef.current = null;
        putKV(targetKey, next).catch(() => { /* ignore transient error */ });
      }, WRITE_DEBOUNCE_MS);
      pendingRef.current = { timer, key: targetKey, value: next };
      return { key: targetKey, value: next };
    });
  }, []);

  const currentValue = state.key === key ? state.value : initialValue;
  return [currentValue, setValue, { loading }];
}
