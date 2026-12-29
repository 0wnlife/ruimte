import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import machinePath, { type posix, type win32 } from 'node:path';
import { fileExists } from '@adecore/utils/fs';
import { isRecord } from '@adecore/utils/record';
import { freeSlug, type LaunchConfig, type LaunchConfigEnv, type LaunchConfigKind, type LaunchSuggestion } from '@ruimte/contracts';
import { readAll, type ProjectFs } from '../disk/project-fs.ts';
import { shellQuote } from '../shell-quote.ts';
import { readVscodeLaunch } from './vscode.ts';

// A run configuration or manifest larger than this is no file a person wrote by hand; it is skipped.
const MAX_DETECT_FILE_BYTES = 1024 * 1024;

/*
 * The few reads detection makes, on the disk the project lives on: the machine's own, or for a project inside an
 * environment its file system there, so a path inside is never looked up on the machine.
 */
export interface DetectDisk {
    /* The path flavor of that disk: the machine's own, or POSIX inside an environment on every machine. */
    paths: DetectPaths;
    /* The person's home folder there, which a configuration may write paths with; null when it is not known. */
    home: string | null;
    text(path: string): Promise<string | null>;
    exists(path: string): Promise<boolean>;
    entries(directory: string): Promise<{ name: string; file: boolean; directory: boolean }[]>;
}

/* The path operations detection makes, in one flavor, so a path inside is never taken apart by the machine's rules. */
export interface DetectPaths {
    basename(path: string): string;
    dirname(path: string): string;
    join(...paths: string[]): string;
    relative(from: string, to: string): string;
    resolve(...paths: string[]): string;
    isAbsolute(path: string): boolean;
    sep: string;
    within(folder: string, path: string): boolean;
}

export function detectPathsOf(flavor: typeof posix | typeof win32): DetectPaths {
    return {
        basename: (path) => flavor.basename(path),
        dirname: (path) => flavor.dirname(path),
        join: (...paths) => flavor.join(...paths),
        relative: (from, to) => flavor.relative(from, to),
        resolve: (...paths) => flavor.resolve(...paths),
        isAbsolute: (path) => flavor.isAbsolute(path),
        sep: flavor.sep,
        within: (folder, path) => {
            const rel = flavor.relative(folder, path);
            return rel !== '..' && !rel.startsWith(`..${flavor.sep}`) && !flavor.isAbsolute(rel);
        }
    };
}

const MACHINE_PATHS = detectPathsOf(machinePath);

export const MACHINE_DISK: DetectDisk = {
    paths: MACHINE_PATHS,
    home: homedir(),
    text: (path) => readFile(path, 'utf8').catch(() => null),
    exists: fileExists,
    entries: async (directory) =>
        (await readdir(directory, { withFileTypes: true }).catch(() => [])).map((entry) => ({
            name: entry.name,
            file: entry.isFile(),
            directory: entry.isDirectory()
        }))
};

/* Detection's reads through a project's file system port; the machine's own disk keeps the calls it always made. */
export function detectDiskOf(fs: ProjectFs, home: string | null): DetectDisk {
    if (fs.key === 'machine') {
        return MACHINE_DISK;
    }
    return {
        paths: detectPathsOf(fs.path),
        home,
        text: (path) =>
            readAll(fs, path, MAX_DETECT_FILE_BYTES).then(
                (bytes) => new TextDecoder().decode(bytes),
                () => null
            ),
        exists: (path) =>
            fs.lstat(path).then(
                () => true,
                () => false
            ),
        entries: async (directory) =>
            (await fs.list(directory, { depth: 1 }).catch(() => [])).map((entry) => ({
                name: entry.name,
                file: entry.kind === 'file',
                directory: entry.kind === 'directory'
            }))
    };
}

/*
 * Launches a project already describes in its own files: run configurations from `.run.xml` files,
 * the scripts of a `package.json` and those of a `composer.json`, and the two runs of a Flutter app.
 * Nothing here runs or writes anything; a person reviews every suggestion before it becomes a launch.
 */

// Deep enough for `backend/dev/run` under a project folder, shallow enough to stay out of a large tree.
const RUN_FILE_DEPTH = 4;
const MAX_DIRECTORIES = 2_000;
const MAX_SUGGESTIONS = 200;
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'cache']);
// Hidden folders are tooling and a leading tilde is a backup copy; these hold run configurations.
const RUN_FILE_FOLDERS = new Set(['.run', '.idea', 'runConfigurations']);

