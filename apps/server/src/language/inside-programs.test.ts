import { describe, expect, it } from 'bun:test';
import type { LanguageServerId } from '@ruimte/contracts';
import { instanceKey } from '../disk/place-key.ts';
import { InsidePrograms } from './inside-programs.ts';
import type { InsideExec, WantedProgram } from './inside.ts';

const PROJECT = { projectId: 'p1', folder: '/workspaces/app', inside: { key: instanceKey('ext/box', 'c1'), title: 'Box' } };
const WANTED: WantedProgram[] = [
    { server: 'go', program: 'gopls' },
    { server: 'zig', program: 'zls' }
];

/* An environment whose looks answer when a test says so. */
function rig() {
    const looks: Array<{ resolve(found: Set<LanguageServerId>): void; reject(error: Error): void }> = [];
    const changes: LanguageServerId[][] = [];
    const exec: InsideExec = {
        title: 'Box',
        find: () => {
            const look = Promise.withResolvers<Set<LanguageServerId>>();
            looks.push(look);
            return look.promise;
        },
        spawn: () => {
            throw new Error('nothing starts here');
        }
    };
    const programs = new InsidePrograms({ exec: async () => exec, wanted: () => WANTED, changed: (_projectId, servers) => changes.push([...servers]) });
    const look = async (work: Promise<unknown>, found: Set<LanguageServerId>): Promise<void> => {
        // The exec is made before the look is asked of it.
        await Promise.resolve();
        looks.at(-1)!.resolve(found);
        await work;
    };
    return { programs, changes, looks, look };
}

describe('the servers an environment has', () => {
    it('knows nothing of a server until one looked, and says only what moved', async () => {
        const { programs, changes, look } = rig();
        expect(programs.standing('p1', 'go')).toEqual({ kind: 'unknown' });

        await look(programs.has(PROJECT, 'go'), new Set(['go']));
        expect(programs.standing('p1', 'go')).toEqual({ kind: 'there' });
        expect(programs.standing('p1', 'zig')).toEqual({ kind: 'unknown' });

        await look(programs.look(PROJECT), new Set(['go']));
        expect(programs.standing('p1', 'zig')).toEqual({ kind: 'missing' });
        expect(changes).toEqual([['go'], ['zig']]);
    });

    it('drops the answer of a look the environment went away under', async () => {
        const { programs, changes, look } = rig();
        const late = programs.look(PROJECT);
        programs.lost(PROJECT, 'Box is stopped');

        await look(late, new Set(['go', 'zig']));
        expect(programs.standing('p1', 'go')).toEqual({ kind: 'unreachable', reason: 'Box is not ready: Box is stopped' });
        expect(changes).toEqual([['go', 'zig']]);
    });

    it('keeps the reason a look failed, and forgets it with the next one that did not', async () => {
        const { programs, looks, look } = rig();
        const failing = programs.look(PROJECT);
        await Promise.resolve();
        looks[0]!.reject(new Error('sh is not there'));
        await failing;
        expect(programs.standing('p1', 'zig')).toEqual({ kind: 'unreachable', reason: 'Box is not ready: sh is not there' });

        await look(programs.look(PROJECT), new Set(['zig']));
        expect(programs.standing('p1', 'zig')).toEqual({ kind: 'there' });
        expect(programs.standing('p1', 'go')).toEqual({ kind: 'missing' });
    });
});
