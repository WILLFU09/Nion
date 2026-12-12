import { describe, expect, test } from 'bun:test';
import {
  applyPointTweakToWidget,
  computeWidgetChartBars,
  extractBulletItemsFromText,
  inferWidgetDraftFromContext,
  normalizeCanvasNode,
  shouldGrowWidgetFromPrompt,
  shouldShowInspirationPills,
  snapshotFromLiveWidget,
  type BotCardNode,
  type CanvasWire,
  type LiveWidgetNode,
  type MemoryCardNode,
  type StickyNode,
} from '../grow/ui/src/canvas';
import { buildSanitizedBlueprint, parseBlueprintJson } from '../grow/ui/src/lib/spaces';

describe('阶段 3 · 图 3 白纸起点、实时生长编织、@点我微调与脱敏蓝图闭环', () => {
  test('白纸起点 3 颗灵感胶囊仅在空白新空间/初启生长态浮现，工作态或输入/锁定微调后自动隐退', () => {
    // 1. 新建空白画布空间：必然展示
    expect(
      shouldShowInspirationPills({
        nodeCount: 0,
        isDefaultSpace: false,
        hasUserDraft: false,
        hasPointTarget: false,
        hasAttachments: false,
        hasGrowingWidget: false,
        dismissed: false,
      })
    ).toBe(true);

    // 2. 用户开始键入后自动隐退，不挡路
    expect(
      shouldShowInspirationPills({
        nodeCount: 0,
        isDefaultSpace: false,
        hasUserDraft: true,
        hasPointTarget: false,
        hasAttachments: false,
        hasGrowingWidget: false,
        dismissed: false,
      })
    ).toBe(false);

    // 3. 图 3 实时生长瞬间（新空间：1 便签 + 1 生长中活组件）：保留优雅轻浮构图
    expect(
      shouldShowInspirationPills({
        nodeCount: 2,
        isDefaultSpace: false,
        hasUserDraft: false,
        hasPointTarget: false,
        hasAttachments: false,
        hasGrowingWidget: true,
        dismissed: false,
      })
    ).toBe(true);

    // 4. 锁定 @点我微调 或画布进入多卡片工作态：立刻优雅退场
    expect(
      shouldShowInspirationPills({
        nodeCount: 2,
        isDefaultSpace: false,
        hasUserDraft: false,
        hasPointTarget: true,
        hasAttachments: false,
        hasGrowingWidget: true,
        dismissed: false,
      })
    ).toBe(false);

    expect(
      shouldShowInspirationPills({
        nodeCount: 4,
        isDefaultSpace: false,
        hasUserDraft: false,
        hasPointTarget: false,
        hasAttachments: false,
        hasGrowingWidget: false,
        dismissed: false,
      })
    ).toBe(false);
  });

  test('灵感便签要点提取与活组件编织（复盘 / 习惯追踪 / 轻量看板）', () => {
    expect(shouldGrowWidgetFromPrompt('把左边这张便签长成一个本地可交互的每日复盘小工具', true)).toBe(true);
    expect(shouldGrowWidgetFromPrompt('搭个习惯追踪', false)).toBe(true);
    expect(shouldGrowWidgetFromPrompt('建个轻量看板', false)).toBe(true);
    expect(shouldGrowWidgetFromPrompt('帮我总结今天会议纪要', false)).toBe(false);

    const bullets = extractBulletItemsFromText('• 每天记录 3 件核心推进\n- 一键复盘完成率\n3. 纯本地保存，随时可改');
    expect(bullets).toEqual(['每天记录 3 件核心推进', '一键复盘完成率', '纯本地保存，随时可改']);

    const specSticky: StickyNode = {
      id: 'sticky_spec',
      kind: 'sticky',
      title: '灵感便签',
      tone: 'ivory',
      content: '• 每天记录 3 件核心推进\n• 一键复盘完成率\n• 纯本地保存，随时可改',
      x: 160,
      y: 220,
      w: 312,
      h: 178,
      zIndex: 10,
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };

    const reviewDraft = inferWidgetDraftFromContext({
      prompt: '把左边这张便签长成一个本地可交互的每日复盘小工具',
      sourceSticky: specSticky,
    });
    expect(reviewDraft.title).toBe('每日推进复盘');
    expect(reviewDraft.widgetKind).toBe('rhythm');
    expect(reviewDraft.chartStyle).toBe('bars');
    expect(reviewDraft.items.length).toBe(3);
    expect(reviewDraft.bars?.length).toBe(7);

    // 具体待办便签直接编织为对应条目
    const concreteSticky: StickyNode = {
      ...specSticky,
      id: 'sticky_todo',
      title: '周五冲刺',
      content: '• 补齐快照压测\n• 验证桌面无黑窗启动\n• 输出高清真机截图',
    };
    const concreteDraft = inferWidgetDraftFromContext({
      prompt: '长成可勾选清单',
      sourceSticky: concreteSticky,
    });
    expect(concreteDraft.title).toBe('周五冲刺');
    expect(concreteDraft.items.map((i) => i.text)).toEqual([
      '补齐快照压测',
      '验证桌面无黑窗启动',
      '输出高清真机截图',
    ]);

    const habitDraft = inferWidgetDraftFromContext({ prompt: '搭个习惯追踪', preset: 'habit' });
    expect(habitDraft.widgetKind).toBe('habit');
    expect(habitDraft.items.every((it) => typeof it.streak === 'number')).toBe(true);

    const kanbanDraft = inferWidgetDraftFromContext({ prompt: '建个轻量看板', preset: 'kanban' });
    expect(kanbanDraft.widgetKind).toBe('kanban');
    expect(kanbanDraft.items.some((it) => it.stage === 'doing')).toBe(true);
  });

  test('@点我微调 支持改名、加项、切图与单组件独立隔离自愈回退', () => {
    const baseWidget: LiveWidgetNode = {
      id: 'widget_1',
      kind: 'live_widget',
      widgetKind: 'rhythm',
      title: '每日推进复盘',
      badgeLabel: '活组件',
      chartStyle: 'bars',
      items: [
        { id: 'i1', text: '核心设计方案确认', done: true },
        { id: 'i2', text: '核心功能交互打磨', done: true },
        { id: 'i3', text: '生成测试与发布', done: false },
      ],
      bars: [24, 54, 72, 46, 36, 62, 72],
      growState: 'ready',
      x: 560,
      y: 260,
      w: 316,
      h: 262,
      zIndex: 12,
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };

    const tweaked = applyPointTweakToWidget(
      baseWidget,
      '改名为「本周冲刺复盘」并新增一项：完成无黑窗打包验收'
    );
    expect(tweaked.quarantined).toBeUndefined();
    expect(tweaked.patch.title).toBe('本周冲刺复盘');
    expect(tweaked.patch.items?.length).toBe(4);
    expect(tweaked.patch.items?.[3]?.text).toBe('完成无黑窗打包验收');
    expect(tweaked.patch.previousSnapshot?.title).toBe('每日推进复盘');

    const updatedWidget: LiveWidgetNode = { ...baseWidget, ...tweaked.patch };
    const barsBefore = computeWidgetChartBars(updatedWidget.items);
    const allDoneItems = updatedWidget.items.map((it) => ({ ...it, done: true }));
    const barsAfter = computeWidgetChartBars(allDoneItems);
    expect(barsAfter[6]).toBeGreaterThan(barsBefore[6]);

    // 触发单组件故障隔离：仅该卡片带 quarantineError 与完整上一版 previousSnapshot
    const crashed = applyPointTweakToWidget(updatedWidget, '触发隔离测试');
    expect(crashed.quarantined).toBe(true);
    expect(crashed.patch.growState).toBe('quarantined');
    expect(crashed.patch.quarantineError).toContain('本周冲刺复盘');
    expect(crashed.patch.previousSnapshot).toEqual(snapshotFromLiveWidget(updatedWidget));
  });

  test('蓝图导出导入完整保留自定义 Bot、象牙白灵感便签、连线与活组件，并严格剥离密钥、个人记忆与瞬态隔离字段', () => {
    const now = '2026-12-09T00:00:00.000Z';
    const sticky: StickyNode = {
      id: 'sticky_1',
      kind: 'sticky',
      title: '灵感便签',
      tone: 'ivory',
      content: '• 每天记录 3 件核心推进\n• 临时草稿不要泄密 sk-proj-secret1234567890',
      x: 120,
      y: 200,
      w: 312,
      h: 178,
      zIndex: 10,
      createdAt: now,
      updatedAt: now,
    };
    const widget: LiveWidgetNode = {
      id: 'widget_1',
      kind: 'live_widget',
      widgetKind: 'habit',
      title: '每日习惯追踪',
      badgeLabel: '活组件',
      chartStyle: 'bars',
      items: [{ id: 'h1', text: '深度专注 45 分钟', done: true, streak: 7 }],
      bars: [24, 54, 72, 46, 36, 62, 96],
      growState: 'quarantined',
      growSnapshotId: 'snap_local_only',
      quarantineError: '本地异常详情不应带入共享蓝图',
      sourceFilePath: 'grow/ui/src/modules/Demo.tsx',
      x: 560,
      y: 240,
      w: 316,
      h: 262,
      zIndex: 11,
      createdAt: now,
      updatedAt: now,
    };
    const customBot: BotCardNode = {
      id: 'bot_custom',
      kind: 'bot_card',
      agentId: 'bot_my_designer',
      title: '像素设计 Bot',
      subtitle: '专注瓷白界面打磨',
      avatarVariant: 'sketch',
      avatarKind: 'dynamic_spirit',
      avatarPreset: 'spirit_cobalt',
      accentTint: 'mist_blue',
      breathingMotion: true,
      providerLabel: 'Gemini 3 Pro',
      botStatus: 'running',
      sessionId: 'sess_private_123',
      chatOpen: true,
      x: 120,
      y: 440,
      w: 318,
      h: 156,
      zIndex: 12,
      createdAt: now,
      updatedAt: now,
    };
    const secretMem: MemoryCardNode = {
      id: 'mem_private',
      kind: 'memory_card',
      title: '个人私密记忆',
      scopeKey: 'space:main',
      content: '仅本机可见的个人习惯与密钥',
      x: 900,
      y: 100,
      w: 280,
      h: 180,
      zIndex: 13,
      createdAt: now,
      updatedAt: now,
    };
    const wires: CanvasWire[] = [
      { id: 'w1', fromNodeId: 'sticky_1', toNodeId: 'widget_1', kind: 'context', label: '实时生长', createdAt: now },
      { id: 'w2', fromNodeId: 'mem_private', toNodeId: 'bot_custom', kind: 'context', createdAt: now },
    ];

    const bp = buildSanitizedBlueprint({
      spaceName: '白纸造物测试空间',
      nodes: [sticky, widget, customBot, secretMem],
      wires,
      viewport: { x: 0, y: 0, zoom: 1 },
    });

    expect(bp.strippedSummary.removedMemoryCards).toBe(1);
    expect(bp.strippedSummary.sanitizedFields).toBeGreaterThan(0);

    const parsed = parseBlueprintJson(JSON.stringify(bp));
    expect(parsed.nodes.length).toBe(3);
    expect(parsed.wires.length).toBe(1);
    expect(parsed.wires[0]?.fromNodeId).toBe('sticky_1');
    expect(parsed.wires[0]?.toNodeId).toBe('widget_1');

    const importedSticky = parsed.nodes.find((n) => n.id === 'sticky_1') as StickyNode;
    expect(importedSticky.tone).toBe('ivory');
    expect(importedSticky.content).not.toContain('sk-proj-secret');
    expect(importedSticky.content).toContain('[已剥离密钥]');

    const importedWidget = parsed.nodes.find((n) => n.id === 'widget_1') as LiveWidgetNode;
    expect(importedWidget.widgetKind).toBe('habit');
    expect(importedWidget.chartStyle).toBe('bars');
    expect(importedWidget.items[0]?.streak).toBe(7);
    expect(importedWidget.growState).toBe('ready');
    expect(importedWidget.quarantineError).toBeUndefined();
    expect(importedWidget.growSnapshotId).toBeUndefined();
    expect(importedWidget.sourceFilePath).toBeUndefined();

    const importedBot = parsed.nodes.find((n) => n.id === 'bot_custom') as BotCardNode;
    expect(importedBot.avatarKind).toBe('dynamic_spirit');
    expect(importedBot.botStatus).toBe('idle');
    expect(importedBot.chatOpen).toBe(false);
    expect(importedBot.sessionId).toBe('');

    // normalizeCanvasNode 直接校验 ivory 与 habit 字段
    const normSticky = normalizeCanvasNode({ ...sticky });
    expect(normSticky?.kind === 'sticky' && normSticky.tone).toBe('ivory');
  });

  test('蓝图导出导入往返剥离便签正文中显式命名凭据赋值与请求头（含 api_key / Authorization / X-Api-Key / Cookie）', () => {
    const now = new Date().toISOString();
    const leakySticky: StickyNode = {
      id: 'sticky_creds',
      kind: 'sticky',
      title: '调试笔记',
      tone: 'ivory',
      content: [
        'api_key=DEMO_ONLY_123456',
        'password="it\'s-a-demo"',
        "token='say \"hi\" demo'",
        'client_secret: "DEMO_CLIENT_\\"ESC\\"_789"',
        'Authorization: Bearer DEMO_BEARER_TOKEN_XYZ',
        'X-Api-Key: DEMO_HEADER_KEY_001',
        'X-Dabaike-Token: DEMO_LOCAL_TOK_999',
        'Cookie: sid=DEMO_COOKIE_SID; csrf=DEMO_CSRF',
        'curl -H "Cookie: a=DEMO_INLINE_C1; b=it\'s_inline_c2" https://example.com',
        'password=DEMO_PASSWORD_ABC',
        '保留正常中文说明：每天记录 3 件核心推进',
      ].join('\n'),
      x: 100,
      y: 120,
      w: 320,
      h: 220,
      zIndex: 10,
      createdAt: now,
      updatedAt: now,
    };

    const bp = buildSanitizedBlueprint({
      spaceName: 'token=DEMO_SPACE_SECRET 空间',
      nodes: [leakySticky],
      wires: [],
    });

    expect(bp.strippedSummary.sanitizedFields).toBeGreaterThanOrEqual(2);
    const exportedJson = JSON.stringify(bp);
    for (const secret of [
      'DEMO_ONLY_123456',
      "it's-a-demo",
      'say "hi" demo',
      'DEMO_CLIENT_',
      'DEMO_BEARER_TOKEN_XYZ',
      'DEMO_HEADER_KEY_001',
      'DEMO_LOCAL_TOK_999',
      'DEMO_COOKIE_SID',
      'DEMO_CSRF',
      'DEMO_INLINE_C1',
      "it's_inline_c2",
      'DEMO_PASSWORD_ABC',
      'DEMO_SPACE_SECRET',
    ]) {
      expect(exportedJson).not.toContain(secret);
    }

    // 往返导入与二次导出严格幂等：不会把 [已剥离密钥] 破坏成 [已剥离密钥]]，且二次 sanitizedFields 为 0
    const roundtrip = parseBlueprintJson(exportedJson);
    const rtSticky = roundtrip.nodes[0] as StickyNode;
    const firstExportedSticky = bp.nodes[0] as StickyNode;
    expect(rtSticky.content).toBe(firstExportedSticky.content);
    expect(rtSticky.content).toContain('api_key=[已剥离密钥]');
    expect(rtSticky.content).not.toContain('[已剥离密钥]]');
    expect(rtSticky.content).toContain('password="[已剥离密钥]"');
    expect(rtSticky.content).toContain("token='[已剥离密钥]'");
    expect(rtSticky.content).toContain('保留正常中文说明：每天记录 3 件核心推进');

    const secondBp = buildSanitizedBlueprint({
      spaceName: roundtrip.spaceName,
      nodes: roundtrip.nodes,
      wires: roundtrip.wires,
    });
    expect(secondBp.strippedSummary.sanitizedFields).toBe(0);
    expect((secondBp.nodes[0] as StickyNode).content).toBe(firstExportedSticky.content);

    const rawExternal = JSON.stringify({
      format: 'baijing.blueprint.v1',
      exportedAt: now,
      spaceName: '外部导入测试',
      nodes: [leakySticky],
      wires: [],
    });
    const importedExternal = parseBlueprintJson(rawExternal);
    const extSticky = importedExternal.nodes[0] as StickyNode;
    expect(extSticky.content).not.toContain('DEMO_ONLY_123456');
    expect(extSticky.content).not.toContain("it's-a-demo");
    expect(extSticky.content).not.toContain('DEMO_HEADER_KEY_001');
    expect(extSticky.content).not.toContain('DEMO_COOKIE_SID');
    expect(extSticky.content).toContain('api_key=[已剥离密钥]');
    expect(extSticky.content).not.toContain('[已剥离密钥]]');

    // 多行 PEM（LF / CRLF / 裸 PEM / 未闭合引号）与首字符/中间标点裸凭据全面双向回归 + 幂等校验
    const multilineAndPunctStickies: StickyNode[] = [
      {
        id: 'sticky_pem_lf',
        kind: 'sticky',
        title: 'PEM LF',
        tone: 'ivory',
        content: 'private_key="-----BEGIN PRIVATE KEY-----\nDEMO_ONLY_LINE_LF\n-----END PRIVATE KEY-----"\n保留安全正文 LF',
        x: 100,
        y: 100,
        w: 320,
        h: 220,
        zIndex: 10,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_pem_crlf',
        kind: 'sticky',
        title: 'PEM CRLF',
        tone: 'ivory',
        content: 'private_key="-----BEGIN PRIVATE KEY-----\r\nDEMO_ONLY_LINE_CRLF\r\n-----END PRIVATE KEY-----"\r\n保留安全正文 CRLF',
        x: 450,
        y: 100,
        w: 320,
        h: 220,
        zIndex: 11,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_pem_unclosed',
        kind: 'sticky',
        title: 'PEM Unclosed',
        tone: 'ivory',
        content: 'private_key="-----BEGIN PRIVATE KEY-----\nDEMO_UNCLOSED_SECRET_LINE\nANOTHER_SECRET_LINE',
        x: 800,
        y: 100,
        w: 320,
        h: 220,
        zIndex: 12,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_bare_pem',
        kind: 'sticky',
        title: 'Bare PEM',
        tone: 'ivory',
        content: '-----BEGIN RSA PRIVATE KEY-----\nDEMO_BARE_PEM_BODY\n-----END RSA PRIVATE KEY-----\n保留裸PEM说明',
        x: 100,
        y: 360,
        w: 320,
        h: 220,
        zIndex: 13,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_unquoted_assign_pem',
        kind: 'sticky',
        title: 'Unquoted Assign PEM & URL Query',
        tone: 'ivory',
        content: [
          'private_key=-----BEGIN PRIVATE KEY-----',
          'DEMO_UNQUOTED_PEM_BODY',
          '-----END PRIVATE KEY-----',
          '参考文档 https://example.invalid/?api_key=DEMO_URL_KEY&lang=en#section 尾部中文',
          '保留无引号PEM与URL说明',
        ].join('\n'),
        x: 800,
        y: 360,
        w: 320,
        h: 220,
        zIndex: 15,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_and_header_pem',
        kind: 'sticky',
        title: 'YAML Block & Header PEM',
        tone: 'ivory',
        content: [
          'password: |',
          '  DEMO_YAML_VALUE_1',
          '',
          '  DEMO_YAML_VALUE_2',
          'service_name: baijing-demo',
          '  nested:',
          '    client_secret: >-',
          '      DEMO_YAML_NESTED_SECRET',
          '    region: cn',
          'X-Api-Key: -----BEGIN PRIVATE KEY-----',
          'DEMO_HEADER_PEM_BODY',
          '-----END PRIVATE KEY-----',
          'X-Auth-Token: |2-',
          '  DEMO_HEADER_YAML_SECRET',
          'password:',
          '  DEMO_NEXTLINE_YAML_SECRET',
          'region: east',
          '- password: |',
          '    DEMO_LIST_YAML_SECRET',
          '  region: west',
          '- service: next',
          '保留YAML与Header安全尾注',
        ].join('\n'),
        x: 800,
        y: 620,
        w: 320,
        h: 240,
        zIndex: 16,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_punct_bare',
        kind: 'sticky',
        title: 'Punctuation Bare Secrets',
        tone: 'ivory',
        content: [
          'password=,DEMO_ONLY',
          'password=demo,tail',
          'password=;semi,both',
          'password=]bracket_start',
          'password=demo_tail)',
          '[api_key=DEMO_IN_BRACKET]',
          '(token=DEMO_IN_PAREN)',
          '保留安全说明',
        ].join('\n'),
        x: 450,
        y: 360,
        w: 320,
        h: 220,
        zIndex: 14,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const mpBp = buildSanitizedBlueprint({
      spaceName: '多行与标点脱敏测试',
      nodes: multilineAndPunctStickies,
      wires: [],
    });
    expect(mpBp.strippedSummary.sanitizedFields).toBeGreaterThanOrEqual(5);

    const mpJson = JSON.stringify(mpBp);
    for (const leaked of [
      'DEMO_ONLY_LINE_LF',
      'DEMO_ONLY_LINE_CRLF',
      'DEMO_UNCLOSED_SECRET_LINE',
      'ANOTHER_SECRET_LINE',
      'DEMO_BARE_PEM_BODY',
      'DEMO_UNQUOTED_PEM_BODY',
      'DEMO_URL_KEY',
      'DEMO_YAML_VALUE_1',
      'DEMO_YAML_VALUE_2',
      'DEMO_YAML_NESTED_SECRET',
      'DEMO_HEADER_PEM_BODY',
      'DEMO_HEADER_YAML_SECRET',
      'DEMO_NEXTLINE_YAML_SECRET',
      'DEMO_LIST_YAML_SECRET',
      ',DEMO_ONLY',
      'DEMO_ONLY',
      'demo,tail',
      ',tail',
      ';semi,both',
      ']bracket_start',
      'demo_tail',
      'DEMO_IN_BRACKET',
      'DEMO_IN_PAREN',
    ]) {
      expect(mpJson).not.toContain(leaked);
    }

    const mpParsed = parseBlueprintJson(mpJson);
    const mpSecond = buildSanitizedBlueprint({
      spaceName: mpParsed.spaceName,
      nodes: mpParsed.nodes,
      wires: mpParsed.wires,
    });
    expect(mpSecond.strippedSummary.sanitizedFields).toBe(0);
    expect(mpSecond.nodes).toEqual(mpBp.nodes);

    const lfNode = mpParsed.nodes.find((n) => n.id === 'sticky_pem_lf') as StickyNode;
    expect(lfNode.content).toBe('private_key="[已剥离密钥]"\n保留安全正文 LF');
    const crlfNode = mpParsed.nodes.find((n) => n.id === 'sticky_pem_crlf') as StickyNode;
    expect(crlfNode.content).toBe('private_key="[已剥离密钥]"\r\n保留安全正文 CRLF');
    const unclosedNode = mpParsed.nodes.find((n) => n.id === 'sticky_pem_unclosed') as StickyNode;
    expect(unclosedNode.content).toBe('private_key="[已剥离密钥]');
    const barePemNode = mpParsed.nodes.find((n) => n.id === 'sticky_bare_pem') as StickyNode;
    expect(barePemNode.content).toBe('[已剥离密钥]\n保留裸PEM说明');
    const unquotedPemNode = mpParsed.nodes.find((n) => n.id === 'sticky_unquoted_assign_pem') as StickyNode;
    expect(unquotedPemNode.content).toBe(
      [
        'private_key=[已剥离密钥]',
        '参考文档 https://example.invalid/?api_key=[已剥离密钥]&lang=en#section 尾部中文',
        '保留无引号PEM与URL说明',
      ].join('\n')
    );
    const yamlHeaderNode = mpParsed.nodes.find((n) => n.id === 'sticky_yaml_and_header_pem') as StickyNode;
    expect(yamlHeaderNode.content).toBe(
      [
        'password: [已剥离密钥]',
        'service_name: baijing-demo',
        '  nested:',
        '    client_secret: [已剥离密钥]',
        '    region: cn',
        'X-Api-Key: [已剥离密钥]',
        'X-Auth-Token: [已剥离密钥]',
        'password: [已剥离密钥]',
        'region: east',
        '- password: [已剥离密钥]',
        '  region: west',
        '- service: next',
        '保留YAML与Header安全尾注',
      ].join('\n')
    );
    const punctNode = mpParsed.nodes.find((n) => n.id === 'sticky_punct_bare') as StickyNode;
    expect(punctNode.content).toBe(
      [
        'password=[已剥离密钥]',
        'password=[已剥离密钥]',
        'password=[已剥离密钥]',
        'password=[已剥离密钥]',
        'password=[已剥离密钥]',
        '[api_key=[已剥离密钥]]',
        '(token=[已剥离密钥])',
        '保留安全说明',
      ].join('\n')
    );

    // 外部未脱敏 JSON 直接导入同样零泄露
    const directImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '外部直接导入',
        nodes: multilineAndPunctStickies,
        wires: [],
      })
    );
    const directStr = JSON.stringify(directImport);
    expect(directStr).not.toContain('DEMO_ONLY_LINE_LF');
    expect(directStr).not.toContain('DEMO_ONLY_LINE_CRLF');
    expect(directStr).not.toContain('DEMO_UNCLOSED_SECRET_LINE');
    expect(directStr).not.toContain('DEMO_UNQUOTED_PEM_BODY');
    expect(directStr).not.toContain('DEMO_URL_KEY');
    expect(directStr).not.toContain('DEMO_YAML_VALUE_1');
    expect(directStr).not.toContain('DEMO_YAML_VALUE_2');
    expect(directStr).not.toContain('DEMO_YAML_NESTED_SECRET');
    expect(directStr).not.toContain('DEMO_HEADER_PEM_BODY');
    expect(directStr).not.toContain('DEMO_NEXTLINE_YAML_SECRET');
    expect(directStr).not.toContain('DEMO_LIST_YAML_SECRET');
    expect(directStr).toContain('&lang=en#section');
    expect(directStr).toContain('service_name: baijing-demo');
    expect(directStr).toContain('region: cn');
    expect(directStr).toContain('region: east');
    expect(directStr).toContain('region: west');
    expect(directStr).toContain('- service: next');
    expect(directStr).not.toContain('DEMO_ONLY');
    expect(directStr).not.toContain(',tail');

    // YAML 1.2 复杂合法多行标量（键值间独立注释、普通多行续行标量、跨行流式数组、值后独立注释与相邻非敏感字段保留）
    const yamlCommentDoc = [
      'password:',
      '# configuration',
      '  DEMO_COMMENT_BRIDGE_SECRET',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(yamlCommentDoc)).toEqual({
      password: 'DEMO_COMMENT_BRIDGE_SECRET',
      region: 'east',
    });

    const yamlPlainMultilineDoc = [
      'password: demo-first',
      '  DEMO_SECOND_LINE',
      '# standalone trailing comment',
      'region: north',
    ].join('\n');
    expect(Bun.YAML.parse(yamlPlainMultilineDoc)).toEqual({
      password: 'demo-first DEMO_SECOND_LINE',
      region: 'north',
    });

    const yamlFlowAndHeaderContDoc = [
      'api_key: [',
      '  DEMO_FLOW_SECRET_1,',
      '  DEMO_FLOW_SECRET_2',
      ']',
      'X-Api-Key: demo-head',
      '  DEMO_HEADER_CONT_SECRET',
      'env: prod',
    ].join('\n');
    expect(Bun.YAML.parse(yamlFlowAndHeaderContDoc)).toEqual({
      api_key: ['DEMO_FLOW_SECRET_1', 'DEMO_FLOW_SECRET_2'],
      'X-Api-Key': 'demo-head DEMO_HEADER_CONT_SECRET',
      env: 'prod',
    });

    const yamlAdvancedNodes: StickyNode[] = [
      {
        id: 'sticky_yaml_comment_bridge',
        kind: 'sticky',
        title: 'YAML Comment Bridge',
        tone: 'ivory',
        content: yamlCommentDoc,
        x: 100,
        y: 100,
        w: 320,
        h: 220,
        zIndex: 20,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_plain_multiline',
        kind: 'sticky',
        title: 'YAML Plain Multiline',
        tone: 'ivory',
        content: yamlPlainMultilineDoc,
        x: 450,
        y: 100,
        w: 320,
        h: 220,
        zIndex: 21,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_flow_and_header',
        kind: 'sticky',
        title: 'YAML Flow And Header Continuation',
        tone: 'ivory',
        content: yamlFlowAndHeaderContDoc,
        x: 800,
        y: 100,
        w: 320,
        h: 220,
        zIndex: 22,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const yamlBp = buildSanitizedBlueprint({
      spaceName: 'YAML 多形态回归',
      nodes: yamlAdvancedNodes,
      wires: [],
    });
    expect(yamlBp.strippedSummary.sanitizedFields).toBe(3);

    const yamlBpJson = JSON.stringify(yamlBp);
    for (const secret of [
      'DEMO_COMMENT_BRIDGE_SECRET',
      'demo-first',
      'DEMO_SECOND_LINE',
      'DEMO_FLOW_SECRET_1',
      'DEMO_FLOW_SECRET_2',
      'demo-head',
      'DEMO_HEADER_CONT_SECRET',
    ]) {
      expect(yamlBpJson).not.toContain(secret);
    }

    const yamlCommentOut = (yamlBp.nodes.find((n) => n.id === 'sticky_yaml_comment_bridge') as StickyNode).content;
    expect(yamlCommentOut).toBe('password: [已剥离密钥]\nregion: east');

    const yamlPlainOut = (yamlBp.nodes.find((n) => n.id === 'sticky_yaml_plain_multiline') as StickyNode).content;
    expect(yamlPlainOut).toBe('password: [已剥离密钥]\n# standalone trailing comment\nregion: north');

    const yamlFlowOut = (yamlBp.nodes.find((n) => n.id === 'sticky_yaml_flow_and_header') as StickyNode).content;
    expect(yamlFlowOut).toBe('api_key: [已剥离密钥]\nX-Api-Key: [已剥离密钥]\nenv: prod');

    // 直接导入原始未脱敏蓝图与二次导出严格幂等
    const rawYamlImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始 YAML 导入',
        nodes: yamlAdvancedNodes,
        wires: [],
      })
    );
    expect(rawYamlImport.nodes).toEqual(yamlBp.nodes);

    const yamlSecondBp = buildSanitizedBlueprint({
      spaceName: rawYamlImport.spaceName,
      nodes: rawYamlImport.nodes,
      wires: rawYamlImport.wires,
    });
    expect(yamlSecondBp.strippedSummary.sanitizedFields).toBe(0);
    expect(yamlSecondBp.nodes).toEqual(yamlBp.nodes);

    // YAML 1.2 极端词法回归：① 块标量内 `#` 正文、② 单引号双写转义 `''`、③ 流式数组 `# ]` 注释、④ 显式键 `? password\n: ...`
    const yamlHashBodyDoc = ['password: |-', '  #DEMO_HASH_BODY_SECRET', 'region: south'].join('\n');
    expect(Bun.YAML.parse(yamlHashBodyDoc)).toEqual({
      password: '#DEMO_HASH_BODY_SECRET',
      region: 'south',
    });

    const yamlDoubledSingleQuoteDoc = ["password: 'it''s-DEMO_ONLY_TAIL'", 'region: west'].join('\n');
    expect(Bun.YAML.parse(yamlDoubledSingleQuoteDoc)).toEqual({
      password: "it's-DEMO_ONLY_TAIL",
      region: 'west',
    });

    const yamlFlowCommentBracketDoc = [
      'password: [first, # ] comment',
      '  DEMO_FLOW_AFTER_COMMENT]',
      'region: central',
    ].join('\n');
    expect(Bun.YAML.parse(yamlFlowCommentBracketDoc)).toEqual({
      password: ['first', 'DEMO_FLOW_AFTER_COMMENT'],
      region: 'central',
    });

    const yamlExplicitKeyDoc = ['? password', ': DEMO_EXPLICIT_KEY_SECRET', 'region: edge'].join('\n');
    expect(Bun.YAML.parse(yamlExplicitKeyDoc)).toEqual({
      password: 'DEMO_EXPLICIT_KEY_SECRET',
      region: 'edge',
    });

    const yamlEdgeNodes: StickyNode[] = [
      {
        id: 'sticky_yaml_hash_body',
        kind: 'sticky',
        title: 'YAML Hash Body',
        tone: 'ivory',
        content: yamlHashBodyDoc,
        x: 100,
        y: 400,
        w: 320,
        h: 220,
        zIndex: 23,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_doubled_sq',
        kind: 'sticky',
        title: 'YAML Doubled Single Quote',
        tone: 'ivory',
        content: yamlDoubledSingleQuoteDoc,
        x: 450,
        y: 400,
        w: 320,
        h: 220,
        zIndex: 24,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_flow_comment',
        kind: 'sticky',
        title: 'YAML Flow Comment Bracket',
        tone: 'ivory',
        content: yamlFlowCommentBracketDoc,
        x: 800,
        y: 400,
        w: 320,
        h: 220,
        zIndex: 25,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_explicit_key',
        kind: 'sticky',
        title: 'YAML Explicit Key',
        tone: 'ivory',
        content: yamlExplicitKeyDoc,
        x: 1150,
        y: 400,
        w: 320,
        h: 220,
        zIndex: 26,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const edgeBp = buildSanitizedBlueprint({
      spaceName: 'YAML 极端语法回归',
      nodes: yamlEdgeNodes,
      wires: [],
    });
    expect(edgeBp.strippedSummary.sanitizedFields).toBe(4);
    const edgeJson = JSON.stringify(edgeBp);
    for (const leaked of [
      'DEMO_HASH_BODY_SECRET',
      'DEMO_ONLY_TAIL',
      's-DEMO_ONLY_TAIL',
      'DEMO_FLOW_AFTER_COMMENT',
      'DEMO_EXPLICIT_KEY_SECRET',
    ]) {
      expect(edgeJson).not.toContain(leaked);
    }

    expect((edgeBp.nodes.find((n) => n.id === 'sticky_yaml_hash_body') as StickyNode).content).toBe(
      'password: [已剥离密钥]\nregion: south'
    );
    expect((edgeBp.nodes.find((n) => n.id === 'sticky_yaml_doubled_sq') as StickyNode).content).toBe(
      "password: '[已剥离密钥]'\nregion: west"
    );
    expect((edgeBp.nodes.find((n) => n.id === 'sticky_yaml_flow_comment') as StickyNode).content).toBe(
      'password: [已剥离密钥]\nregion: central'
    );
    expect((edgeBp.nodes.find((n) => n.id === 'sticky_yaml_explicit_key') as StickyNode).content).toBe(
      '? password\n: [已剥离密钥]\nregion: edge'
    );

    // 直接导入原始未脱敏蓝图与二次导出严格幂等
    const rawEdgeImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始极端 YAML 导入',
        nodes: yamlEdgeNodes,
        wires: [],
      })
    );
    expect(rawEdgeImport.nodes).toEqual(edgeBp.nodes);

    const edgeSecondBp = buildSanitizedBlueprint({
      spaceName: rawEdgeImport.spaceName,
      nodes: rawEdgeImport.nodes,
      wires: rawEdgeImport.wires,
    });
    expect(edgeSecondBp.strippedSummary.sanitizedFields).toBe(0);
    expect(edgeSecondBp.nodes).toEqual(edgeBp.nodes);

    // 等号后字面方括号密码（不误判为 YAML 流式集合）与 YAML 同列块序列回归
    const yamlSameColSeqDoc = [
      'password:',
      '- DEMO_SAME_COL_SEQ_1',
      '- DEMO_SAME_COL_SEQ_2',
      'region: east',
      '- password:',
      '  - DEMO_NESTED_SAME_COL_SEQ',
      '  region: west',
      '- service: next',
    ].join('\n');
    expect(Bun.YAML.parse('password:\n- DEMO_SAME_COL_SEQ_1\nregion: east')).toEqual({
      password: ['DEMO_SAME_COL_SEQ_1'],
      region: 'east',
    });

    const envBracketLiteralsDoc = [
      'password=[demo]DEMO_ONLY_TAIL',
      'password=[123456]',
      'password: [1, 2, 3]',
      'password=[demo_unclosed',
      'region=west',
    ].join('\n');

    const round5Nodes: StickyNode[] = [
      {
        id: 'sticky_yaml_same_col_seq',
        kind: 'sticky',
        title: 'YAML Same-Col Sequence',
        tone: 'ivory',
        content: yamlSameColSeqDoc,
        x: 100,
        y: 660,
        w: 320,
        h: 220,
        zIndex: 27,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_env_bracket_literals',
        kind: 'sticky',
        title: 'Env Bracket Literals',
        tone: 'ivory',
        content: envBracketLiteralsDoc,
        x: 450,
        y: 660,
        w: 320,
        h: 220,
        zIndex: 28,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r5Bp = buildSanitizedBlueprint({
      spaceName: '等号字面括号与同列序列回归',
      nodes: round5Nodes,
      wires: [],
    });
    expect(r5Bp.strippedSummary.sanitizedFields).toBe(2);
    const r5Json = JSON.stringify(r5Bp);
    for (const leaked of [
      'DEMO_SAME_COL_SEQ_1',
      'DEMO_SAME_COL_SEQ_2',
      'DEMO_NESTED_SAME_COL_SEQ',
      'DEMO_ONLY_TAIL',
      'demo_unclosed',
    ]) {
      expect(r5Json).not.toContain(leaked);
    }

    expect((r5Bp.nodes.find((n) => n.id === 'sticky_yaml_same_col_seq') as StickyNode).content).toBe(
      ['password: [已剥离密钥]', 'region: east', '- password: [已剥离密钥]', '  region: west', '- service: next'].join('\n')
    );
    expect((r5Bp.nodes.find((n) => n.id === 'sticky_env_bracket_literals') as StickyNode).content).toBe(
      ['password=[已剥离密钥]', 'password=[已剥离密钥]', 'password: [已剥离密钥]', 'password=[已剥离密钥]', 'region=west'].join('\n')
    );

    const r5RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始等号括号与同列序列导入',
        nodes: round5Nodes,
        wires: [],
      })
    );
    expect(r5RawImport.nodes).toEqual(r5Bp.nodes);

    const r5Second = buildSanitizedBlueprint({
      spaceName: r5RawImport.spaceName,
      nodes: r5RawImport.nodes,
      wires: r5RawImport.wires,
    });
    expect(r5Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r5Second.nodes).toEqual(r5Bp.nodes);

    // YAML 锚点别名引用（单行 / 链式 / 多行块定义）与紧凑/嵌入 JSON 合法性保留回归
    const yamlAliasDoc = [
      'settings: &shared DEMO_ALIAS_SECRET_VALUE',
      'password: *shared',
      'a: &chain1 DEMO_CHAIN_ORIGIN_SECRET',
      'b: &chain2 [*chain1]',
      'api_key: *chain2',
      'multiline_ref: &ml |-',
      '  DEMO_MULTILINE_ALIAS_BODY',
      'X-Api-Key: *ml',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(yamlAliasDoc)).toEqual({
      settings: 'DEMO_ALIAS_SECRET_VALUE',
      password: 'DEMO_ALIAS_SECRET_VALUE',
      a: 'DEMO_CHAIN_ORIGIN_SECRET',
      b: ['DEMO_CHAIN_ORIGIN_SECRET'],
      api_key: ['DEMO_CHAIN_ORIGIN_SECRET'],
      multiline_ref: 'DEMO_MULTILINE_ALIAS_BODY',
      'X-Api-Key': 'DEMO_MULTILINE_ALIAS_BODY',
      region: 'east',
    });

    const compactJsonDoc = '{"password":123456,"region":"east"}';
    const embeddedJsonDoc = '调试载荷 {"password":987654,"token":true,"region":"north"} 结束';

    const r6Nodes: StickyNode[] = [
      {
        id: 'sticky_yaml_aliases',
        kind: 'sticky',
        title: 'YAML Aliases',
        tone: 'ivory',
        content: yamlAliasDoc,
        x: 100,
        y: 900,
        w: 320,
        h: 220,
        zIndex: 29,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_compact_json',
        kind: 'sticky',
        title: 'Compact JSON',
        tone: 'ivory',
        content: compactJsonDoc,
        x: 450,
        y: 900,
        w: 320,
        h: 180,
        zIndex: 30,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_embedded_json',
        kind: 'sticky',
        title: 'Embedded JSON',
        tone: 'ivory',
        content: embeddedJsonDoc,
        x: 800,
        y: 900,
        w: 320,
        h: 180,
        zIndex: 31,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r6Bp = buildSanitizedBlueprint({
      spaceName: 'YAML 别名与紧凑 JSON 回归',
      nodes: r6Nodes,
      wires: [],
    });
    expect(r6Bp.strippedSummary.sanitizedFields).toBe(3);

    const r6Json = JSON.stringify(r6Bp);
    for (const leaked of [
      'DEMO_ALIAS_SECRET_VALUE',
      'DEMO_CHAIN_ORIGIN_SECRET',
      'DEMO_MULTILINE_ALIAS_BODY',
      '123456',
      '987654',
    ]) {
      expect(r6Json).not.toContain(leaked);
    }

    const aliasOut = (r6Bp.nodes.find((n) => n.id === 'sticky_yaml_aliases') as StickyNode).content;
    expect(aliasOut).toContain('region: east');
    expect(aliasOut).not.toContain('DEMO_ALIAS_SECRET_VALUE');
    expect(aliasOut).not.toContain('DEMO_CHAIN_ORIGIN_SECRET');
    expect(aliasOut).not.toContain('DEMO_MULTILINE_ALIAS_BODY');

    const compactOut = (r6Bp.nodes.find((n) => n.id === 'sticky_compact_json') as StickyNode).content;
    expect(JSON.parse(compactOut)).toEqual({
      password: '[已剥离密钥]',
      region: 'east',
    });

    const embeddedOut = (r6Bp.nodes.find((n) => n.id === 'sticky_embedded_json') as StickyNode).content;
    const embeddedMatch = /\{[\s\S]*\}/.exec(embeddedOut);
    expect(embeddedMatch).not.toBeNull();
    expect(JSON.parse(embeddedMatch![0])).toEqual({
      password: '[已剥离密钥]',
      token: '[已剥离密钥]',
      region: 'north',
    });
    expect(embeddedOut.startsWith('调试载荷 ')).toBe(true);
    expect(embeddedOut.endsWith(' 结束')).toBe(true);

    // 直接导入原始蓝图与二次导出严格幂等
    const r6RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始别名与紧凑 JSON 导入',
        nodes: r6Nodes,
        wires: [],
      })
    );
    expect(r6RawImport.nodes).toEqual(r6Bp.nodes);

    const r6Second = buildSanitizedBlueprint({
      spaceName: r6RawImport.spaceName,
      nodes: r6RawImport.nodes,
      wires: r6RawImport.wires,
    });
    expect(r6Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r6Second.nodes).toEqual(r6Bp.nodes);

    // JSON 成员名凭据、键名碰撞保护、64 位大整数原文保留与 YAML 流式映射锚点边界回归
    const jsonKeyTokenDoc = '{"accounts":{"ghp_DEMOONLYEXAMPLE123456789":"test","ghp_DEMOONLYSECOND987654321":"second"}}';
    const jsonBigIntDoc = '{"id":9007199254740993,"password":"demo"}';
    const yamlFlowAliasDoc1 = '{settings: &shared DEMO_ONLY_VALUE, region: east, password: *shared}';
    const yamlFlowAliasDoc2 = '{settings: &shared DEMO_ONLY_VALUE, password: *shared, region: east}';
    expect(Bun.YAML.parse(yamlFlowAliasDoc1)).toEqual({
      settings: 'DEMO_ONLY_VALUE',
      region: 'east',
      password: 'DEMO_ONLY_VALUE',
    });
    expect(Bun.YAML.parse(yamlFlowAliasDoc2)).toEqual({
      settings: 'DEMO_ONLY_VALUE',
      password: 'DEMO_ONLY_VALUE',
      region: 'east',
    });

    const r7Nodes: StickyNode[] = [
      {
        id: 'sticky_json_key_tokens',
        kind: 'sticky',
        title: 'JSON Key Tokens',
        tone: 'ivory',
        content: jsonKeyTokenDoc,
        x: 100,
        y: 1120,
        w: 320,
        h: 180,
        zIndex: 32,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_json_bigint',
        kind: 'sticky',
        title: 'JSON BigInt',
        tone: 'ivory',
        content: jsonBigIntDoc,
        x: 450,
        y: 1120,
        w: 320,
        h: 180,
        zIndex: 33,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_flow_alias_1',
        kind: 'sticky',
        title: 'YAML Flow Alias 1',
        tone: 'ivory',
        content: yamlFlowAliasDoc1,
        x: 800,
        y: 1120,
        w: 320,
        h: 180,
        zIndex: 34,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_flow_alias_2',
        kind: 'sticky',
        title: 'YAML Flow Alias 2',
        tone: 'ivory',
        content: yamlFlowAliasDoc2,
        x: 1150,
        y: 1120,
        w: 320,
        h: 180,
        zIndex: 35,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r7Bp = buildSanitizedBlueprint({
      spaceName: 'JSON 键名大整数与流式锚点回归',
      nodes: r7Nodes,
      wires: [],
    });
    expect(r7Bp.strippedSummary.sanitizedFields).toBe(4);
    const r7Json = JSON.stringify(r7Bp);
    for (const leaked of ['ghp_DEMOONLYEXAMPLE123456789', 'ghp_DEMOONLYSECOND987654321', 'DEMO_ONLY_VALUE']) {
      expect(r7Json).not.toContain(leaked);
    }

    const keyTokensOut = (r7Bp.nodes.find((n) => n.id === 'sticky_json_key_tokens') as StickyNode).content;
    const parsedKeyTokens = JSON.parse(keyTokensOut) as { accounts: Record<string, string> };
    expect(Object.keys(parsedKeyTokens.accounts).length).toBe(2);
    expect(Object.values(parsedKeyTokens.accounts)).toEqual(['test', 'second']);

    const bigIntOut = (r7Bp.nodes.find((n) => n.id === 'sticky_json_bigint') as StickyNode).content;
    expect(bigIntOut).toBe('{"id":9007199254740993,"password":"[已剥离密钥]"}');
    expect(bigIntOut).toContain('9007199254740993');
    expect(bigIntOut).not.toContain('9007199254740992');

    const flowAlias1Out = (r7Bp.nodes.find((n) => n.id === 'sticky_yaml_flow_alias_1') as StickyNode).content;
    expect(flowAlias1Out).toBe('{settings: [已剥离密钥], region: east, password: [已剥离密钥]}');
    expect(Bun.YAML.parse(flowAlias1Out)).toEqual({
      settings: ['已剥离密钥'],
      region: 'east',
      password: ['已剥离密钥'],
    });

    const flowAlias2Out = (r7Bp.nodes.find((n) => n.id === 'sticky_yaml_flow_alias_2') as StickyNode).content;
    expect(flowAlias2Out).toBe('{settings: [已剥离密钥], password: [已剥离密钥], region: east}');
    expect(Bun.YAML.parse(flowAlias2Out)).toEqual({
      settings: ['已剥离密钥'],
      password: ['已剥离密钥'],
      region: 'east',
    });

    // 直接导入原始蓝图与二次导出严格幂等
    const r7RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始大整数与流式锚点导入',
        nodes: r7Nodes,
        wires: [],
      })
    );
    expect(r7RawImport.nodes).toEqual(r7Bp.nodes);

    const r7Second = buildSanitizedBlueprint({
      spaceName: r7RawImport.spaceName,
      nodes: r7RawImport.nodes,
      wires: r7RawImport.wires,
    });
    expect(r7Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r7Second.nodes).toEqual(r7Bp.nodes);

    // JSON Unicode 转义键名（pass\u0077ord）与预留已有编号键名（[已剥离密钥#2]）无碰撞回归
    const jsonUnicodeKeyDoc = '{"pass\\u0077ord":"DEMO_UNICODE_SECRET","id":9007199254740993,"region":"east"}';
    const jsonKeyCollisionDoc = '{"ghp_DEMOONE":1,"ghp_DEMOTWO":2,"[已剥离密钥#2]":3}';

    const r8Nodes: StickyNode[] = [
      {
        id: 'sticky_json_unicode_key',
        kind: 'sticky',
        title: 'JSON Unicode Escaped Key',
        tone: 'ivory',
        content: jsonUnicodeKeyDoc,
        x: 100,
        y: 1340,
        w: 320,
        h: 180,
        zIndex: 36,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_json_reserved_collision',
        kind: 'sticky',
        title: 'JSON Reserved Numbered Key Collision',
        tone: 'ivory',
        content: jsonKeyCollisionDoc,
        x: 450,
        y: 1340,
        w: 320,
        h: 180,
        zIndex: 37,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r8Bp = buildSanitizedBlueprint({
      spaceName: 'JSON Unicode 键名与防碰撞回归',
      nodes: r8Nodes,
      wires: [],
    });
    expect(r8Bp.strippedSummary.sanitizedFields).toBe(2);
    const r8Json = JSON.stringify(r8Bp);
    for (const leaked of ['DEMO_UNICODE_SECRET', 'ghp_DEMOONE', 'ghp_DEMOTWO']) {
      expect(r8Json).not.toContain(leaked);
    }

    const unicodeOut = (r8Bp.nodes.find((n) => n.id === 'sticky_json_unicode_key') as StickyNode).content;
    expect(unicodeOut).toContain('9007199254740993');
    expect(unicodeOut).not.toContain('9007199254740992');
    expect(JSON.parse(unicodeOut)).toEqual({
      password: '[已剥离密钥]',
      id: 9007199254740992, // JSON.parse double check confirms valid JSON while raw string kept 9007199254740993
      region: 'east',
    });

    const collisionOut = (r8Bp.nodes.find((n) => n.id === 'sticky_json_reserved_collision') as StickyNode).content;
    const collisionParsed = JSON.parse(collisionOut) as Record<string, number>;
    expect(Object.keys(collisionParsed).length).toBe(3);
    expect(collisionParsed['[已剥离密钥]']).toBe(1);
    expect(collisionParsed['[已剥离密钥#3]']).toBe(2);
    expect(collisionParsed['[已剥离密钥#2]']).toBe(3);

    const r8RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始 Unicode 与碰撞键导入',
        nodes: r8Nodes,
        wires: [],
      })
    );
    expect(r8RawImport.nodes).toEqual(r8Bp.nodes);

    const r8Second = buildSanitizedBlueprint({
      spaceName: r8RawImport.spaceName,
      nodes: r8RawImport.nodes,
      wires: r8RawImport.wires,
    });
    expect(r8Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r8Second.nodes).toEqual(r8Bp.nodes);

    // 混合文档上下文保全回归：普通标签后嵌入 Unicode JSON、YAML 父键接缩进数组、跨 [123] 锚点/别名引用与 YAML 双引号转义键
    const labeledUnicodeJsonDoc = 'payload: {"pass\\u0077ord":"DEMO_LABELED_UNICODE","region":"east","price":"$100"}';
    const yamlIndentedJsonArrayDoc = ['password:', '  ["DEMO_INDENTED_ARRAY_SECRET"]', 'region: east'].join('\n');
    expect(Bun.YAML.parse(yamlIndentedJsonArrayDoc)).toEqual({
      password: ['DEMO_INDENTED_ARRAY_SECRET'],
      region: 'east',
    });

    const yamlAliasAcrossJsonArrayDoc = [
      'settings: &shared DEMO_ALIAS_ACROSS_JSON',
      'metadata: normal [123]',
      'password: *shared',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(yamlAliasAcrossJsonArrayDoc)).toEqual({
      settings: 'DEMO_ALIAS_ACROSS_JSON',
      metadata: 'normal [123]',
      password: 'DEMO_ALIAS_ACROSS_JSON',
      region: 'east',
    });

    const yamlAliasJsonObjDoc = [
      'settings: &obj {"a":"DEMO_ANCHOR_OBJ_SECRET"}',
      'metadata: normal [123]',
      'password: *obj',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(yamlAliasJsonObjDoc)).toEqual({
      settings: { a: 'DEMO_ANCHOR_OBJ_SECRET' },
      metadata: 'normal [123]',
      password: { a: 'DEMO_ANCHOR_OBJ_SECRET' },
      region: 'east',
    });

    const labeledCollisionBigIntDoc =
      'payload: {"ghp_DEMOONE":1,"ghp_DEMOTWO":2,"[已剥离密钥#2]":3,"id":9007199254740993}';

    const yamlDoubleQuotedUnicodeKeyDoc = ['"pass\\u0077ord": DEMO_YAML_UNICODE_VAL', 'region: east'].join('\n');
    expect(Bun.YAML.parse(yamlDoubleQuotedUnicodeKeyDoc)).toEqual({
      password: 'DEMO_YAML_UNICODE_VAL',
      region: 'east',
    });

    const r9Nodes: StickyNode[] = [
      {
        id: 'sticky_labeled_unicode_json',
        kind: 'sticky',
        title: 'Labeled Embedded Unicode JSON',
        tone: 'ivory',
        content: labeledUnicodeJsonDoc,
        x: 100,
        y: 1200,
        w: 320,
        h: 180,
        zIndex: 35,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_indented_json_array',
        kind: 'sticky',
        title: 'YAML Indented JSON Array',
        tone: 'ivory',
        content: yamlIndentedJsonArrayDoc,
        x: 450,
        y: 1200,
        w: 320,
        h: 180,
        zIndex: 36,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_alias_across_json',
        kind: 'sticky',
        title: 'YAML Alias Across JSON',
        tone: 'ivory',
        content: yamlAliasAcrossJsonArrayDoc,
        x: 800,
        y: 1200,
        w: 320,
        h: 180,
        zIndex: 37,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_alias_json_obj',
        kind: 'sticky',
        title: 'YAML Alias JSON Object',
        tone: 'ivory',
        content: yamlAliasJsonObjDoc,
        x: 100,
        y: 1410,
        w: 320,
        h: 180,
        zIndex: 38,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_labeled_collision_bigint',
        kind: 'sticky',
        title: 'Labeled JSON Collision BigInt',
        tone: 'ivory',
        content: labeledCollisionBigIntDoc,
        x: 450,
        y: 1410,
        w: 320,
        h: 180,
        zIndex: 39,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_yaml_unicode_key',
        kind: 'sticky',
        title: 'YAML Double-Quoted Unicode Key',
        tone: 'ivory',
        content: yamlDoubleQuotedUnicodeKeyDoc,
        x: 800,
        y: 1410,
        w: 320,
        h: 180,
        zIndex: 40,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r9Bp = buildSanitizedBlueprint({
      spaceName: '混合文档上下文与嵌入式JSON回归',
      nodes: r9Nodes,
      wires: [],
    });
    expect(r9Bp.strippedSummary.sanitizedFields).toBe(6);
    const r9Json = JSON.stringify(r9Bp);
    for (const leaked of [
      'DEMO_LABELED_UNICODE',
      'DEMO_INDENTED_ARRAY_SECRET',
      'DEMO_ALIAS_ACROSS_JSON',
      'DEMO_ANCHOR_OBJ_SECRET',
      'ghp_DEMOONE',
      'ghp_DEMOTWO',
      'DEMO_YAML_UNICODE_VAL',
    ]) {
      expect(r9Json).not.toContain(leaked);
    }

    const labeledUnicodeOut = (r9Bp.nodes.find((n) => n.id === 'sticky_labeled_unicode_json') as StickyNode).content;
    expect(labeledUnicodeOut).toBe('payload: {"pass\\u0077ord":"[已剥离密钥]","region":"east","price":"$100"}');
    expect(JSON.parse(labeledUnicodeOut.slice('payload: '.length))).toEqual({
      password: '[已剥离密钥]',
      region: 'east',
      price: '$100',
    });

    expect((r9Bp.nodes.find((n) => n.id === 'sticky_yaml_indented_json_array') as StickyNode).content).toBe(
      ['password: [已剥离密钥]', 'region: east'].join('\n')
    );
    expect((r9Bp.nodes.find((n) => n.id === 'sticky_yaml_alias_across_json') as StickyNode).content).toBe(
      ['settings: [已剥离密钥]', 'metadata: normal [123]', 'password: [已剥离密钥]', 'region: east'].join('\n')
    );
    expect((r9Bp.nodes.find((n) => n.id === 'sticky_yaml_alias_json_obj') as StickyNode).content).toBe(
      ['settings: [已剥离密钥]', 'metadata: normal [123]', 'password: [已剥离密钥]', 'region: east'].join('\n')
    );

    const labeledColOut = (r9Bp.nodes.find((n) => n.id === 'sticky_labeled_collision_bigint') as StickyNode).content;
    expect(labeledColOut).toContain('9007199254740993');
    const labeledColParsed = JSON.parse(labeledColOut.slice('payload: '.length)) as Record<string, number>;
    expect(Object.keys(labeledColParsed).length).toBe(4);
    expect(labeledColParsed['[已剥离密钥]']).toBe(1);
    expect(labeledColParsed['[已剥离密钥#3]']).toBe(2);
    expect(labeledColParsed['[已剥离密钥#2]']).toBe(3);

    expect((r9Bp.nodes.find((n) => n.id === 'sticky_yaml_unicode_key') as StickyNode).content).toBe(
      ['"pass\\u0077ord": [已剥离密钥]', 'region: east'].join('\n')
    );

    const r9RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始混合文档上下文导入',
        nodes: r9Nodes,
        wires: [],
      })
    );
    expect(r9RawImport.nodes).toEqual(r9Bp.nodes);

    const r9Second = buildSanitizedBlueprint({
      spaceName: r9RawImport.spaceName,
      nodes: r9RawImport.nodes,
      wires: r9RawImport.wires,
    });
    expect(r9Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r9Second.nodes).toEqual(r9Bp.nodes);

    // 统一 isSecretField 判定跨 JSON / YAML（普通键、引号键、显式键、带点键）一致性回归，同时不误伤 URL authority 端口
    const parityYamlPlainDoc = [
      'databasePassword: DEMO_ONLY_DB_PASSWORD',
      'pwd: DEMO_ONLY_PWD',
      'auth: DEMO_ONLY_AUTH',
      'sig: DEMO_ONLY_SIG',
      'signature: DEMO_ONLY_SIGNATURE',
      'key: DEMO_ONLY_KEY',
      'db.password: DEMO_ONLY_DOT_PASS',
      'endpoint: https://token.example.com:8443/v1',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(parityYamlPlainDoc)).toEqual({
      databasePassword: 'DEMO_ONLY_DB_PASSWORD',
      pwd: 'DEMO_ONLY_PWD',
      auth: 'DEMO_ONLY_AUTH',
      sig: 'DEMO_ONLY_SIG',
      signature: 'DEMO_ONLY_SIGNATURE',
      key: 'DEMO_ONLY_KEY',
      'db.password': 'DEMO_ONLY_DOT_PASS',
      endpoint: 'https://token.example.com:8443/v1',
      region: 'east',
    });

    const parityJsonDoc = JSON.stringify({
      databasePassword: 'DEMO_ONLY_DB_PASSWORD',
      pwd: 'DEMO_ONLY_PWD',
      auth: 'DEMO_ONLY_AUTH',
      sig: 'DEMO_ONLY_SIG',
      signature: 'DEMO_ONLY_SIGNATURE',
      key: 'DEMO_ONLY_KEY',
      'db.password': 'DEMO_ONLY_DOT_PASS',
      endpoint: 'https://token.example.com:8443/v1',
      region: 'east',
    });

    const parityYamlQuotedAndExplicitDoc = [
      "'databasePassword': DEMO_QUOTED_DB_PASS",
      "'user''s_password': DEMO_QUOTED_ESCAPED_PASS",
      '"db\\u005fpassword": DEMO_DOUBLE_ESCAPED_PASS',
      '? databasePassword',
      ': DEMO_EXPLICIT_DB_PASS',
      "? 'pwd'",
      ': DEMO_EXPLICIT_PWD',
      '? "pass\\u0077ord"',
      ': DEMO_EXPLICIT_UNICODE_PASS',
      'region: east',
    ].join('\n');

    const r10Nodes: StickyNode[] = [
      {
        id: 'sticky_parity_yaml_plain',
        kind: 'sticky',
        title: 'Parity YAML Plain',
        tone: 'ivory',
        content: parityYamlPlainDoc,
        x: 100,
        y: 1620,
        w: 320,
        h: 220,
        zIndex: 41,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_parity_json',
        kind: 'sticky',
        title: 'Parity JSON',
        tone: 'ivory',
        content: parityJsonDoc,
        x: 450,
        y: 1620,
        w: 320,
        h: 220,
        zIndex: 42,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_parity_yaml_quoted_explicit',
        kind: 'sticky',
        title: 'Parity YAML Quoted & Explicit',
        tone: 'ivory',
        content: parityYamlQuotedAndExplicitDoc,
        x: 800,
        y: 1620,
        w: 320,
        h: 220,
        zIndex: 43,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r10Bp = buildSanitizedBlueprint({
      spaceName: '跨JSON与YAML统一isSecretField一致性回归',
      nodes: r10Nodes,
      wires: [],
    });
    expect(r10Bp.strippedSummary.sanitizedFields).toBe(3);
    const r10Json = JSON.stringify(r10Bp);
    for (const leaked of [
      'DEMO_ONLY_DB_PASSWORD',
      'DEMO_ONLY_PWD',
      'DEMO_ONLY_AUTH',
      'DEMO_ONLY_SIG',
      'DEMO_ONLY_SIGNATURE',
      'DEMO_ONLY_KEY',
      'DEMO_ONLY_DOT_PASS',
      'DEMO_QUOTED_DB_PASS',
      'DEMO_QUOTED_ESCAPED_PASS',
      'DEMO_DOUBLE_ESCAPED_PASS',
      'DEMO_EXPLICIT_DB_PASS',
      'DEMO_EXPLICIT_PWD',
      'DEMO_EXPLICIT_UNICODE_PASS',
    ]) {
      expect(r10Json).not.toContain(leaked);
    }

    const parityYamlOut = (r10Bp.nodes.find((n) => n.id === 'sticky_parity_yaml_plain') as StickyNode).content;
    const parityJsonOut = (r10Bp.nodes.find((n) => n.id === 'sticky_parity_json') as StickyNode).content;
    expect(parityYamlOut).toBe(
      [
        'databasePassword: [已剥离密钥]',
        'pwd: [已剥离密钥]',
        'auth: [已剥离密钥]',
        'sig: [已剥离密钥]',
        'signature: [已剥离密钥]',
        'key: [已剥离密钥]',
        'db.password: [已剥离密钥]',
        'endpoint: https://token.example.com:8443/v1',
        'region: east',
      ].join('\n')
    );
    expect(JSON.parse(parityJsonOut)).toEqual({
      databasePassword: '[已剥离密钥]',
      pwd: '[已剥离密钥]',
      auth: '[已剥离密钥]',
      sig: '[已剥离密钥]',
      signature: '[已剥离密钥]',
      key: '[已剥离密钥]',
      'db.password': '[已剥离密钥]',
      endpoint: 'https://token.example.com:8443/v1',
      region: 'east',
    });

    const parityQuotedOut = (r10Bp.nodes.find((n) => n.id === 'sticky_parity_yaml_quoted_explicit') as StickyNode).content;
    expect(parityQuotedOut).toContain('region: east');
    expect(parityQuotedOut).toContain("'databasePassword': [已剥离密钥]");
    expect(parityQuotedOut).toContain("'user''s_password': [已剥离密钥]");
    expect(parityQuotedOut).toContain('"db\\u005fpassword": [已剥离密钥]');
    expect(parityQuotedOut).toContain('? databasePassword\n: [已剥离密钥]');
    expect(parityQuotedOut).toContain("? 'pwd'\n: [已剥离密钥]");
    expect(parityQuotedOut).toContain('? "pass\\u0077ord"\n: [已剥离密钥]');

    const r10RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始跨格式统一判定导入',
        nodes: r10Nodes,
        wires: [],
      })
    );
    expect(r10RawImport.nodes).toEqual(r10Bp.nodes);

    const r10Second = buildSanitizedBlueprint({
      spaceName: r10RawImport.spaceName,
      nodes: r10RawImport.nodes,
      wires: r10RawImport.wires,
    });
    expect(r10Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r10Second.nodes).toEqual(r10Bp.nodes);

    // 跨格式多词普通 YAML 键 + 多行值（块标量 / 列表项块标量 / 缩进值 / 流式映射）与 JSON 一致性回归
    const multiWordYamlBlockDoc = [
      'API Key: |',
      '  DEMO_MULTIWORD_BLOCK_SECRET',
      'Database Password 1:',
      '  DEMO_MULTIWORD_INDENT_SECRET',
      'Client Secret: first-line',
      '  DEMO_MULTIWORD_PLAIN_CONT',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(multiWordYamlBlockDoc)).toEqual({
      'API Key': 'DEMO_MULTIWORD_BLOCK_SECRET\n',
      'Database Password 1': 'DEMO_MULTIWORD_INDENT_SECRET',
      'Client Secret': 'first-line DEMO_MULTIWORD_PLAIN_CONT',
      region: 'east',
    });

    const multiWordJsonDoc = JSON.stringify({
      'API Key': 'DEMO_MULTIWORD_BLOCK_SECRET\n',
      'Database Password 1': 'DEMO_MULTIWORD_INDENT_SECRET',
      'Client Secret': 'first-line DEMO_MULTIWORD_PLAIN_CONT',
      region: 'east',
    });

    const multiWordYamlListAndFlowDoc = [
      '- API Key: |',
      '    DEMO_LIST_MULTIWORD_SECRET',
      '  region: east',
      '- service: next',
      'flow_cfg: {API Key: DEMO_FLOW_API_KEY, Database Password 1: DEMO_FLOW_DB_PASS, region: west}',
      'debug log: api_key=DEMO_AFTER_NONSECRET_MULTIWORD',
    ].join('\n');

    const r11Nodes: StickyNode[] = [
      {
        id: 'sticky_multiword_yaml_block',
        kind: 'sticky',
        title: 'Multi-word YAML Block',
        tone: 'ivory',
        content: multiWordYamlBlockDoc,
        x: 100,
        y: 1860,
        w: 320,
        h: 220,
        zIndex: 44,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_multiword_json',
        kind: 'sticky',
        title: 'Multi-word JSON',
        tone: 'ivory',
        content: multiWordJsonDoc,
        x: 450,
        y: 1860,
        w: 320,
        h: 220,
        zIndex: 45,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_multiword_yaml_list_flow',
        kind: 'sticky',
        title: 'Multi-word YAML List & Flow',
        tone: 'ivory',
        content: multiWordYamlListAndFlowDoc,
        x: 800,
        y: 1860,
        w: 320,
        h: 220,
        zIndex: 46,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r11Bp = buildSanitizedBlueprint({
      spaceName: '跨格式多词普通键与多行值回归',
      nodes: r11Nodes,
      wires: [],
    });
    expect(r11Bp.strippedSummary.sanitizedFields).toBe(3);
    const r11Json = JSON.stringify(r11Bp);
    for (const leaked of [
      'DEMO_MULTIWORD_BLOCK_SECRET',
      'DEMO_MULTIWORD_INDENT_SECRET',
      'DEMO_MULTIWORD_PLAIN_CONT',
      'DEMO_LIST_MULTIWORD_SECRET',
      'DEMO_FLOW_API_KEY',
      'DEMO_FLOW_DB_PASS',
      'DEMO_AFTER_NONSECRET_MULTIWORD',
    ]) {
      expect(r11Json).not.toContain(leaked);
    }

    expect((r11Bp.nodes.find((n) => n.id === 'sticky_multiword_yaml_block') as StickyNode).content).toBe(
      [
        'API Key: [已剥离密钥]',
        'Database Password 1: [已剥离密钥]',
        'Client Secret: [已剥离密钥]',
        'region: east',
      ].join('\n')
    );
    expect(JSON.parse((r11Bp.nodes.find((n) => n.id === 'sticky_multiword_json') as StickyNode).content)).toEqual({
      'API Key': '[已剥离密钥]',
      'Database Password 1': '[已剥离密钥]',
      'Client Secret': '[已剥离密钥]',
      region: 'east',
    });
    expect((r11Bp.nodes.find((n) => n.id === 'sticky_multiword_yaml_list_flow') as StickyNode).content).toBe(
      [
        '- API Key: [已剥离密钥]',
        '  region: east',
        '- service: next',
        'flow_cfg: {API Key: [已剥离密钥], Database Password 1: [已剥离密钥], region: west}',
        'debug log: api_key=[已剥离密钥]',
      ].join('\n')
    );

    const r11RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始跨格式多词键导入',
        nodes: r11Nodes,
        wires: [],
      })
    );
    expect(r11RawImport.nodes).toEqual(r11Bp.nodes);

    const r11Second = buildSanitizedBlueprint({
      spaceName: r11RawImport.spaceName,
      nodes: r11RawImport.nodes,
      wires: r11RawImport.wires,
    });
    expect(r11Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r11Second.nodes).toEqual(r11Bp.nodes);

    // YAML 词法集合上下文回归：引号内括号、注释内括号、块标量内括号、普通标量括号、撇号与流式内引号/注释花括号
    const quotedBracketBeforeSecretDoc = [
      'prefix: "["',
      'API Key: |',
      '  DEMO_AFTER_QUOTED_BRACKET',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(quotedBracketBeforeSecretDoc)).toEqual({
      prefix: '[',
      'API Key': 'DEMO_AFTER_QUOTED_BRACKET\n',
      region: 'east',
    });

    const commentBracketBeforeSecretDoc = [
      '# [draft',
      'password: |',
      '  DEMO_AFTER_COMMENT_BRACKET',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(commentBracketBeforeSecretDoc)).toEqual({
      password: 'DEMO_AFTER_COMMENT_BRACKET\n',
      region: 'east',
    });

    const blockScalarBracketBeforeSecretDoc = [
      'desc: |',
      '  unclosed [ and { inside block scalar',
      'API Key: |',
      '  DEMO_AFTER_BLOCK_BRACKET',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(blockScalarBracketBeforeSecretDoc)).toEqual({
      desc: 'unclosed [ and { inside block scalar\n',
      'API Key': 'DEMO_AFTER_BLOCK_BRACKET\n',
      region: 'east',
    });

    const listBlockScalarBracketDoc = [
      '- |',
      '  unclosed [ in list block',
      '- API Key: |',
      '    DEMO_LIST_AFTER_BLOCK_BRACKET',
      '  region: east',
    ].join('\n');
    expect(Bun.YAML.parse(listBlockScalarBracketDoc)).toEqual([
      'unclosed [ in list block\n',
      { 'API Key': 'DEMO_LIST_AFTER_BLOCK_BRACKET\n', region: 'east' },
    ]);

    const plainScalarBracketDoc = [
      'note: see item [1 (draft)',
      'API Key: |',
      '  DEMO_AFTER_PLAIN_BRACKET',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(plainScalarBracketDoc)).toEqual({
      note: 'see item [1 (draft)',
      'API Key': 'DEMO_AFTER_PLAIN_BRACKET\n',
      region: 'east',
    });

    const apostropheAndQuotedBraceFlowDoc = [
      "note: it's fine",
      'flow_cfg: {prefix: "}", # } comment',
      '  settings: &shared DEMO_FLOW_QUOTED_BRACE_SECRET, region: east, password: *shared}',
    ].join('\n');
    expect(Bun.YAML.parse(apostropheAndQuotedBraceFlowDoc)).toEqual({
      note: "it's fine",
      flow_cfg: {
        prefix: '}',
        settings: 'DEMO_FLOW_QUOTED_BRACE_SECRET',
        region: 'east',
        password: 'DEMO_FLOW_QUOTED_BRACE_SECRET',
      },
    });

    const r12Nodes: StickyNode[] = [
      {
        id: 'sticky_quoted_bracket_yaml',
        kind: 'sticky',
        title: 'Quoted Bracket YAML',
        tone: 'ivory',
        content: quotedBracketBeforeSecretDoc,
        x: 100,
        y: 2100,
        w: 320,
        h: 180,
        zIndex: 47,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_comment_bracket_yaml',
        kind: 'sticky',
        title: 'Comment Bracket YAML',
        tone: 'ivory',
        content: commentBracketBeforeSecretDoc,
        x: 450,
        y: 2100,
        w: 320,
        h: 180,
        zIndex: 48,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_block_bracket_yaml',
        kind: 'sticky',
        title: 'Block Scalar Bracket YAML',
        tone: 'ivory',
        content: blockScalarBracketBeforeSecretDoc,
        x: 800,
        y: 2100,
        w: 320,
        h: 180,
        zIndex: 49,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_list_block_bracket_yaml',
        kind: 'sticky',
        title: 'List Block Bracket YAML',
        tone: 'ivory',
        content: listBlockScalarBracketDoc,
        x: 100,
        y: 2300,
        w: 320,
        h: 180,
        zIndex: 50,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_plain_bracket_yaml',
        kind: 'sticky',
        title: 'Plain Scalar Bracket YAML',
        tone: 'ivory',
        content: plainScalarBracketDoc,
        x: 450,
        y: 2300,
        w: 320,
        h: 180,
        zIndex: 51,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_apostrophe_flow_brace_yaml',
        kind: 'sticky',
        title: 'Apostrophe & Quoted Brace Flow',
        tone: 'ivory',
        content: apostropheAndQuotedBraceFlowDoc,
        x: 800,
        y: 2300,
        w: 320,
        h: 180,
        zIndex: 52,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r12Bp = buildSanitizedBlueprint({
      spaceName: 'YAML词法集合上下文防误判回归',
      nodes: r12Nodes,
      wires: [],
    });
    expect(r12Bp.strippedSummary.sanitizedFields).toBe(6);
    const r12Json = JSON.stringify(r12Bp);
    for (const leaked of [
      'DEMO_AFTER_QUOTED_BRACKET',
      'DEMO_AFTER_COMMENT_BRACKET',
      'DEMO_AFTER_BLOCK_BRACKET',
      'DEMO_LIST_AFTER_BLOCK_BRACKET',
      'DEMO_AFTER_PLAIN_BRACKET',
      'DEMO_FLOW_QUOTED_BRACE_SECRET',
    ]) {
      expect(r12Json).not.toContain(leaked);
    }

    expect((r12Bp.nodes.find((n) => n.id === 'sticky_quoted_bracket_yaml') as StickyNode).content).toBe(
      ['prefix: "["', 'API Key: [已剥离密钥]', 'region: east'].join('\n')
    );
    expect((r12Bp.nodes.find((n) => n.id === 'sticky_comment_bracket_yaml') as StickyNode).content).toBe(
      ['# [draft', 'password: [已剥离密钥]', 'region: east'].join('\n')
    );
    expect((r12Bp.nodes.find((n) => n.id === 'sticky_block_bracket_yaml') as StickyNode).content).toBe(
      ['desc: |', '  unclosed [ and { inside block scalar', 'API Key: [已剥离密钥]', 'region: east'].join('\n')
    );
    expect((r12Bp.nodes.find((n) => n.id === 'sticky_list_block_bracket_yaml') as StickyNode).content).toBe(
      ['- |', '  unclosed [ in list block', '- API Key: [已剥离密钥]', '  region: east'].join('\n')
    );
    expect((r12Bp.nodes.find((n) => n.id === 'sticky_plain_bracket_yaml') as StickyNode).content).toBe(
      ['note: see item [1 (draft)', 'API Key: [已剥离密钥]', 'region: east'].join('\n')
    );
    expect((r12Bp.nodes.find((n) => n.id === 'sticky_apostrophe_flow_brace_yaml') as StickyNode).content).toBe(
      [
        "note: it's fine",
        'flow_cfg: {prefix: "}", # } comment',
        '  settings: [已剥离密钥], region: east, password: [已剥离密钥]}',
      ].join('\n')
    );

    const r12RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始YAML词法集合上下文导入',
        nodes: r12Nodes,
        wires: [],
      })
    );
    expect(r12RawImport.nodes).toEqual(r12Bp.nodes);

    const r12Second = buildSanitizedBlueprint({
      spaceName: r12RawImport.spaceName,
      nodes: r12RawImport.nodes,
      wires: r12RawImport.wires,
    });
    expect(r12Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r12Second.nodes).toEqual(r12Bp.nodes);

    // 普通标量内的 :[ 与后续字段里的 ] 不得跨字段误配对为 YAML 流式集合，同时合法 &anchor 后真实流式映射仍生效
    const plainColonBracketCrossFieldDoc = [
      'prefix: note:[',
      'API Key: |',
      '  DEMO_AFTER_PLAIN_COLON_BRACKET',
      'region: "]"',
      'end: safe]',
    ].join('\n');
    expect(Bun.YAML.parse(plainColonBracketCrossFieldDoc)).toEqual({
      prefix: 'note:[',
      'API Key': 'DEMO_AFTER_PLAIN_COLON_BRACKET\n',
      region: ']',
      end: 'safe]',
    });

    const anchorPlainColonBracketDoc = [
      'prefix: &a note:[',
      'API Key: |',
      '  DEMO_AFTER_ANCHOR_COLON_BRACKET',
      'end: safe]',
    ].join('\n');
    expect(Bun.YAML.parse(anchorPlainColonBracketDoc)).toEqual({
      prefix: 'note:[',
      'API Key': 'DEMO_AFTER_ANCHOR_COLON_BRACKET\n',
      end: 'safe]',
    });

    const realAnchorFlowMapDoc = 'prefix: &cfg {API Key: DEMO_REAL_ANCHOR_FLOW, region: east}';
    expect(Bun.YAML.parse(realAnchorFlowMapDoc)).toEqual({
      prefix: { 'API Key': 'DEMO_REAL_ANCHOR_FLOW', region: 'east' },
    });

    const r13Nodes: StickyNode[] = [
      {
        id: 'sticky_plain_colon_bracket',
        kind: 'sticky',
        title: 'Plain Scalar Colon Bracket',
        tone: 'ivory',
        content: plainColonBracketCrossFieldDoc,
        x: 100,
        y: 2520,
        w: 320,
        h: 180,
        zIndex: 53,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_anchor_plain_colon_bracket',
        kind: 'sticky',
        title: 'Anchor Plain Colon Bracket',
        tone: 'ivory',
        content: anchorPlainColonBracketDoc,
        x: 450,
        y: 2520,
        w: 320,
        h: 180,
        zIndex: 54,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_real_anchor_flow_map',
        kind: 'sticky',
        title: 'Real Anchor Flow Mapping',
        tone: 'ivory',
        content: realAnchorFlowMapDoc,
        x: 800,
        y: 2520,
        w: 320,
        h: 180,
        zIndex: 55,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r13Bp = buildSanitizedBlueprint({
      spaceName: '普通标量内冒号括号不跨字段配对回归',
      nodes: r13Nodes,
      wires: [],
    });
    expect(r13Bp.strippedSummary.sanitizedFields).toBe(3);
    const r13Json = JSON.stringify(r13Bp);
    for (const leaked of [
      'DEMO_AFTER_PLAIN_COLON_BRACKET',
      'DEMO_AFTER_ANCHOR_COLON_BRACKET',
      'DEMO_REAL_ANCHOR_FLOW',
    ]) {
      expect(r13Json).not.toContain(leaked);
    }

    expect((r13Bp.nodes.find((n) => n.id === 'sticky_plain_colon_bracket') as StickyNode).content).toBe(
      ['prefix: note:[', 'API Key: [已剥离密钥]', 'region: "]"', 'end: safe]'].join('\n')
    );
    expect((r13Bp.nodes.find((n) => n.id === 'sticky_anchor_plain_colon_bracket') as StickyNode).content).toBe(
      ['prefix: &a note:[', 'API Key: [已剥离密钥]', 'end: safe]'].join('\n')
    );
    expect((r13Bp.nodes.find((n) => n.id === 'sticky_real_anchor_flow_map') as StickyNode).content).toBe(
      'prefix: &cfg {API Key: [已剥离密钥], region: east}'
    );

    const r13RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始普通标量冒号括号导入',
        nodes: r13Nodes,
        wires: [],
      })
    );
    expect(r13RawImport.nodes).toEqual(r13Bp.nodes);

    const r13Second = buildSanitizedBlueprint({
      spaceName: r13RawImport.spaceName,
      nodes: r13RawImport.nodes,
      wires: r13RawImport.wires,
    });
    expect(r13Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r13Second.nodes).toEqual(r13Bp.nodes);

    // 普通 YAML 键内部合法撇号 + 跨行流式标量 / 单行流式映射 / 换行流式值 / 跨行流式锚点与块标量回归
    const apostropheMultilineFlowDoc = [
      "user's settings: {API Key: demo-first",
      '  DEMO_ONLY_TAIL, region: east}',
    ].join('\n');
    expect(Bun.YAML.parse(apostropheMultilineFlowDoc)).toEqual({
      "user's settings": {
        'API Key': 'demo-first DEMO_ONLY_TAIL',
        region: 'east',
      },
    });

    const apostropheSingleFlowDoc = "user's settings: {password: demo, region: east}";
    expect(Bun.YAML.parse(apostropheSingleFlowDoc)).toEqual({
      "user's settings": { password: 'demo', region: 'east' },
    });

    const apostropheNextLineFlowDoc = [
      "user's settings: {API Key:",
      '  DEMO_FLOW_NEXTLINE_SECRET, region: east}',
    ].join('\n');
    expect(Bun.YAML.parse(apostropheNextLineFlowDoc)).toEqual({
      "user's settings": { 'API Key': 'DEMO_FLOW_NEXTLINE_SECRET', region: 'east' },
    });

    const apostropheAnchorMultilineFlowDoc = [
      "user's settings: {cfg: &shared demo-first",
      '  DEMO_ANCHOR_FLOW_TAIL, region: east, password: *shared}',
    ].join('\n');
    expect(Bun.YAML.parse(apostropheAnchorMultilineFlowDoc)).toEqual({
      "user's settings": {
        cfg: 'demo-first DEMO_ANCHOR_FLOW_TAIL',
        region: 'east',
        password: 'demo-first DEMO_ANCHOR_FLOW_TAIL',
      },
    });

    const apostropheSecretKeyBlockDoc = [
      "user's password: |",
      '  DEMO_APOSTROPHE_KEY_BLOCK',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(apostropheSecretKeyBlockDoc)).toEqual({
      "user's password": 'DEMO_APOSTROPHE_KEY_BLOCK\n',
      region: 'east',
    });

    const r14Nodes: StickyNode[] = [
      {
        id: 'sticky_apostrophe_multiline_flow',
        kind: 'sticky',
        title: 'Apostrophe Multiline Flow',
        tone: 'ivory',
        content: apostropheMultilineFlowDoc,
        x: 100,
        y: 2740,
        w: 320,
        h: 180,
        zIndex: 56,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_apostrophe_single_flow',
        kind: 'sticky',
        title: 'Apostrophe Single Flow',
        tone: 'ivory',
        content: apostropheSingleFlowDoc,
        x: 450,
        y: 2740,
        w: 320,
        h: 180,
        zIndex: 57,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_apostrophe_nextline_flow',
        kind: 'sticky',
        title: 'Apostrophe Nextline Flow',
        tone: 'ivory',
        content: apostropheNextLineFlowDoc,
        x: 800,
        y: 2740,
        w: 320,
        h: 180,
        zIndex: 58,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_apostrophe_anchor_flow',
        kind: 'sticky',
        title: 'Apostrophe Anchor Multiline Flow',
        tone: 'ivory',
        content: apostropheAnchorMultilineFlowDoc,
        x: 100,
        y: 2940,
        w: 320,
        h: 180,
        zIndex: 59,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_apostrophe_secret_block',
        kind: 'sticky',
        title: 'Apostrophe Secret Key Block',
        tone: 'ivory',
        content: apostropheSecretKeyBlockDoc,
        x: 450,
        y: 2940,
        w: 320,
        h: 180,
        zIndex: 60,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r14Bp = buildSanitizedBlueprint({
      spaceName: '普通键撇号与跨行流式标量回归',
      nodes: r14Nodes,
      wires: [],
    });
    expect(r14Bp.strippedSummary.sanitizedFields).toBe(5);
    const r14Json = JSON.stringify(r14Bp);
    for (const leaked of [
      'demo-first',
      'DEMO_ONLY_TAIL',
      'DEMO_FLOW_NEXTLINE_SECRET',
      'DEMO_ANCHOR_FLOW_TAIL',
      'DEMO_APOSTROPHE_KEY_BLOCK',
    ]) {
      expect(r14Json).not.toContain(leaked);
    }

    const r14MultiOut = (r14Bp.nodes.find((n) => n.id === 'sticky_apostrophe_multiline_flow') as StickyNode).content;
    expect(r14MultiOut).toBe("user's settings: {API Key: [已剥离密钥], region: east}");
    expect(Bun.YAML.parse(r14MultiOut)).toEqual({
      "user's settings": { 'API Key': ['已剥离密钥'], region: 'east' },
    });

    const r14SingleOut = (r14Bp.nodes.find((n) => n.id === 'sticky_apostrophe_single_flow') as StickyNode).content;
    expect(r14SingleOut).toBe("user's settings: {password: [已剥离密钥], region: east}");
    expect(Bun.YAML.parse(r14SingleOut)).toEqual({
      "user's settings": { password: ['已剥离密钥'], region: 'east' },
    });

    const r14NextOut = (r14Bp.nodes.find((n) => n.id === 'sticky_apostrophe_nextline_flow') as StickyNode).content;
    expect(Bun.YAML.parse(r14NextOut)).toEqual({
      "user's settings": { 'API Key': ['已剥离密钥'], region: 'east' },
    });

    const r14AnchorOut = (r14Bp.nodes.find((n) => n.id === 'sticky_apostrophe_anchor_flow') as StickyNode).content;
    expect(r14AnchorOut).toBe("user's settings: {cfg: [已剥离密钥], region: east, password: [已剥离密钥]}");
    expect(Bun.YAML.parse(r14AnchorOut)).toEqual({
      "user's settings": { cfg: ['已剥离密钥'], region: 'east', password: ['已剥离密钥'] },
    });

    const r14BlockOut = (r14Bp.nodes.find((n) => n.id === 'sticky_apostrophe_secret_block') as StickyNode).content;
    expect(r14BlockOut).toBe(["user's password: [已剥离密钥]", 'region: east'].join('\n'));
    expect(Bun.YAML.parse(r14BlockOut)).toEqual({
      "user's password": ['已剥离密钥'],
      region: 'east',
    });

    const r14RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始撇号与跨行流式标量导入',
        nodes: r14Nodes,
        wires: [],
      })
    );
    expect(r14RawImport.nodes).toEqual(r14Bp.nodes);

    const r14Second = buildSanitizedBlueprint({
      spaceName: r14RawImport.spaceName,
      nodes: r14RawImport.nodes,
      wires: r14RawImport.wires,
    });
    expect(r14Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r14Second.nodes).toEqual(r14Bp.nodes);

    // YAML 节点属性（&anchor / !!str / 组合属性）前缀配引号逗号、流式集合、锚点引用与块标量双向回归
    const flowAnchorQuotedCommaDoc = 'config: {password: &pw "demo,DEMO_ANCHOR_COMMA_TAIL", region: east}';
    expect(Bun.YAML.parse(flowAnchorQuotedCommaDoc)).toEqual({
      config: { password: 'demo,DEMO_ANCHOR_COMMA_TAIL', region: 'east' },
    });

    const flowTagQuotedCommaDoc = 'config: {password: !!str "demo,DEMO_TAG_COMMA_TAIL", region: east}';
    expect(Bun.YAML.parse(flowTagQuotedCommaDoc)).toEqual({
      config: { password: 'demo,DEMO_TAG_COMMA_TAIL', region: 'east' },
    });

    const flowCombinedPropsDoc =
      "config: {password: &pw !!str 'it''s,DEMO_COMBINED_PROPS_TAIL', region: east}";
    expect(Bun.YAML.parse(flowCombinedPropsDoc)).toEqual({
      config: { password: "it's,DEMO_COMBINED_PROPS_TAIL", region: 'east' },
    });

    const flowTagSeqAndAliasDoc = [
      'a: {password: !!seq [demo, DEMO_TAG_SEQ_TAIL], region: east}',
      'b: {settings: &shared !!str "demo,DEMO_ANCHOR_TAG_REF_TAIL", region: west, password: *shared}',
    ].join('\n');
    expect(Bun.YAML.parse(flowTagSeqAndAliasDoc)).toEqual({
      a: { password: ['demo', 'DEMO_TAG_SEQ_TAIL'], region: 'east' },
      b: {
        settings: 'demo,DEMO_ANCHOR_TAG_REF_TAIL',
        region: 'west',
        password: 'demo,DEMO_ANCHOR_TAG_REF_TAIL',
      },
    });

    const blockPropsAndBareBangDoc = [
      'password: !!str "line1',
      'DEMO_BLOCK_TAG_MULTILINE"',
      'API Key: &k |',
      '  DEMO_ANCHOR_BLOCK_SECRET',
      'client_secret: !myBareSecret123',
      'region: east',
    ].join('\n');

    const r15Nodes: StickyNode[] = [
      {
        id: 'sticky_flow_anchor_quoted_comma',
        kind: 'sticky',
        title: 'Flow Anchor Quoted Comma',
        tone: 'ivory',
        content: flowAnchorQuotedCommaDoc,
        x: 100,
        y: 3160,
        w: 320,
        h: 180,
        zIndex: 61,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_flow_tag_quoted_comma',
        kind: 'sticky',
        title: 'Flow Tag Quoted Comma',
        tone: 'ivory',
        content: flowTagQuotedCommaDoc,
        x: 450,
        y: 3160,
        w: 320,
        h: 180,
        zIndex: 62,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_flow_combined_props',
        kind: 'sticky',
        title: 'Flow Combined Props',
        tone: 'ivory',
        content: flowCombinedPropsDoc,
        x: 800,
        y: 3160,
        w: 320,
        h: 180,
        zIndex: 63,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_flow_tag_seq_alias',
        kind: 'sticky',
        title: 'Flow Tag Seq & Alias',
        tone: 'ivory',
        content: flowTagSeqAndAliasDoc,
        x: 100,
        y: 3360,
        w: 320,
        h: 180,
        zIndex: 64,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_block_props_bare_bang',
        kind: 'sticky',
        title: 'Block Props & Bare Bang',
        tone: 'ivory',
        content: blockPropsAndBareBangDoc,
        x: 450,
        y: 3360,
        w: 320,
        h: 180,
        zIndex: 65,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r15Bp = buildSanitizedBlueprint({
      spaceName: 'YAML节点属性前缀脱敏回归',
      nodes: r15Nodes,
      wires: [],
    });
    expect(r15Bp.strippedSummary.sanitizedFields).toBe(5);
    const r15Json = JSON.stringify(r15Bp);
    for (const leaked of [
      'DEMO_ANCHOR_COMMA_TAIL',
      'DEMO_TAG_COMMA_TAIL',
      'DEMO_COMBINED_PROPS_TAIL',
      'DEMO_TAG_SEQ_TAIL',
      'DEMO_ANCHOR_TAG_REF_TAIL',
      'DEMO_BLOCK_TAG_MULTILINE',
      'DEMO_ANCHOR_BLOCK_SECRET',
      'myBareSecret123',
    ]) {
      expect(r15Json).not.toContain(leaked);
    }

    const r15AnchorOut = (r15Bp.nodes.find((n) => n.id === 'sticky_flow_anchor_quoted_comma') as StickyNode).content;
    expect(r15AnchorOut).toBe('config: {password: [已剥离密钥], region: east}');
    expect(Bun.YAML.parse(r15AnchorOut)).toEqual({ config: { password: ['已剥离密钥'], region: 'east' } });

    const r15TagOut = (r15Bp.nodes.find((n) => n.id === 'sticky_flow_tag_quoted_comma') as StickyNode).content;
    expect(r15TagOut).toBe('config: {password: [已剥离密钥], region: east}');
    expect(Bun.YAML.parse(r15TagOut)).toEqual({ config: { password: ['已剥离密钥'], region: 'east' } });

    const r15CombinedOut = (r15Bp.nodes.find((n) => n.id === 'sticky_flow_combined_props') as StickyNode).content;
    expect(r15CombinedOut).toBe('config: {password: [已剥离密钥], region: east}');
    expect(Bun.YAML.parse(r15CombinedOut)).toEqual({ config: { password: ['已剥离密钥'], region: 'east' } });

    const r15SeqAliasOut = (r15Bp.nodes.find((n) => n.id === 'sticky_flow_tag_seq_alias') as StickyNode).content;
    expect(r15SeqAliasOut).toBe(
      [
        'a: {password: [已剥离密钥], region: east}',
        'b: {settings: [已剥离密钥], region: west, password: [已剥离密钥]}',
      ].join('\n')
    );
    expect(Bun.YAML.parse(r15SeqAliasOut)).toEqual({
      a: { password: ['已剥离密钥'], region: 'east' },
      b: { settings: ['已剥离密钥'], region: 'west', password: ['已剥离密钥'] },
    });

    const r15BlockOut = (r15Bp.nodes.find((n) => n.id === 'sticky_block_props_bare_bang') as StickyNode).content;
    expect(r15BlockOut).toBe(
      [
        'password: [已剥离密钥]',
        'API Key: [已剥离密钥]',
        'client_secret: [已剥离密钥]',
        'region: east',
      ].join('\n')
    );

    const r15RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始YAML节点属性前缀导入',
        nodes: r15Nodes,
        wires: [],
      })
    );
    expect(r15RawImport.nodes).toEqual(r15Bp.nodes);

    const r15Second = buildSanitizedBlueprint({
      spaceName: r15RawImport.spaceName,
      nodes: r15RawImport.nodes,
      wires: r15RawImport.wires,
    });
    expect(r15Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r15Second.nodes).toEqual(r15Bp.nodes);

    // 移除敏感锚点后同步消解悬空别名引用（流式 / 块级 / 嵌套 / 共享引用），同时保全无关活跃锚点与引号内字面量
    const flowDanglingAliasDoc =
      'config: {password: &pw "demo,DEMO_ONLY_TAIL", mirror: *pw, region: east}';
    expect(Bun.YAML.parse(flowDanglingAliasDoc)).toEqual({
      config: {
        password: 'demo,DEMO_ONLY_TAIL',
        mirror: 'demo,DEMO_ONLY_TAIL',
        region: 'east',
      },
    });

    const blockDanglingAliasDoc = [
      'password: &pw "demo,DEMO_ONLY_TAIL"',
      'mirror: *pw',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(blockDanglingAliasDoc)).toEqual({
      password: 'demo,DEMO_ONLY_TAIL',
      mirror: 'demo,DEMO_ONLY_TAIL',
      region: 'east',
    });

    const sharedAndNestedAliasDoc = [
      'settings: &shared DEMO_SHARED_MIRROR',
      'password: *shared',
      'mirror: *shared',
      'api_key:',
      '  inner: &deep DEMO_DEEP_ANCHOR',
      'mirror2: *deep',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(sharedAndNestedAliasDoc)).toEqual({
      settings: 'DEMO_SHARED_MIRROR',
      password: 'DEMO_SHARED_MIRROR',
      mirror: 'DEMO_SHARED_MIRROR',
      api_key: { inner: 'DEMO_DEEP_ANCHOR' },
      mirror2: 'DEMO_DEEP_ANCHOR',
      region: 'east',
    });

    const preserveUnrelatedAnchorDoc = [
      'keep: &ok safe_val',
      'password: "literal &ok inside string"',
      'ref: *ok',
      'note: "*pw"',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(preserveUnrelatedAnchorDoc)).toEqual({
      keep: 'safe_val',
      password: 'literal &ok inside string',
      ref: 'safe_val',
      note: '*pw',
      region: 'east',
    });

    const r16Nodes: StickyNode[] = [
      {
        id: 'sticky_flow_dangling_alias',
        kind: 'sticky',
        title: 'Flow Dangling Alias',
        tone: 'ivory',
        content: flowDanglingAliasDoc,
        x: 100,
        y: 3560,
        w: 320,
        h: 180,
        zIndex: 66,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_block_dangling_alias',
        kind: 'sticky',
        title: 'Block Dangling Alias',
        tone: 'ivory',
        content: blockDanglingAliasDoc,
        x: 450,
        y: 3560,
        w: 320,
        h: 180,
        zIndex: 67,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_shared_nested_dangling_alias',
        kind: 'sticky',
        title: 'Shared & Nested Dangling Alias',
        tone: 'ivory',
        content: sharedAndNestedAliasDoc,
        x: 800,
        y: 3560,
        w: 320,
        h: 180,
        zIndex: 68,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_preserve_unrelated_anchor',
        kind: 'sticky',
        title: 'Preserve Unrelated Anchor',
        tone: 'ivory',
        content: preserveUnrelatedAnchorDoc,
        x: 100,
        y: 3760,
        w: 320,
        h: 180,
        zIndex: 69,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r16Bp = buildSanitizedBlueprint({
      spaceName: 'YAML移除锚点悬空别名同步消解回归',
      nodes: r16Nodes,
      wires: [],
    });
    expect(r16Bp.strippedSummary.sanitizedFields).toBe(4);
    const r16Json = JSON.stringify(r16Bp);
    for (const leaked of [
      'DEMO_ONLY_TAIL',
      'DEMO_SHARED_MIRROR',
      'DEMO_DEEP_ANCHOR',
      'literal &ok inside string',
    ]) {
      expect(r16Json).not.toContain(leaked);
    }

    const r16FlowOut = (r16Bp.nodes.find((n) => n.id === 'sticky_flow_dangling_alias') as StickyNode).content;
    expect(r16FlowOut).toBe('config: {password: [已剥离密钥], mirror: [已剥离密钥], region: east}');
    expect(Bun.YAML.parse(r16FlowOut)).toEqual({
      config: { password: ['已剥离密钥'], mirror: ['已剥离密钥'], region: 'east' },
    });

    const r16BlockOut = (r16Bp.nodes.find((n) => n.id === 'sticky_block_dangling_alias') as StickyNode).content;
    expect(r16BlockOut).toBe(['password: [已剥离密钥]', 'mirror: [已剥离密钥]', 'region: east'].join('\n'));
    expect(Bun.YAML.parse(r16BlockOut)).toEqual({
      password: ['已剥离密钥'],
      mirror: ['已剥离密钥'],
      region: 'east',
    });

    const r16SharedOut = (r16Bp.nodes.find((n) => n.id === 'sticky_shared_nested_dangling_alias') as StickyNode).content;
    expect(Bun.YAML.parse(r16SharedOut)).toEqual({
      settings: ['已剥离密钥'],
      password: ['已剥离密钥'],
      mirror: ['已剥离密钥'],
      api_key: ['已剥离密钥'],
      mirror2: ['已剥离密钥'],
      region: 'east',
    });

    const r16PreserveOut = (r16Bp.nodes.find((n) => n.id === 'sticky_preserve_unrelated_anchor') as StickyNode).content;
    expect(r16PreserveOut).toBe(
      ['keep: &ok safe_val', 'password: "[已剥离密钥]"', 'ref: *ok', 'note: "*pw"', 'region: east'].join('\n')
    );
    expect(Bun.YAML.parse(r16PreserveOut)).toEqual({
      keep: 'safe_val',
      password: '[已剥离密钥]',
      ref: 'safe_val',
      note: '*pw',
      region: 'east',
    });

    const r16RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始悬空别名消解导入',
        nodes: r16Nodes,
        wires: [],
      })
    );
    expect(r16RawImport.nodes).toEqual(r16Bp.nodes);

    const r16Second = buildSanitizedBlueprint({
      spaceName: r16RawImport.spaceName,
      nodes: r16RawImport.nodes,
      wires: r16RawImport.wires,
    });
    expect(r16Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r16Second.nodes).toEqual(r16Bp.nodes);

    // 同名 YAML 锚点重定义遮蔽（旧定义之前/被删定义之后/后续新定义之后）与外层锚点级联擦除回归
    const shadowedBlockExactDoc = [
      'previous: &pw old-value',
      'password: &pw demo-new',
      'mirror: *pw',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(shadowedBlockExactDoc)).toEqual({
      previous: 'old-value',
      password: 'demo-new',
      mirror: 'demo-new',
      region: 'east',
    });

    const shadowedBlockThreeEpochDoc = [
      'previous: &pw old-value',
      'first: *pw',
      'password: &pw demo-new',
      'mirror: *pw',
      'later: &pw safe-later',
      'after: *pw',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(shadowedBlockThreeEpochDoc)).toEqual({
      previous: 'old-value',
      first: 'old-value',
      password: 'demo-new',
      mirror: 'demo-new',
      later: 'safe-later',
      after: 'safe-later',
      region: 'east',
    });

    const shadowedFlowThreeEpochDoc =
      '{previous: &pw old-value, first: *pw, password: &pw demo-new, mirror: *pw, later: &pw safe-later, after: *pw, region: east}';
    expect(Bun.YAML.parse(shadowedFlowThreeEpochDoc)).toEqual({
      previous: 'old-value',
      first: 'old-value',
      password: 'demo-new',
      mirror: 'demo-new',
      later: 'safe-later',
      after: 'safe-later',
      region: 'east',
    });

    const shadowedCascadedOuterAnchorDoc = [
      'previous: &pw old-value',
      'first: *pw',
      'outer: &a',
      '  password: &pw demo-nested-new',
      'mirror: *pw',
      'api_key: *a',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(shadowedCascadedOuterAnchorDoc)).toEqual({
      previous: 'old-value',
      first: 'old-value',
      outer: { password: 'demo-nested-new' },
      mirror: 'demo-nested-new',
      api_key: { password: 'demo-nested-new' },
      region: 'east',
    });

    const r17Nodes: StickyNode[] = [
      {
        id: 'sticky_shadow_block_exact',
        kind: 'sticky',
        title: 'Shadowed Anchor Block Exact',
        tone: 'ivory',
        content: shadowedBlockExactDoc,
        x: 100,
        y: 3960,
        w: 320,
        h: 180,
        zIndex: 70,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_shadow_block_3epoch',
        kind: 'sticky',
        title: 'Shadowed Anchor Block 3-Epoch',
        tone: 'ivory',
        content: shadowedBlockThreeEpochDoc,
        x: 450,
        y: 3960,
        w: 320,
        h: 180,
        zIndex: 71,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_shadow_flow_3epoch',
        kind: 'sticky',
        title: 'Shadowed Anchor Flow 3-Epoch',
        tone: 'ivory',
        content: shadowedFlowThreeEpochDoc,
        x: 800,
        y: 3960,
        w: 320,
        h: 180,
        zIndex: 72,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_shadow_cascaded_outer',
        kind: 'sticky',
        title: 'Shadowed Anchor Cascaded Outer',
        tone: 'ivory',
        content: shadowedCascadedOuterAnchorDoc,
        x: 100,
        y: 4160,
        w: 320,
        h: 180,
        zIndex: 73,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r17Bp = buildSanitizedBlueprint({
      spaceName: 'YAML同名锚点重定义遮蔽位置追踪回归',
      nodes: r17Nodes,
      wires: [],
    });
    expect(r17Bp.strippedSummary.sanitizedFields).toBe(4);
    const r17Json = JSON.stringify(r17Bp);
    for (const leaked of ['demo-new', 'demo-nested-new', '__BJRM_']) {
      expect(r17Json).not.toContain(leaked);
    }

    const r17ExactOut = (r17Bp.nodes.find((n) => n.id === 'sticky_shadow_block_exact') as StickyNode).content;
    expect(r17ExactOut).toBe(
      ['previous: &pw old-value', 'password: [已剥离密钥]', 'mirror: [已剥离密钥]', 'region: east'].join('\n')
    );
    expect(Bun.YAML.parse(r17ExactOut)).toEqual({
      previous: 'old-value',
      password: ['已剥离密钥'],
      mirror: ['已剥离密钥'],
      region: 'east',
    });

    const r17Block3Out = (r17Bp.nodes.find((n) => n.id === 'sticky_shadow_block_3epoch') as StickyNode).content;
    expect(Bun.YAML.parse(r17Block3Out)).toEqual({
      previous: 'old-value',
      first: 'old-value',
      password: ['已剥离密钥'],
      mirror: ['已剥离密钥'],
      later: 'safe-later',
      after: 'safe-later',
      region: 'east',
    });

    const r17Flow3Out = (r17Bp.nodes.find((n) => n.id === 'sticky_shadow_flow_3epoch') as StickyNode).content;
    expect(Bun.YAML.parse(r17Flow3Out)).toEqual({
      previous: 'old-value',
      first: 'old-value',
      password: ['已剥离密钥'],
      mirror: ['已剥离密钥'],
      later: 'safe-later',
      after: 'safe-later',
      region: 'east',
    });

    const r17CascadeOut = (r17Bp.nodes.find((n) => n.id === 'sticky_shadow_cascaded_outer') as StickyNode).content;
    expect(Bun.YAML.parse(r17CascadeOut)).toEqual({
      previous: 'old-value',
      first: 'old-value',
      outer: ['已剥离密钥'],
      mirror: ['已剥离密钥'],
      api_key: ['已剥离密钥'],
      region: 'east',
    });

    const r17RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始同名锚点遮蔽导入',
        nodes: r17Nodes,
        wires: [],
      })
    );
    expect(r17RawImport.nodes).toEqual(r17Bp.nodes);

    const r17Second = buildSanitizedBlueprint({
      spaceName: r17RawImport.spaceName,
      nodes: r17RawImport.nodes,
      wires: r17RawImport.wires,
    });
    expect(r17Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r17Second.nodes).toEqual(r17Bp.nodes);

    // 反向别名位置敏感解析回归：仅擦除敏感别名之前最近的有效同名锚点，保全前后非敏感同名锚点及其引用
    const backwardExactDoc = [
      'previous: &x public-first',
      'first: *x',
      'current: &x DEMO_SECRET',
      'password: *x',
      'later: &x public-last',
      'after: *x',
    ].join('\n');
    expect(Bun.YAML.parse(backwardExactDoc)).toEqual({
      previous: 'public-first',
      first: 'public-first',
      current: 'DEMO_SECRET',
      password: 'DEMO_SECRET',
      later: 'public-last',
      after: 'public-last',
    });

    const backwardWithMirrorDoc = [
      'previous: &x public-first',
      'first: *x',
      'current: &x DEMO_SECRET_WITH_MIRROR',
      'password: *x',
      'mirror: *x',
      'later: &x public-last',
      'after: *x',
    ].join('\n');
    expect(Bun.YAML.parse(backwardWithMirrorDoc)).toEqual({
      previous: 'public-first',
      first: 'public-first',
      current: 'DEMO_SECRET_WITH_MIRROR',
      password: 'DEMO_SECRET_WITH_MIRROR',
      mirror: 'DEMO_SECRET_WITH_MIRROR',
      later: 'public-last',
      after: 'public-last',
    });

    const backwardTransitiveShadowDoc = [
      'old: &a public-old',
      'real: &a DEMO_CHAIN_MIDDLE_SECRET',
      'mid: &b [*a]',
      'newer: &a public-new',
      'password: *b',
      'after: *a',
    ].join('\n');
    expect(Bun.YAML.parse(backwardTransitiveShadowDoc)).toEqual({
      old: 'public-old',
      real: 'DEMO_CHAIN_MIDDLE_SECRET',
      mid: ['DEMO_CHAIN_MIDDLE_SECRET'],
      newer: 'public-new',
      password: ['DEMO_CHAIN_MIDDLE_SECRET'],
      after: 'public-new',
    });

    const backwardFlowShadowDoc =
      '{previous: &x public-first, first: *x, current: &x DEMO_FLOW_MIDDLE_SECRET, password: *x, mirror: *x, later: &x public-last, after: *x}';
    expect(Bun.YAML.parse(backwardFlowShadowDoc)).toEqual({
      previous: 'public-first',
      first: 'public-first',
      current: 'DEMO_FLOW_MIDDLE_SECRET',
      password: 'DEMO_FLOW_MIDDLE_SECRET',
      mirror: 'DEMO_FLOW_MIDDLE_SECRET',
      later: 'public-last',
      after: 'public-last',
    });

    const quotedLiteralStarDoc = [
      'previous: &x public-first',
      'password: "literal *x inside quotes"',
      'first: *x',
    ].join('\n');
    expect(Bun.YAML.parse(quotedLiteralStarDoc)).toEqual({
      previous: 'public-first',
      password: 'literal *x inside quotes',
      first: 'public-first',
    });

    const r18Nodes: StickyNode[] = [
      {
        id: 'sticky_backward_exact',
        kind: 'sticky',
        title: 'Backward Shadow Exact',
        tone: 'ivory',
        content: backwardExactDoc,
        x: 100,
        y: 4360,
        w: 320,
        h: 180,
        zIndex: 74,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_backward_mirror',
        kind: 'sticky',
        title: 'Backward Shadow With Mirror',
        tone: 'ivory',
        content: backwardWithMirrorDoc,
        x: 450,
        y: 4360,
        w: 320,
        h: 180,
        zIndex: 75,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_backward_transitive',
        kind: 'sticky',
        title: 'Backward Transitive Shadow',
        tone: 'ivory',
        content: backwardTransitiveShadowDoc,
        x: 800,
        y: 4360,
        w: 320,
        h: 180,
        zIndex: 76,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_backward_flow',
        kind: 'sticky',
        title: 'Backward Flow Shadow',
        tone: 'ivory',
        content: backwardFlowShadowDoc,
        x: 100,
        y: 4560,
        w: 320,
        h: 180,
        zIndex: 77,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_quoted_literal_star',
        kind: 'sticky',
        title: 'Quoted Literal Star',
        tone: 'ivory',
        content: quotedLiteralStarDoc,
        x: 450,
        y: 4560,
        w: 320,
        h: 180,
        zIndex: 78,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r18Bp = buildSanitizedBlueprint({
      spaceName: 'YAML反向别名位置敏感解析回归',
      nodes: r18Nodes,
      wires: [],
    });
    expect(r18Bp.strippedSummary.sanitizedFields).toBe(5);
    const r18Json = JSON.stringify(r18Bp);
    for (const leaked of [
      'DEMO_SECRET',
      'DEMO_SECRET_WITH_MIRROR',
      'DEMO_CHAIN_MIDDLE_SECRET',
      'DEMO_FLOW_MIDDLE_SECRET',
      'literal *x inside quotes',
      '__BJREF_',
      '__BJRM_',
    ]) {
      expect(r18Json).not.toContain(leaked);
    }

    const r18ExactOut = (r18Bp.nodes.find((n) => n.id === 'sticky_backward_exact') as StickyNode).content;
    expect(r18ExactOut).toBe(
      [
        'previous: &x public-first',
        'first: *x',
        'current: [已剥离密钥]',
        'password: [已剥离密钥]',
        'later: &x public-last',
        'after: *x',
      ].join('\n')
    );
    expect(Bun.YAML.parse(r18ExactOut)).toEqual({
      previous: 'public-first',
      first: 'public-first',
      current: ['已剥离密钥'],
      password: ['已剥离密钥'],
      later: 'public-last',
      after: 'public-last',
    });

    const r18MirrorOut = (r18Bp.nodes.find((n) => n.id === 'sticky_backward_mirror') as StickyNode).content;
    expect(Bun.YAML.parse(r18MirrorOut)).toEqual({
      previous: 'public-first',
      first: 'public-first',
      current: ['已剥离密钥'],
      password: ['已剥离密钥'],
      mirror: ['已剥离密钥'],
      later: 'public-last',
      after: 'public-last',
    });

    const r18TransitiveOut = (r18Bp.nodes.find((n) => n.id === 'sticky_backward_transitive') as StickyNode).content;
    expect(Bun.YAML.parse(r18TransitiveOut)).toEqual({
      old: 'public-old',
      real: ['已剥离密钥'],
      mid: ['已剥离密钥'],
      newer: 'public-new',
      password: ['已剥离密钥'],
      after: 'public-new',
    });

    const r18FlowOut = (r18Bp.nodes.find((n) => n.id === 'sticky_backward_flow') as StickyNode).content;
    expect(Bun.YAML.parse(r18FlowOut)).toEqual({
      previous: 'public-first',
      first: 'public-first',
      current: ['已剥离密钥'],
      password: ['已剥离密钥'],
      mirror: ['已剥离密钥'],
      later: 'public-last',
      after: 'public-last',
    });

    const r18QuotedStarOut = (r18Bp.nodes.find((n) => n.id === 'sticky_quoted_literal_star') as StickyNode).content;
    expect(r18QuotedStarOut).toBe(
      ['previous: &x public-first', 'password: "[已剥离密钥]"', 'first: *x'].join('\n')
    );
    expect(Bun.YAML.parse(r18QuotedStarOut)).toEqual({
      previous: 'public-first',
      password: '[已剥离密钥]',
      first: 'public-first',
    });

    const r18RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始反向别名位置敏感导入',
        nodes: r18Nodes,
        wires: [],
      })
    );
    expect(r18RawImport.nodes).toEqual(r18Bp.nodes);

    const r18Second = buildSanitizedBlueprint({
      spaceName: r18RawImport.spaceName,
      nodes: r18RawImport.nodes,
      wires: r18RawImport.wires,
    });
    expect(r18Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r18Second.nodes).toEqual(r18Bp.nodes);

    // 普通文本字面 &x / *x 不得冒充 YAML 锚点/别名 + 超过 512 组（513 组）锚点引用完整无截断脱敏回归
    const literalAmpInPlainScalarDoc = [
      'source: &x DEMO_SECRET_REAL',
      'note: use &x for examples',
      'password: *x',
    ].join('\n');
    expect(Bun.YAML.parse(literalAmpInPlainScalarDoc)).toEqual({
      source: 'DEMO_SECRET_REAL',
      note: 'use &x for examples',
      password: 'DEMO_SECRET_REAL',
    });

    const literalAmpAndStarDoc = [
      'flow_ex: {source: &fx DEMO_FLOW_AMP, note: use &fx for examples, password: *fx}',
      'password: &pw DEMO_SHADOW_AMP',
      'note: use &pw and *pw for examples',
      'mirror: *pw',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(literalAmpAndStarDoc)).toEqual({
      flow_ex: { source: 'DEMO_FLOW_AMP', note: 'use &fx for examples', password: 'DEMO_FLOW_AMP' },
      password: 'DEMO_SHADOW_AMP',
      note: 'use &pw and *pw for examples',
      mirror: 'DEMO_SHADOW_AMP',
      region: 'east',
    });

    const nestedOverlapAnchorsDoc = [
      'secret_c: &c DEMO_NESTED_OVERLAP_C',
      'outer: &a',
      '  mid: &b [*c]',
      'password1: *a',
      'password2: *b',
      'region: east',
    ].join('\n');
    expect(Bun.YAML.parse(nestedOverlapAnchorsDoc)).toEqual({
      secret_c: 'DEMO_NESTED_OVERLAP_C',
      outer: { mid: ['DEMO_NESTED_OVERLAP_C'] },
      password1: { mid: ['DEMO_NESTED_OVERLAP_C'] },
      password2: ['DEMO_NESTED_OVERLAP_C'],
      region: 'east',
    });

    const manyAliasLines: string[] = [];
    for (let idx = 0; idx < 513; idx += 1) {
      manyAliasLines.push(`source${idx}: &a${idx} DEMO_VALUE_${idx}`);
      manyAliasLines.push(`password${idx}: *a${idx}`);
    }
    manyAliasLines.push('region: east');
    const manyAlias513Doc = manyAliasLines.join('\n');
    const parsed513Raw = Bun.YAML.parse(manyAlias513Doc) as Record<string, unknown>;
    expect(parsed513Raw.password0).toBe('DEMO_VALUE_0');
    expect(parsed513Raw.password511).toBe('DEMO_VALUE_511');
    expect(parsed513Raw.password512).toBe('DEMO_VALUE_512');

    const r19Nodes: StickyNode[] = [
      {
        id: 'sticky_literal_amp_plain',
        kind: 'sticky',
        title: 'Literal Amp In Plain Scalar',
        tone: 'ivory',
        content: literalAmpInPlainScalarDoc,
        x: 100,
        y: 4760,
        w: 320,
        h: 180,
        zIndex: 79,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_literal_amp_and_star',
        kind: 'sticky',
        title: 'Literal Amp And Star',
        tone: 'ivory',
        content: literalAmpAndStarDoc,
        x: 450,
        y: 4760,
        w: 320,
        h: 180,
        zIndex: 80,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_nested_overlap_anchors',
        kind: 'sticky',
        title: 'Nested Overlap Anchors',
        tone: 'ivory',
        content: nestedOverlapAnchorsDoc,
        x: 800,
        y: 4760,
        w: 320,
        h: 180,
        zIndex: 81,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sticky_many_alias_513',
        kind: 'sticky',
        title: '513 YAML Anchor Alias Pairs',
        tone: 'ivory',
        content: manyAlias513Doc,
        x: 100,
        y: 4960,
        w: 320,
        h: 180,
        zIndex: 82,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const r19Bp = buildSanitizedBlueprint({
      spaceName: '字面&x防冒充与513组锚点引用无上限回归',
      nodes: r19Nodes,
      wires: [],
    });
    expect(r19Bp.strippedSummary.sanitizedFields).toBe(4);
    const r19Json = JSON.stringify(r19Bp);
    for (const leaked of [
      'DEMO_SECRET_REAL',
      'DEMO_FLOW_AMP',
      'DEMO_SHADOW_AMP',
      'DEMO_NESTED_OVERLAP_C',
      'DEMO_VALUE_',
      '__BJREF_',
      '__BJRM_',
    ]) {
      expect(r19Json).not.toContain(leaked);
    }

    const r19AmpOut = (r19Bp.nodes.find((n) => n.id === 'sticky_literal_amp_plain') as StickyNode).content;
    expect(r19AmpOut).toBe(['source: [已剥离密钥]', 'note: use &x for examples', 'password: [已剥离密钥]'].join('\n'));
    expect(Bun.YAML.parse(r19AmpOut)).toEqual({
      source: ['已剥离密钥'],
      note: 'use &x for examples',
      password: ['已剥离密钥'],
    });

    const r19AmpStarOut = (r19Bp.nodes.find((n) => n.id === 'sticky_literal_amp_and_star') as StickyNode).content;
    expect(r19AmpStarOut).toBe(
      [
        'flow_ex: {source: [已剥离密钥], note: use &fx for examples, password: [已剥离密钥]}',
        'password: [已剥离密钥]',
        'note: use &pw and *pw for examples',
        'mirror: [已剥离密钥]',
        'region: east',
      ].join('\n')
    );
    expect(Bun.YAML.parse(r19AmpStarOut)).toEqual({
      flow_ex: { source: ['已剥离密钥'], note: 'use &fx for examples', password: ['已剥离密钥'] },
      password: ['已剥离密钥'],
      note: 'use &pw and *pw for examples',
      mirror: ['已剥离密钥'],
      region: 'east',
    });

    const r19OverlapOut = (r19Bp.nodes.find((n) => n.id === 'sticky_nested_overlap_anchors') as StickyNode).content;
    expect(Bun.YAML.parse(r19OverlapOut)).toEqual({
      secret_c: ['已剥离密钥'],
      outer: ['已剥离密钥'],
      password1: ['已剥离密钥'],
      password2: ['已剥离密钥'],
      region: 'east',
    });

    const r19ManyOut = (r19Bp.nodes.find((n) => n.id === 'sticky_many_alias_513') as StickyNode).content;
    const parsed513Out = Bun.YAML.parse(r19ManyOut) as Record<string, unknown>;
    expect(parsed513Out.source0).toEqual(['已剥离密钥']);
    expect(parsed513Out.password0).toEqual(['已剥离密钥']);
    expect(parsed513Out.source511).toEqual(['已剥离密钥']);
    expect(parsed513Out.password511).toEqual(['已剥离密钥']);
    expect(parsed513Out.source512).toEqual(['已剥离密钥']);
    expect(parsed513Out.password512).toEqual(['已剥离密钥']);
    expect(parsed513Out.region).toBe('east');

    const r19RawImport = parseBlueprintJson(
      JSON.stringify({
        format: 'baijing.blueprint.v1',
        exportedAt: now,
        spaceName: '原始字面&x与513组锚点导入',
        nodes: r19Nodes,
        wires: [],
      })
    );
    expect(r19RawImport.nodes).toEqual(r19Bp.nodes);

    const r19Second = buildSanitizedBlueprint({
      spaceName: r19RawImport.spaceName,
      nodes: r19RawImport.nodes,
      wires: r19RawImport.wires,
    });
    expect(r19Second.strippedSummary.sanitizedFields).toBe(0);
    expect(r19Second.nodes).toEqual(r19Bp.nodes);
  });

  test('@点我微调 越界序号删除或未命中关键词删除时明确报错且清单保持原样，不落入兜底新增', () => {
    const now = new Date().toISOString();
    const singleItemWidget: LiveWidgetNode = {
      id: 'widget_single',
      kind: 'live_widget',
      widgetKind: 'rhythm',
      title: '每日推进复盘',
      badgeLabel: '活组件',
      chartStyle: 'bars',
      items: [{ id: 'i1', text: '仅此一项核心任务', done: false }],
      bars: [20, 30, 40, 50, 45, 55, 22],
      growState: 'ready',
      x: 300,
      y: 220,
      w: 316,
      h: 262,
      zIndex: 10,
      createdAt: now,
      updatedAt: now,
    };

    const outOfRange = applyPointTweakToWidget(singleItemWidget, '删除第9项');
    expect(outOfRange.rejected).toBe(true);
    expect(outOfRange.error).toContain('第 9 项不存在');
    expect(outOfRange.patch.items).toBeUndefined();

    const zeroIndex = applyPointTweakToWidget(singleItemWidget, '移除第0项');
    expect(zeroIndex.rejected).toBe(true);
    expect(zeroIndex.error).toContain('无效');
    expect(zeroIndex.patch.items).toBeUndefined();

    const decimalIndex = applyPointTweakToWidget(singleItemWidget, '删除第1.5项');
    expect(decimalIndex.rejected).toBe(true);
    expect(decimalIndex.error).toContain('1.5');
    expect(decimalIndex.patch.items).toBeUndefined();

    const negativeIndex = applyPointTweakToWidget(singleItemWidget, '删除第-1项');
    expect(negativeIndex.rejected).toBe(true);
    expect(negativeIndex.patch.items).toBeUndefined();

    const missingKeyword = applyPointTweakToWidget(singleItemWidget, '删除「并不存在的条目」');
    expect(missingKeyword.rejected).toBe(true);
    expect(missingKeyword.error).toContain('未找到');
    expect(missingKeyword.patch.items).toBeUndefined();

    // 正常序号删除仍可准确生效
    const validRemove = applyPointTweakToWidget(singleItemWidget, '删除第1项');
    expect(validRemove.rejected).toBeUndefined();
    expect(validRemove.patch.items?.length).toBe(0);

    // 默认便签标题「灵感便签」不被 extractNamedTitle 误当作组件标题
    const draftFromGenericSticky = inferWidgetDraftFromContext({
      prompt: '把「灵感便签」长成一个本地可交互的每日复盘小工具',
    });
    expect(draftFromGenericSticky.title).toBe('每日推进复盘');
  });
});
