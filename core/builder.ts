import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, type FSWatcher } from 'node:fs';
import { dirname, extname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { atomicWriteFile, type WorkspacePaths } from './store';

export type BuildStatus = 'idle' | 'building' | 'ok' | 'error';
export type BuildReason = 'boot' | 'turn' | 'external' | 'rollback';

export interface QuarantinedModuleInfo {
  filePath: string;
  error: string;
}

export interface BuildResult {
  ok: boolean;
  error?: string;
  buildVersion: number;
  durationMs?: number;
  quarantinedModules?: QuarantinedModuleInfo[];
}

export interface BuildOptions {
  allowQuarantine?: boolean;
}

export interface BuilderCallbacks {
  isInternalBusy: () => boolean;
  onStatus: (p: { status: BuildStatus; error?: string | null; buildVersion: number; quarantinedModules: QuarantinedModuleInfo[] }) => void;
  onSwap: (p: { buildVersion: number; reason: BuildReason }) => void;
  onExternalStable: () => void;
  onBrainsChanged?: () => void;
  onEvent?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const IS_WIN = process.platform === 'win32';
const CMD_TIMEOUT_MS = 60_000;

const TOOL_ENTRYPOINTS: Record<'tsc' | 'tailwindcss', string[]> = {
  tsc: ['typescript', 'bin', 'tsc'],
  tailwindcss: ['@tailwindcss', 'cli', 'dist', 'index.mjs'],
};

const resolveToolCmd = (paths: WorkspacePaths, name: 'tsc' | 'tailwindcss'): string[] => {
  const relEntry = TOOL_ENTRYPOINTS[name];
  for (const base of [paths.workspaceDir, paths.repoRoot]) {
    const jsEntry = join(base, 'node_modules', ...relEntry);
    if (existsSync(jsEntry)) return [process.execPath, jsEntry];
  }
  const exe = IS_WIN ? `${name}.exe` : name;
  for (const base of [paths.workspaceDir, paths.repoRoot]) {
    const p = join(base, 'node_modules', '.bin', exe);
    if (existsSync(p)) return [p];
  }
  return [exe];
};

async function renameRetry(src: string, dest: string) {
  for (let i = 0; i < 6; i++) {
    try { renameSync(src, dest); return; }
    catch (e) {
      if (i === 5) throw e;
      await Bun.sleep(30 * (i + 1));
    }
  }
}

async function runCmd(cmd: string[], cwd: string) {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch { /* ignore */ }
  }, CMD_TIMEOUT_MS);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const output = [out.trim(), err.trim()].filter(Boolean).join('\n');
  if (timedOut) return { ok: false, output: output ? `${output}\n命令执行超时` : '命令执行超时' };
  return { ok: code === 0, output };
}

function copyDirTree(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.isSymbolicLink() || ent.name === 'node_modules') continue;
    const src = join(srcDir, ent.name);
    const dest = join(destDir, ent.name);
    if (ent.isDirectory()) copyDirTree(src, dest);
    else if (ent.isFile()) copyFileSync(src, dest);
  }
}

function normalizeToGrowRel(rawPath: string, paths: WorkspacePaths): string | null {
  const cleaned = rawPath.trim().replace(/^file:\/\//i, '').replace(/^\/([a-zA-Z]:)/, '$1').replace(/\\/g, '/');
  if (!cleaned) return null;
  const growNorm = paths.growDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const cmpPath = IS_WIN ? cleaned.toLowerCase() : cleaned;
  const cmpGrow = IS_WIN ? growNorm.toLowerCase() : growNorm;

  if (cmpPath.startsWith(`${cmpGrow}/`)) {
    return cleaned.slice(growNorm.length + 1);
  }
  const growMarker = cmpPath.lastIndexOf('/grow/');
  if (growMarker >= 0) return cleaned.slice(growMarker + '/grow/'.length);
  if (cmpPath.startsWith('grow/')) return cleaned.slice('grow/'.length);
  if (cmpPath.startsWith('ui/src/') || cmpPath.startsWith('brains/')) return cleaned;

  try {
    const abs = resolve(paths.repoRoot, cleaned);
    const rel = relative(paths.growDir, abs).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !rel.startsWith('/')) return rel;
  } catch { /* ignore */ }
  return null;
}

function analyzeBrokenModules(errorOutputs: string[], paths: WorkspacePaths): {
  canQuarantine: boolean;
  moduleErrors: Map<string, string[]>;
} {
  const moduleErrors = new Map<string, string[]>();
  const nonModuleFiles = new Set<string>();
  const combined = errorOutputs.filter(Boolean).join('\n');
  const lines = combined.split(/\r?\n/);

  const recordHit = (rawFile: string, lineText: string) => {
    const rel = normalizeToGrowRel(rawFile, paths);
    if (!rel) return;
    const low = rel.toLowerCase();
    if (low.startsWith('ui/src/modules/') && low !== 'ui/src/modules/registry.ts') {
      const list = moduleErrors.get(rel) ?? [];
      if (list.length < 4) list.push(lineText.trim());
      moduleErrors.set(rel, list);
    } else {
      nonModuleFiles.add(rel);
    }
  };

  for (const line of lines) {
    // tsc / BAIJING_UI format: path/to/file.tsx(12,5): error TS2322: ...
    const tscMatch = /^\s*([^\r\n]+?\.(?:tsx?|jsx?|mjs|cjs))\((\d+),(\d+)\):\s*error\b/i.exec(line);
    if (tscMatch) {
      recordHit(tscMatch[1]!, line);
      continue;
    }
    // Bun.build / generic format: path/to/file.tsx:12:5: ... or "at path/to/file.tsx:12:5"
    const bunMatch = /(?:^|\bat\s+|\bin\s+)([a-zA-Z]:[^\r\n:*?"<>|]+?\.(?:tsx?|jsx?|mjs|cjs)|[^\s:*?"<>|]+?\.(?:tsx?|jsx?|mjs|cjs))(?::\d+(?::\d+)?)?/i.exec(line);
    if (bunMatch && !line.trim().startsWith('[')) {
      recordHit(bunMatch[1]!, line);
    }
  }

  if (moduleErrors.size === 0) return { canQuarantine: false, moduleErrors };
  for (const nf of nonModuleFiles) {
    // Allow cascading import errors in registry.ts only; any shell/core UI error aborts quarantine
    if (nf.toLowerCase() !== 'ui/src/modules/registry.ts') {
      return { canQuarantine: false, moduleErrors };
    }
  }
  return { canQuarantine: true, moduleErrors };
}

function collectRegistryNamedExports(registrySource: string, targetModRelFromModulesDir: string): string[] {
  const stem = targetModRelFromModulesDir.replace(/\.(?:tsx?|jsx?)$/i, '');
  const stemNoIndex = stem.endsWith('/index') ? stem.slice(0, -'/index'.length) : stem;
  const targets = new Set([`./${stem}`, `./${targetModRelFromModulesDir}`, `./${stemNoIndex}`]);
  const named = new Set<string>();

  const importRe = /\b(?:import|export)\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]+)\}\s+from\s*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(registrySource)) !== null) {
    const spec = m[2]!.trim();
    if (!targets.has(spec)) continue;
    for (const part of m[1]!.split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      const exportedName = cleaned.split(/\s+as\s+/i)[0]?.trim();
      if (exportedName && /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(exportedName)) {
        named.add(exportedName);
      }
    }
  }
  return Array.from(named);
}

