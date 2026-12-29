import { lstat, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ToolRefusal } from '@adecore/agents/context';
import { isWithin } from '@adecore/utils/path';
import { designNodeChats, isCanvasView, isChatHostView, isDesignView, type ProjectContent } from '@ruimte/contracts';
import { hostFs, readAll, type FsKind, type ProjectFs } from '../disk/project-fs.ts';
import { realOrNull } from '../disk/real-path.ts';
import { insideWorktreeRootsOf, type WorktreeRootOf } from '../environments/location.ts';
import type { HiddenAgentStore } from '../projects/hidden-agents.ts';

// A prompt or result file larger than this is no prompt; read inside an environment it would cross the guest whole.
const MAX_INSIDE_TEXT_BYTES = 4 * 1024 * 1024;

/*
 * The few path operations the checks below take, on the file system the project lives on: the machine's own disk,
 * with the calls they always made, or an environment's through its port, POSIX on every machine. A path inside is
 * never looked up here, since the same path on the machine is another folder.
 */
interface PathOps {
    resolve(...paths: string[]): string;
    real(path: string): Promise<string | null>;
    within(root: string, path: string): boolean;
    kind(path: string): Promise<FsKind | null>;
    isLink(path: string): Promise<boolean>;
    text(path: string): Promise<string>;
}

const MACHINE_OPS: PathOps = {
    resolve: (...paths) => resolve(...paths),
    real: realOrNull,
    within: isWithin,
    kind: async (path) => {
        const info = await stat(path).catch(() => null);
        return info === null ? null : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other';
    },
    isLink: (path) =>
        lstat(path).then(
            (info) => info.isSymbolicLink(),
            () => false
        ),
    text: (path) => Bun.file(path).text()
};

function opsOf(fs: ProjectFs): PathOps {
    if (fs.key === 'machine') {
        return MACHINE_OPS;
    }
    const paths = fs.path;
    return {
        resolve: (...parts) => paths.resolve(...parts),
        real: (path) => fs.realpath(path).catch(() => null),
        within: (root, path) => {
            const rest = paths.relative(root, path);
            return rest !== '..' && !rest.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rest);
        },
        kind: (path) =>
            fs.stat(path).then(
                (info) => info.kind,
                () => null
            ),
        isLink: (path) =>
            fs.lstat(path).then(
                (info) => info.kind === 'symlink',
                () => false
            ),
        text: async (path) => new TextDecoder().decode(await readAll(fs, path, MAX_INSIDE_TEXT_BYTES))
    };
}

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
export async function outsidePath(resolved: string, real: string, fs: ProjectFs = hostFs): Promise<string> {
    const link = await opsOf(fs).isLink(resolved);

    return link ? `${resolved} leads to ${real}, which is` : `${resolved} is`;
}

function lexicallyHeld(ops: PathOps, path: string, roots: readonly string[]): boolean {
    return roots.some((root) => ops.within(ops.resolve(root), path));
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
    also: readonly string[] = [],
    fs: ProjectFs = hostFs
): Promise<{ resolved: string; real: string }> {
    const ops = opsOf(fs);
    const resolved = ops.resolve(folder, path);
    const real = await ops.real(resolved);
    if (real === null && fs.key !== 'machine' && !lexicallyHeld(ops, resolved, [folder, ...(await worktreePaths(folder)), ...also])) {
        // An environment's files reach only the project's own folders, so a path outside them is outside, whether it is there or not.
        throw new ToolRefusal(rule.outsideCode, `${resolved} is outside ${folder} and the worktrees of its repository`);
    }
    if (real === null) {
        throw new ToolRefusal(rule.badCode, `${resolved} is not there; ${rule.flag} is resolved against the project folder unless it is absolute`);
    }
    const realFolder = await ops.real(folder);
    if (realFolder !== null && ops.within(realFolder, real)) {
        return { resolved, real };
    }
    const paths = await worktreePaths(folder);
    const roots = await Promise.all([...paths, ...also].map((root) => ops.real(root)));
    if (!roots.some((root) => root !== null && ops.within(root, real))) {
        // The paths as git has them, not the real ones the comparison ran on: those are what a caller can type back.
        throw new ToolRefusal(
            rule.outsideCode,
            `${await outsidePath(resolved, real, fs)} outside ${folder}${also.length > 0 ? ', the other folders below' : ''} and the worktrees of its repository`,
            [
                `folder\t${folder}`,
                ...paths.filter((candidate) => candidate !== folder).map((candidate) => `worktree\t${candidate}`),
                ...also.map((candidate) => `also\t${candidate}`)
            ]
        );
    }
    return { resolved, real };
}

const CWD_RULE: InsideRule = { flag: 'cwd', badCode: 'bad-cwd', outsideCode: 'cwd-outside-project' };
const PROMPT_FILE_RULE: InsideRule = { flag: 'promptFile', badCode: 'bad-prompt-file', outsideCode: 'prompt-file-outside-project' };
const RESULT_FILE_RULE: InsideRule = { flag: 'resultFile', badCode: 'bad-result-file', outsideCode: 'result-file-outside-project' };
const FILE_RULE: InsideRule = { flag: 'the path', badCode: 'bad-path', outsideCode: 'path-outside-project' };
const DEVICE_PATH_RULE: InsideRule = { flag: 'path', badCode: 'device-path-refused', outsideCode: 'device-path-refused' };

