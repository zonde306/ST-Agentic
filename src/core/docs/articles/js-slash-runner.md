# `JS-Slash-Runner`（酒馆助手 / TavernHelper）脚本与 iframe API 速查

> 本页是 `JS-Slash-Runner` 扩展在**脚本与楼层 iframe** 中暴露接口的完整分类速查，便于不查源码就能编写/诊断酒馆助手脚本。状态栏渲染细节见 `/docs/status-ui.md`，ST-Agentic 事件钩子见 `/docs/event-hooks.md`。

---

## 1. 脚本范围与结构

酒馆助手脚本按范围存放，通过 `getScriptTrees({ type })` / `replaceScriptTrees(trees, { type })` / `updateScriptTreesWith(updater, { type })` 操作，`type` 为 `'global' | 'preset' | 'character'`（分别对应当前全局脚本、当前预设脚本、当前角色卡脚本）：

```ts
type Script = {
  type: 'script';
  enabled: boolean;
  name: string;
  id: string;
  content: string;          // 脚本源码
  info: string;             // 作者注释
  button: { enabled: boolean; buttons: { name: string; visible: boolean }[] };
  data: Record<string, any>;
  export_with: { data: boolean; button: boolean };
};
type ScriptFolder = {
  type: 'folder';
  enabled: boolean;
  name: string;
  id: string;
  icon: string;
  color: string;
  scripts: Script[];
};
type ScriptTree = Script | ScriptFolder;
```

- `getAllEnabledScriptButtons()`：返回所有已启用脚本的按钮映射 `{ [script_id]: { button_id, button_name }[] }`（供快速回复等兼容）。
- 脚本内按钮 API：`getScriptButtons()`、`replaceScriptButtons(buttons)`、`updateScriptButtonsWith(updater)`、`appendInexistentScriptButtons(buttons)`、`getButtonEvent(name)`（配合 `eventOn` 监听按钮点击）。
- 脚本信息：`getScriptId()`、`getScriptName()`、`getScriptInfo()`、`replaceScriptInfo(info)`、`getScriptWorldbookName()`（仅世界书脚本返回书名，否则 `null`）。

> ST-Agentic 侧：`full + stAdmin` 模式下可用 `tavern_helper_scripts_read` / `tavern_helper_scripts_upsert`（`scope: 'global' | 'character' | 'preset'`）读写这些脚本树；改完可调 `st_sync_runtime` 立即同步。

---

## 2. iframe / 脚本运行环境全局

### 2.1 事件系统
```ts
eventOn(event, listener): { stop(): void }      // 监听
eventOnce(event, listener): { stop(): void }    // 仅一次
eventMakeFirst(event, listener) / eventMakeLast(event, listener) // 调整优先级
eventEmit(event, ...data): Promise<void>        // 触发
eventEmitAndWait(event, ...data): void          // 触发并等待（兼容旧用法）
eventRemoveListener(event, listener)
eventClearEvent(event) / eventClearListener(fn) / eventClearAll()
```
- 事件名可以是 `iframe_events.*`、`tavern_events.*` 或自定义字符串（自定义事件可自由 `eventEmit` / `eventOn`）。
- 事件可以是异步的；监听器返回 Promise 时 `eventEmit` 会等待其完成。
- iframe 关闭时其监听自动卸载。

**`iframe_events`**：
`MESSAGE_IFRAME_RENDER_STARTED`、`MESSAGE_IFRAME_RENDER_ENDED`、`GENERATION_REQUESTED`、`GENERATION_STARTED`、`STREAM_TOKEN_RECEIVED_FULLY`、`STREAM_TOKEN_RECEIVED_INCREMENTALLY`、`GENERATION_ENDED`。

