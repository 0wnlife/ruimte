import { createHash } from 'node:crypto';
import { KeyedSerializer } from '@adecore/utils/async';
import type { LaunchConfigKind, LaunchStartResult, LaunchState, LaunchStatus } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { ClientSinks } from '../client-sinks.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import type { ProjectEnvironment } from '../disk/project-environment.ts';
import { errorText } from '../error-text.ts';
import type { WorktreePlace } from '../git/worktree-place.ts';
import type { WorktreePort } from '../git/worktree-ports.ts';
import { countUsage } from '../stats/usage-stats.ts';
import { realTimers } from '../timers.ts';
import type { SessionSink } from '../wire.ts';
import { partsOf, sameParts, worktreeOf, type LaunchHolds, type LaunchPart } from './approval-requests.ts';
import { tcpProbe } from './probe.ts';
import { LaunchError, launchHeldOf, startedMembersOf, waitsForEnvironment, withWorktreePort, type LaunchStore, type ResolvedLaunch } from './store.ts';

export const STOP_GRACE_MS = 5_000;
// How often a service that has not answered yet is asked again.
export const PROBE_INTERVAL_MS = 500;
// How long a restart, or a start that replaces another launch, waits for what it stops.
export const STOP_WAIT_MS = 10_000;

/* The sessions a launch runs in: `SessionManager`, with the signals a stop needs. */
export interface LaunchSessions {
    /* Refused when the project no longer runs in `environment`, null being the machine, which is where the launch was approved. */
    create(options: {
        sessionId: string;
        projectId: string;
        cwd: string;
        exec: string;
        env: Record<string, string>;
        environment: ProjectEnvironment;
    }): Promise<void>;
    /* Ctrl+C, typed into the terminal, so it reaches whatever holds its foreground. */
    interrupt(sessionId: string): void;
    signal(sessionId: string, signal: 'SIGTERM' | 'SIGKILL'): Promise<void>;
    /* Ends the session if it runs and forgets it with its screen. */
    remove(sessionId: string): Promise<void>;
    observeExit(listener: (sessionId: string, exitCode: number) => void): () => void;
}

export interface LaunchClock {
    now(): number;
    set(run: () => void, ms: number): () => void;
}

export const realClock: LaunchClock = { now: () => Date.now(), ...realTimers };

/* Whether a service answers there, asked from where that run of it was started, which stays there when its project moves. */
export type LaunchProbe = (host: string, port: number, run: Pick<Run, 'projectId' | 'environment'>) => Promise<boolean>;

/* Where the launches of a project run now: the network their services listen on, or why nothing of it can start. */
export type LaunchPlace = { network: string } | { notReady: string };

/*
 * The environment a process starts with, from the one a launch is approved with: a secret's reference
 * becomes its value here and only here, so neither the files, the approval nor a client sees it.
 */
type LaunchEnvResolver = (projectId: string, launchId: string, env: Readonly<Record<string, string>>) => Promise<Record<string, string>>;

/* Who asked, which decides what a start may approve and what a stop may do. */
type LaunchActor = 'person' | 'agent';

/* A run in a worktree either started, with how it ends, or found the launch already running and started nothing. */
export type WorktreeRun = { outcome: 'started'; ended: Promise<LaunchStatus> } | { outcome: 'running' };

export interface LaunchStartOptions {
    actor: LaunchActor;
    approve?: boolean;
    replace?: boolean;
    /* The AI chat of this machine whose start it is, under which a card for a held start stands; absent for anyone else. */
    chatId?: string;
    /* The worktree of the agent that asks, where the launch then runs; absent for the project folder. */
    place?: WorktreePlace | null;
    /* What a card verified before the person's yes; a start that finds anything else starts nothing. */
    expect?: readonly LaunchPart[];
    /* What this opening of the project started already, which it never starts again. A start adds to it. */
    started?: Set<string>;
}

/* One time a client put the project on screen, until the last one closed it. */
interface Opening {
    /* The launches it started, a group's members each on their own. */
    started: Set<string>;
}

