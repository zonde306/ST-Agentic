# 预设变量（Preset Variables）指南

> 预设变量是随**预设**声明的一组可配置变量（开关、单选、多选、数字、文本），在预设导出时随 `extensions.presetVariables` 分发，在运行时作为普通 ST 变量参与提示词/EJS/STscript，但**对智能体工具隐藏**，避免模型误改。

---

## 1. 声明结构（`PresetVariableDeclaration`）

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `name` | `string` | 变量名（任意非空字符串；ST `{{if .name}}` 简写需要标识符风格，否则用 `{{getvar::name}}`） |
| `label` | `string` | 面板显示名称 |
| `type` | `'boolean' \| 'select' \| 'multiselect' \| 'number' \| 'text' \| 'textarea'` | 变量类型 |
| `default` | 布尔 / 字符串 / 数字 / 字符串数组 | 默认值（`multiselect` 为字符串数组） |
| `group?` | `string` | 面板分组 |
| `description?` | `string` | 说明文字 |
| `options?` | `{ value, label }[]` | `select` / `multiselect` 选项 |
| `allowCustom?` | `boolean` | `select` 是否允许选项之外的自定义值 |
| `min?` / `max?` / `step?` | `number` | `number` 约束 |
| `unit?` | `string` | 显示单位（如 `字`、`楼`） |
| `maxLength?` / `pattern?` | `number` / `string` | `text` / `textarea` 长度与正则校验（`pattern` 为 JS RegExp 源串） |

声明保存在预设对象 `preset.presetVariables` 中，随 `exportPreset()` 导出；导入 ST 原生预设时也会读取 `extensions.presetVariables`。

---

## 2. 本地取值与覆盖

- 当前取值只保存在本机 `settings.presetVariableValues[presetId]`，**不随预设导出**；导出片段时可选择只导声明或同时导出当前值。
- 仅当用户覆盖值与声明默认值不同时才保存该键（`normalizePresetVariableOverrides`）。
- 有效取值 = 合法覆盖值优先，否则用声明默认值（`resolvePresetVariableValues`）。
- `multiselect` 数组按无序比较默认值差异。

---

## 3. 运行时注入

预设变量会以两种方式生效：

1. **ST-Agentic 管线内**（主流程/触发器/助手/SideGen）：
   - 有效取值并入本轮 `vars`（可用 `{{var:key}}`、`vars.key`、EJS `<%- vars.xxx %>` 读取）。
   - 同时临时覆盖为 ST 本地变量（`chat_metadata.variables`），使 `{{getvar::name}}`、`ST-Prompt-Template` 的 `getvar` 等也能读到；回合结束后恢复，不持久化。
2. **ST 原生生成链路**（`runMode: 'off'`、静默/原生 `generate()` 调用等）：
   - 在 `GENERATION_AFTER_COMMANDS` 与 `GENERATE_AFTER_DATA` 前临时写入 ST 本地变量，在 `CHAT_COMPLETION_SETTINGS_READY` 与 `GENERATE_AFTER_DATA` 末尾恢复（含 120 秒安全超时兜底）。
   - 因此原生提示词里的 `{{getvar::name}}`、`ST-Prompt-Template` EJS 也能读取预设变量，且 `chat_metadata` 不会被真正持久化修改。
   - 干跑（`dryRun`）不会开启注入窗口。

### 对智能体工具的隐藏
- `read_variables`、`read_file` 读取变量 JSON（`/state/variables.json` 等）时会过滤掉当前预设声明的预设变量名，避免模型把它们当普通状态读写。
- `patch_variables` 不能修改这些键：直接设置会报错 `Variable "<name>" is managed by preset variables and cannot be modified by tools.`；`json_merge` / `json_patch` 会保留其原值不被覆盖。
- 注意：`write_file` / `edit_file` 直接改写变量 JSON 文件不经过上述隐藏保护，可能覆盖预设变量键；请优先用 `patch_variables` 或预设变量面板。

---

## 4. 面板操作（`预设与系统 → 预设与提示词 → 预设变量`）

- 新建 / 编辑 / 删除变量声明，调整分组与默认值。
- 设置当前取值（仅本机）。
- **导入声明**：支持 `{ extensions: { presetVariables: [...], presetVariableValues? } }`、`{ presetVariables: [...] }` 或直接数组。
- **导出**：可导出 ST 原生预设变量声明片段（`extensions.presetVariables`，不含当前值）、Agentic 预设包、或仅当前值。
- 目前 `agentic_settings_patch` / `agentic_preset_component_*` 不管理 `presetVariables`；需要通过面板或预设导入/导出编辑。

---

## 5. 与三层变量的关系

- 预设变量不是第四层变量：它们最终写入 ST 本地变量（`chat_metadata.variables`）与运行时 `vars`，属于当前聊天的临时覆盖层。
- 优先级：在 ST-Agentic 管线内，预设变量会覆盖同名 `vars` 键；在原生链路中临时覆盖同名本地变量，结束后恢复原值。
