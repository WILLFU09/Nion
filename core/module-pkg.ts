import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { atomicWriteFile, type WorkspacePaths } from './store';
import { isInsideDir, resolveRealPath } from './tools';

const VALID_MODULE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const VALID_DOCKS = new Set(['free', 'left', 'companion', 'full']);
const EXCLUDED_NAMES_LOWER = new Set(['node_modules', '.git', 'registry.ts']);
const MAX_PKG_FILES = 200;
const MAX_PKG_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;

export interface ModulePackageMeta {
  id: string;
  title: string;
  filePath: string;
  dock?: 'free' | 'left' | 'companion' | 'full';
  space?: string;
  spaceLabel?: string;
  kvKeys?: string[];
  collections?: string[];
  defaultLayout?: { x?: number; y?: number; w?: number; h?: number };
}

export interface ModulePackageFile {
  relPath: string;
  content: string;
}

export interface ModulePackageV1 {
  format: 'dabaike-module-v1';
  version: string;
  exportedAt: string;
  meta: ModulePackageMeta;
  files: ModulePackageFile[];
}

interface ParsedRegistryEntry {
  start: number;
  end: number;
  meta: ModulePackageMeta;
}

function skipString(src: string, start: number): number {
  const quote = src[start]!;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\') { i += 2; continue; }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return src.length;
}

function skipComment(src: string, start: number): number {
  if (src[start] === '/' && src[start + 1] === '/') {
    const nl = src.indexOf('\n', start + 2);
    return nl < 0 ? src.length : nl + 1;
  }
  if (src[start] === '/' && src[start + 1] === '*') {
    const end = src.indexOf('*/', start + 2);
    return end < 0 ? src.length : end + 2;
  }
  return start;
}

function findModulesArraySpan(src: string): { openBracket: number; closeBracket: number } {
  const declRe = /export\s+const\s+modules\b[^=]*=\s*\[/g;
  const match = declRe.exec(src);
  if (!match) throw new Error('未能定位 grow/ui/src/modules/registry.ts 中的 export const modules 数组');
  const openBracket = match.index + match[0].length - 1;
  let depth = 0;
  let i = openBracket;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "'" || ch === '"' || ch === '`') { i = skipString(src, i); continue; }
    if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) { i = skipComment(src, i); continue; }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return { openBracket, closeBracket: i };
    }
    i += 1;
  }
  throw new Error('registry.ts 中 modules 数组括号未闭合');
}

