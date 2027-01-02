# `SillyTavern.getContext()` 上下文 API 速查

> 本页是 SillyTavern 官方扩展上下文 `SillyTavern.getContext()`（`public/scripts/st-context.js`）的分组参考。它用于**理解 ST 原生能力**，以及在扩展、`JS-Slash-Runner` 脚本 / iframe、EJS 模板中调用。ST-Agentic 内部与 Agent 工具请优先走原生工具与 VFS；只有在确实没有对应工具时才把它当作高级逃生舱。

---

## 1. 获取方式与调用边界

### 1.1 在哪里可以拿到

| 环境 | 获取方式 |
| --- | --- |
| 第三方扩展 / 核心模块 | 从 `public/scripts/st-context.js` 导入 `getContext`，或直接调用全局 `SillyTavern.getContext()` |
| `JS-Slash-Runner` 脚本与 iframe | 全局 `SillyTavern.getContext()` |
| EJS（ST-Prompt-Template） | 内置常量 `SillyTavern`，如 `<%= SillyTavern.getContext().name1 %>` |
| 状态栏 / 自定义 HTML UI iframe | 全局 `SillyTavern.getContext()` |
| ST-Agentic 自身代码 | **只能经 `HostBridge`（`src/host/**`）访问**；`src/core/**` 禁止直接调用（见 `AGENTS.md` 架构红线） |
| ST-Agentic 的 Agent / 触发器 / `@@script` | 不在沙箱中直接暴露；请使用 `/docs/st-native.md` 的对应工具或 `ctx.st.slash()` |

`getContext()` 每次调用返回同一批**实时对象引用**（`chat`、`characters`、`chatMetadata`、`extensionSettings` 等），不是快照。`SillyTavern.getContext()` 的成员名、参数与返回值是 SillyTavern 的兼容性承诺。

### 1.2 调用边界（为什么说「越权」）

- 在扩展 / 脚本中调用 `getContext()` 是 ST 官方公开 API，不属于越权；**真正越权的是在 ST-Agentic 里绕过自己的工具、VFS、审批、撤销与缓存不变式去直接改 ST 状态**。
- 直接调用会绕过：ST-Agentic 的 `(messageId, swipeId)` 分支覆盖层、`UndoRecord`、工作台审批门（`adjust` / `author` / `full`）、KV 缓存不变式与预设变量隐藏规则。
- 直接改 `chat` / `chat_metadata` / `characters` / `settings` 还必须自行保证：同步 swipe（`syncMesToSwipe` / `syncSwipeToMes`）、调用 `updateMessageBlock` 刷新显示、触发对应 `eventSource` 事件、用 `saveChat` / `saveMetadataDebounced` / `saveSettingsDebounced` 落盘，并且不丢弃不认识的字段。
- 因此 Agent 侧的默认顺序是：**ST-Agentic 原生工具 → VFS 文件 → Slash 命令（`st_slash_exec`）→ 最后才是脚本/扩展里的 `getContext()`**。详见第 8 节对照表。

---

## 2. 身份、聊天与消息

| 成员 | 说明 |
| --- | --- |
| `chat` | 当前聊天的消息数组（实时引用；每项含 `mes`、`swipes`、`swipe_info`、`extra` 等） |
| `characters` | 角色列表数组（`characterId` 是下标，不是稳定 ID；稳定标识用 `avatar`） |
| `groups` | 群聊列表 |
| `name1` / `name2` | 当前用户 / 当前角色名 |
| `characterId` | 当前角色在 `characters` 中的下标；群聊中为 `undefined` |
| `groupId` | 当前群聊 ID；单人聊天为 `undefined` |
| `chatId` | 当前聊天 ID（群聊取群组 `chat_id`，单聊取角色的 `chat`） |
| `getCurrentChatId()` | 取当前聊天 ID |
| `chatMetadata` | 当前聊天的 `chat_metadata` 对象（切换聊天后会被替换，不要长期持有） |
| `updateChatMetadata(patch, reset?)` | 更新 `chat_metadata` |
| `saveMetadata()` / `saveMetadataDebounced()` | 保存当前聊天元数据（即时 / 防抖） |
| `saveChat()` | 保存当前聊天（等价 `saveChatConditional`） |
| `reloadCurrentChat()` / `openCharacterChat(file)` / `openGroupChat(groupId, chatId)` / `renameChat(oldName, newName)` | 聊天切换与重命名 |
| `selectCharacterById(id)` / `unshallowCharacter(id)` / `unshallowGroupMembers(id)` | 选择角色 / 加载被懒加载的角色或群成员 |
| `addOneMessage(mes, options?)` | 向界面追加一条消息并渲染 |
| `updateMessageBlock(messageId, message, options?)` | 重渲染指定消息楼层 |
| `deleteMessage(messageId, { swipe? })` / `deleteLastMessage()` | 删除指定 / 最后一条消息 |
| `appendMediaToMessage(mes, message, { image? })` / `ensureMessageMediaIsArray(mes)` / `getMediaDisplay(mes, messageId)` / `getMediaIndex(mes)` | 消息媒体附件读写与展示 |
| `scrollChatToBottom()` / `scrollOnMediaLoad()` | 聊天滚动 |
| `printMessages()` / `clearChat({ keepFirst? })` | 重绘消息 / 清空聊天 |
| `sendSystemMessage(text, { toast? })` | 以系统消息形式提示用户 |
| `streamingProcessor` / `isGenerating` | 流式处理器与生成中状态 |
| `activateSendButtons()` / `deactivateSendButtons()` / `saveReply()` | 发送按钮状态与回复保存辅助 |
| `getRequestHeaders()` | 带 CSRF 等头的请求头对象（**不要记录或外泄**） |

