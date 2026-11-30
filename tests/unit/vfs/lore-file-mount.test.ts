import { describe, expect, it, vi } from 'vitest';
import type { HostBridge } from '@/core/bridge';
import type { RawLoreEntry } from '@/core/types';
import {
    createSyncLoreFileResolver,
    expandFileMacrosSync,
    resolveLoreFileMountSync,
    VfsNotFoundError,
    VfsPermissionError,
    VfsReadOnlyError,
    VirtualFileSystem,
} from '@/core/vfs';
import { MemoryHostBridge } from '../../mocks';

function makeEntry(
    uid: number,
    comment: string,
    content: string,
    overrides: Partial<RawLoreEntry> = {},
): RawLoreEntry {
    return {
        world: 'WorldA',
        uid,
        comment,
        content,
        keys: ['k'],
        keysecondary: [],
        constant: false,
        selective: false,
        disable: false,
        position: 0,
        depth: 4,
        order: 100,
        role: 0,
        ...overrides,
    };
}

function createVfsFixture() {
    const entries: RawLoreEntry[] = [
        makeEntry(
            1,
            'Alchemy Guide',
            '@@file /guides/alchemy.md\nLine 1: Mix silver dust.\nLine 2: Heat gently.',
            { keys: ['alchemy', 'silver'], order: 200 },
        ),
        makeEntry(
            2,
            'Faction Standing',
            '@@file /memory/faction_standing.md perm=rw write=overlay\nSilver Lotus: Neutral (0)',
            { keys: ['faction', 'standing'], order: 190 },
        ),
        makeEntry(
            3,
            'Persistent Log',
            '@@if vars.logging !== false\n@@file path=/config/persistent_log.md perm=rw write=permanent\nEntry 0: Booted',
            { keys: ['log'], order: 180 },
        ),
        makeEntry(
            4,
            'Audit Drop',
            '@@file /logs/audit_drop.md perm=w write=overlay\nSECRET_AUDIT_SEED',
            { keys: ['audit'], order: 170 },
        ),
        makeEntry(
            5,
            'Permanent Drop',
            '@@file /logs/perm_drop.md perm=w write=permanent\nINIT_DROP',
            { keys: ['drop'], order: 160 },
        ),
        makeEntry(
            6,
            'Disabled Mount',
            '@@file /guides/disabled.md perm=rw\nShould never mount',
            { disable: true },
        ),
        makeEntry(
            7,
            'Normal Lore',
            'Regular lorebook entry stays mounted under /lorebooks.',
            { keys: ['normal', 'regular'], order: 150 },
        ),
    ];

    const bridge = new MemoryHostBridge({
        identity: { userName: '沈默', charName: '林晚' },
        lorebooks: { WorldA: entries },
    });
    bridge.pushMessage({ name: 'User', isUser: true, mes: 'hello' });
    bridge.pushMessage({
        name: 'Assistant',
        isUser: false,
        mes: 'reply s0',
        swipes: ['reply s0', 'reply s1'],
        swipeInfo: [{}, {}],
    });

    const vfs = new VirtualFileSystem({ bridge });
    return { bridge, vfs };
}