function extractStringProp(objText: string, prop: string): string | undefined {
  const re = new RegExp(`(?:^|[,{\\s])${prop}\\s*:\\s*(?:'([^'\\\\]*(?:\\\\.[^'\\\\]*)*)'|"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)")`, 'm');
  const m = re.exec(objText);
  const raw = m?.[1] ?? m?.[2];
  if (raw === undefined) return undefined;
  return raw.replace(/\\(['"\\])/g, '$1');
}

function extractStringArrayProp(objText: string, prop: string): string[] | undefined {
  const re = new RegExp(`(?:^|[,{\\s])${prop}\\s*:\\s*\\[([^\\]]*)\\]`, 'm');
  const m = re.exec(objText);
  if (!m) return undefined;
  const out: string[] = [];
  const itemRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"/g;
  let im: RegExpExecArray | null;
  while ((im = itemRe.exec(m[1]!)) !== null) {
    out.push((im[1] ?? im[2] ?? '').replace(/\\(['"\\])/g, '$1'));
  }
  return out;
}

function extractLayoutProp(objText: string): ModulePackageMeta['defaultLayout'] | undefined {
  const m = /(?:^|[,\{\s])defaultLayout\s*:\s*\{([^}]*)\}/m.exec(objText);
  if (!m) return undefined;
  const body = m[1]!;
  const layout: NonNullable<ModulePackageMeta['defaultLayout']> = {};
  for (const key of ['x', 'y', 'w', 'h'] as const) {
    const km = new RegExp(`(?:^|[,\\s])${key}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`).exec(body);
    if (km) layout[key] = Number(km[1]);
  }
  return Object.keys(layout).length > 0 ? layout : undefined;
}

export function parseRegistryModules(src: string): { openBracket: number; closeBracket: number; entries: ParsedRegistryEntry[] } {
  const { openBracket, closeBracket } = findModulesArraySpan(src);
  const entries: ParsedRegistryEntry[] = [];
  let i = openBracket + 1;
  while (i < closeBracket) {
    const ch = src[i]!;
    if (ch === "'" || ch === '"' || ch === '`') { i = skipString(src, i); continue; }
    if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) { i = skipComment(src, i); continue; }
    if (ch === '{') {
      const start = i;
      let depth = 0;
      while (i < closeBracket) {
        const c = src[i]!;
        if (c === "'" || c === '"' || c === '`') { i = skipString(src, i); continue; }
        if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) { i = skipComment(src, i); continue; }
        if (c === '{') depth += 1;
        else if (c === '}') {
          depth -= 1;
          if (depth === 0) { i += 1; break; }
        }
        i += 1;
      }
      const objText = src.slice(start, i);
      const id = extractStringProp(objText, 'id');
      const title = extractStringProp(objText, 'title');
      const filePath = extractStringProp(objText, 'filePath');
      if (id && title && filePath) {
        const dockRaw = extractStringProp(objText, 'dock');
        const meta: ModulePackageMeta = {
          id,
          title,
          filePath,
          ...(dockRaw && VALID_DOCKS.has(dockRaw) ? { dock: dockRaw as ModulePackageMeta['dock'] } : {}),
          ...(extractStringProp(objText, 'space') ? { space: extractStringProp(objText, 'space') } : {}),
          ...(extractStringProp(objText, 'spaceLabel') ? { spaceLabel: extractStringProp(objText, 'spaceLabel') } : {}),
          ...(extractStringArrayProp(objText, 'kvKeys') ? { kvKeys: extractStringArrayProp(objText, 'kvKeys') } : {}),
          ...(extractStringArrayProp(objText, 'collections') ? { collections: extractStringArrayProp(objText, 'collections') } : {}),
          ...(extractLayoutProp(objText) ? { defaultLayout: extractLayoutProp(objText) } : {}),
        };
        entries.push({ start, end: i, meta });
      }
      continue;
    }
    i += 1;
  }
  return { openBracket, closeBracket, entries };
}

function normalizeRelUnderModules(rawPath: string, requirePrefix: boolean): string {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\x00-\x1f\x7f:]/.test(rawPath)) {
    throw new Error(`非法的模块文件路径：${String(rawPath)}`);
  }
  let p = rawPath.trim().replace(/\\/g, '/');
  if (p.startsWith('/') || p.endsWith('/')) throw new Error(`禁止使用绝对路径或目录路径：${rawPath}`);

  if (p.startsWith('grow/ui/src/modules/')) p = p.slice('grow/ui/src/modules/'.length);
  else if (p.startsWith('ui/src/modules/')) p = p.slice('ui/src/modules/'.length);
  else if (!requirePrefix && p.startsWith('modules/')) p = p.slice('modules/'.length);
  else if (!requirePrefix && p.startsWith('./')) p = p.slice(2);
  else if (requirePrefix) {
    throw new Error(`模块文件必须位于 grow/ui/src/modules/ 内：${rawPath}`);
  }

  const segs = p.split('/');
  if (segs.length === 0) throw new Error(`模块文件路径为空：${rawPath}`);
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') throw new Error(`禁止路径穿越：${rawPath}`);
    const low = seg.toLowerCase();
    if (EXCLUDED_NAMES_LOWER.has(low) || low.endsWith('.bak') || low.startsWith('.env')) {
      throw new Error(`禁止包含受保护文件或目录：${rawPath}`);
    }
  }
  return segs.join('/');
}

function toImportSpecifier(subRelPosix: string): string {
  let s = subRelPosix.replace(/\.(?:tsx?|jsx?|mts|mjs)$/i, '');
  if (s.endsWith('/index')) s = s.slice(0, -'/index'.length);
  return `./${s}`;
}

function formatRegistryEntryObject(meta: ModulePackageMeta, loaderSpec: string): string {
  const lines = [
    '  {',
    `    id: ${JSON.stringify(meta.id)},`,
    `    title: ${JSON.stringify(meta.title)},`,
    `    filePath: ${JSON.stringify(meta.filePath)},`,
    `    loader: () => import(${JSON.stringify(loaderSpec)}),`,
  ];
  if (meta.dock && VALID_DOCKS.has(meta.dock)) lines.push(`    dock: ${JSON.stringify(meta.dock)},`);
  if (meta.space) lines.push(`    space: ${JSON.stringify(meta.space)},`);
  if (meta.spaceLabel) lines.push(`    spaceLabel: ${JSON.stringify(meta.spaceLabel)},`);
  if (meta.kvKeys?.length) lines.push(`    kvKeys: ${JSON.stringify(meta.kvKeys)},`);
  if (meta.collections?.length) lines.push(`    collections: ${JSON.stringify(meta.collections)},`);
  if (meta.defaultLayout && Object.keys(meta.defaultLayout).length > 0) {
    lines.push(`    defaultLayout: ${JSON.stringify(meta.defaultLayout)},`);
  }
  lines.push('  }');
  return lines.join('\n');
}

export function exportModulePackage(paths: WorkspacePaths, rawModuleId: string, version = '1.0.3'): { pkg: ModulePackageV1; filename: string } {
  const moduleId = typeof rawModuleId === 'string' ? rawModuleId.trim() : '';
  if (!VALID_MODULE_ID_RE.test(moduleId)) {
    throw new Error(`非法模块 ID：${String(rawModuleId)}`);
  }
  const modsRoot = join(paths.growDir, 'ui', 'src', 'modules');
  const regPath = join(modsRoot, 'registry.ts');
  if (!existsSync(regPath)) throw new Error('模块注册表不存在');

  const parsed = parseRegistryModules(readFileSync(regPath, 'utf8'));
  const entry = parsed.entries.find((e) => e.meta.id === moduleId);
  if (!entry) {
    const err = new Error(`未找到已注册模块：${moduleId}`);
    (err as Error & { status?: number }).status = 404;
    throw err;
  }

  const subRel = normalizeRelUnderModules(entry.meta.filePath, false);
  const segs = subRel.split('/');
  const files: ModulePackageFile[] = [];

  if (segs.length > 1) {
    // Subdirectory module: export entire grow/ui/src/modules/<subdir>/ tree
    const subDirAbs = resolve(modsRoot, segs[0]!);
    if (!isInsideDir(subDirAbs, modsRoot) || !existsSync(subDirAbs)) {
      throw new Error(`模块目录不存在：grow/ui/src/modules/${segs[0]}`);
    }
    const walk = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        const low = ent.name.toLowerCase();
        if (EXCLUDED_NAMES_LOWER.has(low) || low.endsWith('.bak') || low.startsWith('.env')) continue;
        const abs = join(dir, ent.name);
        if (ent.isDirectory()) walk(abs);
        else if (ent.isFile()) {
          const st = lstatSync(abs);
          if (st.size > MAX_SINGLE_FILE_BYTES) continue;
          const relFromMods = relative(modsRoot, abs).replace(/\\/g, '/');
          files.push({ relPath: `grow/ui/src/modules/${relFromMods}`, content: readFileSync(abs, 'utf8') });
        }
      }
    };
    walk(subDirAbs);
  } else {
    // Single-file module
    let targetAbs = resolve(modsRoot, subRel);
    let finalRel = subRel;
    if (!existsSync(targetAbs) && !extname(subRel)) {
      for (const ext of ['.tsx', '.ts', '.jsx', '.js']) {
        const cand = resolve(modsRoot, `${subRel}${ext}`);
        if (existsSync(cand)) { targetAbs = cand; finalRel = `${subRel}${ext}`; break; }
      }
    }
    if (!isInsideDir(targetAbs, modsRoot) || !existsSync(targetAbs) || !lstatSync(targetAbs).isFile()) {
      throw new Error(`模块源文件不存在：grow/ui/src/modules/${subRel}`);
    }
    files.push({ relPath: `grow/ui/src/modules/${finalRel}`, content: readFileSync(targetAbs, 'utf8') });
  }

  if (files.length === 0) throw new Error(`模块 ${moduleId} 下未找到可导出的源文件`);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const pkg: ModulePackageV1 = {
    format: 'dabaike-module-v1',
    version,
    exportedAt: new Date().toISOString(),
    meta: {
      ...entry.meta,
      filePath: `grow/ui/src/modules/${subRel}`,
    },
    files,
  };
  return { pkg, filename: `${moduleId}.dabaike-mod.json` };
}

