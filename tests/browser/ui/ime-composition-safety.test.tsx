import { type ComponentChild, render } from 'preact';
import { useState } from 'preact/hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { resolveActivePreset } from '@/core/config';
import { CodeEditor, TextAreaInput, TextInput } from '@/ui/components';
import { AgenticAppShell } from '@/ui/shell';
import { AGENTIC_SHELL_STYLES } from '@/ui/shell/styles';
import {
    AppStore,
    AppStoreProvider,
    createMockBackgroundTasks,
    createMockSettings,
    createMockTraces,
    createMockUIServices,
} from '@/ui/store';
import { registerStudioViews } from '@/ui/studio';
import { useDraftNumber, useDraftString, useDraftTagList } from '@/ui/studio/studio-helpers';

function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
        requestAnimationFrame(() => resolve());
    });
}

async function settleFrames(count = 4): Promise<void> {
    for (let i = 0; i < count; i += 1) {
        await nextFrame();
    }
}

function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => queueMicrotask(resolve));
}

function mountInShadow(node: ComponentChild): {
    shadowRoot: ShadowRoot;
    rerender: (next: ComponentChild) => void;
    cleanup: () => void;
} {
    const host = document.createElement('div');
    host.style.width = '480px';
    document.body.appendChild(host);
    const shadowRoot = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = AGENTIC_SHELL_STYLES;
    shadowRoot.appendChild(style);
    const container = document.createElement('div');
    shadowRoot.appendChild(container);
    render(node, container);
    return {
        shadowRoot,
        rerender: (next: ComponentChild) => render(next, container),
        cleanup: () => {
            render(null, container);
            host.remove();
        },
    };
}

let activeCleanup: (() => void) | null = null;

afterEach(() => {
    activeCleanup?.();
    activeCleanup = null;
});