describe('@@file VFS mounting, permissions, persistence & /lorebooks hiding (#16)', () => {
    it('mounts read-only (perm=r) @@file entries at custom paths and rejects all mutations', async () => {
        const { vfs } = createVfsFixture();

        // stat reports writable=false and strips leading @@file line on read
        const st = await vfs.stat('/guides/alchemy.md');
        expect(st).toMatchObject({
            path: '/guides/alchemy.md',
            name: 'alchemy.md',
            kind: 'file',
            writable: false,
            title: 'Alchemy Guide',
        });

        const dirStat = await vfs.stat('/guides');
        expect(dirStat).toMatchObject({
            path: '/guides',
            name: 'guides',
            kind: 'directory',
            writable: false,
        });

        const text = await vfs.readFile('/guides/alchemy.md');
        expect(text).toBe('Line 1: Mix silver dust.\nLine 2: Heat gently.');
        expect(text).not.toContain('@@file');
        expect(await vfs.readFile('/guides/alchemy.md', { startLine: 2, endLine: 2 })).toBe(
            'Line 2: Heat gently.',
        );

        // Listing, glob, grep, and search expose custom path
        const rootNames = (await vfs.listDir('/')).map((e) => e.name);
        expect(rootNames).toContain('guides');
        expect(rootNames).toContain('memory');
        expect(rootNames).toContain('config');
        expect(rootNames).toContain('logs');

        const guidesList = await vfs.listDir('/guides');
        expect(guidesList.map((e) => e.path)).toEqual(['/guides/alchemy.md']);

        const allFiles = await vfs.listFiles();
        expect(allFiles.map((f) => f.path)).toContain('/guides/alchemy.md');
        expect(allFiles.map((f) => f.path)).not.toContain('/guides/disabled.md');

        expect(await vfs.globFiles('/guides/**/*.md')).toEqual(['/guides/alchemy.md']);

        const grepHits = await vfs.grepSearch('Mix silver dust', '/guides');
        expect(grepHits).toHaveLength(1);
        expect(grepHits[0]).toMatchObject({ path: '/guides/alchemy.md', line: 1 });

        const searchHits = await vfs.searchFiles('silver dust', { pathPrefix: '/guides' });
        expect(searchHits[0]?.path).toBe('/guides/alchemy.md');

        // perm=r rejects write, edit, append, delete with VfsReadOnlyError
        await expect(vfs.writeFile('/guides/alchemy.md', 'hack')).rejects.toBeInstanceOf(VfsReadOnlyError);
        await expect(vfs.appendFile('/guides/alchemy.md', '\nmore')).rejects.toBeInstanceOf(VfsReadOnlyError);
        await expect(
            vfs.editFile('/guides/alchemy.md', 'silver', 'gold'),
        ).rejects.toBeInstanceOf(VfsReadOnlyError);
        await expect(vfs.deleteFile('/guides/alchemy.md')).rejects.toBeInstanceOf(VfsReadOnlyError);
    });

    it('supports perm=rw write=overlay with (messageId, swipeId) branch isolation and rollback', async () => {
        const { vfs } = createVfsFixture();
        const swipe0 = { messageId: 1, swipeId: 0 };
        const swipe1 = { messageId: 1, swipeId: 1 };

        const st = await vfs.stat('/memory/faction_standing.md');
        expect(st?.writable).toBe(true);

        // Initial clean body (even with editable: true, custom @@file paths never inject YAML frontmatter)
        expect(await vfs.readFile('/memory/faction_standing.md', { target: swipe0, editable: true })).toBe(
            'Silver Lotus: Neutral (0)',
        );

        // Write on swipe 0 -> stored in ChatDataStore worldinfo namespace (WorldA/2)
        await vfs.writeFile('/memory/faction_standing.md', 'Silver Lotus: Trusted (+25)', {
            target: swipe0,
        });
        expect(vfs.store.get('worldinfo', 'WorldA/2', { target: swipe0 })?.content).toBe(
            'Silver Lotus: Trusted (+25)',
        );
        expect(await vfs.readFile('/memory/faction_standing.md', { target: swipe0 })).toBe(
            'Silver Lotus: Trusted (+25)',
        );
        // Swipe 1 remains isolated on base WI content
        expect(await vfs.readFile('/memory/faction_standing.md', { target: swipe1 })).toBe(
            'Silver Lotus: Neutral (0)',
        );

        // Edit & append on swipe 0
        const editRes = await vfs.editFile(
            '/memory/faction_standing.md',
            'Trusted (+25)',
            'Allied (+50)',
            { target: swipe0 },
        );
        expect(editRes.ok).toBe(true);
        await vfs.appendFile('/memory/faction_standing.md', '\nIron Watch: Hostile (-10)', {
            target: swipe0,
        });
        expect(await vfs.readFile('/memory/faction_standing.md', { target: swipe0 })).toBe(
            'Silver Lotus: Allied (+50)\nIron Watch: Hostile (-10)',
        );

        // Delete clears overlay on swipe 0 and restores base WI content
        expect(await vfs.deleteFile('/memory/faction_standing.md', { target: swipe0 })).toBe(true);
        expect(await vfs.readFile('/memory/faction_standing.md', { target: swipe0 })).toBe(
            'Silver Lotus: Neutral (0)',
        );

        // Write again and verify pruneFromMessage rollback
        await vfs.writeFile('/memory/faction_standing.md', 'Temp branch write', { target: swipe0 });
        expect(await vfs.readFile('/memory/faction_standing.md', { target: swipe0 })).toBe(
            'Temp branch write',
        );
        vfs.store.pruneFromMessage(1);
        expect(await vfs.readFile('/memory/faction_standing.md', { target: swipe0 })).toBe(
            'Silver Lotus: Neutral (0)',
        );

        // Coexists cleanly with regular workspace files in /memory/*
        await vfs.writeFile('/memory/session_notes.md', 'Regular workspace note', { target: swipe0 });
        const memoryNames = (await vfs.listDir('/memory', { target: swipe0 })).map((e) => e.name);
        expect(memoryNames).toEqual(['faction_standing.md', 'session_notes.md']);
    });

    it('enforces perm=w write-only semantics (blocks read/grep/search, allows write/append/edit)', async () => {
        const { vfs } = createVfsFixture();
        const swipe0 = { messageId: 1, swipeId: 0 };

        const st = await vfs.stat('/logs/audit_drop.md', { target: swipe0 });
        expect(st).toMatchObject({
            path: '/logs/audit_drop.md',
            writable: true,
            size: 0,
        });

        // Reading throws VfsPermissionError
        await expect(
            vfs.readFile('/logs/audit_drop.md', { target: swipe0 }),
        ).rejects.toBeInstanceOf(VfsPermissionError);

        // Search and grep never leak write-only content
        expect(await vfs.grepSearch('SECRET_AUDIT_SEED', '/logs')).toEqual([]);
        expect(
            (await vfs.searchFiles('SECRET_AUDIT_SEED', { pathPrefix: '/logs' })).map((h) => h.path),
        ).not.toContain('/logs/audit_drop.md');

        // Write, append, and edit succeed internally
        await vfs.writeFile('/logs/audit_drop.md', 'Event A', { target: swipe0 });
        await vfs.appendFile('/logs/audit_drop.md', '\nEvent B', { target: swipe0 });
        const editRes = await vfs.editFile('/logs/audit_drop.md', 'Event B', 'Event B2', {
            target: swipe0,
        });
        expect(editRes.ok).toBe(true);
        expect(vfs.store.get('worldinfo', 'WorldA/4', { target: swipe0 })?.content).toBe(
            'Event A\nEvent B2',
        );
    });

    it('supports write=permanent via HostBridge.author.upsertWorldInfoEntry, preserving decorator header, clearing stale overlays, and blocking delete', async () => {
        const { bridge, vfs } = createVfsFixture();
        const swipe0 = { messageId: 1, swipeId: 0 };
        const upsertSpy = vi.spyOn(bridge.author!, 'upsertWorldInfoEntry');

        // Seed a stale branch overlay AND a staged overlay for WorldA/3 before permanent write
        vfs.store.set('worldinfo', 'WorldA/3', 'stale-branch', 'STALE COMMITTED OVERLAY', {
            target: swipe0,
        });
        vfs.store.set('worldinfo', 'WorldA/3', 'stale-staged', 'STALE STAGED OVERLAY', {
            target: swipe0,
            staged: true,
        });

        // Write permanent update (also test leading @@ body text is escaped safely against decorator escalation)
        await vfs.writeFile('/config/persistent_log.md', 'Entry 1: Quest completed', {
            target: swipe0,
            staged: true,
        });

        expect(upsertSpy).toHaveBeenCalledTimes(1);
        const [writtenBook, writtenPayload] = upsertSpy.mock.calls[0];
        expect(writtenBook).toBe('WorldA');
        expect(writtenPayload.uid).toBe(3);
        expect(writtenPayload.comment).toBe('Persistent Log');
        expect(writtenPayload.keys).toEqual(['log']);
        expect(writtenPayload.content).toBe(
            '@@if vars.logging !== false\n@@file path=/config/persistent_log.md perm=rw write=permanent\nEntry 1: Quest completed',
        );

        // Stale overlays are cleared so read immediately returns the new permanent content
        expect(vfs.store.get('worldinfo', 'WorldA/3', { target: swipe0 })).toBeNull();
        expect(vfs.store.getPending('worldinfo', 'WorldA/3', { target: swipe0 })).toBeNull();
        expect(await vfs.readFile('/config/persistent_log.md', { target: swipe0 })).toBe(
            'Entry 1: Quest completed',
        );

        // Append & edit in permanent mode also preserve leading decorator header lines
        await vfs.appendFile('/config/persistent_log.md', '\nEntry 2: Boss defeated', {
            target: swipe0,
        });
        expect(await vfs.readFile('/config/persistent_log.md', { target: swipe0 })).toBe(
            'Entry 1: Quest completed\nEntry 2: Boss defeated',
        );

        const editRes = await vfs.editFile(
            '/config/persistent_log.md',
            'Boss defeated',
            'Dragon defeated',
            { target: swipe0 },
        );
        expect(editRes.ok).toBe(true);
        const nativeAfterEdit = bridge.lorebooks.get('WorldA')?.find((e) => e.uid === 3);
        expect(nativeAfterEdit?.content).toBe(
            '@@if vars.logging !== false\n@@file path=/config/persistent_log.md perm=rw write=permanent\nEntry 1: Quest completed\nEntry 2: Dragon defeated',
        );

        // Writing leading @@ in body is escaped in native WI (cannot escalate to @@tool) and round-trips cleanly
        await vfs.writeFile('/config/persistent_log.md', '@@tool hack\nnot a real tool');
        const nativeEscaped = bridge.lorebooks.get('WorldA')?.find((e) => e.uid === 3);
        expect(nativeEscaped?.content).toContain('\n@@@tool hack\nnot a real tool');
        expect(await vfs.readFile('/config/persistent_log.md')).toBe('@@tool hack\nnot a real tool');

        // Delete is rejected with VfsReadOnlyError in permanent mode (both rw and w)
        await expect(
            vfs.deleteFile('/config/persistent_log.md', { target: swipe0 }),
        ).rejects.toBeInstanceOf(VfsReadOnlyError);
        await expect(
            vfs.deleteFile('/logs/perm_drop.md', { target: swipe0 }),
        ).rejects.toBeInstanceOf(VfsReadOnlyError);

        // Write-only permanent append also preserves header
        await vfs.appendFile('/logs/perm_drop.md', '\nNEXT_DROP');
        const permDropNative = bridge.lorebooks.get('WorldA')?.find((e) => e.uid === 5);
        expect(permDropNative?.content).toBe(
            '@@file /logs/perm_drop.md perm=w write=permanent\nINIT_DROP\nNEXT_DROP',
        );
    });

    it('hides @@file entries from /lorebooks when !editable while keeping them visible when editable=true and leaving non-@@file entries unchanged', async () => {
        const { vfs } = createVfsFixture();

        // Default (!editable) /lorebooks listing only shows Normal Lore (uid 7), hiding all @@file entries (1..5)
        const defaultLoreList = await vfs.listDir('/lorebooks/WorldA');
        expect(defaultLoreList.map((e) => e.name)).toEqual(['Normal-Lore-7.md']);

        // Direct stat & read under /lorebooks/... for @@file entries fail when !editable
        expect(await vfs.stat('/lorebooks/WorldA/Alchemy-Guide-1.md')).toBeNull();
        await expect(vfs.readFile('/lorebooks/WorldA/Alchemy-Guide-1.md')).rejects.toBeInstanceOf(
            VfsNotFoundError,
        );
        await expect(
            vfs.writeFile('/lorebooks/WorldA/Alchemy-Guide-1.md', 'bypass'),
        ).rejects.toBeInstanceOf(VfsReadOnlyError);

        // Non-@@file entry still works 100% normally under /lorebooks/...
        expect(await vfs.readFile('/lorebooks/WorldA/Normal-Lore-7.md')).toBe(
            'Regular lorebook entry stays mounted under /lorebooks.',
        );

        // Default glob / grep / search under /lorebooks omit @@file entries
        expect(await vfs.globFiles('/lorebooks/WorldA/*.md')).toEqual([
            '/lorebooks/WorldA/Normal-Lore-7.md',
        ]);
        expect(await vfs.grepSearch('Mix silver dust', '/lorebooks')).toEqual([]);

        // Author view (editable=true) exposes @@file entries under /lorebooks/... with frontmatter & decorators
        const editableLoreList = await vfs.listDir('/lorebooks/WorldA', { editable: true });
        expect(editableLoreList.map((e) => e.name)).toEqual(
            expect.arrayContaining([
                'Alchemy-Guide-1.md',
                'Faction-Standing-2.md',
                'Persistent-Log-3.md',
                'Audit-Drop-4.md',
                'Permanent-Drop-5.md',
                'Normal-Lore-7.md',
            ]),
        );

        const editableStat = await vfs.stat('/lorebooks/WorldA/Alchemy-Guide-1.md', { editable: true });
        expect(editableStat?.kind).toBe('file');

        const editableRead = await vfs.readFile('/lorebooks/WorldA/Alchemy-Guide-1.md', {
            editable: true,
        });
        expect(editableRead).toContain('world: WorldA');
        expect(editableRead).toContain('uid: 1');
        expect(editableRead).toContain('@@file /guides/alchemy.md');
        expect(editableRead).toContain('Line 1: Mix silver dust.');
    });

    it('exposes canonical sorted getWritableFileMountPaths() for AgentRunner write auto-whitelisting', async () => {
        const { vfs } = createVfsFixture();

        // Works synchronously right away with MemoryHostBridge (only perm in ['rw', 'w'], excludes perm=r and disabled)
        expect(vfs.getWritableFileMountPaths()).toEqual([
            '/config/persistent_log.md',
            '/logs/audit_drop.md',
            '/logs/perm_drop.md',
            '/memory/faction_standing.md',
        ]);

        // Also works with a bare HostBridge (no .lorebooks / no .getCachedLorebooks) after refreshFileMounts()
        const bareEntries = new Map<string, RawLoreEntry[]>([
            [
                'BareBook',
                [
                    makeEntry(10, 'Z', '@@file /z/last.md perm=rw\nz', { world: 'BareBook' }),
                    makeEntry(11, 'A', '@@file /a/first.md perm=w\na', { world: 'BareBook' }),
                    makeEntry(12, 'RO', '@@file /m/ro.md perm=r\nro', { world: 'BareBook' }),
                ],
            ],
        ]);
        const bareBridge: HostBridge = {
            getChat: () => [],
            getMetadata: () => ({}),
            saveChatDebounced: () => {},
            getActiveIdentity: () => ({
                userName: 'U',
                charName: 'C',
                characterAvatar: 'c.png',
                personaAvatar: 'p.png',
            }),
            readChatMessage: () => null,
            writeChatMessage: async () => {},
            getCharacterFields: () => ({}),
            getPersonaDescription: () => '',
            listEnabledLorebooks: async () => bareEntries,
            substituteMacros: (t) => t,
            attachMediaToMessage: async () => {},
            refreshMessageView: async () => {},
            loadExtensionData: async (_k, fb) => fb,
            saveExtensionData: async () => {},
            hashText: async (t) => String(t.length),
        };
        const bareVfs = new VirtualFileSystem({ bridge: bareBridge });
        expect(bareVfs.getWritableFileMountPaths()).toEqual([]);
        await bareVfs.refreshFileMounts();
        expect(bareVfs.getWritableFileMountPaths()).toEqual(['/a/first.md', '/z/last.md']);

        // ScopedToolGuard honors auto-whitelisted paths cleanly
        const guard = vfs.createScopedGuard({
            read: ['/**'],
            write: ['/memory/**', ...vfs.getWritableFileMountPaths()],
        });
        expect(guard.canWrite('/config/persistent_log.md')).toBe(true);
        expect(guard.canWrite('/logs/audit_drop.md')).toBe(true);
        expect(guard.canWrite('/guides/alchemy.md')).toBe(false);
    });

    it('supports synchronous {{file::/custom/path}} reads with overlay isolation and write-only protection', async () => {
        const { bridge, vfs } = createVfsFixture();
        const swipe0 = { messageId: 1, swipeId: 0 };
        const swipe1 = { messageId: 1, swipeId: 1 };

        // Base reads strip leading @@file lines
        expect(vfs.readLoreFileSync('/guides/alchemy.md', { target: swipe0 })).toBe(
            'Line 1: Mix silver dust.\nLine 2: Heat gently.',
        );
        expect(vfs.readLoreFileSync('guides/alchemy.md', { target: swipe0 })).toBe(
            'Line 1: Mix silver dust.\nLine 2: Heat gently.',
        );

        // Overlay writes reflect immediately per branch in sync reads
        await vfs.writeFile('/memory/faction_standing.md', 'Silver Lotus: Honored (+40)', {
            target: swipe0,
        });
        expect(vfs.readLoreFileSync('/memory/faction_standing.md', { target: swipe0 })).toBe(
            'Silver Lotus: Honored (+40)',
        );
        expect(vfs.readLoreFileSync('/memory/faction_standing.md', { target: swipe1 })).toBe(
            'Silver Lotus: Neutral (0)',
        );

        // Write-only (perm=w) returns empty string (never leaks body)
        expect(vfs.readLoreFileSync('/logs/audit_drop.md', { target: swipe0 })).toBe('');

        // Non-@@file path returns undefined so host reader falls back cleanly
        expect(vfs.readLoreFileSync('/workspace/other.md', { target: swipe0 })).toBeUndefined();
        expect(
            resolveLoreFileMountSync('/guides/../secret.md', {
                lorebooks: bridge.lorebooks,
                store: vfs.store,
                target: swipe0,
            }),
        ).toBeUndefined();

        // Full {{file::...}} macro expansion with fallback
        const resolver = createSyncLoreFileResolver({
            getLorebooks: () => vfs.getCachedLorebooksSync(),
            store: vfs.store,
            defaultTarget: swipe0,
        });
        const expanded = expandFileMacrosSync(
            'Guide=[{{file::/guides/alchemy.md}}]; Faction=[{{file::/memory/faction_standing.md}}]; Audit=[{{file::/logs/audit_drop.md}}]; Fallback=[{{file::/notes/ws.md}}]',
            (p) => resolver(p),
            (p) => (p === '/notes/ws.md' ? 'WS_BODY' : ''),
        );
        expect(expanded).toBe(
            'Guide=[Line 1: Mix silver dust.\nLine 2: Heat gently.]; Faction=[Silver Lotus: Honored (+40)]; Audit=[]; Fallback=[WS_BODY]',
        );
    });
});
