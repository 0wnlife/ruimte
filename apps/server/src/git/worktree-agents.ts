import type { ChatInfo, GitRepo, SessionInfo } from '@ruimte/contracts';
import { storedPlace } from '../disk/fs-place.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import { withinLimit } from '../timers.ts';
import { currentGit, gitWithin, realOfGit } from './executor.ts';
import { cachedRepos } from './repo-cache.ts';
import { GitError } from './run.ts';
import type { WorktreeAgent, WorktreeAgents } from './worktree-merge.ts';

/* Where the folder an agent works in is found in the place git runs in; `elsewhere` when nothing there shows it. */
export type AgentFolder = { kind: 'at'; path: string } | { kind: 'elsewhere' } | { kind: 'unknown' };

interface WorktreeAgentSources {
    chats(): readonly ChatInfo[];
    sessions(): readonly SessionInfo[];
    /* The folder of an agent, which is a path of its own project's place, as the machine (null) or an environment (`storedPlace`) has it. */
    folderAt(agent: { nodeId: string; cwd: string }, place: PlaceKey | null): AgentFolder;
    /* Stops a node the way a person stopping it does, ending the agents it opened as well. */
    stopNode(nodeId: string, reason: string): Promise<void>;
}

type AgentLists = Pick<WorktreeAgentSources, 'chats' | 'sessions' | 'folderAt'>;

interface FoundAgent extends WorktreeAgent {
    /* A path of the place the agent runs for: here, or inside for a project that lives there. */
    cwd: string;
    /* In a turn that waits for the person's answer. A finished turn reads as idle, so this one goes on where it was. */
    waiting: boolean;
}

const STOP_REASON = 'the worktree this agent worked in was merged or removed';

// A person waits for this between a click and what it does, so a folder on a stuck volume does not hold it up for long.
const LOOKUP_LIMIT_MS = 3_000;

/* Every chat and terminal. A chat is in a turn while it has one, a terminal while the hooks of its live agent say it runs. */
function everyAgent({ chats, sessions }: AgentLists): FoundAgent[] {
    return [
        ...chats().map((chat) => ({
            nodeId: chat.chatId,
            cwd: chat.cwd,
            working: chat.activeTurnId !== null,
            waiting: false,
            live: chat.running
        })),
        ...sessions().map(({ sessionId, cwd, agent, exited }) => ({
            nodeId: sessionId,
            cwd,
            working: agent?.live === true && agent.status === 'running',
            waiting: agent?.live === true && agent.status === 'needs-you',
            live: !exited
        }))
    ];
}

/* The folder of an agent in the place git runs in, which the paths it is held against are in too. */
function folderHere(sources: AgentLists, agent: FoundAgent): AgentFolder {
    return sources.folderAt(agent, storedPlace(currentGit().fs.place));
}

function cannotTell(where: string): GitError {
    return new GitError('agent-working', `Ruimte cannot tell whether an agent that runs works in ${where}. Stop the agents first.`);
}

/*
 * The chats and terminals working in a worktree, as the daemon sees them: every one whose folder is
 * inside it, and the node the worktree was made for wherever its folder is now.
 */
export function worktreeAgents(sources: WorktreeAgentSources): WorktreeAgents {
    return {
        in(path, nodeId) {
            return everyAgent(sources)
                .filter((agent) => {
                    if (agent.nodeId === nodeId) {
                        return true;
                    }

                    const folder = folderHere(sources, agent);

                    if (folder.kind === 'unknown' && agent.live) {
                        throw cannotTell(path);
                    }

                    return folder.kind === 'at' && gitWithin(path, folder.path);
                })
                .map((agent) => ({ nodeId: agent.nodeId, working: agent.working, live: agent.live }));
        },
        stop: (nodeId) => sources.stopNode(nodeId, STOP_REASON)
    };
}

/*
 * The nodes of the agents in a turn on the files of these checkouts, one that waits for an approval included.
 * An agent works in every repository of its folder, so one in a folder of several counts for each. One in a
 * worktree or a repository nested in a checkout does not count for the checkout around it. Throws while it cannot be
 * told of one of them, since a person asks this before they change those files.
 */
export async function agentsWorkingIn(
    sources: AgentLists,
    checkouts: readonly string[],
    reposOf: (folder: string) => Promise<{ repos: readonly Pick<GitRepo, 'path'>[] }> = cachedRepos,
    realOf: (path: string) => Promise<string | null> = realOfGit
): Promise<string[]> {
    // A project opened through a symlink spells its checkouts that way, while an agent in the same folder may have the real path.
    const sameSpelling = async (paths: readonly string[]): Promise<Set<string>> => {
        const real = paths.map((path) => withinLimit(realOf(path), LOOKUP_LIMIT_MS, () => new Error(`Reading ${path} takes too long.`)));
        const found = await Promise.allSettled(real);

        return new Set(paths.map((path, index) => (found[index]?.status === 'fulfilled' ? (found[index].value ?? path) : path)));
    };

    const working = everyAgent(sources).filter((agent) => agent.working || agent.waiting);
    const folders = working.map((agent) => folderHere(sources, agent));

    if (folders.some((folder) => folder.kind === 'unknown')) {
        throw cannotTell(checkouts.join(', '));
    }

    const [asked, ...lists] = await Promise.all([
        sameSpelling(checkouts),
        ...folders.map(async (folder) => {
            if (folder.kind !== 'at') {
                return new Set<string>();
            }

            try {
                const { repos } = await withinLimit(reposOf(folder.path), LOOKUP_LIMIT_MS, () => new Error(`Reading ${folder.path} takes too long.`));

                return await sameSpelling(repos.map((repo) => repo.path));
            } catch {
                // An agent whose folder cannot be read, or not in time, is in none of these.
                return new Set<string>();
            }
        })
    ]);

    return working.filter((_, index) => [...(lists[index] ?? [])].some((path) => asked.has(path))).map((agent) => agent.nodeId);
}
