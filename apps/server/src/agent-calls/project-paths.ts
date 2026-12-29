import { constants, lstat, open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { ToolRefusal } from '@adecore/agents/context';
import { isWithin } from '@adecore/utils/path';
import { designNodeChats, isCanvasView, isChatHostView, isDesignView, type ProjectContent } from '@ruimte/contracts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { readAll, type ProjectFs } from '../disk/project-fs.ts';
import { realOrNull } from '../disk/real-path.ts';
import { findAt, insidePlaceAt, isGone, liesIn, namedInside, type Found } from '../fs/inside-lookup.ts';
import { InsideError, type InsidePlace } from '../fs/inside-place.ts';
import type { HiddenAgentStore } from '../projects/hidden-agents.ts';

/*
 * A path that passed: as it was asked, where it really is and what stands there. `shared` is where it really is by the
 * folder it lies in as the project spells that one, which is how an environment that shows the folder knows it. `inside`
 * when the machine does not have it.
 */
interface Checked extends Found {
    resolved: string;
    shared: string;
    inside: InsidePlace | null;
}

// A prompt or a result larger than this is none, and one from inside an environment crosses its file guest whole.
const MAX_INSIDE_TEXT_BYTES = 4 * 1024 * 1024;

interface InsideRule {
    flag: string;
    /* The code a path that is not there answers with; each flag has one of its own, since that is what a script branches on. */
    badCode: string;
    outsideCode: string;
}

/*
 * How a refusal names a path that lies outside: a link also by where it leads, since the link itself may
 * sit inside. Only a link at the end, so a system one above it (`/var` on macOS) adds no noise.
 */
export async function outsidePath(resolved: string, real: string): Promise<string> {
    const link = await lstat(resolved).then(
        (info) => info.isSymbolicLink(),
        () => false
    );

    return link ? `${resolved} leads to ${real}, which is` : `${resolved} is`;
}

/*
 * The real path of what the handle has open, read off the descriptor, so a link swapped in after the
 * open changes nothing. Windows has no `/dev/fd`: there the named path must still be the open file.
 */
export async function openedPath(handle: FileHandle, resolved: string): Promise<string | null> {
    if (process.platform !== 'win32') {
        return realOrNull(`/dev/fd/${handle.fd}`);
    }

    const real = await realOrNull(resolved);

    if (real === null) {
        return null;
    }

    const [opened, named] = await Promise.all([handle.stat(), stat(real)]);

    return opened.dev === named.dev && opened.ino === named.ino ? real : null;
}

/*
 * The folders a tool may hand to a node or read a file from: the project folder and the worktrees
 * of its repository. An agent must not reach outside the project the person opened it in. Compared
 * on real paths, so neither a symlink inside the folder nor `/tmp` against `/private/tmp` decides it.
 */
async function checkInsideProject(
    folder: string,
    rule: InsideRule,
    path: string,
    worktreePaths: (folder: string) => Promise<string[]>,
    also: readonly string[] = []
): Promise<Checked> {
    const check = (resolved: string): Promise<Checked> =>
        readInsideOnly(resolved) === null ? checkOnMachine(folder, rule, resolved, worktreePaths, also) : checkOnlyInside(folder, rule, resolved);

    try {
        return await check(resolve(folder, path));
    } catch (e) {
        // An agent inside an environment names a file by its path there.
        const named = namedInside(folder, path);

        if (named.kind === 'not-ready') {
            throw notReady(named.reason);
        }
        if (named.kind === 'here' || named.path === null) {
            throw e;
        }

        return await check(named.path).catch((inside: unknown) => {
            // The answer to the path as given is the one it can act on, but not where the environment gave no answer.
            throw inside instanceof ToolRefusal && (inside.code === rule.badCode || inside.code === rule.outsideCode) ? e : inside;
        });
    }
}

function notReady(reason: string): ToolRefusal {
    return new ToolRefusal('environment-not-ready', reason);
}

function notThere(rule: InsideRule, resolved: string): ToolRefusal {
    return new ToolRefusal(rule.badCode, `${resolved} is not there; ${rule.flag} is resolved against the project folder unless it is absolute`);
}

/* A path that exists only inside the environment the project runs in, held to that project's own folders there. */
async function checkOnlyInside(folder: string, rule: InsideRule, resolved: string): Promise<Checked & { inside: InsidePlace }> {
    const refused = (e: unknown): never => {
        throw e instanceof InsideError ? new ToolRefusal(e.code === 'outside-project' ? rule.outsideCode : e.code, e.message) : e;
    };
    const place = await insidePlaceAt(resolved).catch(refused);

    if (place === null || resolve(place.folder) !== resolve(folder)) {
        throw new ToolRefusal(rule.outsideCode, `${resolved} is inside the environment of another project than the one in ${folder}`);
    }

    const found = await findAt(resolved).catch(refused);

    if (found === null) {
        throw notThere(rule, resolved);
    }

    return { ...found, resolved, shared: found.real, inside: place };
}

async function checkOnMachine(
    folder: string,
    rule: InsideRule,
    resolved: string,
    worktreePaths: (folder: string) => Promise<string[]>,
    also: readonly string[]
): Promise<Checked> {
    const found = await findAt(resolved);
    if (found === null) {
        throw notThere(rule, resolved);
    }
    const { real } = found;
    const realFolder = await realOrNull(folder);
    if (realFolder !== null && isWithin(realFolder, real)) {
        return { ...found, resolved, shared: join(folder, relative(realFolder, real)), inside: null };
    }
    const paths = await worktreePaths(folder);
    const roots = await Promise.all([...paths, ...also].map(async (root) => ({ root, realRoot: await realOrNull(root) })));
    const holding = roots.find(({ realRoot }) => realRoot !== null && isWithin(realRoot, real));
    if (holding === undefined || holding.realRoot === null) {
        // The paths as git has them, not the real ones the comparison ran on: those are what a caller can type back.
        throw new ToolRefusal(
            rule.outsideCode,
            `${await outsidePath(resolved, real)} outside ${folder}${also.length > 0 ? ', the other folders below' : ''} and the worktrees of its repository`,
            [
                `folder\t${folder}`,
                ...paths.filter((candidate) => candidate !== folder).map((candidate) => `worktree\t${candidate}`),
                ...also.map((candidate) => `also\t${candidate}`)
            ]
        );
    }
    return { ...found, resolved, shared: join(holding.root, relative(holding.realRoot, real)), inside: null };
}

const CWD_RULE: InsideRule = { flag: 'cwd', badCode: 'bad-cwd', outsideCode: 'cwd-outside-project' };
const PROMPT_FILE_RULE: InsideRule = { flag: 'promptFile', badCode: 'bad-prompt-file', outsideCode: 'prompt-file-outside-project' };
const RESULT_FILE_RULE: InsideRule = { flag: 'resultFile', badCode: 'bad-result-file', outsideCode: 'result-file-outside-project' };
const FILE_RULE: InsideRule = { flag: 'the path', badCode: 'bad-path', outsideCode: 'path-outside-project' };
const DEVICE_PATH_RULE: InsideRule = { flag: 'path', badCode: 'device-path-refused', outsideCode: 'device-path-refused' };

export async function checkCwd(folder: string, cwd: string, worktreePaths: (folder: string) => Promise<string[]>): Promise<string> {
    const { resolved, real, stat, inside } = await checkInsideProject(folder, CWD_RULE, cwd, worktreePaths);
    if (stat.kind !== 'directory') {
        throw new ToolRefusal('bad-cwd', `${resolved} is not a folder; cwd is resolved against the project folder unless it is absolute`);
    }
    // Whether a folder holds work of another machine is asked by its path alone, and the machine cannot follow a link inside.
    return inside === null ? resolved : real;
}

/*
 * The folder stored for a caller wherever it stands: on a canvas, as a view of its own, as a further chat of a design
 * or hidden behind the chat that opened it. Undefined for one that works in the project folder.
 */
export function storedCwd(content: ProjectContent | null, caller: string, hiddenAgents: Pick<HiddenAgentStore, 'get'> | undefined): string | undefined {
    for (const view of content?.views ?? []) {
        const nodes = isCanvasView(view) ? view.nodes : [];
        const laterChats = (isDesignView(view) ? [view] : nodes).flatMap(designNodeChats);
        const own = view.id === caller && (view.kind === 'terminal' || isChatHostView(view)) ? view.node : undefined;
        const found = own ?? nodes.find((node) => node.id === caller) ?? laterChats.find((chat) => chat.id === caller)?.node;

        if (found !== undefined) {
            return found.cwd;
        }
    }

    return hiddenAgents?.get(caller)?.node.cwd;
}

interface StartCwdDeps {
    /* Whether an agent made this node, which is what put its cwd through `checkCwd` in the first place. */
    madeByAgent(nodeId: string): boolean;
    /* The folder of the project that places the node; null when no project this machine knows does. */
    folderOf(nodeId: string): string | null;
    worktreePaths(folder: string): Promise<string[]>;
    /* Makes the environment the node starts in ready, whose files the check may need; a failure is told by what needs it. */
    ready(nodeId: string): Promise<void>;
}

/*
 * The cwd check again, at every start of a node an agent made. The tool checked a path that may be
 * a symlink, which anyone who can write in the folder can point elsewhere before a start, so only
 * the check right before the shell or the CLI spawns counts.
 */
export function startCwdGuard(deps: StartCwdDeps) {
    return async (nodeId: string, cwd: string): Promise<void> => {
        if (!deps.madeByAgent(nodeId)) {
            return;
        }
        const folder = deps.folderOf(nodeId);
        if (folder === null) {
            throw new ToolRefusal(CWD_RULE.outsideCode, `${nodeId} is in no project this machine knows, so ${cwd} cannot be held against its folder`);
        }
        await deps.ready(nodeId);
        // A stored folder was put through the tool's check once; one that is gone now is no path to fix, such as a removed worktree.
        const resolved = resolve(folder, cwd);
        if (await isGone(resolved)) {
            throw new ToolRefusal(
                CWD_RULE.badCode,
                `The folder ${resolved} is gone, so nothing can start in it until it is back or the chat moves to another folder`
            );
        }
        await checkCwd(folder, cwd, deps.worktreePaths);
    };
}

async function insideFile(rule: InsideRule, folder: string, path: string, worktreePaths: (folder: string) => Promise<string[]>): Promise<Checked> {
    const inside = await checkInsideProject(folder, rule, path, worktreePaths);
    if (inside.stat.kind !== 'file') {
        throw new ToolRefusal(rule.badCode, `${inside.resolved} is not a file; ${rule.flag} is resolved against the project folder unless it is absolute`);
    }
    return inside;
}

/*
 * The text of a file on this machine that passed as `real`. A process that writes in the project can put a link in its way
 * after the check, so what is read is the file that was opened, and only when that is still the one that passed.
 */
async function readChecked(rule: InsideRule, resolved: string, real: string): Promise<string> {
    // Nonblocking, so a fifo planted under the name opens without waiting for a writer, and is then refused.
    const handle = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null);

    try {
        if (handle === null || !(await handle.stat()).isFile() || (await openedPath(handle, real)) !== real) {
            throw new ToolRefusal(rule.badCode, `${resolved} changed while it was read; try again`);
        }

        return await handle.readFile('utf8');
    } finally {
        await handle?.close();
    }
}

