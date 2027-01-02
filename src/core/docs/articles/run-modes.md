# 运行模式（`runMode`）、会话模式（`sessionMode`）与胶囊 UI

> 理解本扩展「怎么接进 SillyTavern 生成链路」与「智能体怎样记忆上下文」的两组开关。

---

## 1. 全局运行模式 `settings.runMode`

| 值 | 名称 | 是否接管 ST 生成 | 行为 |
| :--- | :--- | :--- | :--- |
| `'off'` | 关闭 | 否 | ST-Agentic 不介入生成：不注入伴生提示词，不应用 `/lorebooks/**` 分支覆写，VFS 同步读取器返回空串；`/side/*` 与伴生提示词会被清理。仍可打开工作台手动操作。 |
| `'companion'` | 伴生（默认） | 否 | 保留 ST 原生生成链路，只做增量介入：生成前后通过 `setExtensionPrompt` 注入伴生提示词与 `/side/*` 线索桥接；世界书扫描时移除 `@@` 控制条目、剥离被动装饰器，并把当前分支的 `/lorebooks/**` 覆写应用到扫描结果；角色消息渲染后执行回合后处理。 |
| `'takeover'` | 接管 | 是（仅单聊） | 通过 `globalThis.Agentic_interceptor` 拦截 `GENERATE`（`normal` / `regenerate` / `swipe` / `continue`），由 ST-Agentic 自己编排管线并调用所选 API 连接；接管期间清空 ST 原生世界书扫描；群聊与 `/gen` 等透传回 ST 原生链路。 |

### 接管模式的已知边界
- 仅对**单聊**生效；群聊始终走 ST 原生生成。
- 接管模式下，`ST-Prompt-Template` 的 `@@render_*`、`@@iframe`、`@@message_formatting`、`@@preload`、`@@only_preload`、`@@initial_variables` 在消息渲染与开卡阶段仍然生效；但 `@@generate_*`、`[GENERATE:*]`、`@INJECT` 只在 ST 原生拼装链路运行，**接管模式下不会生效**（改用 ST-Agentic `PromptBlock` 或 `@@trigger phase=before`）。
- 切换 `runMode` 后，伴生提示词与 `/side/*` 桥接提示词会按新模式自动清理/重建。

---

## 2. 智能体会话模式 `AgentProfile.sessionMode`

每个智能体（`AgentProfile`）独立配置 `sessionMode`，决定它的上下文如何保存与压缩：

| 值 | 名称 | 上下文来源 | 持久化 | 是否支持主动压缩工具 |
| :--- | :--- | :--- | :--- | :--- |
| `'persistent'` | 持久轨迹（默认） | 持久化 Layer 1 轨迹（`TrajectoryStore`），跨回合保留历史与 read-set，支持水位线折叠旧工具输出 | 是 | 否 |
| `'ephemeral'` | 临时快照 | 每回合重建：快照最近若干条聊天消息（受 `ephemeralWindowSize` 控制）与变量 | 否 | 否 |
| `'agentic'` | 主动压缩 | 在 `persistent` 基础上启用主动上下文压缩：注入压缩端口、暴露 `compress_context` / `decompress_context` / `search_context` / `context_plan` 工具，并在下一生成链前提交待定折叠 | 是 | 是 |

- 非 `agentic` 会话会在运行前过滤掉 `AGENTIC_ONLY_TOOL_NAMES`（4 个压缩工具），即使 `enabledTools` 里显式写了也不会暴露。
- 主智能体默认 `persistent`，默认工具列表已包含 4 个压缩工具（仅在 `agentic` 会话真正可用）。
- 水位线 `AgentProfile.watermark`（默认 `{ high: 36000, low: 18000 }`）用于自动折叠只读工具输出；详见 `/docs/context-compression.md`。
- 其它与上下文相关的智能体字段：`maxToolRounds`（0 表示不限）、`permissions`（`read` / `write` 的 VFS glob 白名单）、`strictToolLoop`、`ephemeralWindowSize`。

---

## 3. 胶囊 UI `<agentic-capsule>`

主流程的每个楼层在 `#chat .mes` 内、`.mes_text` 之外挂载一个独立 Shadow DOM 胶囊元素 `<agentic-capsule>`（不替换原生消息 DOM），用于展示该楼层 `(messageId, swipeId)` 分支的生成状态：

- 状态：空闲 / 运行中（当前阶段、阶段详情、等待屏障任务）/ 失败（失败任务、错误信息）/ 可恢复（中断检查点、恢复按钮）/ 可重试（错误追踪）。
- 行为：点击可打开工作台；自动隐藏遵循 `settings.capsulePersistMode`（`'keep'` 常驻，`'auto_hide'` 自动隐藏），位置由 `settings.capsulePosition` 决定。
- 分支安全：状态严格绑定 `(messageId, swipeId)`，在切 Swipe / 重新生成 / 中止时同步更新或清理。