/* `fs` is the file system the project lives on; a project inside an environment is judged there, its git run there by the caller. */
export async function checkCwd(folder: string, cwd: string, worktreePaths: (folder: string) => Promise<string[]>, fs: ProjectFs = hostFs): Promise<string> {
    const { resolved, real } = await checkInsideProject(folder, CWD_RULE, cwd, worktreePaths, [], fs);
    if ((await opsOf(fs).kind(real)) !== 'directory') {
        throw new ToolRefusal('bad-cwd', `${resolved} is not a folder; cwd is resolved against the project folder unless it is absolute`);
    }
    return resolved;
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
    /*
     * For a node whose project lives inside an environment: its path there and that environment's files, whose worktree
     * roots (`insideWorktreeRootsOf`, the repository's too for a project in a subfolder) hold its worktrees. Null for any
     * other; absent on a machine with no environments.
     */
    insideOf?(nodeId: string): { folder: string; fs(): ProjectFs; worktreeRootOf: WorktreeRootOf } | null;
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
        const inside = deps.insideOf?.(nodeId) ?? null;
        if (inside !== null) {
            // A folder on the machine with the same path proves nothing: the cwd is judged inside, against the project's path and its worktree roots there.
            const fs = inside.fs();
            await checkCwd(inside.folder, cwd, (folder) => insideWorktreeRootsOf(fs, folder, inside.worktreeRootOf), fs);
            return;
        }
        const folder = deps.folderOf(nodeId);
        if (folder === null) {
            throw new ToolRefusal(CWD_RULE.outsideCode, `${nodeId} is in no project this machine knows, so ${cwd} cannot be held against its folder`);
        }
        // A stored folder was put through the tool's check once; one that is gone now is no path to fix, such as a removed worktree.
        const resolved = resolve(folder, cwd);
        if ((await realOrNull(resolved)) === null) {
            throw new ToolRefusal(
                CWD_RULE.badCode,
                `The folder ${resolved} is gone, so nothing can start in it until it is back or the chat moves to another folder`
            );
        }
        await checkCwd(folder, cwd, deps.worktreePaths);
    };
}

async function insideFile(
    rule: InsideRule,
    folder: string,
    path: string,
    worktreePaths: (folder: string) => Promise<string[]>,
    fs: ProjectFs
): Promise<{ resolved: string; real: string }> {
    const inside = await checkInsideProject(folder, rule, path, worktreePaths, [], fs);
    if ((await opsOf(fs).kind(inside.real)) !== 'file') {
        throw new ToolRefusal(rule.badCode, `${inside.resolved} is not a file; ${rule.flag} is resolved against the project folder unless it is absolute`);
    }
    return inside;
}

async function readInsideFile(
    rule: InsideRule,
    folder: string,
    path: string,
    worktreePaths: (folder: string) => Promise<string[]>,
    fs: ProjectFs
): Promise<string> {
    return opsOf(fs).text((await insideFile(rule, folder, path, worktreePaths, fs)).real);
}

/* A file of the project or of a worktree of it, as the path a caller gave resolves; a link that leads out of them is refused. */
export async function checkInsideFile(
    folder: string,
    path: string,
    worktreePaths: (folder: string) => Promise<string[]>,
    fs: ProjectFs = hostFs
): Promise<string> {
    return (await insideFile(FILE_RULE, folder, path, worktreePaths, fs)).resolved;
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
    also: readonly string[] = [],
    fs: ProjectFs = hostFs
): Promise<string> {
    if (fs.key !== 'machine') {
        // Inside an environment only the project's folders count, `also` naming folders of the machine. The links in a bundle are held where it
        // is handed on: the copy out refuses them (`devices/inside-files.ts`), a device there takes only those that stay inside (`devices/inside-path-rule.ts`).
        return (await checkInsideProject(folder, DEVICE_PATH_RULE, path, worktreePaths, [], fs)).real;
    }
    const { real } = await checkInsideProject(folder, DEVICE_PATH_RULE, path, worktreePaths, also);
    if (!(await stat(real)).isDirectory()) {
        return real;
    }
    for (const name of await readdir(real, { recursive: true })) {
        const inner = join(real, name);
        if ((await lstat(inner)).isSymbolicLink()) {
            await checkInsideProject(folder, DEVICE_PATH_RULE, inner, worktreePaths, also);
        }
    }
    return real;
}

export function readPromptFile(folder: string, path: string, worktreePaths: (folder: string) => Promise<string[]>, fs: ProjectFs = hostFs): Promise<string> {
    return readInsideFile(PROMPT_FILE_RULE, folder, path, worktreePaths, fs);
}

export function readResultFile(folder: string, path: string, worktreePaths: (folder: string) => Promise<string[]>, fs: ProjectFs = hostFs): Promise<string> {
    return readInsideFile(RESULT_FILE_RULE, folder, path, worktreePaths, fs);
}

/*
 * A file a node points at. Unlike a cwd this one may sit outside the project: a person drags a file
 * onto the canvas from anywhere, and the node then keeps the absolute path.
 */
export async function checkPath(folder: string, path: string, fs: ProjectFs = hostFs): Promise<string> {
    const ops = opsOf(fs);
    const resolved = ops.resolve(folder, path);
    if ((await ops.kind(resolved)) !== 'file') {
        throw new ToolRefusal('bad-path', `${resolved} is not a file; path is resolved against the project folder unless it is absolute`);
    }
    return resolved;
}
