# 触发器（Triggers）与世界书 `@@` 装饰器指南

ST-Agentic 的自动化逻辑可以放在**预设触发器规则（`TriggerRule`）**或**世界书条目（`@@` 装饰器）**中，由四阶段管线（`PipelineOrchestrator`）按阶段、顺序和屏障策略统一调度。

---

## 1. 四阶段管线（`phase`）与屏障（`barrier`）

| `phase` | 别名（`@@` 参数） | 执行时机 | 默认 `barrier` | 典型用途 |
| :--- | :--- | :--- | :--- | :--- |
| `before_turn` | `before` | 主生成发送请求前 | `turn` | 前置状态推演、条件注入、变量初始化、输出前准备 |
| `main_turn` | `main` | 主叙事生成通道 | `turn` | 主回复流式生成（通常由 `Main Narrative` 执行） |
| `after_turn` | `after` | 主生成完成后 | `self` | 变量提取更新、剧情摘要、世界书日志追加、媒体/线索生成 |
| `maintenance` | `maintenance` | 水位线维护阶段 | `self` | 高低水位线分块压缩与冷存档维护 |

### `barrier` 并发与阻塞语义
- `turn`：**回合屏障**——必须等待该单元彻底执行完毕并提交结果后，下一回合（或 `before_turn` 后的主回复）才继续（如默认 `before_turn` 规则与旧版 `@@variables*`）。若下一次主生成开始时仍有上轮 `barrier=turn` 任务尚未完成，底部状态条会提示当前等待的任务名称并提供单次「立即开始」跳过按钮（跳过等待不会取消后台任务）。
- `self`：**自屏障（不阻塞主生成）**——同一规则/分支串行排队，但**绝不**阻塞主聊天回复或下一次主生成（适合 `after_turn` 后台更新、不需等待前置结果的 `before_turn` 任务，以及标记了 `@@nowait` 的旧版 `@@variables*`）。
- `none`：**完全无阻塞**——后台完全异步并发执行，不串行排队也不阻塞主流程。

### 非阻塞开关与 `@@nowait` 装饰器
- **独立装饰器**：在任意触发器条目（含旧版 `@@variables_json` / `@@variables_yaml` / `@@variables_jsonpatch` / `@@replace*` / `@@*_output*` / `@@*_ejs*` 与新版 `@@trigger` / `@@script`）开头加入 `@@nowait`（别名 `@@noblock`、`@@non_blocking`）即可将其改为不阻塞主生成（默认降级为 `barrier=self`；也可写 `@@nowait none` 指定 `barrier=none`）。
- **行内参数**：支持在任意触发器装饰器行内直接写 `nowait`、`nowait=true`、`nowait=none` 或 `barrier=self|none|turn`（例如 `@@variables_json nowait`、`@@variables_yaml barrier=self`、`@@replace_before nowait`）。未显式指定时保持原有默认屏障以兼容旧世界书。
- **UI 按任务覆写开关**：在控制台「管线（Pipeline）」视图中可为任意预设触发器或扫描到的世界书触发器直接切换阻塞/不阻塞模式（保存到预设 `triggerBarrierOverrides[ruleId]`，无需修改或克隆原始世界书正文，优先级高于装饰器默认值）。

### `order` 与 `groupName`（合并与隔离）
- 同一 `phase` 内按 `order` 升序执行（由 `@@trigger order=10` 或 `@@batch_order 10` 指定；均未指定时默认 `1`，不随世界书条目的插入顺序 `entry.order` 打散）。每个执行单元拥有独立的任务 ID 与中止信号，在日志中停止单个任务不会连带中止同批次或后续批次的其他任务。
- **默认隔离（`1 Trigger = 1 Run`）**：`@@trigger`、`@@replace*`、`@@append_output*`、`@@replace_output*` 默认各自独立运行。
- **旧版变量触发器默认自动合并**：同一 `phase`、同 `@@batch_order` 且同 `<tag>` 的旧版 `@@variables*`（如 `@@variables_json` / `yaml` / `jsonpatch` 及其 `*_before`）条目默认自动合组为同一次 Agent 调用（合并各自规则与 `@@zod_schema` / `@@json_schema`）；如需强制单独执行，可显式写 `@@group none` 或 `@@group isolate`（或设置不同的 `<tag>` / `@@batch_order`）。
- **显式同组打包与阻塞/非阻塞分桶**：当 `kind === 'agent'`、显式设置了相同的 `groupName`（或 `@@group <name>`），且 `phase`、`order`、`agentProfileId` 一致时，多条触发器会合并为同一次 LLM 调用；但**阻塞规则（`barrier === 'turn'`）与非阻塞规则（`barrier !== 'turn'`）会自动分桶隔离**，确保单条阻塞规则不会把标记了 `@@nowait` 或 UI 关闭阻塞的任务强行拖入阻塞主生成。`@@script` 与 `@@*_ejs*` 始终独立执行，不参与合并。

