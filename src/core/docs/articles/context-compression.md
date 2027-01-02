# 上下文压缩与水位线指南（`sessionMode: 'agentic'`）

> ST-Agentic 有两套互不干扰的上下文压缩机制：**智能体主动压缩**（模型自行调用 4 个工具折叠区间）与**水位线自动压缩**（按 token 预算自动折叠只读工具输出）。两者都把原文归档到 `/history/`，并保持已提交的前缀 KV 缓存不变。

---

## 1. 主动压缩：4 个仅 `agentic` 可用的工具

仅当智能体 `sessionMode: 'agentic'` 时，`ToolExecutionContext` 才注入压缩端口；其它会话即使启用了工具也会被过滤，直接调用返回 `ECONTEXTCOMPRESSION` 错误。

| 工具 | 作用 | 关键参数 |
| :--- | :--- | :--- |
| `context_plan` | 生成当前上下文的可折叠单元列表与建议（只读） | `verbose?` |
| `compress_context` | 把若干消息区间折叠为摘要块（**两阶段提交**，下一生成链生效） | `content?` 或 `units?` |
| `decompress_context` | 查看/回填/展开已折叠块 | `blockId`, `mode: 'peek'\|'tail'\|'inline'`, `maxChars?` |
| `search_context` | 在折叠摘要与归档原文中按关键词查找 | `query`, `limit` (1–50，默认 10) |

### 1.1 `context_plan`
返回 `{ ok, plan, blocks, activeSummaryTokens, keepRecentTurns, verbose }`：
- `plan` 是当前上下文的逐单元规划，每个单元带稳定前缀 `uNN`、消息引用区间（`mNNNNN`）、风险等级与不可折叠原因。
- `blocks` 列出已折叠块的 `blockId`（`bNNNN`）、摘要与状态。
- 最近 `keepRecentTurns`（默认 2）个回合、进行中回合、Layer 0 静态前缀、Layer 2 尾部动态块均不可折叠。
- 每次重新规划都会重新生成 `planGeneration`；旧的 `planGeneration` 会被 `compress_context` 拒绝，需要重新调用 `context_plan`。

### 1.2 `compress_context`
两种写法（二选一）：
- `content`：多段摘要文本，每段首行是 `<startRef>–<endRef> <topic>`（如 `m00150–m00220 Auth refactor`），后接该段摘要正文。
- `units`：`context_plan` 返回的单元 id 列表（如 `u02,u03`，可带 `#topic` 后缀）。

返回 `{ ok, kind, appliedWhen: 'next generation chain start', staged, rejected, notes, savingsPercent, hint }`。
- **两阶段提交**：本次调用只把折叠写入待提交区（`staged`），当前回合前缀不变；下一次生成链开始前统一提交，保证已经发出去的 KV 缓存前缀不被改写。提交失败只记录警告，不中止回合。
- 校验失败会返回 `rejected`（如跨边界 tool_call 链不完整、包含禁止折叠区间、planGeneration 过期等），并在 `notes` 中说明。

**风险等级（`context_plan` 中标注）**：
- `forbidden`：Layer 0 / Layer 2、最近 2 回合、进行中回合、跨边界的 tool_call 链、含关键保护标记（输出协议、`/output.md`、`write_file`/`edit_file` 等）。
- `guard`：命中保护模式（如 `finish_turn`、`<think`、`{{systemRules}}` 等）的单元，需谨慎。
- `lossy`：含工具调用/工具结果或 reasoning 的单元，折叠会丢失细节。
- `safe`：普通只读文本，优先折叠。

### 1.3 `decompress_context`
- `mode: 'peek'`（默认）：只返回块摘要与元信息，不改上下文。
- `mode: 'tail'`：把摘要内容作为本轮临时回填追加到上下文末尾，仅供本轮参考。
- `mode: 'inline'`：移除 `<context-block>` 头，把原消息恢复到上下文（会改变前缀，破坏缓存）。
- `maxChars` 可截断摘要（下限 200）；找不到块时返回 `EBLOCKNOTFOUND` 并附已知块 id。

### 1.4 `search_context`
在已折叠摘要、归档原文与消息引用中搜索关键词，返回命中块 `{ blockId, refs, archivePath, excerpt? }`，再用 `decompress_context` 读取全文。

### 1.5 块与归档格式
- 消息引用 `mNNNNN` 与块 id `bNNNN` 在本会话内**永不复用**。
- 折叠块在 Layer 1 前缀渲染为 `<context-block>` 头（含摘要、消息引用区间、原文归档路径与 `decompress_context` / `search_context` 提示），原始消息归档到只读路径 `/history/blocks/bNNNN.md`。
- 上限：单个摘要 `MAX_SUMMARY_CHARS = 4000`，活跃块数量上限 `DEFAULT_MAX_BLOCKS = 200`。
- 折叠后可通过宏 `{{agenticBlocks}}` / `{{agenticBlockCount}}` / `{{agenticBlocksTail}}` / `{{agenticLastBlock}}` / `{{agenticPlan}}` / `{{agenticTokensSaved}}` 在提示词积木中引用压缩状态（见 `/docs/ejs-macros.md`）。

---

## 2. 水位线自动压缩

### 2.1 主智能体（`AgentProfile.watermark`）
- 默认 `{ high: 36000, low: 18000 }`。
- 仅当估算上下文 token 超过 `high` 时触发（`estimatedTokens <= high` 不做任何修改）；触发后**单次原子批处理**压到 `<= low`（滞回，避免每回合反复折叠）。
- 批处理包含三步：
  - **A. 归档最早的完整回合**：绝不拆开 `tool_calls -> tool` 链，写入 `/history/chunk-NNN.md`；随后写入摘要头（`<history-archive-index>` 桥接摘要索引，或回退模式 `/history/summary.md` 的 `<history-summary>`）。
  - **B. 折叠保留回合中的只读工具输出**：仅折叠最近 2 回合之外、超过 400 字符的只读工具结果（`read_file` / `search_files` / `grep_search` / `list_dir` / `glob_files` / `read_history`），替换为 `[已折叠只读输出: ...]` 占位（含内容哈希，可重新 `read_file`）。
  - **C. 驱逐 Read-Set**：从 Read-Set 移除已归档或已折叠的 VFS 路径，使后续可按需重读。
- 若既没有可归档回合也没有可折叠输出，则不做任何修改。
- 回合末执行（`agent-runner` 的回合收尾阶段）。

### 2.2 助手工作台会话（`DEFAULT_ASSISTANT_WATERMARK`）
- 默认 `{ high: 24000, low: 12000 }`；保留最近 2 回合、折叠超过 400 字符的只读工具输出。
- 自动压缩判定：用量达到上下文窗口的 90%，或估算 token 达到 `high`。
- 归档目录 `/side/.assistant-archive`，摘要标签 `<assistant-history-summary>`。
- 也可手动调用 `Agentic.assistant` 的 `compactSession(sessionId, opts)` 触发压缩（可传 `watermark`、`keepRecentTurns`、`foldThresholdChars`、`summarizeWithLLM`、`archiveWriter`、`regexRules` 等）。

---

## 3. 与 KV 缓存的约定

- 已提交的压缩结果只在下一次生成链开始时生效，不在同一回合内改写已发送的前缀。
- `decompress_context(mode: 'inline')` 与重新展开块会改变前缀，属于显式破坏缓存的操作。
- `context_plan`、`search_context`、`decompress_context(peek/tail)` 不改写历史消息。
