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
    'nodesOfView',
    'projectNodes',
    'activeViewId'
]);

// What hands its callback on to a later moment, by the name it is called with.
const LATER = new Set(['then', 'catch', 'finally', 'setTimeout', 'setInterval', 'queueMicrotask', 'requestAnimationFrame']);

// Where a place is worked out from the front, for a caller that says which one it means; `perform` without one is watched by its name.
const WORKS_OUT_A_PLACE = new Set(['apps/client/src/state/places.ts', 'apps/client/src/action-port/perform.ts']);

// What is about the project in front at that very moment, whenever it is asked: whether something is still in view.
const ASKS_ABOUT_NOW = new Set([
    'apps/client/src/launches/actions.ts#target',
    'apps/client/src/launches/actions.ts#bringForward',
    'apps/client/src/main-canvas/camera.ts#focusedPlane',
    'apps/client/src/extensions/activation.ts#wantsLoading'
]);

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

const FUNCTIONS = ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'];

/* The names a module imports, as it calls them, with the module each comes from and its name there. */
function importsOf(program: SyntaxNode): Array<{ local: string; imported: string; from: string }> {
    return (program.body as SyntaxNode[])
        .filter((statement) => statement.type === 'ImportDeclaration')
        .flatMap((statement) =>
            (statement.specifiers as SyntaxNode[])
                .filter((specifier) => specifier.type === 'ImportSpecifier')
                .map((specifier) => ({
                    local: (specifier.local as unknown as { name: string }).name,
                    imported: (specifier.imported as unknown as { name: string }).name,
                    from: (statement.source as unknown as { value: string }).value
                }))
        );
}

/*
 * Every place that falls back to the project in front when its caller named none: a default of a parameter, or what
 * stands behind `??`, as the place itself or as a store of it. Such a helper hides from its callers that they are asking, and one that calls it late goes wrong
 * without a word, so it asks for the place and the compiler names whoever has none.
 */
export function frontFallbacks(path: string, text: string): FrontRead[] {
    const program = parseSync(path, text).program as unknown as SyntaxNode;
    const readers = new Set(
        importsOf(program)
            .filter(({ imported }) => FRONT_READERS.has(imported))
            .map(({ local }) => local)
    );
    const found: FrontRead[] = [];
    const visit = (node: SyntaxNode): void => {
        const fallback = node.type === 'AssignmentPattern' || (node.type === 'LogicalExpression' && node.operator === '??') ? (node.right as SyntaxNode) : null;

        const name = fallback?.type === 'CallExpression' ? calledName(fallback) : fallback?.type === 'Identifier' ? (fallback.name as string) : null;

        if (fallback !== null && name !== null && readers.has(name)) {
            found.push({ line: text.slice(0, fallback.start).split('\n').length, name });
        }
        childrenOf(node).forEach(visit);
    };

    if (readers.size > 0) {
        visit(program);
    }

    return found;
}

function takesPlace(parameter: SyntaxNode): boolean {
    return (parameter.type === 'TSTypeReference' && (parameter.typeName as SyntaxNode).name === 'WorkspaceStores') || childrenOf(parameter).some(takesPlace);
}

