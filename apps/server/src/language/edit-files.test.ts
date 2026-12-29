import { describe, expect, it } from 'bun:test';
import { filesOfEdits } from './edit-files.ts';

const uri = (name: string): string => `file:///p/${name}`;
const text = (name: string) => ({ textDocument: { uri: uri(name), version: null }, edits: [] });
const many = <Item>(count: number, make: (index: number) => Item): Item[] => Array.from({ length: count }, (_, index) => make(index));
const refused = { refusal: expect.any(String) };

describe('the files of an edit', () => {
    it('are those of both its forms, and both ends of a move', () => {
        const documentChanges = [
            text('b.ts'),
            { kind: 'create', uri: uri('c.ts') },
            { kind: 'rename', oldUri: uri('d.ts'), newUri: uri('e.ts') },
            { kind: 'delete', uri: uri('f.ts') }
        ];

        expect(filesOfEdits([{ changes: { [uri('a.ts')]: [] }, documentChanges }, {}])).toEqual([
            { paths: ['/p/a.ts', '/p/b.ts', '/p/c.ts', '/p/d.ts', '/p/e.ts', '/p/f.ts'] },
            { paths: [] }
        ]);
    });

    it.each([
        ['no edit', 'edit'],
        ['a change of nothing', { documentChanges: [null] }],
        ['a change without a file', { documentChanges: [{ kind: 'create' }] }],
        ['a document that names no text', { documentChanges: [{ textDocument: { uri: 3 } }] }],
        ['an address', { changes: { 'https://example.test/a.ts': [] } }]
    ])('cannot be told from %s', (_name, edit) => {
        expect(filesOfEdits([edit])).toEqual([refused]);
    });

    it('are refused when working through them would cost too much', () => {
        expect(filesOfEdits([{ documentChanges: many(100, () => text('a.ts')) }])).toEqual([{ paths: expect.any(Array) }]);
        expect(filesOfEdits([{ documentChanges: many(102, () => text('a.ts')) }])).toEqual([refused]);
        expect(filesOfEdits([{ documentChanges: many(1_001, (index) => ({ kind: 'delete', uri: uri(`${index}`) })) }])).toEqual([refused]);
        // Many actions of one list count together.
        expect(filesOfEdits(many(3, (action) => ({ changes: Object.fromEntries(many(4_000, (index) => [uri(`${action}/${index}`), []])) }))).at(-1)).toEqual(
            refused
        );
    });
});