**`tavern_events`**（常用/全量键名）：
`APP_READY`、`EXTRAS_CONNECTED`、`MESSAGE_SWIPED`、`MESSAGE_SENT`、`MESSAGE_RECEIVED`、`MESSAGE_EDITED`、`MESSAGE_DELETED`、`MESSAGE_UPDATED`、`MESSAGE_FILE_EMBEDDED`、`MESSAGE_REASONING_EDITED`、`MESSAGE_REASONING_DELETED`、`MESSAGE_SWIPE_DELETED`、`MORE_MESSAGES_LOADED`、`IMPERSONATE_READY`、`CHAT_CHANGED`、`GENERATION_AFTER_COMMANDS`、`GENERATION_STARTED`、`GENERATION_STOPPED`、`GENERATION_ENDED`、`SD_PROMPT_PROCESSING`、`EXTENSIONS_FIRST_LOAD`、`EXTENSION_SETTINGS_LOADED`、`SETTINGS_LOADED`、`SETTINGS_UPDATED`、`MOVABLE_PANELS_RESET`、`SETTINGS_LOADED_BEFORE`、`SETTINGS_LOADED_AFTER`、`CHATCOMPLETION_SOURCE_CHANGED`、`CHATCOMPLETION_MODEL_CHANGED`、`OAI_PRESET_CHANGED_BEFORE`、`OAI_PRESET_CHANGED_AFTER`、`OAI_PRESET_EXPORT_READY`、`OAI_PRESET_IMPORT_READY`、`WORLDINFO_SETTINGS_UPDATED`、`WORLDINFO_UPDATED`、`CHARACTER_EDITOR_OPENED`、`CHARACTER_EDITED`、`CHARACTER_PAGE_LOADED`、`USER_MESSAGE_RENDERED`、`CHARACTER_MESSAGE_RENDERED`、`FORCE_SET_BACKGROUND`、`CHAT_DELETED`、`CHAT_CREATED`、`GENERATE_BEFORE_COMBINE_PROMPTS`、`GENERATE_AFTER_COMBINE_PROMPTS`、`GENERATE_AFTER_DATA`、`WORLD_INFO_ACTIVATED`、`TEXT_COMPLETION_SETTINGS_READY`、`CHAT_COMPLETION_SETTINGS_READY`、`CHAT_COMPLETION_PROMPT_READY`、`CHARACTER_FIRST_MESSAGE_SELECTED`、`CHARACTER_DELETED`、`CHARACTER_DUPLICATED`、`CHARACTER_RENAMED`、`CHARACTER_RENAMED_IN_PAST_CHAT`、`STREAM_TOKEN_RECEIVED`、`STREAM_REASONING_DONE`、`FILE_ATTACHMENT_DELETED`、`WORLDINFO_FORCE_ACTIVATE`、`OPEN_CHARACTER_LIBRARY`、`ONLINE_STATUS_CHANGED`、`IMAGE_SWIPED`、`CONNECTION_PROFILE_LOADED`、`CONNECTION_PROFILE_CREATED`、`CONNECTION_PROFILE_DELETED`、`CONNECTION_PROFILE_UPDATED`、`TOOL_CALLS_PERFORMED`、`TOOL_CALLS_RENDERED`、`CHARACTER_MANAGEMENT_DROPDOWN`、`SECRET_WRITTEN`、`SECRET_DELETED`、`SECRET_ROTATED`、`SECRET_EDITED`、`PRESET_CHANGED`、`PRESET_DELETED`、`PRESET_RENAMED`、`PRESET_RENAMED_BEFORE`、`MAIN_API_CHANGED`、`WORLDINFO_ENTRIES_LOADED`、`WORLDINFO_SCAN_DONE`、`MEDIA_ATTACHMENT_DELETED`。

> 不要自行 `eventEmit` 酒馆内置事件（除非明确知道其负载格式）；自定义事件用自定义字符串名。

### 2.2 身份与工具函数
- `getIframeName()`：当前 iframe 标识（楼层界面为 `TH-message--楼层号--序号`，脚本为 `TH-script--脚本名--脚本id`）。
- `getCurrentMessageId()`：楼层消息 iframe 所在楼层号（非楼层 iframe 调用会抛错）。
- `getMessageId(iframe_name)`：由 iframe 名反查楼层号。
- `getLastMessageId()`：最新楼层号。
- `substitudeMacros(text)`：展开酒馆宏。
- `errorCatched(fn)`：包装函数捕获错误。
- `reloadIframe()`：重载当前 iframe/脚本（等价于 `location.reload()`，会丢失共享到全局的接口）。
- `initializeGlobal(name, value)` / `waitGlobalInitialized(name)`：跨 iframe 全局对象初始化与等待（如 `'Mvu'`）。
- 内置库：`_`（lodash）、`$`（jQuery）、`toastr`。
- `SillyTavern`：`SillyTavern.getContext()` 完整酒馆上下文（`chat`、`characters`、`groups`、`name1`、`name2`、`characterId`、`groupId`、`chatId`、`chatMetadata`、`eventSource`、`eventTypes`、`addOneMessage`、`generate`、`stopGeneration`、`tokenizers`、`getTokenCountAsync`、`extensionPrompts`、`setExtensionPrompt`、`getRequestHeaders`、`reloadCurrentChat`、`renameChat`、`saveSettingsDebounced` 等）。全量成员分组与调用边界见 `/docs/st-context.md`。

---

