import { ChatError, chatOpener } from '@adecore/agents/chat';
import { WatchedSinks } from '@adecore/agents/host';
import { AccountError } from '@adecore/agents/providers';
import type { AgentRoutine, ChatConfigurePayload, ChatInfo, RoutinePicked, RoutineSkillsPayload, RoutineSkillsResult } from '@ruimte/contracts';
import type { Environments } from '../environments/environments.ts';
import { errorText } from '../error-text.ts';
import type { LaunchRunner } from '../launches/runner.ts';
import { startsApproved, type LaunchStore } from '../launches/store.ts';
import { routineOpener } from '../opener.ts';
import { attachedReferences, type Reference } from '../projects/references.ts';
import { runCommandAt } from '../routines/command-run.ts';
import { machineTimeZone } from '../routines/machine-time-zone.ts';
import { RoutineAuthorStore, RoutineRunStore } from '../routines/routine-runs.ts';
import { RoutineError, RoutineStore } from '../routines/routine-store.ts';
import { Routines, type CommandResult, type RoutineLaunches } from '../routines/routines.ts';
import type { SessionEvent } from '../wire.ts';
import type { AgentStores, AgentsBundle } from './agents.ts';
import type { ArtifactsBundle } from './artifacts.ts';
import type { LaunchesBundle } from './launches.ts';
import type { ProjectsBundle } from './projects.ts';
import { nodeOpener } from './unattended-turns.ts';

/* The clients that asked with `routine.watch`, who hear a project's routines change. */
class RoutineWatchers extends WatchedSinks<SessionEvent> {
    changed(projectId: string): void {
        this.emit({ event: 'routine.changed', payload: { projectId } });
    }
}

export interface RoutinesBundle {
    routines: Routines;
    watchers: RoutineWatchers;
    /* What an agent would run as a skill in a project, for a routine's prompt before its chat exists. */
    skills(payload: RoutineSkillsPayload): Promise<RoutineSkillsResult>;
}

/*
 * The brief of a run that continues its chat. A wake carries no message of the person, so the views and chats
 * the prompt points at are named here; the chat may still open them from the run that started it.
 */
export function continuedBrief(brief: string, picked: RoutinePicked | undefined, lookup: (id: string) => Reference | null): string {
    const { note } = attachedReferences({ chats: picked?.chats, references: picked?.references }, lookup);
    return note === null ? brief : `${brief}\n\n${note}`;
}

/* What ending a chat's CLI asks of the chats, narrow so a test stands in for it. */
export interface RunChats {
    get(chatId: string): { pid: number | null } | undefined;
    restart(chatId: string): Promise<void>;
}

/*
 * Ends the CLI of a chat whose routine run ended and keeps its conversation, which a later message or a run that
 * continues the chat resumes. A chat that took up work again, or whose CLI still holds a command, keeps its
 * process: that one ends when the chat leaves memory.
 */
export async function endRunProcess(chats: RunChats, chatId: string): Promise<void> {
    if (chats.get(chatId)?.pid == null) {
        return;
    }
    try {
        await chats.restart(chatId);
    } catch (e) {
        if (!(e instanceof ChatError) || e.code !== 'chat-busy') {
            throw e;
        }
    }
}

/* What setting a run's chat to its routine asks of the chats, narrow so a test stands in for it. */
export interface AdaptableChats {
    get(chatId: string): { info: Pick<ChatInfo, 'provider' | 'activeTurnId'> } | undefined;
    configure(payload: ChatConfigurePayload): unknown;
}

/*
 * Sets the chat a routine continues to what the routine says now, since a person may have changed its model, mode
 * or account after the chat began. False for another CLI, or an account that cannot read the conversation: the run
 * then starts a chat of its own. A routine that names no account leaves the chat on the one it has.
 */
export function adaptRunChat(chats: AdaptableChats, chatId: string, routine: AgentRoutine, account: string | undefined): boolean {
    const info = chats.get(chatId)?.info;
    if (info === undefined || info.provider !== routine.provider) {
        return false;
    }
    // Somebody is in it, so the run is refused as an overlap and changes nothing.
    if (info.activeTurnId !== null) {
        return true;
    }
    try {
        chats.configure({
            chatId,
            runtimeMode: routine.mode,
            ...(routine.selection === undefined ? {} : { selection: routine.selection }),
            ...(account === undefined ? {} : { account })
        });
    } catch (e) {
        if (e instanceof AccountError && e.code === 'account-incompatible') {
            return false;
        }
        // On its way to another folder, which refuses the run's turn as well.
        if (!(e instanceof ChatError) || e.code !== 'chat-busy') {
            throw e;
        }
    }
    return true;
}

/*
 * How a launch run ended: the text of the one terminal, or for a group the text of each under its name, with the
 * code of the first that failed.
 */
function launchResult(ends: ReadonlyArray<{ name: string; exitCode: number; text: string }>): CommandResult {
    const [only, ...others] = ends;
    const output =
        only !== undefined && others.length === 0
            ? only.text
            : ends.map(({ name, exitCode, text }) => `[${name}, exit code ${exitCode}]\n${text.trimEnd()}\n`).join('\n');

    return { exitCode: ends.find((end) => end.exitCode !== 0)?.exitCode ?? 0, output: new TextEncoder().encode(output) };
}

