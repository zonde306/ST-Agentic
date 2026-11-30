import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { Button } from '@/ui/components';
import { IconRefresh } from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import type { ConsoleViewProps, SideGenSubTab } from '@/ui/store';
import { CluesManagerPane } from './CluesManagerPane';
import { SdkPlaygroundPane } from './SdkPlaygroundPane';
import { SideSessionsPane } from './SideSessionsPane';
import { formatErrorMessage, useSideGenStoreSlice } from './sidegen-helpers';

function getSubTabs(): readonly { id: SideGenSubTab; label: string }[] {
    return [
        { id: 'clues', label: t('暗线笔记 (/side/*)') },
        { id: 'sessions', label: t('支线对话') },
        { id: 'sdk', label: t('接口调试') },
    ];
}

/**
 * SideGen Off-Mainline Sessions & `/side/*` Clues Console View (`sidegen` tab).
 * Registered into the console view registry via `registerSideGenView()`.
 */
export function SideGenView({ store, isMobile }: ConsoleViewProps) {
    const { locale } = useI18n();
    const subTabs = useMemo(() => getSubTabs(), [locale]);
    const sideGenSubTab = useSideGenStoreSlice(store, (s) => s.sideGenSubTab);
    const sideCluesCount = useSideGenStoreSlice(store, (s) => s.sideClues.length);
    const sideSessionsCount = useSideGenStoreSlice(store, (s) => s.sideSessions.length);
    const activeTarget = useSideGenStoreSlice(store, (s) => s.activeTarget);

    const [refreshing, setRefreshing] = useState<boolean>(false);

    const refreshData = useCallback(
        async (showToastOnDone = false) => {
            if (!store.getSideGenRuntime()) {
                if (showToastOnDone) {
                    store.pushToast(t('支线运行时未连接，展示当前缓存数据'), 'primary');
                }
                return;
            }
            setRefreshing(true);
            try {
                await store.refreshSideGenState(activeTarget);
                if (showToastOnDone) {
                    store.pushToast(t('已刷新暗线笔记与支线对话'), 'success');
                }
            } catch (err) {
                store.pushToast(
                    t('刷新支线数据失败：{error}', { error: formatErrorMessage(err) }),
                    'error',
                );
            } finally {
                setRefreshing(false);
            }
        },
        [activeTarget.messageId, activeTarget.swipeId, store],
    );

    // Hydrate from SideGenRuntime on mount and when the active causal branch target changes.
    useEffect(() => {
        void refreshData(false);
    }, [refreshData]);

    return (
        <div class="ag-side-root" data-view-id="sidegen">
            <div class="ag-side-subbar">
                <div
                    class="ag-side-tabs ag-no-scrollbar ag-min-w-0"
                    role="tablist"
                    aria-label={t('支线对话与暗线子视图')}
                >
                    {subTabs.map((tab) => {
                        const isActive = sideGenSubTab === tab.id;
                        const count =
                            tab.id === 'clues'
                                ? sideCluesCount
                                : tab.id === 'sessions'
                                    ? sideSessionsCount
                                    : null;
                        return (
                            <button
                                key={tab.id}
                                type="button"
                                role="tab"
                                data-sidegen-subtab={tab.id}
                                aria-selected={isActive}
                                class={isActive ? 'ag-side-tab ag-side-tab-active' : 'ag-side-tab'}
                                onClick={() => store.setSideGenSubTab(tab.id)}
                            >
                                {tab.label}
                                {count !== null && count > 0 ? ` (${count})` : ''}
                            </button>
                        );
                    })}
                </div>

                <div class="ag-row" style={{ gap: '8px', flexShrink: 0, maxWidth: '50%' }}>
                    {!isMobile ? (
                        <span class="ag-side-subbar-hint">
                            {t('角色卡脚本可通过')}{' '}
                            <code class="ag-mono">Agentic.sideGen</code>{' '}
                            {t('调用支线对话')}
                        </span>
                    ) : null}
                    <Button
                        variant="ghost"
                        size="sm"
                        loading={refreshing}
                        ariaLabel={t('刷新暗线笔记与支线对话')}
                        title={t('刷新暗线笔记与支线对话')}
                        icon={<IconRefresh size={14} />}
                        onClick={() => {
                            void refreshData(true);
                        }}
                    />
                </div>
            </div>

            <div class="ag-side-content">
                {sideGenSubTab === 'clues' ? (
                    <CluesManagerPane store={store} isMobile={isMobile} />
                ) : sideGenSubTab === 'sessions' ? (
                    <SideSessionsPane store={store} isMobile={isMobile} />
                ) : (
                    <SdkPlaygroundPane store={store} isMobile={isMobile} />
                )}
            </div>
        </div>
    );
}