async function readInsideFile(rule: InsideRule, folder: string, path: string, worktreePaths: (folder: string) => Promise<string[]>): Promise<string> {
    const { resolved, real, inside } = await insideFile(rule, folder, path, worktreePaths);

    return inside === null ? await readChecked(rule, resolved, real) : new TextDecoder().decode(await readAll(inside.fs, real, MAX_INSIDE_TEXT_BYTES));
}

/* A file of the project or of a worktree of it, as the path a caller gave resolves; a link that leads out of them is refused. */
export async function checkInsideFile(folder: string, path: string, worktreePaths: (folder: string) => Promise<string[]>): Promise<string> {
    return (await insideFile(FILE_RULE, folder, path, worktreePaths)).resolved;
}

/* A file that exists only inside the environment the project in `folder` runs in, with the file system to read it from. */
export async function checkInsideOnlyFile(folder: string, path: string): Promise<{ real: string; size: number; fs: ProjectFs }> {
    const { real, stat, inside } = await checkOnlyInside(folder, FILE_RULE, resolve(path));
    if (stat.kind !== 'file') {
        throw new ToolRefusal(FILE_RULE.badCode, `${path} is not a file`);
    }
    return { real, size: stat.size, fs: inside.fs };
}

// An app bundle has many files, but never this many.
const MAX_BUNDLE_ENTRIES = 20_000;

