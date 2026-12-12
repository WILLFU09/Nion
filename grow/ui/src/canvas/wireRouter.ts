import { emit } from '../lib/bus';
import type { WiredContextPayload, WiredNodeRef } from '../lib/types';
import type { CanvasModuleDef } from '../modules/registry';
import type { CanvasNode, CanvasWire, CanvasWireKind } from './types';
import { getNodeKindLabel } from './types';

const MAX_SUMMARY_CHARS = 1600;
const MAX_WIRED_NODES = 24;

function clipText(raw: string | undefined, maxChars = MAX_SUMMARY_CHARS): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

function normalizeProjectScopeKey(projectPath?: string): string | null {
  const clean = (projectPath || '').trim();
  if (!clean) return null;
  return clean.startsWith('project:') ? clean : `project:${clean}`;
}

function normalizeScopeKey(
  scopeKey?: string,
  scopeType?: 'space' | 'project' | 'bot'
): string | null {
  const clean = (scopeKey || '').trim();
  if (!clean) return null;
  if (clean.includes(':')) return clean;
  if (scopeType === 'project') return `project:${clean}`;
  if (scopeType === 'bot') return `bot:${clean}`;
  if (scopeType === 'space') return `space:${clean}`;
  return clean;
}

/** 查找直接连向目标节点的上游节点（按连线顺序去重） */
export function getUpstreamNodes(
  targetNodeId: string,
  nodes: readonly CanvasNode[],
  wires: readonly CanvasWire[],
  kinds?: readonly CanvasWireKind[]
): CanvasNode[] {
  if (!targetNodeId) return [];
  const nodeMap = new Map<string, CanvasNode>();
  for (const n of nodes) nodeMap.set(n.id, n);

  const kindSet = kinds && kinds.length > 0 ? new Set(kinds) : null;
  const seen = new Set<string>([targetNodeId]);
  const result: CanvasNode[] = [];

  for (const wire of wires) {
    if (wire.toNodeId !== targetNodeId) continue;
    if (kindSet && !kindSet.has(wire.kind)) continue;
    if (seen.has(wire.fromNodeId)) continue;
    const src = nodeMap.get(wire.fromNodeId);
    if (!src) continue;
    seen.add(src.id);
    result.push(src);
  }
  return result;
}

/** 查找从源节点出发的下游节点（按连线顺序去重） */
export function getDownstreamNodes(
  sourceNodeId: string,
  nodes: readonly CanvasNode[],
  wires: readonly CanvasWire[],
  kinds?: readonly CanvasWireKind[]
): CanvasNode[] {
  if (!sourceNodeId) return [];
  const nodeMap = new Map<string, CanvasNode>();
  for (const n of nodes) nodeMap.set(n.id, n);

  const kindSet = kinds && kinds.length > 0 ? new Set(kinds) : null;
  const seen = new Set<string>([sourceNodeId]);
  const result: CanvasNode[] = [];

  for (const wire of wires) {
    if (wire.fromNodeId !== sourceNodeId) continue;
    if (kindSet && !kindSet.has(wire.kind)) continue;
    if (seen.has(wire.toNodeId)) continue;
    const dst = nodeMap.get(wire.toNodeId);
    if (!dst) continue;
    seen.add(dst.id);
    result.push(dst);
  }
  return result;
}