function walksInto(name: string): boolean {
    return RUN_FILE_FOLDERS.has(name) || (!SKIPPED_DIRECTORIES.has(name) && !name.startsWith('.') && !name.startsWith('~'));
}

// Scripts a package manager runs by itself around an install or a publish, which nobody launches.
const LIFECYCLE_SCRIPTS = new Set([
    'preinstall',
    'install',
    'postinstall',
    'prepare',
    'prepublish',
    'prepublishOnly',
    'prepack',
    'postpack',
    'publish',
    'postpublish',
    'preversion',
    'version',
    'postversion',
    'dependencies'
]);
const SERVICE_NAME = /^(dev|start|serve|server|preview|watch)([:_-]|$)/i;

interface XmlElement {
    name: string;
    attributes: Record<string, string>;
    children: XmlElement[];
}

const ENTITIES: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" };
const MAX_CODE_POINT = 0x10ffff;
const TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
const ATTRIBUTE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function decodeEntities(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
        if (entity.startsWith('#')) {
            const code = entity[1] === 'x' || entity[1] === 'X' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
            return code <= MAX_CODE_POINT ? String.fromCodePoint(code) : whole;
        }
        return ENTITIES[entity.toLowerCase()] ?? whole;
    });
}

/* Elements and attributes only: a run configuration keeps everything it says in attributes. */
function parseXml(text: string): XmlElement {
    const root: XmlElement = { name: '#document', attributes: {}, children: [] };
    const stack = [root];
    const body = text.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '');
    for (const match of body.matchAll(TAG)) {
        const [, closing, name = '', attributeText = '', selfClosing] = match;
        const parent = stack[stack.length - 1]!;
        if (closing === '/') {
            if (stack.length > 1 && parent.name === name) {
                stack.pop();
            }
            continue;
        }
        const attributes: Record<string, string> = {};
        for (const attribute of attributeText.matchAll(ATTRIBUTE)) {
            attributes[attribute[1]!] = decodeEntities(attribute[2] ?? attribute[3] ?? '');
        }
        const element: XmlElement = { name, attributes, children: [] };
        parent.children.push(element);
        if (selfClosing !== '/') {
            stack.push(element);
        }
    }
    return root;
}

function childrenOf(element: XmlElement, name: string): XmlElement[] {
    return element.children.filter((child) => child.name === name);
}

function childOf(element: XmlElement, name: string): XmlElement | undefined {
    return element.children.find((child) => child.name === name);
}

function descendantsOf(element: XmlElement, name: string): XmlElement[] {
    return element.children.flatMap((child) => [...(child.name === name ? [child] : []), ...descendantsOf(child, name)]);
}

/* `<option name="…" value="…"/>`, the way most run configuration types store their fields. */
function optionOf(element: XmlElement, name: string): string | undefined {
    return childrenOf(element, 'option').find((option) => option.attributes.name === name)?.attributes.value;
}

function filled(value: string | undefined): value is string {
    return value !== undefined && value !== '';
}

function titleOf(name: string): string {
    return name.charAt(0).toUpperCase() + name.slice(1);
}

export function kindOfScript(name: string): LaunchConfigKind {
    return SERVICE_NAME.test(name) ? 'service' : 'task';
}

/* A configuration that needs what an import does not have, named by the message. */
export class Unsupported extends Error {}

class PathScope {
    /* A path in the launch points outside the project, so it cannot travel with it. */
    outside = false;

    private readonly folder: string;
    private readonly projectDir: string;
    private readonly cwd: string;
    private readonly paths: DetectPaths;
    private readonly home: string | null;

    constructor({ folder, projectDir, paths, home }: RunFileContext, cwd: string = projectDir) {
        this.folder = folder;
        this.projectDir = projectDir;
        this.cwd = cwd;
        this.paths = paths;
        this.home = home;
    }

    /* The macros a run configuration writes paths with, as absolute paths. */
    expand(value: string): string {
        return value.replaceAll('$PROJECT_DIR$', this.projectDir).replaceAll('$USER_HOME$', () => {
            if (this.home === null) {
                throw new Unsupported('$USER_HOME$');
            }
            return this.home;
        });
    }

    /* A path as the command writes it: relative to where it runs, or absolute once it leaves the project. */
    path(value: string): string {
        const { paths } = this;
        const absolute = paths.resolve(this.cwd, this.expand(value));
        if (!paths.within(this.folder, absolute)) {
            this.outside = true;
            return absolute;
        }
        return portable(paths.relative(this.cwd, absolute), paths.sep) || '.';
    }

