import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { resolveActivePreset } from '@/core/config';
import { buildWorldInfoTriggerRuleId } from '@/core/triggers';
import type { ClassifiedLoreEntry } from '@/core/types';
import { setLocale } from '@/ui/i18n';
import { AgenticAppShell } from '@/ui/shell';
import {
    AppStore,
    AppStoreProvider,
    createMockSettings,
    createMockUIServices,
} from '@/ui/store';
import { registerStudioViews } from '@/ui/studio';

function nextFrame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(frames = 4): Promise<void> {
    for (let i = 0; i < frames; i += 1) {
        await nextFrame();
    }
}

function getShadowRoot(): ShadowRoot {
    const dialog = document.querySelector('dialog#agentic-app');
    const host = dialog?.querySelector('[data-agentic-shadow-host="true"]') as HTMLElement | null;
    if (!host?.shadowRoot) {
        throw new Error('Expected open ShadowRoot inside <dialog id="agentic-app">');
    }
    return host.shadowRoot;
}

describe('PipelineView per-task non-blocking UI toggle (preset & scanned WI rules)', () => {
    let cleanup: (() => void) | null = null;

    beforeEach(async () => {
        setLocale('zh-CN');
        await page.viewport(1280, 820);
    });

    afterEach(() => {
        cleanup?.();
        cleanup = null;
    });

    it('toggles 不阻塞主生成 on both preset rules and scanned WI rules without cloning WI text, and exposes context menu items', async () => {
        const unregisterStudio = registerStudioViews();
        const mockSettings = createMockSettings();
        const presetId = mockSettings.currentPresetId;
        const presetRule = mockSettings.presets[presetId].triggers[0];
        presetRule.barrier = 'turn';
        // Plant a stale override on the preset rule to verify toggle cleans it up
        mockSettings.presets[presetId].triggerBarrierOverrides = {
            [presetRule.id]: 'turn',
        };

        const wiBlockingUid = 701;
        const wiNonBlockingUid = 702;
        const wiParallelUid = 703;
        const wiBlockingRuleId = buildWorldInfoTriggerRuleId('StoryBook', wiBlockingUid);
        const wiNonBlockingRuleId = buildWorldInfoTriggerRuleId('StoryBook', wiNonBlockingUid);
        const wiParallelRuleId = buildWorldInfoTriggerRuleId('StoryBook', wiParallelUid);

        const scannedLore: ClassifiedLoreEntry[] = [
            {
                entry: {
                    uid: wiBlockingUid,
                    world: 'StoryBook',
                    comment: '状态栏变量更新',
                    content: '@@variables_json\n根据本轮对话更新角色好感度与位置。',
                    keys: [],
                    keysecondary: [],
                    constant: false,
                    selective: false,
                    disable: false,
                    position: 0,
                    depth: 4,
                    order: 100,
                    role: 0,
                },
                category: 'dynamic_or_trigger',
                vfsPath: `/lore/StoryBook/${wiBlockingUid}`,
                slug: 'vars_blocking',
                decorators: [{ name: '@@variables_json', rawArgs: '', args: [], params: {} }],
                cleanContent: '根据本轮对话更新角色好感度与位置。',
                charCount: 18,
            },
            {
                entry: {
                    uid: wiNonBlockingUid,
                    world: 'StoryBook',
                    comment: '异步记忆摘录',
                    content: '@@variables_json\n@@nowait\n后台总结记忆。',
                    keys: [],
                    keysecondary: [],
                    constant: false,
                    selective: false,
                    disable: false,
                    position: 0,
                    depth: 4,
                    order: 100,
                    role: 0,
                },
                category: 'dynamic_or_trigger',
                vfsPath: `/lore/StoryBook/${wiNonBlockingUid}`,
                slug: 'vars_nowait',
                decorators: [
                    { name: '@@variables_json', rawArgs: '', args: [], params: {} },
                    { name: '@@nowait', rawArgs: '', args: [], params: {} },
                ],
                cleanContent: '后台总结记忆。',
                charCount: 7,
            },
            {
                entry: {
                    uid: wiParallelUid,
                    world: 'StoryBook',
                    comment: '并行世界书任务',
                    content: '@@variables_json\n@@nowait none\n后台并行记录。',
                    keys: [],
                    keysecondary: [],
                    constant: false,
                    selective: false,
                    disable: false,
                    position: 0,
                    depth: 4,
                    order: 100,
                    role: 0,
                },
                category: 'dynamic_or_trigger',
                vfsPath: `/lore/StoryBook/${wiParallelUid}`,
                slug: 'vars_nowait_none',
                decorators: [
                    { name: '@@variables_json', rawArgs: '', args: [], params: {} },
                    { name: '@@nowait', rawArgs: 'none', args: ['none'], params: {} },
                ],
                cleanContent: '后台并行记录。',
                charCount: 7,
            },
        ];

        const baseServices = createMockUIServices();
        const store = new AppStore({
            initialSettings: mockSettings,
            initialOpen: true,
            initialTab: 'pipeline',
            services: {
                ...baseServices,
                listClassifiedLoreEntries: async () => ({
                    entries: scannedLore,
                    isHollowCard: false,
                }),
            },
        });

        const container = document.createElement('div');
        document.body.appendChild(container);
        render(
            <AppStoreProvider store={store}>
                <AgenticAppShell store={store} />
            </AppStoreProvider>,
            container,
        );
        cleanup = () => {
            render(null, container);
            container.remove();
            unregisterStudio();
            store.dispose();
        };

        await settle(8);
        const sr = getShadowRoot();

        // 1. Preset rule: initially blocking ('turn') -> toggle ON -> barrier='self', stale override deleted
        const presetRuleBtn = sr.querySelector<HTMLButtonElement>(
            `[data-pipeline-rule-id="${presetRule.id}"]`,
        );
        expect(presetRuleBtn).not.toBeNull();
        expect(presetRuleBtn?.textContent).toContain('阻塞主生成');
        presetRuleBtn?.click();
        await settle(4);

        const presetToggleWrap = sr.querySelector<HTMLElement>(
            `[data-pipeline-nonblocking-control="${presetRule.id}"]`,
        );
        const presetSwitch = presetToggleWrap?.querySelector<HTMLButtonElement>('button[role="switch"]');
        expect(presetSwitch).not.toBeNull();
        expect(presetSwitch?.getAttribute('aria-checked')).toBe('false');
        // Verify >= 40x40px touch target
        const presetSwitchRect = presetSwitch!.getBoundingClientRect();
        expect(presetSwitchRect.width).toBeGreaterThanOrEqual(40);
        expect(presetSwitchRect.height).toBeGreaterThanOrEqual(40);

        presetSwitch?.click();
        await settle(4);

        let activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggers.find((r) => r.id === presetRule.id)?.barrier).toBe('self');
        expect(activePreset.triggerBarrierOverrides?.[presetRule.id]).toBeUndefined();
        expect(
            sr.querySelector(`[data-pipeline-rule-id="${presetRule.id}"]`)?.textContent,
        ).toContain('不阻塞');

        // Toggle preset rule back OFF -> barrier='turn'
        presetToggleWrap?.querySelector<HTMLButtonElement>('button[role="switch"]')?.click();
        await settle(4);
        activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggers.find((r) => r.id === presetRule.id)?.barrier).toBe('turn');

        // 2. Scanned WI blocking rule (@@variables_json): toggle ON -> triggerBarrierOverrides[id] = 'self', NO cloning!
        const initialTriggerCount = activePreset.triggers.length;
        const wiBlockingBtn = sr.querySelector<HTMLButtonElement>(
            `[data-pipeline-rule-id="${wiBlockingRuleId}"]`,
        );
        expect(wiBlockingBtn).not.toBeNull();
        expect(wiBlockingBtn?.textContent).toContain('阻塞主生成');
        wiBlockingBtn?.click();
        await settle(4);

        const wiToggleWrap = sr.querySelector<HTMLElement>(
            `[data-pipeline-nonblocking-control="${wiBlockingRuleId}"]`,
        );
        const wiSwitch = wiToggleWrap?.querySelector<HTMLButtonElement>('button[role="switch"]');
        expect(wiSwitch).not.toBeNull();
        expect(wiSwitch?.getAttribute('aria-checked')).toBe('false');

        wiSwitch?.click();
        await settle(4);
        activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggers.length).toBe(initialTriggerCount);
        expect(activePreset.triggerBarrierOverrides?.[wiBlockingRuleId]).toBe('self');
        expect(
            sr.querySelector(`[data-pipeline-rule-id="${wiBlockingRuleId}"]`)?.textContent,
        ).toContain('不阻塞');

        // Toggle scanned WI blocking rule back OFF -> deletes override (base compiled barrier is 'turn')
        sr.querySelector<HTMLElement>(
            `[data-pipeline-nonblocking-control="${wiBlockingRuleId}"]`,
        )
            ?.querySelector<HTMLButtonElement>('button[role="switch"]')
            ?.click();
        await settle(4);
        activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggerBarrierOverrides?.[wiBlockingRuleId]).toBeUndefined();
        expect(activePreset.triggers.length).toBe(initialTriggerCount);

        // 3. Scanned WI non-blocking rule (@@variables_json + @@nowait): toggle OFF via context menu -> sets 'turn' override!
        const wiNoWaitBtn = sr.querySelector<HTMLButtonElement>(
            `[data-pipeline-rule-id="${wiNonBlockingRuleId}"]`,
        );
        expect(wiNoWaitBtn).not.toBeNull();
        expect(wiNoWaitBtn?.textContent).toContain('不阻塞');

        wiNoWaitBtn?.dispatchEvent(
            new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: 120,
                clientY: 220,
            }),
        );
        await settle(4);

        const ctxToggle = sr.querySelector<HTMLButtonElement>(
            '[data-ctx-item-id="toggle-non-blocking"]',
        );
        expect(ctxToggle).not.toBeNull();
        expect(ctxToggle?.textContent).toContain('不阻塞主生成');
        ctxToggle?.click();
        await settle(4);

        activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggerBarrierOverrides?.[wiNonBlockingRuleId]).toBe('turn');
        expect(activePreset.triggers.length).toBe(initialTriggerCount);
        expect(
            sr.querySelector(`[data-pipeline-rule-id="${wiNonBlockingRuleId}"]`)?.textContent,
        ).toContain('阻塞主生成');

        // 3b. Regression #4: @@nowait none rule toggled OFF then back ON restores 'none' by deleting override
        const wiParallelBtn = sr.querySelector<HTMLButtonElement>(
            `[data-pipeline-rule-id="${wiParallelRuleId}"]`,
        );
        expect(wiParallelBtn).not.toBeNull();
        wiParallelBtn?.click();
        await settle(4);
        const parallelSwitch = () =>
            sr
                .querySelector<HTMLElement>(
                    `[data-pipeline-nonblocking-control="${wiParallelRuleId}"]`,
                )
                ?.querySelector<HTMLButtonElement>('button[role="switch"]');
        expect(parallelSwitch()?.getAttribute('aria-checked')).toBe('true');

        // Toggle OFF -> overrides to 'turn'
        parallelSwitch()?.click();
        await settle(4);
        activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggerBarrierOverrides?.[wiParallelRuleId]).toBe('turn');

        // Toggle back ON -> deletes redundant override so base 'none' is preserved!
        parallelSwitch()?.click();
        await settle(4);
        activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggerBarrierOverrides?.[wiParallelRuleId]).toBeUndefined();
        expect(
            sr.querySelector(`[data-pipeline-rule-id="${wiParallelRuleId}"] .ag-badge`)?.getAttribute('title'),
        ).toContain('barrier: none');

        // 3c. Regression #4: importing a scanned WI rule with an active override cleans up triggerBarrierOverrides[id]
        sr.querySelector<HTMLButtonElement>(`[data-pipeline-rule-id="${wiNonBlockingRuleId}"]`)?.click();
        await settle(4);
        expect(
            resolveActivePreset(store.getSnapshot().settings).triggerBarrierOverrides?.[
                wiNonBlockingRuleId
            ],
        ).toBe('turn');
        const importBtn = Array.from(sr.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            b.textContent?.includes('导入到预设以便编辑'),
        );
        expect(importBtn).toBeDefined();
        importBtn?.click();
        await settle(4);
        activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggers.find((r) => r.id === wiNonBlockingRuleId)?.barrier).toBe('turn');
        expect(activePreset.triggerBarrierOverrides?.[wiNonBlockingRuleId]).toBeUndefined();

        // 4. Also verify context menu on preset rule works & mobile viewport touch target >= 40x40px
        presetRuleBtn?.dispatchEvent(
            new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: 120,
                clientY: 160,
            }),
        );
        await settle(4);
        const presetCtxToggle = sr.querySelector<HTMLButtonElement>(
            '[data-ctx-item-id="toggle-non-blocking"]',
        );
        expect(presetCtxToggle).not.toBeNull();
        presetCtxToggle?.click();
        await settle(4);
        activePreset = resolveActivePreset(store.getSnapshot().settings);
        expect(activePreset.triggers.find((r) => r.id === presetRule.id)?.barrier).toBe('self');

        // Switch to Light theme + Mobile viewport (390x844) and confirm >= 40x40px switch
        await store.setThemeMode('light');
        await page.viewport(390, 844);
        await settle(6);
        sr.querySelector<HTMLButtonElement>(`[data-pipeline-rule-id="${wiBlockingRuleId}"]`)?.click();
        await settle(4);
        const mobileSwitch = sr
            .querySelector<HTMLElement>(`[data-pipeline-nonblocking-control="${wiBlockingRuleId}"]`)
            ?.querySelector<HTMLButtonElement>('button[role="switch"]');
        expect(mobileSwitch).not.toBeNull();
        const mobileRect = mobileSwitch!.getBoundingClientRect();
        expect(mobileRect.width).toBeGreaterThanOrEqual(40);
        expect(mobileRect.height).toBeGreaterThanOrEqual(40);
    });
});