interface WaitingOpening {
    opening: Opening;
    /* The launches it still has to start; null while it has not read them. */
    remaining: readonly string[] | null;
}

interface Run {
    projectId: string;
    launchId: string;
    name: string;
    sessionId: string;
    kind: LaunchConfigKind;
    state: LaunchState;
    exitCode: number | null;
    startedAt: number;
    endedAt: number | null;
    port: number | null;
    /* Where that port is, since the same one in two networks is two services. */
    network: string;
    /* The environment it was started in, null for the machine. */
    environment: ProjectEnvironment;
    url: string | null;
    host: string | null;
    stopped: boolean;
    cwd: string;
    worktree: string | null;
    exited: Promise<void>;
    markExited: () => void;
    cancelProbe: (() => void) | null;
    cancelTerm: (() => void) | null;
}

/* The same id for the same launch in the same place, so a client finds its output again after a reload. */
export function launchSessionIdOf(projectId: string, launchId: string, worktree: string | null = null): string {
    return `launch-${createHash('sha256')
        .update(JSON.stringify(worktree === null ? [projectId, launchId] : [projectId, launchId, worktree]))
        .digest('hex')
        .slice(0, 20)}`;
}

function sessionOfLaunch({ projectId, launch, worktree }: ResolvedLaunch): string {
    return launchSessionIdOf(projectId, launch.id, worktree ?? null);
}

function isLive(run: Run): boolean {
    return run.state === 'starting' || run.state === 'running';
}

/*
 * Runs a project's launches, one session each in the project folder and in every worktree. The daemon only watches what it started: a launch
 * that exits stays exited, and nothing starts again on a clock.
 */
export class LaunchRunner {
    private readonly store: LaunchStore;
    private readonly sessions: LaunchSessions;
    private readonly checkCwd: (folder: string, cwd: string) => Promise<unknown>;
    private readonly clock: LaunchClock;
    private readonly probe: LaunchProbe;
    private readonly resolveEnv: LaunchEnvResolver;
    private readonly worktreePort: (projectId: string, worktree: string) => Promise<WorktreePort | null>;
    private readonly placeOf: (projectId: string, anew: boolean) => Promise<LaunchPlace>;
    private readonly holds: LaunchHolds | null;
    private readonly sinks = new ClientSinks();
    private readonly runs = new Map<string, Run>();
    // Per project, since a group starts several launches: a start checks what runs and only sets its run after awaits.
    private readonly starts = new KeyedSerializer();
    // Closing joins the queue behind a restart, so it must be able to interrupt the restart's wait.
    private readonly waitingForExit = new Map<string, () => void>();
    private readonly closing = new Map<string, symbol>();
    // A close and reopen while loading the launches belongs to a different opening.
    private readonly autostarted = new Map<string, Opening>();
    // The openings that wait for the environment of their project, which Ruimte never starts for them.
    private readonly waitingForPlace = new Map<string, WaitingOpening>();
    // How often a place moved, so an opening that begins to wait knows whether the news it waits for came already.
    private moves = 0;
    private readonly stopExit: () => void;
    private closed = false;

