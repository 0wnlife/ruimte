import type { ChatCore, ChatSession } from '@adecore/agents/chat';
import type { OutboxOutcome } from '@adecore/agents/coordination';
import type { AgentEvent } from '@adecore/agents/host';
import { KeyedSerializer } from '@adecore/utils/async';
import type { LaunchStatus, Worktree } from '@ruimte/contracts';
import { z } from 'zod';
import { bestEffort } from '../best-effort.ts';
import { isInside, pathsOf } from '../disk/paths.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import { errorText } from '../error-text.ts';
import { worktreeKey } from '../git/placed-worktree.ts';
import type { OutboxWork, RunBeforeStartEntry } from '../outbox/outbox.ts';
import { endedText } from './after-settle.ts';
import type { LaunchClock, LaunchRunner } from './runner.ts';
import { LaunchError, waitsForEnvironment, type LaunchStore, type ResolvedLaunch } from './store.ts';
import { loadStoredChat } from './stored-chat.ts';
import { WorktreeChoicesSchema, WorktreeChoiceStore } from './worktree-choices.ts';

const SETUP_LIMIT_MINUTES = 10;
export const SETUP_LIMIT_MS = SETUP_LIMIT_MINUTES * 60_000;

// How much of a failed task's output the chat reads.
const OUTPUT_LINES = 30;
const OUTPUT_CHARS = 3_000;

const FileSchema = z.object({
    // The task each project runs in a new worktree, and when a person chose it.
    choices: WorktreeChoicesSchema,
    // By `worktreeKey`, the worktrees it ran in and when each was made, since a new worktree may take the path of one that is gone.
    prepared: z.record(z.string(), z.object({ projectId: z.string().min(1), madeAt: z.number() }))
});

/*
 * What a person chose to run in a new worktree before its first chat starts, and where it ran. Under
 * `$RUIMTE_HOME` and never in a project file, for the reason `AfterSettleStore` gives.
 */
export class BeforeStartStore extends WorktreeChoiceStore<z.infer<typeof FileSchema>> {
    constructor(options: { path: string; now?: () => number }) {
        super(options, FileSchema, { choices: {}, prepared: {} }, 'no launch prepares a new worktree until a person chooses one again');
    }

    /* The projects that chose a task. */
    projects(): string[] {
        return Object.keys(this.file.choices);
    }

    isPrepared(worktree: string, madeAt: number): boolean {
        return this.file.prepared[worktree]?.madeAt === madeAt;
    }

    markPrepared(projectId: string, worktree: string, madeAt: number): void {
        this.file.prepared[worktree] = { projectId, madeAt };
        this.save();
    }

    /* `present` are the worktrees the project has at this moment; what is kept of any other goes. */
    forgetGone(projectId: string, present: ReadonlySet<string>): void {
        const gone = Object.entries(this.file.prepared).filter(([path, entry]) => entry.projectId === projectId && !present.has(path));

        if (gone.length === 0) {
            return;
        }

        for (const [path] of gone) {
            delete this.file.prepared[path];
        }

        this.save();
    }
}

type OpeningChat = Pick<ChatSession, 'id' | 'info' | 'addNote' | 'beginRelocate' | 'endRelocate'>;

export interface BeforeStartDeps {
    store: BeforeStartStore;
    chats: Pick<ChatCore, 'get' | 'loaded' | 'hasStored' | 'create' | 'addNote' | 'deliverNote'>;
    launches: Pick<LaunchStore, 'inWorktree'>;
    runner: Pick<LaunchRunner, 'startIn' | 'ended' | 'stop'>;
    clock: Pick<LaunchClock, 'set'>;
    /* The screen and scrollback of the task's last run; null when there is none. */
    outputOf(projectId: string, launchId: string, worktree: string): Promise<string | null>;
    /* Null as well for a chat a client opens before the project that places it is saved. */
    projectOf(chatId: string): string | null;
    /* Whether another machine gave this chat its task, which never starts a command of this machine's project on its own. */
    isPeerChat(chatId: string): boolean;
    folderOf(projectId: string): string | null;
    /* The `key` of the file system the project lives on, since the same path can be another worktree inside an environment. */
    placeOf(projectId: string): PlaceKey | null;
    /*
     * The worktrees of the repository the folder is in, without the main checkout and without one that is gone, asked with git
     * where the project lives. Refused with `environment-not-ready` while its environment is not ready, which says nothing
     * about them.
     */
    worktreesOf(folder: string, projectId: string): Promise<Pick<Worktree, 'path' | 'projectId' | 'madeAt'>[]>;
    /* The project folder within its repository, which is the same in each of its worktrees. */
    pathInRepo(folder: string, projectId: string): Promise<string>;
    /* Queues the prompt an agent's node was made with, ahead of what was sent since. It stays stored until then, since the queue of a chat loses the brief beside it in a restart. */
    sendFirstPrompt(chatId: string): Promise<void>;
    /* Whether the chat's `run-before-start` entry still stands. */
    owes(chatId: string): boolean;
    enqueue(projectId: string, target: string, work: OutboxWork): Promise<void>;
}

