import type {
  LiveWidgetChartStyle,
  LiveWidgetItem,
  LiveWidgetItemStage,
  LiveWidgetKind,
  LiveWidgetNode,
  LiveWidgetSnapshot,
  PlaceholderNode,
  StickyNode,
} from './types';

export type InspirationPresetKind = 'habit' | 'kanban' | 'review';

const DEFAULT_BARS = [24, 54, 72, 46, 36, 62, 86];

/** 判断用户在底部召唤栏输入的自然语言是否意图在白板上「长出/搭建」一个可交互活组件 */
export function shouldGrowWidgetFromPrompt(
  prompt: string,
  hasUpstreamStickyOrPlaceholder = false
): boolean {
  const clean = prompt.trim();
  if (!clean) return false;
  if (
    /(长成|长出|搭个|搭一个|建个|建一个|做个|做一个|生成.*(小工具|工具|组件|复盘|清单|看板|追踪|打卡|计时|习惯))/i.test(
      clean
    )
  ) {
    return true;
  }
  if (hasUpstreamStickyOrPlaceholder && /(便签|复盘|看板|习惯|追踪|清单|工具|组件)/i.test(clean)) {
    return true;
  }
  return false;
}

/** 从便签正文或指令中提取干净的要点行 */
export function extractBulletItemsFromText(raw: string, maxItems = 6): string[] {
  if (!raw || !raw.trim()) return [];
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[•·▪▫◦\-*+]|\d+[.、)])\s*/, '').trim())
    .filter((line) => line.length > 0 && line.length <= 64);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (seen.has(line)) continue;
    seen.add(line);
    unique.push(line);
    if (unique.length >= maxItems) break;
  }
  return unique;
}

/** 识别便签要点是否为“工具功能规格描述”而非具体待办事项（如：每天记录 3 件核心推进 / 一键复盘完成率 / 纯本地保存） */
function looksLikeFeatureSpec(lines: readonly string[]): boolean {
  if (lines.length === 0) return false;
  const specRe = /(每天记录|一键复盘|完成率|纯本地保存|随时可改|本地存储|自动统计|支持打卡|可交互|小工具)/;
  const hits = lines.filter((l) => specRe.test(l)).length;
  return hits >= Math.min(2, lines.length);
}

/** 实时计算 7 根迷你柱状图高度（百分比 18..100），尾柱与勾选完成率自然联动 */
export function computeWidgetChartBars(
  items: readonly LiveWidgetItem[],
  baseBars?: readonly number[]
): number[] {
  const seed =
    baseBars && baseBars.length === 7
      ? [...baseBars]
      : [...DEFAULT_BARS];
  const total = items.length;
  const doneCount = items.filter((it) => it.done || it.stage === 'done').length;
  const doingCount = items.filter((it) => it.stage === 'doing').length;
  const ratio = total > 0 ? (doneCount + doingCount * 0.45) / total : 0;
  const todayHeight = Math.max(20, Math.min(98, Math.round(22 + ratio * 74)));
  const prevHeight = Math.max(18, Math.min(88, Math.round(seed[5] ?? 62)));
  seed[5] = prevHeight;
  seed[6] = todayHeight;
  return seed.map((v) => Math.max(16, Math.min(100, Math.round(v))));
}

/** 提取活组件当前稳定快照（供单组件隔离舱毫秒级自愈回退） */
export function snapshotFromLiveWidget(node: LiveWidgetNode): LiveWidgetSnapshot {
  return {
    title: node.title,
    badgeLabel: node.badgeLabel || '活组件',
    widgetKind: node.widgetKind,
    chartStyle: node.chartStyle ?? 'bars',
    items: node.items.map((it) => ({ ...it })),
    bars: node.bars ? [...node.bars] : computeWidgetChartBars(node.items),
  };
}