export interface ValidatedModulePackage {
  modsRoot: string;
  entrySubRel: string;
  meta: ModulePackageMeta;
  files: Array<{ subRel: string; abs: string; content: string }>;
}

export function validateModulePackage(paths: WorkspacePaths, rawInput: unknown): ValidatedModulePackage {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new Error('模块包必须为有效的 JSON 对象');
  }
  const pkg = rawInput as Partial<ModulePackageV1>;
  if (pkg.format !== 'dabaike-module-v1') {
    throw new Error('不支持的模块包格式（需要 format: "dabaike-module-v1"）');
  }
  if (!pkg.meta || typeof pkg.meta !== 'object') throw new Error('模块包缺少 meta 信息');
  const id = typeof pkg.meta.id === 'string' ? pkg.meta.id.trim() : '';
  const title = typeof pkg.meta.title === 'string' ? pkg.meta.title.trim().slice(0, 64) : '';
  const rawFilePath = typeof pkg.meta.filePath === 'string' ? pkg.meta.filePath.trim() : '';
  if (!VALID_MODULE_ID_RE.test(id)) throw new Error(`非法的模块 ID：${String(pkg.meta.id)}`);
  if (!title) throw new Error('模块标题不能为空');
  if (!rawFilePath) throw new Error('模块缺少主入口 filePath');

  if (!Array.isArray(pkg.files) || pkg.files.length === 0) throw new Error('模块包不包含任何源文件');
  if (pkg.files.length > MAX_PKG_FILES) throw new Error(`模块包文件数超出上限 (${MAX_PKG_FILES})`);

  const modsRoot = join(paths.growDir, 'ui', 'src', 'modules');
  const realModsRoot = resolveRealPath(modsRoot);
  const stagedFiles: Array<{ subRel: string; abs: string; content: string }> = [];
  const seenRels = new Set<string>();
  let totalBytes = 0;

  for (const f of pkg.files) {
    if (!f || typeof f.relPath !== 'string' || typeof f.content !== 'string') {
      throw new Error('模块包 files 条目格式非法');
    }
    const subRel = normalizeRelUnderModules(f.relPath, true);
    if (seenRels.has(subRel.toLowerCase())) throw new Error(`模块包包含重复路径：${f.relPath}`);
    seenRels.add(subRel.toLowerCase());

    const byteLen = Buffer.byteLength(f.content, 'utf8');
    if (byteLen > MAX_SINGLE_FILE_BYTES) throw new Error(`单文件超过 2MB 上限：${f.relPath}`);
    totalBytes += byteLen;
    if (totalBytes > MAX_PKG_TOTAL_BYTES) throw new Error('模块包总大小超过 10MB 上限');

    const abs = resolve(modsRoot, ...subRel.split('/'));
    const realAbs = resolveRealPath(abs);
    if (!isInsideDir(abs, modsRoot) || !isInsideDir(realAbs, realModsRoot)) {
      throw new Error(`模块文件路径越界：${f.relPath}`);
    }
    stagedFiles.push({ subRel, abs, content: f.content });
  }

  const entrySubRel = normalizeRelUnderModules(rawFilePath, false);
  const entryLow = entrySubRel.toLowerCase();
  const entryMatched = stagedFiles.some((sf) => {
    const low = sf.subRel.toLowerCase();
    return low === entryLow || low === `${entryLow}.tsx` || low === `${entryLow}.ts` || low === `${entryLow}/index.tsx` || low === `${entryLow}/index.ts`;
  });
  if (!entryMatched) throw new Error(`模块包缺少入口文件：${rawFilePath}`);

  let cleanLayout: ModulePackageMeta['defaultLayout'] | undefined;
  if (pkg.meta.defaultLayout && typeof pkg.meta.defaultLayout === 'object' && !Array.isArray(pkg.meta.defaultLayout)) {
    const rawLay = pkg.meta.defaultLayout as Record<string, unknown>;
    const lay: NonNullable<ModulePackageMeta['defaultLayout']> = {};
    for (const k of ['x', 'y', 'w', 'h'] as const) {
      if (typeof rawLay[k] === 'number' && Number.isFinite(rawLay[k])) lay[k] = rawLay[k];
    }
    if (Object.keys(lay).length > 0) cleanLayout = lay;
  }

  const normalizedMeta: ModulePackageMeta = {
    id,
    title,
    filePath: `grow/ui/src/modules/${entrySubRel}`,
    ...(pkg.meta.dock && VALID_DOCKS.has(pkg.meta.dock) ? { dock: pkg.meta.dock } : {}),
    ...(typeof pkg.meta.space === 'string' && pkg.meta.space.trim() ? { space: pkg.meta.space.trim().slice(0, 48) } : {}),
    ...(typeof pkg.meta.spaceLabel === 'string' && pkg.meta.spaceLabel.trim() ? { spaceLabel: pkg.meta.spaceLabel.trim().slice(0, 32) } : {}),
    ...(Array.isArray(pkg.meta.kvKeys) ? { kvKeys: pkg.meta.kvKeys.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).slice(0, 20) } : {}),
    ...(Array.isArray(pkg.meta.collections) ? { collections: pkg.meta.collections.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).slice(0, 10) } : {}),
    ...(cleanLayout ? { defaultLayout: cleanLayout } : {}),
  };

  return { modsRoot, entrySubRel, meta: normalizedMeta, files: stagedFiles };
}

