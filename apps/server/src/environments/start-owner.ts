import { CodedError } from '@adecore/agents';

/*
 * The project a start belongs to, which alone decides where it runs: never the folder it starts in, since a folder of a
 * bound project can hold another project, and a worktree of one lies outside its folder.
 */
export type StartOwner =
    | { kind: 'project'; projectId: string }
    // A start of Ruimte's own that belongs to no project, such as a CLI's login.
    | { kind: 'none' }
    // A node or chat whose project cannot be found.
    | { kind: 'unknown' };

export class StartOwnerError extends CodedError<'wrong-project'> {}

/* Carries a chat's id to where its CLI starts (`Environments.ofProcess`). Whoever starts a CLI takes it out again: none gets it. */
export const CHAT_ID_VARIABLE = 'RUIMTE_CHAT_ID';

export function withoutChatId(env: Readonly<Record<string, string>>): Record<string, string> {
    const { [CHAT_ID_VARIABLE]: _chatId, ...rest } = env;

    return rest;
}

/*
 * Who owns the start of a node: the project that holds it (`saved`), else the one the client named for a node no save has
 * written yet. A client that names another project than the one that holds the node is refused, since it could otherwise
 * pick where that node runs. A node two projects hold, as a copied project file makes one, is the one that was named.
 */
export function ownerOfNode(saved: readonly string[], named: string | undefined, knows: (projectId: string) => boolean): StartOwner {
    if (named !== undefined && saved.length > 0 && !saved.includes(named)) {
        throw new StartOwnerError('wrong-project', 'This node belongs to another project than the one it was started for');
    }

    const projectId = named ?? (saved.length === 1 ? saved[0] : undefined);

    return projectId !== undefined && (saved.length > 0 || knows(projectId)) ? { kind: 'project', projectId } : { kind: 'unknown' };
}
