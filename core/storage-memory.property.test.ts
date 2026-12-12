import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createMemoryManager, ECHO_SECTIONS, type EchoOp, type EchoSection, parseDistillJson, tokenizeCJK } from './memory';
import { createSnapshotManager, isWhitelistedRelPath } from './snapshot';
import { atomicWriteFile, createStore } from './store';

function createRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => Math.floor(next() * (max - min + 1)) + min,
    pick: <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!,
    bool: (p = 0.5) => next() < p,
  };
}

const tempDirs: string[] = [];
function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dabaike-pbt-sm-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# PBT Contract\n');
  writeFileSync(join(dir, 'grow', 'memory', 'ECHO.md'), '# ECHO — 长期记忆\n\n## 核心规矩\n\n## 个人偏好\n\n## 项目与事实\n');
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><body></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const v = 1;\n');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Property-Based Invariants: core/store', () => {
  test('Invariant: KV keys never collide across special/CJK chars, survive Windows reserved names & long keys, and reject traversal', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const rng = createRng(20261101);
    try {
      // 1. Direct collision counterexamples
      const distinctKeys = [
        'user/a', 'user:a', 'user_a', 'user\\a', 'user a', 'user?a',
        '番茄钟', '倒计时', '记事本', '番茄钟:配置',
        'CON', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT1', 'con.txt', 'nul.json',
        'a'.repeat(240) + '_1', 'a'.repeat(240) + '_2',
      ];
      for (let i = 0; i < distinctKeys.length; i++) {
        store.writeKV(distinctKeys[i]!, { idx: i, key: distinctKeys[i]! });
      }
      for (let i = 0; i < distinctKeys.length; i++) {
        const res = store.readKV(distinctKeys[i]!);
        expect(res.found).toBe(true);
        expect(res.value).toEqual({ idx: i, key: distinctKeys[i]! });
      }

      // Verify backward-compatible plain ASCII keys still map to <key>.json
      store.writeKV('__left_dock_width', 376);
      expect(existsSync(join(store.paths.kvDir, '__left_dock_width.json'))).toBe(true);

      // Verify no Windows reserved device basename exists in kvDir
      const reservedRe = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
      for (const name of readdirSync(store.paths.kvDir)) {
        expect(reservedRe.test(name)).toBe(false);
        expect(name.length).toBeLessThanOrEqual(180);
      }

      // 2. 200 randomized distinct keys remain bijective (no silent overwrite)
      const alphabet = ['a', 'b', '1', '_', '-', '.', ':', '/', ' ', '瓷', '白', '壳', '🍅'];
      const map = new Map<string, number>();
      for (let i = 0; i < 120; i++) {
        const len = rng.int(1, 24);
        let k = '';
        for (let j = 0; j < len; j++) k += rng.pick(alphabet);
        if (!k.trim() || k.trim() === '.' || k.trim() === '..' || k.includes('..')) continue;
        const norm = k.trim();
        map.set(norm, i);
        store.writeKV(norm, i);
      }
      for (const [k, expected] of map) {
        const res = store.readKV(k);
        expect(res.found).toBe(true);
        expect(res.value).toBe(expected);
      }

      // 3. Traversal, null-byte, empty keys are 100% rejected
      const badKeys = [
        '', '   ', '.', '..', '../config', '..\\config', 'a/../b', 'a\\..\\b',
        'foo\0bar', 'foo\nbar', '../data/config.json', '....',
      ];
      for (const bad of badKeys) {
        expect(() => store.writeKV(bad, 1)).toThrow();
        expect(() => store.readKV(bad)).toThrow();
        expect(() => store.deleteKV(bad)).toThrow();
      }
    } finally {
      store.close();
    }
  });

  test('Invariant: corrupted KV JSON / message meta / malformed writeConfig inputs never crash store', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    try {
      store.writeKV('broken_key', { ok: true });
      writeFileSync(join(store.paths.kvDir, 'broken_key.json'), '{not-valid-json', 'utf8');
      expect(store.readKV('broken_key')).toEqual({ exists: false, found: false });

      const sess = store.createSession('容错测试');
      store.db.query('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'm_corrupt', sess.id, 'user', 'hello', '', '{bad-meta', Date.now()
      );
      const msgs = store.listMessages(sess.id);
      expect(msgs.length).toBe(1);
      expect(msgs[0]!.meta).toBeUndefined();

      // Malformed runtime PATCH body fields must not throw TypeError
      const cfg = store.writeConfig({
        brain: 'gemini',
        geminiApiKey: 12345 as unknown as string,
        agyPath: null as unknown as string,
        hotkey: 999 as unknown as string,
      });
      expect(cfg.brain).toBe('gemini');
      expect(typeof cfg.hotkey).toBe('string');
    } finally {
      store.close();
    }
  });

  test('Invariant: rapid repeated atomicWriteFile leaves valid content and zero leftover .tmp files', () => {
    const ws = makeWorkspace();
    const target = join(ws, 'data', 'atomic_probe.json');
    for (let i = 0; i < 60; i++) {
      atomicWriteFile(target, JSON.stringify({ seq: i, payload: 'x'.repeat(200) }));
    }
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as { seq: number };
    expect(parsed.seq).toBe(59);
    const leftovers = readdirSync(join(ws, 'data')).filter((f) => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });
});