/* A path an agent hands a device, with every link in it followed. */
export interface DevicePath {
    /* Where it really is, for a program of this machine. */
    real: string;
    /* The same by the project's own spelling of its folders, for a program inside an environment that shows them. */
    shared: string;
    /* The files to read it from when it exists only inside an environment; null for one this machine has. */
    inside: ProjectFs | null;
}

/*
 * A file or an app bundle an agent hands a device, inside the project folder, its worktrees or the folders
 * in `also`, as its real path so a link swapped in after the check leads nowhere new. A bundle is a folder,
 * and the device copies the links in it along, so a link in it must stay inside too.
 */
export async function checkDevicePath(
    folder: string,
    path: string,
    worktreePaths: (folder: string) => Promise<string[]>,
    also: readonly string[] = []
): Promise<DevicePath> {
    const { real, shared, stat, inside } = await checkInsideProject(folder, DEVICE_PATH_RULE, path, worktreePaths, also);
    const checked: DevicePath = { real, shared, inside: inside?.fs ?? null };
    if (stat.kind !== 'directory') {
        return checked;
    }
    if (inside !== null) {
        await checkLinksInside(folder, inside.fs, real);
        return checked;
    }
    for (const name of await readdir(real, { recursive: true })) {
        const inner = join(real, name);
        if ((await lstat(inner)).isSymbolicLink()) {
            await checkInsideProject(folder, DEVICE_PATH_RULE, inner, worktreePaths, also);
        }
    }
    return checked;
}

