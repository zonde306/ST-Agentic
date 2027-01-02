import { describe, expect, it, vi } from 'vitest';
import {
    ApprovalGate,
    computeDiffLines,
    shouldRequireApproval,
} from '@/core/assistant/approval';
import {
    ADJUST_WRITE_TOOLS,
    ADMIN_TOOLS,
    AUTHOR_TOOLS,
    CHAT_READONLY_TOOLS,
    FULL_AGENTIC_CONFIG_TOOLS,
    FULL_ENABLED_WI_TOOLS,
    evaluateToolPolicy,
    getAllowedToolsForMode,
    isCrossCardBatchOperation,
    isMandatoryConfirmTool,
    isVfsWritePathAllowed,
} from '@/core/assistant/policy';
import {
    REDACTED_PLACEHOLDER,
    isSecretKey,
    redactSecrets,
    redactString,
    redactWithReport,
} from '@/core/assistant/redact';
import {
    MemoryUndoPersistence,
    UNDO_KINDS,
    UndoStore,
    createAssistantUndoExecutor,
    createChatMetadataUndoAdapter,
    createExtensionDataUndoAdapter,
    createUndoKindDispatcher,
} from '@/core/assistant';
import { createAdjustTools } from '@/core/assistant/tools-adjust';
import { executeAssistantTool } from '@/core/assistant/tools-chat';
import { TrajectoryStore } from '@/core/context';
import { TraceLogger } from '@/core/logger';
import { ChatDataStore } from '@/core/store';
import { createDefaultSettings } from '@/core/config';
import { VirtualFileSystem } from '@/core/vfs';
import type { UndoKind, UndoRecord } from '@/core/types';
import {
    SAMPLE_RAW_AUTHOR_WI_ENTRY,
    SAMPLE_SECRET_PAYLOAD,
    SAMPLE_UNDO_RECORD,
    createOffMainlineTestBridge,
} from '../../fixtures/off-mainline-fixtures';

// ============================================================================
// 1. Secret Redactor (`src/core/assistant/redact.ts`)
// ============================================================================

describe('redact.ts — Secret Redactor', () => {
    it('recursively redacts nested objects, arrays, Bearer tokens, and embedded JSON strings', () => {
        const report = redactWithReport(SAMPLE_SECRET_PAYLOAD);
        expect(report.hasSecretRedaction).toBe(true);
        expect(report.redactionCount).toBeGreaterThanOrEqual(12);

        const out = report.value as Record<string, any>;
        // Safe fields remain intact
        expect(out.safeField).toBe('雾港侦探录');
        expect(out.nested.headers.Accept).toBe('application/json');
        expect(out.connections[0].id).toBe('main');
        expect(out.connections[0].model).toBe('claude-3-7-sonnet');

        // Sensitive keys are replaced with ***REDACTED***
        expect(out.apiKey).toBe(REDACTED_PLACEHOLDER);
        expect(out.api_key).toBe(REDACTED_PLACEHOLDER);
        expect(out['x-api-key']).toBe(REDACTED_PLACEHOLDER);
        expect(out.nested.accessToken).toBe(REDACTED_PLACEHOLDER);
        expect(out.nested.clientSecret).toBe(REDACTED_PLACEHOLDER);
        expect(out.nested.dbPassword).toBe(REDACTED_PLACEHOLDER);
        expect(out.nested.private_key).toBe(REDACTED_PLACEHOLDER);
        expect(out.nested.headers.Authorization).toBe(REDACTED_PLACEHOLDER);
        expect(out.nested.headers.Cookie).toBe(REDACTED_PLACEHOLDER);
        expect(out.connections[0].apiKey).toBe(REDACTED_PLACEHOLDER);

        // Inline Bearer token in a non-secret key is redacted
        expect(out.connections[0].inlineNote).toBe(
            `Header was ${REDACTED_PLACEHOLDER} in logs`,
        );
        expect(out.connections[0].inlineNote).not.toContain('raw_inline_bearer_token_777');

        // Serialized JSON string is parsed, redacted, and re-serialized
        const parsedBlob = JSON.parse(out.jsonBlob) as Record<string, unknown>;
        expect(parsedBlob.endpoint).toBe('https://api.example.test/v1');
        expect(parsedBlob.token).toBe(REDACTED_PLACEHOLDER);
        expect(parsedBlob.ok).toBe(true);

        // Original input object is not mutated
        expect(SAMPLE_SECRET_PAYLOAD.apiKey).toBe('sk-proj-live-1234567890abcdef');
    });

    it('redacts all secret fields in MemoryHostBridge default host settings', async () => {
        const bridge = createOffMainlineTestBridge();
        expect(bridge.admin).toBeDefined();
        const rawSettings = await bridge.admin!.readHostSettings('all');
        const report = redactWithReport(rawSettings);

        expect(report.hasSecretRedaction).toBe(true);
        const serialized = JSON.stringify(report.value);
        expect(serialized).not.toContain('sk-test-power-user-secret');
        expect(serialized).not.toContain('tok_live_mock');
        expect(serialized).not.toContain('sk-ant-mock-agentic-key');
        expect(serialized).not.toContain('el_mock_token_secret');
        expect(serialized).not.toContain('mock_tts_bearer_token');
        expect(serialized).not.toContain('whsec_mock_secret');
        expect(serialized).not.toContain('mock-db-password');
        expect(serialized).not.toContain('mock_cookie_secret');
        expect(serialized).toContain('***REDACTED***');

        // Safe settings survive intact
        const out = report.value as Record<string, any>;
        expect(out.power_user.theme).toBe('Dark');
        expect(out.power_user.fast_ui_mode).toBe(true);
        expect(out.extension_settings.agentic.runMode).toBe('takeover');
    });

    it('redacts Error messages, stack traces, causes, and custom properties', () => {
        const cause = new Error('Upstream rejected Bearer eyJ_secret_jwt_payload_999');
        const err = new Error(
            'Request failed: {"apiKey":"sk-proj-abc123456789","ok":false} with api_key=my_raw_key',
        ) as Error & { cause?: unknown; authorization?: string; statusCode?: number };
        err.stack =
            'Error: boom\n    at callApi (https://example.test/v1?token=secret_query_tok&x=1)\n    at sk-ant-api03-leak123456';
        err.cause = cause;
        err.authorization = 'Bearer leaked_header_token';
        err.statusCode = 401;

        const report = redactWithReport(err);
        expect(report.hasSecretRedaction).toBe(true);
        expect(report.value).toBeInstanceOf(Error);
        expect(report.value.message).not.toContain('sk-proj-abc123456789');
        expect(report.value.message).not.toContain('my_raw_key');
        expect(report.value.message).toContain(REDACTED_PLACEHOLDER);
        expect(report.value.stack).not.toContain('secret_query_tok');
        expect(report.value.stack).not.toContain('sk-ant-api03-leak123456');
        expect((report.value.cause as Error).message).not.toContain('eyJ_secret_jwt_payload_999');
        expect(report.value.authorization).toBe(REDACTED_PLACEHOLDER);
        expect(report.value.statusCode).toBe(401);
    });

    it('preserves numeric LLM token usage metrics while redacting string secret tokens', () => {
        const traceLike = {
            runId: 'run_1',
            usage: {
                inputTokens: 1800,
                cachedTokens: 1500,
                outputTokens: 210,
                totalTokens: 2010,
            },
            estimatedTokens: 1420,
            maxTokens: 4096,
            safeMessage: 'All clear',
        };

        const cleanReport = redactWithReport(traceLike);
        expect(cleanReport.hasSecretRedaction).toBe(false);
        expect(cleanReport.redactionCount).toBe(0);
        expect(cleanReport.value).toEqual(traceLike);

        // String secret under `token` or even `inputTokens` must still be redacted
        expect(isSecretKey('inputTokens', 1800)).toBe(false);
        expect(isSecretKey('inputTokens', 'Bearer secret_val')).toBe(true);
        expect(isSecretKey('token', 'tok_123')).toBe(true);
        expect(isSecretKey('token', 12345)).toBe(true);
    });

    it('handles circular references, shared DAG objects, Maps, and Sets safely', () => {
        const shared = { secret: 'shared_secret_val', safe: 'ok' };
        const circular: Record<string, unknown> = {
            name: 'root',
            a: shared,
            b: shared,
            password: 'root_password',
        };
        circular.self = circular;
        const circularArr: unknown[] = ['sk-live-arraysecret999'];
        circularArr.push(circularArr);
        circular.arr = circularArr;

        const mapVal = new Map<string, unknown>([
            ['api_key', 'map_secret_key'],
            ['public', 'hello'],
        ]);
        const setVal = new Set<string>(['Bearer set_bearer_token_123', 'normal_text']);
        circular.mapVal = mapVal;
        circular.setVal = setVal;

        const report = redactWithReport(circular);
        expect(report.hasSecretRedaction).toBe(true);
        expect(report.value.self).toBe('[Circular]');
        expect(report.value.password).toBe(REDACTED_PLACEHOLDER);
        expect((report.value.a as Record<string, unknown>).secret).toBe(REDACTED_PLACEHOLDER);
        expect((report.value.b as Record<string, unknown>).secret).toBe(REDACTED_PLACEHOLDER);
        expect((report.value.b as Record<string, unknown>).safe).toBe('ok');

        const redactedArr = report.value.arr as unknown[];
        expect(redactedArr[0]).toBe(REDACTED_PLACEHOLDER);
        expect(redactedArr[1]).toBe('[Circular]');

        const redactedMap = report.value.mapVal as Map<string, unknown>;
        expect(redactedMap.get('api_key')).toBe(REDACTED_PLACEHOLDER);
        expect(redactedMap.get('public')).toBe('hello');

        const redactedSet = report.value.setVal as Set<string>;
        expect(redactedSet.has(REDACTED_PLACEHOLDER)).toBe(true);
        expect(redactedSet.has('normal_text')).toBe(true);
    });

    it('is idempotent on already-redacted output and supports redactSecrets / redactString', () => {
        const once = redactSecrets(SAMPLE_SECRET_PAYLOAD);
        const twice = redactWithReport(once);
        expect(twice.hasSecretRedaction).toBe(false);
        expect(twice.redactionCount).toBe(0);

        const strReport = redactString('Authorization: Bearer super_secret_tok\nAccept: text/plain');
        expect(strReport.hasSecretRedaction).toBe(true);
        expect(strReport.value).toBe(`Authorization: ${REDACTED_PLACEHOLDER}\nAccept: text/plain`);

        const alreadyRedactedHeader = redactString(`Authorization: ${REDACTED_PLACEHOLDER}`);
        expect(alreadyRedactedHeader.hasSecretRedaction).toBe(false);
    });
});