/* The launches as a routine starts them, in the project folder. `textOf` reads the terminal of a launch by its session. */
export function routineLaunches(store: LaunchStore, runner: LaunchRunner, textOf: (sessionId: string) => Promise<string>): RoutineLaunches {
    return {
        approved: async (projectId, launchId) => startsApproved(await store.resolve(projectId, launchId), await store.resolveAll(projectId)),
        run: async (projectId, launchId) => {
            const result = await runner.start(projectId, launchId, { actor: 'agent' });

            if (result.outcome !== 'started') {
                return { outcome: result.outcome };
            }

            const runs = await runner.startedRuns(projectId, launchId);

            if (runs.length === 0) {
                return { outcome: 'busy' };
            }

            // Read as each one ends, since a restart of it meanwhile would empty its terminal.
            const ends = runs.map(async ({ name, ended }) => {
                const { sessionId, exitCode } = await ended;

                return { name, exitCode: exitCode ?? 1, text: await textOf(sessionId) };
            });

            return { outcome: 'started', ended: Promise.all(ends).then(launchResult) };
        }
    };
}

interface RoutinesInput {
    home: string;
    machineId: string;
    stores: AgentStores;
    agents: AgentsBundle;
    projects: ProjectsBundle;
    launches: LaunchesBundle;
    artifacts: ArtifactsBundle;
    environments: Pick<Environments, 'environmentOf' | 'environmentOfAgent' | 'readyWorkOf' | 'work'>;
}

