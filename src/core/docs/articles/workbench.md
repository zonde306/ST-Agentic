# 助手工作台指南（权限模式、审批、撤销与公共 API）

> 助手工作台（`助手与幕后 → 助手工作台`）是独立于主线 RP 的线外会话：不占主线上下文 Token，可读写 VFS、当前聊天、角色卡、世界书、ST 设置与 ST-Agentic 自身配置。

---

## 1. 控制台标签页

工作台所在 `<dialog id="agentic-app">` 使用 Shadow DOM 隔离，分三组标签：

| 分组 | 标签 | 作用 |
| :--- | :--- | :--- |
| 助手与幕后 | `助手工作台` (`assistant`) | 线外助手会话、模式切换、审批与撤销 |
| 助手与幕后 | `支线对话与注释` (`sidegen`) | SideGen 会话与隐藏线索（见 `/docs/sidegen.md`） |
| 当前会话 | `文件与变量` (`files`) | 查看/管理 VFS 覆写、上传与迁移文件 |
| 当前会话 | `运行日志` (`logs`) | 运行日志与错误 |
| 当前会话 | `上下文与压缩` (`cache`) | 对话长度、旧历史压缩与体积清理 |
| 预设与系统 | `预设与提示词` (`prompts`) | 预设管理、提示词排序与编辑、预设变量 |
| 预设与系统 | `智能体` (`agents`) | 角色指令、工具权限与上下文压缩设置 |
| 预设与系统 | `自动任务` (`pipeline`) | 回复前后或特定动作自动运行的触发器 |
| 预设与系统 | `工具与脚本` (`tools`) | 自定义工具、Slash 命令与沙箱试跑 |
| 预设与系统 | `正则替换` (`regex`) | 展示替换、持久化替换与世界书读取替换 |
| 预设与系统 | `世界书分类` (`wi`) | 查看世界书条目以何种方式提供给 AI |
| 预设与系统 | `API 连接` (`connections`) | 多模型连接、采样参数与缓存策略 |

---

## 2. 四档权限模式（`session.mode`）

每个助手会话独立设置 `mode`；模式之间是包含关系（高模式继承低模式工具）：

| 模式 | 中文 | 权限 |
| :--- | :--- | :--- |
| `chat` | 只读 | 只能读取 VFS、变量、聊天历史、状态/追踪、当前角色卡与已启用世界书；**禁止任何写操作**。 |
| `adjust` | 调整当前聊天 | 继承 `chat`；可改当前分支变量、`/workspace/**`、`/state/**`、`/chat/**`、`/lorebooks/**`、`/side/**` 分支覆写、聊天消息（增改删/隐藏/显示覆写）、作者注释、角色临时覆盖、聊天世界书绑定与条目。 |
| `author` | 写卡 | 继承 `adjust`；可改当前角色卡（`card_read_full` / `card_patch_active` / `card_embed_agentic`）、角色主世界书（`wi_bind_primary_book` / `wi_read_raw_book` / `wi_upsert_primary_entry` / `wi_delete_primary_entry`）、当前人设（`persona_read` / `persona_update`）、角色局部正则（`regex_*_scoped`）、`chat_reload_messages`、`ui_screenshot`。 |
| `full` | 完全控制 | 继承 `author`；可改任意已启用世界书（`wi_list_enabled_books` / `wi_upsert_enabled_entry` / `wi_delete_enabled_entry`）与 ST-Agentic 自身配置（`agentic_config_read` / `agentic_settings_patch` / `agentic_preset_component_*` / `agentic_connection_upsert`）。 |

### `stAdminEnabled`（ST 全权管家）
- 仅 `full` 模式可开启（会话级开关，其它模式下强制为 `false`）。
- 开启后解锁 23 个 ST 管理工具：`wi_admin_*`、`card_admin_*`、`persona_admin_*`、`st_settings_read` / `st_settings_patch`、`st_preset_list` / `st_preset_select` / `st_preset_patch`、`regex_admin_global_*`、`st_slash_exec`、`st_import_url`、`tavern_helper_scripts_read` / `tavern_helper_scripts_upsert`（需检测到 JS-Slash-Runner 能力）、`st_sync_runtime`。
- 依赖可选扩展的工具（如 `tavern_helper_scripts_*`）在扩展未安装/未激活时不可用。

