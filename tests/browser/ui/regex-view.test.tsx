import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { resolveActivePreset } from '@/core/config';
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
        initialTab: 'regex',
        services: createMockUIServices(),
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

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
    const proto =
        el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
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
        const name = el.getAttribute('aria-label') || el.getAttribute('id') || el.tagName;
        expect(fontSize, `${label}: "${name}" fontSize >= 16px`).toBeGreaterThanOrEqual(16);
    }
}

function assertNoHorizontalOverflow(dialog: HTMLDialogElement, shadowRoot: ShadowRoot, label: string): void {
    expect(dialog.scrollWidth, `${label}: dialog overflow`).toBeLessThanOrEqual(dialog.clientWidth + 1);
    for (const selector of ['.ag-console', '.ag-main', '.ag-view-scroll', '.ag-split-detail', '.ag-stack-body']) {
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

describe('RegexView (compact stage, multi-stage selection & live tester)', () => {
    let harness: MountedHarness | null = null;

    beforeEach(async () => {
        await page.viewport(1280, 800);
    });

    afterEach(async () => {
        harness?.cleanup();
        harness = null;
        await page.viewport(1280, 800);
    });

    it('supports plain Chinese stage labels, multi-stage toggling with compact (历史归档过滤), live compact pipeline preview, and mobile viewport compliance', async () => {
        for (const vp of [
            { label: 'desktop', width: 1280, height: 800, isMobile: false },
            { label: 'mobile', width: 390, height: 844, isMobile: true },
        ]) {
            harness?.cleanup();
            harness = null;
            await page.viewport(vp.width, vp.height);

            harness = createHarness();
            await settleLayout(5);

            const { dialog, shadowRoot } = getShellElements();

            // On mobile, open the first rule from master list into stack detail view
            if (vp.isMobile) {
                const firstItem = shadowRoot.querySelector('.ag-list-item') as HTMLButtonElement | null;
                expect(firstItem, 'mobile: expected regex rule item').toBeTruthy();
                firstItem!.click();
                await settleLayout(4);
            }

            // 1. All 4 stage toggles render with crisp plain Chinese labels
            const displayToggle = shadowRoot.querySelector('[data-regex-stage-toggle="display"]') as HTMLButtonElement | null;
            const ingestToggle = shadowRoot.querySelector('[data-regex-stage-toggle="ingest"]') as HTMLButtonElement | null;
            const loreToggle = shadowRoot.querySelector('[data-regex-stage-toggle="lore_read"]') as HTMLButtonElement | null;
            const compactToggle = shadowRoot.querySelector('[data-regex-stage-toggle="compact"]') as HTMLButtonElement | null;

            expect(displayToggle?.textContent?.trim()).toBe('展示清洗');
            expect(ingestToggle?.textContent?.trim()).toBe('入库清洗');
            expect(loreToggle?.textContent?.trim()).toBe('世界书读取清洗');
            expect(compactToggle?.textContent?.trim()).toBe('历史归档过滤');

            assertTouchTargetsAndInputs(shadowRoot, `${vp.label}:regex:initial`);
            assertNoHorizontalOverflow(dialog, shadowRoot, `${vp.label}:regex:initial`);

            // 2. Toggle compact stage ON alongside existing stage -> persists rule.stages
            const ruleBefore = resolveActivePreset(harness.store.getSnapshot().settings).regexRules[0];
            const initialStage = ruleBefore.stage;
            if (initialStage !== 'compact') {
                compactToggle!.click();
                await settleLayout(4);

                const ruleAfter = resolveActivePreset(harness.store.getSnapshot().settings).regexRules[0];
                expect(ruleAfter.stages).toContain(initialStage);
                expect(ruleAfter.stages).toContain('compact');
                expect(compactToggle!.getAttribute('aria-pressed')).toBe('true');
            }

            // 3. Configure pattern + replace + live preview in 'compact' (历史归档过滤) pipeline mode
            const patternInput = shadowRoot.querySelector('#regex-pattern-input') as HTMLInputElement;
            const replaceInput = shadowRoot.querySelector('#regex-replace-input') as HTMLInputElement;
            const sampleInput = shadowRoot.querySelector('#regex-sample-input') as HTMLTextAreaElement;
            const stageSelect = shadowRoot.querySelector('#regex-preview-stage-select') as HTMLSelectElement;

            expect(stageSelect).toBeTruthy();
            const optionLabels = Array.from(stageSelect.options).map((o) => o.textContent ?? '');
            expect(optionLabels.some((lbl) => lbl.includes('历史归档过滤'))).toBe(true);

            patternInput.focus();
            setInputValue(patternInput, '/<!--([\\s\\S]*?)-->/g');
            setInputValue(replaceInput, '');
            setInputValue(sampleInput, '干净正文<!-- status: hidden -->');
            stageSelect.value = 'compact';
            stageSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

            // Switch preview mode to stage_pipeline
            const pipelineRadio = Array.from(shadowRoot.querySelectorAll('button[role="radio"]')).find(
                (el) => el.textContent?.trim() === '同阶段串联',
            ) as HTMLButtonElement | undefined;
            expect(pipelineRadio).toBeTruthy();
            pipelineRadio!.click();
            await settleLayout(4);

            const preBlocks = Array.from(shadowRoot.querySelectorAll('pre.ag-pre'));
            const outputPre = preBlocks[preBlocks.length - 1];
            expect(outputPre?.textContent).toBe('干净正文');
            expect(shadowRoot.textContent).toContain('阶段管线串联输出（历史归档过滤）');

            assertTouchTargetsAndInputs(shadowRoot, `${vp.label}:regex:after-edit`);
            assertNoHorizontalOverflow(dialog, shadowRoot, `${vp.label}:regex:after-edit`);
        }
    });
});
