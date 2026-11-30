import type { LocaleDictionary } from './types';

export const HOST_LOCALE_DICT: LocaleDictionary = {
    'zh-TW': {
        // HostEntryWidgets (#extensions_settings & #extensionsMenu)
        '已关闭': '已關閉',
        '关闭': '關閉',
        '扩展完全休眠：走酒馆原生生成，不拦截也不触发后台 Agent。':
            '擴展完全休眠：走酒館原生生成，不攔截也不觸發後台 Agent。',
        '伴生模式': '伴生模式',
        '伴生': '伴生',
        '主回复走 ST 原生管线；保留后台触发、世界书覆写与状态胶囊。':
            '主回覆走 ST 原生管線；保留後台觸發、世界書覆寫與狀態膠囊。',
        '完全接管': '完全接管',
        '接管': '接管',
        'ST-Agentic 全链路接管单聊：三层 KV Cache、VFS 工具与 0ms 流式上屏。':
            'ST-Agentic 全鏈路接管單聊：三層 KV Cache、VFS 工具與 0ms 串流上屏。',
        '运行模式': '執行模式',
        'ST-Agentic 运行模式': 'ST-Agentic 執行模式',
        '当前预设': '目前預設',
        '打开控制台': '開啟控制台',
        '打开 Agentic 助手': '開啟 Agentic 助手',
        '打开 ST-Agentic 独立助手工作台（4 档权限模式 · 0 占用主线上下文）':
            '開啟 ST-Agentic 獨立助手工作台（4 檔權限模式 · 0 佔用主線上下文）',
        '重新运行后置触发': '重新執行後置觸發',
        '对当前楼层重新运行 after_turn 后台触发器':
            '對目前樓層重新執行 after_turn 後台觸發器',
        '重新运行后置触发失败：{error}': '重新執行後置觸發失敗：{error}',

        // AgenticCapsuleElement
        '1 步': '1 步',
        '{count} 步': '{count} 步',
        '缓存 {rate}': '快取 {rate}',
        '正在检索 {step}': '正在檢索 {step}',
        '正在检索资料': '正在檢索資料',
        '第 {step} 步': '第 {step} 步',
        '正在生成正文': '正在生成正文',
        '自动重试 {attempt}/{max}': '自動重試 {attempt}/{max}',
        '自动重试 {attempt}': '自動重試 {attempt}',
        '网络/模型异常': '網路/模型異常',
        '后台任务运行中': '後台任務執行中',
        '输出被截断': '輸出被截斷',
        '可续写': '可續寫',
        '未写入 /output.md': '未寫入 /output.md',
        '可重试': '可重試',
        '连接中断': '連線中斷',
        '可恢复': '可恢復',
        '已暂停': '已暫停',
        '运行出错': '執行出錯',
        '生成或后台任务发生错误': '生成或後台任務發生錯誤',
        '已完成': '已完成',
        '点击查看日志': '點擊檢視日誌',
        'ST-Agentic 就绪': 'ST-Agentic 就緒',
        '后台任务': '後台任務',
        '打开 ST-Agentic 控制台查看生成日志': '開啟 ST-Agentic 控制台檢視生成日誌',
        '恢复生成 /output.md': '恢復生成 /output.md',
        '从中断点继续生成 /output.md': '從中斷點繼續生成 /output.md',
        '↻ 恢复': '↻ 恢復',
        '后台任务列表': '後台任務列表',
        '楼层状态胶囊快捷菜单': '樓層狀態膠囊快捷選單',
        '停止当前生成': '停止目前生成',
        '已发送停止信号': '已發送停止訊號',
        '当前任务已结束或无法停止': '目前任務已結束或無法停止',
        '取消后台任务：{label}': '取消後台任務：{label}',
        '取消全部后台任务 ({count})': '取消全部後台任務 ({count})',
        '从断点继续': '從斷點繼續',
        '回退并重试': '回退並重試',
        '从头重试': '從頭重試',
        '重新运行本楼层后置触发': '重新執行本樓層後置觸發',
        '查看本楼层运行日志': '檢視本樓層執行日誌',
        '查看本楼层文件与变量': '檢視本樓層檔案與變數',
        '查看正文改动对比 (/output.md)': '檢視正文改動對比 (/output.md)',
        '打开助手工作台': '開啟助手工作台',
        '#{messageId}#{swipeId} · 楼层快捷操作': '#{messageId}#{swipeId} · 樓層快捷操作',
        '恢复生成失败：{error}': '恢復生成失敗：{error}',
        '排队': '排隊',
        '取消后台任务 {label}': '取消後台任務 {label}',
        '仅中止该后台任务': '僅中止該後台任務',
        '{count} 个后台任务运行中，收起列表': '{count} 個後台任務執行中，收合列表',
        '{count} 个后台任务运行中，展开列表': '{count} 個後台任務執行中，展開列表',
        '{count} 个后台任务': '{count} 個後台任務',

        // src/host/embed-card.ts
        '关联预设到角色卡': '關聯預設到角色卡',
        '导入角色卡预设': '匯入角色卡預設',
        '关联文件到角色卡': '關聯檔案到角色卡',
        '导入角色卡文件': '匯入角色卡檔案',
        '未选择角色': '未選擇角色',
        '当前未选择角色卡，无法写入嵌入预设。': '目前未選擇角色卡，無法寫入嵌入預設。',
        '未找到预设「{presetId}」。': '找不到預設「{presetId}」。',
        '请至少选择一个预设进行嵌入。': '請至少選擇一個預設進行嵌入。',
        '已将预设「{names}」写入角色卡三处镜像 ({key})':
            '已將預設「{names}」寫入角色卡三處鏡像 ({key})',
        '当前未选择角色卡，无法写入嵌入文件。': '目前未選擇角色卡，無法寫入嵌入檔案。',
        '已将 {count} 个文件写入角色卡三处镜像 ({key})':
            '已將 {count} 個檔案寫入角色卡三處鏡像 ({key})',
        '当前未选择角色卡，无法导入嵌入数据。': '目前未選擇角色卡，無法匯入嵌入資料。',
        '当前角色卡未包含可导入的嵌入预设或文件。': '目前角色卡未包含可匯入的嵌入預設或檔案。',
        '已从角色卡「{charName}」导入 {presets} 套预设与 {files} 个工作区文件（已自动迁移旧版 cg_embed_*）':
            '已從角色卡「{charName}」匯入 {presets} 套預設與 {files} 個工作區檔案（已自動遷移舊版 cg_embed_*）',
        '已从角色卡「{charName}」导入 {presets} 套预设与 {files} 个工作区文件':
            '已從角色卡「{charName}」匯入 {presets} 套預設與 {files} 個工作區檔案',
        '请先打开一张角色卡。': '請先開啟一張角色卡。',
        '当前角色卡已包含 {count} 套内嵌预设（来自旧版 cg_embed_presets，写入后将升级为 agentic_embed_presets），确认后将更新为当前预设。':
            '目前角色卡已包含 {count} 套內嵌預設（來自舊版 cg_embed_presets，寫入後將升級為 agentic_embed_presets），確認後將更新為目前預設。',
        '当前角色卡已包含 {count} 套内嵌预设，确认后将更新为当前预设。':
            '目前角色卡已包含 {count} 套內嵌預設，確認後將更新為目前預設。',
        '将当前预设「{presetName}」嵌入角色卡「{charName}」？\n写入时将自动通过 exportPreset/normalizePreset 剥离 API Key，并同步更新角色卡三处数据镜像。':
            '將目前預設「{presetName}」嵌入角色卡「{charName}」？\n寫入時將自動透過 exportPreset/normalizePreset 剝離 API Key，並同步更新角色卡三處資料鏡像。',
        '确认嵌入': '確認嵌入',
        '取消': '取消',
        '该角色卡尚未嵌入任何预设。': '該角色卡尚未嵌入任何預設。',
        '检测到旧版 cg_embed_presets 数据，导入时将自动无损迁移至 ST-Agentic 格式并生成迁移报告。':
            '偵測到舊版 cg_embed_presets 資料，匯入時將自動無損遷移至 ST-Agentic 格式並產生遷移報告。',
        '角色卡「{charName}」内嵌了 {count} 套预设。是否立即导入并设为当前预设？':
            '角色卡「{charName}」內嵌了 {count} 套預設。是否立即匯入並設為目前預設？',
        '立即导入': '立即匯入',
        '角色卡预设迁移报告': '角色卡預設遷移報告',
        '当前对话工作区、当前预设及角色卡中均没有可嵌入的文件。':
            '目前對話工作區、目前預設及角色卡中均沒有可嵌入的檔案。',
        '待嵌入文件总体积 {totalSize} 超出角色卡 PNG 安全上限 ({limitKb} KB)。最大文件：{largest}。':
            '待嵌入檔案總體積 {totalSize} 超出角色卡 PNG 安全上限 ({limitKb} KB)。最大檔案：{largest}。',
        '文件体积超限': '檔案體積超限',
        '… 共 {count} 个文件': '… 共 {count} 個檔案',
        '将以下 {count} 个文件（总计 {totalSize}）写入角色卡「{charName}」？':
            '將以下 {count} 個檔案（總計 {totalSize}）寫入角色卡「{charName}」？',
        '确认写入': '確認寫入',
        '该角色卡尚未嵌入任何工作区文件。': '該角色卡尚未嵌入任何工作區檔案。',
        '注意：以下 {count} 个同名文件已存在于当前对话工作区，确认导入将覆盖它们：':
            '注意：以下 {count} 個同名檔案已存在於目前對話工作區，確認匯入將覆蓋它們：',
        '… 等共 {count} 个文件': '… 等共 {count} 個檔案',
        '角色卡「{charName}」携带 {count} 个工作区初始文件：':
            '角色卡「{charName}」攜帶 {count} 個工作區初始檔案：',
        '导入到工作区': '匯入到工作區',
        '角色卡「{charName}」携带了 {presets} 套预设与 {files} 个工作区初始文件。是否立即导入？':
            '角色卡「{charName}」攜帶了 {presets} 套預設與 {files} 個工作區初始檔案。是否立即匯入？',
        '角色卡「{charName}」携带了 {presets} 套预设。是否立即导入？':
            '角色卡「{charName}」攜帶了 {presets} 套預設。是否立即匯入？',
        '角色卡「{charName}」携带了 {files} 个工作区初始文件。是否立即导入？':
            '角色卡「{charName}」攜帶了 {files} 個工作區初始檔案。是否立即匯入？',
        '检测到旧版 ST-CustomGeneration (cg_embed_*) 数据，将自动无损迁移至 ST-Agentic。':
            '偵測到舊版 ST-CustomGeneration (cg_embed_*) 資料，將自動無損遷移至 ST-Agentic。',
        '如需稍后导入，可在角色面板「更多...」下拉菜单中选择「导入角色卡预设 / 导入角色卡文件」。':
            '如需稍後匯入，可在角色面板「更多...」下拉選單中選擇「匯入角色卡預設 / 匯入角色卡檔案」。',
        '发现角色卡嵌入数据': '發現角色卡嵌入資料',
        '导入并迁移': '匯入並遷移',
        '稍后再说': '稍後再說',
        '角色卡嵌入迁移报告': '角色卡嵌入遷移報告',

        // src/index.ts
        'Base 层 (全局默认)': 'Base 層 (全域預設)',
        '初始变量 ([InitVar] / chat)': '初始變數 ([InitVar] / chat)',
        '聊天变量 (ST chat_metadata.variables)': '聊天變數 (ST chat_metadata.variables)',
        '全局变量 (ST extension_settings.variables.global)':
            '全域變數 (ST extension_settings.variables.global)',
        '聊天规范层 (全分支)': '聊天規範層 (全分支)',
        '聊天基底层 (全分支)': '聊天基底層 (全分支)',
        '预设参考 (/preset/*)': '預設參考 (/preset/*)',
        '全局规范 (/global/*)': '全域規範 (/global/*)',
        '未找到可运行的后置触发器规则（请确认规则处于 after_turn 阶段且所在世界书已激活）':
            '找不到可執行的後置觸發器規則（請確認規則處於 after_turn 階段且所在世界書已啟用）',
        '当前聊天设置 (/chat/*)': '目前聊天設定 (/chat/*)',
        '预设文件总大小超出 {limitKb} KB 上限': '預設檔案總大小超出 {limitKb} KB 上限',
        '全局文件路径不能为空': '全域檔案路徑不能為空',
        '写入内容仅与原书宏/EJS求值结果一致，未包含实际修改；若需恢复原书请点击“恢复原书”。':
            '寫入內容僅與原書巨集/EJS求值結果一致，未包含實際修改；若需恢復原書請點擊「恢復原書」。',
        '助手 · {title}': '助手 · {title}',
        '已迁移导入 CustomGeneration 配置（预设 {count} 个）':
            '已遷移匯入 CustomGeneration 設定（預設 {count} 個）',
        '已导入预设：{name}': '已匯入預設：{name}',
        '已导入完整 Agentic 配置。': '已匯入完整 Agentic 設定。',
        '已导入 {count} 条 API 连接配置。': '已匯入 {count} 條 API 連線設定。',
        '已导入 ST-Agentic 提示词预设：{name}': '已匯入 ST-Agentic 提示詞預設：{name}',
        '已导入 SillyTavern OpenAI 预设：{name}': '已匯入 SillyTavern OpenAI 預設：{name}',
        '无法识别的 JSON 格式：请提供 Agentic 预设/设置、Connections 或 SillyTavern OpenAI 预设。':
            '無法辨識的 JSON 格式：請提供 Agentic 預設/設定、Connections 或 SillyTavern OpenAI 預設。',
        '连接成功 ({latencyMs}ms · {model})': '連線成功 ({latencyMs}ms · {model})',
        '连接失败 ({latencyMs}ms)：{error}': '連線失敗 ({latencyMs}ms)：{error}',
        '已获取 {count} 个可用模型 ({latencyMs}ms)': '已取得 {count} 個可用模型 ({latencyMs}ms)',
        '接口连接正常，但返回了 0 个模型 ({latencyMs}ms)':
            '介面連線正常，但回傳了 0 個模型 ({latencyMs}ms)',
        '获取模型列表失败 ({latencyMs}ms)：{error}': '取得模型列表失敗 ({latencyMs}ms)：{error}',
        '已自动从 CustomGeneration 迁移配置（预设 {count} 个）。':
            '已自動從 CustomGeneration 遷移設定（預設 {count} 個）。',
    },
    en: {
        // HostEntryWidgets (#extensions_settings & #extensionsMenu)
        '已关闭': 'Off',
        '关闭': 'Off',
        '扩展完全休眠：走酒馆原生生成，不拦截也不触发后台 Agent。':
            'Extension dormant: uses SillyTavern native generation with no interception or background agents.',
        '伴生模式': 'Companion',
        '伴生': 'Companion',
        '主回复走 ST 原生管线；保留后台触发、世界书覆写与状态胶囊。':
            'Main replies use native ST pipeline; keeps background triggers, World Info overrides, and status capsules.',
        '完全接管': 'Takeover',
        '接管': 'Takeover',
        'ST-Agentic 全链路接管单聊：三层 KV Cache、VFS 工具与 0ms 流式上屏。':
            'Full single-chat takeover: 3-layer KV cache, VFS tools, and zero-latency streaming.',
        '运行模式': 'Run Mode',
        'ST-Agentic 运行模式': 'ST-Agentic Run Mode',
        '当前预设': 'Current Preset',
        '打开控制台': 'Open Console',
        '打开 Agentic 助手': 'Open Agentic Assistant',
        '打开 ST-Agentic 独立助手工作台（4 档权限模式 · 0 占用主线上下文）':
            'Open the ST-Agentic Assistant Workbench (4 permission levels · zero mainline context usage)',
        '重新运行后置触发': 'Rerun After-Turn Triggers',
        '对当前楼层重新运行 after_turn 后台触发器':
            'Rerun after_turn background triggers for the current message',
        '重新运行后置触发失败：{error}': 'Failed to rerun after-turn triggers: {error}',

        // AgenticCapsuleElement
        '1 步': '1 step',
        '{count} 步': '{count} steps',
        '缓存 {rate}': 'Cache {rate}',
        '正在检索 {step}': 'Retrieving {step}',
        '正在检索资料': 'Retrieving context',
        '第 {step} 步': 'Step {step}',
        '正在生成正文': 'Generating response',
        '自动重试 {attempt}/{max}': 'Retrying {attempt}/{max}',
        '自动重试 {attempt}': 'Retrying {attempt}',
        '网络/模型异常': 'Network or model error',
        '后台任务运行中': 'Background tasks running',
        '输出被截断': 'Output truncated',
        '可续写': 'Resumable',
        '未写入 /output.md': '/output.md not written',
        '可重试': 'Retryable',
        '连接中断': 'Connection interrupted',
        '可恢复': 'Recoverable',
        '已暂停': 'Paused',
        '运行出错': 'Run error',
        '生成或后台任务发生错误': 'Generation or background task failed',
        '已完成': 'Completed',
        '点击查看日志': 'Click to view logs',
        'ST-Agentic 就绪': 'ST-Agentic Ready',
        '后台任务': 'Background task',
        '打开 ST-Agentic 控制台查看生成日志': 'Open ST-Agentic Console to view generation logs',
        '恢复生成 /output.md': 'Resume generating /output.md',
        '从中断点继续生成 /output.md': 'Continue generating /output.md from the interruption point',
        '↻ 恢复': '↻ Resume',
        '后台任务列表': 'Background tasks list',
        '楼层状态胶囊快捷菜单': 'Message status capsule quick menu',
        '停止当前生成': 'Stop current generation',
        '已发送停止信号': 'Stop signal sent',
        '当前任务已结束或无法停止': 'Current task has already ended or cannot be stopped',
        '取消后台任务：{label}': 'Cancel background task: {label}',
        '取消全部后台任务 ({count})': 'Cancel all background tasks ({count})',
        '从断点继续': 'Continue from checkpoint',
        '回退并重试': 'Rollback & retry',
        '从头重试': 'Retry from start',
        '重新运行本楼层后置触发': 'Rerun after-turn triggers for this message',
        '查看本楼层运行日志': 'View logs for this message',
        '查看本楼层文件与变量': 'View files & variables for this message',
        '查看正文改动对比 (/output.md)': 'View output diff (/output.md)',
        '打开助手工作台': 'Open Assistant Workbench',
        '#{messageId}#{swipeId} · 楼层快捷操作': '#{messageId}#{swipeId} · Quick Actions',
        '恢复生成失败：{error}': 'Failed to resume generation: {error}',
        '排队': 'Queued',
        '取消后台任务 {label}': 'Cancel background task {label}',
        '仅中止该后台任务': 'Cancel only this background task',
        '{count} 个后台任务运行中，收起列表': '{count} background tasks running, collapse list',
        '{count} 个后台任务运行中，展开列表': '{count} background tasks running, expand list',
        '{count} 个后台任务': '{count} bg tasks',

        // src/host/embed-card.ts
        '关联预设到角色卡': 'Link Preset to Card',
        '导入角色卡预设': 'Import Card Preset',
        '关联文件到角色卡': 'Link Files to Card',
        '导入角色卡文件': 'Import Card Files',
        '未选择角色': 'No character selected',
        '当前未选择角色卡，无法写入嵌入预设。': 'No active character selected; unable to embed preset.',
        '未找到预设「{presetId}」。': 'Preset "{presetId}" not found.',
        '请至少选择一个预设进行嵌入。': 'Please select at least one preset to embed.',
        '已将预设「{names}」写入角色卡三处镜像 ({key})':
            'Embedded preset "{names}" into all 3 character card mirrors ({key})',
        '当前未选择角色卡，无法写入嵌入文件。': 'No active character selected; unable to embed files.',
        '已将 {count} 个文件写入角色卡三处镜像 ({key})':
            'Embedded {count} file(s) into all 3 character card mirrors ({key})',
        '当前未选择角色卡，无法导入嵌入数据。':
            'No active character selected; unable to import embedded data.',
        '当前角色卡未包含可导入的嵌入预设或文件。':
            'No embedded presets or files found on this character card.',
        '已从角色卡「{charName}」导入 {presets} 套预设与 {files} 个工作区文件（已自动迁移旧版 cg_embed_*）':
            'Imported {presets} preset(s) and {files} workspace file(s) from "{charName}" (auto-migrated from legacy cg_embed_*)',
        '已从角色卡「{charName}」导入 {presets} 套预设与 {files} 个工作区文件':
            'Imported {presets} preset(s) and {files} workspace file(s) from "{charName}"',
        '请先打开一张角色卡。': 'Please open a character card first.',
        '当前角色卡已包含 {count} 套内嵌预设（来自旧版 cg_embed_presets，写入后将升级为 agentic_embed_presets），确认后将更新为当前预设。':
            'This character card already contains {count} embedded preset(s) (legacy cg_embed_presets; saving will upgrade to agentic_embed_presets). Confirm to replace with the current preset.',
        '当前角色卡已包含 {count} 套内嵌预设，确认后将更新为当前预设。':
            'This character card already contains {count} embedded preset(s). Confirm to replace with the current preset.',
        '将当前预设「{presetName}」嵌入角色卡「{charName}」？\n写入时将自动通过 exportPreset/normalizePreset 剥离 API Key，并同步更新角色卡三处数据镜像。':
            'Embed current preset "{presetName}" into character card "{charName}"?\nAPI keys are automatically stripped via exportPreset/normalizePreset, and all 3 character card mirrors will be updated.',
        '确认嵌入': 'Embed Preset',
        '取消': 'Cancel',
        '该角色卡尚未嵌入任何预设。': 'This character card does not contain any embedded presets.',
        '检测到旧版 cg_embed_presets 数据，导入时将自动无损迁移至 ST-Agentic 格式并生成迁移报告。':
            'Legacy cg_embed_presets data detected. It will be losslessly migrated to ST-Agentic with a migration report.',
        '角色卡「{charName}」内嵌了 {count} 套预设。是否立即导入并设为当前预设？':
            'Character card "{charName}" contains {count} embedded preset(s). Import now and set as active preset?',
        '立即导入': 'Import',
        '角色卡预设迁移报告': 'Character Card Preset Migration Report',
        '当前对话工作区、当前预设及角色卡中均没有可嵌入的文件。':
            'No files available to embed in the current workspace, active preset, or character card.',
        '待嵌入文件总体积 {totalSize} 超出角色卡 PNG 安全上限 ({limitKb} KB)。最大文件：{largest}。':
            'Total file size ({totalSize}) exceeds the character card PNG safety limit ({limitKb} KB). Largest files: {largest}.',
        '文件体积超限': 'Files Size Limit Exceeded',
        '… 共 {count} 个文件': '… {count} files total',
        '将以下 {count} 个文件（总计 {totalSize}）写入角色卡「{charName}」？':
            'Embed the following {count} file(s) ({totalSize} total) into character card "{charName}"?',
        '确认写入': 'Embed Files',
        '该角色卡尚未嵌入任何工作区文件。':
            'This character card does not contain any embedded workspace files.',
        '注意：以下 {count} 个同名文件已存在于当前对话工作区，确认导入将覆盖它们：':
            'Note: {count} file(s) with the same name already exist in the current workspace and will be overwritten:',
        '… 等共 {count} 个文件': '… {count} files total',
        '角色卡「{charName}」携带 {count} 个工作区初始文件：':
            'Character card "{charName}" includes {count} initial workspace file(s):',
        '导入到工作区': 'Import Files',
        '角色卡「{charName}」携带了 {presets} 套预设与 {files} 个工作区初始文件。是否立即导入？':
            'Character card "{charName}" includes {presets} preset(s) and {files} initial workspace file(s). Import now?',
        '角色卡「{charName}」携带了 {presets} 套预设。是否立即导入？':
            'Character card "{charName}" includes {presets} embedded preset(s). Import now?',
        '角色卡「{charName}」携带了 {files} 个工作区初始文件。是否立即导入？':
            'Character card "{charName}" includes {files} initial workspace file(s). Import now?',
        '检测到旧版 ST-CustomGeneration (cg_embed_*) 数据，将自动无损迁移至 ST-Agentic。':
            'Legacy ST-CustomGeneration (cg_embed_*) data detected; it will be migrated losslessly to ST-Agentic.',
        '如需稍后导入，可在角色面板「更多...」下拉菜单中选择「导入角色卡预设 / 导入角色卡文件」。':
            'To import later, choose "Import Card Preset" or "Import Card Files" from the character panel "More..." menu.',
        '发现角色卡嵌入数据': 'Embedded Card Data Detected',
        '导入并迁移': 'Import & Migrate',
        '稍后再说': 'Later',
        '角色卡嵌入迁移报告': 'Character Card Migration Report',

        // src/index.ts
        'Base 层 (全局默认)': 'Base Layer (Global Default)',
        '初始变量 ([InitVar] / chat)': 'Initial Variables ([InitVar] / chat)',
        '聊天变量 (ST chat_metadata.variables)': 'Chat Variables (ST chat_metadata.variables)',
        '全局变量 (ST extension_settings.variables.global)':
            'Global Variables (ST extension_settings.variables.global)',
        '聊天规范层 (全分支)': 'Chat Instructions (All Branches)',
        '聊天基底层 (全分支)': 'Chat Base Layer (All Branches)',
        '预设参考 (/preset/*)': 'Preset Reference (/preset/*)',
        '全局规范 (/global/*)': 'Global Instructions (/global/*)',
        '未找到可运行的后置触发器规则（请确认规则处于 after_turn 阶段且所在世界书已激活）':
            'No runnable after-turn trigger rules found (ensure rules are in the after_turn phase and their World Info is enabled).',
        '当前聊天设置 (/chat/*)': 'Current Chat Settings (/chat/*)',
        '预设文件总大小超出 {limitKb} KB 上限':
            'Total preset file size exceeds the {limitKb} KB limit',
        '全局文件路径不能为空': 'Global file path cannot be empty',
        '写入内容仅与原书宏/EJS求值结果一致，未包含实际修改；若需恢复原书请点击“恢复原书”。':
            'Content matches the evaluated macro/EJS output with no actual edits; click "Restore Original" to revert to the base World Info entry.',
        '助手 · {title}': 'Assistant · {title}',
        '已迁移导入 CustomGeneration 配置（预设 {count} 个）':
            'Migrated and imported CustomGeneration settings ({count} preset(s))',
        '已导入预设：{name}': 'Imported preset: {name}',
        '已导入完整 Agentic 配置。': 'Imported full Agentic configuration.',
        '已导入 {count} 条 API 连接配置。': 'Imported {count} API connection(s).',
        '已导入 ST-Agentic 提示词预设：{name}': 'Imported ST-Agentic prompt preset: {name}',
        '已导入 SillyTavern OpenAI 预设：{name}': 'Imported SillyTavern OpenAI preset: {name}',
        '无法识别的 JSON 格式：请提供 Agentic 预设/设置、Connections 或 SillyTavern OpenAI 预设。':
            'Unrecognized JSON format: provide an Agentic preset/settings file, Connections export, or SillyTavern OpenAI preset.',
        '连接成功 ({latencyMs}ms · {model})': 'Connected ({latencyMs}ms · {model})',
        '连接失败 ({latencyMs}ms)：{error}': 'Connection failed ({latencyMs}ms): {error}',
        '已获取 {count} 个可用模型 ({latencyMs}ms)': 'Fetched {count} model(s) ({latencyMs}ms)',
        '接口连接正常，但返回了 0 个模型 ({latencyMs}ms)':
            'Endpoint reachable, but returned 0 models ({latencyMs}ms)',
        '获取模型列表失败 ({latencyMs}ms)：{error}': 'Failed to fetch models ({latencyMs}ms): {error}',
        '已自动从 CustomGeneration 迁移配置（预设 {count} 个）。':
            'Automatically migrated settings from CustomGeneration ({count} preset(s)).',
    },
};