describe('IME composition safety & Preact 11 rapid-typing race', () => {
    it('guards TextInput and TextAreaInput during IME composition, survives parent rerenders, deduplicates post-composition input, and syncs external updates when idle', async () => {
        const inputCommits: string[] = [];
        const textareaCommits: string[] = [];

        function Host({
            extInput,
            extArea,
            tick,
        }: {
            extInput: string;
            extArea: string;
            tick: number;
        }) {
            return (
                <div data-tick={tick}>
                    <TextInput
                        ariaLabel="ime-input"
                        value={extInput}
                        onInput={(v) => inputCommits.push(v)}
                    />
                    <TextAreaInput
                        ariaLabel="ime-textarea"
                        value={extArea}
                        onInput={(v) => textareaCommits.push(v)}
                    />
                </div>
            );
        }

        const mounted = mountInShadow(<Host extInput="init" extArea="area" tick={0} />);
        activeCleanup = mounted.cleanup;
        await settleFrames();

        const inputEl = mounted.shadowRoot.querySelector('input[aria-label="ime-input"]') as HTMLInputElement;
        const areaEl = mounted.shadowRoot.querySelector('textarea[aria-label="ime-textarea"]') as HTMLTextAreaElement;
        expect(inputEl.value).toBe('init');
        expect(areaEl.value).toBe('area');

        // Start IME composition on TextInput and type intermediate pinyin letters
        inputEl.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        for (const partial of ['init n', 'init ni', 'init nih', 'init niha', 'init nihao']) {
            inputEl.value = partial;
            inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        }
        expect(inputCommits).toEqual([]);
        expect(inputEl.value).toBe('init nihao');

        // Unrelated parent re-renders mid-composition MUST NOT overwrite dom.value
        mounted.rerender(<Host extInput="init" extArea="area" tick={1} />);
        mounted.rerender(<Host extInput="external-ignored-mid-ime" extArea="area" tick={2} />);
        expect(inputEl.value).toBe('init nihao');

        // Composition ends with Chinese characters; trailing duplicate input event from Chromium must not double-commit
        inputEl.value = 'init 你好';
        inputEl.dispatchEvent(
            new CompositionEvent('compositionend', { bubbles: true, data: '你好' }),
        );
        inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        expect(inputCommits).toEqual(['init 你好']);

        // Same IME safety on TextAreaInput
        areaEl.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        areaEl.value = 'area ceshi';
        areaEl.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        mounted.rerender(<Host extInput="init 你好" extArea="area" tick={3} />);
        expect(textareaCommits).toEqual([]);
        expect(areaEl.value).toBe('area ceshi');

        areaEl.value = 'area 测试';
        areaEl.dispatchEvent(
            new CompositionEvent('compositionend', { bubbles: true, data: '测试' }),
        );
        areaEl.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        expect(textareaCommits).toEqual(['area 测试']);

        // When NOT composing, external value changes sync cleanly to DOM
        mounted.rerender(<Host extInput="reset-input" extArea="reset-area" tick={4} />);
        expect(inputEl.value).toBe('reset-input');
        expect(areaEl.value).toBe('reset-area');
    });

    it('never rolls back dom.value on rapid same-frame keystrokes across useDraftString, useDraftTagList, and useDraftNumber with AppStore.updateSettings', async () => {
        const settings = createMockSettings();
        const presetId = settings.currentPresetId;
        const store = new AppStore({
            initialSettings: settings,
            services: createMockUIServices(),
        });

        function DraftHarness() {
            const [nameVal, setNameVal] = useState('initial');
            const [tagsVal, setTagsVal] = useState<string[]>(['alpha']);
            const [numVal, setNumVal] = useState(10);

            const nameDraft = useDraftString(
                `${presetId}:name`,
                nameVal,
                (next) => {
                    setNameVal(next);
                    void store.updateSettings((prev) => ({
                        ...prev,
                        presets: {
                            ...prev.presets,
                            [presetId]: {
                                ...prev.presets[presetId],
                                name: next,
                            },
                        },
                    }));
                },
                { allowEmpty: false },
            );

            const tagDraft = useDraftTagList(
                `${presetId}:tags`,
                tagsVal,
                (next) => {
                    setTagsVal(next);
                    void store.updateSettings((prev) => ({ ...prev }));
                },
            );

            const numDraft = useDraftNumber(
                `${presetId}:num`,
                numVal,
                (next) => {
                    setNumVal(next);
                    void store.updateSettings((prev) => ({ ...prev }));
                },
                { min: 0, max: 10000, integer: true },
            );

            return (
                <div>
                    <TextInput
                        ariaLabel="draft-name"
                        value={nameDraft.value}
                        onInput={nameDraft.onInput}
                        onChange={nameDraft.onChange}
                    />
                    <TextInput
                        ariaLabel="draft-tags"
                        value={tagDraft.value}
                        onInput={tagDraft.onInput}
                        onChange={tagDraft.onChange}
                    />
                    <TextInput
                        ariaLabel="draft-num"
                        value={numDraft.value}
                        onInput={numDraft.onInput}
                        onChange={numDraft.onChange}
                    />
                </div>
            );
        }

        const mounted = mountInShadow(
            <AppStoreProvider store={store}>
                <DraftHarness />
            </AppStoreProvider>,
        );
        activeCleanup = () => {
            mounted.cleanup();
            store.dispose();
        };
        await settleFrames();

        const nameEl = mounted.shadowRoot.querySelector('input[aria-label="draft-name"]') as HTMLInputElement;
        const tagsEl = mounted.shadowRoot.querySelector('input[aria-label="draft-tags"]') as HTMLInputElement;
        const numEl = mounted.shadowRoot.querySelector('input[aria-label="draft-num"]') as HTMLInputElement;

        // Simulate rapid keystrokes before afterPaint / requestAnimationFrame flushes
        const observedNameValues: string[] = [];
        for (const ch of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
            nameEl.value = ch;
            nameEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            await flushMicrotasks();
            observedNameValues.push(nameEl.value);
        }
        expect(observedNameValues).toEqual(['a', 'ab', 'abc', 'abcd', 'abcde']);
        await settleFrames();
        expect(nameEl.value).toBe('abcde');
        expect(resolveActivePreset(store.getSnapshot().settings).name).toBe('abcde');

        // Rapid tag list typing with trailing comma/space must not strip or revert
        for (const raw of ['alpha, b', 'alpha, be', 'alpha, bet', 'alpha, beta, ']) {
            tagsEl.value = raw;
            tagsEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            await flushMicrotasks();
        }
        expect(tagsEl.value).toBe('alpha, beta, ');
        await settleFrames();
        expect(tagsEl.value).toBe('alpha, beta, ');

        // Rapid numeric typing must not revert across microtasks/frames
        for (const raw of ['1', '12', '123', '1234']) {
            numEl.value = raw;
            numEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            await flushMicrotasks();
        }
        expect(numEl.value).toBe('1234');
        await settleFrames();
        expect(numEl.value).toBe('1234');
    });

    it('preserves IME composition in RegexView (real auto-saving view backed by useDraftString)', async () => {
        await page.viewport(1280, 800);
        const unregisterStudio = registerStudioViews();
        const store = new AppStore({
            initialSettings: createMockSettings(),
            initialTraces: createMockTraces(),
            initialBackgroundTasks: createMockBackgroundTasks(),
            initialOpen: true,
            initialTab: 'regex',
            services: createMockUIServices(),
        });

        const container = document.createElement('div');
        document.body.appendChild(container);
        render(
            <AppStoreProvider store={store}>
                <AgenticAppShell store={store} />
            </AppStoreProvider>,
            container,
        );

        activeCleanup = () => {
            render(null, container);
            container.remove();
            unregisterStudio();
            store.dispose();
        };

        await settleFrames(5);

        const dialog = document.querySelector('dialog#agentic-app') as HTMLDialogElement;
        const shadowRoot = dialog.querySelector('[data-agentic-shadow-host="true"]')?.shadowRoot as ShadowRoot;
        const nameInput = shadowRoot.querySelector('#regex-name-input') as HTMLInputElement;
        expect(nameInput).toBeTruthy();

        const initialRuleName = resolveActivePreset(store.getSnapshot().settings).regexRules[0].name;

        // First do rapid non-IME edits across microtasks within one animation frame
        for (const next of ['Rule A', 'Rule AB', 'Rule ABC']) {
            nameInput.value = next;
            nameInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            await flushMicrotasks();
            expect(nameInput.value).toBe(next);
        }
        await settleFrames(3);
        expect(nameInput.value).toBe('Rule ABC');
        expect(resolveActivePreset(store.getSnapshot().settings).regexRules[0].name).toBe('Rule ABC');

        // Then compose Chinese characters via IME while unrelated store updates occur
        nameInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        for (const partial of ['Rule ABC z', 'Rule ABC zh', 'Rule ABC zho', 'Rule ABC zhon', 'Rule ABC zhong']) {
            nameInput.value = partial;
            nameInput.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        }

        // Trigger an unrelated store re-render mid-composition
        store.pushToast('background update', 'primary');
        await flushMicrotasks();
        expect(nameInput.value).toBe('Rule ABC zhong');
        // Settings should still hold committed 'Rule ABC', not intermediate pinyin
        expect(resolveActivePreset(store.getSnapshot().settings).regexRules[0].name).toBe('Rule ABC');
        expect(initialRuleName).not.toBe('Rule ABC');

        nameInput.value = 'Rule ABC 中';
        nameInput.dispatchEvent(
            new CompositionEvent('compositionend', { bubbles: true, data: '中' }),
        );
        nameInput.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        await settleFrames(3);

        expect(nameInput.value).toBe('Rule ABC 中');
        expect(resolveActivePreset(store.getSnapshot().settings).regexRules[0].name).toBe('Rule ABC 中');
    });

    it('keeps CodeEditor stable across rapid same-frame typing, parent rerenders mid-IME, and external updates', async () => {
        const changes: string[] = [];

        function EditorHost({ value, tick }: { value: string; tick: number }) {
            return (
                <div data-tick={tick}>
                    <CodeEditor
                        value={value}
                        onChange={(next) => changes.push(next)}
                        languageHint="markdown"
                    />
                </div>
            );
        }

        let currentValue = 'start';
        const mounted = mountInShadow(
            <EditorHost
                value={currentValue}
                tick={0}
            />,
        );
        activeCleanup = mounted.cleanup;
        await settleFrames();

        const ta = mounted.shadowRoot.querySelector('textarea.ag-code-textarea') as HTMLTextAreaElement;
        const pre = mounted.shadowRoot.querySelector('pre.ag-code-highlight') as HTMLPreElement;
        expect(ta.value).toBe('start');

        // Rapid consecutive same-frame inputs paired with parent re-renders
        for (const next of ['start 1', 'start 12', 'start 123']) {
            ta.value = next;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            currentValue = next;
            mounted.rerender(<EditorHost value={currentValue} tick={next.length} />);
            await flushMicrotasks();
            expect(ta.value).toBe(next);
        }
        await settleFrames();
        expect(ta.value).toBe('start 123');
        expect(changes).toEqual(['start 1', 'start 12', 'start 123']);

        // IME composition with unrelated parent re-render
        ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        ta.value = 'start 123 nihao';
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        mounted.rerender(<EditorHost value="external-changed-mid-ime" tick={99} />);
        await settleFrames(2);
        expect(ta.value).toBe('start 123 nihao');
        expect(pre.textContent).toBe('start 123 nihao ');
        expect(changes).toEqual(['start 1', 'start 12', 'start 123']);

        ta.value = 'start 123 你好';
        ta.dispatchEvent(
            new CompositionEvent('compositionend', { bubbles: true, data: '你好' }),
        );
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        expect(changes).toEqual(['start 1', 'start 12', 'start 123', 'start 123 你好']);

        // External value syncs when not composing
        mounted.rerender(<EditorHost value="external-reset" tick={100} />);
        expect(ta.value).toBe('external-reset');
        await settleFrames(2);
        expect(pre.textContent).toBe('external-reset ');
    });
});
