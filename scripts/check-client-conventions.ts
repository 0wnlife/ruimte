import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { designProblemsIn, type DesignOptions } from '@adecore/ui/design-conventions';
import { parseSync } from 'oxc-parser';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

// The pets are a built-in the client imports, so their client code is held to the client's rules.
const SOURCE_FOLDERS = ['apps/client/src', 'extensions/pets/client'];
function clientSources(): Array<{ path: string; text: string }> {
    return (
        SOURCE_FOLDERS.flatMap((folder) => [...new Glob(`${folder}/**/*.{ts,tsx}`).scanSync(ROOT)])
            // The rules below name files with forward slashes, which Windows does not hand back.
            .map((path) => path.replaceAll('\\', '/'))
            .filter((path) => !path.endsWith('.test.ts') && !path.endsWith('.test.tsx'))
            .sort()
            .map((path) => ({ path, text: readFileSync(join(ROOT, path), 'utf8') }))
    );
}

// The design rules of ADE CORE that the root CLAUDE.md states as well. Its other rules (uppercase labels,
// focus rings, icon sizes) are not Ruimte's: a model's badge is in capitals, and the pets draw their own focus.
const DESIGN_OPTIONS: DesignOptions = {
    rules: ['keyListeners', 'typeSize', 'tooltip', 'intl', 'color', 'fractionalPixel'],
    keyListeners: [
        'apps/client/src/shell/app-shortcuts.ts',
        'apps/client/src/shell/workspace-shortcuts.ts',
        'apps/client/src/drawing/use-drawing-keys.ts',
        // Binds nothing: it hears whether a shortcut took a key a streamed page would otherwise get.
        'apps/client/src/browser/stream-keys.ts'
    ],
    // The speech model needs a fixed date format; no person reads it.
    intlExempt: ['apps/client/src/voice/controller.ts'],
    // The places a color is written down as paint rather than read from a token: the syntax palettes, the
    // accents a person and an agent pick from (xterm reads them as literals), and scenes drawn in WebGL or a
    // canvas that no theme reaches, the pets' pixel art among them. The contrast math measures colors against
    // the theme's two grounds and the two texts it can print on an accent, which only exist as values here.
    colorExempt: [
        'apps/client/src/code-themes.ts',
        'apps/client/src/state/accent-contrast.ts',
        'apps/client/src/canvas-model/accents.ts',
        'apps/client/src/ui/EclipseStars.tsx',
        'apps/client/src/ui/galaxy/Galaxy.tsx',
        'apps/client/src/measure/scene.ts',
        'apps/client/src/capture/paint.ts',
        'extensions/pets/client/sprite-colors.ts',
        'extensions/pets/client/catalog.ts',
        'extensions/pets/client/sketches.ts'
    ]
};

interface TopLevelArrow {
    line: number;
    name: string;
}

/*
 * Every top-level `const` bound straight to an arrow or function expression, which the root CLAUDE.md
 * wants as a function declaration. What a factory or a wrapper returns stays a `const`.
 */
export function topLevelArrows(path: string, text: string): TopLevelArrow[] {
    const found: TopLevelArrow[] = [];
    const lineOf = (start: number): number => text.slice(0, start).split('\n').length;

    for (const statement of parseSync(path, text).program.body) {
        const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

        if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') {
            continue;
        }

        for (const declarator of declaration.declarations) {
            let init = declarator.init;

            while (init?.type === 'ParenthesizedExpression') {
                init = init.expression;
            }

            if (declarator.id.type === 'Identifier' && (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression')) {
                found.push({ line: lineOf(declarator.start), name: declarator.id.name });
            }
        }
    }

    return found;
}

// Each means the project in front at the moment it is read (`state/front.ts`).
const FRONT_READERS = new Set([
    'useDocument',
    'useProject',
    'placeInFront',
    'frontStores',
    'defaultCanvases',
    'defaultDrawings',
    'defaultDiagrams',
    'focusedCanvas',
    'focusedDrawing',
    'focusedDiagram',
    'liveCanvas',
    'liveDrawing',
    'liveDiagram',
    'projectNodes',
    'activeViewId'
]);

// What hands its callback on to a later moment, by the name it is called with.
const LATER = new Set(['then', 'catch', 'finally', 'setTimeout', 'setInterval', 'queueMicrotask', 'requestAnimationFrame']);

// Voice follows the project in front on purpose, for as long as a session runs.
const FOLLOWS_FRONT = new Set(['apps/client/src/voice/controller.ts']);

interface SyntaxNode {
    type: string;
    start: number;
    end: number;
    [field: string]: unknown;
}

function isSyntaxNode(value: unknown): value is SyntaxNode {
    return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
    return Object.values(node).flatMap((value) => (Array.isArray(value) ? value.filter(isSyntaxNode) : isSyntaxNode(value) ? [value] : []));
}

function calledName(node: SyntaxNode): string | null {
    const callee = node.callee as SyntaxNode;
    const name = callee.type === 'MemberExpression' ? (callee.property as SyntaxNode).name : callee.name;

    return typeof name === 'string' ? name : null;
}

