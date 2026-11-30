import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { resolveActivePreset } from '@/core/config';
import { buildLoreOverrideKey } from '@/core/lore';
import type { ClassifiedLoreEntry, WICategory } from '@/core/types';
import {
    Badge,
    Button,
    Card,
    CollapsibleSearchBar,
    type ContextMenuDescriptor,
    EmptyState,
    SearchToggleButton,
    SelectInput,
    useContextMenuTrigger,
    useIsMobileViewport,
} from '@/ui/components';
import {
    IconBookOpen,
    IconCopy,
    IconFiles,
    IconRefresh,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import {
    type ConsoleViewProps,
    useAppStore,
    useAppStoreInstance,
} from '@/ui/store';
import { copyTextToClipboard } from './studio-helpers';

type OverrideChoice = 'auto' | WICategory;
type CategoryFilter = 'all' | WICategory;

interface WIRouterEntryCardProps {
    vfsPath: string;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function WIRouterEntryCard({
    vfsPath,
    getContextMenu,
    children,
}: WIRouterEntryCardProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <div
            data-wi-vfs-path={vfsPath}
            style={{
                border: '1px solid var(--border)',
                borderRadius: '10px',
                background: 'var(--card)',
                padding: '12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                minWidth: 0,
            }}
            {...ctxProps}
        >
            {children}
        </div>
    );
}

const WI_CATEGORY_KEYS: readonly WICategory[] = [
    'system_rule',
    'core_manifest',
    'on_demand_archive',
    'dynamic_or_trigger',
];

function getWiCategoryMeta(): Record<
    WICategory,
    {
        label: string;
        shortLabel: string;
        tone: 'primary' | 'success' | 'neutral' | 'warning';
        desc: string;
    }
> {
    return {
        system_rule: {
            label: t('① 固定规则与文风'),
            shortLabel: t('① 固定规则'),
            tone: 'primary',
            desc: t('固定放在提示词开头，每轮稳定生效，不影响缓存'),
        },
        core_manifest: {
            label: t('② 核心常驻设定'),
            shortLabel: t('② 核心设定'),
            tone: 'success',
            desc: t('在目录清单置顶列出标题与字数，AI 需要时直接翻阅'),
        },
        on_demand_archive: {
            label: t('③ 按需查阅资料'),
            shortLabel: t('③ 按需资料'),
            tone: 'neutral',
            desc: t('聊到相关关键词时提醒 AI 翻阅，平时不占字数'),
        },
        dynamic_or_trigger: {
            label: t('④ 脚本 / 变量 / 自动任务'),
            shortLabel: t('④ 脚本触发'),
            tone: 'warning',
            desc: t('不放进固定设定，由自动任务或动态提醒单独处理'),
        },
    };
}

function getEntryManualOverride(
    overrides: Record<string, WICategory>,
    item: ClassifiedLoreEntry,
): OverrideChoice {
    const canonical = buildLoreOverrideKey(item.entry.world, item.entry.uid);
    return (
        overrides[canonical]
        ?? overrides[item.vfsPath]
        ?? overrides[`${item.entry.world}:${item.entry.uid}`]
        ?? overrides[`${item.entry.world}#${item.entry.uid}`]
        ?? 'auto'
    );
}

/**
 * View ⑧: World Info 4-Category Router (`tabId: 'wi'`).
 * Inspects classified World Info entries, detects hollow character cards,
 * and persists manual overrides into `preset.wiRouterOverrides`.
 */
export function WIRouterView(props: Partial<ConsoleViewProps> = {}) {
    useI18n();
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = props.store ?? ctxStore;
    const isMobile = props.isMobile ?? detectedMobile;

    const settings = useAppStore((s) => s.settings);
    const activePreset = resolveActivePreset(settings);
    const wiCategoryMeta = getWiCategoryMeta();

    const [entries, setEntries] = useState<ClassifiedLoreEntry[]>([]);
    const [isHollowCard, setIsHollowCard] = useState(false);
    const [loadingLore, setLoadingLore] = useState(false);
    const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);

    const refreshClassification = useCallback(async () => {
        try {
            setLoadingLore(true);
            const res = await store.services.listClassifiedLoreEntries(
                activePreset.wiRouterOverrides,
            );
            setEntries(res.entries);
            setIsHollowCard(res.isHollowCard);
        } catch (error) {
            store.pushToast(
                t('加载世界书分类失败：{error}', {
                    error: error instanceof Error ? error.message : String(error),
                }),
                'error',
            );
        } finally {
            setLoadingLore(false);
        }
    }, [activePreset.wiRouterOverrides, store]);

    useEffect(() => {
        void refreshClassification();
    }, [refreshClassification]);

    const mutatePreset = (updater: (preset: typeof activePreset) => typeof activePreset) => {
        void store.updateSettings((prev) => {
            const current = resolveActivePreset(prev);
            return {
                ...prev,
                presets: {
                    ...prev.presets,
                    [current.id]: updater(current),
                },
            };
        });
    };

    const handleOverrideChange = (item: ClassifiedLoreEntry, choice: OverrideChoice) => {
        const canonical = buildLoreOverrideKey(item.entry.world, item.entry.uid);
        mutatePreset((preset) => {
            const nextOverrides = { ...preset.wiRouterOverrides };
            delete nextOverrides[canonical];
            delete nextOverrides[item.vfsPath];
            delete nextOverrides[`${item.entry.world}:${item.entry.uid}`];
            delete nextOverrides[`${item.entry.world}#${item.entry.uid}`];
            if (choice !== 'auto') {
                nextOverrides[canonical] = choice;
            }
            return {
                ...preset,
                wiRouterOverrides: nextOverrides,
            };
        });
        const entryName = item.entry.comment || item.slug;
        store.pushToast(
            choice === 'auto'
                ? t('已恢复条目「{name}」为自动分类', { name: entryName })
                : t('已将条目「{name}」设为 {category}', {
                    name: entryName,
                    category: getWiCategoryMeta()[choice].shortLabel,
                }),
            'success',
        );
    };

    const categoryCounts = useMemo(() => {
        const counts: Record<WICategory, number> = {
            system_rule: 0,
            core_manifest: 0,
            on_demand_archive: 0,
            dynamic_or_trigger: 0,
        };
        for (const item of entries) {
            counts[item.category] += 1;
        }
        return counts;
    }, [entries]);

    const filteredEntries = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return entries.filter((item) => {
            if (categoryFilter !== 'all' && item.category !== categoryFilter) {
                return false;
            }
            if (!q) {
                return true;
            }
            return (
                item.entry.comment.toLowerCase().includes(q)
                || item.entry.world.toLowerCase().includes(q)
                || item.vfsPath.toLowerCase().includes(q)
                || item.entry.keys.some((k) => k.toLowerCase().includes(q))
            );
        });
    }, [categoryFilter, entries, searchQuery]);

    const overrideCount = Object.keys(activePreset.wiRouterOverrides).length;

    const handleToggleSearch = () => {
        if (searchOpen || searchQuery.length > 0) {
            setSearchQuery('');
            setSearchOpen(false);
        } else {
            setSearchOpen(true);
        }
    };

    return (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                {isHollowCard ? (
                    <div class="ag-banner ag-banner-warning">
                        <strong>{t('检测到空壳角色卡：')}</strong>
                        {t('当前角色卡自身设定不足 80 字。系统已自动开启')}{' '}
                        <strong>{t('核心设定置顶补全')}</strong>
                        {t('，把第 ② 类核心常驻世界书条目优先列给 AI，避免 AI 误以为没有背景设定。')}
                    </div>
                ) : (
                    <div class="ag-banner ag-banner-primary">
                        {t('当前角色卡设定完整；世界书条目已按用途自动分为四类并挂载到')}{' '}
                        <span class="ag-mono">/lorebooks/*</span>
                        {t('，由关键词提醒或 AI 按需查阅。')}
                    </div>
                )}

                <Card
                    title={
                        <span class="ag-row-wrap">
                            <span>{t('世界书自动分类与手动调整')}</span>
                            <Badge tone={isHollowCard ? 'warning' : 'success'}>
                                {isHollowCard ? t('空壳角色卡补全：已开启') : t('标准角色卡')}
                            </Badge>
                        </span>
                    }
                    subtitle={t('已扫描 {total} 条启用条目 · 已手动指定 {overrides} 条', {
                        total: entries.length,
                        overrides: overrideCount,
                    })}
                    actions={
                        <div class="ag-row-wrap">
                            <SearchToggleButton
                                expanded={searchOpen || searchQuery.length > 0}
                                hasQuery={searchQuery.length > 0}
                                ariaLabel={t('搜索世界书条目')}
                                onToggle={handleToggleSearch}
                            />
                            {overrideCount > 0 ? (
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => {
                                        mutatePreset((preset) => ({
                                            ...preset,
                                            wiRouterOverrides: {},
                                        }));
                                        store.pushToast(t('已清除全部手动调整，恢复自动分类'), 'warning');
                                    }}
                                >
                                    {t('恢复全部自动分类 ({count})', { count: overrideCount })}
                                </Button>
                            ) : null}
                            <Button
                                size="sm"
                                variant="primary"
                                loading={loadingLore}
                                icon={<IconRefresh size={14} />}
                                onClick={() => void refreshClassification()}
                            >
                                {t('重新扫描')}
                            </Button>
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-4">
                            {WI_CATEGORY_KEYS.map(
                                (cat) => {
                                    const meta = wiCategoryMeta[cat];
                                    const active = categoryFilter === cat;
                                    return (
                                        <button
                                            key={cat}
                                            type="button"
                                            class={
                                                active
                                                    ? 'ag-list-item ag-list-item-active'
                                                    : 'ag-list-item'
                                            }
                                            onClick={() =>
                                                setCategoryFilter((prev) =>
                                                    prev === cat ? 'all' : cat,
                                                )
                                            }
                                        >
                                            <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                                                <Badge tone={meta.tone}>{meta.shortLabel}</Badge>
                                                <span class="ag-mono" style={{ fontWeight: 700 }}>
                                                    {categoryCounts[cat]}
                                                </span>
                                            </div>
                                            <div class="ag-field-hint" style={{ marginTop: '2px' }}>
                                                {meta.desc}
                                            </div>
                                        </button>
                                    );
                                },
                            )}
                        </div>

                        {(searchOpen || searchQuery.length > 0 || categoryFilter !== 'all') ? (
                            <div class="ag-row-wrap" style={{ alignItems: 'center' }}>
                                <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                                    <CollapsibleSearchBar
                                        value={searchQuery}
                                        onChange={setSearchQuery}
                                        expanded={searchOpen}
                                        onExpandedChange={setSearchOpen}
                                        hideToggle
                                        ariaLabel={t('搜索世界书条目')}
                                        placeholder={t('按条目标题、世界书名、路径或关键词搜索...')}
                                    />
                                </div>
                                {categoryFilter !== 'all' ? (
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => setCategoryFilter('all')}
                                    >
                                        {t('显示全部分类 ({count})', { count: entries.length })}
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}

                        {filteredEntries.length === 0 ? (
                            <EmptyState
                                icon={<IconBookOpen size={22} />}
                                title={t('没有匹配的世界书条目')}
                                description={t('请确认当前角色或全局已启用世界书，或清空上方筛选条件。')}
                            />
                        ) : (
                            <div class="ag-stack-v">
                                {filteredEntries.map((item) => {
                                    const meta = wiCategoryMeta[item.category];
                                    const overrideVal = getEntryManualOverride(
                                        activePreset.wiRouterOverrides,
                                        item,
                                    );
                                    const isManual = overrideVal !== 'auto' || Boolean(item.overridden);
                                    const entryName = item.entry.comment || item.slug;
                                    return (
                                        <WIRouterEntryCard
                                            key={`${item.entry.world}_${item.entry.uid}_${item.vfsPath}`}
                                            vfsPath={item.vfsPath}
                                            getContextMenu={() => ({
                                                ariaLabel: t('世界书条目 {name} 操作菜单', {
                                                    name: entryName,
                                                }),
                                                headerLabel: entryName,
                                                items: [
                                                    {
                                                        id: 'cat-auto',
                                                        label: t('自动判断（清除手动指定）'),
                                                        checked: overrideVal === 'auto',
                                                        onSelect: () => handleOverrideChange(item, 'auto'),
                                                    },
                                                    ...WI_CATEGORY_KEYS.map(
                                                        (cat, catIdx) => ({
                                                            id: `cat-${cat}`,
                                                            label: wiCategoryMeta[cat].label,
                                                            sectionLabel:
                                                                catIdx === 0 ? t('手动指定路由类别') : undefined,
                                                            separatorBefore: catIdx === 0,
                                                            icon: <IconBookOpen size={15} />,
                                                            checked: overrideVal === cat,
                                                            onSelect: () =>
                                                                handleOverrideChange(item, cat),
                                                        }),
                                                    ),
                                                    {
                                                        id: 'copy-path',
                                                        label: t('复制虚拟路径'),
                                                        separatorBefore: true,
                                                        icon: <IconCopy size={15} />,
                                                        onSelect: () => {
                                                            void copyTextToClipboard(
                                                                item.vfsPath,
                                                            ).then((ok) => {
                                                                store.pushToast(
                                                                    ok
                                                                        ? t('已复制 {path}', {
                                                                            path: item.vfsPath,
                                                                        })
                                                                        : t('复制失败'),
                                                                    ok ? 'success' : 'warning',
                                                                );
                                                            });
                                                        },
                                                    },
                                                    {
                                                        id: 'copy-content',
                                                        label: t('复制条目原文'),
                                                        icon: <IconCopy size={15} />,
                                                        disabled: !item.entry.content,
                                                        onSelect: () => {
                                                            void copyTextToClipboard(
                                                                item.entry.content,
                                                            ).then((ok) => {
                                                                store.pushToast(
                                                                    ok ? t('已复制条目原文') : t('复制失败'),
                                                                    ok ? 'success' : 'warning',
                                                                );
                                                            });
                                                        },
                                                    },
                                                    {
                                                        id: 'open-in-files',
                                                        label: t('在「文件与变量」中打开'),
                                                        icon: <IconFiles size={15} />,
                                                        onSelect: () =>
                                                            store.openConsole('files', {
                                                                filePath: item.vfsPath,
                                                                viewMode: 'edit',
                                                            }),
                                                    },
                                                ],
                                            })}
                                        >
                                            <div
                                                class="ag-row-wrap"
                                                style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}
                                            >
                                                <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                                                    <div class="ag-row-wrap">
                                                        <span style={{ fontWeight: 600, fontSize: '13px', wordBreak: 'break-word' }}>
                                                            {entryName}
                                                        </span>
                                                        <Badge tone="neutral">
                                                            {item.entry.world} #{item.entry.uid}
                                                        </Badge>
                                                        <Badge tone="neutral">
                                                            {t('{count} 字', { count: item.charCount })}
                                                        </Badge>
                                                        <Badge tone={meta.tone}>{meta.label}</Badge>
                                                        {isManual ? (
                                                            <Badge tone="warning">{t('手动指定')}</Badge>
                                                        ) : null}
                                                    </div>

                                                    <div
                                                        class="ag-mono ag-field-hint"
                                                        style={{ marginTop: '4px', overflowWrap: 'anywhere' }}
                                                    >
                                                        {item.vfsPath}
                                                    </div>

                                                    <div class="ag-row-wrap" style={{ marginTop: '4px' }}>
                                                        <span class="ag-field-hint">
                                                            {item.entry.constant ? t('蓝灯常驻') : t('绿灯触发')}
                                                            {item.entry.position === 4
                                                                ? ` · @D${item.entry.depth}`
                                                                : ''}
                                                            {item.entry.keys.length > 0
                                                                ? t(' · 关键词: {keys}', {
                                                                    keys: item.entry.keys.slice(0, 4).join(', '),
                                                                })
                                                                : ''}
                                                            {item.reason
                                                                ? t(' · 依据: {reason}', {
                                                                    reason: item.reason,
                                                                })
                                                                : ''}
                                                        </span>
                                                        {item.decorators.map((dec, idx) => (
                                                            <Badge
                                                                key={`${dec.name}_${idx}`}
                                                                tone="primary"
                                                                className="ag-mono"
                                                            >
                                                                {dec.name}
                                                            </Badge>
                                                        ))}
                                                    </div>
                                                </div>

                                                <div style={{ width: isMobile ? '100%' : '230px', flexShrink: 0 }}>
                                                    <SelectInput<OverrideChoice>
                                                        ariaLabel={t('调整 {name} 分类', {
                                                            name: entryName,
                                                        })}
                                                        value={overrideVal}
                                                        options={[
                                                            { value: 'auto', label: t('自动判断（默认）') },
                                                            { value: 'system_rule', label: t('固定为 ① 固定规则与文风') },
                                                            { value: 'core_manifest', label: t('固定为 ② 核心常驻设定') },
                                                            { value: 'on_demand_archive', label: t('固定为 ③ 按需查阅资料') },
                                                            { value: 'dynamic_or_trigger', label: t('固定为 ④ 脚本 / 自动任务') },
                                                        ]}
                                                        onChange={(choice) =>
                                                            handleOverrideChange(item, choice)
                                                        }
                                                    />
                                                </div>
                                            </div>
                                        </WIRouterEntryCard>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </Card>
            </div>
        </div>
    );
}
