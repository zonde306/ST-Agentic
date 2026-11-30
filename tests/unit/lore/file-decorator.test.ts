import { describe, expect, it } from 'vitest';
import {
    AGENTIC_CONTROL_DECORATORS,
    AGENTIC_DECORATORS,
    buildCoreManifest,
    buildLoreVfsPath,
    classifyEntry,
    composeWithDecoratorHeader,
    DecoratorParser,
    hasFileDecorator,
    isAgenticControlEntry,
    isReservedFileMountPath,
    parseFileDecorator,
    parseFileDecoratorDetailed,
    splitLeadingDecoratorHeader,
    TailRadar,
    WIClassifier,
} from '@/core/lore';
import { DecoratorCompiler } from '@/core/triggers';
import type { RawLoreEntry } from '@/core/types';
import { MemoryHostBridge } from '../../mocks';

function makeLoreEntry(
    content: string,
    overrides: Partial<RawLoreEntry> = {},
): RawLoreEntry {
    return {
        world: 'FrostLore',
        uid: 10,
        comment: 'Alchemy Guide',
        content,
        keys: ['alchemy', 'potion'],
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

describe('@@file decorator parsing, compilation, classification & radar (#16)', () => {
    it('parses @@file syntax variants, normalizes paths, and rejects traversal/reserved paths', () => {
        expect(AGENTIC_DECORATORS).toContain('@@file');
        expect(AGENTIC_CONTROL_DECORATORS.has('@@file')).toBe(true);
        // @@private must remain outside AGENTIC_CONTROL_DECORATORS so normal EJS @@private entries are not dropped
        expect(AGENTIC_CONTROL_DECORATORS.has('@@private')).toBe(false);

        expect(parseFileDecorator(makeLoreEntry('@@file /guides/alchemy.md\nBody'))).toEqual({
            path: '/guides/alchemy.md',
            perm: 'r',
            writeMode: 'overlay',
        });

        // Auto leading slash normalization
        expect(parseFileDecorator(makeLoreEntry('@@file guides/alchemy.md\nBody'))).toEqual({
            path: '/guides/alchemy.md',
            perm: 'r',
            writeMode: 'overlay',
        });

        // perm + write params
        expect(
            parseFileDecorator(
                makeLoreEntry('@@file /memory/faction_standing.md perm=rw write=overlay\nReputation: 10'),
            ),
        ).toEqual({
            path: '/memory/faction_standing.md',
            perm: 'rw',
            writeMode: 'overlay',
        });

        // Named path= param + permanent write
        expect(
            parseFileDecorator(
                makeLoreEntry('@@file path=/config/persistent_log.md perm=rw write=permanent\nLog'),
            ),
        ).toEqual({
            path: '/config/persistent_log.md',
            perm: 'rw',
            writeMode: 'permanent',
        });

        // mode= and persist= aliases + quoted path
        expect(
            parseFileDecorator(
                makeLoreEntry('@@file "/logs/audit trail.md" mode=w persist=permanent\nAudit'),
            ),
        ).toEqual({
            path: '/logs/audit trail.md',
            perm: 'w',
            writeMode: 'permanent',
        });

        expect(hasFileDecorator(makeLoreEntry('@@file /guides/alchemy.md\nBody'))).toBe(true);
        expect(hasFileDecorator(makeLoreEntry('Plain lore body'))).toBe(false);

        // Control entry check: @@file must be excluded from ST native prompt assembly in companion/off mode
        expect(isAgenticControlEntry(makeLoreEntry('@@file /guides/alchemy.md\nBody'))).toBe(true);

        // Reject traversal & reserved system paths
        const rejectedSamples = [
            '@@file\nNo path',
            '@@file /guides/\nTrailing slash dir',
            '@@file ../escape.md\nTraversal',
            '@@file /guides/../output.md\nTraversal',
            '@@file /\nRoot',
            '@@file /output.md\nReserved output',
            '@@file /state/variables.json\nReserved vars',
            '@@file /state/global_variables.json\nReserved global vars',
            '@@file /docs/guide.md\nReserved docs',
            '@@file /history/chunk-001.md\nReserved history',
            '@@file /lorebooks/FrostLore/entry-1.md\nReserved lorebooks',
            '@@file /guides/ok.md perm=invalid\nBad perm',
            '@@file /guides/ok.md write=disk\nBad write',
        ];
        for (const content of rejectedSamples) {
            const detailed = parseFileDecoratorDetailed(makeLoreEntry(content));
            expect(detailed?.ok, content).toBe(false);
            expect(parseFileDecorator(makeLoreEntry(content)), content).toBeNull();
        }

        expect(isReservedFileMountPath('/output.md')).toBe(true);
        expect(isReservedFileMountPath('/state/variables.json')).toBe(true);
        expect(isReservedFileMountPath('/state/global_variables.json')).toBe(true);
        expect(isReservedFileMountPath('/docs/intro.md')).toBe(true);
        expect(isReservedFileMountPath('/history/summary.md')).toBe(true);
        expect(isReservedFileMountPath('/lorebooks/Book/a-1.md')).toBe(true);
        expect(isReservedFileMountPath('/guides/alchemy.md')).toBe(false);
        expect(isReservedFileMountPath('/memory/faction_standing.md')).toBe(false);
    });

    it('preserves exact leading decorator headers with splitLeadingDecoratorHeader / composeWithDecoratorHeader', () => {
        const multiLf = '@@if vars.unlocked\n@@file /config/log.md perm=rw write=permanent\nLine 1\nLine 2';
        const splitLf = splitLeadingDecoratorHeader(multiLf);
        expect(splitLf.header).toBe('@@if vars.unlocked\n@@file /config/log.md perm=rw write=permanent\n');
        expect(splitLf.body).toBe('Line 1\nLine 2');
        expect(composeWithDecoratorHeader(splitLf.header, 'Updated')).toBe(
            '@@if vars.unlocked\n@@file /config/log.md perm=rw write=permanent\nUpdated',
        );

        const crlf = '@@file /config/log.md perm=rw write=permanent\r\nOld';
        const splitCrlf = splitLeadingDecoratorHeader(crlf);
        expect(splitCrlf.header).toBe('@@file /config/log.md perm=rw write=permanent\r\n');
        expect(composeWithDecoratorHeader(splitCrlf.header, 'New')).toBe(
            '@@file /config/log.md perm=rw write=permanent\r\nNew',
        );

        const headerOnly = '@@file /config/log.md perm=rw write=permanent';
        const splitHeaderOnly = splitLeadingDecoratorHeader(headerOnly);
        expect(splitHeaderOnly).toEqual({
            header: '@@file /config/log.md perm=rw write=permanent',
            body: '',
        });
        expect(composeWithDecoratorHeader(splitHeaderOnly.header, 'First line')).toBe(
            '@@file /config/log.md perm=rw write=permanent\nFirst line',
        );
    });

    it('compiles valid @@file entries into DecoratorCompiler.fileEntries and warns on invalid ones', () => {
        const compiler = new DecoratorCompiler();
        const valid = makeLoreEntry('@@file /guides/alchemy.md perm=rw write=permanent\nRecipes', {
            uid: 1,
            world: 'CraftBook',
        });
        const invalid = makeLoreEntry('@@file /lorebooks/bad.md\nBad', {
            uid: 2,
            world: 'CraftBook',
            comment: 'InvalidMount',
        });

        const compiled = compiler.compile([valid, invalid]);
        expect(compiled.fileEntries).toHaveLength(1);
        expect(compiled.fileEntries?.[0]).toMatchObject({
            path: '/guides/alchemy.md',
            perm: 'rw',
            writeMode: 'permanent',
            sourceWorld: 'CraftBook',
        });
        expect(compiled.warnings.some((w) => w.includes('InvalidMount'))).toBe(true);
    });

    it('resolves readable @@file paths in <core-manifest> and <lore-hint>, hides write-only @@file, and leaves non-@@file entries unchanged', async () => {
        const constantReadable = makeLoreEntry(
            '@@file /guides/world_rules.md\n炼金法则：等价交换。',
            {
                uid: 1,
                comment: '炼金总纲',
                constant: true,
                position: 4,
                depth: 0,
                role: 0,
                order: 500,
            },
        );
        const keywordReadable = makeLoreEntry(
            '@@file /guides/alchemy.md perm=rw\n秘银催化剂需要在月圆之夜提纯。',
            {
                uid: 2,
                comment: '炼金配方',
                constant: false,
                keys: ['炼金', '秘银'],
                order: 300,
            },
        );
        const writeOnlyEntry = makeLoreEntry(
            '@@file /logs/audit.md perm=w write=permanent\n只写审计日志。',
            {
                uid: 3,
                comment: '审计日志',
                constant: true,
                keys: ['炼金', '审计'],
                order: 400,
            },
        );
        const normalConstant = makeLoreEntry('普通常驻设定内容。', {
            uid: 4,
            comment: '常规设定',
            constant: true,
            position: 0,
            order: 200,
        });
        const normalSystem = makeLoreEntry('普通系统规则。', {
            uid: 5,
            comment: '系统文风',
            constant: true,
            position: 4,
            depth: 1,
            role: 0,
            order: 600,
        });
        const normalKeyword = makeLoreEntry('普通关键词条目内容。', {
            uid: 6,
            comment: '灰港传闻',
            constant: false,
            keys: ['炼金'],
            order: 100,
        });

        // Verify buildLoreVfsPath
        expect(
            buildLoreVfsPath(constantReadable, DecoratorParser.parseEntry(constantReadable).decorators),
        ).toBe('/guides/world_rules.md');
        expect(
            buildLoreVfsPath(normalKeyword, DecoratorParser.parseEntry(normalKeyword).decorators),
        ).toBe('/lorebooks/FrostLore/灰港传闻-6.md');

        // Verify classification
        const classifier = new WIClassifier();
        const classified = classifier.classifyEntries([
            constantReadable,
            keywordReadable,
            writeOnlyEntry,
            normalConstant,
            normalSystem,
            normalKeyword,
        ]);

        expect(classifyEntry(constantReadable).category).toBe('core_manifest');
        expect(classifyEntry(constantReadable).vfsPath).toBe('/guides/world_rules.md');
        expect(classifyEntry(keywordReadable).category).toBe('on_demand_archive');
        expect(classifyEntry(keywordReadable).vfsPath).toBe('/guides/alchemy.md');
        expect(classifyEntry(writeOnlyEntry).category).toBe('dynamic_or_trigger');
        // Non-@@file entries stay 100% unchanged
        expect(classifyEntry(normalConstant).category).toBe('core_manifest');
        expect(classifyEntry(normalConstant).vfsPath).toBe('/lorebooks/FrostLore/常规设定-4.md');
        expect(classifyEntry(normalSystem).category).toBe('system_rule');
        expect(classifyEntry(normalKeyword).category).toBe('on_demand_archive');

        // <core-manifest> includes readable constant @@file at custom path, excludes perm=w
        const manifest = buildCoreManifest({
            characterFields: {},
            coreEntries: classified.byCategory.core_manifest,
        });
        expect(manifest.text).toContain('/guides/world_rules.md');
        expect(manifest.text).toContain('/lorebooks/FrostLore/常规设定-4.md');
        expect(manifest.text).not.toContain('/logs/audit.md');

        // <lore-hint> resolves keyword-triggered readable @@file to custom path and omits perm=w
        const bridge = new MemoryHostBridge();
        const radar = TailRadar.fromBridge(bridge);
        const scan1 = await radar.scan(classified.all, { input: '我们去研究炼金和审计吧' });
        expect(scan1.candidates.map((c) => c.path)).toEqual([
            '/guides/alchemy.md',
            '/lorebooks/FrostLore/灰港传闻-6.md',
        ]);
        expect(scan1.hintXml).toContain('炼金配方 (/guides/alchemy.md)');
        expect(scan1.hintXml).toContain('/lorebooks/FrostLore/灰港传闻-6.md');
        expect(scan1.hintXml).not.toContain('/logs/audit.md');

        // Read-Set deduplication works cleanly on the custom @@file path
        const readSet = new Map<string, string>([
            ['/guides/alchemy.md', scan1.candidates[0].contentHash],
        ]);
        const scan2 = await radar.scan(classified.all, {
            input: '我们去研究炼金吧',
            readSet,
        });
        expect(scan2.candidates.map((c) => c.path)).toEqual([
            '/lorebooks/FrostLore/灰港传闻-6.md',
        ]);
    });
});
