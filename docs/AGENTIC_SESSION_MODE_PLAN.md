# 主动压缩会话模式（`sessionMode: 'agentic'`）设计文档

> 目标读者：`ST-Agentic` 维护者与 Wave 并行实现者。
> 上游参考实现：`F:/projects/st/billion-context`（下文简称 **bili**），其 `kernel/` 是零 I/O、零宿主依赖的压缩内核，本节只提取**机制**，不复刻其产品形态。
> 相关既有文档：`docs/ARCHITECTURE.md`（§3 三层上下文 / §3.2 高低水位压缩 / §4.1 VFS 拓扑）、`docs/CONTEXT_COMPACTION_PLAN.md`（四层纵深防御）、`docs/UI_DESIGN_SYSTEM.md`。

---

## 0. 一句话方案

把「什么时候压缩上下文」这个决策从**水位裁决**（系统每轮估算 token，越过 `watermark.high` 才原子重整）下沉给**模型自己**：新增第三种 `sessionMode: 'agentic'`，模型通过 4 个新内置工具（`compress_context` / `decompress_context` / `search_context` / `context_status`）主动把某段历史折叠成一段摘要（只留摘要，原文落盘到 `/history/blocks/bNNN.md`），需要细节时再按块号把原文**召回**回上下文。系统的水位压缩退化为**兜底保险丝**。

四条硬约束（后三条是 v2 修订新增，见 §12）：

1. **只在 Layer 1 尾部追加或替换 header 区，绝不倒插历史**，守住 KV 前缀不变性。
2. **模型可见的是「逻辑单元」而非物理消息**：可压缩范围由一次「装配规划」产出（含每单元的 token 估算、来源层、保护区、风险等级），模型据此决定压什么（§12.3）。
3. **压缩后的 chat message 由预设决定呈现形态与位置**：块摘要通过 `{{agenticBlocks}}` / `{{agenticBlocksTail}}` 等宏暴露，预设自定义消息处理接管渲染（§12.5）。
4. **`compress_context` 不在本轮生效，只在下次生成链首个往返前提交**（deferred commit）。同一生成链内做任何 Layer 1 变更都等于作废自己刚付过的缓存（§12.5/§12.6）。

---

## 1. 背景：现有设计的边界与它解决不了的问题

### 1.1 现状（已核实）

| 能力 | 现有实现 | 局限 |
| :--- | :--- | :--- |
| 上下文组装 | `ContextAssembler.assemble()`（`src/core/context/context-assembler.ts:1471`），Layer 0 静态前缀 / Layer 1 `TrajectoryStore` 轨迹 / Layer 2 尾部动态区 | 压缩粒度与时机完全由系统决定 |
| 持久轨迹 | `TrajectoryStore`（`src/core/context/trajectory-store.ts:382`），`applyCompaction()`（`:721`）原子替换 Layer 1 | 只有一种压缩产出形态（归档索引 / 兜底摘要） |
| 水位压缩 | `WatermarkCompactor.compact()`（`src/core/context/watermark-compactor.ts`），动作 A 归档 `/history/chunk-NNN.md`、动作 B 折叠陈旧只读 `tool_result`、动作 C 驱逐 Read-Set | **全量**重整：一旦触发就按「最早 N 个完整 turn」切，模型无法只压它已经不再需要的那一段 |
| 触发点 | `agent-runner.ts:3342` 轮内强制压缩；`pipeline-orchestrator.ts:3666` `maintenance` 阶段 `watermark.high` 判定 | 模型对「自己哪段历史已经没用了」最有信息优势，却无法表达 |
| 召回 | `search_history` / `read_history`（`src/core/tools/history-tools.ts`）读 `/history/*` | 召回是「再读一遍文件」，无法把原文**放回对话位置**，模型得重新解析 |
| 记忆模式 | `SessionMode = 'persistent' \| 'ephemeral'`（`src/core/types/settings.ts:46`） | 二选一：要么全留（撞窗口），要么全丢（失忆） |

### 1.2 现有水位压缩的两个真实痛点

1. **切分粒度不由信息价值决定，而由轮次顺序决定**。`groupLayer1Turns()` 只能从头部按 turn 原子切；模型刚写完 `/output.md` 的那三轮早已无用，却因为「最近 K 轮保留」策略赖在上下文里；而 40 轮前的一段关键设定，因为顺序靠前被优先归档。
2. **召回是「重读文件」，不是「恢复上下文」**。`read_history` 回来的是一段文本，模型需要自己重建「这段是第几轮、谁说的、当时工具返回了什么」。

bili 的核心洞察是：**压缩是模型的认知行为，不是调度器的内存管理行为**——所以它把 `compress` 做成一个普通工具，把「已压缩区间」做成显式的块账本（block ledger），把「解压」做成把原文塞回原位。

---

## 2. 设计目标与非目标

### 2.1 目标

| # | 目标 | 验收方式 |
| :--- | :--- | :--- |
| G1 | 模型可主动折叠任意**连续、turn 原子**的历史区间，只保留自写摘要 | 单测：折叠后 `getMessages()` 中该区间被 1 条摘要载体消息替代，token 下降 |
| G2 | 模型可按块号召回原文（原地回填或注入到尾部） | 单测：`decompress_context` 后原文重新出现在 `getMessages()` |
| G3 | 折叠动作**不破坏 Layer 0 / 已冻结前缀**，且只在 Layer 1 **尾部**产生新字节 | 单测：`computeLayer0StaticFingerprint` 前后一致；折叠前已存在消息逐字节不变 |
| G4 | 账本随 `(messageId, swipeId)` 分支快照一起回滚，Swipe/Regenerate 不产生悬挂块 | 单测：折叠 → `recordCheckpoint` → 追加 → `restoreBranch` → 账本回到折叠后状态 |
| G5 | 系统水位压缩仍作为兜底，且与模型压缩共享同一账本（不重复压同一段） | 单测：模型折叠后触达水位，动作 A 从「未被块覆盖」的头部继续 |
| G6 | 完全向后兼容：`persistent` / `ephemeral` 行为逐字节不变 | 全量回归 + `npm test` |

### 2.2 非目标（明确不做）

- **不做** bili 的 SQLite 存储、CCR 到达即替换、T2/T3 多级代际蒸馏、跨会话检索索引。这些与 ST 的「单聊天 + `chat_metadata`」模型不匹配，且当前阶段无收益。
- **不做** 模型自选「摘要生成用的模型」。摘要就是模型自己写的 `content`（它本来就在上下文里，已经付过一次费）。
- **不做** 自动改写历史消息正文来插入 `<acp>` 标签（见 §5.4 的取舍）。

---

## 3. 三个关键设计决策（含取舍）

### 决策 D1：`SessionMode` 扩为三值，而不是新增 `compression.mode` 子配置

```ts
// src/core/types/settings.ts
export type SessionMode = 'persistent' | 'ephemeral' | 'agentic';
```

理由：`agentic` 模式的**上下文拓扑与 `persistent` 完全一致**（同一套 `TrajectoryStore`、同一套 `(messageId, swipeId)` 检查点、同一套 Layer 0 冻结），差异只在「压缩由谁发起」。把它做成 `AgentProfile` 上的一个正交开关（如 `agenticCompaction?: boolean`）会让 `sessionMode === 'persistent'` 的 24 处判断点（`agent-runner.ts` 11 处、`context-assembler.ts` 9 处、`pipeline-orchestrator.ts` 2 处、`index.ts` 1 处）全部退化为「persistent 且…」的复合条件，容易漏改。

三值形态下，所有现有 `=== 'persistent'` 判断通过一个**唯一的语义入口**收敛：

```ts
// src/core/types/settings.ts（或 core/context 下）
/** True for both 'persistent' and 'agentic' — both own a TrajectoryStore thread. */
export function isTrajectorySession(mode: SessionMode): boolean {
    return mode === 'persistent' || mode === 'agentic';
}
```

改造规则：**凡判断「是否有持久轨迹」→ 用 `isTrajectorySession()`；凡判断「是否启用模型主动压缩」→ 用 `mode === 'agentic'`**。禁止出现 `mode !== 'ephemeral'` 这种写法。

迁移：`src/core/config/normalize.ts:362` 的

```ts
const sessionMode = raw.sessionMode === 'ephemeral' ? 'ephemeral' : 'persistent';
```

改为白名单回落（未知值一律 `persistent`，绝不因拼写错误静默升级为主动模式）：

```ts
const sessionMode: SessionMode =
    raw.sessionMode === 'ephemeral' || raw.sessionMode === 'agentic' ? raw.sessionMode : 'persistent';
```

### 决策 D2：复用 `TrajectoryStore.applyCompaction()`，块账本作为**旁挂状态**而非消息内容（v2：改为「提交时」执行，见 §12.6）

两条候选路线：

| 方案 | 做法 | 优点 | 致命问题 |
| :--- | :--- | :--- | :--- |
| **A. 引用标签内嵌**（bili 形态） | 每条消息正文前缀 `<acp tokens=..>m00123</acp>`，折叠时用带 ref 的摘要替换区间 | 模型天然看到 ref，零额外工具调用即可引用 | ① 每条消息正文被改写 → 违反 Append-Only 不变性（`ARCHITECTURE.md` §1.2 第 1 条）；② 工具调用参数/`tool_result` 结构化内容被污染；③ 与 `pre-send-transform` 的缓存态（`{cached:true}`）冲突 |
| **B. 旁挂账本 + 摘要载体消息** | 账本记 `ref → 消息序号`，折叠时用一条 system 摘要消息替换区间；ref 只在 `context_status` 的输出与工具描述里出现 | 历史消息**逐字节不变**；结构化内容不被污染；与现有 `applyCompaction` 的 `compactionHeaderCount` 语义天然吻合 | 模型不能「扫一眼历史就看到 ref」，必须调 `context_status` |

**选 B。** ST-Agentic 的第一不变量（前缀逐字节冻结）优先级高于 bili 的「零成本引用」；而 bili 自己也在 `render-refs.ts` 里为「host 重发原文」打了补丁（`deferred` ref 保持未打标签的字节），说明内嵌路线在字节稳定性上是脆弱的。B 的代价（一次 `context_status` 调用）远小于 A 的代价（整段历史被重写、缓存全灭）。

摘要载体消息形如：

