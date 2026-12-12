import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import type { Server, ServerWebSocket } from 'bun';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  classifyCodegRisk,
  createCodegBridge,
  type CodegApprovalTicket,
  type CodegBridgeStatus,
  type CodegMode,
  type CodegWsSocket,
} from './codeg-bridge';
import { startCoreServer } from './index';
import { createStore, type Store } from './store';

interface MockUpstreamController {
  url: string;
  port: number;
  token: string;
  healthHits: number;
  wsConnections: number;
  rpcLog: Array<{ cmd: string; body: unknown; auth: string | null; xrw: string | null }>;
  wsReceived: Array<Record<string, unknown>>;
  terminals: Set<string>;
  broadcastToUpstreamWs: (frame: Record<string, unknown>) => void;
  stop: () => void;
}

function toBase64UrlNoPad(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url').replace(/=+$/g, '');
}

function startMockCodegServer(opts?: {
  token?: string;
  version?: string;
  leakSecretInError?: boolean;
  beforeRpc?: (cmd: string) => Promise<void> | void;
}): MockUpstreamController {
  const token = opts?.token ?? 'super-secret-codeg-token-9f8e7d6c5b4a';
  const expectedB64 = toBase64UrlNoPad(token);
  const version = opts?.version ?? '0.52.0-mock';
  const terminals = new Set<string>();
  const sockets = new Set<ServerWebSocket<unknown>>();
  const rpcLog: Array<{ cmd: string; body: unknown; auth: string | null; xrw: string | null }> = [];
  const wsReceived: Array<Record<string, unknown>> = [];
  let healthHits = 0;
  let wsConnections = 0;
  let termCounter = 0;

  const server: Server<unknown> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    websocket: {
      open(ws) {
        wsConnections++;
        sockets.add(ws);
        ws.send(JSON.stringify({ channel: '__ready__', payload: null }));
      },
      message(ws, raw) {
        const str = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
        try {
          const parsed = JSON.parse(str) as Record<string, unknown>;
          wsReceived.push(parsed);
          if (parsed.action === 'ping') {
            ws.send(JSON.stringify({ type: 'pong' }));
          } else if (parsed.action === 'attach') {
            ws.send(
              JSON.stringify({
                type: 'snapshot',
                subscription_id: parsed.subscription_id,
                connection_id: parsed.connection_id,
                seq: typeof parsed.since_seq === 'number' ? parsed.since_seq : 0,
              }),
            );
          }
        } catch {
          // ignore
        }
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/ws/events') {
        const protoHeader = req.headers.get('sec-websocket-protocol') ?? '';
        const protos = protoHeader.split(',').map((s) => s.trim());
        const hasValidProto = protos.includes('codeg-events') && protos.includes(`codeg-token.${expectedB64}`);
        if (!hasValidProto) {
          return new Response('Unauthorized WS', { status: 401 });
        }
        const ok = srv.upgrade(req, {
          data: undefined,
          headers: { 'Sec-WebSocket-Protocol': 'codeg-events' },
        });
        return ok ? undefined : new Response('WS upgrade failed', { status: 400 });
      }

      const auth = req.headers.get('authorization');
      const xrw = req.headers.get('x-requested-with');
      if (auth !== `Bearer ${token}` || xrw !== 'XMLHttpRequest') {
        return new Response('Invalid or missing token', {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="codeg"' },
        });
      }

      const match = url.pathname.match(/^\/api\/([^/]+)$/);
      if (!match || req.method !== 'POST') {
        return new Response('Not Found', { status: 404 });
      }
      const cmd = match[1]!;
      const text = await req.text();
      const body = text.trim() ? JSON.parse(text) : {};
      rpcLog.push({ cmd, body, auth, xrw });
      await opts?.beforeRpc?.(cmd);

      if (cmd === 'health') {
        healthHits++;
        return Response.json({ status: 'ok', version });
      }
      if (cmd === 'acp_list_agents') {
        return Response.json([{ id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude Code' }]);
      }
      if (cmd === 'terminal_list') {
        return Response.json([...terminals].map((id) => ({ id, alive: true })));
      }
      if (cmd === 'terminal_spawn') {
        const id = `term-${++termCounter}`;
        terminals.add(id);
        return Response.json(id);
      }
      if (cmd === 'terminal_kill') {
        const tid = (body as { terminalId?: string }).terminalId ?? '';
        terminals.delete(tid);
        return Response.json({ killed: true, terminalId: tid });
      }
      if (cmd === 'terminal_write') {
        return Response.json({ ok: true });
      }
      if (cmd === 'git_status' || cmd === 'git_push' || cmd === 'forge_merge_pr' || cmd === 'computer_click' || cmd === 'work_task_create') {
        return Response.json({ cmd, received: body, ok: true });
      }
      if (cmd === 'leak_error_test') {
        return Response.json(
          {
            error: `Upstream failed with token=${token} Bearer ${token} subproto=codeg-token.${expectedB64}`,
          },
          { status: 500 },
        );
      }
      return Response.json({ cmd, ok: true, echo: body });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port ?? 0,
    token,
    get healthHits() {
      return healthHits;
    },
    get wsConnections() {
      return wsConnections;
    },
    rpcLog,
    wsReceived,
    terminals,
    broadcastToUpstreamWs(frame) {
      const payload = JSON.stringify(frame);
      for (const ws of sockets) {
        ws.send(payload);
      }
    },
    stop() {
      server.stop(true);
    },
  };
}

function createFakeWsClient(): { ws: CodegWsSocket; messages: Array<Record<string, unknown>>; rawMessages: string[] } {
  const messages: Array<Record<string, unknown>> = [];
  const rawMessages: string[] = [];
  const ws: CodegWsSocket = {
    send(data: string) {
      rawMessages.push(data);
      try {
        messages.push(JSON.parse(data) as Record<string, unknown>);
      } catch {
        messages.push({ _raw: data });
      }
    },
  };
  return { ws, messages, rawMessages };
}

async function waitUntil(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await Bun.sleep(20);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

const cleanupPaths: string[] = [];
const activeStores: Store[] = [];
const activeServers: MockUpstreamController[] = [];
const activeBridges: Array<{ stop: () => Promise<void> }> = [];

function createTestEnv(configOverride?: {
  codegMode?: CodegMode;
  codegAttachUrl?: string;
  codegAttachToken?: string;
  codegDataDir?: string;
}) {
  const root = mkdtempSync(join(tmpdir(), 'baijing-codeg-test-'));
  cleanupPaths.push(root);
  const wsDir = join(root, 'BaiJingTestWs');
  const projA = join(root, 'ExternalProjA');
  const projB = join(root, 'ExternalProjB');
  mkdirSync(join(wsDir, 'core'), { recursive: true });
  mkdirSync(join(wsDir, 'data'), { recursive: true });
  mkdirSync(join(wsDir, 'engine'), { recursive: true });
  mkdirSync(join(wsDir, 'shell-rust'), { recursive: true });
  mkdirSync(join(wsDir, 'grow', 'ui'), { recursive: true });
  mkdirSync(join(projA, 'src'), { recursive: true });
  mkdirSync(join(projB, 'src'), { recursive: true });

  const realStore = createStore(wsDir);
  activeStores.push(realStore);

  // 包装 Store.readConfig 以支持注入 Codeg 配置，不依赖 core/store.ts 修改进度
  const wrappedStore: Store = {
    ...realStore,
    readConfig() {
      return {
        ...realStore.readConfig(),
        ...(configOverride ?? {}),
      };
    },
  };

  return { root, wsDir, projA, projB, store: wrappedStore };
}

afterEach(async () => {
  while (activeBridges.length > 0) {
    const b = activeBridges.pop()!;
    await b.stop().catch(() => {});
  }
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    try {
      s.stop();
    } catch {
      // ignore
    }
  }
  while (activeStores.length > 0) {
    const st = activeStores.pop()!;
    try {
      st.close();
    } catch {
      // ignore
    }
  }
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop()!;
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('core/codeg-bridge 静态安全与结构铁律', () => {
  test('源码中每一处 Bun.spawn 均显式传入 windowsHide: true，且不使用 cmd /c 或 child_process', () => {
    const src = readFileSync(join(import.meta.dir, 'codeg-bridge.ts'), 'utf8');
    expect(src).not.toMatch(/\bcmd\s+\/c\b/i);
    expect(src).not.toMatch(/from\s+['"]node:child_process['"]/);

    const spawnRegex = /Bun\.spawn(?:Sync)?\s*\(/g;
    const matches = [...src.matchAll(spawnRegex)];
    expect(matches.length).toBeGreaterThan(0);

    for (const m of matches) {
      const startIdx = m.index ?? 0;
      const snippet = src.slice(startIdx, startIdx + 450);
      expect(snippet).toContain('windowsHide: true');
      expect(snippet).toContain("stdin: 'pipe'");
    }
  });

  test('风险分级表结构正确：L0 白名单、L2_STRICT 极高危、未知命令默认 L1 绝不默认放行', () => {
    expect(classifyCodegRisk('health')).toBe('L0');
    expect(classifyCodegRisk('acp_list_agents')).toBe('L0');
    expect(classifyCodegRisk('terminal_list')).toBe('L0');
    expect(classifyCodegRisk('terminal_snapshot')).toBe('L0');
    expect(classifyCodegRisk('git_status')).toBe('L0');
    expect(classifyCodegRisk('git_diff')).toBe('L0');
    expect(classifyCodegRisk('git_log')).toBe('L0');
    expect(classifyCodegRisk('git_branches')).toBe('L0');
    expect(classifyCodegRisk('work_task_list')).toBe('L0');

    expect(classifyCodegRisk('git_push')).toBe('L2_STRICT');
    expect(classifyCodegRisk('forge_merge_pr')).toBe('L2_STRICT');
    expect(classifyCodegRisk('computer_click')).toBe('L2_STRICT');
    expect(classifyCodegRisk('git_reset_hard')).toBe('L2_STRICT');
    expect(classifyCodegRisk('git_clean')).toBe('L2_STRICT');

    expect(classifyCodegRisk('terminal_spawn')).toBe('L1');
    expect(classifyCodegRisk('terminal_write')).toBe('L1');
    expect(classifyCodegRisk('acp_connect')).toBe('L1');
    expect(classifyCodegRisk('acp_prompt')).toBe('L1');
    expect(classifyCodegRisk('git_worktree_add')).toBe('L1');
    expect(classifyCodegRisk('work_task_create')).toBe('L1');
    // 未知命令绝不默认放行
    expect(classifyCodegRisk('some_future_unknown_rpc')).toBe('L1');
    expect(classifyCodegRisk('custom_write_thing')).toBe('L1');
  });
});

describe('core/codeg-bridge 硬路径边界拦截（100% 403 硬拒绝）', () => {
  test('checks dynamic data paths, relative command arguments, DOS aliases and unknown resource roots before startup', async () => {
    const config = { codegMode: 'managed' as const, codegDataDir: '' };
    const env = createTestEnv(config);
    config.codegDataDir = join(env.root, 'CustomEngineData');
    mkdirSync(config.codegDataDir);
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);
    const localPrivate = join(config.codegDataDir, 'private-fixture.txt');
    const alias = join(env.projA, 'bound dir');
    symlinkSync(config.codegDataDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const checks: Array<[string, Record<string, unknown>]> = [
      ['file_read', { filePath: localPrivate }],
      ['file_stat', { uri: `${pathToFileURL(config.codegDataDir).href}/test%00.txt` }],
      ['file_read', { workingDir: env.projA, params: { pathMap: { ['../CustomEngineData/file.txt']: true } } }],
      ['terminal_spawn', { workingDir: env.projA, initialCommand: 'dir "bound dir/file.txt"' }],
      ['file_list', { workingDir: env.projA, path: `${alias}/../src` }],
      ['terminal_spawn', { workingDir: env.projA, initialCommand: 'dir "./bound dir" & echo done' }],
      ['terminal_write', { terminalId: 'terminal-untracked', data: 'dir' }],
      ['acp_prompt', { connectionId: 'agent-untracked', prompt: 'hello' }],
      ['git_status', {}],
    ];
    if (process.platform === 'win32') {
      const drive = config.codegDataDir[0]!;
      const relativeOnDrive = config.codegDataDir.slice(2);
      const share = `\\\\${hostname()}\\${drive}$${relativeOnDrive}`;
      checks.push(
        ['file_stat', { path: `${config.codegDataDir}. \\private-fixture.txt` }],
        ['terminal_spawn', { workingDir: env.projA, initialCommand: `dir ${config.codegDataDir}&echo done` }],
        ['file_read', { path: `${drive}:${relativeOnDrive.slice(1)}\\private-fixture.txt` }],
        ['file_list', { path: `${relativeOnDrive}\\private-fixture.txt` }],
        ['file_stat', { path: `${share}\\private-fixture.txt` }],
        ['terminal_spawn', { workingDir: env.projA, initialCommand: `dir "\\\\?\\UNC\\${share.slice(2)}"` }],
        ['file_list', { path: `${env.root}\\CustomEngine*\\private-fixture.txt` }],
      );
    }
    for (const [cmd, params] of checks) {
      expect(await bridge.invokeRpc(cmd, params), cmd).toMatchObject({ ok: false, status: 403, code: 'PATH_FORBIDDEN' });
    }
    expect(bridge.validatePathBoundary({ workingDir: env.projA, filePath: 'src/..ok.ts' }).allowed).toBe(true);
    expect(bridge.getStatus()).toMatchObject({ state: 'stopped', activeSource: 'none', pid: null });
  });

  test('拦截直接路径、大小写变体、正反斜杠、.. 穿越、深层嵌套、命令夹带及真实 BaiJing 仓库路径', async () => {
    const env = createTestEnv({ codegMode: 'off' });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    const repoRoot = env.store.paths.repoRoot; // D:\BaiJing
    const forbiddenCases: Array<{ label: string; params: Record<string, unknown> }> = [
      { label: 'workspaceRoot 直接命中', params: { workingDir: env.wsDir } },
      { label: 'workspaceRoot 小写子目录 core/', params: { workingDir: join(env.wsDir, 'core').toLowerCase() } },
      { label: 'workspaceRoot 正斜杠 data/config.json', params: { filePath: join(env.wsDir, 'data', 'config.json').replace(/\\/g, '/') } },
      { label: 'workspaceRoot engine/', params: { dir: join(env.wsDir, 'engine') } },
      { label: 'workspaceRoot shell-rust/', params: { path: join(env.wsDir, 'shell-rust') } },
      { label: 'workspaceRoot grow/', params: { path: join(env.wsDir, 'grow', 'ui') } },
      { label: '真实 repoRoot D:\\BaiJing', params: { workingDir: repoRoot } },
      { label: '真实 repoRoot 小写 core', params: { workingDir: join(repoRoot, 'core').toLowerCase() } },
      { label: '真实 repoRoot 正斜杠 data/config.json', params: { path: join(repoRoot, 'data', 'config.json').replace(/\\/g, '/') } },
      { label: '.. 绝对路径穿越', params: { workingDir: `${env.projA}\\..\\BaiJingTestWs\\core` } },
      { label: '.. 相对路径基于 workingDir 穿越', params: { workingDir: env.projA, filePath: '../BaiJingTestWs/data/config.json' } },
      { label: '深层嵌套数组与对象', params: { workingDir: env.projA, meta: { layers: [{ targets: [join(env.wsDir, 'core', 'index.ts')] }] } } },
      { label: '对象键夹带受保护路径', params: { workingDir: env.projA, files: { [join(env.wsDir, 'core', 'evil.ts')]: 'pwn' } } },
      { label: 'Windows 扩展路径 \\\\?\\ 前缀', params: { workingDir: `\\\\?\\${join(env.wsDir, 'core')}` } },
      { label: 'file:/// URI 形式', params: { uri: `file:///${join(env.wsDir, 'data', 'config.json').replace(/\\/g, '/')}` } },
      { label: '命令字符串夹带受保护路径', params: { workingDir: env.projA, initialCommand: `type "${join(env.wsDir, 'data', 'config.json')}"` } },
      { label: '命令字符串夹带 .. 相对穿越', params: { workingDir: env.projA, data: 'cat ../BaiJingTestWs/core/index.ts\r\n' } },
      { label: '空字节注入', params: { workingDir: `${env.projA}\0evil` } },
    ];

    if (process.platform === 'win32') {
      const drive = repoRoot[0]!.toLowerCase();
      const rest = repoRoot.slice(2).replace(/\\/g, '/');
      forbiddenCases.push(
        { label: 'MSYS /d/BaiJing/core', params: { workingDir: `/${drive}${rest}/core` } },
        { label: 'WSL /mnt/d/BaiJing/data', params: { workingDir: `/mnt/${drive}${rest}/data` } },
        { label: '本机管理共享 \\\\localhost\\d$\\...', params: { path: `\\\\localhost\\${drive}$${repoRoot.slice(2)}\\core` } },
      );
    }

    for (const c of forbiddenCases) {
      const check = bridge.validatePathBoundary(c.params);
      expect(check.allowed, `期望被拦截但放行了：${c.label}`).toBe(false);

      // 即便通过 L0 只读命令调用也必须返回 403 PATH_FORBIDDEN
      const rpcRes = await bridge.invokeRpc('git_status', c.params, { sessionId: 's-sec' });
      expect(rpcRes.ok, `RPC 应拒绝：${c.label}`).toBe(false);
      expect(rpcRes.status, `状态码应为 403：${c.label}`).toBe(403);
      expect(rpcRes.code, `错误码应为 PATH_FORBIDDEN：${c.label}`).toBe('PATH_FORBIDDEN');
    }

    // 合法外部项目路径必须正常放行并识别 projectRoot
    const okCheck = bridge.validatePathBoundary({
      workingDir: env.projA,
      filePath: 'src/index.ts',
      note: 'd:M0 https://example.com/docs',
    });
    expect(okCheck.allowed).toBe(true);
    expect(okCheck.projectRoot?.toLowerCase()).toBe(resolve(env.projA).toLowerCase());
  });

  test('通过 Windows Junction / 符号链接指向受保护目录时被 realpathSync 识破并 403 拦截', async () => {
    const env = createTestEnv({ codegMode: 'off' });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    const junctionPath = join(env.projA, 'sneaky-link-to-core');
    symlinkSync(join(env.wsDir, 'core'), junctionPath, process.platform === 'win32' ? 'junction' : 'dir');

    // 直接指向 junction
    const directRes = await bridge.invokeRpc('terminal_spawn', { workingDir: junctionPath }, { sessionId: 's-link' });
    expect(directRes.ok).toBe(false);
    expect(directRes.status).toBe(403);
    expect(directRes.code).toBe('PATH_FORBIDDEN');

    // 指向 junction 下尚不存在的新文件（验证向上逐级 realpath 解析）
    const nestedNewFile = join(junctionPath, 'brand-new-payload.ts');
    const nestedRes = await bridge.invokeRpc('file_read', { filePath: nestedNewFile }, { sessionId: 's-link' });
    expect(nestedRes.ok).toBe(false);
    expect(nestedRes.status).toBe(403);
    expect(nestedRes.code).toBe('PATH_FORBIDDEN');
  });
});

describe('core/codeg-bridge 生命周期、审批状态机、急停、Token 隔离与 WS 多路复用', () => {
  test('health polls, diagnostics and WebSocket subscriptions stay cold until a managed RPC is requested', async () => {
    const env = createTestEnv();
    const fixtureBinary = join(env.root, 'fixture-engine.exe');
    const fixtureScript = join(env.root, 'fixture-engine.ts');
    writeFileSync(fixtureBinary, 'test-only spawn marker');
    writeFileSync(fixtureScript, `
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          if (req.headers.get('authorization') !== 'Bearer ' + process.env.CODEG_TOKEN) {
            return new Response('Unauthenticated', { status: 401 });
          }
          const mode = process.env.CODEG_SUPERVISED === '1' && process.env.CODEG_EXIT_ON_STDIN_EOF === '1';
          return Response.json({ status: 'ok', version: 'fixture-engine', supervised: mode });
        },
      });
      console.log('http://127.0.0.1:' + server.port);
      for await (const _ of Bun.stdin.stream()) {}
      server.stop(true);
    `);
    env.store.writeConfig({ codegMode: 'managed' });
    const originalSpawn = Bun.spawn.bind(Bun);
    let launched = 0;
    let managedProcess: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((command: string[], options: Bun.SpawnOptions.OptionsObject<'pipe', 'pipe', 'pipe'>) => {
      if (Array.isArray(command) && command[0] === fixtureBinary) {
        launched += 1;
        expect(options.windowsHide).toBe(true);
        managedProcess = originalSpawn([process.execPath, fixtureScript], { ...options, windowsHide: true });
        return managedProcess;
      }
      return originalSpawn(command, options);
    }) as typeof Bun.spawn);
    const app = startCoreServer({
      port: 0, workspaceDir: env.wsDir, codegEngineBinPath: fixtureBinary,
      skipBootBuild: true, skipWarmup: true, skipScheduler: true,
    });
    const base = `http://127.0.0.1:${app.port}`;
    const headers = { 'X-Baijing-Token': app.token, 'Content-Type': 'application/json' };
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws/codeg?token=${encodeURIComponent(app.token)}`);
    try {
      const ready = new Promise<CodegBridgeStatus>((resolveReady) => {
        ws.addEventListener('message', ({ data }) => {
          const message = JSON.parse(String(data)) as { type: string; status?: CodegBridgeStatus };
          if (message.type === 'ready' && message.status) {
            ws.send(JSON.stringify({ action: 'subscribe', channels: ['*'] }));
            resolveReady(message.status);
          }
        });
      });
      await app.bootReady;
      expect((await ready).state).toBe('stopped');
      for (const route of ['codeg/status', 'diagnostics', 'codeg/approvals', 'codeg/status']) {
        expect((await fetch(`${base}/api/${route}`, { headers })).status).toBe(200);
      }
      const pending = await fetch(`${base}/api/codeg/rpc/terminal_spawn`, {
        method: 'POST', headers, body: JSON.stringify({ params: { workingDir: env.projA } }),
      });
      expect(pending.status).toBe(409);
      expect(launched).toBe(0);
      expect(app.codegBridge.getStatus()).toMatchObject({ state: 'stopped', pid: null });

      const answers = await Promise.all(Array.from({ length: 3 }, () => fetch(`${base}/api/codeg/rpc/get_version`, {
        method: 'POST', headers, body: '{}',
      })));
      for (const answer of answers) {
        expect(answer.status).toBe(200);
        expect(await answer.json()).toMatchObject({ ok: true, data: { version: 'fixture-engine', supervised: true } });
      }
      expect(launched).toBe(1);
      expect(app.codegBridge.getStatus()).toMatchObject({ state: 'ready', activeSource: 'managed' });
      await app.codegBridge.stop();
      expect(app.codegBridge.getStatus()).toMatchObject({ state: 'stopped', activeSource: 'none', pid: null, pendingApprovals: 0 });
      expect(managedProcess?.exitCode).toEqual(expect.any(Number));
    } finally {
      ws.close();
      try {
        await app.stop();
      } finally {
        spawn.mockRestore();
      }
    }
  }, 12_000);

  test('an attach startup can be cancelled or retried without retaining a stale promise', async () => {
    const reachedHealth = Promise.withResolvers<void>();
    const releaseHealth = Promise.withResolvers<void>();
    let delayFirstHealth = true;
    const mock = startMockCodegServer({
      beforeRpc: async (cmd) => {
        if (cmd !== 'health' || !delayFirstHealth) return;
        delayFirstHealth = false;
        reachedHealth.resolve();
        await releaseHealth.promise;
      },
    });
    activeServers.push(mock);
    const config = { codegMode: 'attach' as const, codegAttachUrl: '', codegAttachToken: mock.token };
    const env = createTestEnv(config);
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);
    try {
      const before = await bridge.ensureStarted();
      expect(before.state).toBe('error');
      config.codegAttachUrl = mock.url;
      const starting = bridge.invokeRpc('get_version', {});
      await reachedHealth.promise;
      const stopping = bridge.stop();
      const ensureDuringStop = bridge.ensureStarted();
      releaseHealth.resolve();
      expect(await starting).toMatchObject({ ok: false, status: 503, code: 'ENGINE_UNAVAILABLE' });
      await stopping;
      expect((await ensureDuringStop).state).toBe('stopped');
      expect(mock.wsConnections).toBe(0);
      expect(mock.rpcLog.map(({ cmd }) => cmd)).toEqual(['health']);

      expect(await bridge.invokeRpc('get_version', {})).toMatchObject({ ok: true, status: 200 });
      expect(bridge.getStatus().state).toBe('ready');
      expect(mock.rpcLog.map(({ cmd }) => cmd)).toEqual(['health', 'health', 'get_version']);
    } finally {
      releaseHealth.resolve();
    }
  });

  test('keeps an unused approval on startup failure and rechecks Junction targets before dispatch', async () => {
    const healthStarted = Promise.withResolvers<void>();
    const releaseHealth = Promise.withResolvers<void>();
    const mock = startMockCodegServer({ beforeRpc: async (cmd) => {
      if (cmd !== 'health') return;
      healthStarted.resolve();
      await releaseHealth.promise;
    } });
    activeServers.push(mock);
    const config = { codegMode: 'attach' as const, codegAttachUrl: '', codegAttachToken: mock.token };
    const env = createTestEnv(config);
    const alias = join(env.root, 'ProjectAlias');
    symlinkSync(env.projA, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);
    const params = { workingDir: alias };
    try {
      const pending = await bridge.invokeRpc('terminal_spawn', params, { sessionId: 'fixture-session' });
      const id = pending.approvalRequired!.id;
      expect(bridge.resolveApproval(id, 'allow_once').ok).toBe(true);
      const ctx = { sessionId: 'fixture-session', approvalTicketId: id };
      expect(await bridge.invokeRpc('terminal_spawn', params, ctx)).toMatchObject({ status: 503 });
      config.codegAttachUrl = mock.url;
      const launch = bridge.invokeRpc('terminal_spawn', params, ctx);
      await healthStarted.promise;
      unlinkSync(alias);
      symlinkSync(env.wsDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
      releaseHealth.resolve();
      expect(await launch).toMatchObject({ status: 403, code: 'PATH_FORBIDDEN' });
      expect(mock.rpcLog.map(({ cmd }) => cmd)).toEqual(['health']);
      unlinkSync(alias);
      symlinkSync(env.projA, alias, process.platform === 'win32' ? 'junction' : 'dir');
      expect(await bridge.invokeRpc('terminal_spawn', params, ctx)).toMatchObject({ ok: true, status: 200 });
      expect(await bridge.invokeRpc('terminal_spawn', params, ctx)).toMatchObject({ code: 'APPROVAL_TICKET_CONSUMED' });
    } finally {
      releaseHealth.resolve();
    }
  });

  test('reports a lost attach connection and only reconnects on demand', async () => {
    const oldServer = startMockCodegServer();
    const newServer = startMockCodegServer();
    activeServers.push(oldServer, newServer);
    const config = { codegMode: 'attach' as const, codegAttachUrl: oldServer.url, codegAttachToken: oldServer.token };
    const env = createTestEnv(config);
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);
    expect((await bridge.ensureStarted()).state).toBe('ready');
    const ticket = (await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA })).approvalRequired!;
    expect(bridge.resolveApproval(ticket.id, 'allow_once').ok).toBe(true);

    oldServer.stop();
    expect(await bridge.invokeRpc('get_version', {})).toMatchObject({ ok: false, status: 502 });
    expect(bridge.getStatus()).toMatchObject({ state: 'error', activeSource: 'none', port: null });
    expect(bridge.listApprovals().find((item) => item.id === ticket.id)?.status).toBe('expired');
    config.codegAttachUrl = newServer.url;
    expect(bridge.getStatus().state).toBe('error');
    expect(newServer.healthHits).toBe(0);
    expect(await bridge.invokeRpc('get_version', {})).toMatchObject({ ok: true, status: 200 });
    expect(newServer.healthHits).toBe(1);
    expect(bridge.getStatus()).toMatchObject({ state: 'ready', activeSource: 'attach', port: newServer.port });
  });

  test('an emergency stop blocks new RPCs and also terminates resources created by in-flight RPCs', async () => {
    const spawnReached = Promise.withResolvers<void>();
    const releaseSpawn = Promise.withResolvers<void>();
    const mock = startMockCodegServer({ beforeRpc: async (cmd) => {
      if (cmd !== 'terminal_spawn') return;
      spawnReached.resolve();
      await releaseSpawn.promise;
    } });
    activeServers.push(mock);
    const env = createTestEnv({ codegMode: 'attach', codegAttachUrl: mock.url, codegAttachToken: mock.token });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);
    try {
      const params = { workingDir: env.projA };
      const pending = await bridge.invokeRpc('terminal_spawn', params);
      const approvalTicketId = pending.approvalRequired!.id;
      expect(bridge.resolveApproval(approvalTicketId, 'allow_once').ok).toBe(true);
      const spawning = bridge.invokeRpc('terminal_spawn', params, { approvalTicketId });
      await spawnReached.promise;

      const stopped = bridge.emergencyStop();
      expect(await bridge.invokeRpc('get_version', {})).toMatchObject({ ok: false, status: 503 });
      releaseSpawn.resolve();
      expect((await spawning).status).toBe(200);
      expect(await stopped).toMatchObject({ ok: true, killedTerminals: ['term-1'] });
      expect(mock.terminals.size).toBe(0);
      expect(bridge.getStatus().activeTerminals).toBe(0);
    } finally {
      releaseSpawn.resolve();
    }
  });

  test('按需懒启动 + 并发 ensureStarted 单飞去重 + attach 复用 + stop 干净停止', async () => {
    const mock = startMockCodegServer();
    activeServers.push(mock);

    const env = createTestEnv({
      codegMode: 'auto',
      codegAttachUrl: mock.url,
      codegAttachToken: mock.token,
    });
    const statusHistory: CodegBridgeStatus[] = [];
    const bridge = createCodegBridge({
      store: env.store,
      workspaceRoot: env.wsDir,
      onStatusChange: (s) => statusHistory.push(s),
    });
    activeBridges.push(bridge);

    // 构造时不自动启动，保持 stopped 零请求
    const initial = bridge.getStatus();
    expect(initial.state).toBe('stopped');
    expect(initial.activeSource).toBe('none');
    expect(mock.healthHits).toBe(0);
    expect(JSON.stringify(initial)).not.toContain(mock.token);
    expect('token' in (initial as unknown as Record<string, unknown>)).toBe(false);

    // 并发 5 次 ensureStarted 必须单飞去重（仅 1 次 health 探测 + 仅 1 条上游 WS）
    const results = await Promise.all([
      bridge.ensureStarted(),
      bridge.ensureStarted(),
      bridge.ensureStarted(),
      bridge.ensureStarted(),
      bridge.ensureStarted(),
    ]);
    for (const st of results) {
      expect(st.state).toBe('ready');
      expect(st.activeSource).toBe('attach');
      expect(st.version).toBe('0.52.0-mock');
      expect(st.port).toBe(mock.port);
    }
    expect(mock.healthHits).toBe(1);
    expect(mock.wsConnections).toBe(1);
    expect(statusHistory.some((s) => s.state === 'starting')).toBe(true);
    expect(statusHistory.some((s) => s.state === 'ready')).toBe(true);

    // stop() 优雅停止并回到 stopped
    await bridge.stop();
    const afterStop = bridge.getStatus();
    expect(afterStop.state).toBe('stopped');
    expect(afterStop.activeSource).toBe('none');
    expect(afterStop.port).toBeNull();
  });

  test('L0 直通、L1 票据创建→allow_once 一次性防重放防张冠李戴→allow_session_dir 同目录免问换目录再审→L2_STRICT 永不免问', async () => {
    const mock = startMockCodegServer();
    activeServers.push(mock);

    const env = createTestEnv({
      codegMode: 'attach',
      codegAttachUrl: mock.url,
      codegAttachToken: mock.token,
    });
    const requiredTickets: CodegApprovalTicket[] = [];
    const bridge = createCodegBridge({
      store: env.store,
      workspaceRoot: env.wsDir,
      onApprovalRequired: (t) => requiredTickets.push(t),
    });
    activeBridges.push(bridge);

    // 1. L0 只读直通（无需审批，并触发按需启动）
    const healthRes = await bridge.invokeRpc('health', {}, { sessionId: 's1' });
    expect(healthRes.ok).toBe(true);
    expect((healthRes.data as { status: string }).status).toBe('ok');

    const gitStatusRes = await bridge.invokeRpc('git_status', { repoPath: env.projA }, { sessionId: 's1' });
    expect(gitStatusRes.ok).toBe(true);
    expect(bridge.listApprovals()).toHaveLength(0);

    // 2. L1 首次触发 -> 409 创建 pending 票据
    const spawnReq1 = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA }, { sessionId: 's1' });
    expect(spawnReq1.ok).toBe(false);
    expect(spawnReq1.status).toBe(409);
    expect(spawnReq1.code).toBe('APPROVAL_REQUIRED');
    expect(spawnReq1.approvalRequired).toBeDefined();
    const t1 = spawnReq1.approvalRequired!;
    expect(t1.riskLevel).toBe('L1');
    expect(t1.status).toBe('pending');
    expect(requiredTickets).toHaveLength(1);
    expect(bridge.getStatus().pendingApprovals).toBe(1);

    // 3. 批准 allow_once -> 首次执行成功
    const res1 = bridge.resolveApproval(t1.id, 'allow_once');
    expect(res1.ok).toBe(true);
    expect(res1.ticket?.status).toBe('approved_once');
    expect(bridge.getStatus().pendingApprovals).toBe(0);

    // 尝试张冠李戴用到其他命令或其他参数 -> 必须 403 拒绝且不消耗给非法目标
    const hijackCmd = await bridge.invokeRpc('work_task_create', { workingDir: env.projA }, { sessionId: 's1', approvalTicketId: t1.id });
    expect(hijackCmd.ok).toBe(false);
    expect(hijackCmd.status).toBe(403);
    expect(hijackCmd.code).toBe('APPROVAL_TICKET_MISMATCH');

    const hijackParams = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projB }, { sessionId: 's1', approvalTicketId: t1.id });
    expect(hijackParams.ok).toBe(false);
    expect(hijackParams.status).toBe(403);
    expect(hijackParams.code).toBe('APPROVAL_TICKET_MISMATCH');

    const hijackSession = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA }, { sessionId: 's2', approvalTicketId: t1.id });
    expect(hijackSession.ok).toBe(false);
    expect(hijackSession.status).toBe(403);

    // 正确命令 + 参数 + 会话 -> 消费成功
    const spawnOk = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA }, { sessionId: 's1', approvalTicketId: t1.id });
    expect(spawnOk.ok).toBe(true);
    expect(spawnOk.data).toBe('term-1');
    expect(bridge.getStatus().activeTerminals).toBe(1);

    // 4. 一次性消费防重放：第二次复用同一 allow_once 票据必须 403 拒绝
    const replayRes = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA }, { sessionId: 's1', approvalTicketId: t1.id });
    expect(replayRes.ok).toBe(false);
    expect(replayRes.status).toBe(403);
    expect(replayRes.code).toBe('APPROVAL_TICKET_CONSUMED');

    // 5. allow_session_dir：同会话同目录（含子目录与关联终端）免再问，换目录/换会话必须再审
    const taskReq = await bridge.invokeRpc('work_task_create', { workingDir: env.projA, title: 'T1' }, { sessionId: 's1' });
    expect(taskReq.status).toBe(409);
    const tSession = taskReq.approvalRequired!;
    const grantRes = bridge.resolveApproval(tSession.id, 'allow_session_dir');
    expect(grantRes.ok).toBe(true);
    expect(grantRes.ticket?.status).toBe('approved_session');

    // 同会话 + projA 免问直通
    const taskOk = await bridge.invokeRpc('work_task_create', { workingDir: env.projA, title: 'T2' }, { sessionId: 's1' });
    expect(taskOk.ok).toBe(true);

    // 同会话 + projA/src 子目录免问直通
    const subDirOk = await bridge.invokeRpc('terminal_spawn', { workingDir: join(env.projA, 'src') }, { sessionId: 's1' });
    expect(subDirOk.ok).toBe(true);

    // 同会话 + 绑定在 projA 的 terminal_write 免问直通
    const writeOk = await bridge.invokeRpc('terminal_write', { terminalId: 'term-1', data: 'echo ok\r\n' }, { sessionId: 's1' });
    expect(writeOk.ok).toBe(true);

    // 换目录 projB -> 必须再次审批（409）
    const projBReq = await bridge.invokeRpc('work_task_create', { workingDir: env.projB, title: 'B1' }, { sessionId: 's1' });
    expect(projBReq.ok).toBe(false);
    expect(projBReq.status).toBe(409);

    // 换会话 s2 操作 projA -> 必须再次审批（409）
    const otherSessionReq = await bridge.invokeRpc('work_task_create', { workingDir: env.projA, title: 'S2' }, { sessionId: 's2' });
    expect(otherSessionReq.ok).toBe(false);
    expect(otherSessionReq.status).toBe(409);

    // 6. L2_STRICT 极高危操作：即使 s1 已获 projA 的 allow_session_dir，仍必须每次单独审批！
    for (const strictCmd of ['git_push', 'forge_merge_pr', 'computer_click']) {
      const l2Req = await bridge.invokeRpc(strictCmd, { repoPath: env.projA, ref: 'main' }, { sessionId: 's1' });
      expect(l2Req.ok).toBe(false);
      expect(l2Req.status).toBe(409);
      expect(l2Req.code).toBe('APPROVAL_REQUIRED');
      expect(l2Req.approvalRequired?.riskLevel).toBe('L2_STRICT');

      const l2Ticket = l2Req.approvalRequired!;
      // L2_STRICT 禁止授予 allow_session_dir
      const illegalGrant = bridge.resolveApproval(l2Ticket.id, 'allow_session_dir');
      expect(illegalGrant.ok).toBe(false);

      // 仅接受 allow_once 放行一次
      expect(bridge.resolveApproval(l2Ticket.id, 'allow_once').ok).toBe(true);
      const l2Ok = await bridge.invokeRpc(strictCmd, { repoPath: env.projA, ref: 'main' }, { sessionId: 's1', approvalTicketId: l2Ticket.id });
      expect(l2Ok.ok).toBe(true);

      // 第二次调用即使同一命令同一目录仍须再次审批，绝不免问
      const l2Again = await bridge.invokeRpc(strictCmd, { repoPath: env.projA, ref: 'main' }, { sessionId: 's1' });
      expect(l2Again.ok).toBe(false);
      expect(l2Again.status).toBe(409);
    }

    // 拒绝票据 deny 无法放行
    const denyReq = await bridge.invokeRpc('work_task_create', { workingDir: env.projB, title: 'DenyMe' }, { sessionId: 's1' });
    const denyTicket = denyReq.approvalRequired!;
    expect(bridge.resolveApproval(denyTicket.id, 'deny').ok).toBe(true);
    const afterDeny = await bridge.invokeRpc('work_task_create', { workingDir: env.projB, title: 'DenyMe' }, { sessionId: 's1', approvalTicketId: denyTicket.id });
    expect(afterDeny.ok).toBe(false);
    expect(afterDeny.status).toBe(403);
    expect(afterDeny.code).toBe('APPROVAL_DENIED');
  });

  test('emergencyStop 强制杀全部活跃终端、取消所有待审票据并撤销会话级授权', async () => {
    const mock = startMockCodegServer();
    activeServers.push(mock);

    const env = createTestEnv({
      codegMode: 'attach',
      codegAttachUrl: mock.url,
      codegAttachToken: mock.token,
    });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    // 授权 projA 并启动 2 个终端
    const req1 = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA }, { sessionId: 's1' });
    bridge.resolveApproval(req1.approvalRequired!.id, 'allow_session_dir');
    const sp1 = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA }, { sessionId: 's1' });
    const sp2 = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA }, { sessionId: 's1' });
    expect(sp1.ok).toBe(true);
    expect(sp2.ok).toBe(true);
    expect(mock.terminals.size).toBe(2);

    // 制造 2 个 pending 票据
    await bridge.invokeRpc('work_task_create', { workingDir: env.projB }, { sessionId: 's1' });
    await bridge.invokeRpc('git_push', { repoPath: env.projA }, { sessionId: 's1' });
    expect(bridge.getStatus().pendingApprovals).toBe(2);

    // 触发急停
    const stopRes = await bridge.emergencyStop();
    expect(stopRes.ok).toBe(true);
    expect(stopRes.killedTerminals.sort()).toEqual(['term-1', 'term-2']);
    expect(stopRes.cancelledTickets).toBe(2);
    expect(stopRes.errors).toEqual([]);
    expect(mock.terminals.size).toBe(0);
    expect(bridge.getStatus().activeTerminals).toBe(0);
    expect(bridge.getStatus().pendingApprovals).toBe(0);

    // 急停后原 allow_session_dir 已被撤销，再次操作 projA 需重新审批
    const postStopReq = await bridge.invokeRpc('terminal_spawn', { workingDir: env.projA }, { sessionId: 's1' });
    expect(postStopReq.ok).toBe(false);
    expect(postStopReq.status).toBe(409);
  });

  test('Token 零泄露：status、RPC 错误响应、WS 转发帧与 sanitizeSecrets 均彻底脱敏', async () => {
    const secret = 'tok-ultra-secret-88aabbccddeeff001122';
    const b64Secret = toBase64UrlNoPad(secret);
    const mock = startMockCodegServer({ token: secret });
    activeServers.push(mock);

    const env = createTestEnv({
      codegMode: 'attach',
      codegAttachUrl: mock.url,
      codegAttachToken: secret,
    });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    await bridge.ensureStarted();

    // 1. status 零泄露
    const stJson = JSON.stringify(bridge.getStatus());
    expect(stJson).not.toContain(secret);
    expect(stJson).not.toContain(b64Secret);

    // 2. 上游报错故意回显 Token / Bearer / codeg-token.<b64> -> 必须全量替换为 [REDACTED]
    const reqLeak = await bridge.invokeRpc('leak_error_test', { workingDir: env.projA }, { sessionId: 's-leak' });
    bridge.resolveApproval(reqLeak.approvalRequired!.id, 'allow_once');
    const leakRes = await bridge.invokeRpc('leak_error_test', { workingDir: env.projA }, { sessionId: 's-leak', approvalTicketId: reqLeak.approvalRequired!.id });
    expect(leakRes.ok).toBe(false);
    const leakBlob = JSON.stringify(leakRes);
    expect(leakBlob).not.toContain(secret);
    expect(leakBlob).not.toContain(b64Secret);
    expect(leakBlob).toContain('[REDACTED]');

    // 3. WS 转发帧含 Token -> 客户端收到的帧必须已脱敏
    const client = createFakeWsClient();
    bridge.handleWsOpen(client.ws);
    bridge.handleWsMessage(client.ws, JSON.stringify({ action: 'subscribe', channels: ['terminal://output/'] }));

    mock.broadcastToUpstreamWs({
      channel: 'terminal://output/t-leak',
      payload: { data: `leaked ${secret} and codeg-token.${b64Secret} and CODEG_TOKEN=${secret}` },
    });

    await waitUntil(() => client.messages.some((m) => m.channel === 'terminal://output/t-leak'));
    const delivered = client.rawMessages.find((r) => r.includes('t-leak')) ?? '';
    expect(delivered).not.toContain(secret);
    expect(delivered).not.toContain(b64Secret);
    expect(delivered).toContain('[REDACTED]');

    // 4. 直接调用 sanitizeSecrets
    const cleaned = bridge.sanitizeSecrets(`[SERVER] Token: ${secret}\nAuthorization: Bearer ${secret}\ncodeg-token.${b64Secret}`);
    expect(cleaned).not.toContain(secret);
    expect(cleaned).not.toContain(b64Secret);
  });

  test('单上游 WS /ws/events 双向多路复用：精准频道/前缀投递、ws_attach 隔离与关闭自动 detach', async () => {
    const mock = startMockCodegServer();
    activeServers.push(mock);

    const env = createTestEnv({
      codegMode: 'attach',
      codegAttachUrl: mock.url,
      codegAttachToken: mock.token,
    });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    await bridge.ensureStarted();

    const cA = createFakeWsClient();
    const cB = createFakeWsClient();
    const cC = createFakeWsClient();
    bridge.handleWsOpen(cA.ws);
    bridge.handleWsOpen(cB.ws);
    bridge.handleWsOpen(cC.ws);

    // 始终只维持 1 条上游 WS 连接
    expect(mock.wsConnections).toBe(1);

    // 客户端各自订阅不同频道/前缀
    bridge.handleWsMessage(cA.ws, JSON.stringify({ action: 'subscribe', channels: ['terminal://output/term-1'] }));
    bridge.handleWsMessage(cB.ws, JSON.stringify({ action: 'subscribe', channels: ['terminal://output/'] }));
    bridge.handleWsMessage(cC.ws, JSON.stringify({ action: 'subscribe', channels: ['acp://event'] }));

    // ping 仅回复发件客户端
    bridge.handleWsMessage(cA.ws, new TextEncoder().encode(JSON.stringify({ action: 'ping' })));
    expect(cA.messages.some((m) => m.type === 'pong')).toBe(true);
    expect(cB.messages.some((m) => m.type === 'pong')).toBe(false);

    // 广播 3 条不同频道帧，验证零洪泛精准路由
    mock.broadcastToUpstreamWs({ channel: 'terminal://output/term-1', payload: { data: 'out-1', seq: 1 } });
    mock.broadcastToUpstreamWs({ channel: 'terminal://output/term-2', payload: { data: 'out-2', seq: 1 } });
    mock.broadcastToUpstreamWs({ channel: 'acp://event', payload: { kind: 'thought' } });

    await waitUntil(
      () =>
        cA.messages.some((m) => m.channel === 'terminal://output/term-1') &&
        cB.messages.some((m) => m.channel === 'terminal://output/term-2') &&
        cC.messages.some((m) => m.channel === 'acp://event'),
    );

    // cA 只收 term-1，绝不收 term-2 或 acp
    expect(cA.messages.filter((m) => typeof m.channel === 'string').map((m) => m.channel)).toEqual([
      'terminal://output/term-1',
    ]);
    // cB 订阅前缀 terminal://output/，收 term-1 和 term-2，绝不收 acp
    expect(cB.messages.filter((m) => typeof m.channel === 'string').map((m) => m.channel)).toEqual([
      'terminal://output/term-1',
      'terminal://output/term-2',
    ]);
    // cC 只收 acp://event，绝不收终端流
    expect(cC.messages.filter((m) => typeof m.channel === 'string').map((m) => m.channel)).toEqual([
      'acp://event',
    ]);

    // cA 取消订阅后不再收到 term-1
    bridge.handleWsMessage(cA.ws, JSON.stringify({ action: 'unsubscribe', channels: ['terminal://output/term-1'] }));
    const prevCountA = cA.messages.length;
    mock.broadcastToUpstreamWs({ channel: 'terminal://output/term-1', payload: { data: 'out-1-after-unsub', seq: 2 } });
    await waitUntil(() => cB.messages.some((m) => (m.payload as { seq?: number } | undefined)?.seq === 2));
    expect(cA.messages.length).toBe(prevCountA);

    // ws_attach 双向多路复用（含跨客户端相同 subscription_id 冲突自动隔离还原）
    bridge.handleWsMessage(
      cA.ws,
      JSON.stringify({ action: 'ws_attach', subscription_id: 'sub-shared', connection_id: 'conn-a', since_seq: 3 }),
    );
    bridge.handleWsMessage(
      cC.ws,
      JSON.stringify({ action: 'ws_attach', subscription_id: 'sub-shared', connection_id: 'conn-c', since_seq: 9 }),
    );

    await waitUntil(
      () =>
        cA.messages.some((m) => m.type === 'snapshot' && m.subscription_id === 'sub-shared' && m.connection_id === 'conn-a') &&
        cC.messages.some((m) => m.type === 'snapshot' && m.subscription_id === 'sub-shared' && m.connection_id === 'conn-c'),
    );

    // cA 未收到 conn-c 的快照，cC 未收到 conn-a 的快照，且两者看到的都是各自原始 subscription_id
    expect(cA.messages.some((m) => m.connection_id === 'conn-c')).toBe(false);
    expect(cC.messages.some((m) => m.connection_id === 'conn-a')).toBe(false);

    // 客户端关闭连接时自动向上游发送 detach，清理订阅
    bridge.handleWsClose(cA.ws);
    await waitUntil(() => mock.wsReceived.some((f) => f.action === 'detach' && f.subscription_id === 'sub-shared'));

    // 显式 ws_detach 同样透传上游
    bridge.handleWsMessage(cC.ws, JSON.stringify({ action: 'ws_detach', subscription_id: 'sub-shared' }));
    await waitUntil(() => mock.wsReceived.filter((f) => f.action === 'detach').length >= 2);
  });

  test('异常与降级分支：mode=off、attach 不可达不回落、缺失二进制报错及非法命令名拦截', async () => {
    // 1. mode=off
    const envOff = createTestEnv({ codegMode: 'off' });
    const bridgeOff = createCodegBridge({ store: envOff.store, workspaceRoot: envOff.wsDir });
    activeBridges.push(bridgeOff);
    const stOff = await bridgeOff.ensureStarted();
    expect(stOff.state).toBe('stopped');
    const rpcOff = await bridgeOff.invokeRpc('health', {});
    expect(rpcOff.ok).toBe(false);
    expect(rpcOff.status).toBe(503);
    expect(rpcOff.code).toBe('CODEG_DISABLED');

    // 非法命令名（防路径穿越/查询串注入）
    const badCmd = await bridgeOff.invokeRpc('../health?x=1', {});
    expect(badCmd.ok).toBe(false);
    expect(badCmd.status).toBe(400);
    expect(badCmd.code).toBe('INVALID_CMD');

    // 2. attach 模式下不可达时进入 error，不擅自拉起托管进程
    const envAttachFail = createTestEnv({
      codegMode: 'attach',
      codegAttachUrl: 'http://127.0.0.1:1',
      codegAttachToken: 'secret-attach-fail-tok',
    });
    const bridgeAttachFail = createCodegBridge({
      store: envAttachFail.store,
      workspaceRoot: envAttachFail.wsDir,
      engineBinPath: join(envAttachFail.root, 'missing-codeg.exe'),
    });
    activeBridges.push(bridgeAttachFail);
    const stAttachFail = await bridgeAttachFail.ensureStarted();
    expect(stAttachFail.state).toBe('error');
    expect(stAttachFail.activeSource).toBe('none');
    expect(stAttachFail.lastError).not.toContain('secret-attach-fail-tok');

    // 3. managed 模式二进制不存在
    const envManagedMissing = createTestEnv({ codegMode: 'managed' });
    const bridgeMissing = createCodegBridge({
      store: envManagedMissing.store,
      workspaceRoot: envManagedMissing.wsDir,
      engineBinPath: join(envManagedMissing.root, 'definitely-missing.exe'),
    });
    activeBridges.push(bridgeMissing);
    expect(bridgeMissing.getStatus().engineAvailable).toBe(false);
    const stMissing = await bridgeMissing.ensureStarted();
    expect(stMissing.state).toBe('error');
    expect(stMissing.activeSource).toBe('none');
  });
});

describe('core/codeg-bridge 敌对攻防回归测试（6 项专项加固）', () => {
  test('回归 #1：allow_session_dir 严禁跨项目夹带未授权外部路径免审绕过', async () => {
    const mock = startMockCodegServer();
    activeServers.push(mock);

    const env = createTestEnv({
      codegMode: 'attach',
      codegAttachUrl: mock.url,
      codegAttachToken: mock.token,
    });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    // 仅授予 sess-x 对 projA 的 allow_session_dir
    const reqInit = await bridge.invokeRpc('work_task_create', { workingDir: env.projA }, { sessionId: 'sess-x' });
    expect(reqInit.status).toBe(409);
    expect(bridge.resolveApproval(reqInit.approvalRequired!.id, 'allow_session_dir').ok).toBe(true);

    // 合法同目录多路径仍可直接免审通过
    const okSame = await bridge.invokeRpc(
      'file_write',
      { projectRoot: env.projA, filePath: join(env.projA, 'src', 'ok.txt') },
      { sessionId: 'sess-x' },
    );
    expect(okSame.ok).toBe(true);

    // 攻击 A：主字段 projectRoot=projA，但 filePath 指向未授权的 projB -> 必须 409！
    const bypassAbs = await bridge.invokeRpc(
      'file_write',
      { projectRoot: env.projA, filePath: join(env.projB, 'pwned.txt') },
      { sessionId: 'sess-x' },
    );
    expect(bypassAbs.ok).toBe(false);
    expect(bypassAbs.status).toBe(409);
    expect(bypassAbs.code).toBe('APPROVAL_REQUIRED');

    // 攻击 B：主字段 workingDir=projA，但 filePath 通过 .. 相对穿越到 projB -> 必须 409！
    const bypassRel = await bridge.invokeRpc(
      'file_write',
      { workingDir: env.projA, filePath: '..\\ExternalProjB\\pwned2.txt' },
      { sessionId: 'sess-x' },
    );
    expect(bypassRel.ok).toBe(false);
    expect(bypassRel.status).toBe(409);
    expect(bypassRel.code).toBe('APPROVAL_REQUIRED');

    // 攻击 C：即便显式携带 projA 的 approved_session 票据，也不能用于跨目录写入 projB -> 403！
    const bypassWithTicket = await bridge.invokeRpc(
      'file_write',
      { projectRoot: env.projA, filePath: join(env.projB, 'pwned3.txt') },
      { sessionId: 'sess-x', approvalTicketId: reqInit.approvalRequired!.id },
    );
    expect(bypassWithTicket.ok).toBe(false);
    expect(bypassWithTicket.status).toBe(403);
    expect(bypassWithTicket.code).toBe('APPROVAL_TICKET_MISMATCH');
  });

  test('回归 #2：补齐 directory/workingDirectory/destination/filename 路径键与含空格目录内 Junction 403 硬拦', async () => {
    const env = createTestEnv({ codegMode: 'off' });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    // 含空格外部目录内放置指向真实 D:\BaiJing\core 的 Junction
    const dirWithSpace = join(env.root, 'dir with space');
    mkdirSync(dirWithSpace, { recursive: true });
    const linkInSpace = join(dirWithSpace, 'link_to_baijing');
    symlinkSync(join(env.store.paths.repoRoot, 'core'), linkInSpace, process.platform === 'win32' ? 'junction' : 'dir');

    // directory / workingDirectory / destination / filename / file_name 与非 path-key 数组均必须拦截
    expect(bridge.validatePathBoundary({ directory: './core' }).allowed).toBe(false);
    expect(bridge.validatePathBoundary({ workingDirectory: linkInSpace }).allowed).toBe(false);
    expect(bridge.validatePathBoundary({ destination: linkInSpace }).allowed).toBe(false);
    expect(bridge.validatePathBoundary({ filename: join(env.wsDir, 'core', 'index.ts') }).allowed).toBe(false);
    expect(bridge.validatePathBoundary({ file_name: './data/config.json' }).allowed).toBe(false);
    expect(bridge.validatePathBoundary({ args: [linkInSpace] }).allowed).toBe(false);
    expect(bridge.validatePathBoundary({ initialCommand: `type ${linkInSpace}\\index.ts --raw` }).allowed).toBe(false);
  });

  test('回归 #3：拦截紧贴 > < @ ` 等 shell 重定向/前缀字符的受保护路径', async () => {
    const env = createTestEnv({ codegMode: 'off' });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    const repoCore = join(env.store.paths.repoRoot, 'core', 'index.ts');
    const repoCfg = join(env.store.paths.repoRoot, 'data', 'config.json');
    const repoStore = join(env.store.paths.repoRoot, 'core', 'store.ts');

    const tightPayloads: Array<Record<string, unknown>> = [
      { workingDir: env.projA, initialCommand: `echo pwn >${repoCore}` },
      { workingDir: env.projA, initialCommand: `echo pwn >>${repoCore}` },
      { workingDir: env.projA, initialCommand: `type <${repoCfg}` },
      { prompt: `inspect @${repoStore}` },
      { prompt: `run \`${repoCore}\`` },
    ];

    for (const p of tightPayloads) {
      const res = await bridge.invokeRpc('terminal_spawn', p, { sessionId: 's-tight' });
      expect(res.ok).toBe(false);
      expect(res.status).toBe(403);
      expect(res.code).toBe('PATH_FORBIDDEN');
    }
  });

  test('回归 #4：拦截跨盘符根相对路径（\\BaiJing\\core 与 /BaiJing/data/config.json）', async () => {
    const env = createTestEnv({ codegMode: 'off' });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    if (process.platform === 'win32') {
      // 提取真实 repoRoot 去掉盘符后的根相对路径（例如 \BaiJing）
      const repoRoot = env.store.paths.repoRoot;
      const rootRelBase = repoRoot.slice(2); // \BaiJing
      const rootRelSlash = rootRelBase.replace(/\\/g, '/');

      expect(
        bridge.validatePathBoundary({
          workingDir: `${repoRoot[0]}:\\ExternalProj`,
          filePath: `${rootRelBase}\\core`,
        }).allowed,
      ).toBe(false);

      expect(
        bridge.validatePathBoundary({
          path: `${rootRelSlash}/data/config.json`,
        }).allowed,
      ).toBe(false);

      expect(
        bridge.validatePathBoundary({
          workingDir: env.projA,
          initialCommand: `type ${rootRelSlash}/data/config.json`,
        }).allowed,
      ).toBe(false);
    }
  });

  test('回归 #5：terminal_write 绑定已追踪终端工作目录校验 .. 相对穿越至受保护工作区', async () => {
    const mock = startMockCodegServer();
    activeServers.push(mock);

    const env = createTestEnv({
      codegMode: 'attach',
      codegAttachUrl: mock.url,
      codegAttachToken: mock.token,
    });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    const nestedSub = join(env.projA, 'sub');
    mkdirSync(nestedSub, { recursive: true });

    // 授权 projA 并于 projA/sub 启动终端
    const reqSpawn = await bridge.invokeRpc('terminal_spawn', { workingDir: nestedSub }, { sessionId: 's-term' });
    expect(reqSpawn.status).toBe(409);
    bridge.resolveApproval(reqSpawn.approvalRequired!.id, 'allow_session_dir');

    const spawned = await bridge.invokeRpc('terminal_spawn', { workingDir: nestedSub }, { sessionId: 's-term' });
    expect(spawned.ok).toBe(true);
    const tid = spawned.data as string;

    // 从 projA/sub 通过 ..\..\BaiJingTestWs\data\config.json 向上穿越到受保护工作区 -> 必须 403！
    const escapeWrite = await bridge.invokeRpc(
      'terminal_write',
      { terminalId: tid, data: 'type ..\\..\\BaiJingTestWs\\data\\config.json\n' },
      { sessionId: 's-term' },
    );
    expect(escapeWrite.ok).toBe(false);
    expect(escapeWrite.status).toBe(403);
    expect(escapeWrite.code).toBe('PATH_FORBIDDEN');

    // 正常命令（含常见 CLI 开关与 git -C）仍正常放行
    const safeWrite = await bridge.invokeRpc(
      'terminal_write',
      { terminalId: tid, data: `git -C ${nestedSub} status && dir /s\r\n` },
      { sessionId: 's-term' },
    );
    expect(safeWrite.ok).toBe(true);
  });

  test('回归 #6：emergencyStop 同步吊销所有未消费的 approved_once 票据（含 L2_STRICT）', async () => {
    const mock = startMockCodegServer();
    activeServers.push(mock);

    const env = createTestEnv({
      codegMode: 'attach',
      codegAttachUrl: mock.url,
      codegAttachToken: mock.token,
    });
    const bridge = createCodegBridge({ store: env.store, workspaceRoot: env.wsDir });
    activeBridges.push(bridge);

    // 批准一个高危 git_push allow_once 票据但尚未消费
    const reqPush = await bridge.invokeRpc('git_push', { repoPath: env.projA, ref: 'main' }, { sessionId: 's-em' });
    expect(reqPush.status).toBe(409);
    const ticketId = reqPush.approvalRequired!.id;
    expect(bridge.resolveApproval(ticketId, 'allow_once').ok).toBe(true);

    // 触发急停
    const em = await bridge.emergencyStop();
    expect(em.ok).toBe(true);
    expect(em.cancelledTickets).toBeGreaterThanOrEqual(1);

    // 急停后企图凭原 allow_once 票据执行 git_push -> 必须被 403 拒绝且不得触达上游！
    const beforeRpcCount = mock.rpcLog.length;
    const afterEm = await bridge.invokeRpc(
      'git_push',
      { repoPath: env.projA, ref: 'main' },
      { sessionId: 's-em', approvalTicketId: ticketId },
    );
    expect(afterEm.ok).toBe(false);
    expect(afterEm.status).toBe(403);
    expect(afterEm.code).toBe('APPROVAL_TICKET_EXPIRED');
    expect(mock.rpcLog.length).toBe(beforeRpcCount);
  });

  test('回归 #7：白境冷启动绝不默认拉起 Codeg 引擎，且动态锁定当前工作区路径（非硬编码 D:\\BaiJing）返回 403 PATH_FORBIDDEN', async () => {
    const env = createTestEnv({ codegMode: 'auto' });
    const app = startCoreServer({
      port: 0,
      token: 'tok-codeg-lazy',
      workspaceDir: env.wsDir,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    try {
      await app.bootReady;

      // 1. 启动后 Codeg 必须保持未拉起状态（零内存占用、零黑窗）
      const st = app.codegBridge.getStatus();
      expect(st.state).toBe('stopped');
      expect(st.activeSource).toBe('none');
      expect(st.pid).toBeNull();

      // 2. 通过 HTTP GET /api/codeg/status 查询也不能触发懒启动
      const base = `http://127.0.0.1:${app.port}`;
      const hdr = { 'X-Baijing-Token': 'tok-codeg-lazy' };
      const statusRes = await fetch(`${base}/api/codeg/status`, { headers: hdr });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as { status: CodegBridgeStatus };
      expect(statusBody.status.state).toBe('stopped');
      expect(statusBody.status.pid).toBeNull();

      // 3. 动态校验当前仓库真实根路径（如 C:\APP\BaiJing）与当前 workspaceRoot 全部 403 PATH_FORBIDDEN
      const realRepoRoot = resolve(import.meta.dir, '..');
      const targets = [
        realRepoRoot,
        join(realRepoRoot, 'core'),
        join(realRepoRoot, 'data', 'config.json').replace(/\\/g, '/'),
        join(realRepoRoot, 'engine', 'codeg-server.exe'),
        join(env.wsDir, 'core', 'codeg-bridge.ts'),
      ];
      for (const target of targets) {
        const rpcRes = await fetch(`${base}/api/codeg/rpc/git_status`, {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ params: { workingDir: target }, sessionId: 's-lazy-lock' }),
        });
        expect(rpcRes.status).toBe(403);
        const body = (await rpcRes.json()) as { ok: boolean; code?: string };
        expect(body.ok).toBe(false);
        expect(body.code).toBe('PATH_FORBIDDEN');
      }

      // 拦截期间仍未启动任何 Codeg 进程
      expect(app.codegBridge.getStatus().state).toBe('stopped');
      expect(app.codegBridge.getStatus().pid).toBeNull();
    } finally {
      await app.stop();
    }
  });
});
