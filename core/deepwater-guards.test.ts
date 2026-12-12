import { afterEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuilder, scanSelfGrownModules } from './builder';
import { createCollectionStore } from './collections';
import { FRONTEND_HTML_CSP, startCoreServer } from './index';
import { createStore, resolveWorkspacePaths } from './store';

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; worker-src 'self' blob:; object-src 'none'; base-uri 'self'";

const tempDirs: string[] = [];

function makeTestWorkspace(prefix = 'baijing-deepwater-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules', 'codeg'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'components', 'liquid-glass'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'lib'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });

  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# Deepwater Guard Test\n');
  writeFileSync(join(dir, 'grow', 'memory', 'ECHO.md'), '# ECHO\n\n## 核心规矩\n');
  writeFileSync(
    join(dir, 'grow', 'ui', 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/styles.css"/></head><body><div id="root"></div><script type="module" src="/assets/main.js"></script></body></html>'
  );
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), '@import "tailwindcss";\nbody { background: #F8F8F6; }\n');

  // 引擎目录与内置 codeg/ 子目录即便含有原生标签或 transition: all 也绝不可被自生长模块扫描器误伤
  writeFileSync(
    join(dir, 'grow', 'ui', 'src', 'components', 'liquid-glass', 'index.tsx'),
    `import React from 'react';
export function GlassSelect(props: { label: string; value: string }) {
  return <div data-glass-select={props.value} style={{ transition: 'all 120ms' }}>{props.label}:GLASS_SELECT_OK</div>;
}
`
  );
  writeFileSync(
    join(dir, 'grow', 'ui', 'src', 'lib', 'glass.ts'),
    `export { GlassSelect } from '@/components/liquid-glass';\n`
  );
  writeFileSync(
    join(dir, 'grow', 'ui', 'src', 'lib', 'useCollection.ts'),
    `export function useCollection<T = Record<string, unknown>>(name: string) { return { name, items: [] as T[] }; }\n`
  );
  writeFileSync(
    join(dir, 'grow', 'ui', 'src', 'lib', 'useKV.ts'),
    `export function useKV<T>(key: string, initial: T): [T, (v: T) => void] { void key; return [initial, () => {}]; }\n`
  );
  writeFileSync(
    join(dir, 'grow', 'ui', 'src', 'modules', 'codeg', 'BuiltinTerminal.tsx'),
    `import React from 'react';
export function BuiltinTerminal() {
  return <div className="transition-all"><select defaultValue="pty"><option value="pty">PTY</option></select></div>;
}
`
  );

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup race */
    }
  }
});

