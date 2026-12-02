import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stMocks = vi.hoisted(() => ({
    chat: [] as Array<Record<string, unknown>>,
    eventListeners: new Map<string, Set<(...args: unknown[]) => unknown>>(),
    eventSource: {
        on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            let set = stMocks.eventListeners.get(event);
            if (!set) {
                set = new Set();
                stMocks.eventListeners.set(event, set);
            }
            set.add(listener);
        }),
        removeListener: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            stMocks.eventListeners.get(event)?.delete(listener);
        }),
        emit: vi.fn(async () => undefined),
    },
}));

vi.mock('@st/script.js', () => ({
    addCopyToCodeBlocks: vi.fn(),
    addOneMessage: vi.fn(),
    chat: stMocks.chat,
    ensureSwipes: vi.fn(),
    getGeneratingApi: vi.fn(() => 'openai'),
    getGeneratingModel: vi.fn(() => 'gpt-test'),
    messageFormatting: vi.fn((t: string) => t),
    refreshSwipeButtons: vi.fn(),
    saveChatConditional: vi.fn(async () => undefined),
    saveChatDebounced: vi.fn(),
    scrollChatToBottom: vi.fn(),
    showSwipeButtons: vi.fn(),
    syncMesToSwipe: vi.fn(),
    syncSwipeToMes: vi.fn(),
    updateMessageBlock: vi.fn(),
    updateSwipeCounter: vi.fn(),
}));

vi.mock('@st/scripts/events.js', () => ({
    eventSource: stMocks.eventSource,
    event_types: {
        MESSAGE_UPDATED: 'message_updated',
        MESSAGE_RECEIVED: 'message_received',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    },
}));

vi.mock('@st/scripts/power-user.js', () => ({
    power_user: {},
}));

vi.mock('@st/scripts/reasoning.js', () => ({
    ReasoningType: { Model: 'model', Parsed: 'parsed' },
    parseReasoningFromString: (raw: string) => ({ content: raw, reasoning: '' }),
    updateReasoningUI: vi.fn(),
}));

vi.mock('@st/scripts/RossAscends-mods.js', () => ({
    getMessageTimeStamp: () => '2026-12-01 00:00',
}));

vi.mock('@/host/st-bridge', () => ({
    emitMessageRenderedEvent: vi.fn(async () => undefined),
}));

import { createDefaultSettings } from '@/core/config';
import type {
    AgentRunTrace,
    BackgroundTaskStatus,
    GenerationEventPayload,
} from '@/core/types';
import { StreamRenderer } from '@/host/stream-renderer';
import {
    AgenticCapsuleElement,
    formatBriefRetryReason,
} from '@/ui/capsule/AgenticCapsuleElement';
import { setLocale } from '@/ui/i18n';
import { AppStore, createMockUIServices } from '@/ui/store';

interface MiniDomNode {
    tagName: string;
    id: string;
    className: string;
    textContent: string;
    title: string;
    hidden: boolean;
    disabled: boolean;
    type?: string;
    dataset: Record<string, string>;
    style: Record<string, string>;
    attrs: Map<string, string>;
    children: MiniDomNode[];
    parentElement: MiniDomNode | null;
    listeners: Map<string, Array<(event: Record<string, unknown>) => void>>;
    classList: {
        add: (...cls: string[]) => void;
        remove: (...cls: string[]) => void;
        contains: (cls: string) => boolean;
    };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    removeAttribute: (k: string) => void;
    append: (...nodes: MiniDomNode[]) => void;
    appendChild: (node: MiniDomNode) => MiniDomNode;
    replaceChildren: (...nodes: MiniDomNode[]) => void;
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => void;
    removeEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => void;
    click: () => void;
    querySelector: (selector: string) => MiniDomNode | null;
    querySelectorAll: (selector: string) => MiniDomNode[];
}