## 3. 生成、请求与 Token

| 成员 | 说明 |
| --- | --- |
| `generate(type?, options?, dryRun?)` | ST 主生成入口 `Generate`（完整生成流程） |
| `sendStreamingRequest(...)` / `sendGenerationRequest(...)` / `stopGeneration()` | 直接发送流式/普通请求与停止生成 |
| `generateQuietPrompt(prompt, quietToLoud?, skipWIAN?, quietPrompt?, quietName?, ...)` | 后台（quiet）生成，不污染主聊天 |
| `generateRaw(options)` / `generateRawData(options)` | 低层原始生成，返回文本或完整响应数据 |
| `mainApi` | 当前主 API（`'openai'` / `'textgenerationwebui'` 等） |
| `onlineStatus` | 当前在线状态 |
| `maxContext` | 当前最大上下文长度（数字） |
| `tokenizers` / `getTextTokens(tokenizer, text)` / `getTokenCountAsync(text, padding?)` / `getTokenCount(text)`（废弃） / `getTokenizerModel()` | Token 计数与分词器 |
| `messageFormatting(mes, chName, isSystem, isUser, messageId, ...)` / `messageFormatter` | 消息格式化（宏替换 + Markdown 等） |
| `substituteParams(str)` / `substituteParamsExtended(str, additionalMacro)` | 展开酒馆宏 |
| `macros` | 新版宏系统（`macros.register` / `macros.registry` 等） |
| `extensionPrompts` / `setExtensionPrompt(key, value, position, depth, scan, role, filter?)` | 向提示词注入扩展内容（按位置/深度） |
| `ChatCompletionService` / `TextCompletionService` / `ConnectionManagerRequestService` | 自定义请求服务（`ChatCompletionService.sendRequest` 等） |
| `getChatCompletionModel()` / `getTextGenServer()` / `CONNECT_API_MAP` | 当前模型 / 文本补全地址 / API 映射 |
| `updateReasoningUI(...)` / `parseReasoningFromString(text, template?)` / `getReasoningTemplateByName(name)` | 推理块解析与展示 |

> ST-Agentic 生成链路（提示词变换、KV 缓存、断点重试）请用 `/docs/triggers.md`、`/docs/scripts.md`、`/docs/event-hooks.md` 的机制，不要在 Agent 里直接调 `generate` / `generateRaw`。

## 4. 设置、预设、扩展与提供商

