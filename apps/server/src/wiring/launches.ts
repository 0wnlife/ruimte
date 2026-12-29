import { join } from 'node:path';
import type { Worktree } from '@ruimte/contracts';
import { checkCwd } from '../agent-calls/project-paths.ts';
import { onProjectFs } from '../agent-calls/project-place.ts';
import { hostFs, type ProjectFs } from '../disk/project-fs.ts';
import { locationKey } from '../environments/location.ts';
import { errorText } from '../error-text.ts';
import { GitError, pathInRepo } from '../git/run.ts';
import { WorktreeTestStore, gitWorktreeFiles } from '../git/worktree-tests.ts';
import { AfterSettleLaunches, type AfterSettleDeps } from '../launches/after-settle.ts';
import type { LaunchHost } from '../launches/agent-host.ts';
import { agentLaunches } from '../launches/agent-host.ts';
import { LaunchApprovalRequests } from '../launches/approval-requests.ts';
import { BeforeStartLaunches } from '../launches/before-start.ts';
import { probeInside } from '../launches/inside-probe.ts';
import { LaunchRunner, realClock, tcpProbe } from '../launches/runner.ts';
import { managerSessions } from '../launches/sessions.ts';
import { LaunchError, LaunchStore } from '../launches/store.ts';
import { foregroundGroup } from '../processes/foreground.ts';
import { ProjectError } from '../projects/project-error.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { SecretStore } from '../secrets/secret-store.ts';
import { approvalPlace } from '../sessions/command-approvals.ts';
import type { AgentWorkBundle } from './agent-work.ts';
import type { AgentStores, AgentsBundle } from './agents.ts';
import type { DaemonBundles } from './bundles.ts';
import { cardPorts } from './card-ports.ts';
import type { Later } from './later.ts';

/* A project's launches and the secrets they start with. */
export interface LaunchesBundle {
    store: LaunchStore;
    runner: LaunchRunner;
    /* The cards in which a held start asks a person to approve the launch. */
    approvals: LaunchApprovalRequests;
    /* The values bound to launch variables, which only a launch's process gets. */
    secretStore: SecretStore;
    agentHost: LaunchHost;
    /* The one launch a person chose to run after a worktree chat settles. */
    afterSettle: AfterSettleLaunches;
    /* The one launch a person chose to prepare a new worktree before the first chat in it starts. */
    beforeStart: BeforeStartLaunches;
    /* How the launch after a worktree chat went, per worktree. */
    worktreeTests: WorktreeTestStore;
    /* The ports a project's launches name and those of every launch that runs, each with the launch's name. */
    namedPorts(projectId: string): Promise<{ port: number; name: string }[]>;
}

interface LaunchesInput {
    home: string;
    stores: AgentStores;
    agents: AgentsBundle;
    work: AgentWorkBundle;
    projects: ProjectStore;
    later: Later<Pick<DaemonBundles, 'git' | 'environments'>>;
}