describe('Deepwater Guard 1 & 2: Shadow Build @/* Alias + Self-Grown Module Static Gate & Quarantine', () => {
  test('compiles @/* aliases cleanly across tsc and Bun.build (both file extension omission and directory index)', async () => {
    const ws = makeTestWorkspace('baijing-alias-ok-');
    const store = createStore(ws);

    mkdirSync(join(ws, 'grow', 'ui', 'src', 'modules', 'mytool'), { recursive: true });
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'modules', 'mytool', 'SubPanel.tsx'),
      `import React from 'react';
export function SubPanel({ tag }: { tag: string }) {
  return <span>SUBPANEL_{tag}</span>;
}
`
    );
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'modules', 'mytool', 'index.tsx'),
      `import React from 'react';
import { GlassSelect } from '@/lib/glass';
import { useCollection } from '@/lib/useCollection';
import { useKV } from '@/lib/useKV';
import type { CanvasModuleProps } from '../registry';
import { SubPanel } from './SubPanel';

// 注释中包含 <select> 或 transition-all 不得误触发门禁
export default function MyToolModule(props: CanvasModuleProps) {
  const col = useCollection('undeclared_col');
  const [theme] = useKV('undeclared:kv', 'porcelain');
  return (
    <div className="transition-transform duration-150">
      {/* <select> old comment </select> */}
      <GlassSelect label={props.moduleId} value={theme} />
      <SubPanel tag={col.name} />
    </div>
  );
}
`
    );
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'modules', 'registry.ts'),
      `import type { ComponentType } from 'react';
import MyToolModule from './mytool';
export interface CanvasModuleProps { moduleId: string; onAskAI?: (prompt: string) => void; onRollbackLastSnapshot?: () => Promise<void>; }
export interface CanvasModuleDef {
  id: string;
  title: string;
  filePath: string;
  component?: ComponentType<CanvasModuleProps>;
  collections?: string[];
  kvKeys?: string[];
}
export const modules: CanvasModuleDef[] = [
  { id: 'mytool', title: '我的工具', filePath: 'ui/src/modules/mytool/index.tsx', component: MyToolModule, collections: [], kvKeys: [] },
];
`
    );
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'main.tsx'),
      `import React from 'react';
import { GlassSelect } from '@/lib/glass';
import { BuiltinTerminal } from './modules/codeg/BuiltinTerminal';
import { modules } from '@/modules/registry';

export function BootProbe() {
  return <div><GlassSelect label="root" value="v1" /><BuiltinTerminal />{modules.length}</div>;
}
console.log(BootProbe);
`
    );

    const warnings: string[] = [];
    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: () => {},
      onSwap: () => {},
      onExternalStable: () => {},
      onEvent: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });

    try {
      const res = await builder.build('turn');
      expect(res.ok).toBe(true);
      expect(res.quarantinedModules).toEqual([]);

      const bundledJs = readdirSync(join(store.paths.buildLiveDir, 'assets'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(store.paths.buildLiveDir, 'assets', f), 'utf8'))
        .join('\n');
      expect(bundledJs).toContain('GLASS_SELECT_OK');
      expect(bundledJs).toContain('SUBPANEL_');

      // 非阻断元数据校验应发出 warn 提醒未在 registry.ts 声明的 useCollection / useKV
      expect(warnings.some((w) => w.includes('undeclared_col'))).toBe(true);
      expect(warnings.some((w) => w.includes('undeclared:kv'))).toBe(true);
    } finally {
      builder.stopWatcher();
      store.close();
    }
  }, 30_000);

  test('blocks <select>, transition-all / transition: all, and cross-module relative imports on turn build, then quarantines only broken modules when allowQuarantine is true', async () => {
    const ws = makeTestWorkspace('baijing-gate-quarantine-');
    const store = createStore(ws);

    // 1. 合法好模块（使用 @/lib/glass 别名组件，验证隔离影子目录 shadowUiDir 也能正常解析 @/*！）
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'modules', 'HealthyGlass.tsx'),
      `import React from 'react';
import { GlassSelect } from '@/lib/glass';
import type { CanvasModuleProps } from './registry';

export default function HealthyGlass(props: CanvasModuleProps) {
  return <div>HEALTHY_ALIAS_ALIVE:<GlassSelect label={props.moduleId} value="ok" /></div>;
}
`
    );

    // 2. 违规模块 A：写了原生 <select> 和 transition-all
    const badSelectPath = join(ws, 'grow', 'ui', 'src', 'modules', 'BadSelectMod.tsx');
    const badSelectSrc = `import React from 'react';
import type { CanvasModuleProps } from './registry';

export default function BadSelectMod(props: CanvasModuleProps) {
  return (
    <div className="p-2 transition-all">
      <select defaultValue={props.moduleId}>
        <option value="a">A</option>
      </select>
    </div>
  );
}
`;
    writeFileSync(badSelectPath, badSelectSrc);

    // 3. 违规模块 B：跨独立模块直接相对 import ./HealthyGlass 且包含 inline transition: all
    const badCoupledPath = join(ws, 'grow', 'ui', 'src', 'modules', 'BadCoupledMod.tsx');
    const badCoupledSrc = `import React from 'react';
import HealthyGlass from './HealthyGlass';
import type { CanvasModuleProps } from './registry';

export default function BadCoupledMod(props: CanvasModuleProps) {
  return <div style={{ transition: 'all 0.2s ease' }}><HealthyGlass {...props} /></div>;
}
`;
    writeFileSync(badCoupledPath, badCoupledSrc);

    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'modules', 'registry.ts'),
      `import type { ComponentType } from 'react';
import HealthyGlass from './HealthyGlass';
import BadSelectMod from './BadSelectMod';
import BadCoupledMod from './BadCoupledMod';
export interface CanvasModuleProps { moduleId: string; onAskAI?: (prompt: string) => void; onRollbackLastSnapshot?: () => Promise<void>; }
export interface CanvasModuleDef { id: string; title: string; filePath: string; component?: ComponentType<CanvasModuleProps>; }
export const modules: CanvasModuleDef[] = [
  { id: 'healthy', title: '健康玻璃模块', filePath: 'ui/src/modules/HealthyGlass.tsx', component: HealthyGlass },
  { id: 'bad-select', title: '原生下拉违规模块', filePath: 'ui/src/modules/BadSelectMod.tsx', component: BadSelectMod },
  { id: 'bad-coupled', title: '跨模块耦合违规模块', filePath: 'ui/src/modules/BadCoupledMod.tsx', component: BadCoupledMod },
];
`
    );
    writeFileSync(
      join(ws, 'grow', 'ui', 'src', 'main.tsx'),
      `import React from 'react';
import { modules } from '@/modules/registry';
console.log('registered:', modules.length, React.version);
`
    );

    // 先直接验证毫秒级静态扫描器的行号与错误格式
    const directScan = scanSelfGrownModules(join(ws, 'grow', 'ui'));
    expect(directScan.ok).toBe(false);
    expect(directScan.output).toContain('error BAIJING_UI:');
    expect(directScan.output).toContain('GlassSelect');
    expect(directScan.output).toContain('transition: all / transition-all');
    expect(directScan.output).toContain('@/lib/bus');

    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: () => {},
      onSwap: () => {},
      onExternalStable: () => {},
    });

    try {
      // AI 自愈回合（reason = 'turn'，默认 allowQuarantine = false）：必须硬拦截报错，促使 AI 改用 GlassSelect / bus
      const turnRes = await builder.build('turn');
      expect(turnRes.ok).toBe(false);
      expect(turnRes.error).toContain('error BAIJING_UI:');
      expect(turnRes.error).toContain('GlassSelect');
      expect(turnRes.error).toContain('transition: all / transition-all');
      expect(turnRes.error).toContain('@/lib/bus');

      // 开启隔离舱（allowQuarantine: true）：仅将两个违规模块精准送入隔离舱，HealthyGlass 与整张画布完好上线！
      const quarantinedRes = await builder.build('boot', { allowQuarantine: true });
      expect(quarantinedRes.ok).toBe(true);
      const qFiles = (quarantinedRes.quarantinedModules ?? []).map((m) => m.filePath).sort();
      expect(qFiles).toEqual([
        'grow/ui/src/modules/BadCoupledMod.tsx',
        'grow/ui/src/modules/BadSelectMod.tsx',
      ]);

      // 磁盘上的用户源文件必须完好未动
      expect(readFileSync(badSelectPath, 'utf8')).toBe(badSelectSrc);
      expect(readFileSync(badCoupledPath, 'utf8')).toBe(badCoupledSrc);

      // 线上产物中必须保留 HealthyGlass 及其 @/lib/glass 依赖，且包含隔离恢复卡片文案
      const bundledJs = readdirSync(join(store.paths.buildLiveDir, 'assets'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(store.paths.buildLiveDir, 'assets', f), 'utf8'))
        .join('\n');
      expect(bundledJs).toContain('HEALTHY_ALIAS_ALIVE');
      expect(bundledJs).toContain('GLASS_SELECT_OK');
      expect(bundledJs).toContain('该模块编译异常，已自动隔离保护');
    } finally {
      builder.stopWatcher();
      store.close();
    }
  }, 30_000);

  test('resolves lucide-react, @ui-sdk/react/toast, @ui-sdk/core, @xterm/xterm, and full real grow/ui in cross-drive workspace without local node_modules', async () => {
    const extWs = mkdtempSync(join(tmpdir(), 'baijing-cross-drive-real-ui-'));
    tempDirs.push(extWs);
    const repoPaths = resolveWorkspacePaths();

    // 将真实仓库 grow/ 完整复制到无本地 node_modules 的系统临时目录（跨盘 C:\...\Temp <-> D:\BaiJing）
    cpSync(repoPaths.growDir, join(extWs, 'grow'), { recursive: true });

    // 同时放入一个显式引用 lucide-react、@ui-sdk/react/toast、@xterm/xterm 与 @/lib/glass 的自生长模块
    writeFileSync(
      join(extWs, 'grow', 'ui', 'src', 'modules', 'ExternalDepsProbe.tsx'),
      `import React from 'react';
import { Sparkles } from 'lucide-react';
import { createToaster } from '@ui-sdk/react/toast';
import { Terminal } from '@xterm/xterm';
import { GlassButton } from '@/lib/glass';
import type { CanvasModuleProps } from './registry';

const probeToaster = createToaster();

export default function ExternalDepsProbe(props: CanvasModuleProps) {
  void probeToaster;
  void Terminal;
  return (
    <div className="flex items-center gap-2">
      <Sparkles className="h-4 w-4" />
      <GlassButton>{props.moduleId}:CROSS_DRIVE_DEPS_OK</GlassButton>
    </div>
  );
}
`
    );

    const store = createStore(extWs);
    const builder = createBuilder(store.paths, {
      isInternalBusy: () => false,
      onStatus: () => {},
      onSwap: () => {},
      onExternalStable: () => {},
    });

    try {
      expect(existsSync(join(extWs, 'node_modules'))).toBe(false);
      const res = await builder.build('boot');
      expect(res.error).toBeUndefined();
      expect(res.ok).toBe(true);
      expect(res.quarantinedModules ?? []).toEqual([]);
      // 严禁在外部工作区目录污染出 node_modules
      expect(existsSync(join(extWs, 'node_modules'))).toBe(false);
      expect(existsSync(join(store.paths.buildLiveDir, 'assets', 'main.js'))).toBe(true);
      expect(existsSync(join(store.paths.buildLiveDir, 'assets', 'styles.css'))).toBe(true);
    } finally {
      builder.stopWatcher();
      store.close();
    }
  }, 45_000);
});

