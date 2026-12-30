import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { narrowerMode } from '@adecore/agents/providers';
import { isWithin } from '@adecore/utils/path';
import {
    chatActivity,
    dueTimesBetween,
    isDeclined,
    isPastOnce,
    nextDue,
    ROUTINE_LIMITS,
    wallTimeOf,
    zonedTime,
    type AgentRoutine,
    type ArtifactProvenance,
    type ChatInfo,
    type ChatItem,
    type ProjectAccounts,
    type Routine,
    type RoutineEntry,
    type RoutineGetResult,
    type RoutineListResult,
    type RoutineLocal,
    type RoutineMadeBy,
    type RoutineRun,
    type RoutineRunKind,
    type RoutineRunNowResult,
    type RoutineRunState,
    type RoutineSkip,
    type RuntimeMode
} from '@ruimte/contracts';
import { PUBLISHED_INLINE_NOTE } from '../context/context-note.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { UnknownEnvironment, type ProjectEnvironment } from '../disk/project-environment.ts';
import { errorText } from '../error-text.ts';
import type { OutboxWork, RoutineRunEntry } from '../outbox/outbox.ts';
import { freshId } from '../projects/ids.ts';
import { approvalHash, type ApprovalPlace } from '../sessions/command-approvals.ts';
import type { KeptRun, RoutineAuthorStore, RoutineRunStore } from './routine-runs.ts';
import { RoutineError, type RoutinesDocument, type RoutineStore, type StoredRoutine } from './routine-store.ts';

/* A run that comes this much after its time made up for a time the machine slept or was off through. */
const CATCH_UP_AFTER_MS = 5 * 60_000;

// How soon a due run whose files could not be read is tried again: each wait as long as the run is late, between these two.
const REREAD_MIN_MS = 60_000;
const REREAD_MAX_MS = 60 * 60_000;

// How far back a list reads runs: the week a person looks at and the one before it.
const LISTED_RUNS_MS = 15 * 24 * 60 * 60_000;

const OUTPUT_CAP_BYTES = 4 * 1024 * 1024;

/* What starts the chat of an agent run; the daemon puts it in the project as a hidden agent of the routine and owes its start through the outbox. */
export interface AgentRunStart {
    projectId: string;
    folder: string;
    chatId: string;
    routine: AgentRoutine;
    account?: string;
    prompt: string;
    brief: string;
}

export interface CommandResult {
    exitCode: number;
    output: Uint8Array;
}

export interface RoutineLaunches {
    /* Whether a start waits on nobody; a group counts once every launch it starts is approved. */
    approved(projectId: string, launchId: string): Promise<boolean>;

    /*
     * Starts a launch as an agent would. `ended` resolves once everything it started has ended, with the text of the
     * terminals; for a service that is once it stops, so its routine stays busy until then.
     */
    run(projectId: string, launchId: string): Promise<{ outcome: 'started'; ended: Promise<CommandResult> } | { outcome: 'held' | 'busy' }>;
}

interface RoutineDeps {
    store: Pick<RoutineStore, 'read' | 'fresh' | 'toRun' | 'put' | 'setLocal' | 'remove'>;
    runs: RoutineRunStore;
    authors: RoutineAuthorStore;
    approvals: { has(place: ApprovalPlace, key: string, digest: string): boolean; approve(place: ApprovalPlace, key: string, digest: string): Promise<void> };
    /* The environment a project belongs to, ready or not, which every approval counts for (`Environments.environmentOf`); null is the machine. */
    environmentOf(projectId: string): ProjectEnvironment;
    /* Every project in the machine's register, open or not. */
    projects(): Promise<Array<{ projectId: string; name: string; folder: string }>>;
    outbox: {
        enqueue(projectId: string, target: string, work: OutboxWork, notBefore?: number): Promise<void>;
        ofKind(kind: 'routine-run'): RoutineRunEntry[];
        remove(id: string): Promise<void>;
    };
    agents: {
        start(start: AgentRunStart): Promise<void>;
        info(chatId: string): ChatInfo | undefined;
        starting(chatId: string): boolean;
        /* Opens a turn in a chat a person already has, once `checkPlace` let it; false while it is in one, or gone. */
        continueIn(chatId: string, message: RunMessage, routine: AgentRoutine): Promise<boolean>;
        exists(chatId: string): Promise<boolean>;
        /* Sets a chat that exists to the model, mode and account of the routine as it stands now; false when that takes a new chat. */
        adapt(chatId: string, routine: AgentRoutine, account: string | undefined): boolean;
        /* The environment the live CLI of a chat runs in, null for the machine; undefined while it has none. */
        runsIn(chatId: string): string | null | undefined;
        /* Ends the CLI of an idle chat and keeps its conversation; one at work keeps its CLI. */
        endProcess(chatId: string): Promise<void>;
        /* Whether the live CLI of a chat is in a turn. */
        inTurn(chatId: string): boolean;
        /* The node that opened a chat, a routine's own opener included; null for one a person made. */
        openerOf(chatId: string): string | null;
        projectOf(chatId: string): string | null;
        /* The thread of a chat, from disk when nobody has it open; empty for a node with none. */
        items(chatId: string): Promise<ChatItem[]>;
    };
    /* The accounts the project prefers and turns off, as its private file has them. */
    accountsOf(projectId: string): ProjectAccounts | undefined;
    /* Runs a command in the environment it was approved for, and nowhere else. */
    commands: { run(place: { projectId: string; environment: string | null }, cwd: string, command: string, capBytes: number): Promise<CommandResult> };
    launches: RoutineLaunches;
    output: {
        latest(projectId: string, key: string): { artifactId: string; versionId: string; number: number } | null;
        /* The versions of a project's artifact under this key, by the run that made them. */
        byRun(projectId: string, key: string): Map<string, { artifactId: string; versionId: string; number: number }>;
        deliver(input: { projectId: string; key: string; title: string; requestId: string; provenance: ArtifactProvenance; text: Uint8Array }): Promise<void>;
    };
    machineId: string;
    now(): number;
    timeZone(): string;
    onChanged(projectId: string): void;
    log?: (line: string) => void;
}

