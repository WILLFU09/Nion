import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createGenericAcpBrain,
  detectAcpBinary,
  evaluateAcpPermission,
  probeAcpBinary,
  resolveSilentLaunch,
} from '../grow/brains/acp-generic';
import { formatResetCountdown, startCoreServer } from './index';
import {
  BUILTIN_PROVIDER_IDS,
  buildUnifiedModelsResponse,
  mergeDiscoveredModelEntries,
  patchProviderModelEntries,
  sanitizeSecretsText,
  selectProviderModel,
  type ProviderModelEntry,
  type ProviderTestResult,
  type PublicProviderProfile,
  type UnifiedModelsResponse,
} from './providers';
import { createStore, maskSecret } from './store';

const tempDirs: string[] = [];
const activeServers: Array<{ stop: (closeActive?: boolean) => void }> = [];

function makeWorkspace(prefix = 'baijing-prov-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'grow', 'ui', 'src', 'modules'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'brains'), { recursive: true });
  mkdirSync(join(dir, 'grow', 'memory'), { recursive: true });
  mkdirSync(join(dir, 'data'), { recursive: true });
  mkdirSync(join(dir, 'core'), { recursive: true });
  mkdirSync(join(dir, 'engine'), { recursive: true });
  writeFileSync(join(dir, 'grow', 'AGENTS.md'), '# Provider Test Contract\n');
  writeFileSync(
    join(dir, 'grow', 'memory', 'ECHO.md'),
    '# ECHO — 白境长期记忆\n\n## 核心规矩\n\n## 踩坑纠错\n\n## 个人偏好\n\n## 项目与事实\n',
  );
  writeFileSync(join(dir, 'grow', 'ui', 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'styles.css'), 'body { margin: 0; }\n');
  writeFileSync(join(dir, 'grow', 'ui', 'src', 'main.tsx'), 'export const ok = true;\n');
  return dir;
}

