import { expect, test } from 'bun:test';
import { hostFs } from '../disk/host-fs.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import type { PlacedStart } from '../environments/place-resolver.ts';
import type { CheckpointService } from '../git/checkpoints.ts';
import { currentGit } from '../git/executor.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { turnCheckpoints } from './turn-checkpoints.ts';

const FOLDER = '/workspaces/app';

/* Checkpoints that note every folder of the machine they are asked for, over chats that each live where their name says. */
function checkpointsOver(chats: Array<{ chatId: string; cwd: string }>, place: FsLookup = { kind: 'ready', fs: hostFs }) {
    const asked: string[] = [];
    const places: string[] = [];
    const note =
        <T>(answer: T) =>
        async (cwd: string): Promise<T> => {
            asked.push(cwd);
            places.push(currentGit().fs.place.kind);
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
            work: { at: async () => place },
            ownerOf: (chatId) => (chatId === 'lost' ? { kind: 'unknown' } : { kind: 'project', projectId: chatId }),
            folderAt: ({ owner, cwd }: PlacedStart) =>
                owner.kind !== 'project' ? { kind: 'unknown' } : owner.projectId === 'inside' ? { kind: 'elsewhere' } : { kind: 'at', path: cwd }
        }
    });

    return { asked, places, service };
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

test('a chat of a bound project has its checkpoints taken inside, and none while its environment is not ready', async () => {
    const chats = [{ chatId: 'bound', cwd: FOLDER }];
    const ready = checkpointsOver(chats, { kind: 'ready', fs: new FakeProjectFs({ place: { kind: 'mounted', id: projectKey('bound'), life: 1 } }) });
    const stopped = checkpointsOver(chats, { kind: 'not-ready', reason: 'stopped' });

    expect(await ready.service.take(FOLDER)).toBe('tree');
    expect(ready.places).toEqual(['mounted']);
    expect(await stopped.service.take(FOLDER)).toBeNull();
    expect(stopped.asked).toEqual([]);
});
