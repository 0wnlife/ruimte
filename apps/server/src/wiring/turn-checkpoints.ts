import type { ChatInfo } from '@ruimte/contracts';
import type { Environments } from '../environments/environments.ts';
import type { CheckpointService } from '../git/checkpoints.ts';

interface TurnPlaces {
    chats(): Pick<ChatInfo, 'chatId' | 'cwd'>[];
    environments: Pick<Environments, 'folderAt' | 'ownerOf'>;
}

/*
 * The checkpoints of the turns, which name only the folder of the chat. They are taken on the machine, so a folder a
 * chat inside an environment works in, or one whose place cannot be told, has none: the same path here is other files.
 */
export function turnCheckpoints(checkpoints: CheckpointService, { chats, environments }: TurnPlaces): CheckpointService {
    const isHere = (cwd: string): boolean =>
        chats()
            .filter((chat) => chat.cwd === cwd)
            .every((chat) => {
                const seen = environments.folderAt({ owner: environments.ownerOf(chat.chatId), cwd }, null);

                return seen.kind === 'at' && seen.path === cwd;
            });

    return {
        take: async (cwd) => (isHere(cwd) ? await checkpoints.take(cwd) : null),
        diff: async (cwd, tree) => (isHere(cwd) ? await checkpoints.diff(cwd, tree) : null),
        settle: async (cwd, tree) => (isHere(cwd) ? await checkpoints.settle(cwd, tree) : null),
        head: async (cwd) => (isHere(cwd) ? await checkpoints.head(cwd) : null)
    };
}
