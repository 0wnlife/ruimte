import { ChatUiRefusal, type ChatUiDiffRequest } from '@adecore/agents/chat';
import type { UiLinkResolution, UiLinkTarget } from '@adecore/intelligent-ui/links';
import type { ChatInfo } from '@ruimte/contracts';
import { checkCwd } from '../agent-calls/project-paths.ts';
import type { DatabasePlace } from '../database/agent-databases.ts';
import { nullUnlessInside, RunsInsideError } from '../disk/machine-start.ts';
import { locateFile } from '../fs/locate.ts';
import { cachedRepos } from '../git/repo-cache.ts';
import { git, GitError, toplevel } from '../git/run.ts';
import { UiSourceAccessSchema, type UiSourceAccess } from './ui-access.ts';
import { onUiDisk, uiDiskOf, type UiDisk } from './ui-disk.ts';
import type { UiSourceHosts } from './ui-sources.ts';

async function repositoryOf(disk: UiDisk, directory: string): Promise<string | null> {
    try {
        return await disk.real(await toplevel(directory));
    } catch (e) {
        // Git that cannot run says nothing about the folder, and its reason is what the person reads.
        if (e instanceof ChatUiRefusal) {
            throw e;
        }

        return nullUnlessInside(e);
    }
}

/* The chat's project beside the disk it lives on, the machine's or an environment's. */
type LinkPlace = DatabasePlace & { disk: UiDisk };

/*
 * The change an open Diff shows. The file is placed as its link is, so it lies in a repository of the
 * agent's project; one that names a revision is read from history and needs no change in the working tree.
 */
export async function readUiProjectDiff(host: UiSourceHosts, info: ChatInfo, input: unknown, request: ChatUiDiffRequest): Promise<{ patch: string }> {
    const { from, to } = request;
    const link = await resolveUiProjectLink(host, info, input, { type: 'Diff', path: request.path }, from !== undefined || to !== undefined);

    if (link.state !== 'chip' || link.cwd === undefined || link.relativePath === undefined) {
        throw new ChatUiRefusal(link.code ?? 'target-unavailable', link.reason ?? 'This file has no change to show.');
    }

    const place = host.place(info.chatId);
    if (!place) {
        throw new ChatUiRefusal('access-unavailable', 'This chat has moved to another project.');
    }
    const { cwd, relativePath } = link;

    try {
        const change = await onUiDisk(uiDiskOf(host, place.projectId), () =>
            host.gitDiff(cwd, relativePath, {
                from,
                to,
                staged: link.staged === true,
                ignoreWhitespace: request.whitespace === 'hide'
            })
        );

        if (change.omitted === 'binary') {
            throw new ChatUiRefusal('link-unsupported', 'This file is not text, so its change is not shown here.');
        }

        if (change.omitted !== undefined) {
            throw new ChatUiRefusal('target-unavailable', 'This change is too large to show here.');
        }

        return { patch: change.diff };
    } catch (error) {
        // A revision that is no commit, or a path git places outside the checkout.
        if (error instanceof GitError || error instanceof RunsInsideError) {
            throw new ChatUiRefusal('target-unavailable', error.message);
        }

        throw error;
    }
}

/* `history` places a Diff that reads revisions, which needs no current change of its file. */
export async function resolveUiProjectLink(
    host: UiSourceHosts,
    info: ChatInfo,
    input: unknown,
    target: UiLinkTarget,
    history = false
): Promise<UiLinkResolution> {
    const access = UiSourceAccessSchema.parse(input);
    const found = host.place(info.chatId);
    if (!found || found.projectId !== access.projectId) {
        return { state: 'plain', code: 'access-unavailable', reason: 'This chat has moved to another project.' };
    }
    const place: LinkPlace = { ...found, disk: uiDiskOf(host, found.projectId) };
    return onUiDisk(place.disk, () => resolveIn(host, place, access, target, history));
}

/* The link resolved on the disk of the chat's project, with git there for one that lives inside an environment. */
async function resolveIn(host: UiSourceHosts, place: LinkPlace, access: UiSourceAccess, target: UiLinkTarget, history: boolean): Promise<UiLinkResolution> {
    const { disk } = place;
    if ((await disk.real(place.folder)) !== access.folder) {
        return { state: 'plain', code: 'access-unavailable', reason: 'This chat has moved to another project.' };
    }
    if (target.type === 'Node') {
        const node = host.node(target.id);
        if (!node || node.projectId !== place.projectId) {
            throw new ChatUiRefusal('target-unavailable', 'This node is outside the project or no longer available.');
        }
        if (node.hidden) {
            return { state: 'plain', label: node.title, reason: 'This agent works in the background and has nothing to open.' };
        }
        return { state: 'chip', projectId: place.projectId, target, label: node.title, viewId: node.canvasId ?? undefined };
    }
    const cwd = await checkCwd(place.folder, access.cwd, host.worktreePaths, disk.fs);
    if (!access.roots.some((root) => disk.within(root, cwd))) {
        return { state: 'plain', code: 'access-unavailable', reason: "The agent's working folder is outside the project it wrote this in." };
    }
    if (target.type === 'Commit') {
        return resolveCommit(host, place, access, cwd, target.sha);
    }
    return resolvePath(host, place, access, cwd, target, history);
}