/* Whether a statement always leaves its function or its case, so what follows it never ran after what is in it. */
function leaves(statement: SyntaxNode | undefined): boolean {
    if (statement?.type === 'BlockStatement') {
        return leaves((statement.body as SyntaxNode[]).at(-1));
    }

    return statement !== undefined && ['ReturnStatement', 'ThrowStatement', 'ContinueStatement', 'BreakStatement'].includes(statement.type);
}

interface FrontRead {
    line: number;
    name: string;
}

/*
 * Every place that asks which project is in front after an await, in a timer or in a callback of a promise. A person may
 * have gone to a canvas of another project by then, so the work takes its place once at its start and hands that on:
 * `perform` with a `place`, everything else through `state/places.ts`. A toast, a dialog and a watcher are not seen here.
 */
export function lateFrontReads(path: string, text: string): FrontRead[] {
    const program = parseSync(path, text).program as unknown as SyntaxNode;
    const watched = new Set<string>();
    const found: FrontRead[] = [];
    const lineOf = (start: number): number => text.slice(0, start).split('\n').length;

    for (const statement of program.body as SyntaxNode[]) {
        for (const specifier of statement.type === 'ImportDeclaration' ? (statement.specifiers as SyntaxNode[]) : []) {
            const imported = specifier.type === 'ImportSpecifier' ? (specifier.imported as { name: string }).name : null;

            if (imported !== null && (imported === 'perform' || FRONT_READERS.has(imported))) {
                watched.add((specifier.local as unknown as { name: string }).name);
            }
        }
    }

    /* `late` is whether an await may have passed by the time a node runs; the answer is the same for what follows it. */
    const visit = (node: SyntaxNode, late: boolean): boolean => {
        if (node.type === 'ImportDeclaration' || (node.type.startsWith('TS') && !('expression' in node))) {
            return late;
        }

        if (['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(node.type)) {
            visitAll(childrenOf(node), late);

            return late;
        }

        if (node.type === 'CallExpression') {
            const name = calledName(node);
            const args = node.arguments as SyntaxNode[];
            const callee = node.callee as SyntaxNode;

            if (late && callee.type === 'Identifier' && callee.name === 'perform' && watched.has('perform') && args.length < 3) {
                found.push({ line: lineOf(node.start), name: 'perform' });
            }

            const after = callee.type === 'Identifier' ? late : visit(callee, late);

            if (callee.type === 'Identifier' && callee.name !== 'perform') {
                visit(callee, late);
            }

            return visitAll(args, after || (name !== null && LATER.has(name))) && (after || args.some(hasAwait));
        }

        if (node.type === 'AwaitExpression') {
            visit(node.argument as SyntaxNode, late);

            return true;
        }

        if (node.type === 'MemberExpression' && node.computed === false) {
            return visit(node.object as SyntaxNode, late);
        }

        if (node.type === 'Property' && node.computed === false) {
            return visit(node.value as SyntaxNode, late);
        }

        if (node.type === 'Identifier') {
            if (late && node.name !== 'perform' && watched.has(node.name as string)) {
                found.push({ line: lineOf(node.start), name: node.name as string });
            }

            return late;
        }

        if (node.type === 'IfStatement') {
            const asked = visit(node.test as SyntaxNode, late);
            const branches = [node.consequent, node.alternate].filter(isSyntaxNode);

            return branches.map((branch) => visit(branch, asked) && !leaves(branch)).includes(true) || asked;
        }

        if (node.type === 'SwitchStatement') {
            const asked = visit(node.discriminant as SyntaxNode, late);

            return (node.cases as SyntaxNode[]).map((each) => visitAll(childrenOf(each), asked)).includes(true);
        }

        return visitAll(childrenOf(node), late);
    };
    const visitAll = (nodes: readonly SyntaxNode[], late: boolean): boolean => nodes.reduce((after, node) => visit(node, after), late);

    if (watched.size > 0) {
        visit(program, false);
    }

    return found;
}

/* An await of this function itself, not of one written inside it. */
function hasAwait(node: SyntaxNode): boolean {
    return (
        node.type === 'AwaitExpression' ||
        (!['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(node.type) && childrenOf(node).some(hasAwait))
    );
}

/* The design rules of ADE CORE that hold for the client, and then Ruimte's own, one line per problem. */
export function clientProblems(sources: Array<{ path: string; text: string }>): string[] {
    return [
        ...designProblemsIn(sources, DESIGN_OPTIONS).map(({ rule, location }) => `${location}: ${rule}`),
        ...sources.flatMap(({ path, text }) =>
            topLevelArrows(path, text).map(({ line, name }) => `${path}:${line}: declare ${name} as a function, not a const bound to an arrow`)
        ),
        ...sources
            .filter(({ path }) => !FOLLOWS_FRONT.has(path))
            .flatMap(({ path, text }) =>
                lateFrontReads(path, text).map(
                    ({ line, name }) => `${path}:${line}: ${name} means the project in front by then; take the place before the wait and use that one`
                )
            )
    ];
}

if (import.meta.main) {
    const problems = clientProblems(clientSources());
    for (const problem of problems) {
        console.error(problem);
    }
    process.exitCode = problems.length === 0 ? 0 : 1;
}
