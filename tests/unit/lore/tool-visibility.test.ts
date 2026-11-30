import { describe, expect, it } from 'vitest';
import {
    DecoratorParser,
    isAgenticControlEntry,
    parseToolDecoratorMeta,
    resolveToolVisibility,
} from '@/core/lore';
import { compileLoreToolEntry, ToolRegistry } from '@/core/tools';
import { DecoratorCompiler } from '@/core/triggers';
import type { RawLoreEntry } from '@/core/types';
import { IframeJsSandbox } from '@/sandbox';

function makeToolEntry(
    content: string,
    overrides: Partial<RawLoreEntry> = {},
): RawLoreEntry {
    return {
        world: 'AlchemyBook',
        uid: 42,
        comment: 'Fallback Tool Name',
        content,
        keys: [],
        keysecondary: [],
        constant: false,
        selective: false,
        disable: false,
        position: 0,
        depth: 0,
        order: 100,
        role: 0,
        ...overrides,
    };
}

describe('@@tool private scope metadata & compilation (#10)', () => {
    it('recognizes all @@tool private forms and defaults unspecified tools to public', () => {
        const publicMeta = parseToolDecoratorMeta(
            makeToolEntry('@@tool brew_potion\nexport default {};'),
        );
        expect(publicMeta).toEqual({
            name: 'brew_potion',
            visibility: 'public',
            allowNetwork: true,
            sourceWorld: 'AlchemyBook',
        });

        const positionalPrivate = parseToolDecoratorMeta(
            makeToolEntry('@@tool secret_brew private\nexport default {};'),
        );
        expect(positionalPrivate).toMatchObject({
            name: 'secret_brew',
            visibility: 'lorebook',
            sourceWorld: 'AlchemyBook',
        });

        const positionalPrivateUpper = parseToolDecoratorMeta(
            makeToolEntry('@@tool secret_brew PRIVATE allowNetwork=false timeout=3500\nexport default {};'),
        );
        expect(positionalPrivateUpper).toEqual({
            name: 'secret_brew',
            visibility: 'lorebook',
            allowNetwork: false,
            timeoutMs: 3500,
            sourceWorld: 'AlchemyBook',
        });

        const paramPrivateTrue = parseToolDecoratorMeta(
            makeToolEntry('@@tool secret_brew private=true\nexport default {};'),
        );
        expect(paramPrivateTrue?.visibility).toBe('lorebook');
        expect(paramPrivateTrue?.name).toBe('secret_brew');

        const paramPrivateFalse = parseToolDecoratorMeta(
            makeToolEntry('@@tool public_brew private=false\nexport default {};'),
        );
        expect(paramPrivateFalse?.visibility).toBe('public');

        const visibilityPrivate = parseToolDecoratorMeta(
            makeToolEntry('@@tool secret_brew visibility=private\nexport default {};'),
        );
        expect(visibilityPrivate?.visibility).toBe('lorebook');

        const visibilityLorebook = parseToolDecoratorMeta(
            makeToolEntry('@@tool secret_brew visibility=lorebook\nexport default {};'),
        );
        expect(visibilityLorebook?.visibility).toBe('lorebook');

        const visibilityPublic = parseToolDecoratorMeta(
            makeToolEntry('@@tool open_brew visibility=public\nexport default {};'),
        );
        expect(visibilityPublic?.visibility).toBe('public');

        // Standalone @@private before or after @@tool
        const privateBefore = parseToolDecoratorMeta(
            makeToolEntry('@@private\n@@tool hidden_calc\nexport default {};'),
        );
        expect(privateBefore).toMatchObject({
            name: 'hidden_calc',
            visibility: 'lorebook',
            sourceWorld: 'AlchemyBook',
        });

        const privateAfter = parseToolDecoratorMeta(
            makeToolEntry('@@tool hidden_calc\n@@private\nexport default {};'),
        );
        expect(privateAfter).toMatchObject({
            name: 'hidden_calc',
            visibility: 'lorebook',
            sourceWorld: 'AlchemyBook',
        });

        // Explicit visibility=public overrides standalone @@private
        const explicitPublicOverride = parseToolDecoratorMeta(
            makeToolEntry('@@private\n@@tool open_calc visibility=public\nexport default {};'),
        );
        expect(explicitPublicOverride?.visibility).toBe('public');

        // @@tool private without explicit tool name falls back to comment
        const commentFallback = parseToolDecoratorMeta(
            makeToolEntry('@@tool private\nexport default {};', { comment: 'guild_ledger' }),
        );
        expect(commentFallback).toMatchObject({
            name: 'guild_ledger',
            visibility: 'lorebook',
        });

        // Pre-parsed decorators array support
        const preParsed = parseToolDecoratorMeta(
            makeToolEntry('export default {};', {
                decorators: ['@@tool guild_only', '@@private'],
            }),
        );
        expect(preParsed).toMatchObject({
            name: 'guild_only',
            visibility: 'lorebook',
            sourceWorld: 'AlchemyBook',
        });

        // Non-@@tool entry returns null
        expect(parseToolDecoratorMeta(makeToolEntry('@@private\n普通正文'))).toBeNull();

        // Direct resolveToolVisibility check
        const parsedDecs = DecoratorParser.parse('@@tool probe visibility=private\nbody').decorators;
        expect(resolveToolVisibility(parsedDecs[0], parsedDecs)).toBe('lorebook');

        // Control entry check: @@tool + @@private is control, standalone EJS @@private is NOT dropped
        expect(isAgenticControlEntry(makeToolEntry('@@private\n@@tool hidden_calc\nreturn 1;'))).toBe(true);
        expect(isAgenticControlEntry(makeToolEntry('@@private\n<div><%- vars.hp %></div>'))).toBe(false);
    });

    it('populates visibility and sourceWorld on DecoratorCompiler LoreToolDescriptors', () => {
        const compiler = new DecoratorCompiler();
        const entries: RawLoreEntry[] = [
            makeToolEntry('@@tool public_tool\nexport default {};', { world: 'BookA', uid: 1 }),
            makeToolEntry('@@tool priv_flag private\nexport default {};', { world: 'BookA', uid: 2 }),
            makeToolEntry('@@tool priv_eq private=true\nexport default {};', { world: 'BookB', uid: 3 }),
            makeToolEntry('@@tool priv_vis visibility=private\nexport default {};', { world: 'BookB', uid: 4 }),
            makeToolEntry('@@private\n@@tool priv_standalone\nexport default {};', { world: 'BookC', uid: 5 }),
            makeToolEntry('@@tool no_world private\nexport default {};', { world: '', uid: 6 }),
        ];

        const compiled = compiler.compile(entries);
        expect(compiled.toolEntries).toHaveLength(6);

        const byName = new Map(compiled.toolEntries.map((t) => [t.name, t]));
        expect(byName.get('public_tool')).toMatchObject({
            visibility: 'public',
            sourceWorld: 'BookA',
        });
        expect(byName.get('priv_flag')).toMatchObject({
            visibility: 'lorebook',
            sourceWorld: 'BookA',
        });
        expect(byName.get('priv_eq')).toMatchObject({
            visibility: 'lorebook',
            sourceWorld: 'BookB',
        });
        expect(byName.get('priv_vis')).toMatchObject({
            visibility: 'lorebook',
            sourceWorld: 'BookB',
        });
        expect(byName.get('priv_standalone')).toMatchObject({
            visibility: 'lorebook',
            sourceWorld: 'BookC',
        });
        expect(byName.get('no_world')?.visibility).toBe('lorebook');
        expect(byName.get('no_world')?.sourceWorld).toBeUndefined();
    });

    it('attaches visibility and sourceWorld in compileLoreToolEntry without leaking them into canonical LLM schemas', async () => {
        const sandbox = new IframeJsSandbox();

        const privatePackEntry = makeToolEntry(
            [
                '@@tool alchemy_pack visibility=private',
                'export default [',
                '  defineTool({',
                '    name: "alchemy_mix",',
                '    description: "Mix herbs",',
                '    parameters: z.object({ herb: z.string() }),',
                '    execute: (args) => args.herb,',
                '  }),',
                '  defineTool({',
                '    name: "alchemy_distill",',
                '    description: "Distill extract",',
                '    parameters: z.object({ level: z.number() }),',
                '    execute: (args) => args.level * 2,',
                '  }),',
                '];',
            ].join('\n'),
            { world: 'SecretAlchemy', uid: 77 },
        );

        const publicEntry = makeToolEntry(
            [
                '@@tool public_ping',
                'export default defineTool({',
                '  name: "public_ping",',
                '  description: "Ping",',
                '  parameters: z.object({}),',
                '  execute: () => "pong",',
                '});',
            ].join('\n'),
            { world: 'PublicBook', uid: 78 },
        );

        const privateDefs = await compileLoreToolEntry(privatePackEntry, sandbox);
        expect(privateDefs).toHaveLength(2);
        for (const def of privateDefs) {
            expect(def.visibility).toBe('lorebook');
            expect(def.sourceWorld).toBe('SecretAlchemy');
        }

        const [publicDef] = await compileLoreToolEntry(publicEntry, sandbox);
        expect(publicDef.visibility).toBe('public');
        expect(publicDef.sourceWorld).toBe('PublicBook');

        const registry = new ToolRegistry([...privateDefs, publicDef]);
        const schemas = registry.toCanonicalSchemas();
        for (const schema of schemas) {
            expect('visibility' in schema).toBe(false);
            expect('sourceWorld' in schema).toBe(false);
        }
    });
});
