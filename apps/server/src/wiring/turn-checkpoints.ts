import type { ChatInfo } from '@ruimte/contracts';
import type { Environments } from '../environments/environments.ts';
import type { WorkPlaces } from '../environments/work-places.ts';
import type { CheckpointService } from '../git/checkpoints.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';

interface TurnPlaces {
    chats(): Pick<ChatInfo, 'chatId' | 'cwd'>[];
    environments: Pick<Environments, 'folderAt' | 'ownerOf'> & { work: Pick<WorkPlaces, 'at'> };
}

/*
 * The checkpoints of the turns, which name only the folder of the chat. Git runs for them where the work in that folder
 * runs, and there is none while that is not ready. A chat whose project lives in an instance, or whose place cannot be told,
 * has none either: the same path here is other files.
 */
export function turnCheckpoints(checkpoints: CheckpointService, { chats, environments }: TurnPlaces): CheckpointService {
    const isOfMachine = (cwd: string): boolean =>
        chats()
            .filter((chat) => chat.cwd === cwd)
            .every((chat) => {
                const seen = environments.folderAt({ owner: environments.ownerOf(chat.chatId), cwd }, null);

                return seen.kind === 'at' && seen.path === cwd;
            });
    const inPlace = async <T>(cwd: string, work: () => Promise<T | null>): Promise<T | null> => {
        if (!isOfMachine(cwd)) {
            return null;
        }

        const place = await environments.work.at(cwd);

        return place.kind === 'ready' ? await onGit(gitExecutorOn(place.fs), work) : null;
    };

    return {
        take: (cwd) => inPlace(cwd, () => checkpoints.take(cwd)),
        diff: (cwd, tree) => inPlace(cwd, () => checkpoints.diff(cwd, tree)),
        settle: (cwd, tree) => inPlace(cwd, () => checkpoints.settle(cwd, tree)),
        head: (cwd) => inPlace(cwd, () => checkpoints.head(cwd))
    };
}