/* What the preparation of a worktree came to: the line a person reads, and what the agent hears before its first prompt. */
interface Outcome {
    note: string;
    preamble: string;
}

/* Why a run is waited for no longer: it took too long, or every chat that waited is gone. */
type Over = 'late' | 'left';

/* One preparation, which every chat that opens in the worktree meanwhile waits for. */
interface Setup {
    entry: RunBeforeStartEntry;
    waiting: Set<string>;
    // Whether its turn came; until then another choice lets its chats go.
    started: boolean;
    over: { promise: Promise<Over>; resolve(over: Over): void };
    letGo(): void;
    outcome: Promise<Outcome | null>;
}

/* What a worktree gets now: the task to run in it, or what its chats hear instead, with null for nothing. */
type Plan = { resolved: ResolvedLaunch; mark(): void } | { outcome: Outcome | null };

/* A chat an entry is being worked off for. */
interface Held {
    leave(): void;
    // Settles once the chat waits no longer and its queue stands as it stays.
    released: Promise<void>;
}

function said(text: string): Outcome {
    return { note: text, preamble: text };
}

function failed(text: string, output: string | null): Outcome {
    const shown = output === null ? '' : `\n\n${output}`;

    return {
        note: `${text}${shown}`,
        preamble: `${text} It prepares a new worktree before you start, so what it sets up may be missing here.${output === null ? '' : ` The end of its output:${shown}`}`
    };
}

/* The machine ends no task on a clock, so a slow one goes on beside the chat. */
function stillRuns(name: string, output: string | null): Outcome {
    const text = `${name} still runs in this worktree after ${SETUP_LIMIT_MINUTES} minutes, so this chat starts now. What it sets up may be missing here until it ends.`;

    return said(output === null ? text : `${text} The end of its output so far:\n\n${output}`);
}

function endOf(output: string | null): string | null {
    const lines = (output ?? '').trimEnd().split('\n').slice(-OUTPUT_LINES).join('\n').slice(-OUTPUT_CHARS).trim();

    return lines === '' ? null : lines;
}

/*
 * Runs a project's chosen task in a new worktree before the first chat in it starts. The chat opens held: what
 * is sent to it queues, and the queue goes out once the task ended, however it ended, or passed the limit.
 * Holding also owes a `run-before-start` entry, so a restart runs the task again instead of leaving the chat waiting.
 */
export class BeforeStartLaunches {
    private readonly deps: BeforeStartDeps;
    // One run at a time per task, since a launch has one session: agents started together prepare their worktrees in turn.
    private readonly runs = new KeyedSerializer();
    // By `worktreeKey`.
    private readonly setups = new Map<string, Setup>();
    private readonly held = new Map<string, Held>();
    // The tasks that passed the limit and still run, which no worktree in line waits for.
    private readonly overdue = new Set<string>();
    // Per project whose environment is not ready, what the preparations that need it wait on (`readyAgain`).
    private readonly unready = new Map<string, { promise: Promise<void>; resolve(): void }>();
    private closed = false;

    constructor(deps: BeforeStartDeps) {
        this.deps = deps;
    }

    /* A chat opens, with its first prompt still to come: held when its worktree is new and a task prepares those. */
    async opening(chat: OpeningChat): Promise<void> {
        if (this.deps.owes(chat.id)) {
            chat.beginRelocate();

            return;
        }

        try {
            const owed = await this.owedFor(chat);

            if (owed === null) {
                return;
            }

            // The hold of a move to another folder: messages queue and nothing else opens a turn until it ends.
            chat.beginRelocate();
            await this.deps.enqueue(owed.projectId, chat.id, { kind: 'run-before-start', payload: owed.payload });
        } catch (e) {
            // A chat has to open either way.
            console.error(`Preparing the worktree of chat ${chat.id} failed:`, errorText(e));

            if (this.deps.chats.get(chat.id)?.isRelocating === true) {
                chat.endRelocate();
            }
        }
    }

