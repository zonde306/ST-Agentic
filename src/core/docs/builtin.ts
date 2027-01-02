import agenticConfigDoc from './articles/agentic-config.md';
import contextCompressionDoc from './articles/context-compression.md';
import ejsMacrosDoc from './articles/ejs-macros.md';
import ejsReferenceDoc from './articles/ejs-reference.md';
import eventHooksDoc from './articles/event-hooks.md';
import jsSlashRunnerDoc from './articles/js-slash-runner.md';
import jsToolsDoc from './articles/js-tools.md';
import presetVariablesDoc from './articles/preset-variables.md';
import runModesDoc from './articles/run-modes.md';
import scriptsDoc from './articles/scripts.md';
import sidegenDoc from './articles/sidegen.md';
import stNativeDoc from './articles/st-native.md';
import stContextDoc from './articles/st-context.md';
import statusUiDoc from './articles/status-ui.md';
import triggersDoc from './articles/triggers.md';
import workbenchDoc from './articles/workbench.md';

export type DocSource = 'builtin' | 'extension';

export interface BuiltinDocEntry {
    fileName: string;
    path: string;
    title: string;
    summary: string;
    content: string;
    source?: DocSource;
    namespace?: string;
    relPath?: string;
    includeInAssistantIndex?: boolean;
}

export const BUILTIN_DOCS: readonly BuiltinDocEntry[] = [
    {
        fileName: 'st-native.md',
        path: '/docs/st-native.md',
        title: 'SillyTavern 原生资产读写路由与三层统一变量对照',
        summary: '角色卡、世界书、正则、酒馆助手脚本、设置、消息、Slash 工具路由与三层变量映射',
        content: stNativeDoc,
        source: 'builtin',
    },
    {
        fileName: 'st-context.md',
        path: '/docs/st-context.md',
        title: 'SillyTavern.getContext() 上下文 API 速查',
        summary: 'SillyTavern.getContext() 全部分组成员、获取方式、调用边界与 ST-Agentic 工具对照',
        content: stContextDoc,
        source: 'builtin',
    },
    {
        fileName: 'triggers.md',
        path: '/docs/triggers.md',
        title: '触发器与世界书 @@ 装饰器指南',
        summary: 'TriggerRule 四阶段/屏障/条件、@@trigger、全部核心与兼容 @@ 装饰器语法',
        content: triggersDoc,
        source: 'builtin',
    },
    {
        fileName: 'scripts.md',
        path: '/docs/scripts.md',
        title: '@@script 确定性脚本编写指南',
        summary: '零 Token 脚本触发器写法、沙箱全局对象、allowNetwork 与中断规范',
        content: scriptsDoc,
        source: 'builtin',
    },
    {
        fileName: 'js-tools.md',
        path: '/docs/js-tools.md',
        title: '自定义工具开发指南（JS Tool & Slash 桥接）',
        summary: 'defineTool / @@tool 写法、ctx 全量 API 速查与 slash_bridge 配置',
        content: jsToolsDoc,
        source: 'builtin',
    },
    {
        fileName: 'ejs-macros.md',
        path: '/docs/ejs-macros.md',
        title: 'EJS 模板、提示词、宏与 VFS 速查',
        summary: 'EJS 执行机制与变量注入、@@*_ejs、PromptBlock、宏与全量 VFS 挂载点',
        content: ejsMacrosDoc,
        source: 'builtin',
    },
    {
        fileName: 'ejs-reference.md',
        path: '/docs/ejs-reference.md',
        title: 'ST-Prompt-Template 完整 API、装饰器与标记速查',
        summary: 'EJS 全部内置函数/常量、16 个装饰器、[GENERATE]/[RENDER]/@INJECT 标记与 EjsSettings',
        content: ejsReferenceDoc,
        source: 'builtin',
    },
    {
        fileName: 'status-ui.md',
        path: '/docs/status-ui.md',
        title: '状态栏与自定义 UI 渲染指南',
        summary: '基于正则 + JS-Slash-Runner 或 @@render_after 的状态栏架构、iframe 变量与事件 API',
        content: statusUiDoc,
        source: 'builtin',
    },
    {
        fileName: 'event-hooks.md',
        path: '/docs/event-hooks.md',
        title: '提示词变换与输出校验事件钩子指南（JS-Slash-Runner & 扩展）',
        summary: 'agentic_prompt_transform / agentic_output_process 事件、缓存控制、楼层元数据、重试与修正及 JS-Slash-Runner 监听模板',
        content: eventHooksDoc,
        source: 'builtin',
    },
    {
        fileName: 'agentic-config.md',
        path: '/docs/agentic-config.md',
        title: '修改 ST-Agentic 自身配置与预设指南',
        summary: 'agentic_config_read / agentic_settings_patch / agentic_preset_component_* / agentic_connection_upsert',
        content: agenticConfigDoc,
        source: 'builtin',
    },
    {
        fileName: 'sidegen.md',
        path: '/docs/sidegen.md',
        title: 'SideGen 线外生成与 /side/* 线索指南',
        summary: 'runOnce / 持久 SideSession / clues API、/side/* 4 档投递、/sidegen-* Slash 命令、triggers: ["sidegen"] 与分支回滚',
        content: sidegenDoc,
        source: 'builtin',
    },
    {
        fileName: 'workbench.md',
        path: '/docs/workbench.md',
        title: '助手工作台指南（权限模式、审批、撤销与公共 API）',
        summary: '控制台标签页、四档模式与 stAdmin、审批与强制确认、UndoRecord、会话持久化与 globalThis.Agentic 公共 API',
        content: workbenchDoc,
        source: 'builtin',
    },
    {
        fileName: 'run-modes.md',
        path: '/docs/run-modes.md',
        title: '运行模式、会话模式与胶囊 UI 指南',
        summary: 'runMode off/companion/takeover 语义与边界、sessionMode persistent/ephemeral/agentic、<agentic-capsule> 状态展示',
        content: runModesDoc,
        source: 'builtin',
    },
    {
        fileName: 'context-compression.md',
        path: '/docs/context-compression.md',
        title: '上下文压缩与水位线指南',
        summary: 'compress_context / decompress_context / search_context / context_plan、两阶段提交、块与归档格式、主智能体与助手会话水位线',
        content: contextCompressionDoc,
        source: 'builtin',
    },
    {
        fileName: 'preset-variables.md',
        path: '/docs/preset-variables.md',
        title: '预设变量（Preset Variables）指南',
        summary: 'presetVariables 声明结构、本地取值与运行时注入、对工具隐藏、面板导入导出与三层变量关系',
        content: presetVariablesDoc,
        source: 'builtin',
    },
    {
        fileName: 'js-slash-runner.md',
        path: '/docs/js-slash-runner.md',
        title: 'JS-Slash-Runner（酒馆助手）脚本与 iframe API 速查',
        summary: '脚本范围/结构/按钮、事件系统与事件名、TavernHelper 全部分组 API、变量/消息/世界书/预设/生成/正则与 ST-Agentic 协作',
        content: jsSlashRunnerDoc,
        source: 'builtin',
    },
];

export const BUILTIN_DOC_MAP: ReadonlyMap<string, BuiltinDocEntry> = new Map(
    BUILTIN_DOCS.map((doc) => [doc.fileName, doc]),
);

export function getBuiltinDoc(fileName: string): BuiltinDocEntry | undefined {
    const clean = fileName.replace(/^\/+/, '').replace(/^docs\//i, '');
    return BUILTIN_DOC_MAP.get(clean);
}