/** 将单个画布节点转换为内核可安全消费的 WiredNodeRef 与可选 scopeKey */
function canvasNodeToWiredRef(
  node: CanvasNode,
  moduleMap: ReadonlyMap<string, CanvasModuleDef>,
  scopeKeys: Set<string>
): WiredNodeRef {
  switch (node.kind) {
    case 'sticky':
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '便签',
        summary: clipText(node.content) || '（空白便签）',
      };

    case 'placeholder': {
      const intent = clipText(node.prompt);
      const sizeHint = `画布预留尺寸约 ${Math.round(node.w)}×${Math.round(node.h)}`;
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '待生长区域',
        summary: intent ? `${intent}\n（${sizeHint}）` : sizeHint,
      };
    }

    case 'sketch': {
      const strokeCount = node.strokes.length;
      const parts = [
        `手绘草图（${strokeCount} 条笔触，画幅 ${Math.round(node.w)}×${Math.round(node.h)}）`,
      ];
      if (node.note?.trim()) parts.push(`说明：${clipText(node.note, 600)}`);
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '手绘草图',
        summary: parts.join('\n'),
      };
    }

    case 'image': {
      const parts: string[] = [];
      if (node.caption?.trim()) parts.push(clipText(node.caption, 400));
      if (node.url) parts.push(`图片地址：${node.url}`);
      if (node.naturalWidth && node.naturalHeight) {
        parts.push(`原始分辨率：${node.naturalWidth}×${node.naturalHeight}`);
      }
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '图片素材',
        summary: parts.join('；') || '画布图片',
      };
    }

    case 'island': {
      const parts = [`岛屿分区（包含 ${node.childIds.length} 个画布节点）`];
      if (node.description?.trim()) parts.push(clipText(node.description, 400));
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '岛屿分区',
        summary: parts.join(' · '),
      };
    }

    case 'portal': {
      const sk = normalizeScopeKey(
        node.targetScopeKey || `space:${node.targetSpaceId}`,
        'space'
      );
      if (sk) scopeKeys.add(sk);
      const parts = [
        `嵌套子画布传送门（目标子空间 ${node.targetSpaceId}，内部共 ${node.childCount} 个节点）`,
      ];
      if (sk) parts.push(`子空间记忆作用域：${sk}`);
      if (node.previewTitles?.length) {
        parts.push(`代表节点：${node.previewTitles.join('、')}`);
      }
      if (node.summary?.trim()) {
        parts.push(`内容摘要：${clipText(node.summary, 900)}`);
      }
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '子画布',
        summary: parts.join('\n'),
      };
    }

    case 'memory_card': {
      const sk = normalizeScopeKey(node.scopeKey, node.scopeType);
      if (sk) scopeKeys.add(sk);
      const parts: string[] = [];
      if (sk) parts.push(`[作用域 ${sk}]`);
      if (node.content?.trim()) parts.push(clipText(node.content));
      if (node.tags?.trim()) parts.push(`标签：${node.tags.trim()}`);
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '空间记忆',
        summary: parts.join('\n') || '空间记忆卡片',
        ...(node.capsuleId ? { capsuleId: node.capsuleId } : {}),
      };
    }

    case 'module': {
      const def = moduleMap.get(node.moduleId);
      const filePath = def?.filePath ?? node.filePath;
      const kvKeys = def?.kvKeys ?? node.kvKeys;
      const collections = def?.collections ?? node.collections;
      const summaryParts = [`自生长模块 ID：${node.moduleId}`];
      if (filePath) summaryParts.push(`源码路径：${filePath}`);
      if (kvKeys?.length) summaryParts.push(`KV 键：${kvKeys.join(', ')}`);
      if (collections?.length) summaryParts.push(`集合：${collections.join(', ')}`);
      return {
        id: node.id,
        kind: node.kind,
        title: def?.title || node.title || node.moduleId,
        summary: summaryParts.join(' · '),
        ...(filePath ? { filePath } : {}),
        ...(kvKeys?.length ? { kvKeys } : {}),
        ...(collections?.length ? { collections } : {}),
      };
    }

    case 'codeg_terminal': {
      const pk = normalizeProjectScopeKey(node.workingDir);
      if (pk) scopeKeys.add(pk);
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || 'PTY 终端',
        summary: node.workingDir
          ? `外部终端目录：${node.workingDir}${node.terminalId ? `（终端 #${node.terminalId}）` : ''}`
          : 'Codeg PTY 终端节点（尚未指定工作目录）',
        ...(node.workingDir ? { projectPath: node.workingDir } : {}),
      };
    }

    case 'codeg_acp': {
      const pk = normalizeProjectScopeKey(node.workingDir);
      if (pk) scopeKeys.add(pk);
      const parts = [
        node.workingDir ? `外部目录：${node.workingDir}` : '尚未指定工作目录',
      ];
      if (node.agentId) parts.push(`CLI Agent：${node.agentId}`);
      if (node.wiredPrompt?.trim()) parts.push(`最近任务：${clipText(node.wiredPrompt, 300)}`);
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || 'CLI Agent 协作舱',
        summary: parts.join(' · '),
        ...(node.workingDir ? { projectPath: node.workingDir } : {}),
      };
    }

    case 'codeg_diff': {
      const pk = normalizeProjectScopeKey(node.workingDir);
      if (pk) scopeKeys.add(pk);
      const parts = [
        node.workingDir ? `Git 仓库目录：${node.workingDir}` : '尚未指定仓库目录',
      ];
      if (node.branch) parts.push(`当前分支：${node.branch}`);
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || 'Worktree Diff',
        summary: parts.join(' · '),
        ...(node.workingDir ? { projectPath: node.workingDir } : {}),
      };
    }

    case 'session': {
      const pk = normalizeProjectScopeKey(node.projectPath);
      if (pk) scopeKeys.add(pk);
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '上游会话',
        summary: clipText(node.lastPreview, 600) || `关联会话 ${node.sessionId || node.id}`,
        ...(node.projectPath ? { projectPath: node.projectPath } : {}),
      };
    }

    case 'bot_card': {
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || 'Bot 卡片',
        summary: `${node.subtitle || '智能体'} · 渠道：${node.providerLabel || '默认大脑'}`,
      };
    }

    case 'live_widget': {
      const doneCnt = node.items.filter((it) => it.done).length;
      const pct = node.items.length > 0 ? Math.round((doneCnt / node.items.length) * 100) : 0;
      const lines = node.items.map((it) => `${it.done ? '[已完成]' : '[待完成]'} ${it.text}`);
      return {
        id: node.id,
        kind: node.kind,
        title: node.title || '活组件',
        summary: `进度 ${pct}%（${doneCnt}/${node.items.length}）\n${lines.join('\n')}`,
      };
    }
  }
}

