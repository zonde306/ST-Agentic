import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { ConsoleTabId } from '@/core/types';
import { t } from '../i18n';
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
        get groupLabel() {
            return t('助手与幕后');
        },
        get label() {
            return t('助手工作台');
        },
        get shortLabel() {
            return t('助手');
        },
        get description() {
            return t('4 档权限模式、操作确认与一键撤销');
        },
    },
    {
        id: 'sidegen',
        group: 'offmain',
        get groupLabel() {
            return t('助手与幕后');
        },
        get label() {
            return t('支线对话与暗线');
        },
        get shortLabel() {
            return t('支线暗线');
        },
        get description() {
            return t('后台独立对话与隐藏设定笔记');
        },
    },
    {
        id: 'files',
        group: 'session',
        get groupLabel() {
            return t('当前会话');
        },
        get label() {
            return t('文件与变量');
        },
        get shortLabel() {
            return t('文件变量');
        },
        get description() {
            return t('查看修改文件、变量与世界书临时改动');
        },
    },
    {
        id: 'logs',
        group: 'session',
        get groupLabel() {
            return t('当前会话');
        },
        get label() {
            return t('运行日志');
        },
        get shortLabel() {
            return t('运行日志');
        },
        get description() {
            return t('每轮生成记录、工具调用与缓存命中');
        },
    },
    {
        id: 'cache',
        group: 'session',
        get groupLabel() {
            return t('当前会话');
        },
        get label() {
            return t('历史归档与上下文');
        },
        get shortLabel() {
            return t('历史归档');
        },
        get description() {
            return t('对话长度、历史分块归档与体积清理');
        },
    },
    {
        id: 'prompts',
        group: 'system',
        get groupLabel() {
            return t('预设与系统');
        },
        get label() {
            return t('预设与提示词');
        },
        get shortLabel() {
            return t('提示词');
        },
        get description() {
            return t('独立预设管理、提示词排序与编辑');
        },
    },
    {
        id: 'agents',
        group: 'system',
        get groupLabel() {
            return t('预设与系统');
        },
        get label() {
            return t('智能体');
        },
        get shortLabel() {
            return t('智能体');
        },
        get description() {
            return t('角色指令、工具权限与上下文压缩设置');
        },
    },
    {
        id: 'pipeline',
        group: 'system',
        get groupLabel() {
            return t('预设与系统');
        },
        get label() {
            return t('自动任务');
        },
        get shortLabel() {
            return t('自动任务');
        },
        get description() {
            return t('在回复前后或特定动作时自动运行的规则');
        },
    },
    {
        id: 'tools',
        group: 'system',
        get groupLabel() {
            return t('预设与系统');
        },
        get label() {
            return t('工具与脚本');
        },
        get shortLabel() {
            return t('工具脚本');
        },
        get description() {
            return t('自定义工具、斜杠命令与沙箱试跑');
        },
    },
    {
        id: 'regex',
        group: 'system',
        get groupLabel() {
            return t('预设与系统');
        },
        get label() {
            return t('正则清洗');
        },
        get shortLabel() {
            return t('正则清洗');
        },
        get description() {
            return t('显示替换、入库清理与世界书读取清洗');
        },
    },
    {
        id: 'wi',
        group: 'system',
        get groupLabel() {
            return t('预设与系统');
        },
        get label() {
            return t('世界书分类');
        },
        get shortLabel() {
            return t('世界书分类');
        },
        get description() {
            return t('查看世界书条目以何种方式提供给 AI');
        },
    },
    {
        id: 'connections',
        group: 'system',
        get groupLabel() {
            return t('预设与系统');
        },
        get label() {
            return t('API 连接');
        },
        get shortLabel() {
            return t('API连接');
        },
        get description() {
            return t('多模型连接、采样参数与缓存策略');
        },
    },
] as const;

export const CONSOLE_TAB_GROUPS: readonly { id: ConsoleTabGroup; label: string }[] = [
    {
        id: 'offmain',
        get label() {
            return t('助手与幕后');
        },
    },
    {
        id: 'session',
        get label() {
            return t('当前会话');
        },
    },
    {
        id: 'system',
        get label() {
            return t('预设与系统');
        },
    },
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