    async handle(entry: RunBeforeStartEntry): Promise<OutboxOutcome> {
        const { chats } = this.deps;
        const chatId = entry.target;

        if (!(await loadStoredChat(chats, chatId))) {
            return;
        }

        const { promise: left, resolve: leave } = Promise.withResolvers<'left'>();
        const { promise: released, resolve: release } = Promise.withResolvers<void>();
        this.held.set(chatId, { leave: () => leave('left'), released });

        try {
            const outcome = await Promise.race([this.prepare(entry), left]);

            // The daemon stops: the entry, the first prompt and the queue stay for the next start.
            if (this.closed) {
                return 'wait';
            }

            if (outcome === 'left') {
                // Pauses the queue, so letting go of the chat does not send what waits in it.
                chats.get(chatId)?.cancel();
            } else if (outcome !== null) {
                await chats.deliverNote(chatId, { noteId: `before-start-${entry.payload.madeAt}`, ...outcome });
            }
        } finally {
            if (!this.closed && chats.get(chatId)?.isRelocating === true) {
                await bestEffort('Queueing the first prompt of a chat', this.deps.sendFirstPrompt(chatId));
                chats.get(chatId)?.endRelocate();
            }

            this.held.delete(chatId);
            release();
        }
    }

    /* Stopping the agent that opened a chat drops the entry of that chat, which then waits for nothing. */
    chatEvent(event: AgentEvent): void {
        if (event.event === 'chat.event' && this.held.has(event.payload.chatId) && !this.deps.owes(event.payload.chatId)) {
            this.leave(event.payload.chatId);
        }
    }

    /* The chat is being stopped, deleted or closed with its project; that goes on once the chat waits no longer. */
    async ended(chatId: string): Promise<void> {
        const held = this.held.get(chatId);

        if (held !== undefined) {
            this.leave(chatId);
            await held.released;
        }
    }

    /* The environment of these projects is ready: the preparations that waited for it go on. */
    readyAgain(projectIds: ReadonlySet<string>): void {
        for (const projectId of projectIds) {
            this.unready.get(projectId)?.resolve();
            this.unready.delete(projectId);
        }
    }

    /* A person chose what prepares the worktrees of this project: the ones in line for another task start at once. */
    choiceChanged(projectId: string): void {
        const launchId = this.deps.store.choiceOf(projectId)?.launchId;

        for (const [key, setup] of this.setups) {
            if (!setup.started && setup.entry.projectId === projectId && setup.entry.payload.launchId !== launchId) {
                this.setups.delete(key);
                setup.letGo();
            }
        }
    }

    /* The daemon stops. Every run ends with its session, which must not start the chats that wait for it. */
    close(): void {
        this.closed = true;
    }

    private async owedFor(chat: OpeningChat): Promise<{ projectId: string; payload: RunBeforeStartEntry['payload'] } | null> {
        const { store } = this.deps;
        const placedIn = this.deps.projectOf(chat.id);

        for (const projectId of placedIn === null ? store.projects() : [placedIn]) {
            const choice = store.choiceOf(projectId);
            const folder = choice === null ? null : this.deps.folderOf(projectId);

            if (choice === null || folder === null) {
                continue;
            }

            let worktrees: Awaited<ReturnType<BeforeStartDeps['worktreesOf']>>;

            try {
                worktrees = await this.deps.worktreesOf(folder, projectId);
            } catch (e) {
                // Of a chat no project places yet, this one may have nothing to do with it.
                if (!waitsForEnvironment(e)) {
                    throw e;
                }

                if (placedIn !== null && !isInside(pathsOf(folder), folder, chat.info.cwd)) {
                    // On the chat itself: `chats.addNote` waits until the chat is open, which waits for this.
                    chat.addNote('info', `If this worktree is new, nothing prepared it before this chat: ${errorText(e)}`);
                }

                continue;
            }

            const worktree = worktrees.find(({ path }) => isInside(pathsOf(path), path, chat.info.cwd));

            // Only the register says when a worktree was made, so one made outside Ruimte is not known to be new.
            if (
                worktree?.madeAt === undefined ||
                worktree.madeAt < choice.chosenAt ||
                store.isPrepared(this.keyOf(projectId, worktree.path), worktree.madeAt)
            ) {
                continue;
            }

            if ((placedIn === null && worktree.projectId !== projectId) || this.deps.isPeerChat(chat.id)) {
                continue;
            }

            return { projectId, payload: { launchId: choice.launchId, worktree: worktree.path, madeAt: worktree.madeAt } };
        }

        return null;
    }

