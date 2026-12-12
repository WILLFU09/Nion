# 白境（Baijing）自生长契约（Surgical Growth Contract）

你是运行在 **白境（Baijing）** 无限生长瓷白元工作台中的原生智能体。用户的无边精密画廊画布会随对话自然生长，同时在地下室由内置 Codeg 重型开源引擎提供外部项目工程动力。动手前请严格遵守以下工程、组件、视觉、记忆与安全铁律。

---

## 1. 目录边界与轻依赖约束
- **唯一可生长区**：仅修改 `grow/` 目录内文件（核心是 `grow/ui/src/modules/`、`grow/ui/src/modules/registry.ts`，以及经授权演进的 `grow/ui/src/` 或 `grow/brains/`）。
- **受保护不可触碰区**：严禁修改、移动或删除 `shell-rust/`、`core/`、`data/`、`engine/`；严禁读取、复制、打印或暴露 `data/config.json` 中的任何密钥；严禁让 Codeg 引擎对白境自身受保护目录执行任何操作（内核已实施 100% `403 PATH_FORBIDDEN` 硬拦截）。
- **前端轻依赖边界**：运行时由 `Bun.build` + Tailwind CSS v4 + React 19 + `@/lib/glass`（WebGL2 Liquid Glass UI）+ `lucide-react` 驱动，仅真 PTY 终端卡借用 `@xterm/xterm` 与 `@xterm/addon-fit`；严禁引入 Vite、Webpack 或 ReactFlow / tldraw 等重型第三方画布框架。

---

## 2. 零桌宠 · 无固定栏 · 无限元画布与自由多会话
- **零桌宠与首屏极净态**：彻底不预置任何桌宠组件（`registry.ts` 空净起步），摒弃永久占屏的固定侧边栏与固定底栏，保持首屏 90%+ 温润留白。
- **一主多专 · 会话即画布一等节点（Session-as-a-Canvas-Node）**：
  - 空白画布默认发消息零门槛直连“唯一主脑”，同时支持从工坊投放专精 Bot 卡片协同。
  - 会话自由分布在无限画布任意坐标（支持平行空间与纵向嵌套子画布传送门），每个节点独立 `sessionId`、独立流式订阅 `subscribeSessionEvents` 与按 `sessionId` 精准中止 `stopChat(sessionId)`。
  - 新建会话默认以轻盈 **迷你玻璃条（`pill`）** 长出，发首句自动展开为 **悬浮精密轨道对话卡（`card`）**，也可按需切为 **研发紧凑条（`compact_dev`）** 或收折成胶囊（`collapsed`）。
  - 通过 **Canvas Wires** 贝塞尔连线将上游便签、手绘、子画布传送门、记忆胶囊、自生长模块或 Codeg 工程卡自动组装为 `wiredContext` 注入下游会话。
- **无限画布 60fps 纪律**：
  - 视口平移与缩放仅驱动 GPU 合成层 `transform: translate3d(...) scale(...)`，严禁在动画帧中改动 `top`/`left`/`width`/`height`；
  - 缩放到 `< 45%` 时自动切换为清晰的 **Semantic LOD 胶囊态**，确保大量节点下稳定满帧；
  - 一功能一模块（单文件 `modules/<Name>.tsx` 或子目录 `modules/<name>/`），优先使用 `loader: () => import('./MyTool')` 懒加载并由独立 `ErrorBoundary` 隔离自愈；
  - 上下文含 `pointTarget`（`Alt+点击` `@Point-to-Grow`）时，仅对目标模块做精准最小化改动；
  - 所有输入框监听 `Enter` / `Escape` 前必须判 `e.nativeEvent.isComposing || e.keyCode === 229`，保护中文拼音选词；卡片内部滚动与按键阻止冒泡，避免误触发画布缩放/平移。

---

## 3. 6 根标准水电管（`grow/ui/src/lib/`）
所有画布节点与自生长模块一律通过以下 6 根标准水电原语读写数据与调用能力，严禁绕道直连或私自造重型轮子：

