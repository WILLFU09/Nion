import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFile, type AppConfig, type Store } from './store';

export const ECHO_SECTIONS = ['核心规矩', '踩坑纠错', '个人偏好', '项目与事实'] as const;
export type EchoSection = (typeof ECHO_SECTIONS)[number];
export interface EchoItem { id: string; section: EchoSection; text: string; }
export interface EchoOp { op: 'add' | 'supersede' | 'noop'; section?: EchoSection; text?: string; targetId?: string; }
export interface RecallResult { id: string; sessionId: string; role: string; content: string; snippet: string; tags: string; createdAt: string; score: number; }

export type CapsuleScopeType = 'space' | 'project' | 'bot';
export interface MemoryCapsule {
  id: string;
  scopeType: CapsuleScopeType;
  scopeKey: string;
  title: string;
  content: string;
  pinned: boolean;
  updatedAt: string;
}
export interface UpsertCapsuleInput {
  id?: string;
  scopeType: CapsuleScopeType;
  scopeKey: string;
  title: string;
  content: string;
  pinned?: boolean;
}

export interface MemoryEpisode {
  id: string;
  sessionId: string | null;
  title: string;
  summary: string;
  decisions: string[];
  rejected: string[];
  nodeIds: string[];
  projectPath: string | null;
  tags: string[];
  createdAt: string;
}
export interface RecordEpisodeInput {
  id?: string;
  sessionId?: string | null;
  title: string;
  summary: string;
  decisions?: string[];
  rejected?: string[];
  nodeIds?: string[];
  projectPath?: string | null;
  tags?: string[] | string;
}

export interface MemoryArtifact {
  id: string;
  sourceType: string;
  sourceId: string;
  scopeKey: string;
  title: string;
  content: string;
  tags: string[];
  updatedAt: string;
}
export interface IndexCanvasArtifactInput {
  sourceId?: string;
  nodeId?: string;
  sourceType?: string;
  scopeKey?: string;
  title: string;
  content: string;
  tags?: string[] | string;
}
export interface IndexCodegOutcomeInput {
  sourceId?: string;
  taskId?: string;
  projectPath?: string;
  scopeKey?: string;
  title: string;
  content?: string;
  summary?: string;
  outcome?: string;
  tags?: string[] | string;
}

export interface SessionContextMessage {
  id: string;
  role: string;
  content: string;
  createdAt: string;
}
export interface SessionContextResult {
  summary: string;
  compactedCount: number;
  compactedUntilMsgId: string | null;
  recentMessages: SessionContextMessage[];
}
export interface CompactSessionResult {
  compacted: boolean;
  summary: string;
  compactedCount: number;
  compactedUntilMsgId: string | null;
  newlyCompacted: number;
  remainingRecent: number;
}

export type MemorySearchItemType = 'message' | 'episode' | 'capsule' | 'artifact' | 'echo';
export interface ToolMemorySearchInput {
  query: string;
  scopeKey?: string;
  limit?: number;
  includeTypes?: MemorySearchItemType[];
}
export interface MemorySearchHit {
  id: string;
  type: MemorySearchItemType;
  title: string;
  snippet: string;
  content: string;
  score: number;
  source: 'fts' | 'vector' | 'hybrid';
  sessionId?: string;
  scopeKey?: string;
  tags?: string[];
  createdAt?: string;
}
export interface ToolMemorySearchResult {
  query: string;
  mode: 'fts' | 'hybrid';
  hits: MemorySearchHit[];
}

export interface ToolMemoryReadEpisodeInput {
  episodeId?: string;
  sessionId?: string;
  aroundMsgId?: string;
  window?: number;
}
export interface ToolMemoryReadEpisodeResult {
  found: boolean;
  episode: MemoryEpisode | null;
  sessionId: string | null;
  summary: string;
  messages: Array<{ id: string; role: string; content: string; tags: string; createdAt: string; isAnchor?: boolean }>;
}

export interface SleepConsolidationReport {
  deduplicatedEcho: number;
  deduplicatedCapsules: number;
  prunedEmbeddings: number;
  repairedFts: number;
  coldFactCount: number;
  hotFactCount: number;
  totalEcho: number;
  totalCapsules: number;
  totalEpisodes: number;
  totalArtifacts: number;
  totalEmbeddings: number;
}

export type EmbedFn = (text: string, ctx: { model: string; signal?: AbortSignal }) => Promise<number[] | null>;

export interface MemoryManagerOptions {
  onDistillEvent?: (level: 'info' | 'warn' | 'error', message: string) => void;
  embedFn?: EmbedFn;
  embeddingEnabled?: boolean;
  embeddingModel?: string;
}

type ExtendedMemoryConfig = AppConfig & {
  memoryEmbeddingEnabled?: boolean;
  memoryEmbeddingModel?: string;
};

const CORE_LAW_SECTIONS = new Set<EchoSection>(['核心规矩', '踩坑纠错']);
const SECTION_PRIORITY: Record<EchoSection, number> = {
  '核心规矩': 4,
  '踩坑纠错': 3,
  '个人偏好': 2,
  '项目与事实': 1,
};

const SHORT_RE = /^(继续|改短点|改长点|不对|不是|换一个|再来|好的|好|行|ok|yes|no|嗯|嗯嗯|谢谢|可以|开始|重来|撤回|撤销|收到|继续吧)[！!。.？?\s]*$/i;
const DISTILL_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    tags: { type: 'array', items: { type: 'string' } },
    ops: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['add', 'supersede', 'noop'] },
          section: { type: 'string', enum: [...ECHO_SECTIONS] },
          text: { type: 'string' },
          targetId: { type: 'string' },
        },
        required: ['op'],
      },
    },
  },
  required: ['tags', 'ops'],
});

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['深色', '暗黑', '暗色', '护眼', '夜间', 'dark', 'flexoki'],
  ['浅色', '瓷白', '亮色', '留白', 'porcelain', 'light'],
  ['终端', '命令行', '控制台', 'shell', 'pty', 'terminal', 'xterm'],
  ['回滚', '撤销', '还原', '回退', '快照', 'rollback', 'snapshot'],
  ['报错', '异常', '故障', '崩溃', '错误', 'error', 'exception', 'bug'],
  ['架构', '设计', '蓝图', '方案', 'architecture', 'design'],
  ['记忆', '回忆', '备忘', '笔记', '胶囊', 'memory', 'echo', 'capsule'],
  ['代理', '智能体', '助手', 'agent', 'acp'],
  ['分支', '差异', '代码审查', 'worktree', 'diff', 'git'],
  ['画布', '白板', '连线', '节点', 'canvas', 'wire', 'node'],
  ['动效', '动画', '过渡', '丝滑', 'motion', 'animation'],
  ['审批', '授权', '风控', '拦截', '护栏', 'approval', 'guard'],
  ['性能', '提速', '卡顿', '优化', '帧率', 'performance', 'fps'],
  ['测试', '单测', '回归', '验收', 'test', 'spec'],
];

const SYNONYM_LOOKUP = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const w of group) SYNONYM_LOOKUP.set(w.toLowerCase(), group);
}

const isCjk = (c: number) => c >= 0x4e00 && c <= 0x9fff;
const isWord = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/** Single-pass zero-regex CJK unigram/bigram + lowercase ASCII tokenizer. */
export function tokenizeCJK(text: string): string {
  const seenCjk = new Set<number>();
  const seenWord = new Set<string>();
  const out: string[] = [];
  const len = text.length;
  let prevCode = 0;
  let wordStart = -1;
  for (let i = 0; i <= len; i++) {
    const c = i < len ? text.charCodeAt(i) : 0;
    if (isWord(c)) {
      if (wordStart < 0) wordStart = i;
      prevCode = 0;
      continue;
    }
    if (wordStart >= 0) {
      if (i - wordStart >= 2) {
        const w = text.slice(wordStart, i).toLowerCase();
        if (!seenWord.has(w)) { seenWord.add(w); out.push(w); }
      }
      wordStart = -1;
    }
    if (isCjk(c)) {
      const idx = c - 0x4e00 + 1;
      if (!seenCjk.has(idx)) { seenCjk.add(idx); out.push(text[i]!); }
      if (prevCode > 0) {
        const bi = (prevCode << 15) | idx;
        if (!seenCjk.has(bi)) { seenCjk.add(bi); out.push(text.slice(i - 1, i + 1)); }
      }
      prevCode = idx;
    } else {
      prevCode = 0;
    }
  }
  return out.join(' ');
}

function extractQueryTerms(raw: string): string[] {
  const text = raw.length > 4096 ? raw.slice(0, 4096) : raw;
  const terms = new Set<string>();
  const len = text.length;
  let wordStart = -1;
  let cjkStart = -1;
  for (let i = 0; i <= len && terms.size < 24; i++) {
    const c = i < len ? text.charCodeAt(i) : 0;
    if (isWord(c)) {
      if (wordStart < 0) wordStart = i;
    } else if (wordStart >= 0) {
      if (i - wordStart >= 2) terms.add(text.slice(wordStart, i).toLowerCase());
      wordStart = -1;
    }
    if (isCjk(c)) {
      if (cjkStart < 0) cjkStart = i;
    } else if (cjkStart >= 0) {
      if (i - cjkStart === 1) {
        terms.add(text[cjkStart]!);
      } else {
        for (let k = cjkStart; k + 1 < i && terms.size < 24; k++) terms.add(text.slice(k, k + 2));
      }
      cjkStart = -1;
    }
  }
  return Array.from(terms).slice(0, 24);
}

function expandTermsWithSynonyms(baseTerms: string[], maxTotal = 32): string[] {
  const out = new Set<string>(baseTerms);
  for (const term of baseTerms) {
    if (out.size >= maxTotal) break;
    const group = SYNONYM_LOOKUP.get(term.toLowerCase());
    if (!group) continue;
    for (const syn of group) {
      if (out.size >= maxTotal) break;
      const clean = syn.toLowerCase();
      if (!out.has(clean)) out.add(clean);
    }
  }
  return Array.from(out).slice(0, maxTotal);
}