    private keyOf(projectId: string, worktree: string): string {
        return worktreeKey({ place: this.deps.placeOf(projectId), path: worktree });
    }

    /* Null when there is nothing to tell the chat. */
    private async prepare(entry: RunBeforeStartEntry): Promise<Outcome | null> {
        const chatId = entry.target;
        const plan = await this.planOf(entry);

        if ('outcome' in plan) {
            return plan.outcome;
        }

        const { name } = plan.resolved.launch;
        const text = `${name} runs in this worktree first, and this chat starts once it ends. Stop ${name} in the launch menu to start sooner.`;
        const items = this.deps.chats.get(chatId)?.thread.list() ?? [];

        // A restart prepares the worktree again, and the note of the first time still stands.
        if (!items.some((item) => item.kind === 'note' && item.text === text)) {
            await this.deps.chats.addNote(chatId, 'info', text);
        }

        return this.held.has(chatId) ? this.join(entry) : null;
    }

    /* The plan once the environment of the project is ready; a chat that is let go meanwhile waits for it no longer (`handle`). */
    private async planOf(entry: RunBeforeStartEntry): Promise<Plan> {
        for (;;) {
            try {
                return await this.planNow(entry);
            } catch (e) {
                if (!waitsForEnvironment(e)) {
                    throw e;
                }

                await this.untilReady(entry.projectId);
            }
        }
    }

    private untilReady(projectId: string): Promise<void> {
        const waiting = this.unready.get(projectId) ?? Promise.withResolvers<void>();
        this.unready.set(projectId, waiting);

        return waiting.promise;
    }

    /* Read again when the turn of a worktree in line comes, since the choice, the command and the approval may have changed by then. */
    private async planNow(entry: RunBeforeStartEntry): Promise<Plan> {
        const { store } = this.deps;
        const { projectId, target: chatId } = entry;
        const { launchId, worktree, madeAt } = entry.payload;
        const key = this.keyOf(projectId, worktree);

        // A person who chose another task or none since takes this one along.
        if (store.isPrepared(key, madeAt) || store.choiceOf(projectId)?.launchId !== launchId || this.deps.isPeerChat(chatId)) {
            return { outcome: null };
        }

        const mark = (): void => store.markPrepared(projectId, key, madeAt);
        const folder = this.deps.folderOf(projectId);
        let worktrees: Awaited<ReturnType<BeforeStartDeps['worktreesOf']>>;

        try {
            worktrees = folder === null ? [] : await this.deps.worktreesOf(folder, projectId);
        } catch (e) {
            if (waitsForEnvironment(e)) {
                throw e;
            }

            // Thrown on, the chat would start and the outbox would then prepare the worktree under it.
            mark();

            return { outcome: said(`The task that prepares this worktree did not start: ${errorText(e)}`) };
        }

        if (folder === null || !worktrees.some((candidate) => candidate.path === worktree && candidate.madeAt === madeAt)) {
            return { outcome: null };
        }

        // Here and not when the run ends, since a worktree made and prepared meanwhile is not in this list.
        store.forgetGone(projectId, new Set(worktrees.map(({ path }) => this.keyOf(projectId, path))));

        let resolved: ResolvedLaunch;

        try {
            resolved = await this.deps.launches.inWorktree(projectId, launchId, pathsOf(folder).join(worktree, await this.deps.pathInRepo(folder, projectId)));
        } catch (e) {
            if (waitsForEnvironment(e)) {
                throw e;
            }

            // The menu shows no launch that is gone, so a person could not turn this off there.
            if (e instanceof LaunchError && e.code === 'launch-not-found') {
                if (store.choiceOf(projectId)?.launchId === launchId) {
                    await store.choose(projectId, null);
                }

                return { outcome: said('The task that prepares new worktrees no longer exists. Choose another in the launch menu.') };
            }

            mark();

            return { outcome: said(`The task that prepares this worktree did not start: ${errorText(e)}`) };
        }

        if (!resolved.approved) {
            mark();

            return {
                outcome: said(
                    `${resolved.launch.name} did not run in this worktree before this chat started. It waits until a person approves its command and environment again in the launch menu.`
                )
            };
        }

        return { resolved, mark };
    }