function createMiniDomNode(tagName: string): MiniDomNode {
    const classes = new Set<string>();
    const node: MiniDomNode = {
        tagName: tagName.toUpperCase(),
        id: '',
        className: '',
        textContent: '',
        title: '',
        hidden: false,
        disabled: false,
        dataset: {},
        style: {},
        attrs: new Map(),
        children: [],
        parentElement: null,
        listeners: new Map(),
        classList: {
            add: (...cls: string[]) => {
                for (const c of cls) {
                    classes.add(c);
                }
                node.className = Array.from(classes).join(' ');
            },
            remove: (...cls: string[]) => {
                for (const c of cls) {
                    classes.delete(c);
                }
                node.className = Array.from(classes).join(' ');
            },
            contains: (cls: string) => classes.has(cls) || node.className.split(/\s+/).includes(cls),
        },
        setAttribute(k: string, v: string) {
            this.attrs.set(k, v);
        },
        getAttribute(k: string) {
            return this.attrs.get(k) ?? null;
        },
        removeAttribute(k: string) {
            this.attrs.delete(k);
        },
        append(...nodes: MiniDomNode[]) {
            for (const child of nodes) {
                this.appendChild(child);
            }
        },
        appendChild(child: MiniDomNode) {
            child.parentElement = this;
            this.children.push(child);
            return child;
        },
        replaceChildren(...nodes: MiniDomNode[]) {
            this.children = [];
            this.append(...nodes);
        },
        addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
            const list = this.listeners.get(type) ?? [];
            list.push(listener);
            this.listeners.set(type, list);
        },
        removeEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
            const list = this.listeners.get(type);
            if (!list) {
                return;
            }
            const idx = list.indexOf(listener);
            if (idx >= 0) {
                list.splice(idx, 1);
            }
        },
        click() {
            for (const fn of this.listeners.get('click') ?? []) {
                fn({
                    stopPropagation: () => {},
                    preventDefault: () => {},
                });
            }
        },
        querySelector(selector: string) {
            return this.querySelectorAll(selector)[0] ?? null;
        },
        querySelectorAll(selector: string) {
            const results: MiniDomNode[] = [];
            const attrMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/i.exec(selector);
            const visit = (cur: MiniDomNode) => {
                for (const child of cur.children) {
                    if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) {
                        results.push(child);
                    } else if (attrMatch && child.getAttribute(attrMatch[1]) === attrMatch[2]) {
                        results.push(child);
                    }
                    visit(child);
                }
            };
            visit(this);
            return results;
        },
    };
    return node;
}

interface MountedCapsuleHarness {
    capsule: AgenticCapsuleElement;
    shadow: MiniDomNode;
    mainEl: () => MiniDomNode | null;
    metaEl: () => MiniDomNode | null;
    bypassBtn: () => MiniDomNode | null;
    retryBtn: () => MiniDomNode | null;
    resumeBtn: () => MiniDomNode | null;
    attrs: Map<string, string>;
}

function mountCapsuleHarness(): MountedCapsuleHarness {
    const shadow = createMiniDomNode('shadow-root');
    const attrs = new Map<string, string>();
    const capsule = new AgenticCapsuleElement();
    const capAny = capsule as unknown as {
        _shadow: unknown;
        _summaryMainEl: MiniDomNode | null;
        _summaryMetaEl: MiniDomNode | null;
        _bypassBtnEl: MiniDomNode | null;
        _retryBtnEl: MiniDomNode | null;
        _resumeBtnEl: MiniDomNode | null;
        hasAttribute: (k: string) => boolean;
        getAttribute: (k: string) => string | null;
        setAttribute: (k: string, v: string) => void;
        initShadowDom: () => void;
        dispatchEvent: (e: Event) => boolean;
    };
    capAny._shadow = shadow;
    capAny.hasAttribute = (k: string) => attrs.has(k);
    capAny.getAttribute = (k: string) => attrs.get(k) ?? null;
    capAny.setAttribute = (k: string, v: string) => {
        attrs.set(k, v);
    };
    capAny.dispatchEvent = () => true;
    capAny.initShadowDom();
    capsule.connectedCallback();
    return {
        capsule,
        shadow,
        mainEl: () => capAny._summaryMainEl,
        metaEl: () => capAny._summaryMetaEl,
        bypassBtn: () => capAny._bypassBtnEl,
        retryBtn: () => capAny._retryBtnEl,
        resumeBtn: () => capAny._resumeBtnEl,
        attrs,
    };
}

function makeTrace(overrides: Partial<AgentRunTrace> = {}): AgentRunTrace {
    return {
        runId: `run_${Math.random().toString(36).slice(2, 9)}`,
        target: { messageId: 1, swipeId: 0 },
        phase: 'after_turn',
        agentProfileId: 'ag_bg',
        agentName: '后台任务',
        connectionId: 'conn_1',
        model: 'gpt-test',
        status: 'error',
        startedAt: 1000,
        endedAt: 1200,
        durationMs: 200,
        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5 },
        toolSteps: [],
        ...overrides,
    };
}

