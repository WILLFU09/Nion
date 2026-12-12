import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { formatTimestampTag } from '../core/backup';

const DEFAULT_TARGET = 'C:\\APP\\BAIJING';
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?tsx?$/i;

export interface UpgradeOptions {
  sourceRoot?: string;
  targetDir?: string;
  skipStop?: boolean;
  skipInstall?: boolean;
  skipTypecheck?: boolean;
}

export interface UpgradeReport {
  sourceRoot: string;
  targetDir: string;
  backupDir: string;
  stoppedPids: number[];
  copiedFiles: string[];
  preservedAssets: string[];
  installOk: boolean;
  typecheckOk: boolean;
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function copyFileSafe(src: string, dest: string): void {
  ensureDir(dirname(dest));
  copyFileSync(src, dest);
}

function copyTreeFiltered(
  srcDir: string,
  destDir: string,
  filter: (relPosix: string, name: string) => boolean,
  copiedOut: string[],
  relPrefix: string,
  pruneRemoved = false
): void {
  if (!existsSync(srcDir)) return;
  ensureDir(destDir);
  const keptRel = new Set<string>();

  const walkCopy = (curSrc: string, curDest: string) => {
    ensureDir(curDest);
    for (const ent of readdirSync(curSrc, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || ent.name === 'node_modules') continue;
      const srcAbs = join(curSrc, ent.name);
      const destAbs = join(curDest, ent.name);
      const rel = relative(srcDir, srcAbs).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walkCopy(srcAbs, destAbs);
      } else if (ent.isFile() && filter(rel, ent.name)) {
        copyFileSafe(srcAbs, destAbs);
        keptRel.add(rel);
        copiedOut.push(`${relPrefix}/${rel}`);
      }
    }
  };
  walkCopy(srcDir, destDir);

  if (pruneRemoved && existsSync(destDir)) {
    const walkPrune = (curDest: string) => {
      for (const ent of readdirSync(curDest, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        const abs = join(curDest, ent.name);
        if (ent.isDirectory()) {
          walkPrune(abs);
        } else if (ent.isFile()) {
          const rel = relative(destDir, abs).replace(/\\/g, '/');
          if (!keptRel.has(rel) && filter(rel, ent.name)) {
            try { rmSync(abs, { force: true }); } catch { /* ignore */ }
          }
        }
      }
    };
    walkPrune(destDir);
  }
}

async function runHidden(cmd: string[], cwd: string): Promise<{ ok: boolean; output: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, output: [out.trim(), err.trim()].filter(Boolean).join('\n') };
}

async function stopTargetAppProcesses(targetDir: string): Promise<number[]> {
  if (process.platform !== 'win32') return [];
  const normPrefix = resolve(targetDir).replace(/\\+$/, '') + '\\';
  const escaped = normPrefix.replace(/'/g, "''");
  const psScript = `
$prefix = '${escaped}'
$stopped = @()
$procs = Get-CimInstance Win32_Process | Where-Object {
  $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) -and ($_.Name -ieq 'baijing.exe' -or $_.Name -ieq 'dabaike.exe' -or $_.Name -ieq 'bun.exe')
}
foreach ($p in ($procs | Where-Object { $_.Name -ieq 'baijing.exe' -or $_.Name -ieq 'dabaike.exe' })) {
  try {
    $procObj = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
    if ($procObj) {
      $null = $procObj.CloseMainWindow()
      $stopped += [int]$p.ProcessId
    }
  } catch {}
}
if ($stopped.Count -gt 0) { Start-Sleep -Milliseconds 1200 }
$still = Get-CimInstance Win32_Process | Where-Object {
  $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) -and ($_.Name -ieq 'baijing.exe' -or $_.Name -ieq 'dabaike.exe' -or $_.Name -ieq 'bun.exe')
}
foreach ($p in $still) {
  try {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    if ($stopped -notcontains [int]$p.ProcessId) { $stopped += [int]$p.ProcessId }
  } catch {}
}
if ($still) { Start-Sleep -Milliseconds 600 }
$stopped | ForEach-Object { Write-Output $_ }
`;
  const res = await runHidden(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], targetDir);
  return res.output
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function backupTargetCriticalFiles(targetDir: string): string {
  const backupDir = join(targetDir, 'data', 'upgrade-backups', `upgrade-${formatTimestampTag()}`);
  ensureDir(backupDir);
  const copyIfExists = (rel: string) => {
    const src = join(targetDir, ...rel.split('/'));
    if (!existsSync(src)) return;
    const st = statSync(src);
    if (st.isFile()) {
      copyFileSafe(src, join(backupDir, ...rel.split('/')));
    } else if (st.isDirectory()) {
      copyTreeFiltered(src, join(backupDir, ...rel.split('/')), () => true, [], rel, false);
    }
  };
  for (const rel of [
    'core',
    'package.json',
    'bun.lock',
    'tsconfig.json',
    'AGENTS.md',
    'grow/AGENTS.md',
    'grow/memory/ECHO.md',
    'grow/ui/src/App.tsx',
    'grow/ui/src/styles.css',
    'grow/ui/src/lib',
    'grow/ui/src/components',
    'grow/ui/src/modules/registry.ts',
  ]) {
    copyIfExists(rel);
  }
  return backupDir;
}

const PRESERVED_TYPES_MARKER = '// === Preserved user-grown type extensions (auto-merged by upgrade:app) ===';

interface ParsedTopInterface {
  name: string;
  body: string;
  full: string;
}

function parseTopLevelInterfaces(src: string): Map<string, ParsedTopInterface> {
  const out = new Map<string, ParsedTopInterface>();
  const re = /^export\s+interface\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const name = m[1]!;
    const openBrace = m.index + m[0].length - 1;
    let depth = 0;
    let i = openBrace;
    while (i < src.length) {
      const ch = src[i]!;
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { i += 1; break; }
      }
      i += 1;
    }
    const full = src.slice(m.index, i).trim();
    const body = src.slice(openBrace + 1, Math.max(openBrace + 1, i - 1));
    const prev = out.get(name);
    if (prev) {
      out.set(name, { name, body: `${prev.body}\n${body}`, full: `${prev.full}\n\n${full}` });
    } else {
      out.set(name, { name, body, full });
    }
  }
  return out;
}