async function resolveCommit(host: UiSourceHosts, place: LinkPlace, access: UiSourceAccess, cwd: string, wanted: string): Promise<UiLinkResolution> {
    // The agent's own repository first, then every other checkout of the project folder (submodules, repositories beside it).
    const candidates = new Set<string>();
    for (const directory of [cwd, ...(await cachedRepos(place.folder)).repos.map((repo) => repo.path)]) {
        const root = await repositoryOf(place.disk, directory);
        if (root !== null && access.roots.some((allowed) => place.disk.within(allowed, root))) {
            candidates.add(root);
        }
    }
    for (const root of candidates) {
        const resolved = await git(['rev-parse', '--verify', '--quiet', `${wanted}^{commit}`], root);
        if (!resolved) {
            continue;
        }
        await checkCwd(place.folder, root, host.worktreePaths, place.disk.fs);
        const sha = resolved.trim();
        const subject = await git(['show', '-s', '--format=%s', sha], root);
        return {
            state: 'chip',
            projectId: place.projectId,
            target: { type: 'Commit', sha },
            cwd: root,
            label: subject?.trim().slice(0, 256) || sha.slice(0, 7)
        };
    }
    throw new ChatUiRefusal('target-unavailable', 'This commit is no longer available.');
}

/* Where the agent's own folder has no such file, the first of the other folders `fs.locate` tries that holds it. */
async function locatedPath(place: LinkPlace, access: UiSourceAccess, wanted: string): Promise<string> {
    const { disk } = place;
    const own = disk.path.resolve(access.cwd, wanted);
    if (disk.path.isAbsolute(wanted) || (await disk.exists(own))) {
        return own;
    }
    if (disk.fs.place.kind !== 'machine') {
        // Inside an environment the project folder is the one other place tried; its checkouts are listed by git there.
        const inFolder = disk.path.resolve(place.folder, wanted);
        return (await disk.exists(inFolder)) ? inFolder : own;
    }
    const { matches } = await locateFile({ path: wanted, cwd: access.cwd, folder: place.folder });
    return matches[0] ?? own;
}

async function resolvePath(
    host: UiSourceHosts,
    place: LinkPlace,
    access: UiSourceAccess,
    cwd: string,
    target: Extract<UiLinkTarget, { type: 'File' | 'Diff' }>,
    history: boolean
): Promise<UiLinkResolution> {
    const { disk } = place;
    const { basename, dirname, relative, resolve } = disk.path;
    let path = await locatedPath(place, access, target.path);
    let parent = path;
    const missing: string[] = [];
    let real: string;
    while (true) {
        try {
            real = await disk.real(parent);
            break;
        } catch (error) {
            if (target.type !== 'Diff' || !disk.notFound(error) || dirname(parent) === parent) {
                throw new ChatUiRefusal('target-unavailable', 'This file is no longer available.');
            }
            missing.unshift(basename(parent));
            parent = dirname(parent);
        }
    }
    path = resolve(real, ...missing);
    if (!access.roots.some((root) => disk.within(root, path))) {
        throw new ChatUiRefusal('outside-project', 'This file is outside the project the agent wrote this in.');
    }
    if (target.type === 'File' && !(await disk.isFile(real))) {
        throw new ChatUiRefusal('link-unsupported', 'This target is not a file.');
    }
    await checkCwd(place.folder, missing.length ? real : dirname(real), host.worktreePaths, disk.fs);
    if (target.type === 'File') {
        return { state: 'chip', projectId: place.projectId, target: { ...target, path }, cwd, label: basename(path) };
    }
    const root = await repositoryOf(disk, missing.length ? real : dirname(path));
    if (!root || !access.roots.some((allowed) => disk.within(allowed, root)) || !disk.within(root, path)) {
        throw new ChatUiRefusal('outside-project', "This diff is outside the repositories of the agent's project.");
    }
    await checkCwd(place.folder, root, host.worktreePaths, disk.fs);
    if (history) {
        return { state: 'chip', projectId: place.projectId, target: { ...target, path }, cwd: root, label: basename(path), relativePath: relative(root, path) };
    }
    const status = await host.gitStatus(root);
    const changed = status.files.filter((file) => resolve(root, file.path) === path);
    if (!changed.length) {
        throw new ChatUiRefusal('target-unavailable', 'This file has no current diff.');
    }
    return {
        state: 'chip',
        projectId: place.projectId,
        target: { ...target, path },
        cwd: root,
        label: basename(path),
        relativePath: relative(root, path),
        staged: changed.every((file) => file.state === 'staged'),
        conflicted: changed.some((file) => file.state === 'conflicted')
    };
}
