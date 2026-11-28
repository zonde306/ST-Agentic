import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { ConsoleTabId } from '@/core/types';
import type { AppStore } from './app-store';

export type ConsoleTabGroup = 'offmain' | 'session' | 'system';

export interface ConsoleTabMeta {
    id: ConsoleTabId;
    group: ConsoleTabGroup;
    groupLabel: string;
    label: string;
    shortLabel: string;
    description: string;
}

export interface ConsoleViewProps {
    store: AppStore;
    isMobile: boolean;
}

export type ConsoleViewComponent = ComponentType<ConsoleViewProps>;

/**
 * Canonical 3-group, 11-tab navigation metadata matching ARCHITECTURE.md §9.2
 * and OFF_MAINLINE_PLAN.md §6.1 (`offmain` top-most group).
 */
export const CONSOLE_TABS: readonly ConsoleTabMeta[] = [
    {
        id: 'assistant',
        group: 'offmain',
        groupLabel: '助手与幕后',
        label: '助手工作台',
        shortLabel: '助手',
        description: '4 档权限模式、操作确认与一键撤销',
    },
    {
        id: 'sidegen',
        group: 'offmain',
        groupLabel: '助手与幕后',
        label: '支线对话与暗线',
        shortLabel: '支线暗线',
        description: '后台独立对话与隐藏设定笔记',
    },
    {
        id: 'files',
        group: 'session',
        groupLabel: '当前会话',
        label: '文件与变量',
        shortLabel: '文件变量',
        description: '查看修改文件、变量与世界书临时改动',
    },
    {
        id: 'logs',
        group: 'session',
        groupLabel: '当前会话',
        label: '运行日志',
        shortLabel: '运行日志',
        description: '每轮生成记录、工具调用与缓存命中',
    },
    {
        id: 'cache',
        group: 'session',
        groupLabel: '当前会话',
        label: '历史归档与上下文',
        shortLabel: '历史归档',
        description: '对话长度、历史分块归档与体积清理',
    },
    {
        id: 'prompts',
        group: 'system',
        groupLabel: '预设与系统',
        label: '预设与提示词',
        shortLabel: '提示词',
        description: '独立预设管理、提示词排序与编辑',
    },
    {
        id: 'agents',
        group: 'system',
        groupLabel: '预设与系统',
        label: '智能体',
        shortLabel: '智能体',
        description: '角色指令、工具权限与上下文压缩设置',
    },
    {
        id: 'pipeline',
        group: 'system',
        groupLabel: '预设与系统',
        label: '自动任务',
        shortLabel: '自动任务',
        description: '在回复前后或特定动作时自动运行的规则',
    },
    {
        id: 'tools',
        group: 'system',
        groupLabel: '预设与系统',
        label: '工具与脚本',
        shortLabel: '工具脚本',
        description: '自定义工具、斜杠命令与沙箱试跑',
    },
    {
        id: 'regex',
        group: 'system',
        groupLabel: '预设与系统',
        label: '正则清洗',
        shortLabel: '正则清洗',
        description: '显示替换、入库清理与世界书读取清洗',
    },
    {
        id: 'wi',
        group: 'system',
        groupLabel: '预设与系统',
        label: '世界书分类',
        shortLabel: '世界书分类',
        description: '查看世界书条目以何种方式提供给 AI',
    },
    {
        id: 'connections',
        group: 'system',
        groupLabel: '预设与系统',
        label: 'API 连接',
        shortLabel: 'API连接',
        description: '多模型连接、采样参数与缓存策略',
    },
] as const;

export const CONSOLE_TAB_GROUPS: readonly { id: ConsoleTabGroup; label: string }[] = [
    { id: 'offmain', label: '助手与幕后' },
    { id: 'session', label: '当前会话' },
    { id: 'system', label: '预设与系统' },
] as const;

const viewRegistry = new Map<ConsoleTabId, ConsoleViewComponent>();
const registryListeners = new Set<() => void>();

function notifyRegistryListeners(): void {
    registryListeners.forEach((listener) => {
        try {
            listener();
        } catch {
            // Keep registry notification loop resilient to subscriber errors.
        }
    });
}

/** Look up metadata for a console tab ID. */
export function getConsoleTabMeta(tabId: ConsoleTabId): ConsoleTabMeta {
    return CONSOLE_TABS.find((tab) => tab.id === tabId) ?? CONSOLE_TABS[0];
}

/**
 * Register a Preact view component for one of the console tabs.
 * Returns an unregister callback for clean module teardown or hot replacement.
 */
export function registerConsoleView(
    tabId: ConsoleTabId,
    component: ConsoleViewComponent,
): () => void {
    viewRegistry.set(tabId, component);
    notifyRegistryListeners();

    return () => {
        if (viewRegistry.get(tabId) === component) {
            viewRegistry.delete(tabId);
            notifyRegistryListeners();
        }
    };
}

/** Retrieve the currently registered view component for `tabId`, if any. */
export function getConsoleView(tabId: ConsoleTabId): ConsoleViewComponent | undefined {
    return viewRegistry.get(tabId);
}

/** List all tab IDs that currently have a registered view component. */
export function listRegisteredConsoleViews(): ConsoleTabId[] {
    return Array.from(viewRegistry.keys());
}

/** Subscribe to console view registration updates. */
export function subscribeConsoleViews(listener: () => void): () => void {
    registryListeners.add(listener);
    return () => {
        registryListeners.delete(listener);
    };
}

/** Reactive Preact hook returning the registered view component for `tabId`. */
export function useConsoleView(tabId: ConsoleTabId): ConsoleViewComponent | undefined {
    const [, setVersion] = useState(0);

    useEffect(() => {
        return subscribeConsoleViews(() => {
            setVersion((prev) => prev + 1);
        });
    }, []);

    return getConsoleView(tabId);
}