```text
<context-block id="b0003" refs="m0041-m0078" tier="1" tokens="18420→612" turns="4">
[区间 m0041–m0078 · 第 12–15 轮] 角色在银莲花谷与守卫队长交涉，获知商队失踪与北境封锁；工具侧确认了 /lorebooks/world/银莲花-12.md 的势力表；决定次日北上。
</context-block>
```

- `role: 'system'`，由 `applyCompaction({ compactedMessages, compactionHeaderCount })` 作为 **header 区**插入 Layer 1 头部（沿用现有 `<history-archive-index>` / `<history-summary` 的 header 识别机制，只需在 `isCompactionHeaderMessage()` 中追加 `<context-block` 前缀识别）。
- 多条块按 `b` 编号升序排列，天然构成一段稳定前缀：**只有新折叠时才在 header 区尾部追加一条**，历史块消息字节不变 → 前缀缓存命中。

### 决策 D3：原文存储 = `/history/blocks/bNNN.md`，召回 = 原地回填（默认）

- 折叠时把区间原文（经 `cleanMessageForChunkArchive()` 剥离 Layer 2 瞬时标签）写入 `/history/blocks/bNNN.md`，走 `VirtualFileSystem.writeHistoryInternal()`（`src/core/vfs/filesystem.ts:941`，`HistoryMount.writeInternal` 仅内部可写）。
- **不占用 `chunk-NNN` 命名空间**：`chunk-*` 属于水位压缩的动作 A（`archivedUpToChunk` 单调递增计数），两套编号混用会破坏 `formatArchiveIndexMessage()` 的索引语义。
- 召回两种形态，由参数选择：
  - `mode: 'inline'`（默认）：原文**原地替换**摘要载体消息，`applyCompaction` 重建 Layer 1（这是唯一允许的「非追加」变更——它是模型的显式请求，且只影响该块之后的前缀，与水位压缩同性质）。
  - `mode: 'tail'`：不动历史，把原文作为一条 `user` 角色的检索结果追加到 Layer 1 尾部（**推荐**，用于「只想看一眼细节」的场景，缓存代价最小）。
  - `mode: 'peek'`：只返回预览（≤2000 字符，每消息 ≤200 字符），不改轨迹。默认先 `peek`。

---

## 4. 模块设计

### 4.1 新增文件与职责

```text
src/core/context/
├── compression-ledger.ts      # 新：块账本（纯数据 + 纯函数，无 I/O）
├── block-format.ts            # 新：块消息渲染 / 解析 / 区间合法性校验（纯函数）
├── agentic-compactor.ts       # 新：把「折叠一个区间」落到 TrajectoryStore + /history（有 I/O，依赖 VFS）
└── watermark-compactor.ts     # 改：新增 ledger 感知（动作 A 跳过已被块覆盖的头部区间）
src/core/tools/
└── context-tools.ts           # 新：compress_context / decompress_context / search_context / context_status
src/core/bridge/
└── tool-context.ts            # 改：ToolExecutionContext 新增只读端口 `compression?: ToolCompressionApi`
src/core/types/
└── settings.ts                # 改：SessionMode 三值 + AgentProfile.compression?
```

**核心不变量：`compression-ledger.ts` 与 `block-format.ts` 必须是纯函数模块**（不 import `VirtualFileSystem`、不 import `HostBridge`），这样它们能进 `src/core/context` 并在 Node 单测里零依赖跑通；所有 I/O 收敛在 `agentic-compactor.ts` 与 `context-tools.ts`。

### 4.2 账本数据结构

```ts
// src/core/context/compression-ledger.ts
export const COMPRESSION_LEDGER_VERSION = 1;

export interface CompressionBlock {
    /** `b0001` 起，单调递增，永不复用。 */
    blockId: string;
    /** 摘要（模型原文，未加工）。 */
    summary: string;
    /** 被折叠消息的稳定引用区间（含两端），如 `{ start: 'm0041', end: 'm0078' }`。 */
    refs: { start: string; end: string };
    /** 被折叠消息条数（用于 status 展示与 token 估算）。 */
    messageCount: number;
    tokensBefore: number;
    tokensAfter: number;
    /** 折叠时刻的 turn 数（用于「存活轮数」统计，预留代际蒸馏扩展）。 */
    turnCount: number;
    /** 原文落盘路径，`/history/blocks/b0003.md`。 */
    archivePath: string;
    /** 0 = 活跃（摘要常驻上下文）；1 = 已解压回填（摘要已从 Layer 1 移除）。 */
    state: 'active' | 'expanded';
    createdAt: number;
}

export interface CompressionLedger {
    version: typeof COMPRESSION_LEDGER_VERSION;
    /** 当前 agent 线程的引用映射：`m0041` → Layer 1 消息序号。 */
    refToIndex: Record<string, number>;
    /** 已分配的最大消息引用序号（单调递增，永不复用）。 */
    nextRef: number;
    blocks: CompressionBlock[];
    /** 最近一次 nudge 时的 token 快照，用于「增长多少才再提醒」。 */
    lastNudgeTokens: number;
    /** 已分配的最大块号。 */
    nextBlockIndex: number;
}
```

**为什么 ref 要单独编号而不是直接用数组下标？** 因为 `applyCompaction` 会重建 `messages` 数组、水位压缩会切头，下标不稳定；而 `m0041` 一旦分配给某条消息就永久指向它（即使它后来被折叠进块、或被归档进 `chunk-NNN.md`）。这是 bili 最关键的一条经验：**引用编号永不复用**，否则模型的引用会静默指向错误内容。ref 分配在 `appendMessages` 时进行（每追加一条消息 `nextRef += 1`）。

### 4.3 账本状态归属：`TrajectoryStore` 内的 per-thread 字段

账本必须随分支回滚，因此**不能**放在 `ChatDataStore` 的独立命名空间，而应挂在 `TrajectoryStore` 的线程状态上：

```ts
// src/core/context/trajectory-store.ts
interface InternalTrajectoryState {
    // ... 现有字段
    ledger: CompressionLedger;
}
```

- `BranchCheckpoint` 新增 `ledgerSnapshot?: CompressionLedger`（深拷贝），`restoreBranch()` / `restoreBeforeMessage()` 一并恢复。
- `SerializedAgentTrajectory` 新增 `ledger?: CompressionLedger`（可选，缺省时按「无块」处理 → 老存档零迁移成本）。
- 新增公开方法（**只增不改**，不触碰现有签名）：

```ts
getLedger(agentId?: string): CompressionLedger;
replaceLedger(ledger: CompressionLedger, agentId?: string): void;
/** 追加一条块并同步 refToIndex；返回新账本（不可变更新）。 */
appendBlock(block: CompressionBlock, agentId?: string): void;
/** 把块标记为 expanded 并释放其 refToIndex 条目。 */
expandBlock(blockId: string, agentId?: string): CompressionBlock | undefined;
```

> ⚠️ `trajectory-store.ts` 与 `tool-context.ts` 属于**冻结契约**（`AGENTS.md` Parallel Worker Rules）。本设计对它们的改动必须由 Coordinator 一次性落地，并行 worker 只能消费。

### 4.4 工具契约

工具通过 `ToolExecutionContext` 的新只读端口注入，**不直接 import VFS**（保持 `tools/` 对 `vfs/` 的单向依赖现状，便于在 sidegen / trigger 上下文中复用）：

```ts
// src/core/bridge/tool-context.ts
export interface ToolCompressionApi {
    /** 读取当前 agent 的账本快照。 */
    getLedger(): CompressionLedger;
    /** 当前 Layer 1 消息的引用与元信息（用于 status 渲染）。 */
    listRefs(): Array<{ ref: string; index: number; role: string; tokens: number; preview: string; folded: boolean }>;
    /** 折叠一个闭区间；返回落盘后的块。 */
    foldBlock(input: {
        startRef: string;
        endRef: string;
        summary: string;
        signal?: AbortSignal;
    }): Promise<CompressionBlock>;
    /** 召回一个块；`inline` 会重建 Layer 1。 */
    expandBlock(input: {
        blockId: string;
        mode: 'peek' | 'tail' | 'inline';
        maxChars?: number;
    }): Promise<{ block: CompressionBlock; restored: CanonicalMessage[] }>;
}
```

`createToolExecutionContext()`（`src/core/tools/builtin.ts:80`）新增可选 `compression?: ToolCompressionApi`，由 `agent-runner.ts:2539` 在 `sessionMode === 'agentic'` 时注入 `new AgenticCompactor({ store: this.trajectoryStore, vfs: this.vfs, target, agentId })`。非 agentic 会话不注入 → 四个工具**不出现在工具表里**（`createBuiltinTools()` 按 `ctx.compression !== undefined` 过滤，或由 registry 在装配阶段裁剪），避免向 persistent/ephemeral 模型暴露无用工具定义（工具定义占 Layer 0 字节，且会破缓存指纹）。

#### 工具 1：`compress_context`

```ts
const COMPRESS_CONTEXT_SCHEMA = z.object({
    content: z.string().describe(
        'ONE plain string holding every range you want to fold. Each block starts with its own '
        + "'m00150–m00220 topic' header line, followed by that range's summary. "
        + 'Fold everything you keep in THIS single call — never split one batch across several calls '
        + '(each call rewrites the tail prefix and re-bills it).',
    ),
});
```

**刻意沿用 bili 的「单字符串多段」形态**（`kernel/src/compress-tools.ts` + `parse-compress-input.ts`）：一次调用可折叠多个区间，避免模型「一个区间一次调用」导致的前缀重写税（bili 实测 555K 会话里 5 次单区间调用重计费 1.38M tokens）。解析器需要**宽容**：接受 array、单引号 JSON、扁平单区间、截断前缀，并在失败时返回结构化诊断（`kind: 'ok' | 'empty-input' | 'missing-content' | 'malformed-json' | 'no-valid-ranges'`），而不是抛异常让模型猜。

单段解析结果：

```ts
interface ParsedRange {
    startRef: string;   // 'm0041'
    endRef: string;     // 'm0078'
    topic?: string;     // '银莲花谷交涉'
    summary: string;    // 其余正文
}
```

**区间合法性（fatal 则整段拒绝并回显原因）**：