    constructor(options: {
        store: LaunchStore;
        sessions: LaunchSessions;
        checkCwd: (folder: string, cwd: string) => Promise<unknown>;
        clock?: LaunchClock;
        probe?: LaunchProbe;
        resolveEnv?: LaunchEnvResolver;
        /* The port a run in a worktree gets; null when the project gives its worktrees none. */
        worktreePort?: (projectId: string, worktree: string) => Promise<WorktreePort | null>;
        /* Where a project's launches run, with `anew` asked again rather than from what is known; absent in a test where every project runs on the machine. */
        placeOf?: (projectId: string, anew: boolean) => Promise<LaunchPlace>;
        /* The cards that ask a person about a held start; absent in a test that only reads the outcome. */
        holds?: LaunchHolds;
    }) {
        this.store = options.store;
        this.sessions = options.sessions;
        this.checkCwd = options.checkCwd;
        this.clock = options.clock ?? realClock;
        this.probe = options.probe ?? tcpProbe;
        this.resolveEnv = options.resolveEnv ?? ((_projectId, _launchId, env) => Promise.resolve({ ...env }));
        this.worktreePort = options.worktreePort ?? (() => Promise.resolve(null));
        this.placeOf = options.placeOf ?? (() => Promise.resolve({ network: 'machine' }));
        this.holds = options.holds ?? null;
        this.stopExit = this.sessions.observeExit((sessionId, exitCode) => this.exited(sessionId, exitCode));
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    list(): LaunchStatus[] {
        return [...this.runs.values()].map(statusOf);
    }

    /* One status per launch, for a client that knows one run of each: `runOf`, unless that run is over and another still goes. */
    listPerLaunch(): LaunchStatus[] {
        const keys = new Map([...this.runs.values()].map((run) => [JSON.stringify([run.projectId, run.launchId]), run]));

        return [...keys.values()].map(({ projectId, launchId }) => {
            const run = this.runOf(projectId, launchId)!;

            return statusOf(run.state === 'exited' ? (this.liveRun(projectId, launchId) ?? run) : run);
        });
    }

    /* Without `worktree` any run of the launch counts, wherever it is. */
    private liveRun(projectId: string, launchId: string, worktree?: string | null): Run | undefined {
        return [...this.runs.values()].find(
            (run) => run.projectId === projectId && run.launchId === launchId && run.state !== 'exited' && (worktree === undefined || run.worktree === worktree)
        );
    }

    /* The run in `worktree`, or in the project folder for null. Without it the one in the project folder, else the latest in a worktree, one that still runs first. */
    private runOf(projectId: string, launchId: string, worktree?: string | null): Run | undefined {
        const own = this.runs.get(launchSessionIdOf(projectId, launchId, worktree ?? null));

        if (own !== undefined || worktree !== undefined) {
            return own;
        }

        return [...this.runs.values()]
            .filter((run) => run.projectId === projectId && run.launchId === launchId)
            .sort((left, right) => Number(right.state !== 'exited') - Number(left.state !== 'exited') || right.startedAt - left.startedAt)[0];
    }

    /* The name to show for a session no node stands for, in Processes. */
    labelOf(sessionId: string): string | null {
        return this.runs.get(sessionId)?.name ?? null;
    }

    /*
     * Resolves once a run of the launch that runs now exits, with its status then; null when none runs. Without
     * `worktree` any run of it counts, wherever it is.
     */
    ended(projectId: string, launchId: string, worktree?: string | null): Promise<LaunchStatus> | null {
        const live = this.liveRun(projectId, launchId, worktree);

        return live === undefined ? null : live.exited.then(() => statusOf(live));
    }

    /*
     * The latest run in the project folder of what a start of this launch starts, each member of a group on its own.
     * `ended` resolves with its status once it exits, at once for a run that already did.
     */
    async startedRuns(projectId: string, launchId: string): Promise<Array<{ name: string; ended: Promise<LaunchStatus> }>> {
        const { members } = await this.launchAndMembers(projectId, launchId);

        return members.flatMap((member) => {
            const run = this.runOf(projectId, member.launch.id, null);

            return run === undefined ? [] : [{ name: run.name, ended: run.exited.then(() => statusOf(run)) }];
        });
    }

    /* The session a launch last ran in (`runOf`), for an agent that reads its screen. */
    sessionOf(projectId: string, launchId: string, worktree?: string | null): string | null {
        return this.runOf(projectId, launchId, worktree)?.sessionId ?? null;
    }

    /* The folder a launch last ran in, which an edit since does not move; null when it has not run. */
    ranIn(projectId: string, launchId: string, worktree?: string | null): string | null {
        return this.runOf(projectId, launchId, worktree)?.cwd ?? null;
    }

    start(projectId: string, launchId: string, options: LaunchStartOptions): Promise<LaunchStartResult> {
        return this.run(projectId, launchId, options, false);
    }

    /*
     * Runs a task in a worktree for the daemon itself, before a chat there starts or after one settled; the
     * caller checked its approval for worktrees. A launch that runs already, wherever it runs, is left alone.
     */
    startIn(resolved: ResolvedLaunch, worktree: string): Promise<WorktreeRun> {
        return this.queueStart(resolved.projectId, async () => {
            this.requireOpen(resolved.projectId);
            // First, since nobody can tell where the folder of a run is while the environment is not ready.
            const network = await this.networkOf(resolved.projectId, resolved.environment);
            await this.checkCwd(resolved.folder, resolved.cwd);

            if (this.liveRun(resolved.projectId, resolved.launch.id) !== undefined) {
                return { outcome: 'running' };
            }

            const run = await this.spawn(await this.inPlace({ ...resolved, worktree }), network);

            return { outcome: 'started', ended: run.exited.then(() => statusOf(run)) };
        });
    }

    /* Stops what runs of the launch and starts it again; a launch that did not run just starts. */
    restart(projectId: string, launchId: string, options: LaunchStartOptions): Promise<LaunchStartResult> {
        return this.run(projectId, launchId, options, true);
    }

    /*
     * Stops a launch, or every launch of a group, and says how many ran; `launch.status` tells when
     * they are gone. Force is a person's SIGKILL; anyone else gets Ctrl+C and, after the grace
     * period, SIGTERM. `worktree` picks where, null being the project folder; without it that folder
     * goes first, and the worktrees when the launch does not run there.
     */
    async stop(projectId: string, launchId: string, options: { force?: boolean; worktree?: string | null } = {}): Promise<number> {
        const { members } = await this.launchAndMembers(projectId, launchId);
        const running = members.flatMap((member) => {
            const live = [...this.runs.values()].filter((run) => run.projectId === projectId && run.launchId === member.launch.id && run.state !== 'exited');
            const inProject = live.filter((run) => run.worktree === null);

            if (options.worktree !== undefined) {
                return live.filter((run) => run.worktree === options.worktree);
            }

            return inProject.length > 0 ? inProject : live;
        });

        for (const run of running) {
            void this.stopRun(run, options.force === true);
        }
        return running.length;
    }

    /* A client put the project on screen: the approved launches that start with it do, once per opening. */
    opened(projectId: string): Promise<void> {
        if (this.autostarted.has(projectId)) {
            return Promise.resolve();
        }

        const opening: Opening = { started: new Set() };
        this.autostarted.set(projectId, opening);

        return this.starts.run(projectId, () => this.autostart(projectId, { opening, remaining: null }));
    }

    private async autostart(projectId: string, waiting: WaitingOpening): Promise<void> {
        const { opening, remaining } = waiting;
        const { moves } = this;

        if (this.autostarted.get(projectId) !== opening) {
            return;
        }

        let launches: ResolvedLaunch[];

        try {
            launches = (await this.store.resolveAll(projectId)).filter(
                ({ launch }) => launch.autostart === true && (remaining === null || remaining.includes(launch.id))
            );

            if (launches.length === 0 || this.autostarted.get(projectId) !== opening) {
                return;
            }

            // Before the question, since the news that it is ready may come while it is asked.
            this.waitingForPlace.set(projectId, waiting);

            if ('notReady' in (await this.placeOf(projectId, false))) {
                return;
            }
            if (!this.waitingForPlace.delete(projectId)) {
                // That news has another start of these launches in line, or the project closed.
                return;
            }
        } catch (e) {
            console.error(`Reading the launches of ${projectId} failed:`, errorText(e));

            return;
        }

        for (const [index, resolved] of launches.entries()) {
            if (this.autostarted.get(projectId) !== opening) {
                return;
            }

            try {
                // As an agent's start would: nothing is approved on the way, and a held launch raises a card of the project.
                await this.runNow(projectId, resolved.launch.id, { actor: 'agent', started: opening.started }, false);
            } catch (e) {
                if (this.autostarted.get(projectId) !== opening) {
                    return;
                }
                if (waitsForEnvironment(e)) {
                    // It stopped meanwhile. What this opening started by then stays as it is, ended or not.
                    const rest: WaitingOpening = { opening, remaining: launches.slice(index).map(({ launch }) => launch.id) };

                    if (this.moves !== moves) {
                        return this.autostart(projectId, rest);
                    }

                    this.waitingForPlace.set(projectId, rest);

                    return;
                }

                console.error(`Starting ${resolved.launch.name} with its project failed:`, errorText(e));
            }
        }
    }

    /*
     * The place of a project may be ready now: when the project was opened while it was not, the launches that start with
     * it start now, unless it still is not.
     */
    async placeMoved(key: PlaceKey): Promise<void> {
        this.moves += 1;

        const [projectId, waiting] = [...this.waitingForPlace].find(([candidate]) => projectKey(candidate) === key) ?? [];

        if (projectId === undefined || waiting === undefined) {
            return;
        }
        this.waitingForPlace.delete(projectId);
        await this.starts.run(projectId, () => this.autostart(projectId, waiting));
    }

    /* How many launches of a project run now, for the confirmation before closing it. */
    running(projectId: string): number {
        return [...this.runs.values()].filter((run) => run.projectId === projectId && run.state !== 'exited').length;
    }

    /* The last client closed the project: its launches end with its sessions. */
    end(projectId: string): Promise<number> {
        this.autostarted.delete(projectId);
        this.waitingForPlace.delete(projectId);
        this.holds?.ended(projectId);
        const closing = Symbol();
        this.closing.set(projectId, closing);
        this.waitingForExit.get(projectId)?.();

        // A session already being created must finish before it can be removed.
        return this.starts.run(projectId, async () => {
            try {
                return await this.endNow(projectId);
            } finally {
                // A start queued before the close ran first, and any card it raised goes with the project too.
                this.holds?.ended(projectId);
                if (this.closing.get(projectId) === closing) {
                    this.closing.delete(projectId);
                }
            }
        });
    }

    /* A worktree is gone: what ran in it ends, and its output goes with it. */
    async worktreeRemoved(worktree: string): Promise<void> {
        for (const run of [...this.runs.values()].filter((candidate) => candidate.worktree === worktree)) {
            // A run that failed before counts as stopped too, so no client keeps showing it for a worktree that is gone.
            run.stopped = true;

            if (run.state !== 'exited') {
                run.state = 'exited';
                run.endedAt = this.clock.now();
            }

            this.runs.delete(run.sessionId);
            this.settle(run);
            this.emit(run);
            await bestEffort('Ending a launch with its worktree', this.sessions.remove(run.sessionId));
        }
    }

    private async endNow(projectId: string): Promise<number> {
        const runs = [...this.runs.values()].filter((run) => run.projectId === projectId);
        const ended = runs.filter((run) => run.state !== 'exited').length;
        for (const run of runs) {
            this.runs.delete(run.sessionId);
            this.settle(run);
            await this.sessions
                .remove(run.sessionId)
                .catch((e: unknown) => console.warn(`Ending the launch ${run.sessionId} with its project failed:`, errorText(e)));
        }
        this.store.closeProject(projectId);
        return ended;
    }

    close(): void {
        this.closed = true;
        this.stopExit();
        this.autostarted.clear();
        this.waitingForPlace.clear();

        for (const cancel of this.waitingForExit.values()) {
            cancel();
        }

        for (const run of this.runs.values()) {
            this.settle(run);
        }

        this.runs.clear();
    }

    private requireOpen(projectId: string): void {
        if (this.closed) {
            throw new LaunchError('launch-closed', 'This machine is shutting down');
        }

        if (this.closing.has(projectId)) {
            throw new LaunchError('launch-closed', 'The project is closing');
        }
    }

    private async queueStart<T>(projectId: string, start: () => Promise<T>): Promise<T> {
        // Only a new opening may queue starts behind the previous close.
        if (!this.autostarted.has(projectId)) {
            this.requireOpen(projectId);
        }

        return this.starts.run(projectId, start);
    }

    private run(projectId: string, launchId: string, options: LaunchStartOptions, restart: boolean): Promise<LaunchStartResult> {
        return this.queueStart(projectId, () => this.runNow(projectId, launchId, options, restart));
    }

    private async runNow(projectId: string, launchId: string, options: LaunchStartOptions, restart: boolean): Promise<LaunchStartResult> {
        this.requireOpen(projectId);
        const { launch, members } = await this.launchAndMembers(projectId, launchId, options.place);

        for (const member of members) {
            await this.checkCwd(member.folder, member.cwd);
        }
        const unapproved = members.filter((member) => !member.approved);

        // What changed since the yes waits on a person again; what changed and is approved anyway was not what they said yes to.
        if (options.expect !== undefined && !sameParts(options.expect, partsOf(members)) && unapproved.length === 0) {
            throw new LaunchError('launch-changed', `${launch.launch.name} changed after its card was answered, so nothing started`);
        }

        if (unapproved.length > 0) {
            // Only a person's yes counts, given on a card; `approve` is that yes from a client before the cards.
            if (options.actor !== 'person' || options.approve !== true) {
                const { worktree } = worktreeOf(members);
                const port = worktree === undefined ? null : await this.worktreePort(projectId, worktree);

                // A close that began while this start read the launches must not leave a card behind for a project that is gone.
                this.requireOpen(projectId);

                const requestId =
                    this.holds?.held({
                        projectId,
                        launchId,
                        name: launch.launch.name,
                        restart,
                        chatId: options.chatId ?? null,
                        place: options.place ?? null,
                        port,
                        members
                    }) ?? null;

                return { outcome: 'held', held: unapproved.map((member) => launchHeldOf(member, port)), ...(requestId === null ? {} : { requestId }) };
            }

            return this.approveAndStart(projectId, launchId, members, options, restart);
        }

        return this.startMembers(projectId, members, options, restart);
    }

    /* A start whose `approve` is the person's yes, which also answers the card that asks the same. */
    private async approveAndStart(
        projectId: string,
        launchId: string,
        members: readonly ResolvedLaunch[],
        options: LaunchStartOptions,
        restart: boolean
    ): Promise<LaunchStartResult> {
        const answered = this.holds?.answeredByStart(projectId, launchId, members) ?? null;

        try {
            const parts = partsOf(members);

            // What this start read is what it runs, so anything else that stands by now stays unapproved.
            const approved = await this.store.approveTogether(projectId, (all) => {
                const launch = all.find((candidate) => candidate.launch.id === launchId);
                const now = launch === undefined ? [] : startedMembersOf(launch, all);

                return sameParts(parts, partsOf(now)) ? now : null;
            });

            if (!approved) {
                throw new LaunchError('launch-changed', 'This launch changed while you approved it, so nothing started. Start it again');
            }
        } catch (e) {
            answered?.(null);

            throw e;
        }

        try {
            const started = await this.startMembers(projectId, members, options, restart);

            answered?.({ started, restart });

            return started;
        } catch (e) {
            answered?.({ failed: errorText(e) });

            throw e;
        }
    }

    private async startMembers(
        projectId: string,
        approved: readonly ResolvedLaunch[],
        options: LaunchStartOptions,
        restart: boolean
    ): Promise<LaunchStartResult> {
        // Only now, since the port of a worktree is no part of what a person approved.
        const members = await Promise.all(approved.filter(({ launch }) => options.started?.has(launch.id) !== true).map((member) => this.inPlace(member)));
        const own = new Set(members.map(sessionOfLaunch));
        const leaving = new Map<string, Run>();
        const network = await this.networkOf(projectId, approved[0]?.environment);
        for (const member of members) {
            const holder =
                member.port === null
                    ? undefined
                    : [...this.runs.values()].find(
                          (run) => run.port === member.port && run.network === network && run.state !== 'exited' && !own.has(run.sessionId)
                      );
            if (holder) {
                if (options.replace !== true) {
                    return { outcome: 'busy', busy: { projectId: holder.projectId, launchId: holder.launchId, port: member.port! } };
                }
                leaving.set(holder.sessionId, holder);
            }
        }
        const starting: ResolvedLaunch[] = [];
        for (const member of members) {
            const previous = this.runs.get(sessionOfLaunch(member));
            if (previous && isLive(previous) && !restart) {
                continue;
            }
            if (previous && previous.state !== 'exited') {
                leaving.set(previous.sessionId, previous);
            }
            starting.push(member);
        }
        await this.stopAll(projectId, [...leaving.values()]);

        for (const member of starting) {
            await this.spawn(member, network);
            options.started?.add(member.launch.id);
        }
        return { outcome: 'started' };
    }

    /* Stops what a start has to replace and waits until it is gone, but not for ever: one that ignores SIGTERM needs a person's Force stop. */
    private async stopAll(projectId: string, runs: Run[]): Promise<void> {
        this.requireOpen(projectId);

        if (runs.length === 0) {
            return;
        }

        const deadline = Promise.withResolvers<void>();
        const cancel = this.clock.set(deadline.resolve, STOP_WAIT_MS);
        this.waitingForExit.set(projectId, deadline.resolve);

        try {
            await Promise.race([Promise.all(runs.map((run) => this.stopRun(run, false))), deadline.promise]);
        } finally {
            this.waitingForExit.delete(projectId);
            cancel();
        }

        this.requireOpen(projectId);
        const still = runs.find((run) => run.state !== 'exited');

        if (still) {
            throw new LaunchError('launch-stuck', `${still.name} did not stop within ${STOP_WAIT_MS / 1_000} seconds; Force stop ends it`);
        }
    }

    private async launchAndMembers(
        projectId: string,
        launchId: string,
        place: WorktreePlace | null = null
    ): Promise<{ launch: ResolvedLaunch; members: ResolvedLaunch[] }> {
        const all = await this.store.resolveAll(projectId, place);
        const launch = all.find((candidate) => candidate.launch.id === launchId);

        if (launch === undefined) {
            throw new LaunchError('launch-not-found', `This project has no launch ${launchId}`);
        }

        return { launch, members: startedMembersOf(launch, all) };
    }

    /*
     * The network of a project whose launches were read for `environment`. Refused when it is not ready, and when a person
     * moved the project since: an approval read there counts nowhere else.
     */
    private async networkOf(projectId: string, environment: ProjectEnvironment | undefined, anew = false): Promise<string> {
        const place = await this.placeOf(projectId, anew);

        if ('notReady' in place) {
            throw new LaunchError('environment-not-ready', place.notReady);
        }
        if (environment !== undefined && this.store.environmentOf(projectId) !== environment) {
            throw new LaunchError('environment-not-ready', 'This project runs somewhere else since this start began, so nothing started. Start it again');
        }

        return place.network;
    }

    portOf(projectId: string, worktree: string): Promise<WorktreePort | null> {
        return this.worktreePort(projectId, worktree);
    }

    /* A launch as it runs: in a worktree with the port of that worktree. */
    async inPlace(resolved: ResolvedLaunch): Promise<ResolvedLaunch> {
        const port = resolved.worktree === undefined ? null : await this.worktreePort(resolved.projectId, resolved.worktree);

        return port === null ? resolved : withWorktreePort(resolved, port);
    }

    private async spawn(resolved: ResolvedLaunch, network: string): Promise<Run> {
        const sessionId = sessionOfLaunch(resolved);
        const env = await this.resolveEnv(resolved.projectId, resolved.launch.id, resolved.env);
        this.requireOpen(resolved.projectId);
        const { promise: exited, resolve: markExited } = Promise.withResolvers<void>();
        const run: Run = {
            projectId: resolved.projectId,
            launchId: resolved.launch.id,
            name: resolved.launch.name,
            sessionId,
            kind: resolved.launch.kind,
            state: resolved.port === null ? 'running' : 'starting',
            exitCode: null,
            startedAt: this.clock.now(),
            endedAt: null,
            port: resolved.port,
            network,
            environment: resolved.environment,
            url: resolved.url,
            // A URL holds an IPv6 address in brackets, which no socket takes.
            host: resolved.url === null ? null : (URL.parse(resolved.url)?.hostname.replace(/^\[|\]$/g, '') ?? null),
            stopped: false,
            cwd: resolved.cwd,
            worktree: resolved.worktree ?? null,
            exited,
            markExited,
            cancelProbe: null,
            cancelTerm: null
        };
        // In the map before the shell exists, since a command that is not found exits at once.
        this.runs.set(sessionId, run);
        try {
            await this.sessions.create({
                sessionId,
                projectId: resolved.projectId,
                cwd: resolved.cwd,
                exec: resolved.command,
                env,
                environment: resolved.environment
            });
        } catch (e) {
            this.runs.delete(sessionId);
            markExited();

            // Asked anew, since what is known of an environment can be from before it stopped. Then that is why this failed.
            if (!this.closed && !this.closing.has(resolved.projectId)) {
                await this.networkOf(resolved.projectId, resolved.environment, true);
            }

            throw e;
        }

        if (this.closed) {
            await bestEffort('remove late launch session', this.sessions.remove(sessionId));
        }

        this.requireOpen(resolved.projectId);
        countUsage('launches.run');
        this.emit(run);
        if (run.state === 'starting') {
            void this.probeRun(run);
        }
        return run;
    }

    private async probeRun(run: Run): Promise<void> {
        run.cancelProbe = null;
        if (run.state !== 'starting' || this.runs.get(run.sessionId) !== run) {
            return;
        }
        const open = await this.probe(run.host ?? 'localhost', run.port!, run).catch(() => false);
        if (run.state !== 'starting' || this.runs.get(run.sessionId) !== run) {
            return;
        }
        if (open) {
            run.state = 'running';
            this.emit(run);
            return;
        }
        run.cancelProbe = this.clock.set(() => void this.probeRun(run), PROBE_INTERVAL_MS);
    }

    private stopRun(run: Run, force: boolean): Promise<void> {
        if (run.state === 'exited') {
            return run.exited;
        }
        run.stopped = true;
        if (force) {
            run.cancelTerm?.();
            run.cancelTerm = null;
            void this.sessions.signal(run.sessionId, 'SIGKILL');
        } else if (run.state !== 'stopping') {
            this.sessions.interrupt(run.sessionId);
            run.cancelTerm = this.clock.set(() => {
                run.cancelTerm = null;
                void this.sessions.signal(run.sessionId, 'SIGTERM');
            }, STOP_GRACE_MS);
        }
        if (run.state !== 'stopping') {
            run.cancelProbe?.();
            run.cancelProbe = null;
            run.state = 'stopping';
            this.emit(run);
        }
        return run.exited;
    }

    private exited(sessionId: string, exitCode: number): void {
        const run = this.runs.get(sessionId);
        if (!run || run.state === 'exited') {
            return;
        }
        run.state = 'exited';
        run.exitCode = exitCode;
        run.endedAt = this.clock.now();
        this.settle(run);
        this.emit(run);
    }

    private settle(run: Run): void {
        run.cancelProbe?.();
        run.cancelProbe = null;
        run.cancelTerm?.();
        run.cancelTerm = null;
        run.markExited();
    }

    private emit(run: Run): void {
        const payload = statusOf(run);

        if (run.worktree !== null) {
            this.sinks.emit({ event: 'launch.worktreeStatus', payload });
        }

        // A client that knows one run per launch would take this one for the run in the project folder.
        if (run.worktree === null || this.liveRun(run.projectId, run.launchId, null) === undefined) {
            this.sinks.emit({ event: 'launch.status', payload });
        }
    }
}

function statusOf(run: Run): LaunchStatus {
    return {
        projectId: run.projectId,
        launchId: run.launchId,
        sessionId: run.sessionId,
        kind: run.kind,
        state: run.state,
        exitCode: run.exitCode,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        port: run.port,
        url: run.url,
        stopped: run.stopped,
        ...(run.worktree === null ? {} : { worktree: run.worktree })
    };
}