/* The file an import names, as the client writes them: from its source root or relative. */
function moduleOf(path: string, from: string, known: ReadonlySet<string>): string | null {
    const base = from.startsWith('@/') ? `apps/client/src/${from.slice(2)}` : from.startsWith('.') ? join(path, '..', from).replaceAll('\\', '/') : null;

    return base === null ? null : ([`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, base].find((candidate) => known.has(candidate)) ?? null);
}

/*
 * Every function at the top of a module that asks for the project in front the moment it is called, itself or through
 * another such function, as `path#name`. A call of one after a wait reads as late as asking there would.
 */
export function frontFunctions(sources: Array<{ path: string; text: string }>): Set<string> {
    const known = new Set(sources.map(({ path }) => path));
    const calls = new Map<string, Set<string>>();
    const readers = new Set<string>();

    for (const { path, text } of sources.filter((source) => !WORKS_OUT_A_PLACE.has(source.path))) {
        const program = parseSync(path, text).program as unknown as SyntaxNode;
        const imports = importsOf(program);
        const meant = new Map(imports.map(({ local, imported, from }) => [local, { imported, module: moduleOf(path, from, known) }]));

        for (const statement of program.body as SyntaxNode[]) {
            const declared = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

            if (!isSyntaxNode(declared) || declared.type !== 'FunctionDeclaration') {
                continue;
            }

            const name = (declared.id as unknown as { name: string }).name;

            // A hook and a component ask while they draw, which is what they are for. One that takes a place has it named by whoever calls.
            if (/^(use)?[A-Z]/.test(name) || ASKS_ABOUT_NOW.has(`${path}#${name}`) || (declared.params as SyntaxNode[]).some(takesPlace)) {
                continue;
            }

            const called = new Set<string>();
            const visit = (node: SyntaxNode): void => {
                if (FUNCTIONS.includes(node.type)) {
                    return;
                }

                const callee = node.type === 'CallExpression' ? (node.callee as SyntaxNode) : null;
                const read = node.type === 'MemberExpression' ? (node.object as SyntaxNode) : callee;

                if (read?.type === 'Identifier') {
                    const local = read.name as string;
                    const source = meant.get(local);

                    if (
                        source !== undefined &&
                        (FRONT_READERS.has(source.imported) || (source.imported === 'perform' && (node.arguments as SyntaxNode[]).length < 3))
                    ) {
                        readers.add(`${path}#${name}`);
                    }
                    called.add(source === undefined ? `${path}#${local}` : `${source.module}#${source.imported}`);
                }
                childrenOf(node).forEach(visit);
            };

            visit(declared.body as SyntaxNode);
            calls.set(`${path}#${name}`, called);
        }
    }

    for (let size = -1; size !== readers.size;) {
        size = readers.size;
        for (const [name, called] of calls) {
            if (!readers.has(name) && [...called].some((callee) => readers.has(callee))) {
                readers.add(name);
            }
        }
    }

    return readers;
}

/*
 * Every place that asks which project is in front after an await, in a timer or in a callback of a promise. A person may
 * have gone to a canvas of another project by then, so the work takes its place once at its start and hands that on:
 * `perform` with a `place`, everything else through `state/places.ts`. A toast, a dialog and a watcher are not seen here.
 */
export function lateFrontReads(path: string, text: string, isFrontFunction: (from: string | null, name: string) => boolean = () => false): FrontRead[] {
    const program = parseSync(path, text).program as unknown as SyntaxNode;
    const watched = new Set<string>();
    const found: FrontRead[] = [];
    const lineOf = (start: number): number => text.slice(0, start).split('\n').length;

    for (const { local, imported, from } of importsOf(program)) {
        if (imported === 'perform' || FRONT_READERS.has(imported) || isFrontFunction(from, imported)) {
            watched.add(local);
        }
    }
    for (const statement of program.body as SyntaxNode[]) {
        const declared = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

        if (isSyntaxNode(declared) && declared.type === 'FunctionDeclaration') {
            const { name } = declared.id as unknown as { name: string };

            if (isFrontFunction(null, name)) {
                watched.add(name);
            }
        }
    }

    /* `late` is whether an await may have passed by the time a node runs; the answer is the same for what follows it. */
    const visit = (node: SyntaxNode, late: boolean): boolean => {
        if (node.type === 'ImportDeclaration' || (node.type.startsWith('TS') && !('expression' in node))) {
            return late;
        }

        if (FUNCTIONS.includes(node.type)) {
            visitAll(
                childrenOf(node).filter((child) => child !== node.id),
                late
            );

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
    return node.type === 'AwaitExpression' || (!FUNCTIONS.includes(node.type) && childrenOf(node).some(hasAwait));
}

/* The design rules of ADE CORE that hold for the client, and then Ruimte's own, one line per problem. */
export function clientProblems(sources: Array<{ path: string; text: string }>): string[] {
    const known = new Set(sources.map(({ path }) => path));
    const front = frontFunctions(sources);

    return [
        ...designProblemsIn(sources, DESIGN_OPTIONS).map(({ rule, location }) => `${location}: ${rule}`),
        ...sources.flatMap(({ path, text }) =>
            topLevelArrows(path, text).map(({ line, name }) => `${path}:${line}: declare ${name} as a function, not a const bound to an arrow`)
        ),
        ...sources
            .filter(({ path }) => !FOLLOWS_FRONT.has(path))
            .flatMap(({ path, text }) =>
                lateFrontReads(path, text, (from, name) => front.has(`${from === null ? path : moduleOf(path, from, known)}#${name}`)).map(
                    ({ line, name }) => `${path}:${line}: ${name} means the project in front by then; take the place before the wait and use that one`
                )
            ),
        ...sources
            .filter(({ path }) => !WORKS_OUT_A_PLACE.has(path))
            .flatMap(({ path, text }) =>
                frontFallbacks(path, text).map(
                    ({ line, name }) => `${path}:${line}: ${name} as a fallback hides that a caller named no place; ask for the place instead`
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