    /* The program a command starts with: a bare name would be looked up on the PATH instead of in the working folder. */
    program(value: string): string {
        const path = this.path(value);
        return path.includes('/') ? path : `./${path}`;
    }

    /* An environment value or an inline script, whose paths stay absolute, so one that names a path stays on this machine. */
    text(value: string): string {
        const expanded = this.expand(value);
        this.outside ||= expanded !== value;
        return expanded;
    }

    line(value: string): string {
        return value
            .replace(/\$(PROJECT_DIR|USER_HOME)\$([^\s"'=]*)/g, (whole) => this.path(whole))
            .trim()
            .replace(/\s+/g, ' ');
    }
}

interface RunFileContext {
    paths: DetectPaths;
    home: string | null;
    folder: string;
    projectDir: string;
}

export type Built = { launch: LaunchConfig; detail: string; outside: boolean; unsupported?: string };

function envOf(configuration: XmlElement, scope: PathScope): LaunchConfigEnv | undefined {
    const envs = childOf(configuration, 'envs');
    if (envs === undefined) {
        return undefined;
    }
    const entries = childrenOf(envs, 'env').flatMap((env) =>
        env.attributes.name === undefined ? [] : [[env.attributes.name, scope.text(env.attributes.value ?? '')] as const]
    );
    return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function phpServer(configuration: XmlElement, context: RunFileContext): Built {
    const attributes = configuration.attributes;
    const scope = new PathScope(context);
    const host = filled(attributes.host) ? attributes.host : 'localhost';
    const port = filled(attributes.port) ? attributes.port : '80';
    const parameters = scope.line(childOf(configuration, 'CommandLine')?.attributes.parameters ?? '');
    // PHP reads its -d flags only before -S; after it they are arguments to the router.
    const parts = ['php', ...(parameters === '' ? [] : [parameters]), '-S', `${host}:${port}`];
    if (filled(attributes.document_root)) {
        parts.push('-t', shellQuote(scope.path(attributes.document_root)));
    }
    if (attributes.use_router_script === 'true' && filled(attributes.router_script)) {
        parts.push(shellQuote(scope.path(attributes.router_script)));
    }
    const address = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    return {
        launch: {
            id: '',
            name: attributes.name ?? 'PHP server',
            kind: 'service',
            command: parts.join(' '),
            url: `http://${address}:${port}`,
            env: envOf(configuration, scope)
        },
        detail: attributes.factoryName ?? 'PHP Built-in Web Server',
        outside: scope.outside
    };
}

function pestTests(configuration: XmlElement, context: RunFileContext): Built {
    const runner = childOf(configuration, 'PestRunner')?.attributes ?? {};
    const scope = new PathScope(context);
    const parts = ['vendor/bin/pest'];
    if (runner.parallel_testing_enabled === 'true') {
        parts.push('--parallel');
    }
    const target = filled(runner.file) ? runner.file : runner.directory;
    if (filled(target)) {
        parts.push(shellQuote(scope.path(target)));
    }
    if (filled(runner.method)) {
        parts.push('--filter', shellQuote(runner.method));
    }
    return {
        launch: { id: '', name: configuration.attributes.name ?? 'Tests', kind: 'task', command: parts.join(' '), env: envOf(configuration, scope) },
        detail: runner.parallel_testing_enabled === 'true' ? 'Pest, parallel' : 'Pest',
        outside: scope.outside
    };
}

function npmScript(configuration: XmlElement, context: RunFileContext): Built {
    const { paths } = context;
    const scope = new PathScope(context);
    const packageJson = childOf(configuration, 'package-json')?.attributes.value;
    const cwd = packageJson === undefined ? context.projectDir : paths.dirname(paths.resolve(context.projectDir, scope.expand(packageJson)));
    const inCwd = new PathScope(context, cwd);
    const command = childOf(configuration, 'command')?.attributes.value ?? 'run';
    const scripts = descendantsOf(configuration, 'script').flatMap((script) => script.attributes.value ?? []);
    const argumentsLine = inCwd.line(childOf(configuration, 'arguments')?.attributes.value ?? '');
    const parts = ['npm', command, ...scripts.map(shellQuote), ...(argumentsLine === '' ? [] : ['--', argumentsLine])];
    return {
        launch: {
            id: '',
            name: configuration.attributes.name ?? scripts.join(' '),
            kind: kindOfScript(scripts[0] ?? command),
            cwd,
            command: parts.join(' '),
            env: envOf(configuration, inCwd)
        },
        detail: configuration.attributes.factoryName ?? 'npm',
        outside: !paths.within(context.folder, cwd) || inCwd.outside
    };
}

function shellScript(configuration: XmlElement, context: RunFileContext): Built {
    const { paths } = context;
    const scope = new PathScope(context);
    const workingDirectory = optionOf(configuration, 'SCRIPT_WORKING_DIRECTORY');
    const scriptPath = optionOf(configuration, 'SCRIPT_PATH') ?? '';
    const cwd =
        optionOf(configuration, 'INDEPENDENT_SCRIPT_WORKING_DIRECTORY') === 'true' && filled(workingDirectory)
            ? paths.resolve(context.projectDir, scope.expand(workingDirectory))
            : scriptPath === ''
              ? context.projectDir
              : paths.dirname(paths.resolve(context.projectDir, scope.expand(scriptPath)));
    const inCwd = new PathScope(context, cwd);
    let command: string;
    if (optionOf(configuration, 'EXECUTE_SCRIPT_FILE') === 'false') {
        command = inCwd.text(optionOf(configuration, 'SCRIPT_TEXT') ?? '').trim();
    } else {
        const interpreter = optionOf(configuration, 'INTERPRETER_PATH') ?? '';
        const interpreterOptions = inCwd.line(optionOf(configuration, 'INTERPRETER_OPTIONS') ?? '');
        const scriptOptions = inCwd.line(optionOf(configuration, 'SCRIPT_OPTIONS') ?? '');
        const script = scriptPath === '' ? '' : shellQuote(interpreter === '' ? inCwd.program(scriptPath) : inCwd.path(scriptPath));
        command = [interpreter.startsWith('$') ? shellQuote(inCwd.program(interpreter)) : interpreter, interpreterOptions, script, scriptOptions]
            .filter((part) => part !== '')
            .join(' ');
    }
    return {
        launch: { id: '', name: configuration.attributes.name ?? 'Script', kind: 'task', cwd, command, env: envOf(configuration, inCwd) },
        detail: configuration.attributes.factoryName ?? 'Shell Script',
        outside: !paths.within(context.folder, cwd) || inCwd.outside
    };
}

const RUN_TYPES: Record<string, (configuration: XmlElement, context: RunFileContext) => Built> = {
    PhpBuiltInWebServerConfigurationType: phpServer,
    PestRunConfigurationType: pestTests,
    'js.build_tools.npm': npmScript,
    ShConfigurationType: shellScript
};

/* Every configuration in one file; a type the import cannot read comes back with the reason. */
function readRunFile(text: string, context: RunFileContext): Built[] {
    return descendantsOf(parseXml(text), 'configuration')
        .filter((configuration) => configuration.attributes.default !== 'true' && configuration.attributes.type !== undefined)
        .map((configuration) => {
            const type = configuration.attributes.type!;
            const read = RUN_TYPES[type];
            const described = configuration.attributes.factoryName ?? type;
            if (read !== undefined) {
                try {
                    return read(configuration, context);
                } catch (e) {
                    if (e instanceof Unsupported) {
                        return unsupported(configuration.attributes.name ?? described, described, e.message);
                    }
                    throw e;
                }
            }
            return unsupported(configuration.attributes.name ?? described, described, described);
        });
}

/* A configuration the import cannot read, offered by name with the reason. */
export function unsupported(name: string, detail: string, reason: string): Built {
    return { launch: { id: '', name, kind: 'task' }, detail, outside: false, unsupported: reason };
}

/* A path relative to the project folder with forward slashes, the form a project file holds on every machine. */
export function portable(path: string, separator: string = machinePath.sep): string {
    return path.split(separator).join('/');
}

/* The package manager of a folder by its lockfile, looked for up to the project folder for a workspace. */
async function packageRunner(disk: DetectDisk, folder: string, cwd: string): Promise<string> {
    const { paths } = disk;
    for (let at = cwd; ; at = paths.dirname(at)) {
        if ((await disk.exists(paths.join(at, 'bun.lock'))) || (await disk.exists(paths.join(at, 'bun.lockb')))) {
            return 'bun run';
        }
        if (await disk.exists(paths.join(at, 'pnpm-lock.yaml'))) {
            return 'pnpm run';
        }
        if (await disk.exists(paths.join(at, 'yarn.lock'))) {
            return 'yarn';
        }
        if (at === folder || !paths.within(folder, at) || paths.dirname(at) === at) {
            return 'npm run';
        }
    }
}

/* The address a dev server script answers on, when the tool says it without reading its config. */
function scriptAddress(script: string): string | undefined {
    const port = /--port[= ](\d+)/.exec(script)?.[1];
    if (/^vite preview\b/.test(script)) {
        return `http://localhost:${port ?? '4173'}`;
    }
    if (/^vite( |$)(?!build)/.test(script)) {
        return `http://localhost:${port ?? '5173'}`;
    }
    if (/^next (dev|start)\b/.test(script)) {
        return `http://localhost:${port ?? /\s-p\s*(\d+)/.exec(script)?.[1] ?? '3000'}`;
    }
    return port === undefined ? undefined : `http://localhost:${port}`;
}

async function readJson(disk: DetectDisk, path: string): Promise<Record<string, unknown> | null> {
    try {
        const text = await disk.text(path);
        if (text === null) {
            return null;
        }
        const value: unknown = JSON.parse(text);
        return isRecord(value) ? value : null;
    } catch {
        return null;
    }
}

function scriptsOf(manifest: Record<string, unknown> | null): [string, string][] {
    const scripts = manifest?.scripts;
    if (!isRecord(scripts)) {
        return [];
    }
    return Object.entries(scripts).flatMap(([name, value]) => (typeof value === 'string' ? [[name, value] as [string, string]] : []));
}

async function packageScripts(disk: DetectDisk, folder: string, directory: string): Promise<Built[]> {
    const { paths } = disk;
    const scripts = scriptsOf(await readJson(disk, paths.join(directory, 'package.json')));
    if (scripts.length === 0) {
        return [];
    }
    const names = new Set(scripts.map(([name]) => name));
    const runner = await packageRunner(disk, folder, directory);
    // `prebuild` and `postbuild` run with `build`, so they are no launch of their own.
    const hook = (name: string): boolean =>
        LIFECYCLE_SCRIPTS.has(name) || ((name.startsWith('pre') || name.startsWith('post')) && names.has(name.replace(/^(pre|post)/, '')));
    return scripts
        .filter(([name]) => !hook(name))
        .map(([name, script]) => {
            const kind = kindOfScript(name);
            const url = kind === 'service' ? scriptAddress(script) : undefined;
            return {
                launch: {
                    id: '',
                    name: titleOf(name),
                    kind,
                    cwd: directory,
                    command: `${runner} ${shellQuote(name)}`,
                    ...(url === undefined ? {} : { url })
                },
                detail: name,
                outside: false
            };
        });
}

/*
 * A Flutter app runs on the web inside Ruimte as a service its browser node shows, and on a device as a
 * task its device node shows. Ruimte suggests the web run rather than rewriting a person's command,
 * which would break the approval that command has.
 */
async function flutterRuns(disk: DetectDisk, directory: string): Promise<Built[]> {
    const { paths } = disk;
    if (!(await disk.exists(paths.join(directory, 'pubspec.yaml')))) {
        return [];
    }
    return [
        {
            launch: {
                id: '',
                name: 'Flutter web',
                kind: 'service',
                cwd: directory,
                command: 'flutter run -d web-server --web-port 8080',
                url: 'http://localhost:8080'
            },
            detail: 'flutter run -d web-server',
            outside: false
        },
        { launch: { id: '', name: 'Flutter', kind: 'task', cwd: directory, command: 'flutter run' }, detail: 'flutter run', outside: false }
    ];
}

async function composerScripts(disk: DetectDisk, directory: string): Promise<Built[]> {
    const { paths } = disk;
    return (
        scriptsOf(await readJson(disk, paths.join(directory, 'composer.json')))
            // Composer's own events (`post-install-cmd`, `pre-autoload-dump`) run by themselves.
            .filter(([name]) => !/^(pre|post)-/.test(name))
            .map(([name]) => ({
                launch: {
                    id: '',
                    name: titleOf(name),
                    kind: kindOfScript(name),
                    cwd: directory,
                    command: `composer run ${shellQuote(name)}`
                },
                detail: name,
                outside: false
            }))
    );
}

/* The run configuration files under a directory, not descending into another root that is walked on its own. */
async function runFilesUnder(disk: DetectDisk, root: string, roots: ReadonlySet<string>, budget: { directories: number }): Promise<string[]> {
    const { paths } = disk;
    const found: string[] = [];
    const walk = async (directory: string, depth: number): Promise<void> => {
        if (budget.directories <= 0) {
            return;
        }
        budget.directories--;
        const entries = await disk.entries(directory);
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            const path = paths.join(directory, entry.name);
            if (entry.file && (entry.name.endsWith('.run.xml') || (paths.basename(directory) === 'runConfigurations' && entry.name.endsWith('.xml')))) {
                found.push(path);
            } else if (entry.directory && depth > 0 && walksInto(entry.name) && !roots.has(path)) {
                await walk(path, depth - 1);
            }
        }
    };
    await walk(root, RUN_FILE_DEPTH);
    return found;
}

/* What `$PROJECT_DIR$` stands for: the folder that holds the settings the file belongs to, else its checkout. */
async function projectDirOf(disk: DetectDisk, file: string, root: string): Promise<string> {
    const { paths } = disk;
    for (let at = paths.dirname(file); paths.within(root, at); at = paths.dirname(at)) {
        if (await disk.exists(paths.join(at, '.idea'))) {
            return at;
        }
        if (at === root) {
            break;
        }
    }
    return root;
}

/*
 * Suggestions from the project folder and each checkout in it. Ids are unique among the suggestions;
 * the client makes them unique against the launches the project already has. A source newer than the
 * client that asks only answers when `sources` names it, since a client validates every reply whole.
 */
export async function detectLaunches(
    folder: string,
    checkouts: readonly string[],
    options: { sources?: readonly string[]; disk?: DetectDisk } = {}
): Promise<LaunchSuggestion[]> {
    const disk = options.disk ?? MACHINE_DISK;
    const { paths } = disk;
    const roots = [folder, ...checkouts.filter((path) => path !== folder && paths.within(folder, path))];
    const rootSet = new Set(roots);
    const budget = { directories: MAX_DIRECTORIES };
    const found: { built: Built; source: LaunchSuggestion['source']; path: string }[] = [];
    for (const root of roots) {
        for (const file of await runFilesUnder(disk, root, rootSet, budget)) {
            const text = await disk.text(file);
            if (text === null) {
                continue;
            }
            const context = { paths, home: disk.home, folder, projectDir: await projectDirOf(disk, file, root) };
            for (const built of readRunFile(text, context)) {
                found.push({ built: { ...built, launch: { cwd: context.projectDir, ...built.launch } }, source: 'run-xml', path: file });
            }
        }
        if (options.sources?.includes('vscode-launch')) {
            const launchFile = paths.join(root, '.vscode', 'launch.json');
            const text = await disk.text(launchFile);
            for (const built of text === null ? [] : readVscodeLaunch(text, root, folder, disk)) {
                found.push({ built, source: 'vscode-launch', path: launchFile });
            }
        }
        if (options.sources?.includes('pubspec-yaml')) {
            for (const built of await flutterRuns(disk, root)) {
                found.push({ built, source: 'pubspec-yaml', path: paths.join(root, 'pubspec.yaml') });
            }
        }
        for (const built of await composerScripts(disk, root)) {
            found.push({ built, source: 'composer-json', path: paths.join(root, 'composer.json') });
        }
        for (const built of await packageScripts(disk, folder, root)) {
            found.push({ built, source: 'package-json', path: paths.join(root, 'package.json') });
        }
    }
    const taken = new Set<string>();
    return found.slice(0, MAX_SUGGESTIONS).map(({ built, source, path }) => {
        const id = freeSlug(built.launch.name, 'launch', taken);
        taken.add(id);
        const cwd = built.launch.cwd === undefined ? undefined : portable(paths.relative(folder, built.launch.cwd), paths.sep);
        const launch: LaunchConfig = { ...built.launch, id };
        if (cwd === undefined || cwd === '') {
            delete launch.cwd;
        } else {
            launch.cwd = paths.within(folder, built.launch.cwd!) ? cwd : built.launch.cwd;
        }
        if (launch.env === undefined) {
            delete launch.env;
        }
        return {
            launch,
            source,
            path: portable(paths.relative(folder, path), paths.sep),
            detail: built.detail,
            private: built.outside,
            ...(built.unsupported === undefined ? {} : { unsupported: built.unsupported })
        };
    });
}
