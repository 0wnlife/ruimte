import type { LanguageServerId } from '@ruimte/contracts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import type { InsidePhpPaths } from './inside-stubs.ts';
import { KIND_PROFILES, type CatalogKind, type ComponentProfile, type KindProfile, type LaunchContext, type ProjectSqlSettings } from './profiles.ts';
import type { LanguageChild, LanguageProcessSpec } from './runtime.ts';

/*
 * The language servers of a project that is linked to an environment. A server Ruimte installs on the machine cannot run
 * there, so a kind runs the server the environment has on the PATH of its login shell, by its usual executable name,
 * through the environment's exec prefix like a chat's CLI. The project's paths stay this machine's, and `inside-paths.ts`
 * maps them in every message.
 */

/* What a kind runs inside: its executable and arguments, and how a person gets it there. */
interface InsideProgram {
    program: string;
    args: readonly string[];
    hint: string;
    /*
     * What its `--version` prints, for a name another program on a PATH may carry too: such a program counts as there
     * only when it says it is this one.
     */
    identity?: RegExp;
}

const EXTRACTED_HINT = 'npm install -g vscode-langservers-extracted';

/*
 * One process per kind: a sidecar or a pair leans on a TypeScript SDK in the install folder on the machine. Vue is
 * such a pair, so a project inside sends its scripts to the `typescript` kind and its `.vue` files to none yet.
 */
const INSIDE_PROGRAMS: Record<CatalogKind, InsideProgram | null> = {
    typescript: { program: 'tsgo', args: ['--lsp', '--stdio'], hint: 'npm install -g @typescript/native-preview' },
    vue: null,
    'php-native': {
        program: 'php-language-server',
        args: ['--stdio'],
        hint: 'Put php-language-server from the releases of basmilius/language-server-php on its PATH'
    },
    'sql-native': {
        program: 'sql-language-server',
        args: ['--stdio'],
        // An unrelated npm package installs a `sql-language-server` too, which prints its bare version.
        identity: /^sql-language-server v?\d+\.\d+/m,
        hint: 'Put sql-language-server from the releases of basmilius/language-server-sql on its PATH'
    },
    markdown: { program: 'marksman', args: ['server'], hint: 'Install marksman from its GitHub releases' },
    toml: { program: 'taplo', args: ['lsp', 'stdio'], hint: 'cargo install taplo-cli --locked --features lsp' },
    lua: { program: 'lua-language-server', args: [], hint: 'Install lua-language-server from its GitHub releases' },
    css: { program: 'vscode-css-language-server', args: ['--stdio'], hint: EXTRACTED_HINT },
    html: { program: 'vscode-html-language-server', args: ['--stdio'], hint: EXTRACTED_HINT },
    json: { program: 'vscode-json-language-server', args: ['--stdio'], hint: EXTRACTED_HINT },
    eslint: { program: 'vscode-eslint-language-server', args: ['--stdio'], hint: EXTRACTED_HINT },
    yaml: { program: 'yaml-language-server', args: ['--stdio'], hint: 'npm install -g yaml-language-server' },
    python: { program: 'pyright-langserver', args: ['--stdio'], hint: 'npm install -g pyright' },
    bash: { program: 'bash-language-server', args: ['start'], hint: 'npm install -g bash-language-server' },
    docker: { program: 'docker-langserver', args: ['--stdio'], hint: 'npm install -g dockerfile-language-server-nodejs' },
    tailwind: { program: 'tailwindcss-language-server', args: ['--stdio'], hint: 'npm install -g @tailwindcss/language-server' },
    rust: { program: 'rust-analyzer', args: [], hint: 'rustup component add rust-analyzer' },
    go: { program: 'gopls', args: [], hint: 'go install golang.org/x/tools/gopls@latest' },
    swift: { program: 'sourcekit-lsp', args: [], hint: 'It comes with the Swift toolchain from swift.org' },
    zig: { program: 'zls', args: [], hint: 'Install the zls that matches its Zig version' }
};

/* A server a look inside asks for: its executable, and what that must print for `--version` when another program carries the name too. */
export interface WantedProgram {
    server: LanguageServerId;
    program: string;
    identity?: RegExp;
}

/*
 * The SQL settings as a server inside reads them: without the schema snapshots, files Ruimte keeps on the machine that are
 * not there, and with the file or folder of each override by its path inside, or without the override where `toInside` has
 * none. `unbound` stays as it is, since only Ruimte reads it.
 */
export function insideSql({ sql, unbound }: ProjectSqlSettings, toInside: (path: string) => string | null): ProjectSqlSettings {
    const { schema: _schema, overrides, ...top } = sql;

    if (!Array.isArray(overrides)) {
        return { sql: top, unbound };
    }

    const shown = (overrides as Record<string, unknown>[]).flatMap(({ schema: _snapshot, ...override }) => {
        const path = toInside(String(override.path));

        return path === null ? [] : [{ ...override, path }];
    });

    return { sql: { ...top, overrides: shown }, unbound };
}

/* The name a kind is called by inside; null for one that does not run there. */
export function insideProgram(kind: CatalogKind): string | null {
    return INSIDE_PROGRAMS[kind]?.program ?? null;
}