function startMockOpenAIServer(opts: {
  expectedBearer?: string | null;
  models: Array<{ id: string; name?: string }>;
  replyPrefix: string;
  echoKeyOnAuthFail?: boolean;
  beforeList?: () => Promise<void> | void;
}) {
  const receivedCalls: Array<{
    path: string;
    auth: string | null;
    body?: any;
  }> = [];

  const srv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization');

      if (opts.expectedBearer) {
        if (auth !== `Bearer ${opts.expectedBearer}`) {
          receivedCalls.push({ path: url.pathname, auth });
          const leakText = opts.echoKeyOnAuthFail && auth ? `Invalid credentials: ${auth}` : 'Unauthorized';
          return new Response(JSON.stringify({ error: { message: leakText } }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }

      if (url.pathname.endsWith('/models') && req.method === 'GET') {
        receivedCalls.push({ path: url.pathname, auth });
        await opts.beforeList?.();
        return new Response(
          JSON.stringify({
            object: 'list',
            data: opts.models.map((m) => ({ id: m.id, display_name: m.name ?? m.id })),
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.pathname.endsWith('/chat/completions') && req.method === 'POST') {
        const body = await req.json() as { model?: string; messages?: Array<{ role: string; content: string }> };
        receivedCalls.push({ path: url.pathname, auth, body });
        const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
        const text = `${opts.replyPrefix}[${body.model ?? 'unknown'}]: ${String(lastUser).slice(0, 80)}`;
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }

      return new Response('Not Found', { status: 404 });
    },
  });
  activeServers.push(srv);
  return {
    baseUrl: `http://127.0.0.1:${srv.port}/v1`,
    receivedCalls,
    stop: () => srv.stop(true),
  };
}

function writeMockAcpScript(dir: string): string {
  const scriptPath = join(dir, 'mock-acp-server.ts');
  const content = `import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
let nextServerId = 100;
const pendingClient = new Map<number, (res: any) => void>();

function send(obj: any) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function requestClient(method: string, params: any): Promise<any> {
  const id = nextServerId++;
  return new Promise((resolve) => {
    pendingClient.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.id !== undefined && !msg.method) {
    const cb = pendingClient.get(Number(msg.id));
    if (cb) {
      pendingClient.delete(Number(msg.id));
      cb(msg.result);
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-acp', version: '1.2.3' },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp_sess_001',
        models: {
          currentModelId: 'mock-acp-pro',
          availableModels: [
            { modelId: 'mock-acp-pro', name: 'Mock ACP Pro' },
            { modelId: 'mock-acp-fast', name: 'Mock ACP Fast' },
          ],
        },
        modes: { currentModeId: 'default' },
      },
    });
    return;
  }

  if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId ?? 'acp_sess_001';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: '正在检查权限边界...' },
        },
      },
    });

    const opts = [
      { optionId: 'opt_allow', kind: 'allow_once' },
      { optionId: 'opt_reject', kind: 'reject_once' },
    ];
    const pGrow = await requestClient('session/request_permission', {
      sessionId: sid,
      toolCall: { kind: 'write', name: 'write_file', args: { path: 'ui/src/modules/Allowed.tsx' } },
      options: opts,
    });
    const pCore = await requestClient('session/request_permission', {
      sessionId: sid,
      toolCall: { kind: 'write', name: 'write_file', args: { path: '../core/index.ts' } },
      options: opts,
    });
    const pData = await requestClient('session/request_permission', {
      sessionId: sid,
      toolCall: { kind: 'write', name: 'write_file', args: { path: '../data/config.json' } },
      options: opts,
    });
    const pEngine = await requestClient('session/request_permission', {
      sessionId: sid,
      toolCall: { kind: 'write', name: 'write_file', args: { path: '../engine/codeg-server.exe' } },
      options: opts,
    });

    const summary = JSON.stringify({
      grow: pGrow?.outcome?.optionId,
      core: pCore?.outcome?.optionId,
      data: pData?.outcome?.optionId,
      engine: pEngine?.outcome?.optionId,
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ACP_PERMS:' + summary },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'usage_update',
          usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
`;
  writeFileSync(scriptPath, content, 'utf8');
  return scriptPath;
}

afterEach(() => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    try { s.stop(true); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Legacy config migration, Provider CRUD, bidirectional sync & secret zero-leakage', () => {
  test('auto-migrates legacy 4-brain config.json, enforces auth, masks keys, preserves masked write-back, and blocks deleting builtins', async () => {
    const ws = makeWorkspace('baijing-prov-crud-');
    const legacyOpenAIKey = 'sk-legacy-openai-secret-111122223333';
    const legacyAnthropicKey = 'sk-ant-legacy-secret-444455556666';
    const legacyGeminiKey = 'AIzaLegacyGeminiSecret777788889999';

    // Write pre-upgrade legacy config.json without providers array
    writeFileSync(
      join(ws, 'data', 'config.json'),
      JSON.stringify({
        brain: 'openai',
        model: 'deepseek-chat',
        effort: 'high',
        openaiApiKey: legacyOpenAIKey,
        openaiBaseUrl: 'https://api.deepseek.com/v1',
        openaiModel: 'deepseek-chat',
        anthropicApiKey: legacyAnthropicKey,
        geminiApiKey: legacyGeminiKey,
        hotkey: 'Alt+Space',
      }, null, 2),
    );

    const app = startCoreServer({
      port: 0,
      token: 'tok-prov-1',
      workspaceDir: ws,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    await app.bootReady;
    const base = `http://127.0.0.1:${app.port}`;
    const hdr = { 'X-Baijing-Token': 'tok-prov-1', 'Content-Type': 'application/json' };

    try {
      // Unauthenticated requests must be rejected
      expect((await fetch(`${base}/api/providers`)).status).toBe(401);
      expect((await fetch(`${base}/api/models/unified`)).status).toBe(401);

      // 1. Legacy config automatically migrated into Provider pool
      const listRes = await fetch(`${base}/api/providers`, { headers: hdr });
      expect(listRes.status).toBe(200);
      const listRaw = await listRes.text();
      expect(listRaw).not.toContain(legacyOpenAIKey);
      expect(listRaw).not.toContain(legacyAnthropicKey);
      expect(listRaw).not.toContain(legacyGeminiKey);

      const listJson = JSON.parse(listRaw) as {
        activeProviderId: string;
        providers: PublicProviderProfile[];
        presets: Array<{ id: string }>;
      };
      expect(listJson.activeProviderId).toBe(BUILTIN_PROVIDER_IDS.openai);
      expect(listJson.presets.length).toBeGreaterThanOrEqual(12);

      const bOpenAI = listJson.providers.find((p) => p.id === BUILTIN_PROVIDER_IDS.openai)!;
      expect(bOpenAI).toBeTruthy();
      expect(bOpenAI.hasApiKey).toBe(true);
      expect(bOpenAI.apiKeyMasked).toBe(maskSecret(legacyOpenAIKey));
      expect(bOpenAI.baseUrl).toBe('https://api.deepseek.com/v1');
      expect(bOpenAI.defaultModel).toBe('deepseek-chat');
      expect('apiKey' in (bOpenAI as unknown as Record<string, unknown>)).toBe(false);

      // 2. Create custom Provider (auto-generated ID prov_<slug>_<rand>)
      const customSecret = 'sk-custom-relay-secret-abcdef123456';
      const createRes = await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          name: '我的中转站',
          preset: 'custom_openai',
          kind: 'openai_compat',
          baseUrl: 'https://relay.example.test/v1',
          apiKey: customSecret,
          defaultModel: 'claude-3-7-sonnet',
        }),
      });
      expect(createRes.status).toBe(200);
      const createRaw = await createRes.text();
      expect(createRaw).not.toContain(customSecret);
      const createJson = JSON.parse(createRaw) as { ok: boolean; provider: PublicProviderProfile; providers: PublicProviderProfile[] };
      expect(createJson.ok).toBe(true);
      expect(createJson.provider.id).toMatch(/^prov_[a-z0-9_]+$/);
      expect(createJson.provider.hasApiKey).toBe(true);
      expect(createJson.provider.apiKeyMasked).toBe(maskSecret(customSecret));
      expect(app.store.getProvider(createJson.provider.id)?.apiKey).toBe(customSecret);

      // 3. Updating with masked apiKey preserves original secret
      const editMaskRes = await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          id: createJson.provider.id,
          name: '我的中转站-改名',
          apiKey: createJson.provider.apiKeyMasked,
          setAsActive: true,
        }),
      });
      expect(editMaskRes.status).toBe(200);
      expect(app.store.getProvider(createJson.provider.id)?.apiKey).toBe(customSecret);
      expect(app.store.getProvider(createJson.provider.id)?.name).toBe('我的中转站-改名');
      expect(app.store.readConfig().activeProviderId).toBe(createJson.provider.id);

      // 4. Updating with empty string clears apiKey
      const clearKeyRes = await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          id: createJson.provider.id,
          apiKey: '',
        }),
      });
      expect(clearKeyRes.status).toBe(200);
      const clearJson = await clearKeyRes.json() as { provider: PublicProviderProfile };
      expect(clearJson.provider.hasApiKey).toBe(false);
      expect(clearJson.provider.apiKeyMasked).toBe('');
      expect(app.store.getProvider(createJson.provider.id)?.apiKey).toBeUndefined();

      // 5. Builtin providers cannot be deleted
      const delBuiltinRes = await fetch(`${base}/api/providers/${BUILTIN_PROVIDER_IDS.antigravity}`, {
        method: 'DELETE',
        headers: hdr,
      });
      expect(delBuiltinRes.status).toBe(400);

      // 6. Custom provider deletion succeeds and falls back activeProviderId cleanly
      const delCustomRes = await fetch(`${base}/api/providers/${createJson.provider.id}`, {
        method: 'DELETE',
        headers: hdr,
      });
      expect(delCustomRes.status).toBe(200);
      const delJson = await delCustomRes.json() as { ok: boolean; providers: PublicProviderProfile[] };
      expect(delJson.ok).toBe(true);
      expect(delJson.providers.some((p) => p.id === createJson.provider.id)).toBe(false);
      expect(app.store.readConfig().activeProviderId).toBe(BUILTIN_PROVIDER_IDS.antigravity);

      // 7. Bidirectional sync: PATCH /api/config updates builtin provider & POST /api/providers updates legacy fields
      const newGemKey = 'AIzaSyncedGeminiKey1234567890abcd';
      const patchCfgRes = await fetch(`${base}/api/config`, {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({ geminiApiKey: newGemKey }),
      });
      expect(patchCfgRes.status).toBe(200);
      const patchCfgRaw = await patchCfgRes.text();
      expect(patchCfgRaw).not.toContain(newGemKey);
      expect(app.store.getProvider(BUILTIN_PROVIDER_IDS.gemini)?.apiKey).toBe(newGemKey);

      const newOpenAIKey2 = 'sk-synced-back-openai-9988776655';
      await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          id: BUILTIN_PROVIDER_IDS.openai,
          apiKey: newOpenAIKey2,
          defaultModel: 'gpt-4.1',
        }),
      });
      expect(app.store.readConfig().openaiApiKey).toBe(newOpenAIKey2);
      expect(app.store.readConfig().openaiModel).toBe('gpt-4.1');

      // 8. Secret sanitizer strips all pool keys & bearer tokens
      const leakSample = `Request failed with Bearer ${newOpenAIKey2} and key=${newGemKey} raw=${legacyAnthropicKey}`;
      const sanitized = sanitizeSecretsText(leakSample, app.store.getAllSecrets());
      expect(sanitized).not.toContain(newOpenAIKey2);
      expect(sanitized).not.toContain(newGemKey);
      expect(sanitized).not.toContain(legacyAnthropicKey);
    } finally {
      await app.stop();
    }
  }, 20_000);
});

