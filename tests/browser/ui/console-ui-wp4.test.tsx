import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import type { AgentRunTrace, ConsoleTabId, Settings, SideClueDoc, SideSessionInfo } from '@/core/types';
import { registerAssistantView } from '@/ui/assistant';
import { SplitActionButton } from '@/ui/components';
import { registerSessionViews } from '@/ui/session';
import { AgenticAppShell } from '@/ui/shell';
import { registerSideGenView } from '@/ui/sidegen';
import {
    AppStore,
    AppStoreProvider,
    type AgenticUIServices,
    type SideGenRuntimeBridge,
    createMockBackgroundTasks,
    createMockSettings,
    createMockTraces,
    createMockUIServices,
} from '@/ui/store';
import { registerStudioViews } from '@/ui/studio';

interface MountedHarness {
    store: AppStore;
    shellContainer: HTMLDivElement;
    cleanup: () => void;
}

type ToolStepWithTelemetryFixture = AgentRunTrace['toolSteps'][number] & {
    roundIndex?: number;
    ttftMs?: number;
    responseModel?: string;
};

type AssistantRoundWithTelemetryFixture = NonNullable<AgentRunTrace['assistantRounds']>[number] & {
    ttftMs?: number;
    responseModel?: string;
};

type TraceWithTelemetryFixture = Omit<AgentRunTrace, 'toolSteps' | 'assistantRounds'> & {
    responseModel?: string;
    resumeSegments?: Array<{
        beforeStepIndex: number;
        resumedAt: number;
        reason: string;
        rolledBackLastRound?: boolean;
        rolledBackToolSummary?: string;
    }>;
    toolSteps: ToolStepWithTelemetryFixture[];
    assistantRounds?: AssistantRoundWithTelemetryFixture[];
};

function nextAnimationFrame(): Promise<void> {
    return new Promise((resolve) => {
        requestAnimationFrame(() => resolve());
    });
}

async function settleLayout(frames = 4): Promise<void> {
    for (let i = 0; i < frames; i += 1) {
        await nextAnimationFrame();
    }
}

function isElementVisible(el: Element | null): boolean {
    if (!el) {
        return false;
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && el.getClientRects().length > 0;
}

function getShellElements(): { dialog: HTMLDialogElement; shadowRoot: ShadowRoot } {
    const dialog = document.querySelector('dialog#agentic-app') as HTMLDialogElement | null;
    if (!dialog) {
        throw new Error('Expected <dialog id="agentic-app"> to be mounted');
    }
    const shadowHost = dialog.querySelector('[data-agentic-shadow-host="true"]') as HTMLDivElement | null;
    if (!shadowHost || !shadowHost.shadowRoot) {
        throw new Error('Expected open ShadowRoot inside <dialog id="agentic-app">');
    }
    return { dialog, shadowRoot: shadowHost.shadowRoot };
}

// Wave 2: remove once normalizeRegexRule preserves scope
function preserveRegexScopeOnStore(store: AppStore, seedSettings?: Settings): void {
    const scopeMap = new Map<string, string>();
    const capture = (settings: Settings) => {
        for (const [presetId, preset] of Object.entries(settings.presets)) {
            for (const rule of preset.regexRules) {
                const sc = (rule as { scope?: string }).scope;
                if (sc === 'main' || sc === 'workbench' || sc === 'sidegen') {
                    scopeMap.set(`${presetId}::${rule.id}`, sc);
                }
            }
        }
    };
    const restore = (settings: Settings) => {
        for (const [presetId, preset] of Object.entries(settings.presets)) {
            for (const rule of preset.regexRules) {
                const sc = scopeMap.get(`${presetId}::${rule.id}`);
                if (sc && !(rule as { scope?: string }).scope) {
                    (rule as { scope?: string }).scope = sc;
                }
            }
        }
    };

    const internalStore = store as unknown as {
        state: { settings: Settings };
        setState: (patch: { settings?: Settings }) => void;
    };
    const origSetState = internalStore.setState.bind(store);
    internalStore.setState = (patch) => {
        if (patch.settings) {
            restore(patch.settings);
        }
        origSetState(patch);
    };

    const origUpdate = store.updateSettings.bind(store);
    store.updateSettings = async (updater) =>
        origUpdate((prev) => {
            const next = updater(prev);
            capture(next);
            return next;
        });

    if (seedSettings) {
        capture(seedSettings);
        const nextSettings: Settings = { ...internalStore.state.settings };
        restore(nextSettings);
        origSetState({ settings: nextSettings });
    }
}

function createHarness(options: {
    initialTab?: ConsoleTabId;
    initialSettings?: Settings;
    initialTraces?: AgentRunTrace[];
    initialSideClues?: SideClueDoc[];
    initialSideSessions?: SideSessionInfo[];
    sideGenRuntime?: SideGenRuntimeBridge;
    services?: AgenticUIServices;
} = {}): MountedHarness {
    const unregisterAssistant = registerAssistantView();
    const unregisterSideGen = registerSideGenView();
    const unregisterSession = registerSessionViews();
    const unregisterStudio = registerStudioViews();

    const store = new AppStore({
        initialSettings: options.initialSettings ?? createMockSettings(),
        initialTraces: options.initialTraces ?? createMockTraces(),
        initialBackgroundTasks: createMockBackgroundTasks(),
        initialOpen: true,
        initialTab: options.initialTab ?? 'logs',
        initialSideClues: options.initialSideClues,
        initialSideSessions: options.initialSideSessions,
        sideGenRuntime: options.sideGenRuntime,
        services: options.services ?? createMockUIServices(),
    });
    preserveRegexScopeOnStore(store, options.initialSettings);

    const shellContainer = document.createElement('div');
    document.body.appendChild(shellContainer);

    render(
        <AppStoreProvider store={store}>
            <AgenticAppShell store={store} />
        </AppStoreProvider>,
        shellContainer,
    );

    return {
        store,
        shellContainer,
        cleanup: () => {
            render(null, shellContainer);
            shellContainer.remove();
            unregisterAssistant();
            unregisterSideGen();
            unregisterSession();
            unregisterStudio();
            store.dispose();
        },
    };
}

function assertTouchTargetsAndInputs(shadowRoot: ShadowRoot, label: string): void {
    const interactive = Array.from(
        shadowRoot.querySelectorAll('button, [role="switch"], [role="radio"]'),
    ).filter(isElementVisible);
    expect(interactive.length, `${label}: expected visible interactive controls`).toBeGreaterThan(0);
    for (const el of interactive) {
        const rect = el.getBoundingClientRect();
        const name = el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName;
        expect(rect.width, `${label}: "${name}" width >= 40px`).toBeGreaterThanOrEqual(40);
        expect(rect.height, `${label}: "${name}" height >= 40px`).toBeGreaterThanOrEqual(40);
    }

    const inputs = Array.from(
        shadowRoot.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]), select, textarea'),
    ).filter(isElementVisible);
    for (const el of inputs) {
        const fontSize = parseFloat(window.getComputedStyle(el).fontSize);
        const name = el.getAttribute('aria-label') || el.getAttribute('id') || el.tagName;
        expect(fontSize, `${label}: "${name}" fontSize >= 16px`).toBeGreaterThanOrEqual(16);
    }
}