/**
 * 顺着连向指定会话节点的 CanvasWire 汇总上游节点的标题、便签正文、待生长框意图、
 * 记忆卡片的 scopeKey/内容、自生长模块的 filePath/kvKeys/collections、Codeg 节点的 workingDir，
 * 生成标准 WiredContextPayload。
 */
export function buildWiredContextForSession(
  sessionNodeId: string,
  nodes: readonly CanvasNode[],
  wires: readonly CanvasWire[],
  moduleDefs?: readonly CanvasModuleDef[],
  extraScopeKey?: string
): WiredContextPayload {
  const nodeMap = new Map<string, CanvasNode>();
  for (const n of nodes) nodeMap.set(n.id, n);

  const moduleMap = new Map<string, CanvasModuleDef>();
  if (moduleDefs) {
    for (const def of moduleDefs) moduleMap.set(def.id, def);
  }

  const scopeKeys = new Set<string>();
  const normalizedSpaceKey = normalizeScopeKey(extraScopeKey, 'space');
  if (normalizedSpaceKey) scopeKeys.add(normalizedSpaceKey);
  const targetNode = nodeMap.get(sessionNodeId);
  if (targetNode?.kind === 'session' && targetNode.projectPath?.trim()) {
    const pk = normalizeProjectScopeKey(targetNode.projectPath);
    if (pk) scopeKeys.add(pk);
  }

  const directUpstream = getUpstreamNodes(sessionNodeId, nodes, wires);
  const visited = new Set<string>([sessionNodeId]);
  const orderedNodes: CanvasNode[] = [];

  const pushNode = (node: CanvasNode) => {
    if (visited.has(node.id) || orderedNodes.length >= MAX_WIRED_NODES) return;
    visited.add(node.id);
    orderedNodes.push(node);
  };

  for (const up of directUpstream) {
    pushNode(up);
    // 若用户将一整个岛屿分区连向会话，自动展开岛内节点一起送入上下文
    if (up.kind === 'island' && up.childIds.length > 0) {
      for (const childId of up.childIds) {
        const child = nodeMap.get(childId);
        if (child) pushNode(child);
      }
    }
  }

  const wiredRefs: WiredNodeRef[] = orderedNodes.map((n) =>
    canvasNodeToWiredRef(n, moduleMap, scopeKeys)
  );

  return {
    ...(scopeKeys.size > 0 ? { scopeKeys: Array.from(scopeKeys) } : {}),
    ...(wiredRefs.length > 0 ? { nodes: wiredRefs } : {}),
  };
}