describe('Deepwater Guard 3: collections.summarize Legacy Field Schema & Type Distribution', () => {
  test('computes accurate fieldSchema and schemaHint for mixed historical types (capped at latest 200 rows) and empty collections', () => {
    const store = createCollectionStore({ ...resolveWorkspacePaths(), collectionsDbPath: ':memory:' });
    try {
      // 1. 无记录时返回空对象和空串，且保持基础字段兼容
      const emptySum = store.summarize('empty_ledger');
      expect(emptySum).toEqual({
        name: 'empty_ledger',
        count: 0,
        sample: [],
        fieldSchema: {},
        schemaHint: '',
      });

      // 2. 插入 185 条 amount 为 number + 15 条 amount 为 string（共 200 条），验证精确匹配规范示例
      const items: Array<{ id: string; data: Record<string, unknown> }> = [];
      for (let i = 0; i < 185; i++) {
        items.push({ id: `num_${i}`, data: { amount: i + 10, title: `账单 ${i}` } });
      }
      for (let i = 0; i < 15; i++) {
        items.push({ id: `str_${i}`, data: { amount: `${i}.99`, title: `历史文本账单 ${i}` } });
      }
      store.bulkUpsert('expenses', items);

      const sum200 = store.summarize('expenses', 2);
      expect(sum200.name).toBe('expenses');
      expect(sum200.count).toBe(200);
      expect(sum200.sample.length).toBe(2);
      expect(sum200.fieldSchema).toEqual({
        amount: 'number(185), string(15)',
        title: 'string(200)',
      });
      expect(sum200.schemaHint).toBe(
        '存量字段结构: amount[number(185), string(15)], title[string(200)] — 修改模块时必须兼容既有字段与历史类型'
      );

      // 3. 覆盖全部 6 种运行时值类型（number / string / boolean / array / object / null）及 > 200 条上限裁剪
      const richItems: Array<{ id: string; data: Record<string, unknown> }> = [];
      // 最早的 20 条拥有 legacyOnly 字段，当总数达到 220 条时它们不在最近 200 条窗口内
      for (let i = 0; i < 20; i++) {
        richItems.push({ id: `old_${i}`, data: { legacyOnly: true, payload: null } });
      }
      for (let i = 0; i < 200; i++) {
        const payload =
          i < 80 ? { nested: i }
          : i < 130 ? [i]
          : i < 170 ? true
          : null;
        richItems.push({ id: `recent_${i}`, data: { payload } });
      }
      store.bulkUpsert('rich_records', richItems);

      const richSum = store.summarize('rich_records', 3);
      expect(richSum.count).toBe(220);
      expect(richSum.sample.length).toBe(3);
      expect(richSum.fieldSchema).toEqual({
        payload: 'object(80), array(50), boolean(40), null(30)',
      });
      expect(richSum.fieldSchema.legacyOnly).toBeUndefined();
      expect(richSum.schemaHint).toContain('payload[object(80), array(50), boolean(40), null(30)]');
    } finally {
      store.close();
    }
  });
});