/* The outbox target of a routine's runs. Not an opener, though it shares the prefix. */
function routineTarget(projectId: string, routineId: string): string {
    return `routine:${projectId}:${routineId}`;
}

/* Everything an approval covers, so a change to any of it asks again. Title and output key only label the run. */
export function digestOf(routine: Routine): string {
    const what =
        routine.kind === 'agent'
            ? // What was picked opens views to the run, so it asks again too; a routine without picks keeps its digest.
              [
                  'agent',
                  routine.prompt,
                  routine.provider,
                  routine.selection ?? null,
                  routine.mode,
                  routine.perRun,
                  ...(routine.picked === undefined ? [] : [routine.picked])
              ]
            : routine.kind === 'command'
              ? ['command', routine.command, routine.cwd ?? null]
              : routine.kind === 'launch'
                ? ['launch', routine.launchId]
                : ['unknown', routine];
    return createHash('sha256')
        .update(JSON.stringify([...what, routine.schedule, routine.outputKey]))
        .digest('hex')
        .slice(0, 32);
}

/* The digest a person sees and answers: one shown inside an environment is no yes or no for the machine. */
function shownDigest(routine: Routine, environment: ProjectEnvironment): string {
    const digest = digestOf(routine);

    return environment === null || environment instanceof UnknownEnvironment ? digest : approvalHash('inside', environment, digest).slice(0, 32);
}

/* The key of a routine's approval under `$RUIMTE_HOME/command-approvals`. Not an opener, though it shares the prefix. */
function approvalKey(routineId: string): string {
    return `routine:${routineId}`;
}

function runIdFor(target: string, due: number): string {
    return `run-${createHash('sha256')
        .update(JSON.stringify([target, due]))
        .digest('hex')
        .slice(0, 16)}`;
}

/* What a look before an unattended turn found: it may open, it has to wait for the turn the chat is in, or it may never open here. */
export type PlaceLook = { kind: 'open' } | { kind: 'busy' | 'refused'; reason: string };

const LIVE: ReadonlySet<RoutineRunState> = new Set(['starting', 'running', 'needs-you', 'limit']);
const ELSEWHERE = 'This project runs somewhere else than where this routine was approved, so its agent did not run';
const STILL_ELSEWHERE = 'The agent of this routine is still at work somewhere else than where it was approved';
const RESTARTED = 'The machine restarted during the run';

/* The state of an agent run as its chat says it now; idle before the run's turn ended is still the start. */
function chatState(info: ChatInfo, run: Pick<RoutineRun, 'at' | 'state' | 'turnsBefore'>): { state: RoutineRunState; limitUntil?: number; error?: string } {
    const activity = chatActivity(info);
    if (activity === 'waiting') {
        return { state: 'needs-you' };
    }
    if (activity === 'working' || activity === 'delegating' || activity === 'background') {
        return { state: 'running' };
    }
    if (info.limit !== undefined) {
        return info.resumeAt === undefined
            ? { state: 'failed', error: info.limit.kind === 'usage' ? 'Stopped on a usage limit' : 'The provider was overloaded' }
            : { state: 'limit', limitUntil: info.resumeAt };
    }
    // A run that continues its chat may still find the failure of the run before it, until its own turn opens.
    const failed = info.failure !== undefined && info.failure.at >= run.at;
    if (failed || info.status === 'error' || info.status === 'exited') {
        return { state: 'failed', error: 'The agent stopped with an error' };
    }
    if (info.usage.turns <= (run.turnsBefore ?? 0)) {
        return { state: run.state === 'needs-you' ? 'running' : run.state };
    }
    return { state: 'done' };
}