export function wireLaunches({ home, stores, agents, work, projects, later }: LaunchesInput): LaunchesBundle {
    const { sessions, chats } = agents;
    const secretStore = new SecretStore(home);
    /* The folder of a project: on the machine, or for one that lives inside an environment its path there. */
    const folderOf = (projectId: string): string | null => projects.index.folderOf(projectId);
    /*
     * The file system a project lives on: the machine's, or its instance's, refused with the reason while that is not
     * ready. A path inside is never read on the machine instead, and nothing starts the environment for it.
     */
    const fsOf = (projectId: string): ProjectFs => {
        if (projects.locationOf(projectId) === null) {
            return hostFs;
        }
        try {
            return projects.fsOf(projectId);
        } catch (e) {
            if (e instanceof ProjectError && e.code === 'environment-not-ready') {
                throw new LaunchError('environment-not-ready', e.message);
            }
            throw e;
        }
    };
    // Git where the project lives, so the worktrees of a project inside are the ones there.
    const worktreePaths = (folder: string, fs: ProjectFs): Promise<string[]> => onProjectFs(fs, () => later.git().checkouts.paths(folder));
    const store = new LaunchStore({
        projects: {
            folderOf,
            placeOf: (projectId, folder) => ({ fs: fsOf(projectId), approvals: approvalPlace(folder, projects.locationOf(projectId)) }),
            worktreePaths
        },
        approvals: stores.commandApprovals,
        secrets: secretStore,
        afterSettle: work.afterSettleStore,
        beforeStart: work.beforeStartStore
    });
    const approvals = new LaunchApprovalRequests({
        launches: store,
        projects: { isClosing: (projectId) => projects.isClosing(projectId) },
        // The runner is made below with these cards; a yes only reaches it once a client answers one.
        starts: {
            start: (projectId, launchId, options) => runner.start(projectId, launchId, options),
            restart: (projectId, launchId, options) => runner.restart(projectId, launchId, options)
        },
        ...cardPorts(() => agents)
    });
    // An approval given anywhere (a person's save, an external client, an agent in Full access) takes its card down.
    store.subscribe('launch-approval-cards', (event) => {
        if (event.event === 'launches.changed') {
            void approvals.refresh(event.payload.projectId);
        }
    });
    const runner = new LaunchRunner({
        store,
        holds: approvals,
        sessions: managerSessions(sessions, foregroundGroup),
        checkCwd: (folder, cwd, projectId) => {
            const fs = fsOf(projectId);
            return checkCwd(folder, cwd, (inside) => worktreePaths(inside, fs), fs);
        },
        // A service inside listens on the environment's own loopback, so it is asked there.
        probe: (host, port, projectId) => {
            const folder = folderOf(projectId);
            return projects.locationOf(projectId) === null || folder === null ? tcpProbe(host, port) : probeInside(fsOf(projectId), folder, host, port);
        },
        resolveEnv: (projectId, launchId, env) => secretStore.resolveEnv(projectId, launchId, env),
        // The ports are chosen for this machine, and a launch inside an environment listens on one of its own.
        worktreePort: async (projectId, worktree) => (projects.locationOf(projectId) === null ? await later.git().ports.portFor(projectId, worktree) : null)
    });
    const agentHost = agentLaunches(store, runner, (sessionId) => sessions.get(sessionId)?.plainText() ?? Promise.resolve(null), approvals);
    // A chat closed for good (`chats.kill`) leaves no exit to observe, and a card it stood under must not wait on it.
    stores.lifecycle.on('closed', (nodeId) => approvals.forget(nodeId));
    /* The worktrees of the repository a project is in, asked with git where it lives; none while its environment is not ready. */
    const worktreesOf = async (folder: string, projectId: string): Promise<Worktree[]> => {
        try {
            const list = await onProjectFs(fsOf(projectId), () => later.git().worktrees.list(folder));

            return list.filter((worktree) => worktree.missing !== true);
        } catch (e) {
            if ((e instanceof GitError && e.code === 'not-a-repo') || (e instanceof LaunchError && e.code === 'environment-not-ready')) {
                return [];
            }

            throw e;
        }
    };
    const projectPathInRepo = (folder: string, projectId: string): Promise<string> => onProjectFs(fsOf(projectId), () => pathInRepo(folder));
    const worktreeTests = new WorktreeTestStore({
        path: join(home, 'worktree-tests.json'),
        files: gitWorktreeFiles(agents.checkpoints),
        owed: (path, launchId) => stores.outbox.ofKind('run-after-settle').some(({ payload }) => payload.worktree === path && payload.launchId === launchId),
        unapproved: async ({ projectId, launchId }, path) => {
            if (work.afterSettleStore.choiceOf(projectId)?.launchId !== launchId) {
                return false;
            }

            // A launch or project that is gone waits on nobody.
            return await store.inWorktree(projectId, launchId, path).then(
                (resolved) => !resolved.approved,
                () => false
            );
        },
        now: () => realClock.now()
    });
    /*
     * The tests of a worktree, with git where its project lives: reading its files, and telling who listens, asks git
     * about a path that exists only there. What has no launch to say its project yet belongs to the run the outbox owes.
     */
    const inProject = <T>(projectId: string | undefined, run: () => T): T => {
        if (projectId === undefined || projects.locationOf(projectId) === null) {
            return run();
        }
        let fs: ProjectFs;
        try {
            fs = fsOf(projectId);
        } catch {
            // Not ready any more: what is written down needs no git, and reading the files says why it failed.
            return run();
        }
        return onProjectFs(fs, run);
    };
    const owingProject = (worktree: string): string | undefined =>
        stores.outbox.ofKind('run-after-settle').find(({ payload }) => payload.worktree === worktree)?.projectId;
    const placedTests: AfterSettleDeps['tests'] = {
        filesOf: (path) => inProject(owingProject(path), () => worktreeTests.filesOf(path)),
        running: (path, launch) => inProject(launch.projectId, () => worktreeTests.running(path, launch)),
        waiting: (path, launch) => inProject(launch.projectId, () => worktreeTests.waiting(path, launch)),
        held: (path, launch) => inProject(launch.projectId, () => worktreeTests.held(path, launch)),
        ended: (path, launch, tested, status) => inProject(launch.projectId, () => worktreeTests.ended(path, launch, tested, status)),
        lapsed: (path) => inProject(owingProject(path), () => worktreeTests.lapsed(path))
    };
    store.subscribe('worktree-tests', (event) => {
        if (event.event === 'launches.changed') {
            inProject(event.payload.projectId, () => worktreeTests.launchesChanged(event.payload.projectId));
        }
    });
    const afterSettle = new AfterSettleLaunches({
        store: work.afterSettleStore,
        tests: placedTests,
        chats,
        launches: store,
        runner,
        projectOf: (chatId) => projects.index.locate(chatId)?.projectId ?? null,
        isPeerChat: (chatId) => agents.untrusted.node(chatId),
        folderOf,
        worktreesOf: async (folder, projectId) => (await worktreesOf(folder, projectId)).map((worktree) => worktree.path),
        pathInRepo: projectPathInRepo,
        ofKind: (kind) => stores.outbox.ofKind(kind),
        enqueue: (projectId, chatId, entryWork) => agents.outboxLink.enqueue(projectId, chatId, entryWork),
        wake: (chatId) => agents.outboxLink.worker.wake(chatId)
    });
    agents.outboxLink.worker.handle(
        'run-after-settle',
        work.unlessClosed((entry) => afterSettle.handle(entry))
    );
    const beforeStart = new BeforeStartLaunches({
        store: work.beforeStartStore,
        chats,
        launches: store,
        runner,
        clock: realClock,
        outputOf: (projectId, launchId, worktree) => {
            const sessionId = runner.sessionOf(projectId, launchId, worktree);

            return sessionId === null ? Promise.resolve(null) : (sessions.get(sessionId)?.plainText() ?? Promise.resolve(null));
        },
        projectOf: (chatId) => projects.index.locate(chatId)?.projectId ?? null,
        isPeerChat: (chatId) => agents.untrusted.node(chatId),
        folderOf,
        worktreesOf,
        pathInRepo: projectPathInRepo,
        sendFirstPrompt: (chatId) => agents.chatManager.sendFirstPrompt(chatId),
        owes: (chatId) => stores.outbox.owes('run-before-start', chatId),
        enqueue: (projectId, chatId, entryWork) => agents.outboxLink.enqueue(projectId, chatId, entryWork)
    });
    agents.outboxLink.worker.handle('run-before-start', (entry) => beforeStart.handle(entry));
    stores.lifecycle.on('closed', (nodeId) => beforeStart.ended(nodeId));

    const namedPorts = async (projectId: string) => {
        // A project that is gone names no port, and the ones that run still count.
        const own = (await store.resolveAll(projectId).catch(() => [])).map(({ port, launch }) => ({ port, name: launch.name }));
        const live = runner
            .list()
            .filter((status) => status.state !== 'exited')
            .map(({ port, sessionId, launchId }) => ({ port, name: runner.labelOf(sessionId) ?? launchId }));

        return [...own, ...live].filter((entry): entry is { port: number; name: string } => entry.port !== null);
    };

    /*
     * An instance that became ready or stopped being so: the launch files of its projects are read again through its
     * guest of now, and the projects opened while it was not start their autostart launches. Ruimte never starts an
     * environment for them.
     */
    later.environments().environments.onReadyChange((key) => {
        const ids = projects
            .locatedProjects()
            .filter((located) => locationKey(located.location) === key)
            .map((located) => located.projectId);
        for (const projectId of ids) {
            store.closeProject(projectId);
        }
        void runner.readyAgain(ids).catch((e: unknown) => console.error('Starting the launches of a ready environment failed:', errorText(e)));
    });

    return { store, runner, approvals, secretStore, agentHost, afterSettle, beforeStart, worktreeTests, namedPorts };
}