function toSafeFtsExpr(terms: string[]): string | null {
  const cleaned: string[] = [];
  for (const raw of terms) {
    const t = raw.replace(/["\0\r\n]/g, '').trim();
    if (t) cleaned.push(`"${t}"`);
  }
  return cleaned.length > 0 ? cleaned.join(' OR ') : null;
}

export const isShortContinuation = (q: string) => q.trim().length <= 4 || SHORT_RE.test(q.trim());

function estTokens(s: string): number {
  let cjk = 0;
  for (let i = 0; i < s.length; i++) if (isCjk(s.charCodeAt(i))) cjk++;
  return Math.ceil(cjk * 0.8 + (s.length - cjk) / 4);
}

const ID_COMMENT_RE = /\s*<!--\s*id:([a-zA-Z0-9_-]+)\s*-->$/;
const DIRTY_ECHO_RE = /<!--|-->|\t/;

const normSec = (s?: string): EchoSection => {
  const trimmed = typeof s === 'string' ? s.trim() : '';
  if (ECHO_SECTIONS.includes(trimmed as EchoSection)) return trimmed as EchoSection;
  if (/^(?:踩坑|纠错|踩坑与纠错|教训|lessons?)$/i.test(trimmed)) return '踩坑纠错';
  return '项目与事实';
};

function sanitizeEchoText(raw?: string): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<!--|-->/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function normalizeDedupKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function canonScopeKey(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (/^[a-zA-Z]:[\\/]/.test(s)) {
    return s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  if (s.startsWith('/')) {
    return s.replace(/\/+$/, '') || '/';
  }
  return s;
}

interface ParsedScopeFilter {
  rawCanon: string;
  explicitType: CapsuleScopeType | null;
  innerCanon: string;
}

function parseScopeFilter(raw: string): ParsedScopeFilter | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = /^(space|project|bot):(.*)$/i.exec(trimmed);
  if (m) {
    const explicitType = m[1]!.toLowerCase() as CapsuleScopeType;
    const innerCanon = canonScopeKey(m[2]!);
    const rawCanon = explicitType === 'bot' ? `bot:${innerCanon}` : canonScopeKey(trimmed);
    return { rawCanon, explicitType, innerCanon };
  }
  const c = canonScopeKey(trimmed);
  return { rawCanon: c, explicitType: null, innerCanon: c };
}

function matchesParsedScope(filter: ParsedScopeFilter, scopeKey?: string | null, scopeType?: CapsuleScopeType): boolean {
  if (!scopeKey) return false;
  const keyCanon = canonScopeKey(scopeKey);
  if (!keyCanon) return false;
  if (filter.explicitType) {
    if (scopeType && scopeType !== filter.explicitType) return false;
    return keyCanon === filter.innerCanon || keyCanon === filter.rawCanon;
  }
  return keyCanon === filter.rawCanon;
}

function capsuleScopeType(raw: string): CapsuleScopeType {
  return raw === 'project' || raw === 'bot' ? raw : 'space';
}

function matchesCapsuleScope(filter: ParsedScopeFilter, key: string, type: CapsuleScopeType): boolean {
  const storedScope = parseScopeFilter(key);
  if (storedScope?.explicitType === 'bot') {
    // Older clients could send a Bot key while storing a space capsule.
    return filter.explicitType === 'bot' && storedScope.rawCanon === filter.rawCanon;
  }
  if (type === 'bot' && filter.explicitType !== 'bot') return false;
  return matchesParsedScope(filter, key, type);
}

function normalizeStringArray(raw: unknown, maxItems = 32): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.replace(/[\r\n]+/g, ' ').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeTagsInput(raw: string[] | string | undefined): string[] {
  if (Array.isArray(raw)) return normalizeStringArray(raw, 24);
  if (typeof raw === 'string') {
    return normalizeStringArray(raw.split(/[\s,，;；]+/), 24);
  }
  return [];
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

const hashId = (sec: string, text: string) => {
  let h = 2166136261;
  const src = `${sec}:${text}`;
  for (let i = 0; i < src.length; i++) h = Math.imul(h ^ src.charCodeAt(i), 16777619);
  return `e_${(h >>> 0).toString(36).slice(0, 6)}`;
};

function makeUniqueId(used: Set<string>, base?: string): string {
  if (base && !used.has(base)) { used.add(base); return base; }
  for (let n = 2; base && n < 1000; n++) {
    const cand = `${base}_${n}`;
    if (!used.has(cand)) { used.add(cand); return cand; }
  }
  while (true) {
    const id = `e_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    if (!used.has(id)) { used.add(id); return id; }
  }
}

/** Pure local cosine similarity, clamped to [-1, 1], returning 0 on mismatch/zero-norm/non-finite vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (!Number.isFinite(sim)) return 0;
  return Math.max(-1, Math.min(1, sim));
}

export interface RrfRankEntry {
  id: string;
  rank?: number;
}

export interface RrfFusedResult {
  id: string;
  score: number;
  ftsRank: number | null;
  vecRank: number | null;
}

/** Reciprocal Rank Fusion combining lexical (FTS5) and vector rankings. */
export function reciprocalRankFusion(
  ftsRanks: ReadonlyArray<RrfRankEntry | string>,
  vecRanks: ReadonlyArray<RrfRankEntry | string>,
  k = 60,
): RrfFusedResult[] {
  const safeK = Number.isFinite(k) && k > 0 ? k : 60;
  const map = new Map<string, { ftsRank: number | null; vecRank: number | null; score: number }>();

  const ingest = (list: ReadonlyArray<RrfRankEntry | string>, channel: 'fts' | 'vec') => {
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      const id = typeof entry === 'string' ? entry : entry.id;
      if (!id) continue;
      const rawRank = typeof entry === 'string' ? i + 1 : entry.rank ?? i + 1;
      const rank = Number.isFinite(rawRank) && rawRank >= 1 ? Math.floor(rawRank) : i + 1;
      const prev = map.get(id) ?? { ftsRank: null, vecRank: null, score: 0 };
      if (channel === 'fts') {
        if (prev.ftsRank === null || rank < prev.ftsRank) prev.ftsRank = rank;
      } else {
        if (prev.vecRank === null || rank < prev.vecRank) prev.vecRank = rank;
      }
      map.set(id, prev);
    }
  };

  ingest(ftsRanks, 'fts');
  ingest(vecRanks, 'vec');

  const out: RrfFusedResult[] = [];
  for (const [id, rec] of map) {
    const ftsPart = rec.ftsRank !== null ? 1 / (safeK + rec.ftsRank) : 0;
    const vecPart = rec.vecRank !== null ? 1 / (safeK + rec.vecRank) : 0;
    out.push({
      id,
      score: Number((ftsPart + vecPart).toFixed(6)),
      ftsRank: rec.ftsRank,
      vecRank: rec.vecRank,
    });
  }

  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aBoth = a.ftsRank !== null && a.vecRank !== null ? 1 : 0;
    const bBoth = b.ftsRank !== null && b.vecRank !== null ? 1 : 0;
    if (bBoth !== aBoth) return bBoth - aBoth;
    const aMin = Math.min(a.ftsRank ?? Infinity, a.vecRank ?? Infinity);
    const bMin = Math.min(b.ftsRank ?? Infinity, b.vecRank ?? Infinity);
    return aMin - bMin;
  });

  return out;
}

const LONG_TERM_SIGNAL_RE = /(?:以后|记住|务必|始终|永远|不要|禁止|必须|规矩|铁律|教训|踩坑|偏好|习惯|喜欢|默认|拍板|决定|架构|规范|约定|项目路径|仓库|目录)/;
const STACK_FRAME_RE = /^\s*(?:at\s+[\w$.<>[\]]+\s*\(.*?:\d+:\d+\)|at\s+.*?(?:\.[cm]?[jt]sx?|:\d+:\d+)|File\s+".*?",\s+line\s+\d+|Traceback\s+\(most recent call last\):|Caused by:|npm ERR!|ERR!|error TS\d+:)/i;
const ERROR_HEADER_RE = /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Error|UnhandledPromiseRejection|ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT|SQLITE_[A-Z_]+|Segmentation fault)\b/;
const EPHEMERAL_DEBUG_ASK_RE = /^(?:看看这个报错|帮我看看报错|报错了|跑不通|修一下这个错|日志如下|stack\s*trace|debug|console\.log|怎么报错了)[：:！!。.？?\s]*/i;

/** Filters out low-value one-off stack traces / ephemeral debug chatter before distillation. */
export function isLowValueDebugNoise(userText: string, assistantText: string): boolean {
  const u = userText.trim();
  const a = assistantText.trim();
  if (!u) return true;
  if (isShortContinuation(u) && a.length < 80) return true;
  // Never discard messages carrying explicit long-term rules, preferences, or architectural decisions
  if (LONG_TERM_SIGNAL_RE.test(u)) return false;

  const uLines = u.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let stackLines = 0;
  for (const line of uLines) {
    if (STACK_FRAME_RE.test(line)) stackLines += 1;
  }
  const hasErrorHeader = ERROR_HEADER_RE.test(u);
  if (stackLines >= 2 && (hasErrorHeader || stackLines / Math.max(1, uLines.length) >= 0.4)) {
    return true;
  }
  if (EPHEMERAL_DEBUG_ASK_RE.test(u) && (hasErrorHeader || stackLines >= 1 || u.length < 220)) {
    if (!LONG_TERM_SIGNAL_RE.test(a)) return true;
  }
  return false;
}

function isNoisyEchoCandidateText(text: string): boolean {
  if (text.length > 260 && (STACK_FRAME_RE.test(text) || /node_modules[\\/]/i.test(text))) return true;
  if (/(?:at\s+Object\.<anonymous>|Traceback \(most recent call last\))/i.test(text)) return true;
  return false;
}

/** O(1) bounded candidate selector for incremental ECHO distillation (constant cost even at 100k items). */
export function selectDistillCandidates(
  allItems: readonly EchoItem[],
  userText: string,
  assistantText: string,
  opts: { topK?: number; maxCoreLaws?: number } = {},
): EchoItem[] {
  if (allItems.length === 0) return [];
  const topK = Math.max(1, Math.min(30, Math.floor(opts.topK ?? 15)));
  const maxCoreLaws = Math.max(1, Math.min(40, Math.floor(opts.maxCoreLaws ?? 20)));

  const baseTerms = extractQueryTerms(`${userText.slice(0, 1200)} ${assistantText.slice(0, 1200)}`);
  const queryTerms = expandTermsWithSynonyms(baseTerms, 28);
  const baseSet = new Set(baseTerms.map((t) => t.toLowerCase()));

  const scoreItem = (it: EchoItem): number => {
    if (queryTerms.length === 0) return 0;
    const hay = `${it.text.toLowerCase()} ${tokenizeCJK(it.text)}`;
    let score = 0;
    for (const term of queryTerms) {
      if (!term) continue;
      if (hay.includes(term)) score += baseSet.has(term) ? 2 : 1;
    }
    return score;
  };

  const laws: Array<{ item: EchoItem; score: number; idx: number }> = [];
  const others: Array<{ item: EchoItem; score: number; idx: number }> = [];
  for (let i = 0; i < allItems.length; i++) {
    const item = allItems[i]!;
    const entry = { item, score: scoreItem(item), idx: i };
    if (CORE_LAW_SECTIONS.has(item.section)) laws.push(entry);
    else others.push(entry);
  }

  // Keep core laws protected with a hard constant upper bound so prompt size stays O(1)
  let selectedLaws: EchoItem[];
  if (laws.length <= maxCoreLaws) {
    selectedLaws = laws.map((x) => x.item);
  } else {
    laws.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.idx - a.idx));
    selectedLaws = laws.slice(0, maxCoreLaws).map((x) => x.item);
  }

  // Pick only Top-K most relevant non-law items (fallback to latest 5 when zero lexical overlap)
  const matchedOthers = others
    .filter((x) => x.score > 0)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.idx - a.idx))
    .slice(0, topK)
    .map((x) => x.item);

  const selectedOthers = matchedOthers.length > 0
    ? matchedOthers
    : others.slice(Math.max(0, others.length - Math.min(5, topK))).map((x) => x.item);

  const seen = new Set<string>();
  const combined: EchoItem[] = [];
  for (const it of [...selectedLaws, ...selectedOthers]) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    combined.push(it);
  }
  return combined;
}

/** Deterministic, zero-dependency, high-signal rolling summary builder for offline/no-key compaction. */
function buildDeterministicRollingSummary(
  older: ReadonlyArray<{ role: string; content: string }>,
  prevSummary: string,
  maxChars = 2400,
): string {
  const MAX_LINE_LEN = 150;
  const cleanLine = (raw: string) =>
    raw
      .replace(/```[\s\S]*?```/g, '[代码块]')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

  const prevLines = prevSummary
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('### ') && !l.startsWith('（历史滚动摘要'));

  const newPoints: string[] = [];
  const seenKeys = new Set<string>(prevLines.map((l) => normalizeDedupKey(l)));

  const decisionRe = /(?:决定|拍板|采用|确认|禁止|必须|改为|迁移|完成|落地|接口|路径|架构|规范|结论)/;
  for (const msg of older) {
    const flat = cleanLine(msg.content);
    if (!flat) continue;
    if (msg.role === 'user' && isShortContinuation(flat)) continue;
    const sentences = flat.split(/(?<=[。！？.!?;；])\s*/).filter(Boolean);
    const chosen = sentences.find((s) => decisionRe.test(s)) ?? sentences[0] ?? flat;
    const clipped = chosen.length > MAX_LINE_LEN ? `${chosen.slice(0, MAX_LINE_LEN)}…` : chosen;
    const prefix = msg.role === 'user' ? '用户：' : '进展：';
    const bullet = `- ${prefix}${clipped}`;
    const k = normalizeDedupKey(bullet);
    if (!k || seenKeys.has(k)) continue;
    seenKeys.add(k);
    newPoints.push(bullet);
  }

  // Roll forward: keep most informative previous bullets + new bullets within character budget
  const merged = [...prevLines, ...newPoints];
  const picked: string[] = [];
  let used = 0;
  const header = '### 会话滚动摘要';
  used += header.length + 2;
  // Walk backwards so newer decisions/progress are never truncated by old history
  for (let i = merged.length - 1; i >= 0; i--) {
    const line = merged[i]!;
    if (picked.length > 0 && used + line.length + 1 > maxChars) break;
    picked.push(line);
    used += line.length + 1;
  }
  picked.reverse();
  if (picked.length === 0) return prevSummary.trim();
  return `${header}\n${picked.join('\n')}`;
}

export function resolveGeminiDistillModel(model?: string): string {
  const m = model?.trim() || '';
  if (!m || !/^gemini-/i.test(m) || /^(claude-|gemini-4-|gemini-pro-orchestrator)/i.test(m)) return 'gemini-2.5-flash';
  return m;
}

export function detectAgyBinary(override?: string): string | null {
  if (override?.trim() && existsSync(override.trim())) return override.trim();
  const inPath = Bun.which('agy');
  if (inPath) return inPath;
  const fallback = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '';
  return fallback && existsSync(fallback) ? fallback : null;
}

function parseFlexibleJson(raw: string): unknown {
  const tryParse = (s: string): unknown => { try { return JSON.parse(s); } catch { return null; } };
  const direct = tryParse(raw.trim());
  if (direct !== null) return direct;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  if (fenced) {
    const p = tryParse(fenced.trim());
    if (p !== null) return p;
  }
  const braced = raw.match(/\{[\s\S]*\}/)?.[0];
  return braced ? tryParse(braced) : null;
}

export function parseDistillJson(raw: string): { tags: string[]; ops: EchoOp[] } | null {
  const obj = parseFlexibleJson(raw) as Record<string, unknown> | null;
  if (!obj || typeof obj !== 'object') return null;
  const inner =
    (typeof obj.structured_output === 'object' && obj.structured_output) ||
    (typeof obj.response === 'string' ? parseFlexibleJson(obj.response) : null) ||
    (typeof obj.result === 'string' ? parseFlexibleJson(obj.result) : obj.result) ||
    (typeof obj.text === 'string' ? parseFlexibleJson(obj.text) : null) ||
    obj;
  if (!inner || typeof inner !== 'object') return null;
  const r = inner as Record<string, unknown>;
  return {
    tags: Array.isArray(r.tags) ? r.tags.map(String).filter(Boolean).slice(0, 8) : [],
    ops: Array.isArray(r.ops) ? (r.ops as EchoOp[]) : [],
  };
}

type SearchRow = { id: string; session_id: string; role: string; content: string; tags: string; created_at: number; relevance: number };
type MsgRowMeta = { rowid: number; content: string };
type FullMsgRow = { rowid: number; id: string; session_id: string; role: string; content: string; tags: string; created_at: number };
type SummaryRow = { session_id: string; summary: string; compacted_until_msg_id: string | null; compacted_count: number; updated_at: number };
type CapsuleRow = { rowid?: number; id: string; scope_type: string; scope_key: string; title: string; content: string; pinned: number; updated_at: number; relevance?: number };
type EpisodeRow = { rowid?: number; id: string; session_id: string | null; title: string; summary: string; decisions_json: string; rejected_json: string; node_ids_json: string; project_path: string | null; tags: string; created_at: number; relevance?: number };
type ArtifactRow = { rowid?: number; id: string; source_type: string; source_id: string; scope_key: string; title: string; content: string; tags: string; updated_at: number; relevance?: number };
type EmbeddingRow = { source_type: string; source_id: string; model: string; dim: number; vector_json: string; updated_at: number };

export interface MemoryDistillerStatus {
  lastRunAt: string | null;
  lastStatus: 'idle' | 'ok' | 'error';
  lastError: string | null;
}

const isLocalUrl = (u?: string): boolean =>
  Boolean(u && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(u.trim()));

export function createMemoryManager(store: Store, opts: MemoryManagerOptions = {}) {
  const { db, paths } = store;
  let distillerStatus: MemoryDistillerStatus = { lastRunAt: null, lastStatus: 'idle', lastError: null };
  let closed = false;
  const embedAbort = new AbortController();
  const pendingEmbeds = new Set<Promise<void>>();

  // Idempotent 5-layer memory extension schema (zero changes to core/store.ts)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_summaries (
      session_id TEXT PRIMARY KEY,
      summary TEXT NOT NULL,
      compacted_until_msg_id TEXT,
      compacted_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_capsules (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_capsules_scope ON memory_capsules(scope_type, scope_key, pinned DESC, updated_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_capsules_fts USING fts5(
      capsule_id UNINDEXED,
      scope_key UNINDEXED,
      title,
      content,
      cjk_tokens
    );

    CREATE TABLE IF NOT EXISTS memory_episodes (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      decisions_json TEXT NOT NULL,
      rejected_json TEXT NOT NULL,
      node_ids_json TEXT NOT NULL,
      project_path TEXT,
      tags TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_episodes_session ON memory_episodes(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_episodes_project ON memory_episodes(project_path, created_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_episodes_fts USING fts5(
      episode_id UNINDEXED,
      title,
      summary,
      decisions_text,
      rejected_text,
      cjk_tokens,
      tags
    );

    CREATE TABLE IF NOT EXISTS memory_artifacts (
      id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      scope_key TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_artifacts_source ON memory_artifacts(source_type, source_id);
    CREATE INDEX IF NOT EXISTS idx_memory_artifacts_scope ON memory_artifacts(scope_key, updated_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_artifacts_fts USING fts5(
      artifact_id UNINDEXED,
      scope_key UNINDEXED,
      title,
      content,
      cjk_tokens,
      tags
    );

    CREATE TABLE IF NOT EXISTS memory_embeddings (
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (source_type, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_embeddings_type ON memory_embeddings(source_type, updated_at DESC);
  `);

  function repairMessagesFts(): number {
    const misaligned = db.query(`
      SELECT 1 FROM messages_fts f LEFT JOIN messages m ON m.rowid = f.rowid
      WHERE m.id IS NULL OR m.id != f.msg_id
      UNION ALL
      SELECT 1 FROM messages m LEFT JOIN messages_fts f ON f.rowid = m.rowid
      WHERE f.msg_id IS NULL OR f.msg_id != m.id
      LIMIT 1
    `).get();
    if (!misaligned) return 0;
    let rebuilt = 0;
    db.transaction(() => {
      db.exec('DELETE FROM messages_fts');
      const allMsgs = db.query('SELECT rowid, id, content, tags FROM messages').all() as Array<{ rowid: number; id: string; content: string; tags: string }>;
      const ins = db.prepare('INSERT INTO messages_fts(rowid, msg_id, content, cjk_tokens, tags) VALUES (?, ?, ?, ?, ?)');
      try {
        for (const m of allMsgs) {
          ins.run(m.rowid, m.id, m.content, tokenizeCJK(m.content), m.tags ? `${m.tags} ${tokenizeCJK(m.tags)}`.trim() : '');
          rebuilt += 1;
        }
      } finally {
        try { ins.finalize(); } catch { /* ignore */ }
      }
    })();
    return Math.max(1, rebuilt);
  }

  function repairExtensionFts(): number {
    let repaired = 0;
    const capBad = db.query(`
      SELECT 1 FROM memory_capsules_fts f LEFT JOIN memory_capsules c ON c.rowid = f.rowid
      WHERE c.id IS NULL OR c.id != f.capsule_id
      UNION ALL
      SELECT 1 FROM memory_capsules c LEFT JOIN memory_capsules_fts f ON f.rowid = c.rowid
      WHERE f.capsule_id IS NULL OR f.capsule_id != c.id
      LIMIT 1
    `).get();
    if (capBad) {
      db.transaction(() => {
        db.exec('DELETE FROM memory_capsules_fts');
        const rows = db.query('SELECT rowid, id, scope_key, title, content FROM memory_capsules').all() as Array<{ rowid: number; id: string; scope_key: string; title: string; content: string }>;
        const ins = db.prepare('INSERT INTO memory_capsules_fts(rowid, capsule_id, scope_key, title, content, cjk_tokens) VALUES (?, ?, ?, ?, ?, ?)');
        try {
          for (const r of rows) {
            ins.run(r.rowid, r.id, r.scope_key, r.title, r.content, tokenizeCJK(`${r.title} ${r.content}`));
          }
        } finally {
          try { ins.finalize(); } catch { /* ignore */ }
        }
      })();
      repaired += 1;
    }

    const epBad = db.query(`
      SELECT 1 FROM memory_episodes_fts f LEFT JOIN memory_episodes e ON e.rowid = f.rowid
      WHERE e.id IS NULL OR e.id != f.episode_id
      UNION ALL
      SELECT 1 FROM memory_episodes e LEFT JOIN memory_episodes_fts f ON f.rowid = e.rowid
      WHERE f.episode_id IS NULL OR f.episode_id != e.id
      LIMIT 1
    `).get();
    if (epBad) {
      db.transaction(() => {
        db.exec('DELETE FROM memory_episodes_fts');
        const rows = db.query('SELECT rowid, id, title, summary, decisions_json, rejected_json, tags FROM memory_episodes').all() as Array<{ rowid: number; id: string; title: string; summary: string; decisions_json: string; rejected_json: string; tags: string }>;
        const ins = db.prepare('INSERT INTO memory_episodes_fts(rowid, episode_id, title, summary, decisions_text, rejected_text, cjk_tokens, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        try {
          for (const r of rows) {
            const dec = safeParseStringArray(r.decisions_json).join(' ');
            const rej = safeParseStringArray(r.rejected_json).join(' ');
            ins.run(r.rowid, r.id, r.title, r.summary, dec, rej, tokenizeCJK(`${r.title} ${r.summary} ${dec} ${rej}`), r.tags ? `${r.tags} ${tokenizeCJK(r.tags)}`.trim() : '');
          }
        } finally {
          try { ins.finalize(); } catch { /* ignore */ }
        }
      })();
      repaired += 1;
    }

    const artBad = db.query(`
      SELECT 1 FROM memory_artifacts_fts f LEFT JOIN memory_artifacts a ON a.rowid = f.rowid
      WHERE a.id IS NULL OR a.id != f.artifact_id
      UNION ALL
      SELECT 1 FROM memory_artifacts a LEFT JOIN memory_artifacts_fts f ON f.rowid = a.rowid
      WHERE f.artifact_id IS NULL OR f.artifact_id != a.id
      LIMIT 1
    `).get();
    if (artBad) {
      db.transaction(() => {
        db.exec('DELETE FROM memory_artifacts_fts');
        const rows = db.query('SELECT rowid, id, scope_key, title, content, tags FROM memory_artifacts').all() as Array<{ rowid: number; id: string; scope_key: string; title: string; content: string; tags: string }>;
        const ins = db.prepare('INSERT INTO memory_artifacts_fts(rowid, artifact_id, scope_key, title, content, cjk_tokens, tags) VALUES (?, ?, ?, ?, ?, ?, ?)');
        try {
          for (const r of rows) {
            ins.run(r.rowid, r.id, r.scope_key, r.title, r.content, tokenizeCJK(`${r.title} ${r.content}`), r.tags ? `${r.tags} ${tokenizeCJK(r.tags)}`.trim() : '');
          }
        } finally {
          try { ins.finalize(); } catch { /* ignore */ }
        }
      })();
      repaired += 1;
    }

    return repaired;
  }

  repairMessagesFts();
  repairExtensionFts();

  // Existing message & FTS statements
  const stmtInsertMsg = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)');
  const stmtInsertFtsRowid = db.prepare('INSERT INTO messages_fts(rowid, msg_id, content, cjk_tokens, tags) VALUES (?, ?, ?, ?, ?)');
  const stmtGetMsg = db.prepare<MsgRowMeta, [string]>('SELECT rowid, content FROM messages WHERE id = ?');
  const stmtGetMsgFull = db.prepare<FullMsgRow, [string]>('SELECT rowid, id, session_id, role, content, tags, created_at FROM messages WHERE id = ?');
  const stmtUpdateMsgTags = db.prepare('UPDATE messages SET tags = ? WHERE id = ?');
  const stmtDeleteFtsRowid = db.prepare('DELETE FROM messages_fts WHERE rowid = ?');
  const stmtDeleteFtsMsgId = db.prepare('DELETE FROM messages_fts WHERE msg_id = ?');
  const stmtDeleteMsg = db.prepare('DELETE FROM messages WHERE id = ?');
  const stmtSearchFts = db.prepare<SearchRow, [string, number]>(`
    SELECT m.id, m.session_id, m.role, m.content, m.tags, m.created_at, (-f.r) AS relevance
    FROM (
      SELECT rowid, bm25(messages_fts, 0.0, 1.0, 1.2, 2.5) AS r
      FROM messages_fts
      WHERE messages_fts MATCH ?
      ORDER BY r ASC
      LIMIT ?
    ) f
    JOIN messages m ON m.rowid = f.rowid
    ORDER BY relevance DESC, m.created_at DESC
  `);
  const stmtRecallBotFts = db.prepare<SearchRow, [string, string, number, number]>(`
    SELECT m.id, m.session_id, m.role, m.content, m.tags, m.created_at,
      (-bm25(messages_fts, 0.0, 1.0, 1.2, 2.5)) AS relevance
    FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
    WHERE messages_fts MATCH ?1 AND (
      (CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.agentId') END) = ?2
      OR (?3 = 1 AND (CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.agentId') END) IS NULL)
    )
    ORDER BY relevance DESC, m.created_at DESC LIMIT ?4
  `);

  // L1 session_summaries statements
  const stmtGetSummary = db.prepare<SummaryRow, [string]>('SELECT session_id, summary, compacted_until_msg_id, compacted_count, updated_at FROM session_summaries WHERE session_id = ?');
  const stmtUpsertSummary = db.prepare(`
    INSERT INTO session_summaries(session_id, summary, compacted_until_msg_id, compacted_count, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      summary = excluded.summary,
      compacted_until_msg_id = excluded.compacted_until_msg_id,
      compacted_count = excluded.compacted_count,
      updated_at = excluded.updated_at
  `);
  const stmtListSessionMsgsAsc = db.prepare<FullMsgRow, [string]>(
    'SELECT rowid, id, session_id, role, content, tags, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
  );
  const stmtListSessionMsgsAfterRowid = db.prepare<FullMsgRow, [string, number, number]>(
    'SELECT * FROM (SELECT rowid, id, session_id, role, content, tags, created_at FROM messages WHERE session_id = ? AND rowid > ? ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at ASC, rowid ASC'
  );
  const stmtListSessionMsgsRecent = db.prepare<FullMsgRow, [string, number]>(
    'SELECT * FROM (SELECT rowid, id, session_id, role, content, tags, created_at FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at ASC, rowid ASC'
  );
  const stmtListSessionBotMsgsRecent = db.prepare<FullMsgRow, [string, string, number]>(`
    SELECT * FROM (
      SELECT rowid, id, session_id, role, content, tags, created_at
      FROM messages WHERE session_id = ? AND (CASE WHEN json_valid(meta) THEN json_extract(meta, '$.agentId') END) = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    ) ORDER BY created_at ASC, rowid ASC
  `);
  const stmtListSessionMsgsBeforeRowid = db.prepare<FullMsgRow, [string, number, number]>(
    'SELECT * FROM (SELECT rowid, id, session_id, role, content, tags, created_at FROM messages WHERE session_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?) ORDER BY rowid ASC'
  );
  const stmtListSessionMsgsAfterRowidAsc = db.prepare<FullMsgRow, [string, number, number]>(
    'SELECT rowid, id, session_id, role, content, tags, created_at FROM messages WHERE session_id = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?'
  );

  // L2 memory_capsules statements
  const stmtListAllCapsules = db.prepare<CapsuleRow, []>(
    'SELECT rowid, id, scope_type, scope_key, title, content, pinned, updated_at FROM memory_capsules ORDER BY pinned DESC, updated_at DESC, rowid DESC'
  );
  const stmtGetCapsule = db.prepare<CapsuleRow, [string]>(
    'SELECT rowid, id, scope_type, scope_key, title, content, pinned, updated_at FROM memory_capsules WHERE id = ?'
  );
  const stmtInsertCapsule = db.prepare(
    'INSERT INTO memory_capsules(id, scope_type, scope_key, title, content, pinned, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtUpdateCapsule = db.prepare(
    'UPDATE memory_capsules SET scope_type = ?, scope_key = ?, title = ?, content = ?, pinned = ?, updated_at = ? WHERE id = ?'
  );
  const stmtDeleteCapsule = db.prepare('DELETE FROM memory_capsules WHERE id = ?');
  const stmtInsertCapsuleFts = db.prepare(
    'INSERT INTO memory_capsules_fts(rowid, capsule_id, scope_key, title, content, cjk_tokens) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const stmtDeleteCapsuleFtsRowid = db.prepare('DELETE FROM memory_capsules_fts WHERE rowid = ?');
  const stmtDeleteCapsuleFtsId = db.prepare('DELETE FROM memory_capsules_fts WHERE capsule_id = ?');
  const stmtSearchCapsulesFts = db.prepare<CapsuleRow, [string, string | null, number]>(`
    SELECT c.id, c.scope_type, c.scope_key, c.title, c.content, c.pinned, c.updated_at,
      (-bm25(memory_capsules_fts, 0.0, 0.0, 2.0, 1.0, 1.2)) AS relevance
    FROM memory_capsules_fts JOIN memory_capsules c ON c.rowid = memory_capsules_fts.rowid
    WHERE memory_capsules_fts MATCH ?1 AND (
      ?2 IS NULL OR
      (LOWER(SUBSTR(c.scope_key, 1, 4)) = 'bot:' AND TRIM(SUBSTR(c.scope_key, 5)) = ?2) OR
      (c.scope_type = 'bot' AND c.scope_key = ?2)
    )
    ORDER BY relevance DESC, c.pinned DESC, c.updated_at DESC LIMIT ?3
  `);

  // L3 memory_episodes statements
  const stmtListAllEpisodes = db.prepare<EpisodeRow, [number]>(
    'SELECT rowid, id, session_id, title, summary, decisions_json, rejected_json, node_ids_json, project_path, tags, created_at FROM memory_episodes ORDER BY created_at DESC, rowid DESC LIMIT ?'
  );
  const stmtGetEpisode = db.prepare<EpisodeRow, [string]>(
    'SELECT rowid, id, session_id, title, summary, decisions_json, rejected_json, node_ids_json, project_path, tags, created_at FROM memory_episodes WHERE id = ?'
  );
  const stmtInsertEpisode = db.prepare(
    'INSERT INTO memory_episodes(id, session_id, title, summary, decisions_json, rejected_json, node_ids_json, project_path, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtUpdateEpisode = db.prepare(
    'UPDATE memory_episodes SET session_id = ?, title = ?, summary = ?, decisions_json = ?, rejected_json = ?, node_ids_json = ?, project_path = ?, tags = ?, created_at = ? WHERE id = ?'
  );
  const stmtDeleteEpisode = db.prepare('DELETE FROM memory_episodes WHERE id = ?');
  const stmtInsertEpisodeFts = db.prepare(
    'INSERT INTO memory_episodes_fts(rowid, episode_id, title, summary, decisions_text, rejected_text, cjk_tokens, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtDeleteEpisodeFtsRowid = db.prepare('DELETE FROM memory_episodes_fts WHERE rowid = ?');
  const stmtDeleteEpisodeFtsId = db.prepare('DELETE FROM memory_episodes_fts WHERE episode_id = ?');
  const stmtSearchEpisodesFts = db.prepare<EpisodeRow, [string, number]>(`
    SELECT e.id, e.session_id, e.title, e.summary, e.decisions_json, e.rejected_json, e.node_ids_json, e.project_path, e.tags, e.created_at, (-f.r) AS relevance
    FROM (
      SELECT rowid, bm25(memory_episodes_fts, 0.0, 2.0, 1.2, 1.5, 1.0, 1.2, 2.0) AS r
      FROM memory_episodes_fts
      WHERE memory_episodes_fts MATCH ?
      ORDER BY r ASC
      LIMIT ?
    ) f
    JOIN memory_episodes e ON e.rowid = f.rowid
    ORDER BY relevance DESC, e.created_at DESC
  `);

  // L4 memory_artifacts statements
  const stmtGetArtifactById = db.prepare<ArtifactRow, [string]>(
    'SELECT rowid, id, source_type, source_id, scope_key, title, content, tags, updated_at FROM memory_artifacts WHERE id = ?'
  );
  const stmtGetArtifactBySource = db.prepare<ArtifactRow, [string, string]>(
    'SELECT rowid, id, source_type, source_id, scope_key, title, content, tags, updated_at FROM memory_artifacts WHERE source_type = ? AND source_id = ?'
  );
  const stmtInsertArtifact = db.prepare(
    'INSERT INTO memory_artifacts(id, source_type, source_id, scope_key, title, content, tags, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtUpdateArtifact = db.prepare(
    'UPDATE memory_artifacts SET scope_key = ?, title = ?, content = ?, tags = ?, updated_at = ? WHERE id = ?'
  );
  const stmtInsertArtifactFts = db.prepare(
    'INSERT INTO memory_artifacts_fts(rowid, artifact_id, scope_key, title, content, cjk_tokens, tags) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtDeleteArtifactFtsRowid = db.prepare('DELETE FROM memory_artifacts_fts WHERE rowid = ?');
  const stmtDeleteArtifactFtsId = db.prepare('DELETE FROM memory_artifacts_fts WHERE artifact_id = ?');
  const stmtSearchArtifactsFts = db.prepare<ArtifactRow, [string, number]>(`
    SELECT a.id, a.source_type, a.source_id, a.scope_key, a.title, a.content, a.tags, a.updated_at, (-f.r) AS relevance
    FROM (
      SELECT rowid, bm25(memory_artifacts_fts, 0.0, 0.0, 2.0, 1.0, 1.2, 2.0) AS r
      FROM memory_artifacts_fts
      WHERE memory_artifacts_fts MATCH ?
      ORDER BY r ASC
      LIMIT ?
    ) f
    JOIN memory_artifacts a ON a.rowid = f.rowid
    ORDER BY relevance DESC, a.updated_at DESC
  `);

  // L4 memory_embeddings statements
  const stmtUpsertEmbedding = db.prepare(`
    INSERT INTO memory_embeddings(source_type, source_id, model, dim, vector_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_type, source_id) DO UPDATE SET
      model = excluded.model,
      dim = excluded.dim,
      vector_json = excluded.vector_json,
      updated_at = excluded.updated_at
  `);
  const stmtDeleteEmbedding = db.prepare('DELETE FROM memory_embeddings WHERE source_type = ? AND source_id = ?');
  const stmtListEmbeddingsByType = db.prepare<EmbeddingRow, [string]>(
    'SELECT source_type, source_id, model, dim, vector_json, updated_at FROM memory_embeddings WHERE source_type = ? ORDER BY updated_at DESC LIMIT 2000'
  );
  const stmtCountCapsules = db.prepare<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM memory_capsules');
  const stmtCountEpisodes = db.prepare<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM memory_episodes');
  const stmtCountArtifacts = db.prepare<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM memory_artifacts');
  const stmtCountEmbeddings = db.prepare<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM memory_embeddings');

  const allPreparedStatements = [
    stmtInsertMsg, stmtInsertFtsRowid, stmtGetMsg, stmtGetMsgFull, stmtUpdateMsgTags,
    stmtDeleteFtsRowid, stmtDeleteFtsMsgId, stmtDeleteMsg, stmtSearchFts, stmtRecallBotFts,
    stmtGetSummary, stmtUpsertSummary, stmtListSessionMsgsAsc, stmtListSessionMsgsAfterRowid,
    stmtListSessionMsgsRecent, stmtListSessionBotMsgsRecent, stmtListSessionMsgsBeforeRowid, stmtListSessionMsgsAfterRowidAsc,
    stmtListAllCapsules, stmtGetCapsule, stmtInsertCapsule, stmtUpdateCapsule, stmtDeleteCapsule,
    stmtInsertCapsuleFts, stmtDeleteCapsuleFtsRowid, stmtDeleteCapsuleFtsId, stmtSearchCapsulesFts,
    stmtListAllEpisodes, stmtGetEpisode, stmtInsertEpisode, stmtUpdateEpisode, stmtDeleteEpisode,
    stmtInsertEpisodeFts, stmtDeleteEpisodeFtsRowid, stmtDeleteEpisodeFtsId, stmtSearchEpisodesFts,
    stmtGetArtifactById, stmtGetArtifactBySource, stmtInsertArtifact, stmtUpdateArtifact,
    stmtInsertArtifactFts, stmtDeleteArtifactFtsRowid, stmtDeleteArtifactFtsId, stmtSearchArtifactsFts,
    stmtUpsertEmbedding, stmtDeleteEmbedding, stmtListEmbeddingsByType,
    stmtCountCapsules, stmtCountEpisodes, stmtCountArtifacts, stmtCountEmbeddings,
  ];

  // Transactions
  const txAddMessage = db.transaction((id: string, sessionId: string, role: string, content: string, metaJson: string | null, now: number) => {
    const res = stmtInsertMsg.run(id, sessionId, role, content, '', metaJson, now);
    stmtInsertFtsRowid.run(Number(res.lastInsertRowid), id, content, tokenizeCJK(content), '');
  });

  const txUpdateTags = db.transaction((rowid: number, msgId: string, content: string, clean: string) => {
    stmtUpdateMsgTags.run(clean, msgId);
    if (stmtDeleteFtsRowid.run(rowid).changes === 0) stmtDeleteFtsMsgId.run(msgId);
    stmtInsertFtsRowid.run(rowid, msgId, content, tokenizeCJK(content), `${clean} ${tokenizeCJK(clean)}`.trim());
  });

  const txDeleteHistory = db.transaction((msgId: string): number => {
    const row = stmtGetMsg.get(msgId);
    if (!row) return 0;
    if (stmtDeleteFtsRowid.run(row.rowid).changes === 0) stmtDeleteFtsMsgId.run(msgId);
    stmtDeleteEmbedding.run('message', msgId);
    return stmtDeleteMsg.run(msgId).changes;
  });

  const txUpsertCapsule = db.transaction((input: { id: string; scopeType: CapsuleScopeType; scopeKey: string; title: string; content: string; pinned: number; now: number }) => {
    const existing = stmtGetCapsule.get(input.id);
    const tokens = tokenizeCJK(`${input.title} ${input.content}`);
    if (existing && typeof existing.rowid === 'number') {
      stmtUpdateCapsule.run(input.scopeType, input.scopeKey, input.title, input.content, input.pinned, input.now, input.id);
      if (stmtDeleteCapsuleFtsRowid.run(existing.rowid).changes === 0) stmtDeleteCapsuleFtsId.run(input.id);
      stmtInsertCapsuleFts.run(existing.rowid, input.id, input.scopeKey, input.title, input.content, tokens);
    } else {
      const res = stmtInsertCapsule.run(input.id, input.scopeType, input.scopeKey, input.title, input.content, input.pinned, input.now);
      stmtInsertCapsuleFts.run(Number(res.lastInsertRowid), input.id, input.scopeKey, input.title, input.content, tokens);
    }
  });

  const txDeleteCapsule = db.transaction((id: string): boolean => {
    const row = stmtGetCapsule.get(id);
    if (!row) return false;
    if (typeof row.rowid === 'number') {
      if (stmtDeleteCapsuleFtsRowid.run(row.rowid).changes === 0) stmtDeleteCapsuleFtsId.run(id);
    } else {
      stmtDeleteCapsuleFtsId.run(id);
    }
    stmtDeleteEmbedding.run('capsule', id);
    return stmtDeleteCapsule.run(id).changes > 0;
  });

  const txUpsertEpisode = db.transaction((ep: {
    id: string; sessionId: string | null; title: string; summary: string;
    decisions: string[]; rejected: string[]; nodeIds: string[];
    projectPath: string | null; tagsStr: string; now: number;
  }) => {
    const existing = stmtGetEpisode.get(ep.id);
    const decJson = JSON.stringify(ep.decisions);
    const rejJson = JSON.stringify(ep.rejected);
    const nodeJson = JSON.stringify(ep.nodeIds);
    const decText = ep.decisions.join(' ');
    const rejText = ep.rejected.join(' ');
    const tokens = tokenizeCJK(`${ep.title} ${ep.summary} ${decText} ${rejText}`);
    const tagsTokens = ep.tagsStr ? `${ep.tagsStr} ${tokenizeCJK(ep.tagsStr)}`.trim() : '';
    if (existing && typeof existing.rowid === 'number') {
      stmtUpdateEpisode.run(ep.sessionId, ep.title, ep.summary, decJson, rejJson, nodeJson, ep.projectPath, ep.tagsStr, ep.now, ep.id);
      if (stmtDeleteEpisodeFtsRowid.run(existing.rowid).changes === 0) stmtDeleteEpisodeFtsId.run(ep.id);
      stmtInsertEpisodeFts.run(existing.rowid, ep.id, ep.title, ep.summary, decText, rejText, tokens, tagsTokens);
    } else {
      const res = stmtInsertEpisode.run(ep.id, ep.sessionId, ep.title, ep.summary, decJson, rejJson, nodeJson, ep.projectPath, ep.tagsStr, ep.now);
      stmtInsertEpisodeFts.run(Number(res.lastInsertRowid), ep.id, ep.title, ep.summary, decText, rejText, tokens, tagsTokens);
    }
  });

  const txDeleteEpisode = db.transaction((id: string): boolean => {
    const row = stmtGetEpisode.get(id);
    if (!row) return false;
    if (typeof row.rowid === 'number') {
      if (stmtDeleteEpisodeFtsRowid.run(row.rowid).changes === 0) stmtDeleteEpisodeFtsId.run(id);
    } else {
      stmtDeleteEpisodeFtsId.run(id);
    }
    stmtDeleteEmbedding.run('episode', id);
    return stmtDeleteEpisode.run(id).changes > 0;
  });

  const txUpsertArtifact = db.transaction((art: {
    sourceType: string; sourceId: string; scopeKey: string; title: string; content: string; tagsStr: string; now: number;
  }): { id: string } => {
    const existing = stmtGetArtifactBySource.get(art.sourceType, art.sourceId);
    const tokens = tokenizeCJK(`${art.title} ${art.content}`);
    const tagsTokens = art.tagsStr ? `${art.tagsStr} ${tokenizeCJK(art.tagsStr)}`.trim() : '';
    if (existing && typeof existing.rowid === 'number') {
      stmtUpdateArtifact.run(art.scopeKey, art.title, art.content, art.tagsStr, art.now, existing.id);
      if (stmtDeleteArtifactFtsRowid.run(existing.rowid).changes === 0) stmtDeleteArtifactFtsId.run(existing.id);
      stmtInsertArtifactFts.run(existing.rowid, existing.id, art.scopeKey, art.title, art.content, tokens, tagsTokens);
      return { id: existing.id };
    }
    const id = `art_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const res = stmtInsertArtifact.run(id, art.sourceType, art.sourceId, art.scopeKey, art.title, art.content, art.tagsStr, art.now);
    stmtInsertArtifactFts.run(Number(res.lastInsertRowid), id, art.scopeKey, art.title, art.content, tokens, tagsTokens);
    return { id };
  });

  // Row mappers
  const mapCapsule = (r: CapsuleRow): MemoryCapsule => ({
    id: r.id,
    scopeType: capsuleScopeType(r.scope_type),
    scopeKey: r.scope_key,
    title: r.title,
    content: r.content,
    pinned: Boolean(r.pinned),
    updatedAt: new Date(r.updated_at).toISOString(),
  });

  const mapEpisode = (r: EpisodeRow): MemoryEpisode => ({
    id: r.id,
    sessionId: r.session_id ?? null,
    title: r.title,
    summary: r.summary,
    decisions: safeParseStringArray(r.decisions_json),
    rejected: safeParseStringArray(r.rejected_json),
    nodeIds: safeParseStringArray(r.node_ids_json),
    projectPath: r.project_path ?? null,
    tags: r.tags ? r.tags.split(/\s+/).filter(Boolean) : [],
    createdAt: new Date(r.created_at).toISOString(),
  });

  const mapArtifact = (r: ArtifactRow): MemoryArtifact => ({
    id: r.id,
    sourceType: r.source_type,
    sourceId: r.source_id,
    scopeKey: r.scope_key,
    title: r.title,
    content: r.content,
    tags: r.tags ? r.tags.split(/\s+/).filter(Boolean) : [],
    updatedAt: new Date(r.updated_at).toISOString(),
  });

  // Optional async Embedding engine (zero-throw silent fallback to FTS5)
  function resolveEmbeddingProvider(): { kind: 'custom' | 'gemini' | 'openai'; model: string; cfg: ExtendedMemoryConfig } | null {
    if (closed || opts.embeddingEnabled === false) return null;
    let cfg: ExtendedMemoryConfig;
    try {
      cfg = store.readConfig() as ExtendedMemoryConfig;
    } catch {
      return null;
    }
    if (cfg.memoryEmbeddingEnabled === false) return null;
    if (opts.embedFn) {
      return { kind: 'custom', model: opts.embeddingModel?.trim() || cfg.memoryEmbeddingModel?.trim() || 'custom-embed', cfg };
    }
    const hasGemini = Boolean(cfg.geminiApiKey?.trim());
    const hasOpenai = Boolean(cfg.openaiApiKey?.trim() || isLocalUrl(cfg.openaiBaseUrl));
    if (cfg.brain === 'openai' && hasOpenai) {
      return { kind: 'openai', model: opts.embeddingModel?.trim() || cfg.memoryEmbeddingModel?.trim() || 'text-embedding-3-small', cfg };
    }
    if (hasGemini) {
      return { kind: 'gemini', model: opts.embeddingModel?.trim() || cfg.memoryEmbeddingModel?.trim() || 'text-embedding-004', cfg };
    }
    if (hasOpenai) {
      return { kind: 'openai', model: opts.embeddingModel?.trim() || cfg.memoryEmbeddingModel?.trim() || 'text-embedding-3-small', cfg };
    }
    return null;
  }

  function sanitizeVector(raw: unknown): number[] | null {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8192) return null;
    const out: number[] = new Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const n = Number(raw[i]);
      if (!Number.isFinite(n)) return null;
      out[i] = n;
    }
    return out;
  }

  async function computeEmbedding(text: string): Promise<{ model: string; vector: number[] } | null> {
    if (closed) return null;
    const clean = text.trim().slice(0, 4000);
    if (!clean) return null;
    const provider = resolveEmbeddingProvider();
    if (!provider) return null;

    const reqAc = new AbortController();
    const onOuterAbort = () => reqAc.abort();
    embedAbort.signal.addEventListener('abort', onOuterAbort, { once: true });
    const timeout = setTimeout(() => reqAc.abort(), 8_000);
    (timeout as unknown as { unref?: () => void }).unref?.();

    try {
      if (provider.kind === 'custom' && opts.embedFn) {
        const vec = sanitizeVector(await opts.embedFn(clean, { model: provider.model, signal: reqAc.signal }));
        return vec ? { model: provider.model, vector: vec } : null;
      }
      if (provider.kind === 'gemini' && provider.cfg.geminiApiKey) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(provider.model)}:embedContent`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': provider.cfg.geminiApiKey },
          signal: reqAc.signal,
          body: JSON.stringify({ model: `models/${provider.model}`, content: { parts: [{ text: clean }] } }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { embedding?: { values?: unknown } };
        const vec = sanitizeVector(data?.embedding?.values);
        return vec ? { model: provider.model, vector: vec } : null;
      }
      if (provider.kind === 'openai') {
        const base = (provider.cfg.openaiBaseUrl?.trim() || 'https://api.openai.com/v1')
          .replace(/\/+$/, '')
          .replace(/\/chat\/completions$/i, '')
          .replace(/\/embeddings$/i, '');
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (provider.cfg.openaiApiKey) headers.Authorization = `Bearer ${provider.cfg.openaiApiKey}`;
        const res = await fetch(`${base}/embeddings`, {
          method: 'POST',
          headers,
          signal: reqAc.signal,
          body: JSON.stringify({ model: provider.model, input: clean }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { data?: Array<{ embedding?: unknown }> };
        const vec = sanitizeVector(data?.data?.[0]?.embedding);
        return vec ? { model: provider.model, vector: vec } : null;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
      embedAbort.signal.removeEventListener('abort', onOuterAbort);
    }
  }

  function scheduleEmbedding(sourceType: 'message' | 'capsule' | 'episode' | 'artifact', sourceId: string, text: string): void {
    if (closed || !text.trim()) return;
    if (!resolveEmbeddingProvider()) return;
    const job = (async () => {
      try {
        const res = await computeEmbedding(text);
        if (!res || closed) return;
        stmtUpsertEmbedding.run(sourceType, sourceId, res.model, res.vector.length, JSON.stringify(res.vector), Date.now());
      } catch {
        // Silent fallback: embedding failure or post-close race must never throw
      }
    })();
    pendingEmbeds.add(job);
    void job.finally(() => { pendingEmbeds.delete(job); });
  }

  function searchRows(terms: string[], limit: number, agentId?: string, includeShared = false): SearchRow[] {
    if (terms.length === 0 || !Number.isFinite(limit) || limit <= 0) return [];
    const safeLimit = Math.min(200, Math.floor(limit));
    const expr = toSafeFtsExpr(terms);
    if (!expr) return [];
    try {
      return agentId ? stmtRecallBotFts.all(expr, agentId, Number(includeShared), safeLimit) : stmtSearchFts.all(expr, safeLimit);
    } catch {
      return [];
    }
  }

  function toRecallResult(r: SearchRow, score = Math.max(0, Number(r.relevance) || 0)): RecallResult {
    return {
      id: r.id,
      sessionId: r.session_id,
      role: r.role,
      content: r.content,
      snippet: r.content.length > 160 ? `${r.content.slice(0, 160)}…` : r.content,
      tags: r.tags,
      createdAt: new Date(r.created_at).toISOString(),
      score,
    };
  }

  function searchHistory(query: string, limit = 20): RecallResult[] {
    if (typeof query !== 'string') return [];
    return searchRows(extractQueryTerms(query.trim()), limit).map((r) => toRecallResult(r));
  }

  const ensureEcho = () => {
    if (!existsSync(paths.echoPath)) {
      atomicWriteFile(paths.echoPath, '# ECHO — 白境长期记忆\n\n## 核心规矩\n\n## 踩坑纠错\n\n## 个人偏好\n\n## 项目与事实\n');
    }
  };
  const backupEcho = () => { if (existsSync(paths.echoPath)) copyFileSync(paths.echoPath, `${paths.echoPath}.bak`); };

  function parseEcho(raw: string): EchoItem[] {
    const items: EchoItem[] = [];
    const usedIds = new Set<string>();
    let sec: EchoSection = '项目与事实';
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1).trim() : rawLine.trim();
      if (line.startsWith('## ')) {
        sec = normSec(line.slice(3).trim());
        continue;
      }
      if (!line.startsWith('- ')) continue;
      let body = line.slice(2).trim();
      let explicitId: string | undefined;
      if (body.endsWith('-->')) {
        const m = ID_COMMENT_RE.exec(body);
        if (m) {
          explicitId = m[1];
          body = body.slice(0, m.index).trim();
        }
      }
      const text = DIRTY_ECHO_RE.test(body) ? sanitizeEchoText(body) : body;
      if (!text) continue;
      items.push({ id: makeUniqueId(usedIds, explicitId ?? hashId(sec, text)), section: sec, text });
    }
    return items;
  }

  function renderEcho(items: EchoItem[]): { raw: string; ordered: EchoItem[] } {
    const bySec: Record<EchoSection, EchoItem[]> = { '核心规矩': [], '踩坑纠错': [], '个人偏好': [], '项目与事实': [] };
    for (const it of items) bySec[it.section].push(it);
    const ordered: EchoItem[] = [];
    const lines = ['# ECHO — 白境长期记忆', '', '<!-- 由白境增量记忆引擎维护，请保留条目末尾的 id 注释以便精准更新与撤销 -->', ''];
    for (const sec of ECHO_SECTIONS) {
      lines.push(`## ${sec}`);
      for (const it of bySec[sec]) {
        ordered.push(it);
        lines.push(`- ${it.text} <!-- id:${it.id} -->`);
      }
      lines.push('');
    }
    return { raw: `${lines.join('\n').trimEnd()}\n`, ordered };
  }

  function readEcho() {
    let raw: string;
    try {
      raw = readFileSync(paths.echoPath, 'utf8');
    } catch {
      ensureEcho();
      raw = readFileSync(paths.echoPath, 'utf8');
    }
    return { raw, items: parseEcho(raw), sections: ECHO_SECTIONS };
  }

  function writeEchoItems(items: EchoItem[], prevRaw?: string) {
    const { raw, ordered } = renderEcho(items);
    if (prevRaw !== undefined) writeFileSync(`${paths.echoPath}.bak`, prevRaw);
    else backupEcho();
    atomicWriteFile(paths.echoPath, raw);
    return { raw, items: ordered, sections: ECHO_SECTIONS };
  }

  function applyEchoOps(ops: EchoOp[]) {
    const cur = readEcho();
    const items: Array<EchoItem | null> = cur.items.map((x) => ({ ...x }));
    const idToIdx = new Map<string, number>();
    const usedIds = new Set<string>();
    const lowerTextToIdx = new Map<string, number>();
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      idToIdx.set(it.id, i);
      usedIds.add(it.id);
      lowerTextToIdx.set(it.text.toLowerCase(), i);
    }

    const added: EchoItem[] = [];
    const superseded: EchoItem[] = [];
    let dirty = false;
    for (const op of ops) {
      if (!op || (op.op !== 'add' && op.op !== 'supersede')) continue;
      const text = sanitizeEchoText(op.text);
      if (!text) continue;
      const sec = normSec(op.section);
      const key = text.toLowerCase();
      if (op.op === 'supersede') {
        if (!op.targetId) continue;
        const idx = idToIdx.get(op.targetId);
        if (idx === undefined) continue;
        const prev = items[idx];
        if (!prev) continue;
        const existingDup = lowerTextToIdx.get(key);
        lowerTextToIdx.delete(prev.text.toLowerCase());
        if (existingDup !== undefined && existingDup !== idx && items[existingDup]) {
          items[idx] = null;
          idToIdx.delete(prev.id);
          dirty = true;
          continue;
        }
        const updated: EchoItem = { id: prev.id, section: op.section ? sec : prev.section, text };
        items[idx] = updated;
        lowerTextToIdx.set(key, idx);
        superseded.push(updated);
        dirty = true;
        continue;
      }
      if (lowerTextToIdx.has(key)) continue;
      const created: EchoItem = { id: makeUniqueId(usedIds), section: sec, text };
      const nextIdx = items.length;
      idToIdx.set(created.id, nextIdx);
      lowerTextToIdx.set(key, nextIdx);
      items.push(created);
      added.push(created);
      dirty = true;
    }
    const compact = items.filter((x): x is EchoItem => x !== null);
    const state = dirty ? writeEchoItems(compact, cur.raw) : cur;
    return { added, superseded, ...state };
  }

  function updateTags(msgId: string, tags: string[]): void {
    const clean = Array.from(new Set(tags.map((t) => String(t).trim()).filter(Boolean))).join(' ');
    if (!clean) return;
    const row = stmtGetMsg.get(msgId);
    if (!row) return;
    txUpdateTags(row.rowid, msgId, row.content, clean);
  }

  async function runDistiller(prompt: string, cfg: AppConfig, signal?: AbortSignal): Promise<{ tags: string[]; ops: EchoOp[] } | null> {
    if (signal?.aborted) return null;
    if (cfg.brain === 'gemini' && cfg.geminiApiKey) {
      const model = resolveGeminiDistillModel(cfg.model);
      const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(25_000), signal]) : AbortSignal.timeout(25_000);
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiApiKey },
        signal: reqSignal,
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.1 } }),
      });
      if (!res.ok || signal?.aborted) return null;
      const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      return parseDistillJson(data.candidates?.[0]?.content?.parts?.[0]?.text ?? '');
    }
    if (cfg.brain === 'openai' && (cfg.openaiApiKey || isLocalUrl(cfg.openaiBaseUrl))) {
      const base = (cfg.openaiBaseUrl?.trim() || 'https://api.openai.com/v1')
        .replace(/\/+$/, '')
        .replace(/\/chat\/completions$/i, '');
      const model = cfg.openaiModel?.trim() || cfg.model?.trim() || 'gpt-4.1';
      const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(25_000), signal]) : AbortSignal.timeout(25_000);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (cfg.openaiApiKey) headers.Authorization = `Bearer ${cfg.openaiApiKey}`;
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        signal: reqSignal,
        body: JSON.stringify({ model, stream: false, temperature: 0.1, messages: [{ role: 'user', content: prompt }] }),
      });
      if (!res.ok || signal?.aborted) return null;
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return parseDistillJson(data.choices?.[0]?.message?.content ?? '');
    }
    if (cfg.brain === 'anthropic' && cfg.anthropicApiKey) {
      const base = (cfg.anthropicBaseUrl?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/v1$/i, '');
      const model = cfg.anthropicModel?.trim() || cfg.model?.trim() || 'claude-haiku-4-5';
      const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(25_000), signal]) : AbortSignal.timeout(25_000);
      const res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.anthropicApiKey, 'anthropic-version': '2023-06-01' },
        signal: reqSignal,
        body: JSON.stringify({ model, max_tokens: 1024, temperature: 0.1, messages: [{ role: 'user', content: prompt }] }),
      });
      if (!res.ok || signal?.aborted) return null;
      const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
      const text = (data.content ?? []).filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n');
      return parseDistillJson(text);
    }
    const agyBin = detectAgyBinary(cfg.agyPath);
    if (!agyBin) return null;
    const isolatedDir = mkdtempSync(join(tmpdir(), 'baijing-distill-'));
    try {
      const invoke = async (modelArg?: string) => {
        if (signal?.aborted) return null;
        const args = [agyBin, '--mode', 'plan', '--disable-slash-commands', ...(modelArg ? ['--model', modelArg] : []), '--output-format', 'json', '--json-schema', DISTILL_SCHEMA, '--print', prompt];
        const proc = Bun.spawn(args, { cwd: isolatedDir, stdout: 'pipe', stderr: 'pipe', windowsHide: true });
        const killProc = () => { try { proc.kill(); } catch { /* ignore */ } };
        const timer = setTimeout(killProc, 25_000);
        signal?.addEventListener('abort', killProc, { once: true });
        const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        clearTimeout(timer);
        signal?.removeEventListener('abort', killProc);
        return code === 0 && !signal?.aborted ? parseDistillJson(stdout) : null;
      };
      return (await invoke('gemini-4-hydrogen-low')) ?? (await invoke(undefined));
    } finally {
      try { rmSync(isolatedDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // L1 methods
  function getSessionContext(sessionId: string, ctxOpts: { recentLimit?: number; agentId?: string } = {}): SessionContextResult {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return { summary: '', compactedCount: 0, compactedUntilMsgId: null, recentMessages: [] };
    const recentLimit = Math.max(1, Math.min(200, Math.floor(ctxOpts.recentLimit ?? 24)));
    const sumRow = ctxOpts.agentId ? null : stmtGetSummary.get(sid);
    let summary = '';
    let compactedCount = 0;
    let compactedUntilMsgId: string | null = null;
    let recentRows: FullMsgRow[] = [];

    if (ctxOpts.agentId) {
      recentRows = stmtListSessionBotMsgsRecent.all(sid, ctxOpts.agentId, recentLimit);
    } else if (sumRow && sumRow.compacted_until_msg_id) {
      const anchor = stmtGetMsgFull.get(sumRow.compacted_until_msg_id);
      if (anchor && anchor.session_id === sid) {
        summary = sumRow.summary;
        compactedCount = sumRow.compacted_count;
        compactedUntilMsgId = sumRow.compacted_until_msg_id;
        recentRows = stmtListSessionMsgsAfterRowid.all(sid, anchor.rowid, recentLimit);
      } else {
        recentRows = stmtListSessionMsgsRecent.all(sid, recentLimit);
      }
    } else {
      if (sumRow) {
        summary = sumRow.summary;
        compactedCount = sumRow.compacted_count;
      }
      recentRows = stmtListSessionMsgsRecent.all(sid, recentLimit);
    }

    return {
      summary,
      compactedCount,
      compactedUntilMsgId,
      recentMessages: recentRows.map((r) => ({
        id: r.id,
        role: r.role,
        content: r.content,
        createdAt: new Date(r.created_at).toISOString(),
      })),
    };
  }

  async function compactSessionIfNeeded(
    sessionId: string,
    compactOpts: {
      maxRecent?: number;
      summarizer?: (older: Array<{ role: string; content: string }>, prevSummary: string) => Promise<string>;
    } = {},
  ): Promise<CompactSessionResult> {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) {
      return { compacted: false, summary: '', compactedCount: 0, compactedUntilMsgId: null, newlyCompacted: 0, remainingRecent: 0 };
    }
    const maxRecent = Math.max(2, Math.min(200, Math.floor(compactOpts.maxRecent ?? 24)));
    const allMsgs = stmtListSessionMsgsAsc.all(sid);
    const prevRow = stmtGetSummary.get(sid);

    let prevSummary = '';
    let prevCount = 0;
    let prevUntilId: string | null = null;
    let prevCutoffRowid = 0;

    if (prevRow && prevRow.compacted_until_msg_id) {
      const anchor = allMsgs.find((m) => m.id === prevRow.compacted_until_msg_id);
      if (anchor) {
        prevSummary = prevRow.summary;
        prevCount = prevRow.compacted_count;
        prevUntilId = prevRow.compacted_until_msg_id;
        prevCutoffRowid = anchor.rowid;
      }
    }

    const uncompacted = prevCutoffRowid > 0 ? allMsgs.filter((m) => m.rowid > prevCutoffRowid) : allMsgs;
    if (uncompacted.length <= maxRecent) {
      return {
        compacted: false,
        summary: prevSummary,
        compactedCount: prevCount,
        compactedUntilMsgId: prevUntilId,
        newlyCompacted: 0,
        remainingRecent: uncompacted.length,
      };
    }

    const splitIdx = uncompacted.length - maxRecent;
    const toCompact = uncompacted.slice(0, splitIdx);
    const payload = toCompact.map((m) => ({ role: m.role, content: m.content }));

    let nextSummary = '';
    if (typeof compactOpts.summarizer === 'function') {
      try {
        const produced = await compactOpts.summarizer(payload, prevSummary);
        if (typeof produced === 'string' && produced.trim()) {
          nextSummary = produced.trim().slice(0, 4000);
        }
      } catch {
        // Gracefully fall back to deterministic rolling summary
      }
    }
    if (!nextSummary) {
      nextSummary = buildDeterministicRollingSummary(payload, prevSummary);
    }

    const lastCompacted = toCompact[toCompact.length - 1]!;
    const nextCount = prevCount + toCompact.length;
    stmtUpsertSummary.run(sid, nextSummary, lastCompacted.id, nextCount, Date.now());

    return {
      compacted: true,
      summary: nextSummary,
      compactedCount: nextCount,
      compactedUntilMsgId: lastCompacted.id,
      newlyCompacted: toCompact.length,
      remainingRecent: maxRecent,
    };
  }

  // L2 Capsules methods
  function listCapsules(filter?: { scopeType?: CapsuleScopeType; scopeKey?: string }): MemoryCapsule[] {
    const rows = stmtListAllCapsules.all();
    const wantType = filter?.scopeType;
    const wantScope = filter?.scopeKey ? parseScopeFilter(filter.scopeKey) : null;
    const out: MemoryCapsule[] = [];
    for (const r of rows) {
      const type = capsuleScopeType(r.scope_type);
      if (wantType && type !== wantType) continue;
      if (wantScope) {
        const matches = wantScope.explicitType === 'bot'
          ? matchesCapsuleScope(wantScope, r.scope_key, type)
          : canonScopeKey(r.scope_key) === wantScope.rawCanon;
        if (!matches) continue;
      }
      out.push(mapCapsule(r));
    }
    return out;
  }

  function upsertCapsule(input: UpsertCapsuleInput): MemoryCapsule {
    const scopeType = capsuleScopeType(input.scopeType);
    let scopeKey = typeof input.scopeKey === 'string' ? input.scopeKey.trim() : '';
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const content = typeof input.content === 'string' ? input.content.trim() : '';
    if (!scopeKey) throw new Error('记忆胶囊缺少 scopeKey');
    if (scopeType === 'bot') {
      const botId = scopeKey.replace(/^bot:/i, '');
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(botId)) throw new Error('Bot 记忆胶囊的 scopeKey 须为 bot:<Bot ID>');
      scopeKey = `bot:${botId}`;
    }
    if (!title) throw new Error('记忆胶囊缺少标题 title');
    if (!content) throw new Error('记忆胶囊内容不能为空');
    const id = typeof input.id === 'string' && input.id.trim()
      ? input.id.trim()
      : `cap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const now = Date.now();
    const pinned = input.pinned ? 1 : 0;
    txUpsertCapsule({ id, scopeType, scopeKey, title, content, pinned, now });
    scheduleEmbedding('capsule', id, `${title}\n${content}`);
    return {
      id,
      scopeType,
      scopeKey,
      title,
      content,
      pinned: Boolean(pinned),
      updatedAt: new Date(now).toISOString(),
    };
  }

  function deleteCapsule(id: string): boolean {
    if (typeof id !== 'string' || !id.trim()) return false;
    return txDeleteCapsule(id.trim());
  }

  function getScopedMemories(scopeKeys: string[]): MemoryCapsule[] {
    if (!Array.isArray(scopeKeys) || scopeKeys.length === 0) return [];
    const filters: ParsedScopeFilter[] = [];
    for (const k of scopeKeys) {
      if (typeof k !== 'string') continue;
      const parsed = parseScopeFilter(k);
      if (parsed) filters.push(parsed);
    }
    if (filters.length === 0) return [];
    const rows = stmtListAllCapsules.all();
    const out: MemoryCapsule[] = [];
    for (const r of rows) {
      const rType = capsuleScopeType(r.scope_type);
      if (filters.some((f) => matchesCapsuleScope(f, r.scope_key, rType))) {
        out.push(mapCapsule(r));
      }
    }
    return out;
  }

  // L3 Episodic Memory methods
  function recordEpisode(input: RecordEpisodeInput): MemoryEpisode {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (!title) throw new Error('情景记忆缺少标题 title');
    if (!summary) throw new Error('情景记忆缺少摘要 summary');
    const id = typeof input.id === 'string' && input.id.trim()
      ? input.id.trim()
      : `ep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null;
    const projectPath = typeof input.projectPath === 'string' && input.projectPath.trim() ? input.projectPath.trim() : null;
    const decisions = normalizeStringArray(input.decisions ?? [], 24);
    const rejected = normalizeStringArray(input.rejected ?? [], 24);
    const nodeIds = normalizeStringArray(input.nodeIds ?? [], 40);
    const tags = normalizeTagsInput(input.tags);
    const tagsStr = tags.join(' ');
    const now = Date.now();
    txUpsertEpisode({ id, sessionId, title, summary, decisions, rejected, nodeIds, projectPath, tagsStr, now });
    scheduleEmbedding('episode', id, `${title}\n${summary}\n${decisions.join(' ')}\n${rejected.join(' ')}`);
    return {
      id,
      sessionId,
      title,
      summary,
      decisions,
      rejected,
      nodeIds,
      projectPath,
      tags,
      createdAt: new Date(now).toISOString(),
    };
  }

  function listEpisodes(epOpts?: { sessionId?: string; projectPath?: string; limit?: number }): MemoryEpisode[] {
    const limit = Math.max(1, Math.min(200, Math.floor(epOpts?.limit ?? 50)));
    const wantSession = epOpts?.sessionId?.trim() || null;
    const wantProject = epOpts?.projectPath ? canonScopeKey(epOpts.projectPath) : null;
    const rows = stmtListAllEpisodes.all(wantSession || wantProject ? 500 : limit);
    const out: MemoryEpisode[] = [];
    for (const r of rows) {
      if (wantSession && r.session_id !== wantSession) continue;
      if (wantProject && (!r.project_path || canonScopeKey(r.project_path) !== wantProject)) continue;
      out.push(mapEpisode(r));
      if (out.length >= limit) break;
    }
    return out;
  }

  function getEpisode(id: string): MemoryEpisode | null {
    if (typeof id !== 'string' || !id.trim()) return null;
    const row = stmtGetEpisode.get(id.trim());
    return row ? mapEpisode(row) : null;
  }

  function deleteEpisode(id: string): boolean {
    if (typeof id !== 'string' || !id.trim()) return false;
    return txDeleteEpisode(id.trim());
  }

  // L4 Artifacts methods
  function upsertArtifactInternal(params: {
    sourceType: string;
    sourceId: string;
    scopeKey: string;
    title: string;
    content: string;
    tags: string[];
  }): MemoryArtifact {
    const now = Date.now();
    const tagsStr = params.tags.join(' ');
    const { id } = txUpsertArtifact({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      scopeKey: params.scopeKey,
      title: params.title,
      content: params.content,
      tagsStr,
      now,
    });
    scheduleEmbedding('artifact', id, `${params.title}\n${params.content}`);
    return {
      id,
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      scopeKey: params.scopeKey,
      title: params.title,
      content: params.content,
      tags: params.tags,
      updatedAt: new Date(now).toISOString(),
    };
  }

  function indexCanvasArtifact(input: IndexCanvasArtifactInput): MemoryArtifact {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const content = typeof input.content === 'string' ? input.content.trim() : '';
    if (!title && !content) throw new Error('画布产物标题与内容不能同时为空');
    const sourceType = typeof input.sourceType === 'string' && input.sourceType.trim() ? input.sourceType.trim() : 'canvas';
    const rawSourceId = (input.sourceId || input.nodeId || '').trim();
    const sourceId = rawSourceId || `canvas_${hashId(sourceType, `${title}:${content}`)}`;
    const scopeKey = typeof input.scopeKey === 'string' ? input.scopeKey.trim() : '';
    const tags = normalizeTagsInput(input.tags);
    return upsertArtifactInternal({
      sourceType,
      sourceId,
      scopeKey,
      title: title || sourceId,
      content: content || title,
      tags,
    });
  }

  function indexCodegOutcome(input: IndexCodegOutcomeInput): MemoryArtifact {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const content = (input.content || input.summary || input.outcome || '').trim();
    if (!title && !content) throw new Error('Codeg 结论标题与内容不能同时为空');
    const rawSourceId = (input.sourceId || input.taskId || '').trim();
    const sourceId = rawSourceId || `codeg_${hashId('codeg', `${title}:${content}`)}`;
    const scopeKey = (input.scopeKey || input.projectPath || '').trim();
    const tags = normalizeTagsInput(input.tags);
    return upsertArtifactInternal({
      sourceType: 'codeg',
      sourceId,
      scopeKey,
      title: title || sourceId,
      content: content || title,
      tags,
    });
  }

  // L5 Active Recall Tools
  async function toolMemorySearch(input: ToolMemorySearchInput): Promise<ToolMemorySearchResult> {
    const query = typeof input?.query === 'string' ? input.query.trim() : '';
    const limit = Math.max(1, Math.min(50, Math.floor(input?.limit ?? 10)));
    if (!query) return { query: '', mode: 'fts', hits: [] };

    const defaultTypes: MemorySearchItemType[] = ['message', 'episode', 'capsule', 'artifact', 'echo'];
    const types = new Set<MemorySearchItemType>(
      Array.isArray(input.includeTypes) && input.includeTypes.length > 0 ? input.includeTypes : defaultTypes
    );
    const scopeFilter = typeof input.scopeKey === 'string' ? parseScopeFilter(input.scopeKey) : null;
    const scopeCanon = scopeFilter?.rawCanon ?? null;
    if (scopeFilter?.explicitType === 'bot') {
      types.delete('message');
      types.delete('echo');
    }

    const matchesScope = (candidate?: string | null, candidateType?: CapsuleScopeType): boolean => {
      if (!scopeFilter) return true;
      return matchesParsedScope(scopeFilter, candidate, candidateType);
    };
    const matchesCapsule = (candidate: CapsuleRow): boolean =>
      !scopeFilter || matchesCapsuleScope(scopeFilter, candidate.scope_key, capsuleScopeType(candidate.scope_type));

    const baseTerms = extractQueryTerms(query);
    const expandedTerms = expandTermsWithSynonyms(baseTerms, 28);
    const ftsExpr = toSafeFtsExpr(expandedTerms);
    const fetchCap = Math.min(80, Math.max(20, limit * 4));

    const itemMap = new Map<string, Omit<MemorySearchHit, 'score' | 'source'>>();
    const ftsScored: Array<{ key: string; rawScore: number }> = [];

    const addFtsHit = (key: string, rawScore: number, hit: Omit<MemorySearchHit, 'score' | 'source'>) => {
      itemMap.set(key, hit);
      ftsScored.push({ key, rawScore });
    };

    const makeSnippet = (s: string) => (s.length > 220 ? `${s.slice(0, 220)}…` : s);

    // 1. Lexical FTS5 / ECHO search across requested layers
    if (ftsExpr) {
      if (types.has('message')) {
        try {
          const rows = stmtSearchFts.all(ftsExpr, fetchCap);
          for (const r of rows) {
            if (scopeCanon && r.session_id !== input.scopeKey?.trim() && !scopeCanon.includes('/') && !scopeCanon.includes(':')) {
              // If scopeKey looks like an explicit session id (s_...), scope messages to that session
              if (scopeCanon.startsWith('s_')) continue;
            }
            const key = `message:${r.id}`;
            addFtsHit(key, Math.max(0.01, Number(r.relevance) || 0.01), {
              id: r.id,
              type: 'message',
              title: `${r.role === 'user' ? '用户对话' : '助手回复'} (${new Date(r.created_at).toISOString().slice(0, 10)})`,
              snippet: makeSnippet(r.content),
              content: r.content,
              sessionId: r.session_id,
              tags: r.tags ? r.tags.split(/\s+/).filter(Boolean) : [],
              createdAt: new Date(r.created_at).toISOString(),
            });
          }
        } catch { /* ignore malformed FTS */ }
      }

      if (types.has('capsule')) {
        try {
          const botScope = scopeFilter?.explicitType === 'bot' ? scopeFilter : null;
          const rows = stmtSearchCapsulesFts.all(ftsExpr, botScope?.innerCanon ?? null, fetchCap);
          for (const r of rows) {
            if (!matchesCapsule(r)) continue;
            const key = `capsule:${r.id}`;
            const pinBoost = r.pinned ? 1.25 : 1;
            addFtsHit(key, Math.max(0.01, (Number(r.relevance) || 0.01) * pinBoost), {
              id: r.id,
              type: 'capsule',
              title: r.title,
              snippet: makeSnippet(r.content),
              content: r.content,
              scopeKey: r.scope_key,
              createdAt: new Date(r.updated_at).toISOString(),
            });
          }
        } catch { /* ignore */ }
      }

      if (types.has('episode')) {
        try {
          const rows = stmtSearchEpisodesFts.all(ftsExpr, fetchCap);
          for (const r of rows) {
            if (scopeCanon && !matchesScope(r.project_path) && r.session_id !== input.scopeKey?.trim()) continue;
            const ep = mapEpisode(r);
            const fullText = [
              ep.summary,
              ep.decisions.length ? `拍板结论：${ep.decisions.join('；')}` : '',
              ep.rejected.length ? `否决方案：${ep.rejected.join('；')}` : '',
            ].filter(Boolean).join('\n');
            const key = `episode:${ep.id}`;
            addFtsHit(key, Math.max(0.01, Number(r.relevance) || 0.01), {
              id: ep.id,
              type: 'episode',
              title: ep.title,
              snippet: makeSnippet(fullText),
              content: fullText,
              ...(ep.sessionId ? { sessionId: ep.sessionId } : {}),
              ...(ep.projectPath ? { scopeKey: ep.projectPath } : {}),
              tags: ep.tags,
              createdAt: ep.createdAt,
            });
          }
        } catch { /* ignore */ }
      }

      if (types.has('artifact')) {
        try {
          const rows = stmtSearchArtifactsFts.all(ftsExpr, fetchCap);
          for (const r of rows) {
            if (scopeCanon && !matchesScope(r.scope_key)) continue;
            const art = mapArtifact(r);
            const key = `artifact:${art.id}`;
            addFtsHit(key, Math.max(0.01, Number(r.relevance) || 0.01), {
              id: art.id,
              type: 'artifact',
              title: art.title,
              snippet: makeSnippet(art.content),
              content: art.content,
              ...(art.scopeKey ? { scopeKey: art.scopeKey } : {}),
              tags: art.tags,
              createdAt: art.updatedAt,
            });
          }
        } catch { /* ignore */ }
      }
    }

    if (types.has('echo') && expandedTerms.length > 0) {
      const baseSet = new Set(baseTerms.map((t) => t.toLowerCase()));
      for (const it of readEcho().items) {
        const hay = `${it.text.toLowerCase()} ${tokenizeCJK(it.text)}`;
        let hits = 0;
        for (const term of expandedTerms) {
          if (term && hay.includes(term)) hits += baseSet.has(term) ? 2 : 1;
        }
        if (hits > 0) {
          const boost = CORE_LAW_SECTIONS.has(it.section) ? 1.4 : 1;
          const key = `echo:${it.id}`;
          addFtsHit(key, hits * boost, {
            id: it.id,
            type: 'echo',
            title: `[${it.section}]`,
            snippet: makeSnippet(it.text),
            content: it.text,
          });
        }
      }
    }

    ftsScored.sort((a, b) => b.rawScore - a.rawScore);
    const ftsRankIds = ftsScored.map((x) => x.key);

    // 2. Optional Vector Semantic Search + RRF Fusion (silent fallback to FTS5 on error/offline/disabled)
    const vecScored: Array<{ key: string; sim: number }> = [];
    const embedTypes: Array<'message' | 'capsule' | 'episode' | 'artifact'> = [];
    if (types.has('message')) embedTypes.push('message');
    if (types.has('capsule')) embedTypes.push('capsule');
    if (types.has('episode')) embedTypes.push('episode');
    if (types.has('artifact')) embedTypes.push('artifact');

    const storedEmbeddingCount = embedTypes.length > 0 ? (stmtCountEmbeddings.get()?.cnt ?? 0) : 0;
    const qEmbed = storedEmbeddingCount > 0 ? await computeEmbedding(query) : null;
    if (qEmbed && !closed) {
      for (const t of embedTypes) {
        const rows = stmtListEmbeddingsByType.all(t);
        for (const row of rows) {
          if (row.dim !== qEmbed.vector.length) continue;
          let vec: number[] | null = null;
          try {
            vec = sanitizeVector(JSON.parse(row.vector_json));
          } catch {
            vec = null;
          }
          if (!vec) continue;
          const sim = cosineSimilarity(qEmbed.vector, vec);
          if (sim <= 0.12) continue;

          const key = `${t}:${row.source_id}`;
          if (!itemMap.has(key)) {
            if (t === 'message') {
              const m = stmtGetMsgFull.get(row.source_id);
              if (!m) continue;
              if (scopeCanon && scopeCanon.startsWith('s_') && m.session_id !== input.scopeKey?.trim()) continue;
              itemMap.set(key, {
                id: m.id,
                type: 'message',
                title: `${m.role === 'user' ? '用户对话' : '助手回复'} (${new Date(m.created_at).toISOString().slice(0, 10)})`,
                snippet: makeSnippet(m.content),
                content: m.content,
                sessionId: m.session_id,
                tags: m.tags ? m.tags.split(/\s+/).filter(Boolean) : [],
                createdAt: new Date(m.created_at).toISOString(),
              });
            } else if (t === 'capsule') {
              const c = stmtGetCapsule.get(row.source_id);
              if (!c) continue;
              if (!matchesCapsule(c)) continue;
              itemMap.set(key, {
                id: c.id,
                type: 'capsule',
                title: c.title,
                snippet: makeSnippet(c.content),
                content: c.content,
                scopeKey: c.scope_key,
                createdAt: new Date(c.updated_at).toISOString(),
              });
            } else if (t === 'episode') {
              const e = stmtGetEpisode.get(row.source_id);
              if (!e) continue;
              if (scopeCanon && !matchesScope(e.project_path) && e.session_id !== input.scopeKey?.trim()) continue;
              const ep = mapEpisode(e);
              const fullText = [
                ep.summary,
                ep.decisions.length ? `拍板结论：${ep.decisions.join('；')}` : '',
                ep.rejected.length ? `否决方案：${ep.rejected.join('；')}` : '',
              ].filter(Boolean).join('\n');
              itemMap.set(key, {
                id: ep.id,
                type: 'episode',
                title: ep.title,
                snippet: makeSnippet(fullText),
                content: fullText,
                ...(ep.sessionId ? { sessionId: ep.sessionId } : {}),
                ...(ep.projectPath ? { scopeKey: ep.projectPath } : {}),
                tags: ep.tags,
                createdAt: ep.createdAt,
              });
            } else if (t === 'artifact') {
              const a = stmtGetArtifactById.get(row.source_id);
              if (!a) continue;
              if (scopeCanon && !matchesScope(a.scope_key)) continue;
              const art = mapArtifact(a);
              itemMap.set(key, {
                id: art.id,
                type: 'artifact',
                title: art.title,
                snippet: makeSnippet(art.content),
                content: art.content,
                ...(art.scopeKey ? { scopeKey: art.scopeKey } : {}),
                tags: art.tags,
                createdAt: art.updatedAt,
              });
            }
          }
          if (itemMap.has(key)) vecScored.push({ key, sim });
        }
      }
    }

    if (vecScored.length > 0) {
      vecScored.sort((a, b) => b.sim - a.sim);
      const vecRankIds = vecScored.slice(0, fetchCap).map((x) => x.key);
      const fused = reciprocalRankFusion(ftsRankIds, vecRankIds, 60);
      const hits: MemorySearchHit[] = [];
      for (const entry of fused) {
        const meta = itemMap.get(entry.id);
        if (!meta) continue;
        const source: MemorySearchHit['source'] =
          entry.ftsRank !== null && entry.vecRank !== null ? 'hybrid' : entry.vecRank !== null ? 'vector' : 'fts';
        hits.push({ ...meta, score: entry.score, source });
        if (hits.length >= limit) break;
      }
      return { query, mode: 'hybrid', hits };
    }

    const hits: MemorySearchHit[] = [];
    for (const entry of ftsScored) {
      const meta = itemMap.get(entry.key);
      if (!meta) continue;
      hits.push({ ...meta, score: Number(entry.rawScore.toFixed(4)), source: 'fts' });
      if (hits.length >= limit) break;
    }
    return { query, mode: 'fts', hits };
  }

  function toolMemoryReadEpisode(input: ToolMemoryReadEpisodeInput): ToolMemoryReadEpisodeResult {
    const windowSize = Math.max(1, Math.min(50, Math.floor(input?.window ?? 6)));
    const mapMsg = (r: FullMsgRow, anchorId?: string) => ({
      id: r.id,
      role: r.role,
      content: r.content,
      tags: r.tags,
      createdAt: new Date(r.created_at).toISOString(),
      ...(anchorId && r.id === anchorId ? { isAnchor: true } : {}),
    });

    if (typeof input?.episodeId === 'string' && input.episodeId.trim()) {
      const ep = getEpisode(input.episodeId.trim());
      if (!ep) return { found: false, episode: null, sessionId: null, summary: '', messages: [] };
      const sid = ep.sessionId;
      const sum = sid ? (stmtGetSummary.get(sid)?.summary ?? '') : '';
      const msgs = sid ? stmtListSessionMsgsRecent.all(sid, windowSize * 2).map((r) => mapMsg(r)) : [];
      return { found: true, episode: ep, sessionId: sid, summary: sum, messages: msgs };
    }

    if (typeof input?.aroundMsgId === 'string' && input.aroundMsgId.trim()) {
      const anchor = stmtGetMsgFull.get(input.aroundMsgId.trim());
      if (!anchor) {
        return { found: false, episode: null, sessionId: input.sessionId?.trim() || null, summary: '', messages: [] };
      }
      const before = stmtListSessionMsgsBeforeRowid.all(anchor.session_id, anchor.rowid, windowSize);
      const after = stmtListSessionMsgsAfterRowidAsc.all(anchor.session_id, anchor.rowid, windowSize);
      const combined = [...before, anchor, ...after].map((r) => mapMsg(r, anchor.id));
      const sum = stmtGetSummary.get(anchor.session_id)?.summary ?? '';
      const relatedEp = listEpisodes({ sessionId: anchor.session_id, limit: 1 })[0] ?? null;
      return { found: true, episode: relatedEp, sessionId: anchor.session_id, summary: sum, messages: combined };
    }

    if (typeof input?.sessionId === 'string' && input.sessionId.trim()) {
      const sid = input.sessionId.trim();
      const msgs = stmtListSessionMsgsRecent.all(sid, windowSize * 2).map((r) => mapMsg(r));
      const sum = stmtGetSummary.get(sid)?.summary ?? '';
      const ep = listEpisodes({ sessionId: sid, limit: 1 })[0] ?? null;
      const found = msgs.length > 0 || Boolean(sum) || Boolean(ep);
      return { found, episode: ep, sessionId: sid, summary: sum, messages: msgs };
    }

    return { found: false, episode: null, sessionId: null, summary: '', messages: [] };
  }

  // L5 Sleep Consolidation
  function runSleepConsolidation(): SleepConsolidationReport {
    // 1. ECHO normalized deduplication (preserve highest-priority section)
    const curEcho = readEcho();
    const bestByNorm = new Map<string, { item: EchoItem; idx: number }>();
    const droppedEchoIds = new Set<string>();
    for (let i = 0; i < curEcho.items.length; i++) {
      const it = curEcho.items[i]!;
      const key = normalizeDedupKey(it.text);
      if (!key) { droppedEchoIds.add(it.id); continue; }
      const existing = bestByNorm.get(key);
      if (!existing) {
        bestByNorm.set(key, { item: it, idx: i });
        continue;
      }
      const prevPrio = SECTION_PRIORITY[existing.item.section];
      const nextPrio = SECTION_PRIORITY[it.section];
      if (nextPrio > prevPrio || (nextPrio === prevPrio && it.text.length > existing.item.text.length)) {
        droppedEchoIds.add(existing.item.id);
        bestByNorm.set(key, { item: it, idx: i });
      } else {
        droppedEchoIds.add(it.id);
      }
    }
    const deduplicatedEcho = droppedEchoIds.size;
    let finalEchoItems = curEcho.items;
    if (deduplicatedEcho > 0) {
      finalEchoItems = curEcho.items.filter((it) => !droppedEchoIds.has(it.id));
      writeEchoItems(finalEchoItems, curEcho.raw);
    }

    const nonLawItems = finalEchoItems.filter((i) => !CORE_LAW_SECTIONS.has(i.section));
    const hotFactCount = Math.min(nonLawItems.length, 24);
    const coldFactCount = Math.max(0, nonLawItems.length - hotFactCount);

    // 2. Capsule normalized deduplication (keep pinned / newest)
    const allCaps = stmtListAllCapsules.all();
    const seenCap = new Set<string>();
    let deduplicatedCapsules = 0;
    for (const c of allCaps) {
      const k = `${c.scope_type}::${canonScopeKey(c.scope_key)}::${normalizeDedupKey(c.title)}::${normalizeDedupKey(c.content)}`;
      if (seenCap.has(k)) {
        if (txDeleteCapsule(c.id)) deduplicatedCapsules += 1;
      } else {
        seenCap.add(k);
      }
    }

    // 3. Prune dangling embeddings pointing to deleted records
    let prunedEmbeddings = 0;
    db.transaction(() => {
      prunedEmbeddings += db.query(`DELETE FROM memory_embeddings WHERE source_type = 'message' AND source_id NOT IN (SELECT id FROM messages)`).run().changes;
      prunedEmbeddings += db.query(`DELETE FROM memory_embeddings WHERE source_type = 'capsule' AND source_id NOT IN (SELECT id FROM memory_capsules)`).run().changes;
      prunedEmbeddings += db.query(`DELETE FROM memory_embeddings WHERE source_type = 'episode' AND source_id NOT IN (SELECT id FROM memory_episodes)`).run().changes;
      prunedEmbeddings += db.query(`DELETE FROM memory_embeddings WHERE source_type = 'artifact' AND source_id NOT IN (SELECT id FROM memory_artifacts)`).run().changes;
    })();

    // 4. Repair any misaligned or dangling FTS5 rows
    const repairedFts = repairMessagesFts() + repairExtensionFts();

    return {
      deduplicatedEcho,
      deduplicatedCapsules,
      prunedEmbeddings,
      repairedFts,
      coldFactCount,
      hotFactCount,
      totalEcho: finalEchoItems.length,
      totalCapsules: stmtCountCapsules.get()?.cnt ?? 0,
      totalEpisodes: stmtCountEpisodes.get()?.cnt ?? 0,
      totalArtifacts: stmtCountArtifacts.get()?.cnt ?? 0,
      totalEmbeddings: stmtCountEmbeddings.get()?.cnt ?? 0,
    };
  }

  // L5 Cross-Engine Scoped Context Facade (for Codeg CLI Agents)
  function exportScopedContextForExternalAgent(projectPath: string, exportOpts: { maxEpisodes?: number; maxChars?: number } = {}): string {
    const cleanPath = typeof projectPath === 'string' ? projectPath.trim() : '';
    const maxEpisodes = Math.max(1, Math.min(20, Math.floor(exportOpts.maxEpisodes ?? 5)));
    const maxChars = Math.max(600, Math.floor(exportOpts.maxChars ?? 6000));

    const echo = readEcho();
    const coreRules = echo.items.filter((i) => i.section === '核心规矩');
    const lessons = echo.items.filter((i) => i.section === '踩坑纠错');
    const scopedCapsules = cleanPath
      ? getScopedMemories([/^project:/i.test(cleanPath) ? cleanPath : `project:${cleanPath}`])
      : [];
    const recentEpisodes = cleanPath ? listEpisodes({ projectPath: cleanPath, limit: maxEpisodes }) : [];

    const sections: string[] = [];
    sections.push(`# 白境跨引擎共享记忆上下文${cleanPath ? `（项目：${cleanPath}）` : ''}`);

    if (coreRules.length > 0) {
      sections.push(`## 核心规矩（全局铁律）\n${coreRules.map((i) => `- ${i.text}`).join('\n')}`);
    }
    if (lessons.length > 0) {
      sections.push(`## 踩坑纠错（全局 Lessons）\n${lessons.map((i) => `- ${i.text}`).join('\n')}`);
    }
    if (scopedCapsules.length > 0) {
      sections.push(
        `## 项目专属记忆胶囊\n${scopedCapsules
          .map((c) => `- **${c.title}**${c.pinned ? ' [置顶]' : ''}：${c.content}`)
          .join('\n')}`
      );
    }
    if (recentEpisodes.length > 0) {
      const epLines = recentEpisodes.map((ep) => {
        const sub: string[] = [`### ${ep.title} (${ep.createdAt.slice(0, 10)})`, ep.summary];
        if (ep.decisions.length > 0) sub.push(`- 拍板结论：${ep.decisions.join('；')}`);
        if (ep.rejected.length > 0) sub.push(`- 否决方案：${ep.rejected.join('；')}`);
        return sub.join('\n');
      });
      sections.push(`## 近期项目情景卡片\n${epLines.join('\n\n')}`);
    }

    const combined = sections.join('\n\n');
    return combined.length > maxChars ? `${combined.slice(0, maxChars - 16)}\n…[已按预算精简]` : combined;
  }

  return {
    addMessage(sessionId: string, role: 'user' | 'assistant', content: string, meta?: unknown) {
      const id = `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const now = Date.now();
      txAddMessage(id, sessionId, role, content, meta ? JSON.stringify(meta) : null, now);
      if (content.trim().length >= 8 && !isShortContinuation(content)) {
        scheduleEmbedding('message', id, content);
      }
      return { id, createdAt: new Date(now).toISOString() };
    },
    updateTags,
    deleteHistory: (msgId: string) => txDeleteHistory(msgId) > 0,
    searchHistory,
    recall(query: string, recallOpts: { excludeIds?: string[]; maxTokens?: number; agentId?: string; includeShared?: boolean } = {}): RecallResult[] {
      if (typeof query !== 'string' || isShortContinuation(query)) return [];
      const budget = recallOpts.maxTokens ?? 1200;
      if (!Number.isFinite(budget) || budget <= 0) return [];
      const qTerms = extractQueryTerms(query.trim());
      if (qTerms.length === 0) return [];
      const exclude = recallOpts.excludeIds?.length ? new Set(recallOpts.excludeIds) : null;
      const now = Date.now();
      const rows = searchRows(qTerms, 16, recallOpts.agentId, recallOpts.includeShared);
      const scored: RecallResult[] = [];
      for (const r of rows) {
        if (exclude?.has(r.id)) continue;
        const hay = `${r.content} ${r.tags}`.toLowerCase();
        let matched = 0;
        for (let i = 0; i < qTerms.length; i++) if (hay.includes(qTerms[i]!)) matched++;
        const base = Math.max(0, Number(r.relevance) || 0);
        const decay = 1 / (1 + Math.max(0, (now - r.created_at) / 86_400_000) * 0.08);
        const score = Number(((base + (matched / qTerms.length) * 1.5) * decay).toFixed(4));
        if (score >= 0.35) scored.push(toRecallResult(r, score));
      }
      scored.sort((a, b) => b.score - a.score);
      const picked: RecallResult[] = [];
      for (let used = 0, i = 0; i < scored.length; i++) {
        const cost = estTokens(scored[i]!.content);
        if (picked.length > 0 && used + cost > budget) continue;
        picked.push(scored[i]!);
        used += cost;
        if (used >= budget) break;
      }
      return picked;
    },
    readEcho,
    /**
     * L2 长期记忆冷热分层 + 铁律提权 + 作用域胶囊隔离注入：
     * - 「核心规矩」与「踩坑纠错」作为最高优先级铁律层始终 100% 常驻，永不被普通事实挤出；
     * - 仅当显式传入 scopeKeys 时附加对应空间、项目或 Bot 胶囊。
     */
    buildEchoPromptContext(
      query = '',
      ctxOpts: { maxHotItems?: number; maxHotChars?: number; maxColdRecall?: number; scopeKeys?: string[]; maxCapsuleChars?: number } = {},
    ) {
      const { raw, items } = readEcho();
      const scopedCapsules = ctxOpts.scopeKeys?.length ? getScopedMemories(ctxOpts.scopeKeys) : [];
      const maxCapsuleChars = Math.max(300, Math.floor(ctxOpts.maxCapsuleChars ?? 1800));

      const formatCapsulesBlock = (): { text: string; count: number } => {
        if (scopedCapsules.length === 0) return { text: '', count: 0 };
        const capLines: string[] = ['### 当前作用域记忆胶囊'];
        let used = 0;
        let included = 0;
        for (const c of scopedCapsules) {
          const scope = c.scopeKey.startsWith(`${c.scopeType}:`) ? c.scopeKey : `${c.scopeType}:${c.scopeKey}`;
          const line = `- [${scope}] ${c.title}${c.pinned ? '（置顶）' : ''}：${c.content}`;
          if (included > 0 && used + line.length > maxCapsuleChars) break;
          capLines.push(line);
          used += line.length;
          included += 1;
        }
        return { text: included > 0 ? capLines.join('\n') : '', count: included };
      };

      const capBlock = formatCapsulesBlock();
      if (items.length === 0) {
        return {
          text: capBlock.text,
          totalCount: 0,
          hotCount: 0,
          coldRecalled: 0,
          archivedCount: 0,
          coreLawCount: 0,
          capsuleCount: capBlock.count,
        };
      }

      const maxHotItems = Math.max(8, Math.floor(ctxOpts.maxHotItems ?? 32));
      const maxHotChars = Math.max(800, Math.floor(ctxOpts.maxHotChars ?? 4500));
      const maxColdRecall = Math.max(1, Math.floor(ctxOpts.maxColdRecall ?? 8));
      const coreLaws = items.filter((i) => CORE_LAW_SECTIONS.has(i.section));

      if (items.length <= maxHotItems && raw.trim().length <= maxHotChars) {
        const text = capBlock.text ? `${raw.trim()}\n\n${capBlock.text}` : raw.trim();
        return {
          text,
          totalCount: items.length,
          hotCount: items.length,
          coldRecalled: 0,
          archivedCount: 0,
          coreLawCount: coreLaws.length,
          capsuleCount: capBlock.count,
        };
      }

      const rules = items.filter((i) => i.section === '核心规矩');
      const lessons = items.filter((i) => i.section === '踩坑纠错');
      const prefs = items.filter((i) => i.section === '个人偏好');
      const facts = items.filter((i) => i.section === '项目与事实');

      const lawCount = rules.length + lessons.length;
      const nonLawSlotBudget = Math.max(0, maxHotItems - lawCount);
      const perSide = nonLawSlotBudget > 0 ? Math.max(2, Math.floor(nonLawSlotBudget / 2)) : 0;

      const hotPrefStart = perSide > 0 ? Math.max(0, prefs.length - perSide) : prefs.length;
      const hotFactStart = perSide > 0 ? Math.max(0, facts.length - perSide) : facts.length;
      const hotCandidates: EchoItem[] = [...rules, ...lessons, ...prefs.slice(hotPrefStart), ...facts.slice(hotFactStart)];
      const coldPool: EchoItem[] = [...prefs.slice(0, hotPrefStart), ...facts.slice(0, hotFactStart)];

      // 核心规矩与踩坑纠错无条件常驻，不受普通事实字符预算挤出
      const hotSelected: EchoItem[] = [];
      let usedChars = 0;
      for (const it of hotCandidates) {
        const lineLen = it.text.length + 24;
        const isLaw = CORE_LAW_SECTIONS.has(it.section);
        if (!isLaw && hotSelected.length > 0 && usedChars + lineLen > maxHotChars) {
          coldPool.push(it);
          continue;
        }
        hotSelected.push(it);
        usedChars += lineLen;
      }

      // 按当前问题词面 + CJK 二元分词 + 同义词扩展对冷归档打分并按需召回
      const baseTerms = extractQueryTerms(query).map((t) => t.toLowerCase());
      const qTerms = expandTermsWithSynonyms(baseTerms, 28);
      const baseSet = new Set(baseTerms);
      const coldRecalled: EchoItem[] = [];
      if (qTerms.length > 0 && coldPool.length > 0) {
        const scored = coldPool
          .map((item) => {
            const hay = `${item.text.toLowerCase()} ${tokenizeCJK(item.text)}`;
            let hits = 0;
            for (const term of qTerms) {
              if (term && hay.includes(term)) hits += baseSet.has(term) ? 2 : 1;
            }
            return { item, hits };
          })
          .filter((x) => x.hits > 0)
          .sort((a, b) => b.hits - a.hits)
          .slice(0, maxColdRecall);
        for (const s of scored) coldRecalled.push(s.item);
      }

      const lines: string[] = [];
      for (const sec of ECHO_SECTIONS) {
        const secItems = hotSelected.filter((i) => i.section === sec);
        if (secItems.length === 0) continue;
        lines.push(`### ${sec}`);
        for (const it of secItems) lines.push(`- ${it.text} <!-- id:${it.id} -->`);
      }
      if (coldRecalled.length > 0) {
        lines.push(`### 按需召回的归档记忆（共归档 ${coldPool.length} 条）`);
        for (const it of coldRecalled) lines.push(`- [${it.section}] ${it.text} <!-- id:${it.id} -->`);
      } else if (coldPool.length > 0) {
        lines.push(`（其余 ${coldPool.length} 条历史长期记忆已自动沉降归档，聊到相关主题时按需召回）`);
      }
      if (capBlock.text) {
        lines.push('');
        lines.push(capBlock.text);
      }

      return {
        text: lines.join('\n'),
        totalCount: items.length,
        hotCount: hotSelected.length,
        coldRecalled: coldRecalled.length,
        archivedCount: coldPool.length,
        coreLawCount: lawCount,
        capsuleCount: capBlock.count,
      };
    },
    writeEchoRaw(raw: string) {
      ensureEcho();
      backupEcho();
      atomicWriteFile(paths.echoPath, raw);
      return { raw, items: parseEcho(raw), sections: ECHO_SECTIONS };
    },
    applyEchoOps,
    addEchoItem: (section: string, text: string, supersedeId?: string) =>
      applyEchoOps([{ op: supersedeId ? 'supersede' : 'add', section: normSec(section), text, targetId: supersedeId }]),
    updateEchoItem(id: string, section: string, text: string) {
      const clean = sanitizeEchoText(text);
      if (!clean) return null;
      const cur = readEcho();
      if (!cur.items.some((x) => x.id === id)) return null;
      const next = cur.items.map((x) => (x.id === id ? { id, section: normSec(section), text: clean } : x));
      return writeEchoItems(next, cur.raw);
    },
    removeEchoItem(id: string) {
      const cur = readEcho();
      const next = cur.items.filter((x) => x.id !== id);
      if (next.length === cur.items.length) return { removed: false, raw: cur.raw, items: cur.items, sections: ECHO_SECTIONS };
      return { removed: true, ...writeEchoItems(next, cur.raw) };
    },
    getDistillerStatus: (): MemoryDistillerStatus => ({ ...distillerStatus }),
    async ingestAndDistill(p: {
      userMsgId: string;
      assistantMsgId: string;
      userText: string;
      assistantText: string;
      signal?: AbortSignal;
      onMemoryAdded?: (items: EchoItem[]) => void;
      customDistiller?: (prompt: string) => Promise<{ tags: string[]; ops: EchoOp[] } | null>;
    }) {
      if (p.signal?.aborted || isLowValueDebugNoise(p.userText, p.assistantText)) return;
      distillerStatus.lastRunAt = new Date().toISOString();
      try {
        // O(1) incremental candidate retrieval: constant prompt footprint even with 100k ECHO entries
        const candidates = selectDistillCandidates(readEcho().items, p.userText, p.assistantText, { topK: 15, maxCoreLaws: 20 });
        const existing = candidates.map((i) => `[${i.id}] (${i.section}) ${i.text}`).join('\n') || '(空)';
        const prompt = `你是白境记忆蒸馏器，只输出严格JSON {"tags":string[],"ops":[...]}。tags提炼4-6个语义标签；ops仅记录高置信度长期规矩/踩坑纠错/偏好/项目事实（section限定：${ECHO_SECTIONS.join('/')}；冲突用supersede带targetId，一次性排障堆栈或无关闲聊必须返回noop）。\n候选相关ECHO:\n${existing}\n\n用户：${p.userText.slice(0, 1200)}\n助手：${p.assistantText.slice(0, 1200)}`;
        const res = p.customDistiller ? await p.customDistiller(prompt) : await runDistiller(prompt, store.readConfig(), p.signal);
        if (!res || p.signal?.aborted) {
          if (!p.signal?.aborted) {
            distillerStatus = { lastRunAt: distillerStatus.lastRunAt, lastStatus: 'ok', lastError: null };
          }
          return;
        }
        if (res.tags.length > 0) { updateTags(p.userMsgId, res.tags); updateTags(p.assistantMsgId, res.tags); }
        const filteredOps = res.ops.filter((op) => !op.text || !isNoisyEchoCandidateText(op.text));
        const applied = applyEchoOps(filteredOps);
        const changed = [...applied.added, ...applied.superseded];
        distillerStatus = { lastRunAt: new Date().toISOString(), lastStatus: 'ok', lastError: null };
        if (changed.length > 0 && !p.signal?.aborted) {
          opts.onDistillEvent?.('info', `记忆提炼完成，新增/更新 ${changed.length} 条长期记忆`);
          p.onMemoryAdded?.(changed);
        }
      } catch (err) {
        if (!p.signal?.aborted) {
          const msg = err instanceof Error ? err.message : String(err);
          distillerStatus = { lastRunAt: new Date().toISOString(), lastStatus: 'error', lastError: msg };
          opts.onDistillEvent?.('error', `后台记忆提炼异常：${msg.slice(0, 180)}`);
          console.error('[memory:distill]', msg);
        }
      }
    },

    // L1: Rolling Summary & Session Context
    getSessionContext,
    compactSessionIfNeeded,

    // L2: Scoped Capsules
    listCapsules,
    upsertCapsule,
    deleteCapsule,
    getScopedMemories,

    // L3: Episodic Memory
    recordEpisode,
    listEpisodes,
    getEpisode,
    deleteEpisode,

    // L4: Canvas & Codeg Archive + Async Embeddings
    indexCanvasArtifact,
    indexCodegOutcome,
    async flushEmbeddings(): Promise<void> {
      if (pendingEmbeds.size === 0) return;
      await Promise.allSettled(Array.from(pendingEmbeds));
    },

    // L5: Active Recall Tools, Sleep Consolidation & Cross-Engine Context Facade
    toolMemorySearch,
    toolMemoryReadEpisode,
    runSleepConsolidation,
    exportScopedContextForExternalAgent,

    close() {
      closed = true;
      embedAbort.abort();
      for (const s of allPreparedStatements) {
        try { s.finalize(); } catch { /* ignore */ }
      }
    },
  };
}

export type MemoryManager = ReturnType<typeof createMemoryManager>;
