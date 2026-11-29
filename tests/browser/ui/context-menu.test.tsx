import { type ComponentChildren, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type {
    AgentRunTrace,
    AssistantSession,
    ConsoleTabId,
} from '@/core/types';
import { registerAssistantView } from '@/ui/assistant';
import {
    type AgenticCapsuleElement,
    registerAgenticCapsuleElement,
} from '@/ui/capsule';
import {
    ContextMenuLayer,
    ContextMenuProvider,
    type ContextMenuDescriptor,
    useContextMenuTrigger,
} from '@/ui/components';
import { registerSessionViews } from '@/ui/session';
import { AgenticAppShell } from '@/ui/shell';
import { AGENTIC_SHELL_STYLES } from '@/ui/shell/styles';
import { registerSideGenView } from '@/ui/sidegen';
import {
    AppStore,
    AppStoreProvider,
    createMockBackgroundTasks,
    createMockSettings,
    createMockTraces,
    createMockUIServices,
} from '@/ui/store';
import { registerStudioViews } from '@/ui/studio';

interface ShadowFixture {
    host: HTMLDivElement;
    shadowRoot: ShadowRoot;
    mount: HTMLDivElement;
    outsideButton: HTMLButtonElement;
    cleanup: () => void;
}

interface MountedShellHarness {
    store: AppStore;
    shellContainer: HTMLDivElement;
    shadowRoot: ShadowRoot;
    cleanup: () => void;
}

function nextAnimationFrame(): Promise<void> {
    return new Promise((resolve) => {
        requestAnimationFrame(() => resolve());
    });
}

async function settle(frames = 3): Promise<void> {
    for (let i = 0; i < frames; i += 1) {
        await nextAnimationFrame();
    }
}

function createShadowFixture(theme: 'dark' | 'light' = 'dark'): ShadowFixture {
    const outsideButton = document.createElement('button');
    outsideButton.type = 'button';
    outsideButton.textContent = 'Light DOM Outside';
    document.body.appendChild(outsideButton);

    const host = document.createElement('div');
    host.setAttribute('data-theme', theme);
    host.style.width = '100%';
    host.style.height = '100vh';
    document.body.appendChild(host);

    const shadowRoot = host.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style');
    styleEl.textContent = AGENTIC_SHELL_STYLES;
    shadowRoot.appendChild(styleEl);

    const mount = document.createElement('div');
    mount.setAttribute('data-agentic-mount', 'true');
    mount.style.padding = '16px';
    mount.style.height = '100%';
    mount.style.boxSizing = 'border-box';
    shadowRoot.appendChild(mount);

    return {
        host,
        shadowRoot,
        mount,
        outsideButton,
        cleanup: () => {
            render(null, mount);
            host.remove();
            outsideButton.remove();
        },
    };
}

function getShellShadowRoot(): ShadowRoot {
    const dialog = document.querySelector('dialog#agentic-app') as HTMLDialogElement | null;
    if (!dialog) {
        throw new Error('Expected <dialog id="agentic-app"> to be mounted');
    }
    const shadowHost = dialog.querySelector(
        '[data-agentic-shadow-host="true"]',
    ) as HTMLDivElement | null;
    if (!shadowHost?.shadowRoot) {
        throw new Error('Expected open shadowRoot on [data-agentic-shadow-host]');
    }
    return shadowHost.shadowRoot;
}

async function createAppHarness(options: {
    initialTab?: ConsoleTabId;
    initialTraces?: AgentRunTrace[];
    assistantSessions?: AssistantSession[];
} = {}): Promise<MountedShellHarness> {
    registerAgenticCapsuleElement();
    const unregisterAssistant = registerAssistantView();
    const unregisterSideGen = registerSideGenView();
    const unregisterSession = registerSessionViews();
    const unregisterStudio = registerStudioViews();

    const store = new AppStore({
        initialSettings: createMockSettings(),
        initialTraces: options.initialTraces ?? createMockTraces(),
        initialBackgroundTasks: createMockBackgroundTasks(),
        initialOpen: true,
        initialTab: options.initialTab ?? 'files',
        services: createMockUIServices(),
    });

    if (options.assistantSessions) {
        store.setAssistantRuntime(null);
        store.setAssistantSessions(options.assistantSessions);
        if (options.assistantSessions[0]) {
            store.openAssistantSession(options.assistantSessions[0].id);
        }
    }

    const shellContainer = document.createElement('div');
    shellContainer.setAttribute('data-test-shell-container', 'true');
    document.body.appendChild(shellContainer);

    render(
        <AppStoreProvider store={store}>
            <AgenticAppShell store={store} />
        </AppStoreProvider>,
        shellContainer,
    );

    await settle(6);

    return {
        store,
        shellContainer,
        shadowRoot: getShellShadowRoot(),
        cleanup: () => {
            render(null, shellContainer);
            shellContainer.remove();
            store.dispose();
            unregisterStudio();
            unregisterSession();
            unregisterSideGen();
            unregisterAssistant();
        },
    };
}

function TriggerBox({
    testId,
    label = 'Trigger Item',
    descriptor,
    onClick,
    children,
}: {
    testId: string;
    label?: string;
    descriptor: () => ContextMenuDescriptor;
    onClick?: () => void;
    children?: ComponentChildren;
}) {
    const ctxProps = useContextMenuTrigger(descriptor);
    return (
        <div
            data-testid={testId}
            tabIndex={0}
            style={{
                padding: '12px',
                border: '1px solid var(--border)',
                borderRadius: '8px',
            }}
            onClick={onClick}
            {...ctxProps}
        >
            <span>{label}</span>
            {children}
        </div>
    );
}

function dispatchContextMenu(
    target: Element,
    init: { clientX?: number; clientY?: number; shiftKey?: boolean } = {},
): MouseEvent {
    const event = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: init.clientX ?? 80,
        clientY: init.clientY ?? 80,
        shiftKey: Boolean(init.shiftKey),
    });
    target.dispatchEvent(event);
    return event;
}

