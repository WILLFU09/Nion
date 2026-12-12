import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_SPACE_ID,
  buildSanitizedBlueprint,
  createDefaultSpace,
  createSpaceRecord,
  getChildSpaces,
  getSpaceBreadcrumbChain,
  normalizeSpacesList,
  parseBlueprintJson,
  summarizeSubCanvasNodes,
  type CanvasSpace,
} from '../grow/ui/src/lib/spaces';
import {
  getNodeKindLabel,
  normalizeCanvasNode,
  type CanvasNode,
  type CanvasWire,
  type LiveWidgetNode,
  type MemoryCardNode,
  type PortalCanvasNode,
  type SessionCanvasNode,
  type StickyNode,
} from '../grow/ui/src/canvas/types';
import {
  buildDelegatePromptFromWires,
  buildWiredContextForSession,
  summarizeWiredContext,
} from '../grow/ui/src/canvas/wireRouter';

describe('纵向嵌套多重子画布传送门（Sub-Canvas Portal）回归测试', () => {
  test('多级 parentSpaceId 面包屑祖先链、直接子画布查询与历史记录向后兼容', () => {
    const main = createDefaultSpace();
    const lateral = createSpaceRecord('平行调研空间');
    const subL1 = createSpaceRecord('架构设计子画布', { parentSpaceId: main.id });
    const subL2 = createSpaceRecord('网关鉴权孙画布', { parentSpaceId: subL1.id });
    const subL3 = createSpaceRecord('令牌轮换深层画布', { parentSpaceId: subL2.id });

    const spaces = normalizeSpacesList([main, lateral, subL1, subL2, subL3]);

    // 历史顶层空间与新建平行空间不携带多余的 parentSpaceId 字段
    const normalizedMain = spaces.find((s) => s.id === DEFAULT_SPACE_ID)!;
    const normalizedLateral = spaces.find((s) => s.id === lateral.id)!;
    expect(Object.hasOwn(normalizedMain, 'parentSpaceId')).toBe(false);
    expect(Object.hasOwn(normalizedLateral, 'parentSpaceId')).toBe(false);

    // 纵向祖先链严格从顶层根空间排列到当前激活子画布
    expect(getSpaceBreadcrumbChain(spaces, main.id).map((s) => s.id)).toEqual([main.id]);
    expect(getSpaceBreadcrumbChain(spaces, lateral.id).map((s) => s.id)).toEqual([lateral.id]);
    expect(getSpaceBreadcrumbChain(spaces, subL1.id).map((s) => s.id)).toEqual([
      main.id,
      subL1.id,
    ]);
    expect(getSpaceBreadcrumbChain(spaces, subL3.id).map((s) => s.id)).toEqual([
      main.id,
      subL1.id,
      subL2.id,
      subL3.id,
    ]);

    // getChildSpaces 仅返回当前空间的直接子画布，不混入孙级或平行空间
    expect(getChildSpaces(spaces, main.id).map((s) => s.id)).toEqual([subL1.id]);
    expect(getChildSpaces(spaces, subL1.id).map((s) => s.id)).toEqual([subL2.id]);
    expect(getChildSpaces(spaces, lateral.id)).toEqual([]);
  });

  test('孤儿父 ID 与自指环 / 二元环 / 三元闭环防环归一化安全兜底', () => {
    const main = createDefaultSpace();
    const orphanChild = {
      ...createSpaceRecord('父空间已删的孤儿画布'),
      parentSpaceId: 'sp_deleted_parent_999',
    };
    const selfLoop = createSpaceRecord('自指环空间');
    selfLoop.parentSpaceId = selfLoop.id;

    const cycleA = createSpaceRecord('二元环 A');
    const cycleB = createSpaceRecord('二元环 B');
    cycleA.parentSpaceId = cycleB.id;
    cycleB.parentSpaceId = cycleA.id;

    const tri1 = createSpaceRecord('三元环 1');
    const tri2 = createSpaceRecord('三元环 2');
    const tri3 = createSpaceRecord('三元环 3');
    tri1.parentSpaceId = tri3.id;
    tri2.parentSpaceId = tri1.id;
    tri3.parentSpaceId = tri2.id;

    const validChild = createSpaceRecord('正常子画布', { parentSpaceId: main.id });

    const normalized = normalizeSpacesList([
      main,
      orphanChild,
      selfLoop,
      cycleA,
      cycleB,
      tri1,
      tri2,
      tri3,
      validChild,
    ]);

    const byId = new Map(normalized.map((s) => [s.id, s]));
    expect(byId.get(orphanChild.id)?.parentSpaceId).toBeUndefined();
    expect(byId.get(selfLoop.id)?.parentSpaceId).toBeUndefined();
    expect(byId.get(cycleA.id)?.parentSpaceId).toBeUndefined();
    expect(byId.get(cycleB.id)?.parentSpaceId).toBeUndefined();
    expect(byId.get(tri1.id)?.parentSpaceId).toBeUndefined();
    expect(byId.get(tri2.id)?.parentSpaceId).toBeUndefined();
    expect(byId.get(tri3.id)?.parentSpaceId).toBeUndefined();
    expect(byId.get(validChild.id)?.parentSpaceId).toBe(main.id);

    // 即使直接向 getSpaceBreadcrumbChain 传入未经归一化的恶意闭环数组，也必须有界终止不死循环
    const rawCyclicList: CanvasSpace[] = [main, cycleA, cycleB];
    const chain = getSpaceBreadcrumbChain(rawCyclicList, cycleA.id);
    expect(chain.length).toBeLessThanOrEqual(2);
    expect(chain[chain.length - 1]?.id).toBe(cycleA.id);
  });

  test('PortalCanvasNode 归一化校验、子画布微缩摘要提炼与父子画布连线 wiredContext 透传', () => {
    expect(getNodeKindLabel('portal')).toBe('子画布');

    // 缺少 targetSpaceId 的损坏 portal 节点必须被拒绝
    expect(
      normalizeCanvasNode({
        id: 'portal_bad',
        kind: 'portal',
        title: '损坏传送门',
        targetSpaceId: '   ',
        x: 0,
        y: 0,
        w: 320,
        h: 220,
      })
    ).toBeNull();

    const now = '2026-12-11T00:00:00.000Z';
    const subSpace = createSpaceRecord('支付核心子画布', { parentSpaceId: DEFAULT_SPACE_ID });

    // 验证子画布内部节点摘要提炼（自动排除背景 island 容器，统计真实内容卡片）
    const emptyDigest = summarizeSubCanvasNodes([]);
    expect(emptyDigest.childCount).toBe(0);
    expect(emptyDigest.previewTitles).toEqual([]);
    expect(emptyDigest.summary).toContain('空白子画布');

    const innerSticky: StickyNode = {
      id: 'st_1',
      kind: 'sticky',
      title: '幂等对账要点',
      content: '回调验签 + 唯一流水号防重放',
      tone: 'ivory',
      x: 100,
      y: 100,
      w: 300,
      h: 180,
      zIndex: 10,
      createdAt: now,
      updatedAt: now,
    };
    const innerWidget: LiveWidgetNode = {
      id: 'lw_1',
      kind: 'live_widget',
      widgetKind: 'kanban',
      title: '清结算推进',
      badgeLabel: '活组件',
      items: [
        { id: 'i1', text: '接口契约评审', done: true, stage: 'done' },
        { id: 'i2', text: '沙箱联调压测', done: false, stage: 'doing' },
      ],
      x: 440,
      y: 100,
      w: 320,
      h: 220,
      zIndex: 11,
      createdAt: now,
      updatedAt: now,
    };
    const bgIsland: CanvasNode = {
      id: 'isl_1',
      kind: 'island',
      title: '分组框',
      childIds: ['st_1', 'lw_1'],
      x: 60,
      y: 60,
      w: 740,
      h: 320,
      zIndex: 1,
      createdAt: now,
      updatedAt: now,
    };

    const digest = summarizeSubCanvasNodes([bgIsland, innerSticky, innerWidget]);
    expect(digest.childCount).toBe(2);
    expect(digest.previewTitles).toEqual(['便签「幂等对账要点」', '活组件「清结算推进」']);
    expect(digest.summary).toContain('回调验签');
    expect(digest.summary).toContain('1/2 完成');

    const portalNode = normalizeCanvasNode({
      id: 'portal_pay',
      kind: 'portal',
      title: subSpace.name,
      targetSpaceId: subSpace.id,
      targetScopeKey: subSpace.scopeKey,
      summary: digest.summary,
      childCount: digest.childCount,
      previewTitles: digest.previewTitles,
      x: 160,
      y: 180,
      w: 340,
      h: 232,
      zIndex: 12,
      createdAt: now,
      updatedAt: now,
    }) as PortalCanvasNode | null;

    expect(portalNode).not.toBeNull();
    expect(portalNode!.kind).toBe('portal');

    // 第二个未显式写入 targetScopeKey 的传送门应自动按 targetSpaceId 推导 space:<id> 作用域
    const fallbackScopePortal: PortalCanvasNode = {
      id: 'portal_risk',
      kind: 'portal',
      title: '风控规则子画布',
      targetSpaceId: 'sp_risk_engine_01',
      summary: '包含实时黑名单与频控策略',
      childCount: 4,
      x: 160,
      y: 460,
      w: 340,
      h: 232,
      zIndex: 13,
      createdAt: now,
      updatedAt: now,
    };

    const parentSession: SessionCanvasNode = {
      id: 'sess_parent',
      kind: 'session',
      title: '唯一主脑架构评审',
      sessionId: 's_main_review',
      displayMode: 'card',
      x: 620,
      y: 220,
      w: 440,
      h: 380,
      zIndex: 14,
      createdAt: now,
      updatedAt: now,
    };

    const wires: CanvasWire[] = [
      { id: 'w_portal_1', fromNodeId: portalNode!.id, toNodeId: parentSession.id, kind: 'context' },
      { id: 'w_portal_2', fromNodeId: fallbackScopePortal.id, toNodeId: parentSession.id, kind: 'delegate' },
    ];

    const wiredCtx = buildWiredContextForSession(
      parentSession.id,
      [portalNode!, fallbackScopePortal, parentSession],
      wires
    );

    expect(wiredCtx.nodes.map((n) => n.id)).toEqual(['portal_pay', 'portal_risk']);
    expect(wiredCtx.nodes[0]?.kind).toBe('portal');
    expect(wiredCtx.nodes[0]?.summary).toContain('内部共 2 个节点');
    expect(wiredCtx.nodes[0]?.summary).toContain(subSpace.scopeKey);
    expect(wiredCtx.nodes[0]?.summary).toContain('幂等对账要点');
    expect(wiredCtx.scopeKeys).toEqual([subSpace.scopeKey, 'space:sp_risk_engine_01']);

    const badgeSummary = summarizeWiredContext(wiredCtx);
    expect(badgeSummary).toEqual({
      nodeCount: 2,
      scopeCount: 2,
      badgeText: '已连 2 项',
    });

    const delegatePrompt = buildDelegatePromptFromWires([portalNode!, fallbackScopePortal]);
    expect(delegatePrompt).toContain(subSpace.name);
    expect(delegatePrompt).toContain(`关联子空间作用域：${subSpace.scopeKey}`);
    expect(delegatePrompt).toContain('space:sp_risk_engine_01');
  });

  test('脱敏蓝图导出与导入往返完整保留 portal 节点及连线，并自动剥离本地作用域与敏感密钥', () => {
    const now = '2026-12-11T00:00:00.000Z';
    const leakedOpenAiKey = `sk-proj-${'A1b2C3d4E5f6'.repeat(4)}`;

    const portalWithSecret: PortalCanvasNode = {
      id: 'portal_export_1',
      kind: 'portal',
      title: '外部集成子画布',
      targetSpaceId: 'sp_ext_integration',
      targetScopeKey: 'space:sp_ext_integration',
      summary: `对接网关草案，临时测试 api_key=${leakedOpenAiKey} 请勿外传`,
      childCount: 5,
      previewTitles: ['Webhook 接收器', `Authorization: Bearer ${leakedOpenAiKey}`],
      x: 220,
      y: 180,
      w: 340,
      h: 232,
      zIndex: 12,
      createdAt: now,
      updatedAt: now,
    };

    const sessionNode: SessionCanvasNode = {
      id: 'sess_export_1',
      kind: 'session',
      title: '主脑总控会话',
      sessionId: 'private_local_session_id_should_be_cleared',
      displayMode: 'card',
      messageCount: 18,
      lastPreview: '个人历史对话预览不应随蓝图泄露',
      x: 680,
      y: 180,
      w: 420,
      h: 360,
      zIndex: 15,
      createdAt: now,
      updatedAt: now,
    };

    const memoryCard: MemoryCardNode = {
      id: 'mem_private_1',
      kind: 'memory_card',
      title: '私人偏好记忆',
      content: '仅保存在本地五层记忆库',
      scopeType: 'space',
      scopeKey: 'space:main',
      x: 220,
      y: 480,
      w: 300,
      h: 160,
      zIndex: 16,
      createdAt: now,
      updatedAt: now,
    };

    const wires: CanvasWire[] = [
      {
        id: 'wire_portal_to_sess',
        fromNodeId: portalWithSecret.id,
        toNodeId: sessionNode.id,
        kind: 'context',
        label: '子画布上下文',
      },
      {
        id: 'wire_mem_to_sess',
        fromNodeId: memoryCard.id,
        toNodeId: sessionNode.id,
        kind: 'context',
      },
    ];

    const blueprint = buildSanitizedBlueprint({
      spaceName: '总控父空间',
      nodes: [portalWithSecret, sessionNode, memoryCard],
      wires,
      viewport: { x: -40, y: 20, zoom: 1 },
    });

    expect(blueprint.strippedSummary.removedMemoryCards).toBe(1);
    expect(blueprint.strippedSummary.sanitizedFields).toBeGreaterThan(0);

    const serialized = JSON.stringify(blueprint, null, 2);
    expect(serialized).not.toContain(leakedOpenAiKey);
    expect(serialized).not.toContain('private_local_session_id_should_be_cleared');
    expect(serialized).not.toContain('个人历史对话预览');
    expect(serialized).not.toContain('"targetScopeKey"');

    const imported = parseBlueprintJson(serialized);
    expect(imported.spaceName).toBe('总控父空间');
    expect(imported.nodes.map((n) => n.kind)).toEqual(['portal', 'session']);
    expect(imported.wires.map((w) => w.id)).toEqual(['wire_portal_to_sess']);

    const importedPortal = imported.nodes.find(
      (n): n is PortalCanvasNode => n.kind === 'portal'
    )!;
    expect(importedPortal.id).toBe('portal_export_1');
    expect(importedPortal.targetSpaceId).toBe('sp_ext_integration');
    expect(importedPortal.targetScopeKey).toBeUndefined();
    expect(importedPortal.childCount).toBe(5);
    expect(importedPortal.x).toBe(220);
    expect(importedPortal.y).toBe(180);

    // 导入后的 portal 节点重新拉线连给会话时，依然能按 targetSpaceId 自动恢复子空间记忆作用域透传
    const postImportCtx = buildWiredContextForSession(
      'sess_export_1',
      imported.nodes,
      imported.wires
    );
    expect(postImportCtx.scopeKeys).toEqual(['space:sp_ext_integration']);
  });
});