export interface DispatchWireBusResult {
  dispatchedCount: number;
  targetNodeIds: string[];
}

export interface WireBusEnvelope<T = unknown> {
  fromNodeId: string;
  toNodeId: string;
  wireId: string;
  topic: string;
  label?: string;
  payload: T;
  timestamp: number;
}

/**
 * 将画布节点间的 bus 连线安全映射到 lib/bus.ts 轻总线，实现零耦合跨节点事件联动。
 */
export function dispatchWireBusEvent<T = unknown>(
  sourceNodeId: string,
  topic: string,
  payload: T,
  wires: readonly CanvasWire[],
  nodes?: readonly CanvasNode[]
): DispatchWireBusResult {
  const cleanTopic = topic.trim();
  if (!sourceNodeId || !cleanTopic) {
    return { dispatchedCount: 0, targetNodeIds: [] };
  }

  const nodeMap = new Map<string, CanvasNode>();
  if (nodes) {
    for (const n of nodes) nodeMap.set(n.id, n);
  }

  const timestamp = Date.now();
  let dispatchedCount = 0;
  const targetNodeIds: string[] = [];

  // 同时发出源节点事件，便于全局或调试监听
  dispatchedCount += emit(`canvas:node:${sourceNodeId}:${cleanTopic}`, {
    fromNodeId: sourceNodeId,
    topic: cleanTopic,
    payload,
    timestamp,
  });

  for (const wire of wires) {
    if (wire.fromNodeId !== sourceNodeId || wire.kind !== 'bus') continue;
    const envelope: WireBusEnvelope<T> = {
      fromNodeId: sourceNodeId,
      toNodeId: wire.toNodeId,
      wireId: wire.id,
      topic: cleanTopic,
      ...(wire.label ? { label: wire.label } : {}),
      payload,
      timestamp,
    };

    targetNodeIds.push(wire.toNodeId);
    dispatchedCount += emit(`canvas:wire:${wire.toNodeId}:${cleanTopic}`, envelope);
    dispatchedCount += emit(`canvas:wire:${wire.toNodeId}:*`, envelope);

    const targetNode = nodeMap.get(wire.toNodeId);
    if (targetNode?.kind === 'module' && targetNode.moduleId) {
      dispatchedCount += emit(`module:${targetNode.moduleId}:${cleanTopic}`, envelope);
    }
    if (wire.label && wire.label.trim() && wire.label.trim() !== cleanTopic) {
      dispatchedCount += emit(wire.label.trim(), envelope);
    }
  }

  return { dispatchedCount, targetNodeIds };
}

/**
 * 把上游手绘、便签、待生长框、记忆卡片、图片与工程节点一键组装成
 * 可直接发送给下游自由会话或 Codeg Agent 的清晰简体中文 Prompt。
 */
