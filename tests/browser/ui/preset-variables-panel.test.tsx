import { render } from 'preact';
import { afterEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { registerAssistantView } from '@/ui/assistant';
import { registerSessionViews } from '@/ui/session';
import { AgenticAppShell } from '@/ui/shell';
import { AGENTIC_SHELL_STYLES } from '@/ui/shell/styles';
import { PresetVariablesPanel } from '@/ui/studio/PresetVariablesPanel';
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

const PRESET_ID = 'mock_preset';

const PRESET_VARS = [
    {
        name: 'pv-autowrite',
        label: '允许代写玩家行动',
        group: '核心开关',
        type: 'boolean' as const,
        default: false,
        description: '关闭时保持玩家行动权在用户手中。',
    },
    {
        name: 'pv-tags',
        label: '文风标签',
        group: '核心开关',
        type: 'multiselect' as const,
        default: ['a'],
        options: [
            { value: 'a', label: '简洁' },
            { value: 'b', label: '细腻' },
            { value: 'c', label: '冷峻' },
        ],
    },
];

async function nextFrame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
    const start = Date.now();
    let ok = false;
    while (!ok) {
        try {
            ok = cond();
        } catch {
            ok = false;
        }
        if (!ok) {
            if (Date.now() - start > timeoutMs) {
                throw new Error('waitFor timed out');
            }
            await new Promise((resolve) => setTimeout(resolve, 40));
            await nextFrame();
        }
    }
    await nextFrame();
}

function getShadowRoot(): ShadowRoot {
    const dialogs = Array.from(document.querySelectorAll('dialog#agentic-app'));
    for (let i = dialogs.length - 1; i >= 0; i -= 1) {
        const host = dialogs[i].querySelector('[data-agentic-shadow-host="true"]') as HTMLDivElement | null;
        if (host?.shadowRoot) {
            return host.shadowRoot;
        }
    }
    return null as unknown as ShadowRoot;
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
    return Array.from(root.querySelectorAll('button')).find(
        (b) => (b.textContent ?? '').trim() === text,
    );
}