| 校验 | 规则 | 拒绝文案要点 |
| :--- | :--- | :--- |
| 引用存在 | `mNNNNN` 必须在 `refToIndex` 中 | 「m0041 不在当前会话可见范围内」 |
| 区间连续 | `start ≤ end`（反转则自动 swap 并提示，同 bili `boundaries.ts:146`） | 「已自动归一化方向」 |
| turn 原子 | 用 `groupLayer1Turns()` 对齐到完整 turn 边界（**加宽不截断**） | 「区间已扩展到包含完整的工具调用链」 |
| 不切工具链 | `tool_calls → tool` 配对不得跨区间边界 | 同上层，自动加宽 |
| 保护区 | 最近 `keepRecentTurns`（默认 2）个 turn、当前轮在飞消息、Layer 0 一律不可折叠 | 「最近 2 轮受保护」 |
| 不重叠 | 与已有 `active` 块区间不重叠（重叠则自动合并进新块） | 「与 b0002 重叠，已合并」 |

#### 工具 2：`decompress_context`

```ts
z.object({
    blockId: z.string().describe("Block id like 'b0003', or 'list' to enumerate blocks."),
    mode: z.enum(['peek', 'tail', 'inline']).default('peek'),
    max_chars: z.number().int().min(200).max(8000).default(2000),
})
```

- `peek`：返回 `buildRestoredContentPreview()` 形态的预览（首 2000 字符，每消息 200 字符），不动轨迹。
- `tail`：把原文以 `user` 角色追加到 Layer 1 尾部（带 `<context-block-recall id="b0003">` 包裹），`state` 保持 `active`。
- `inline`：调 `applyCompaction()` 把摘要载体消息替换回原消息，`state → 'expanded'`，`refToIndex` 重建。

#### 工具 3：`search_context`

语义检索**当前层 1 可见消息 + 已折叠块的摘要**（不只是 `/history/` 文件）：返回 `{ ref, role, snippet, blockId? }`。实现复用 `grepLinesInText` 与现有 `search_history` 的 fuzzy 排序，只是搜索源从 `/history/**` 扩展到「账本块摘要 + 活跃消息文本」。**不新建索引结构**——ST 的聊天体量（数千条消息）线性扫描 < 10ms。

#### 工具 4：`context_status`

零副作用，输出（bili `nudge-text.ts` 的 `formatBreakdown` / `formatRanges` / `formatBlockMap` 三件套精简版）：

```text
Context: 41,320 / 200,000 tokens (21%)
  system 4,120 | tool 12,900 | summaries 2,340 | text 21,960

Compressible ranges (oldest first):
  m0012–m0039   28 msgs  18.4k  [tool 72%]
  m0041–m0058   18 msgs   9.1k  [text 88%]
  ⚠️ m0060–m0072 13 msgs  7.7k  [PROTECTED: last 2 turns]

Blocks:
  b0001=m0001–m0011 t1  9.2k→380
  b0002=m0012–m0040 t1 18.4k→610

💡 Fold every range you keep in ONE compress_context call.
```

### 4.5 nudge（主动提示）：只允许出现在 Layer 2 尾部

这是本设计**最容易踩坏缓存**的地方，必须写死：

- nudge 由 `ContextAssembler` 在 Layer 2 尾部渲染（`placement: 'floating_tail'` 的等价物），**绝不**倒插进 Layer 1 或 Layer 0。
- 节奏：**固定 token 增长步长**（默认 `50_000`，与 bili 一致，不随窗口缩放），即 `currentTokens - ledger.lastNudgeTokens >= step` 才提醒一次，并回写 `lastNudgeTokens`。加上紧急档：`currentTokens >= safeInputBudget * 0.9` 时改为 `emergency` 文案。
- 文案基调（照抄 bili 的判断）：**「这是效率提示，不是溢出警告」**——否则模型会为了「避免崩溃」而过度压缩，把有用的设定折成一句废话。
- 紧急兜底路径**不依赖模型**：复用既有 `resolveEffectiveContextBudget()`（`src/core/context/context-budget.ts:188`）的 `preFlightThreshold` 与 `parseContextOverflowError()`（`src/core/llm/errors.ts`）自愈回路，触发时走现有 `WatermarkCompactor.compact({ force: true })`。

### 4.6 与水位压缩的协同（G5）

`WatermarkCompactor` 需要**最小改动**（3 处）：

1. 入口处读取账本，动作 A 的切分起点从「Layer 1 头部第一个 turn」改为「**头部连续 header 消息之后**的第一个 turn」——已被 `<context-block>` 覆盖的区间不重复归档。
2. 动作 A 生成的 `<history-archive-index>` 消息插入位置：**排在所有 `<context-block>` 之后**，保持 header 区「块消息（按 b 升序）→ 归档索引 → 兜底摘要」的稳定顺序。
3. 动作 B/C 保持不变（折叠陈旧 `tool_result`、驱逐 Read-Set 与块账本正交）。

`pipeline-orchestrator.ts:3657` 的 `if (agent.sessionMode !== 'persistent') continue;` 改为 `if (!isTrajectorySession(agent.sessionMode)) continue;`，**并额外加一个判断**：`agentic` 模式下若账本 `lastNudgeTokens` 显示模型已主动压缩过（`blocks.some(b => b.state === 'active')`），水位阈值临时提升 10%（给模型一次主动机会，避免系统抢在模型前面把它的判断覆盖掉）。

---

## 5. 关键实现细节

### 5.1 折叠的执行序列（`AgenticCompactor.foldBlock`）

```text
1. 解析区间 → 对齐 turn 边界（groupLayer1Turns）→ 排除保护区
2. 收集原文消息，stripTransientPromptTags() 剥离 Layer 2 瞬时标签
3. 原文落盘：vfs.writeHistoryInternal(`/history/blocks/${blockId}.md`, markdown)
4. 构造块消息（<context-block ...>），插入 header 区（按 blockId 升序）
5. 调 store.applyCompaction({
       compactedMessages: [...headers, ...restOfLayer1],
       archivedUpToChunk: store.getArchivedUpToChunk(agentId),   // 不变
       compactionHeaderCount: headers.length,
       turnEndCounts: 重新计算,
   })
6. 账本：blocks.push({ ...state: 'active' })；refToIndex 中被折叠的 ref 标记 folded
7. 返回块摘要给模型（含 tokensBefore→tokensAfter 与 archivePath）
```

**为什么用 `applyCompaction` 而不是 `appendMessages`？** 因为折叠是「替换 Layer 1 中的一段」，必须原子。`applyCompaction` 已经做了两件正确的事：① 按 `canonicalStringify` 匹配复用未变消息的 `transformStates`（缓存态不丢）；② 重算 `turnEndCounts`。唯一要注意的是 `archivedUpToChunk` 传当前值（块折叠与 chunk 归档是两套计数）。

### 5.2 前缀缓存不变性证明（G3）

设折叠前 Layer 1 = `[H_1..H_k] + [M_1..M_n]`，折叠区间 `M_i..M_j`。

- 折叠后 = `[H_1..H_k, B] + [M_1..M_{i-1}, M_{j+1}..M_n]`（`B` 为新块消息）。
- `H_*` 与 `M_1..M_{i-1}` 逐字节不变 ✓（`applyCompaction` 只做数组重建，`freezeCanonicalMessage` 保证对象不变）。
- `M_{j+1}..M_n` 逐字节不变 ✓，但它们的**前缀位置变了** → 该区间的前缀缓存失效，这是折叠的固有代价（与水位压缩相同性质）。
- Layer 0 与 `tools` 序列化不受影响 ✓（`computeLayer0StaticFingerprint` 的输入未变）。

**结论**：一次折叠 ≈ 一次水位压缩的缓存代价，换取的是「模型自主决定折叠哪一段」。因此工具描述与 nudge 文案必须**反复强调一次调用折叠全部区间**（决策 D2 的 bili 教训）。

### 5.3 分支与 Abort 安全（G4）

- `foldBlock` / `expandBlock` 全程接收 `AbortSignal`，在 `writeHistoryInternal` 前、`applyCompaction` 前各检查一次（`throwIfAborted`）。写入 `/history/blocks/*` 是 `saveChatDebounced()` 的 metadata 写，与轨迹同一次 save 落盘，不会出现「原文已写、轨迹未改」的半状态。
- 账本随 `BranchCheckpoint.ledgerSnapshot` 回滚；`restoreBeforeMessage()`（无更早检查点时清空 Layer 1）同时清空账本。
- `pruneFromMessage(messageId)` 需级联删除 `messageId` 之后的块（`block.refs.end` 对应消息已被删除）与对应 `/history/blocks/*.md`。

### 5.4 明确不采用的 bili 特性（并说明原因）

| bili 特性 | 不采用原因 |
| :--- | :--- |
| 消息正文内嵌 `<acp>` 标签 | 破坏 Append-Only 字节不变性（见 D2） |
| T2/T3 代际蒸馏（摘要再摘要） | ST 单会话体量下收益低；账本已留 `tier` 字段与 `turnCount`，未来可加 |
| `retire` / `restore` / `rewrite` 三件套 | `expand` + 重新 `compress` 已覆盖；`rewrite` 会改写 header 区历史块 → 破缓存 |
| CCR 到达即替换（超阈值 `tool_result` 存外部、占位符入上下文） | ST-Agentic 已有等价的 `TransientToolSpillStore`（`context-budget.ts:302`，32KB 硬闸门 + `/tmp/tool-spill/*`），无需重复实现 |
| SQLite 12 表存储 | `chat_metadata` + `TrajectoryStore.serialize()` 已是项目既有持久化契约 |

---

## 6. 数据契约变更清单