export function importModulePackage(paths: WorkspacePaths, rawInput: unknown): { meta: ModulePackageMeta; filesWritten: number } {
  const validated = validateModulePackage(paths, rawInput);
  const { modsRoot, entrySubRel, meta: normalizedMeta, files: stagedFiles } = validated;
  const id = normalizedMeta.id;

  // Write module files atomically
  for (const sf of stagedFiles) {
    atomicWriteFile(sf.abs, sf.content);
  }

  // Idempotently update grow/ui/src/modules/registry.ts
  const regPath = join(modsRoot, 'registry.ts');
  if (!existsSync(regPath)) {
    throw new Error('缺少模块注册表 grow/ui/src/modules/registry.ts');
  }
  const regSrc = readFileSync(regPath, 'utf8');
  const parsed = parseRegistryModules(regSrc);
  const loaderSpec = toImportSpecifier(entrySubRel);
  const formattedObj = formatRegistryEntryObject(normalizedMeta, loaderSpec);

  const existing = parsed.entries.find((e) => e.meta.id === id);
  let nextRegSrc: string;
  if (existing) {
    nextRegSrc = `${regSrc.slice(0, existing.start)}${formattedObj.trimStart()}${regSrc.slice(existing.end)}`;
  } else {
    const inside = regSrc.slice(parsed.openBracket + 1, parsed.closeBracket);
    if (!inside.trim()) {
      nextRegSrc = `${regSrc.slice(0, parsed.openBracket + 1)}\n${formattedObj},\n${regSrc.slice(parsed.closeBracket)}`;
    } else {
      const trimmedEnd = inside.trimEnd();
      const needsComma = !trimmedEnd.endsWith(',');
      const insertPos = parsed.openBracket + 1 + trimmedEnd.length;
      nextRegSrc = `${regSrc.slice(0, insertPos)}${needsComma ? ',' : ''}\n${formattedObj},\n${regSrc.slice(parsed.closeBracket)}`;
    }
  }
  atomicWriteFile(regPath, nextRegSrc);

  return { meta: normalizedMeta, filesWritten: stagedFiles.length };
}