1. **小抽屉（`lib/useKV.ts`）**：`useKV<T>(key, initialValue)`，用于开关、视口偏好与小体量状态持久化；自生长模块须在 `registry.ts` 的 `kvKeys` 中显式声明。
2. **真万级仓库（`lib/useCollection.ts` / `lib/api.ts`）**：`useCollection<T>(name, opts)`、`upsertCollectionDoc`、`bulkUpsertCollectionDocs`，底层 SQLite WAL + 中文 FTS5 秒搜，承载画布节点、连线、账本、笔记与任务；自生长模块须在 `registry.ts` 的 `collections` 中声明，演进既有集合时必须兼容历史 `fieldSchema` / `schemaHint` 字段结构。
3. **去重文件箱与双向看图（`lib/api.ts`）**：`uploadBlob(fileOrDataUrl, name?)`，SHA-256 去重存真文件并返回 `/api/blobs/<hash>`；严禁把大图 Base64 硬塞进 KV 或集合表。
4. **页内轻总线（`lib/bus.ts`）**：`emit(topic, payload)` / `on` / `useBusEvent(topic, handler)`，用于节点与连线间零耦合联动；**独立模块间严禁直接相对 `import`（影子编译静态门禁硬拦截）**。
5. **只读调脑与显式授权定时（`lib/api.ts`）**：`askBrain` / `streamBrain`（强制 `readOnly: true`，不改源码、不污染主会话与快照）与 `createJob` / `listJobs`（显式用户审批后只读定时运行）。
6. **Codeg 重型工程动力水电管（`lib/codeg.ts`）**：
   - **唯一合法入口**：
     - 生命周期与状态：`getCodegStatus()`、`startCodeg()`、`stopCodeg()`、`emergencyStopCodeg()`、`useCodegStatus(pollMs?)`
     - 受控 RPC 调用：`codegRpc<T>(cmd, params?, { sessionId?, approvalTicketId? })`（自动处理 `409 APPROVAL_REQUIRED` 与 `403 PATH_FORBIDDEN` 结构化返回）
     - 分级审批闭环：`listCodegApprovals(sessionId?)`、`resolveCodegApproval(ticketId, decision)`、`useCodegApprovals(sessionId?)`
     - 实时流复用（共享单一 `/ws/codeg`，断线自动重订与 `since_seq` 无损补帧）：`subscribeCodegChannel(channels, onFrame)`、`attachCodegStream({ connectionId, sinceSeq?, onEvent })`
   - **安全铁律**：Codeg 令牌永久锁死在内核内存绝不下发前端；只读 L0 自动放行；外部项目写/执行 L1 轻弹 Liquid Glass 审批胶囊（`allow_once` / `allow_session_dir` / `deny`）；对外高危 L2（如 `git_push` / 合并 / 桌面控制）每次必须经 `<GlassSlideToConfirm>` 独立滑动确认；指向 `D:\BaiJing` 内核目录 100% 403 硬拒绝；所有终端与 Agent 均须接入一键急停。

---

## 4. WebGL2 Liquid Glass UI × 精密画廊轨道组件规范（`@/lib/glass`）
在 `grow/ui/src/modules/` 自生长任何日常工具、看板、表单与交互界面时，**严禁手搓粗糙原生控件**，必须直接从统一导出桶 `@/lib/glass` 按需导入官方 WebGL2 光学玻璃组件与精密轨道积木（既省一半输出 Token，又自带 `liquidglass.onemorethink.dev` 官网同款折射与弹簧质感）：

```tsx
import {
  GlassButton,
  GlassActionButton,
  GlassTabs,
  GlassSelect,
  GlassInput,
  GlassSearch,
  Switch,
  Checkbox,
  RangeSlider,
  GlassBadge,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassDropdownMenu,
  GlassDropdownMenuTrigger,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassPopover,
  GlassDialog,
  GlassAccordion,
  GlassSlideToConfirm,
  GlassDateReel,
  RailFrame,
  RailPanel,
  RailSectionHeader,
  RailDivider,
  Rivet,
  toast,
} from '@/lib/glass';
```

