import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import type { AgentRunTrace, ConsoleTabId, Settings } from '@/core/types';
import { registerAssistantView } from '@/ui/assistant';
import { SplitActionButton } from '@/ui/components';
import { registerSessionViews } from '@/ui/session';
import { AgenticAppShell } from '@/ui/shell';
import { registerSideGenView } from '@/ui/sidegen';
import {
    AppStore,
    AppStoreProvider,
    type AgenticUIServices,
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

function createHarness(options: {
    initialTab?: ConsoleTabId;
    initialSettings?: Settings;
    initialTraces?: AgentRunTrace[];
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
        services: options.services ?? createMockUIServices(),
    });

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
});
