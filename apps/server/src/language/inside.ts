import type { ProjectFs } from '../disk/project-fs.ts';
import type { InsidePhpPaths } from './inside-stubs.ts';
import { KIND_PROFILES, type CatalogKind, type ComponentProfile, type KindProfile, type LaunchContext, type ProjectSqlSettings } from './profiles.ts';
import type { LanguageChild, LanguageProcessSpec } from './runtime.ts';

/*
 * The language servers of a project that lives inside an environment. A server Ruimte installs on the machine
 * cannot run there, so a kind runs the server the environment has on the PATH of its login shell, by its usual
 * executable name, through the environment's exec prefix like a chat's CLI. Paths in its messages are already
 * the project's paths inside, and every file Ruimte reads for it goes through the project's `ProjectFs`.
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

export function insideProgramOf(kind: CatalogKind): string | null {
    return INSIDE_PROGRAMS[kind]?.program ?? null;
}

/* What a program found inside must print for `--version` to count as the server a kind runs; null for any it names alone. */
export function insideIdentityOf(program: string): RegExp | null {
    return Object.values(INSIDE_PROGRAMS).find((entry) => entry?.program === program)?.identity ?? null;
}

/*
 * The SQL settings as a server inside reads them: without the schema snapshots, files Ruimte keeps on the machine whose
 * paths name nothing there. The dialect, the version and every file's own choice stay.
 */
export function insideSql(settings: ProjectSqlSettings): ProjectSqlSettings {
    const strip = (value: Record<string, unknown>): Record<string, unknown> => {
        const { schema: _schema, overrides, ...rest } = value;

        return Array.isArray(overrides)
            ? {
                  ...rest,
                  overrides: overrides.map((override) =>
                      typeof override === 'object' && override !== null ? strip(override as Record<string, unknown>) : override
                  )
              }
            : rest;
    };

    return { sql: strip(settings.sql), unbound: settings.unbound };
}

/* Every executable a kind may run inside, which one look inside finds at once. */
export function insidePrograms(): string[] {
    return Object.values(INSIDE_PROGRAMS).flatMap((entry) => (entry === null ? [] : [entry.program]));
}

/* What the status of a kind says while the environment lacks its server. */
export function missingInside(kind: CatalogKind, title: string): string {
    const entry = INSIDE_PROGRAMS[kind];

    return entry === null
        ? `This server runs only on the machine, not inside ${title}: it pairs with the TypeScript SDK of the install there. TypeScript serves its scripts inside`
        : `${entry.program} is not installed in ${title}. ${entry.hint}, then restart it here`;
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
        // No snapshot of the machine in its SQL settings.
        initializationOptions: (context) => (kind === 'php-native' ? phpOptions(context, php?.() ?? null) : main.initializationOptions(insideContext(context))),
        ...(main.settings === undefined ? {} : { settings: (context: LaunchContext, path?: string) => main.settings!(insideContext(context), path) })
    };

    return { ...profile, components: [component] };
}

/* What the PHP server inside starts with: what it gets on the machine, its paths those inside. Without stubs there it would fetch them, so it does not start. */
function phpOptions(context: LaunchContext, paths: InsidePhpPaths | null): Record<string, unknown> {
    if (paths === null) {
        throw new Error('its standard library stubs are not inside');
    }

    return { storagePath: paths.storagePath, stubsPath: paths.stubsPath, ...(context.sql ? { sql: insideSql(context.sql).sql } : {}) };
}

/* The launch context of a server inside: no host path in its SQL settings. */
function insideContext(context: LaunchContext): LaunchContext {
    return context.sql ? { ...context, sql: insideSql(context.sql) } : context;
}

/* How a program runs inside the instance a project lives in, once that is ready. */
export interface InsideExec {
    /* The environment's title, for what a person reads. */
    title: string;
    /* Which of the executables the login PATH inside finds now. */
    find(programs: readonly string[]): Promise<Set<string>>;
    /* Starts a process inside with its cwd the folder inside, speaking over the stdio of one exec. */
    spawn(spec: LanguageProcessSpec): LanguageChild;
}

/* What the language host needs of the environments: which projects live inside, their files and how to run there. */
export interface LanguageInside {
    /* The instance a project lives in, by its key and title; null for a project on the machine. */
    locationOf(projectId: string): { key: string; title: string } | null;
    /* The project's file system there, which throws the reason while the instance is not ready. */
    fsOf(projectId: string): ProjectFs;
    /* The main checkout and the worktrees of agents of the repository a folder inside is in, through git there. */
    agentWorktrees(projectId: string, folder: string): Promise<{ main: string; paths: string[] } | null>;
    /* Makes the instance ready if it runs, and says how to run a program there; throws the reason when it cannot. */
    exec(projectId: string, folder: string): Promise<InsideExec>;
}