function findRegistryImportedEntryForDir(registrySource: string, subDirName: string, shadowModulesDir: string): string | null {
  const specRe = /['"](\.\/[^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = specRe.exec(registrySource)) !== null) {
    const spec = m[1]!;
    if (!spec.startsWith(`./${subDirName}/`) && spec !== `./${subDirName}`) continue;
    const relNoDot = spec.slice(2);
    const candidates = [relNoDot, `${relNoDot}.tsx`, `${relNoDot}.ts`, `${relNoDot}/index.tsx`, `${relNoDot}/index.ts`];
    for (const c of candidates) {
      if (existsSync(join(shadowModulesDir, ...c.split('/')))) return c;
    }
  }
  return null;
}

function generateQuarantineStubSource(growFilePath: string, errorSummary: string, depthFromModulesDir: number, namedExports: string[]): string {
  const regImport = depthFromModulesDir === 0 ? './registry' : `${'../'.repeat(depthFromModulesDir)}registry`;
  const modulePath = growFilePath.replace(/^grow\/ui\/src\/modules\//, '');
  const title = modulePath.includes('/') ? modulePath.split('/')[0] : posix.basename(modulePath, extname(modulePath));
  const extraExports = namedExports
    .filter((n) => n !== 'QuarantinedModule' && n !== 'default')
    .map((n) => `export const ${n} = QuarantinedModule;`)
    .join('\n');

  return `import React from 'react';
import type { CanvasModuleProps } from ${JSON.stringify(regImport)};

const QUARANTINE_FILE = ${JSON.stringify(growFilePath)};
const QUARANTINE_TITLE = ${JSON.stringify(title)};
const QUARANTINE_ERROR = ${JSON.stringify(errorSummary.slice(0, 800))};

async function rollbackLatestSnapshot() {
  const token = document.querySelector<HTMLMetaElement>('meta[name="dabaike-token"]')?.content.trim()
    || sessionStorage.getItem('dabaike:token')?.trim();
  if (!token) throw new Error('本机会话已失效，请重新打开白境画布');
  const response = await fetch('/api/snapshots/rollback-latest', {
    method: 'POST',
    mode: 'same-origin',
    redirect: 'error',
    headers: { 'X-Dabaike-Token': token },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok !== true) {
    throw new Error(payload?.error || '无法回退快照（HTTP ' + response.status + '）');
  }
  if (payload.build?.ok === false) throw new Error(payload.build.error || '快照已恢复，画布编译失败');
  if (payload.build?.ok !== true) throw new Error('内核未返回画布编译结果');
  if (Array.isArray(payload.build?.quarantinedModules) && payload.build.quarantinedModules.length > 0) {
    throw new Error('已恢复全工作区源码快照，但该版本仍有 ' + payload.build.quarantinedModules.length + ' 个异常模块被隔离，请前往「快照」抽屉选择更早的稳定版本');
  }
}

export function QuarantinedModule(props: CanvasModuleProps) {
  const { onAskAI, onRollbackLastSnapshot } = props as CanvasModuleProps & { onRollbackLastSnapshot?: () => Promise<void> };
  const [status, setStatus] = React.useState<'idle' | 'pending' | 'done'>('idle');
  const [error, setError] = React.useState('');
  const pending = React.useRef(false);

  async function rollback() {
    if (pending.current) return;
    pending.current = true;
    setStatus('pending');
    setError('');
    try {
      await (onRollbackLastSnapshot ?? rollbackLatestSnapshot)();
      setStatus('done');
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : String(err || '回退失败'));
      setStatus('idle');
    } finally {
      pending.current = false;
    }
  }

  return (
    <section
      aria-label="组件隔离提示"
      aria-busy={status === 'pending'}
      className="flex h-full min-w-0 flex-col gap-3 overflow-auto rounded-xl border border-[var(--card-border-rest)] bg-[var(--surface-card)] p-4 text-[var(--text-primary)]"
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="space-y-1">
        <h3 className="break-words text-sm font-semibold">{QUARANTINE_TITLE}</h3>
        <p className="text-xs text-[var(--text-secondary)]">该模块编译异常，已自动隔离保护</p>
      </div>
      <pre tabIndex={0} className="max-h-32 shrink-0 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--surface-secondary)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">{QUARANTINE_ERROR}</pre>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={status === 'pending'}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => void rollback()}
          className="rounded-lg bg-[var(--text-primary)] px-3 py-1.5 text-xs font-medium text-[var(--surface-card)] hover:opacity-85 disabled:opacity-60"
        >
          {status === 'pending' ? '正在回退…' : '一键回退上一版'}
        </button>
        {onAskAI ? (
          <button
            type="button"
            disabled={status === 'pending'}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => onAskAI(\`请帮我修复被自动隔离的模块 \${QUARANTINE_FILE}，报错如下：\\n\${QUARANTINE_ERROR}\`)}
            className="rounded-lg border border-[var(--card-border-rest)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-secondary)] disabled:opacity-60"
          >
            让 AI 修复
          </button>
        ) : null}
      </div>
      {error ? <p role="alert" className="break-words text-xs text-[var(--text-primary)]">回退失败：{error}</p> : null}
      {status === 'done' ? <p role="status" className="text-xs text-[var(--text-secondary)]">已回退</p> : null}
    </section>
  );
}

export default QuarantinedModule;
${extraExports}
`;
}

export interface SelfGrownScanResult {
  ok: boolean;
  errors: string[];
  output: string;
  warnings: string[];
}

function stripCommentsPreserveLines(source: string): string {
  const len = source.length;
  const out: string[] = new Array(len);
  let mode: 'code' | 'single' | 'double' | 'template' | 'line_comment' | 'block_comment' = 'code';
  let braceDepth = 0;
  const templateBraceStack: number[] = [];

  for (let i = 0; i < len; i++) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1] : '';

    if (mode === 'code') {
      if (ch === '/' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 1;
        mode = 'line_comment';
      } else if (ch === '/' && next === '*') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 1;
        mode = 'block_comment';
      } else if (ch === "'") {
        out[i] = ch;
        mode = 'single';
      } else if (ch === '"') {
        out[i] = ch;
        mode = 'double';
      } else if (ch === '`') {
        out[i] = ch;
        mode = 'template';
      } else if (ch === '{') {
        braceDepth += 1;
        out[i] = ch;
      } else if (ch === '}') {
        out[i] = ch;
        if (templateBraceStack.length > 0 && braceDepth === templateBraceStack[templateBraceStack.length - 1]) {
          templateBraceStack.pop();
          mode = 'template';
        } else if (braceDepth > 0) {
          braceDepth -= 1;
        }
      } else {
        out[i] = ch;
      }
    } else if (mode === 'single' || mode === 'double') {
      out[i] = ch;
      if (ch === '\\' && i + 1 < len) {
        out[i + 1] = source[i + 1]!;
        i += 1;
      } else if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"') || ch === '\n' || ch === '\r') {
        mode = 'code';
      }
    } else if (mode === 'template') {
      out[i] = ch;
      if (ch === '\\' && i + 1 < len) {
        out[i + 1] = source[i + 1]!;
        i += 1;
      } else if (ch === '$' && next === '{') {
        out[i + 1] = '{';
        i += 1;
        templateBraceStack.push(braceDepth);
        mode = 'code';
      } else if (ch === '`') {
        mode = 'code';
      }
    } else if (mode === 'line_comment') {
      if (ch === '\n' || ch === '\r') {
        out[i] = ch;
        mode = 'code';
      } else {
        out[i] = ' ';
      }
    } else {
      if (ch === '*' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 1;
        mode = 'code';
      } else if (ch === '\n' || ch === '\r') {
        out[i] = ch;
      } else {
        out[i] = ' ';
      }
    }
  }
  return out.join('');
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts: readonly number[], index: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid]! <= index) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, lo);
}