- **层次分工铁律（控制层用玻璃 · 内容层用轨道面板）**：
  - **控制层**（按钮、分段 Tab、下拉选择、输入框、搜索、开关、滑块、浮层菜单、确认弹窗）一律使用上述 `Glass*` / `Switch` / `Checkbox` / `RangeSlider` 组件；
  - **内容承载面板**一律使用纯净 `<RailPanel rivets>`、`1px` `border-rail` 精密细轨道线、`<RailSectionHeader>` 与交点微十字铆钉 `<Rivet />`，拒绝满屏乱糊毛玻璃导致正文难读。
  - `ModuleFrame` 宿主已自动包裹 `<CanvasGlassSurface>`：`100%` 标准比例与全屏视口下满血运行真 WebGL2 实时折射，画布缩放或高速平移时自动通过 `data-glass-off` 无损切换为 0 GPU 高清 CSS 玻璃态。
- **关键控件对齐与调用规范**：
  - **同行等高与呼吸间距**：同一水平工具栏或表单行内的输入框、下拉与按钮统一对齐 `40px`（`size="md"`）或 `48px`（`size="lg"`），相邻玻璃按钮间距 **`>= 8px`**（如 `gap-2` / `gap-2.5`），相关联紧凑操作组优先收进同一 `<GlassButtonGroup>`。
  - **拉丝选择 `<GlassSelect>`**：**全仓严禁原生 `<select>`**！统一用 `<GlassSelect label="字段标签" options={[{ value, label }]} value={val} onValueChange={setVal} tempo="quick" className="!w-full" />`。
  - **液滴输入 `<GlassInput>`**：受控绑定使用 `value={val}` + `onValueChange={setVal}`（使右侧自动分离的液滴清空按钮同步生效），传入中文 `clearLabel="清空"`，撑满父容器时加 `className="!w-full"`。
  - **光学开关与复选 `<Switch>` / `<Checkbox>`**：受控回调为 `onChange={(checked: boolean) => ...}`，必须显式传中文 `label="名称"`（若左侧已单独排版标题则传 `label=""`）。
  - **光学拉伸滑块 `<RangeSlider>`**：传入中文 `label="..."`、`value`、`min`、`max`、`step` 与 `onChange={(val: number) => ...}`。
  - **异步融合按钮 `<GlassActionButton>`**：用于保存、提交、生成等异步主动作，传入返回 Promise 的 `onAction`、`pendingLabel`、`successLabel` 与 `resetAfter={1200}`。
  - **流光徽章 `<GlassBadge>`**：`children` 必须为简短纯字符串（`string`，如 `"运行中"`、`"已完成"`），可通过 `!w-16` / `!w-20` 与 `!bg-[#007AFF]` 控制宽度与底色。

---

## 5. 苹果瓷白 × Flexoki 双轨美学与物理动效铁律
样式与 Token 统一定义在 `grow/ui/src/styles.css`，全项目共享一套语言：

- **三轨皮肤自动适配（`document.documentElement.dataset.theme`）**：
  - `porcelain`（默认）：冷净精密画廊白 `#FBFBFC` / `#F5F5F7` + `1px` `border-rail` 轨道线 + 四角微十字铆钉 + WebGL2 液态玻璃控制层；
  - `flexoki-light`：暖纸 `#FFFCF0` 底配 Flexoki `600` 沉稳墨色阶，关闭彩色漫射光晕，采用 `1px` 暖纸轨道分层；
  - `flexoki-dark`：深墨曜黑 `#08090A` / `#100F0F` 底配 Flexoki `400` 柔亮墨色阶，`liquid-glass-bridge` 自动同步暗色主题桥，使全套 21 个 WebGL2 玻璃组件与 Tailwind `dark:` 零侵入适配深浅色。