## 3. `TavernHelper` 命名空间 API

`window.TavernHelper`（及 iframe 内同名全局 `TavernHelper`）按功能分组暴露全部接口：

### 变量（`variables`）
```ts
type VariableOption =
  | { type: 'chat' | 'preset' | 'global' }
  | { type: 'character' }
  | { type: 'message'; message_id?: number | 'latest' }   // 负数=深度索引
  | { type: 'script'; script_id?: string }
  | { type: 'extension'; extension_id: string };

getVariables(option): Record<string, any>
replaceVariables(variables, option): void
updateVariablesWith(updater, option): Record<string, any>   // 支持异步 updater
insertOrAssignVariables(variables, option): Record<string, any>
insertVariables(variables, option): Record<string, any>
deleteVariable(path, option): void
registerVariableSchema(schema, option): void
getAllVariables(): Record<string, any>   // iframe 全局合并：全局→角色卡→聊天→0号楼→…→当前楼层
```
- 与 ST-Agentic 三层变量的映射：`message` ↔ `/state/variables.json`（注意必须传 `message_id: getCurrentMessageId()`，否则楼层状态栏读错楼层），`chat` ↔ `/chat/variables.json`（ST-Prompt-Template 称 `local`），`global` ↔ `/global/variables.json`。
- 酒馆助手额外支持 `preset`、`character`、`script`、`extension` 作用域，这些不映射到 ST-Agentic 的三层 VFS 变量。

### 聊天消息（`chat_message`）
- `getChatMessages(range, { role?, hide_state?, include_swipes? })`：`range` 支持楼层号、`'0-{{lastMessageId}}'`、负数深度；返回 `ChatMessage[]`（或 `include_swipes: true` 时的 `ChatMessageSwiped[]`）。
- `setChatMessages(list, { refresh? })`：按 `message_id` 修改消息字段；`refresh: 'none' | 'affected' | 'all'`。
- `createChatMessages(list, { insert_before?, refresh? })`、`deleteChatMessages(message_ids, { refresh? })`、`rotateChatMessages(begin, middle, end, { refresh? })`。
- 消息对象字段：`message_id, name, role, is_hidden, message, data, extra`（含 `swipe_id, swipes, swipes_data, swipes_info`）。

### 世界书（`worldbook`，旧 `lorebook` / `lorebook_entry` 已标记废弃）
- 绑定/列表：`getWorldbookNames()`、`getGlobalWorldbookNames()`、`rebindGlobalWorldbooks(names)`、`getCharWorldbookNames(char)`、`rebindCharWorldbooks(char, { primary, additional })`、`getChatWorldbookName('current')`、`rebindChatWorldbook('current', name)`、`getOrCreateChatWorldbook('current', name?)`。
- 条目读写：`getWorldbook(name)`、`createWorldbook(name, entries?)`、`createOrReplaceWorldbook(name, entries)`、`deleteWorldbook(name)`、`replaceWorldbook(name, entries)`、`updateWorldbookWith(name, updater)`、`createWorldbookEntries(name, entries)`、`deleteWorldbookEntries(name, predicate/ids)`。
- 旧接口（`lorebook` / `lorebook_entry`）：`getLorebookSettings` / `setLorebookSettings`、`getLorebooks` / `deleteLorebook` / `createLorebook`、`getCharLorebooks` / `setCurrentCharLorebooks` / `getCurrentCharPrimaryLorebook`、`getChatLorebook` / `setChatLorebook` / `getOrCreateChatLorebook`、`getLorebookEntries` / `replaceLorebookEntries` / `updateLorebookEntriesWith` / `setLorebookEntries` / `createLorebookEntries` / `deleteLorebookEntries`。

### 角色、人设、原始角色数据
- 角色（`character`）：`getCharacterNames()`、`getCharacterIds()`、`getCurrentCharacterName()`、`getCurrentCharacterId()`、`createCharacter`、`createOrReplaceCharacter`、`deleteCharacter`、`getCharacter`、`replaceCharacter`、`updateCharacterWith`。
- 人设（`persona`）：`getPersonaNames()`、`getPersonaIds()`、`getCurrentPersonaName()`、`getCurrentPersonaId()`、`getPersonaAvatarPath(id?)`、`getPersona(id)`、`createPersona`、`createOrReplacePersona`、`deletePersona`、`replacePersona`、`updatePersonaWith`。
- 原始角色（`raw_character`）：`RawCharacter` 类、`getCharData(name)`、`getCharAvatarPath(name)`、`getChatHistoryBrief(...)`、`getChatHistoryDetail(data, isGroupChat?)`。