| 成员 | 说明 |
| --- | --- |
| `extensionSettings` | 扩展设置总对象（`extension_settings`） |
| `powerUserSettings` / `chatCompletionSettings` / `textCompletionSettings` | `power_user` / `oai_settings` / `textgenerationwebui_settings` 实时引用 |
| `saveSettingsDebounced()` | 防抖保存设置 |
| `getPresetManager(presetName)` | 取预设管理器（`getPresetManager('chat_completion')` 等） |
| `accountStorage` | 账号级存储（`AccountStorage`） |
| `getExtensionManifest(name)` / `openThirdPartyExtensionMenu(name?)` | 扩展清单与打开扩展菜单 |
| `registerDebugFunction(name, fn)` | 注册调试函数 |
| `loader` / `ModuleWorkerWrapper` | 动作加载器与 Worker 封装 |
| `renderExtensionTemplateAsync(name, data)` / `renderExtensionTemplate(...)`（废弃） | 渲染扩展 HTML 模板 |
| `registerDataBankScraper(definition)` | 注册 Data Bank 抓取器 |
| `writeExtensionField(characterId, name, value)` / `writeExtensionFieldBulk(...)` | 写角色卡扩展字段（随卡保存） |
| `getThumbnailUrl(type, file)` | 角色/背景缩略图 URL |
| `customProviders` | 自定义提供商 API：`apiVersion`、`register(id, definition)`（所有者自动从调用栈识别）、`get`、`list`、`select`、`active`、`controls` |
| `providerRequests` | 代用户已保存密钥发起请求：`apiVersion`、`send`、`hasKey`、`getKeyName`、`createKeyButton` |
| `symbols.ignore` / `constants.unset` | 特殊标记 `IGNORE_SYMBOL` 与 `UNSET_VALUE` |

## 5. 角色、人设、世界书与标签

| 成员 | 说明 |
| --- | --- |
| `getCharacters()` / `getOneCharacter(id)` | 角色列表 / 单个角色 |
| `getCharacterCardFields(character?)` | 角色卡字段（`system_prompt`、`scenario`、`mes_example` 等） |
| `getCharacterSource(character?)` | 角色卡来源（`'chara'` / `'ccv3'` 等） |
| `createCharacterData(...)` | 新建角色卡数据（`create_save`） |
| `importFromExternalUrl(url)` / `importTags(tags)` | 从外部 URL 导入角色 / 导入标签 |
| `tags` / `tagMap` | 全部标签 / 标签映射 |
| `loadWorldInfo(bookName)` / `saveWorldInfo(bookName, data, immediately?)` / `reloadWorldInfoEditor(bookName)` / `updateWorldInfoList()` | 世界书读写与刷新 |
| `convertCharacterBook(data)` / `getWorldInfoPrompt(...)` / `getWorldInfoNames()` | 角色书转换、世界书提示词扫描、已启用书名列表 |
| `getPresetManager` | 见第 4 节 |

> 角色卡、世界书、人设的常规读写优先用 `/docs/st-native.md` 中的 `card_*`、`wi_*`、`persona_*` 工具（带模式门控与撤销）。

## 6. 变量、事件与 Slash

| 成员 | 说明 |
| --- | --- |
| `variables.local` / `variables.global` | 各含 `get`、`set`、`del`、`add`、`inc`、`dec`、`has`（对应 `localStorage` 作用域与全局变量） |
| `eventSource` | ST 事件总线（`on` / `emit` / `once` / `removeListener`） |
| `eventTypes` / `event_types`（旧别名） | ST 事件类型枚举 |
| `SlashCommandParser` | Slash 命令注册/解析器（`addCommandObject`、`commands` 等） |
| `SlashCommand` / `SlashCommandArgument` / `SlashCommandNamedArgument` / `SlashCommandEnumValue` / `ARGUMENT_TYPE` | 声明命令、参数、枚举值与参数类型 |
| `executeSlashCommandsWithOptions(command, options)` | 执行 Slash 命令并返回结果 |
| `registerSlashCommand(...)`（废弃）/ `executeSlashCommands(...)`（废弃） | 兼容旧接口，新代码勿用 |

> 在 ST-Agentic 内执行 Slash 用 `st_slash_exec`（`full + stAdmin`）或脚本里的 `ctx.st.slash()`；ST 事件监听见 `/docs/event-hooks.md`。

## 7. UI、弹窗、输入、工具与 i18n

| 成员 | 说明 |
| --- | --- |
| `callGenericPopup(content, type, inputValue?, options?)` / `Popup` / `POPUP_TYPE` / `POPUP_RESULT` | 通用弹窗与弹窗类型/结果枚举 |
| `callPopup(...)`（废弃） | 旧弹窗接口 |
| `showLoader()` / `hideLoader()`（废弃，改用 `loader.show` / `loader.hide`） | 加载指示 |
| `t(...)` / `translate(...)` / `getCurrentLocale()` / `addLocaleData(locale, data)` | i18n 翻译、当前语言与扩展词典注册 |
| `isMobile` / `shouldSendOnEnter()` / `menuType` | 设备与输入行为 |
| `timestampToMoment(ts)` / `uuidv4()` / `humanizedDateTime()` | 时间与 ID 辅助 |
| `chatInput` | 聊天输入框：`send(text)`、`attachFiles(files)`、`getFiles()`、`clearFiles()` |
| `characterCards.import(files)` | 导入角色卡文件（PNG/JSON/YAML/CHARX/BYAF），返回新头像文件名 |
| `actions.register(action, category, ...)` / `actions.list(category?)` | 向魔杖菜单/消息操作/输入框注册自定义动作 |
| `swipe` | `left()`、`right()`、`to(id)`、`show()`、`hide()`、`refresh()`、`isAllowed()`、`state()` |
| `registerFunctionTool(tool)` / `unregisterFunctionTool(name)` / `isToolCallingSupported()` / `canPerformToolCalls()` / `ToolManager` | 注册工具调用函数（ST 原生 Function Calling） |
| `registerMacro(...)` / `unregisterMacro(...)` / `registerHelper(...)` | 均已废弃；宏改用 `macros.register` |