describe('Deepwater Guard 4: Strict CSP Header on Core HTML Responses', () => {
  test('attaches strict Content-Security-Policy blocking public outbound connections on /, /index.html, fallback HTML, and 401 HTML without breaking API or WebSocket', async () => {
    expect(FRONTEND_HTML_CSP).toBe(EXPECTED_CSP);

    const wsDir = makeTestWorkspace('baijing-csp-');
    writeFileSync(join(wsDir, 'grow', 'ui', 'src', 'main.tsx'), 'export const appReady = 1;\n');
    const token = 'csp-guard-secret-token-2026';
    const app = startCoreServer({
      port: 0,
      token,
      workspaceDir: wsDir,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    const base = `http://127.0.0.1:${app.port}`;

    try {
      // 1. 未授权访问 GET / (401 HTML) 携带严格 CSP 头
      const unauthRes = await fetch(`${base}/`);
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get('content-security-policy')).toBe(EXPECTED_CSP);

      // 2. 构建尚未产出 build-live/index.html 时的回退准备页 (fallbackHtml) 携带严格 CSP 头，且不含违反 script-src 'self' 的内联 <script>
      const fallbackRes = await fetch(`${base}/?token=${encodeURIComponent(token)}`);
      expect(fallbackRes.status).toBe(200);
      expect(fallbackRes.headers.get('content-security-policy')).toBe(EXPECTED_CSP);
      const fallbackBody = await fallbackRes.text();
      expect(fallbackBody).not.toContain('<script>');

      // 3. 执行构建产出正式 build-live/index.html 后，GET / 与 GET /index.html 均携带严格 CSP 头
      const buildRes = await app.builder.build('boot');
      expect(buildRes.ok).toBe(true);

      for (const route of ['/', '/index.html']) {
        const htmlRes = await fetch(`${base}${route}?token=${encodeURIComponent(token)}`);
        expect(htmlRes.status).toBe(200);
        const csp = htmlRes.headers.get('content-security-policy') ?? '';
        expect(csp).toBe(EXPECTED_CSP);
        // 确认 connect-src 仅允许 'self' 与本机回环，严禁公网 https: / * 通配外联
        expect(csp).toContain("default-src 'self'");
        expect(csp).toContain("script-src 'self'");
        expect(csp).toContain("object-src 'none'");
        expect(csp).not.toContain('https:');
      }

      // 4. /api/* JSON 接口与 /ws WebSocket 升级握手不受影响
      const apiRes = await fetch(`${base}/api/watchdog`, { headers: { 'X-Baijing-Token': token } });
      expect(apiRes.status).toBe(200);
      expect(await apiRes.json()).toMatchObject({ ok: true });

      const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws?token=${encodeURIComponent(token)}`);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', reject, { once: true });
      });
      ws.close();
    } finally {
      await app.stop();
    }
  }, 30_000);
});