| 文件 | 变更 | 兼容性 |
| :--- | :--- | :--- |
| `src/core/types/settings.ts` | `SessionMode` 加 `'agentic'`；`AgentProfile` 加可选 `compression?: { nudgeStepTokens?: number; keepRecentTurns?: number; maxBlocks?: number }`；新增 `isTrajectorySession()` | 可选字段，老预设零影响 |
| `src/core/config/normalize.ts` | 白名单回落；`normalizeCompressionSettings()` | 未知值 → `persistent` |
| `src/core/config/defaults.ts` | `createDefaultMainAgent()` 保持 `'persistent'`（**不**默认开启主动模式）；新增 `DEFAULT_COMPRESSION = { nudgeStepTokens: 50_000, keepRecentTurns: 2, maxBlocks: 200 }` | 默认行为不变 |
| `src/core/context/trajectory-store.ts` | per-thread `ledger`；`BranchCheckpoint.ledgerSnapshot`；`SerializedAgentTrajectory.ledger?`；5 个新公开方法 | 序列化版本仍为 `version: 1`（新字段可选，`deserialize` 缺省补空账本） |
| `src/core/context/watermark-compactor.ts` | 动作 A 跳过块覆盖区间；header 排序；`isCompactionHeaderMessage()` 识别 `<context-block` | 非 agentic 会话行为不变 |
| `src/core/bridge/tool-context.ts` | `ToolExecutionContext.compression?: ToolCompressionApi` | 只增 |
| `src/core/tools/builtin.ts` | `BUILTIN_TOOL_NAMES` 追加 4 个（15 → 19）；`createBuiltinTools()` 按上下文过滤 | 非 agentic 工具表不变 |
| `src/core/tools/context-tools.ts` | 新增 | — |
| `src/index.ts` | `getWatermarkStatuses()` 纳入 `agentic`；新增 `getCompressionLedger(agentId)` / `expandAgentBlock(agentId, blockId)` 服务 | UI 侧新增 |
| `src/ui/store/app-store.ts` | `AgentWatermarkStatus` 加可选 `sessionMode` 与 `blocks?: CompressionBlockSummary[]`；services 加 `getCompressionLedger` / `expandAgentBlock` | 可选字段 |

---

## 7. UI 设计

遵循 `docs/UI_DESIGN_SYSTEM.md`：所有改动在单一 `<dialog id="agentic-app">` 的 Shadow DOM 内，默认 `dark`，移动端 `< 768px` 触控 ≥ 40×40px、表单字号 ≥ 16px。

### 7.1 `AgentsView`：记忆模式三选一

`src/ui/studio/AgentsView.tsx:1679` 的 `SelectInput<SessionMode>` 选项表追加第三项：

```tsx
{ value: 'agentic', label: t('主动压缩（模型自主折叠与召回历史）') }
```

选中 `agentic` 时：隐藏 `ephemeralWindowSize` 输入，保留 `watermark`（作为兜底阈值）并把 hint 改为「兜底阈值 · 模型未主动压缩时才会触发」，新增「提示步长」数字输入（`compression.nudgeStepTokens`，默认 50000）。

右键菜单（`:1403`）的 `toggle-mode` 从二元切换改为**三态循环** `persistent → agentic → ephemeral → persistent`，菜单项标签随当前值变化；`view-logs` 的 `separatorBefore` 判断条件里的 `agent.sessionMode !== 'persistent'` 改为 `!isTrajectorySession(agent.sessionMode)`。

### 7.2 `CacheStorageView`（历史归档与上下文）：块账本区

在现有水位卡片下方新增「压缩块账本」折叠区（`<details>`，默认展开当 `blocks.length > 0`）：

```text
┌ 压缩块账本 ────────────────────────────── 3 块 · 累计省下 41.2k tokens ┐
│ b0001  m0001–m0011  9.2k→380   [银莲花谷入场]            [召回] [预览] │
│ b0002  m0012–m0040 18.4k→610   [商队失踪线]              [召回] [预览] │
│ b0003  m0041–m0058  9.1k→402   [守卫队长交涉] 已召回      [收起]        │
└────────────────────────────────────────────────────────────────────────┘
```

- `[召回]` → `store.services.expandAgentBlock(agentId, blockId)`（`inline`），成功后 toast 并刷新 token 胶囊。
- `[预览]` → 弹出 `ShadowModal` 展示 `peek` 内容（只读，等宽字体，`overflow: auto`）。
- 移动端：表格改为卡片栈，每卡两行（编号+区间+省下 token / 主题+操作），操作按钮 40×40。

### 7.3 助手胶囊 / Token 胶囊

现有顶部 Token 胶囊在 `agentic` 会话下追加一段 `· N blocks` 后缀；hover 提示列出最近 3 块。

---

## 8. 测试计划

| 层 | 文件 | 用例要点 |
| :--- | :--- | :--- |
| 纯函数 | `tests/unit/context/block-format.test.ts`（新） | 区间解析宽容性（array / 单引号 / 截断）；turn 原子加宽；保护区拒绝；重叠合并 |
| 纯函数 | `tests/unit/context/compression-ledger.test.ts`（新） | ref 永不复用；块号单调；`expandBlock` 幂等；序列化往返 |
| 账本 + 轨迹 | `tests/unit/context/trajectory-store.test.ts`（扩展） | `appendBlock`/`expandBlock`；`BranchCheckpoint.ledgerSnapshot` 随 `restoreBranch` 回滚；`pruneFromMessage` 级联删块；老存档（无 `ledger` 字段）反序列化 |
| 折叠器 | `tests/unit/context/agentic-compactor.test.ts`（新） | 折叠后 `getMessages()` 结构；`/history/blocks/*.md` 落盘内容；Layer 0 指纹不变；`signal` 中止不留半状态 |
| 工具 | `tests/unit/tools/context-tools.test.ts`（新） | 4 个工具的 schema 校验与错误诊断；非 agentic 上下文下工具不存在 |
| 水位协同 | `tests/unit/context/watermark-compactor.test.ts`（扩展） | 动作 A 跳过块覆盖区间；header 顺序（块 → 归档索引 → 兜底摘要） |
| 回归 | `tests/unit/context/context-assembler.test.ts` | `persistent` / `ephemeral` 逐字节不变（快照对比） |

Merge Gate：`npm run typecheck && npm run lint && npx vitest run tests/unit/context tests/unit/tools`。

---

## 9. 实施波次（建议排期）

| Wave | 内容 | Owned Paths |
| :--- | :--- | :--- |
| **W0（Coordinator，串行）** | 契约落地：`settings.ts` 三值 + `isTrajectorySession()`、`normalize.ts`、`trajectory-store.ts` 账本字段与 5 方法、`tool-context.ts` 端口、`builtin.ts` 工具名。**并行 worker 不可触碰这些文件** | 冻结契约 |
| **W1（并行 A）** | `compression-ledger.ts` + `block-format.ts` + 单测（纯函数，零依赖） | `src/core/context/compression-ledger.ts`、`src/core/context/block-format.ts`、`tests/unit/context/{compression-ledger,block-format}.test.ts` |
| **W1（并行 B）** | `agentic-compactor.ts` + 单测（依赖 W0 契约） | `src/core/context/agentic-compactor.ts`、`tests/unit/context/agentic-compactor.test.ts` |
| **W1（并行 C）** | `context-tools.ts` + 单测（依赖 W0 端口签名，可先 mock） | `src/core/tools/context-tools.ts`、`tests/unit/tools/context-tools.test.ts` |
| **W2** | 水位协同（`watermark-compactor.ts` 3 处）+ `pipeline-orchestrator.ts` 判断点收敛 + nudge 注入（`context-assembler.ts` Layer 2 尾部） | 各自独占 |
| **W3** | `index.ts` 服务 + `app-store.ts` + `AgentsView.tsx` + `CacheStorageView.tsx` + i18n（`dict-studio.ts` / `dict-shell.ts`） | UI 独占 |
| **W4** | `ARCHITECTURE.md` §3 增补 §3.4「主动压缩模式」、`docs/TASKS.md` 登记、`CONTEXT_COMPACTION_PLAN.md` 交叉引用 | docs 独占 |

---

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
| :--- | :--- | :--- |
| 模型频繁折叠（每次一区间） | 前缀缓存被反复重写，token 成本反升 | 工具描述 + nudge 双处硬性要求「一次调用折叠全部」；`context_status` 回显上次折叠开销（bili 的 `efficiencyNote`） |
| 模型把关键设定折成一句话 | 剧情断片 | 保护区（最近 2 轮不可折）；`peek` 先于 `inline`；摘要模板要求保留「人物/地点/决定/未结线索」四要素 |
| 账本与轨迹不同步（半状态） | 悬挂块、`expand` 找不到原文 | 折叠序列把落盘与 `applyCompaction` 放在同一同步块内，中间无 `await` 跨越（`writeHistoryInternal` 是内存 map 写 + debounce save） |
| 老存档无 `ledger` | 反序列化崩溃 | `deserialize` 缺省补空账本；`version` 仍为 1 |
| 三值判断点漏改 | agentic 会话丢轨迹 | W0 一次性收敛为 `isTrajectorySession()`；`eslint` 自定义规则（可选）禁止直接写 `sessionMode === 'persistent'` |

---

## 11. 附：与 bili 的机制对照速查

| bili 概念 | ST-Agentic 对应 | 说明 |
| :--- | :--- | :--- |
| `compress` 工具（单字符串多段） | `compress_context` | 形态照搬，理由见 §4.4 |
| `decompress` / `search_context` / `acp_status` | `decompress_context` / `search_context` / `context_status` | 三件套同构 |
| `CompressionBlock` / `CompressionState` | `CompressionBlock` / `CompressionLedger` | 去掉 `tier`/`generation`（预留字段保留） |
| `mNNNNN` 永不复用 | `refToIndex` + `nextRef` | 核心教训，必须实现 |
| `projectUnit`（单一折叠判定出口） | `block-format.ts#resolveFoldRange()` | 校验集中在一个纯函数，工具与水位压缩共用 |
| `computeTurnGroups` | 复用 `groupLayer1Turns()`（`watermark-compactor.ts:217`） | 已存在，无需重写 |
| nudge（固定 50K 步长 + emergency） | Layer 2 尾部注入，同样 50K 步长 | 位置约束见 §4.5 |
| `<acp>` 内嵌 ref 标签 | **不采用**（见 D2） | Append-Only 优先 |
| CCR / SQLite / T2-T3 | **不采用**（见 §5.4） | 已有等价或收益不足 |

---

## 12. v2 修订：可压缩性的「显式契约」、宏化渲染、延迟提交

本章是**对 §0–§11 的正式修订（overrides）**，来源是同一位需求方在评审后提出的四点：

