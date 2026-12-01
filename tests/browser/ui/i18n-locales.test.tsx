import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
    DEFAULT_MAIN_AGENT_TOOLS,
    createDefaultConnection,
    createDefaultMainAgent,
    createDefaultSettings,
} from '@/core/config';
import type {
    AgentRunTrace,
    AssistantSession,
    ConsoleTabId,
    Settings,
} from '@/core/types';
import { registerAssistantView } from '@/ui/assistant';
import {
    type AgenticCapsuleElement,
    registerAgenticCapsuleElement,
} from '@/ui/capsule';
import { type AgenticLocale, setLocale } from '@/ui/i18n';
import { registerSessionViews } from '@/ui/session';
import { AgenticAppShell } from '@/ui/shell';
import { registerSideGenView } from '@/ui/sidegen';
import {
    AppStore,
    AppStoreProvider,
    type AssistantRuntimeBridge,
    type FileOverrideItem,
    createMockUIServices,
} from '@/ui/store';
import { registerStudioViews } from '@/ui/studio';

const CJK_REGEX = /[\u4e00-\u9fff]/;

interface MountedHarness {
    store: AppStore;
    shellContainer: HTMLDivElement;
    capsule: AgenticCapsuleElement;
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

function assertZeroCjk(text: string, label: string): void {
    const match = text.match(/[\u4e00-\u9fff]+/g);
    expect(
        match ?? [],
        `${label}: found stray CJK characters in English UI: ${JSON.stringify(match)}`,
    ).toEqual([]);
}

function assertNoHorizontalOverflow(
    dialog: HTMLDialogElement,
    shadowRoot: ShadowRoot,
    contextLabel: string,
): void {
    expect(
        dialog.scrollWidth,
        `${contextLabel}: horizontal overflow on dialog#agentic-app (${dialog.scrollWidth} > ${dialog.clientWidth})`,
    ).toBeLessThanOrEqual(dialog.clientWidth + 1);

    const selectors = [
        '[data-agentic-mount]',
        '.ag-console',
        '.ag-header',
        '.ag-body',
        '.ag-main',
        '.ag-view-scroll',
        '.ag-split-layout',
        '.ag-split-master',
        '.ag-split-detail',
        '.ag-stack-layout',
        '.ag-stack-topbar',
        '.ag-stack-body',
        '.ag-ast-root',
        '.ag-ast-topbar',
        '.ag-ast-thread',
        '.ag-ast-composer-wrap',
    ];

    for (const selector of selectors) {
        for (const el of Array.from(shadowRoot.querySelectorAll(selector))) {
            if (isElementVisible(el)) {
                expect(
                    el.scrollWidth,
                    `${contextLabel}: horizontal overflow on ${selector} (${el.scrollWidth} > ${el.clientWidth})`,
                ).toBeLessThanOrEqual(el.clientWidth + 1);
            }
        }
    }
}

function createEnglishFixtureSettings(): Settings {
    const base = createDefaultSettings();
    const connMain = createDefaultConnection({
        id: 'conn_primary',
        name: 'Primary Claude (OpenRouter)',
        providerFormat: 'anthropic',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'anthropic/claude-sonnet-4',
        contextSize: 200000,
        maxTokens: 4096,
        temperature: 0.7,
        cachePolicy: 'anthropic_explicit',
        stream: true,
    });
    const connFast = createDefaultConnection({
        id: 'conn_fast',
        name: 'Fast Flash Model',
        providerFormat: 'openai',
        baseUrl: 'https://api.example.com/v1',
        model: 'gemini-2.5-flash',
        contextSize: 128000,
        maxTokens: 2048,
        temperature: 0.2,
        cachePolicy: 'auto_prefix',
        stream: false,
    });

    const mainAgent = createDefaultMainAgent({
        id: 'main',
        name: 'Main Narrator',
        connectionId: 'inherit',
        sessionMode: 'persistent',
        enabledTools: [...DEFAULT_MAIN_AGENT_TOOLS],
        permissions: { read: ['/**'], write: ['/output.md', '/memory/**'] },
        promptBlocks: [
            {
                id: 'blk_sys',
                name: 'Narrative System Prompt',
                role: 'system',
                placement: 'prefix',
                enabled: true,
                content: 'Follow workspace lore and state files accurately.',
            },
        ],
    });

    const activePresetId = base.currentPresetId;
    const basePreset = base.presets[activePresetId];

    return {
        ...base,
        currentPresetId: activePresetId,
        currentConnectionId: connMain.id,
        connections: {
            [connMain.id]: connMain,
            [connFast.id]: connFast,
        },
        presets: {
            [activePresetId]: {
                ...basePreset,
                name: 'Default English Preset',
                mainAgentId: mainAgent.id,
                agents: {
                    [mainAgent.id]: mainAgent,
                },
                triggers: [],
                regexRules: [
                    {
                        id: 'rx_hide_think',
                        name: 'Strip Think Tags',
                        enabled: true,
                        scope: 'main',
                        stage: 'display',
                        stages: ['display'],
                        pattern: '/<think>[\\s\\S]*?<\\/think>/gi',
                        replace: '',
                        applyToUser: false,
                        applyToAssistant: true,
                    },
                    {
                        id: 'rx_workbench_note',
                        name: 'Clean Workbench Notes',
                        enabled: true,
                        scope: 'workbench',
                        stage: 'display',
                        stages: ['display'],
                        pattern: '/<!--([\\s\\S]*?)-->/g',
                        replace: '',
                        applyToUser: false,
                        applyToAssistant: true,
                    },
                ],
                customTools: [],
            },
        },
    };
}

function createEnglishFixtureTraces(): AgentRunTrace[] {
    const now = Date.now();
    return [
        {
            runId: 'run_i18n_main',
            target: { messageId: 8, swipeId: 0 },
            phase: 'main_turn',
            agentProfileId: 'main',
            agentName: 'Main Narrator',
            connectionId: 'conn_primary',
            model: 'anthropic/claude-sonnet-4',
            responseModel: 'anthropic/claude-sonnet-4-20250514',
            status: 'completed',
            startedAt: now - 15_000,
            endedAt: now - 12_500,
            durationMs: 2500,
            usage: {
                inputTokens: 12400,
                cachedTokens: 11200,
                outputTokens: 320,
                totalTokens: 12720,
                cacheHitRate: 0.903,
            },
            resumeSegments: [
                {
                    beforeStepIndex: 1,
                    resumedAt: now - 13_400,
                    reason: 'user_stop',
                },
            ],
            assistantRounds: [
                {
                    roundIndex: 0,
                    beforeStepIndex: 0,
                    content: 'Reading workspace variables before drafting reply.',
                    responseModel: 'anthropic/claude-sonnet-4-20250514',
                    ttftMs: 420,
                    timestamp: now - 14_500,
                },
                {
                    roundIndex: 1,
                    beforeStepIndex: 2,
                    content: 'Final response drafted cleanly after checkpoint resume.',
                    responseModel: 'anthropic/claude-sonnet-4-20250514',
                    ttftMs: 280,
                    timestamp: now - 12_600,
                    isFinishTurn: true,
                    finishTurnSummary: 'Completed response after resume.',
                },
            ],
            toolSteps: [
                {
                    stepIndex: 0,
                    toolCallId: 'call_read_vars',
                    toolName: 'read_file',
                    args: { path: '/state/variables.json' },
                    result: '{"hp":100,"location":"Harbor"}',
                    ok: true,
                    durationMs: 18,
                    ttftMs: 310,
                    responseModel: 'anthropic/claude-sonnet-4-20250514',
                    startedAt: now - 14_400,
                },
                {
                    stepIndex: 1,
                    toolCallId: 'call_write_mem',
                    toolName: 'write_file',
                    args: { path: '/memory/notes.md', content: 'Checked harbor gate.' },
                    result: '{"ok":true}',
                    ok: true,
                    durationMs: 24,
                    ttftMs: 260,
                    responseModel: 'anthropic/claude-sonnet-4-20250514',
                    startedAt: now - 13_200,
                },
            ],
            outputPreview: 'Rain drums softly across the stone harbor promenade.',
            requestSnapshot: {
                messages: [
                    { role: 'system', content: 'Layer 0 static prefix.' },
                    { role: 'user', content: 'Walk toward the harbor lighthouse.' },
                ],
                tools: [],
                cacheBreakpoints: [0],
            },
        },
    ];
}

function createEnglishAssistantSessions(nowMs: number): AssistantSession[] {
    return [
        {
            id: 'sess_just_now',
            title: 'Harbor Scene Audit',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'conn_primary',
            updatedAt: nowMs - 10_000,
            messages: [
                {
                    id: 'm_1',
                    role: 'user',
                    content: 'Check current workspace variables.',
                    timestamp: nowMs - 12_000,
                },
                {
                    id: 'm_2',
                    role: 'assistant',
                    content: 'All workspace variables are synchronized.',
                    timestamp: nowMs - 10_000,
                },
            ],
        },
        {
            id: 'sess_mins_ago',
            title: 'Lorebook Review',
            mode: 'adjust',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'conn_primary',
            updatedAt: nowMs - 5 * 60_000,
            messages: [
                {
                    id: 'm_3',
                    role: 'user',
                    content: 'Review lighthouse lore entry.',
                    timestamp: nowMs - 6 * 60_000,
                },
                {
                    id: 'm_4',
                    role: 'assistant',
                    content: 'Lighthouse lore entry looks consistent.',
                    timestamp: nowMs - 5 * 60_000,
                },
            ],
        },
        {
            id: 'sess_hours_ago',
            title: 'Regex Cleanup Check',
            mode: 'author',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'conn_fast',
            updatedAt: nowMs - 2 * 3_600_000,
            messages: [
                {
                    id: 'm_5',
                    role: 'user',
                    content: 'Verify think tag cleanup rule.',
                    timestamp: nowMs - 2 * 3_600_000 - 30_000,
                },
                {
                    id: 'm_6',
                    role: 'assistant',
                    content: 'Think tag cleanup rule verified.',
                    timestamp: nowMs - 2 * 3_600_000,
                },
            ],
        },
    ];
}

function createEnglishAssistantRuntime(sessions: AssistantSession[]): AssistantRuntimeBridge {
    return {
        listSessions: async () => sessions.map((s) => structuredClone(s)),
        createSession: async (options) => {
            const created: AssistantSession = {
                id: `sess_${sessions.length + 1}`,
                title: options?.title ?? 'New Session',
                mode: options?.mode ?? 'chat',
                stAdminEnabled: Boolean(options?.stAdminEnabled),
                autoApproveAuthor: Boolean(options?.autoApproveAuthor),
                connectionId: options?.connectionId ?? 'conn_primary',
                updatedAt: Date.now(),
                messages: [],
            };
            sessions.unshift(created);
            return structuredClone(created);
        },
        deleteSession: async () => true,
        updateSessionConfig: async (sessionId, patch) => {
            const found = sessions.find((s) => s.id === sessionId);
            if (!found) {
                throw new Error('Session not found');
            }
            Object.assign(found, patch);
            return structuredClone(found);
        },
        sendPrompt: async () => undefined,
        abort: () => undefined,
        listApprovals: async () => [],
        decideApproval: async () => undefined,
        retryApproval: async () => undefined,
        listUndoRecords: async () => [],
        applyUndo: async () => true,
    };
}

function createHarness(options: {
    initialTab: ConsoleTabId;
    initialOpen?: boolean;
    nowMs?: number;
}): MountedHarness {
    registerAgenticCapsuleElement();
    const unregisterAssistant = registerAssistantView();
    const unregisterSideGen = registerSideGenView();
    const unregisterSession = registerSessionViews();
    const unregisterStudio = registerStudioViews();

    const nowMs = options.nowMs ?? Date.now();
    const sessions = createEnglishAssistantSessions(nowMs);
    const baseServices = createMockUIServices();

    // Provide pure English VFS entries so FilesOverridesView renders zero CJK in 'en' mode.
    const englishFiles: FileOverrideItem[] = [
        {
            id: 'f_vars',
            category: 'variables',
            storageScope: 'chat_branch',
            namespace: 'variables',
            path: '/state/variables.json',
            key: 'variables.json',
            target: { messageId: 8, swipeId: 0 },
            layerLabel: '#8#0 (committed)',
            source: 'agent:main',
            content: '{\n  "hp": 100,\n  "location": "Harbor"\n}\n',
            overridden: false,
            writable: true,
        },
        {
            id: 'f_output',
            category: 'message',
            storageScope: 'chat_branch',
            namespace: 'message',
            path: '/output.md',
            key: 'output.md',
            target: { messageId: 8, swipeId: 0 },
            layerLabel: '#8#0',
            source: 'agent:main',
            content: 'Rain drums softly across the stone harbor promenade.\n',
            overridden: true,
            writable: true,
        },
        {
            id: 'f_notes',
            category: 'workspace',
            storageScope: 'chat_branch',
            namespace: 'files',
            path: '/memory/notes.md',
            key: 'memory/notes.md',
            target: { messageId: 8, swipeId: 0 },
            layerLabel: '#8#0',
            source: 'user-edit',
            content: '# Session Notes\nChecked harbor gate.\n',
            overridden: false,
            writable: true,
        },
    ];

    const store = new AppStore({
        initialSettings: createEnglishFixtureSettings(),
        initialTraces: createEnglishFixtureTraces(),
        initialBackgroundTasks: [],
        initialOpen: options.initialOpen ?? true,
        initialTab: options.initialTab,
        services: {
            ...baseServices,
            listFilesAndOverrides: async () => englishFiles.map((entry) => ({ ...entry })),
        },
    });
    store.setAssistantRuntime(createEnglishAssistantRuntime(sessions));
    store.setAssistantSessions(sessions);

    const shellContainer = document.createElement('div');
    shellContainer.setAttribute('data-test-i18n-shell', 'true');
    document.body.appendChild(shellContainer);

    render(
        <AppStoreProvider store={store}>
            <AgenticAppShell store={store} />
        </AppStoreProvider>,
        shellContainer,
    );

    const capsule = document.createElement('agentic-capsule') as AgenticCapsuleElement;
    capsule.setState({
        messageId: 8,
        swipeId: 0,
        position: 'bottom',
        persistMode: 'keep',
        theme: 'dark',
        status: 'interrupted',
        interruptedReason: 'user_stop',
        canResume: true,
        stepCount: 2,
        cacheHitRate: 0.903,
        onResume: vi.fn(async () => undefined),
    });
    document.body.appendChild(capsule);

    return {
        store,
        shellContainer,
        capsule,
        cleanup: () => {
            capsule.remove();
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

describe('ST-Agentic 3-locale Chromium UI verification (#21)', () => {
    let activeHarness: MountedHarness | null = null;

    beforeEach(async () => {
        setLocale('zh-CN');
        await page.viewport(1280, 800);
    });

    afterEach(async () => {
        activeHarness?.cleanup();
        activeHarness = null;
        setLocale('zh-CN');
        await page.viewport(1280, 800);
    });

    it('localizes AgenticAppShell (sidebar, header, mobile nav) and <agentic-capsule> live across zh-CN, zh-TW, and en', async () => {
        activeHarness = createHarness({ initialTab: 'logs', initialOpen: true });
        await settleLayout(5);

        const { shadowRoot } = getShellElements();
        const capShadow = activeHarness.capsule.shadowRoot!;

        const expectations: ReadonlyArray<{
            locale: AgenticLocale;
            sidebarAssistant: string;
            sidebarLogs: string;
            sidebarRegex: string;
            headerModeOff: string;
            headerImport: string;
            capsuleMain: string;
            capsuleResume: string;
        }> = [
            {
                locale: 'zh-CN',
                sidebarAssistant: '助手工作台',
                sidebarLogs: '运行日志',
                sidebarRegex: '正则清洗',
                headerModeOff: '关闭',
                headerImport: '导入',
                capsuleMain: '已手动停止，可继续生成',
                capsuleResume: '↻ 恢复',
            },
            {
                locale: 'zh-TW',
                sidebarAssistant: '助手工作台',
                sidebarLogs: '執行日誌',
                sidebarRegex: '正則清洗',
                headerModeOff: '關閉',
                headerImport: '匯入',
                capsuleMain: '已手動停止，可繼續生成',
                capsuleResume: '↻ 恢復',
            },
            {
                locale: 'en',
                sidebarAssistant: 'Assistant Workbench',
                sidebarLogs: 'Run Logs',
                sidebarRegex: 'Regex Rules',
                headerModeOff: 'Off',
                headerImport: 'Import',
                capsuleMain: 'Stopped by user, resumable',
                capsuleResume: '↻ Resume',
            },
        ];

        for (const item of expectations) {
            setLocale(item.locale);
            await settleLayout(4);

            const sidebar = shadowRoot.querySelector('.ag-sidebar') as HTMLElement;
            const header = shadowRoot.querySelector('.ag-header') as HTMLElement;
            const mobileNav = shadowRoot.querySelector('.ag-mobile-nav') as HTMLElement;

            expect(sidebar.textContent).toContain(item.sidebarAssistant);
            expect(sidebar.textContent).toContain(item.sidebarLogs);
            expect(sidebar.textContent).toContain(item.sidebarRegex);
            expect(header.textContent).toContain(item.headerModeOff);
            expect(header.textContent).toContain(item.headerImport);
            expect(mobileNav.textContent?.trim().length).toBeGreaterThan(0);

            expect(capShadow.querySelector('.cap-summary-main')?.textContent).toBe(
                item.capsuleMain,
            );
            expect(capShadow.querySelector('.cap-resume-pill')?.textContent).toBe(
                item.capsuleResume,
            );

            if (item.locale === 'en') {
                assertZeroCjk(sidebar.textContent ?? '', 'en:shell:sidebar');
                assertZeroCjk(header.textContent ?? '', 'en:shell:header');
                assertZeroCjk(mobileNav.textContent ?? '', 'en:shell:mobile-nav');
                assertZeroCjk(capShadow.textContent ?? '', 'en:capsule');
            }
        }
    });

    it('renders LogsView (#19 TTFT/responseModel & #20 resume divider) cleanly across all 3 locales with zero CJK in en', async () => {
        activeHarness = createHarness({ initialTab: 'logs', initialOpen: true });
        await settleLayout(5);

        const { shadowRoot } = getShellElements();

        // zh-CN
        setLocale('zh-CN');
        await settleLayout(4);
        const dividerCn = shadowRoot.querySelector('[data-log-resume-divider="0"]');
        expect(dividerCn?.textContent).toContain('从断点继续 · 已承接前序 1 步');
        expect(shadowRoot.querySelector('[data-log-run-resume-badge="1"]')?.textContent).toContain(
            '续跑 1 次',
        );
        expect(shadowRoot.querySelector('[data-log-step-ttft="310"]')?.textContent).toContain(
            'TTFT 310 ms',
        );
        const modelBadgeCn = Array.from(shadowRoot.querySelectorAll('[title]')).find((el) =>
            el.getAttribute('title')?.includes('anthropic/claude-sonnet-4-20250514'),
        );
        expect(modelBadgeCn?.getAttribute('title')).toContain('配置: anthropic/claude-sonnet-4');

        // zh-TW
        setLocale('zh-TW');
        await settleLayout(4);
        const dividerTw = shadowRoot.querySelector('[data-log-resume-divider="0"]');
        expect(dividerTw?.textContent).toContain('從斷點繼續 · 已承接前序 1 步');
        expect(shadowRoot.querySelector('[data-log-run-resume-badge="1"]')?.textContent).toContain(
            '續跑 1 次',
        );
        const modelBadgeTw = Array.from(shadowRoot.querySelectorAll('[title]')).find((el) =>
            el.getAttribute('title')?.includes('anthropic/claude-sonnet-4-20250514'),
        );
        expect(modelBadgeTw?.getAttribute('title')).toContain('設定: anthropic/claude-sonnet-4');

        // en
        setLocale('en');
        await settleLayout(4);
        const dividerEn = shadowRoot.querySelector('[data-log-resume-divider="0"]');
        expect(dividerEn?.textContent).toContain(
            'Resumed from checkpoint · Carried over 1 prior step(s)',
        );
        expect(shadowRoot.querySelector('[data-log-run-resume-badge="1"]')?.textContent).toContain(
            'Resumed 1x',
        );
        expect(shadowRoot.querySelector('[data-log-step-ttft="310"]')?.textContent).toContain(
            'TTFT 310 ms',
        );
        const modelBadgeEn = Array.from(shadowRoot.querySelectorAll('[title]')).find((el) =>
            el.getAttribute('title')?.includes('anthropic/claude-sonnet-4-20250514'),
        );
        expect(modelBadgeEn?.getAttribute('title')).toContain(
            'Configured: anthropic/claude-sonnet-4 → Actual response: anthropic/claude-sonnet-4-20250514',
        );
        assertZeroCjk(shadowRoot.textContent ?? '', 'en:logs-view');
    });

    it('renders AssistantView (#18 relative delta time & #9 home draft) across all 3 locales with zero CJK in en', async () => {
        activeHarness = createHarness({ initialTab: 'assistant', initialOpen: true });
        await settleLayout(5);

        const { shadowRoot } = getShellElements();

        // Open desktop session drawer to inspect #18 relative delta timestamps & message counts
        const drawerBtn = shadowRoot.querySelector(
            '[data-assistant-drawer-btn="true"]',
        ) as HTMLButtonElement | null;
        expect(drawerBtn).toBeTruthy();
        drawerBtn!.click();
        await settleLayout(4);

        // zh-CN
        setLocale('zh-CN');
        await settleLayout(4);
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_just_now"]')?.textContent,
        ).toContain('刚刚');
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_mins_ago"]')?.textContent,
        ).toContain('5分前');
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_hours_ago"]')?.textContent,
        ).toContain('2时前');
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_just_now"]')?.textContent,
        ).toContain('2 条');

        // zh-TW
        setLocale('zh-TW');
        await settleLayout(4);
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_just_now"]')?.textContent,
        ).toContain('剛剛');
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_hours_ago"]')?.textContent,
        ).toContain('2時前');
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_just_now"]')?.textContent,
        ).toContain('2 條');

