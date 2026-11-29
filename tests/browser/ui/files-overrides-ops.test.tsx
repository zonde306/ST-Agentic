import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { registerAssistantView } from '@/ui/assistant';
import { registerSessionViews } from '@/ui/session';
import { AgenticAppShell } from '@/ui/shell';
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

function isElementVisible(el: Element): boolean {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && el.getClientRects().length > 0;
}

function getShellElements(): {
    dialog: HTMLDialogElement;
    shadowRoot: ShadowRoot;
} {
    const dialog = document.querySelector('dialog#agentic-app') as HTMLDialogElement | null;
    if (!dialog) {
        throw new Error('Expected <dialog id="agentic-app"> to be mounted');
    }
    const shadowHost = dialog.querySelector(
        '[data-agentic-shadow-host="true"]',
    ) as HTMLDivElement | null;
    if (!shadowHost || !shadowHost.shadowRoot) {
        throw new Error('Expected open ShadowRoot inside <dialog id="agentic-app">');
    }
    return { dialog, shadowRoot: shadowHost.shadowRoot };
}

function createHarness(): MountedHarness {
    const unregisterAssistant = registerAssistantView();
    const unregisterSideGen = registerSideGenView();
    const unregisterSession = registerSessionViews();
    const unregisterStudio = registerStudioViews();

    const store = new AppStore({
        initialSettings: createMockSettings(),
        initialTraces: createMockTraces(),
        initialBackgroundTasks: createMockBackgroundTasks(),
        initialOpen: true,
        initialTab: 'files',
        services: createMockUIServices(),
    });

    const shellContainer = document.createElement('div');
    shellContainer.setAttribute('data-test-shell-container', 'true');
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

function findButtonByText(root: ShadowRoot | Element, text: string): HTMLButtonElement | undefined {
    const buttons = Array.from(root.querySelectorAll('button')) as HTMLButtonElement[];
    return (
        buttons.find((btn) => btn.textContent?.trim() === text)
        ?? buttons.find((btn) => btn.textContent?.includes(text))
    );
}

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
    const proto =
        el instanceof HTMLSelectElement
            ? HTMLSelectElement.prototype
            : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    descriptor?.set?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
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
        shadowRoot.querySelectorAll('input, select, textarea'),
    ).filter(isElementVisible);
    for (const el of inputs) {
        const fontSize = parseFloat(window.getComputedStyle(el).fontSize);
        const name = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName;
        expect(fontSize, `${label}: "${name}" fontSize >= 16px`).toBeGreaterThanOrEqual(16);
    }
}

