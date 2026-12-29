import { describe, expect, test } from 'bun:test';
import { clientProblems, frontFallbacks, frontFunctions, lateFrontReads, topLevelArrows } from './check-client-conventions.ts';

function namesIn(text: string): string[] {
    return topLevelArrows('example.ts', text).map((arrow) => arrow.name);
}

describe('topLevelArrows', () => {
    test('finds a top-level const bound to an arrow or function expression, exported or not', () => {
        const text = [
            'const clamp = (value: number) => value;',
            'export const at = (line: number) => ({ line });',
            'const handler = function () {};',
            'const wrapped = (async () => undefined);'
        ].join('\n');

        expect(topLevelArrows('example.ts', text)).toEqual([
            { line: 1, name: 'clamp' },
            { line: 2, name: 'at' },
            { line: 3, name: 'handler' },
            { line: 4, name: 'wrapped' }
        ]);
    });

    test('lets a function a factory or wrapper returns stay a const', () => {
        expect(namesIn('const Panel = lazyNamed(() => import("./Panel"), "Panel"); const debounced = debounce(() => undefined, 50);')).toEqual([]);
    });

    test('leaves an arrow inside a function, a let, a function declaration, a destructured binding and a value that is no function alone', () => {
        expect(namesIn('function outer() { const inner = () => 1; return inner; } let slot = () => 1; function named() {}')).toEqual([]);
        expect(namesIn('const { a } = { a: () => 1 }; const LIMIT = 3; const table = { run: () => 1 };')).toEqual([]);
    });
});

describe('lateFrontReads', () => {
    const IMPORTS = "import { perform } from '@/action-port/perform'; import { useDocument } from '@/state/document';";
    const late = (text: string): string[] => lateFrontReads('example.ts', `${IMPORTS}\n${text}`).map(({ name }) => name);

    test.each([
        ['after an await', 'async function run() { await wait(); useDocument.getState(); }'],
        ['after an await in a branch that goes on', 'async function run() { if (asked) { await wait(); } useDocument.getState(); }'],
        ['in the callback of a promise', 'function run() { void wait().then(() => useDocument.getState()); }'],
        ['in a timer', 'function run() { setTimeout(() => useDocument.getState(), 10); }'],
        ['in a callback made after an await', 'async function run() { await wait(); show({ run: () => useDocument.getState() }); }']
    ])('finds a store of the project in front %s', (_, text) => {
        expect(late(text)).toEqual(['useDocument']);
    });

    test('finds an action that names no place after an await, and lets one that does be', () => {
        expect(late("async function run() { await wait(); await perform('view.focus', { viewId }); }")).toEqual(['perform']);
        expect(late("async function run() { await wait(); await perform('view.focus', { viewId }, { place }); }")).toEqual([]);
    });

    test('leaves a read before the first await alone, and one behind a branch that left', () => {
        expect(late('async function run() { const now = useDocument.getState(); await save(now); }')).toEqual([]);
        expect(late('async function run() { if (asked) { await wait(); return; } useDocument.getState(); }')).toEqual([]);
        expect(late("async function run() { switch (kind) { case 'a': return await perform('a', {}); case 'b': return await perform('b', {}); } }")).toEqual(
            []
        );
    });

    test('leaves another thing of the same name alone', () => {
        expect(lateFrontReads('example.ts', 'async function run(useDocument) { await wait(); useDocument.getState(); }')).toEqual([]);
        expect(late('async function run() { await wait(); return { useDocument: 1 }.useDocument; }')).toEqual([]);
    });
});

describe('frontFallbacks', () => {
    const fallbacks = (text: string): string[] =>
        frontFallbacks('example.ts', `import { placeInFront } from '@/state/places';\n${text}`).map(({ name }) => name);

    test.each([
        ['a default of a parameter', 'function open(path, place = placeInFront()) {}'],
        ['a default in a taken-apart parameter', 'function open({ place = placeInFront() }) {}'],
        ['a store of it', 'function open(path, stores = placeInFront) {}'],
        ['a method of a store', 'const files = { open(path, place = placeInFront()) {} };'],
        ['what stands behind ??', 'function open(place) { return place ?? placeInFront(); }']
    ])('finds the project in front as %s', (_, text) => {
        expect(fallbacks(text)).toEqual(['placeInFront']);
    });

    test('leaves a place taken as such alone, and a default of anything else', () => {
        expect(fallbacks('function open(limit = limitOf()) { const place = placeInFront(); show(place); }')).toEqual([]);
        expect(frontFallbacks('example.ts', 'function open(place = placeInFront()) {}')).toEqual([]);
    });
});

