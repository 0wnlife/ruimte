import { dirname } from 'node:path';
import { CodedError } from '@adecore/agents';
import {
    ANSWER_TIMEOUT_MS,
    type AgentKind,
    type GitActionKind,
    type GitActionPhase,
    type GitActionResult,
    type GitWorkingAgent,
    type RequestMap,
    type RequestType
} from '@ruimte/contracts';
import type { Area } from '../area.ts';
import { bestEffort } from '../best-effort.ts';
import { storedPlace } from '../disk/fs-place.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import { readyFs, type FsLookup } from '../disk/project-fs.ts';
import { type Dispatcher, type UsageCount } from '../dispatcher.ts';
import { judgeChange, type InsidePlaces } from '../fs/inside-place.ts';
import { GitActions } from '../git/actions.ts';
import { authorPictures } from '../git/author-pictures.ts';
import { blameFile } from '../git/blame.ts';
import { fetchBundle, makeBundle, type BundleStore } from '../git/bundles.ts';
import { readCapabilities } from '../git/capabilities.ts';
import type { CheckpointService } from '../git/checkpoints.ts';
import { cloneRepository } from '../git/clone.ts';
import { compareBranches, compareCommits, readSnapshot } from '../git/compare.ts';
import { abortOperation, readConflict, readConflicts, resolveConflict, runOperation } from '../git/conflict.ts';
import { diffCheckout, diffCommit, diffFile } from '../git/diff.ts';
import { currentGit, gitExecutorOn, gitInside, gitOnMachine, gitPaths, MACHINE_GIT, onGit, onMachine } from '../git/executor.ts';
import { findCommits } from '../git/find-commits.ts';
import { IdentityReader } from '../git/identity.ts';
import type { IgnoredCopies } from '../git/ignored-copies.ts';
import { listIgnoredFiles } from '../git/ignored.ts';
import { readLog } from '../git/log.ts';
import { suggestMessage } from '../git/message.ts';
import type { OneShotOptions } from '../git/one-shot.ts';
import { listRefs, readRefCommit } from '../git/refs.ts';
import { cachedRepos } from '../git/repo-cache.ts';
import { resolveWithAgent } from '../git/resolve-ai.ts';
import { GitError, toplevel, type LeftOut } from '../git/run.ts';
import { discardPaths, stagePaths, unstagePaths } from '../git/stage.ts';
import type { GitStatusWatcher } from '../git/status-watcher.ts';
import { mergeBaseWith } from '../git/status.ts';
import type { WorktreeMerge } from '../git/worktree-merge.ts';
import type { WorktreePorts } from '../git/worktree-ports.ts';
import type { WorktreeSets } from '../git/worktree-sets.ts';
import type { WorktreeTestStore } from '../git/worktree-tests.ts';
import type { Worktrees } from '../git/worktrees.ts';
import type { OneShotPlace } from '../peer/worker/one-shot-place.ts';
import type { CommitOrigins } from '../provenance/commit-origins.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { ShortTextModels } from '../short-text/model.ts';
import { withinLimit } from '../timers.ts';
import { sendEvent, type ClientConnection } from '../wire.ts';

export interface GitDeps {
    /* The file system the checkout of a request is on. Every git request runs in the place this answers, and is refused while that is not ready. */
    placeOf(payload: RequestMap[RequestType]['payload']): Promise<FsLookup>;
    worktrees: Worktrees;
    sets: WorktreeSets;
    tests: Pick<WorktreeTestStore, 'describeAll'>;
    merges: WorktreeMerge;
    /* Notes which chat a commit came from. */
    origins: Pick<CommitOrigins, 'draft' | 'committed' | 'resumed'>;
    statuses: GitStatusWatcher;
    providers: ProviderRegistry;
    machineHome: Pick<MachineHome, 'refuse' | 'refuseHolding' | 'stateWithin'>;
    bundles: BundleStore;
    checkpoints: Pick<CheckpointService, 'take' | 'head'>;
    /* The agents in a turn on the files of these checkouts. */
    workingAgents(checkouts: readonly string[]): Promise<GitWorkingAgent[]>;
    ignoredCopies: Pick<IgnoredCopies, 'read' | 'save'>;
    ports: Pick<WorktreePorts, 'offer' | 'requireFree' | 'save' | 'describeAll'>;
    folderOf(projectId: string): Promise<string | null>;
    /* Whether a checkout lies in a folder made from another machine's work. */
    untrusted(path: string): boolean;
    /* Writes down a folder this machine never vouched for, before git makes it. */
    untrustFolder(path: string, branch: string): Promise<void>;
    oneShotPlace: Pick<OneShotPlace, 'cwdFor'>;
    /* The machine's text model, which writes commit messages and conflict proposals when it has a pick. */
    textModels: Pick<ShortTextModels, 'choice' | 'prepare'>;
    /* The projects that live inside an environment, whose folders there a clone may land in. */
    inside: InsidePlaces;
}