describe('Capsule plain Chinese stage prompts, waiting barriers, and error retry UI', () => {
    const originalDoc = (globalThis as { document?: unknown }).document;
    const originalCustomElements = (globalThis as { customElements?: unknown }).customElements;

    beforeEach(() => {
        setLocale('zh-CN');
        stMocks.chat.length = 0;
        stMocks.eventListeners.clear();
        vi.clearAllMocks();
        (globalThis as { document?: unknown }).document = {
            createElement: (tag: string) => createMiniDomNode(tag),
            createElementNS: (_ns: string, tag: string) => createMiniDomNode(tag),
            querySelector: () => null,
        };
        (globalThis as { customElements?: unknown }).customElements = {
            get: vi.fn(() => AgenticCapsuleElement),
            define: vi.fn(),
        };
    });

    afterEach(() => {
        setLocale('zh-CN');
        if (originalDoc === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = originalDoc;
        }
        if (originalCustomElements === undefined) {
            delete (globalThis as { customElements?: unknown }).customElements;
        } else {
            (globalThis as { customElements?: unknown }).customElements = originalCustomElements;
        }
    });

    it('renders plain Chinese prompts for every stage including Reasoning/thinking, tool rounds, sub-agents, retrying, and interrupted states without /output.md jargon', () => {
        const h = mountCapsuleHarness();

        // Preparing
        h.capsule.setState({ status: 'retrieving', stage: 'preparing', currentStep: '' });
        expect(h.mainEl()?.textContent).toBe('正在准备请求...');

        // Before-turn blocking task
        h.capsule.setState({ status: 'retrieving', stage: 'before_turn', currentStep: '回忆检索' });
        expect(h.mainEl()?.textContent).toBe('正在执行前置任务 · 回忆检索');

        // Round 1 waiting for response
        h.capsule.setState({ status: 'retrieving', stage: 'waiting_response', currentStep: '' });
        expect(h.mainEl()?.textContent).toBe('等待首轮响应');

        // Round 2+ waiting for tool response
        h.capsule.setState({ status: 'retrieving', stage: 'waiting_tool_response', round: undefined, currentStep: '' });
        expect(h.mainEl()?.textContent).toBe('等待下一轮响应');
        h.capsule.setState({ status: 'retrieving', stage: 'waiting_tool_response', round: 2, currentStep: '' });
        expect(h.mainEl()?.textContent).toBe('等待第 2 轮响应');

        // Thinking via stage AND via legacy currentStep: 'Reasoning' (regression fix!)
        h.capsule.setState({ status: 'streaming', stage: 'thinking', currentStep: 'Reasoning' });
        expect(h.mainEl()?.textContent).toBe('正在思考');

        h.capsule.setState({ status: 'streaming', stage: undefined, currentStep: 'Reasoning' });
        expect(h.mainEl()?.textContent).toBe('正在思考');

        // Streaming tool call arguments
        h.capsule.setState({ status: 'retrieving', stage: 'preparing_tools', currentStep: '' });
        expect(h.mainEl()?.textContent).toBe('正在准备调用工具');
        h.capsule.setState({ status: 'retrieving', stage: 'preparing_tools', stageDetail: 'read_file', currentStep: 'read_file' });
        expect(h.mainEl()?.textContent).toBe('正在准备调用 read_file');

        // Executing regular tool vs sub-agent tool
        h.capsule.setState({ status: 'retrieving', stage: 'executing_tools', stageDetail: undefined, currentStep: 'read_file' });
        expect(h.mainEl()?.textContent).toBe('执行工具 read_file 中');

        h.capsule.setState({ status: 'retrieving', stage: 'waiting_subagent', stageDetail: undefined, currentStep: '剧情导演' });
        expect(h.mainEl()?.textContent).toBe('等待子任务完成 · 剧情导演');

        // Streaming final reply
        h.capsule.setState({ status: 'streaming', stage: 'streaming', currentStep: '' });
        expect(h.mainEl()?.textContent).toBe('正在生成回复');

        // Auto-retry
        h.capsule.setState({
            status: 'retrying',
            stage: 'retrying',
            retryAttempt: 1,
            retryMaxAttempts: 2,
            retryReason: 'HTTP 502',
        });
        expect(h.mainEl()?.textContent).toBe('第 1 次重试，原因 上游服务异常 (502)');
        expect(h.metaEl()?.textContent).toBe('');

        // Background tasks: 1 vs multiple
        const bg1: BackgroundTaskStatus = {
            taskId: 'bg_1',
            target: { messageId: 1, swipeId: 0 },
            phase: 'after_turn',
            barrier: 'turn',
            agentProfileId: 'ag_1',
            label: '数值更新',
            state: 'running',
            startedAt: Date.now(),
        };
        const bg2: BackgroundTaskStatus = {
            ...bg1,
            taskId: 'bg_2',
            label: '记忆归档',
        };
        h.capsule.setState({ status: 'background-running', backgroundTasks: [bg1] });
        expect(h.mainEl()?.textContent).toBe('正在处理后台任务 · 数值更新');
        h.capsule.setState({ status: 'background-running', backgroundTasks: [bg1, bg2] });
        expect(h.mainEl()?.textContent).toBe('正在处理 2 个后台任务');

        // Interrupted states (zero /output.md jargon!)
        h.capsule.setState({
            status: 'interrupted',
            interruptedReason: 'user_stop',
            canResume: true,
            backgroundTasks: [],
        });
        expect(h.mainEl()?.textContent).toBe('已手动停止，可继续生成');
        expect(h.resumeBtn()?.getAttribute('aria-label')).not.toContain('/output.md');

        h.capsule.setState({
            status: 'interrupted',
            interruptedReason: 'length',
            canResume: true,
        });
        expect(h.mainEl()?.textContent).toBe('输出达到长度上限，可继续生成');

        h.capsule.setState({
            status: 'interrupted',
            interruptedReason: 'empty_output',
            canResume: true,
        });
        expect(h.mainEl()?.textContent).toBe('回复已中断，可继续生成');

        h.capsule.setState({
            status: 'interrupted',
            interruptedReason: 'error',
            errorMessage: 'MAX_TOOL_ROUNDS reached',
            canResume: true,
        });
        expect(h.mainEl()?.textContent).toBe('工具调用达到上限，可继续执行');

        h.capsule.disconnectedCallback();
    });

    it('renders waiting-barrier UI with [立即开始] bypass button and supports both direct callback and AppStore bypassTurnBarriers', () => {
        const h = mountCapsuleHarness();
        const onBypass = vi.fn();

        // Single waiting task
        h.capsule.setState({
            status: 'waiting',
            stage: 'waiting_barrier',
            waitingTasks: [{ taskId: 'bg_prev_1', label: '生理状态结算' }],
            onBypassWaiting: onBypass,
        });
        expect(h.capsule.hidden).toBe(false);
        expect(h.mainEl()?.textContent).toBe('等待上次任务完成 · 生理状态结算');
        expect(h.bypassBtn()?.hidden).toBe(false);
        expect(h.bypassBtn()?.children[0]?.textContent).toBe('立即开始');

        // Clicking [立即开始] triggers bypass without cancelling background tasks
        h.bypassBtn()?.click();
        expect(onBypass).toHaveBeenCalledTimes(1);

        // Multiple waiting tasks
        h.capsule.setState({
            status: 'waiting',
            waitingTasks: [
                { taskId: 'bg_prev_1', label: '生理状态结算' },
                { taskId: 'bg_prev_2', label: '剧情总结' },
            ],
            onBypassWaiting: onBypass,
        });
        expect(h.mainEl()?.textContent).toBe('等待上次任务完成 · 生理状态结算 等 2 项');

        // English & zh-TW locale check for waiting UI
        setLocale('en');
        expect(h.mainEl()?.textContent).toBe('Waiting for previous tasks · 生理状态结算 (2 total)');
        expect(h.bypassBtn()?.children[0]?.textContent).toBe('Start Now');
        setLocale('zh-TW');
        expect(h.bypassBtn()?.children[0]?.textContent).toBe('立即開始');
        setLocale('zh-CN');

        // Live event fallback via AppStore services.bypassTurnBarriers
        const listeners = new Set<(event: GenerationEventPayload) => void>();
        const bypassTurnBarriers = vi.fn(() => true);
        const store = new AppStore({
            initialSettings: createDefaultSettings({ runMode: 'takeover' }),
            initialTraces: [],
            initialBackgroundTasks: [],
            services: {
                ...createMockUIServices(),
                bypassTurnBarriers,
                subscribeEvents: (listener) => {
                    listeners.add(listener);
                    return () => listeners.delete(listener);
                },
            },
        });
        const disconnect = h.capsule.connectStore(store, { messageId: 3, swipeId: 0 });
        try {
            const waitingEvent = {
                kind: 'waiting_barrier',
                target: { messageId: 3, swipeId: 0 },
                timestamp: Date.now(),
                waitingTasks: [{ taskId: 't_block', label: '世界书更新' }],
            } as unknown as GenerationEventPayload;
            listeners.forEach((fn) => fn(waitingEvent));

            expect(h.capsule.getState().status).toBe('waiting');
            expect(h.mainEl()?.textContent).toBe('等待上次任务完成 · 世界书更新');
            expect(h.bypassBtn()?.hidden).toBe(false);

            h.bypassBtn()?.click();
            expect(bypassTurnBarriers).toHaveBeenCalledTimes(1);

            // Clearing waiting_barrier moves capsule to preparing
            const clearedEvent = {
                kind: 'waiting_barrier',
                target: { messageId: 3, swipeId: 0 },
                timestamp: Date.now(),
                waitingTasks: [],
            } as unknown as GenerationEventPayload;
            listeners.forEach((fn) => fn(clearedEvent));
            expect(h.capsule.getState().status).toBe('retrieving');
            expect(h.mainEl()?.textContent).toBe('正在准备请求...');
            expect(h.bypassBtn()?.hidden).toBe(true);
        } finally {
            disconnect();
            store.dispose();
            h.capsule.disconnectedCallback();
        }
    });

    it('renders failed task summary and [重试] button on error and retries unresolved after_turn triggers', async () => {
        const h = mountCapsuleHarness();
        const rerunAfterTurn = vi.fn(async () => undefined);
        const store = new AppStore({
            initialSettings: createDefaultSettings({
                runMode: 'takeover',
                capsulePersistMode: 'auto_hide',
            }),
            initialTraces: [
                makeTrace({
                    runId: 'run_err_stats',
                    phase: 'after_turn',
                    triggerId: 'trig_stats',
                    triggerLabel: '数值更新',
                    status: 'error',
                    error: '模型返回空响应',
                    startedAt: 1000,
                }),
            ],
            initialBackgroundTasks: [],
            services: {
                ...createMockUIServices(),
                rerunAfterTurn,
            },
        });

        const disconnect = h.capsule.connectStore(store, { messageId: 1, swipeId: 0 });
        try {
            expect(h.capsule.getState().status).toBe('error');
            expect(h.capsule.hidden).toBe(false);
            expect(h.mainEl()?.textContent).toBe('任务出错 · 数值更新');
            expect(h.metaEl()?.textContent).toBe('模型返回空响应');
            expect(h.retryBtn()?.hidden).toBe(false);

            // Second errored task -> summary switches to multi-error wording
            store.upsertTrace(
                makeTrace({
                    runId: 'run_err_summary',
                    phase: 'after_turn',
                    triggerId: 'trig_summary',
                    triggerLabel: '剧情总结',
                    status: 'error',
                    error: 'Timeout',
                    startedAt: 1100,
                }),
            );
            expect(h.mainEl()?.textContent).toBe('2 个任务出错，点击查看日志或重试');

            // Clicking [重试] dispatches targeted rerun for all unresolved failed triggers
            h.retryBtn()?.click();
            await Promise.resolve();
            await Promise.resolve();
            expect(rerunAfterTurn).toHaveBeenCalledWith(
                { messageId: 1, swipeId: 0 },
                expect.objectContaining({
                    triggerIds: expect.arrayContaining(['trig_stats', 'trig_summary']),
                    force: true,
                }),
            );
        } finally {
            disconnect();
            store.dispose();
            h.capsule.disconnectedCallback();
        }
    });

    it('wires StreamRenderer.setWaitingBarriers, setStage, appendReasoningDelta, and tool stages to AgenticCapsuleElement', async () => {
        stMocks.chat.push(
            { name: 'User', is_user: true, mes: 'Hi' },
            { name: 'Alice', is_user: false, mes: '', swipes: [''], swipe_id: 0, swipe_info: [{}] },
        );
        const h = mountCapsuleHarness();
        const fakeMesBlock = {
            classList: { contains: (cls: string) => cls === 'mes_block' },
            children: [],
            querySelector: () => null,
            appendChild: () => {},
            prepend: () => {},
        };
        const fakeMesEl = {
            querySelector: (sel: string) => {
                if (sel === '.mes_block') return fakeMesBlock;
                if (sel === 'agentic-capsule') return h.capsule;
                return null;
            },
        };
        (globalThis as { document?: unknown }).document = {
            createElement: (tag: string) => createMiniDomNode(tag),
            createElementNS: (_ns: string, tag: string) => createMiniDomNode(tag),
            querySelector: (sel: string) => (sel.includes('[mesid="1"]') ? fakeMesEl : null),
        };

        const settings = createDefaultSettings({ runMode: 'takeover' });
        const renderer = StreamRenderer.bindExisting(
            { messageId: 1, swipeId: 0 },
            {
                getSettings: () => settings,
                getStore: () => undefined,
                substituteMacros: (txt) => txt,
                identity: {
                    userName: 'User',
                    charName: 'Alice',
                    characterAvatar: 'alice.png',
                    personaAvatar: 'user.png',
                },
            },
        );

        // Initial stage -> preparing
        expect(h.mainEl()?.textContent).toBe('正在准备请求...');

        // Waiting barriers + bypass button
        const bypassFn = vi.fn();
        renderer.setWaitingBarriers([{ taskId: 'bg_prev', label: '角色状态同步' }], bypassFn);
        expect(h.capsule.getState().status).toBe('waiting');
        expect(h.mainEl()?.textContent).toBe('等待上次任务完成 · 角色状态同步');
        expect(h.bypassBtn()?.hidden).toBe(false);
        h.bypassBtn()?.click();
        expect(bypassFn).toHaveBeenCalledTimes(1);

        // Stage transitions
        renderer.setStage('before_turn', '前置记忆检索');
        expect(h.mainEl()?.textContent).toBe('正在执行前置任务 · 前置记忆检索');

        renderer.setStage('waiting_response');
        expect(h.mainEl()?.textContent).toBe('等待首轮响应');

        renderer.appendReasoningDelta('let me think...');
        expect(h.capsule.getState().status).toBe('streaming');
        expect(h.mainEl()?.textContent).toBe('正在思考');

        renderer.setStage('preparing_tools');
        expect(h.mainEl()?.textContent).toBe('正在准备调用工具');

        renderer.onToolStart('read_file');
        expect(h.mainEl()?.textContent).toBe('执行工具 read_file 中');

        renderer.onToolComplete('read_file');
        expect(h.mainEl()?.textContent).toBe('等待第 2 轮响应');

        renderer.onToolStart('call_agent', '剧情规划助手');
        expect(h.mainEl()?.textContent).toBe('等待子任务完成 · 剧情规划助手');

        renderer.appendTextDelta('你好，冒险者！');
        expect(h.mainEl()?.textContent).toBe('正在生成回复');

        await renderer.finalize({
            finalText: '你好，冒险者！',
            hasBackgroundTasks: true,
            stepCount: 2,
        });
        // Background task failure must NOT be clobbered to 'done'
        renderer.updateBackgroundStatus(0, { hasError: true, errorMessage: 'API 500' });
        expect(h.capsule.getState().status).toBe('error');
        expect(h.capsule.hidden).toBe(false);

        h.capsule.disconnectedCallback();
    });

    it('exposes AppStore.bypassTurnBarriers() and reactively syncs capsulePersistMode and capsulePosition settings changes', async () => {
        const bypassTurnBarriers = vi.fn(() => true);
        const store = new AppStore({
            initialSettings: createDefaultSettings({
                runMode: 'takeover',
                capsulePersistMode: 'auto_hide',
                capsulePosition: 'bottom',
            }),
            initialTraces: [
                makeTrace({
                    runId: 'run_main_done',
                    phase: 'main_turn',
                    status: 'completed',
                    startedAt: 1000,
                }),
            ],
            initialBackgroundTasks: [],
            services: {
                ...createMockUIServices(),
                bypassTurnBarriers,
            },
        });

        const h = mountCapsuleHarness();
        const disconnect = h.capsule.connectStore(store, { messageId: 1, swipeId: 0 });
        try {
            expect(store.bypassTurnBarriers()).toBe(true);
            expect(bypassTurnBarriers).toHaveBeenCalledTimes(1);

            // Default auto_hide hides completed mainline capsule
            expect(h.capsule.getState().persistMode).toBe('auto_hide');
            expect(h.capsule.getState().position).toBe('bottom');
            expect(h.capsule.hidden).toBe(true);

            // Switching to keep shows the completed capsule; switching position updates immediately
            await store.updateSettings((prev) => ({
                ...prev,
                capsulePersistMode: 'keep',
                capsulePosition: 'top',
            }));
            expect(h.capsule.getState().persistMode).toBe('keep');
            expect(h.capsule.getState().position).toBe('top');
            expect(h.capsule.hidden).toBe(false);

            // Switching back to auto_hide hides it again
            await store.updateSettings((prev) => ({
                ...prev,
                capsulePersistMode: 'auto_hide',
            }));
            expect(h.capsule.hidden).toBe(true);
        } finally {
            disconnect();
            store.dispose();
            h.capsule.disconnectedCallback();
        }
    });

    it('renders exact round progression and brief retry hints across retries and tool rounds', async () => {
        stMocks.chat.push(
            { name: 'User', is_user: true, mes: 'Hi' },
            { name: 'Alice', is_user: false, mes: '', swipes: [''], swipe_id: 0, swipe_info: [{}] },
        );
        const h = mountCapsuleHarness();
        const fakeMesBlock = {
            classList: { contains: (cls: string) => cls === 'mes_block' },
            children: [],
            querySelector: () => null,
            appendChild: () => {},
            prepend: () => {},
        };
        const fakeMesEl = {
            querySelector: (sel: string) => {
                if (sel === '.mes_block') return fakeMesBlock;
                if (sel === 'agentic-capsule') return h.capsule;
                return null;
            },
        };
        (globalThis as { document?: unknown }).document = {
            createElement: (tag: string) => createMiniDomNode(tag),
            createElementNS: (_ns: string, tag: string) => createMiniDomNode(tag),
            querySelector: (sel: string) => (sel.includes('[mesid="1"]') ? fakeMesEl : null),
        };

        const renderer = StreamRenderer.bindExisting(
            { messageId: 1, swipeId: 0 },
            {
                getSettings: () => createDefaultSettings({ runMode: 'takeover' }),
                getStore: () => undefined,
                substituteMacros: (s) => s,
                identity: {
                    userName: 'Tester',
                    charName: 'Alice',
                    characterAvatar: 'char.png',
                    personaAvatar: 'user.png',
                },
            },
        );

        try {
            renderer.setStage('waiting_response', undefined, 1);
            expect(h.mainEl()?.textContent).toBe('等待首轮响应');

            renderer.setStage('preparing_tools', 'write_file', 1);
            expect(h.mainEl()?.textContent).toBe('正在准备调用 write_file');

            renderer.onToolStart('write_file', 'write_file', 1);
            expect(h.mainEl()?.textContent).toBe('执行工具 write_file 中');

            renderer.onToolComplete('write_file', 1);
            expect(h.mainEl()?.textContent).toBe('等待第 2 轮响应');

            renderer.setStage('waiting_tool_response', undefined, 3);
            expect(h.mainEl()?.textContent).toBe('等待第 3 轮响应');

            renderer.onTurnRetrying({ attempt: 1, maxAttempts: 3, reason: '[RATE_LIMIT] HTTP 429 Too Many Requests' });
            expect(h.mainEl()?.textContent).toBe('第 1 次重试，原因 请求限流 (429)');
            expect(h.metaEl()?.textContent).toBe('');

            renderer.onTurnRetrying({ attempt: 2, maxAttempts: 3, reason: 'EMPTY_RESPONSE: model returned 0 tokens' });
            expect(h.mainEl()?.textContent).toBe('第 2 次重试，原因 空响应');

            expect(formatBriefRetryReason('Request timed out after 30000ms')).toBe('请求超时');
            expect(formatBriefRetryReason('ECONNRESET socket hang up')).toBe('网络异常');
            expect(formatBriefRetryReason('HTTP 503 Service Unavailable')).toBe('上游服务异常 (503)');

            await renderer.abort({ wasUserStop: true });
        } finally {
            h.capsule.disconnectedCallback();
        }
    });
});