/* Routines on this machine: their files in each project, what ran and the clock the outbox keeps for them. */
export async function wireRoutines({ home, machineId, stores, agents, projects, launches, artifacts, environments }: RoutinesInput): Promise<RoutinesBundle> {
    const project = projects.store;
    const { chats, outboxLink } = agents;
    const runs = new RoutineRunStore(home);
    const authors = new RoutineAuthorStore(home);
    await Promise.all([runs.load(), authors.load()]);
    const store = new RoutineStore({ folderOf: (projectId) => project.index.folderOf(projectId) });
    const watchers = new RoutineWatchers();
    const placed = (nodeId: string): boolean => project.index.locate(nodeId) !== null;
    const openChat = chatOpener({ chats, placed });
    const versionsUnder = (projectId: string, key: string) => {
        const summary = artifacts.store.list({ projectId }).find((candidate) => candidate.key === key);
        return summary === undefined ? null : artifacts.store.get(summary.artifactId);
    };
    const routines = new Routines({
        store,
        runs,
        authors,
        approvals: stores.commandApprovals,
        environmentOf: (projectId) => environments.environmentOf(projectId),
        projects: async () => (await project.known()).filter((known) => project.index.has(known.projectId)),
        outbox: {
            enqueue: (projectId, target, work, notBefore) => outboxLink.enqueue(projectId, target, work, notBefore),
            ofKind: (kind) => stores.outbox.ofKind(kind),
            remove: (id) => stores.outbox.remove(id)
        },
        agents: {
            start: async ({ projectId, folder, chatId, routine, account, prompt, brief }) => {
                // A hidden agent of the routine: in the project without a canvas, and kept when the routine goes.
                await project.hiddenAgents.put({
                    projectId,
                    openedBy: routineOpener(routine.id),
                    node: { id: chatId, kind: 'chat', title: routine.title, x: 0, y: 0, w: 480, h: 560 }
                });
                await stores.prompts.put(projectId, chatId, prompt, { brief, picked: routine.picked });
                await outboxLink.enqueue(projectId, chatId, {
                    kind: 'start-agent',
                    payload: {
                        node: 'chat',
                        provider: routine.provider,
                        ...(routine.selection === undefined ? {} : { selection: routine.selection }),
                        cwd: folder,
                        runtimeMode: routine.mode,
                        // The mode a person approved is the widest anything the run starts may have.
                        ceiling: routine.mode,
                        ...(account === undefined ? {} : { account })
                    }
                });
            },
            info: (chatId) => chats.get(chatId)?.info,
            starting: (chatId) => stores.outbox.owes('start-agent', chatId),
            continueIn: async (chatId, { prompt, brief }, routine) => {
                const chat = await openChat(chatId);
                if (chat === null || chat.relocating?.() === true || chat.inTurn?.() === true) {
                    return false;
                }
                await routines.checkPlace(chatId);
                const { mentions, skills } = routine.picked ?? {};
                return chat.wake({
                    text: prompt,
                    label: routine.title,
                    taskIds: [],
                    brief: continuedBrief(brief, routine.picked, (id) => artifacts.reference(chatId, id) ?? project.index.referenceBeside(chatId, id)),
                    ...(mentions ? { mentions } : {}),
                    ...(skills ? { skills } : {})
                });
            },
            // Opens a stored chat as well, so what it ran before is known before the run's turn opens.
            exists: async (chatId) => placed(chatId) && (await openChat(chatId)) !== null,
            adapt: (chatId, routine, account) => adaptRunChat(chats, chatId, routine, account),
            runsIn: (chatId) => (chats.get(chatId)?.pid == null ? undefined : environments.environmentOfAgent(chatId)),
            endProcess: (chatId) => endRunProcess(chats, chatId),
            inTurn: (chatId) => {
                const chat = chats.get(chatId);

                return chat?.pid != null && chat.info.activeTurnId !== null;
            },
            openerOf: nodeOpener(stores.lineage, project.hiddenAgents),
            projectOf: (chatId) => project.index.locate(chatId)?.projectId ?? null,
            items: async (chatId) => chats.get(chatId)?.thread.list() ?? (await chats.readChat(chatId))?.items ?? []
        },
        accountsOf: (projectId) => project.index.accountsOf(projectId),
        commands: {
            run: async ({ projectId, environment }, cwd, command, capBytes) => {
                const work = await environments.readyWorkOf(projectId);

                if (environments.environmentOf(projectId) !== environment) {
                    throw new RoutineError('environment-not-ready', 'This project runs somewhere else than where this was approved, so nothing ran');
                }

                return await runCommandAt(work, cwd, command, capBytes);
            }
        },
        launches: routineLaunches(launches.store, launches.runner, async (sessionId) => (await agents.sessions.get(sessionId)?.plainText()) ?? ''),
        output: {
            latest: (projectId, key) => {
                const found = versionsUnder(projectId, key);
                const version = found?.versions[0];
                return found && version ? { artifactId: found.artifact.artifactId, versionId: version.versionId, number: version.number } : null;
            },
            byRun: (projectId, key) => {
                const found = versionsUnder(projectId, key);
                const byRun = new Map<string, { artifactId: string; versionId: string; number: number }>();
                if (found === null) {
                    return byRun;
                }
                for (const version of found.versions) {
                    const runId = version.provenance.runId;
                    if (runId !== undefined && !byRun.has(runId)) {
                        byRun.set(runId, { artifactId: found.artifact.artifactId, versionId: version.versionId, number: version.number });
                    }
                }
                return byRun;
            },
            deliver: async ({ projectId, key, title, requestId, provenance, text }) => {
                await artifacts.artifacts.deliver({
                    projectId,
                    key,
                    title,
                    kind: 'report',
                    requestId,
                    provenance,
                    files: [{ name: 'output.txt', bytes: text }]
                });
            }
        },
        machineId,
        now: () => Date.now(),
        timeZone: () => machineTimeZone(),
        onChanged: (projectId) => watchers.changed(projectId)
    });
    /* A run nothing resumes any more. Its chat would go on waiting for the limit, which keeps the next run out of it, and nobody closes its CLI. */
    const limitGivenUp = async (chatId: string, error: string): Promise<void> => {
        // First, since the chat that stops waiting is read as a run that stopped on the limit alone.
        await routines.startFailed(chatId, error);
        chats.get(chatId)?.lapseResume();
        await endRunProcess(chats, chatId);
    };
    outboxLink.worker.handle('routine-run', (entry) => routines.handle(entry));
    outboxLink.worker.handle('end-run-process', (entry) => endRunProcess(chats, entry.target));
    outboxLink.worker.onParked((entry, error) => {
        if (entry.kind === 'start-agent' || entry.kind === 'resume-run') {
            void routines.startFailed(entry.target, errorText(error)).catch((e: unknown) => console.error('Noting a routine run failed:', errorText(e)));
        }
        if (entry.kind === 'resume-limit' && routines.provenanceOf(entry.target) !== null) {
            void limitGivenUp(entry.target, errorText(error)).catch((e: unknown) => console.error('Noting a routine run failed:', errorText(e)));
        }
    });
    environments.work.onMove((key) => {
        void routines.placeMoved(key).catch((e: unknown) => console.error('Scheduling routines after a project moved failed:', errorText(e)));
    });
    store.onOutsideChange = (projectId) => {
        void routines
            .schedule(projectId)
            .then(() => watchers.changed(projectId))
            .catch((e: unknown) => console.error('Scheduling routines after an outside edit failed:', errorText(e)));
    };
    // An observer hears a chat's thread and never `chat.status`, which goes to clients only; its info events carry the same.
    chats.observe((event) => {
        if (event.event !== 'chat.event') {
            return;
        }
        const { chatId, event: chatEvent } = event.payload;
        if (chatEvent.type === 'info' || chatEvent.type === 'reset') {
            void routines.observe(chatId, chatEvent.info).catch((e: unknown) => console.error('Noting a routine run failed:', errorText(e)));
        }
    });
    const skills = async ({ projectId, provider, account }: RoutineSkillsPayload): Promise<RoutineSkillsResult> => {
        const folder = project.index.folderOf(projectId);
        if (folder === null) {
            throw new RoutineError('project-not-found', `No project ${projectId} on this machine`);
        }
        return { skills: await chats.skillsIn(provider, folder, account) };
    };
    return { routines, watchers, skills };
}