### 预设（`preset`）
- `getPresetNames()`、`getLoadedPresetName()`、`loadPreset(name)`、`getPreset(name | 'in_use')`、`createPreset`、`createOrReplacePreset`、`deletePreset`、`renamePreset`、`replacePreset`、`updatePresetWith`、`setPreset`。
- 类型守卫：`isPresetNormalPrompt` / `isPresetSystemPrompt` / `isPresetPlaceholderPrompt`；常量 `default_preset`。

### 生成（`generate`）
- `generate(config)`：用酒馆当前启用的预设生成文本；配置支持 `user_input`、`should_stream`、`should_silence`、`image`、`overrides`（覆盖角色描述/世界书/聊天历史等）、`injects`、`max_chat_history`、`custom_api`、`tools`、`should_return_reasoning` 等。
- `generateRaw(config)`：绕过酒馆预设直接向指定 API 请求原始生成。
- `getProxyPresetNames()`、`getModelList(custom_api)`、`stopGenerationById(id)`、`stopAllGeneration()`、`builtin_prompt_default_order`、`placeholder_prompt_default_order`。
- 生成过程会发出 `iframe_events.GENERATION_REQUESTED` → `GENERATION_STARTED` →（流式）`STREAM_TOKEN_RECEIVED_FULLY` / `STREAM_TOKEN_RECEIVED_INCREMENTALLY` → `GENERATION_ENDED`。

### 注入与宏
- `injectPrompts(prompts, { once? })`：`InjectionPrompt = { id, position: 'in_chat' | 'none', depth, role, content, filter?, should_scan? }`，返回 `{ uninject }`；`uninjectPrompts(ids)`。
- `registerMacroLike(regex, replace)` / `unregisterMacroLike(regex)`：注册自定义宏（替换回调收到 `context` 与匹配片段）。
- `substitudeMacros(text)`（见上）。

### 酒馆正则（`tavern_regex`）
- `formatAsTavernRegexedString(text, source, destination, { depth?, character_name? })`：`source: 'user_input' | 'ai_output' | 'slash_command' | 'world_info' | 'reasoning'`，`destination: 'display' | 'prompt'`。
- `isCharacterTavernRegexesEnabled()`、`getTavernRegexes(option)`、`replaceTavernRegexes(regexes, option)`、`updateTavernRegexesWith(updater, option)`。

### 显示消息（`displayed_message`）
- `retrieveDisplayedMessage(message_id)`、`formatAsDisplayedMessage(text, { message_id? })`、`refreshOneMessage(message_id, $mes?)`。

### 其他
- **音频（`audio`）**：`playAudio(type, audio)`、`pauseAudio(type)`、`getAudioList(type)`、`replaceAudioList`、`appendAudioList`、`getAudioSettings`、`setAudioSettings`、`getCurrentAudio`（`type: 'bgm' | 'ambient'`）。
- **扩展（`extension`）**：`isAdmin()`、`getTavernHelperExtensionId()`、`getExtensionType(id)`、`getExtensionInstallationInfo(id)`、`isInstalledExtension(id)`、`installExtension(url, type)`、`uninstallExtension`、`reinstallExtension`、`updateExtension`。
- **文件（`file`）**：`getTavernFile(filename)`、`uploadTavernFile(filename, base64)`、`deleteTavernFile(filename)`。
- **导入（`import_raw`）**：`importRawCharacter`、`importRawChat`、`importRawPreset`、`importRawWorldbook`、`importRawTavernRegex`。
- **Slash（`slash`）**：`triggerSlash(command): Promise<string>`。
- **版本**：`getTavernHelperVersion()`、`getTavernVersion()`。
- **`builtin`**：`addOneMessage`、`copyText`、`duringGenerating`、`getImageTokenCost`、`getVideoTokenCost`、`parseRegexFromString`、`promptManager` 等酒馆内部工具。

---

## 4. 与 ST-Agentic 的协作

- **事件钩子**：在脚本中用 `eventOn(Agentic.events.AGENTIC_PROMPT_TRANSFORM, ...)` 等参与提示词变换与输出校验（详见 `/docs/event-hooks.md`）。
- **SideGen**：脚本 iframe 内推荐 `triggerSlash('/sidegen-...')`，或同源访问 `window.parent.Agentic?.sideGen`（详见 `/docs/sidegen.md`）。
- **楼层渲染条件**：`JS-Slash-Runner` 只把满足「代码块内容包含 `html>` / `<head>` / `<body`」或「`div.TH-render`」的内容渲染为前端 iframe（详见 `/docs/status-ui.md`）。