// ============================================================================
// 2. Four-Mode Policy Guard (`src/core/assistant/policy.ts`)
// ============================================================================

describe('policy.ts — 4-Mode Permission Matrix & Mandatory Confirm', () => {
    it('strictly enforces chat mode as read-only', () => {
        const allowedList = getAllowedToolsForMode('chat', false);
        expect(allowedList).toEqual([...CHAT_READONLY_TOOLS]);

        for (const tool of CHAT_READONLY_TOOLS) {
            const res = evaluateToolPolicy(tool, {}, { mode: 'chat' });
            expect(res.allowed, `chat should allow ${tool}`).toBe(true);
            expect(res.mutating).toBe(false);
            expect(res.requiresApproval).toBe(false);
            expect(res.mandatoryConfirm).toBe(false);
            expect(res.riskLevel).toBe('low');
        }

        const deniedInChat = [
            ...ADJUST_WRITE_TOOLS,
            ...AUTHOR_TOOLS,
            ...FULL_ENABLED_WI_TOOLS,
            ...ADMIN_TOOLS,
        ];
        for (const tool of deniedInChat) {
            const res = evaluateToolPolicy(tool, { path: '/workspace/a.md' }, { mode: 'chat', stAdminEnabled: true });
            expect(res.allowed, `chat must deny ${tool}`).toBe(false);
            expect(res.reason).toBeTruthy();
        }
    });

    it('allows current-chat writes in adjust mode with strict VFS path scoping and opt-in chat delete approval', () => {
        const allowedList = getAllowedToolsForMode('adjust', false);
        expect(allowedList).toEqual([...CHAT_READONLY_TOOLS, ...ADJUST_WRITE_TOOLS]);

        const readOnlyAdjustTools = new Set([
            'chat_read_authors_note',
            'chat_read_character_overrides',
            'wi_read_chat_book',
        ]);
        const mandatoryAdjustTools = new Set([
            'wi_bind_chat_book',
            'wi_delete_chat_entry',
        ]);

        for (const tool of ADJUST_WRITE_TOOLS) {
            const args = ['write_file', 'append_file', 'edit_file'].includes(tool)
                ? { path: '/workspace/notes.md' }
                : tool === 'chat_create_message'
                  ? { role: 'assistant', content: '新增对白' }
                  : tool === 'wi_bind_chat_book'
                    ? { bookName: '本局世界书' }
                    : tool === 'wi_upsert_chat_entry'
                      ? { keys: ['雾港'], content: '条目内容' }
                      : tool === 'wi_delete_chat_entry'
                        ? { uid: 1 }
                        : { messageId: 1 };
            const res = evaluateToolPolicy(tool, args, { mode: 'adjust' });
            expect(res.allowed, `adjust should allow ${tool}`).toBe(true);
            if (readOnlyAdjustTools.has(tool)) {
                expect(res.mutating, `${tool} should be read-only`).toBe(false);
                expect(res.mandatoryConfirm).toBe(false);
                expect(res.requiresApproval).toBe(false);
                expect(res.riskLevel).toBe('low');
            } else if (mandatoryAdjustTools.has(tool)) {
                expect(res.mutating).toBe(true);
                expect(res.mandatoryConfirm, `${tool} must require mandatoryConfirm`).toBe(true);
                expect(res.requiresApproval).toBe(true);
                expect(res.baseRequiresApproval).toBe(true);
                expect(res.riskLevel).toBe('high');
            } else if (tool === 'chat_delete_message') {
                expect(res.mutating).toBe(true);
                expect(res.mandatoryConfirm).toBe(false);
                expect(res.requiresApproval).toBe(true);
                expect(res.baseRequiresApproval).toBe(true);
                expect(res.riskLevel).toBe('medium');
            } else {
                expect(res.mutating, `${tool} should be mutating`).toBe(true);
                expect(res.mandatoryConfirm).toBe(false);
                expect(res.requiresApproval).toBe(false);
            }
        }

        // wi_bind_chat_book is mandatoryConfirm even with autoApprove flags enabled
        const bindChatPolicy = evaluateToolPolicy(
            'wi_bind_chat_book',
            { bookName: '雾港本局设定' },
            { mode: 'adjust', autoApproveChatDelete: true, autoApproveAuthor: true },
        );
        expect(bindChatPolicy.allowed).toBe(true);
        expect(bindChatPolicy.mandatoryConfirm).toBe(true);
        expect(bindChatPolicy.requiresApproval).toBe(true);
        expect(bindChatPolicy.riskLevel).toBe('high');
        expect(shouldRequireApproval(bindChatPolicy, true)).toBe(true);

        // Shared chat lorebook safety escalation in adjust mode
        const chatOnlyBookPolicy = evaluateToolPolicy(
            'wi_upsert_chat_entry',
            { keys: ['码头'], content: '本局临时设定' },
            {
                mode: 'adjust',
                chatBookName: '本局专属世界书',
                chatLorebookReferences: {
                    isChatBook: true,
                    isPrimaryBook: false,
                    isExtraCardBook: false,
                    isGlobalBook: false,
                },
            },
        );
        expect(chatOnlyBookPolicy.allowed).toBe(true);
        expect(chatOnlyBookPolicy.requiresApproval).toBe(false);
        expect(chatOnlyBookPolicy.mandatoryConfirm).toBe(false);
        expect(chatOnlyBookPolicy.warning).toBeUndefined();

        const sharedPrimaryBookPolicy = evaluateToolPolicy(
            'wi_upsert_chat_entry',
            { keys: ['码头'], content: '尝试修改共享世界书' },
            {
                mode: 'adjust',
                autoApproveChatDelete: true,
                autoApproveAuthor: true,
                chatBookName: '雾港侦探录',
                chatLorebookReferences: {
                    isChatBook: true,
                    isPrimaryBook: true,
                    isExtraCardBook: false,
                    isGlobalBook: false,
                },
            },
        );
        expect(sharedPrimaryBookPolicy.allowed).toBe(true);
        expect(sharedPrimaryBookPolicy.requiresApproval).toBe(true);
        expect(sharedPrimaryBookPolicy.baseRequiresApproval).toBe(true);
        expect(sharedPrimaryBookPolicy.mandatoryConfirm).toBe(true);
        expect(sharedPrimaryBookPolicy.riskLevel).toBe('high');
        expect(sharedPrimaryBookPolicy.warning).toContain('雾港侦探录');
        expect(sharedPrimaryBookPolicy.warning).toContain('角色主世界书');

        const sharedGlobalExtraPolicy = evaluateToolPolicy(
            'wi_upsert_chat_entry',
            { keys: ['规则'], content: '改全局' },
            {
                mode: 'adjust',
                chatBookName: '公共规则集',
                chatLorebookReferences: {
                    isChatBook: true,
                    isPrimaryBook: false,
                    isExtraCardBook: true,
                    isGlobalBook: true,
                },
            },
        );
        expect(sharedGlobalExtraPolicy.requiresApproval).toBe(true);
        expect(sharedGlobalExtraPolicy.mandatoryConfirm).toBe(true);
        expect(sharedGlobalExtraPolicy.warning).toContain('角色附加世界书');
        expect(sharedGlobalExtraPolicy.warning).toContain('全局世界书');

        // chat_delete_message auto-approve gating in adjust / author / full
        const deleteAdjustDefault = evaluateToolPolicy(
            'chat_delete_message',
            { messageId: 1 },
            { mode: 'adjust', autoApproveChatDelete: false, autoApproveAuthor: true },
        );
        expect(deleteAdjustDefault.requiresApproval).toBe(true);
        expect(shouldRequireApproval(deleteAdjustDefault, false)).toBe(true);

        const deleteAdjustAuto = evaluateToolPolicy(
            'chat_delete_message',
            { messageId: 1 },
            { mode: 'adjust', autoApproveChatDelete: true },
        );
        expect(deleteAdjustAuto.requiresApproval).toBe(false);
        expect(shouldRequireApproval(deleteAdjustAuto, true)).toBe(false);

        const deleteAuthorAuto = evaluateToolPolicy(
            'chat_delete_message',
            { messageId: 1 },
            { mode: 'author', autoApproveAuthor: true },
        );
        expect(deleteAuthorAuto.requiresApproval).toBe(false);

        // VFS path scoping checks (including full /chat/** scope in adjust+)
        expect(isVfsWritePathAllowed('/workspace/draft.md')).toBe(true);
        expect(isVfsWritePathAllowed('/state/variables.json')).toBe(true);
        expect(isVfsWritePathAllowed('/state/vars.json')).toBe(true);
        expect(isVfsWritePathAllowed('/chat/variables.json')).toBe(true);
        expect(isVfsWritePathAllowed('/chat/authors_note.md')).toBe(true);
        expect(isVfsWritePathAllowed('/chat/character/scenario.md')).toBe(true);
        expect(isVfsWritePathAllowed('/lorebooks/chapter1.md')).toBe(true);
        expect(isVfsWritePathAllowed('/side/comms/linwan.md')).toBe(true);

        const disallowedPaths = [
            '/output.md',
            '/system/rules.md',
            '/character/description.md',
            '/global/variables.json',
            '/chat',
            '/chat/../system/rules.md',
            '/workspace/../system/rules.md',
            '/side/../../etc/passwd',
            '/workspace',
            '',
        ];
        for (const badPath of disallowedPaths) {
            expect(isVfsWritePathAllowed(badPath), `path ${badPath} must be denied`).toBe(false);
            for (const vfsTool of ['write_file', 'append_file', 'edit_file']) {
                const res = evaluateToolPolicy(vfsTool, { path: badPath }, { mode: 'full', stAdminEnabled: true });
                expect(res.allowed, `${vfsTool}(${badPath}) must be denied even in full+admin`).toBe(false);
            }
        }

        // Author, full, and admin tools remain denied in adjust mode
        for (const tool of [...AUTHOR_TOOLS, ...FULL_ENABLED_WI_TOOLS, ...ADMIN_TOOLS]) {
            const res = evaluateToolPolicy(tool, {}, { mode: 'adjust', stAdminEnabled: true });
            expect(res.allowed, `adjust must deny ${tool}`).toBe(false);
        }
    });

    it('allows author tools (inheriting chat + adjust) and denies full/admin tools in author mode', () => {
        const allowedList = getAllowedToolsForMode('author', false);
        expect(allowedList).toEqual([
            ...CHAT_READONLY_TOOLS,
            ...ADJUST_WRITE_TOOLS,
            ...AUTHOR_TOOLS,
        ]);

        // Read-only author tools do not require approval
        for (const roTool of [
            'card_read_full',
            'wi_read_raw_book',
            'regex_list_scoped',
            'chat_reload_messages',
            'ui_screenshot',
            'persona_read',
        ]) {
            const res = evaluateToolPolicy(roTool, { bookName: '雾港侦探录' }, { mode: 'author' });
            expect(res.allowed).toBe(true);
            expect(res.mutating).toBe(false);
            expect(res.requiresApproval).toBe(false);
            expect(res.mandatoryConfirm).toBe(false);
        }

        // Standard author writes require approval by default, skippable with autoApproveAuthor
        for (const writeTool of [
            'card_patch_active',
            'wi_upsert_primary_entry',
            'regex_upsert_scoped',
            'card_embed_agentic',
            'persona_update',
        ]) {
            const defaultRes = evaluateToolPolicy(writeTool, { bookName: '雾港侦探录' }, { mode: 'author' });
            expect(defaultRes.allowed).toBe(true);
            expect(defaultRes.requiresApproval).toBe(true);
            expect(defaultRes.baseRequiresApproval).toBe(true);
            expect(defaultRes.mandatoryConfirm).toBe(false);
            expect(defaultRes.riskLevel).toBe('medium');

            const autoRes = evaluateToolPolicy(
                writeTool,
                { bookName: '雾港侦探录' },
                { mode: 'author', autoApproveAuthor: true },
            );
            expect(autoRes.allowed).toBe(true);
            expect(autoRes.requiresApproval).toBe(false);
            expect(autoRes.mandatoryConfirm).toBe(false);
        }

        // wi_bind_primary_book is mandatoryConfirm in author mode even with autoApproveAuthor
        const bindPrimaryAuthor = evaluateToolPolicy(
            'wi_bind_primary_book',
            { bookName: '雾港主设定' },
            { mode: 'author', autoApproveAuthor: true },
        );
        expect(bindPrimaryAuthor.allowed).toBe(true);
        expect(bindPrimaryAuthor.mandatoryConfirm).toBe(true);
        expect(bindPrimaryAuthor.requiresApproval).toBe(true);
        expect(bindPrimaryAuthor.riskLevel).toBe('high');

        // Full and admin tools remain denied in author mode even if stAdminEnabled is true
        for (const tool of [
            ...FULL_ENABLED_WI_TOOLS,
            ...FULL_AGENTIC_CONFIG_TOOLS,
            ...ADMIN_TOOLS,
        ]) {
            const res = evaluateToolPolicy(tool, {}, { mode: 'author', stAdminEnabled: true });
            expect(res.allowed, `author must deny ${tool}`).toBe(false);
        }
    });

    it('separates full (stAdminEnabled: false) from full + ST Admin (stAdminEnabled: true)', () => {
        // full without stAdminEnabled unlocks enabled WI + ST-Agentic self-config tools ONLY, NOT admin tools
        expect(getAllowedToolsForMode('full', false)).toEqual([
            ...CHAT_READONLY_TOOLS,
            ...ADJUST_WRITE_TOOLS,
            ...AUTHOR_TOOLS,
            ...FULL_ENABLED_WI_TOOLS,
            ...FULL_AGENTIC_CONFIG_TOOLS,
        ]);

        for (const tool of [...FULL_ENABLED_WI_TOOLS, ...FULL_AGENTIC_CONFIG_TOOLS]) {
            const res = evaluateToolPolicy(tool, { bookName: '雾港侦探录' }, { mode: 'full', stAdminEnabled: false });
            expect(res.allowed, `full(admin=false) should allow ${tool}`).toBe(true);
        }

        for (const adminTool of ADMIN_TOOLS) {
            const blocked = evaluateToolPolicy(adminTool, {}, { mode: 'full', stAdminEnabled: false });
            expect(blocked.allowed, `full(admin=false) must deny ${adminTool}`).toBe(false);
            expect(blocked.requiresAdmin).toBe(true);

            const unlocked = evaluateToolPolicy(adminTool, {}, { mode: 'full', stAdminEnabled: true });
            expect(unlocked.allowed, `full(admin=true) should allow ${adminTool}`).toBe(true);
        }

        expect(getAllowedToolsForMode('full', true)).toEqual([
            ...CHAT_READONLY_TOOLS,
            ...ADJUST_WRITE_TOOLS,
            ...AUTHOR_TOOLS,
            ...FULL_ENABLED_WI_TOOLS,
            ...FULL_AGENTIC_CONFIG_TOOLS,
            ...ADMIN_TOOLS,
        ]);

        // Capability gating hides TavernHelper script tools unless tavernHelperScripts is active
        const gatedTools = getAllowedToolsForMode('full', true, {
            tavernHelperScripts: false,
            tavernHelperAudio: false,
            ejsTemplate: false,
        });
        expect(gatedTools).not.toContain('tavern_helper_scripts_read');
        expect(gatedTools).not.toContain('tavern_helper_scripts_upsert');
        expect(gatedTools).toContain('st_sync_runtime');

        const deniedTh = evaluateToolPolicy('tavern_helper_scripts_read', { scope: 'global' }, {
            mode: 'full',
            stAdminEnabled: true,
            extensionCapabilities: {
                tavernHelperScripts: false,
                tavernHelperAudio: false,
                ejsTemplate: false,
            },
        });
        expect(deniedTh.allowed).toBe(false);

        const allowedTh = evaluateToolPolicy('tavern_helper_scripts_read', { scope: 'global' }, {
            mode: 'full',
            stAdminEnabled: true,
            extensionCapabilities: {
                tavernHelperScripts: true,
                tavernHelperAudio: false,
                ejsTemplate: false,
            },
        });
        expect(allowedTh.allowed).toBe(true);
    });

    it('enforces non-bypassable mandatoryConfirm even when autoApproveAuthor === true', () => {
        const mandatoryCases: Array<{ tool: string; args?: Record<string, unknown> }> = [
            { tool: 'wi_bind_chat_book', args: { bookName: '雾港本局世界书' } },
            { tool: 'wi_delete_chat_entry', args: { uid: 3 } },
            { tool: 'wi_bind_primary_book', args: { bookName: '雾港主世界书' } },
            { tool: 'wi_delete_primary_entry', args: { bookName: '雾港侦探录', uid: 7 } },
            { tool: 'regex_delete_scoped', args: { id: 'regex_1' } },
            { tool: 'wi_delete_enabled_entry', args: { bookName: '雾港侦探录', uid: 7 } },
            { tool: 'agentic_preset_component_delete', args: { kind: 'custom_tool', id: 'custom_helper' } },
            { tool: 'agentic_settings_patch', args: { deletePresetId: 'old_preset' } },
            { tool: 'wi_admin_delete_entry', args: { bookName: '全局备用设定集', uid: 1 } },
            { tool: 'card_admin_delete', args: { chid: 2 } },
            { tool: 'st_settings_patch', args: { scope: 'power_user', patch: { fast_ui_mode: false } } },
            { tool: 'tavern_helper_scripts_upsert', args: { scope: 'global', mode: 'upsert', script: { id: 's1' } } },
            { tool: 'st_preset_select', args: { name: 'Default' } },
            { tool: 'st_preset_patch', args: { name: 'Default', patch: { temp: 0.7 } } },
            { tool: 'regex_admin_global_upsert', args: { script: {} } },
            { tool: 'regex_admin_global_delete', args: { id: 'g_1' } },
            { tool: 'st_slash_exec', args: { command: '/echo hi' } },
            { tool: 'st_import_url', args: { url: 'https://example.test/card.png' } },
            { tool: 'card_admin_patch', args: { chids: [0, 1, 2], fields: { creator: 'x' } } },
            { tool: 'card_admin_patch', args: { batch: true, fields: { tags: ['v2'] } } },
            { tool: 'card_admin_batch_update', args: { targets: [0, 1] } },
        ];

        for (const testCase of mandatoryCases) {
            expect(isMandatoryConfirmTool(testCase.tool, testCase.args)).toBe(true);

            const policy = evaluateToolPolicy(testCase.tool, testCase.args, {
                mode: 'full',
                stAdminEnabled: true,
                autoApproveAuthor: true,
            });
            expect(policy.allowed, `${testCase.tool} should be allowed in full+admin`).toBe(true);
            expect(policy.mandatoryConfirm, `${testCase.tool} must be mandatoryConfirm`).toBe(true);
            expect(policy.requiresApproval, `${testCase.tool} must require approval`).toBe(true);
            expect(policy.riskLevel).toBe('high');
            expect(shouldRequireApproval(policy, true)).toBe(true);
            expect(shouldRequireApproval(policy, false)).toBe(true);
        }

        // Cross-card batch helper distinguishes single-card vs multi-card batch
        expect(isCrossCardBatchOperation('card_admin_patch', { chid: 1 })).toBe(false);
        expect(isCrossCardBatchOperation('card_admin_patch', { chids: [1, 2] })).toBe(true);
        expect(isCrossCardBatchOperation('card_admin_patch', { allCharacters: true })).toBe(true);

        // Normal full-tier Agentic writes (without deletePresetId) require approval by default but are not mandatoryConfirm
        const normalAgenticPatch = evaluateToolPolicy(
            'agentic_settings_patch',
            { themeMode: 'light' },
            { mode: 'full', stAdminEnabled: false, autoApproveAuthor: false },
        );
        expect(normalAgenticPatch.allowed).toBe(true);
        expect(normalAgenticPatch.mandatoryConfirm).toBe(false);
        expect(normalAgenticPatch.requiresApproval).toBe(true);

        // Read-only full/admin tools do NOT trigger mandatoryConfirm or approval
        for (const roTool of [
            'agentic_config_read',
            'st_settings_read',
            'st_preset_list',
            'card_admin_list_all',
            'wi_admin_list_all',
            'tavern_helper_scripts_read',
            'st_sync_runtime',
        ]) {
            const res = evaluateToolPolicy(roTool, {}, { mode: 'full', stAdminEnabled: true });
            expect(res.allowed).toBe(true);
            expect(res.requiresApproval).toBe(false);
            expect(res.mandatoryConfirm).toBe(false);
        }
    });

    it('denies unknown tools in every mode and produces informative scope labels', () => {
        const unknown = evaluateToolPolicy('exec_arbitrary_shell', {}, { mode: 'full', stAdminEnabled: true });
        expect(unknown.allowed).toBe(false);
        expect(unknown.mandatoryConfirm).toBe(true);
        expect(shouldRequireApproval(unknown, true)).toBe(false);

        const wiPolicy = evaluateToolPolicy(
            'wi_upsert_primary_entry',
            { bookName: '雾港侦探录', uid: 7 },
            { mode: 'author' },
        );
        expect(wiPolicy.scopeLabel).toBe('WI: 雾港侦探录 / #7');

        const vfsPolicy = evaluateToolPolicy(
            'write_file',
            { path: '/side/comms/linwan.md' },
            { mode: 'adjust' },
        );
        expect(vfsPolicy.scopeLabel).toBe('VFS: /side/comms/linwan.md');

        const chatPolicy = evaluateToolPolicy(
            'chat_edit_message',
            { target: { messageId: 12, swipeId: 0 } },
            { mode: 'adjust' },
        );
        expect(chatPolicy.scopeLabel).toBe('Chat: #12#0');

        const createInsertPolicy = evaluateToolPolicy(
            'chat_create_message',
            { role: 'assistant', content: '插入消息', insertAt: 2 },
            { mode: 'adjust' },
        );
        expect(createInsertPolicy.scopeLabel).toBe('Chat: insert #2');

        const deleteSinglePolicy = evaluateToolPolicy(
            'chat_delete_message',
            { messageId: 3 },
            { mode: 'adjust' },
        );
        expect(deleteSinglePolicy.scopeLabel).toBe('Chat: #3');

        const deleteBatchPolicy = evaluateToolPolicy(
            'chat_delete_message',
            { messageIds: [1, 2, 3, 4] },
            { mode: 'adjust' },
        );
        expect(deleteBatchPolicy.scopeLabel).toBe('Chat: #1, #2, #3 (+1)');
    });
});

