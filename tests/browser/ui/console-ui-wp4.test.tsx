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
});