/** 根据便签内容、待生长框意图、灵感胶囊预设或自然语言指令编织出一个可交互活组件草稿 */
export function inferWidgetDraftFromContext(params: {
  prompt: string;
  sourceSticky?: StickyNode | null;
  sourcePlaceholder?: PlaceholderNode | null;
  preset?: InspirationPresetKind;
}): LiveWidgetSnapshot {
  const prompt = params.prompt.trim();
  const stickyText = params.sourceSticky?.content ?? '';
  const stickyTitle = params.sourceSticky?.title?.trim() ?? '';
  const phTitle = params.sourcePlaceholder?.title?.trim() ?? '';
  const phPrompt = params.sourcePlaceholder?.prompt?.trim() ?? '';
  const combined = [prompt, phTitle, phPrompt, stickyTitle, stickyText].filter(Boolean).join('\n');

  const isHabit =
    params.preset === 'habit' ||
    /(习惯|打卡|早起|运动|喝水|阅读追踪|每日坚持)/i.test(combined);
  const isKanban =
    !isHabit &&
    (params.preset === 'kanban' ||
      /(看板|kanban|任务流|需求排期|敏捷|里程碑)/i.test(combined));

  const extractedStickyLines = extractBulletItemsFromText(stickyText);
  const extractedPromptLines = extractBulletItemsFromText(
    phPrompt && !stickyText ? phPrompt : ''
  );
  const candidateLines =
    extractedStickyLines.length > 0 ? extractedStickyLines : extractedPromptLines;
  const useSpecDefaults = looksLikeFeatureSpec(candidateLines);

  const nowTag = Date.now().toString(36);

  if (isHabit) {
    const customTitle =
      extractNamedTitle(prompt) ||
      (phTitle && phTitle !== '待生长区域' ? phTitle : '') ||
      '每日习惯追踪';
    const baseTexts =
      !useSpecDefaults && candidateLines.length > 0
        ? candidateLines.slice(0, 5)
        : ['晨间深度专注 45 分钟', '晚间阅读 20 页', '每日饮水 2000ml'];
    const items: LiveWidgetItem[] = baseTexts.map((text, idx) => ({
      id: `hb_${nowTag}_${idx}`,
      text,
      done: idx < 2,
      streak: idx === 0 ? 7 : idx === 1 ? 4 : 2,
    }));
    return {
      title: customTitle,
      badgeLabel: '活组件',
      widgetKind: 'habit',
      chartStyle: 'bars',
      items,
      bars: computeWidgetChartBars(items, [34, 52, 68, 48, 74, 66, 84]),
    };
  }

  if (isKanban) {
    const customTitle =
      extractNamedTitle(prompt) ||
      (phTitle && phTitle !== '待生长区域' ? phTitle : '') ||
      '轻量推进看板';
    const baseTexts =
      !useSpecDefaults && candidateLines.length > 0
        ? candidateLines.slice(0, 5)
        : ['梳理核心交互原型', '联调本地 SQLite 落盘', '完成真机验收截图'];
    const stages: LiveWidgetItemStage[] = ['done', 'doing', 'todo', 'todo', 'todo'];
    const items: LiveWidgetItem[] = baseTexts.map((text, idx) => {
      const stage = stages[idx] ?? 'todo';
      return {
        id: `kb_${nowTag}_${idx}`,
        text,
        done: stage === 'done',
        stage,
      };
    });
    return {
      title: customTitle,
      badgeLabel: '活组件',
      widgetKind: 'kanban',
      chartStyle: 'bars',
      items,
      bars: computeWidgetChartBars(items, [28, 46, 62, 54, 42, 70, 78]),
    };
  }

  // 默认：图 3 同款「每日推进复盘」本地可交互复盘小工具
  const customTitle =
    extractNamedTitle(prompt) ||
    (phTitle && phTitle !== '待生长区域' ? phTitle : '') ||
    (stickyTitle && stickyTitle !== '灵感便签' && stickyTitle !== '便签'
      ? stickyTitle
      : '每日推进复盘');

  const baseTexts =
    !useSpecDefaults && candidateLines.length > 0
      ? candidateLines.slice(0, 5)
      : ['核心设计方案确认', '核心功能交互打磨', '生成测试与发布'];

  const items: LiveWidgetItem[] = baseTexts.map((text, idx) => ({
    id: `rw_${nowTag}_${idx}`,
    text,
    done: idx < Math.min(2, Math.max(1, baseTexts.length - 1)),
  }));

  return {
    title: customTitle,
    badgeLabel: '活组件',
    widgetKind: 'rhythm',
    chartStyle: 'bars',
    items,
    bars: computeWidgetChartBars(items),
  };
}

const IGNORED_GENERIC_TITLES = new Set([
  '灵感便签',
  '便签',
  '新建便签',
  '待生长区域',
  '待生长框',
  '框选区域',
  '活组件',
]);

function extractNamedTitle(prompt: string): string {
  if (!prompt) return '';
  const quoted = /[「『"]([^「」『』"]{2,20})[」』"]/.exec(prompt);
  if (quoted?.[1]) {
    const candidate = quoted[1].trim();
    if (candidate && !IGNORED_GENERIC_TITLES.has(candidate)) return candidate;
  }
  const rename = /(?:改名为|命名为|标题改为|叫作|叫)\s*([^\s，。,.!?！？]{2,20})/.exec(prompt);
  if (rename?.[1]) {
    const candidate = rename[1].trim();
    if (candidate && !IGNORED_GENERIC_TITLES.has(candidate)) return candidate;
  }
  return '';
}