## 8. 与 ST-Agentic 原生工具对照

| 想做的事 | 优先用 ST-Agentic | 何时才用 `getContext()` |
| --- | --- | --- |
| 读/写/删聊天消息 | `search_history` / `read_history`、`chat_create_message` / `chat_edit_message` / `chat_delete_message` / `chat_toggle_hide_message` | 需要批量重排、重渲染或 ST 尚未提供工具的字段操作，且用户明确要求 |
| 消息显示覆写 / 媒体附件 | `message_override_display`、`append_reply_view` / `replace_reply_view`、`attach_media` | 无 |
| 角色卡 / 人设 / 世界书 / 正则 / 脚本 | `card_*`、`persona_*`、`wi_*`、`regex_*`、`tavern_helper_scripts_*` | 只有 `full + stAdmin` 也未覆盖的 ST 内部字段，且需用户批准 |
| 变量 | `read_variables` / `patch_variables` 或 `/state`、`/chat`、`/global` VFS | 需要读写 `variables.local` 与 ST-Agentic 三层之外的作用域（如 `script` / `extension` 变量） |
| 设置 / 预设 | `st_settings_read` / `st_settings_patch`、`st_preset_*`、`agentic_*` | 无 |
| Slash 命令 | `st_slash_exec` 或 `ctx.st.slash()` | 在第三方扩展/脚本内部需要直接执行命令时 |
| 生成 | 触发规则 / `@@script` / `/docs/event-hooks.md` 的钩子 | 在扩展或 `JS-Slash-Runner` 脚本中需要主动调用 `generateRaw` / `generateQuietPrompt` 时 |
| 事件监听 | `eventSource.on(event_types.XXX, handler)`（扩展内）或 `eventOn`（酒馆助手脚本） | 同一机制，注意不要把慢操作放在监听器里阻塞主流程 |
| 弹窗 / Toast / 输入 | 工具没有 UI 能力；扩展/脚本里用 `callGenericPopup` 或 `toastr` | 扩展与脚本的正常 UI 用法 |

---

## 9. 调用示例

### 9.1 第三方扩展中读取聊天并安全更新一条消息

```js
import { getContext } from '../../../scripts/st-context.js';

const ctx = getContext();
const messageId = ctx.chat.length - 1;
const message = ctx.chat[messageId];
// 修改后必须同步 swipe、重渲染并保存
message.mes = `${message.mes}\n（已更新）`;
ctx.updateMessageBlock(messageId, message);
await ctx.saveChat();
```

### 9.2 `JS-Slash-Runner` iframe / 状态栏脚本

```js
const ctx = SillyTavern.getContext();
const messageId = getCurrentMessageId(); // 当前 iframe 所在楼层
const msg = ctx.chat[messageId];
toastr.info(`当前角色：${ctx.name2}，共 ${ctx.chat.length} 条消息`);
```

### 9.3 注册一个 Slash 命令

```js
const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = SillyTavern.getContext();

SlashCommandParser.addCommandObject(SlashCommand.fromProps({
    name: 'my-command',
    callback: async (args, value) => `收到：${value}`,
    returns: 'string',
    unnamedArgumentList: [SlashCommandArgument.fromProps({ description: '文本', typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
}));
```

### 9.4 EJS 模板中读取上下文

```ejs
<%= SillyTavern.getContext().name1 %> 与 <%= SillyTavern.getContext().name2 %> 的当前楼层数：<%= SillyTavern.getContext().chat.length %>
```

> 更多 EJS 用法见 `/docs/ejs-reference.md` 与 `/docs/ejs-macros.md`；酒馆助手脚本接口见 `/docs/js-slash-runner.md`；ST-Agentic 事件钩子见 `/docs/event-hooks.md`。
