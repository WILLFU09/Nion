import React, { useCallback, useEffect, useState } from 'react';

interface TauriCoreLike {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauriInvoke(): TauriCoreLike['invoke'] | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    __TAURI__?: { core?: TauriCoreLike };
    __TAURI_INTERNALS__?: { invoke?: TauriCoreLike['invoke'] };
  };
  return w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke ?? null;
}

export function isTauriDesktop(): boolean {
  return getTauriInvoke() !== null;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'button, a, input, textarea, select, [role="button"], [role="tab"], [role="switch"], [role="menuitem"], [data-no-window-drag="true"]',
    ),
  );
}

/** 在顶部标题区空白处按下左键即原生拖动窗口；双击切换最大化/还原 */
export function handleWindowDragMouseDown(e: React.MouseEvent): void {
  if (e.button !== 0 || isInteractiveTarget(e.target)) return;
  const invoke = getTauriInvoke();
  if (!invoke) return;
  if (e.detail >= 2) {
    e.preventDefault();
    void invoke<boolean>('window_toggle_maximize').catch(() => {});
    return;
  }
  void invoke('window_start_dragging').catch(() => {});
}

/**
 * Cindy 同款无边框窗口右上极简控制组（— / □ / ×）：
 * - 仅在无相桌面壳（Tauri WebView2）中显示，浏览器模式自动隐身；
 * - 瓷白 / 暖纸 / 暗墨三套皮肤全自动复用 CSS 变量，无系统白条割裂感；
 * - 关闭按钮沿用桌面壳 CloseRequested 隐藏到托盘逻辑，悬停呈克制苹果红。
 */
export function WindowControls({ className = '' }: { className?: string }) {
  const [desktop, setDesktop] = useState<boolean>(() => isTauriDesktop());
  const [maximized, setMaximized] = useState(false);

  const syncMaximized = useCallback(() => {
    const invoke = getTauriInvoke();
    if (!invoke) return;
    void invoke<boolean>('window_is_maximized')
      .then((val) => {
        if (typeof val === 'boolean') setMaximized(val);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const ok = isTauriDesktop();
    setDesktop(ok);
    if (!ok) return;
    syncMaximized();
    window.addEventListener('resize', syncMaximized);
    return () => window.removeEventListener('resize', syncMaximized);
  }, [syncMaximized]);

  if (!desktop) return null;

  const invoke = getTauriInvoke();
  const handleMinimize = () => {
    void invoke?.('window_minimize').catch(() => {});
  };
  const handleToggleMaximize = () => {
    void invoke?.<boolean>('window_toggle_maximize')
      .then((next) => {
        if (typeof next === 'boolean') setMaximized(next);
      })
      .catch(() => {});
  };
  const handleClose = () => {
    void invoke?.('window_close').catch(() => {});
  };

  return (
    <div
      data-testid="window-controls"
      data-no-window-drag="true"
      className={`pointer-events-auto inline-flex shrink-0 items-center gap-0.5 ${className}`}
    >
      <span
        aria-hidden="true"
        className="mx-1.5 h-4 w-[1px] bg-[var(--hairline-strong)] opacity-75"
      />
      <button
        type="button"
        data-testid="win-btn-min"
        title="最小化"
        aria-label="最小化窗口"
        onClick={handleMinimize}
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-95"
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
          <path d="M2 6h8" />
        </svg>
      </button>

      <button
        type="button"
        data-testid="win-btn-max"
        title={maximized ? '还原窗口' : '最大化'}
        aria-label={maximized ? '还原窗口' : '最大化窗口'}
        onClick={handleToggleMaximize}
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-95"
      >
        {maximized ? (
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="3.8" width="6.2" height="6.2" rx="1.2" />
            <path d="M4.2 3.8V2.8A1.1 1.1 0 0 1 5.3 1.7h4A1.1 1.1 0 0 1 10.4 2.8v4a1.1 1.1 0 0 1-1.1 1.1H8.2" />
          </svg>
        ) : (
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
            <rect x="2.1" y="2.1" width="7.8" height="7.8" rx="1.4" />
          </svg>
        )}
      </button>

      <button
        type="button"
        data-testid="win-btn-close"
        title="隐藏到托盘（Alt+Space 随时呼出）"
        aria-label="关闭窗口"
        onClick={handleClose}
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[#FF3B30] hover:text-white active:scale-95"
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
          <path d="M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8" />
        </svg>
      </button>
    </div>
  );
}

/**
 * 画布/Bot 视图顶部透明沉浸拖拽带：
 * 位于 z-[28]（低于 z-30 顶栏悬浮胶囊、高于画布与 Bot 背景），
 * 顶栏按钮之间的所有空白处与最顶边缘均可直接拖窗或双击最大化，完全不阻挡按钮点击。
 */
export function FramelessCanvasDragStrip() {
  const [desktop, setDesktop] = useState<boolean>(() => isTauriDesktop());
  useEffect(() => {
    setDesktop(isTauriDesktop());
  }, []);
  if (!desktop) return null;

  return (
    <div
      aria-hidden="true"
      data-testid="frameless-drag-strip"
      onMouseDown={handleWindowDragMouseDown}
      className="fixed inset-x-0 top-0 z-[28] h-[54px] select-none"
    />
  );
}
