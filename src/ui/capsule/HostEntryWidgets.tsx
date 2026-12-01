import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CapsulePersistMode, CapsulePosition, MessageTarget, RunMode } from '@/core/types';
import { subscribeLocale, t, useI18n } from '@/ui/i18n';
import {
    type AppStore,
    type AppStoreState,
    getDefaultAppStore,
} from '@/ui/store';

function useWidgetStoreSlice<T>(
    store: AppStore,
    selector: (state: AppStoreState) => T,
): T {
    const selectorRef = useRef(selector);
    selectorRef.current = selector;

    const [selected, setSelected] = useState<T>(() => selectorRef.current(store.getSnapshot()));
    const latestRef = useRef<T>(selected);
    latestRef.current = selected;

    useEffect(() => {
        const sync = () => {
            const next = selectorRef.current(store.getSnapshot());
            if (!Object.is(latestRef.current, next)) {
                latestRef.current = next;
                setSelected(next);
            }
        };
        sync();
        return store.subscribe(sync);
    }, [store]);

    return selected;
}

function getRunModeMeta(): Record<
    RunMode,
    { label: string; shortLabel: string; desc: string }
> {
    return {
        off: {
            label: t('已关闭'),
            shortLabel: t('关闭'),
            desc: t('扩展完全休眠：走酒馆原生生成，不拦截也不触发后台 Agent。'),
        },
        companion: {
            label: t('伴生模式'),
            shortLabel: t('伴生'),
            desc: t('主回复走 ST 原生管线；保留后台触发、世界书覆写与状态胶囊。'),
        },
        takeover: {
            label: t('完全接管'),
            shortLabel: t('接管'),
            desc: t('ST-Agentic 全链路接管单聊：三层 KV Cache、VFS 工具与 0ms 流式上屏。'),
        },
    };
}

const EXTENSIONS_CARD_STYLES = `
.agentic_settings .ag-ext-content {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 4px 2px 6px;
}
.agentic_settings .ag-ext-header-status {
    font-weight: 400;
    opacity: 0.75;
}
.agentic_settings .ag-ext-modes {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
}
.agentic_settings .ag-ext-mode-btn {
    width: auto;
    margin: 0;
    justify-content: center;
    white-space: nowrap;
    opacity: 0.72;
}
.agentic_settings .ag-ext-mode-btn[data-active="true"] {
    opacity: 1;
    font-weight: 700;
    filter: none;
    border-color: var(--SmartThemeQuoteColor, currentColor);
}
.agentic_settings .ag-ext-desc {
    display: block;
    opacity: 0.75;
    line-height: 1.4;
}
.agentic_settings .ag-ext-select {
    width: 100%;
    margin: 0;
}
.agentic_settings .ag-ext-open-btn {
    width: 100%;
    justify-content: center;
    margin: 2px 0 0;
}
`;

export interface ExtensionsSettingsCardProps {
    store?: AppStore;
    className?: string;
}

/**
 * Native SillyTavern `.inline-drawer` settings block for `#extensions_settings`:
 * 3-mode selector (`off` | `companion` | `takeover`), preset selector,
 * status summary in the collapsible header, and an `[打开控制台]` button.
 */