// ============================================================================
// 3. Diff & Approval State Machine (`src/core/assistant/approval.ts`)
// ============================================================================

describe('approval.ts — Line Diff & ApprovalGate Lifecycle', () => {
    it('computes accurate line-level diffs across add, del, ctx, CRLF, and context trimming', () => {
        expect(computeDiffLines('', '')).toEqual([]);

        expect(computeDiffLines('', 'line 1\nline 2')).toEqual([
            { type: 'add', text: 'line 1' },
            { type: 'add', text: 'line 2' },
        ]);

        expect(computeDiffLines('only old', '')).toEqual([
            { type: 'del', text: 'only old' },
        ]);

        const before = '@@system\r\n保持侦探口吻。\r\n尾注保留。';
        const after = '@@system\n保持冷硬派侦探叙事口吻。\n<% if (getvar("heat") > 5) { %>\n尾注保留。';
        const diff = computeDiffLines(before, after);
        expect(diff).toEqual([
            { type: 'ctx', text: '@@system' },
            { type: 'del', text: '保持侦探口吻。' },
            { type: 'add', text: '保持冷硬派侦探叙事口吻。' },
            { type: 'add', text: '<% if (getvar("heat") > 5) { %>' },
            { type: 'ctx', text: '尾注保留。' },
        ]);

        // Context trimming collapses distant unchanged lines
        const manyBefore = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
        const manyAfter = manyBefore.replace('line 6', 'line 6 EDITED');
        const trimmed = computeDiffLines(manyBefore, manyAfter, { contextLines: 1 });
        expect(trimmed).toEqual([
            { type: 'ctx', text: 'line 5' },
            { type: 'del', text: 'line 6' },
            { type: 'add', text: 'line 6 EDITED' },
            { type: 'ctx', text: 'line 7' },
        ]);
    });

    it('enforces shouldRequireApproval consistently with autoApproveAuthor and mandatoryConfirm', () => {
        const mediumPolicy = evaluateToolPolicy(
            'card_patch_active',
            { fields: { description: 'updated' } },
            { mode: 'author', autoApproveAuthor: false },
        );
        expect(shouldRequireApproval(mediumPolicy, false)).toBe(true);
        expect(shouldRequireApproval(mediumPolicy, true)).toBe(false);

        // Even if policy was evaluated with autoApproveAuthor: true, passing false to shouldRequireApproval still respects baseRequiresApproval
        const mediumPolicyAuto = evaluateToolPolicy(
            'card_patch_active',
            { fields: { description: 'updated' } },
            { mode: 'author', autoApproveAuthor: true },
        );
        expect(shouldRequireApproval(mediumPolicyAuto, true)).toBe(false);
        expect(shouldRequireApproval(mediumPolicyAuto, false)).toBe(true);

        const highPolicy = evaluateToolPolicy(
            'wi_delete_primary_entry',
            { bookName: '雾港侦探录', uid: 7 },
            { mode: 'author', autoApproveAuthor: true },
        );
        expect(shouldRequireApproval(highPolicy, true)).toBe(true);
        expect(shouldRequireApproval(highPolicy, false)).toBe(true);

        const adjustPolicy = evaluateToolPolicy('patch_variables', {}, { mode: 'adjust' });
        expect(shouldRequireApproval(adjustPolicy, false)).toBe(false);
    });

    it('runs the full pending -> rejected -> retry -> approved -> reverted state machine', () => {
        let nowMs = 1_732_328_000_000;
        const gate = new ApprovalGate({ now: () => nowMs });

        const created = gate.create({
            id: 'appr_1',
            sessionId: 'sess_1',
            messageId: 'msg_1',
            toolCallId: 'call_1',
            toolName: 'wi_upsert_primary_entry',
            mandatoryConfirm: false,
            title: '更新主世界书条目 #7',
            summary: '写入 @@system 规则',
            targetLabel: 'WI: 雾港侦探录 / #7',
            beforeText: '@@system\n旧规则',
            afterText: SAMPLE_RAW_AUTHOR_WI_ENTRY.content,
            rawContent: SAMPLE_RAW_AUTHOR_WI_ENTRY.content,
            args: { bookName: '雾港侦探录', uid: 7 },
        });

        expect(created.status).toBe('pending');
        expect(created.revision).toBe(1);
        expect(created.riskLevel).toBe('medium');
        expect(created.diffLines.some((d) => d.type === 'add')).toBe(true);
        expect(gate.listPending('sess_1')).toHaveLength(1);

        // Reject with feedback
        const rejected = gate.reject('appr_1', '请把 heat 阈值改成 > 8');
        expect(rejected.status).toBe('rejected');
        expect(rejected.rejectionFeedback).toBe('请把 heat 阈值改成 > 8');
        expect(gate.listPending('sess_1')).toHaveLength(0);

        // Cannot approve directly while rejected
        expect(() => gate.approve('appr_1')).toThrow(/Cannot approve/);

        // Retry increments revision, preserves/updates feedback, returns to pending with new diff
        const revisedContent = SAMPLE_RAW_AUTHOR_WI_ENTRY.content.replace('heat") > 5', 'heat") > 8');
        const retried = gate.retry('appr_1', {
            rawContent: revisedContent,
            beforeText: '@@system\n旧规则',
            afterText: revisedContent,
            args: { bookName: '雾港侦探录', uid: 7, threshold: 8 },
        });
        expect(retried.status).toBe('pending');
        expect(retried.revision).toBe(2);
        expect(retried.rejectionFeedback).toBe('请把 heat 阈值改成 > 8');
        expect(retried.rawContent).toContain('heat") > 8');

        // Retry again directly from pending with additional feedback
        const retriedAgain = gate.retry('appr_1', {
            rejectionFeedback: '再加一句夜间戒严说明',
        });
        expect(retriedAgain.revision).toBe(3);
        expect(retriedAgain.status).toBe('pending');
        expect(retriedAgain.rejectionFeedback).toBe('再加一句夜间戒严说明');

        // Approve and attach undoId
        const approved = gate.approve('appr_1');
        expect(approved.status).toBe('approved');
        expect(approved.reverted).toBe(false);

        const withUndo = gate.attachUndo('appr_1', 'undo_wi_7');
        expect(withUndo.undoId).toBe('undo_wi_7');

        // Cannot reject, approve again, or retry once approved
        expect(() => gate.approve('appr_1')).toThrow(/Cannot approve/);
        expect(() => gate.reject('appr_1')).toThrow(/Cannot reject/);
        expect(() => gate.retry('appr_1')).toThrow(/Cannot retry/);

        // Mark reverted
        const reverted = gate.markReverted('appr_1', 'undo_wi_7');
        expect(reverted.reverted).toBe(true);
        expect(reverted.undoId).toBe('undo_wi_7');

        // Mandatory confirm automatically upgrades riskLevel to high
        nowMs += 1000;
        const mandatoryItem = gate.create({
            sessionId: 'sess_1',
            messageId: 'msg_2',
            toolCallId: 'call_2',
            toolName: 'st_settings_patch',
            riskLevel: 'medium',
            mandatoryConfirm: true,
            title: 'Patch ST settings',
            summary: 'High risk',
            targetLabel: 'ST Settings: power_user',
            rawContent: '{"fast_ui_mode":false}',
            args: { scope: 'power_user' },
        });
        expect(mandatoryItem.riskLevel).toBe('high');
        expect(mandatoryItem.mandatoryConfirm).toBe(true);
        expect(() => gate.markReverted(mandatoryItem.id)).toThrow(/Cannot mark/);

        // Snapshot export/hydrate round-trip
        const snapshot = gate.exportSnapshot();
        const restored = new ApprovalGate();
        restored.hydrate(snapshot);
        expect(restored.get('appr_1')?.reverted).toBe(true);
        expect(restored.get(mandatoryItem.id)?.status).toBe('pending');
    });
});

