import { useEffect, useRef } from 'react';

export type BusHandler<T = unknown> = (payload: T, topic: string) => void;

const listeners = new Map<string, Set<BusHandler<unknown>>>();

/**
 * 模块间松耦合事件广播（楼内对讲机）：
 * 单个监听者抛错会被隔离，绝不中断广播或连坐其他模块。
 */
export function emit<T = unknown>(topic: string, payload?: T): number {
  const key = topic.trim();
  if (!key) return 0;
  let notified = 0;
  const targets = [listeners.get(key), listeners.get('*')];
  for (const set of targets) {
    if (!set || set.size === 0) continue;
    for (const fn of Array.from(set)) {
      notified += 1;
      try {
        fn(payload as unknown, key);
      } catch {
        // 单个模块监听器异常不影响总线与其他模块
      }
    }
  }
  return notified;
}

/** 订阅指定事件主题（传 '*' 可监听全部主题），返回取消订阅函数 */
export function on<T = unknown>(topic: string, handler: BusHandler<T>): () => void {
  const key = topic.trim();
  if (!key) return () => {};
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  const wrapped = handler as BusHandler<unknown>;
  set.add(wrapped);
  return () => {
    const cur = listeners.get(key);
    if (!cur) return;
    cur.delete(wrapped);
    if (cur.size === 0) listeners.delete(key);
  };
}

/** 仅订阅一次事件 */
export function once<T = unknown>(topic: string, handler: BusHandler<T>): () => void {
  let off: () => void = () => {};
  off = on<T>(topic, (payload, t) => {
    off();
    handler(payload, t);
  });
  return off;
}

/** React 组件一行订阅模块总线事件（卸载自动清理，handler 更新不重绑） */
export function useBusEvent<T = unknown>(topic: string, handler: BusHandler<T>): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!topic.trim()) return;
    return on<T>(topic, (payload, t) => handlerRef.current(payload, t));
  }, [topic]);
}

/** 清空指定或全部监听器（主要用于测试隔离） */
export function clearBus(topic?: string): void {
  if (topic) listeners.delete(topic.trim());
  else listeners.clear();
}
