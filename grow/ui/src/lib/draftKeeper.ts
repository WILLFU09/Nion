export const BEFORE_SWAP_EVENT = 'dabaike:before-swap';
const DRAFT_SNAPSHOT_KEY = 'dabaike:swap-drafts-v1';
const SNAPSHOT_TTL_MS = 15_000;
const DEFAULT_IDLE_MS = 1800;
const DEFAULT_MAX_WAIT_MS = 6000;

const SKIPPED_INPUT_TYPES = new Set([
  'password',
  'hidden',
  'file',
  'button',
  'submit',
  'reset',
  'image',
]);

const MODIFIER_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Escape',
  'Tab',
]);

interface SavedField {
  key: string;
  kind: 'text' | 'checked' | 'contenteditable';
  value?: string;
  checked?: boolean;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  scrollTop?: number;
}

interface SavedScroll {
  key: string;
  scrollTop: number;
}

interface DraftSnapshot {
  savedAt: number;
  activeFieldKey: string | null;
  fields: SavedField[];
  scrolls: SavedScroll[];
}

let initialized = false;
let lastTypingAt = 0;
let isComposing = false;
let isRestoringInternally = false;
let reloadTimer: number | null = null;
let reloadPending = false;
const userEditedAfterRestore = new WeakSet<Element>();

function isEditableElement(node: EventTarget | null): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false;
  if (node instanceof HTMLTextAreaElement) return !node.disabled && !node.readOnly;
  if (node instanceof HTMLInputElement) {
    const type = (node.type || 'text').toLowerCase();
    return !SKIPPED_INPUT_TYPES.has(type) && !node.disabled && !node.readOnly;
  }
  return node.isContentEditable;
}

function getModuleScope(el: Element): string {
  return el.closest('[data-module-id]')?.getAttribute('data-module-id')?.trim() || '__canvas__';
}

function buildFieldEntries(): Array<{ el: HTMLElement; key: string }> {
  if (typeof document === 'undefined') return [];
  const raw = document.querySelectorAll<HTMLElement>(
    'input, textarea, [contenteditable="true"], [contenteditable=""]'
  );
  const counters = new Map<string, number>();
  const result: Array<{ el: HTMLElement; key: string }> = [];

  raw.forEach((el) => {
    if (!isEditableElement(el)) return;
    const scope = getModuleScope(el);
    let kindTag = 'ce';
    if (el instanceof HTMLInputElement) {
      kindTag = `input:${(el.type || 'text').toLowerCase()}`;
    } else if (el instanceof HTMLTextAreaElement) {
      kindTag = 'textarea';
    }

    const hint =
      el.id
        ? `id:${el.id}`
        : el.getAttribute('name')
          ? `name:${el.getAttribute('name')}`
          : el.getAttribute('data-draft-key')
            ? `dk:${el.getAttribute('data-draft-key')}`
            : el.getAttribute('placeholder')
              ? `ph:${el.getAttribute('placeholder')!.slice(0, 32)}`
              : el.getAttribute('aria-label')
                ? `al:${el.getAttribute('aria-label')!.slice(0, 32)}`
                : 'anon';

    const base = `${scope}::${kindTag}::${hint}`;
    const idx = counters.get(base) ?? 0;
    counters.set(base, idx + 1);
    result.push({ el, key: `${base}#${idx}` });
  });

  return result;
}

function buildScrollEntries(): Array<{ el: HTMLElement; key: string }> {
  if (typeof document === 'undefined') return [];
  const seen = new Set<HTMLElement>();
  const nodes = document.querySelectorAll<HTMLElement>(
    '.porcelain-scroll, [data-module-id], [data-scroll-keep]'
  );
  const counters = new Map<string, number>();
  const result: Array<{ el: HTMLElement; key: string }> = [];

  nodes.forEach((el) => {
    if (seen.has(el)) return;
    seen.add(el);
    const scope = getModuleScope(el);
    const hint = el.getAttribute('data-scroll-keep') || (el.classList.contains('porcelain-scroll') ? 'scroll' : 'box');
    const base = `${scope}::${hint}`;
    const idx = counters.get(base) ?? 0;
    counters.set(base, idx + 1);
    result.push({ el, key: `${base}#${idx}` });
  });

  return result;
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
}

function setNativeChecked(el: HTMLInputElement, checked: boolean): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
  if (descriptor?.set) {
    descriptor.set.call(el, checked);
  } else {
    el.checked = checked;
  }
}

function getContentEditableCaretOffset(el: HTMLElement): number | null {
  try {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    if (!el.contains(range.endContainer)) return null;
    const pre = range.cloneRange();
    pre.selectNodeContents(el);
    pre.setEnd(range.endContainer, range.endOffset);
    return pre.toString().length;
  } catch {
    return null;
  }
}