    private join(entry: RunBeforeStartEntry): Promise<Outcome | null> {
        const { launchId, worktree } = entry.payload;
        const key = this.keyOf(entry.projectId, worktree);
        const running = this.setups.get(key);

        if (running !== undefined) {
            running.waiting.add(entry.target);

            return running.outcome;
        }

        const { promise: dropped, resolve: drop } = Promise.withResolvers<null>();

        const outcome = this.runs.run(`${entry.projectId}\t${launchId}`, async () => {
            // Every chat that waited left while it was in line, or a person chose something else.
            if (this.closed || this.setups.get(key) !== setup) {
                return null;
            }

            setup.started = true;

            try {
                for (;;) {
                    const plan = await this.planOf(entry);

                    // The last chat that waited may have left while the plan waited for the environment.
                    if (this.closed || this.setups.get(key) !== setup) {
                        return null;
                    }

                    if ('outcome' in plan) {
                        return plan.outcome;
                    }

                    const found = await this.run(plan.resolved, worktree, setup.over);

                    if (found === 'not-ready') {
                        continue;
                    }

                    if (found !== null && !this.closed) {
                        plan.mark();
                    }

                    return found;
                }
            } finally {
                if (this.setups.get(key) === setup) {
                    this.setups.delete(key);
                }
            }
        });

        const setup: Setup = {
            entry,
            waiting: new Set([entry.target]),
            started: false,
            over: Promise.withResolvers<Over>(),
            letGo: () => drop(null),
            outcome: Promise.race([outcome, dropped])
        };

        this.setups.set(key, setup);

        return setup.outcome;
    }

    /*
     * Null when every chat that waited left, which leaves the worktree as new as it was, and `not-ready` when the environment
     * of the project stopped before the task started.
     */
    private async run(resolved: ResolvedLaunch, worktree: string, over: Setup['over']): Promise<Outcome | 'not-ready' | null> {
        const { runner, clock } = this.deps;
        const { projectId, launch } = resolved;
        const key = `${projectId}\t${launch.id}`;

        if (this.overdue.has(key)) {
            return failed(`${launch.name} did not run in this worktree, because it was still running somewhere else.`, null);
        }

        const cancelLimit = clock.set(() => over.resolve('late'), SETUP_LIMIT_MS);

        try {
            for (;;) {
                const run = await runner.startIn(resolved, worktree);
                const ended = run.outcome === 'started' ? run.ended : (runner.ended(projectId, launch.id) ?? Promise.resolve(null));
                const first = await Promise.race<LaunchStatus | Over | null>([ended, over.promise]);

                if (first === 'left') {
                    if (run.outcome === 'started') {
                        await bestEffort('Stopping the launch that prepares a worktree', runner.stop(projectId, launch.id, { worktree }));
                    }

                    return null;
                }

                if (first === 'late') {
                    this.overdue.add(key);
                    void ended.finally(() => this.overdue.delete(key));

                    return run.outcome === 'started'
                        ? stillRuns(launch.name, await this.outputEnd(resolved, worktree))
                        : failed(
                              `${launch.name} did not run in this worktree, because it was still running somewhere else after ${SETUP_LIMIT_MINUTES} minutes.`,
                              null
                          );
                }

                // A run a person started, in the project folder or elsewhere; the launch is free now.
                if (run.outcome === 'running' || first === null) {
                    continue;
                }

                const text = endedText(launch.name, first);

                if (first.exitCode === 0 && !first.stopped) {
                    return { note: text, preamble: `${text} It ran in your worktree before you started.` };
                }

                return failed(text, await this.outputEnd(resolved, worktree));
            }
        } catch (e) {
            if (waitsForEnvironment(e)) {
                return 'not-ready';
            }

            return failed(`${launch.name} did not start in this worktree: ${errorText(e)}`, null);
        } finally {
            cancelLimit();
        }
    }

    private async outputEnd({ projectId, launch }: ResolvedLaunch, worktree: string): Promise<string | null> {
        return endOf(await this.deps.outputOf(projectId, launch.id, worktree).catch(() => null));
    }

    private leave(chatId: string): void {
        const held = this.held.get(chatId);
        this.held.delete(chatId);

        for (const [key, setup] of this.setups) {
            if (setup.waiting.delete(chatId) && setup.waiting.size === 0) {
                // Gone from the list at once, so a chat that opens here later starts a run of its own behind this one.
                this.setups.delete(key);
                setup.over.resolve('left');
            }
        }

        held?.leave();
    }
}