function assertNoHorizontalOverflow(
    dialog: HTMLDialogElement,
    shadowRoot: ShadowRoot,
    label: string,
): void {
    const selectors = [
        '.ag-console',
        '.ag-main',
        '.ag-view-scroll',
        '.ag-modal',
        '.ag-modal-body',
        '.ag-split-detail',
        '.ag-stack-body',
    ];
    expect(dialog.scrollWidth, `${label}: dialog overflow`).toBeLessThanOrEqual(
        dialog.clientWidth + 1,
    );
    for (const selector of selectors) {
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

describe('FilesOverridesView upload destination & non-built-in move/copy/rename', () => {
    let activeHarness: MountedHarness | null = null;

    beforeEach(async () => {
        await page.viewport(1280, 800);
    });

    afterEach(async () => {
        activeHarness?.cleanup();
        activeHarness = null;
        await page.viewport(1280, 800);
    });

    it('supports specifying upload scope & subdirectory when importing files', async () => {
        activeHarness = createHarness();
        await settleLayout(8);
        const { shadowRoot } = getShellElements();

        const mainArea = shadowRoot.querySelector('.ag-main')!;
        const importBtn = findButtonByText(mainArea, '导入');
        expect(importBtn).toBeTruthy();
        importBtn!.click();
        await settleLayout(4);

        const modal = shadowRoot.querySelector('.ag-modal');
        expect(modal).toBeTruthy();

        const scopeSelect = modal!.querySelector('select[aria-label="上传目标保存位置"]') as HTMLSelectElement;
        expect(scopeSelect).toBeTruthy();
        setInputValue(scopeSelect, 'preset');
        await settleLayout(2);

        const subdirInput = modal!.querySelector('input[aria-label="目标子目录"]') as HTMLInputElement;
        expect(subdirInput).toBeTruthy();
        setInputValue(subdirInput, 'guides');
        await settleLayout(2);

        const fileInput = shadowRoot.querySelector('input[type="file"]') as HTMLInputElement;
        expect(fileInput).toBeTruthy();
        const sampleFile = new File(['# Preset Guide\nBe vivid.'], 'tone.md', { type: 'text/markdown' });
        await userEvent.upload(fileInput, sampleFile);
        await settleLayout(4);

        expect(modal!.textContent).toContain('/preset/guides/tone.md');

        const startUploadBtn = findButtonByText(modal!, '开始上传 (1)');
        expect(startUploadBtn).toBeTruthy();
        expect(startUploadBtn!.disabled).toBe(false);
        startUploadBtn!.click();
        await settleLayout(6);

        const items = await activeHarness.store.services.listFilesAndOverrides();
        const uploaded = items.find((item) => item.path === '/preset/guides/tone.md');
        expect(uploaded).toBeTruthy();
        expect(uploaded?.storageScope).toBe('preset');
        expect(uploaded?.content).toBe('# Preset Guide\nBe vivid.');
    });

    it('hides rename/move/copy buttons for built-in files and executes rename, move, copy on non-built-in files', async () => {
        activeHarness = createHarness();
        await settleLayout(8);
        const { shadowRoot } = getShellElements();

        const selectListItem = async (pathText: string) => {
            const btn = Array.from(shadowRoot.querySelectorAll('.ag-list-item')).find((el) =>
                el.textContent?.includes(pathText),
            ) as HTMLButtonElement | undefined;
            expect(btn, `list item ${pathText}`).toBeTruthy();
            btn!.click();
            await settleLayout(4);
        };

        // Built-in files must NOT show 重命名 / 移动 / 复制文件
        for (const builtinPath of ['/state/variables.json', '/output.md', '/lorebooks/玄幻世界/银莲花结社-12.md']) {
            await selectListItem(builtinPath);
            const detail = shadowRoot.querySelector('.ag-split-detail')!;
            expect(findButtonByText(detail, '重命名')).toBeUndefined();
            expect(findButtonByText(detail, '移动')).toBeUndefined();
            expect(findButtonByText(detail, '复制文件')).toBeUndefined();
            expect(findButtonByText(detail, '复制内容')).toBeTruthy();
        }

        // Non-built-in file shows 重命名 / 移动 / 复制文件
        await selectListItem('/workspace/docs/writing-style.md');
        const detail = shadowRoot.querySelector('.ag-split-detail')!;
        expect(findButtonByText(detail, '重命名')).toBeTruthy();
        expect(findButtonByText(detail, '移动')).toBeTruthy();
        expect(findButtonByText(detail, '复制文件')).toBeTruthy();

        // 1. Rename in place
        findButtonByText(detail, '重命名')!.click();
        await settleLayout(4);
        let modal = shadowRoot.querySelector('.ag-modal')!;
        expect(modal).toBeTruthy();
        const renameInput = modal.querySelector('input[aria-label="新文件名"]') as HTMLInputElement;
        setInputValue(renameInput, 'style-v2.md');
        await settleLayout(2);
        findButtonByText(modal, '确认重命名')!.click();
        await settleLayout(6);

        let allItems = await activeHarness.store.services.listFilesAndOverrides();
        expect(allItems.some((item) => item.path === '/workspace/docs/style-v2.md')).toBe(true);
        expect(allItems.some((item) => item.path === '/workspace/docs/writing-style.md')).toBe(false);

        // 2. Move to /global/
        findButtonByText(shadowRoot.querySelector('.ag-split-detail')!, '移动')!.click();
        await settleLayout(4);
        modal = shadowRoot.querySelector('.ag-modal')!;
        setInputValue(
            modal.querySelector('select[aria-label="目标保存位置"]') as HTMLSelectElement,
            'global',
        );
        await settleLayout(2);
        findButtonByText(modal, '确认移动')!.click();
        await settleLayout(6);

        allItems = await activeHarness.store.services.listFilesAndOverrides();
        expect(allItems.some((item) => item.path === '/global/style-v2.md')).toBe(true);
        expect(allItems.some((item) => item.path === '/workspace/docs/style-v2.md')).toBe(false);

        // 3. Copy to /preset/
        findButtonByText(shadowRoot.querySelector('.ag-split-detail')!, '复制文件')!.click();
        await settleLayout(4);
        modal = shadowRoot.querySelector('.ag-modal')!;
        setInputValue(
            modal.querySelector('select[aria-label="目标保存位置"]') as HTMLSelectElement,
            'preset',
        );
        await settleLayout(2);
        findButtonByText(modal, '确认复制')!.click();
        await settleLayout(6);

        allItems = await activeHarness.store.services.listFilesAndOverrides();
        expect(allItems.some((item) => item.path === '/global/style-v2.md')).toBe(true);
        expect(allItems.some((item) => item.path === '/preset/style-v2.md')).toBe(true);
    });

    it('complies with mobile (< 768px) touch targets, input typography, and zero horizontal overflow for upload & transfer modals', async () => {
        await page.viewport(375, 812);
        activeHarness = createHarness();
        await settleLayout(8);
        const { dialog, shadowRoot } = getShellElements();

        // Check Upload Modal on mobile with a queued file
        findButtonByText(shadowRoot.querySelector('.ag-main')!, '导入')!.click();
        await settleLayout(4);
        const fileInput = shadowRoot.querySelector('input[type="file"]') as HTMLInputElement;
        await userEvent.upload(
            fileInput,
            new File(['mobile upload test'], 'very_long_mobile_document_name_check.md', {
                type: 'text/markdown',
            }),
        );
        await settleLayout(4);
        assertTouchTargetsAndInputs(shadowRoot, 'mobile:files:upload_modal');
        assertNoHorizontalOverflow(dialog, shadowRoot, 'mobile:files:upload_modal');
        findButtonByText(shadowRoot.querySelector('.ag-modal')!, '取消')!.click();
        await settleLayout(4);

        // Select a non-built-in item and open Move modal on mobile
        const nonBuiltinBtn = Array.from(shadowRoot.querySelectorAll('.ag-list-item')).find((el) =>
            el.textContent?.includes('/workspace/docs/writing-style.md'),
        ) as HTMLButtonElement | undefined;
        expect(nonBuiltinBtn).toBeTruthy();
        nonBuiltinBtn!.click();
        await settleLayout(4);

        const moveBtn = findButtonByText(shadowRoot.querySelector('.ag-main')!, '移动');
        expect(moveBtn).toBeTruthy();
        moveBtn!.click();
        await settleLayout(4);
        assertTouchTargetsAndInputs(shadowRoot, 'mobile:files:move_modal');
        assertNoHorizontalOverflow(dialog, shadowRoot, 'mobile:files:move_modal');
    });
});