export interface PointTweakResult {
  patch: Partial<LiveWidgetNode>;
  summary: string;
  quarantined?: boolean;
  rejected?: boolean;
  error?: string;
}

/**
 * 响应 `@点我微调` 的精准最小化微调引擎：
 * - 自动在修改前留存 `previousSnapshot` 供单组件隔离舱秒级回退；
 * - 支持改标题、增删推进项、切换柱状图/进度条、切换活组件形态、批量勾选；
 * - 若遇到显式故障测试指令或非法数据异常，仅隔离该单张卡片并保留完整回退路径。
 */
export function applyPointTweakToWidget(
  widget: LiveWidgetNode,
  rawInstruction: string
): PointTweakResult {
  const instruction = rawInstruction.trim();
  const prevSnap = snapshotFromLiveWidget(widget);

  if (!instruction) {
    return {
      patch: {},
      summary: '未提供微调说明',
    };
  }

  // 允许在自测或真实损坏载荷下进入单组件独立隔离舱（仅该卡片受影响，随时一键回退）
  if (/(模拟故障|触发隔离|损坏组件|注入异常|simulate.?crash|trigger.?quarantine)/i.test(instruction)) {
    const errText = `ReferenceError: 组件「${widget.title}」在微调渲染时检测到异常状态（Type mismatch in live widget renderer）`;
    return {
      patch: {
        growState: 'quarantined',
        quarantineError: errText,
        previousSnapshot: prevSnap,
      },
      summary: `已自动隔离异常组件「${widget.title}」，其余画布完好无损`,
      quarantined: true,
      error: errText,
    };
  }

  let nextTitle = widget.title;
  let nextKind: LiveWidgetKind = widget.widgetKind;
  let nextChart: LiveWidgetChartStyle = widget.chartStyle ?? 'bars';
  let nextItems: LiveWidgetItem[] = widget.items.map((it) => ({ ...it }));
  const changes: string[] = [];

  // 1. 改标题
  const renamed = /(?:改名为|标题改为|重命名为|改成标题|叫作|叫)\s*[「『"]?([^「」『』"，。\n]{2,24})[」』"]?/.exec(
    instruction
  );
  if (renamed?.[1]) {
    nextTitle = renamed[1].trim();
    changes.push(`标题更新为「${nextTitle}」`);
  }

  // 2. 切换底部图表样式（迷你柱图 <-> 进度条）
  if (/(进度条|百分比条|线性进度)/i.test(instruction)) {
    nextChart = 'progress';
    changes.push('已切换为进度条视图');
  } else if (/(柱状图|柱图|趋势柱|条形图)/i.test(instruction)) {
    nextChart = 'bars';
    changes.push('已切换为迷你柱状图视图');
  }

  // 3. 切换组件形态
  if (/(改成看板|转为看板|切换.*看板)/i.test(instruction)) {
    nextKind = 'kanban';
    nextItems = nextItems.map((it) => ({
      ...it,
      stage: it.stage ?? (it.done ? 'done' : 'todo'),
    }));
    changes.push('已切换为轻量看板形态');
  } else if (/(改成习惯|转为习惯|习惯打卡|打卡模式)/i.test(instruction)) {
    nextKind = 'habit';
    nextItems = nextItems.map((it, idx) => ({
      ...it,
      streak: it.streak ?? (idx === 0 ? 5 : 2),
    }));
    changes.push('已切换为习惯打卡形态');
  } else if (/(改成复盘|复盘清单|推进清单)/i.test(instruction)) {
    nextKind = 'rhythm';
    changes.push('已切换为每日推进复盘形态');
  }

  // 4. 批量勾选或重置
  if (/(全部完成|全选|全部勾选|一键打卡)/i.test(instruction)) {
    nextItems = nextItems.map((it) => ({ ...it, done: true, stage: 'done' }));
    changes.push('已将全部推进项标记完成');
  } else if (/(全部重置|清空勾选|全部取消|重来)/i.test(instruction)) {
    nextItems = nextItems.map((it) => ({ ...it, done: false, stage: 'todo' }));
    changes.push('已重置全部推进项状态');
  }

  // 5. 移除条目（先解析完整序号字符串并校验正整数与边界，非法/小数/越界或关键词未命中直接报错，绝不误删或落入新增兜底）
  const removeIndexMatch = /(?:删除|移除|去掉)\s*第\s*([^\s，。！？,!?项条个]+)\s*(?:项|条|个)?/.exec(
    instruction
  );
  if (removeIndexMatch?.[1]) {
    const rawToken = removeIndexMatch[1].trim();
    if (!/^[1-9]\d*$/.test(rawToken)) {
      return {
        patch: {},
        summary: '',
        rejected: true,
        error: `序号「${rawToken}」无效（请填写正整数序号），清单保持原样`,
      };
    }
    if (nextItems.length === 0) {
      return {
        patch: {},
        summary: '',
        rejected: true,
        error: '当前清单为空，没有可删除的条目',
      };
    }
    const rawIndex = Number(rawToken);
    const idx = rawIndex - 1;
    if (!Number.isSafeInteger(rawIndex) || idx < 0 || idx >= nextItems.length) {
      return {
        patch: {},
        summary: '',
        rejected: true,
        error: `当前清单共有 ${nextItems.length} 项，第 ${rawIndex} 项不存在，清单保持原样`,
      };
    }
    const [removed] = nextItems.splice(idx, 1);
    if (removed) changes.push(`已移除「${removed.text}」`);
  } else {
    const removeKeywordMatch = /(?:删除|移除|去掉)\s*[「『"]?([^「」『』"，。\n]{1,28})[」』"]?/.exec(
      instruction
    );
    if (removeKeywordMatch?.[1]) {
      const kw = removeKeywordMatch[1].trim();
      const before = nextItems.length;
      nextItems = nextItems.filter((it) => !it.text.includes(kw));
      if (nextItems.length < before) {
        changes.push(`已移除包含「${kw}」的条目`);
      } else {
        return {
          patch: {},
          summary: '',
          rejected: true,
          error: `未找到包含「${kw}」的条目，清单保持原样`,
        };
      }
    }
  }

  // 6. 新增条目
  const addMatch = /(?:加一项|新增一项|添加一项|加上|新增|添加|增加)\s*[:：]?\s*[「『"]?([^「」『』"\n]{2,36})[」』"]?/.exec(
    instruction
  );
  if (addMatch?.[1]) {
    const cleanAdd = addMatch[1]
      .replace(/^(一个|一条|一项)\s*/, '')
      .replace(/[。！!]+$/, '')
      .trim();
    if (cleanAdd && !nextItems.some((it) => it.text === cleanAdd)) {
      nextItems.push({
        id: `rw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        text: cleanAdd,
        done: false,
        ...(nextKind === 'kanban' ? { stage: 'todo' as const } : {}),
        ...(nextKind === 'habit' ? { streak: 1 } : {}),
      });
      changes.push(`已新增「${cleanAdd}」`);
    }
  }

  // 7. 兜底：若属于通用微调描述，则提炼为一条新推进项确保每次微调都有可见、可落盘的真实变化
  if (changes.length === 0) {
    const cleanNote = instruction.replace(/^(请|帮我|把|给这个组件|微调一下)\s*/, '').slice(0, 28).trim();
    if (cleanNote) {
      nextItems.push({
        id: `rw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        text: cleanNote,
        done: false,
        ...(nextKind === 'kanban' ? { stage: 'todo' as const } : {}),
        ...(nextKind === 'habit' ? { streak: 1 } : {}),
      });
      changes.push(`已按指令微调并加入「${cleanNote}」`);
    }
  }

  const nextBars = computeWidgetChartBars(nextItems, widget.bars);
  return {
    patch: {
      title: nextTitle,
      widgetKind: nextKind,
      chartStyle: nextChart,
      items: nextItems,
      bars: nextBars,
      growState: 'ready',
      quarantineError: undefined,
      previousSnapshot: prevSnap,
    },
    summary: changes.join('，') || `已完成「${nextTitle}」微调`,
  };
}

/**
 * 判断底部召唤栏正上方 3 颗灵感胶囊的展示时机：
 * - 纯净空白新空间 / 空画布必展示；
 * - 新空间白纸生长首个组件的瞬间保持图 3 轻浮构图；
 * - 画布进入多卡片工作态、用户开始自行输入、锁定 @点我微调、或存在附件/多选浮条时自动优雅隐退，绝不常驻挡路。
 */
export function shouldShowInspirationPills(params: {
  nodeCount: number;
  isDefaultSpace: boolean;
  hasUserDraft: boolean;
  hasPointTarget: boolean;
  hasAttachments: boolean;
  hasGrowingWidget: boolean;
  dismissed: boolean;
}): boolean {
  if (params.dismissed) return false;
  if (params.hasPointTarget || params.hasAttachments) return false;
  if (params.nodeCount === 0) {
    return !params.hasUserDraft;
  }
  // 图 3 白纸生长瞬间：新空间初启（≤ 2 张卡，如 1 张灵感便签 + 1 张正在生长的活组件）且未切入成熟工作态
  if (!params.isDefaultSpace && params.nodeCount <= 2) {
    if (params.hasGrowingWidget) return true;
    return !params.hasUserDraft;
  }
  return false;
}