> 「我们需要让 LLM 知道哪些能压缩哪些不能压缩，以及预估压缩范围，因为上下文组织方式会比较复杂，例如 `./temp/Meowssiah.json` 这个预设有自定义消息处理。压缩后的 chat message 或许可以做成 macro，让预设决定插入在哪里。为了缓存命中率，本轮（本次生成链）下调用 compress 不需要立即裁剪，等下一轮（下次生成链）再重新组织 chat message。这样可行吗？」

结论：**四点全部可行，且第 3、4 点在本项目里收益极大**（因为 `ARCHITECTURE.md` §1.2 把「前缀逐字节冻结」列为第一不变量，本项目对「被打断的生成链」的宽容度是 0）。下面逐点给机制。

### 12.1 实测样本：`temp/Meowssiah.json` 为什么迫使我们必须「先规划再压缩」

对该预设做静态解析（36 个 PromptBlock、0 个 TriggerRule、9 条 RegexRule）得到的**上下文形态危险清单**：

| 事实（已核实） | 位置 | 对压缩设计的硬约束 |
| :--- | :--- | :--- |
| `prefix_main` / `prefix_trigger` / `prefix_assistant` 是 `role: 'custom'` 的 **Track A 静态 JSON 数组**，注入一段伪造的 `assistant(tool_calls: context(query:"init_context_00")) → tool(context 结果)` 链 | `promptBlocks[-4]` / `[-3]` / `[-2]` | 一个 PromptBlock 展开成 **2+ 条消息**，其中含 `toolCalls`/`toolCallId` 配对。压缩范围若按「PromptBlock 数量」算就是错的；若按消息算又必须知道这 2 条是**不可分割的单元** |
| `tail_assistant` 同样注入伪造 `assistant(tool_calls) → tool` 链 | `promptBlocks[-2]`，`placement: 'tail'` | 尾部**也存在** tool 配对 → 「`tool` 消息永远在 Layer 1」的假设不成立 |
| `init_user_prompt`（`role: 'user'`）与 `prefix_main` 一起构成「开场白 + 首轮请求」 | `promptBlocks[-5]` | 压缩起点之前有一个**假 user 消息**，模型可能把它当真实历史 |
| `opt_extra_history_review` / `opt_format_summary` 用 `{{addvar::…}}` 把**多行指令塞进变量**，再由其他块消费 | prefix 区 | 变量的**读取点**决定它是否可变；仅看 `{{addvar}}` 出现位置会误判 |
| `tail_runtime_meta` 每轮渲染 `{{lastUserMessage}}` / `{{lastInput}}` | `placement: 'tail'` | 尾部必然逐轮变化 → **不可折叠，且不能被摘要覆盖语义** |
| 9 条 RegexRule 全是 `stage: 'ingest'` / `'display'`，无 `'compact'` | `regexRules` | `cleanMessageForChunkArchive()` 的 `stage:'compact'` 管道在此预设下为空 → 摘要里会残留 `<think_nya>` 等思维标签，需在折叠前额外清一次（见 §12.4 的 `reset` 风险） |

**关键结论**：在这个预设下，「上下文里的第 N 条消息」与「模型看到的第 N 段内容」已经不同构。所以**不能再让模型自己数没数过的消息，也不能让工具用「第几条消息」当参数**。必须由系统先产出一份**带编号的可压缩单元清单**，模型只在该清单上做选择。

### 12.2 这一点在现有代码里已有支撑（不是新增机制）

- `ContextAssembler.assemble()`（`src/core/context/context-assembler.ts:1471`）在返回的 `AssembledContext` 里已经带有 `layer0Messages`、`layer1Messages`、`layer2Messages` 与 `stats`。**「规划」= 把一次 `assemble()` 的分层结果按单元投影出来**，不需要新的上下文管线。
- `groupLayer1Turns()`（`watermark-compactor.ts:217`）已能给 Layer 1 做 turn 原子分组；`estimateMessageTokens()` / `estimateRequestTokens()`（`:164` / `:192`）已能给任意消息估算 token。
- `PromptBlockRenderOptions.onTransformMeta?: (meta: PromptBlockTransformMeta) => void`（`prompt-block-renderer.ts:14` 起）已能在渲染每个块时回报 `{ blockId, cacheable, cacheKeys, cacheDisableReasons }` —— 这正是判定「本块是否稳定、可不可压」的现成信号。

即：**规划层只是把这些既有信号汇总成一张表**，不新增真相来源。

### 12.3 需求 1 + 2：可压缩性契约与范围预估（`context_status` 升级为 `context_plan`）

#### 单元（Unit）模型

```ts
// src/core/context/compression-plan.ts（新，纯函数）
export type CompressionUnitSource =
    | 'layer0'            // 静态前缀（tools / systemBase / 系统规则 / coreManifest / prefix 块）
    | 'layer1_turn'       // Layer 1 的一个完整 turn（含其 tool_calls→tool 链）
    | 'layer2_tail';      // 本轮尾部动态区

export type CompressionUnitRisk =
    | 'safe'              // 纯文本叙事，折叠无损
    | 'lossy'             // 含 tool 输出/推理文本，折叠后细节只能靠 /history/blocks 召回
    | 'guard'             // 含「协议性」内容（见下），折叠会让模型失去工具用法或角色定位
    | 'forbidden';        // 结构上不允许（结构化 tool 配对被切断风险、保护区、可变尾部）

export interface CompressionUnit {
    /** 模型可见的单元号：`u01`, `u02` …（每次规划重新分配，仅用于本轮的 compress_context 调用）。 */
    unitId: string;
    source: CompressionUnitSource;
    /** 该单元覆盖的消息引用区间（内部稳定，永不重分配）。 */
    refs: { start: string; end: string };
    roles: string[];
    tokens: number;
    /** 估算的折叠后体积（摘要长度下限 + 块头开销），用于「预估压缩范围」。 */
    tokensAfterFold: number;
    risk: CompressionUnitRisk;
    /** 不可折叠的具体原因（`risk === 'forbidden'` 时必有；`'guard'` 时为警告文案）。 */
    reason?: string;
    /** 折叠后是否仍可通过 search_history / decompress_context 完整召回。 */
    recoverable: boolean;
    preview: string;      // ≤120 字符
}
```

#### 判定规则（单一出口 `planCompressionUnits()`，工具与水位压缩共用）

| 来源 | 判定 | 结果 |
| :--- | :--- | :--- |
| Layer 0 所有内容 | 静态前缀，字节级冻结 | `forbidden`（`reason: 'Layer 0 静态前缀，折叠即破缓存'`） |
| Layer 1 中**最近 `keepRecentTurns`（默认 2）个 turn** | 保护区 | `forbidden` |
| Layer 1 中当前 turn 的在飞消息 | 保护区 | `forbidden` |
| Layer 1 turn 内**含 `toolCalls` 或 `role: 'tool'`** | 可折叠但细节丢失 | `lossy`（可折叠：原文落盘可召回） |
| Layer 1 turn 内命中「协议性关键词」 | 见下 | `guard` |
| Layer 1 纯叙事 turn | — | `safe` |
| Layer 2 尾部 | 逐轮变化 | `forbidden` |
| 任何单条消息 | 若其 `toolCallId` 的对端落在折叠区间之外 | `forbidden`（自动向外加宽到含对端；加宽后仍非法则整段拒绝） |
| 与已有 `active` 块区间重叠 | — | 自动合并进新块并提示，不算 fatal |

「协议性关键词」= 命中 `finish_turn` / `write_file` / `output.md` / `Output Protocol` / `工具栏` / `工具调用` / `<think` / `meow_meta` / 既定风格硬规则等。命中即标 `guard`（**软禁止**：允许折叠，但 `context_plan` 会明确告知「折叠后模型可能忘记此协议」），而不是硬拒——硬拒会让「长会话 + 强硬协议预设」永远无法压缩。

#### 输出形态（模型看到的就是这份清单）

```text
Context 41,320 / 200,000 (21%)      agentic mode · 3 blocks · no pending commit
  layer0   4,120 (frozen)   layer1 34,860   layer2 2,340

Compressible units (choose by unit id):
  u03  L1  m0012–m0039  28 msgs  18.4k → ~500    safe     [银莲花谷入场与交涉]
  u04  L1  m0041–m0058  18 msgs   9.1k → ~400    lossy    [read_file 结果 ×6]
  u06  L1  m0060–m0072  13 msgs   7.7k → ~350    guard    [含 finish_turn 协议说明]

NOT compressible:
  layer0 (4,120 tok, frozen prefix)
  u01–u02 (m0001–m0011, last 2 turns protected)
  layer2 tail (逐轮变化)

Pending commit: b0004 (m0074–m0088) — 将在下一轮生成开始前提交
```

- **预估压缩范围**是硬需求：每个单元都给 `tokens → tokensAfterFold`，并给一行合计（「若全折：41,320 → 18,300」）。
- `unitId` **每次规划重新分配**且**只在当轮有效**：因为 Layer 1 会随提交/水位压缩变化，稳定的编号反而会产生「指向不再存在的单元」的错觉。真实稳定的是 `refs`（`mNNNNN`），`unitId` 只是把「看不见的消息区间」变成「可点名的一行」。
- `compress_context` 的参数因此改为**双通道**：

```ts
z.object({
    /** 首选的单元选择通道（推荐）：单元号来自最近一次 context_plan。 */
    units: z.array(z.string()).optional(),
    /** 兜底通道：直接给引用区间（模型也可以引用它在历史里见过的 mNNNNN）。 */
    content: z.string().optional(),   // 'm00150–m00220 topic\n<summary>…' 的多段单字符串
})
```

两者都给时以 `units` 为准，`content` 只用于补摘要；都不给 → 返回 `no-target` 诊断 + 附最新 `context_plan` 的精简版（**自愈式错误**，不让模型空转一轮）。

> **为什么不能只保留 `units`？** 因为预设自定义处理（§12.1 的 custom JSON 注入）会让模型看到的文本与 `mNNNNN` 区间不是一一对应；反过来只保留 `content` 又会让模型被迫自己数区间。双通道 + 前者优先，是唯一能同时兼容两种心智模型的形态。

#### 宿主回调可覆盖规划（承接「自定义消息处理」）

`AgentProfile.compression.framePolicy` 允许预设对判定做**局部覆写**，但不允许它改变结构规则（tool 配对、保护区、Layer 0）：

