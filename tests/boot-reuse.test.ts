import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuilder } from '../core/builder';
import { resolveWorkspacePaths } from '../core/store';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'nion-boot-'));
  roots.push(root);
  const paths = resolveWorkspacePaths(root);
  const ui = join(paths.growDir, 'ui');
  const main = join(ui, 'src', 'main.tsx');
  const js = join(paths.buildLiveDir, 'assets', 'main.js');
  mkdirSync(join(paths.growDir, 'brains'));
  writeFileSync(join(ui, 'index.html'), '<div id="root"></div>');
  writeFileSync(main, 'console.log("BOOT_A")');
  const events: string[] = [];
  const start = () => createBuilder(paths, {
    isInternalBusy: () => false, onExternalStable() {},
    onStatus: s => events.push(s.status), onSwap: s => events.push(`${s.reason}:${s.buildVersion}`),
  });
  return { root, paths, ui, main, js, start, events };
}

test('verified boot leaves both build slots in place; edited sources and damaged chunks rebuild', async () => {
  const { paths, main, js, start, events } = fixture();
  expect(await start().build('boot')).toMatchObject({ ok: true, buildVersion: 1 });
  const builder = start();
  const inode = statSync(js).ino;
  expect(await builder.build('boot')).toMatchObject({ ok: true, buildVersion: 1 });
  expect(existsSync(paths.buildPrevDir)).toBe(false);
  expect(statSync(js).ino).toBe(inode);
  expect(events).toEqual(['building', 'ok', 'boot:1', 'building', 'ok', 'boot:1']);
  expect(builder.getState()).toMatchObject({ buildStatus: 'ok', lastBuildError: null, quarantinedModules: [] });

  const old = statSync(main);
  writeFileSync(main, 'console.log("BOOT_B")');
  utimesSync(main, old.atime, old.mtime);
  expect((await start().build('boot')).ok).toBe(true);
  expect(readFileSync(js, 'utf8')).toContain('BOOT_B');
  expect(readFileSync(join(paths.buildPrevDir, 'assets', 'main.js'), 'utf8')).toContain('BOOT_A');
  writeFileSync(js, readFileSync(js, 'utf8').replace('BOOT_B', 'BROKEN'));
  expect((await start().build('boot')).ok).toBe(true);
  expect(readFileSync(js, 'utf8')).toContain('BOOT_B');
  expect((await start().build('turn')).ok).toBe(true);
  expect(readFileSync(join(paths.buildPrevDir, 'assets', 'main.js'), 'utf8')).toContain('BOOT_B');
}, 60_000);

test('boot rebuilds after config changes and when the published HTML or stamp is damaged', async () => {
  const { root, paths, js, start } = fixture();
  const boot = async () => {
    const result = await start().build('boot');
    expect(result.ok, result.error).toBe(true);
    return statSync(js).ino;
  };
  const original = await boot();
  expect(await boot()).toBe(original);
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  expect(await boot()).not.toBe(original);
  const html = join(paths.buildLiveDir, 'index.html');
  writeFileSync(html, 'damaged');
  const repaired = await boot();
  expect(readFileSync(html, 'utf8')).toBe('<div id="root"></div>');
  writeFileSync(join(paths.buildLiveDir, '.boot.sha256'), 'partial');
  expect(await boot()).not.toBe(repaired);
}, 60_000);

test('a module outside the covered trees cannot leave a reusable stale bundle', async () => {
  const { root, main, js, start } = fixture();
  const outside = join(root, 'external.ts');
  writeFileSync(main, 'import { message } from "../../../external"; console.log(message);');
  for (const value of ['BEFORE', 'AFTER']) {
    writeFileSync(outside, `export const message = "${value}";`);
    const result = await start().build('boot');
    expect(result.ok, result.error).toBe(true);
    expect(readFileSync(js, 'utf8')).toContain(value);
  }
}, 30_000);

test('changed adapter must still pass typecheck; previous canvas survives a failed boot', async () => {
  const { paths, js, start } = fixture();
  expect((await start().build('boot')).ok).toBe(true);
  writeFileSync(join(paths.growDir, 'brains', 'changed.ts'), 'const bad: number = "x";');
  const result = await start().build('boot');
  expect(result.ok).toBe(false);
  expect(result.error).toContain('TS2322');
  expect(readFileSync(js, 'utf8')).toContain('BOOT_A');
  expect(existsSync(paths.buildPrevDir)).toBe(false);
}, 30_000);

test('a quarantined boot is rechecked on restart, including after repair', async () => {
  const { ui, paths, main, js, start } = fixture();
  writeFileSync(main, 'import { Broken } from "./modules/registry"; console.log(Broken);');
  const module = join(ui, 'src', 'modules', 'Broken.ts');
  writeFileSync(join(ui, 'src', 'modules', 'registry.ts'), `
    export interface CanvasModuleProps { moduleId: string; onAskAI?: (prompt: string) => void; }
    export { Broken } from "./Broken";
  `);
  writeFileSync(module, 'export const Broken: number = "no";');
  for (let i = 0; i < 2; i++) {
    const result = await start().build('boot');
    expect(result.ok, result.error).toBe(true);
    expect(result.quarantinedModules?.map(m => m.filePath)).toEqual(['grow/ui/src/modules/Broken.ts']);
    expect(readFileSync(js, 'utf8')).toContain('/api/snapshots/rollback-latest');
  }
  expect(existsSync(paths.buildPrevDir)).toBe(true);
  writeFileSync(module, 'export const Broken: number = 1;');
  expect(await start().build('boot')).toMatchObject({ ok: true, quarantinedModules: [] });
  expect(readFileSync(js, 'utf8')).not.toContain('/api/snapshots/rollback-latest');
}, 60_000);
