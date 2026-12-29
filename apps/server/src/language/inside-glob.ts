import { fileUriToPath, type FileOperationFilter, type FileSystemWatcher } from '@adecore/lsp';

/*
 * The file patterns of a language server inside, matched here without a regular expression made of them: the server writes
 * them, and what an expression costs cannot be told by looking at it. A pattern is walked once along the path with every
 * place it may stand at kept together, so a match costs at most the length of the one times that of the other, whatever the
 * pattern is, and all the patterns together get a budget for one path and one for a burst of them. It means what `globMatch` of `@adecore/lsp` says it does: `*`, `**`, `?`, `[a-z]`, `[!a-z]` and `{a,b}`.
 */

/* A pattern no path matches: a group that never closes. An empty one would do, but the filter of a document without a pattern takes every file. */
export const NO_FILE = '{';

/* How many steps the patterns may take over one path; what is not decided by then counts as asked for, since a server may ask for every file anyway. */
const PATH_STEPS = 1_000_000;

/* And over all the paths of a burst, some tens of milliseconds, since whatever runs inside can make new files for as long as it likes. */
const BURST_STEPS = 5_000_000;

/* The steps left for one path, which also come off those of the burst it is in. */
export class MatchBudget {
    private steps: number;
    private readonly burst: MatchBudget | null;

    constructor(steps = PATH_STEPS, burst: MatchBudget | null = null) {
        this.steps = steps;
        this.burst = burst;
    }

    get spent(): boolean {
        return this.steps <= 0 || this.burst?.spent === true;
    }

    take(): void {
        this.steps--;
        this.burst?.take();
    }
}

/* What matching may cost for the files of one burst: a budget per path, whichever server, process or kind of change asks, within one for all. */
export class MatchBurst {
    private readonly whole = new MatchBudget(BURST_STEPS);
    private readonly paths = new Map<string, MatchBudget>();

    /* Whether anything was matched on it, which only the patterns of a server inside are. */
    get used(): boolean {
        return this.paths.size > 0;
    }

    of(path: string): MatchBudget {
        let budget = this.paths.get(path);

        if (budget === undefined) {
            budget = new MatchBudget(PATH_STEPS, this.whole);
            this.paths.set(path, budget);
        }

        return budget;
    }
}

/* What one place in a pattern takes: a character, any but a slash, any but the end of a line, or one of a class. */
type Take = { kind: 'char'; char: string } | { kind: 'segment' } | { kind: 'any' } | { kind: 'class'; expression: RegExp };
/* A step of a pattern: it takes one character and goes to the next step, or goes on without one, to one place or two. */
type Step = { kind: 'take'; take: Take } | { kind: 'fork'; to: number; or: number } | { kind: 'end' };

const LINE_END = /[\n\r\u2028\u2029]/;

function takes(take: Take, char: string): boolean {
    switch (take.kind) {
        case 'char':
            return take.char === char;
        case 'segment':
            return char !== '/';
        case 'any':
            return !LINE_END.test(char);
        case 'class':
            return take.expression.test(char);
    }
}

/* The class between brackets, which only ever sees one character; null for one that is none, such as a range that runs backwards. */
function classOf(body: string): RegExp | null {
    const negated = body.startsWith('!');
    const members = negated ? body.slice(1) : body;

    // Either would let the class run on past its bracket.
    if (members.startsWith(']') || /^(?:[^\\]|\\.)*\\$/s.test(members)) {
        return null;
    }

    try {
        return new RegExp(`^[${negated ? '^' : ''}${members}]$`);
    } catch {
        return null;
    }
}

/* The steps of a pattern, or null for one no path matches. */
function stepsOf(pattern: string): Step[] | null {
    const steps: Step[] = [];
    // Per open group: the fork that leads to the alternative being read and past it, and the end of each before it.
    const groups: { fork: number; ends: number[] }[] = [];
    const add = (step: Step): number => steps.push(step) - 1;
    const goTo = (from: number): void => {
        steps[from] = { kind: 'fork', to: steps.length, or: steps.length };
    };
    /* Any number of what `take` takes. */
    const repeat = (take: Take): void => {
        const fork = add({ kind: 'fork', to: steps.length + 1, or: steps.length + 3 });

        add({ kind: 'take', take });
        add({ kind: 'fork', to: fork, or: fork });
    };

    for (let i = 0; i < pattern.length; i++) {
        const char = pattern[i]!;
        const group = groups.at(-1);

        if (char === '*' && pattern[i + 1] === '*') {
            i++;
            if (pattern[i + 1] === '/') {
                i++;
                // Any number of folders, none included.
                add({ kind: 'fork', to: steps.length + 1, or: steps.length + 5 });
                repeat({ kind: 'any' });
                add({ kind: 'take', take: { kind: 'char', char: '/' } });
            } else {
                repeat({ kind: 'any' });
            }
        } else if (char === '*') {
            repeat({ kind: 'segment' });
        } else if (char === '?') {
            add({ kind: 'take', take: { kind: 'segment' } });
        } else if (char === '[' && pattern.indexOf(']', i + 2) !== -1) {
            const close = pattern.indexOf(']', i + 2);
            const expression = classOf(pattern.slice(i + 1, close));

            if (expression === null) {
                return null;
            }
            add({ kind: 'take', take: { kind: 'class', expression } });
            i = close;
        } else if (char === '{') {
            groups.push({ fork: add({ kind: 'fork', to: steps.length + 1, or: 0 }), ends: [] });
        } else if (char === ',' && group !== undefined) {
            group.ends.push(add({ kind: 'end' }));
            steps[group.fork] = { kind: 'fork', to: group.fork + 1, or: steps.length };
            group.fork = add({ kind: 'fork', to: steps.length + 1, or: 0 });
        } else if (char === '}' && group !== undefined) {
            groups.pop();
            // After the last alternative comes no other.
            steps[group.fork] = { kind: 'fork', to: group.fork + 1, or: group.fork + 1 };
            group.ends.forEach(goTo);
        } else {
            add({ kind: 'take', take: { kind: 'char', char } });
        }
    }
    add({ kind: 'end' });

    return groups.length > 0 ? null : steps;
}