// Without `cwdFor` the CLI runs in the checkout itself, also in one made from another machine's work.
type AgentRunOptions = OneShotOptions & Required<Pick<OneShotOptions, 'onSpawn' | 'cwdFor'>>;

const GIT_ACTION_COUNTERS: Readonly<Partial<Record<GitActionKind, readonly UsageCount[]>>> = {
    commit: ['git.commits'],
    'commit-push': ['git.commits', 'git.pushes'],
    push: ['git.pushes'],
    'force-push': ['git.pushes'],
    publish: ['git.pushes'],
    pull: ['git.pulls'],
    sync: ['git.pulls', 'git.pushes']
};

function progressTo(client: ClientConnection, cwd: string, actionId: string) {
    return (phase: GitActionPhase, line: string): void => {
        sendEvent(client, 'git.progress', { cwd, actionId, phase, line });
    };
}

/*
 * A status answers before the client gives up on it, so a person reads what is slow instead of a dropped request.
 * The run itself goes on, and reaches whoever watches the checkout once it is done.
 */
function inTime<T>(work: Promise<T>): Promise<T> {
    return withinLimit(
        work,
        ANSWER_TIMEOUT_MS,
        () => new GitError('git-failed', `Git takes longer than ${ANSWER_TIMEOUT_MS / 1000} seconds to read this folder.`)
    );
}

export function gitArea(deps: GitDeps): Area {
    const { statuses, worktrees } = deps;

    return {
        name: 'git',
        sources: [statuses, worktrees],
        holders: [statuses],
        // A transfer that broke off starts over on a new bundle, so nobody reads the old one again.
        closed: (clientId) => bestEffort('Removing the bundles of a client that went', deps.bundles.letGo(clientId)),
        handlers: (dispatcher) => {
            registerUnplaced(dispatcher, deps);
            registerRequests(placed(dispatcher, deps.placeOf), deps);
        }
    };
}

/* The requests that decide themselves where git runs: they name folders of several projects, or stand while git cannot run. */
function registerUnplaced(dispatcher: Dispatcher, { statuses, machineHome, placeOf }: GitDeps): void {
    const identities = new IdentityReader();

    dispatcher.register('git.watch', async (payload, client) => {
        const ofMachine = payload.projectId === undefined;
        // Noted before anything is awaited: the client may leave meanwhile, and one that is refused for now hears once git can run.
        if (ofMachine) {
            statuses.expect(client.id, payload.cwd);
        }

        const access = async (): Promise<void> => {
            if (!gitInside()) {
                await machineHome.refuse(payload.cwd);
            }
        };
        const watching = async () => {
            const place = await placeOf(payload);

            if (place.kind === 'not-ready' && ofMachine) {
                await machineHome.refuse(payload.cwd).catch((error: unknown) => {
                    onMachine(() => statuses.unwatch(client.id, payload.cwd));
                    throw error;
                });
            }

            return await onGit(gitExecutorOn(readyFs(place)), async () => {
                if (ofMachine && !statuses.expects(client.id, payload.cwd)) {
                    return {};
                }
                await statuses.watch(client.id, payload.cwd, access());
                if (client.closed) {
                    statuses.detachAll(client.id);
                    return {};
                }
                // Read after the watch is up, so a write in between is in this status or reported after it.
                return payload.status === true ? { status: await statuses.status(payload.cwd) } : {};
            });
        };

        return await inTime(watching());
    });

    // A folder of the machine is let go whatever became of its environment, or its client would hear of it until it disconnects.
    dispatcher.register('git.unwatch', async (payload, client) => {
        const executor = payload.projectId === undefined ? MACHINE_GIT : gitExecutorOn(readyFs(await placeOf(payload)));

        onGit(executor, () => statuses.unwatch(client.id, payload.cwd));

        return {};
    });

    dispatcher.register('git.identity', async ({ paths, projectId }) => {
        await Promise.all(paths.map((path) => machineHome.refuse(path)));

        return await identities.read(paths, async (path) => {
            const place = await placeOf({ cwd: path, ...(projectId === undefined ? {} : { projectId }) });

            if (place.kind === 'ready') {
                onGit(gitExecutorOn(place.fs), () => onTheMachineOnly('Reading the author identity'));
            }

            return place;
        });
    });
}