// ============================================================================
// 4. Pre-Write Snapshot Undo Engine (`src/core/assistant/undo-store.ts`)
// ============================================================================

describe('undo-store.ts — 7-Kind Pre-Write Snapshot & Idempotent Rollback', () => {
    it('supports pushing, listing, filtering, and dispatching rollback across all 7 UndoKinds', async () => {
        const store = new UndoStore({ now: () => 1_732_328_000_000 });
        const revertedKinds: UndoKind[] = [];

        const handlers: Record<UndoKind, (record: UndoRecord) => Promise<void>> = {
            chat_message: async (rec) => {
                revertedKinds.push(rec.kind);
            },
            variables: async (rec) => {
                revertedKinds.push(rec.kind);
            },
            vfs_file: async (rec) => {
                revertedKinds.push(rec.kind);
            },
            character: async (rec) => {
                revertedKinds.push(rec.kind);
            },
            worldinfo: async (rec) => {
                revertedKinds.push(rec.kind);
            },
            regex: async (rec) => {
                revertedKinds.push(rec.kind);
            },
            st_setting: async (rec) => {
                revertedKinds.push(rec.kind);
            },
        };
        const dispatcher = createUndoKindDispatcher(handlers);

        const pushedIds: string[] = [];
        for (const [idx, kind] of UNDO_KINDS.entries()) {
            const rec = store.push({
                sessionId: idx % 2 === 0 ? 'sess_a' : 'sess_b',
                toolCallId: `call_${kind}`,
                toolName: `tool_${kind}`,
                kind,
                label: `Snapshot for ${kind}`,
                scope: `scope:${kind}`,
                beforeSummary: 'before',
                afterSummary: 'after',
                snapshot: { kind, prev: { nested: idx } },
                target: { messageId: idx, swipeId: 0 },
            });
            pushedIds.push(rec.id);
        }

        // Stack order is newest-first
        const all = store.list();
        expect(all).toHaveLength(7);
        expect(all[0].kind).toBe('st_setting');
        expect(all[6].kind).toBe('chat_message');

        // Filter by sessionId string or structured filter
        expect(store.list('sess_a')).toHaveLength(4);
        expect(store.list('sess_b')).toHaveLength(3);
        expect(store.list({ kind: 'worldinfo' })).toHaveLength(1);
        expect(store.countPending()).toBe(7);

        // Revert every kind via dispatcher
        for (const id of pushedIds) {
            const res = await store.revert(id, dispatcher);
            expect(res.ok).toBe(true);
            expect(res.status).toBe('reverted');
            expect(res.record?.reverted).toBe(true);
        }

        expect(revertedKinds).toEqual([...UNDO_KINDS]);
        expect(store.countPending()).toBe(0);
        expect(store.list({ includeReverted: false })).toHaveLength(0);
    });

    it('guarantees idempotent revert without double-applying (sequential & concurrent) and safe failure retry', async () => {
        const store = new UndoStore();
        const mutableSnapshot = { nested: { content: '原始正文' } };
        const pushed = store.push({
            ...SAMPLE_UNDO_RECORD,
            snapshot: mutableSnapshot,
        });

        // Mutating original object or returned copy must NOT mutate stored snapshot
        mutableSnapshot.nested.content = '被外部污染的正文';
        pushed.snapshot.nested = { content: '被返回值污染' };
        expect((store.get(pushed.id)?.snapshot.nested as { content: string }).content).toBe('原始正文');

        // Failure leaves record unreverted so caller can retry
        let attempt = 0;
        const flakyExecutor = vi.fn(async () => {
            attempt += 1;
            if (attempt === 1) {
                throw new Error('transient host error');
            }
        });

        const failed = await store.revert(pushed.id, flakyExecutor);
        expect(failed.ok).toBe(false);
        expect(failed.status).toBe('failed');
        expect(failed.error).toContain('transient host error');
        expect(store.get(pushed.id)?.reverted).toBe(false);

        // Retry succeeds
        const succeeded = await store.revert(pushed.id, flakyExecutor);
        expect(succeeded.ok).toBe(true);
        expect(succeeded.status).toBe('reverted');
        expect(store.get(pushed.id)?.reverted).toBe(true);
        expect(flakyExecutor).toHaveBeenCalledTimes(2);

        // Subsequent revert is an idempotent no-op — executor is NOT called again
        const noop = await store.revert(pushed.id, flakyExecutor);
        expect(noop.ok).toBe(true);
        expect(noop.status).toBe('already_reverted');
        expect(flakyExecutor).toHaveBeenCalledTimes(2);

        // Missing record returns not_found and never calls executor
        const missing = await store.revert('undo_does_not_exist', flakyExecutor);
        expect(missing.ok).toBe(false);
        expect(missing.status).toBe('not_found');
        expect(flakyExecutor).toHaveBeenCalledTimes(2);

        // Concurrent revert calls on the same undoId only execute once
        const second = store.push({
            sessionId: 'sess_concurrent',
            toolCallId: 'call_conc',
            toolName: 'patch_variables',
            kind: 'variables',
            label: 'Concurrent test',
            scope: 'vars',
            beforeSummary: 'hp=10',
            afterSummary: 'hp=5',
            snapshot: { hp: 10 },
        });
        const slowExecutor = vi.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
        });

        const [r1, r2] = await Promise.all([
            store.revert(second.id, slowExecutor),
            store.revert(second.id, slowExecutor),
        ]);
        expect(slowExecutor).toHaveBeenCalledTimes(1);
        expect(r1.ok && r2.ok).toBe(true);
        expect([r1.status, r2.status].sort()).toEqual(['already_reverted', 'reverted']);
    });

    it('persists and reloads across Memory, ChatMetadata, and ExtensionData adapters with capacity eviction', async () => {
        // 1. MemoryUndoPersistence isolated by storageKey
        const memAdapter = new MemoryUndoPersistence();
        const storeA = new UndoStore({ persistence: memAdapter, storageKey: 'chat_1' });
        const storeB = new UndoStore({ persistence: memAdapter, storageKey: 'chat_2' });

        const recA = storeA.push(SAMPLE_UNDO_RECORD);
        await storeA.flush();

        const reloadedA = new UndoStore({ persistence: memAdapter, storageKey: 'chat_1' });
        await reloadedA.load();
        expect(reloadedA.get(recA.id)?.label).toBe(SAMPLE_UNDO_RECORD.label);

        await storeB.load();
        expect(storeB.list()).toHaveLength(0);

        // 2. ChatMetadata adapter via MemoryHostBridge
        const bridge = createOffMainlineTestBridge();
        const metaAdapter = createChatMetadataUndoAdapter(
            () => bridge.getMetadata(),
            () => bridge.saveChatDebounced(),
        );
        const metaStore = new UndoStore({ persistence: metaAdapter, storageKey: 'ast_session_1' });
        metaStore.push(SAMPLE_UNDO_RECORD);
        await metaStore.flush();
        expect(bridge.saveChatCalls).toBeGreaterThanOrEqual(1);

        const metaStore2 = new UndoStore({ persistence: metaAdapter, storageKey: 'ast_session_1' });
        const loadedMeta = await metaStore2.load();
        expect(loadedMeta).toHaveLength(1);
        expect(loadedMeta[0].id).toBe(SAMPLE_UNDO_RECORD.id);

        // 3. ExtensionData adapter via MemoryHostBridge
        const extAdapter = createExtensionDataUndoAdapter(
            (key, fallback) => bridge.loadExtensionData(key, fallback),
            (key, value) => bridge.saveExtensionData(key, value),
        );
        const extStore = new UndoStore({ persistence: extAdapter, storageKey: 'global_ast' });
        const extRec = extStore.push({
            ...SAMPLE_UNDO_RECORD,
            id: 'undo_ext_1',
            kind: 'character',
        });
        await extStore.flush();

        const extStore2 = new UndoStore({ persistence: extAdapter, storageKey: 'global_ast' });
        await extStore2.load();
        expect(extStore2.get(extRec.id)?.kind).toBe('character');

        // 4. Capacity limit prefers evicting already-reverted entries before active ones
        const bounded = new UndoStore({ maxRecords: 2 });
        const u1 = bounded.push({ ...SAMPLE_UNDO_RECORD, id: 'u1' });
        const u2 = bounded.push({ ...SAMPLE_UNDO_RECORD, id: 'u2' });
        await bounded.revert(u2.id, async () => {});
        const u3 = bounded.push({ ...SAMPLE_UNDO_RECORD, id: 'u3' });

        expect(bounded.list().map((r) => r.id)).toEqual([u3.id, u1.id]);
        expect(bounded.get(u2.id)).toBeUndefined();
    });

    it('enforces mandatoryConfirm for AGENTS.md while keeping docs/** and shared/** direct with Undo', async () => {
        for (const vfsTool of ['write_file', 'append_file', 'edit_file']) {
            for (const specPath of ['/workspace/AGENTS.md', '/workspace/agents.md']) {
                const res = evaluateToolPolicy(
                    vfsTool,
                    { path: specPath, content: 'rule' },
                    { mode: 'full', stAdminEnabled: true, autoApproveAuthor: true, autoApproveChatDelete: true },
                );
                expect(res.allowed).toBe(true);
                expect(res.mandatoryConfirm, `${vfsTool}(${specPath}) must require mandatoryConfirm`).toBe(true);
                expect(res.requiresApproval).toBe(true);
                expect(res.riskLevel).toBe('high');
                expect(shouldRequireApproval(res, true)).toBe(true);
                expect(isMandatoryConfirmTool(vfsTool, { path: specPath })).toBe(true);
            }

            // /workspace/docs/** and /workspace/shared/** stay direct (no confirm needed)
            for (const directPath of ['/workspace/docs/style.md', '/workspace/shared/handoff.md']) {
                const res = evaluateToolPolicy(
                    vfsTool,
                    { path: directPath, content: 'ok' },
                    { mode: 'adjust' },
                );
                expect(res.allowed).toBe(true);
                expect(res.mandatoryConfirm).toBe(false);
                expect(res.requiresApproval).toBe(false);
                expect(res.riskLevel).toBe('low');
            }

            // /global/AGENTS.md remains denied by Assistant VFS write scope
            const globalDenied = evaluateToolPolicy(
                vfsTool,
                { path: '/global/AGENTS.md', content: 'no' },
                { mode: 'full', stAdminEnabled: true },
            );
            expect(globalDenied.allowed).toBe(false);
        }

        // Undo cleanly reverts/deletes chat base layer specs (/workspace/AGENTS.md and /workspace/docs/**)
        const bridge = createOffMainlineTestBridge();
        const store = new ChatDataStore(bridge);
        const vfs = new VirtualFileSystem({ bridge, store });
        const undoStore = new UndoStore();
        const executor = createAssistantUndoExecutor({ bridge, store, vfs });
        const adjustTools = new Map(createAdjustTools().map((t) => [t.name, t]));
        const ctx = {
            sessionId: 'ast_spec_undo',
            toolCallId: 'tc_spec_1',
            mode: 'adjust' as const,
            stAdminEnabled: false,
            bridge,
            store,
            vfs,
            undoStore,
            trajectoryStore: new TrajectoryStore(),
            traceLogger: new TraceLogger(),
            settings: createDefaultSettings(),
            target: { messageId: 1, swipeId: 0 },
            signal: new AbortController().signal,
        };

        await executeAssistantTool(adjustTools.get('write_file')!, {
            path: '/workspace/AGENTS.md',
            content: 'Index v1',
        }, ctx);
        await executeAssistantTool(adjustTools.get('write_file')!, {
            path: '/workspace/docs/style.md',
            content: 'Doc v1',
        }, { ...ctx, toolCallId: 'tc_spec_2' });
        await executeAssistantTool(adjustTools.get('write_file')!, {
            path: '/workspace/AGENTS.md',
            content: 'Index v2',
        }, { ...ctx, toolCallId: 'tc_spec_3' });

        expect(await vfs.readFile('/workspace/AGENTS.md')).toBe('Index v2');
        expect(await vfs.readFile('/workspace/docs/style.md')).toBe('Doc v1');

        // Undo latest edit to AGENTS.md -> restores Index v1 in base
        const latestRec = undoStore.list()[0];
        await undoStore.revert(latestRec.id, executor);
        expect(await vfs.readFile('/workspace/AGENTS.md')).toBe('Index v1');

        // Undo initial creation of docs/style.md -> deletes from base cleanly
        const docRec = undoStore.list().find((r) => r.scope === 'vfs:/workspace/docs/style.md')!;
        await undoStore.revert(docRec.id, executor);
        await expect(vfs.readFile('/workspace/docs/style.md')).rejects.toThrow();
    });
});