function extractStringArrayLiterals(block: string, fieldName: 'collections' | 'kvKeys'): string[] {
  const re = new RegExp(`\\b${fieldName}\\s*:\\s*\\[([\\s\\S]*?)\\]`, 'g');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    const arrBody = m[1]!;
    const itemRe = /(['"`])([^'"`\r\n]+)\1/g;
    let im: RegExpExecArray | null;
    while ((im = itemRe.exec(arrBody)) !== null) {
      const val = im[2]!.trim();
      if (val) out.push(val);
    }
  }
  return out;
}

function parseRegistryDeclarations(registryCleanSource: string): Map<string, { collections: Set<string>; kvKeys: Set<string> }> {
  const result = new Map<string, { collections: Set<string>; kvKeys: Set<string> }>();
  const toUnitKey = (modRelPath: string): string | null => {
    const norm = modRelPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const first = norm.split('/')[0]?.trim();
    if (!first) return null;
    const stem = first.replace(/\.(?:tsx?|jsx?)$/i, '');
    if (!stem || stem.toLowerCase() === 'registry' || stem.toLowerCase() === 'codeg') return null;
    return stem;
  };

  const identToUnit = new Map<string, string>();
  const staticImportRe = /\bimport\s+(?:type\s+)?([\w$*\s{},]+?)\s+from\s+(['"])(\.\/[^'"\r\n]+)\2/g;
  let im: RegExpExecArray | null;
  while ((im = staticImportRe.exec(registryCleanSource)) !== null) {
    const unit = toUnitKey(im[3]!);
    if (!unit) continue;
    const clause = im[1]!;
    const braceIdx = clause.indexOf('{');
    const defaultPart = (braceIdx >= 0 ? clause.slice(0, braceIdx) : clause).replace(/,/g, '').trim();
    if (defaultPart && /^[A-Za-z_$][\w$]*$/.test(defaultPart)) {
      identToUnit.set(defaultPart, unit);
    }
    if (braceIdx >= 0) {
      const closeIdx = clause.indexOf('}', braceIdx);
      const inner = closeIdx > braceIdx ? clause.slice(braceIdx + 1, closeIdx) : '';
      for (const part of inner.split(',')) {
        const cleaned = part.trim().replace(/^type\s+/, '');
        if (!cleaned) continue;
        const segments = cleaned.split(/\s+as\s+/i);
        const localName = (segments[1] ?? segments[0])?.trim();
        if (localName && /^[A-Za-z_$][\w$]*$/.test(localName)) {
          identToUnit.set(localName, unit);
        }
      }
    }
  }

  const modulesDeclMatch = /\bexport\s+const\s+modules\b[^=]*=\s*\[/.exec(registryCleanSource);
  if (!modulesDeclMatch) return result;

  let idx = modulesDeclMatch.index + modulesDeclMatch[0].length;
  let bracketDepth = 1;
  let braceDepth = 0;
  let entryStart = -1;
  const entryBlocks: string[] = [];

  for (; idx < registryCleanSource.length && bracketDepth > 0; idx++) {
    const ch = registryCleanSource[idx]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      idx += 1;
      for (; idx < registryCleanSource.length; idx++) {
        if (registryCleanSource[idx] === '\\') { idx += 1; continue; }
        if (registryCleanSource[idx] === quote) break;
      }
      continue;
    }
    if (braceDepth === 0) {
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']') {
        bracketDepth -= 1;
        if (bracketDepth === 0) break;
      } else if (ch === '{' && bracketDepth === 1) {
        braceDepth = 1;
        entryStart = idx;
      }
    } else {
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') {
        braceDepth -= 1;
        if (braceDepth === 0 && entryStart >= 0) {
          entryBlocks.push(registryCleanSource.slice(entryStart, idx + 1));
          entryStart = -1;
        }
      }
    }
  }

  for (const block of entryBlocks) {
    let unit: string | null = null;
    const fpMatch = /\bfilePath\s*:\s*(['"`])([^'"`\r\n]+)\1/.exec(block);
    if (fpMatch) {
      const fp = fpMatch[2]!.replace(/\\/g, '/');
      const modIdx = fp.toLowerCase().lastIndexOf('modules/');
      if (modIdx >= 0) unit = toUnitKey(fp.slice(modIdx + 'modules/'.length));
      else unit = toUnitKey(fp);
    }
    if (!unit) {
      const loaderMatch = /\bimport\s*\(\s*(['"`])(\.\/[^'"`\r\n]+)\1\s*\)/.exec(block);
      if (loaderMatch) unit = toUnitKey(loaderMatch[2]!);
    }
    if (!unit) {
      const compMatch = /\bcomponent\s*:\s*([A-Za-z_$][\w$]*)/.exec(block);
      if (compMatch) unit = identToUnit.get(compMatch[1]!) ?? null;
    }
    if (!unit) continue;

    const existing = result.get(unit) ?? { collections: new Set<string>(), kvKeys: new Set<string>() };
    for (const c of extractStringArrayLiterals(block, 'collections')) existing.collections.add(c);
    for (const k of extractStringArrayLiterals(block, 'kvKeys')) existing.kvKeys.add(k);
    result.set(unit, existing);
  }

  return result;
}

/**
 * 针对自生长模块 ui/src/modules/** 的毫秒级审美与契约静态门禁。
 * 跳过 registry.ts 与内置 codeg/ 子目录（不触碰 components/liquid-glass/ 引擎区）。
 */
export function scanSelfGrownModules(uiRoot: string, skipRelFromModules?: ReadonlySet<string>): SelfGrownScanResult {
  const modulesDir = resolve(uiRoot, 'src', 'modules');
  if (!existsSync(modulesDir)) {
    return { ok: true, errors: [], output: '', warnings: [] };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const usageByUnit = new Map<string, { collections: Set<string>; kvKeys: Set<string> }>();

  const MSG_TRANSITION_ALL =
    '禁止使用 transition: all / transition-all，请改用 @/lib/glass 液态玻璃组件或仅对 transform/opacity 做精确过渡';
  const MSG_NATIVE_SELECT =
    '禁止在自生长模块中使用原生 <select>，请改用 @/lib/glass 中的 GlassSelect 组件以保证统一液态玻璃质感';

  const scanFile = (fullFilePath: string, relFromModules: string) => {
    let raw: string;
    try {
      raw = readFileSync(fullFilePath, 'utf8');
    } catch {
      return;
    }
    const clean = stripCommentsPreserveLines(raw);
    const lineStarts = buildLineStarts(clean);
    const relParts = relFromModules.split('/');
    const ownSubdir = relParts.length > 1 ? relParts[0]! : null;
    const unitKey = ownSubdir ?? relParts[0]!.replace(/\.(?:tsx?|jsx?)$/i, '');
    const emitted = new Set<string>();

    const pushViolation = (index: number, ruleKey: string, message: string) => {
      const lineNo = lineNumberAt(lineStarts, index);
      const dedupeKey = `${lineNo}:${ruleKey}`;
      if (emitted.has(dedupeKey)) return;
      emitted.add(dedupeKey);
      errors.push(`${fullFilePath}(${lineNo},1): error BAIJING_UI: ${message}`);
    };

    // 1) 禁止 Tailwind transition-all 或 CSS / React inline style transition: all
    for (const re of [/\btransition-all\b/g, /\btransition\s*:\s*['"`]?\s*all\b/gi]) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(clean)) !== null) {
        pushViolation(m.index, 'transition-all', MSG_TRANSITION_ALL);
      }
    }

    // 2) 禁止原生 <select> 标签（仅匹配小写原生 HTML/JSX 标签，不误伤 GlassSelect）
    const selectRe = /<select(?:[\s>/]|$)/g;
    let sm: RegExpExecArray | null;
    while ((sm = selectRe.exec(clean)) !== null) {
      pushViolation(sm.index, 'native-select', MSG_NATIVE_SELECT);
    }

    // 3) 禁止跨独立模块直接相对 import（允许同一子目录内部相对导入及导入 ./registry）
    const checkModuleSpec = (spec: string, specIndex: number) => {
      const trimmed = spec.trim();
      if (!trimmed) return;
      if (trimmed.startsWith('./') || trimmed.startsWith('../')) {
        const targetAbs = resolve(dirname(fullFilePath), trimmed);
        const targetRel = relative(modulesDir, targetAbs).replace(/\\/g, '/');
        if (!targetRel || targetRel.startsWith('..') || targetRel.startsWith('/') || /^[a-zA-Z]:/.test(targetRel)) {
          // 指向 modules/ 之外（如 ../lib/useKV），合法
          return;
        }
        const targetNoExt = targetRel.replace(/\.(?:tsx?|jsx?|mjs|cjs)$/i, '');
        if (targetNoExt.toLowerCase() === 'registry') return;
        if (posix.basename(targetRel).includes('.quarantine-')) return;
        if (ownSubdir && (targetRel === ownSubdir || targetRel.startsWith(`${ownSubdir}/`))) {
          // 同一模块子目录内部相对导入，完全允许
          return;
        }
        pushViolation(
          specIndex,
          `cross-import:${trimmed}`,
          `禁止跨独立模块直接相对 import "${trimmed}"，请改用 @/lib/bus 事件总线解耦`
        );
      } else if (trimmed.startsWith('@/modules/')) {
        const targetRel = trimmed.slice('@/modules/'.length).replace(/\\/g, '/');
        const targetNoExt = targetRel.replace(/\.(?:tsx?|jsx?|mjs|cjs)$/i, '');
        if (!targetNoExt || targetNoExt.toLowerCase() === 'registry') return;
        if (ownSubdir && (targetRel === ownSubdir || targetRel.startsWith(`${ownSubdir}/`))) return;
        pushViolation(
          specIndex,
          `cross-import:${trimmed}`,
          `禁止跨独立模块直接 import "${trimmed}"，请改用 @/lib/bus 事件总线解耦`
        );
      }
    };

    const importPatterns = [
      /\b(?:import|export)\s+(?:type\s+)?(?:[\w$*\s{},]+?\s+from\s+)(['"])([^'"\r\n]+)\1/g,
      /\bimport\s+(['"])([^'"\r\n]+)\1/g,
      /\bimport\s*\(\s*(['"`])([^'"`\r\n${}]+)\1\s*\)/g,
    ];
    for (const re of importPatterns) {
      let im: RegExpExecArray | null;
      while ((im = re.exec(clean)) !== null) {
        const spec = im[2]!;
        const offset = im[0].lastIndexOf(spec);
        checkModuleSpec(spec, im.index + Math.max(0, offset));
      }
    }

    // 收集 useCollection / useKV 调用，供 registry.ts 非阻断元数据提醒
    if (!posix.basename(relFromModules).includes('.quarantine-')) {
      const unitUsage = usageByUnit.get(unitKey) ?? { collections: new Set<string>(), kvKeys: new Set<string>() };
      const colRe = /\buseCollection\s*(?:<[^>]*>)?\s*\(\s*(['"`])([a-zA-Z][a-zA-Z0-9_-]*)\1/g;
      let cm: RegExpExecArray | null;
      while ((cm = colRe.exec(clean)) !== null) {
        unitUsage.collections.add(cm[2]!);
      }
      const kvRe = /\buseKV\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`\r\n]+)\1/g;
      let km: RegExpExecArray | null;
      while ((km = kvRe.exec(clean)) !== null) {
        const key = km[2]!.trim();
        if (key) unitUsage.kvKeys.add(key);
      }
      if (unitUsage.collections.size > 0 || unitUsage.kvKeys.size > 0) {
        usageByUnit.set(unitKey, unitUsage);
      }
    }
  };

  const walk = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.isSymbolicLink() || ent.name === 'node_modules') continue;
      if (depth === 0 && ent.isDirectory() && ent.name.toLowerCase() === 'codeg') continue;
      if (depth === 0 && ent.isFile() && ent.name.toLowerCase() === 'registry.ts') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs, depth + 1);
      } else if (ent.isFile() && /\.tsx?$/i.test(ent.name) && !/\.(?:test|spec)\.tsx?$/i.test(ent.name)) {
        if (ent.name.includes('.quarantine-')) continue;
        const rel = relative(modulesDir, abs).replace(/\\/g, '/');
        if (skipRelFromModules?.has(rel)) continue;
        scanFile(abs, rel);
      }
    }
  };

  walk(modulesDir, 0);

  const registryPath = join(modulesDir, 'registry.ts');
  if (usageByUnit.size > 0 && existsSync(registryPath)) {
    try {
      const regRaw = readFileSync(registryPath, 'utf8');
      const regClean = stripCommentsPreserveLines(regRaw);
      const declaredByUnit = parseRegistryDeclarations(regClean);
      for (const [unitKey, used] of usageByUnit) {
        const declared = declaredByUnit.get(unitKey);
        if (!declared) continue;
        for (const col of used.collections) {
          if (!declared.collections.has(col)) {
            warnings.push(`模块 ${unitKey} 调用了 useCollection('${col}')，但未在 registry.ts 的 collections 中声明`);
          }
        }
        for (const kv of used.kvKeys) {
          if (!declared.kvKeys.has(kv)) {
            warnings.push(`模块 ${unitKey} 调用了 useKV('${kv}')，但未在 registry.ts 的 kvKeys 中声明`);
          }
        }
      }
    } catch {
      // 非阻断校验永不拖垮主编译流程
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    output: errors.join('\n'),
    warnings,
  };
}

const nmTsPathsCache = new Map<string, Record<string, string[]>>();

function extractExportTypesTarget(val: unknown): string | null {
  if (typeof val === 'string') {
    return /\.(?:d\.[cm]?ts|tsx?)$/i.test(val) ? val : null;
  }
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  const rec = val as Record<string, unknown>;
  if ('types' in rec) {
    const direct = typeof rec.types === 'string' ? rec.types : extractExportTypesTarget(rec.types);
    if (direct) return direct;
  }
  for (const key of ['import', 'browser', 'default', 'development', 'node', 'require']) {
    if (key in rec) {
      const hit = extractExportTypesTarget(rec[key]);
      if (hit) return hit;
    }
  }
  for (const nested of Object.values(rec)) {
    const hit = extractExportTypesTarget(nested);
    if (hit) return hit;
  }
  return null;
}

/**
 * 当工作区位于外部目录/跨盘且无本地 node_modules 时，从 nmDir 提取依赖包的类型入口与 exports 子路径映射，
 * 供临时 tsconfig.grow.json / tsconfig.quarantine.json 的 compilerOptions.paths 精确解析。
 */
function getExternalNodeModulesTsPaths(nmDir: string): Record<string, string[]> {
  const nmNorm = resolve(nmDir).replace(/\\/g, '/').replace(/\/+$/, '');
  const cached = nmTsPathsCache.get(nmNorm);
  if (cached) return cached;

  const mapped: Record<string, string[]> = {};
  if (!existsSync(nmDir)) return mapped;

  const inspectPkg = (pkgName: string, pkgDirAbs: string) => {
    const pkgJsonPath = join(pkgDirAbs, 'package.json');
    if (!existsSync(pkgJsonPath)) return;
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as Record<string, unknown>;
    } catch {
      return;
    }
    const pkgDirNorm = pkgDirAbs.replace(/\\/g, '/').replace(/\/+$/, '');

    const rawTypes = typeof pkg.types === 'string' ? pkg.types.trim() : typeof pkg.typings === 'string' ? pkg.typings.trim() : '';
    if (rawTypes) {
      const cleanRel = rawTypes.replace(/^\.\//, '');
      if (cleanRel) mapped[pkgName] = [`${pkgDirNorm}/${cleanRel}`];
    }

    const exportsField = pkg.exports;
    if (typeof exportsField === 'string') {
      const t = extractExportTypesTarget(exportsField);
      if (t && t.startsWith('./')) {
        mapped[pkgName] = [`${pkgDirNorm}/${t.slice(2)}`];
      }
    } else if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
      for (const [subKey, subVal] of Object.entries(exportsField as Record<string, unknown>)) {
        const targetRel = extractExportTypesTarget(subVal);
        if (!targetRel || !targetRel.startsWith('./')) continue;
        // TypeScript paths pattern 最多允许单个 '*' 通配符
        const starCount = (subKey.match(/\*/g) ?? []).length;
        if (starCount > 1) continue;
        const absTarget = `${pkgDirNorm}/${targetRel.slice(2)}`;
        if (subKey === '.') {
          mapped[pkgName] = [absTarget];
        } else if (subKey.startsWith('./')) {
          const fullKey = `${pkgName}/${subKey.slice(2)}`;
          mapped[fullKey] = [absTarget];
        }
      }
    }
  };

  try {
    for (const ent of readdirSync(nmDir, { withFileTypes: true })) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      if (ent.name.startsWith('.') || ent.name === '@types') continue;
      const topAbs = join(nmDir, ent.name);
      if (ent.name.startsWith('@')) {
        let scopedEntries;
        try {
          scopedEntries = readdirSync(topAbs, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of scopedEntries) {
          if (!sub.isDirectory() && !sub.isSymbolicLink()) continue;
          inspectPkg(`${ent.name}/${sub.name}`, join(topAbs, sub.name));
        }
      } else {
        inspectPkg(ent.name, topAbs);
      }
    }

    // 映射 @types/*（例如 react / react/* -> @types/react / @types/react/*，react-dom/client -> @types/react-dom/client）
    const typesRoot = join(nmDir, '@types');
    if (existsSync(typesRoot)) {
      for (const ent of readdirSync(typesRoot, { withFileTypes: true })) {
        if ((!ent.isDirectory() && !ent.isSymbolicLink()) || ent.name.startsWith('.')) continue;
        const realPkg = ent.name.includes('__')
          ? `@${ent.name.replace('__', '/')}`
          : ent.name;
        const typeDirNorm = `${nmNorm}/@types/${ent.name}`;
        if (!mapped[realPkg]) {
          mapped[realPkg] = [typeDirNorm];
        }
        if (!mapped[`${realPkg}/*`]) {
          mapped[`${realPkg}/*`] = [`${typeDirNorm}/*`];
        }
      }
    }
  } catch {
    // Best-effort scan
  }

  mapped['*'] = [`${nmNorm}/@types/*`, `${nmNorm}/*`];
  nmTsPathsCache.set(nmNorm, mapped);
  return mapped;
}

const BOOT_STAMP = '.boot.sha256';

// The stamp travels with the shadow directory, never with an unrelated build or rollback.
function fingerprint(files: string[], dependencies: string[] = [], base = ''): string {
  const hash = new Bun.CryptoHasher('sha256');
  function visit(file: string, metadata: boolean) {
    const stat = lstatSync(file, { bigint: true });
    hash.update(JSON.stringify(base ? relative(base, file) : file));
    if (stat.isDirectory()) {
      hash.update('D');
      for (const name of readdirSync(file).sort()) visit(join(file, name), metadata);
    } else if (!stat.isFile()) {
      throw new Error('无法核实链接或特殊文件');
    } else if (metadata) {
      // Reopening thousands of installed files dominates cold starts on Windows.
      if (!stat.dev || !stat.ino || !stat.ctimeNs || !stat.mtimeNs) throw new Error('无法核实依赖文件标识');
      hash.update(`M${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs};`);
    } else {
      const bytes = readFileSync(file);
      hash.update(`F${bytes.length}:`).update(bytes);
    }
  }
  for (const file of files) visit(file, false);
  for (const file of dependencies) visit(file, true);
  return hash.digest('hex');
}

function bootInputs(paths: WorkspacePaths, nmDir: string): string {
  const ui = join(paths.growDir, 'ui');
  const css = join(ui, 'src', 'styles.css');
  const files = [import.meta.path, ui, join(paths.growDir, 'brains')];
  if (resolveToolCmd(paths, 'tsc')[1] !== join(nmDir, ...TOOL_ENTRYPOINTS.tsc)
    || (existsSync(css) && resolveToolCmd(paths, 'tailwindcss')[1] !== join(nmDir, ...TOOL_ENTRYPOINTS.tailwindcss))) {
    throw new Error('编译工具不在当前依赖目录');
  }
  for (const dir of new Set([paths.workspaceDir, paths.repoRoot, paths.growDir])) {
    if (!lstatSync(dir).isDirectory()) throw new Error('无法核实工作区目录');
    for (const name of readdirSync(dir).sort()) {
      if (/^\.env(?:\.|$)/i.test(name)) throw new Error('存在额外环境配置');
      if (/^(?:package\.json|bun\.lockb?|bunfig\.toml|tsconfig.*\.json|jsconfig\.json|\.gitignore|\.ignore|\.browserslistrc)$/i.test(name)) files.push(join(dir, name));
    }
  }
  const config: unknown = JSON.parse(readFileSync(join(paths.repoRoot, 'tsconfig.json'), 'utf8'));
  if (!config || typeof config !== 'object' || 'extends' in config || 'references' in config) throw new Error('编译配置引用了额外输入');
  if (existsSync(join(paths.growDir, 'node_modules'))) throw new Error('存在额外依赖目录');
  if (existsSync(css) && /@(?:import|source|config|plugin|reference)\b/i.test(readFileSync(css, 'utf8').replace(/@import\s+["']tailwindcss["']\s*;/g, ''))) {
    throw new Error('样式表有额外构建来源');
  }
  const digest = fingerprint(files, [process.execPath, nmDir]);
  return JSON.stringify([Bun.version, process.platform, process.arch, process.env.NODE_ENV, process.env.BROWSERSLIST, digest]);
}

function bootStamp(input: string, dir: string): string {
  const output = fingerprint([join(dir, 'index.html'), join(dir, 'assets')], [], dir);
  return new Bun.CryptoHasher('sha256').update(input).update(output).digest('hex');
}

function coversBuild(paths: WorkspacePaths, nmDir: string, inputs: string[]): boolean {
  const roots = [join(paths.growDir, 'ui'), join(paths.growDir, 'brains'), nmDir];
  const covered = (file: string) => roots.some(root => {
    const rel = relative(root, file);
    return !rel.startsWith('..') && !isAbsolute(rel);
  });
  const info: unknown = JSON.parse(readFileSync(paths.tsBuildInfoPath, 'utf8'));
  if (!info || typeof info !== 'object' || !('fileNames' in info) || !Array.isArray(info.fileNames)) return false;
  return inputs.length > 0 && inputs.every(f => covered(resolve(f))) && info.fileNames.length > 0
    && info.fileNames.every(f => typeof f === 'string' && covered(resolve(dirname(paths.tsBuildInfoPath), f)));
}

export function createBuilder(paths: WorkspacePaths, cb: BuilderCallbacks) {
  let buildStatus: BuildStatus = 'idle';
  let lastBuildError: string | null = null;
  let lastBuildDurationMs: number | null = null;
  let buildVersion = 0;
  let quarantinedModules: QuarantinedModuleInfo[] = [];
  let buildChain: Promise<void> = Promise.resolve();
  let watchers: FSWatcher[] = [];
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let brainsDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingExternal: { swappedAt: number; version: number } | null = null;
  let tmpSeq = 0;

  function makeBuildPlugins(uiRoot: string, useRepoNmFallback: boolean) {
    const uiSrcDir = join(uiRoot, 'src');
    return [{
      name: 'dabaike-ui-alias-and-node-modules',
      setup(bld: Parameters<NonNullable<Parameters<typeof Bun.build>[0]['plugins']>[number]['setup']>[0]) {
        bld.onResolve({ filter: /^@\// }, (args) => {
          const subpath = args.path.slice(2);
          if (!subpath) return undefined;
          try {
            return { path: Bun.resolveSync(`./${subpath}`, uiSrcDir) };
          } catch {
            const direct = resolve(uiSrcDir, subpath);
            if (existsSync(direct)) return { path: direct };
            return undefined;
          }
        });
        if (useRepoNmFallback) {
          bld.onResolve({ filter: /^[^./\\]/ }, (args) => {
            if (args.path.startsWith('@/') || /^(?:node:|bun:|file:|[a-zA-Z]:)/.test(args.path)) return undefined;
            try {
              return { path: Bun.resolveSync(args.path, paths.repoRoot) };
            } catch {
              return undefined;
            }
          });
        }
      },
    }];
  }

  function formatBuildErr(err: unknown): string {
    if (err && typeof err === 'object' && 'errors' in err && Array.isArray((err as { errors?: unknown[] }).errors)) {
      const errs = (err as { errors: Array<{ message?: string; position?: { file?: string; line?: number; column?: number } | null }> }).errors;
      const details = errs.map((e) => {
        const loc = e?.position?.file ? `${e.position.file}:${e.position.line ?? 1}:${e.position.column ?? 1}: ` : '';
        return `${loc}${e?.message || String(e)}`;
      }).filter(Boolean).join('\n');
      if (details) return details;
    }
    return err instanceof Error ? err.message : String(err);
  }

  function formatBundleLogs(logs: ReadonlyArray<{ message?: string; position?: { file?: string; line?: number; column?: number } | null }>): string {
    return logs.map((l) => {
      const loc = l.position?.file ? `${l.position.file}:${l.position.line ?? 1}:${l.position.column ?? 1}: ` : '';
      return `${loc}${l.message || String(l)}`;
    }).join('\n');
  }

  async function compileUiTree(params: {
    uiRoot: string;
    assetsDir: string;
    checkCfgPath: string;
    incremental: boolean;
    nmDir: string;
    useRepoNmFallback: boolean;
    twTmpPath: string;
    trackInputs?: boolean;
    skipGuardRelPaths?: ReadonlySet<string>;
  }) {
    const entry = join(params.uiRoot, 'src', 'main.tsx');
    const cssIn = join(params.uiRoot, 'src', 'styles.css');
    const uiSrcGlob = join(params.uiRoot, 'src').replace(/\\/g, '/');
    const brainsGlob = join(paths.growDir, 'brains').replace(/\\/g, '/');

    const uiRootNorm = resolve(params.uiRoot).replace(/\\/g, '/').replace(/\/+$/, '');
    const nmParentNorm = resolve(dirname(params.nmDir)).replace(/\\/g, '/').replace(/\/+$/, '');
    const isUiUnderNmParent = (IS_WIN ? uiRootNorm.toLowerCase() : uiRootNorm).startsWith(
      `${IS_WIN ? nmParentNorm.toLowerCase() : nmParentNorm}/`
    );
    const externalNmPaths =
      params.useRepoNmFallback || !isUiUnderNmParent
        ? getExternalNodeModulesTsPaths(params.nmDir)
        : {};

    atomicWriteFile(params.checkCfgPath, JSON.stringify({
      extends: join(paths.repoRoot, 'tsconfig.json').replace(/\\/g, '/'),
      compilerOptions: {
        noEmit: true,
        baseUrl: params.uiRoot.replace(/\\/g, '/'),
        paths: {
          '@/*': ['./src/*'],
          ...externalNmPaths,
        },
        ...(params.incremental
          ? { incremental: true, tsBuildInfoFile: paths.tsBuildInfoPath.replace(/\\/g, '/') }
          : { incremental: false }),
        typeRoots: [join(params.nmDir, '@types').replace(/\\/g, '/')],
        types: ['bun'],
      },
      include: [`${uiSrcGlob}/**/*`, `${brainsGlob}/**/*`],
      exclude: ['**/*.test.ts', '**/*.test.tsx', '**/node_modules/**'],
    }));

    let twIn: string | null = null;
    if (existsSync(cssIn)) {
      twIn = cssIn;
      const needsRewrite = !existsSync(join(paths.workspaceDir, 'node_modules', 'tailwindcss')) || params.uiRoot !== join(paths.growDir, 'ui');
      if (needsRewrite) {
        twIn = params.twTmpPath;
        const twCss = join(params.nmDir, 'tailwindcss', 'index.css').replace(/\\/g, '/');
        const rewritten = readFileSync(cssIn, 'utf8').replace(
          /@import\s+["']tailwindcss["']\s*;/,
          () => `@import "${twCss}";\n@source "${uiSrcGlob}";`
        );
        atomicWriteFile(twIn, rewritten);
      }
    }

    const buildPlugins = makeBuildPlugins(params.uiRoot, params.useRepoNmFallback);
    const guardRes = scanSelfGrownModules(params.uiRoot, params.skipGuardRelPaths);
    const [tscRes, bundle, twRes] = await Promise.all([
      runCmd([...resolveToolCmd(paths, 'tsc'), '--noEmit', '-p', params.checkCfgPath], paths.repoRoot),
      Bun.build({
        entrypoints: [entry],
        outdir: params.assetsDir,
        target: 'browser',
        metafile: params.trackInputs ?? false,
        splitting: true,
        minify: true,
        sourcemap: 'external',
        define: {
          'process.env.NODE_ENV': JSON.stringify('production'),
        },
        naming: {
          entry: '[name].[ext]',
          chunk: 'chunk-[hash].[ext]',
          asset: '[name]-[hash].[ext]',
        },
        plugins: buildPlugins,
      }).catch((err) => ({ success: false as const, logs: [{ message: formatBuildErr(err) }] })),
      twIn ? runCmd([...resolveToolCmd(paths, 'tailwindcss'), '-i', twIn, '-o', join(params.assetsDir, 'styles.css'), '--minify'], params.uiRoot) : Promise.resolve({ ok: true, output: '' }),
    ]);

    return { tscRes, bundle, twRes, guardRes };
  }

  async function tryQuarantinedShadowBuild(
    moduleErrors: Map<string, string[]>,
    tmpDir: string,
    nmDir: string,
    useRepoNmFallback: boolean
  ): Promise<{ ok: true; quarantined: QuarantinedModuleInfo[] } | { ok: false }> {
    const shadowUiDir = join(tmpDir, 'shadow-ui');
    const shadowModulesDir = join(shadowUiDir, 'src', 'modules');
    const qAssetsDir = join(tmpDir, 'assets-q');
    mkdirSync(qAssetsDir, { recursive: true });
    copyDirTree(join(paths.growDir, 'ui'), shadowUiDir);

    const regPath = join(shadowModulesDir, 'registry.ts');
    const regSource = existsSync(regPath) ? readFileSync(regPath, 'utf8') : '';
    const quarantined: QuarantinedModuleInfo[] = [];
    const stubbedTargets = new Set<string>();
    const stubModule = (entryRel: string, growFilePath: string, summary: string) => {
      if (stubbedTargets.has(entryRel)) return;
      stubbedTargets.add(entryRel);
      const parts = entryRel.split('/');
      const entryPath = join(shadowModulesDir, ...parts);
      const named = collectRegistryNamedExports(regSource, entryRel);
      const source = generateQuarantineStubSource(growFilePath, summary, parts.length - 1, named);
      if (/\.tsx$/i.test(entryRel)) {
        atomicWriteFile(entryPath, source);
      } else {
        // Keep the registry path intact while giving the recovery component a JSX-capable extension.
        let seq = 0;
        let component: string;
        do {
          component = `${parts.at(-1)}.quarantine-${++seq}`;
        } while (existsSync(join(dirname(entryPath), `${component}.tsx`)));
        atomicWriteFile(join(dirname(entryPath), `${component}.tsx`), source);
        const specifier = JSON.stringify(`./${component}`);
        atomicWriteFile(entryPath, `export { default } from ${specifier};\nexport * from ${specifier};\n`);
      }
    };

    for (const [relFromGrow, errLines] of moduleErrors) {
      const relFromModules = relFromGrow.replace(/^ui\/src\/modules\//i, '');
      const summary = errLines.join('\n').slice(0, 600);
      const growFilePath = `grow/${relFromGrow}`;
      quarantined.push({ filePath: growFilePath, error: summary });

      const parts = relFromModules.split('/');
      const isDirectReactMod = parts.length === 1 && /\.(tsx?|jsx)$/i.test(relFromModules);
      if (isDirectReactMod) {
        stubModule(relFromModules, growFilePath, summary);
      } else if (parts.length > 1) {
        // Nested file inside modules/<subdir>/...: replace subdir entry referenced by registry.ts and remove broken helper from shadow tree
        const subDir = parts[0]!;
        const entryRel = findRegistryImportedEntryForDir(regSource, subDir, shadowModulesDir);
        if (entryRel && entryRel !== relFromModules) {
          rmSync(join(shadowModulesDir, ...parts), { force: true });
          stubModule(entryRel, growFilePath, summary);
        } else {
          stubModule(relFromModules, growFilePath, summary);
        }
      }
    }

    const qCfgPath = join(tmpDir, 'tsconfig.quarantine.json');
    const qTwTmp = join(tmpDir, 'tailwind.q.css');
    const res = await compileUiTree({
      uiRoot: shadowUiDir,
      assetsDir: qAssetsDir,
      checkCfgPath: qCfgPath,
      incremental: false,
      nmDir,
      useRepoNmFallback,
      twTmpPath: qTwTmp,
      skipGuardRelPaths: stubbedTargets,
    });
    if (!res.tscRes.ok || !res.bundle.success || !res.twRes.ok || !res.guardRes.ok) {
      return { ok: false };
    }

    // Replace tmpDir/assets with clean quarantined assets and strip shadow working files before swap
    const finalAssets = join(tmpDir, 'assets');
    rmSync(finalAssets, { recursive: true, force: true });
    await renameRetry(qAssetsDir, finalAssets);
    rmSync(shadowUiDir, { recursive: true, force: true });
    try { rmSync(qCfgPath, { force: true }); } catch { /* ignore */ }
    try { rmSync(qTwTmp, { force: true }); } catch { /* ignore */ }
    return { ok: true, quarantined };
  }

  async function runShadowBuild(reason: BuildReason, opts: BuildOptions = {}): Promise<BuildResult> {
    const startedAt = performance.now();
    const allowQuarantine = opts.allowQuarantine ?? (reason !== 'turn');
    const uiDir = join(paths.growDir, 'ui');
    const entry = join(uiDir, 'src', 'main.tsx');
    const htmlIn = join(uiDir, 'index.html');
    if (!existsSync(entry) || !existsSync(htmlIn)) {
      buildStatus = 'error';
      lastBuildError = `缺少前端入口文件：${entry}`;
      lastBuildDurationMs = Math.round(performance.now() - startedAt);
      cb.onEvent?.('error', `画布构建失败：${lastBuildError}`);
      cb.onStatus({ status: 'error', error: lastBuildError, buildVersion, quarantinedModules });
      return { ok: false, error: lastBuildError, buildVersion, durationMs: lastBuildDurationMs };
    }

    buildStatus = 'building';
    pendingExternal = null;
    cb.onStatus({ status: 'building', error: null, buildVersion, quarantinedModules });
    const nmDir = existsSync(join(paths.workspaceDir, 'node_modules'))
      ? join(paths.workspaceDir, 'node_modules')
      : join(paths.repoRoot, 'node_modules');
    const publish = (modules: QuarantinedModuleInfo[], reused = false): BuildResult => {
      buildVersion += 1;
      buildStatus = 'ok';
      lastBuildError = null;
      lastBuildDurationMs = Math.round(performance.now() - startedAt);
      quarantinedModules = modules;
      pendingExternal = reason === 'external' && modules.length === 0
        ? { swappedAt: Date.now(), version: buildVersion }
        : null;
      if (modules.length > 0) {
        cb.onEvent?.('warn', `画布 v${buildVersion} 已上线，自动隔离 ${modules.length} 个异常模块：${modules.map((m) => posix.basename(m.filePath)).join(', ')}`);
      } else {
        cb.onEvent?.('info', `画布 v${buildVersion} ${reused ? '已复用上次构建' : '构建成功'}（${reason}，${lastBuildDurationMs}ms）`);
      }
      cb.onStatus({ status: 'ok', error: null, buildVersion, quarantinedModules });
      cb.onSwap({ buildVersion, reason });
      return { ok: true, buildVersion, durationMs: lastBuildDurationMs, quarantinedModules };
    };
    let input: string | undefined;
    if (reason === 'boot') {
      let matched = false;
      try {
        input = bootInputs(paths, nmDir);
        const stamp = join(paths.buildLiveDir, BOOT_STAMP);
        matched = existsSync(stamp) && lstatSync(paths.buildLiveDir).isDirectory() && lstatSync(stamp).isFile()
          && readFileSync(stamp, 'utf8') === bootStamp(input, paths.buildLiveDir);
      } catch (err) {
        cb.onEvent?.('warn', `无法核实上次画布，重新构建：${formatBuildErr(err)}`);
      }
      if (matched) return publish([], true);
    }
    const tmpDir = join(paths.dataDir, `build-tmp-${process.pid}-${Date.now()}-${++tmpSeq}`);
    const assetsDir = join(tmpDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });

    const fail = (message: string): BuildResult => {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      pendingExternal = null;
      buildStatus = 'error';
      lastBuildError = message;
      lastBuildDurationMs = Math.round(performance.now() - startedAt);
      cb.onEvent?.('error', `画布构建失败（${reason}）：${message.slice(0, 220)}`);
      cb.onStatus({ status: 'error', error: message, buildVersion, quarantinedModules });
      return { ok: false, error: message, buildVersion, durationMs: lastBuildDurationMs };
    };

    try {
      const useRepoNmFallback = !existsSync(join(paths.workspaceDir, 'node_modules'));
      const checkCfg = join(paths.dataDir, 'tsconfig.grow.json');
      const twTmp = join(tmpDir, 'tailwind.in.css');

      const { tscRes, bundle, twRes, guardRes } = await compileUiTree({
        uiRoot: uiDir,
        assetsDir,
        checkCfgPath: checkCfg,
        incremental: true,
        nmDir,
        useRepoNmFallback,
        twTmpPath: twTmp,
        trackInputs: !!input,
      });

      for (const w of guardRes.warnings) {
        cb.onEvent?.('warn', w);
      }

      let nextQuarantined: QuarantinedModuleInfo[] = [];

      if (!tscRes.ok || !bundle.success || !twRes.ok || !guardRes.ok) {
        const rawErrs: string[] = [];
        if (!tscRes.ok) rawErrs.push(tscRes.output);
        if (!guardRes.ok) rawErrs.push(guardRes.output);
        if (!bundle.success) rawErrs.push(formatBundleLogs(bundle.logs));
        if (!twRes.ok) rawErrs.push(twRes.output);

        const primaryParts: string[] = [];
        if (!tscRes.ok) primaryParts.push(`[TypeScript 校验失败]\n${tscRes.output}`);
        if (!guardRes.ok) primaryParts.push(`[白境模块审美与契约门禁拦截]\n${guardRes.output}`);
        if (primaryParts.length === 0) {
          primaryParts.push(
            !bundle.success
              ? `[Bun.build 打包失败]\n${formatBundleLogs(bundle.logs)}`
              : `[Tailwind 编译失败]\n${twRes.output}`
          );
        }
        const primaryMsg = primaryParts.join('\n');

        if (allowQuarantine && twRes.ok) {
          const analysis = analyzeBrokenModules(rawErrs, paths);
          if (analysis.canQuarantine) {
            const qRes = await tryQuarantinedShadowBuild(analysis.moduleErrors, tmpDir, nmDir, useRepoNmFallback);
            if (qRes.ok) {
              nextQuarantined = qRes.quarantined;
            } else {
              return fail(primaryMsg);
            }
          } else {
            return fail(primaryMsg);
          }
        } else {
          return fail(primaryMsg);
        }
      }

      copyFileSync(htmlIn, join(tmpDir, 'index.html'));
      try { rmSync(twTmp, { force: true }); } catch { /* ignore */ }

      if (input && !nextQuarantined.length && bundle.success && 'metafile' in bundle && bundle.metafile) {
        try {
          if (coversBuild(paths, nmDir, Object.keys(bundle.metafile.inputs)) && input === bootInputs(paths, nmDir)) {
            atomicWriteFile(join(tmpDir, BOOT_STAMP), bootStamp(input, tmpDir));
          }
        } catch (err) {
          cb.onEvent?.('warn', `本次画布不缓存：${formatBuildErr(err)}`);
        }
      }

      if (existsSync(paths.buildPrevDir)) rmSync(paths.buildPrevDir, { recursive: true, force: true });
      let movedLiveToPrev = false;
      if (existsSync(paths.buildLiveDir)) {
        await renameRetry(paths.buildLiveDir, paths.buildPrevDir);
        movedLiveToPrev = true;
      }
      try {
        await renameRetry(tmpDir, paths.buildLiveDir);
      } catch (swapErr) {
        if (movedLiveToPrev && existsSync(paths.buildPrevDir) && !existsSync(paths.buildLiveDir)) {
          try { await renameRetry(paths.buildPrevDir, paths.buildLiveDir); } catch { /* restore best-effort */ }
        }
        throw swapErr;
      }

      return publish(nextQuarantined);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  /** Strict FIFO serialization prevents overlapping shadow builds from racing on build-live. */
  function build(reason: BuildReason, opts: BuildOptions = {}): Promise<BuildResult> {
    const next = buildChain.then(() => runShadowBuild(reason, opts));
    buildChain = next.then(() => undefined, () => undefined);
    return next;
  }

  function stopWatcher() {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (brainsDebounceTimer) { clearTimeout(brainsDebounceTimer); brainsDebounceTimer = null; }
    for (const w of watchers) try { w.close(); } catch { /* ignore */ }
    watchers = [];
  }

  return {
    build,
    stopWatcher,
    startWatcher() {
      stopWatcher();
      const triggerBuild = () => {
        if (cb.isInternalBusy()) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => { if (!cb.isInternalBusy()) void build('external'); }, 450);
      };
      const triggerBrains = () => {
        if (cb.isInternalBusy()) return;
        if (brainsDebounceTimer) clearTimeout(brainsDebounceTimer);
        brainsDebounceTimer = setTimeout(() => {
          if (!cb.isInternalBusy()) cb.onBrainsChanged?.();
        }, 350);
      };
      const watchTargets: Array<{ target: string; recursive: boolean; isBrains?: boolean }> = [
        { target: join(paths.growDir, 'ui', 'src'), recursive: true },
        { target: join(paths.growDir, 'ui', 'index.html'), recursive: false },
        { target: join(paths.growDir, 'brains'), recursive: true, isBrains: true },
        { target: paths.agentsPath, recursive: false },
      ];
      for (const { target, recursive, isBrains } of watchTargets) {
        if (!existsSync(target)) continue;
        try {
          watchers.push(watch(target, { recursive }, () => {
            if (isBrains) triggerBrains();
            triggerBuild();
          }));
        } catch (err) {
          console.error('[builder:watch]', target, err instanceof Error ? err.message : err);
        }
      }
    },
    recordHeartbeat(errorCount: number) {
      if (!pendingExternal) return;
      if (!Number.isFinite(errorCount) || errorCount !== 0) { pendingExternal = null; return; }
      if (Date.now() - pendingExternal.swappedAt >= 3000) {
        pendingExternal = null;
        cb.onExternalStable();
      }
    },
    getState: () => ({ buildStatus, lastBuildError, buildVersion, lastBuildDurationMs, quarantinedModules }),
  };
}

export type Builder = ReturnType<typeof createBuilder>;