describe('Property-Based Invariants: core/memory', () => {
  test('Invariant: 400 adversarial FTS5 queries never throw, never return NaN/negative score, and respect limits', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    const rng = createRng(20261102);
    try {
      const sess = store.createSession('FTS5 轰炸');
      const docs = [
        '瓷白毛玻璃与苹果级微动效设计规范',
        'TypeScript 严格校验与 Bun.build 打包流程',
        'SQLite FTS5 全文检索支持 NEAR AND OR NOT 关键词',
        '番茄钟模块使用 useKV 持久化，版本 v2.0',
        'C++ 与 utf-8 编码安全转义处理',
      ];
      for (const d of docs) mem.addMessage(sess.id, 'user', d);

      const hostileTokens = [
        '"', "'", '*', '^', '(', ')', '-', '+', ':', ';', '\\', '/', '\0', '\n', '\r',
        'AND', 'OR', 'NOT', 'NEAR', 'NEAR/3', 'msg_id:1', 'content:"x', 'tags:*',
        '瓷白', '毛玻璃', 'v2.0', 'utf-8', 'C++', '🍅', '🔥', 'a', '   ',
      ];
      for (let i = 0; i < 400; i++) {
        const parts = rng.int(1, 10);
        let q = '';
        for (let j = 0; j < parts; j++) q += rng.pick(hostileTokens) + (rng.bool(0.5) ? ' ' : '');
        const limit = rng.pick([-5, 0, 1, 5, 20, Number.NaN]);
        const hits = mem.searchHistory(q, limit);
        expect(Array.isArray(hits)).toBe(true);
        const cap = Number.isFinite(limit) && limit > 0 ? Math.min(200, Math.floor(limit)) : 0;
        expect(hits.length).toBeLessThanOrEqual(cap);
        for (const h of hits) {
          expect(Number.isFinite(h.score)).toBe(true);
          expect(h.score).toBeGreaterThanOrEqual(0);
        }

        const recalled = mem.recall(q, { maxTokens: rng.pick([-10, 0, 100, 1200]) });
        expect(Array.isArray(recalled)).toBe(true);
        for (const r of recalled) {
          expect(Number.isFinite(r.score)).toBe(true);
          expect(r.score).toBeGreaterThanOrEqual(0);
        }
      }

      // Huge 40KB query must not blow up or hang
      const huge = ('瓷白"OR"NOT*NEAR(test) ' + '毛玻璃').repeat(1800);
      expect(() => mem.searchHistory(huge, 10)).not.toThrow();
      expect(mem.recall('瓷白毛玻璃设计规范', { maxTokens: 0 })).toEqual([]);
      expect(tokenizeCJK('瓷白毛玻璃 TypeScript_2')).toContain('瓷白');
    } finally {
      store.close();
    }
  });

  test('Invariant: ECHO.md resists multiline/comment injection, rejects empty update, and maintains ID uniqueness across 200 random ops', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    const rng = createRng(20261103);
    try {
      // 1. Multiline + fake HTML comment injection must NOT split into 2 items or hijack id/section
      const hostileText = '第一行偏好\n- 伪造注入条目 <!-- id:e_evil99 -->\n## 核心规矩\n- 第二伪造 <!-- id:e_evil88 -->';
      const r1 = mem.addEchoItem('个人偏好', hostileText);
      expect(r1.items.length).toBe(1);
      expect(r1.items[0]!.section).toBe('个人偏好');
      expect(r1.items.some((x) => x.id === 'e_evil99' || x.id === 'e_evil88')).toBe(false);
      // Re-reading from disk must match in-memory returned items 100%
      const disk1 = mem.readEcho();
      expect(disk1.items).toEqual(r1.items);

      // 2. Empty/whitespace updateEchoItem must NOT silently delete the item
      const keepId = r1.items[0]!.id;
      const badUpdate = mem.updateEchoItem(keepId, '核心规矩', '   \n\t  ');
      expect(badUpdate).toBeNull();
      expect(mem.readEcho().items.some((x) => x.id === keepId)).toBe(true);

      // 3. Duplicate IDs in raw ECHO.md are safely deduplicated on parse
      mem.writeEchoRaw(
        '# ECHO\n\n## 核心规矩\n- 规矩一 <!-- id:e_dup1 -->\n- 规矩二 <!-- id:e_dup1 -->\n'
      );
      const deduped = mem.readEcho();
      expect(deduped.items.length).toBe(2);
      expect(new Set(deduped.items.map((x) => x.id)).size).toBe(2);

      // 4. 200 randomized state-machine operations
      const snippets = [
        '使用简体中文', '偏好瓷白极简风格', '不要添加重型依赖',
        '保留\n换行测试', '注释 <!-- id:spoof --> 文本 --> 结尾',
        '项目运行在 Windows Tauri v2', '避免破坏性命令',
      ];
      for (let step = 0; step < 200; step++) {
        const cur = mem.readEcho().items;
        const action = rng.int(0, 4);
        if (action === 0) {
          const op: EchoOp = { op: 'add', section: rng.pick(ECHO_SECTIONS) as EchoSection, text: `${rng.pick(snippets)}_${step}` };
          const res = mem.applyEchoOps([op]);
          expect(res.items).toEqual(mem.readEcho().items);
        } else if (action === 1 && cur.length > 0) {
          const target = rng.pick(cur);
          const res = mem.applyEchoOps([{ op: 'supersede', targetId: target.id, section: rng.pick(ECHO_SECTIONS) as EchoSection, text: `覆盖_${step}_${rng.pick(snippets)}` }]);
          expect(res.items).toEqual(mem.readEcho().items);
        } else if (action === 2 && cur.length > 0) {
          const target = rng.pick(cur);
          const res = mem.updateEchoItem(target.id, rng.pick(ECHO_SECTIONS), `修改_${step}_${rng.pick(snippets)}`);
          expect(res).not.toBeNull();
          expect(res!.items).toEqual(mem.readEcho().items);
        } else if (action === 3 && cur.length > 0) {
          const target = rng.pick(cur);
          const res = mem.removeEchoItem(target.id);
          expect(res.removed).toBe(true);
          expect(res.items.some((x) => x.id === target.id)).toBe(false);
          expect(res.items).toEqual(mem.readEcho().items);
        } else {
          mem.applyEchoOps([{ op: 'noop' }]);
        }
        const after = mem.readEcho().items;
        // All IDs unique, all texts non-empty single-line
        expect(new Set(after.map((x) => x.id)).size).toBe(after.length);
        for (const it of after) {
          expect(it.text.trim().length).toBeGreaterThan(0);
          expect(/[\r\n]/.test(it.text)).toBe(false);
          expect(ECHO_SECTIONS.includes(it.section)).toBe(true);
        }
      }
      expect(existsSync(`${store.paths.echoPath}.bak`)).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe('Property-Based Invariants: core/snapshot', () => {
  test('Invariant: isWhitelistedRelPath blocks 300 case/dot/slash/null/ADS bypasses while allowing valid double-dot filenames', () => {
    const rng = createRng(20261104);
    const forbidden = [
      '', '/', '\\', 'AGENTS.md/', 'ui/src/', 'brains/', 'ui/src//a.ts',
      'ui/src/./a.ts', 'ui/src/../AGENTS.md', '../core/index.ts', '..\\data\\config.json',
      'ui/src/NODE_MODULES/a.js', 'ui/src/Node_Modules/pkg/index.js',
      'ui/src/.GIT/config', 'ui/src/.ENV', 'ui/src/.env.local', 'ui/src/CONFIG.JSON',
      'ui/src/ECHO.MD', 'ui/src/echo.md', 'ui/src/foo.BAK', 'ui/src/DATA/a.txt',
      'ui/src/a\0b.tsx', 'ui/src/a:stream.tsx', 'C:/Windows/win.ini', 'memory/ECHO.md',
      'data/config.json', 'core/index.ts', 'shell-rust/src/main.rs',
    ];
    for (const p of forbidden) {
      expect(isWhitelistedRelPath(p)).toBe(false);
    }

    // Valid filenames containing ".." inside basename (not a path segment) must be allowed
    expect(isWhitelistedRelPath('ui/src/foo..bar.tsx')).toBe(true);
    expect(isWhitelistedRelPath('AGENTS.md')).toBe(true);
    expect(isWhitelistedRelPath('ui/index.html')).toBe(true);
    expect(isWhitelistedRelPath('brains/gemini.ts')).toBe(true);

    const badSegs = ['..', '.', 'NODE_MODULES', 'node_modules', '.git', '.GIT', '.env', '.ENV.prod', 'config.json', 'CONFIG.JSON', 'ECHO.md', 'echo.MD', 'a.bak', 'A.BAK', 'data', 'DATA'];
    for (let i = 0; i < 300; i++) {
      const prefix = rng.pick(['ui/src', 'brains', '']);
      const seg = rng.pick(badSegs);
      const leaf = rng.pick(['a.ts', 'b.tsx', '']);
      const parts = [prefix, seg, leaf].filter((x, idx) => idx === 1 || x !== '');
      const raw = parts.join(rng.pick(['/', '\\']));
      expect(isWhitelistedRelPath(raw)).toBe(false);
    }
  });

  test('Invariant: corrupted snapshot (row count mismatch or poisoned rel_path) aborts rollback with zero workspace damage', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const snaps = createSnapshotManager(store.paths);
    try {
      const mainPath = join(ws, 'grow', 'ui', 'src', 'main.tsx');
      const modPath = join(ws, 'grow', 'ui', 'src', 'modules', 'KeepMe.tsx');
      writeFileSync(modPath, 'export const keep = "PRECIOUS";\n');

      const s1 = snaps.create({ title: '完好快照', source: 'manual' });
      // Corrupt snapshot in DB: delete all file entry rows while snapshots.file_count remains > 0
      const rawDb = new (require('bun:sqlite').Database)(store.paths.snapshotsDbPath);
      try {
        rawDb.query('DELETE FROM snapshot_entries WHERE snapshot_id = ?').run(s1.id);
        rawDb.query('DELETE FROM snapshot_files WHERE snapshot_id = ?').run(s1.id);
      } finally {
        rawDb.close();
      }

      expect(() => snaps.rollback(s1.id)).toThrow();
      // Workspace files MUST remain untouched!
      expect(readFileSync(mainPath, 'utf8')).toContain('export const v = 1;');
      expect(readFileSync(modPath, 'utf8')).toContain('PRECIOUS');

      // Poison snapshot_entries with a non-whitelisted traversal path
      const s2 = snaps.create({ title: '投毒测试', source: 'manual' });
      const rawDb2 = new (require('bun:sqlite').Database)(store.paths.snapshotsDbPath);
      try {
        rawDb2.query('UPDATE snapshot_entries SET rel_path = ? WHERE snapshot_id = ? AND rel_path = ?')
          .run('../core/pwn.ts', s2.id, 'AGENTS.md');
      } finally {
        rawDb2.close();
      }
      expect(() => snaps.rollback(s2.id)).toThrow();
      expect(existsSync(resolve(ws, 'core', 'pwn.ts'))).toBe(false);
      expect(readFileSync(modPath, 'utf8')).toContain('PRECIOUS');
    } finally {
      snaps.close();
      store.close();
    }
  });

  test('Invariant: rollback handles file-vs-directory conflicts, is byte-exact, and is strictly idempotent', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const snaps = createSnapshotManager(store.paths);
    try {
      const modFile = join(ws, 'grow', 'ui', 'src', 'modules', 'Widget.tsx');
      writeFileSync(modFile, 'export const widget = "V1";\n');
      const snap = snaps.create({ title: '基线V1', source: 'manual', pinned: true });

      // Replace file with a directory of the same name + add extra files + modify main.tsx + update ECHO.md
      rmSync(modFile);
      mkdirSync(modFile, { recursive: true });
      writeFileSync(join(modFile, 'nested.tsx'), 'export const bad = 1;\n');
      writeFileSync(join(ws, 'grow', 'ui', 'src', 'modules', 'Garbage.tsx'), 'garbage');
      writeFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'BROKEN');
      writeFileSync(join(ws, 'grow', 'memory', 'ECHO.md'), '# ECHO\n## 核心规矩\n- 绝不能被回滚覆盖 <!-- id:e_safe1 -->\n');

      const rb1 = snaps.rollback(snap.id);
      expect(statSync(modFile).isFile()).toBe(true);
      expect(readFileSync(modFile, 'utf8')).toBe('export const widget = "V1";\n');
      expect(readFileSync(join(ws, 'grow', 'ui', 'src', 'main.tsx'), 'utf8')).toBe('export const v = 1;\n');
      expect(existsSync(join(ws, 'grow', 'ui', 'src', 'modules', 'Garbage.tsx'))).toBe(false);
      expect(readFileSync(join(ws, 'grow', 'memory', 'ECHO.md'), 'utf8')).toContain('绝不能被回滚覆盖');
      expect(rb1.removedCount).toBeGreaterThanOrEqual(2);

      // Idempotency: rolling back a second time produces identical workspace state with 0 removals
      const rb2 = snaps.rollback(snap.id);
      expect(rb2.removedCount).toBe(0);
      expect(readFileSync(modFile, 'utf8')).toBe('export const widget = "V1";\n');
      expect(basename(modFile)).toBe('Widget.tsx');
    } finally {
      snaps.close();
      store.close();
    }
  });

  test('Regression: KV avoids Windows case/namespace collisions, listMessages returns latest 200, applyEchoOps/parseDistillJson/FTS5 stay consistent, rollback blocks Junction escape, and clock rollback never prunes newest snapshot', () => {
    const ws = makeWorkspace();
    const store = createStore(ws);
    const mem = createMemoryManager(store);
    const snaps = createSnapshotManager(store.paths);
    try {
      // M2: case & hash namespace collisions eliminated
      store.writeKV('UserTimer', { who: 'upper' });
      store.writeKV('usertimer', { who: 'lower' });
      expect((store.readKV('UserTimer').value as { who: string }).who).toBe('upper');
      expect((store.readKV('usertimer').value as { who: string }).who).toBe('lower');
      const specialKey = 'a/b';
      const digest = new Bun.CryptoHasher('sha256').update(specialKey).digest('hex').slice(0, 32);
      const plainCollider = `k_ab_${digest}`;
      store.writeKV(specialKey, { src: 'special' });
      store.writeKV(plainCollider, { src: 'plain' });
      expect((store.readKV(specialKey).value as { src: string }).src).toBe('special');
      expect((store.readKV(plainCollider).value as { src: string }).src).toBe('plain');

      // M3: listMessages returns the latest 200 messages in chronological order
      const sess = store.createSession('长会话');
      for (let i = 1; i <= 205; i++) mem.addMessage(sess.id, 'user', `msg_${i}`);
      const msgs = store.listMessages(sess.id);
      expect(msgs.length).toBe(200);
      expect(msgs[0]!.content).toBe('msg_6');
      expect(msgs[199]!.content).toBe('msg_205');

      // M4: applyEchoOps rejects unknown ops, deduplicates supersede, and never revives deleted items
      const rA = mem.addEchoItem('核心规矩', '规则A');
      const rB = mem.addEchoItem('核心规矩', '规则B');
      const idA = rA.added[0]!.id;
      const idB = rB.added[0]!.id;
      const uUnknown = mem.applyEchoOps([{ op: 'delete' as unknown as 'add', section: '核心规矩', text: 'ghost' }]);
      expect(uUnknown.items.some((i) => i.text === 'ghost')).toBe(false);
      const uDup = mem.applyEchoOps([{ op: 'supersede', targetId: idA, section: '核心规矩', text: '规则B' }]);
      expect(uDup.items.filter((i) => i.text === '规则B').length).toBe(1);
      mem.removeEchoItem(idB);
      const uRevive = mem.applyEchoOps([{ op: 'supersede', targetId: idB, section: '核心规矩', text: 'revived' }]);
      expect(uRevive.items.some((i) => i.text === 'revived')).toBe(false);

      // M5: parseDistillJson strips fenced JSON inside envelope strings
      const parsed = parseDistillJson(
        JSON.stringify({ result: '```json\n{"tags":["架构"],"ops":[{"op":"add","section":"核心规矩","text":"保持极简"}]}\n```' })
      );
      expect(parsed?.tags).toEqual(['架构']);
      expect(parsed?.ops.length).toBe(1);

      // L1: clock rollback must not prune the newly created snapshot
      const realNow = Date.now;
      Date.now = () => realNow() + 3_600_000;
      try {
        for (let i = 0; i < 80; i++) snaps.create({ title: `future_${i}`, source: 'auto' });
      } finally {
        Date.now = realNow;
      }
      const newest = snaps.create({ title: 'clock-rollback-snap', source: 'manual' });
      expect(snaps.get(newest.id)).not.toBeNull();

      // H4: parent directory Junction escape must be blocked during rollback
      const subDir = join(store.paths.growDir, 'ui', 'src', 'sub_junc');
      const fakeCore = join(ws, 'core');
      mkdirSync(subDir, { recursive: true });
      mkdirSync(fakeCore, { recursive: true });
      writeFileSync(join(subDir, 'target.ts'), 'export const safe = 1;\n');
      const jSnap = snaps.create({ title: 'junc-test', source: 'manual' });
      rmSync(subDir, { recursive: true, force: true });
      let juncCreated = false;
      try { symlinkSync(fakeCore, subDir, 'junction'); juncCreated = true; } catch { /* ignore */ }
      if (juncCreated) {
        expect(() => snaps.rollback(jSnap.id)).toThrow();
        expect(existsSync(join(fakeCore, 'target.ts'))).toBe(false);
      }
    } finally {
      snaps.close();
      store.close();
    }

    // M5-b: startup FTS5 alignment rebuilds missing messages_fts rows
    const ws2 = makeWorkspace();
    const s1 = createStore(ws2);
    const m1 = createMemoryManager(s1);
    const sess2 = s1.createSession('fts');
    m1.addMessage(sess2.id, 'user', '独一无二的橘子对齐回归词');
    s1.db.exec('DELETE FROM messages_fts');
    s1.close();
    const s2 = createStore(ws2);
    const m2 = createMemoryManager(s2);
    try {
      expect(m2.searchHistory('橘子对齐回归词').length).toBe(1);
    } finally {
      s2.close();
    }
  });
});