describe('frontFunctions', () => {
    const FRONT = "import { placeInFront } from '@/state/places';";
    const PERFORM = "import { perform } from '@/action-port/perform';";
    const inClient = (files: Record<string, string>): string[] =>
        [...frontFunctions(Object.entries(files).map(([path, text]) => ({ path: `apps/client/src/${path}`, text })))].map((name) =>
            name.replace('apps/client/src/', '')
        );

    test('finds a function that asks for the project in front, and every one that calls it', () => {
        expect(
            inClient({
                'files/open.ts': `${FRONT} export function openFile() { placeInFront(); }`,
                'chat/link.ts': "import { openFile as open } from '@/files/open'; export function openLink() { open(); } function press() { openLink(); }",
                'chat/menu.ts': "import { openLink } from './link'; export function openMenu() { openLink(); }",
                'git/run.ts': `${PERFORM} export function run() { perform('git.push', {}); }`
            }).toSorted()
        ).toEqual(['chat/link.ts#openLink', 'chat/link.ts#press', 'chat/menu.ts#openMenu', 'files/open.ts#openFile', 'git/run.ts#run']);
    });

    test('leaves one that is told the project, one that only hands a callback on, a hook and a component', () => {
        expect(
            inClient({
                'files/open.ts': `${FRONT} ${PERFORM}
                    export function openIn(place: WorkspaceStores) { placeInFront(); }
                    export function openWith({ place }: { place: WorkspaceStores }) { placeInFront(); }
                    export function show(place) { perform('view.focus', {}, { place }); }
                    export function offer() { toast(() => placeInFront()); }
                    export function useOpen() { return placeInFront(); }
                    export function Panel() { return placeInFront(); }`
            })
        ).toEqual([]);
    });
});

describe('clientProblems', () => {
    const problemsIn = (path: string, text: string): string[] => clientProblems([{ path, text }]);

    test.each([
        [
            "window.addEventListener('keydown', () => {});",
            'apps/client/src/shell/app-shortcuts.ts',
            'a key is heard on the window only where a shortcut may be bound'
        ],
        ["const stroke = '#ff00aa';", 'apps/client/src/code-themes.ts', 'a color is a token of the theme, never a raw value in a component'],
        ['new Intl.DateTimeFormat();', 'apps/client/src/voice/controller.ts', 'only format/ builds a formatter out of Intl']
    ])('refuses %p in a component and leaves it alone in %s', (text, exempt, rule) => {
        expect(problemsIn('apps/client/src/Panel.tsx', text)[0]).toEndWith(rule);
        expect(problemsIn(exempt, text)).toEqual([]);
    });

    test('refuses a title, a bracketed type size and a fractional pixel', () => {
        const text = '<button title="Run" className="text-[13px] w-[1.5px]" />';

        expect(problemsIn('apps/client/src/Panel.tsx', text)).toHaveLength(3);
    });

    test('leaves the rules of ADE CORE that the client does not state alone', () => {
        expect(problemsIn('apps/client/src/Panel.tsx', '<span className="uppercase focus-visible:ring-2"><Icon size={18} /></span>')).toEqual([]);
    });

    test('adds the arrow rule of the client, with its line', () => {
        expect(problemsIn('apps/client/src/panel.ts', '\nconst clamp = () => 1;\n')).toEqual([
            'apps/client/src/panel.ts:2: declare clamp as a function, not a const bound to an arrow'
        ]);
    });
    test('names a late call of a function that asks for the project in front, wherever that is written', () => {
        const problems = clientProblems([
            { path: 'apps/client/src/files/open.ts', text: "import { placeInFront } from '@/state/places';\nexport function openFile() { placeInFront(); }" },
            {
                path: 'apps/client/src/chat/link.ts',
                text: "import { openFile } from '@/files/open';\nexport async function follow() { openFile(); await wait(); openFile(); }\nasync function again() { await wait(); follow(); }"
            }
        ]);

        expect(problems).toEqual([
            'apps/client/src/chat/link.ts:2: openFile means the project in front by then; take the place before the wait and use that one',
            'apps/client/src/chat/link.ts:3: follow means the project in front by then; take the place before the wait and use that one'
        ]);
    });
});
