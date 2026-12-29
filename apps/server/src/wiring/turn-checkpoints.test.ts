import { expect, test } from 'bun:test';
import type { PlacedStart } from '../environments/place-resolver.ts';
import type { CheckpointService } from '../git/checkpoints.ts';
import { turnCheckpoints } from './turn-checkpoints.ts';

const FOLDER = '/workspaces/app';

/* Checkpoints that note every folder of the machine they are asked for, over chats that each live where their name says. */
function checkpointsOver(chats: Array<{ chatId: string; cwd: string }>) {
    const asked: string[] = [];
    const note =
        <T>(answer: T) =>
        async (cwd: string): Promise<T> => {
            asked.push(cwd);
            return answer;
        };
    const machine: CheckpointService = {
        take: note('tree'),
        diff: note({ files: [] } as never),
        settle: note({ diff: { files: [] } as never, after: 'after' }),
        head: note('commit')
    };
    const service = turnCheckpoints(machine, {
        chats: () => chats,
        environments: {
            ownerOf: (chatId) => (chatId === 'lost' ? { kind: 'unknown' } : { kind: 'project', projectId: chatId }),
            folderAt: ({ owner, cwd }: PlacedStart) =>
                owner.kind !== 'project' ? { kind: 'unknown' } : owner.projectId === 'inside' ? { kind: 'elsewhere' } : { kind: 'at', path: cwd }
        }
    });

    return { asked, service };
}

test('a chat on the machine has checkpoints of its folder', async () => {
    const { asked, service } = checkpointsOver([{ chatId: 'here', cwd: FOLDER }]);

    expect(await service.take(FOLDER)).toBe('tree');
    expect(await service.head(FOLDER)).toBe('commit');
    expect(asked).toEqual([FOLDER, FOLDER]);
});

test.each(['inside', 'lost'])('a folder a chat that is %s works in is never read on the machine', async (chatId) => {
    const { asked, service } = checkpointsOver([
        { chatId, cwd: FOLDER },
        { chatId: 'here', cwd: '/home/me/app' }
    ]);

    expect(await service.take(FOLDER)).toBeNull();
    expect(await service.diff(FOLDER, 'tree')).toBeNull();
    expect(await service.settle(FOLDER, 'tree')).toBeNull();
    expect(await service.head(FOLDER)).toBeNull();
    expect(asked).toEqual([]);
    expect(await service.take('/home/me/app')).toBe('tree');
});