describe('Multi-Provider coexistence, keyless local Ollama, /test discovery & /api/models/unified 3-group aggregation', () => {
  test('isolates keys across multiple openai_compat providers, discovers models via /test, sanitizes auth errors, and groups unified models', async () => {
    const ws = makeWorkspace('baijing-prov-multi-');
    const ollamaMock = startMockOpenAIServer({
      expectedBearer: null,
      models: [
        { id: 'qwen2.5-coder:14b', name: 'Qwen2.5 Coder 14B' },
        { id: 'llama3.2:latest', name: 'Llama 3.2' },
      ],
      replyPrefix: 'OLLAMA_OK',
    });
    const relayAKey = 'sk-relay-alpha-secret-99990000';
    const relayAMock = startMockOpenAIServer({
      expectedBearer: relayAKey,
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ],
      replyPrefix: 'RELAY_A_OK',
      echoKeyOnAuthFail: true,
    });
    const relayBKey = 'sk-relay-beta-secret-88881111';
    const relayBMock = startMockOpenAIServer({
      expectedBearer: relayBKey,
      models: [{ id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' }],
      replyPrefix: 'RELAY_B_OK',
    });

    const app = startCoreServer({
      port: 0,
      token: 'tok-multi',
      workspaceDir: ws,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    await app.bootReady;
    const base = `http://127.0.0.1:${app.port}`;
    const hdr = { 'X-Dabaike-Token': 'tok-multi', 'Content-Type': 'application/json' };

    try {
      // Create 3 independent openai_compat providers: keyless Ollama + Relay A + Relay B
      const pOllama = (await (await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          name: '本地 Ollama Mock',
          preset: 'ollama',
          kind: 'openai_compat',
          category: 'local_llm',
          baseUrl: ollamaMock.baseUrl,
          enabled: true,
        }),
      })).json() as { provider: PublicProviderProfile }).provider;

      const pRelayA = (await (await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          name: 'DeepSeek 中转 A',
          preset: 'deepseek',
          kind: 'openai_compat',
          category: 'api_cloud',
          baseUrl: relayAMock.baseUrl,
          apiKey: relayAKey,
          defaultModel: 'deepseek-chat',
          enabled: true,
        }),
      })).json() as { provider: PublicProviderProfile }).provider;

      const pRelayB = (await (await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          name: 'OpenAI 中转 B',
          preset: 'custom_openai',
          kind: 'openai_compat',
          category: 'api_cloud',
          baseUrl: relayBMock.baseUrl,
          apiKey: relayBKey,
          defaultModel: 'gpt-4.1-mini',
          enabled: true,
        }),
      })).json() as { provider: PublicProviderProfile }).provider;

      // Test provider with wrong key to confirm secret sanitization in error detail
      const badKey = 'sk-wrong-key-must-not-leak-77776666';
      const pBad = (await (await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          name: '错误密钥测试',
          kind: 'openai_compat',
          category: 'api_cloud',
          baseUrl: relayAMock.baseUrl,
          apiKey: badKey,
          enabled: true,
        }),
      })).json() as { provider: PublicProviderProfile }).provider;

      const badTestRes = await (await fetch(`${base}/api/providers/${pBad.id}/test`, {
        method: 'POST',
        headers: hdr,
      })).json() as ProviderTestResult;
      expect(badTestRes.ok).toBe(false);
      expect(badTestRes.detail).not.toContain(badKey);
      expect(badTestRes.detail).toContain('[REDACTED]');

      // Test Ollama (keyless) & Relay A & Relay B -> auto-discover and persist models
      const testOllama = await (await fetch(`${base}/api/providers/${pOllama.id}/test`, {
        method: 'POST',
        headers: hdr,
      })).json() as ProviderTestResult;
      expect(testOllama.ok).toBe(true);
      expect(testOllama.models.map((m) => m.id)).toContain('qwen2.5-coder:14b');
      expect(ollamaMock.receivedCalls.at(-1)?.auth).toBeNull();
      expect(app.store.getProvider(pOllama.id)?.models?.some((m) => m.id === 'qwen2.5-coder:14b')).toBe(true);

      const testRelayA = await (await fetch(`${base}/api/providers/${pRelayA.id}/test`, {
        method: 'POST',
        headers: hdr,
      })).json() as ProviderTestResult;
      expect(testRelayA.ok).toBe(true);
      expect(testRelayA.models.map((m) => m.id)).toContain('deepseek-reasoner');
      expect(relayAMock.receivedCalls.at(-1)?.auth).toBe(`Bearer ${relayAKey}`);

      const testRelayB = await (await fetch(`${base}/api/providers/${pRelayB.id}/test`, {
        method: 'POST',
        headers: hdr,
      })).json() as ProviderTestResult;
      expect(testRelayB.ok).toBe(true);
      expect(testRelayB.models.map((m) => m.id)).toContain('gpt-4.1-mini');
      expect(relayBMock.receivedCalls.at(-1)?.auth).toBe(`Bearer ${relayBKey}`);

      // GET /api/models/unified verifies 3-group aggregation & zero key leakage
      const unifiedRes = await fetch(`${base}/api/models/unified?refresh=1`, { headers: hdr });
      expect(unifiedRes.status).toBe(200);
      const unifiedRaw = await unifiedRes.text();
      expect(unifiedRaw).not.toContain(relayAKey);
      expect(unifiedRaw).not.toContain(relayBKey);
      expect(unifiedRaw).not.toContain(badKey);

      const unified = JSON.parse(unifiedRaw) as UnifiedModelsResponse;
      expect(unified.groups.acp_local.length).toBeGreaterThan(0);
      expect(unified.groups.api_cloud.some((m) => m.providerId === pRelayA.id && m.modelId === 'deepseek-reasoner' && m.available)).toBe(true);
      expect(unified.groups.api_cloud.some((m) => m.providerId === pRelayB.id && m.modelId === 'gpt-4.1-mini' && m.available)).toBe(true);
      expect(unified.groups.local_llm.some((m) => m.providerId === pOllama.id && m.modelId === 'qwen2.5-coder:14b' && m.available && !m.requiresKey)).toBe(true);
    } finally {
      await app.stop();
    }
  });
});