export function buildDelegatePromptFromWires(
  sourceNodes: readonly CanvasNode[],
  options?: { instruction?: string; moduleDefs?: readonly CanvasModuleDef[] }
): string {
  if (!sourceNodes.length) {
    return options?.instruction?.trim() || '';
  }

  const moduleMap = new Map<string, CanvasModuleDef>();
  if (options?.moduleDefs) {
    for (const def of options.moduleDefs) moduleMap.set(def.id, def);
  }

  const sections: string[] = [];
  if (options?.instruction?.trim()) {
    sections.push(options.instruction.trim());
  } else {
    sections.push('请结合以下来自画布连线的上游资料继续推进：');
  }

  for (const node of sourceNodes) {
    const label = getNodeKindLabel(node.kind);
    const header = `### ${label}：${node.title || label}`;

    switch (node.kind) {
      case 'sticky': {
        const body = clipText(node.content, 2000) || '（无正文）';
        sections.push(`${header}\n${body}`);
        break;
      }
      case 'placeholder': {
        const intent = clipText(node.prompt, 2000) || '请在此区域生成一个实用交互工具';
        sections.push(
          `${header}\n生长意图：${intent}\n画布目标位置与建议尺寸：(${Math.round(node.x)}, ${Math.round(node.y)})，${Math.round(node.w)}×${Math.round(node.h)}`
        );
        break;
      }
      case 'sketch': {
        const note = node.note?.trim() ? `\n草图说明：${clipText(node.note, 800)}` : '';
        sections.push(
          `${header}\n包含 ${node.strokes.length} 条手绘笔触（画幅 ${Math.round(node.w)}×${Math.round(node.h)}）${note}`
        );
        break;
      }
      case 'image': {
        const cap = node.caption?.trim() ? `\n图片说明：${clipText(node.caption, 500)}` : '';
        sections.push(`${header}\n![${node.title || '画布图片'}](${node.url})${cap}`);
        break;
      }
      case 'memory_card': {
        const scope = node.scopeKey ? `作用域：${node.scopeKey}\n` : '';
        sections.push(`${header}\n${scope}${clipText(node.content, 2000)}`);
        break;
      }
      case 'module': {
        const def = moduleMap.get(node.moduleId);
        const fp = def?.filePath ?? node.filePath ?? '未知路径';
        const extras: string[] = [`模块 ID：${node.moduleId}`, `源码文件：${fp}`];
        if ((def?.kvKeys ?? node.kvKeys)?.length) {
          extras.push(`KV 键：${(def?.kvKeys ?? node.kvKeys)!.join(', ')}`);
        }
        if ((def?.collections ?? node.collections)?.length) {
          extras.push(`集合：${(def?.collections ?? node.collections)!.join(', ')}`);
        }
        sections.push(`${header}\n${extras.join('\n')}`);
        break;
      }
      case 'codeg_terminal':
      case 'codeg_acp':
      case 'codeg_diff': {
        const dir = node.workingDir || '未指定目录';
        sections.push(`${header}\n目标外部目录：${dir}`);
        break;
      }
      case 'island': {
        sections.push(
          `${header}\n包含 ${node.childIds.length} 个关联节点${node.description ? `：${node.description}` : ''}`
        );
        break;
      }
      case 'portal': {
        const sk = node.targetScopeKey || `space:${node.targetSpaceId}`;
        const previewLine = node.previewTitles?.length
          ? `\n代表卡片：${node.previewTitles.join('、')}`
          : '';
        const summaryLine = node.summary?.trim()
          ? `\n子画布摘要：${clipText(node.summary, 1200)}`
          : '';
        sections.push(
          `${header}\n关联子空间作用域：${sk}\n内部节点数量：${node.childCount} 项${previewLine}${summaryLine}`
        );
        break;
      }
      case 'session': {
        const preview = clipText(node.lastPreview, 600);
        sections.push(
          `${header}\n${preview || '关联上游会话上下文'}${node.projectPath ? `\n项目目录：${node.projectPath}` : ''}`
        );
        break;
      }
      case 'bot_card': {
        sections.push(`${header}\n${node.subtitle || '智能体节点'}（渠道：${node.providerLabel}）`);
        break;
      }
      case 'live_widget': {
        const doneCnt = node.items.filter((it) => it.done).length;
        const listText = node.items.map((it) => `- [${it.done ? 'x' : ' '}] ${it.text}`).join('\n');
        sections.push(`${header}\n已完成 ${doneCnt}/${node.items.length}\n${listText}`);
        break;
      }
    }
  }

  return sections.join('\n\n');
}

/** 生成用于会话头部徽章的简明连线摘要标签 */
export function summarizeWiredContext(wiredContext?: WiredContextPayload | null): {
  nodeCount: number;
  scopeCount: number;
  badgeText: string;
} {
  const nodeCount = wiredContext?.nodes?.length ?? 0;
  const scopeCount = wiredContext?.scopeKeys?.length ?? 0;
  if (nodeCount === 0 && scopeCount === 0) {
    return { nodeCount: 0, scopeCount: 0, badgeText: '' };
  }
  if (nodeCount > 0) {
    return {
      nodeCount,
      scopeCount,
      badgeText: `已连 ${nodeCount} 项`,
    };
  }
  return {
    nodeCount: 0,
    scopeCount,
    badgeText: `${scopeCount} 作用域`,
  };
}