### 会话级辅助选项
- `autoApproveAuthor`：`author` / `full` 模式下自动批准永久写入（不跳过 `mandatoryConfirm`）。
- `autoApproveChatDelete`：`adjust` 模式下自动批准删除聊天消息（`chat_delete_message` 本身走内联确认，不是 `mandatoryConfirm`）。
- `connectionId`：覆盖该会话使用的 API 连接（默认继承）。

---

## 3. 审批与强制确认

工具策略（`evaluateToolPolicy`）决定每次调用的风险等级、是否需要审批、是否强制确认：

- **普通审批（`requiresApproval`）**：写入前弹出 Diff 审批卡片，用户可批准、拒绝并附反馈（反馈会回传给模型）。
- **强制确认（`mandatoryConfirm`，不可跳过、不可自动批准）**：
  - 所有 `*_delete_*` 删除类工具（`chat_delete_message` 除外）；
  - 世界书绑定：`wi_bind_chat_book`、`wi_bind_primary_book`；
  - `st_settings_patch`、`st_preset_select` / `st_preset_patch`、`regex_admin_global_*`；
  - `st_slash_exec`、`st_import_url`；
  - `agentic_connection_upsert`、`tavern_helper_scripts_upsert`；
  - `agentic_settings_patch` 携带 `deletePresetId` 时；
  - 跨角色卡批量操作（工具名含 `batch` 或 `card_admin_*` 携带 `batch` / `allCharacters` / 批量数组参数）。
- **共享世界书升级**：在 `adjust` 模式下修改同时被角色主世界书或全局世界书共享的聊天世界书条目时，普通写入也会升级为 `mandatoryConfirm`；在更高模式下至少需要审批并显示警告。
- **VFS 路径限制**：`write_file` / `append_file` / `edit_file` 仅允许 `/workspace/**`、`/state/**`、`/chat/**`、`/lorebooks/**`、`/side/**`；修改 `/workspace/AGENTS.md` 需要强制确认。
- **会话审批 API**：`listPendingApprovals(sessionId?)`、`decideApproval(approvalId, 'approve' | 'reject', feedback?)`、`retryApproval(approvalId, feedback?)`。

---

## 4. 撤销（Undo）

每次永久/分支写入在执行前自动捕获 `UndoRecord`，可在工作台一键撤销：

| `kind` | 覆盖范围 |
| :--- | :--- |
| `chat_message` | 聊天消息的创建、编辑、删除、隐藏切换、显示覆写 |
| `variables` | 分支/聊天/全局变量补丁 |
| `vfs_file` | VFS 文件写入、追加、编辑 |
| `character` | 角色卡字段与嵌入扩展 |
| `worldinfo` | 世界书条目增删改与绑定 |
| `regex` | 角色局部正则与全局正则 |
| `st_setting` | ST 设置、预设、ST-Agentic 设置/连接/脚本同步 |

- 撤销 API：`listUndoHistory(sessionId?)`、`undo(undoId)`（返回 `{ ok, status: 'reverted' | 'already_reverted' | 'not_found' | 'failed', ... }`）。
- **聊天绑定保护**：聊天消息、非全局变量、聊天/分支 VFS 覆写、聊天世界书绑定等 `UndoRecord` 绑定到原聊天；切到其它聊天后不会误回滚。
- 记录数量上限默认 200 条（`UndoStore`），超出后淘汰最旧记录。

---

## 5. 会话持久化与上下文