/* The dispatcher with every handler run in the place its payload names, so the git modules need no word of it. */
function placed(dispatcher: Dispatcher, placeOf: GitDeps['placeOf']): Pick<Dispatcher, 'register'> {
    return {
        register<T extends RequestType>(
            type: T,
            handler: Parameters<typeof dispatcher.register<T>>[1],
            options?: Parameters<typeof dispatcher.register<T>>[2]
        ) {
            dispatcher.register(
                type,
                async (payload, client) => {
                    const executor = gitExecutorOn(readyFs(await placeOf(payload)));

                    return await onGit(executor, () => handler(payload, client));
                },
                options
            );
        }
    };
}

/* Refuses a request that needs the machine's own tools or files for a checkout inside an environment. */
function onTheMachineOnly(what: string): void {
    if (gitInside()) {
        throw new GitError('git-failed', `${what} is not available for a checkout inside an environment.`);
    }
}

/* Refuses a request that runs git on the machine for a checkout whose work runs inside an environment, also when its files are here. */
function refuseWorkInside(what: string): void {
    if (!gitOnMachine()) {
        throw new GitError('git-failed', `${what} is not available for a project whose work runs inside an environment.`);
    }
}

function registerRequests(dispatcher: Pick<Dispatcher, 'register'>, deps: GitDeps): void {
    const {
        worktrees,
        sets,
        tests,
        merges,
        origins,
        statuses,
        providers,
        machineHome,
        bundles,
        checkpoints,
        ignoredCopies,
        ports,
        folderOf,
        untrusted,
        untrustFolder,
        oneShotPlace,
        textModels
    } = deps;
    // A checkout may hold the home, so what runs over all of it leaves the machine's state out and keeps the open folders.
    // Inside an environment there is no state of the machine to leave out.
    const leftOut: LeftOut = async (top) => (gitInside() ? [] : await machineHome.stateWithin(top));
    const actions = new GitActions(leftOut);

    // Judged before any git runs, like the file requests: a client asks about folders, never about the machine's own state.
    // Inside an environment the paths are not the machine's, and the environment's file guest keeps its own jail.
    const refuse = async (...folders: string[]): Promise<void> => {
        if (gitInside()) {
            return;
        }
        await Promise.all(folders.map((folder) => machineHome.refuse(folder)));
    };

    // A file is named relative to the root of its checkout, which may hold the home, so each is judged where it really lies.
    const refuseFiles = async (cwd: string, paths: readonly string[]): Promise<void> => {
        if (gitInside()) {
            return;
        }
        await machineHome.refuse(cwd);
        const top = await toplevel(cwd);
        await Promise.all(paths.map((path) => machineHome.refuseHolding(gitPaths().resolve(top, path))));
    };

    dispatcher.register('git.worktree-add', async (payload) => {
        const { repo, branch, projectId, base, port } = payload;
        await refuse(repo);

        // The ports are this machine's, and a worktree inside an environment gets none of them.
        if (projectId !== undefined && port !== undefined && !gitInside()) {
            await ports.requireFree(projectId, port);
        }

        return await worktrees.add(
            repo,
            branch,
            { madeBy: 'client', ...(projectId === undefined ? {} : { projectId }) },
            { ...(base === undefined ? {} : { base }), ...(port === undefined ? {} : { port }) }
        );
    });

    dispatcher.register('git.worktree-list', async (payload) => {
        await refuse(payload.repo);

        const listed = await worktrees.list(payload.repo, {
            inspect: payload.inspect === true,
            ...(payload.paths === undefined ? {} : { paths: payload.paths })
        });

        // What is known of tests, sizes and ports is kept by a path on the machine, where the same path may be another worktree.
        if (gitInside()) {
            return { worktrees: listed };
        }

        return { worktrees: ports.describeAll(payload.inspect === true ? await tests.describeAll(listed) : listed) };
    });

    dispatcher.register('git.worktree-remove', async (payload) => {
        await refuse(payload.repo, payload.path);

        return await worktrees.remove(payload.repo, payload.path, { force: payload.force, keepBranch: payload.keepBranch, stopAgent: payload.stopAgent });
    });

    dispatcher.register('git.worktree-merge', async (payload, client) => {
        await refuse(payload.repo, payload.path);
        return await merges.merge(payload, progressTo(client, payload.path, payload.actionId));
    });

    dispatcher.register('git.worktree-abort', async (payload) => {
        await refuse(payload.cwd);
        await abortOperation(payload.cwd);

        return {};
    });

    dispatcher.register('git.worktreeSets', async (payload) => {
        await refuse(payload.folder);

        const listed = await sets.list(payload.folder);

        if (gitInside()) {
            return { sets: listed };
        }

        return { sets: await Promise.all(listed.map(async (set) => ({ ...set, members: await tests.describeAll(set.members) }))) };
    });

    dispatcher.register('git.worktreeSetRemove', async (payload) => {
        await refuse(payload.folder, payload.path);
        await sets.remove(payload.folder, payload.path, { force: payload.force, stopAgent: payload.stopAgent });

        return {};
    });

    dispatcher.register('git.status', async (payload) => {
        await refuse(payload.cwd);

        return await inTime(statuses.status(payload.cwd));
    });

    dispatcher.register('git.workingAgents', async (payload) => {
        await refuse(...payload.paths);

        return { agents: await deps.workingAgents(payload.paths) };
    });

    dispatcher.register('git.diff', async (payload) => {
        await refuseFiles(payload.cwd, payload.path === undefined ? [] : [payload.path]);

        if (payload.scope === 'commit' && payload.path === undefined) {
            return await diffCommit(payload.cwd, payload.commit ?? 'HEAD', leftOut);
        }
        if (payload.scope === 'base' && payload.path === undefined) {
            return await diffCheckout(payload.cwd, await mergeBaseWith(payload.cwd, payload.base), leftOut);
        }
        if (payload.path === undefined) {
            throw new CodedError('bad-request', 'A diff of this scope needs a path.');
        }
        const options = {
            scope: payload.scope,
            staged: payload.staged ?? false,
            ignoreWhitespace: payload.ignoreWhitespace ?? false,
            ...(payload.omitNewText === true ? { omitNewText: true } : {}),
            ...(payload.commit ? { commit: payload.commit } : {})
        };
        // Only a diff against the base reads the merge base, and finding it costs git runs.
        const mergeBase = payload.scope === 'base' ? await mergeBaseWith(payload.cwd, payload.base) : null;
        return await diffFile(payload.cwd, payload.path, options, mergeBase);
    });

    dispatcher.register('git.compare', async (payload) => {
        await refuse(payload.cwd);
        return await compareBranches(payload.cwd, payload.from, payload.to, payload.mode, leftOut);
    });

    dispatcher.register('git.compareCommits', async (payload) => {
        await refuse(payload.cwd);
        return await compareCommits(payload.cwd, payload.fromCommit, payload.toCommit, payload.side, payload.skip, payload.limit);
    });

    dispatcher.register('git.blob', async (payload) => {
        await refuseFiles(payload.cwd, [payload.path]);
        return await readSnapshot(payload.cwd, payload.commit, payload.path);
    });

    dispatcher.register('git.blame', async (payload) => {
        await refuseFiles(payload.cwd, [payload.path]);
        return await blameFile(payload.cwd, payload.path);
    });

    // A person's handoff is theirs to vouch for, except for work this machine never vouched for itself: that stays so where it goes.
    dispatcher.register('git.bundle', async (payload, client) => {
        refuseWorkInside('Handing work to another machine');
        await machineHome.refuse(payload.path);
        const id = crypto.randomUUID();
        bundles.admit(client.id, id);
        const made = await makeBundle(bundles, checkpoints, payload, id).catch(async (error: unknown) => {
            await bundles.discard(id);
            throw error;
        });
        await bundles.keep(made.bundleId, client.id);
        if (client.closed) {
            await bundles.letGo(client.id);
        }
        return untrusted(payload.path) ? { ...made, untrusted: true } : made;
    });

    dispatcher.register('git.bundlePut', async (payload) => ({
        received: await bundles.receive(payload.bundleId, payload.offset, Buffer.from(payload.data, 'base64'), payload.total)
    }));

    dispatcher.register('git.fetchBundle', async (payload) => {
        refuseWorkInside('Taking work from another machine');
        const folder = await folderOf(payload.projectId);
        if (folder === null) {
            throw new CodedError('project-not-found', `No project ${payload.projectId} is on this machine`);
        }
        return fetchBundle(bundles, worktrees, folder, payload, payload.untrusted === true ? untrustFolder : undefined);
    });

    dispatcher.register('git.stage', async (payload) => {
        await refuseFiles(payload.cwd, payload.paths);
        await (payload.staged ? stagePaths(payload.cwd, payload.paths) : unstagePaths(payload.cwd, payload.paths));

        return {};
    });

    dispatcher.register('git.discard', async (payload) => {
        await refuseFiles(payload.cwd, payload.paths);
        return await discardPaths(payload.cwd, payload.paths);
    });

    dispatcher.register('git.refs', async (payload) => {
        await refuse(payload.cwd);
        return await listRefs(payload.cwd);
    });

    dispatcher.register('git.ref-commit', async (payload) => {
        await refuse(payload.cwd);
        return await readRefCommit(payload.cwd, payload.ref);
    });

    dispatcher.register('git.repos', async (payload) => {
        await refuse(payload.folder);
        return await cachedRepos(payload.folder, payload.fresh === true);
    });

    dispatcher.register('git.log', async (payload) => {
        await refuse(payload.cwd);
        return await readLog(payload.cwd, payload.limit, payload.cursor, payload.withBody);
    });

    dispatcher.register('git.findCommits', async ({ cwd, folder, hashes }) => {
        await refuse(cwd, ...(folder === undefined ? [] : [folder]));
        return { commits: await findCommits(cwd, folder, hashes) };
    });

    dispatcher.register('git.authors', async (payload) => {
        await refuse(payload.cwd);
        return { authors: await authorPictures.authorsOf(payload.cwd) };
    });

    dispatcher.register('git.capabilities', () => readCapabilities(providers, textModels.choice()?.provider));

    dispatcher.register(
        'git.action',
        async (payload, client) => {
            await refuse(payload.cwd);
            const run = (): Promise<GitActionResult> => actions.run(payload, progressTo(client, payload.cwd, payload.actionId));

            if (payload.kind !== 'commit' && payload.kind !== 'commit-push') {
                return await run();
            }

            // Which chat a commit came from is kept by the path of a checkout on the machine, so a commit inside is not noted.
            if (gitInside()) {
                return await run();
            }

            const draft = await origins.draft(payload.cwd, payload.stageAll === true);

            try {
                return await run();
            } finally {
                await origins.committed(draft, payload.amend === true);
            }
        },
        { count: (payload) => GIT_ACTION_COUNTERS[payload.kind] ?? [] }
    );

    /*
     * A person's client putting a project on this machine: the folder is judged like a file request's
     * path, before git makes it. Not on a peer's list, and no agent reaches it.
     */
    dispatcher.register('git.clone', async (payload, client) => {
        // Inside an environment the clone lands in the project's own folders there, judged like a file request that makes one.
        const place = await deps.inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            await judgeChange(place, payload.path, 'clone into');
        } else if (gitInside()) {
            throw new GitError('git-failed', 'Cloning into an environment needs the project it lives in.');
        } else {
            await Promise.all([machineHome.refuse(payload.path), machineHome.refuse(dirname(payload.path))]);
        }
        const slot = actions.claim(payload.actionId);
        let canceled = false;
        try {
            return await cloneRepository({
                url: payload.url,
                path: payload.path,
                job: {
                    hold: (kill) =>
                        slot.hold(() => {
                            canceled = true;
                            kill();
                        }),
                    get canceled() {
                        return canceled;
                    }
                },
                onProgress: progressTo(client, payload.path, payload.actionId)
            });
        } finally {
            slot.release();
        }
    });

    dispatcher.register('git.ignoredFiles', async (payload) => {
        await refuse(payload.cwd);
        return listIgnoredFiles(payload.cwd);
    });

    dispatcher.register('git.worktreeFiles', (payload) => ignoredCopies.read(payload.projectId));

    dispatcher.register('git.worktreeFilesSave', ({ projectId, ...choice }) => {
        ignoredCopies.save(projectId, choice);

        return {};
    });

    dispatcher.register('git.worktreeFilesCopy', async (payload) => {
        await refuse(payload.path);

        return { uncopied: await worktrees.copyFilesAgain(payload.path, payload.projectId) };
    });

    dispatcher.register('git.worktreePort', ({ projectId, port }) => ports.offer(projectId, port));

    dispatcher.register('git.worktreePortSave', ({ projectId, ...settings }) => {
        ports.save(projectId, settings);

        return {};
    });

    dispatcher.register('git.cancel', (payload) => {
        actions.cancel(payload.actionId);
        merges.cancel(payload.actionId);
        return {};
    });

    dispatcher.register('git.conflicts', async (payload) => {
        await refuse(payload.cwd);
        return await readConflicts(payload.cwd);
    });

    dispatcher.register('git.conflict', async (payload) => {
        await refuseFiles(payload.cwd, [payload.path]);
        return await readConflict(payload.cwd, payload.path);
    });

    dispatcher.register(
        'git.resolve',
        async (payload) => {
            await refuseFiles(payload.cwd, [payload.path]);
            return { remaining: await resolveConflict(payload) };
        },
        { count: ['git.conflictsResolved'] }
    );

    dispatcher.register('git.operation', async (payload, client) => {
        await refuse(payload.cwd);
        const result = await runOperation(payload.cwd, payload.action, payload.actionId, progressTo(client, payload.cwd, payload.actionId));

        if (payload.action === 'continue' && !gitInside()) {
            await origins.resumed(payload.cwd);
        }

        return result;
    });

    /* An agent CLI behind a cancellable action: `git.cancel` with its id kills what it spawned. */
    const runAgent = async <T>(actionId: string, provider: AgentKind | undefined, run: (options: AgentRunOptions) => Promise<T>): Promise<T> => {
        /*
         * The agent CLI runs on the machine and gets everything it needs in its prompt, read with git where the checkout
         * is. For a checkout inside an environment it starts in an empty folder of the daemon's own: the same path here is
         * another folder, whose settings and hooks are nobody's choice.
         */
        const place = storedPlace(currentGit().fs.place);
        const job = actions.claim(actionId);
        try {
            // The machine's pick answers when it has one; a hint that disagrees is refused there.
            const writer = await textModels.prepare(provider);

            return await run({
                ...(provider ? { provider } : {}),
                ...(writer ? { writer } : {}),
                cwdFor: (folder: string) => oneShotPlace.cwdFor(folder, place),
                onSpawn: (kill) => job.hold(kill)
            });
        } finally {
            job.release();
        }
    };

    dispatcher.register('git.resolveAi', async (payload) => {
        await refuseFiles(payload.cwd, [payload.path]);

        return await runAgent(payload.actionId, payload.provider, async (options) =>
            resolveWithAgent(payload.cwd, payload.path, await readConflicts(payload.cwd), providers, options)
        );
    });

    dispatcher.register('git.suggestMessage', async (payload) => {
        await refuse(payload.cwd);
        return await runAgent(payload.actionId, payload.provider, (options) => suggestMessage(payload.cwd, providers, options));
    });
}