/* What every kind that runs inside wants there, which one look finds at once. */
export function catalogPrograms(): WantedProgram[] {
    return (Object.keys(INSIDE_PROGRAMS) as CatalogKind[]).flatMap((server) => {
        const entry = INSIDE_PROGRAMS[server];

        return entry === null ? [] : [{ server, program: entry.program, ...(entry.identity === undefined ? {} : { identity: entry.identity }) }];
    });
}

/* A look finds a server a person installed meanwhile, and starts it when a document waits for it. */
const LOOKS_AGAIN = 'Ruimte looks for it again each time the language servers of the project are shown';

/* What the status of a server of a person's own says while the environment lacks its command. */
export function missingOwnInside(command: string, title: string): string {
    return `${command} is not on the PATH of a login shell in ${title}. Install it there. ${LOOKS_AGAIN}`;
}

/* What the status of a kind says while the environment lacks its server. */
export function missingInside(kind: CatalogKind, title: string): string {
    const entry = INSIDE_PROGRAMS[kind];

    return entry === null
        ? `This server runs only on the machine, not inside ${title}: it pairs with the TypeScript SDK of the install there. TypeScript serves its scripts inside`
        : `${entry.program} is not installed in ${title}. ${entry.hint}. ${LOOKS_AGAIN}`;
}

/*
 * The profile of a kind inside: its one process run by name, and nothing that points at the machine. The PATH of a
 * toolchain is the machine's, so it stays out (the login PATH inside comes instead), and initialization options that
 * name a folder of the install go. PHP gets its storage and the machine's stubs as their copies inside (`php`, from
 * `InsideStubs`), so it fetches nothing there either.
 */
export function insideProfile(kind: CatalogKind, php?: () => InsidePhpPaths | null): KindProfile | null {
    const entry = INSIDE_PROGRAMS[kind];
    const profile = KIND_PROFILES[kind];
    const main = profile.components.find((component) => component.sidecar !== true);

    if (entry === null || main === undefined) {
        return null;
    }

    const { PATH: _path, ...env } = main.env ?? {};
    const component: ComponentProfile = {
        ...main,
        entry: '',
        native: undefined,
        program: undefined,
        command: entry.program,
        args: () => [...entry.args],
        env,
        ...(kind === 'php-native' ? { initializationOptions: (context: LaunchContext) => phpOptions(context, php?.() ?? null) } : {})
    };

    return { ...profile, components: [component] };
}

/* What the PHP server inside starts with: what it gets on the machine, its paths those inside. Without stubs there it would fetch them, so it does not start. */
function phpOptions(context: LaunchContext, paths: InsidePhpPaths | null): Record<string, unknown> {
    if (paths === null) {
        throw new Error('its standard library stubs are not inside');
    }

    return { storagePath: paths.storagePath, stubsPath: paths.stubsPath, ...(context.sql ? { sql: context.sql.sql } : {}) };
}

/* How a program runs inside the environment of a project, once that is ready. */
export interface InsideExec {
    /* The environment's title, for what a person reads. */
    title: string;
    /* Which of the servers the login PATH inside has now. */
    find(wanted: readonly WantedProgram[]): Promise<Set<LanguageServerId>>;
    /* Starts a process inside with its cwd the project's folder there, speaking over the stdio of one exec in the project's own paths. */
    spawn(spec: LanguageProcessSpec): LanguageChild;
}

/* The environment the servers of a project run in. */
export interface InsideHome {
    /* The project's own place, since the same path inside two environments is two folders. */
    key: PlaceKey;
    environment: string;
    /* What a person reads. */
    title: string;
}

/* Whether servers started in one run where the other says. A folder keeps its key when it is linked to another environment. */
export function sameHome(one: InsideHome | null, other: InsideHome | null): boolean {
    return one?.key === other?.key && one?.environment === other?.environment;
}

/* What the language host needs of the environments: which projects run inside, their file system there and how to run a server. */
export interface LanguageInside {
    /* Where the servers of a project run; null for this machine. */
    homeOf(projectId: string): InsideHome | null;
    /* The file system the project's programs run on, which throws the reason while its environment is not ready. */
    fsOf(projectId: string): ProjectFs;
    /* The main checkout and the worktrees of agents of the repository a folder of the project is in, through git inside. */
    agentWorktrees(projectId: string, folder: string): Promise<{ main: string; paths: string[] } | null>;
    /*
     * Why these files may not be changed for a server of the project, by where each really leads inside; null when all may.
     * A rejection with the reason while that cannot be asked.
     */
    changeRefusal(projectId: string, paths: readonly string[]): Promise<string | null>;
    /* Makes the environment ready if it runs, and says how to run a program there; throws the reason when it cannot. */
    exec(projectId: string, folder: string): Promise<InsideExec>;
    /* Hears the key of a place that became ready or stopped being so, or whose project was linked or unlinked; answers how to stop hearing. */
    onChange(listener: (key: PlaceKey) => void): () => void;
}

/* A machine without environments, where every project is on the machine. */
export const NO_ENVIRONMENTS: LanguageInside = {
    homeOf: () => null,
    fsOf: () => {
        throw new Error('This machine has no environments');
    },
    agentWorktrees: async () => null,
    changeRefusal: async () => {
        throw new Error('This machine has no environments');
    },
    exec: async () => {
        throw new Error('This machine has no environments');
    },
    onChange: () => () => undefined
};