function dispatchPointer(
    target: Element,
    type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
    init: {
        pointerType?: string;
        pointerId?: number;
        clientX?: number;
        clientY?: number;
        button?: number;
    } = {},
): PointerEvent {
    const event = new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: init.pointerType ?? 'touch',
        pointerId: init.pointerId ?? 1,
        button: init.button ?? 0,
        clientX: init.clientX ?? 80,
        clientY: init.clientY ?? 80,
    });
    target.dispatchEvent(event);
    return event;
}

describe('ContextMenu Core & View Integration', () => {
    let fixture: ShadowFixture | null = null;
    let shellHarness: MountedShellHarness | null = null;
    let capsuleEl: AgenticCapsuleElement | null = null;

    beforeEach(async () => {
        await page.viewport(1280, 800);
    });

    afterEach(async () => {
        vi.useRealTimers();
        fixture?.cleanup();
        fixture = null;
        shellHarness?.cleanup();
        shellHarness = null;
        capsuleEl?.remove();
        capsuleEl = null;
        await page.viewport(1280, 800);
    });

    it('opens inside ShadowRoot on right-click, runs enabled items, ignores disabled, and closes on Escape / outside actions', async () => {
        fixture = createShadowFixture('dark');
        const onRename = vi.fn();
        const onDelete = vi.fn();
        const onDisabled = vi.fn();

        render(
            <ContextMenuProvider>
                <div
                    class="ag-shell ag-scroll-box"
                    style={{ maxHeight: '160px', overflowY: 'auto' }}
                    data-testid="scroll-outer"
                >
                    <TriggerBox
                        testId="target-row"
                        label="Target File"
                        descriptor={() => ({
                            ariaLabel: '测试右键菜单',
                            headerLabel: '/workspace/AGENTS.md',
                            items: [
                                {
                                    id: 'rename',
                                    label: '重命名',
                                    sectionLabel: '操作',
                                    onSelect: onRename,
                                },
                                {
                                    id: 'locked',
                                    label: '已锁定项目',
                                    disabled: true,
                                    onSelect: onDisabled,
                                },
                                {
                                    id: 'delete',
                                    label: '删除',
                                    separatorBefore: true,
                                    danger: true,
                                    onSelect: onDelete,
                                },
                            ],
                        })}
                    />
                    <div style={{ height: '400px' }} />
                </div>
                <ContextMenuLayer />
            </ContextMenuProvider>,
            fixture.mount,
        );
        await settle();

        const trigger = fixture.shadowRoot.querySelector('[data-testid="target-row"]')!;
        const ctxEvent = dispatchContextMenu(trigger, { clientX: 120, clientY: 90 });
        await settle();

        expect(ctxEvent.defaultPrevented).toBe(true);
        // Zero Light-DOM leakage
        expect(document.querySelector('.ag-ctx-menu')).toBeNull();

        const menu = fixture.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        expect(menu).not.toBeNull();
        expect(menu?.querySelector('.ag-ctx-menu-header')?.textContent).toContain('/workspace/AGENTS.md');
        expect(menu?.querySelector('.ag-ctx-menu-section')?.textContent).toContain('操作');

        const items = Array.from(menu!.querySelectorAll('.ag-ctx-menu-item')) as HTMLButtonElement[];
        expect(items.length).toBe(3);
        expect(items[1].disabled).toBe(true);
        expect(items[2].classList.contains('ag-ctx-menu-item-danger')).toBe(true);

        // Disabled click stays open and does not trigger callback
        items[1].click();
        await settle();
        expect(onDisabled).not.toHaveBeenCalled();
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).not.toBeNull();

        // Scrolling inside menu keeps it open
        menu!.dispatchEvent(new Event('scroll', { bubbles: false }));
        await settle();
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).not.toBeNull();

        // Clicking enabled item invokes callback and closes
        items[0].click();
        await settle();
        expect(onRename).toHaveBeenCalledTimes(1);
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).toBeNull();

        // Re-open, test keyboard navigation and Escape close
        dispatchContextMenu(trigger, { clientX: 120, clientY: 90 });
        await settle();
        const menuReopened = fixture.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement;
        expect((fixture.shadowRoot.activeElement as HTMLElement)?.getAttribute('data-ctx-item-id')).toBe('rename');

        menuReopened.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        await settle();
        expect((fixture.shadowRoot.activeElement as HTMLElement)?.getAttribute('data-ctx-item-id')).toBe('delete');

        menuReopened.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        await settle();
        expect((fixture.shadowRoot.activeElement as HTMLElement)?.getAttribute('data-ctx-item-id')).toBe('rename');

        menuReopened.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        await settle();
        expect((fixture.shadowRoot.activeElement as HTMLElement)?.getAttribute('data-ctx-item-id')).toBe('delete');

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await settle();
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).toBeNull();

        // Re-open and test outer scroll closes menu
        dispatchContextMenu(trigger, { clientX: 120, clientY: 90 });
        await settle();
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).not.toBeNull();
        const outerScroll = fixture.shadowRoot.querySelector('[data-testid="scroll-outer"]')!;
        outerScroll.dispatchEvent(new Event('scroll', { bubbles: false }));
        await settle();
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).toBeNull();
    });

    it('preserves native browser context menu for Shift+RightClick, editable fields, and non-empty text selection', async () => {
        fixture = createShadowFixture('dark');
        const onAction = vi.fn();

        render(
            <ContextMenuProvider>
                <TriggerBox
                    testId="wrap-trigger"
                    descriptor={() => ({
                        ariaLabel: '外层菜单',
                        items: [{ id: 'a', label: '自定义动作', onSelect: onAction }],
                    })}
                >
                    <input data-testid="native-input" type="text" value="hello world" />
                    <textarea data-testid="native-textarea" value="multi line" />
                    <div class="ag-code-surface" data-testid="code-surface">
                        code line
                    </div>
                    <span data-testid="selectable-text">Select me for native copy</span>
                </TriggerBox>
                <ContextMenuLayer />
            </ContextMenuProvider>,
            fixture.mount,
        );
        await settle();

        const trigger = fixture.shadowRoot.querySelector('[data-testid="wrap-trigger"]')!;
        const inputEl = fixture.shadowRoot.querySelector('[data-testid="native-input"]')!;
        const textareaEl = fixture.shadowRoot.querySelector('[data-testid="native-textarea"]')!;
        const codeEl = fixture.shadowRoot.querySelector('[data-testid="code-surface"]')!;
        const textNode = fixture.shadowRoot.querySelector('[data-testid="selectable-text"]')!.firstChild!;

        // 1. Shift + right-click falls back to native menu
        const shiftEv = dispatchContextMenu(trigger, { shiftKey: true });
        await settle();
        expect(shiftEv.defaultPrevented).toBe(false);
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).toBeNull();

        // 2. Editable controls & .ag-code-surface fall back to native menu
        for (const el of [inputEl, textareaEl, codeEl]) {
            const ev = dispatchContextMenu(el);
            await settle();
            expect(ev.defaultPrevented).toBe(false);
            expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).toBeNull();
        }

        // 3. Non-empty selection falls back to native menu
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, 6);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);

        const selEv = dispatchContextMenu(trigger);
        await settle();
        expect(selEv.defaultPrevented).toBe(false);
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).toBeNull();
        selection?.removeAllRanges();
    });

    it('opens on 460ms touch long-press, suppresses trailing click, and cancels if pointer moves > 8px', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        fixture = createShadowFixture('dark');
        const onRowClick = vi.fn();
        const onMenuAction = vi.fn();

        render(
            <ContextMenuProvider>
                <TriggerBox
                    testId="touch-target"
                    label="Touch Row"
                    onClick={onRowClick}
                    descriptor={() => ({
                        ariaLabel: '触屏长按菜单',
                        items: [{ id: 'touch-act', label: '长按动作', onSelect: onMenuAction }],
                    })}
                />
                <ContextMenuLayer />
            </ContextMenuProvider>,
            fixture.mount,
        );
        await settle();

        const trigger = fixture.shadowRoot.querySelector('[data-testid="touch-target"]')!;

        // 1. Move > 8px before 460ms cancels long-press
        dispatchPointer(trigger, 'pointerdown', {
            pointerType: 'touch',
            clientX: 60,
            clientY: 60,
        });
        await vi.advanceTimersByTimeAsync(200);
        dispatchPointer(trigger, 'pointermove', {
            pointerType: 'touch',
            clientX: 75,
            clientY: 60,
        });
        await vi.advanceTimersByTimeAsync(350);
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).toBeNull();

        // 2. Hold >= 460ms opens menu in-place & suppresses synthetic click
        dispatchPointer(trigger, 'pointerdown', {
            pointerType: 'touch',
            clientX: 100,
            clientY: 100,
        });
        await vi.advanceTimersByTimeAsync(470);
        await settle();
        expect(fixture.shadowRoot.querySelector('.ag-ctx-menu')).not.toBeNull();

        dispatchPointer(trigger, 'pointerup', {
            pointerType: 'touch',
            clientX: 100,
            clientY: 100,
        });
        const syntheticClick = new MouseEvent('click', { bubbles: true, cancelable: true });
        trigger.dispatchEvent(syntheticClick);
        await settle();
        expect(syntheticClick.defaultPrevented).toBe(true);
        expect(onRowClick).not.toHaveBeenCalled();

        // After suppression window elapses, normal tap clicks work again
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await vi.advanceTimersByTimeAsync(700);
        await settle();
        const normalTap = new MouseEvent('click', { bubbles: true, cancelable: true });
        trigger.dispatchEvent(normalTap);
        expect(onRowClick).toHaveBeenCalledTimes(1);
    });

    it('honors nested trigger priority and clamps mobile 390x844 in-place popup with >=40px targets', async () => {
        await page.viewport(390, 844);
        fixture = createShadowFixture('light');
        const onOuter = vi.fn();
        const onInner = vi.fn();

        render(
            <ContextMenuProvider>
                <TriggerBox
                    testId="outer-trigger"
                    label="Outer Bubble"
                    descriptor={() => ({
                        ariaLabel: '外层气泡菜单',
                        items: [{ id: 'outer-item', label: '外层操作', onSelect: onOuter }],
                    })}
                >
                    <TriggerBox
                        testId="inner-chip"
                        label="Inner Chip"
                        descriptor={() => ({
                            ariaLabel: '内层芯片菜单',
                            headerLabel: '/workspace/AGENTS.md',
                            items: [
                                { id: 'inner-1', label: '内层预览', onSelect: onInner },
                                { id: 'inner-2', label: '复制文件路径', onSelect: onInner },
                            ],
                        })}
                    />
                </TriggerBox>
                <ContextMenuLayer />
            </ContextMenuProvider>,
            fixture.mount,
        );
        await settle();

        const inner = fixture.shadowRoot.querySelector('[data-testid="inner-chip"]')!;
        // Click near bottom-right corner on mobile 390x844
        dispatchContextMenu(inner, { clientX: 382, clientY: 834 });
        await settle();

        const menu = fixture.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        expect(menu).not.toBeNull();
        expect(menu?.getAttribute('aria-label')).toBe('内层芯片菜单');
        expect(onOuter).not.toHaveBeenCalled();

        const rect = menu!.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(8);
        expect(rect.top).toBeGreaterThanOrEqual(8);
        expect(rect.right).toBeLessThanOrEqual(390 - 8 + 1);
        expect(rect.bottom).toBeLessThanOrEqual(844 - 8 + 1);

        const menuButtons = Array.from(
            menu!.querySelectorAll('.ag-ctx-menu-item'),
        ) as HTMLButtonElement[];
        for (const btn of menuButtons) {
            const btnRect = btn.getBoundingClientRect();
            expect(btnRect.width).toBeGreaterThanOrEqual(40);
            expect(btnRect.height).toBeGreaterThanOrEqual(40);
        }
    });

    it('supports independent file context menu in FilesOverridesView without disturbing another selected file draft', async () => {
        shellHarness = await createAppHarness({ initialTab: 'files' });
        await settle(4);

        const fileRows = Array.from(
            shellHarness.shadowRoot.querySelectorAll('.ag-list-item[data-ag-ctx-trigger="true"]'),
        ) as HTMLButtonElement[];
        expect(fileRows.length).toBeGreaterThanOrEqual(2);

        // Select first file (A) and enter an unsaved edit draft in CodeEditor
        fileRows[0].click();
        await settle(4);
        const editorInput = shellHarness.shadowRoot.querySelector(
            'textarea.ag-textarea, .ag-code-editor textarea',
        ) as HTMLTextAreaElement | null;
        const firstTitle =
            shellHarness.shadowRoot.querySelector('.ag-card-title')?.textContent ?? '';
        if (editorInput) {
            editorInput.value = `${editorInput.value}\n# unsaved-draft-marker`;
            editorInput.dispatchEvent(new Event('input', { bubbles: true }));
            await settle(2);
        }

        // Right-click second file (B)
        const secondRowTitle =
            fileRows[1].querySelector('.ag-list-item-title')?.textContent ?? '';
        dispatchContextMenu(fileRows[1], { clientX: 160, clientY: 220 });
        await settle();

        const menu = shellHarness.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        expect(menu).not.toBeNull();
        expect(menu?.querySelector('.ag-ctx-menu-header')?.textContent).toContain(secondRowTitle);

        const copyPathBtn = Array.from(menu!.querySelectorAll('.ag-ctx-menu-item')).find((btn) =>
            btn.textContent?.includes('复制文件路径'),
        ) as HTMLButtonElement | undefined;
        expect(copyPathBtn).toBeDefined();
        copyPathBtn!.click();
        await settle();

        // Still on file A with its unsaved draft intact
        const currentTitle =
            shellHarness.shadowRoot.querySelector('.ag-card-title')?.textContent ?? '';
        expect(currentTitle).toBe(firstTitle);
        if (editorInput) {
            expect(editorInput.value).toContain('# unsaved-draft-marker');
        }
    });

    it('renders retry, rollback+retry, stop, and floor filter actions in LogsView context menu', async () => {
        const baseTraces = createMockTraces();
        const extraTrace: AgentRunTrace = {
            ...baseTraces[0],
            runId: 'run_ctx_test_error',
            phase: 'main_turn',
            status: 'error',
            error: 'Mock failure for retry test',
            target: { messageId: 12, swipeId: 0 },
            endedAt: Date.now(),
        };
        shellHarness = await createAppHarness({
            initialTab: 'logs',
            initialTraces: [extraTrace, ...baseTraces],
        });
        await settle(4);

        const traceItems = Array.from(
            shellHarness.shadowRoot.querySelectorAll('[data-log-run-item][data-ag-ctx-trigger="true"]'),
        ) as HTMLButtonElement[];
        expect(traceItems.length).toBeGreaterThanOrEqual(1);

        dispatchContextMenu(traceItems[0], { clientX: 180, clientY: 200 });
        await settle();

        const menu = shellHarness.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        expect(menu).not.toBeNull();
        const labels = Array.from(menu!.querySelectorAll('.ag-ctx-menu-item')).map(
            (el) => el.textContent ?? '',
        );
        expect(labels.some((t) => t.includes('回退并重试'))).toBe(true);
        expect(labels.some((t) => t.includes('从头重试'))).toBe(true);
        expect(labels.some((t) => t.includes('只看楼层 #12'))).toBe(true);
    });

    it('mounts in-place right-click menu inside <agentic-capsule> Shadow DOM under hostile CSS and fires callbacks', async () => {
        registerAgenticCapsuleElement();
        const hostileStyle = document.createElement('style');
        hostileStyle.setAttribute('data-hostile-cap-ctx', 'true');
        hostileStyle.textContent =
            'button, div { width: 10px !important; min-height: 8px !important; font-size: 8px !important; }';
        document.head.appendChild(hostileStyle);

        try {
            const onOpenConsole = vi.fn();
            const onResume = vi.fn();
            capsuleEl = document.createElement('agentic-capsule') as AgenticCapsuleElement;
            capsuleEl.setState({
                messageId: 12,
                swipeId: 0,
                theme: 'dark',
                status: 'interrupted',
                interruptedReason: 'error',
                canResume: true,
                stepCount: 2,
                badges: [],
                backgroundTasks: [],
                onOpenConsole,
                onResume,
            });
            document.body.appendChild(capsuleEl);
            await settle(3);

            const capShell = capsuleEl.shadowRoot?.querySelector('.cap-shell') as HTMLElement;
            expect(capShell).not.toBeNull();

            dispatchContextMenu(capShell, { clientX: 120, clientY: 80 });
            await settle(2);

            const capMenu = capsuleEl.shadowRoot?.querySelector(
                '.cap-ctx-menu',
            ) as HTMLElement | null;
            expect(capMenu).not.toBeNull();

            const menuItems = Array.from(
                capMenu!.querySelectorAll('.cap-ctx-item'),
            ) as HTMLButtonElement[];
            expect(menuItems.length).toBeGreaterThanOrEqual(4);
            for (const item of menuItems) {
                expect(item.getBoundingClientRect().height).toBeGreaterThanOrEqual(40);
            }

            const logsBtn = menuItems.find((b) => b.textContent?.includes('查看本楼层运行日志'));
            expect(logsBtn).toBeDefined();
            logsBtn!.click();
            await settle(2);
            expect(onOpenConsole).toHaveBeenCalledWith(
                'logs',
                expect.objectContaining({ messageId: 12, swipeId: 0 }),
            );
            expect(capMenu?.hidden).toBe(true);
        } finally {
            hostileStyle.remove();
        }
    });

    it('supports nested FileRefChip vs MessageBubble context menus in AssistantView and PromptBlock row menu in PromptsView', async () => {
        const now = Date.now();
        const session: AssistantSession = {
            id: 'ast_ctx_1',
            title: '右键测试会话',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            autoApproveChatDelete: false,
            connectionId: 'conn_default',
            updatedAt: now,
            messages: [
                {
                    id: 'msg_u1',
                    role: 'user',
                    content: '查看 AGENTS.md',
                    timestamp: now - 1000,
                },
                {
                    id: 'msg_a1',
                    role: 'assistant',
                    content: '已为你定位规范文件。',
                    timestamp: now,
                    fileRefs: ['/workspace/AGENTS.md'],
                },
            ],
        };

        shellHarness = await createAppHarness({
            initialTab: 'assistant',
            assistantSessions: [session],
        });
        await settle(4);

        // Inner FileRefChip overrides outer assistant bubble context menu
        const fileChip = shellHarness.shadowRoot.querySelector(
            '.ag-ast-file-chip[data-file-path="/workspace/AGENTS.md"]',
        ) as HTMLButtonElement | null;
        expect(fileChip).not.toBeNull();
        dispatchContextMenu(fileChip!, { clientX: 200, clientY: 220 });
        await settle();
        let menu = shellHarness.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        expect(menu).not.toBeNull();
        expect(menu?.querySelector('.ag-ctx-menu-header')?.textContent).toBe('/workspace/AGENTS.md');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await settle();

        // Outer assistant bubble opens assistant message menu
        const assistantBubble = shellHarness.shadowRoot.querySelector(
            '.ag-ast-bubble-assistant',
        ) as HTMLElement | null;
        expect(assistantBubble).not.toBeNull();
        dispatchContextMenu(assistantBubble!, { clientX: 240, clientY: 240 });
        await settle();
        menu = shellHarness.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        expect(menu).not.toBeNull();
        expect(menu?.getAttribute('aria-label')).toBe('助手回复操作菜单');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await settle();

        // Switch to PromptsView and duplicate a prompt block via context menu
        shellHarness.store.setActiveTab('prompts');
        await settle(4);
        const promptRow = shellHarness.shadowRoot.querySelector(
            '[data-prompt-block-id][data-ag-ctx-trigger="true"]',
        ) as HTMLElement | null;
        expect(promptRow).not.toBeNull();
        const beforeCount = shellHarness.shadowRoot.querySelectorAll(
            '[data-prompt-block-id]',
        ).length;

        dispatchContextMenu(promptRow!, { clientX: 240, clientY: 200 });
        await settle();
        menu = shellHarness.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        const dupBtn = Array.from(menu!.querySelectorAll('.ag-ctx-menu-item')).find((b) =>
            b.textContent?.includes('复制条目'),
        ) as HTMLButtonElement | undefined;
        expect(dupBtn).toBeDefined();
        dupBtn!.click();
        await settle(4);

        const afterCount = shellHarness.shadowRoot.querySelectorAll(
            '[data-prompt-block-id]',
        ).length;
        expect(afterCount).toBe(beforeCount + 1);
    });

    it('never squishes headerLabel or sectionLabel vertically when menu overflows max-height', async () => {
        fixture = createShadowFixture('light');
        const longItems = Array.from({ length: 14 }, (_, idx) => ({
            id: `item-${idx}`,
            label: `菜单操作选项 #${idx + 1}`,
            sectionLabel: idx === 4 ? '排序与分组' : undefined,
            onSelect: vi.fn(),
        }));

        render(
            <ContextMenuProvider>
                <TriggerBox
                    testId="overflow-menu-trigger"
                    label="Overflow Menu Trigger"
                    descriptor={() => ({
                        ariaLabel: '长菜单溢出测试',
                        headerLabel: '氢基米 · 较长标题名称不应被纵向压扁',
                        items: longItems,
                    })}
                />
                <ContextMenuLayer />
            </ContextMenuProvider>,
            fixture.mount,
        );
        await settle();

        const trigger = fixture.shadowRoot.querySelector(
            '[data-testid="overflow-menu-trigger"]',
        )!;
        dispatchContextMenu(trigger, { clientX: 120, clientY: 120 });
        await settle();

        const menu = fixture.shadowRoot.querySelector('.ag-ctx-menu') as HTMLElement | null;
        expect(menu).not.toBeNull();
        expect(menu!.scrollHeight).toBeGreaterThan(menu!.clientHeight);

        const header = menu!.querySelector('.ag-ctx-menu-header') as HTMLElement | null;
        expect(header).not.toBeNull();
        expect(header!.getBoundingClientRect().height).toBeGreaterThanOrEqual(24);
        expect(header!.scrollHeight).toBeLessThanOrEqual(header!.clientHeight + 1);

        const section = menu!.querySelector('.ag-ctx-menu-section') as HTMLElement | null;
        expect(section).not.toBeNull();
        expect(section!.getBoundingClientRect().height).toBeGreaterThanOrEqual(18);
        expect(section!.scrollHeight).toBeLessThanOrEqual(section!.clientHeight + 1);
    });
});
