import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_SPACE_ID,
  MAX_BLUEPRINT_BYTES,
  MAX_BLUEPRINT_RECORD_BYTES,
  buildSanitizedBlueprint,
  createDefaultSpace,
  createSpaceRecord,
  getSpaceStorageKeys,
  normalizeSpacesList,
  parseBlueprintJson,
  triggerBlueprintDownload,
} from '../grow/ui/src/lib/spaces';
import type { CanvasNode, CanvasWire } from '../grow/ui/src/canvas/types';

const cardLayout = {
  x: -120, y: 0, w: 320, h: 180, zIndex: 12,
  createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z',
};

function largeNote(id: string, content: string): CanvasNode {
  return { ...cardLayout, id, kind: 'sticky', title: '大便签', content };
}

describe('Stage 1 Multi-Space & Sanitized Blueprint', () => {
  test('maintains main space backwards-compatible keys and isolates new spaces', () => {
    const mainKeys = getSpaceStorageKeys(DEFAULT_SPACE_ID);
    expect(mainKeys.nodesCollection).toBe('baijing_canvas_nodes_v1');
    expect(mainKeys.wiresCollection).toBe('baijing_canvas_wires_v1');
    expect(mainKeys.viewportKvKey).toBe('baijing:canvas:viewport_v1');

    const sp = createSpaceRecord('产品研发');
    expect(sp.scopeKey).toBe(`space:${sp.id}`);
    const spKeys = getSpaceStorageKeys(sp.id);
    expect(spKeys.nodesCollection).not.toBe(mainKeys.nodesCollection);
    expect(spKeys.wiresCollection).not.toBe(mainKeys.wiresCollection);
    expect(spKeys.viewportKvKey).not.toBe(mainKeys.viewportKvKey);

    const normalized = normalizeSpacesList([sp]);
    expect(normalized[0]?.id).toBe(DEFAULT_SPACE_ID);
    expect(normalized.some((item) => item.id === sp.id)).toBe(true);
    expect(createDefaultSpace().scopeKey).toBe('space:main');
  });

  test('keeps legacy space IDs and refuses ambiguous storage keys or supplied memory scopes', () => {
    const spaces = normalizeSpacesList([
      { id: 'main', name: '主空间', scopeKey: 'space:other' },
      { id: 'sp_legacy_1234', name: '产品  /  研发', scopeKey: 'space:main' },
      { id: 'sp_legacy_1234', name: '重复记录' },
      { id: 'sp/legacy_1234', name: '非法路径' },
      { id: '../main' },
      { id: 'main\n' },
      { id: '项目' },
      { id: 'x'.repeat(45) },
      { id: 'sp_legacy_1235', scopeKey: 'project:C:/demo' },
    ]);
    expect(spaces.map(({ id, scopeKey }) => [id, scopeKey])).toEqual([
      ['main', 'space:main'],
      ['sp_legacy_1234', 'space:sp_legacy_1234'],
      ['sp_legacy_1235', 'space:sp_legacy_1235'],
    ]);
    expect(spaces[1]?.name).toBe('产品  /  研发');
    const keys = spaces.map((space) => getSpaceStorageKeys(space.id));
    for (const name of ['nodesCollection', 'wiresCollection', 'viewportKvKey'] as const) {
      expect(new Set(keys.map((key) => key[name])).size).toBe(keys.length);
    }
    expect(getSpaceStorageKeys('x'.repeat(44)).nodesCollection.length).toBe(64);
    for (const invalid of ['', '主空间', 'ma/in', 'main\n', ' main ', 'x'.repeat(45)]) {
      expect(() => getSpaceStorageKeys(invalid)).toThrow('无效的画布空间 ID');
    }
    const rapidIds = Array.from({ length: 256 }, () => createSpaceRecord('同名空间').id);
    expect(new Set(rapidIds).size).toBe(rapidIds.length);
  });

  test('buildSanitizedBlueprint strips memory cards, session IDs and API keys', () => {
    const now = new Date().toISOString();
    const nodes: CanvasNode[] = [
      {
        id: 'bot_1',
        kind: 'bot_card',
        agentId: 'coder',
        title: '造物 Bot',
        subtitle: '使用 Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload 测试',
        avatarVariant: 'sketch',
        providerLabel: 'Gemini',
        botStatus: 'running',
        sessionId: 'sess_private_123',
        chatOpen: true,
        x: 100,
        y: 120,
        w: 300,
        h: 160,
        zIndex: 10,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_1',
        kind: 'sticky',
        title: '灵感记录',
        content: '切勿泄露 sk-ant-api03-secretvalue1234567890 与 AIzaSyAbCdEfGhIjKlMnOpQrStUvWx',
        tone: 'porcelain',
        x: 420,
        y: 140,
        w: 240,
        h: 180,
        zIndex: 11,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'mem_1',
        kind: 'memory_card',
        title: '个人隐私记忆',
        content: '住在杭州西湖区',
        capsuleId: 'cap_secret_9',
        scopeType: 'space',
        scopeKey: 'space:main',
        x: 700,
        y: 140,
        w: 240,
        h: 160,
        zIndex: 12,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const wires: CanvasWire[] = [
      { id: 'w1', fromNodeId: 'bot_1', toNodeId: 'sticky_1', kind: 'context' },
      { id: 'w2', fromNodeId: 'mem_1', toNodeId: 'bot_1', kind: 'context' },
    ];

    const bp = buildSanitizedBlueprint({
      spaceName: '主空间',
      nodes,
      wires,
      viewport: { x: 10, y: 20, zoom: 1 },
    });

    expect(bp.format).toBe('baijing.blueprint.v1');
    expect(bp.strippedSummary.removedMemoryCards).toBe(1);
    expect(bp.strippedSummary.sanitizedFields).toBeGreaterThan(0);
    expect(bp.nodes.some((n) => n.kind === 'memory_card')).toBe(false);
    expect(bp.wires.map((w) => w.id)).toEqual(['w1']);

    const serialized = JSON.stringify(bp);
    expect(serialized).not.toContain('sk-ant-api03');
    expect(serialized).not.toContain('AIzaSy');
    expect(serialized).not.toContain('secretpayload');
    expect(serialized).not.toContain('sess_private_123');
    expect(serialized).not.toContain('cap_secret_9');
    expect(serialized).not.toContain('杭州西湖区');

    const bot = bp.nodes.find((n) => n.id === 'bot_1');
    expect(bot?.kind === 'bot_card' && bot.sessionId).toBe('');
    expect(bot?.kind === 'bot_card' && bot.chatOpen).toBe(false);

    const parsed = parseBlueprintJson(serialized);
    expect(parsed.spaceName).toBe('主空间');
    expect(parsed.nodes.length).toBe(2);
    expect(parsed.wires.length).toBe(1);
  });

  test('redacts credential formats across exported text and removes local bindings from both directions', () => {
    const credentials = [
      'sk-exampleabcdefghijklmnop',
      'sk-proj-exampleabcdefghijklmnop',
      'sk-ant-exampleabcdefghijklmnop',
      'AIzaabcdefghijklmnopqrstuvwxyz0123456789',
      'ghp_fixture1234567890',
      'github_pat_fixture1234567890',
      'Bearer mock-bearer.value',
      'Basic Zml4dHVyZTpwYXNz',
      'codeg-token.fixture_token_value',
      'https://fixture-email:fixture-pass@example.invalid/endpoint?key=query-key-value&%74oken=query-token-value&search=ok',
    ];
    const session = {
      ...cardLayout, id: 'session-1', kind: 'session', title: credentials[4], displayMode: 'card',
      sessionId: 'session-local-id', projectPath: 'C:\\LocalOnly\\Project', writeConsent: true,
      lastPreview: 'local chat history', messageCount: 54, isRunning: true,
    } satisfies CanvasNode;
    const note = {
      ...cardLayout, id: 'note-1', kind: 'sticky', title: '保留这段内容',
      content: credentials.join('\n'),
      nested: { 'AUTHORIZATION': 'fixture-auth', 'provider api-key': 'fixture-config-key' },
    } as const;
    const acp = {
      ...cardLayout, id: 'acp-1', kind: 'codeg_acp', title: '工程节点', workingDir: 'C:\\LocalOnly\\Project',
      connectionId: 'local-agent-connection', sessionId: 'local-codeg-session', wiredPrompt: 'local-agent-prompt',
    } satisfies CanvasNode;
    const wires: CanvasWire[] = [
      { id: 'w-1', kind: 'bus', fromNodeId: note.id, toNodeId: acp.id, label: credentials[5] },
      { id: 'w-orphan', kind: 'context', fromNodeId: note.id, toNodeId: 'missing' },
    ];
    const report = buildSanitizedBlueprint({ spaceName: credentials[5]!, nodes: [session, acp, note], wires });
    const serialized = JSON.stringify(report);
    for (const secret of [
      ...credentials.slice(0, 9).map((value) => value.split(' ').at(-1)!),
      'fixture-email', 'fixture-pass', 'query-key-value', 'query-token-value',
      'LocalOnly', 'session-local-id', 'local chat history', 'local-agent-connection',
      'local-codeg-session', 'local-agent-prompt', 'fixture-auth', 'fixture-config-key',
    ]) expect(serialized).not.toContain(secret);
    expect(serialized).toContain('search=ok');
    expect(report.wires.map((wire) => wire.id)).toEqual(['w-1']);
    expect(report.nodes[0]).toMatchObject({ kind: 'session', sessionId: '', isRunning: false, messageCount: 0 });
    expect(report.nodes[1]).toMatchObject({ kind: 'codeg_acp', workingDir: '' });
    expect(parseBlueprintJson(serialized).nodes).toEqual(report.nodes);
  });

  test('imports only valid canvas geometry and supported fields, pruning invalid references', () => {
    const localBlob = `/api/blobs/${'a'.repeat(64)}`;
    const blueprint = {
      format: 'baijing.blueprint.v1',
      nodes: [
        { ...cardLayout, id: 'sticky', kind: 'sticky', title: '合法便签', islandId: 'mem', content: '保留内容', malicious: true },
        { ...cardLayout, id: 'sticky', kind: 'sticky', title: '重复 ID' },
        { ...cardLayout, id: 'mem', kind: 'memory_card', content: '不导入记忆' },
        { ...cardLayout, id: 'unknown', kind: 'unknown_kind' },
        { ...cardLayout, id: 'bad-x', kind: 'sticky', x: '0' },
        { ...cardLayout, id: 'bad-y', kind: 'sticky', y: 'too-large-number' },
        { ...cardLayout, id: 'bad-w', kind: 'sticky', w: 0 },
        { ...cardLayout, id: 'bad-h', kind: 'sticky', h: -1 },
        { ...cardLayout, id: 'bad-z', kind: 'sticky', zIndex: null },
        { ...cardLayout, id: 'bad\0id', kind: 'sticky' },
        { ...cardLayout, id: '__proto__', kind: 'sticky' },
        { ...cardLayout, id: 'grp', kind: 'island', childIds: ['sticky', 'mem', 'sticky', 'grp', { toString: false }] },
        { ...cardLayout, id: 'remote', kind: 'image', url: 'https://example.invalid/beacon.png' },
        { ...cardLayout, id: 'img', kind: 'image', url: localBlob, naturalWidth: 'too-large-number' },
        { ...cardLayout, id: 'sketch', kind: 'sketch', strokes: [{
          id: 'stroke1',
          color: 'url(https://example.invalid/paint)',
          points: [[0, 5], ['too-large-number', 1], [{ toString: false }, 3]],
        }] },
        { ...cardLayout, id: 'bot', kind: 'bot_card', sessionId: 'private', botStatus: 'running', chatOpen: true },
      ],
      wires: [
        { id: 'attached', fromNodeId: 'sticky', toNodeId: 'grp', kind: 'context', hidden: true },
        { id: 'attached', fromNodeId: 'sticky', toNodeId: 'img', kind: 'context' },
        { id: 'dangling', fromNodeId: 'mem', toNodeId: 'img', kind: 'context' },
        { id: 'self', fromNodeId: 'sticky', toNodeId: 'sticky', kind: 'context' },
        { id: 'unknown-kind', fromNodeId: 'sticky', toNodeId: 'img', kind: 'write' },
      ],
      viewport: { x: -10, y: 0, zoom: 12, apiKey: 'private-viewport' },
    };
    const raw = JSON.stringify(blueprint).replaceAll('"too-large-number"', '1e400')
      .replace('"malicious":true', '"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true}');
    const result = parseBlueprintJson(raw);
    expect(result.nodes.map((node) => node.id)).toEqual(['sticky', 'grp', 'img', 'sketch', 'bot']);
    expect(result.wires).toEqual([{ id: 'attached', fromNodeId: 'sticky', toNodeId: 'grp', kind: 'context' }]);
    expect(result.nodes[0]).not.toHaveProperty('islandId');
    expect(result.nodes[1]).toMatchObject({ childIds: ['sticky'] });
    expect(result.nodes[2]).not.toHaveProperty('naturalWidth');
    expect(result.nodes[3]).toMatchObject({ strokes: [{ id: 'stroke1', color: '#1c1c1a', width: 2.2, points: [[0, 5]] }] });
    expect(result.nodes[4]).toMatchObject({ sessionId: '', botStatus: 'idle', chatOpen: false });
    expect(result.viewport).toEqual({ x: -10, y: 0, zoom: 2.5 });
    expect(JSON.stringify(result)).not.toMatch(/polluted|constructor|prototype|remote|hidden|private/);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  test('rejects invalid or oversized blueprints before persistence', () => {
    expect(() => parseBlueprintJson('{')).toThrow('合法的 JSON');
    expect(() => parseBlueprintJson('{"format":false,"nodes":[]}')).toThrow('蓝图格式');
    expect(() => parseBlueprintJson('{"nodes":[],"wires":{}}')).toThrow('连线格式');
    expect(() => parseBlueprintJson('{"nodes":[{"id":"bad","kind":"sticky"}]}')).toThrow('没有可导入的有效节点');
    expect(() => parseBlueprintJson(JSON.stringify({ nodes: Array(2_001).fill(null) }))).toThrow('2,000');
    expect(() => parseBlueprintJson(JSON.stringify({ nodes: [], wires: Array(4_001).fill(null) }))).toThrow('4,000');
    const oversizedByUtf8 = '汉'.repeat(Math.ceil(MAX_BLUEPRINT_BYTES / 3));
    expect(() => parseBlueprintJson(JSON.stringify({ nodes: [], spaceName: oversizedByUtf8 }))).toThrow('8 MB');
    const oversizedNode = { ...cardLayout, id: 'large', kind: 'sticky', content: 'a'.repeat(1024 * 1024) };
    expect(() => parseBlueprintJson(JSON.stringify({ nodes: [oversizedNode] }))).toThrow('1 MB');
    expect(parseBlueprintJson('\uFEFF{"nodes":[],"viewport":{"x":0,"y":0,"zoom":0}}')).toEqual({
      spaceName: '导入的空间', nodes: [], wires: [],
    });
  });

  describe('blueprint export and import byte limits', () => {
    const twoNotes = [largeNote('start', ''), largeNote('end', '')];
    const blueprint = buildSanitizedBlueprint({ spaceName: '往返测试', nodes: twoNotes, wires: [] });
    const utf8 = new TextEncoder();

    test('identifies the oversized ASCII card before downloading or importing', () => {
      const node = largeNote('oversize-ascii', 'a'.repeat(1_050_000));
      const file = { ...blueprint, nodes: [node] };
      const failingLabel = /卡片「大便签」（ID：oversize-ascii）体积超过 1 MB/;
      expect(() => buildSanitizedBlueprint(file)).toThrow(failingLabel);
      expect(() => triggerBlueprintDownload(file)).toThrow(failingLabel);
      expect(() => parseBlueprintJson(JSON.stringify(file, null, 2))).toThrow(failingLabel);
    });

    test('measures multibyte cards and wires in UTF-8 and identifies the failing record', () => {
      const content = '汉'.repeat(Math.ceil(MAX_BLUEPRINT_RECORD_BYTES / 3));
      const node = largeNote('oversize-cjk', content);
      expect(JSON.stringify(node).length).toBeLessThan(MAX_BLUEPRINT_RECORD_BYTES);
      expect(utf8.encode(JSON.stringify(node)).byteLength).toBeGreaterThan(MAX_BLUEPRINT_RECORD_BYTES);
      const file = { ...blueprint, nodes: [node] };
      const cardError = /卡片「大便签」（ID：oversize-cjk）体积超过 1 MB/;
      expect(() => buildSanitizedBlueprint(file)).toThrow(cardError);
      expect(() => triggerBlueprintDownload(file)).toThrow(cardError);
      expect(() => parseBlueprintJson(JSON.stringify(file, null, 2))).toThrow(cardError);

      const wire: CanvasWire = { id: 'oversize-wire', fromNodeId: 'start', toNodeId: 'end', kind: 'context', label: '超长连线' + content };
      const wiredFile = { ...blueprint, wires: [wire] };
      const wireError = /连线「超长连线.*」（ID：oversize-wire）体积超过 1 MB/;
      expect(() => buildSanitizedBlueprint(wiredFile)).toThrow(wireError);
      expect(() => triggerBlueprintDownload(wiredFile)).toThrow(wireError);
      expect(() => parseBlueprintJson(JSON.stringify(wiredFile, null, 2))).toThrow(wireError);
    });

    test('round-trips a valid large card in the downloaded pretty JSON format', () => {
      const node = largeNote('large-valid', '白境'.repeat(153_600));
      const built = buildSanitizedBlueprint({ ...blueprint, nodes: [node] });
      const roundTrip = parseBlueprintJson(JSON.stringify(built, null, 2));
      expect(roundTrip.spaceName).toBe(built.spaceName);
      expect(roundTrip.nodes).toEqual(built.nodes);
      expect(roundTrip.wires).toEqual(built.wires);
    });

    test('checks the pretty JSON byte total even when compact JSON would fit', () => {
      const initialNodes = Array.from({ length: 10 }, (_, index) => largeNote(`large-${index}`, ''));
      const compactOverhead = utf8.encode(JSON.stringify({ ...blueprint, nodes: initialNodes })).byteLength;
      const content = 'x'.repeat(Math.floor((MAX_BLUEPRINT_BYTES - compactOverhead) / initialNodes.length));
      const nodes = initialNodes.map((node) => largeNote(node.id, content));
      const file = { ...blueprint, nodes };
      expect(nodes.every((node) => utf8.encode(JSON.stringify(node)).byteLength < MAX_BLUEPRINT_RECORD_BYTES)).toBe(true);
      const compact = JSON.stringify(file);
      const pretty = JSON.stringify(file, null, 2);
      expect(utf8.encode(compact).byteLength).toBeLessThanOrEqual(MAX_BLUEPRINT_BYTES);
      expect(utf8.encode(pretty).byteLength).toBeGreaterThan(MAX_BLUEPRINT_BYTES);
      expect(() => buildSanitizedBlueprint(file)).toThrow('8 MB');
      expect(() => triggerBlueprintDownload(file)).toThrow('8 MB');
      expect(() => parseBlueprintJson(pretty)).toThrow('8 MB');
      expect(() => parseBlueprintJson(compact)).toThrow('8 MB');
    });

    test('rejects node and wire count overflow in both directions', () => {
      const nodeFile = {
        ...blueprint,
        nodes: Array.from({ length: 2_001 }, (_, index) => largeNote(`node-${index}`, '')),
      };
      const wireFile = {
        ...blueprint,
        wires: Array.from({ length: 4_001 }, (_, index): CanvasWire =>
          ({ id: `wire-${index}`, fromNodeId: 'start', toNodeId: 'end', kind: 'context' })),
      };
      for (const [file, limit] of [[nodeFile, '2,000'], [wireFile, '4,000']] as const) {
        expect(() => buildSanitizedBlueprint(file)).toThrow(limit);
        expect(() => triggerBlueprintDownload(file)).toThrow(limit);
        expect(() => parseBlueprintJson(JSON.stringify(file, null, 2))).toThrow(limit);
      }
    });
  });
});