function parseTopLevelTypeAliases(src: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /^export\s+type\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const name = m[1]!;
    let i = m.index + m[0].length;
    let depthBrace = 0;
    let depthParen = 0;
    let depthBracket = 0;
    while (i < src.length) {
      const ch = src[i]!;
      if (ch === "'" || ch === '"' || ch === '`') {
        const q = ch;
        i += 1;
        while (i < src.length && src[i] !== q) {
          if (src[i] === '\\') i += 1;
          i += 1;
        }
        i += 1;
        continue;
      }
      if (ch === '{') depthBrace += 1;
      else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
      else if (ch === '(') depthParen += 1;
      else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
      else if (ch === '[') depthBracket += 1;
      else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
      else if (ch === ';' && depthBrace === 0 && depthParen === 0 && depthBracket === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
    if (!out.has(name) && depthBrace === 0 && depthParen === 0 && depthBracket === 0) {
      out.set(name, src.slice(m.index, i).trim());
    }
  }
  return out;
}

function extractSimpleInterfaceProps(body: string): Map<string, string> {
  const props = new Map<string, string>();
  let depth = 0;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    const opens = (line.match(/[{(\[]/g) || []).length;
    const closes = (line.match(/[})\]]/g) || []).length;
    if (depth === 0 && opens === closes && line && !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*') && !line.startsWith('[')) {
      const pm = /^([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*([^;]+);?$/.exec(line);
      if (pm && !props.has(pm[1]!)) {
        props.set(pm[1]!, pm[3]!.trim());
      }
    }
    depth = Math.max(0, depth + opens - closes);
  }
  return props;
}

/**
 * 幂等合并目标工作区 grow/ui/src/lib/types.ts 中用户已生长的自定义类型与接口扩展字段，
 * 确保已生长模块（如 image-studio）在底座升级后 100% 保持 TypeScript 兼容。
 */
export function mergeUserTypeExtensions(newBaseSrc: string, oldTargetSrc: string): string {
  const cleanNew = newBaseSrc.split(PRESERVED_TYPES_MARKER)[0]!.trimEnd();
  const newIfaces = parseTopLevelInterfaces(cleanNew);
  const newTypes = parseTopLevelTypeAliases(cleanNew);
  const oldIfaces = parseTopLevelInterfaces(oldTargetSrc);
  const oldTypes = parseTopLevelTypeAliases(oldTargetSrc);

  const additions: string[] = [];

  for (const [name, oldIface] of oldIfaces) {
    const newIface = newIfaces.get(name);
    if (!newIface) {
      additions.push(oldIface.full);
      continue;
    }
    const newProps = extractSimpleInterfaceProps(newIface.body);
    const oldProps = extractSimpleInterfaceProps(oldIface.body);
    const extraLines: string[] = [];
    for (const [propName, typeExpr] of oldProps) {
      if (!newProps.has(propName)) {
        extraLines.push(`  ${propName}?: ${typeExpr};`);
      }
    }
    if (extraLines.length > 0) {
      additions.push(`export interface ${name} {\n${extraLines.join('\n')}\n}`);
    }
  }

  for (const [name, full] of oldTypes) {
    if (!newTypes.has(name) && !newIfaces.has(name)) {
      additions.push(full);
    }
  }

  if (additions.length === 0) return `${cleanNew}\n`;
  return `${cleanNew}\n\n${PRESERVED_TYPES_MARKER}\n\n${additions.join('\n\n')}\n`;
}

export async function upgradeApp(opts: UpgradeOptions = {}): Promise<UpgradeReport> {
  const sourceRoot = resolve(opts.sourceRoot ?? join(import.meta.dir, '..'));
  const targetDir = resolve(opts.targetDir ?? DEFAULT_TARGET);
  if (sourceRoot.toLowerCase() === targetDir.toLowerCase()) {
    throw new Error(`禁止将仓库升级覆盖到自身目录：${targetDir}`);
  }

  ensureDir(targetDir);
  const stoppedPids = opts.skipStop ? [] : await stopTargetAppProcesses(targetDir);
  const backupDir = backupTargetCriticalFiles(targetDir);

  const copiedFiles: string[] = [];
  const preservedAssets: string[] = [];

  // 1. Executables (baijing.exe & bun.exe)
  const releaseExe = join(sourceRoot, 'shell-rust', 'target', 'release', 'baijing.exe');
  if (existsSync(releaseExe)) {
    copyFileSafe(releaseExe, join(targetDir, 'baijing.exe'));
    copiedFiles.push('baijing.exe');
  } else {
    throw new Error(`未找到 Release 桌面壳产物：${releaseExe}，请先运行 cargo build --release`);
  }

  const releaseBun = join(sourceRoot, 'shell-rust', 'target', 'release', 'bun.exe');
  const bunSrc = existsSync(releaseBun) ? releaseBun : process.execPath;
  const bunDest = join(targetDir, 'bun.exe');
  if (resolve(bunSrc).toLowerCase() !== resolve(bunDest).toLowerCase()) {
    copyFileSafe(bunSrc, bunDest);
    copiedFiles.push('bun.exe');
  }

  // 2. Core TypeScript runtime (strictly excluding *.test.ts / *.spec.ts)
  copyTreeFiltered(
    join(sourceRoot, 'core'),
    join(targetDir, 'core'),
    (_rel, name) => /\.ts$/i.test(name) && !TEST_FILE_RE.test(name),
    copiedFiles,
    'core',
    true
  );

  // 3. Root config & contracts
  for (const rel of ['package.json', 'bun.lock', 'tsconfig.json', 'bunfig.toml', 'AGENTS.md', 'grow/AGENTS.md']) {
    const src = join(sourceRoot, ...rel.split('/'));
    if (existsSync(src)) {
      copyFileSafe(src, join(targetDir, ...rel.split('/')));
      copiedFiles.push(rel);
    }
  }

  // 4. Dual brains adapters (strictly excluding *.test.ts)
  copyTreeFiltered(
    join(sourceRoot, 'grow', 'brains'),
    join(targetDir, 'grow', 'brains'),
    (_rel, name) => /\.ts$/i.test(name) && !TEST_FILE_RE.test(name),
    copiedFiles,
    'grow/brains',
    true
  );

  // 5. Common UI shell ONLY (NEVER touches grow/ui/src/modules/** and NEVER prunes user-grown lib/components files)
  const targetTypesPath = join(targetDir, 'grow', 'ui', 'src', 'lib', 'types.ts');
  const prevTargetTypesSrc = existsSync(targetTypesPath) ? readFileSync(targetTypesPath, 'utf8') : null;

  for (const rel of ['grow/ui/index.html', 'grow/ui/src/main.tsx', 'grow/ui/src/styles.css', 'grow/ui/src/App.tsx']) {
    const src = join(sourceRoot, ...rel.split('/'));
    if (existsSync(src)) {
      copyFileSafe(src, join(targetDir, ...rel.split('/')));
      copiedFiles.push(rel);
    }
  }
  copyTreeFiltered(
    join(sourceRoot, 'grow', 'ui', 'src', 'lib'),
    join(targetDir, 'grow', 'ui', 'src', 'lib'),
    (_rel, name) => !TEST_FILE_RE.test(name),
    copiedFiles,
    'grow/ui/src/lib',
    false
  );
  if (prevTargetTypesSrc && existsSync(targetTypesPath)) {
    const mergedTypes = mergeUserTypeExtensions(readFileSync(targetTypesPath, 'utf8'), prevTargetTypesSrc);
    writeFileSync(targetTypesPath, mergedTypes, 'utf8');
  }
  copyTreeFiltered(
    join(sourceRoot, 'grow', 'ui', 'src', 'components'),
    join(targetDir, 'grow', 'ui', 'src', 'components'),
    (_rel, name) => !TEST_FILE_RE.test(name),
    copiedFiles,
    'grow/ui/src/components',
    false
  );

  // 6. ABSOLUTE PROTECTION of user assets: data/, grow/memory/ECHO.md, grow/ui/src/modules/**
  const targetEcho = join(targetDir, 'grow', 'memory', 'ECHO.md');
  if (existsSync(targetEcho)) {
    preservedAssets.push('grow/memory/ECHO.md (已存在，绝对保留)');
  } else {
    const srcEcho = join(sourceRoot, 'grow', 'memory', 'ECHO.md');
    if (existsSync(srcEcho)) {
      copyFileSafe(srcEcho, targetEcho);
      copiedFiles.push('grow/memory/ECHO.md (首次初始化模板)');
    }
  }

  const targetModulesDir = join(targetDir, 'grow', 'ui', 'src', 'modules');
  ensureDir(targetModulesDir);
  const targetReg = join(targetModulesDir, 'registry.ts');
  if (existsSync(targetReg)) {
    preservedAssets.push('grow/ui/src/modules/registry.ts (已存在，绝对保留)');
  } else {
    const srcReg = join(sourceRoot, 'grow', 'ui', 'src', 'modules', 'registry.ts');
    if (existsSync(srcReg)) {
      copyFileSafe(srcReg, targetReg);
      copiedFiles.push('grow/ui/src/modules/registry.ts (首次初始化空模板)');
    }
  }
  preservedAssets.push('data/** (全部本地库、配置与附件绝对保留)');
  preservedAssets.push('grow/ui/src/modules/** (用户已生长模块绝对保留)');

  // 7. Install frozen dependencies & run tsc --noEmit preflight inside targetDir
  const targetBun = existsSync(bunDest) ? bunDest : process.execPath;
  let installOk = true;
  if (!opts.skipInstall) {
    const inst = await runHidden([targetBun, 'install', '--frozen-lockfile'], targetDir);
    if (!inst.ok) {
      throw new Error(`目标目录依赖安装失败：\n${inst.output}`);
    }
    installOk = true;
  }

  let typecheckOk = true;
  if (!opts.skipTypecheck) {
    const tscJs = join(targetDir, 'node_modules', 'typescript', 'bin', 'tsc');
    const tscCmd = existsSync(tscJs) ? [targetBun, tscJs, '--noEmit'] : [targetBun, 'x', 'tsc', '--noEmit'];
    const chk = await runHidden(tscCmd, targetDir);
    if (!chk.ok) {
      throw new Error(`目标目录 TypeScript 预检失败：\n${chk.output}`);
    }
    typecheckOk = true;
  }

  return {
    sourceRoot,
    targetDir,
    backupDir,
    stoppedPids,
    copiedFiles,
    preservedAssets,
    installOk,
    typecheckOk,
  };
}

function parseCliArgs(argv: string[]): { targetDir: string } {
  let targetDir = DEFAULT_TARGET;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--target' && argv[i + 1]) {
      targetDir = argv[++i]!;
    } else if (arg.startsWith('--target=')) {
      targetDir = arg.slice('--target='.length);
    }
  }
  return { targetDir };
}

const isDirectMain =
  import.meta.main ||
  (process.platform === 'win32' &&
    typeof process.argv[1] === 'string' &&
    resolve(process.argv[1]).toLowerCase() === resolve(import.meta.path).toLowerCase());

if (isDirectMain) {
  const { targetDir } = parseCliArgs(process.argv.slice(2));
  upgradeApp({ targetDir })
    .then((report) => {
      console.log(`[BAIJING 升级完成] 目标目录：${report.targetDir}`);
      console.log(`- 应急备份：${report.backupDir}`);
      if (report.stoppedPids.length > 0) console.log(`- 已停止旧进程 PID：${report.stoppedPids.join(', ')}`);
      console.log(`- 已更新底座文件：${report.copiedFiles.length} 个`);
      console.log(`- 已绝对保护用户资产：${report.preservedAssets.join('；')}`);
      console.log(`- 依赖安装：${report.installOk ? 'OK' : 'SKIP'} | TypeScript 预检：${report.typecheckOk ? 'OK' : 'SKIP'}`);
    })
    .catch((err) => {
      console.error('[BAIJING 升级失败]', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