- 助手会话（`AssistantSession`）包含 `title`、`mode`、`stAdminEnabled`、`autoApproveAuthor`、`autoApproveChatDelete`、`connectionId` 与消息列表；默认标题 `新助手会话`。
- 持久化模式（`AssistantPersistenceMode`）：`memory`（不落盘）、`metadata`（写入 `chat_metadata`，默认）、`extension_data`（写入全局 `extension_data`，跨聊天共享）。助手轨迹以 `assistant:<sessionId>` 为键存入 `TrajectoryStore`。
- 自动上下文压缩：用量达到 90% 或估算 token 达到水位线（默认 `{ high: 24000, low: 12000 }`）时自动折叠旧历史；详见 `/docs/context-compression.md`。
- 会话操作：`createSession`、`updateSession`、`deleteSession`、`clearSession`、`send`、`editMessage`、`editAndResendMessage`、`retractMessage`、`regenerateLastMessage`、`continueLastMessage`、`abort`、`compactSession`。

---

## 6. 公共 API `globalThis.Agentic`

扩展初始化完成后挂载 `globalThis.Agentic` 并派发 `CustomEvent('agentic:ready', { detail: Agentic })`：

| 成员 | 说明 |
| :--- | :--- |
| `version` | 扩展版本 |
| `events` | 提示词变换/输出事件名常量（见 `/docs/event-hooks.md`） |
| `getSettings()` | 返回当前设置的深拷贝 |
| `openConsole(tab?, deepLink?)` / `closeConsole()` | 打开/关闭工作台（可指定标签页与深链接，如 `{ assistantSessionId }`） |
| `runTurn(input)` | 手动执行一轮管线（`RunTurnInput`） |
| `rerunAfterTurn(target?, options?)` | 对指定 `(messageId, swipeId)` 重跑回合后处理（可选 `triggerIds` / `force`） |
| `clearPromptCaches()` | 清除提示词/正则/模板缓存 |
| `sideGen` | SideGen SDK（见 `/docs/sidegen.md`） |
| `assistant` | 工作台控制句柄（见下表） |
| `docs` | 文档注册表 `register` / `unregister` / `unregisterNamespace` / `list` / `get`（见 `/docs/agentic-config.md`） |
| `vfs` | `VirtualFileSystem` 实例 |
| `store` | `ChatDataStore` 实例（分支覆写与命名空间存储） |
| `traces` | `TraceLogger`（运行追踪，可被 `agentic_read_traces` 读取） |
| `hostErrors` | `HostErrorLog`（宿主扩展错误日志，如 EJS 异常） |
| `orchestrator` | `PipelineOrchestrator` 管线编排器 |
| `sandbox` | `IframeJsSandbox` 脚本沙箱 |
| `uiStore` | `AppStore` 前端状态仓库 |
| `bridge` | `STHostBridge` 宿主桥 |

### `Agentic.assistant` 方法
`open(sessionId?)`、`listSessions()`、`getSession(id)`、`createSession(opts?)`、`updateSession(id, patch)`、`deleteSession(id)`、`send(sessionId, prompt, opts?)`、`editMessage(sessionId, messageId, content)`、`editAndResendMessage(sessionId, messageId, content, opts?)`、`retractMessage(sessionId, messageId)`、`regenerateLastMessage(sessionId, opts?)`、`continueLastMessage(sessionId, opts?)`、`decideApproval(approvalId, decision, feedback?)`、`retryApproval(approvalId, feedback?)`、`undo(undoId)`、`listPendingApprovals(sessionId?)`、`listUndoHistory(sessionId?)`、`abort(sessionId?)`。

`createSession(opts)` 支持 `{ title?, mode?, stAdminEnabled?, autoApproveAuthor?, autoApproveChatDelete?, connectionId? }`；`updateSession(id, patch)` 支持同名字段。

---

## 7. 界面截图（`ui_screenshot`）

`author` / `full` 模式提供只读工具 `ui_screenshot`，支持 `preview`（离屏渲染候选 HTML）、`message`（截取真实楼层渲染，含状态栏 iframe）与 `selector` 三种目标。截图图片会在本轮工具结果之后作为独立的 user 图片消息回传给模型（不破坏 tool_call_id 配对），工具卡片会展示可点击放大的缩略图。详见 `/docs/status-ui.md` 第 6 节。