function formatDue(at: number, timeZone: string): string {
    return new Intl.DateTimeFormat('en-US', {
        timeZone,
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).format(at);
}

/* When the day and time an entry was owed for come in `timeZone`, which differs from `due` once the machine moved. */
function dueHere({ due, timeZone: owedIn }: RoutineRunEntry['payload'], timeZone: string): number {
    if (owedIn === undefined || owedIn === timeZone) {
        return due;
    }

    const { year, month, day, hour, minute } = wallTimeOf(due, owedIn);

    return zonedTime(year, month, day, hour, minute, timeZone);
}

/* What a run of an agent routine says: the person's prompt as the message, and Ruimte's brief heard beside it. */
export interface RunMessage {
    prompt: string;
    brief: string;
}

/*
 * Ruimte's instructions to a run of an agent routine: where a result goes when it has one. A routine's
 * result is a version of one artifact, never loose files in the project.
 */
function runBrief(
    routine: AgentRoutine,
    when: string,
    previous: { artifactId: string; versionId: string; number: number } | null,
    kind: RoutineRunKind
): string {
    const lines = [
        `This is a run of the routine "${routine.title}", which Ruimte started ${kind === 'manual' ? 'by hand' : kind === 'caught-up' ? `late, after this machine woke (it was due ${when})` : `at ${when}`}.`,
        `When this run has a result to keep, such as a report, deliver it to Output and never as files in the project: write it to a file outside the project folder, such as a Markdown report in a temporary folder, and publish it with \`artifact_publish key ${routine.outputKey} title ${JSON.stringify(routine.title)} paths [<path>]\`. Every run that publishes adds one version of that artifact. A run with nothing to keep publishes nothing.`,
        PUBLISHED_INLINE_NOTE
    ];
    if (previous !== null) {
        lines.push(
            `The previous run delivered version ${previous.number}. Read it with \`artifact_read ${previous.artifactId} version ${previous.versionId}\` and use it as context, for example to say what changed since.`
        );
    }
    return lines.join('\n');
}

/*
 * Routines on this machine: when each is due, the `routine-run` entry that owes it, what a run starts
 * and what it delivered. A routine runs only as a person on this machine approved it as it stands now,
 * whether or not a client has its project open.
 */
export class Routines {
    private readonly deps: RoutineDeps;
    private readonly log: (line: string) => void;
    // Command and launch runs this daemon started, which end with it.
    private readonly live = new Set<string>();

    constructor(deps: RoutineDeps) {
        this.deps = deps;
        this.log = deps.log ?? ((line) => console.error(line));
    }

    /*
     * Once at boot, before the outbox works: owes the next time of every routine that has none, and ends
     * the command runs the last daemon took down with it. An entry the last daemon left due in the past
     * stays, so it runs once now as a run that caught up.
     */
    async start(): Promise<void> {
        for (const run of this.deps.runs.all()) {
            if (!LIVE.has(run.state)) {
                continue;
            }
            if (run.chatId === undefined) {
                await this.deps.runs.put({ ...run, state: 'failed', endedAt: this.deps.now(), error: RESTARTED });
            } else {
                await this.settleAfterRestart(run, run.chatId);
            }
        }
        for (const project of await this.deps.projects()) {
            await this.schedule(project.projectId).catch((e: unknown) => this.log(`Scheduling the routines of ${project.folder} failed: ${errorText(e)}`));
        }
    }

    /*
     * An agent run the last daemon noted as live: its chat says how it ended, since no observer heard it
     * after the restart. One its chat never began, or whose turn nothing takes up again, would stay busy forever.
     */
    private async settleAfterRestart(run: RoutineRun, chatId: string): Promise<void> {
        if (this.deps.agents.starting(chatId)) {
            return;
        }
        const exists = await this.deps.agents.exists(chatId).catch((e: unknown) => {
            this.log(`Opening the chat of routine run ${run.runId} after a restart failed: ${errorText(e)}`);

            return false;
        });
        const info = exists ? this.deps.agents.info(chatId) : undefined;
        const now = info === undefined ? null : chatState(info, run);
        // An idle chat keeps the state the run had, which only holds while something will still open a turn in it.
        const goesOn = info !== undefined && (now?.state === 'limit' || !['settled', 'holding'].includes(chatActivity(info)));

        if (now !== null && LIVE.has(now.state) && goesOn) {
            return;
        }

        const ended = now === null || LIVE.has(now.state) ? { state: 'failed' as const, error: RESTARTED } : now;
        await this.deps.runs.put({ ...run, ...ended, endedAt: this.deps.now() });
    }

    async list(projectId?: string): Promise<RoutineListResult> {
        const projects = (await this.deps.projects()).filter((project) => projectId === undefined || project.projectId === projectId);
        if (projectId !== undefined && projects.length === 0) {
            throw new RoutineError('project-not-found', `No project ${projectId} on this machine`);
        }
        const routines: RoutineEntry[] = [];
        const revs: Record<string, number> = {};
        const accounts: Record<string, ProjectAccounts> = {};
        const since = this.deps.now() - LISTED_RUNS_MS;
        for (const project of projects) {
            let document: RoutinesDocument;
            try {
                document = await this.deps.store.read(project.projectId);
            } catch (e) {
                // One project whose files cannot be read leaves the others listed.
                this.log(`Reading the routines of ${project.folder} failed: ${errorText(e)}`);
                continue;
            }
            revs[project.projectId] = document.rev;
            const rule = this.deps.accountsOf(project.projectId);

            if (rule !== undefined) {
                accounts[project.projectId] = rule;
            }

            for (const stored of document.routines) {
                routines.push(this.entryOf(project.projectId, project.name, document.folder, stored, since));
            }
        }
        return { routines, revs, timeZone: this.deps.timeZone(), accounts };
    }

    async get(projectId: string, routineId: string): Promise<RoutineGetResult> {
        const project = await this.projectOf(projectId);
        const document = await this.deps.store.read(projectId);
        const stored = this.find(document, routineId);
        return { routine: this.entryOf(projectId, project.name, document.folder, stored, 0), rev: document.rev, timeZone: this.deps.timeZone() };
    }

    /* A person's save: what it sets is approved on this machine as it stands, the way a save that sets a terminal's command is. */
    async save(projectId: string, baseRev: number, routine: Routine, shared: boolean, account?: string | null): Promise<{ rev: number; routineId: string }> {
        await this.projectOf(projectId);
        const before = await this.deps.store.read(projectId);
        this.check(routine, before.routines.find((candidate) => candidate.routine.id === routine.id)?.routine);
        const local: Partial<RoutineLocal> = account === undefined ? {} : { account: account ?? undefined };
        const document = await this.deps.store.put(projectId, baseRev, routine, shared, local);
        const place = this.placeOf(projectId, document.folder);
        // Saved all the same while nobody can tell where the project runs, and then it waits on a person once somebody can.
        if (!(place.environment instanceof UnknownEnvironment)) {
            await this.deps.approvals.approve(place, approvalKey(routine.id), digestOf(routine));
        }
        await this.changed(projectId);
        return { rev: document.rev, routineId: routine.id };
    }

    /*
     * An agent's save, through a tool: never an approval, and never a mode wider than the agent's own.
     * The chat that made it is written down here, so the person who approves it sees where it came from.
     */
    async saveByAgent(
        projectId: string,
        routine: Routine,
        ceiling: RuntimeMode,
        madeBy: RoutineMadeBy,
        shared = false
    ): Promise<{ routine: Routine; rev: number; shared: boolean }> {
        const bounded = routine.kind === 'agent' ? { ...routine, mode: narrowerMode(routine.mode, ceiling) } : routine;
        const before = await this.deps.store.fresh(projectId);
        const existing = before.routines.find((candidate) => candidate.routine.id === routine.id);
        this.check(bounded, existing?.routine);
        const placed = existing?.shared ?? shared;
        const document = await this.deps.store.put(projectId, before.rev, bounded, placed);
        await this.deps.authors.put(projectId, bounded.id, digestOf(bounded), madeBy);
        await this.changed(projectId);
        return { routine: bounded, rev: document.rev, shared: placed };
    }

    async approve(projectId: string, routineId: string, digest: string): Promise<void> {
        const document = await this.deps.store.fresh(projectId);
        const stored = this.find(document, routineId);
        const place = { folder: document.folder, environment: this.knownEnvironment(projectId) };
        if (shownDigest(stored.routine, place.environment) !== digest) {
            throw new RoutineError('digest-stale', 'This routine changed while you looked at it. Check it again before you approve');
        }
        await this.deps.approvals.approve(place, approvalKey(routineId), digestOf(stored.routine));
        if (stored.local.declined !== undefined) {
            await this.deps.store.setLocal(projectId, routineId, { declined: undefined });
        }
        await this.changed(projectId);
    }

    /* A person's no to a routine as it stands: it does not run here and leaves the approvals until it changes. */
    async decline(projectId: string, routineId: string, digest: string): Promise<void> {
        // Its digest names the place it is for, which is none now.
        this.knownEnvironment(projectId);
        await this.deps.store.setLocal(projectId, routineId, { declined: digest });
        await this.changed(projectId);
    }

    async pause(projectId: string, routineId: string): Promise<void> {
        await this.deps.store.setLocal(projectId, routineId, { pausedAt: this.deps.now() });
        await this.changed(projectId);
    }

    /* Owes the next time from now, never the times it was paused through. */
    async resume(projectId: string, routineId: string): Promise<void> {
        await this.deps.store.setLocal(projectId, routineId, { pausedAt: undefined });
        await this.changed(projectId);
    }

    /* Removes the routine and what it is owed; its runs, their chats and its artifact stay. */
    async remove(projectId: string, baseRev: number, routineId: string): Promise<void> {
        await this.deps.store.remove(projectId, baseRev, routineId);
        await this.changed(projectId);
    }

    /* A run now, by a person or an agent; only one approved as it stands, and never beside a run that is still going. */
    async runNow(projectId: string, routineId: string): Promise<RoutineRunNowResult> {
        const project = await this.projectOf(projectId);
        const document = await this.deps.store.toRun(projectId, routineId);
        const stored = this.find(document, routineId);
        this.knownEnvironment(projectId);
        if (!this.approved(projectId, document.folder, stored)) {
            return { outcome: 'held' };
        }
        if (this.busy(projectId, routineId)) {
            return { outcome: 'busy' };
        }
        const now = this.deps.now();
        const run = await this.begin(project, document.folder, stored, { runId: freshId('run'), kind: 'manual', due: now });

        // What the run starts may refuse although the routine itself could run.
        if (run.state === 'skipped') {
            this.deps.onChanged(projectId);

            return { outcome: run.skipped === 'overlap' ? 'busy' : 'held' };
        }

        return { outcome: 'started', runId: run.runId };
    }

    /* The handler of a `routine-run` entry: the routine as it stands on disk now decides what happens. */
    async handle(entry: RoutineRunEntry): Promise<void> {
        const { routineId, due } = entry.payload;
        const projects = await this.deps.projects();
        const project = projects.find((candidate) => candidate.projectId === entry.projectId);
        if (project === undefined) {
            return;
        }
        let document: RoutinesDocument;
        try {
            document = await this.deps.store.toRun(entry.projectId, routineId);
        } catch (e) {
            this.log(`Reading the routines of ${project.folder} failed: ${errorText(e)}`);
            await this.oweAgain(entry);
            return;
        }
        const environment = this.deps.environmentOf(entry.projectId);
        if (environment instanceof UnknownEnvironment) {
            this.log(`A routine of ${project.folder} waits: ${environment.reason}`);
            await this.oweAgain(entry);
            return;
        }
        const stored = document.routines.find((candidate) => candidate.routine.id === routineId);
        if (stored === undefined || stored.local.pausedAt !== undefined) {
            return;
        }
        const runId = runIdFor(entry.target, due);
        // A restart between the run and the removal of its entry handles it again.
        if (this.deps.runs.get(runId) !== undefined) {
            await this.owe(entry.projectId, document.folder, stored, entry.id);
            return;
        }
        const now = this.deps.now();
        const late = now - due > CATCH_UP_AFTER_MS;
        const here = dueHere(entry.payload, this.deps.timeZone());

        if (here > now || !this.hasTime(stored, entry.payload)) {
            await this.owe(entry.projectId, document.folder, stored, entry.id);
            this.deps.onChanged(entry.projectId);
            return;
        }

        const missed = late ? [due, ...dueTimesBetween(stored.routine.schedule, Math.max(due, here), now, this.deps.timeZone(), 20)] : [];
        const kind: RoutineRunKind = late ? 'caught-up' : 'scheduled';
        const skip: RoutineSkip | null = !this.approved(entry.projectId, document.folder, stored)
            ? 'held'
            : this.busy(entry.projectId, routineId)
              ? 'overlap'
              : null;
        if (skip !== null) {
            await this.deps.runs.put({
                runId,
                routineId,
                projectId: entry.projectId,
                kind,
                due,
                at: now,
                ...(missed.length > 0 ? { missed } : {}),
                state: 'skipped',
                skipped: skip
            });
        } else {
            await this.begin(project, document.folder, stored, { runId, kind, due, ...(missed.length > 0 ? { missed } : {}) });
        }
        await this.owe(entry.projectId, document.folder, stored, entry.id);
        this.deps.onChanged(entry.projectId);
    }

    /* Puts a due run off while what decides about it cannot be read. Nothing else owes this routine a time: a file that reads as it did before counts as no change. */
    private async oweAgain({ projectId, target, payload }: RoutineRunEntry): Promise<void> {
        const now = this.deps.now();
        const wait = Math.min(Math.max(now - payload.due, REREAD_MIN_MS), REREAD_MAX_MS);
        await this.deps.outbox.enqueue(projectId, target, { kind: 'routine-run', payload }, now + wait);
    }

    /* Whether a chat works for a routine: a run was in it, or in a chat up its line of openers. Any other chat runs where its project does. */
    heldToPlace(chatId: string): boolean {
        return this.runsOver(chatId).length > 0;
    }

    /*
     * Right before a turn nobody sends opens in a chat: whether it runs where its routine was approved. The approval holds for
     * the run's own chat and for every agent it opened. A CLI outlives a move of its project, so one left idle in another
     * place ends first and the turn starts it anew; a chat still in a turn is `busy` until that ends.
     */
    async lookAtPlace(chatId: string): Promise<PlaceLook> {
        const { agents } = this.deps;
        const astray = (run: KeptRun): boolean => {
            const runsIn = agents.projectOf(chatId) === run.projectId ? agents.runsIn(chatId) : undefined;

            return runsIn !== undefined && runsIn !== (run.environment ?? null);
        };

        // Most chats are where they were approved, and nothing has to be read to say so.
        if (this.runsOver(chatId).every((run) => this.elsewhere(run) === null && !astray(run))) {
            return { kind: 'open' };
        }
        const run = await this.approvedBy(chatId);
        if (run === null) {
            return { kind: 'open' };
        }
        const moved = this.elsewhere(run);
        if (moved === null && !astray(run)) {
            return { kind: 'open' };
        }
        if (agents.inTurn(chatId)) {
            return { kind: 'busy', reason: moved ?? STILL_ELSEWHERE };
        }
        if (moved !== null) {
            return { kind: 'refused', reason: moved };
        }
        await agents.endProcess(chatId);
        // The project may have moved while the CLI ended.
        const reason = astray(run) ? STILL_ELSEWHERE : this.elsewhere(run);

        return reason === null ? { kind: 'open' } : { kind: 'refused', reason };
    }

    /* The same look for a start, which fails on it. */
    async checkPlace(chatId: string): Promise<void> {
        const look = await this.lookAtPlace(chatId);
        if (look.kind !== 'open') {
            throw new RoutineError('environment-not-ready', look.reason);
        }
    }

    /* A turn owed to a run's chat was refused, so the run ends on that. One noted as done is not when what it had out (`unfinished`) can no longer come back to it. */
    async turnRefused(chatId: string, reason: string, unfinished: boolean): Promise<void> {
        const run = this.deps.runs.ofChat(chatId);
        if (run !== undefined && (LIVE.has(run.state) || (unfinished && run.state === 'done'))) {
            await this.deps.runs.put({ ...run, state: 'failed', endedAt: this.deps.now(), error: reason });
            this.deps.onChanged(run.projectId);
        }
    }

    /* Why a run's agent may not go on where its project is now; null while that is where its routine was approved. */
    private elsewhere(run: KeptRun): string | null {
        const environment = this.deps.environmentOf(run.projectId);
        if (environment instanceof UnknownEnvironment) {
            return environment.reason;
        }

        return environment === (run.environment ?? null) ? null : ELSEWHERE;
    }

    /* A chat and the ones that opened it, nearest first. */
    private lineOf(chatId: string): string[] {
        const line: string[] = [];
        let current: string | null = chatId;
        while (current !== null && !line.includes(current)) {
            line.push(current);
            current = this.deps.agents.openerOf(current);
        }

        return line;
    }

    private runsOver(chatId: string): KeptRun[] {
        const line = new Set(this.lineOf(chatId));

        return this.deps.runs.all().filter((run) => run.chatId !== undefined && line.has(run.chatId));
    }

    /*
     * The run whose approval a chat works under; null once a person went on with it. A run that ended leaves its chats to the
     * person, so a turn of theirs after that end, in this chat or in one above it before that one opened this, makes the work
     * theirs wherever the project runs. The first turn of a chat an agent opened is that agent's, also when no `origin` says so.
     */
    private async approvedBy(chatId: string): Promise<KeptRun | null> {
        const { agents, runs } = this.deps;
        let openedAt = Infinity;
        let personAt = -Infinity;
        for (const current of this.lineOf(chatId)) {
            const turns = (await agents.items(current)).filter((item) => item.kind === 'turn');
            const sent = agents.openerOf(current) === null ? turns : turns.slice(1);
            for (const turn of sent) {
                if (turn.origin !== 'agent' && turn.createdAt <= openedAt) {
                    personAt = Math.max(personAt, turn.createdAt);
                }
            }
            const run = runs.ofChat(current, openedAt);
            if (run !== undefined) {
                return run.endedAt !== undefined && personAt > run.endedAt ? null : run;
            }
            openedAt = turns[0]?.createdAt ?? openedAt;
        }

        return null;
    }

    /* Notes what an agent run's chat does now: a wait on a person, its end, a limit. An observer only notes, so ending the CLI of a run that ended is owed to the outbox. */
    async observe(chatId: string, info: ChatInfo): Promise<void> {
        const run = this.deps.runs.ofChat(chatId);
        if (run === undefined || !LIVE.has(run.state)) {
            return;
        }
        const now = chatState(info, run);
        const waited = run.waited === true || now.state === 'needs-you';
        if (now.state === run.state && waited === (run.waited === true) && now.limitUntil === run.limitUntil) {
            return;
        }
        const ended = now.state === 'done' || now.state === 'failed';
        const { limitUntil: _limitUntil, ...kept } = run;
        await this.deps.runs.put({
            ...kept,
            state: now.state,
            ...(waited ? { waited } : {}),
            ...(now.limitUntil === undefined ? {} : { limitUntil: now.limitUntil }),
            ...(ended ? { endedAt: this.deps.now() } : {}),
            ...(now.error === undefined ? {} : { error: now.error })
        });
        // A run's chat is on no canvas, so nobody closes it: its idle CLI would stay for good.
        if (ended) {
            await this.deps.outbox.enqueue(run.projectId, chatId, { kind: 'end-run-process', payload: { runId: run.runId } });
        }
        this.deps.onChanged(run.projectId);
    }

    /* A run whose chat never opened or whose turn could not be resumed, such as on an account that is gone: without this it counts as starting and every later run as an overlap. */
    async startFailed(chatId: string, error: string): Promise<void> {
        const run = this.deps.runs.ofChat(chatId);
        if (run === undefined || !LIVE.has(run.state)) {
            return;
        }
        await this.deps.runs.put({ ...run, state: 'failed', endedAt: this.deps.now(), error });
        this.deps.onChanged(run.projectId);
    }

    /* What a version published from a run's chat records of the routine; nothing for any other chat. */
    provenanceOf(chatId: string): Pick<ArtifactProvenance, 'routineId' | 'runId'> | null {
        const run = this.deps.runs.ofChat(chatId);
        return run === undefined ? null : { routineId: run.routineId, runId: run.runId };
    }

    /* A project may be in another place now, where other routines are approved. */
    async placeMoved(key: PlaceKey): Promise<void> {
        for (const { projectId } of await this.deps.projects()) {
            if (projectKey(projectId) === key) {
                await this.changed(projectId);
            }
        }
    }

    /* Owes the next time of every routine of a project that runs here, and drops what is owed for one that no longer does. */
    async schedule(projectId: string): Promise<void> {
        // No approval can be looked up now, which is no reason to drop what an approved routine is owed.
        if (this.deps.environmentOf(projectId) instanceof UnknownEnvironment) {
            return;
        }
        const document = await this.deps.store.fresh(projectId);
        const owed = this.deps.outbox.ofKind('routine-run').filter((entry) => entry.projectId === projectId);
        const known = new Set(document.routines.map((stored) => routineTarget(projectId, stored.routine.id)));
        for (const entry of owed) {
            // A routine missing from a broken file may be back once a person repairs it, with the time it is owed.
            if (!known.has(entry.target) && !document.broken) {
                await this.deps.outbox.remove(entry.id);
            }
        }
        for (const stored of document.routines) {
            await this.owe(projectId, document.folder, stored);
        }
    }

    private async changed(projectId: string): Promise<void> {
        await this.schedule(projectId);
        this.deps.onChanged(projectId);
    }

    /* Puts the one entry a routine is owed in place: none while it does not run here, its next time otherwise. `handled` is the entry that runs now, which the worker removes. */
    private async owe(projectId: string, folder: string, stored: StoredRoutine, handled?: string): Promise<void> {
        const target = routineTarget(projectId, stored.routine.id);
        const now = this.deps.now();
        const owed = this.owedOf(target).filter((entry) => entry.id !== handled);
        const next = this.nextOf(projectId, folder, stored, now);
        const kept = this.standing(projectId, folder, stored, owed, now) ?? owed.find((entry) => entry.payload.due === next);

        for (const entry of owed) {
            if (entry !== kept) {
                await this.deps.outbox.remove(entry.id);
            }
        }

        if (kept === undefined && next !== null) {
            const payload = { routineId: stored.routine.id, due: next, timeZone: this.deps.timeZone() };
            await this.deps.outbox.enqueue(projectId, target, { kind: 'routine-run', payload }, next);
        }
    }

    private owedOf(target: string): RoutineRunEntry[] {
        return this.deps.outbox.ofKind('routine-run').filter((entry) => entry.target === target);
    }

    /*
     * The entry that runs although the schedule no longer names its time as the next: one that came due while the
     * machine was off or asleep, or one owed in another time zone whose time has already passed in this one.
     */
    private standing(projectId: string, folder: string, stored: StoredRoutine, owed: readonly RoutineRunEntry[], now: number): RoutineRunEntry | undefined {
        if (!this.runsHere(projectId, folder, stored)) {
            return undefined;
        }

        const timeZone = this.deps.timeZone();
        const next = nextDue(stored.routine.schedule, now, timeZone);

        return owed.find(({ payload }) => {
            const { due } = payload;

            return dueHere(payload, timeZone) <= now && (due <= now || next === null || due < next) && this.hasTime(stored, payload);
        });
    }

    /* Whether the schedule, which may have changed since, still has an owed time, in the zone it was owed in. */
    private hasTime(stored: StoredRoutine, { due, timeZone = this.deps.timeZone() }: RoutineRunEntry['payload']): boolean {
        return nextDue(stored.routine.schedule, due - 1, timeZone) === due;
    }

    /* The next time a person is shown: the one owed from before a move, else the next one of the schedule. */
    private nextShown(projectId: string, folder: string, stored: StoredRoutine, now: number): number | null {
        const standing = this.standing(projectId, folder, stored, this.owedOf(routineTarget(projectId, stored.routine.id)), now);

        return standing !== undefined && standing.payload.due > now ? standing.payload.due : this.nextOf(projectId, folder, stored, now);
    }

    private nextOf(projectId: string, folder: string, stored: StoredRoutine, now: number): number | null {
        if (!this.runsHere(projectId, folder, stored)) {
            return null;
        }
        return nextDue(stored.routine.schedule, now, this.deps.timeZone());
    }

    private runsHere(projectId: string, folder: string, stored: StoredRoutine): boolean {
        return this.approved(projectId, folder, stored) && stored.local.pausedAt === undefined;
    }

    private placeOf(projectId: string, folder: string): ApprovalPlace {
        return { folder, environment: this.deps.environmentOf(projectId) };
    }

    /* The environment of a project, for what needs one; throws with the reason while nobody can tell. */
    private knownEnvironment(projectId: string): string | null {
        const environment = this.deps.environmentOf(projectId);
        if (environment instanceof UnknownEnvironment) {
            throw new RoutineError('environment-not-ready', environment.reason);
        }
        return environment;
    }

    private approved(projectId: string, folder: string, stored: StoredRoutine): boolean {
        return this.deps.approvals.has(this.placeOf(projectId, folder), approvalKey(stored.routine.id), digestOf(stored.routine));
    }

    private busy(projectId: string, routineId: string): boolean {
        const latest = this.deps.runs.of(projectId, routineId).find((run) => run.state !== 'skipped');
        return latest !== undefined && LIVE.has(this.liveState(latest).state);
    }

    private liveState(run: RoutineRun): Pick<RoutineRun, 'state' | 'limitUntil' | 'error'> {
        if (!LIVE.has(run.state)) {
            return run;
        }
        if (run.chatId === undefined) {
            return this.live.has(run.runId) ? run : { state: 'failed', error: RESTARTED };
        }
        const info = this.deps.agents.info(run.chatId);
        if (info === undefined) {
            return this.deps.agents.starting(run.chatId) ? { state: 'starting' } : run;
        }
        // In one chat that runs on, only the newest run is the one the chat is doing now.
        if (this.deps.runs.ofChat(run.chatId)?.runId !== run.runId) {
            return run;
        }
        return chatState(info, run);
    }

    private async begin(
        project: { projectId: string; name: string },
        folder: string,
        stored: StoredRoutine,
        start: { runId: string; kind: RoutineRunKind; due: number; missed?: number[] }
    ): Promise<RoutineRun> {
        const { routine } = stored;
        // Read right after the approval was, so what runs is in the place that approval was for.
        const environment = this.knownEnvironment(project.projectId);
        const base: KeptRun = { ...start, environment, routineId: routine.id, projectId: project.projectId, at: this.deps.now(), state: 'starting' };
        try {
            if (routine.kind === 'agent') {
                return await this.beginAgent(project.projectId, folder, stored, routine, base);
            }
            if (routine.kind === 'command') {
                const cwd = resolve(folder, routine.cwd ?? '.');
                if (isAbsolute(routine.cwd ?? '.') || !isWithin(folder, cwd)) {
                    throw new RoutineError('routines-invalid', 'The folder of this command is outside the project');
                }
                return await this.beginCommand(base, routine.title, routine.outputKey, () =>
                    this.deps.commands.run({ projectId: project.projectId, environment }, cwd, routine.command, OUTPUT_CAP_BYTES)
                );
            }
            if (routine.kind === 'launch') {
                const { launches } = this.deps;
                if (!(await launches.approved(project.projectId, routine.launchId))) {
                    const run: KeptRun = { ...base, state: 'skipped', skipped: 'held' };
                    await this.deps.runs.put(run);
                    return run;
                }
                const started = await launches.run(project.projectId, routine.launchId);
                if (started.outcome !== 'started') {
                    const run: KeptRun = { ...base, state: 'skipped', skipped: started.outcome === 'busy' ? 'overlap' : 'held' };
                    await this.deps.runs.put(run);
                    return run;
                }
                return await this.beginCommand(base, routine.title, routine.outputKey, () => started.ended);
            }
            throw new RoutineError('routines-invalid', 'This machine does not know what this routine runs');
        } catch (e) {
            const run: KeptRun = { ...base, state: 'failed', endedAt: this.deps.now(), error: errorText(e) };
            await this.deps.runs.put(run);
            return run;
        }
    }

    private async beginAgent(projectId: string, folder: string, stored: StoredRoutine, routine: AgentRoutine, base: KeptRun): Promise<RoutineRun> {
        const previous = this.deps.output.latest(projectId, routine.outputKey);
        const message: RunMessage = { prompt: routine.prompt, brief: runBrief(routine, formatDue(base.due, this.deps.timeZone()), previous, base.kind) };
        if (routine.perRun === 'continue') {
            const last = this.deps.runs.of(projectId, routine.id).find((run) => run.chatId !== undefined);
            if (
                last?.chatId !== undefined &&
                (await this.deps.agents.exists(last.chatId)) &&
                this.deps.agents.adapt(last.chatId, routine, stored.local.account)
            ) {
                const run: KeptRun = { ...base, chatId: last.chatId, state: 'running', turnsBefore: this.deps.agents.info(last.chatId)?.usage.turns ?? 0 };
                await this.deps.runs.put(run);
                if (!(await this.deps.agents.continueIn(last.chatId, message, routine))) {
                    const skipped: KeptRun = { ...base, state: 'skipped', skipped: 'overlap' };
                    await this.deps.runs.put(skipped);
                    return skipped;
                }
                return run;
            }
        }
        const chatId = freshId('chat');
        const run: KeptRun = { ...base, chatId };
        // On disk before the start is owed, so the chat that opens finds the run it belongs to.
        await this.deps.runs.put(run);
        await this.deps.agents.start({
            projectId,
            folder,
            chatId,
            routine,
            ...(stored.local.account === undefined ? {} : { account: stored.local.account }),
            ...message
        });
        return run;
    }

    private async beginCommand(base: KeptRun, title: string, outputKey: string, start: () => Promise<CommandResult>): Promise<RoutineRun> {
        const run: KeptRun = { ...base, state: 'running' };
        // Before the write, during which the run is already listed and would count as one a restart took down.
        this.live.add(run.runId);
        await this.deps.runs.put(run);
        void start()
            .then(async (result) => {
                await this.deps.output
                    .deliver({
                        projectId: run.projectId,
                        key: outputKey,
                        title,
                        requestId: run.runId,
                        provenance: { maker: 'routine', machineId: this.deps.machineId, routineId: run.routineId, runId: run.runId },
                        text: result.output
                    })
                    .catch((e: unknown) => this.log(`Delivering the output of a routine run failed: ${errorText(e)}`));
                await this.deps.runs.put({
                    ...run,
                    state: result.exitCode === 0 ? 'done' : 'failed',
                    exitCode: result.exitCode,
                    endedAt: this.deps.now(),
                    ...(result.exitCode === 0 ? {} : { error: `Exited with code ${result.exitCode}` })
                });
            })
            .catch(async (e: unknown) => {
                await this.deps.runs.put({ ...run, state: 'failed', endedAt: this.deps.now(), error: errorText(e) });
            })
            .catch((e: unknown) => this.log(`Writing down the end of a routine run failed: ${errorText(e)}`))
            .finally(() => {
                this.live.delete(run.runId);
                this.deps.onChanged(run.projectId);
            });
        return run;
    }

    private entryOf(projectId: string, projectName: string, folder: string, stored: StoredRoutine, since: number): RoutineEntry {
        const { routine, shared, local } = stored;
        const digest = shownDigest(routine, this.deps.environmentOf(projectId));
        const approved = this.approved(projectId, folder, stored);
        const madeBy = approved ? undefined : this.deps.authors.of(projectId, routine.id, digestOf(routine));
        const versions = this.deps.output.byRun(projectId, routine.outputKey);
        const runs = this.deps.runs
            .of(projectId, routine.id)
            .filter((run) => run.at >= since || LIVE.has(run.state))
            .slice(0, ROUTINE_LIMITS.runsListed)
            .map(({ environment: _environment, ...run }) => {
                const version = versions.get(run.runId);
                return {
                    ...run,
                    ...this.liveState(run),
                    ...(version === undefined ? {} : { artifactId: version.artifactId, versionId: version.versionId, versionNumber: version.number })
                };
            });
        const latest = this.deps.output.latest(projectId, routine.outputKey);
        return {
            routine,
            projectId,
            projectName,
            shared,
            local,
            digest,
            approved,
            ...(approved || isDeclined({ local, digest }) ? {} : { held: madeBy === undefined ? ('outside' as const) : ('agent' as const) }),
            ...(madeBy === undefined ? {} : { madeBy }),
            next: this.nextShown(projectId, folder, stored, this.deps.now()),
            runs,
            ...(latest === null ? {} : { artifactId: latest.artifactId })
        };
    }

    /* `before` is the routine as it is kept, whose one time may have passed since. */
    private check(routine: Routine, before: Routine | undefined): void {
        if (routine.kind === 'command' && routine.cwd !== undefined && isAbsolute(routine.cwd)) {
            throw new RoutineError('routines-invalid', 'The folder of a command is relative to the project');
        }

        const { schedule } = routine;

        if (schedule.kind !== 'once') {
            return;
        }

        const kept = before?.schedule.kind === 'once' && before.schedule.date === schedule.date && before.schedule.time === schedule.time;
        const now = this.deps.now();
        const timeZone = this.deps.timeZone();

        if (!kept && isPastOnce(schedule, now, timeZone)) {
            throw new RoutineError(
                'routines-invalid',
                `${schedule.date} ${schedule.time} has passed: it is now ${formatDue(now, timeZone)} on this machine (${timeZone}). Pick a later time.`
            );
        }
    }

    private find(document: RoutinesDocument, routineId: string): StoredRoutine {
        const stored = document.routines.find((candidate) => candidate.routine.id === routineId);
        if (stored === undefined) {
            throw new RoutineError('routine-not-found', `This project has no routine ${routineId}`);
        }
        return stored;
    }

    private async projectOf(projectId: string): Promise<{ projectId: string; name: string; folder: string }> {
        const project = (await this.deps.projects()).find((candidate) => candidate.projectId === projectId);
        if (project === undefined) {
            throw new RoutineError('project-not-found', `No project ${projectId} on this machine`);
        }
        return project;
    }
}