export function ExtensionsSettingsCard({
    store: propStore,
    className,
}: ExtensionsSettingsCardProps) {
    const { locale } = useI18n();
    const store = propStore ?? getDefaultAppStore();
    const runMode = useWidgetStoreSlice(store, (s) => s.runMode);
    const currentPresetId = useWidgetStoreSlice(store, (s) => s.settings.currentPresetId);
    const presets = useWidgetStoreSlice(store, (s) => s.settings.presets);
    const capsulePersistMode = useWidgetStoreSlice(
        store,
        (s) => s.settings.capsulePersistMode ?? 'auto_hide',
    );
    const capsulePosition = useWidgetStoreSlice(
        store,
        (s) => s.settings.capsulePosition ?? 'bottom',
    );

    const presetList = useMemo(() => Object.values(presets), [presets]);
    const runModeMetaMap = useMemo(() => getRunModeMeta(), [locale]);
    const modeMeta = runModeMetaMap[runMode];

    return (
        <div
            class={className ? `agentic_settings ${className}` : 'agentic_settings'}
            data-agentic-settings-card="true"
        >
            <style data-agentic-ext-card-styles="true">{EXTENSIONS_CARD_STYLES}</style>

            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>
                        ST-Agentic
                        <small class="ag-ext-header-status" data-status-mode={runMode}>
                            {' · '}
                            {modeMeta.label}
                        </small>
                    </b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down" />
                </div>

                <div class="inline-drawer-content">
                    <div class="ag-ext-content">
                        <label>{t('运行模式')}</label>
                        <div
                            class="flex-container flexGap5 ag-ext-modes"
                            role="group"
                            aria-label={t('ST-Agentic 运行模式')}
                        >
                            {(['off', 'companion', 'takeover'] as const).map((mode) => {
                                const active = runMode === mode;
                                return (
                                    <div
                                        key={mode}
                                        role="button"
                                        tabIndex={0}
                                        class="menu_button ag-ext-mode-btn"
                                        data-mode={mode}
                                        data-active={active ? 'true' : 'false'}
                                        aria-pressed={active}
                                        onClick={() => void store.setRunMode(mode)}
                                        onKeyDown={(event) => {
                                            if (event.key === 'Enter' || event.key === ' ') {
                                                event.preventDefault();
                                                void store.setRunMode(mode);
                                            }
                                        }}
                                    >
                                        {runModeMetaMap[mode].shortLabel}
                                    </div>
                                );
                            })}
                        </div>

                        <small class="ag-ext-desc">{modeMeta.desc}</small>

                        <label for="agentic_ext_preset_select">{t('当前预设')}</label>
                        <select
                            id="agentic_ext_preset_select"
                            class="text_pole ag-ext-select"
                            value={currentPresetId}
                            onChange={(event) => {
                                void store.setCurrentPreset(event.currentTarget.value);
                            }}
                        >
                            {presetList.map((preset) => (
                                <option key={preset.id} value={preset.id}>
                                    {preset.name}
                                </option>
                            ))}
                        </select>

                        <label for="agentic_ext_capsule_persist_select">{t('底部指示条显示')}</label>
                        <select
                            id="agentic_ext_capsule_persist_select"
                            class="text_pole ag-ext-select"
                            data-agentic-capsule-persist-select="true"
                            value={capsulePersistMode}
                            onChange={(event) => {
                                const nextMode: CapsulePersistMode =
                                    event.currentTarget.value === 'keep' ? 'keep' : 'auto_hide';
                                void store.updateSettings((prev) => ({
                                    ...prev,
                                    capsulePersistMode: nextMode,
                                }));
                            }}
                        >
                            <option value="auto_hide">
                                {t('空闲自动隐藏（默认，报错保留直到重试成功）')}
                            </option>
                            <option value="keep">{t('始终保留显示')}</option>
                        </select>

                        <label for="agentic_ext_capsule_position_select">{t('底部指示条位置')}</label>
                        <select
                            id="agentic_ext_capsule_position_select"
                            class="text_pole ag-ext-select"
                            data-agentic-capsule-position-select="true"
                            value={capsulePosition}
                            onChange={(event) => {
                                const nextPosition: CapsulePosition =
                                    event.currentTarget.value === 'top' ? 'top' : 'bottom';
                                void store.updateSettings((prev) => ({
                                    ...prev,
                                    capsulePosition: nextPosition,
                                }));
                            }}
                        >
                            <option value="bottom">{t('消息底部（默认）')}</option>
                            <option value="top">{t('消息顶部')}</option>
                        </select>

                        <div
                            role="button"
                            tabIndex={0}
                            class="menu_button menu_button_icon ag-ext-open-btn"
                            onClick={() => store.openConsole()}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault();
                                    store.openConsole();
                                }
                            }}
                        >
                            <i class="fa-solid fa-sliders" aria-hidden="true" />
                            <span>{t('打开控制台')}</span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}

/**
 * Mount `<ExtensionsSettingsCard />` into a host container (such as `#extensions_settings`)
 * and return an unmount cleanup callback.
 */
export function mountExtensionsSettingsCard(
    container: HTMLElement,
    store: AppStore = getDefaultAppStore(),
): () => void {
    const existing = container.querySelector('[data-agentic-settings-mount]');
    if (existing) {
        existing.remove();
    }

    const mountRoot = document.createElement('div');
    mountRoot.setAttribute('data-agentic-settings-mount', 'true');
    container.appendChild(mountRoot);

    render(<ExtensionsSettingsCard store={store} />, mountRoot);

    return () => {
        render(null, mountRoot);
        mountRoot.remove();
    };
}