---

## 2. 触发条件（`condition`）

| `condition.type` | 对应 `@@trigger` / `@@script` 参数 | 说明 |
| :--- | :--- | :--- |
| `always` | 默认（无条件参数且条目常驻/无关键词） | 每轮均触发 |
| `interval` | `interval=3` | 每 N 轮触发一次（`interval >= 1`） |
| `regex` | `regex="pattern"` | 最近用户/模型文本匹配正则时触发 |
| `keyword` | `keys="词1,词2"` 或世界书条目自身 `keys` | 命中关键词时触发（非 `constant` 条目自动继承其 `keys`） |
| `js_predicate` | 仅预设 `TriggerRule`：`predicateCode` | 在沙箱中执行 JS 表达式（禁网），返回真值时触发 |

---

## 3. 世界书 `@@` 装饰器语法规则

1. **位置要求**：必须写在世界书条目**开头连续行**，每行一个 `@@...`，遇到非 `@@` 行即结束装饰器区。
2. **转义**：行首写 `@@@` 表示字面量 `@@`，不作为装饰器解析（如 `@@@replace`）。
3. **参数格式**：`@@name arg0 arg1 key1=val1 key2="带空格的值"`，支持单/双引号与反斜杠转义；`@@json_schema` 与 `@@zod_schema` 会保留原样载荷不剥引号。
4. **注意**：带 `@@trigger` / `@@script` / `@@tool` / `@@agent` / `@@skill` / `@@replace*` / `@@variables*` / `@@*_output*` / `@@*_ejs*` 的控制类条目会被路由为扩展动作，**不会**作为普通设定文本放进 `/lorebooks/*`。

---

## 4. ST-Agentic 全部 `@@` 装饰器速查

### 核心结构化装饰器（`AGENTIC_DECORATORS`）