```ts
export interface CompressionFramePolicy {
    /** 额外把匹配这些正则的单元标为 `guard`（默认已含一组协议关键词）。 */
    guardPatterns?: string[];
    /** 明确声明某类内容「不可折叠」（例如作者认为某些仪式性开场绝不能进块）。 */
    forbidPatterns?: string[];
    /** 折叠时对这些单元追加的摘要要求（如「必须保留角色立场与未结线索」）。 */
    summaryHints?: string[];
}
```

### 12.4 需求 3：块摘要「宏化」，由预设决定插入位置

这是本章最关键的一处修正。v1 把块摘要硬编码为「Layer 1 头部的 `<context-block>` system 消息」，等于**把渲染权从预设手里抢走**——而 `Meowssiah` 这类预设恰恰是靠精确控制消息位置来维持文风与协议的。

改为：**块摘要默认不进 Layer 1**，而是作为宏暴露；预设用 PromptBlock 决定它在哪、以什么角色、带什么前后缀出现。

#### 新增宏（`buildLayer2MacroOverrides()` 的同一处注入，`surface-macros.ts`）

| 宏 | 内容 |
| :--- | :--- |
| `{{agenticBlocks}}` | 全部 `active` 块的渲染文本（按块号升序，`[b0001 m0001–m0011] <summary>` 逐行） |
| `{{agenticBlocksTail}}` | 同内容，但**只保留最近 N 块**（`compression.macroTailBlocks`，默认 999 = 全部） |
| `{{agenticBlockCount}}` | `3` |
| `{{agenticTokensSaved}}` | `19,280` |
| `{{agenticLastBlock}}` | 最近一块的摘要纯文本（便于「最近剧情提要」类块） |
| `{{agenticPlan}}` | 「未提交变更」摘要（见 §12.5 的 `Pending commit` 行），供 `tail` 块提示模型 |

实现要点：

1. **渲染点**：`buildMainSurfaceMacroOverrides()`（`surface-macros.ts:324`）与 `buildAssistantMacroOverrides()` / `buildSideGenMacroOverrides()` 统一在 `buildModelAndBudgetMacros()` 旁边追加 `buildAgenticBlockMacros(ledger, options)`。这些宏因此与 `{{maxContext}}` 同属性：**每轮由当前变量求值，不需要新的管线**。
2. **字节稳定性**：`active` 块的集合在一轮内不变，故 `{{agenticBlocks}}` 在同一轮的多次装配中求值结果**逐字节相同** → 放在 `prefix` 块与放在 `tail` 块都不破缓存（放在 `prefix` 时，它的变化恰好等价于一次水位压缩，符合第一不变量）。
3. **宏键必须进 Layer 0 指纹**：`compileStaticPrefix()` 与 `computeLayer0StaticFingerprint()` 的输入里追加「该块是否引用了 `{{agentic*}}`」的布尔标记。否则「预设后来把 `{{agenticBlocks}}` 从一个块挪到另一个块」不会触发前缀重编译，会产生错位。**这是必须由 Coordinator 在 W0 落地的一行契约**（`src/core/context/context-assembler.ts` 内 `compileStaticPrefix` 附近）。
4. **默认形态（零配置可用）**：若预设中**没有任何块**引用 `{{agenticBlocks}}`，系统回落为 v1 的行为——在 Layer 1 头部插入 `<context-block>` system 消息（`isCompactionHeaderMessage()` 追加识别）。于是「不写宏的旧预设照样能用」，「写了宏的预设完全接管」。
5. **与 `{{agenticPlan}}` 的配合**：建议预设把 `{{agenticPlan}}` 放在 `tail` 块，这样「上一轮已提交 / 本轮有未提交」的状态是逐轮变化的尾部内容，不会污染前缀。

### 12.5 需求 4：`compress` 延迟提交（deferred commit）——本方案的正确性基础

#### 为什么 v1 的做法是错的

v1 里 `compress_context` 立即 `applyCompaction()`。但在一次生成链内，上下文是这样用的：

```text
round 1: assemble(L0, L1, L2) → LLM → tool_calls(read_file ×3)
round 2: assemble(L0, L1+round1, L2') → LLM   ← L1 变了，前缀作废
round 3: assemble(...) → LLM → finish_turn
```

若 round 2 里模型调了 `compress_context`，`applyCompaction()` 会**重写 Layer 1**：

- round 2 之前那些消息的 `tool_calls`/`tool_result` 字节被摘要替换 → 下一轮请求的**前缀与 round 1、round 2 的前缀都不再共享**，等于为同一批 token 付第三次钱；
- 更糟的是 `applyCompaction` 会重算 `turnEndCounts` 与 `compactionHeaderCount`，而**当轮在飞的消息**（`inFlightMessages` / `turnMessages`）仍在累积，`agent-runner.ts:3342` 的 `compactHistoryDeterministic` 又会用 `estimateRequestTokens(turnMessages)` 做预算扣减 → 两套记账打架。
- 若第 3 轮被用户 Stop / 触发生成错误，回滚语义也变得不可判定：块已提交、但当轮输出被丢弃，块里可能包含了当轮的 `tool_result`。

#### 正确形态：两阶段提交（intent → commit）

```text
阶段 1（本轮内）：compress_context 只写「待提交意图」
   ToolCompressionApi.stageFold({ ranges, summaries, planGeneration }) 
   → 校验（复用 planCompressionUnits，校验时重算，不信任模型给的 token）
   → 写入 ledger.pending: PendingCompression[]（不碰 TrajectoryStore / 不写 /history）
   → 返回：「已登记 b0004（m0074–m0088），将在下一轮生成开始前提交；本轮上下文不变」

阶段 2（下次生成链开始处）：commitPendingCompression()
   在 agent-runner.ts 的 seedPersistentOpeningLayer1() 之前、首次 assemble() 之前调用
   → 逐条 applyCompaction（与水位压缩同一入口，顺序：先 pending 块，再看水位）
   → 写 /history/blocks/bNNN.md
   → 账本：pending → active
   → ledger.pending = []
```

**幂等与中止**：`PendingCompression` 带 `runId`；提交在 `runId` 变化时执行且仅执行一次。生成链被中止时 `pending` **保留**（它描述的是「已过去的历史」，不依赖当轮输出）——除非中止发生在 `before_turn` 之前，此时 `ledger.pending` 随分支检查点回滚。

**这正好把「缓存代价」降到最低**：提交发生在**两次生成链之间**，此时无论是否提交，下一次请求的前缀本来就要重建（新楼层、新 Layer 2）。于是「折叠带来的前缀变更」**边际成本 = 0**。这是比 bili「一次调用折叠全部区间」更强的结论：

> 在 ST-Agentic 里，压缩的最佳时机不是「凑够一批再压」，而是「本轮登记、下轮提交」——它在架构上就把重写税降到了零。

#### 本轮内的一致性要求（必须写进实现）

1. `stageFold()` 之后，本轮 `context_plan` 的输出必须立刻标注 `Pending commit: b0004 …`，并**从可压缩清单里移除该区间**（避免同一区间被登记两次）。
2. 同一轮内多次 `compress_context`：**允许**（都是登记，不触碰 Layer 1），后一次与前一次重叠时自动合并并把最早登记的 token 记账保留。这比 bili 的「必须一次调用」更宽容，因为登记的边际成本是 0。
3. **兜底路径不受影响**：若本轮 token 已越过 `preFlightThreshold` / 触发 `parseContextOverflowError()`，`compactHistoryDeterministic` 仍然**立即**执行（此时缓存已无所谓，保命优先），并在执行后**丢弃与之重叠的 pending 意图**（避免下轮重复折叠已归档区间）。
4. 用户手动「立即压缩」（`CacheStorageView` / `AgentsView` 右键，走 `index.ts:1605 compactAgentContext`）同样**先提交 pending、再跑水位**。

#### 契约变更（W0 必改）

```ts
export interface ToolCompressionApi {
    getPlan(): CompressionPlan;                       // §12.3
    getLedger(): CompressionLedger;
    stageFold(input: {                                 // 新：不再直接 applyCompaction
        units?: string[];
        ranges?: ParsedRange[];
        planGeneration: number;
    }): Promise<{ staged: CompressionBlock[]; note: string }>;
    expandBlock(input: { blockId: string; mode: 'peek' | 'tail' | 'inline' }): Promise<...>;
}
```

`CompressionLedger` 增加：

```ts
pending: Array<{
    block: CompressionBlock;   // state 暂为 'active'，但尚未写入 /history/blocks
    runId: string;
    planGeneration: number;    // 登记时的规划代次，提交前复核单元是否仍存在
}>;
maxBlocks: number;             // 默认 200，超出时最旧块降级为「仅 archivePath 可召回」
```

`expandBlock('inline')` **仍然立即生效**——召回是「模型说自己缺信息」，代价与收益对称，延迟没有意义；但要同样遵守 runId 幂等。

### 12.6 对前文的修改清单（实现者按此覆盖）

| 前文位置 | v1 说法 | v2 修订 |
| :--- | :--- | :--- |
| §4.4 工具 1 参数 | 仅 `content` | `units?` + `content?` 双通道（§12.3） |
| §4.4 工具 4 | `context_status`（纯展示） | 升级为 `context_plan`：单元清单 + token 预估 + 保护区 + pending（§12.3） |
| §5.1 折叠序列第 3–5 步 | 立即落盘 + `applyCompaction` | **移入 `commitPendingCompression()`**，在本轮结束后、下次装配前执行（§12.5） |
| §4.2 `CompressionBlock` | 无 `unitId` | 块不存 `unitId`（单元号是规划期临时产物），但需存 `planSnapshotHash` 以便提交期复核 |
| §4.5 nudge | 固定 50K 步长 + emergency | 不变；但 nudge 文案追加一行 `Pending commit: …`，并把「一次调用折叠全部」改为「本轮可登记多次，下轮统一提交」（对新架构而言 bili 的重写税论证已不成立，**需说明以免模型误以为必须攒批**） |
| §7.2 UI | `[召回] [预览]` | 增加「待提交」徽标与 `[取消登记]`；账本表新增 `guard`/`lossy` 风险列 |
| §9 W0 | 契约仅含 `ToolCompressionApi` 端口 | 追加：`compileStaticPrefix()` 的 `{{agentic*}}` 指纹位、`commitPendingCompression()` 挂载点（`agent-runner.ts` 首轮装配前）、`ledger.pending` / `planGeneration` |
| §9 W1 | 三并行线 | 增加 **W1-D**：`compression-plan.ts` + `tests/unit/context/compression-plan.test.ts`（纯函数，与 W1-A/B/C 可并行） |
| §11 对照表 | — | 追加两行：`projectUnit` ↔ `planCompressionUnits()`；「一次调用」约束在本项目**弱化**为「可多次登记、下轮提交」 |