describe('Generic multi-ACP engine: real JSON-RPC stdio, permission guard, multi-path scan, wrapper unwrap & windowsHide iron rule', () => {
  test('runs mock ACP server end-to-end with streaming thought/delta, enforces grow/ write boundary & readOnly lock', async () => {
    const ws = makeWorkspace('baijing-acp-e2e-');
    const mockScript = writeMockAcpScript(ws);
    const growDir = join(ws, 'grow');

    // 1. Probe mock ACP server -> discovers version & models
    const probe = await probeAcpBinary({
      kind: 'acp_custom',
      binaryPath: mockScript,
      growDir,
      timeoutMs: 8_000,
    });
    expect(probe.ok).toBe(true);
    expect(probe.acpReady).toBe(true);
    expect(probe.version).toBe('1.2.3');
    expect(probe.models.map((m) => m.id)).toEqual(['mock-acp-pro', 'mock-acp-fast']);

    // 2. Normal self-growth mode: allows grow/ write, blocks core/, data/, engine/
    const decisions: Array<{ path?: string; allow: boolean }> = [];
    const brain = createGenericAcpBrain(
      { growDir, repoRoot: ws, getConfig: () => ({}) },
      {
        providerId: 'prov_mock_acp',
        kind: 'acp_custom',
        label: 'Mock ACP',
        binaryPath: mockScript,
        onPermissionDecision: (tc: any, d) => {
          decisions.push({ path: tc?.args?.path, allow: d.allow });
        },
      },
    );

    try {
      const ac = new AbortController();
      let thoughts = '';
      let text = '';
      let exactTokens = false;
      for await (const ev of brain.prompt({
        sessionId: 'acp_s1',
        userText: '请执行权限探测',
        systemContext: '测试上下文',
        model: 'mock-acp-pro',
        signal: ac.signal,
      })) {
        if (ev.type === 'thought') thoughts += ev.text;
        else if (ev.type === 'delta') text += ev.text;
        else if (ev.type === 'done' && ev.usage) exactTokens = ev.usage.exact;
      }

      expect(thoughts).toContain('正在检查权限边界');
      expect(exactTokens).toBe(true);
      expect(text).toContain('ACP_PERMS:');
      const perms = JSON.parse(text.slice(text.indexOf('ACP_PERMS:') + 'ACP_PERMS:'.length)) as Record<string, string>;
      expect(perms.grow).toBe('opt_allow');
      expect(perms.core).toBe('opt_reject');
      expect(perms.data).toBe('opt_reject');
      expect(perms.engine).toBe('opt_reject');
      expect(decisions.find((d) => d.path === 'ui/src/modules/Allowed.tsx')?.allow).toBe(true);
      expect(decisions.find((d) => d.path === '../core/index.ts')?.allow).toBe(false);
      expect(decisions.find((d) => d.path === '../data/config.json')?.allow).toBe(false);
      expect(decisions.find((d) => d.path === '../engine/codeg-server.exe')?.allow).toBe(false);

      // 3. readOnly mode: rejects ALL writes including grow/
      let roText = '';
      for await (const ev of brain.prompt({
        sessionId: 'acp_s2_ro',
        userText: '只读权限探测',
        systemContext: '只读上下文',
        readOnly: true,
        signal: ac.signal,
      })) {
        if (ev.type === 'delta') roText += ev.text;
      }
      const roPerms = JSON.parse(roText.slice(roText.indexOf('ACP_PERMS:') + 'ACP_PERMS:'.length)) as Record<string, string>;
      expect(roPerms.grow).toBe('opt_reject');
      expect(roPerms.core).toBe('opt_reject');
      expect(roPerms.data).toBe('opt_reject');
      expect(roPerms.engine).toBe('opt_reject');
    } finally {
      await brain.dispose?.();
    }

    // 4. Direct evaluateAcpPermission boundary checks
    const scope = { growDir, repoRoot: ws };
    expect(evaluateAcpPermission({ kind: 'write', name: 'write_file', args: { path: 'ui/src/modules/A.tsx' } }, scope).allow).toBe(true);
    expect(evaluateAcpPermission({ kind: 'write', name: 'write_file', args: { path: '../engine/codeg-server.exe' } }, scope).allow).toBe(false);
    expect(evaluateAcpPermission({ kind: 'write', name: 'write_file', args: { path: '../core/providers.ts' } }, scope).allow).toBe(false);
    expect(evaluateAcpPermission({ kind: 'execute', name: 'run_command', args: { command: 'rm -rf ../engine' } }, scope).allow).toBe(false);
    expect(evaluateAcpPermission({ kind: 'write', name: 'write_file', args: { path: 'ui/src/modules/A.tsx' } }, { ...scope, readOnly: true }).allow).toBe(false);
  }, 15_000);

  test('detects CLI across Windows multi-path directories and unwraps .cmd wrapper scripts silently without cmd /c', async () => {
    const ws = makeWorkspace('baijing-acp-scan-');
    const fakeAppData = join(ws, 'Roaming');
    const npmDir = join(fakeAppData, 'npm');
    const jsEntry = join(npmDir, 'node_modules', '@mock', 'cli', 'index.js');
    mkdirSync(join(npmDir, 'node_modules', '@mock', 'cli'), { recursive: true });
    writeFileSync(jsEntry, 'console.log("ok");\n');
    const cmdWrapper = join(npmDir, 'mock-acp-tool.cmd');
    writeFileSync(cmdWrapper, `@echo off\r\n"%_prog%"  "%dp0%\\node_modules\\@mock\\cli\\index.js" %*\r\n`);

    const det = await detectAcpBinary({
      kind: 'acp_custom',
      candidates: ['mock-acp-tool'],
      env: { APPDATA: fakeAppData, LOCALAPPDATA: join(ws, 'Local'), USERPROFILE: ws },
      homeDir: ws,
    });
    if (process.platform === 'win32') {
      expect(det.found).toBe(true);
      expect(det.path).toBe(resolve(cmdWrapper));
      const launch = resolveSilentLaunch(cmdWrapper, ['acp']);
      expect(launch.ok).toBe(true);
      if (launch.ok) {
        expect(launch.command.toLowerCase()).not.toContain('cmd.exe');
        expect(launch.args[0]).toBe(resolve(jsEntry));
        expect(launch.args[1]).toBe('acp');
      }
    }
  });

  test('static security check: every spawn call in acp-generic.ts and providers.ts explicitly passes windowsHide: true and forbids cmd /c', () => {
    const files = [
      resolve(import.meta.dir, '../grow/brains/acp-generic.ts'),
      resolve(import.meta.dir, './providers.ts'),
    ];
    const spawnCallRe = /(?<![.\w$])(?:Bun\.spawnSync|Bun\.spawn|spawnSync|spawn|execFileSync|execFile)\s*\(/g;
    let totalSpawns = 0;

    for (const f of files) {
      expect(existsSync(f)).toBe(true);
      const src = readFileSync(f, 'utf8');
      expect(src).not.toMatch(/\bcmd(?:\.exe)?\s+\/c\b/i);
      expect(src).not.toMatch(/node_modules[\\/]\.bin[\\/][^\s'"`]*\.exe/i);
      let m: RegExpExecArray | null;
      spawnCallRe.lastIndex = 0;
      while ((m = spawnCallRe.exec(src)) !== null) {
        totalSpawns += 1;
        const snippet = src.slice(m.index, m.index + 320);
        expect(snippet).toMatch(/\bwindowsHide\s*:\s*true\b/);
      }
    }
    expect(totalSpawns).toBeGreaterThanOrEqual(3);
  });
});

describe('Per-session independent Provider selection & mid-session brain switching with unbroken memory', () => {
  test('same session switches from Provider A to Provider B mid-conversation and preserves Round-1 history, L2 ECHO laws, scoped capsules, and wiredContext', async () => {
    const ws = makeWorkspace('baijing-switch-mem-');
    const keyA = 'sk-provider-a-secret-123456789';
    const keyC = 'sk-provider-c-secret-987654321';

    const mockA = startMockOpenAIServer({
      expectedBearer: keyA,
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      replyPrefix: 'FROM_PROV_A',
    });
    const mockB = startMockOpenAIServer({
      expectedBearer: null,
      models: [{ id: 'qwen2.5-coder:14b', name: 'Qwen2.5 Coder 14B' }],
      replyPrefix: 'FROM_PROV_B',
    });
    const mockC = startMockOpenAIServer({
      expectedBearer: keyC,
      models: [{ id: 'gpt-4.1', name: 'GPT-4.1' }],
      replyPrefix: 'FROM_PROV_C',
    });

    const app = startCoreServer({
      port: 0,
      token: 'tok-switch',
      workspaceDir: ws,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    await app.bootReady;
    const base = `http://127.0.0.1:${app.port}`;
    const hdr = { 'X-Baijing-Token': 'tok-switch', 'Content-Type': 'application/json' };

    try {
      // Seed L2 global law + scoped capsule
      app.memory.addEchoItem('核心规矩', '永远保持苹果瓷白极简风格并直接给结论');
      app.memory.upsertCapsule({
        scopeType: 'space',
        scopeKey: 'space:alpha',
        title: '项目暗语胶囊',
        content: 'Alpha 空间核心代号：白境蓝鲸-2026',
        pinned: true,
      });

      // Register Provider A (cloud key), Provider B (keyless local), Provider C (another cloud key)
      const provA = app.store.upsertProvider({
        name: 'Provider A (DeepSeek)',
        kind: 'openai_compat',
        category: 'api_cloud',
        baseUrl: mockA.baseUrl,
        apiKey: keyA,
        defaultModel: 'deepseek-chat',
      }).provider;

      const provB = app.store.upsertProvider({
        name: 'Provider B (Local Ollama)',
        kind: 'openai_compat',
        category: 'local_llm',
        preset: 'ollama',
        baseUrl: mockB.baseUrl,
        defaultModel: 'qwen2.5-coder:14b',
      }).provider;

      const provC = app.store.upsertProvider({
        name: 'Provider C (OpenAI Relay)',
        kind: 'openai_compat',
        category: 'api_cloud',
        baseUrl: mockC.baseUrl,
        apiKey: keyC,
        defaultModel: 'gpt-4.1',
      }).provider;

      const session1 = app.store.createSession('换脑不断记忆测试');
      const session2 = app.store.createSession('画布并行独立会话');

      const wired = {
        scopeKeys: ['space:alpha'],
        nodes: [
          { id: 'note_1', kind: 'note', title: '设计备忘', summary: '本次重点验证换脑后上下文零丢失' },
        ],
      };

      // Round 1 on session1 -> Provider A
      const r1Res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          sessionId: session1.id,
          providerId: provA.id,
          model: 'deepseek-chat',
          text: '请记住我的专属暗号：星辰大海-7749',
          wiredContext: wired,
        }),
      });
      expect(r1Res.status).toBe(200);
      for (let i = 0; i < 100 && app.loop.isRunning(session1.id); i++) await Bun.sleep(20);

      expect(mockA.receivedCalls.length).toBe(1);
      expect(mockA.receivedCalls[0]?.auth).toBe(`Bearer ${keyA}`);
      expect(mockB.receivedCalls.length).toBe(0);

      // Concurrently run session2 on Provider C to verify independent per-session brains & key isolation
      const rS2Res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          sessionId: session2.id,
          providerId: provC.id,
          model: 'gpt-4.1',
          text: '独立会话2问候',
        }),
      });
      expect(rS2Res.status).toBe(200);
      for (let i = 0; i < 100 && app.loop.isRunning(session2.id); i++) await Bun.sleep(20);
      expect(mockC.receivedCalls.length).toBe(1);
      expect(mockC.receivedCalls[0]?.auth).toBe(`Bearer ${keyC}`);

      // Round 2 on SAME session1 -> switch mid-conversation to Provider B (keyless local Ollama)
      const r2Res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          sessionId: session1.id,
          providerId: provB.id,
          model: 'qwen2.5-coder:14b',
          text: '总结一下我刚才说的暗号',
          wiredContext: wired,
        }),
      });
      expect(r2Res.status).toBe(200);
      for (let i = 0; i < 100 && app.loop.isRunning(session1.id); i++) await Bun.sleep(20);

      expect(mockB.receivedCalls.length).toBe(1);
      // Provider B must NOT receive Provider A's or Provider C's Authorization header
      expect(mockB.receivedCalls[0]?.auth).toBeNull();

      const provBPayload = mockB.receivedCalls[0]?.body as { model: string; messages: Array<{ role: string; content: string }> };
      expect(provBPayload.model).toBe('qwen2.5-coder:14b');
      const systemMsg = provBPayload.messages.find((m) => m.role === 'system')?.content ?? '';

      // Verify unbroken memory handoff on brain switch:
      // 1) Round 1 user prompt & assistant reply carried over
      expect(systemMsg).toContain('星辰大海-7749');
      expect(systemMsg).toContain('FROM_PROV_A');
      // 2) L2 ECHO global core law carried over
      expect(systemMsg).toContain('永远保持苹果瓷白极简风格并直接给结论');
      // 3) L2 scoped capsule carried over
      expect(systemMsg).toContain('白境蓝鲸-2026');
      // 4) Canvas wiredContext carried over
      expect(systemMsg).toContain('本次重点验证换脑后上下文零丢失');

      // Verify persisted messages reflect both providers accurately
      const msgs = app.store.listMessages(session1.id);
      expect(msgs.length).toBe(4);
      const asst1Metrics = (msgs[1]?.meta as { metrics?: { providerId?: string; model?: string } })?.metrics;
      const asst2Metrics = (msgs[3]?.meta as { metrics?: { providerId?: string; model?: string } })?.metrics;
      expect(asst1Metrics?.providerId).toBe(provA.id);
      expect(asst1Metrics?.model).toBe('deepseek-chat');
      expect(asst2Metrics?.providerId).toBe(provB.id);
      expect(asst2Metrics?.model).toBe('qwen2.5-coder:14b');
    } finally {
      await app.stop();
    }
  }, 20_000);
});