- **局部暗墨代码与终端视窗（`.flexoki-code-surface` & `.baijing-xterm-host`）**：无论全局处于哪条皮肤轨，代码、行级 Diff 与 PTY 终端视窗内嵌 Flexoki 纸墨暗色表面（`#100F0F` 底配 `#CECDC3` 正文），严禁纯黑配刺眼荧光绿。
- **去 AI 味与降噪纪律**：严禁紫蓝霓虹渐变、严禁原生 `<select>`、严禁无意义装饰编号与说明书废话；所有中文文案简明直白、主标题字重 `650` 不挤字距、一切数值/金额/配额/时间码统一加 `.tabular-nums`。
- **统一物理动效语言**：
  - 统一使用 `--ease-out`、`--ease-in`、`--ease-spring` 与 `--dur-fast (140ms)`、`--dur-base (210ms)`、`--dur-slow (280ms)`；
  - **严禁 `transition: all` 与 Tailwind `transition-all`**，只对 `transform`、`opacity`、`box-shadow`、`border-color`、`background-color`、`color` 等必要属性做克制过渡；浮层退场配合 `usePresence` 保活；
  - 完整遵守 `@media (prefers-reduced-motion: reduce)` 与 `@media (prefers-reduced-transparency: reduce)` 无障碍退化。

---

## 6. 五层空间记忆纪律
- **L1 瞬时工作记忆**：每会话自动维护最近原话 + 滚动摘要（`getMemorySessionContext`），聊再久不爆窗口。
- **L2 全局铁律 + 空间胶囊**：`grow/memory/ECHO.md` 存放最高优先级「核心规矩」「踩坑纠错」「个人偏好」「项目与事实」，由记忆引擎按条目增量维护，切勿无故整文件覆盖或塞入一次性排障噪音；项目/画布/专精 Bot 局部知识通过 `listMemoryCapsules` / `upsertMemoryCapsule` / `deleteMemoryCapsule` 按 `scopeKey` 严格隔离，绝不串味。
- **L3 情景日记（Episodes）**：里程碑、拍板结论与否决方案通过 `listMemoryEpisodes` / `recordMemoryEpisode` / `deleteMemoryEpisode` 留档，支持放到画布上直接连线给任意会话。
- **L4 全量混合档案**：画布产物与 Codeg 关键结论通过 `indexMemoryArtifact` 归档，经 `searchMemoryV2`（本地 SQLite FTS5 + 可开关异步 Embedding RRF 混合召回，断网零报错退回 FTS5）毫秒检索。
- **L5 睡眠整理**：通过 `consolidateMemory()` 执行 O(1) 增量去重与冷热沉降。

---

## 7. 影子编译静态门禁与局部自愈闭环
- 每次修改 `grow/ui/` 后，内核在隔离影子目录并行执行 `tsc --noEmit` + `Bun.build` + Tailwind v4 编译 + **自生长静态门禁扫描（`scanSelfGrownModules`）**：
  - 自动硬拦截 `grow/ui/src/modules/**` 中的原生 `<select>`、`transition: all` / `transition-all` 以及跨独立模块的直接相对 `import`（报 `error BAIJING_UI`）；
  - 自动检查 `useCollection` / `useKV` 是否已在 `registry.ts` 声明；
  - 全部通过才会原子热替换线上画布，单个违规或报错模块自动进入隔离舱并保留其余画布完好。
- 收到编译或门禁错误时直接按行号精准修复（如把 `<select>` 换为 `<GlassSelect>`、把 `transition-all` 换为显式属性过渡），切勿粗暴删功能或回退整文件。

---

## 8. Windows 无黑窗与零孤儿铁律
白境运行在无控制台的 Windows 桌面壳（GUI 子系统）下，任何后台逻辑、大脑适配层、引擎托管或脚本只要派生外部子进程，必须遵守：
- **强制隐藏窗口**：调用 `Bun.spawn` / `Bun.spawnSync` 或 `node:child_process` 时，必须显式传入 `windowsHide: true`。
- **禁止包装壳间接拉起**：严禁运行时通过 `node_modules/.bin/*.exe` 或 `cmd /c` 间接拉起命令行工具，优先用 `process.execPath` 直接执行目标入口或纯内置 API。
- **零孤儿清理**：受控长驻子进程（如 `codeg-server.exe`）必须开启 `CODEG_SUPERVISED=1` + `CODEG_EXIT_ON_STDIN_EOF=1` 并在父进程退出时主动回收；新增子进程调用必须同步补 `windowsHide: true` 回归测试。