/* One pattern, read once. */
export class InsideGlob {
    private readonly steps: Step[] | null;

    constructor(pattern: string) {
        this.steps = stepsOf(pattern);
    }

    matches(path: string, budget = new MatchBudget()): boolean {
        const { steps } = this;

        if (steps === null) {
            return false;
        }

        // The character each step was last reached before, so a step counts once per character however many ways lead to it.
        const reached = new Int32Array(steps.length).fill(-1);
        let standing = this.reach([0], 0, reached, budget);

        for (let at = 0; at < path.length && standing.length > 0; at++) {
            const char = path[at]!;
            const next: number[] = [];

            for (const index of standing) {
                const step = steps[index]!;

                if (step.kind === 'take' && takes(step.take, char)) {
                    next.push(index + 1);
                }
            }
            standing = this.reach(next, at + 1, reached, budget);
            if (budget.spent) {
                return true;
            }
        }

        return standing.includes(steps.length - 1);
    }

    /* Every step that takes a character, or is the end, that can be come to from these without taking one. */
    private reach(from: number[], at: number, reached: Int32Array, budget: MatchBudget): number[] {
        const steps = this.steps!;
        const found: number[] = [];

        while (from.length > 0) {
            const index = from.pop()!;

            budget.take();
            if (reached[index] === at) {
                continue;
            }
            reached[index] = at;
            const step = steps[index]!;

            if (step.kind === 'fork') {
                from.push(step.to, step.or);
            } else {
                found.push(index);
            }
        }

        return found;
    }
}

/* The patterns read so far, each for as long as what registered it stands. */
const read = new WeakMap<object, InsideGlob>();

function globOf(owner: object, pattern: string): InsideGlob {
    let glob = read.get(owner);

    if (glob === undefined) {
        glob = new InsideGlob(pattern);
        read.set(owner, glob);
    }

    return glob;
}

/* Folders whose files a server hears about only when a pattern of its own, or the base of one, names the folder, as `watchesFile` of the library has it. */
const SPARING_FOLDERS = ['node_modules', 'vendor', '.git'];

const DRIVE = /^[A-Za-z]:\//;

/* A Windows path or pattern with forward slashes and its drive in capitals, however it was written; any other as it is, a backslash being part of a name there. */
function slashedPath(path: string): string {
    if (!/^[A-Za-z]:[\\/]/.test(path) && !path.startsWith('\\\\')) {
        return path;
    }

    const forward = path.replaceAll('\\', '/');

    return /^[a-z]:/.test(forward) ? `${forward[0]!.toUpperCase()}${forward.slice(1)}` : forward;
}

function below(folder: string, path: string): string | null {
    const prefix = folder.endsWith('/') ? folder : `${folder}/`;

    return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/* The folder a relative pattern is under; null for one that is no folder of this machine. */
function baseOf(base: string | { uri: string }): string | null {
    return fileUriToPath(typeof base === 'string' ? base : base.uri);
}

/* Whether a server inside asked to hear about this change: created 1, changed 2, deleted 3. What `watchesFile` answers for one on the machine. */
export function insideWatches(watchers: readonly FileSystemWatcher[], root: string, changed: string, type: 1 | 2 | 3, burst = new MatchBurst()): boolean {
    const budget = burst.of(changed);
    const path = slashedPath(changed);
    const inProject = below(slashedPath(root), path);
    const place = inProject ?? path;
    const folders = new Set(place.split('/'));

    return watchers.some((watcher) => {
        // Looking at a pattern costs something too, however little is left to match.
        budget.take();
        if (budget.spent) {
            return true;
        }
        if (((watcher.kind ?? 7) & (1 << (type - 1))) === 0) {
            return false;
        }

        const { globPattern } = watcher;
        const pattern = typeof globPattern === 'string' ? slashedPath(globPattern) : globPattern.pattern;
        const base = typeof globPattern === 'string' ? root : baseOf(globPattern.baseUri);

        if (base === null) {
            return false;
        }

        const subject = pattern.startsWith('/') || DRIVE.test(pattern) ? path : below(slashedPath(base), path);

        if (subject === null) {
            return false;
        }

        const above = place.slice(0, Math.max(0, place.length - subject.length)).split('/');
        const spared = SPARING_FOLDERS.some((folder) => folders.has(folder) && !pattern.includes(folder) && !above.includes(folder));

        return !spared && globOf(watcher, pattern).matches(subject, budget);
    });
}

/* Whether a server inside asked to hear of what happens to a file or folder, by the filters it gave. */
export function insideTakes(filters: readonly FileOperationFilter[], uri: string, directory: boolean): boolean {
    const url = new URL(uri);
    const path = decodeURIComponent(url.pathname);
    const budget = new MatchBudget();

    return filters.some(({ scheme, pattern }) => {
        if ((scheme !== undefined && scheme !== url.protocol.slice(0, -1)) || (pattern.matches !== undefined && (pattern.matches === 'folder') !== directory)) {
            return false;
        }

        return pattern.options?.ignoreCase === true
            ? globOf(pattern, pattern.glob.toLowerCase()).matches(path.toLowerCase(), budget)
            : globOf(pattern, pattern.glob).matches(path, budget);
    });
}

/* Whether the pattern of a filter of documents takes a path. */
export function insideFilterTakes(filter: object, pattern: string, path: string): boolean {
    return globOf(filter, pattern).matches(path);
}