### 12.7 新增测试

| 文件 | 用例 |
| :--- | :--- |
| `tests/unit/context/compression-plan.test.ts`（新） | ① `custom` JSON 块（`prefix_main` 形态）展开为 2 条消息且标为「不可分割」；② 含 `tool` 配对的 turn 标 `lossy`；③ 命中 `finish_turn` 关键词标 `guard`；④ 最近 2 轮与 Layer 2 标 `forbidden`；⑤ `tokensAfterFold` 合计准确；⑥ 单元号重分配但 `refs` 稳定 |
| `tests/unit/context/compression-plan-render.test.ts`（新） | 用 `temp/Meowssiah.json` 作为 fixture（脱敏副本放 `tests/fixtures/`）：断言 36 个块中 `prefix_main`/`prefix_trigger`/`prefix_assistant`/`tail_assistant` 4 个块被识别为含 tool 配对、`layer2` 被标 `forbidden` |
| `tests/unit/context/pending-commit.test.ts`（新） | ① `stageFold` 后 `getMessages()` **完全相同**（关键断言：本轮零裁剪）；② 下次 `commitPendingCompression()` 后结构符合预期；③ 生成链中止后 `pending` 保留；④ 越水位时立即压缩并丢弃重叠 pending；⑤ 同轮两次 `stageFold` 重叠区间合并 |
| `tests/unit/context/agentic-macros.test.ts`（新） | ① `{{agenticBlocks}}` 同轮多次求值逐字节相同；② 无块时返回空串（不产生空 PromptBlock）；③ 未引用宏的预设回落 Layer 1 header 形态；④ `{{agentic*}}` 影响 `computeLayer0StaticFingerprint` |

### 12.8 残余风险

| 风险 | 缓解 |
| :--- | :--- |
| 模型把 `unitId` 跨轮复用（上一轮记的 `u03` 本轮已不存在） | 单元号带规划代次：`context_plan` 回显 `plan gen 7`；`stageFold` 收到过期单元号 → 返回 `stale-plan` 诊断 + 新清单，不报错 |
| 预设把 `{{agenticBlocks}}` 放进 `prefix` 块但同时也放了 `{{lastUserMessage}}` | 该块本来每轮就变（`cacheDisableReasons` 已能识别），规划层把整块标 `forbidden` 并提示「该块含动态宏，请把 `{{agenticBlocks}}` 移到 tail 块」 |
| `pending` 与用户手动「立即压缩」竞争 | 手动路径先 flush pending 再跑水位（§12.5 第 4 条），单一串行入口 |
| `maxBlocks` 触顶后旧块只剩 `archivePath` | `search_context` 仍可命中 `/history/blocks/*`（它扫的是文件，不是账本），`decompress_context('b0001')` 在块被降级时返回「已降级为归档文件，请用 search_history / read_history」 |

---

## 13. 实现进度：W1-D 落地产物（`compression-plan.ts`）

> 本节记录 §12.3 单元模型的实际实现与实测修正，是**实现层的事实基线**；与上文冲突时以本节为准。

### 13.1 已交付文件

| 文件 | 说明 |
| :--- | :--- |
| `src/core/context/compression-plan.ts`（新，≈600 行） | 纯函数 `planCompressionUnits()` + 渲染 `renderCompressionPlan()` + 工具函数 `formatUnitRange` / `formatPlanTokens` / `normalizeRef` / `estimateTextTokens` |
| `src/core/context/index.ts` | 追加 `export * from './compression-plan';` |
| `tests/unit/context/compression-plan.test.ts`（新，22 例） | 风险判定 / 层投影 / token 预估 / 单元号与 refs 稳定性 / 跨层 tool 链 / 渲染 |
| `tests/unit/context/compression-plan-render.test.ts`（新，6 例） | 用脱敏 fixture 断言真实预设形态 |
| `tests/fixtures/custom-json-tool-pair-preset.json`（新，8.7KB） | `temp/Meowssiah.json` 的**脱敏精简副本**：10 个块（4 个 `custom` tool-pair 块 + 3 个 `{{addvar::}}` 前置块 + `init_user_prompt` + 2 个 tail 块），角色名/世界观全部替换为中性文本 |

### 13.2 实现中对 §12.3 的修正（**重要**）

§12.3 的判定优先级按「Layer 0/2 → 保护区 → 跨层断裂 → 协议关键词 → lossy/safe」排列，实测发现两个问题并已修正：

1. **`groupLayer1Turns()` 的真实语义 ≠ 「用户消息开新 turn」**（`watermark-compactor.ts:217-283`）。
   - 循环里 `if (pendingToolCallIds.size > 0 || msg.role === 'tool')` 会**吞掉后续所有消息**（包括 user），直到 pending 全部被 `tool` 消息消解才恢复切分。
   - 因此：一个**未闭合**的 `tool_calls` 会把后面所有轮次并进同一个 turn group；测试中必须先验证这条契约（`groupLayer1Turns · fixture contract` 两个用例）。
   - 结论：单元边界 = `groupLayer1Turns` 的 turn 边界，规划层不得自行重新切分（否则折叠区间与压缩器不一致）。
2. **保护区优先级必须让位于结构完整性**。原规则会先命中「最近 N 轮保护区」而掩盖真正原因（`tool_calls(tc_x) 的 tool_result 不在该单元内`），模型的诊断信息会误导人。
   - 现在：`startIndex >= protectedFrom && !turnHasDanglingToolChain(...)` 才判保护区；含未闭合 tool 链的组永远走结构判定（`forbidden` + `recoverable: false`）。
   - 顺带：`recoverable` 在「打到保护区」时也置 `false`（它是 `forbidden` 的一类，原文虽在 store 里但本轮不可折叠）。
3. **跨层 tool 链按「工具有名」判定，不靠调用 ID 子串猜测**。
   - Layer 0 里出现的 `tool_calls`（例如预设 `prefix_main` 注入的 `assistant → context` 链）若其 `tool_result` 不在 Layer 0/2 内，则把该 **tool 名** 加入 `boundaryToolNames`；Layer 1 中出现同名 `tool_calls` 的组一律 `forbidden`。
   - 原因：OpenAI 协议的 `call.id` 不保证包含工具名，只有 `function.name` 可靠。

### 13.3 已实测的预设形态结论（脱敏 fixture）

| 观察 | 事实 |
| :--- | :--- |
| `prefix_main` = 一个 `role: 'custom'` 块 | 展开为 **2 条消息**：`assistant(tool_calls: context, id=call_init_context_00)` + `tool(call_init_context_00)`，即**自带完整配对** |
| 这类组被规划成 | `risk: 'guard'`（因为注入的 context 正文里含 `finish_turn` 协议词）、`recoverable: true` —— **不是** `forbidden` |
| 只有把 `tool` 那半条移除时 | 才变成 `forbidden` / `recoverable: false`，`reason` 指名 `call_init_context_00` |
| `tail_runtime_meta` 的 placement | 是 `tail`（不是 `prefix`），随 `tail_assistant` 一起进 Layer 2 → 两者在规划里合为单个 `layer2_tail` 单元 |
| `layer0` / `layer2_tail` 单元的 `unitId` | 固定为 `u00` / `tail`（渲染时显示为 `layer0` / `layer2 tail`），其余单元按 `uNN` 重铸 |

### 13.4 给下游实现者的接口约定

```ts
planCompressionUnits({
    layer1Refs,            // string[]，必须与 layer1Messages 一一对齐，否则抛错
    layer1Messages,
    layer0Messages?,        // 来自 AssembledContext.layer0Messages
    layer2Messages?,        // 来自 AssembledContext.layer2Messages
    keepRecentTurns?,       // 默认 2
    compactionHeaderCount?, // 层 1 头部 header 条数（<context-block> / <history-summary>）
    guardPatterns?,         // 追加到 DEFAULT_GUARD_PATTERNS
    forbidPatterns?,        // 硬否决（如预设声明「这段是伏笔，别压」）
    summaryFloorTokens?,    // 默认 150
    generation?,            // 默认 1，透传到 context_plan 回显
}): CompressionPlan
```

- `unitId` **不是**稳定契约：只在本次 `context_plan` 输出内有效；跨轮过期 → `stageFold` 返回 `stale-plan` + 新清单（§12.8）。
- `refs`（`mNNNNN`）是稳定契约；`protectedRefs` 由函数返回，供 `decompress_context` 拒绝保护区召回。
- `tokensAfterFold` 目前是「摘要地板 + 块头」的**下界估计**（`min(tokens, summaryFloor + BLOCK_HEADER_TOKENS)`），用于 `context_plan` 的收益预估；真实值在 `commitPendingCompression()` 时由摘要字数决定。

### 13.5 验证

```
npm run typecheck   ✅
npm run lint        ✅
npm test            ✅ 114 files / 884 tests passed
npx vitest run tests/unit/context/compression-plan.test.ts tests/unit/context/compression-plan-render.test.ts  ✅ 28 passed
```

### 13.6 尚未开始（下一波）

- W1-A `compression-ledger.ts`（refToIndex / nextRef / pending / planGeneration / `BranchCheckpoint.ledgerSnapshot`）
- W1-B `agentic-compactor.ts`（`stageFold` / `decompressBlock` / `searchLedger` / `commitPendingCompression`）
- W1-C 四个工具注册（`compress_context` / `decompress_context` / `search_context` / `context_plan`）+ `ToolCompressionApi` 端口
- W2 宏化（`{{agenticBlocks}}` 等）+ `compileStaticPrefix()` 指纹位

## 14. 实现进度：W1-A / W1-B 落地产物

### 14.1 已交付文件

