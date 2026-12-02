import { describe, expect, it } from 'vitest';
import { applyTextEdits } from '@/core/vfs/text-ops';

describe('applyTextEdits mismatch diagnostics', () => {
    it('pinpoints a 1-char CJK typo inside a long 200+ char paragraph with context window', () => {
        const prefix =
            '暮色低垂，长街尽头的铜铃在晚风里轻轻作响，石板路上残留着昨夜细雨后的湿润水痕，远处的钟楼刚刚敲过七下，巷口的茶馆飘出淡淡的焙茶香气，屋檐下的旧木牌在风中微微摇晃，';
        const suffix =
            '随后巷口灯笼一盏接一盏地亮起，将青灰色的屋檐与斑驳砖墙染上一层柔和而温暖的橘红光晕，行人三两成群地走过拱桥，河面映出细碎而摇曳的倒影，远处传来夜巡人低沉而悠长的梆子声。';
        const line2 = `${prefix}她抬头望向窗外正在落下的细雪，${suffix}`;
        const content = ['# 第一章', line2, '第三行结束。'].join('\n');

        const search = `${prefix}她抬头看向窗外正在落下的细雪，${suffix}`;
        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [{ search, replace: '已替换' }],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('Target text not found in /output.md');
        expect(res.message).toContain('Closest match at line 2');
        expect(res.message).toContain(`at char ${prefix.length + 4}`);
        expect(res.message).toContain('search "看" vs file "望"');
        expect(res.message).toContain('actual: ...');
    });

    it('reports punctuation differences (straight vs curly quotes and fullwidth vs halfwidth)', () => {
        const content = [
            '第一行旁白。',
            '他说：“今天天气真好，我们走吧。”',
            '第三行收尾。',
        ].join('\n');

        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [{ search: '他说："今天天气真好,我们走吧."', replace: '替换' }],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('Closest match at line 2');
        expect(res.message).toContain('punctuation differs');
    });

    it('reports whitespace and case differences with exact line numbers', () => {
        const content = [
            'function demo() {',
            '    const   value = 42;',
            '    return ValueName;',
            '}',
        ].join('\n');

        const wsRes = applyTextEdits({
            path: '/workspace/app.ts',
            content,
            edits: [{ search: 'const value = 42;', replace: 'const value = 0;' }],
        });
        expect(wsRes.ok).toBe(false);
        expect(wsRes.code).toBe('NOT_FOUND');
        expect(wsRes.message).toContain('Closest match at line 2');
        expect(wsRes.message).toContain('whitespace differs');

        const caseRes = applyTextEdits({
            path: '/workspace/app.ts',
            content,
            edits: [{ search: 'return valuename;', replace: 'return 0;' }],
        });
        expect(caseRes.ok).toBe(false);
        expect(caseRes.code).toBe('NOT_FOUND');
        expect(caseRes.message).toContain('Closest match at line 3');
        expect(caseRes.message).toContain('case differs');
    });

    it('detects CRLF vs LF line-ending mismatch and reports approximate line', () => {
        const content = '第一行\r\n第二行内容\r\n第三行';
        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [{ search: '第二行内容\n第三行', replace: '新内容' }],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('Line-ending mismatch near line 2');
        expect(res.message).toContain('LF (\\n)');
        expect(res.message).toContain('CRLF (\\r\\n)');
    });

    it('pinpoints the first differing line inside a multi-line search block', () => {
        const content = [
            '## 场景一',
            '雨声淅沥地敲打着窗棂。',
            '桌上放着一盏尚未熄灭的煤油灯。',
            '她轻轻合上了手中的旧日记本。',
            '夜色渐深。',
        ].join('\n');

        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [
                {
                    search: [
                        '雨声淅沥地敲打着窗棂。',
                        '桌上放着一盏已经熄灭的煤油灯。',
                        '她轻轻合上了手中的旧日记本。',
                    ].join('\n'),
                    replace: '更新',
                },
            ],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('Closest match at lines 2-4');
        expect(res.message).toContain('search line 2/3 vs file line 3');
        expect(res.message).toContain('search "已经" vs file "尚未"');
    });

    it('reports extra blank lines and missing lines in multi-line blocks', () => {
        const contentWithExtraBlank = [
            'alpha line',
            '',
            'beta line',
            'gamma line',
        ].join('\n');

        const extraRes = applyTextEdits({
            path: '/output.md',
            content: contentWithExtraBlank,
            edits: [
                {
                    search: ['alpha line', 'beta line', 'gamma line'].join('\n'),
                    replace: 'replaced',
                },
            ],
        });

        expect(extraRes.ok).toBe(false);
        expect(extraRes.code).toBe('NOT_FOUND');
        expect(extraRes.message).toContain('extra line at line 2');

        const contentMissingMiddle = ['alpha line', 'gamma line', 'delta line'].join('\n');
        const missingRes = applyTextEdits({
            path: '/output.md',
            content: contentMissingMiddle,
            edits: [
                {
                    search: ['alpha line', 'beta line', 'gamma line'].join('\n'),
                    replace: 'replaced',
                },
            ],
        });

        expect(missingRes.ok).toBe(false);
        expect(missingRes.code).toBe('NOT_FOUND');
        expect(missingRes.message).toContain('search line 2 ("beta line") is not present at file line 2');
        expect(missingRes.message).toContain('already matches search line 3');
    });

    it('reports accidental leading newline before line 1 instead of mis-reporting line 2', () => {
        const content = ['第一行标题', '第二行正文', '第三行结尾'].join('\n');
        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [
                {
                    search: '\n第一行标题\n第二行正文',
                    replace: '替换',
                },
            ],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('search line 1 ("") is not present at file line 1');
        expect(res.message).toContain('already matches search line 2');
    });

    it('reports empty file clearly', () => {
        const res = applyTextEdits({
            path: '/output.md',
            content: '',
            edits: [{ search: 'anything', replace: 'new' }],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('File is currently empty (0 lines)');
    });

    it('does not hallucinate a closest match for completely unrelated search text', () => {
        const content = [
            '第一段描写清晨的雾气。',
            '第二段描写集市的喧闹。',
            '第三段描写归途的星光。',
        ].join('\n');

        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [{ search: 'DOES_NOT_EXIST_ANYWHERE_XYZ_98765', replace: 'x' }],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('No close match found in /output.md (3 lines total)');
        expect(res.message).not.toContain('Closest match');
    });

    it('validates all batch edits[] at once, listing matched OK edits and every failing edit detail', () => {
        const content = [
            '标题：未命名',
            '人物状态：健康',
            '重复标签',
            '第四行正常文本。',
            '重复标签',
            '结尾：待续',
        ].join('\n');

        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [
                { search: '标题：未命名', replace: '标题：序章' },
                { search: '人物状态：虚弱', replace: '人物状态：恢复' },
                { search: '第四行正常文本。', replace: '第四行已修订。' },
                { search: '重复标签', replace: '唯一标签' },
                { search: '结尾：待续', replace: '结尾：完' },
            ],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('2 of 5 batch edits failed');
        expect(res.message).toContain('edits [1, 3, 5] matched OK');
        expect(res.message).toContain('Fix only the failing edit(s) and retry the batch');
        expect(res.message).toContain('Edit #2/5 [NOT_FOUND]');
        expect(res.message).toContain('Closest match at line 2');
        expect(res.message).toContain('search "虚弱" vs file "健康"');
        expect(res.message).toContain('Edit #4/5 [AMBIGUOUS_MATCH]');
        expect(res.message).toContain('line(s) [3, 5]');
    });

    it('explains batch sequential dependency when an edit searches for another edit replace text', () => {
        const content = ['第一句原文。', '第二句原文。'].join('\n');

        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [
                { search: '第一句原文。', replace: '第一句改写：全新锚点。' },
                { search: '全新锚点', replace: '最终锚点' },
            ],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('Edit #2/2 [NOT_FOUND]');
        expect(res.message).toContain('match the original file simultaneously (not sequentially)');
        expect(res.message).toContain("Edit #1's replace text");
    });

    it('identifies colliding edit numbers and line ranges on OVERLAPPING_EDITS', () => {
        const content = [
            'line one alpha',
            'line two beta',
            'line three gamma',
        ].join('\n');

        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [
                { search: 'line one alpha\nline two beta', replace: 'A' },
                { search: 'two beta\nline three gamma', replace: 'B' },
            ],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('OVERLAPPING_EDITS');
        expect(res.message).toContain('Edit #1 (lines 1-2) overlaps with Edit #2 (lines 2-3)');
    });

    it('applies lineOffset to NOT_FOUND, AMBIGUOUS_MATCH, and OVERLAPPING_EDITS line numbers', () => {
        const body = [
            '条目一：状态正常',
            '共享标记',
            '条目三：核心锚点',
            '共享标记',
        ].join('\n');

        const notFound = applyTextEdits({
            path: '/lorebooks/test.md',
            content: body,
            lineOffset: 8,
            edits: [{ search: '条目一：状态异常', replace: 'x' }],
        });
        expect(notFound.ok).toBe(false);
        expect(notFound.code).toBe('NOT_FOUND');
        expect(notFound.message).toContain('Closest match at line 9');

        const ambiguous = applyTextEdits({
            path: '/lorebooks/test.md',
            content: body,
            lineOffset: 8,
            edits: [{ search: '共享标记', replace: 'x' }],
        });
        expect(ambiguous.ok).toBe(false);
        expect(ambiguous.code).toBe('AMBIGUOUS_MATCH');
        expect(ambiguous.matchLines).toEqual([10, 12]);
        expect(ambiguous.message).toContain('line(s) [10, 12]');

        const overlap = applyTextEdits({
            path: '/lorebooks/test.md',
            content: body,
            lineOffset: 8,
            edits: [
                { search: '条目一：状态正常\n共享标记', replace: 'A' },
                { search: '共享标记\n条目三：核心锚点', replace: 'B', startLine: 10, endLine: 11 },
            ],
        });
        expect(overlap.ok).toBe(false);
        expect(overlap.code).toBe('OVERLAPPING_EDITS');
        expect(overlap.message).toContain('Edit #1 (lines 9-10) overlaps with Edit #2 (lines 10-11)');
    });

    it('reports out-of-range fuzzy match when startLine/endLine excludes the closest match', () => {
        const content = [
            '第一行：开端。',
            '第二行：过渡。',
            '第三行：小段。',
            '第四行：她打开了那扇尘封已久的木门。',
            '第五行：结束。',
        ].join('\n');

        const res = applyTextEdits({
            path: '/output.md',
            content,
            edits: [
                {
                    search: '第四行：她推开了那扇尘封已久的木门。',
                    replace: '替换',
                    startLine: 1,
                    endLine: 3,
                },
            ],
        });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('NOT_FOUND');
        expect(res.message).toContain('within lines 1-3');
        expect(res.message).toContain('No close match inside lines 1-3; closest match in file is outside range at line 4');
        expect(res.message).toContain('search "推" vs file "打"');
    });
});
