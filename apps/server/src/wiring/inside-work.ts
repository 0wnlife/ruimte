import { basename } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import type { InsideWork } from '../environments/discard-check.ts';
import type { Environments } from '../environments/environments.ts';
import { inFolder } from '../git/folder-place.ts';
import { listRepos } from '../git/repos.ts';
import { agentsInTurn } from '../git/worktree-agents.ts';
import { runsFor, worktreeLosses } from '../git/worktree-losses.ts';
import type { DaemonBundles } from './bundles.ts';
import type { Later } from './later.ts';

/* What a rebuild or removal of an environment would lose, read with git inside and from the agents of this machine. */
export function insideWork(later: Later<Pick<DaemonBundles, 'projects' | 'git' | 'agents' | 'environments'>>): InsideWork {
    const folderOf = (projectId: string): string => {
        const folder = later.projects().store.index.folderOf(projectId);

        if (folder === null) {
            throw new Error('the project is not open on this machine.');
        }

        return folder;
    };
    const environments = (): Environments => later.environments().environments;

    return {
        async nameOf(projectId) {
            const { index } = later.projects().store;
            const known = (await later.projects().store.known()).find((project) => project.projectId === projectId);

            return known?.name ?? basename(index.folderOf(projectId) ?? projectId);
        },
        async worktreesWithWork(projectId) {
            const folder = folderOf(projectId);
            const key = projectKey(projectId);
            // Listed anew and all of them: an agent may have made a repository or a worktree a moment ago.
            const { repos } = await inFolder(folder, () => listRepos(folder, later.git().addedFolders.ofFolder(folder), Number.POSITIVE_INFINITY));
            const losses = await Promise.all(
                repos.map(({ path }) =>
                    // One that belongs to another project, or to the machine, is not in the way of this one.
                    inFolder(path, async () =>
                        runsFor(key) ? await worktreeLosses(later.git().placed.worktrees, path, (at) => environments().work.isCopy(key, at)) : []
                    )
                )
            );

            // A repository is found once from each of its checkouts in the folder.
            return [...new Map(losses.flat().map((loss) => [loss.path, loss])).values()];
        },
        hasAgentInTurn(projectId) {
            const { index } = later.projects().store;
            const folder = index.folderOf(projectId);
            const owner = insideOwnerOf(projectKey(projectId));
            const { chats, sessions } = later.agents();

            return agentsInTurn({ chats: () => chats.list(), sessions: () => sessions.list() }).some(({ nodeId, cwd }) => {
                const placing = index.projectsPlacing(nodeId);

                // One no project has saved yet goes by the folder it works in.
                return placing.length > 0 ? placing.includes(projectId) : readInsideOnly(cwd)?.owner === owner || (folder !== null && isWithin(folder, cwd));
            });
        }
    };
}