function assertNoHorizontalOverflow(
    dialog: HTMLDialogElement,
    shadowRoot: ShadowRoot,
    label: string,
): void {
    expect(dialog.scrollWidth, `${label}: dialog overflow`).toBeLessThanOrEqual(dialog.clientWidth + 1);
    for (const selector of [
        '.ag-console',
        '.ag-main',
        '.ag-view-scroll',
        '.ag-split-detail',
        '.ag-stack-body',
    ]) {
        for (const el of Array.from(shadowRoot.querySelectorAll(selector))) {
            if (isElementVisible(el)) {
                expect(
                    el.scrollWidth,
                    `${label}: ${selector} overflow (${el.scrollWidth} > ${el.clientWidth})`,
                ).toBeLessThanOrEqual(el.clientWidth + 1);
            }
        }
    }
}

function setSearchInputValue(el: HTMLInputElement, value: string): void {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    descriptor?.set?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
}

describe('Console UI WP-4 (#1, #2, #11, #12, #13, #14-UI, #15, #19-UI, #20-UI)', () => {
    let harness: MountedHarness | null = null;

    beforeEach(async () => {
        await page.viewport(1280, 800);
    });

    afterEach(async () => {
        harness?.cleanup();
        harness = null;
        await page.viewport(1280, 800);
    });

    it('(#1) renders unified tinted surface + border on .ag-btn-danger in Dark & Light themes, solid modal confirm danger, and danger clear-logs button', async () => {
        for (const theme of ['dark', 'light'] as const) {
            harness?.cleanup();
            harness = null;

            const settings = createMockSettings();
            settings.themeMode = theme;

            harness = createHarness({
                initialTab: 'logs',
                initialSettings: settings,
                services: {
                    ...createMockUIServices(),
                    clearTraces: async () => undefined,
                },
            });
            await settleLayout(5);

            const { dialog, shadowRoot } = getShellElements();

            // 1. LogsView clear-logs button uses variant="danger" with tinted surface + visible border
            const clearLogsBtn = shadowRoot.querySelector(
                'button[aria-label="清空日志"]',
            ) as HTMLButtonElement | null;
            expect(clearLogsBtn, `${theme}: expected clear-logs button`).toBeTruthy();
            expect(clearLogsBtn!.classList.contains('ag-btn-danger')).toBe(true);

            const dangerStyle = window.getComputedStyle(clearLogsBtn!);
            expect(dangerStyle.backgroundColor, `${theme}: danger bg should not be transparent`).not.toBe(
                'rgba(0, 0, 0, 0)',
            );
            expect(dangerStyle.borderTopColor, `${theme}: danger border should not be transparent`).not.toBe(
                'rgba(0, 0, 0, 0)',
            );
            expect(dangerStyle.boxShadow, `${theme}: danger button should carry subtle elevation shadow`).not.toBe(
                'none',
            );

            // 2. Confirm modal footer danger button stays solid error with white text & transparent border
            harness.store.openModal({
                kind: 'confirm',
                title: '测试危险确认',
                message: '确认执行删除吗？',
                confirmLabel: '确认删除',
                tone: 'danger',
                onConfirm: () => {},
            });
            await settleLayout(4);

            const modalDangerBtn = shadowRoot.querySelector(
                '.ag-modal-footer .ag-btn-danger',
            ) as HTMLButtonElement | null;
            expect(modalDangerBtn, `${theme}: expected solid modal danger button`).toBeTruthy();
            const modalDangerStyle = window.getComputedStyle(modalDangerBtn!);
            expect(modalDangerStyle.color).toBe('rgb(255, 255, 255)');
            expect(modalDangerStyle.backgroundColor).not.toBe(dangerStyle.backgroundColor);

            harness.store.closeModal();
            await settleLayout(3);

            // 3. SplitActionButton with variant="danger" has matching border join & borderless dropdown danger items
            const splitMount = document.createElement('div');
            shadowRoot.querySelector('.ag-main')?.appendChild(splitMount);
            render(
                <SplitActionButton
                    label="删除操作"
                    variant="danger"
                    size="sm"
                    onClick={() => {}}
                    menuItems={[
                        {
                            id: 'hard_delete',
                            label: '彻底删除',
                            tone: 'danger',
                            onClick: () => {},
                        },
                    ]}
                />,
                splitMount,
            );
            await settleLayout(3);

            const caretBtn = splitMount.querySelector('.ag-split-btn-caret.ag-btn-danger') as HTMLButtonElement | null;
            expect(caretBtn, `${theme}: expected danger split caret`).toBeTruthy();
            const caretStyle = window.getComputedStyle(caretBtn!);
            expect(caretStyle.borderLeftWidth).toBe('1px');
            expect(caretStyle.borderLeftColor).not.toBe('rgba(0, 0, 0, 0)');

            caretBtn!.click();
            await settleLayout(3);
            const menuDangerItem = splitMount.querySelector(
                '.ag-split-menu-item-danger',
            ) as HTMLButtonElement | null;
            expect(menuDangerItem, `${theme}: expected danger split menu item`).toBeTruthy();
            const menuDangerStyle = window.getComputedStyle(menuDangerItem!);
            expect(menuDangerStyle.borderTopStyle).toBe('none');
            expect(menuDangerStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)');

            render(null, splitMount);
            splitMount.remove();

            assertTouchTargetsAndInputs(shadowRoot, `${theme}:#1:desktop`);
            assertNoHorizontalOverflow(dialog, shadowRoot, `${theme}:#1:desktop`);
        }

        // Also check 390x844 mobile viewport
        await page.viewport(390, 844);
        await settleLayout(4);
        const { dialog, shadowRoot } = getShellElements();
        assertTouchTargetsAndInputs(shadowRoot, 'mobile:#1');
        assertNoHorizontalOverflow(dialog, shadowRoot, 'mobile:#1');
    });

    it('(#2) supports mobile LogsView single-click sub-directory toggle, 320ms double-tap and dblclick detail open, while keeping desktop single-click', async () => {
        const now = Date.now();
        const traces: AgentRunTrace[] = [
            {
                runId: 'run_mobile_a',
                target: { messageId: 10, swipeId: 0 },
                phase: 'main_turn',
                agentProfileId: 'main',
                agentName: '主叙事 Agent',
                connectionId: 'conn_1',
                model: 'claude-sonnet',
                status: 'completed',
                startedAt: now - 4000,
                endedAt: now - 1000,
                durationMs: 3000,
                usage: { inputTokens: 1200, cachedTokens: 600, outputTokens: 200, cacheHitRate: 0.5 },
                toolSteps: [
                    {
                        stepIndex: 0,
                        toolCallId: 'call_a1',
                        toolName: 'read_file',
                        args: { path: '/lorebooks/a.md' },
                        result: 'ok_a',
                        ok: true,
                        durationMs: 12,
                        startedAt: now - 3500,
                    },
                    {
                        stepIndex: 1,
                        toolCallId: 'call_a2',
                        toolName: 'search_files',
                        args: { query: '银莲花' },
                        result: 'ok_b',
                        ok: true,
                        durationMs: 18,
                        startedAt: now - 3000,
                    },
                ],
            },
            {
                runId: 'run_mobile_b',
                target: { messageId: 9, swipeId: 0 },
                phase: 'after_turn',
                agentProfileId: 'ag_vars',
                agentName: '变量管家',
                connectionId: 'conn_1',
                model: 'gemini-flash',
                status: 'completed',
                startedAt: now - 9000,
                endedAt: now - 8000,
                durationMs: 1000,
                usage: { inputTokens: 400, cachedTokens: 200, outputTokens: 50, cacheHitRate: 0.5 },
                toolSteps: [],
            },
        ];

        // 1. Mobile (390x844)
        await page.viewport(390, 844);
        harness = createHarness({ initialTab: 'logs', initialTraces: traces });
        await settleLayout(5);

        const { dialog, shadowRoot } = getShellElements();
        const runABtn = shadowRoot.querySelector('[data-log-run-item="run_mobile_a"]') as HTMLButtonElement;
        const runBBtn = shadowRoot.querySelector('[data-log-run-item="run_mobile_b"]') as HTMLButtonElement;
        expect(runABtn).toBeTruthy();
        expect(runBBtn).toBeTruthy();

        // Single click run A -> expands tool steps, highlights run A, does NOT open detail pane
        runABtn.click();
        await settleLayout(4);
        expect(shadowRoot.querySelector('.ag-stack-back-btn')).toBeNull();
        expect(runABtn.getAttribute('aria-expanded')).toBe('true');
        expect(runABtn.classList.contains('ag-list-item-active')).toBe(true);
        expect(shadowRoot.querySelector('[data-log-steps-list="run_mobile_a"]')).toBeTruthy();

        // Wait > 320ms and single click run A again -> collapses sub-directory, STILL does NOT open detail
        await new Promise((resolve) => setTimeout(resolve, 360));
        runABtn.click();
        await settleLayout(4);
        expect(shadowRoot.querySelector('.ag-stack-back-btn')).toBeNull();
        expect(runABtn.getAttribute('aria-expanded')).toBe('false');
        expect(shadowRoot.querySelector('[data-log-steps-list="run_mobile_a"]')).toBeNull();

        // Wait > 320ms, then two fast taps within 320ms (simulated touch double-tap without dblclick) -> opens detail
        await new Promise((resolve) => setTimeout(resolve, 360));
        runABtn.click();
        await new Promise((resolve) => setTimeout(resolve, 80));
        runABtn.click();
        await settleLayout(4);
        const backBtn1 = shadowRoot.querySelector('.ag-stack-back-btn') as HTMLButtonElement | null;
        expect(backBtn1).toBeTruthy();
        assertTouchTargetsAndInputs(shadowRoot, 'mobile:#2:dbltap-detail');
        assertNoHorizontalOverflow(dialog, shadowRoot, 'mobile:#2:dbltap-detail');

        // Go back, test synthetic dblclick on run B (0 steps) -> opens detail top
        backBtn1!.click();
        await settleLayout(4);
        const runBBtn2 = shadowRoot.querySelector('[data-log-run-item="run_mobile_b"]') as HTMLButtonElement;
        runBBtn2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, composed: true }));
        await settleLayout(4);
        const backBtn2 = shadowRoot.querySelector('.ag-stack-back-btn') as HTMLButtonElement | null;
        expect(backBtn2).toBeTruthy();
        expect(shadowRoot.textContent).toContain('变量管家');

        // Go back, single tap run A to expand and click sub-step #2 -> opens detail directly
        backBtn2!.click();
        await settleLayout(4);
        await new Promise((resolve) => setTimeout(resolve, 360));
        const runABtn3 = shadowRoot.querySelector('[data-log-run-item="run_mobile_a"]') as HTMLButtonElement;
        if (runABtn3.getAttribute('aria-expanded') !== 'true') {
            runABtn3.click();
            await settleLayout(4);
        }
        const step2Btn = shadowRoot.querySelector(
            '[data-log-steps-list="run_mobile_a"] [data-log-step-index="1"]',
        ) as HTMLButtonElement;
        expect(step2Btn).toBeTruthy();
        step2Btn.click();
        await settleLayout(4);
        expect(shadowRoot.querySelector('.ag-stack-back-btn')).toBeTruthy();
        expect(
            shadowRoot.querySelector('[data-log-step-card][data-log-step-index="1"]')?.getAttribute('data-focused'),
        ).toBe('true');

        // 2. Desktop (1280x800) preserves single-click selection & detail sync
        harness.cleanup();
        harness = null;
        await page.viewport(1280, 800);
        harness = createHarness({ initialTab: 'logs', initialTraces: traces });
        await settleLayout(5);
        const desktopShadow = getShellElements().shadowRoot;
        const desktopRunB = desktopShadow.querySelector('[data-log-run-item="run_mobile_b"]') as HTMLButtonElement;
        desktopRunB.click();
        await settleLayout(4);
        expect(desktopShadow.querySelector('.ag-split-detail')?.textContent).toContain('变量管家');
    });

    it('(#11) disables HTML5 drag and hides .ag-drag-handle on mobile PromptsView so 460ms long-press opens ContextMenu reliably', async () => {
        // 1. Desktop (1280x800): draggable=true and drag handle visible
        await page.viewport(1280, 800);
        harness = createHarness({ initialTab: 'prompts' });
        await settleLayout(5);

        const desktopShadow = getShellElements().shadowRoot;
        const desktopRow = desktopShadow.querySelector('[data-prompt-block-id]') as HTMLElement | null;
        expect(desktopRow).toBeTruthy();
        expect(desktopRow!.draggable).toBe(true);
        const desktopHandle = desktopRow!.querySelector('.ag-drag-handle') as HTMLElement | null;
        expect(desktopHandle).toBeTruthy();
        expect(isElementVisible(desktopHandle)).toBe(true);

        harness.cleanup();
        harness = null;

        // 2. Mobile (390x844): draggable=false, .ag-drag-handle hidden, 460ms long-press opens ContextMenu
        await page.viewport(390, 844);
        harness = createHarness({ initialTab: 'prompts' });
        await settleLayout(5);

        const { dialog, shadowRoot } = getShellElements();
        const mobileRow = shadowRoot.querySelector('[data-prompt-block-id]') as HTMLElement | null;
        expect(mobileRow).toBeTruthy();
        expect(mobileRow!.draggable).toBe(false);
        expect(mobileRow!.getAttribute('draggable')).toBe('false');
        const mobileHandle = mobileRow!.querySelector('.ag-drag-handle') as HTMLElement | null;
        expect(isElementVisible(mobileHandle)).toBe(false);

        const rect = mobileRow!.getBoundingClientRect();
        mobileRow!.dispatchEvent(
            new PointerEvent('pointerdown', {
                bubbles: true,
                composed: true,
                pointerType: 'touch',
                pointerId: 1,
                isPrimary: true,
                clientX: rect.left + 80,
                clientY: rect.top + 20,
            }),
        );
        await new Promise((resolve) => setTimeout(resolve, 520));
        await settleLayout(4);

        const ctxMenu = shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        expect(ctxMenu, 'mobile: 460ms long-press should open prompt block ContextMenu').toBeTruthy();
        expect(ctxMenu!.textContent).toContain('编辑提示词');
        expect(ctxMenu!.textContent).toContain('删除提示词');

        mobileRow!.dispatchEvent(
            new PointerEvent('pointerup', {
                bubbles: true,
                composed: true,
                pointerType: 'touch',
                pointerId: 1,
                isPrimary: true,
                clientX: rect.left + 80,
                clientY: rect.top + 20,
            }),
        );
        await settleLayout(3);

        assertTouchTargetsAndInputs(shadowRoot, 'mobile:#11:ctx-menu');
        assertNoHorizontalOverflow(dialog, shadowRoot, 'mobile:#11:ctx-menu');
    });

    it('(#12) defaults LogStepCards and PromptBlockCards to collapsed, supports expand/collapse all, and auto-expands on directory click across desktop and mobile', async () => {
        // Part A: LogsView LogStepCard collapse/expand & directory auto-expand
        const now = Date.now();
        const logsTraces: AgentRunTrace[] = [
            {
                runId: 'run_collapse_1',
                target: { messageId: 12, swipeId: 0 },
                phase: 'main_turn',
                agentProfileId: 'main',
                agentName: 'Main Narrative',
                connectionId: 'conn_1',
                model: 'claude-sonnet',
                status: 'completed',
                startedAt: now - 5000,
                endedAt: now - 1000,
                durationMs: 4000,
                usage: { inputTokens: 2000, cachedTokens: 1500, outputTokens: 200, cacheHitRate: 0.75 },
                toolSteps: [
                    {
                        stepIndex: 0,
                        toolCallId: 'call_c1',
                        toolName: 'read_file',
                        args: { path: '/lorebooks/a.md' },
                        result: 'result_alpha',
                        ok: true,
                        durationMs: 12,
                        startedAt: now - 4000,
                    },
                    {
                        stepIndex: 1,
                        toolCallId: 'call_c2',
                        toolName: 'write_file',
                        args: { path: '/output.md' },
                        result: 'result_beta',
                        ok: true,
                        durationMs: 25,
                        startedAt: now - 3000,
                    },
                ],
            },
        ];

        await page.viewport(1280, 800);
        harness = createHarness({ initialTab: 'logs', initialTraces: logsTraces });
        await settleLayout(5);
        let { dialog, shadowRoot } = getShellElements();

        // All LogStepCards default to collapsed
        const initialCards = Array.from(shadowRoot.querySelectorAll('[data-log-step-card]'));
        expect(initialCards).toHaveLength(2);
        expect(initialCards.every((el) => el.getAttribute('data-expanded') === 'false')).toBe(true);
        expect(shadowRoot.textContent).not.toContain('result_alpha');

        // Expand all -> both bodies visible; Collapse all -> hidden again
        const expandAllLogsBtn = Array.from(shadowRoot.querySelectorAll('button')).find(
            (b) => b.textContent?.trim() === '全部展开',
        ) as HTMLButtonElement;
        const collapseAllLogsBtn = Array.from(shadowRoot.querySelectorAll('button')).find(
            (b) => b.textContent?.trim() === '全部折叠',
        ) as HTMLButtonElement;
        expect(expandAllLogsBtn).toBeTruthy();
        expect(collapseAllLogsBtn).toBeTruthy();

        expandAllLogsBtn.click();
        await settleLayout(3);
        expect(shadowRoot.textContent).toContain('result_alpha');
        expect(shadowRoot.textContent).toContain('result_beta');

        collapseAllLogsBtn.click();
        await settleLayout(3);
        expect(shadowRoot.textContent).not.toContain('result_alpha');

        // Expand left directory & click step #2 -> auto-expands step #2 card!
        const runBtn = shadowRoot.querySelector('[data-log-run-item="run_collapse_1"]') as HTMLButtonElement;
        runBtn.click();
        await settleLayout(3);
        const step2DirBtn = shadowRoot.querySelector(
            '[data-log-steps-list="run_collapse_1"] [data-log-step-index="1"]',
        ) as HTMLButtonElement;
        step2DirBtn.click();
        await settleLayout(4);
        const step2Card = shadowRoot.querySelector('[data-log-step-card][data-log-step-index="1"]') as HTMLElement;
        expect(step2Card.getAttribute('data-expanded')).toBe('true');
        expect(step2Card.textContent).toContain('result_beta');
        expect(
            shadowRoot.querySelector('[data-log-step-card][data-log-step-index="0"]')?.getAttribute('data-expanded'),
        ).toBe('false');

        assertTouchTargetsAndInputs(shadowRoot, 'desktop:#12:logs');
        assertNoHorizontalOverflow(dialog, shadowRoot, 'desktop:#12:logs');

        harness.cleanup();
        harness = null;

        // Part B: AgentsView PromptBlockCard collapse/expand, new block auto-expand & left sub-directory jump
        for (const vp of [
            { label: 'desktop', width: 1280, height: 800, isMobile: false },
            { label: 'mobile', width: 390, height: 844, isMobile: true },
        ]) {
            harness?.cleanup();
            harness = null;
            await page.viewport(vp.width, vp.height);
            harness = createHarness({ initialTab: 'agents' });
            await settleLayout(5);
            ({ dialog, shadowRoot } = getShellElements());

            const mainAgentBtn = shadowRoot.querySelector('[data-agent-id="main"]') as HTMLButtonElement;
            expect(mainAgentBtn, `${vp.label}: expected main agent item`).toBeTruthy();

            if (vp.isMobile) {
                // Single click toggles sub-directory without opening detail
                mainAgentBtn.click();
                await settleLayout(4);
                expect(shadowRoot.querySelector('.ag-stack-back-btn')).toBeNull();
                expect(mainAgentBtn.getAttribute('aria-expanded')).toBe('true');
                expect(shadowRoot.querySelector('[data-agent-blocks-list="main"]')).toBeTruthy();

                // Click 2nd prompt block in sub-directory -> pushes detail stack & auto-expands block #2
                const block2DirBtn = shadowRoot.querySelector(
                    '[data-agent-blocks-list="main"] [data-agent-block-index="1"]',
                ) as HTMLButtonElement;
                expect(block2DirBtn).toBeTruthy();
                block2DirBtn.click();
                await settleLayout(4);

                expect(shadowRoot.querySelector('.ag-stack-back-btn')).toBeTruthy();
                const cards = Array.from(shadowRoot.querySelectorAll('[data-agent-prompt-block-id]'));
                expect(cards[0].getAttribute('data-expanded')).toBe('false');
                expect(cards[1].getAttribute('data-expanded')).toBe('true');
                expect(cards[1].getAttribute('data-focused')).toBe('true');

                // Go back and verify dblclick opens detail top with blocks still collapsed/preserved
                (shadowRoot.querySelector('.ag-stack-back-btn') as HTMLButtonElement).click();
                await settleLayout(4);
                (shadowRoot.querySelector('[data-agent-id="main"]') as HTMLButtonElement).dispatchEvent(
                    new MouseEvent('dblclick', { bubbles: true, composed: true }),
                );
                await settleLayout(4);
                expect(shadowRoot.querySelector('.ag-stack-back-btn')).toBeTruthy();
            } else {
                // All PromptBlockCards start collapsed on desktop
                const cards = Array.from(shadowRoot.querySelectorAll('[data-agent-prompt-block-id]'));
                expect(cards.length).toBeGreaterThanOrEqual(2);
                expect(cards.every((c) => c.getAttribute('data-expanded') === 'false')).toBe(true);
                expect(shadowRoot.querySelector('select[aria-label="积木角色"]')).toBeNull();

                // Expand left sub-directory & click block #2 -> auto-expands block #2
                mainAgentBtn.click();
                await settleLayout(4);
                const block2DirBtn = shadowRoot.querySelector(
                    '[data-agent-blocks-list="main"] [data-agent-block-index="1"]',
                ) as HTMLButtonElement;
                expect(block2DirBtn).toBeTruthy();
                block2DirBtn.click();
                await settleLayout(4);
                const updatedCards = Array.from(shadowRoot.querySelectorAll('[data-agent-prompt-block-id]'));
                expect(updatedCards[0].getAttribute('data-expanded')).toBe('false');
                expect(updatedCards[1].getAttribute('data-expanded')).toBe('true');
            }

            // Expand all -> Collapse all -> Add new block auto-expands
            const expandAllBtn = Array.from(shadowRoot.querySelectorAll('button')).find(
                (b) => b.textContent?.trim() === '全部展开',
            ) as HTMLButtonElement;
            const collapseAllBtn = Array.from(shadowRoot.querySelectorAll('button')).find(
                (b) => b.textContent?.trim() === '全部折叠',
            ) as HTMLButtonElement;
            const addBlockBtn = Array.from(shadowRoot.querySelectorAll('button')).find(
                (b) => b.textContent?.includes('新增积木'),
            ) as HTMLButtonElement;

            expandAllBtn.click();
            await settleLayout(3);
            expect(
                Array.from(shadowRoot.querySelectorAll('[data-agent-prompt-block-id]')).every(
                    (c) => c.getAttribute('data-expanded') === 'true',
                ),
            ).toBe(true);

            collapseAllBtn.click();
            await settleLayout(3);
            expect(
                Array.from(shadowRoot.querySelectorAll('[data-agent-prompt-block-id]')).every(
                    (c) => c.getAttribute('data-expanded') === 'false',
                ),
            ).toBe(true);

            addBlockBtn.click();
            await settleLayout(4);
            const afterAddCards = Array.from(shadowRoot.querySelectorAll('[data-agent-prompt-block-id]'));
            expect(afterAddCards[afterAddCards.length - 1].getAttribute('data-expanded')).toBe('true');

            assertTouchTargetsAndInputs(shadowRoot, `${vp.label}:#12:agents`);
            assertNoHorizontalOverflow(dialog, shadowRoot, `${vp.label}:#12:agents`);
        }
    });

    it('(#13 + #13b) hides search inputs behind a 40x40 toggle button across all 8 console views, filters accurately, preserves original indices, and collapses via clear/Esc', async () => {
        const mockClues: SideClueDoc[] = [
            {
                path: '/side/alpha.md',
                meta: {
                    id: 'c1',
                    title: '银莲花密信',
                    delivery: 'radar_hint',
                    status: 'dormant',
                    keywords: ['银莲花'],
                    summary: '来自听竹小筑的线索',
                    anchor: '1#0',
                    createdAt: 1700000000000,
                    updatedAt: 1700000000000,
                },
                body: '午夜钟响后于东廊交接。',
                contentHash: 'h1',
            },
            {
                path: '/side/beta.md',
                meta: {
                    id: 'c2',
                    title: '港务日志',
                    delivery: 'vfs_only',
                    status: 'dormant',
                    keywords: ['码头'],
                    summary: '船只进出登记',
                    anchor: '2#0',
                    createdAt: 1700000000000,
                    updatedAt: 1700000000000,
                },
                body: '黑帆货轮延迟靠岸。',
                contentHash: 'h2',
            },
        ];
        const mockSessions: SideSessionInfo[] = [
            {
                id: 'side_lin',
                title: '林晚暗线联络',
                scope: 'branch',
                systemPrompt: '保持隐秘',
                connectionId: 'inherit',
                watermark: { high: 24000, low: 12000 },
                autoBridge: {
                    path: '/side/alpha.md',
                    delivery: 'radar_hint',
                    keywords: ['灯塔'],
                    title: '林晚联络',
                    mode: 'append',
                },
                anchor: { messageId: 1, swipeId: 0 },
                turns: 1,
                estimatedTokens: 320,
                createdAt: 1700000000000,
                updatedAt: 1700000000000,
            },
            {
                id: 'side_tavern',
                title: '酒馆情报线',
                scope: 'chat',
                systemPrompt: '收集流言',
                connectionId: 'inherit',
                watermark: { high: 24000, low: 12000 },
                anchor: { messageId: 2, swipeId: 0 },
                turns: 2,
                estimatedTokens: 540,
                createdAt: 1700000000000,
                updatedAt: 1700000000000,
            },
        ];

        const viewCases: Array<{
            tab: ConsoleTabId;
            subTabSelector?: string;
            query: string;
            expectedMatchSelector: string;
            expectedCountAfterFilter: number;
            extraAssert?: (shadowRoot: ShadowRoot) => void;
        }> = [
            {
                tab: 'sidegen',
                query: '银莲花',
                expectedMatchSelector: '[data-clue-path]',
                expectedCountAfterFilter: 1,
            },
            {
                tab: 'sidegen',
                subTabSelector: '[data-sidegen-subtab="sessions"]',
                query: '灯塔',
                expectedMatchSelector: '[data-side-session-id]',
                expectedCountAfterFilter: 1,
            },
            {
                tab: 'prompts',
                query: 'Tail',
                expectedMatchSelector: '[data-prompt-block-id]',
                expectedCountAfterFilter: 1,
                extraAssert: (sr) => {
                    const row = sr.querySelector('[data-prompt-block-id]') as HTMLElement;
                    // Original array index (#2 or higher) preserved & drag disabled while filtered
                    expect(row.draggable).toBe(false);
                    expect(row.textContent).toMatch(/#[2-9]/);
                },
            },
            {
                tab: 'agents',
                query: 'patch_variables',
                expectedMatchSelector: '[data-agent-id]',
                expectedCountAfterFilter: 1,
            },
            {
                tab: 'pipeline',
                query: '大纲',
                expectedMatchSelector: '[data-pipeline-rule-id]',
                expectedCountAfterFilter: 1,
            },
            {
                tab: 'tools',
                query: 'read_variables',
                expectedMatchSelector: '[data-tool-item-key]',
                expectedCountAfterFilter: 1,
            },
            {
                tab: 'regex',
                query: 'status',
                expectedMatchSelector: '[data-regex-rule-id]',
                expectedCountAfterFilter: 1,
                extraAssert: (sr) => {
                    const row = sr.querySelector('[data-regex-rule-id]') as HTMLElement;
                    expect(row.textContent).toMatch(/#[1-9]/);
                },
            },
            {
                tab: 'wi',
                query: '银莲花',
                expectedMatchSelector: '[data-wi-vfs-path]',
                expectedCountAfterFilter: 1,
            },
            {
                tab: 'connections',
                query: 'gemini',
                expectedMatchSelector: '[data-connection-id]',
                expectedCountAfterFilter: 1,
            },
        ];

        for (const vp of [
            { label: 'desktop', width: 1280, height: 800 },
            { label: 'mobile', width: 390, height: 844 },
        ]) {
            await page.viewport(vp.width, vp.height);

            for (const c of viewCases) {
                harness?.cleanup();
                harness = null;

                const settings = createMockSettings();
                // Ensure PromptsView has a distinguishable 2nd block containing 'Tail' & RegexView has a 2nd rule containing 'status'
                const preset = settings.presets[settings.currentPresetId];
                preset.agents[preset.mainAgentId].promptBlocks = [
                    {
                        id: 'p_alpha',
                        name: '开场设定 Prefix',
                        role: 'system',
                        placement: 'prefix',
                        content: 'Alpha world rules',
                        enabled: true,
                    },
                    {
                        id: 'p_tail_unique',
                        name: '末尾提醒 Tail',
                        role: 'user',
                        placement: 'tail',
                        content: 'Unique tail reminder',
                        enabled: true,
                    },
                ];
                preset.regexRules = [
                    {
                        id: 'rx_1',
                        name: '清理思考标签',
                        pattern: '/<think>[\\s\\S]*?<\\/think>/g',
                        replace: '',
                        stage: 'display',
                        applyToUser: false,
                        applyToAssistant: true,
                        enabled: true,
                    },
                    {
                        id: 'rx_2',
                        name: '清理状态注释',
                        pattern: '/<!-- status:[\\s\\S]*?-->/g',
                        replace: '',
                        stage: 'display',
                        applyToUser: false,
                        applyToAssistant: true,
                        enabled: true,
                    },
                ];

                harness = createHarness({
                    initialTab: c.tab,
                    initialSettings: settings,
                    initialSideClues: mockClues,
                    initialSideSessions: mockSessions,
                });
                await settleLayout(6);

                const { dialog, shadowRoot } = getShellElements();
                if (c.subTabSelector) {
                    (shadowRoot.querySelector(c.subTabSelector) as HTMLButtonElement).click();
                    await settleLayout(5);
                }

                // 1. Default collapsed: ONLY 40x40 toggle button, NO search input rendered
                const toggleBtn = shadowRoot.querySelector('[data-search-toggle="true"]') as HTMLButtonElement | null;
                expect(toggleBtn, `${vp.label}:${c.tab}: expected search toggle button`).toBeTruthy();
                const toggleRect = toggleBtn!.getBoundingClientRect();
                expect(toggleRect.width).toBeGreaterThanOrEqual(40);
                expect(toggleRect.height).toBeGreaterThanOrEqual(40);
                expect(shadowRoot.querySelector('.ag-search-bar-input')).toBeNull();

                // 2. Click toggle -> input mounts (>= 16px), auto-focuses, clear × button present
                toggleBtn!.click();
                await settleLayout(4);
                const input = shadowRoot.querySelector('.ag-search-bar-input') as HTMLInputElement | null;
                const clearBtn = shadowRoot.querySelector('[data-search-clear="true"]') as HTMLButtonElement | null;
                expect(input, `${vp.label}:${c.tab}: expected search input after click`).toBeTruthy();
                expect(clearBtn, `${vp.label}:${c.tab}: expected clear × button`).toBeTruthy();
                expect(parseFloat(window.getComputedStyle(input!).fontSize)).toBeGreaterThanOrEqual(16);

                // 3. Filter items accurately
                setSearchInputValue(input!, c.query);
                await settleLayout(4);
                const matched = shadowRoot.querySelectorAll(c.expectedMatchSelector);
                expect(
                    matched.length,
                    `${vp.label}:${c.tab}: expected ${c.expectedCountAfterFilter} matches for "${c.query}"`,
                ).toBe(c.expectedCountAfterFilter);
                c.extraAssert?.(shadowRoot);

                assertTouchTargetsAndInputs(shadowRoot, `${vp.label}:#13:${c.tab}`);
                assertNoHorizontalOverflow(dialog, shadowRoot, `${vp.label}:#13:${c.tab}`);

                // 4. Press Escape once -> clears query; press Escape when empty -> collapses back to toggle button (dialog stays open!)
                input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
                await settleLayout(3);
                expect(input!.value).toBe('');
                input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
                await settleLayout(3);
                expect(shadowRoot.querySelector('.ag-search-bar-input')).toBeNull();
                expect(dialog.open).toBe(true);

                // 5. Re-open & click × -> collapses back cleanly
                (shadowRoot.querySelector('[data-search-toggle="true"]') as HTMLButtonElement).click();
                await settleLayout(3);
                const input2 = shadowRoot.querySelector('.ag-search-bar-input') as HTMLInputElement;
                setSearchInputValue(input2, c.query);
                await settleLayout(3);
                (shadowRoot.querySelector('[data-search-clear="true"]') as HTMLButtonElement).click();
                await settleLayout(3);
                expect(shadowRoot.querySelector('.ag-search-bar-input')).toBeNull();
            }
        }
    }, 30000);

    it('(#14-UI) provides single-select RegexScope dropdown in RegexView and filters sandbox chain by matching scope across desktop and mobile', async () => {
        for (const vp of [
            { label: 'desktop', width: 1280, height: 800, isMobile: false },
            { label: 'mobile', width: 390, height: 844, isMobile: true },
        ]) {
            harness?.cleanup();
            harness = null;
            await page.viewport(vp.width, vp.height);

            const settings = createMockSettings();
            const preset = settings.presets[settings.currentPresetId];
            preset.regexRules = [
                {
                    id: 'rx_main',
                    name: '主线替换',
                    pattern: '/ALPHA/g',
                    replace: 'MAIN_HIT',
                    stage: 'display',
                    scope: 'main',
                    applyToUser: false,
                    applyToAssistant: true,
                    enabled: true,
                } as (typeof preset.regexRules)[number],
                {
                    id: 'rx_sidegen',
                    name: '支线替换',
                    pattern: '/BETA/g',
                    replace: 'SIDEGEN_HIT',
                    stage: 'display',
                    scope: 'sidegen',
                    applyToUser: false,
                    applyToAssistant: true,
                    enabled: true,
                } as (typeof preset.regexRules)[number],
            ];

            harness = createHarness({ initialTab: 'regex', initialSettings: settings });
            await settleLayout(5);
            const { dialog, shadowRoot } = getShellElements();

            if (vp.isMobile) {
                (shadowRoot.querySelector('[data-regex-rule-id="rx_main"]') as HTMLButtonElement).click();
                await settleLayout(4);
            }

            // 1. Single-select <SelectInput> for 生效场景 (NO multi-select checkboxes!)
            const scopeSelect = shadowRoot.querySelector('#regex-scope-select') as HTMLSelectElement | null;
            expect(scopeSelect, `${vp.label}: expected #regex-scope-select`).toBeTruthy();
            expect(Array.from(scopeSelect!.options).map((o) => o.value)).toEqual([
                'main',
                'workbench',
                'sidegen',
            ]);
            expect(scopeSelect!.value).toBe('main');
            expect(shadowRoot.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

            // 2. Test sandbox stage_pipeline filters strictly by matching scope
            const sampleInput = shadowRoot.querySelector('#regex-sample-input') as HTMLTextAreaElement;
            const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
            descriptor?.set?.call(sampleInput, 'ALPHA and BETA');
            sampleInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));

            const pipelineRadio = Array.from(shadowRoot.querySelectorAll('button[role="radio"]')).find(
                (el) => el.textContent?.trim() === '同阶段串联',
            ) as HTMLButtonElement;
            pipelineRadio.click();
            await settleLayout(4);

            // Under scope=main: ONLY ALPHA is replaced, BETA stays untouched
            let preBlocks = Array.from(shadowRoot.querySelectorAll('pre.ag-pre'));
            expect(preBlocks[preBlocks.length - 1].textContent).toBe('MAIN_HIT and BETA');

            // Switch test scope dropdown to sidegen -> ONLY BETA is replaced, ALPHA stays untouched!
            const previewScopeSelect = shadowRoot.querySelector(
                '#regex-preview-scope-select',
            ) as HTMLSelectElement;
            expect(previewScopeSelect).toBeTruthy();
            previewScopeSelect.value = 'sidegen';
            previewScopeSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            await settleLayout(4);
            preBlocks = Array.from(shadowRoot.querySelectorAll('pre.ag-pre'));
            expect(preBlocks[preBlocks.length - 1].textContent).toBe('ALPHA and SIDEGEN_HIT');

            // 3. Change rule's 生效场景 to workbench -> persists to store
            scopeSelect!.value = 'workbench';
            scopeSelect!.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            await settleLayout(4);
            const savedRule = harness.store.getSnapshot().settings.presets[
                harness.store.getSnapshot().settings.currentPresetId
            ].regexRules[0] as { scope?: string };
            expect(savedRule.scope).toBe('workbench');

            assertTouchTargetsAndInputs(shadowRoot, `${vp.label}:#14-UI:regex`);
            assertNoHorizontalOverflow(dialog, shadowRoot, `${vp.label}:#14-UI:regex`);
        }
    });

    it('(#15) renders WIRouterView directly as a single view with no duplicate preset_files sub-tab across desktop and mobile', async () => {
        for (const vp of [
            { label: 'desktop', width: 1280, height: 800 },
            { label: 'mobile', width: 390, height: 844 },
        ]) {
            harness?.cleanup();
            harness = null;
            await page.viewport(vp.width, vp.height);

            harness = createHarness({ initialTab: 'wi' });
            await settleLayout(5);
            const { dialog, shadowRoot } = getShellElements();

            expect(
                shadowRoot.querySelector('[role="radiogroup"][aria-label="世界书分类子视图"]'),
                `${vp.label}: duplicate WI sub-tab switch must be removed`,
            ).toBeNull();
            expect(shadowRoot.textContent).not.toContain('预设随附文件');
            expect(shadowRoot.querySelectorAll('[data-wi-vfs-path]').length).toBeGreaterThan(0);

            assertTouchTargetsAndInputs(shadowRoot, `${vp.label}:#15:wi`);
            assertNoHorizontalOverflow(dialog, shadowRoot, `${vp.label}:#15:wi`);
        }
    });

    it('(#19-UI) renders per-step, round-interlude, header, and finish-block TTFT and actual responseModel with diff tooltip across desktop and mobile', async () => {
        const now = Date.now();
        const telemetryTrace: TraceWithTelemetryFixture = {
            runId: 'run_telemetry_19',
            target: { messageId: 19, swipeId: 0 },
            phase: 'main_turn',
            agentProfileId: 'main_agent',
            agentName: '主控智能体',
            connectionId: 'conn_primary',
            model: 'claude-sonnet-4-alias',
            responseModel: 'claude-sonnet-4-20250514',
            status: 'completed',
            startedAt: now - 4200,
            endedAt: now,
            durationMs: 4200,
            usage: { inputTokens: 2100, cachedTokens: 1600, outputTokens: 320, totalTokens: 2420 },
            assistantRounds: [
                {
                    roundIndex: 0,
                    beforeStepIndex: 0,
                    reasoning: '先读取角色状态文件，确认当前好感与装备。',
                    responseModel: 'claude-sonnet-4-20250514',
                    ttftMs: 480,
                    timestamp: now - 3800,
                },
                {
                    roundIndex: 1,
                    beforeStepIndex: 2,
                    isFinishTurn: true,
                    responseModel: 'claude-sonnet-4-20250514-final',
                    ttftMs: 1250,
                    timestamp: now - 100,
                },
            ],
            toolSteps: [
                {
                    stepIndex: 0,
                    roundIndex: 0,
                    toolCallId: 'call_tel_0',
                    toolName: 'read_file',
                    args: { path: '/state.json' },
                    result: '{"ok":true}',
                    ok: true,
                    durationMs: 65,
                    startedAt: now - 3500,
                    ttftMs: 480,
                    responseModel: 'claude-sonnet-4-20250514',
                },
                {
                    stepIndex: 1,
                    roundIndex: 0,
                    toolCallId: 'call_tel_1',
                    toolName: 'write_file',
                    args: { path: '/notes.md', content: 'updated' },
                    result: '{"written":true}',
                    ok: true,
                    durationMs: 42,
                    startedAt: now - 3200,
                    // Exercises fallback from roundIndex -> assistantRounds[0]
                },
            ],
            // Deliberately no assistantSummary to prove empty-summary isFinishTurn still renders finish block!
        };

        for (const vp of [
            { label: 'desktop', width: 1280, height: 800, isMobile: false },
            { label: 'mobile', width: 390, height: 844, isMobile: true },
        ]) {
            harness?.cleanup();
            harness = null;
            await page.viewport(vp.width, vp.height);

            harness = createHarness({ initialTab: 'logs', initialTraces: [telemetryTrace] });
            await settleLayout(5);
            const { dialog, shadowRoot } = getShellElements();

            if (vp.isMobile) {
                const runBtn = shadowRoot.querySelector(
                    '[data-log-run-item="run_telemetry_19"]',
                ) as HTMLButtonElement;
                runBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, composed: true }));
                await settleLayout(4);
            }

            // 1. Header Card actual responseModel + diff tooltip + TTFT
            const headerModel = shadowRoot.querySelector('[data-log-header-response-model]') as HTMLElement | null;
            expect(headerModel, `${vp.label}: header responseModel`).toBeTruthy();
            expect(headerModel!.textContent).toContain('claude-sonnet-4-20250514');
            expect(headerModel!.getAttribute('title')).toBe(
                '配置: claude-sonnet-4-alias → 实际响应: claude-sonnet-4-20250514',
            );
            const headerTtft = shadowRoot.querySelector('[data-log-header-ttft]') as HTMLElement | null;
            expect(headerTtft, `${vp.label}: header TTFT`).toBeTruthy();
            expect(headerTtft!.textContent).toContain('TTFT 480 ms');

            // 2. Round interlude responseModel + TTFT
            const interlude = shadowRoot.querySelector('[data-log-round-interlude="0"]') as HTMLElement | null;
            expect(interlude, `${vp.label}: round interlude`).toBeTruthy();
            expect(interlude!.querySelector('[data-log-round-response-model]')?.getAttribute('title')).toBe(
                '配置: claude-sonnet-4-alias → 实际响应: claude-sonnet-4-20250514',
            );
            expect(interlude!.querySelector('[data-log-round-ttft]')?.textContent).toContain('TTFT 480 ms');

            // 3. LogStepCardHeaders (both direct & roundIndex fallback): responseModel + TTFT + 执行
            const stepHeaders = Array.from(shadowRoot.querySelectorAll('[data-log-step-toggle]'));
            expect(stepHeaders).toHaveLength(2);
            for (const [idx, expectedExec] of [
                [0, '执行 65 ms'],
                [1, '执行 42 ms'],
            ] as const) {
                const hdr = stepHeaders[idx];
                const modelBadge = hdr.querySelector('[data-log-step-response-model]') as HTMLElement | null;
                expect(modelBadge, `${vp.label}: step ${idx} model badge`).toBeTruthy();
                expect(modelBadge!.textContent).toContain('claude-sonnet-4-20250514');
                expect(modelBadge!.getAttribute('title')).toBe(
                    '配置: claude-sonnet-4-alias → 实际响应: claude-sonnet-4-20250514',
                );
                expect(hdr.querySelector('[data-log-step-ttft]')?.textContent).toContain('TTFT 480 ms');
                expect(hdr.querySelector('[data-log-step-duration]')?.textContent).toContain(expectedExec);
            }

            // 4. Finish block card rendered even with empty summary when isFinishTurn round exists
            const finishCard = shadowRoot.querySelector(
                '[data-log-assistant-summary="run_telemetry_19"]',
            ) as HTMLElement | null;
            expect(finishCard, `${vp.label}: finish block card must render for isFinishTurn`).toBeTruthy();
            expect(finishCard!.textContent).toContain('结束回合');
            const finishModel = finishCard!.querySelector(
                '[data-log-finish-response-model]',
            ) as HTMLElement | null;
            expect(finishModel, `${vp.label}: finish responseModel`).toBeTruthy();
            expect(finishModel!.textContent).toContain('claude-sonnet-4-20250514-final');
            expect(finishModel!.getAttribute('title')).toBe(
                '配置: claude-sonnet-4-alias → 实际响应: claude-sonnet-4-20250514-final',
            );
            expect(finishCard!.querySelector('[data-log-finish-ttft]')?.textContent).toContain(
                'TTFT 1.25 s',
            );

            assertTouchTargetsAndInputs(shadowRoot, `${vp.label}:#19-UI:logs`);
            assertNoHorizontalOverflow(dialog, shadowRoot, `${vp.label}:#19-UI:logs`);
        }
    });

    it('(#20-UI) renders inline continue-prior-chain dividers (normal & rollback) at beforeStepIndex and 续跑 N 次 badges in header & run item across desktop and mobile', async () => {
        const now = Date.now();
        const resumedTrace: TraceWithTelemetryFixture = {
            runId: 'run_resumed_20',
            target: { messageId: 20, swipeId: 0 },
            phase: 'main_turn',
            agentProfileId: 'main_agent',
            agentName: '主控智能体',
            connectionId: 'conn_primary',
            model: 'claude-sonnet-4',
            status: 'completed',
            startedAt: now - 8000,
            endedAt: now,
            durationMs: 8000,
            usage: { inputTokens: 3100, cachedTokens: 2500, outputTokens: 540, totalTokens: 3640 },
            resumeSegments: [
                {
                    beforeStepIndex: 1,
                    resumedAt: now - 5000,
                    reason: 'network_error',
                },
                {
                    beforeStepIndex: 2,
                    resumedAt: now - 2000,
                    reason: 'user_stop',
                    rolledBackLastRound: true,
                    rolledBackToolSummary: 'write_file(/draft.md)',
                },
            ],
            toolSteps: [
                {
                    stepIndex: 0,
                    toolCallId: 'call_res_0',
                    toolName: 'read_file',
                    args: { path: '/world.md' },
                    result: '{"ok":true}',
                    ok: true,
                    durationMs: 40,
                    startedAt: now - 7500,
                },
                {
                    stepIndex: 1,
                    toolCallId: 'call_res_1',
                    toolName: 'grep_files',
                    args: { query: '城门' },
                    result: '{"hits":2}',
                    ok: true,
                    durationMs: 55,
                    startedAt: now - 4500,
                },
            ],
            assistantRounds: [
                {
                    roundIndex: 2,
                    beforeStepIndex: 2,
                    isFinishTurn: true,
                    responseModel: 'claude-sonnet-4',
                    ttftMs: 390,
                    timestamp: now - 500,
                },
            ],
            assistantSummary: '续跑完成，正文已收束。',
        };

        for (const vp of [
            { label: 'desktop', width: 1280, height: 800, isMobile: false },
            { label: 'mobile', width: 390, height: 844, isMobile: true },
        ]) {
            harness?.cleanup();
            harness = null;
            await page.viewport(vp.width, vp.height);

            harness = createHarness({ initialTab: 'logs', initialTraces: [resumedTrace] });
            await settleLayout(5);
            const { dialog, shadowRoot } = getShellElements();

            // 1. Run item in left list shows primary badge `续跑 2 次`
            const runItem = shadowRoot.querySelector(
                '[data-log-run-item="run_resumed_20"]',
            ) as HTMLButtonElement | null;
            expect(runItem, `${vp.label}: run item`).toBeTruthy();
            const runResumeBadge = runItem!.querySelector(
                '[data-log-run-resume-badge="2"]',
            ) as HTMLElement | null;
            expect(runResumeBadge, `${vp.label}: run item resume badge`).toBeTruthy();
            expect(runResumeBadge!.textContent).toContain('续跑 2 次');
            expect(runResumeBadge!.querySelector('.ag-badge-primary')).toBeTruthy();

            if (vp.isMobile) {
                runItem!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, composed: true }));
                await settleLayout(4);
            }

            // 2. Top Header Card shows primary badge `续跑 2 次`
            const headerResumeBadge = shadowRoot.querySelector(
                '[data-log-header-resume-badge="2"]',
            ) as HTMLElement | null;
            expect(headerResumeBadge, `${vp.label}: header resume badge`).toBeTruthy();
            expect(headerResumeBadge!.textContent).toContain('续跑 2 次');
            expect(headerResumeBadge!.querySelector('.ag-badge-primary')).toBeTruthy();

            // 3. Inline resume dividers appear at exact positions in chronological DOM order
            const timelineNodes = Array.from(
                shadowRoot.querySelectorAll(
                    '[data-log-step-card], [data-log-resume-divider], [data-log-assistant-summary]',
                ),
            );
            expect(timelineNodes).toHaveLength(5);
            expect(timelineNodes[0].getAttribute('data-log-step-index')).toBe('0');
            expect(timelineNodes[1].getAttribute('data-log-resume-divider')).toBe('0');
            expect(timelineNodes[1].getAttribute('data-rollback')).toBe('false');
            expect(timelineNodes[1].textContent).toContain('↻ 从断点继续 · 已承接前序 1 步');
            expect(timelineNodes[2].getAttribute('data-log-step-index')).toBe('1');
            expect(timelineNodes[3].getAttribute('data-log-resume-divider')).toBe('1');
            expect(timelineNodes[3].getAttribute('data-rollback')).toBe('true');
            expect(timelineNodes[3].textContent).toContain(
                '↺ 已回滚上一拍工具（write_file(/draft.md)）并从断点继续',
            );
            expect(timelineNodes[4].getAttribute('data-log-assistant-summary')).toBe('run_resumed_20');

            assertTouchTargetsAndInputs(shadowRoot, `${vp.label}:#20-UI:logs`);
            assertNoHorizontalOverflow(dialog, shadowRoot, `${vp.label}:#20-UI:logs`);
        }
    });
});
