import {
  CANVAS_NODES_COLLECTION,
  CANVAS_VIEWPORT_KV_KEY,
  CANVAS_WIRES_COLLECTION,
  clampZoom,
  normalizeCanvasNode,
  normalizeCanvasWire,
  getNodeKindLabel,
  type CanvasNode,
  type CanvasWire,
  type ViewportState,
} from '../canvas/types';

/* ==================== 多空间画布模型（每空间独立持久化 + 绑定 scopeKey + 纵向嵌套子画布） ==================== */

export interface CanvasSpace {
  id: string;
  name: string;
  /** 绑定 core/memory.ts 的空间记忆隔离键，确保各空间 L2 记忆互不串味 */
  scopeKey: string;
  /** 可选父空间 ID：缺省或 null 为横向平行顶层空间，指定后构成纵向嵌套子画布 */
  parentSpaceId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export const SPACES_KV_KEY = 'baijing:spaces_v1';
export const ACTIVE_SPACE_KV_KEY = 'baijing:active_space_v1';
export const DEFAULT_SPACE_ID = 'main';
// SQLite collection names include the 20 characters in `baijing_space_` and `_nodes`.
function isSpaceId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 44 && !/[^a-zA-Z0-9_-]/.test(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function createDefaultSpace(): CanvasSpace {
  const now = new Date().toISOString();
  return {
    id: DEFAULT_SPACE_ID,
    name: '主空间',
    scopeKey: 'space:main',
    createdAt: now,
    updatedAt: now,
  };
}

export function createSpaceRecord(
  name: string,
  opts?: { parentSpaceId?: string | null }
): CanvasSpace {
  const now = new Date().toISOString();
  const cleanName = name.trim().slice(0, 32) || '未命名空间';
  const id = `sp_${crypto.randomUUID()}`;
  const rawParent = opts?.parentSpaceId;
  const parentSpaceId =
    isSpaceId(rawParent) && rawParent !== id ? rawParent : undefined;
  return {
    id,
    name: cleanName,
    scopeKey: `space:${id}`,
    ...(parentSpaceId ? { parentSpaceId } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function normalizeSpacesList(raw: unknown): CanvasSpace[] {
  const fallback = createDefaultSpace();
  if (!Array.isArray(raw) || raw.length === 0) return [fallback];
  const out: CanvasSpace[] = [];
  const rawParents = new Map<string, string>();
  const seen = new Set<string>();
  for (const item of raw) {
    const r = asRecord(item);
    const id = r && Object.hasOwn(r, 'id') ? r.id : undefined;
    if (!r || !isSpaceId(id) || seen.has(id)) continue;
    seen.add(id);
    if (
      id !== DEFAULT_SPACE_ID &&
      Object.hasOwn(r, 'parentSpaceId') &&
      isSpaceId(r.parentSpaceId) &&
      r.parentSpaceId !== id
    ) {
      rawParents.set(id, r.parentSpaceId);
    }
    const now = new Date().toISOString();
    out.push({
      id,
      name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 32) : id === DEFAULT_SPACE_ID ? '主空间' : id,
      scopeKey: `space:${id}`,
      createdAt: typeof r.createdAt === 'string' ? r.createdAt : now,
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : now,
    });
  }
  if (!seen.has(DEFAULT_SPACE_ID)) {
    seen.add(DEFAULT_SPACE_ID);
    out.unshift(fallback);
  }
  // 校验父空间存在且无祖先环路；若父空间已删除或成环，自动安全提升为顶层平行空间
  if (rawParents.size > 0) {
    const hasCycle = (startId: string): boolean => {
      const visited = new Set<string>([startId]);
      let cur = rawParents.get(startId);
      while (cur) {
        if (!seen.has(cur)) return true;
        if (visited.has(cur)) return true;
        visited.add(cur);
        cur = rawParents.get(cur);
      }
      return false;
    };
    for (const sp of out) {
      const pid = rawParents.get(sp.id);
      if (pid && seen.has(pid) && !hasCycle(sp.id)) {
        sp.parentSpaceId = pid;
      }
    }
  }
  return out;
}

/**
 * 计算当前激活空间的纵向面包屑祖先链（从顶层根空间到当前子画布），自动防环兜底。
 */
export function getSpaceBreadcrumbChain(
  spaces: readonly CanvasSpace[],
  activeSpaceId: string
): CanvasSpace[] {
  if (!spaces.length) return [createDefaultSpace()];
  const map = new Map<string, CanvasSpace>();
  for (const sp of spaces) map.set(sp.id, sp);

  const current = map.get(activeSpaceId) ?? spaces[0]!;
  const chain: CanvasSpace[] = [current];
  const visited = new Set<string>([current.id]);
  let parentId = current.parentSpaceId ?? null;

  while (parentId && chain.length < 32) {
    if (visited.has(parentId)) break;
    const parent = map.get(parentId);
    if (!parent) break;
    visited.add(parent.id);
    chain.unshift(parent);
    parentId = parent.parentSpaceId ?? null;
  }
  return chain;
}

/**
 * 获取某个空间下的全部直接子画布。
 */
export function getChildSpaces(
  spaces: readonly CanvasSpace[],
  parentSpaceId: string
): CanvasSpace[] {
  return spaces.filter((sp) => sp.parentSpaceId === parentSpaceId);
}

/**
 * 根据子空间内的节点列表提炼微缩橱窗摘要与代表卡片标题。
 */
export function summarizeSubCanvasNodes(nodes: readonly CanvasNode[]): {
  childCount: number;
  previewTitles: string[];
  summary: string;
} {
  const contentNodes = nodes.filter((n) => n.kind !== 'island');
  const effective = contentNodes.length > 0 ? contentNodes : nodes;
  const childCount = effective.length;
  if (childCount === 0) {
    return {
      childCount: 0,
      previewTitles: [],
      summary: '空白子画布 · 双击进入自由编排与独立记忆沉淀',
    };
  }
  const previewTitles = effective.slice(0, 4).map((n) => {
    const rawTitle = (n.title || '').trim();
    const kindLabel = getNodeKindLabel(n.kind);
    return rawTitle ? `${kindLabel}「${rawTitle.slice(0, 18)}」` : kindLabel;
  });
  const detailSnippets: string[] = [];
  for (const n of effective.slice(0, 6)) {
    const label = getNodeKindLabel(n.kind);
    const title = (n.title || label).trim().slice(0, 24);
    if (n.kind === 'sticky' && n.content.trim()) {
      detailSnippets.push(`${label}「${title}」：${n.content.trim().replace(/\s+/g, ' ').slice(0, 48)}`);
    } else if (n.kind === 'live_widget') {
      const done = n.items.filter((it) => it.done).length;
      detailSnippets.push(`${label}「${title}」（${done}/${n.items.length} 完成）`);
    } else if (n.kind === 'portal') {
      detailSnippets.push(`嵌套子画布「${title}」（${n.childCount} 项）`);
    } else {
      detailSnippets.push(`${label}「${title}」`);
    }
  }
  const moreSuffix = childCount > 6 ? ` 等共 ${childCount} 项` : '';
  return {
    childCount,
    previewTitles,
    summary: `${detailSnippets.join('；')}${moreSuffix}`,
  };
}

export function getSpaceStorageKeys(spaceId: string): {
  nodesCollection: string;
  wiresCollection: string;
  viewportKvKey: string;
} {
  if (!isSpaceId(spaceId)) throw new Error('无效的画布空间 ID');
  if (spaceId === DEFAULT_SPACE_ID) {
    return {
      nodesCollection: CANVAS_NODES_COLLECTION,
      wiresCollection: CANVAS_WIRES_COLLECTION,
      viewportKvKey: CANVAS_VIEWPORT_KV_KEY,
    };
  }
  return {
    nodesCollection: `baijing_space_${spaceId}_nodes`,
    wiresCollection: `baijing_space_${spaceId}_wires`,
    viewportKvKey: `baijing:space:${spaceId}:viewport_v1`,
  };
}

/* ==================== 画布蓝图导出 / 导入（自动剥离 API Key 与个人记忆） ==================== */

export interface BaijingBlueprintFile {
  format: 'baijing.blueprint.v1';
  exportedAt: string;
  spaceName: string;
  viewport?: ViewportState;
  nodes: CanvasNode[];
  wires: CanvasWire[];
  strippedSummary: {
    removedMemoryCards: number;
    sanitizedFields: number;
  };
}

export const MAX_BLUEPRINT_BYTES = 8 * 1024 * 1024;
const MAX_BLUEPRINT_NODES = 2_000;
const MAX_BLUEPRINT_WIRES = 4_000;
export const MAX_BLUEPRINT_RECORD_BYTES = 1024 * 1024;
const blueprintEncoder = new TextEncoder();
const REDACTED = '[已剥离密钥]';
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
const LOCAL_FIELDS = new Set([
  'sessionid', 'lastpreview', 'capsuleid', 'episodeid', 'workingdir', 'projectpath', 'writeconsent',
  'terminalid', 'connectionid', 'wiredprompt', 'filepath', 'kvkeys', 'collections', 'scopekey',
  'growsnapshotid', 'sourcefilepath', 'quarantineerror', 'previoussnapshot',
]);

function normalizeFieldName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isSecretField(normalizedName: string): boolean {
  return /(?:apikey|accesskey|token|secret|password|passwd|passphrase|authorization|cookie|privatekey|credential)/.test(normalizedName) ||
    /^(?:key|pwd|auth|sig|signature)$/.test(normalizedName);
}

function decodeDoubleQuotedKey(rawInner: string): string | null {
  if (!rawInner.includes('\\')) return rawInner;
  try {
    const parsed = JSON.parse(`"${rawInner}"`);
    if (typeof parsed === 'string') return parsed;
  } catch {
    // Fall through to YAML 1.2 double-quoted escape decoder (handles `\xXX`, `\UXXXXXXXX`, etc.).
  }
  return rawInner.replace(
    /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|(["\\/bfnrt]))/g,
    (m, u4?: string, u8?: string, x2?: string, simple?: string) => {
      if (u4) return String.fromCharCode(parseInt(u4, 16));
      if (u8) {
        const cp = parseInt(u8, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      }
      if (x2) return String.fromCharCode(parseInt(x2, 16));
      switch (simple) {
        case '"': return '"';
        case '\\': return '\\';
        case '/': return '/';
        case 'b': return '\b';
        case 'f': return '\f';
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        default: return m;
      }
    }
  );
}

function isDecodedSecretKey(rawKey: string, quote?: '"' | "'"): boolean {
  const decoded =
    quote === '"'
      ? decodeDoubleQuotedKey(rawKey)
      : quote === "'"
        ? rawKey.replace(/''/g, "'")
        : rawKey;
  return decoded !== null && isSecretField(normalizeFieldName(decoded));
}

// Unified lexical matcher covering:
// 1) Block-mapping plain YAML keys (including multi-word keys like `API Key:` or `- API Key:`) with exact key column;
// 2) Flow-mapping plain YAML keys (e.g. `{API Key: ..., Database Password 1: ...}`);
// 3) Double-quoted (escaped) keys, single-quoted (doubled `''`) keys, and inline single-token assignments.
// Secret classification is always delegated to the shared `isSecretField(normalizeFieldName(decoded))`.
// Plain YAML keys cannot START with quote/indicator chars, but MAY contain internal apostrophes
// (e.g. `user's settings:`) or non-whitespace-preceded quotes, colons not followed by whitespace,
// and `#` not preceded by whitespace.
const YAML_PLAIN_KEY_ATOM = `(?:[^"\\r\\n#[\\]{},=:]|(?<![ \\t])"|:(?![ \\t\\r\\n]|$)|(?<![ \\t])#)`;
const YAML_PLAIN_KEY_BODY = `(?![-?:](?:[ \\t]|$))[^\\s"'#[\\]{}&*!|>,=:]${YAML_PLAIN_KEY_ATOM}*?`;

const INLINE_CREDENTIAL_KEY_RE = new RegExp(
  `(?:` +
    `^([ \\t]*(?:-[ \\t]+)*)(${YAML_PLAIN_KEY_BODY})([ \\t]*:(?=[ \\t]|$|\\r|\\n)[ \\t]*)` +
    `|` +
    `([{,][ \\t]*)(${YAML_PLAIN_KEY_BODY})([ \\t]*:(?=[ \\t]|$|\\r|\\n)[ \\t]*)` +
    `|` +
    `(")((?:[^"\\\\\\r\\n]|\\\\.)+)"([ \\t]*[:=][ \\t]*)` +
    `|` +
    `(')((?:[^'\\r\\n]|'')+)'([ \\t]*[:=][ \\t]*)` +
    `|` +
    `(^|[^\\w.-])([A-Za-z0-9_][A-Za-z0-9_.-]*)([ \\t]*[:=][ \\t]*)` +
  `)`,
  'gm'
);

const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|ENCRYPTED PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK|CERTIFICATE)-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/gi;

function scanQuotedLiteralEnd(
  text: string,
  openIdx: number,
  quote: string,
  allowMultiline: boolean
): { end: number; closed: boolean } {
  let i = openIdx + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (!allowMultiline && (ch === '\r' || ch === '\n')) return { end: i, closed: false };
    // YAML single-quoted strings escape a literal single quote by doubling it (`''`).
    if (quote === "'" && ch === "'" && text[i + 1] === "'") {
      i += 2;
      continue;
    }
    // Also honor JS-style `\'` inside single quotes when another closing `'` appears later on the same line,
    // without breaking valid YAML `'abc\'` (where `\` is a literal character right before the closing `'`).
    if (quote === "'" && ch === '\\' && text[i + 1] === "'") {
      const lineEnd = getLineEndIndex(text, i + 2);
      if (text.slice(i + 2, lineEnd).includes("'")) {
        i += 2;
        continue;
      }
    }
    if (quote !== "'" && ch === '\\' && i + 1 < text.length) {
      if (allowMultiline || (text[i + 1] !== '\r' && text[i + 1] !== '\n')) {
        i += 2;
        continue;
      }
    }
    if (ch === quote) return { end: i + 1, closed: true };
    i += 1;
  }
  return { end: i, closed: false };
}

const YAML_BLOCK_SCALAR_HEAD_RE = /^[|>](?:[+-]\d*|\d+[+-]?)?[ \t]*(?:#[^\r\n]*)?(?=\r?\n|$)/;
const YAML_EOL_OR_COMMENT_RE = /^(?:#[^\r\n]*)?(?=\r?\n|$)/;
const YAML_MAPPING_LINE_PREFIX_RE = /^[ \t]*(?:-[ \t]+)*$/;

function getLineStartIndex(text: string, idx: number): number {
  let lineStart = idx;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') {
    lineStart -= 1;
  }
  return lineStart;
}

function getKeyColumn(text: string, keyStartIdx: number): number {
  return keyStartIdx - getLineStartIndex(text, keyStartIdx);
}

function isYamlMappingKeyLine(text: string, keyStartIdx: number): boolean {
  const lineStart = getLineStartIndex(text, keyStartIdx);
  return YAML_MAPPING_LINE_PREFIX_RE.test(text.slice(lineStart, keyStartIdx));
}

function getLineEndIndex(text: string, fromIdx: number): number {
  let i = fromIdx;
  while (i < text.length && text[i] !== '\r' && text[i] !== '\n') i += 1;
  return i;
}

/**
 * Scan YAML indented continuation lines (indent > keyCol) starting after `afterLineEndIdx`.
 * Skips intermediate blank lines and `#` comment lines ONLY if a deeper-indented content line follows,
 * so trailing standalone comments and same/outer-level sibling keys are preserved untouched.
 */
function scanYamlIndentedContinuationEnd(
  text: string,
  afterLineEndIdx: number,
  keyCol: number,
  allowSameColSequence = false
): number {
  let pos = afterLineEndIdx;
  if (text[pos] === '\r' && text[pos + 1] === '\n') pos += 2;
  else if (text[pos] === '\n' || text[pos] === '\r') pos += 1;
  else return afterLineEndIdx;

  let blockEnd = afterLineEndIdx;
  while (pos < text.length) {
    const lineEnd = getLineEndIndex(text, pos);
    const line = text.slice(pos, lineEnd);
    const trimmed = line.trim();
    let nextPos = lineEnd;
    if (text[nextPos] === '\r' && text[nextPos + 1] === '\n') nextPos += 2;
    else if (text[nextPos] === '\n' || text[nextPos] === '\r') nextPos += 1;

    if (trimmed.length === 0) {
      pos = nextPos;
      continue;
    }

    let indent = 0;
    while (indent < line.length && (line[indent] === ' ' || line[indent] === '\t')) {
      indent += 1;
    }
    // Check indent BEFORE `#`: inside block scalars (e.g. `password: |-\n  #DEMO`), deeper-indented `#` lines are secret content.
    if (indent > keyCol) {
      blockEnd = lineEnd;
      pos = nextPos;
      continue;
    }
    // YAML 1.2 allows block sequence entries (`- item`) at the exact same column as their parent mapping key.
    if (allowSameColSequence && indent === keyCol && /^-(?:[ \t]|$)/.test(trimmed)) {
      blockEnd = lineEnd;
      pos = nextPos;
      continue;
    }
    // Same/outer-level comment lines (`# configuration`) do not terminate a YAML value if an indented body follows.
    if (trimmed.startsWith('#')) {
      pos = nextPos;
      continue;
    }
    break;
  }
  return blockEnd;
}

function isQuoteOpenerPosition(text: string, idx: number): boolean {
  if (idx === 0) return true;
  return /[\s:,[\]{}=(-]/.test(text[idx - 1]!);
}

/** Scan a balanced YAML/JSON flow collection (`[...]` or `{...}`), respecting nested quotes/escapes and `#` comments. */
function scanBalancedFlowCollectionEnd(text: string, openIdx: number): { end: number; closed: boolean } {
  const openCh = text[openIdx]!;
  const closeCh = openCh === '[' ? ']' : '}';
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if ((ch === '"' || ch === "'") && isQuoteOpenerPosition(text, i)) {
      const q = scanQuotedLiteralEnd(text, i, ch, true);
      i = q.end;
      continue;
    }
    // YAML comments inside flow collections begin at `#` preceded by whitespace or line start and run to EOL.
    if (ch === '#' && (i === 0 || /[\s]/.test(text[i - 1]!))) {
      i = getLineEndIndex(text, i);
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return { end: i + 1, closed: true };
    }
    i += 1;
  }
  return { end: text.length, closed: false };
}

const YAML_EXPLICIT_SECRET_KEY_RE =
  /^([ \t]*(?:-[ \t]+)*)\?[ \t]+(?:"((?:[^"\\\r\n]|\\.)+)"|'((?:[^'\r\n]|'')+)'|([^#\r\n]+?))[ \t]*(?:#[^\r\n]*)?$/gm;

/** Redact YAML explicit-key syntax (`? password\n: SECRET\nregion: east`). */
function redactYamlExplicitSecretKeys(
  input: string,
  anchorTracker: AnchorRemovalTracker
): string {
  YAML_EXPLICIT_SECRET_KEY_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = YAML_EXPLICIT_SECRET_KEY_RE.exec(input)) !== null) {
    if (match.index < cursor) continue;
    const isSecretExplicitKey =
      match[2] !== undefined
        ? isDecodedSecretKey(match[2], '"')
        : match[3] !== undefined
          ? isDecodedSecretKey(match[3], "'")
          : isDecodedSecretKey((match[4] ?? '').trim());
    if (!isSecretExplicitKey) continue;
    const keyCol = (match[1] ?? '').length;
    const keyLineEnd = match.index + match[0].length;
    let pos = keyLineEnd;

    // Advance past blank lines and comments to locate the matching `: <value>` line.
    while (pos < input.length) {
      if (input[pos] === '\r' && input[pos + 1] === '\n') pos += 2;
      else if (input[pos] === '\n' || input[pos] === '\r') pos += 1;
      else break;

      const lineEnd = getLineEndIndex(input, pos);
      const line = input.slice(pos, lineEnd);
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith('#')) {
        pos = lineEnd;
        continue;
      }
      let indent = 0;
      while (indent < line.length && (line[indent] === ' ' || line[indent] === '\t')) indent += 1;
      if (indent >= keyCol && line[indent] === ':' && (indent + 1 === line.length || /[\s]/.test(line[indent + 1]!))) {
        const colonEnd = pos + indent + 1;
        let valStart = colonEnd;
        while (valStart < lineEnd && (input[valStart] === ' ' || input[valStart] === '\t')) valStart += 1;
        const contentStart = skipYamlNodeProperties(input, valStart, false);
        const valCh = contentStart < lineEnd ? input[contentStart]! : '';
        const isEmptyAfterColon = contentStart >= lineEnd || valCh === '#';
        let blockEnd = scanYamlIndentedContinuationEnd(input, lineEnd, keyCol, isEmptyAfterColon);
        if (valCh === '"' || valCh === "'") {
          const q = scanQuotedLiteralEnd(input, contentStart, valCh, true);
          blockEnd = Math.max(blockEnd, q.end);
        } else if ((valCh === '[' || valCh === '{') && !input.startsWith(REDACTED, contentStart)) {
          const f = scanBalancedFlowCollectionEnd(input, contentStart);
          blockEnd = Math.max(blockEnd, f.end);
        }
        const sameLine = input.slice(valStart, lineEnd).trim();
        if (sameLine === REDACTED && blockEnd === lineEnd) {
          out += input.slice(cursor, blockEnd);
        } else {
          const erasedSlice = input.slice(valStart, blockEnd);
          const markers = anchorTracker.recordErasedSlice(erasedSlice);
          out += input.slice(cursor, colonEnd) + ` ${REDACTED}${markers}`;
        }
        cursor = blockEnd;
        YAML_EXPLICIT_SECRET_KEY_RE.lastIndex = blockEnd;
      }
      break;
    }
  }

  out += input.slice(cursor);
  return out;
}
const YAML_NODE_PROPS_OPT = `(?:(?:&[^\\s,[\\]{}#]+|![^\\s,[\\]{}#]*)[ \\t]+)*`;
const YAML_SEQ_ONLY_PREFIX_RE = new RegExp(`^[ \\t]*(?:-[ \\t]+)+${YAML_NODE_PROPS_OPT}$`);

// Strict YAML 1.2 block-level value/node start prefix on the current line:
// 1) Pure indentation / sequence indicator `- ` + optional `&anchor`/`!tag`
// 2) Explicit key/value indicator `? ` / `: ` + optional `&anchor`/`!tag`
// 3) Single mapping key (plain key + `:` + required whitespace, or quoted key + `:` + optional whitespace) + optional `&anchor`/`!tag`
// Never matches mid-scalar colons (`prefix: note:[`) or mid-scalar dashes (`note: foo - |`).
const YAML_BLOCK_VALUE_START_RE = new RegExp(
  `^[ \\t]*(?:` +
    `(?:-[ \\t]+)*${YAML_NODE_PROPS_OPT}` +
    `|` +
    `(?:-[ \\t]+)*[?:][ \\t]+${YAML_NODE_PROPS_OPT}` +
    `|` +
    `(?:-[ \\t]+)*(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\r\\n]|'')*')[ \\t]*:[ \\t]*${YAML_NODE_PROPS_OPT}` +
    `|` +
    `(?:-[ \\t]+)*${YAML_PLAIN_KEY_BODY}[ \\t]*:[ \\t]+${YAML_NODE_PROPS_OPT}` +
  `)$`
);

function isValidYamlFlowOpenerPosition(text: string, idx: number): boolean {
  const lineStart = getLineStartIndex(text, idx);
  return YAML_BLOCK_VALUE_START_RE.test(text.slice(lineStart, idx));
}

function isValidYamlBlockScalarPrefix(beforePipe: string): boolean {
  return YAML_BLOCK_VALUE_START_RE.test(beforePipe);
}

/**
 * Lexically compute YAML flow collection depth (`{...}` and `[...]`) at `targetIdx`,
 * skipping quoted strings, `#` comments, and indented block-scalar bodies so literal
 * brackets/braces inside them never masquerade as unclosed flow collections.
 */
function getYamlFlowContextAt(text: string, targetIdx: number): { brace: number; bracket: number } {
  let brace = 0;
  let bracket = 0;
  let i = 0;

  while (i < targetIdx) {
    const ch = text[i]!;

    // YAML `#` comment (line start or preceded by whitespace) runs to EOL.
    if (ch === '#' && (i === 0 || /[\s]/.test(text[i - 1]!))) {
      const lineEnd = getLineEndIndex(text, i);
      if (targetIdx <= lineEnd) return { brace, bracket };
      i = lineEnd;
      continue;
    }

    // Quoted strings (only at lexical token-start boundaries, ignoring apostrophes like `it's`).
    if ((ch === '"' || ch === "'" || ch === '`') && isQuoteOpenerPosition(text, i)) {
      const q = scanQuotedLiteralEnd(text, i, ch, true);
      if (targetIdx <= q.end) return { brace, bracket };
      i = q.end;
      continue;
    }

    // In block context (`brace === 0 && bracket === 0`), skip YAML block-scalar bodies (`|` / `>`).
    if (brace === 0 && bracket === 0 && (ch === '|' || ch === '>')) {
      const lineStart = getLineStartIndex(text, i);
      const beforePipe = text.slice(lineStart, i);
      if (isValidYamlBlockScalarPrefix(beforePipe)) {
        const headMatch = YAML_BLOCK_SCALAR_HEAD_RE.exec(text.slice(i));
        if (headMatch) {
          const parentCol = YAML_SEQ_ONLY_PREFIX_RE.test(beforePipe)
            ? beforePipe.lastIndexOf('-')
            : (/^[ \t]*(?:-[ \t]+)*/.exec(beforePipe)?.[0].length ?? 0);
          const blockEnd = scanYamlIndentedContinuationEnd(text, i + headMatch[0].length, parentCol, false);
          if (targetIdx <= blockEnd) return { brace: 0, bracket: 0 };
          i = blockEnd;
          continue;
        }
      }
    }

    if (ch === '{' || ch === '[') {
      if (brace === 0 && bracket === 0) {
        if (isValidYamlFlowOpenerPosition(text, i)) {
          const flow = scanBalancedFlowCollectionEnd(text, i);
          if (flow.closed) {
            if (flow.end <= targetIdx) {
              i = flow.end;
              continue;
            }
            if (ch === '{') brace += 1;
            else bracket += 1;
          }
        }
      } else {
        if (ch === '{') brace += 1;
        else bracket += 1;
      }
      i += 1;
      continue;
    }

    if (ch === '}' && brace > 0) brace -= 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    i += 1;
  }

  return { brace, bracket };
}

function countUnclosedParensOnLineBefore(text: string, endIdx: number): number {
  const lineStart = getLineStartIndex(text, endIdx);
  let depth = 0;
  let i = lineStart;
  while (i < endIdx) {
    const ch = text[i]!;
    if ((ch === '"' || ch === "'" || ch === '`') && isQuoteOpenerPosition(text, i)) {
      const q = scanQuotedLiteralEnd(text, i, ch, false);
      i = q.end;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    i += 1;
  }
  return depth;
}

function scanBareSecretEnd(
  text: string,
  startIdx: number,
  keyStartIdx: number,
  stopAtUrlDelim = false
): number {
  let end = startIdx;
  while (end < text.length) {
    const ch = text[end]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break;
    if (stopAtUrlDelim && (ch === '&' || ch === '#')) break;
    end += 1;
  }
  // Only leave trailing closing delimiters outside the secret up to the exact unclosed opener depth
  // preceding the assignment, and never strip the closing ']' belonging to REDACTED itself.
  const flowCtx = getYamlFlowContextAt(text, keyStartIdx);
  const remaining: Record<string, number> = {
    ')': countUnclosedParensOnLineBefore(text, keyStartIdx),
    '}': flowCtx.brace,
    ']': flowCtx.bracket,
  };
  while (end > startIdx + 1) {
    if (text.slice(startIdx, end) === REDACTED) break;
    const last = text[end - 1]!;
    if (remaining[last] && remaining[last]! > 0) {
      remaining[last] = remaining[last]! - 1;
      end -= 1;
      continue;
    }
    break;
  }
  return end;
}

function redactQuotedHttpHeaders(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"' || ch === "'") {
      const { end, closed } = scanQuotedLiteralEnd(input, i, ch, false);
      if (closed && !/^[ \t]*:/.test(input.slice(end))) {
        const inner = input.slice(i + 1, end - 1);
        const headerMatch = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:[ \t]*/.exec(inner);
        if (headerMatch && isSecretField(normalizeFieldName(headerMatch[1]!))) {
          const prefix = headerMatch[0];
          const rawVal = inner.slice(prefix.length).trim();
          if (rawVal && rawVal !== REDACTED) {
            const scheme = /^(Bearer|Basic|Token)([ \t]+)(.+)$/i.exec(rawVal);
            if (scheme) {
              const replacement = scheme[3]!.trim() === REDACTED ? inner : `${prefix}${scheme[1]}${scheme[2]}${REDACTED}`;
              out += `${ch}${replacement}${ch}`;
            } else {
              out += `${ch}${prefix}${REDACTED}${ch}`;
            }
            i = end;
            continue;
          }
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function skipHorizontalWs(text: string, startIdx: number): number {
  let i = startIdx;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return i;
}

function skipFlowWsAndComments(text: string, startIdx: number): number {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s]/.test(text[i - 1]!))) {
      i = getLineEndIndex(text, i);
      continue;
    }
    break;
  }
  return i;
}

/**
 * Advance past leading YAML 1.2 node properties (`&anchor`, `!tag`, `!!str`, `!<...>`)
 * preceding a node's content, returning the offset of the actual node value (or `startIdx`
 * when no node properties are present).
 */
function skipYamlNodeProperties(text: string, startIdx: number, allowNewlines: boolean): number {
  let i = startIdx;
  let advanced = false;
  while (i < text.length) {
    const propStart = allowNewlines ? skipFlowWsAndComments(text, i) : skipHorizontalWs(text, i);
    if (propStart >= text.length) break;
    const ch = text[propStart]!;
    if (ch !== '&' && ch !== '!') break;
    let propEnd = propStart + 1;
    if (ch === '!' && text[propEnd] === '<') {
      while (propEnd < text.length && text[propEnd] !== '>' && text[propEnd] !== '\r' && text[propEnd] !== '\n') {
        propEnd += 1;
      }
      if (propEnd < text.length && text[propEnd] === '>') propEnd += 1;
    } else {
      while (propEnd < text.length && !/[\s,[\]{}#]/.test(text[propEnd]!)) {
        propEnd += 1;
      }
    }
    if (propEnd < text.length && !/[\s,[\]{}#]/.test(text[propEnd]!)) break;
    i = propEnd;
    advanced = true;
  }
  if (!advanced) return startIdx;
  return allowNewlines ? skipFlowWsAndComments(text, i) : skipHorizontalWs(text, i);
}

function trimTrailingWsEnd(text: string, startIdx: number, endIdx: number): number {
  let end = endIdx;
  while (end > startIdx && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\r' || text[end - 1] === '\n')) {
    end -= 1;
  }
  return end;
}

/**
 * Scan a YAML 1.2 plain scalar inside a flow collection (`{...}` / `[...]`), which may span
 * multiple lines up to the next flow delimiter (`,` / `}` / `]`) or `#` comment.
 */
function scanFlowScalarEnd(text: string, startIdx: number): number {
  let end = startIdx;
  while (end < text.length) {
    const ch = text[end]!;
    if (ch === ',' || ch === '}' || ch === ']') break;
    if (ch === '#' && (end === startIdx || /[\s]/.test(text[end - 1]!))) break;
    end += 1;
  }
  while (end > startIdx && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\r' || text[end - 1] === '\n')) {
    end -= 1;
  }
  return end;
}

/** Collect genuine YAML `*alias` nodes referenced inside an erased value slice (in document order). */
function collectYamlAliasesFromSlice(slice: string, target: string[]): void {
  let brace = 0;
  let bracket = 0;
  let i = 0;
  while (i < slice.length) {
    const ch = slice[i]!;
    const insideFlow = brace > 0 || bracket > 0;
    if (ch === '#' && (i === 0 || /[\s]/.test(slice[i - 1]!))) {
      i = getLineEndIndex(slice, i);
      continue;
    }
    if ((ch === '"' || ch === "'" || ch === '`') && isQuoteOpenerPosition(slice, i)) {
      i = scanQuotedLiteralEnd(slice, i, ch, true).end;
      continue;
    }
    if (!insideFlow && (ch === '|' || ch === '>')) {
      const lineStart = getLineStartIndex(slice, i);
      const beforePipe = slice.slice(lineStart, i);
      if (isValidYamlBlockScalarPrefix(beforePipe)) {
        const headMatch = YAML_BLOCK_SCALAR_HEAD_RE.exec(slice.slice(i));
        if (headMatch) {
          const parentCol = YAML_SEQ_ONLY_PREFIX_RE.test(beforePipe)
            ? beforePipe.lastIndexOf('-')
            : (/^[ \t]*(?:-[ \t]+)*/.exec(beforePipe)?.[0].length ?? 0);
          i = scanYamlIndentedContinuationEnd(slice, i + headMatch[0].length, parentCol, false);
          continue;
        }
      }
    }
    if (ch === '{' || ch === '[') {
      if (!insideFlow) {
        if (isValidYamlFlowOpenerPosition(slice, i) && scanBalancedFlowCollectionEnd(slice, i).closed) {
          if (ch === '{') brace += 1;
          else bracket += 1;
        }
      } else {
        if (ch === '{') brace += 1;
        else bracket += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '}' && brace > 0) {
      brace -= 1;
      i += 1;
      continue;
    }
    if (ch === ']' && bracket > 0) {
      bracket -= 1;
      i += 1;
      continue;
    }
    if (ch === '*') {
      let end = i + 1;
      while (end < slice.length && !/[\s,[\]{}#]/.test(slice[end]!)) end += 1;
      if (end > i + 1 && isValidYamlAliasPosition(slice, i, end, insideFlow)) {
        target.push(slice.slice(i + 1, end));
      }
      i = end;
      continue;
    }
    i += 1;
  }
}

/** Collect genuine YAML `&anchor` properties defined inside an erased value slice (in document order). */
function collectYamlAnchorsFromSlice(slice: string, target: string[]): void {
  let brace = 0;
  let bracket = 0;
  let i = 0;
  while (i < slice.length) {
    const ch = slice[i]!;
    const insideFlow = brace > 0 || bracket > 0;
    if (ch === '#' && (i === 0 || /[\s]/.test(slice[i - 1]!))) {
      i = getLineEndIndex(slice, i);
      continue;
    }
    if ((ch === '"' || ch === "'" || ch === '`') && isQuoteOpenerPosition(slice, i)) {
      i = scanQuotedLiteralEnd(slice, i, ch, true).end;
      continue;
    }
    if (!insideFlow && (ch === '|' || ch === '>')) {
      const lineStart = getLineStartIndex(slice, i);
      const beforePipe = slice.slice(lineStart, i);
      if (isValidYamlBlockScalarPrefix(beforePipe)) {
        const headMatch = YAML_BLOCK_SCALAR_HEAD_RE.exec(slice.slice(i));
        if (headMatch) {
          const parentCol = YAML_SEQ_ONLY_PREFIX_RE.test(beforePipe)
            ? beforePipe.lastIndexOf('-')
            : (/^[ \t]*(?:-[ \t]+)*/.exec(beforePipe)?.[0].length ?? 0);
          i = scanYamlIndentedContinuationEnd(slice, i + headMatch[0].length, parentCol, false);
          continue;
        }
      }
    }
    if (ch === '{' || ch === '[') {
      if (!insideFlow) {
        if (isValidYamlFlowOpenerPosition(slice, i) && scanBalancedFlowCollectionEnd(slice, i).closed) {
          if (ch === '{') brace += 1;
          else bracket += 1;
        }
      } else {
        if (ch === '{') brace += 1;
        else bracket += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '}' && brace > 0) {
      brace -= 1;
      i += 1;
      continue;
    }
    if (ch === ']' && bracket > 0) {
      bracket -= 1;
      i += 1;
      continue;
    }
    if (ch === '&' && isValidYamlAnchorPosition(slice, i, insideFlow)) {
      let end = i + 1;
      while (end < slice.length && !/[\s,[\]{}#]/.test(slice[end]!)) end += 1;
      if (end > i + 1) target.push(slice.slice(i + 1, end));
      i = end;
      continue;
    }
    i += 1;
  }
}

/**
 * Position-sensitive tracker for both YAML `*alias` references and `&anchor` definitions
 * erased during redaction:
 * - `__BJREF_<nonce>_<id>__` pins each erased `*alias` at its exact lexical position so backward
 *   anchor resolution finds ONLY the single nearest preceding live `&anchor` definition;
 * - `__BJRM_<nonce>_<id>__` pins each erased `&anchor` at its exact lexical position so forward
 *   dangling-alias resolution respects anchor shadowing/redefinition epochs accurately.
 * Both internal marker classes are unconditionally stripped before returning.
 */
class AnchorRemovalTracker {
  readonly rmPrefix: string;
  readonly refPrefix: string;
  readonly removedNames: string[] = [];
  readonly refNames: string[] = [];

  constructor(sourceText: string) {
    let nonce = '0';
    while (sourceText.includes(`__BJRM_${nonce}_`) || sourceText.includes(`__BJREF_${nonce}_`)) {
      nonce += 'x';
    }
    this.rmPrefix = `__BJRM_${nonce}_`;
    this.refPrefix = `__BJREF_${nonce}_`;
  }

  recordRemovedName(name: string): string {
    const id = this.removedNames.length;
    this.removedNames.push(name);
    return `${this.rmPrefix}${id}__`;
  }

  recordRefName(name: string): string {
    const id = this.refNames.length;
    this.refNames.push(name);
    return `${this.refPrefix}${id}__`;
  }

  private extractExistingMarkers(slice: string, prefix: string): string {
    let markers = '';
    let pos = 0;
    while (pos < slice.length) {
      const idx = slice.indexOf(prefix, pos);
      if (idx === -1) break;
      const closeIdx = slice.indexOf('__', idx + prefix.length);
      if (closeIdx === -1) break;
      markers += slice.slice(idx, closeIdx + 2);
      pos = closeIdx + 2;
    }
    return markers;
  }

  /**
   * Record all `*alias` references (placed first so self-shadowed `&x *x` resolves against the
   * prior `&x`) and `&anchor` definitions from an erased slice, preserving any nested markers.
   */
  recordErasedSlice(erasedSlice: string): string {
    const aliases: string[] = [];
    const anchors: string[] = [];
    collectYamlAliasesFromSlice(erasedSlice, aliases);
    collectYamlAnchorsFromSlice(erasedSlice, anchors);

    let markers = this.extractExistingMarkers(erasedSlice, this.refPrefix);
    for (const alias of aliases) {
      markers += this.recordRefName(alias);
    }
    markers += this.extractExistingMarkers(erasedSlice, this.rmPrefix);
    for (const anchor of anchors) {
      markers += this.recordRemovedName(anchor);
    }
    return markers;
  }

  stripAllMarkers(text: string): string {
    let out = text;
    for (const prefix of [this.refPrefix, this.rmPrefix]) {
      if (!out.includes(prefix)) continue;
      let res = '';
      let pos = 0;
      while (pos < out.length) {
        const idx = out.indexOf(prefix, pos);
        if (idx === -1) break;
        const closeIdx = out.indexOf('__', idx + prefix.length);
        if (closeIdx === -1) break;
        res += out.slice(pos, idx);
        pos = closeIdx + 2;
      }
      out = res + out.slice(pos);
    }
    return out;
  }
}

function findYamlCommentStartInLine(lineSegment: string): number {
  let i = 0;
  while (i < lineSegment.length) {
    const ch = lineSegment[i]!;
    if ((ch === '"' || ch === "'" || ch === '`') && isQuoteOpenerPosition(lineSegment, i)) {
      const q = scanQuotedLiteralEnd(lineSegment, i, ch, false);
      if (!q.closed) return -1;
      i = q.end;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s]/.test(lineSegment[i - 1]!))) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function skipBackwardFlowWsCommentsAndTags(text: string, idx: number, allowTags: boolean): number {
  let j = idx - 1;
  while (j >= 0) {
    while (j >= 0 && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')) {
      j -= 1;
    }
    if (j < 0) return -1;
    const lineStart = getLineStartIndex(text, j);
    const commentIdx = findYamlCommentStartInLine(text.slice(lineStart, j + 1));
    if (commentIdx !== -1) {
      j = lineStart + commentIdx - 1;
      continue;
    }
    if (allowTags) {
      if (text[j] === '>') {
        const openIdx = text.lastIndexOf('!<', j);
        if (openIdx >= lineStart && (openIdx === 0 || /[\s,[\]{}:?]/.test(text[openIdx - 1]!))) {
          j = openIdx - 1;
          continue;
        }
      }
      let tokStart = j;
      while (tokStart > lineStart && !/[\s,[\]{}:?]/.test(text[tokStart - 1]!)) tokStart -= 1;
      if (text[tokStart] === '!') {
        j = tokStart - 1;
        continue;
      }
    }
    return j;
  }
  return -1;
}

/**
 * True iff `&anchor` at `idx` is at a genuine YAML 1.2 node-property start position
 * (never mid-plain-scalar like `note: use &x for examples`).
 */
function isValidYamlAnchorPosition(text: string, idx: number, insideFlow: boolean): boolean {
  if (!insideFlow) {
    const lineStart = getLineStartIndex(text, idx);
    return YAML_BLOCK_VALUE_START_RE.test(text.slice(lineStart, idx));
  }
  const prevIdx = skipBackwardFlowWsCommentsAndTags(text, idx, true);
  if (prevIdx < 0) return true;
  const prevCh = text[prevIdx]!;
  if (prevCh === '{' || prevCh === '[' || prevCh === ',') return true;
  if (prevCh === ':' || prevCh === '?') {
    // Require whitespace (or a quoted key before `:`) so plain `foo:&x` is not treated as an anchor.
    return prevIdx + 1 < idx || (prevIdx > 0 && (text[prevIdx - 1] === '"' || text[prevIdx - 1] === "'"));
  }
  return false;
}

/**
 * True iff `*alias` spanning `[idx, end)` is a genuine YAML 1.2 alias node
 * (never mid-plain-scalar like `note: use *pw for examples`).
 */
function isValidYamlAliasPosition(text: string, idx: number, end: number, insideFlow: boolean): boolean {
  if (!insideFlow) {
    const lineStart = getLineStartIndex(text, idx);
    if (!YAML_BLOCK_VALUE_START_RE.test(text.slice(lineStart, idx))) return false;
    const after = text.slice(end);
    return /^[ \t]*(?:(?:#[^\r\n]*)?(?=\r?\n|$)|:(?=[ \t]|$|\r|\n))/.test(after);
  }
  const prevIdx = skipBackwardFlowWsCommentsAndTags(text, idx, false);
  if (prevIdx >= 0) {
    const prevCh = text[prevIdx]!;
    const validStart =
      prevCh === '{' ||
      prevCh === '[' ||
      prevCh === ',' ||
      ((prevCh === ':' || prevCh === '?') &&
        (prevIdx + 1 < idx || (prevIdx > 0 && (text[prevIdx - 1] === '"' || text[prevIdx - 1] === "'"))));
    if (!validStart) return false;
  }
  const nextNonWs = skipHorizontalWs(text, end);
  if (nextNonWs >= text.length) return true;
  const nextCh = text[nextNonWs]!;
  return nextCh === ',' || nextCh === '}' || nextCh === ']' || nextCh === ':' || nextCh === '#' || nextCh === '\r' || nextCh === '\n';
}

/**
 * Resolve YAML alias references (`*name`) in document order against live `&name` definitions and
 * position-marked erased anchor tombstones:
 * - Aliases before a redacted redefinition stay bound to the earlier live anchor;
 * - Aliases bound to a redacted anchor (including shadowed redefinitions) are replaced with REDACTED;
 * - Aliases after a subsequent safe redefinition stay bound to the new live anchor;
 * - Literal `&name` / `*name` inside plain text (e.g. `note: use &x for examples`) are ignored;
 * - All internal markers are unconditionally stripped from the output.
 */
function redactDanglingYamlAliases(input: string, anchorTracker: AnchorRemovalTracker): string {
  if (anchorTracker.removedNames.length === 0 && anchorTracker.refNames.length === 0) return input;
  const anchorState = new Map<string, 'live' | 'removed'>();
  const rmPrefix = anchorTracker.rmPrefix;
  const refPrefix = anchorTracker.refPrefix;
  let out = '';
  let cursor = 0;
  let brace = 0;
  let bracket = 0;
  let i = 0;

  while (i < input.length) {
    // Unconditionally process and strip internal anchor tombstones regardless of surrounding syntax.
    if (input.startsWith(rmPrefix, i)) {
      const closeIdx = input.indexOf('__', i + rmPrefix.length);
      if (closeIdx !== -1) {
        const idNum = Number(input.slice(i + rmPrefix.length, closeIdx));
        const removedName = Number.isInteger(idNum) ? anchorTracker.removedNames[idNum] : undefined;
        if (removedName) anchorState.set(removedName, 'removed');
        out += input.slice(cursor, i);
        cursor = closeIdx + 2;
        i = closeIdx + 2;
        continue;
      }
    }
    if (input.startsWith(refPrefix, i)) {
      const closeIdx = input.indexOf('__', i + refPrefix.length);
      if (closeIdx !== -1) {
        out += input.slice(cursor, i);
        cursor = closeIdx + 2;
        i = closeIdx + 2;
        continue;
      }
    }

    const ch = input[i]!;
    const insideFlow = brace > 0 || bracket > 0;

    if (ch === '#' && (i === 0 || /[\s]/.test(input[i - 1]!))) {
      i = getLineEndIndex(input, i);
      continue;
    }
    if ((ch === '"' || ch === "'" || ch === '`') && isQuoteOpenerPosition(input, i)) {
      i = scanQuotedLiteralEnd(input, i, ch, true).end;
      continue;
    }
    if (!insideFlow && (ch === '|' || ch === '>')) {
      const lineStart = getLineStartIndex(input, i);
      const beforePipe = input.slice(lineStart, i);
      if (isValidYamlBlockScalarPrefix(beforePipe)) {
        const headMatch = YAML_BLOCK_SCALAR_HEAD_RE.exec(input.slice(i));
        if (headMatch) {
          const parentCol = YAML_SEQ_ONLY_PREFIX_RE.test(beforePipe)
            ? beforePipe.lastIndexOf('-')
            : (/^[ \t]*(?:-[ \t]+)*/.exec(beforePipe)?.[0].length ?? 0);
          i = scanYamlIndentedContinuationEnd(input, i + headMatch[0].length, parentCol, false);
          continue;
        }
      }
    }
    if (ch === '{' || ch === '[') {
      if (!insideFlow) {
        if (isValidYamlFlowOpenerPosition(input, i) && scanBalancedFlowCollectionEnd(input, i).closed) {
          if (ch === '{') brace += 1;
          else bracket += 1;
        }
      } else {
        if (ch === '{') brace += 1;
        else bracket += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '}' && brace > 0) {
      brace -= 1;
      i += 1;
      continue;
    }
    if (ch === ']' && bracket > 0) {
      bracket -= 1;
      i += 1;
      continue;
    }
    if (ch === '&' && isValidYamlAnchorPosition(input, i, insideFlow)) {
      let end = i + 1;
      while (end < input.length && !/[\s,[\]{}#]/.test(input[end]!)) end += 1;
      if (end > i + 1) anchorState.set(input.slice(i + 1, end), 'live');
      i = end;
      continue;
    }
    if (ch === '*') {
      let end = i + 1;
      while (end < input.length && !/[\s,[\]{}#]/.test(input[end]!)) end += 1;
      const aliasName = end > i + 1 ? input.slice(i + 1, end) : '';
      if (aliasName && isValidYamlAliasPosition(input, i, end, insideFlow) && anchorState.get(aliasName) === 'removed') {
        out += input.slice(cursor, i) + REDACTED;
        cursor = end;
      }
      i = end;
      continue;
    }
    i += 1;
  }

  if (cursor === 0) return anchorTracker.stripAllMarkers(input);
  out += input.slice(cursor);
  return anchorTracker.stripAllMarkers(out);
}

/** Compute the end offset of a YAML `&anchor` definition node starting at `(anchorStart, anchorEnd)`. */
function computeYamlAnchorDefinitionEnd(
  text: string,
  anchorStart: number,
  anchorEnd: number,
  insideFlow: boolean
): number {
  const lineStart = getLineStartIndex(text, anchorStart);
  const beforeAnchorOnLine = text.slice(lineStart, anchorStart);
  const keyOffsetMatch = /^[ \t]*(?:-[ \t]+)*/.exec(beforeAnchorOnLine);
  const keyCol = keyOffsetMatch ? keyOffsetMatch[0].length : 0;

  const lineEnd = getLineEndIndex(text, anchorEnd);
  const rawValStart = insideFlow
    ? skipFlowWsAndComments(text, anchorEnd)
    : skipHorizontalWs(text, anchorEnd);
  const valStart = skipYamlNodeProperties(text, rawValStart, insideFlow);

  const rest = text.slice(valStart);
  const firstCh = insideFlow
    ? (valStart < text.length ? text[valStart]! : '')
    : (valStart < lineEnd ? text[valStart]! : '');
  let endIdx = Math.max(anchorEnd, trimTrailingWsEnd(text, anchorEnd, valStart));

  if (firstCh === '"' || firstCh === "'" || firstCh === '`') {
    endIdx = scanQuotedLiteralEnd(text, valStart, firstCh, true).end;
  } else if ((firstCh === '[' || firstCh === '{') && !text.startsWith(REDACTED, valStart)) {
    endIdx = scanBalancedFlowCollectionEnd(text, valStart).end;
  } else if (insideFlow) {
    const flowEnd = scanFlowScalarEnd(text, valStart);
    endIdx = Math.max(endIdx, flowEnd);
  } else {
    const yamlHead = YAML_BLOCK_SCALAR_HEAD_RE.exec(rest);
    const eolComment = !yamlHead ? YAML_EOL_OR_COMMENT_RE.exec(rest) : null;
    if (yamlHead || eolComment) {
      const headerEnd = valStart + (yamlHead ? yamlHead[0].length : eolComment![0].length);
      const blockEnd = scanYamlIndentedContinuationEnd(text, headerEnd, keyCol, Boolean(eolComment));
      endIdx = Math.max(endIdx, blockEnd);
    } else {
      const plainLineEnd = isYamlMappingKeyLine(text, lineStart + keyCol)
        ? lineEnd
        : scanBareSecretEnd(text, valStart, anchorStart, false);
      const contEnd = scanYamlIndentedContinuationEnd(text, plainLineEnd, keyCol, false);
      endIdx = Math.max(endIdx, plainLineEnd, contEnd);
    }
  }
  return endIdx;
}

/**
 * Resolve ALL position-pinned erased `*alias` markers (`__BJREF_...__`) in O(N * chainDepth)
 * batched passes with NO arbitrary count cap:
 * - Only registers genuine YAML `&anchor` node properties (ignoring literal `&x` in plain text);
 * - Resolves each `*alias` to ONLY its nearest preceding live `&anchor` definition;
 * - Applies all non-overlapping anchor/marker edits in one reverse-offset batch per pass;
 * - Strictly terminates only after every pending `__BJREF_...__` marker has been resolved (bounded
 *   by the finite number of distinct `&anchor` occurrences in the document).
 */
function redactReferencedYamlAnchorDefinitions(
  input: string,
  anchorTracker: AnchorRemovalTracker
): string {
  if (anchorTracker.refNames.length === 0) return input;
  const refPrefix = anchorTracker.refPrefix;
  const rmPrefix = anchorTracker.rmPrefix;
  let current = input;

  while (current.includes(refPrefix)) {
    const latestLiveAnchor = new Map<string, { start: number; end: number; insideFlow: boolean }>();
    const candidateAnchorEdits = new Map<
      number,
      { start: number; end: number; anchorEnd: number; aliasName: string }
    >();
    const refDeletions: Array<{ start: number; end: number }> = [];
    let brace = 0;
    let bracket = 0;
    let i = 0;

    while (i < current.length) {
      if (current.startsWith(rmPrefix, i)) {
        const closeIdx = current.indexOf('__', i + rmPrefix.length);
        if (closeIdx !== -1) {
          const idNum = Number(current.slice(i + rmPrefix.length, closeIdx));
          const removedName = Number.isInteger(idNum) ? anchorTracker.removedNames[idNum] : undefined;
          if (removedName) latestLiveAnchor.delete(removedName);
          i = closeIdx + 2;
          continue;
        }
      }

      if (current.startsWith(refPrefix, i)) {
        const closeIdx = current.indexOf('__', i + refPrefix.length);
        if (closeIdx !== -1) {
          const refStart = i;
          const refEnd = closeIdx + 2;
          refDeletions.push({ start: refStart, end: refEnd });
          const idNum = Number(current.slice(i + refPrefix.length, closeIdx));
          const aliasName = Number.isInteger(idNum) ? anchorTracker.refNames[idNum] : undefined;
          const target = aliasName ? latestLiveAnchor.get(aliasName) : undefined;
          if (target && aliasName && !candidateAnchorEdits.has(target.start)) {
            const defEnd = computeYamlAnchorDefinitionEnd(current, target.start, target.end, target.insideFlow);
            if (defEnd <= refStart) {
              candidateAnchorEdits.set(target.start, {
                start: target.start,
                end: defEnd,
                anchorEnd: target.end,
                aliasName,
              });
            }
          }
          i = refEnd;
          continue;
        }
      }

      const ch = current[i]!;
      const insideFlow = brace > 0 || bracket > 0;

      if (ch === '#' && (i === 0 || /[\s]/.test(current[i - 1]!))) {
        i = getLineEndIndex(current, i);
        continue;
      }
      if ((ch === '"' || ch === "'" || ch === '`') && isQuoteOpenerPosition(current, i)) {
        i = scanQuotedLiteralEnd(current, i, ch, true).end;
        continue;
      }
      if (!insideFlow && (ch === '|' || ch === '>')) {
        const lineStart = getLineStartIndex(current, i);
        const beforePipe = current.slice(lineStart, i);
        if (isValidYamlBlockScalarPrefix(beforePipe)) {
          const headMatch = YAML_BLOCK_SCALAR_HEAD_RE.exec(current.slice(i));
          if (headMatch) {
            const parentCol = YAML_SEQ_ONLY_PREFIX_RE.test(beforePipe)
              ? beforePipe.lastIndexOf('-')
              : (/^[ \t]*(?:-[ \t]+)*/.exec(beforePipe)?.[0].length ?? 0);
            i = scanYamlIndentedContinuationEnd(current, i + headMatch[0].length, parentCol, false);
            continue;
          }
        }
      }
      if (ch === '{' || ch === '[') {
        if (!insideFlow) {
          if (isValidYamlFlowOpenerPosition(current, i) && scanBalancedFlowCollectionEnd(current, i).closed) {
            if (ch === '{') brace += 1;
            else bracket += 1;
          }
        } else {
          if (ch === '{') brace += 1;
          else bracket += 1;
        }
        i += 1;
        continue;
      }
      if (ch === '}' && brace > 0) {
        brace -= 1;
        i += 1;
        continue;
      }
      if (ch === ']' && bracket > 0) {
        bracket -= 1;
        i += 1;
        continue;
      }
      if (ch === '&' && isValidYamlAnchorPosition(current, i, insideFlow)) {
        let end = i + 1;
        while (end < current.length && !/[\s,[\]{}#]/.test(current[end]!)) end += 1;
        if (end > i + 1) {
          latestLiveAnchor.set(current.slice(i + 1, end), { start: i, end, insideFlow });
        }
        i = end;
        continue;
      }
      i += 1;
    }

    if (refDeletions.length === 0) break;

    // Sort outer anchor edits first (`start ASC, end DESC`) and drop any nested/overlapping inner edits;
    // `recordErasedSlice` on the outer anchor preserves any nested markers for the next pass.
    const sortedAnchors = [...candidateAnchorEdits.values()].sort(
      (a, b) => a.start - b.start || b.end - a.end
    );
    const nonOverlappingAnchors: typeof sortedAnchors = [];
    let maxAnchorEnd = -1;
    for (const a of sortedAnchors) {
      if (a.start < maxAnchorEnd) continue;
      nonOverlappingAnchors.push(a);
      maxAnchorEnd = a.end;
    }

    const batchEdits: SourceEdit[] = [];
    for (const a of nonOverlappingAnchors) {
      const rawDef = current.slice(a.anchorEnd, a.end);
      const nestedMarkers = anchorTracker.recordErasedSlice(rawDef);
      const selfTomb = anchorTracker.recordRemovedName(a.aliasName);
      batchEdits.push({
        start: a.start,
        end: a.end,
        replacement: `${REDACTED}${nestedMarkers}${selfTomb}`,
      });
    }
    for (const del of refDeletions) {
      // Skip marker deletions already covered inside an erased outer anchor span.
      const covered = nonOverlappingAnchors.some((a) => del.start >= a.start && del.end <= a.end);
      if (!covered) {
        batchEdits.push({ start: del.start, end: del.end, replacement: '' });
      }
    }

    if (batchEdits.length === 0) break;
    current = applySourceEdits(current, batchEdits, 0);
  }

  return current;
}

function redactInlineCredentialAssignments(
  input: string,
  anchorTracker: AnchorRemovalTracker
): string {
  INLINE_CREDENTIAL_KEY_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_CREDENTIAL_KEY_RE.exec(input)) !== null) {
    const matchEnd = match.index + match[0].length;
    if (match.index < cursor) continue;

    let leadCh = '';
    let keyStartIdx = match.index;
    let assignSep = '';
    let isQuotedKey = false;
    let isDoubleQuotedKey = false;
    let isSecretKey = false;

    if (match[2] !== undefined) {
      // Alt 1: line-start YAML block-mapping plain key (possibly multi-word, e.g. `API Key:` / `- API Key:`)
      const prefix = match[1] ?? '';
      keyStartIdx = match.index + prefix.length;
      assignSep = match[3] ?? '';
      isSecretKey = isDecodedSecretKey(match[2].trim());
    } else if (match[5] !== undefined) {
      // Alt 2: YAML flow-mapping plain key (e.g. `{API Key: ..., Database Password 1: ...}`)
      const prefix = match[4] ?? '';
      keyStartIdx = match.index + prefix.length;
      assignSep = match[6] ?? '';
      isSecretKey = isDecodedSecretKey(match[5].trim());
    } else if (match[7] === '"') {
      // Alt 3: double-quoted key (supports JSON/YAML escape decoding)
      isQuotedKey = true;
      isDoubleQuotedKey = true;
      assignSep = match[9] ?? '';
      isSecretKey = isDecodedSecretKey(match[8] ?? '', '"');
    } else if (match[10] === "'") {
      // Alt 4: single-quoted key (supports YAML doubled `''` decoding)
      isQuotedKey = true;
      assignSep = match[12] ?? '';
      isSecretKey = isDecodedSecretKey(match[11] ?? '', "'");
    } else {
      // Alt 5: inline single-token assignment (`api_key=...`, `?pwd=...`, etc.)
      leadCh = match[13] ?? '';
      keyStartIdx = match.index + leadCh.length;
      assignSep = match[15] ?? '';
      const isUrlAuthorityHost =
        keyStartIdx >= 2 &&
        input[keyStartIdx - 1] === '/' &&
        input[keyStartIdx - 2] === '/' &&
        assignSep.trim() === ':';
      isSecretKey = !isUrlAuthorityHost && isDecodedSecretKey(match[14] ?? '');
    }

    if (!isSecretKey) {
      // Non-credential key: step back by 1 char so an immediately following unquoted
      // credential key (e.g. `"note":password=DEMO` or `note:pwd=DEMO`) can match its delimiter.
      INLINE_CREDENTIAL_KEY_RE.lastIndex = Math.max(match.index + 1, matchEnd - 1);
      continue;
    }

    out += input.slice(cursor, matchEnd);
    const pos = matchEnd;
    const isUrlQueryParam = !isQuotedKey && (leadCh === '?' || leadCh === '&');
    const rest = input.slice(pos);
    const flowCtx = getYamlFlowContextAt(input, keyStartIdx);
    const insideBraceObj = flowCtx.brace > 0;
    const insideFlowCollection = insideBraceObj || flowCtx.bracket > 0;
    const isJsonMemberContext = isDoubleQuotedKey && assignSep.includes(':') && insideBraceObj;
    const isYamlKeyLine =
      assignSep.includes(':') && !insideFlowCollection && isYamlMappingKeyLine(input, keyStartIdx);

    // Handle JSON object members in-place (both compact & pretty-printed) so non-secret big integers
    // and sibling properties keep their exact source bytes and output remains valid JSON.
    if (isJsonMemberContext) {
      const firstCh = pos < input.length ? input[pos]! : '';
      if (firstCh === '"') {
        const { end, closed } = scanQuotedLiteralEnd(input, pos, '"', true);
        const inner = input.slice(pos + 1, closed ? end - 1 : end);
        const trimmed = inner.trim();
        if (!trimmed || trimmed === REDACTED) {
          out += input.slice(pos, end);
        } else {
          out += closed ? `"${REDACTED}"` : `"${REDACTED}`;
        }
        cursor = end;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = end;
        continue;
      }
      if (firstCh === '[' || firstCh === '{') {
        const flow = scanBalancedFlowCollectionEnd(input, pos);
        const markers = anchorTracker.recordErasedSlice(input.slice(pos, flow.end));
        out += `"${REDACTED}"${markers}`;
        cursor = flow.end;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = flow.end;
        continue;
      }
      const jsonPrimMatch = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=[ \t\r\n]*[,}\]])/.exec(rest);
      if (jsonPrimMatch) {
        out += `"${REDACTED}"`;
        cursor = pos + jsonPrimMatch[0].length;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = cursor;
        continue;
      }
    }

    // Handle YAML mapping values uniformly across all YAML 1.2 scalar/collection forms:
    // 1) Block scalars (`|`, `>`, `|-`, `|2-`), 2) Next-line indented scalars (with optional comments/blank lines),
    // 3) Flow collections (`[...]`, `{...}`), 4) Quoted multiline scalars, 5) Plain single/multiline scalars.
    if (isYamlKeyLine) {
      const keyCol = getKeyColumn(input, keyStartIdx);
      const needsSpace = !/[ \t]$/.test(assignSep);
      const contentPos = skipYamlNodeProperties(input, pos, false);
      const hasNodeProps = contentPos > pos;
      const contentRest = input.slice(contentPos);
      const firstCh = contentPos < input.length ? input[contentPos]! : '';

      // (a) Quoted YAML scalar (may span multiple lines), with or without leading `&anchor`/`!tag`
      if (firstCh === '"' || firstCh === "'" || firstCh === '`') {
        const { end, closed } = scanQuotedLiteralEnd(input, contentPos, firstCh, true);
        if (hasNodeProps) {
          const markers = anchorTracker.recordErasedSlice(input.slice(pos, end));
          out += `${needsSpace ? ' ' : ''}${REDACTED}${markers}`;
        } else {
          const inner = input.slice(contentPos + 1, closed ? end - 1 : end);
          const trimmed = inner.trim();
          if (!trimmed || trimmed === REDACTED) {
            out += input.slice(pos, end);
          } else {
            out += closed ? `${firstCh}${REDACTED}${firstCh}` : `${firstCh}${REDACTED}`;
          }
        }
        cursor = end;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = end;
        continue;
      }

      // (b) Block scalar header or empty/comment EOL followed by indented body or same-column block sequence
      const yamlHead = YAML_BLOCK_SCALAR_HEAD_RE.exec(contentRest);
      const eolComment = !yamlHead ? YAML_EOL_OR_COMMENT_RE.exec(contentRest) : null;
      if (yamlHead || eolComment) {
        const headerEnd = contentPos + (yamlHead ? yamlHead[0].length : eolComment![0].length);
        const blockEnd = scanYamlIndentedContinuationEnd(input, headerEnd, keyCol, Boolean(eolComment));
        if (blockEnd > headerEnd) {
          const markers = anchorTracker.recordErasedSlice(input.slice(pos, blockEnd));
          out += `${needsSpace ? ' ' : ''}${REDACTED}${markers}`;
          cursor = blockEnd;
          INLINE_CREDENTIAL_KEY_RE.lastIndex = blockEnd;
          continue;
        }
        if (hasNodeProps) {
          const propEnd = trimTrailingWsEnd(input, pos, contentPos);
          const markers = anchorTracker.recordErasedSlice(input.slice(pos, propEnd));
          out += `${needsSpace ? ' ' : ''}${REDACTED}${markers}`;
          cursor = propEnd;
          INLINE_CREDENTIAL_KEY_RE.lastIndex = propEnd;
          continue;
        }
        cursor = pos;
        continue;
      }

      // (c) Flow collection `[...]` or `{...}` (preserving already-redacted `[已剥离密钥]` idempotently)
      if ((firstCh === '[' || firstCh === '{') && !input.startsWith(REDACTED, contentPos)) {
        const flow = scanBalancedFlowCollectionEnd(input, contentPos);
        let flowEnd = flow.end;
        // If non-delimiter trailing characters immediately follow a closed bracket on the same line (e.g. `[demo]TAIL`), consume to line end.
        if (flow.closed && flowEnd < input.length && !/[\s,}\]\r\n#]/.test(input[flowEnd]!)) {
          flowEnd = getLineEndIndex(input, flowEnd);
        }
        const markers = anchorTracker.recordErasedSlice(input.slice(pos, flowEnd));
        out += `${needsSpace ? ' ' : ''}${REDACTED}${markers}`;
        cursor = flowEnd;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = flowEnd;
        continue;
      }

      // (d) Plain YAML scalar on the same line, plus any deeper-indented multiline continuation lines
      const lineEnd = getLineEndIndex(input, pos);
      const sameLineRaw = input.slice(pos, lineEnd);
      const blockEnd = scanYamlIndentedContinuationEnd(input, lineEnd, keyCol);
      const trimmedLine = sameLineRaw.trim();
      const authScheme = /^(Bearer|Basic|Token)([ \t]+)(.+)$/i.exec(trimmedLine);
      if (authScheme && blockEnd === lineEnd) {
        if (authScheme[3]!.trim() === REDACTED) {
          out += sameLineRaw;
        } else {
          const markers = anchorTracker.recordErasedSlice(authScheme[3]!);
          out += `${needsSpace ? ' ' : ''}${authScheme[1]}${authScheme[2]}${REDACTED}${markers}`;
        }
      } else if (trimmedLine === REDACTED && blockEnd === lineEnd) {
        out += sameLineRaw;
      } else {
        const markers = anchorTracker.recordErasedSlice(input.slice(pos, blockEnd));
        out += `${needsSpace ? ' ' : ''}${REDACTED}${markers}`;
      }
      cursor = blockEnd;
      INLINE_CREDENTIAL_KEY_RE.lastIndex = blockEnd;
      continue;
    }

    // Inside YAML flow collections (`{password: *shared, region: east}`, `{password: &pw "a,b", region: east}`),
    // skip optional newlines/comments and YAML node properties (`&anchor` / `!tag` / `!!str`) before scanning
    // the actual scalar/collection value so commas inside quotes or nested collections never truncate redaction.
    if (assignSep.includes(':') && insideFlowCollection) {
      const flowValPos = skipFlowWsAndComments(input, pos);
      const flowContentPos = skipYamlNodeProperties(input, flowValPos, true);
      const hasFlowNodeProps = flowContentPos > flowValPos;
      const flowCh = flowContentPos < input.length ? input[flowContentPos]! : '';
      if (!flowCh || flowCh === ',' || flowCh === '}' || flowCh === ']') {
        if (hasFlowNodeProps) {
          if (flowValPos > pos) out += input.slice(pos, flowValPos);
          const propEnd = trimTrailingWsEnd(input, flowValPos, flowContentPos);
          const markers = anchorTracker.recordErasedSlice(input.slice(flowValPos, propEnd));
          out += `${REDACTED}${markers}`;
          cursor = propEnd;
          INLINE_CREDENTIAL_KEY_RE.lastIndex = propEnd;
          continue;
        }
        cursor = pos;
        continue;
      }
      if (flowValPos > pos) {
        out += input.slice(pos, flowValPos);
      }
      if (flowCh === '"' || flowCh === "'" || flowCh === '`') {
        const { end, closed } = scanQuotedLiteralEnd(input, flowContentPos, flowCh, true);
        if (hasFlowNodeProps) {
          const markers = anchorTracker.recordErasedSlice(input.slice(flowValPos, end));
          out += `${REDACTED}${markers}`;
        } else {
          const inner = input.slice(flowContentPos + 1, closed ? end - 1 : end);
          const trimmed = inner.trim();
          if (!trimmed || trimmed === REDACTED) {
            out += input.slice(flowValPos, end);
          } else {
            out += closed ? `${flowCh}${REDACTED}${flowCh}` : `${flowCh}${REDACTED}`;
          }
        }
        cursor = end;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = end;
        continue;
      }
      if (
        !hasFlowNodeProps &&
        input.startsWith(REDACTED, flowContentPos) &&
        (flowContentPos + REDACTED.length === input.length || /[\s,}\]\r\n#]/.test(input[flowContentPos + REDACTED.length]!))
      ) {
        out += REDACTED;
        cursor = flowContentPos + REDACTED.length;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = cursor;
        continue;
      }
      if ((flowCh === '[' || flowCh === '{') && !input.startsWith(REDACTED, flowContentPos)) {
        const flow = scanBalancedFlowCollectionEnd(input, flowContentPos);
        const markers = anchorTracker.recordErasedSlice(input.slice(flowValPos, flow.end));
        out += `${REDACTED}${markers}`;
        cursor = flow.end;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = flow.end;
        continue;
      }
      const flowScalarEnd = scanFlowScalarEnd(input, flowContentPos);
      if (flowScalarEnd > flowContentPos) {
        const markers = anchorTracker.recordErasedSlice(input.slice(flowValPos, flowScalarEnd));
        out += `${REDACTED}${markers}`;
        cursor = flowScalarEnd;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = flowScalarEnd;
        continue;
      }
    }

    if (pos >= input.length || input[pos] === '\r' || input[pos] === '\n') {
      cursor = pos;
      continue;
    }

    const firstCh = input[pos]!;
    if (firstCh === '"' || firstCh === "'" || firstCh === '`') {
      // Allow multiline scanning for quoted credential assignments (e.g. PEM private keys);
      // if unclosed, conservatively redact to end of input so secret lines cannot leak.
      const { end, closed } = scanQuotedLiteralEnd(input, pos, firstCh, true);
      const inner = input.slice(pos + 1, closed ? end - 1 : end);
      const trimmed = inner.trim();
      if (!trimmed || trimmed === REDACTED) {
        out += input.slice(pos, end);
      } else {
        out += closed ? `${firstCh}${REDACTED}${firstCh}` : `${firstCh}${REDACTED}`;
      }
      cursor = end;
      INLINE_CREDENTIAL_KEY_RE.lastIndex = end;
      continue;
    }

    // Only treat `[...]` / `{...}` as a YAML/JSON flow collection after `:` (never after `=`, where `[` is literal password text).
    if (assignSep.includes(':') && (firstCh === '[' || firstCh === '{') && !input.startsWith(REDACTED, pos)) {
      const flow = scanBalancedFlowCollectionEnd(input, pos);
      let flowEnd = flow.end;
      if (flow.closed && flowEnd < input.length && !/[\s,}\]\r\n#]/.test(input[flowEnd]!)) {
        flowEnd = scanBareSecretEnd(input, pos, keyStartIdx, isUrlQueryParam);
      }
      const markers = anchorTracker.recordErasedSlice(input.slice(pos, flowEnd));
      out += `${REDACTED}${markers}`;
      cursor = flowEnd;
      INLINE_CREDENTIAL_KEY_RE.lastIndex = flowEnd;
      continue;
    }

    const scheme = /^(Bearer|Basic|Token)([ \t]+)/i.exec(rest);
    if (scheme) {
      const tokStart = pos + scheme[0].length;
      const tokEnd = scanBareSecretEnd(input, tokStart, keyStartIdx, isUrlQueryParam);
      if (tokEnd > tokStart) {
        if (input.slice(tokStart, tokEnd) === REDACTED) {
          out += input.slice(pos, tokEnd);
        } else {
          const markers = anchorTracker.recordErasedSlice(input.slice(tokStart, tokEnd));
          out += `${scheme[1]}${scheme[2]}${REDACTED}${markers}`;
        }
        cursor = tokEnd;
        INLINE_CREDENTIAL_KEY_RE.lastIndex = tokEnd;
        continue;
      }
    }

    const bareEnd = scanBareSecretEnd(input, pos, keyStartIdx, isUrlQueryParam);
    if (bareEnd > pos) {
      const markers = anchorTracker.recordErasedSlice(input.slice(pos, bareEnd));
      out += `${REDACTED}${markers}`;
      cursor = bareEnd;
      INLINE_CREDENTIAL_KEY_RE.lastIndex = bareEnd;
    } else {
      cursor = pos;
    }
  }

  out += input.slice(cursor);
  return out;
}

interface SourceEdit {
  start: number;
  end: number;
  replacement: string;
}

function skipJsonWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i += 1;
  return i;
}

function parseJsonStringToken(text: string, pos: number): { end: number; decoded: string } | null {
  if (text[pos] !== '"') return null;
  let i = pos + 1;
  while (i < text.length) {
    const ch = text[i]!;
    const code = ch.charCodeAt(0);
    if (code < 0x20) return null;
    if (ch === '\\') {
      if (i + 1 >= text.length) return null;
      const esc = text[i + 1]!;
      if (esc === 'u') {
        if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) return null;
        i += 6;
      } else if ('"\\/bfnrt'.includes(esc)) {
        i += 2;
      } else {
        return null;
      }
      continue;
    }
    if (ch === '"') {
      try {
        const decoded = JSON.parse(text.slice(pos, i + 1));
        if (typeof decoded !== 'string') return null;
        return { end: i + 1, decoded };
      } catch {
        return null;
      }
    }
    i += 1;
  }
  return null;
}

function parseJsonPrimitiveEnd(text: string, pos: number): number | null {
  const slice = text.slice(pos);
  const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(slice);
  if (!m) return null;
  const end = pos + m[0].length;
  if (end < text.length && !/[\s,}\]]/.test(text[end]!)) return null;
  return end;
}

function allocateUniqueRedactedKey(baseKey: string, occupied: Set<string>): string {
  if (!occupied.has(baseKey)) {
    occupied.add(baseKey);
    return baseKey;
  }
  const stem = baseKey.endsWith(']') ? baseKey.slice(0, -1) : baseKey;
  const suffix = baseKey.endsWith(']') ? ']' : '';
  let n = 2;
  while (occupied.has(`${stem}#${n}${suffix}`)) n += 1;
  const candidate = `${stem}#${n}${suffix}`;
  occupied.add(candidate);
  return candidate;
}

function scanJsonValueForRedaction(
  text: string,
  pos: number,
  edits: SourceEdit[],
  scrubPlainString: (s: string) => string,
  depth: number
): number | null {
  if (depth > 32) return null;
  const start = skipJsonWs(text, pos);
  if (start >= text.length) return null;
  const ch = text[start]!;

  if (ch === '"') {
    const str = parseJsonStringToken(text, start);
    if (!str) return null;
    const clean = scrubPlainString(str.decoded);
    if (clean !== str.decoded) {
      edits.push({ start, end: str.end, replacement: JSON.stringify(clean) });
    }
    return str.end;
  }

  if (ch === '[') {
    let i = skipJsonWs(text, start + 1);
    if (i < text.length && text[i] === ']') return i + 1;
    while (i < text.length) {
      const elemEnd = scanJsonValueForRedaction(text, i, edits, scrubPlainString, depth + 1);
      if (elemEnd === null) return null;
      i = skipJsonWs(text, elemEnd);
      if (i < text.length && text[i] === ',') {
        i = skipJsonWs(text, i + 1);
        continue;
      }
      if (i < text.length && text[i] === ']') return i + 1;
      return null;
    }
    return null;
  }

  if (ch === '{') {
    let i = skipJsonWs(text, start + 1);
    if (i < text.length && text[i] === '}') return i + 1;

    interface MemberSpan {
      keyStart: number;
      keyEnd: number;
      decodedKey: string;
      cleanKey: string;
      keyNeedsRename: boolean;
      isSecretKey: boolean;
      valStart: number;
      valEnd: number;
      valDecodedString: string | null;
      childEdits: SourceEdit[];
    }

    const members: MemberSpan[] = [];
    while (i < text.length) {
      const keyStart = skipJsonWs(text, i);
      const keyTok = parseJsonStringToken(text, keyStart);
      if (!keyTok) return null;
      const colonPos = skipJsonWs(text, keyTok.end);
      if (colonPos >= text.length || text[colonPos] !== ':') return null;

      const valStart = skipJsonWs(text, colonPos + 1);
      const childEdits: SourceEdit[] = [];
      const valEnd = scanJsonValueForRedaction(text, valStart, childEdits, scrubPlainString, depth + 1);
      if (valEnd === null) return null;

      const valTok = text[valStart] === '"' ? parseJsonStringToken(text, valStart) : null;
      const cleanKey = scrubPlainString(keyTok.decoded);
      const keyNeedsRename = cleanKey !== keyTok.decoded;
      const isSecretKey = isSecretField(normalizeFieldName(keyTok.decoded));

      members.push({
        keyStart,
        keyEnd: keyTok.end,
        decodedKey: keyTok.decoded,
        cleanKey,
        keyNeedsRename,
        isSecretKey,
        valStart,
        valEnd,
        valDecodedString: valTok && valTok.end === valEnd ? valTok.decoded : null,
        childEdits,
      });

      i = skipJsonWs(text, valEnd);
      if (i < text.length && text[i] === ',') {
        i = skipJsonWs(text, i + 1);
        continue;
      }
      if (i < text.length && text[i] === '}') {
        // Reserve all unchanged decoded member keys in THIS object before assigning redacted key names.
        const occupied = new Set<string>();
        for (const m of members) {
          if (!m.keyNeedsRename) occupied.add(m.decodedKey);
        }
        for (const m of members) {
          if (m.keyNeedsRename) {
            const uniqueKey = allocateUniqueRedactedKey(m.cleanKey, occupied);
            edits.push({ start: m.keyStart, end: m.keyEnd, replacement: JSON.stringify(uniqueKey) });
          }
          if (m.isSecretKey) {
            if (m.valDecodedString !== REDACTED) {
              edits.push({ start: m.valStart, end: m.valEnd, replacement: JSON.stringify(REDACTED) });
            }
          } else {
            for (const ce of m.childEdits) edits.push(ce);
          }
        }
        return i + 1;
      }
      return null;
    }
    return null;
  }

  return parseJsonPrimitiveEnd(text, start);
}

function applySourceEdits(slice: string, edits: SourceEdit[], baseOffset = 0): string {
  if (edits.length === 0) return slice;
  edits.sort((a, b) => b.start - a.start);
  let out = slice;
  for (const ed of edits) {
    const relStart = ed.start - baseOffset;
    const relEnd = ed.end - baseOffset;
    out = out.slice(0, relStart) + ed.replacement + out.slice(relEnd);
  }
  return out;
}

interface MaskedJsonSpan {
  placeholder: string;
  raw: string;
}

/**
 * Replace top-level valid RFC 8259 JSON objects/arrays in a mixed document with inert unique
 * placeholders so outer YAML/text scanning runs over ONE intact document without losing parent
 * keys, indentation, or `&anchor` / `*alias` relationships. Any placeholder consumed by an outer
 * sensitive key/anchor disappears automatically; surviving placeholders are then redacted by the
 * RFC 8259 source-span lexer (preserving big integers, decoded Unicode keys, and unique names).
 */
function maskEmbeddedValidJsonSpans(
  text: string
): { masked: string; nonce: string; spans: MaskedJsonSpan[] } {
  let nonce = '0';
  while (text.includes(`__BJJSON_${nonce}_`)) {
    nonce += 'x';
  }

  let masked = '';
  let cursor = 0;
  const spans: MaskedJsonSpan[] = [];
  const noopScrub = (s: string) => s;

  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    if (ch === '{' || ch === '[') {
      const probeEdits: SourceEdit[] = [];
      const end = scanJsonValueForRedaction(text, i, probeEdits, noopScrub, 0);
      if (end !== null) {
        const placeholder = `__BJJSON_${nonce}_${spans.length}__`;
        spans.push({ placeholder, raw: text.slice(i, end) });
        masked += text.slice(cursor, i) + placeholder;
        cursor = end;
        i = end;
        continue;
      }
    }
    i += 1;
  }

  if (spans.length === 0) {
    return { masked: text, nonce, spans };
  }
  masked += text.slice(cursor);
  return { masked, nonce, spans };
}

function redactSingleValidJsonSpan(
  rawJson: string,
  scrubPlainString: (s: string) => string
): string {
  const edits: SourceEdit[] = [];
  const end = scanJsonValueForRedaction(rawJson, 0, edits, scrubPlainString, 0);
  if (end === null) return rawJson;
  return applySourceEdits(rawJson, edits, 0);
}

function scrubNonJsonTextSecrets(value: string): string {
  const anchorTracker = new AnchorRemovalTracker(value);

  // Always strip full PEM blocks on raw text FIRST before single-line headers or bare assignments
  // can alter the `-----BEGIN ...-----` marker.
  const step0 = value.replace(PEM_BLOCK_RE, REDACTED);
  const step1 = step0
    .replace(/(\/\/)[^/?#\s"'<>@:]*:[^/?#\s"'<>@]*@/g, '$1')
    .replace(/([?&])([^?&#=\s"'<>]+)=([^&#\s"'<>]*)/g, (match, separator: string, key: string, rawVal: string) => {
      if (rawVal === REDACTED) return match;
      // Decode ASCII escapes in names even when another escape in the URL is malformed.
      const decodedKey = key.replace(/%([0-7][\da-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return isSecretField(normalizeFieldName(decodedKey)) ? `${separator}${key}=${REDACTED}` : match;
    });

  const step2a = redactInlineCredentialAssignments(redactQuotedHttpHeaders(step1), anchorTracker);
  const step2b = redactYamlExplicitSecretKeys(step2a, anchorTracker);
  const step2c = redactReferencedYamlAnchorDefinitions(step2b, anchorTracker);
  const step2 = redactDanglingYamlAliases(step2c, anchorTracker);

  return step2
    .replace(/(?:\bsk-[A-Za-z0-9_-]{8,}|\bAIza[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9_]+|\bgithub_pat_[A-Za-z0-9_]+)/gi, REDACTED)
    .replace(/\b(Bearer|Basic|Token)(\s+)(?!\[已剥离密钥\])[^\s"'`<>]+/gi, `$1$2${REDACTED}`)
    .replace(/\bcodeg-token\.(?!\[已剥离密钥\])[A-Za-z0-9_-]+/gi, `codeg-token.${REDACTED}`);
}

function scrubTextSecrets(value: string, jsonDepth = 0): string {
  if (jsonDepth >= 4 || (!value.includes('{') && !value.includes('['))) {
    return scrubNonJsonTextSecrets(value);
  }

  const innerScrub = (inner: string) => scrubTextSecrets(inner, jsonDepth + 1);

  // Fast path: whole-document valid RFC 8259 JSON object or array (no outer YAML context).
  const firstNonWs = skipJsonWs(value, 0);
  if (firstNonWs < value.length && (value[firstNonWs] === '{' || value[firstNonWs] === '[')) {
    const edits: SourceEdit[] = [];
    const end = scanJsonValueForRedaction(value, firstNonWs, edits, innerScrub, 0);
    if (end !== null && skipJsonWs(value, end) === value.length) {
      return applySourceEdits(value, edits, 0);
    }
  }

  // Mixed YAML/text document with embedded valid JSON spans:
  // Mask embedded JSON spans with inert placeholders so outer YAML/text scanning runs over ONE
  // intact document (preserving parent keys, indentation, and `&anchor`/`*alias` bindings),
  // then redact and restore only the placeholders that survived outer sensitive-range scrubbing.
  const { masked, nonce, spans } = maskEmbeddedValidJsonSpans(value);
  if (spans.length === 0) {
    return scrubNonJsonTextSecrets(value);
  }

  const outerScrubbed = scrubNonJsonTextSecrets(masked);
  const placeholderRe = new RegExp(`__BJJSON_${nonce}_(\\d+)__`, 'g');
  return outerScrubbed.replace(placeholderRe, (_m, idxStr: string) => {
    const span = spans[Number(idxStr)];
    return span ? redactSingleValidJsonSpan(span.raw, innerScrub) : '';
  });
}

function scrubDeepForBlueprint(value: unknown, counter: { count: number }, depth = 0, path = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    const clean = scrubTextSecrets(value);
    if (clean !== value) counter.count += 1;
    return clean;
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object' || depth >= 24 || path.has(value)) {
    if (value !== undefined) counter.count += 1;
    return undefined;
  }
  path.add(value);
  const clean = Array.isArray(value)
    ? value.map((item) => scrubDeepForBlueprint(item, counter, depth + 1, path))
    : Object.fromEntries(Object.entries(value).flatMap(([key, field]) => {
        const normalizedKey = normalizeFieldName(key);
        if (UNSAFE_KEYS.has(key) || isSecretField(normalizedKey) || LOCAL_FIELDS.has(normalizedKey) || scrubTextSecrets(key) !== key) {
          counter.count += 1;
          return [];
        }
        return [[key, scrubDeepForBlueprint(field, counter, depth + 1, path)]];
      }));
  path.delete(value);
  return clean;
}

function blueprintDocId(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  const id = value.trim();
  return id && id.length <= 128 && !UNSAFE_KEYS.has(id) && scrubTextSecrets(id) === id ? id : undefined;
}

function isCanvasNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < Number.MAX_SAFE_INTEGER;
}

function blueprintViewport(value: unknown): ViewportState | undefined {
  const view = asRecord(value);
  if (!view || !isCanvasNumber(view.x) || !isCanvasNumber(view.y) || !isCanvasNumber(view.zoom) || view.zoom <= 0) return;
  return { x: view.x, y: view.y, zoom: clampZoom(view.zoom) };
}

function blueprintNode(value: unknown, counter: { count: number }): CanvasNode | null {
  const original = asRecord(value);
  if (!original || original.kind === 'memory_card') return null;
  const id = blueprintDocId(original.id);
  const { x, y, w, h, zIndex } = original;
  if (!id || !isCanvasNumber(x) || !isCanvasNumber(y) || !isCanvasNumber(w) || !isCanvasNumber(h) || w <= 0 || h <= 0 ||
      (zIndex !== undefined && !isCanvasNumber(zIndex))) return null;

  const clean = asRecord(scrubDeepForBlueprint(original, counter))!;
  if (clean.kind === 'image') {
    // An imported image may refer to an existing local blob only.
    if (typeof clean.url !== 'string' || !/^\/api\/blobs\/[a-f\d]{64}$/.test(clean.url)) return null;
    if (!isCanvasNumber(clean.naturalWidth) || clean.naturalWidth <= 0) delete clean.naturalWidth;
    if (!isCanvasNumber(clean.naturalHeight) || clean.naturalHeight <= 0) delete clean.naturalHeight;
    if (clean.hash !== clean.url.slice('/api/blobs/'.length)) delete clean.hash;
  }
  if (clean.kind === 'island' && Array.isArray(clean.childIds)) {
    clean.childIds = clean.childIds.filter((child) => typeof child === 'string');
  }
  if (clean.kind === 'portal') {
    if (!isCanvasNumber(clean.childCount) || clean.childCount < 0) clean.childCount = 0;
    if (Array.isArray(clean.previewTitles)) {
      clean.previewTitles = clean.previewTitles.filter((t): t is string => typeof t === 'string');
    }
    delete clean.targetScopeKey;
  }
  if (clean.kind === 'sketch' && Array.isArray(clean.strokes)) {
    clean.strokes = clean.strokes.flatMap((value) => {
      const stroke = asRecord(value);
      if (!stroke || !Array.isArray(stroke.points)) return [];
      return [{
        ...stroke,
        points: stroke.points.filter((p: unknown) => Array.isArray(p) && p.length === 2 && p.every(isCanvasNumber)),
        color: typeof stroke.color === 'string' && /^#[\da-f]{3,8}$/i.test(stroke.color) ? stroke.color : undefined,
        width: isCanvasNumber(stroke.width) ? stroke.width : undefined,
      }];
    });
  }

  // Use the canvas's own kind whitelist and copy only fields defined for that kind.
  const node = normalizeCanvasNode(clean);
  if (!node) return null;
  Object.assign(node, { id, w, h });
  if (node.kind === 'portal') delete node.targetScopeKey;
  if (node.kind === 'session') node.messageCount = 0;
  if (node.kind === 'bot_card') {
    node.chatOpen = false;
    node.botStatus = 'idle';
    if (node.avatarBlobUrl && !/^\/api\/blobs\/[a-f\d]{64}$/i.test(node.avatarBlobUrl)) {
      delete node.avatarBlobUrl;
    }
  }
  if (node.kind === 'live_widget') {
    if (node.growState && node.growState !== 'ready') {
      node.growState = 'ready';
    }
    delete node.growBotName;
    delete node.growMessage;
    delete node.growSnapshotId;
    delete node.growSnapshotMs;
    delete node.quarantineError;
    delete node.previousSnapshot;
    delete node.sourceFilePath;
  }
  if (node.status === 'running') {
    node.status = 'idle';
    delete node.statusLabel;
  }
  return node;
}

function blueprintContents(nodes: readonly unknown[], wires: readonly unknown[], counter: { count: number }) {
  const nodesById = new Map<string, CanvasNode>();
  let removedMemoryCards = 0;
  let invalidNodes = 0;
  for (const raw of nodes) {
    if (asRecord(raw)?.kind === 'memory_card') {
      removedMemoryCards += 1;
      continue;
    }
    const node = blueprintNode(raw, counter);
    if (node && !nodesById.has(node.id)) nodesById.set(node.id, node);
    else invalidNodes += 1;
  }
  for (const node of nodesById.values()) {
    if (node.islandId && (node.islandId === node.id || nodesById.get(node.islandId)?.kind !== 'island')) delete node.islandId;
    if (node.kind === 'island') {
      node.childIds = [...new Set(node.childIds)].filter((id) => id !== node.id && nodesById.has(id));
    }
  }

  const keptWires = new Map<string, CanvasWire>();
  for (const raw of wires) {
    const record = asRecord(raw);
    if (!record || !blueprintDocId(record.id) || !blueprintDocId(record.fromNodeId) || !blueprintDocId(record.toNodeId)) continue;
    if (record.kind !== 'context' && record.kind !== 'bus' && record.kind !== 'delegate') continue;
    const wire = normalizeCanvasWire(scrubDeepForBlueprint(record, counter));
    if (!wire || !nodesById.has(wire.fromNodeId) || !nodesById.has(wire.toNodeId) || keptWires.has(wire.id)) continue;
    keptWires.set(wire.id, wire);
  }
  return { nodes: [...nodesById.values()], wires: [...keptWires.values()], removedMemoryCards, invalidNodes };
}

function assertBlueprintCount(nodes: readonly unknown[], wires: readonly unknown[]) {
  if (nodes.length > MAX_BLUEPRINT_NODES) throw new Error('蓝图文件节点超过 2,000 个');
  if (wires.length > MAX_BLUEPRINT_WIRES) throw new Error('蓝图文件连线超过 4,000 条');
}

function exceedsByteLimit(text: string, limit: number): boolean {
  return text.length > limit || blueprintEncoder.encode(text).byteLength > limit;
}

function assertBlueprintSize(text: string) {
  if (exceedsByteLimit(text, MAX_BLUEPRINT_BYTES)) {
    throw new Error('蓝图文件体积超过 8 MB 上限');
  }
}

function serializeBlueprint(blueprint: BaijingBlueprintFile, action: '导出' | '导入'): string {
  assertBlueprintCount(blueprint.nodes, blueprint.wires);
  for (const node of blueprint.nodes) {
    if (exceedsByteLimit(JSON.stringify(node), MAX_BLUEPRINT_RECORD_BYTES)) {
      throw new Error(`卡片「${node.title.trim().slice(0, 80) || node.id}」（ID：${node.id}）体积超过 1 MB 单条上限，无法${action}蓝图，请精简该卡片内容后再试`);
    }
  }
  for (const wire of blueprint.wires) {
    if (exceedsByteLimit(JSON.stringify(wire), MAX_BLUEPRINT_RECORD_BYTES)) {
      throw new Error(`连线「${wire.label?.trim().slice(0, 80) || wire.id}」（ID：${wire.id}）体积超过 1 MB 单条上限，无法${action}蓝图，请精简该连线内容后再试`);
    }
  }
  const serialized = JSON.stringify(blueprint, null, 2);
  assertBlueprintSize(serialized);
  return serialized;
}

function blueprintSpaceName(value: unknown, fallback: string, counter: { count: number }): string {
  if (typeof value !== 'string') return fallback;
  const clean = scrubTextSecrets(value);
  if (clean !== value) counter.count += 1;
  return clean.trim().slice(0, 32) || fallback;
}

/**
 * 构建脱敏纯净的 .baijing.json 画布蓝图：
 * - 自动移除全部个人记忆卡片（memory_card）与关联连线；
 * - 递归剥离任何潜在 API Key / Token / 会话 ID / 个人历史预览。
 */
export function buildSanitizedBlueprint(params: {
  spaceName: string;
  nodes: readonly CanvasNode[];
  wires: readonly CanvasWire[];
  viewport?: ViewportState;
}): BaijingBlueprintFile {
  const counter = { count: 0 };
  const { nodes, wires, removedMemoryCards } = blueprintContents(params.nodes, params.wires, counter);
  const spaceName = blueprintSpaceName(params.spaceName, '白境画布', counter);
  const viewport = blueprintViewport(params.viewport);
  const blueprint: BaijingBlueprintFile = {
    format: 'baijing.blueprint.v1',
    exportedAt: new Date().toISOString(),
    spaceName,
    ...(viewport ? { viewport } : {}),
    nodes,
    wires,
    strippedSummary: {
      removedMemoryCards,
      sanitizedFields: counter.count,
    },
  };
  serializeBlueprint(blueprint, '导出');
  return blueprint;
}

export function triggerBlueprintDownload(blueprint: BaijingBlueprintFile): string {
  const serialized = serializeBlueprint(blueprint, '导出');
  const safeSlug = blueprint.spaceName.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 32) || 'baijing';
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const filename = `${safeSlug}-${stamp}.baijing.json`;
  const blob = new Blob([serialized], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  return filename;
}

export function parseBlueprintJson(rawText: string): {
  spaceName: string;
  viewport?: ViewportState;
  nodes: CanvasNode[];
  wires: CanvasWire[];
} {
  assertBlueprintSize(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('蓝图文件不是合法的 JSON 格式');
  }
  const rec = asRecord(parsed);
  if (!rec) throw new Error('蓝图文件结构无效');
  if (Object.hasOwn(rec, 'format') && rec.format !== 'baijing.blueprint.v1') throw new Error('暂不支持该蓝图格式');
  if (!Array.isArray(rec.nodes)) {
    throw new Error('蓝图文件缺少节点数组 (nodes)');
  }
  if (rec.wires !== undefined && !Array.isArray(rec.wires)) throw new Error('蓝图文件的连线格式无效');
  assertBlueprintCount(rec.nodes, rec.wires ?? []);

  const counter = { count: 0 };
  const { nodes, wires, invalidNodes } = blueprintContents(rec.nodes, rec.wires ?? [], counter);
  if (invalidNodes > 0 && nodes.length === 0) throw new Error('蓝图文件没有可导入的有效节点');
  const viewport = blueprintViewport(rec.viewport);
  const imported = {
    spaceName: blueprintSpaceName(rec.spaceName, '导入的空间', counter),
    ...(viewport ? { viewport } : {}),
    nodes,
    wires,
  };
  // Check the portable representation after stripping unknown fields. Keep the
  // envelope sizes so compact JSON cannot evade the same limit as pretty exports.
  const summary = asRecord(rec.strippedSummary);
  serializeBlueprint({
    format: 'baijing.blueprint.v1',
    exportedAt: typeof rec.exportedAt === 'string' ? rec.exportedAt : '',
    ...imported,
    strippedSummary: {
      removedMemoryCards: typeof summary?.removedMemoryCards === 'number' ? summary.removedMemoryCards : 0,
      sanitizedFields: typeof summary?.sanitizedFields === 'number' ? summary.sanitizedFields : 0,
    },
  }, '导入');
  return imported;
}