| 文件 | 层次 | 职责 |
| --- | --- | --- |
| `src/core/context/compression-ledger.ts` | 纯数据 | 块账本、ref 分配、nudge 判定、序列化归一 |
| `src/core/context/block-format.ts` | 纯函数 | `<context-block>` / recall 信封 / `compress_context` 输入解析 |
| `src/core/context/agentic-compactor.ts` | I/O | `stageFold` / `commitPending` / `recall` / `buildPlan` |
| `src/core/context/trajectory-store.ts` | 冻结契约（已改） | `ledger` 字段、`getCompressionLedger` / `replaceCompressionLedger`、检查点快照 |

测试：`compression-ledger.test.ts`(18) + `block-format.test.ts`(21) + `agentic-compactor.test.ts`(24)，
`tests/unit/context/` 共 214 例、全仓 947 例全绿。

### 14.2 三个必须知道的实现坑（**已踩过，不要重犯**）

1. **ref 是线程编号，不是 Layer 1 槽位编号。**
   Layer 1 是线程的切片（被折叠的消息、`<context-block>` header 都不在其中），所以槽位 0 不是 `m00001`。
   `ensureRefsForMessages` 因此按 `ledger.refToIndex`（槽位→线程下标）反查，而不是 `formatRef(i+1)`。
   早期版本按槽位编号，导致 `commitPending` 后 ref 整体错位一位、第二次折叠被判成「与已生效块重叠」。

2. **`groupLayer1Turns` 的 header 分组不可依赖。**
   传入 `explicitHeaderCount=1` 时它可能返回 `headerMessages.length === 0`（header 里的 `tool_calls`
   未闭合会把它并进 turn 组）。规划与折叠若各自推算 slot 基准，就会差 `headerCount` 位。
   解法：`AgenticCompactor.groupTurns` 固定返回 `headerCount: 0`，header 由 `rewriteLayer1` 原子地放到
   Layer 1 头部；`planCompressionUnits` 接受 `layer1Turns` / `headerCount` 由调用方传入，保证两边同一套分组。

3. **`plan.refsByIndex` 与已折叠区间。**
   重新规划时 ref 表只覆盖现存消息，已被折叠的 ref 不在表里。重叠判定必须用 `block.refNumbers`
   （数值镜像，随块一起持久化）而非重新解析 `refs` 字符串。

### 14.3 两阶段提交的实际不变量（已由测试锁定）

- `stageFold()` 前后 `store.getMessages(agentId)` **逐字节相等**——这是缓存命中率的全部意义所在，
  测试用 `JSON.stringify` 快照比对。
- `stageFold()` 成功即 `planGeneration += 1`；旧 generation 的调用返回 `'stale-plan'`。
- `commitPending()` 只消费**本链**（`runId` 匹配）或无可归属归属的 pending；其它链的 intent 原样保留。
- `commitPending()` 会重入安全：已存在 header 的块不会再次插入。
- 两个块提交后 header 按 ref 升序排列，且不嵌套。
- 非 agentic 存档**不写** `ledger` 字段，保证旧存档字节一致。

### 14.4 待办（下一波）

- W1-C 四个工具注册（`compress_context` / `decompress_context` / `search_context` / `context_plan`）
  + `ToolExecutionContext.compression?: ToolCompressionApi` 端口。
- `search_context` 目前只有 `recall`（按 blockId）；跨块全文检索仍需读 `/history/blocks/*.md`。
- 块蒸馏（多个旧块合并成更上层块）尚未实现；`CompressionBlock.turnCount` 已预留。
- W2 宏化（`{{agenticBlocks}}` 等）+ `compileStaticPrefix()` 指纹位。

## 15. 实现进度：W1-C（模式 + 四工具 + 端口）

### 15.1 已交付

| 文件 | 变更 |
| --- | --- |
| `src/core/types/settings.ts` | `SessionMode = 'persistent' \| 'ephemeral' \| 'agentic'`；新增 `isTrajectorySession()` / `isAgenticSession()` |
| `src/core/config/normalize.ts` | 白名单三值收敛（未知值 → `persistent`） |
| `src/core/config/defaults.ts` | `AGENTIC_ONLY_TOOL_NAMES`；默认主智能体 `enabledTools` 追加四工具 |
| `src/core/bridge/tool-context.ts` | `ToolCompressionApi` 端口 + `ToolExecutionContext.compression?` |
| `src/core/tools/context-tools.ts` | `compress_context` / `decompress_context` / `search_context` / `context_plan` |
| `src/core/tools/compression-api.ts` | `createCompressionApi()`（`AgenticCompactor` → 端口适配） |
| `src/core/tools/builtin.ts` | `BUILTIN_TOOL_NAMES` 19 项，注册四工具 |
| `src/core/agents/agent-runner.ts` | agentic 会话注入 `compression`；非 agentic 显式剔除四工具 |
| `src/ui/studio/AgentsView.tsx` | 模式选择三项、徽标、右键菜单三态循环、i18n |

### 15.2 双门控（不要合并成一个判断）

- `isTrajectorySession()` — 决定是否使用 `TrajectoryStore`（`persistent` 与 `agentic` 都算）。
  **全仓已把 `sessionMode === 'persistent'` 的 10 处判断改为它**，否则 agentic 会话会丢失线程。
- `isAgenticSession()` — 决定是否注入 `ToolCompressionApi`，只有 `agentic` 为真。

两个门是独立的：agentic 拥有线程但可以主动折叠；persistent 拥有线程但永不折叠。
任何新增判断都必须选对门 —— 用 `!== 'ephemeral'` 会同时打开两者，用 `=== 'persistent'` 会同时关掉两者。

### 15.3 工具的降级行为

四个工具始终注册。没有 `ctx.compression` 时每个 execute 都返回
`{"ok": false, "code": "ECONTEXTCOMPRESSION"}`，不会抛异常、不会静默成功。
另外 runner 在非 agentic 会话里**从 `enabledToolNames` 里剔除**这四个名字（预设可能残留），
避免模型看到不可用的工具。

### 15.4 验证

`npm run typecheck` ✅ / `npm run lint` ✅ / `npm test` 119 文件 962 例全 ✅ /
`npx vitest run tests/browser/ui` 5 例（三语言界面无残留中文）✅。

新增测试：`tests/unit/config/session-mode-agentic.test.ts`(4)、
`tests/unit/tools/compression-tools.test.ts`(11，含两阶段契约与无端口降级)。

### 15.5 下一波（W2）

- 宏化 `{{agenticBlocks}}` / `{{agenticBlocksTail}}` / `{{agenticBlockCount}}` /
  `{{agenticTokensSaved}}` / `{{agenticLastBlock}}` / `{{agenticPlan}}`（§12.4），
  并在 `compileStaticPrefix()` 指纹里加入「块是否引用 `{{agentic*}}`」布尔位。
- 在生成链起始处调用 `commitPending()`（当前只能手动或由工具触发）。
- 块蒸馏（旧块合并）与 `search_context` 的全文检索优化。

## 16. 实现进度：W2（宏化 + 生成链提交 + 检索 + 蒸馏）

### 16.1 已交付

| 项目 | 文件 | 说明 |
| --- | --- | --- |
| 宏化 | `src/core/context/agentic-macros.ts` | `AGENTIC_MACRO_NAMES`、`buildAgenticMacroOverrides`、`resolveAgenticBlockPlacement`、`splitRenderedBlocks`、`estimateBlocksSavedTokens` |
| 指纹位 | `src/core/context/context-assembler.ts` | `computeLayer0StaticFingerprint` 的 digest 加入 `agenticBlockPlacement`，宏引用变化即触发前缀重编译 |
| 生成链提交 | `src/core/agents/agent-runner.ts` | 每次生成链首个 `assemble()` 之前 `new AgenticCompactor({...}).commitPending({runId})`，失败仅告警 |
| 检索增强 | `src/core/tools/context-tools.ts` | `search_context` 同时检索 `summary` / 归档 / `refs` / `blockId`，命中带 `matchedIn` 与 `excerpt`，每块归档只读一次 |
| 块蒸馏 | `src/core/context/agentic-compactor.ts` `distill()` | 超过 `maxBlocks` 时把最老的两个块合并为一个带 `[本块由多个早期块蒸馏而来]` 标记的摘要 |

### 16.2 ref 语义（W2 期间重写，务必遵守）

`mNNNNN` 是**线程中第 N 条真实消息**的编号（`<context-block>` 头不算消息），不是 Layer 1 槽位。

- Layer 1 是线程的一个切片；折叠删除消息但**不重排**幸存者的编号，所以 ref 在整个会话中稳定。
- `<context-block>` 头不是消息，它与它渲染的块共享同一个 ref，因此永远不能成为可折叠单元。
- 折叠后可能出现"某块范围的子集仍在 Layer 1"（镜像副本）；它保留原 ref，因此永远落在已覆盖区间内。
- 每次 rewrite 之后，`ledger.refToIndex` 由当前 Layer 1 重新推导（`ordinalTable`），绝不"打补丁"式修改旧表——旧表的 index 属于更长的数组。

实现入口：`src/core/context/agentic-compactor.ts` 的 `buildLayer1Refs()` / `ordinalRefs()` / `ordinalTable()`。

### 16.3 蒸馏的两个坑

1. `distill()` 写的是**存储中的 ledger 副本**，`commitPending()` 必须重新读取 `blocks` / `nextBlockIndex`，否则状态回退。
2. 被蒸发的源块必须同时从"要渲染的 header 列表"里剔除（`absorbedHeaders`），否则 Layer 1 会同时出现旧头和蒸馏头。

宏布局（`blockPlacement: 'macro'`）下不蒸馏：块集合由预设渲染，compactor 不应该在背后改变它。

### 16.4 验证

- `npm run typecheck` ✅、`npm run lint` ✅、`npm run build` ✅（3 条 webpack 体积告警，与本次改动无关）
- `npm test`（Node 套件）✅ 1095 passed。
- `npm run test:browser`（chromium）✅ 111 passed。
- `npm run test:e2e` 的 5 条失败与基线一致（需要真实 SillyTavern 实例与 SSE mock，改动前后同样失败），非本次改动引入。

### 16.5 设计要点回顾

- 折叠只在**生成链之间**提交，因此前缀本来就要重建，折叠的代价为零——这是本项目可以有多次 `stageFold()` 而不会踩缓存的原因。
- `stageFold()` 期间 Layer 1 逐字节不变，这是工具契约里写进返回值的保证（`appliedWhen: 'next generation chain start'`）。