async function checkLinksInside(folder: string, fs: ProjectFs, bundle: string): Promise<void> {
    const folders = [bundle];
    let seen = 0;
    for (let current = folders.pop(); current !== undefined; current = folders.pop()) {
        // A device inside reads the whole bundle, so a name nobody here can spell fails the check rather than going by it.
        const entries = await fs.names(current, { whole: true });
        seen += entries.length;
        if (seen > MAX_BUNDLE_ENTRIES) {
            throw new ToolRefusal(DEVICE_PATH_RULE.badCode, `${bundle} holds too many files to hand to a device`);
        }
        for (const entry of entries) {
            const path = fs.path.join(current, entry.name);
            if (entry.kind === 'directory') {
                folders.push(path);
            } else if (entry.kind === 'symlink') {
                await checkOnlyInside(folder, DEVICE_PATH_RULE, path);
            }
        }
    }
}

export function readPromptFile(folder: string, path: string, worktreePaths: (folder: string) => Promise<string[]>): Promise<string> {
    return readInsideFile(PROMPT_FILE_RULE, folder, path, worktreePaths);
}

export function readResultFile(folder: string, path: string, worktreePaths: (folder: string) => Promise<string[]>): Promise<string> {
    return readInsideFile(RESULT_FILE_RULE, folder, path, worktreePaths);
}

/*
 * A file a node points at. Unlike a cwd this one may sit outside the project: a person drags a file
 * onto the canvas from anywhere, and the node then keeps the absolute path. An agent inside an environment
 * means the file it sees there, never the one this machine has under that path outside the project.
 */
export async function checkPath(folder: string, path: string, worktreePaths: (folder: string) => Promise<string[]>): Promise<string> {
    const asked = resolve(folder, path);
    const named = namedInside(folder, path);
    const isAsked = named.kind === 'here' || (await liesIn([folder], asked)) || (await liesIn(await worktreePaths(folder), asked));

    if (!isAsked && named.kind === 'not-ready') {
        throw notReady(named.reason);
    }

    const candidate = isAsked || named.kind !== 'inside' ? asked : named.path;

    if (candidate !== null && (await fileAt(folder, candidate))) {
        return candidate;
    }

    throw new ToolRefusal('bad-path', `${asked} is not a file; path is resolved against the project folder unless it is absolute`);
}

async function fileAt(folder: string, path: string): Promise<boolean> {
    if (readInsideOnly(path) === null) {
        return (await findAt(path).catch(() => null))?.stat.kind === 'file';
    }

    try {
        return (await checkOnlyInside(folder, FILE_RULE, path)).stat.kind === 'file';
    } catch (e) {
        if (e instanceof ToolRefusal && (e.code === FILE_RULE.badCode || e.code === FILE_RULE.outsideCode)) {
            return false;
        }

        throw e;
    }
}
