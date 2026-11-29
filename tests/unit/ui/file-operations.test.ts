import { describe, expect, it, vi } from 'vitest';
import {
    buildRenamedPath,
    buildUploadTargetForFile,
    canManageFileItem,
    collectExistingDirectories,
    executeFileTransfer,
    inferScopeAndRelPath,
    isBuiltinFileItem,
    replaceDirectoryKeepingBasename,
    resolveTargetPathAndScope,
    suggestCopyRelPath,
} from '@/ui/session/file-operations';
import type { AgenticUIServices, FileOverrideItem } from '@/ui/store';

function makeItem(overrides: Partial<FileOverrideItem> = {}): FileOverrideItem {
    return {
        id: 'files:workspace/docs/writing-style.md',
        category: 'instructions',
        storageScope: 'chat_base',
        namespace: 'files',
        path: '/workspace/docs/writing-style.md',
        key: 'workspace/docs/writing-style.md',
        target: { messageId: 12, swipeId: 0 },
        layerLabel: '聊天规范层 (全分支)',
        source: 'ui-edit',
        content: '# Writing Style\nKeep it concise.',
        overridden: false,
        writable: true,
        ...overrides,
    };
}

describe('file-operations helpers', () => {
    describe('isBuiltinFileItem & canManageFileItem', () => {
        it('rejects all built-in, virtual, non-files, and read-only items', () => {
            const builtins: FileOverrideItem[] = [
                makeItem({
                    id: 'variables:variables.json',
                    category: 'variables',
                    namespace: 'variables',
                    path: '/state/variables.json',
                    key: 'variables.json',
                }),
                makeItem({
                    id: 'variables:chat_variables.json',
                    category: 'variables',
                    namespace: 'variables',
                    path: '/chat/variables.json',
                    key: 'chat_variables.json',
                }),
                makeItem({
                    id: 'variables:global_variables.json',
                    category: 'variables',
                    namespace: 'variables',
                    path: '/global/variables.json',
                    key: 'global_variables.json',
                }),
                makeItem({
                    id: 'output:12#0',
                    category: 'message',
                    namespace: 'files',
                    path: '/output.md',
                    key: 'output.md',
                }),
                makeItem({
                    id: 'worldinfo:Book/1',
                    category: 'worldinfo',
                    namespace: 'worldinfo',
                    path: '/lorebooks/Book/1.md',
                    key: 'Book/1',
                }),
                makeItem({
                    id: 'chat:authors_note.md',
                    category: 'workspace',
                    namespace: 'files',
                    path: '/chat/authors_note.md',
                    key: 'authors_note.md',
                }),
                makeItem({
                    id: 'docs:guide',
                    category: 'instructions',
                    namespace: 'files',
                    path: '/docs/guide.md',
                    key: 'docs/guide.md',
                }),
                makeItem({
                    id: 'char:desc',
                    category: 'workspace',
                    namespace: 'files',
                    path: '/character/description.md',
                    key: 'character/description.md',
                }),
                makeItem({
                    id: 'persona:me',
                    category: 'workspace',
                    namespace: 'files',
                    path: '/persona/me.md',
                    key: 'persona/me.md',
                }),
                makeItem({
                    id: 'skills:s1',
                    category: 'workspace',
                    namespace: 'files',
                    path: '/skills/s1.md',
                    key: 'skills/s1.md',
                }),
                makeItem({
                    id: 'history:c0',
                    category: 'workspace',
                    namespace: 'files',
                    path: '/history/chunk-0.md',
                    key: 'history/chunk-0.md',
                }),
                makeItem({
                    id: 'side:clue',
                    category: 'workspace',
                    namespace: 'files',
                    path: '/side/clue.md',
                    key: 'side/clue.md',
                }),
                makeItem({
                    id: 'files:workspace/docs/ro.md',
                    path: '/workspace/docs/ro.md',
                    writable: false,
                }),
            ];

            for (const item of builtins) {
                if (item.writable) {
                    expect(isBuiltinFileItem(item), item.path).toBe(true);
                }
                expect(canManageFileItem(item), item.path).toBe(false);
            }
            expect(canManageFileItem(null)).toBe(false);
            expect(canManageFileItem(undefined)).toBe(false);
        });

        it('allows writable non-built-in user/workspace/preset/global files', () => {
            const manageable: FileOverrideItem[] = [
                makeItem({ path: '/workspace/AGENTS.md', key: 'workspace/AGENTS.md' }),
                makeItem({ path: '/workspace/docs/a.md', key: 'workspace/docs/a.md' }),
                makeItem({
                    path: '/workspace/shared/b.md',
                    key: 'workspace/shared/b.md',
                    category: 'workspace',
                    storageScope: 'chat_branch',
                }),
                makeItem({
                    path: '/preset/style.md',
                    key: 'style.md',
                    storageScope: 'preset',
                }),
                makeItem({
                    path: '/global/AGENTS.md',
                    key: 'AGENTS.md',
                    storageScope: 'global',
                }),
                makeItem({
                    path: '/memory/outline.md',
                    key: 'memory/outline.md',
                    category: 'workspace',
                    storageScope: 'chat_branch',
                }),
            ];

            for (const item of manageable) {
                expect(isBuiltinFileItem(item), item.path).toBe(false);
                expect(canManageFileItem(item), item.path).toBe(true);
            }
        });
    });

    describe('resolveTargetPathAndScope', () => {
        it('resolves all 5 scopes and routes AGENTS.md to /workspace/AGENTS.md', () => {
            expect(resolveTargetPathAndScope('workspace_docs', 'AGENTS.md', false)).toEqual({
                ok: true,
                value: {
                    fullPath: '/workspace/AGENTS.md',
                    key: 'workspace/AGENTS.md',
                    storageScope: 'chat_base',
                },
            });

            expect(resolveTargetPathAndScope('workspace_docs', 'docs/combat/rules.md', false)).toEqual({
                ok: true,
                value: {
                    fullPath: '/workspace/docs/combat/rules.md',
                    key: 'workspace/docs/combat/rules.md',
                    storageScope: 'chat_base',
                },
            });

            expect(resolveTargetPathAndScope('workspace_shared', 'handoff.md', false)).toEqual({
                ok: true,
                value: {
                    fullPath: '/workspace/shared/handoff.md',
                    key: 'workspace/shared/handoff.md',
                    storageScope: 'chat_branch',
                },
            });

            expect(resolveTargetPathAndScope('workspace_shared', 'shared/handoff.md', true)).toEqual({
                ok: true,
                value: {
                    fullPath: '/workspace/shared/handoff.md',
                    key: 'workspace/shared/handoff.md',
                    storageScope: 'chat_base',
                },
            });

            expect(resolveTargetPathAndScope('preset', 'guides/tone.md', false)).toEqual({
                ok: true,
                value: {
                    fullPath: '/preset/guides/tone.md',
                    key: 'guides/tone.md',
                    storageScope: 'preset',
                },
            });

            expect(resolveTargetPathAndScope('global', 'rules/core.md', false)).toEqual({
                ok: true,
                value: {
                    fullPath: '/global/rules/core.md',
                    key: 'rules/core.md',
                    storageScope: 'global',
                },
            });

            expect(resolveTargetPathAndScope('workspace_custom', 'memory/outline.md', false)).toEqual({
                ok: true,
                value: {
                    fullPath: '/memory/outline.md',
                    key: 'memory/outline.md',
                    storageScope: 'chat_branch',
                },
            });
        });

        it('rejects invalid preset names, /global/variables.json, /output.md, and reserved mounts', () => {
            expect(resolveTargetPathAndScope('preset', '.hidden.md', true).ok).toBe(false);
            expect(resolveTargetPathAndScope('preset', 'bad?name.md', true).ok).toBe(false);

            const globalVarsRes = resolveTargetPathAndScope('global', 'variables.json', true);
            expect(globalVarsRes.ok).toBe(false);

            for (const badCustom of [
                'output.md',
                'state/foo.md',
                'chat/foo.md',
                'lorebooks/foo.md',
                'docs/foo.md',
                'preset/foo.md',
                'global/foo.md',
                '../escape.md',
            ]) {
                expect(
                    resolveTargetPathAndScope('workspace_custom', badCustom, false).ok,
                    badCustom,
                ).toBe(false);
            }
        });
    });

    describe('upload, rename, copy suggestion, and directory discovery', () => {
        it('builds upload targets with optional subdir and single-file rename', () => {
            expect(
                buildUploadTargetForFile({
                    scope: 'preset',
                    subdir: '/guides/tone/',
                    rawFileName: 'draft#1.md',
                    branchWide: true,
                }),
            ).toEqual({
                ok: true,
                value: {
                    fullPath: '/preset/guides/tone/draft_1.md',
                    key: 'guides/tone/draft_1.md',
                    storageScope: 'preset',
                },
            });

            expect(
                buildUploadTargetForFile({
                    scope: 'global',
                    subdir: 'rules',
                    rawFileName: 'old.md',
                    branchWide: true,
                    singleFileNameOverride: 'renamed.md',
                }),
            ).toEqual({
                ok: true,
                value: {
                    fullPath: '/global/rules/renamed.md',
                    key: 'rules/renamed.md',
                    storageScope: 'global',
                },
            });

            expect(
                buildUploadTargetForFile({
                    scope: 'workspace_docs',
                    subdir: '../bad',
                    rawFileName: 'a.md',
                    branchWide: true,
                }).ok,
            ).toBe(false);
        });

        it('infers scope and relative path accurately', () => {
            expect(
                inferScopeAndRelPath(makeItem({ path: '/workspace/AGENTS.md', storageScope: 'chat_base' })),
            ).toEqual({
                scope: 'workspace_docs',
                relPath: 'AGENTS.md',
                branchWide: true,
            });
            expect(
                inferScopeAndRelPath(makeItem({ path: '/preset/guides/a.md', storageScope: 'preset' })),
            ).toEqual({
                scope: 'preset',
                relPath: 'guides/a.md',
                branchWide: true,
            });
            expect(
                inferScopeAndRelPath(makeItem({ path: '/memory/outline.md', storageScope: 'chat_branch' })),
            ).toEqual({
                scope: 'workspace_custom',
                relPath: 'memory/outline.md',
                branchWide: false,
            });
        });

        it('validates and builds renamed paths in the same directory', () => {
            const docItem = makeItem({ path: '/workspace/docs/combat/rules.md', storageScope: 'chat_base' });
            expect(buildRenamedPath(docItem, 'rules-v2.md')).toEqual({
                ok: true,
                value: {
                    fullPath: '/workspace/docs/combat/rules-v2.md',
                    key: 'workspace/docs/combat/rules-v2.md',
                    storageScope: 'chat_base',
                },
            });

            expect(buildRenamedPath(docItem, 'sub/rules.md').ok).toBe(false);
            expect(buildRenamedPath(docItem, '..').ok).toBe(false);

            const globalItem = makeItem({
                path: '/global/notes.md',
                key: 'notes.md',
                storageScope: 'global',
            });
            expect(buildRenamedPath(globalItem, 'variables.json').ok).toBe(false);

            const builtin = makeItem({
                category: 'variables',
                namespace: 'variables',
                path: '/state/variables.json',
                key: 'variables.json',
            });
            expect(buildRenamedPath(builtin, 'other.json').ok).toBe(false);
        });

        it('suggests copy names, replaces directories, and collects existing directories', () => {
            expect(suggestCopyRelPath('combat/rules.md')).toBe('combat/rules-copy.md');
            expect(suggestCopyRelPath('notes')).toBe('notes-copy');
            expect(replaceDirectoryKeepingBasename('combat/rules.md', 'lore')).toBe('lore/rules.md');
            expect(replaceDirectoryKeepingBasename('combat/rules.md', '')).toBe('rules.md');

            const dirs = collectExistingDirectories(
                [
                    makeItem({ path: '/workspace/docs/combat/rules.md' }),
                    makeItem({ path: '/workspace/docs/lore/world.md' }),
                    makeItem({ path: '/workspace/docs/root.md' }),
                    makeItem({ path: '/state/variables.json', category: 'variables', namespace: 'variables' }),
                ],
                'workspace_docs',
            );
            expect(dirs).toEqual(['combat', 'lore']);
            expect(collectExistingDirectories([], 'workspace_custom')).toEqual(['memory', 'scratch']);
        });
    });

    describe('executeFileTransfer', () => {
        function createServiceSpies() {
            const calls: string[] = [];
            const saveFileOrOverride = vi.fn<AgenticUIServices['saveFileOrOverride']>(
                async (input) => {
                    calls.push(`save:${input.path}:${input.storageScope ?? ''}`);
                    return makeItem({
                        id: `saved:${input.path}`,
                        path: input.path,
                        key: input.key,
                        content: input.content,
                        storageScope: input.storageScope,
                    });
                },
            );
            const deleteFileOrOverride = vi.fn<AgenticUIServices['deleteFileOrOverride']>(
                async (input) => {
                    calls.push(`delete:${input.path}:${input.storageScope ?? ''}`);
                },
            );
            return { calls, saveFileOrOverride, deleteFileOrOverride };
        }

        it('copies without deleting source', async () => {
            const spies = createServiceSpies();
            const source = makeItem({ path: '/workspace/docs/a.md', key: 'workspace/docs/a.md' });
            const saved = await executeFileTransfer(spies, {
                mode: 'copy',
                source,
                destination: { fullPath: '/preset/a.md', key: 'a.md', storageScope: 'preset' },
                content: 'hello',
                target: { messageId: 12, swipeId: 0 },
            });

            expect(saved.path).toBe('/preset/a.md');
            expect(spies.saveFileOrOverride).toHaveBeenCalledTimes(1);
            expect(spies.deleteFileOrOverride).not.toHaveBeenCalled();
        });

        it('moves across paths by saving destination first then deleting source', async () => {
            const spies = createServiceSpies();
            const source = makeItem({
                path: '/workspace/shared/handoff.md',
                key: 'workspace/shared/handoff.md',
                category: 'workspace',
                storageScope: 'chat_branch',
            });
            await executeFileTransfer(spies, {
                mode: 'move',
                source,
                destination: { fullPath: '/global/handoff.md', key: 'handoff.md', storageScope: 'global' },
                content: 'moved body',
                target: { messageId: 12, swipeId: 0 },
            });

            expect(spies.calls).toEqual([
                'save:/global/handoff.md:global',
                'delete:/workspace/shared/handoff.md:chat_branch',
            ]);
        });

        it('does not delete source if destination save fails during move/rename', async () => {
            const saveFileOrOverride = vi.fn<AgenticUIServices['saveFileOrOverride']>(async () => {
                throw new Error('preset limit exceeded');
            });
            const deleteFileOrOverride = vi.fn<AgenticUIServices['deleteFileOrOverride']>(async () => {});
            const source = makeItem();

            await expect(
                executeFileTransfer(
                    { saveFileOrOverride, deleteFileOrOverride },
                    {
                        mode: 'move',
                        source,
                        destination: { fullPath: '/preset/big.md', key: 'big.md', storageScope: 'preset' },
                        content: 'x',
                        target: { messageId: 12, swipeId: 0 },
                    },
                ),
            ).rejects.toThrow('preset limit exceeded');
            expect(deleteFileOrOverride).not.toHaveBeenCalled();
        });

        it('handles same-path chat_branch -> chat_base promotion without calling deleteFileOrOverride', async () => {
            const spies = createServiceSpies();
            const source = makeItem({
                path: '/workspace/shared/handoff.md',
                key: 'workspace/shared/handoff.md',
                category: 'workspace',
                storageScope: 'chat_branch',
            });
            await executeFileTransfer(spies, {
                mode: 'move',
                source,
                destination: {
                    fullPath: '/workspace/shared/handoff.md',
                    key: 'workspace/shared/handoff.md',
                    storageScope: 'chat_base',
                },
                content: 'promoted',
                target: { messageId: 12, swipeId: 0 },
            });

            expect(spies.calls).toEqual([
                'save:/workspace/shared/handoff.md:chat_base',
            ]);
            expect(spies.deleteFileOrOverride).not.toHaveBeenCalled();
        });

        it('handles same-path chat_base -> chat_branch demotion by deleting base first then saving branch', async () => {
            const spies = createServiceSpies();
            const source = makeItem({
                path: '/workspace/shared/handoff.md',
                key: 'workspace/shared/handoff.md',
                category: 'workspace',
                storageScope: 'chat_base',
            });
            await executeFileTransfer(spies, {
                mode: 'move',
                source,
                destination: {
                    fullPath: '/workspace/shared/handoff.md',
                    key: 'workspace/shared/handoff.md',
                    storageScope: 'chat_branch',
                },
                content: 'demoted',
                target: { messageId: 12, swipeId: 0 },
            });

            expect(spies.calls).toEqual([
                'delete:/workspace/shared/handoff.md:chat_base',
                'save:/workspace/shared/handoff.md:chat_branch',
            ]);
        });

        it('rejects built-in items and identical destination targets', async () => {
            const spies = createServiceSpies();
            const builtin = makeItem({
                category: 'variables',
                namespace: 'variables',
                path: '/state/variables.json',
                key: 'variables.json',
            });

            await expect(
                executeFileTransfer(spies, {
                    mode: 'copy',
                    source: builtin,
                    destination: { fullPath: '/preset/vars.json', key: 'vars.json', storageScope: 'preset' },
                    content: '{}',
                    target: { messageId: 12, swipeId: 0 },
                }),
            ).rejects.toThrow('内置或只读文件');

            const userFile = makeItem({ path: '/preset/style.md', key: 'style.md', storageScope: 'preset' });
            await expect(
                executeFileTransfer(spies, {
                    mode: 'move',
                    source: userFile,
                    destination: { fullPath: '/preset/style.md', key: 'style.md', storageScope: 'preset' },
                    content: 'same',
                    target: { messageId: 12, swipeId: 0 },
                }),
            ).rejects.toThrow('目标路径与当前文件相同');
        });
    });
});