function setContentEditableCaretOffset(el: HTMLElement, offset: number): void {
  try {
    const sel = window.getSelection();
    if (!sel) return;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let remaining = Math.max(0, offset);
    let targetNode: Node = el;
    let targetOffset = el.childNodes.length;
    let node = walker.nextNode();
    while (node) {
      const len = node.textContent?.length ?? 0;
      if (remaining <= len) {
        targetNode = node;
        targetOffset = remaining;
        break;
      }
      remaining -= len;
      node = walker.nextNode();
    }
    const range = document.createRange();
    range.setStart(targetNode, targetOffset);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    // ignore selection errors
  }
}

/**
 * 热刷新前同步触发：
 * 1. 通知所有 useKV 实例立即 keepalive 冲刷防抖写入；
 * 2. 捕获页面内所有非密码输入框、文本域、contenteditable 及滚动条位置到短效 sessionStorage。
 */
export function prepareBeforeSwap(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(BEFORE_SWAP_EVENT));
  } catch {
    // ignore
  }

  const activeEl = document.activeElement;
  let activeFieldKey: string | null = null;
  const fields: SavedField[] = [];

  for (const { el, key } of buildFieldEntries()) {
    const isActive = activeEl === el;
    if (isActive) activeFieldKey = key;

    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
      fields.push({ key, kind: 'checked', checked: el.checked });
      continue;
    }

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (!el.value && !isActive) continue;
      let selectionStart: number | null = null;
      let selectionEnd: number | null = null;
      try {
        selectionStart = el.selectionStart;
        selectionEnd = el.selectionEnd;
      } catch {
        // email/number 等类型不支持 selectionStart
      }
      fields.push({
        key,
        kind: 'text',
        value: el.value,
        selectionStart,
        selectionEnd,
        scrollTop: el instanceof HTMLTextAreaElement ? el.scrollTop : undefined,
      });
      continue;
    }

    if (el.isContentEditable) {
      const text = el.textContent ?? '';
      if (!text && !isActive) continue;
      const offset = isActive ? getContentEditableCaretOffset(el) : null;
      fields.push({
        key,
        kind: 'contenteditable',
        value: text,
        selectionStart: offset,
        selectionEnd: offset,
        scrollTop: el.scrollTop,
      });
    }
  }

  const scrolls: SavedScroll[] = [];
  for (const { el, key } of buildScrollEntries()) {
    if (el.scrollTop > 0) {
      scrolls.push({ key, scrollTop: el.scrollTop });
    }
  }

  if (fields.length === 0 && scrolls.length === 0 && !activeFieldKey) return;

  const snapshot: DraftSnapshot = {
    savedAt: Date.now(),
    activeFieldKey,
    fields,
    scrolls,
  };

  try {
    sessionStorage.setItem(DRAFT_SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch {
    // 忽略配额限制
  }
}

/**
 * 页面重载后自动无感恢复未保存草稿、光标位置与滚动条（含懒加载 Suspense 增量观察，阅后即焚）。
 */
export function restoreDraftsAfterSwap(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(DRAFT_SNAPSHOT_KEY);
    if (raw !== null) sessionStorage.removeItem(DRAFT_SNAPSHOT_KEY);
  } catch {
    return;
  }
  if (!raw) return;

  let snapshot: DraftSnapshot;
  try {
    snapshot = JSON.parse(raw) as DraftSnapshot;
  } catch {
    return;
  }

  if (!snapshot || typeof snapshot.savedAt !== 'number') return;
  if (Date.now() - snapshot.savedAt > SNAPSHOT_TTL_MS) return;

  const pendingFields = new Map<string, SavedField>(
    Array.isArray(snapshot.fields) ? snapshot.fields.map((f) => [f.key, f]) : []
  );
  const pendingScrolls = new Map<string, number>(
    Array.isArray(snapshot.scrolls) ? snapshot.scrolls.map((s) => [s.key, s.scrollTop]) : []
  );
  let focusRestored = !snapshot.activeFieldKey;

  if (pendingFields.size === 0 && pendingScrolls.size === 0 && focusRestored) return;

  const applyAvailable = () => {
    isRestoringInternally = true;
    try {
      for (const { el, key } of buildFieldEntries()) {
        const saved = pendingFields.get(key);
        if (saved) {
          pendingFields.delete(key);
          if (!userEditedAfterRestore.has(el)) {
            if (saved.kind === 'checked' && el instanceof HTMLInputElement) {
              if (el.checked !== Boolean(saved.checked)) {
                setNativeChecked(el, Boolean(saved.checked));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }
            } else if (
              saved.kind === 'text' &&
              (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
            ) {
              const targetVal = saved.value ?? '';
              if (el.value !== targetVal) {
                setNativeValue(el, targetVal);
                el.dispatchEvent(new Event('input', { bubbles: true }));
              }
              if (typeof saved.scrollTop === 'number' && el instanceof HTMLTextAreaElement) {
                el.scrollTop = saved.scrollTop;
              }
            } else if (saved.kind === 'contenteditable' && el.isContentEditable) {
              const targetVal = saved.value ?? '';
              if ((el.textContent ?? '') !== targetVal) {
                el.textContent = targetVal;
                el.dispatchEvent(new Event('input', { bubbles: true }));
              }
              if (typeof saved.scrollTop === 'number') el.scrollTop = saved.scrollTop;
            }
          }
        }

        if (!focusRestored && key === snapshot.activeFieldKey) {
          focusRestored = true;
          const targetField = snapshot.fields.find((f) => f.key === key);
          const applyFocusAndCaret = () => {
            if (userEditedAfterRestore.has(el) && document.activeElement !== el) return;
            try {
              el.focus({ preventScroll: true });
              if (
                targetField &&
                (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
                typeof targetField.selectionStart === 'number' &&
                typeof targetField.selectionEnd === 'number'
              ) {
                el.setSelectionRange(targetField.selectionStart, targetField.selectionEnd);
              } else if (
                targetField &&
                el.isContentEditable &&
                typeof targetField.selectionStart === 'number'
              ) {
                setContentEditableCaretOffset(el, targetField.selectionStart);
              }
            } catch {
              // ignore focus/selection errors on unsupported types
            }
          };
          applyFocusAndCaret();
          window.requestAnimationFrame(applyFocusAndCaret);
        }
      }

      if (pendingScrolls.size > 0) {
        for (const { el, key } of buildScrollEntries()) {
          const top = pendingScrolls.get(key);
          if (top === undefined) continue;
          if (el.scrollHeight > el.clientHeight) {
            el.scrollTop = top;
            pendingScrolls.delete(key);
          }
        }
      }
    } finally {
      isRestoringInternally = false;
    }
  };

  let observer: MutationObserver | null = null;
  let hardStopTimer: number | null = null;

  const cleanup = () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (hardStopTimer !== null) {
      window.clearTimeout(hardStopTimer);
      hardStopTimer = null;
    }
  };

  const runPass = () => {
    applyAvailable();
    if (pendingFields.size === 0 && pendingScrolls.size === 0 && focusRestored) {
      cleanup();
    }
  };

  // 首帧恢复，若尚有懒加载 Suspense 模块未挂载，增量观察直至全部就位（最长 2500ms 自动释放）
  window.requestAnimationFrame(() => {
    runPass();
    if (pendingFields.size === 0 && pendingScrolls.size === 0 && focusRestored) return;

    observer = new MutationObserver(() => {
      runPass();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    hardStopTimer = window.setTimeout(cleanup, 2500);
  });
}

/**
 * 延迟安全热刷新：若用户 1800ms 内正在输入或处于中文 IME 组词态，自动等停笔后再刷新（最长等待 6000ms）。
 */
export function scheduleSafeReload(
  reloadFn: () => void,
  opts: { idleMs?: number; maxWaitMs?: number } = {}
): void {
  if (reloadPending) return;
  reloadPending = true;
  initDraftKeeper();

  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const requestedAt = Date.now();

  const execute = () => {
    if (reloadTimer !== null) {
      window.clearTimeout(reloadTimer);
      reloadTimer = null;
    }
    prepareBeforeSwap();
    reloadFn();
  };

  const check = () => {
    const now = Date.now();
    const elapsed = now - requestedAt;
    const sinceTyping = lastTypingAt > 0 ? now - lastTypingAt : Infinity;
    const activelyTyping = isComposing || sinceTyping < idleMs;

    if (!activelyTyping || elapsed >= maxWaitMs) {
      execute();
      return;
    }

    const remainingMax = Math.max(40, maxWaitMs - elapsed);
    const waitUntilIdle = isComposing ? 150 : Math.max(50, idleMs - sinceTyping + 25);
    reloadTimer = window.setTimeout(check, Math.min(remainingMax, waitUntilIdle));
  };

  check();
}

export function isUserActivelyTyping(idleMs = DEFAULT_IDLE_MS): boolean {
  return isComposing || (lastTypingAt > 0 && Date.now() - lastTypingAt < idleMs);
}

/**
 * 初始化全局键盘/IME 输入监听，并在首屏启动热刷新草稿自动恢复。
 */
export function initDraftKeeper(): void {
  if (initialized || typeof window === 'undefined' || typeof document === 'undefined') return;
  initialized = true;

  const markTyping = (target: EventTarget | null) => {
    if (isRestoringInternally) return;
    lastTypingAt = Date.now();
    if (target instanceof Element) {
      userEditedAfterRestore.add(target);
    }
  };

  document.addEventListener(
    'compositionstart',
    (e) => {
      isComposing = true;
      markTyping(e.target);
    },
    true
  );

  document.addEventListener(
    'compositionupdate',
    (e) => {
      isComposing = true;
      markTyping(e.target);
    },
    true
  );

  document.addEventListener(
    'compositionend',
    (e) => {
      isComposing = false;
      markTyping(e.target);
    },
    true
  );

  document.addEventListener(
    'input',
    (e) => {
      markTyping(e.target);
    },
    true
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (isRestoringInternally) return;
      if (MODIFIER_KEYS.has(e.key) || /^F\d{1,2}$/.test(e.key)) return;
      if (isEditableElement(e.target)) {
        markTyping(e.target);
      }
    },
    true
  );

  restoreDraftsAfterSwap();
}