        // en
        setLocale('en');
        await settleLayout(4);
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_just_now"]')?.textContent,
        ).toContain('just now');
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_mins_ago"]')?.textContent,
        ).toContain('5m ago');
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_hours_ago"]')?.textContent,
        ).toContain('2h ago');
        expect(
            shadowRoot.querySelector('[data-assistant-session-time="sess_just_now"]')?.textContent,
        ).toContain('2 msgs');
        assertZeroCjk(shadowRoot.textContent ?? '', 'en:assistant-drawer');

        // Click '+' new session button to verify #9 Home Draft across all 3 locales
        const newSessionBtn = shadowRoot.querySelector(
            '[data-assistant-new-session-btn="true"]',
        ) as HTMLButtonElement | null;
        expect(newSessionBtn).toBeTruthy();
        newSessionBtn!.click();
        await settleLayout(4);

        expect(shadowRoot.querySelector('[data-assistant-landing="true"]')?.textContent).toContain(
            'Off-Mainline Assistant Workbench',
        );
        assertZeroCjk(shadowRoot.textContent ?? '', 'en:assistant-home-draft');

        setLocale('zh-TW');
        await settleLayout(4);
        expect(shadowRoot.querySelector('[data-assistant-landing="true"]')?.textContent).toContain(
            '獨立線外助手工作台',
        );

        setLocale('zh-CN');
        await settleLayout(4);
        expect(shadowRoot.querySelector('[data-assistant-landing="true"]')?.textContent).toContain(
            '独立线外助手工作台',
        );
    });

    it('renders RegexView (#14 scope dropdown) across all 3 locales and preserves Copy vs Duplicate distinction in en', async () => {
        activeHarness = createHarness({ initialTab: 'regex', initialOpen: true });
        await settleLayout(5);

        const { shadowRoot } = getShellElements();

        // zh-CN
        setLocale('zh-CN');
        await settleLayout(4);
        const scopeSelect = shadowRoot.querySelector('#regex-scope-select') as HTMLSelectElement;
        expect(scopeSelect).toBeTruthy();
        expect(Array.from(scopeSelect.options).map((o) => o.textContent)).toEqual([
            '主线对话 (main)',
            '工作台(助手) (workbench)',
            '支线对话 (sidegen)',
        ]);

        // zh-TW
        setLocale('zh-TW');
        await settleLayout(4);
        expect(Array.from(scopeSelect.options).map((o) => o.textContent)).toEqual([
            '主線對話 (main)',
            '工作台(助手) (workbench)',
            '支線對話 (sidegen)',
        ]);

        // en
        setLocale('en');
        await settleLayout(4);
        expect(Array.from(scopeSelect.options).map((o) => o.textContent)).toEqual([
            'Main Chat (main)',
            'Workbench (Assistant) (workbench)',
            'SideGen Chat (sidegen)',
        ]);
        // RegexView toolbar copy export button must say 'Copy', not 'Duplicate'
        const regexButtons = Array.from(shadowRoot.querySelectorAll('button')).map((b) =>
            b.textContent?.trim(),
        );
        expect(regexButtons).toContain('Copy');
        assertZeroCjk(shadowRoot.textContent ?? '', 'en:regex-view');

        // ConnectionsView must simultaneously display 'Copy' (export JSON) AND 'Duplicate' (clone connection)
        activeHarness.store.setActiveTab('connections');
        await settleLayout(4);
        const connButtons = Array.from(shadowRoot.querySelectorAll('button')).map((b) =>
            b.textContent?.trim(),
        );
        expect(connButtons).toContain('Copy');
        expect(connButtons).toContain('Duplicate');
        assertZeroCjk(shadowRoot.textContent ?? '', 'en:connections-view');

        // AgentsView detail action must say 'Duplicate' (clone agent) and pattern count must NOT say 'msgs'
        activeHarness.store.setActiveTab('agents');
        await settleLayout(4);
        const agentButtons = Array.from(shadowRoot.querySelectorAll('button')).map((b) =>
            b.textContent?.trim(),
        );
        expect(agentButtons).toContain('Duplicate');
        expect(shadowRoot.textContent).not.toContain('msgs');
        assertZeroCjk(shadowRoot.textContent ?? '', 'en:agents-view');

        // FilesOverridesView CodeEditor toolbar copy button must say 'Copy', not 'Duplicate'
        activeHarness.store.setActiveTab('files');
        await settleLayout(5);
        const codeEditorToolbarButtons = Array.from(
            shadowRoot.querySelectorAll('.ag-code-editor button, .ag-code-toolbar button'),
        ).map((b) => b.textContent?.trim());
        expect(codeEditorToolbarButtons).toContain('Copy');
        expect(codeEditorToolbarButtons).not.toContain('Duplicate');
        assertZeroCjk(shadowRoot.textContent ?? '', 'en:files-view');
    });

    it('has zero horizontal overflow and zero stray CJK on 390x844 mobile in English locale', async () => {
        await page.viewport(390, 844);
        setLocale('en');
        activeHarness = createHarness({ initialTab: 'assistant', initialOpen: true });
        await settleLayout(5);

        const { dialog, shadowRoot } = getShellElements();

        // Mobile nav must be visible, desktop sidebar hidden
        expect(isElementVisible(shadowRoot.querySelector('.ag-mobile-nav'))).toBe(true);
        expect(isElementVisible(shadowRoot.querySelector('.ag-sidebar'))).toBe(false);

        const tabsToCheck: readonly ConsoleTabId[] = [
            'assistant',
            'logs',
            'regex',
            'connections',
            'files',
        ];

        for (const tabId of tabsToCheck) {
            activeHarness.store.setActiveTab(tabId);
            await settleLayout(5);

            assertNoHorizontalOverflow(dialog, shadowRoot, `mobile:en:${tabId}:list`);
            assertZeroCjk(shadowRoot.textContent ?? '', `mobile:en:${tabId}:list`);

            if (tabId === 'logs' || tabId === 'regex') {
                const firstItem = shadowRoot.querySelector(
                    '.ag-list-item',
                ) as HTMLButtonElement | null;
                expect(firstItem, `mobile:en:${tabId}: expected list item`).toBeTruthy();
                if (tabId === 'logs') {
                    firstItem!.dispatchEvent(
                        new MouseEvent('dblclick', { bubbles: true, composed: true }),
                    );
                } else {
                    firstItem!.click();
                }
                await settleLayout(5);

                const backBtn = shadowRoot.querySelector(
                    '.ag-stack-back-btn',
                ) as HTMLButtonElement | null;
                expect(backBtn, `mobile:en:${tabId}: expected Back to list button`).toBeTruthy();
                expect(CJK_REGEX.test(backBtn!.textContent ?? '')).toBe(false);

                assertNoHorizontalOverflow(dialog, shadowRoot, `mobile:en:${tabId}:detail`);
                assertZeroCjk(shadowRoot.textContent ?? '', `mobile:en:${tabId}:detail`);

                backBtn!.click();
                await settleLayout(4);
            }
        }

        // Verify <agentic-capsule> on mobile 390x844 in English
        activeHarness.store.closeConsole();
        await settleLayout(4);
        const capShadow = activeHarness.capsule.shadowRoot!;
        const capShell = capShadow.querySelector('.cap-shell') as HTMLDivElement;
        expect(capShell.scrollWidth).toBeLessThanOrEqual(capShell.clientWidth + 1);
        assertZeroCjk(capShadow.textContent ?? '', 'mobile:en:capsule');
    });
});