export type ExtensionsMenuActionId = 'assistant' | 'rerun_after_turn';

export interface ExtensionsMenuOptions {
    target?: MessageTarget;
    onAction?: (action: ExtensionsMenuActionId) => void;
}

interface BuiltMenuItem {
    row: HTMLElement;
    updateLabels: () => void;
}

function buildExtensionsMenuItemEntries(
    store: AppStore = getDefaultAppStore(),
    options: ExtensionsMenuOptions = {},
): BuiltMenuItem[] {
    const specs: Array<{
        id: string;
        action: ExtensionsMenuActionId;
        iconClass: string;
        getLabel: () => string;
        getTitle: () => string;
        run: () => void;
    }> = [
        {
            id: 'agentic_menu_assistant',
            action: 'assistant',
            iconClass: 'fa-robot',
            getLabel: () => t('打开 Agentic 助手'),
            getTitle: () => t('打开 ST-Agentic 独立助手工作台（4 档权限模式 · 0 占用主线上下文）'),
            run: () => {
                const target = options.target ?? store.getSnapshot().activeTarget;
                store.openConsole('assistant', {
                    messageId: target.messageId,
                    swipeId: target.swipeId,
                });
                options.onAction?.('assistant');
            },
        },
        {
            id: 'agentic_menu_rerun_after',
            action: 'rerun_after_turn',
            iconClass: 'fa-rotate-right',
            getLabel: () => t('重新运行后置触发'),
            getTitle: () => t('对当前楼层重新运行 after_turn 后台触发器'),
            run: () => {
                void store.rerunAfterTurn(options.target).catch((error) => {
                    const msg = error instanceof Error ? error.message : String(error);
                    store.pushToast(t('重新运行后置触发失败：{error}', { error: msg }), 'error');
                });
                options.onAction?.('rerun_after_turn');
            },
        },
    ];

    return specs.map((spec) => {
        const row = document.createElement('div');
        row.id = spec.id;
        row.className = 'list-group-item flex-container flexGap5 interactable';
        row.setAttribute('data-agentic-menu-item', spec.action);
        row.setAttribute('role', 'listitem');
        row.tabIndex = 0;

        const iconBox = document.createElement('div');
        iconBox.className = `fa-fw fa-solid ${spec.iconClass} extensionsMenuExtensionButton`;

        const labelSpan = document.createElement('span');

        const updateLabels = () => {
            row.title = spec.getTitle();
            labelSpan.textContent = spec.getLabel();
        };
        updateLabels();

        row.append(iconBox, labelSpan);
        row.addEventListener('click', () => {
            spec.run();
        });
        row.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                spec.run();
            }
        });

        return { row, updateLabels };
    });
}

/**
 * Pure DOM helper building SillyTavern `#extensionsMenu` wand menu items
 * matching native `.list-group-item` / `fa-solid` / `.extensionsMenuExtensionButton` markup:
 * - `打开 Agentic 助手` -> opens console directly on `'assistant'`
 * - `重新运行后置触发` -> calls `services.rerunAfterTurn()` via `store.rerunAfterTurn()`
 */
export function buildExtensionsMenuItems(
    store: AppStore = getDefaultAppStore(),
    options: ExtensionsMenuOptions = {},
): HTMLElement[] {
    return buildExtensionsMenuItemEntries(store, options).map((entry) => entry.row);
}

/**
 * Idempotently mount the ST-Agentic wand menu entries into `#extensionsMenu`
 * (or any supplied container) and return a cleanup function.
 */
export function mountExtensionsMenuItems(
    container: HTMLElement,
    store: AppStore = getDefaultAppStore(),
    options: ExtensionsMenuOptions = {},
): () => void {
    container
        .querySelectorAll('[data-agentic-menu-item]')
        .forEach((existing) => existing.remove());

    const entries = buildExtensionsMenuItemEntries(store, options);
    entries.forEach((entry) => container.appendChild(entry.row));

    const unsubscribeLocale = subscribeLocale(() => {
        entries.forEach((entry) => entry.updateLabels());
    });

    return () => {
        unsubscribeLocale();
        entries.forEach((entry) => entry.row.remove());
    };
}
