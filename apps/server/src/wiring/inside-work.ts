import { basename } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import type { InsideWork } from '../environments/discard-check.ts';
import type { Environments } from '../environments/environments.ts';
import { onGit } from '../git/executor.ts';
import { gitAt } from '../git/folder-place.ts';
import { agentsInTurn } from '../git/worktree-agents.ts';
import { repositoriesInside, worktreeLosses } from '../git/worktree-losses.ts';
import { mapLimited } from '../map-limited.ts';
import type { DaemonBundles } from './bundles.ts';
import type { Later } from './later.ts';

const MAX_REPOSITORIES_AT_ONCE = 4;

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

            const folder = index.folderOf(projectId);

            return known?.name ?? (folder === null ? null : basename(folder));
        },
        async worktreesInside(projectId, repositories) {
            const folder = folderOf(projectId);
            const key = projectKey(projectId);
            const { work } = environments();
            // In the environment of this very project: by its path alone a repository may count as another project's, in a container of its own.
            const git = gitAt(await work.of(projectId));

            if (git.fs.place.kind === 'machine') {
                throw new Error('the project runs on the machine now.');
            }

            return await onGit(git, async () => {
                const named = [...later.git().addedFolders.ofFolder(folder), ...repositories];
                const found = await mapLimited(await repositoriesInside(folder, named), MAX_REPOSITORIES_AT_ONCE, (path) =>
                    worktreeLosses(later.git().placed.worktrees, path, (at) => work.isCopy(key, at))
                );

                return {
                    looked: found.flatMap(({ looked }) => looked),
                    // A repository is found once from each of its checkouts in the folder.
                    withWork: [...new Map(found.flatMap(({ withWork }) => withWork).map((loss) => [loss.path, loss])).values()]
                };
            });
        },
        async forgetGone(projectId, repository, paths) {
            await onGit(gitAt(await environments().work.of(projectId)), () => later.git().placed.worktrees.forgetGone(repository, paths));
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