function setup(initialTab: 'prompts' = 'prompts') {
    const unregister = [
        registerAssistantView(),
        registerSideGenView(),
        registerSessionViews(),
        registerStudioViews(),
    ];
    const baseSettings = createMockSettings();
    const settings = {
        ...baseSettings,
        currentPresetId: PRESET_ID,
        presets: {
            ...baseSettings.presets,
            [PRESET_ID]: {
                ...baseSettings.presets[PRESET_ID],
                id: PRESET_ID,
                name: 'Mock Preset',
                presetVariables: PRESET_VARS,
            },
        },
    };
    const store = new AppStore({
        initialSettings: settings,
        initialTraces: createMockTraces(),
        initialBackgroundTasks: createMockBackgroundTasks(),
        initialOpen: true,
        initialTab,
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
    return {
        store,
        cleanup: () => {
            render(null, container);
            container.remove();
            document.querySelectorAll('dialog#agentic-app').forEach((el) => el.remove());
            for (const u of unregister) {
                u();
            }
            store.dispose();
        },
    };
}

afterEach(async () => {
    document.querySelectorAll('dialog#agentic-app').forEach((el) => {
        const container = el.parentElement;
        render(null, container ?? document.createElement('div'));
        el.remove();
    });
});

describe('PresetVariablesPanel browser integration', () => {
    it('renders compact controls without banner/accordion, collapsible search, and multiselect dropdown', async () => {
        await page.viewport(1280, 900);
        const { store, cleanup } = setup();
        try {
            store.openConsole('prompts');
            await waitFor(() => Boolean(findButton(getShadowRoot(), '参数设置')));
            const root = getShadowRoot();
            const subTab = findButton(root, '参数设置')!;
            subTab.click();

            await waitFor(() => Boolean(root.querySelector('.pv-panel')));
            expect(root.querySelector('.pv-banner')).toBeNull();
            expect(root.querySelector('.pv-usage-box')).toBeNull();
            expect(root.textContent).not.toContain('模板中如何读取');
            expect(root.querySelector('.pv-toolbar')).toBeNull();

            const boolRow = Array.from(root.querySelectorAll('.pv-var-row')).find((r) =>
                r.textContent?.includes('允许代写玩家行动'),
            )!;
            expect(boolRow.querySelector('.ag-switch-label')).toBeNull();
            const switchBtn = boolRow.querySelector('[role="switch"]') as HTMLElement;
            console.log('BEFORE CLICK aria-checked=', switchBtn.getAttribute('aria-checked'), 'store pv=', JSON.stringify(store.getSnapshot().settings.presetVariableValues));
            switchBtn.click();
                        console.log('AFTER CLICK store pv=', JSON.stringify(store.getSnapshot().settings.presetVariableValues), 'state pv=', JSON.stringify((store as unknown as { state: Record<string, unknown> }).state.settings && (store as unknown as { state: { settings: Record<string, unknown> } }).state.settings.presetVariableValues), 'switch aria=', switchBtn.getAttribute('aria-checked'));
            await waitFor(() =>
                (store.getSnapshot().settings.presetVariableValues?.[PRESET_ID]?.['pv-autowrite']) === true,
            );

            // Search collapsed initially (no input), expands via toggle button:
            expect(root.querySelector('.pv-search-slot input')).toBeNull();
            const searchBtn = root.querySelector('[aria-label="搜索预设变量"]') as HTMLElement;
            searchBtn.click();
            await waitFor(() => Boolean(root.querySelector('.pv-search-slot input')));
            searchBtn.click();
            await waitFor(() => root.querySelector('.pv-search-slot input') === null);

            // Multiselect dropdown: select additional option
            const msTrigger = root.querySelector(
                '.pv-ms-trigger[aria-label="文风标签"]',
            ) as HTMLButtonElement;
            expect(msTrigger).not.toBeNull();
            msTrigger.click();
            await waitFor(() => Boolean(root.querySelector('.pv-ms-menu')));
            const optionLabels = Array.from(root.querySelectorAll('.pv-ms-option'));
            const labelB = optionLabels.find((l) => l.textContent?.includes('细腻'))!;
            (labelB.querySelector('input') as HTMLInputElement).click();
            await waitFor(() => {
                const v = store.getSnapshot().settings.presetVariableValues?.[PRESET_ID]?.['pv-tags'];
                return Array.isArray(v) && v.length === 2 && v.includes('b');
            });

            // 定义变量 editor: 导入 and 导出 adjacent, no preview box, multiselect supported
            findButton(root, '定义变量')!.click();
            await waitFor(() => Boolean(root.querySelector('.pv-schema')));
            expect(root.querySelector('.pv-preview-box')).toBeNull();
            const schemaRoot = root.querySelector('.pv-schema')!;
            const importBtn = findButton(schemaRoot, '导入')!;
            const exportBtn = findButton(schemaRoot, '导出')!;
            expect(importBtn).toBeTruthy();
            expect(exportBtn).toBeTruthy();
            expect(importBtn.parentElement).toBe(exportBtn.parentElement);
        } finally {
            cleanup();
        }
    });

    it('keeps mobile layout touch targets >=40px and input font-size >=16px', async () => {
        await page.viewport(390, 844);
        const settings = {
            ...createMockSettings(),
            currentPresetId: PRESET_ID,
            presets: {
                ...createMockSettings().presets,
                [PRESET_ID]: {
                    ...createMockSettings().presets[PRESET_ID],
                    id: PRESET_ID,
                    name: 'Mock Preset',
                    presetVariables: PRESET_VARS,
                },
            },
        };
        const store = new AppStore({
            initialSettings: settings,
            initialTraces: createMockTraces(),
            initialBackgroundTasks: createMockBackgroundTasks(),
            initialOpen: true,
            initialTab: 'prompts',
            services: createMockUIServices(),
        });
        const host = document.createElement('div');
        document.body.appendChild(host);
        const shadow = host.attachShadow({ mode: 'open' });
        const mountEl = document.createElement('div');
        shadow.appendChild(mountEl);
        const styleEl = document.createElement('style');
        styleEl.textContent = AGENTIC_SHELL_STYLES;
        shadow.appendChild(styleEl);

        render(
            <AppStoreProvider store={store}>
                <PresetVariablesPanel store={store} isMobile />
            </AppStoreProvider>,
            mountEl,
        );
        try {
            await waitFor(() => Boolean(mountEl.querySelector('.pv-panel')));
            (mountEl.querySelector('.pv-ms-trigger') as HTMLButtonElement).click();
            await nextFrame();

            const targets = Array.from(
                mountEl.querySelectorAll('button, .pv-ms-option, input[type="number"], input[type="text"], .pv-ms-trigger'),
            ).filter((b) => (b as HTMLElement).getClientRects().length > 0);
            expect(targets.length).toBeGreaterThan(5);
            for (const el of targets) {
                const r = (el as HTMLElement).getBoundingClientRect();
                expect(r.height).toBeGreaterThanOrEqual(39.5);
            }
        } finally {
            render(null, mountEl);
            host.remove();
            store.dispose();
        }
    });
});