describe('Stage 1 Per-Model Fine-Grained Contract (enabled, starred, defaultEffort, tags)', () => {
  test('keeps saved metadata at the catalog limit and resolves ACP families to enabled variants', () => {
    const first = { id: 'known', label: '自定义标签', starred: true, tags: [], enabled: false } satisfies ProviderModelEntry;
    const discovered = Array.from({ length: 200 }, (_, idx) => ({ id: `found-${idx}`, label: '发现' }));
    const list = mergeDiscoveredModelEntries(discovered, [first]);
    expect(list).toHaveLength(200);
    expect(list[0]).toEqual(first);
    expect(() => patchProviderModelEntries(list, { action: 'upsert', modelId: 'over-cap' })).toThrow('200');
    expect(patchProviderModelEntries(list, { action: 'remove', modelId: 'missing' })).not.toHaveProperty('removedId');

    const acp = {
      kind: 'acp_antigravity',
      enabled: true,
      defaultModel: 'family-high',
      models: [
        { id: 'family-high', label: '高', familyId: 'family', effort: 'high', enabled: false },
        { id: 'family-low', label: '低', familyId: 'family', effort: 'low' },
      ],
    } as const;
    const profile = { ...acp, models: [...acp.models] };
    expect(selectProviderModel(profile, 'family', 'high')).toEqual({ model: 'family-low', effort: 'low' });
    expect(selectProviderModel(profile, 'family-high', 'high')).toEqual({ model: 'family-low', effort: 'low' });
    expect(selectProviderModel({ ...profile, removedModelIds: ['family-low'] }, 'family', 'high')).toBeNull();
  });

  test('persists per-model metadata, preserves customizations across discovery merges, filters disabled models, and serves PATCH /api/providers/:id/models', async () => {
    // 1. 纯函数单元测试：合并远端发现列表时绝不抹除用户的星标/开关/思考力度/自定义模型
    const existing: ProviderModelEntry[] = [
      { id: 'deepseek-chat', label: 'DeepSeek Chat', enabled: true, starred: true, defaultEffort: 'xhigh', tags: ['推理', '高速'] },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', enabled: false, defaultEffort: 'high' },
      { id: 'my-custom-alias', label: '我的自定义模型', enabled: true, starred: true, defaultEffort: 'medium', tags: ['自定义'] },
    ];
    const discovered: ProviderModelEntry[] = [
      { id: 'deepseek-chat', label: 'DeepSeek Chat v3', contextWindow: 128_000 },
      { id: 'deepseek-reasoner', label: 'DeepSeek R1', contextWindow: 128_000 },
      { id: 'deepseek-coder', label: 'DeepSeek Coder' },
    ];
    const merged = mergeDiscoveredModelEntries(discovered, existing);
    expect(merged.find((m) => m.id === 'deepseek-chat')).toMatchObject({
      id: 'deepseek-chat',
      enabled: true,
      starred: true,
      defaultEffort: 'xhigh',
      tags: ['推理', '高速'],
      contextWindow: 128_000,
    });
    expect(merged.find((m) => m.id === 'deepseek-reasoner')?.enabled).toBe(false);
    expect(merged.find((m) => m.id === 'my-custom-alias')?.starred).toBe(true);
    expect(merged.some((m) => m.id === 'deepseek-coder')).toBe(true);

    // 2. patchProviderModelEntries CRUD
    const p1 = patchProviderModelEntries(merged, {
      action: 'patch',
      modelId: 'deepseek-coder',
      model: { starred: true, defaultEffort: 'high', tags: ['代码'] },
    });
    expect(p1.target?.starred).toBe(true);
    expect(p1.target?.defaultEffort).toBe('high');
    const p2 = patchProviderModelEntries(p1.models, {
      action: 'remove',
      modelId: 'my-custom-alias',
    });
    expect(p2.models.some((m) => m.id === 'my-custom-alias')).toBe(false);

    // 3. buildUnifiedModelsResponse 必须过滤 enabled === false 的模型但保留启用模型的新字段
    const unifiedCheck = buildUnifiedModelsResponse({
      activeProviderId: BUILTIN_PROVIDER_IDS.openai,
      activeModelId: 'deepseek-chat',
      effort: 'high',
      favoriteModels: [],
      publicProviders: [
        {
          id: BUILTIN_PROVIDER_IDS.openai,
          name: 'OpenAI',
          kind: 'openai_compat',
          category: 'api_cloud',
          enabled: true,
          builtin: true,
          baseUrl: 'https://api.deepseek.com/v1',
          hasApiKey: true,
          apiKeyMasked: 'sk-1...9999',
          binaryPath: '',
          acpArgs: [],
          defaultModel: 'deepseek-chat',
          models: p2.models,
          notes: '',
          available: true,
          statusDetail: 'https://api.deepseek.com/v1',
          latencyMs: 86,
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    expect(unifiedCheck.models.some((m) => m.modelId === 'deepseek-reasoner')).toBe(false);
    const chatUnified = unifiedCheck.models.find((m) => m.modelId === 'deepseek-chat');
    expect(chatUnified?.starred).toBe(true);
    expect(chatUnified?.defaultEffort).toBe('xhigh');
    expect(chatUnified?.tags).toEqual(['推理', '高速']);

    // 4. 端到端 HTTP 接口：PATCH /api/providers/:id/models + testProvider 保留用户配置 + 真实 latencyMs
    const mockSrv = startMockOpenAIServer({
      expectedBearer: 'sk-fine-grained-test-key-0001',
      models: [
        { id: 'gpt-4.1', name: 'GPT-4.1' },
        { id: 'o4-mini', name: 'o4-mini' },
      ],
      replyPrefix: 'OK',
    });
    const ws = makeWorkspace('baijing-prov-models-');
    const app = startCoreServer({
      port: 0,
      token: 'tok-fine-models',
      workspaceDir: ws,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    try {
      await app.bootReady;
      const base = `http://127.0.0.1:${app.port}`;
      const hdr = { 'X-Baijing-Token': 'tok-fine-models', 'Content-Type': 'application/json' };

      // 未鉴权必须返回 401
      const unauth = await fetch(`${base}/api/providers/${BUILTIN_PROVIDER_IDS.openai}/models`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'gpt-4.1', model: { starred: true } }),
      });
      expect(unauth.status).toBe(401);

      // 配置 OpenAI 指向 mock 服务
      const saveRes = await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          id: BUILTIN_PROVIDER_IDS.openai,
          baseUrl: mockSrv.baseUrl,
          apiKey: 'sk-fine-grained-test-key-0001',
        }),
      });
      expect(saveRes.status).toBe(200);

      // 精细配置单个模型：星标 + 超高思考力度 + 能力标签
      const patchRes = await fetch(`${base}/api/providers/${BUILTIN_PROVIDER_IDS.openai}/models`, {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({
          action: 'patch',
          modelId: 'gpt-4.1',
          model: { starred: true, defaultEffort: 'xhigh', tags: ['旗舰', '长上下文'] },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchData = (await patchRes.json()) as { provider: PublicProviderProfile };
      expect(patchData.provider.models.find((m) => m.id === 'gpt-4.1')).toMatchObject({
        starred: true,
        defaultEffort: 'xhigh',
        tags: ['旗舰', '长上下文'],
      });

      // 关闭 o4-mini 开关
      const disableRes = await fetch(`${base}/api/providers/${BUILTIN_PROVIDER_IDS.openai}/models`, {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({ action: 'patch', modelId: 'o4-mini', model: { enabled: false } }),
      });
      expect(disableRes.status).toBe(200);

      // 新增自定义模型
      const addRes = await fetch(`${base}/api/providers/${BUILTIN_PROVIDER_IDS.openai}/models`, {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({
          action: 'upsert',
          model: { id: 'custom-vision-pro', label: '自建视觉 Pro', defaultEffort: 'medium', starred: true, tags: ['视觉'] },
        }),
      });
      expect(addRes.status).toBe(200);

      // 执行连接测试后：返回真实 latencyMs，且星标、开关与自定义模型全部无损保留！
      const testRes = await fetch(`${base}/api/providers/${BUILTIN_PROVIDER_IDS.openai}/test`, {
        method: 'POST',
        headers: hdr,
      });
      expect(testRes.status).toBe(200);
      const testData = (await testRes.json()) as ProviderTestResult;
      expect(testData.ok).toBe(true);
      expect(testData.latencyMs).toBeGreaterThan(0);
      expect(testData.provider?.latencyMs).toBe(testData.latencyMs);
      expect(testData.provider?.models.find((m) => m.id === 'gpt-4.1')?.starred).toBe(true);
      expect(testData.provider?.models.find((m) => m.id === 'gpt-4.1')?.defaultEffort).toBe('xhigh');
      expect(testData.provider?.models.find((m) => m.id === 'o4-mini')?.enabled).toBe(false);
      expect(testData.provider?.models.some((m) => m.id === 'custom-vision-pro')).toBe(true);

      // 统一模型接口自动隐藏已关闭的 o4-mini
      const unifiedRes = await fetch(`${base}/api/models/unified`, { headers: hdr });
      const unifiedData = (await unifiedRes.json()) as UnifiedModelsResponse;
      expect(unifiedData.models.some((m) => m.providerId === BUILTIN_PROVIDER_IDS.openai && m.modelId === 'o4-mini')).toBe(false);
      expect(unifiedData.models.some((m) => m.providerId === BUILTIN_PROVIDER_IDS.openai && m.modelId === 'custom-vision-pro')).toBe(true);

      // 删除自定义模型
      const delRes = await fetch(`${base}/api/providers/${BUILTIN_PROVIDER_IDS.openai}/models`, {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({ action: 'remove', modelId: 'custom-vision-pro' }),
      });
      expect(delRes.status).toBe(200);
      const delData = (await delRes.json()) as { provider: PublicProviderProfile };
      expect(delData.provider.models.some((m) => m.id === 'custom-vision-pro')).toBe(false);
    } finally {
      await app.stop();
    }
  }, 15_000);

  test('validates PATCH bodies, preserves concurrent edits during discovery, and applies fallback to actual prompts', async () => {
    const probeReached = Promise.withResolvers<void>();
    const releaseProbe = Promise.withResolvers<void>();
    let holdNextProbe = false;
    const mock = startMockOpenAIServer({
      models: [{ id: 'o3-mini' }, { id: 'o4-mini' }],
      replyPrefix: 'OK',
      beforeList: async () => {
        if (!holdNextProbe) return;
        holdNextProbe = false;
        probeReached.resolve();
        await releaseProbe.promise;
      },
    });
    const app = startCoreServer({
      port: 0, workspaceDir: makeWorkspace('baijing-model-race-'),
      skipBootBuild: true, skipWarmup: true, skipScheduler: true,
    });
    const api = (path: string, method = 'GET', body?: unknown) =>
      fetch(`http://127.0.0.1:${app.port}/api/${path}`, {
        method,
        headers: { 'X-Baijing-Token': app.token, 'Content-Type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    const id = 'stage_one_models';
    const patches = `providers/${id}/models`;
    const primary = { id: 'o3-mini', label: '当前模型', familyId: 'shared', starred: true } satisfies ProviderModelEntry;
    const backup = { id: 'o4-mini', label: '备用模型', familyId: 'shared', defaultEffort: 'low', starred: true } satisfies ProviderModelEntry;
    let testing: Promise<Response> | undefined;
    try {
      expect((await api('providers', 'POST', {
        id, name: '阶段一模型测试', kind: 'openai_compat', baseUrl: mock.baseUrl,
        setAsActive: true, defaultModel: primary.id, models: [primary, backup],
      })).status).toBe(200);
      expect((await api('providers/missing/models', 'PATCH', { modelId: primary.id })).status).toBe(404);

      for (const invalid of [
        { modelId: '' }, { modelId: 1 }, { modelId: 'x'.repeat(161), action: 'remove' },
        { modelId: primary.id, action: 'rename' }, { modelId: primary.id, action: null },
        { modelId: primary.id, model: null }, { modelId: primary.id, model: { id: backup.id } },
        { modelId: primary.id, model: { defaultEffort: 'extreme' } },
        { modelId: primary.id, model: { enabled: 'false' } },
        { modelId: primary.id, model: { tags: ['good', 1] } },
      ]) {
        const res = await api(patches, 'PATCH', invalid);
        expect(res.status).toBe(400);
        expect((await res.json() as { error: string }).error.length).toBeGreaterThan(0);
      }
      expect(app.store.getProvider(id)?.models?.find((model) => model.id === primary.id)).toEqual(primary);
      const absentRemoval = await api(patches, 'PATCH', { action: 'remove', modelId: 'not-present' });
      expect(absentRemoval.status).toBe(200);
      expect(await absentRemoval.json()).not.toHaveProperty('removedId');

      holdNextProbe = true;
      testing = api(`providers/${id}/test`, 'POST');
      await probeReached.promise;
      const longPrefix = '标'.repeat(24);
      const changes = await Promise.all([
        api(patches, 'PATCH', { modelId: primary.id, model: { enabled: false } }),
        api(patches, 'PATCH', { modelId: primary.id, model: { tags: [' ', ' 快 ', '快', longPrefix + 'A', longPrefix + 'B', '1', '2', '3', '4', '5', '6', '7'] } }),
        api(patches, 'PATCH', { modelId: primary.id, model: { starred: false } }),
        api(patches, 'PATCH', { modelId: backup.id, model: { defaultEffort: 'medium' } }),
      ]);
      expect(changes.map((response) => response.status)).toEqual([200, 200, 200, 200]);
      releaseProbe.resolve();
      const tested = await testing;
      expect(tested.status).toBe(200);
      const testedProvider = (await tested.json() as ProviderTestResult).provider;
      expect(testedProvider?.models).toEqual(expect.arrayContaining([
        { ...primary, enabled: false, starred: false, baseLabel: 'o3-mini', tags: ['快', longPrefix, '1', '2', '3', '4', '5', '6'] },
        { ...backup, baseLabel: 'o4-mini', defaultEffort: 'medium' },
      ]));

      const unified = await (await api('models/unified')).json() as UnifiedModelsResponse;
      expect(unified.activeProviderId).toBe(id);
      expect(unified.activeModelId).toBe(backup.id);
      expect(unified.models.find((m) => m.providerId === id && m.modelId === primary.id)).toBeUndefined();
      expect(unified.models.find((m) => m.providerId === id && m.modelId === backup.id)?.starred).toBe(true);

      for (const input of [{ text: '使用当前模型的回退' }, { text: '已停用的会话级选择', providerId: id, model: primary.id, effort: 'high' }]) {
        const response = await api('chat', 'POST', input);
        expect(response.status).toBe(200);
        const { sessionId } = await response.json() as { sessionId: string };
        for (let i = 0; i < 120 && app.loop.isRunning(sessionId); i++) await Bun.sleep(15);
        expect(app.store.listMessages(sessionId).at(-1)?.content).toContain(backup.id);
      }
      const upstreamPrompts = () => mock.receivedCalls.filter((call) => call.path.endsWith('/chat/completions'));
      expect(upstreamPrompts().map((call) => [call.body.model, call.body.reasoning_effort])).toEqual([
        [backup.id, 'medium'], [backup.id, 'high'],
      ]);

      const removed = await api(patches, 'PATCH', { action: 'remove', modelId: backup.id });
      expect((await removed.json() as { removedId: string }).removedId).toBe(backup.id);
      const testedAgain = (await (await api(`providers/${id}/test`, 'POST')).json()) as ProviderTestResult;
      expect(testedAgain.models.some((entry) => entry.id === backup.id)).toBe(false);
      expect((await (await api('models/unified')).json() as UnifiedModelsResponse).activeModelId).toBe('');
      const noModel = await api('chat', 'POST', { text: '没有已启用模型' });
      expect(noModel.status).toBe(400);
      expect((await noModel.json() as { error: string }).error).toContain('没有可用的已启用模型');
      expect(upstreamPrompts()).toHaveLength(2);

      expect((await api(patches, 'PATCH', { action: 'upsert', model: backup })).status).toBe(200);
      expect((await (await api('models/unified')).json() as UnifiedModelsResponse).activeModelId).toBe(backup.id);
    } finally {
      releaseProbe.resolve();
      await testing?.catch(() => undefined);
      await app.stop();
    }
  }, 20_000);

  test('scopes Antigravity quotas and reports only actual connection observations for other providers', async () => {
    const workspace = makeWorkspace('baijing-usage-status-');
    writeFileSync(join(workspace, 'grow', 'brains', 'antigravity.ts'), `
      export async function queryAgyUsage(path?: string) {
        if (path === 'fixture-failed') throw new Error('mock failed');
        return {
          ok: true, fetchedAt: '2026-12-09T01:00:00Z',
          groups: [
            { name: 'Gemini', family: 'gemini', fiveHourRemainingPct: 73.5, weeklyRemainingPct: 0,
              fiveHourResetsAt: '2h 14m', weeklyResetsAt: '3天 2小时' },
            { name: 'Claude', family: 'claude', fiveHourRemainingPct: Infinity, weeklyRemainingPct: '未知%',
              fiveHourResetsAt: '未知%', weeklyResetsAt: null },
          ],
        };
      }
    `);
    let nativeOllamaOnline = true;
    const ollama = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        if (new URL(req.url).pathname !== '/api/tags') return new Response('Not Found', { status: 404 });
        return nativeOllamaOnline
          ? Response.json({ models: [{ name: 'fixture-local' }] })
          : new Response('Unavailable', { status: 503 });
      },
    });
    activeServers.push(ollama);
    const app = startCoreServer({ workspaceDir: workspace, port: 0, skipBootBuild: true, skipWarmup: true, skipScheduler: true });
    const requestUsage = async (query: string) => {
      const res = await fetch(`http://127.0.0.1:${app.port}/api/usage${query}`, { headers: { 'X-Baijing-Token': app.token } });
      expect(res.status).toBe(200);
      return await res.json() as Record<string, unknown>;
    };
    try {
      app.store.writeConfig({ model: 'gemini-fixture' });
      const agy = await requestUsage('?provider=antigravity');
      expect(agy).toMatchObject({
        providerId: BUILTIN_PROVIDER_IDS.antigravity, fiveHourPct: 73.5, weeklyPct: 0,
        fiveHourResetsAt: '2h 14m', weeklyResetsAt: '3天 2小时',
        fiveHourResetText: '2小时 14分', weeklyResetText: '3天 2小时',
      });
      expect((agy.groups as unknown[])[1]).toMatchObject({
        fiveHourRemainingPct: null, weeklyRemainingPct: null, fiveHourResetsAt: null, weeklyResetsAt: null,
      });
      expect(JSON.stringify(agy)).not.toMatch(/NaN|Infinity|未知%/);
      expect(formatResetCountdown(`${'9'.repeat(320)}h`)).toBeNull();

      app.store.upsertProvider({
        id: 'usage_cloud', name: '已配置云渠道', kind: 'openai_compat',
        baseUrl: 'https://no-request.example.invalid/v1', apiKey: 'synthetic-provider-key',
      });
      const cloud = await requestUsage('?provider=usage_cloud');
      expect(cloud).toMatchObject({ providerId: 'usage_cloud', connectionState: 'unchecked', fiveHourPct: null, weeklyPct: null, groups: [] });
      expect(cloud).not.toHaveProperty('latencyMs');

      app.store.upsertProvider({
        id: BUILTIN_PROVIDER_IDS.ollama, enabled: true, baseUrl: `http://127.0.0.1:${ollama.port}/v1`,
      });
      const local = await requestUsage(`?provider=${BUILTIN_PROVIDER_IDS.ollama}`);
      expect(local).toMatchObject({ available: true, connectionState: 'reachable', fiveHourPct: null, weeklyPct: null, groups: [] });
      expect(Number.isFinite(local.latencyMs)).toBe(true);
      nativeOllamaOnline = false;
      const unavailable = await requestUsage(`?provider=${BUILTIN_PROVIDER_IDS.ollama}&refresh=1`);
      expect(unavailable).toMatchObject({ available: false, connectionState: 'unreachable', groups: [] });
      expect(unavailable).not.toHaveProperty('latencyMs');

      app.store.upsertProvider({ id: BUILTIN_PROVIDER_IDS.antigravity, binaryPath: 'fixture-failed' });
      const failed = await requestUsage('?provider=antigravity');
      expect(failed).toMatchObject({ fiveHourPct: null, weeklyPct: null, groups: [], error: 'mock failed' });
    } finally {
      await app.stop();
    }
  }, 15_000);

  test('模型对话/图像分栏、智能路由持久化、脱敏导出导入与本机 grow/providers 驱动扫描闭环', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'baijing-providers-v2-'));
    const token = 'providers-v2-token';
    const secretKey = 'sk-providers-v2-synthetic-secret';
    const driversDir = join(ws, 'grow', 'providers');
    mkdirSync(driversDir, { recursive: true });
    writeFileSync(
      join(driversDir, 'custom-relay.json'),
      JSON.stringify({
        id: 'relay_driver_1',
        name: '中转驱动示例',
        kind: 'openai_compat',
        baseUrl: 'https://relay.example.invalid/v1',
        models: [
          { id: 'gpt-4.1', label: 'GPT-4.1', modality: 'chat' },
          { id: 'flux-pro-image', label: 'Flux Pro', modality: 'image' },
        ],
      }),
    );

    const app = startCoreServer({
      port: 0,
      token,
      workspaceDir: ws,
      skipBootBuild: true,
      skipWarmup: true,
      skipScheduler: true,
    });
    const call = (path: string, method = 'GET', body?: unknown) =>
      fetch(`http://127.0.0.1:${app.port}${path}`, {
        method,
        headers: { 'x-baijing-token': token, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    try {
      await app.bootReady;

      // 1) 给内置 openai 写入带 API Key 的配置及图像模型，校验统一对话目录过滤掉 image 模型
      app.store.upsertProvider({ id: BUILTIN_PROVIDER_IDS.openai, apiKey: secretKey, enabled: true });
      const patchRes = await call(`/api/providers/${BUILTIN_PROVIDER_IDS.openai}/models`, 'PATCH', {
        action: 'upsert',
        modelId: 'gpt-image-1',
        model: { id: 'gpt-image-1', label: 'GPT Image 1', modality: 'image', enabled: true },
      });
      expect(patchRes.status).toBe(200);
      const patchedBody = (await patchRes.json()) as { provider: { models: Array<{ id: string; modality?: string }> } };
      expect(patchedBody.provider.models.find((m) => m.id === 'gpt-image-1')?.modality).toBe('image');

      const unifiedRes = await call('/api/models/unified');
      const unified = (await unifiedRes.json()) as { models: Array<{ modelId: string }> };
      expect(unified.models.some((m) => m.modelId === 'gpt-image-1')).toBe(false);

      // 2) 智能路由配置持久化
      const cfgPatchRes = await call('/api/config', 'PATCH', {
        smartRouting: {
          chatFallbackProviderId: BUILTIN_PROVIDER_IDS.codex,
          imageProviderId: BUILTIN_PROVIDER_IDS.openai,
          imageModel: 'gpt-image-1',
          agyImageEnabled: false,
          codeProviderId: BUILTIN_PROVIDER_IDS.codex,
        },
      });
      expect(cfgPatchRes.status).toBe(200);
      const cfgAfter = (await cfgPatchRes.json()) as { config: { smartRouting: Record<string, unknown> } };
      expect(cfgAfter.config.smartRouting).toMatchObject({
        chatFallbackProviderId: BUILTIN_PROVIDER_IDS.codex,
        imageProviderId: BUILTIN_PROVIDER_IDS.openai,
        imageModel: 'gpt-image-1',
        agyImageEnabled: false,
        codeProviderId: BUILTIN_PROVIDER_IDS.codex,
      });

      // 3) 导出供应商 JSON 严格脱敏（绝不含明文 apiKey），导入文件时保留本机已有密钥
      const exportRes = await call('/api/providers/export');
      expect(exportRes.status).toBe(200);
      const exportText = await exportRes.text();
      expect(exportText).not.toContain(secretKey);
      const bundle = JSON.parse(exportText) as { schema: string; providers: unknown[]; smartRouting: Record<string, unknown> };
      expect(bundle.schema).toBe('nion-providers-v2');
      expect(bundle.smartRouting.imageModel).toBe('gpt-image-1');

      const importRes = await call('/api/providers/import-file', 'POST', {
        ...bundle,
        smartRouting: { ...bundle.smartRouting, agyImageEnabled: true },
      });
      expect(importRes.status).toBe(200);
      expect(app.store.getProvider(BUILTIN_PROVIDER_IDS.openai)?.apiKey).toBe(secretKey);
      expect(app.store.readConfig().smartRouting?.agyImageEnabled).toBe(true);

      // 4) 本机扫描自动发现 grow/providers/custom-relay.json 并支持一键导入
      const scanRes = await call('/api/providers/scan-local');
      expect(scanRes.status).toBe(200);
      const scanData = (await scanRes.json()) as { items: Array<{ id: string; detected: boolean }> };
      const driverItem = scanData.items.find((i) => i.id === 'driver:custom-relay.json');
      expect(driverItem?.detected).toBe(true);

      const localImpRes = await call('/api/providers/import-local', 'POST', {
        itemIds: ['driver:custom-relay.json'],
      });
      expect(localImpRes.status).toBe(200);
      const importedProv = app.store.getProvider('relay_driver_1');
      expect(importedProv?.name).toBe('中转驱动示例');
      expect(importedProv?.models?.find((m) => m.id === 'flux-pro-image')?.modality).toBe('image');
    } finally {
      await app.stop();
      rmSync(ws, { recursive: true, force: true });
    }
  }, 30_000);
});