| 装饰器 | 常用参数 | 说明 |
| :--- | :--- | :--- |
| `@@trigger` | `[tag] phase=before\|after\|main\|maintenance on=<event[,event2]> order=1 barrier=turn\|self\|none profile=<agentId> group=<name> target=/state/variables.json\|/output.md tools="a,b" interval=3 regex="..." keys="a,b"` | 声明式触发器；支持传统管线阶段或通过 `on=<event>` 订阅事件；可配合 `@@zod_schema` / `@@json_schema` 约束变量写回；`profile` 可绑定已有智能体，省略则自动生成最小权限专用智能体；`tools` 可显式追加跨世界书 `@@tool` 或预设自定义工具（同世界书内启用的 `@@tool` 会自动继承） |
| `@@script` | `phase=... on=<event[,event2]> order=... barrier=... group=... target=... interval=... regex="..." keys="..."` | 零 Token 确定性 JS 脚本（正文写 JS，支持 ```` ```js ```` 代码块）；支持 `on=<event>` 响应错误恢复/生命周期/宿主事件并可调用 `ctx.agent.run(...)` 启动 Agent；可与 `@@trigger` 同用 |
| `@@tool` | `<toolName> allowNetwork=true\|false` | 把世界书条目编译为自定义 JS 工具（正文使用 `export default defineTool(...)`） |
| `@@group` | `<groupName>` | 指定同 `phase`/`order`/`profile` 的 Agent 触发器合并分组名 |
| `@@nowait` | `[self\|none\|turn]`（别名 `@@noblock`、`@@non_blocking`） | 声明触发器不阻塞主生成（默认 `barrier=self`；支持配合所有新旧触发器装饰器使用，也可在行内写 `nowait` / `nowait=true` / `barrier=self\|none`） |
| `@@system` | — | 将该世界书条目标记为系统规则层（`system_rule`） |
| `@@file` | `<path>` 或 `path=<path>`，`perm\|mode=r\|rw\|w`（默认 `r`），`write\|persist=overlay\|permanent`（默认 `overlay`） | 将该世界书条目挂载到自定义 VFS 路径（自动规范化前导 `/` 并拒绝 `..` 与系统保留路径）；非编辑视图下从 `/lorebooks/*` 隐藏并在 `<core-manifest>` / `<lore-hint>` / `{{file::/path}}` 中解析为自定义路径；`overlay` 写入分支隔离的 `worldinfo` 覆写层，`permanent` 经 `HostBridge.author` 永久写回原生条目（自动保留行首 `@@` 装饰器头并禁止 VFS 删除） |

### 原生与兼容装饰器（`ST_NATIVE_DECORATORS` & `LEGACY_DECORATORS`）

| 装饰器 | 归类 | 说明 |
| :--- | :--- | :--- |
| `@@activate` | 原生 | 强制激活该世界书条目 |
| `@@dont_activate` | 原生 | 禁止激活该世界书条目 |
| `@@replace` / `@@replace_before` | 兼容 | 触发专用 Agent 对当前条目对应的 `/lorebooks/...` 执行覆写（`_before` 在 `before_turn`，否则 `after_turn`） |
| `@@replace_diff` / `@@replace_diff_before` | 兼容 | 同上（语义标记 diff 局部编辑） |
| `@@replace_search` / `@@replace_search_before` | 兼容 | 同上（语义标记检索后编辑） |
| `@@variables_json` / `@@variables_json_before` | 兼容 | 触发变量维护 Agent 更新 `/state/variables.json`（默认 `barrier=turn`） |
| `@@variables_yaml` / `@@variables_yaml_before` | 兼容 | 同上（兼容历史 YAML 提示词风格） |
| `@@variables_jsonpatch` / `@@variables_jsonpatch_before` | 兼容 | 同上（强调 `patch_variables` 增量补丁） |
| `@@append_output` / `@@append_output_before` | 兼容 | 触发专用 Agent 向 `/output.md` 追加内容 |
| `@@replace_output` / `@@replace_output_before` | 兼容 | 触发专用 Agent 编辑替换 `/output.md` |
| `@@evaluate_ejs` / `@@evaluate_ejs_before` | 兼容 | 零 Token EJS 执行器：运行 `<% ... %>` 副作用，不输出文本 |
| `@@replace_ejs` / `@@replace_ejs_before` | 兼容 | 运行 EJS 后将结果写回该条目对应的 `/lorebooks/...` 覆写 |
| `@@append_output_ejs` / `@@append_output_ejs_before` | 兼容 | 运行 EJS 后追加到 `/output.md` |
| `@@replace_output_ejs` / `@@replace_output_ejs_before` | 兼容 | 运行 EJS 后替换 `/output.md` |
| `@@batch_order` | 兼容 | `<order>` 指定同批执行顺序 |
| `@@preset` | 兼容 | 标记预设参考条目 |
| `@@json_schema` | 兼容 | 内联 JSON Schema（写在参数行或紧随首个代码块）校验变量 |
| `@@zod_schema` | 兼容 | 内联 Zod Schema（如 `z.object({ hp: z.number() })`）校验变量 |
| `@@agent` | 兼容 | 将条目声明为可被主智能体委派的子智能体定义 |
| `@@skill` | 兼容 | 将条目挂载为只读 `/skills/<name>.md` 技能文件 |

---

## 5. 事件驱动触发器（`on=<event>` 与 `TriggerRule.events`）

除按四阶段管线（`phase`）自动执行外，`@@script`、`@@trigger` 及预设 `TriggerRule` 均支持订阅具体运行时事件与宿主聊天事件：
- **世界书语法**：`@@script on=<event>` 或 `@@trigger on=<event>`，多个事件用逗号分隔（例如 `@@script on=generation_error,turn_interrupted` 或 `@@trigger on="message_edited,message_swiped"`）。
- **预设配置**：在 `TriggerRule` 上设置 `events: TriggerEventType[]`（如 `events: ['generation_error']`）。配置了非空 `events` 的规则按事件派发触发，不再当作普通每轮 `phase` 管线任务重复运行。

### 支持的全部 14 种 `TriggerEventType`

| 事件名（`TriggerEventType`） | 归类 | 触发时机与典型用途 |
| :--- | :--- | :--- |
| **`generation_error`** | 错误与恢复 | 单轮 LLM 请求耗尽自动重试或遇到 4xx/内容过滤/工具异常即将失败前；脚本可通过 `ctx.messages` 临时回退/改写消息并调用 `ctx.control.retry()` / `ctx.control.abort()` |
| **`turn_interrupted`** | 回合生命周期 | 回合因 `user_stop`、`length`、`error` 或 `empty_output` 中断并保存断点时 |
| **`turn_aborted`** | 回合生命周期 | 回合被中止取消时（含 Swipe/重新生成/手动停止导致的中止） |
| **`turn_started`** | 回合生命周期 | 主回合或管线回合启动时 |
| **`turn_completed`** | 回合生命周期 | 回合成功完成并提交结果时 |
| **`output_updated`** | 输出变更 | `/output.md` 正文发生写入/编辑/刷新时 |
| **`prompt_preprocess`** | 发模预/后处理 | 每轮消息发送给 LLM 前（与预设 `preprocessScript` 共享临时 `ctx.messages` / `ctx.body` 流程，绝不修改聊天原文与冻结历史） |
| **`output_postprocess`** | 发模预/后处理 | 收到单轮 LLM 响应后（与预设 `postprocessScript` 共享 `ctx.output` / `ctx.control` 流程） |
| **`chat_changed`** | 宿主聊天事件 | SillyTavern 切换聊天记录时 |
| **`message_sent`** | 宿主聊天事件 | 用户发送新消息时 |
| **`message_received`** | 宿主聊天事件 | 收到角色新回复消息时 |
| **`message_edited`** | 宿主聊天事件 | 聊天楼层文本被编辑时 |
| **`message_deleted`** | 宿主聊天事件 | 聊天楼层被删除时 |
| **`message_swiped`** | 宿主聊天事件 | 用户切换回复 Swipe 分支时 |

> 脚本内完整 `ctx.event` / `ctx.messages` / `ctx.control` / `ctx.agent` 写法与绕错实战范例详见 `/docs/scripts.md`。

---

## 6. 可直接复制的实用模板

### 示例 A：后置自动更新分支变量（带 Zod Schema 校验）
```markdown
@@trigger phase=after order=1 barrier=turn target=/state/variables.json
@@zod_schema z.object({ hp: z.number().min(0).max(100), location: z.string() })
根据本轮最新剧情，调用 read_variables 读取当前状态，再用 patch_variables 更新 hp 与 location。
```

### 示例 B：前置推演或条件检查（`before_turn`）
```markdown
@@trigger phase=before order=5 barrier=turn keys="战斗,袭击"
检查角色当前装备与伤势变量，将本场战斗的关键限制写入 /workspace/shared/combat-brief.md。
```

### 示例 C：每 5 轮触发一次总结
```markdown
@@trigger phase=after order=20 barrier=self interval=5
阅读最近 5 轮对话并更新 /memory/arc-summary.md。
```

### 示例 D：事件触发脚本（`@@script on=generation_error` 临时回退重试）
```markdown
@@script on=generation_error order=1
```js
if (ctx.event?.statusCode === 400 && ctx.messages) {
  ctx.messages.rollbackToolRounds(1);
  ctx.messages.appendHint('上一次工具调用导致上游 400 拒绝，请改用更稳妥的步骤继续。', 'user');
  ctx.control?.retry('rolled back failing tool round');
}
```
```

### 示例 E：事件触发 Agent（`@@trigger on=message_swiped`）
```markdown
@@trigger on=message_swiped order=1 barrier=self profile=main
检测当前分支最新回复与 /state/variables.json 是否存在明显不一致，如有偏差则记录到 /workspace/shared/swipe-check.md。
```

### 预设 `TriggerRule` 数据结构（用于 `agentic_preset_component_upsert`）
```json
{
  "id": "after_vars_update",
  "label": "后置状态结算",
  "source": "preset",
  "phase": "after_turn",
  "order": 1,
  "barrier": "turn",
  "agentProfileId": "main",
  "kind": "agent",
  "events": ["turn_completed"],
  "condition": { "type": "always" },
  "instructionTemplate": "检查最新剧情并更新 /state/variables.json。",
  "targetPath": "/state/variables.json",
  "enabled": true
}
```
