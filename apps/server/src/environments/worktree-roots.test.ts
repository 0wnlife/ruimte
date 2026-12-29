import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InsideWorktreeRoots } from './worktree-roots.ts';

const PLACE = 'ext/containers/box';

/* A probe that answers each `<folder> <root>` pair from `answers`, keyed by the folder, and notes what it was asked. */
function probeOf(answers: Record<string, string>) {
    const asked: string[][] = [];
    const probe = async (args: string[]): Promise<string> => {
        asked.push(args);
        const lines: string[] = [];

        for (let i = 0; i < args.length; i += 2) {
            lines.push(answers[args[i]!] ?? '');
        }

        return `${lines.join('\n')}\n`;
    };

    return { probe, asked };
}

describe('where the worktrees of a folder inside go', () => {
    let home: string;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'ruimte-worktree-roots-'));
    });

    afterEach(async () => {
        await rm(home, { recursive: true, force: true });
    });

    test('stay beside a folder the user inside may write beside', async () => {
        const roots = new InsideWorktreeRoots();
        const { probe, asked } = probeOf({ '/workspaces/app': 'writable' });

        await roots.decide(PLACE, ['/workspaces/app'], '/home/node', probe);

        expect(asked).toEqual([['/workspaces/app', '/workspaces/worktree/app']]);
        expect(roots.rootOf(PLACE, '/workspaces/app')).toBe('/workspaces/worktree/app');
    });

    test('go under the home inside when the folder beside it cannot be made', async () => {
        const roots = new InsideWorktreeRoots();

        await roots.decide(PLACE, ['/workspaces/app', '/srv/app'], '/home/node', probeOf({ '/workspaces/app': 'refused', '/srv/app': 'refused' }).probe);

        expect(roots.rootOf(PLACE, '/workspaces/app')).toBe('/home/node/worktree/app');
        // A second folder of the same name gets a root of its own.
        expect(roots.rootOf(PLACE, '/srv/app')).toMatch(/^\/home\/node\/worktree\/app-[0-9a-f]{8}$/);
        // Another instance decided nothing.
        expect(roots.rootOf('ext/containers/other', '/workspaces/app')).toBe('/workspaces/worktree/app');
    });

    test('stay beside when that root already holds worktrees, even where nothing new could be made', async () => {
        const roots = new InsideWorktreeRoots();

        await roots.decide(PLACE, ['/workspaces/app'], '/home/node', probeOf({ '/workspaces/app': 'holds' }).probe);

        expect(roots.rootOf(PLACE, '/workspaces/app')).toBe('/workspaces/worktree/app');
    });

    test('decide nothing for a folder that is missing, a probe that fails or an answer not understood', async () => {
        const roots = new InsideWorktreeRoots();

        await roots.decide(
            PLACE,
            ['/workspaces/gone', '/workspaces/odd'],
            '/home/node',
            probeOf({ '/workspaces/gone': 'missing', '/workspaces/odd': '???' }).probe
        );
        await roots.decide(PLACE, ['/workspaces/app'], '/home/node', () => Promise.reject(new Error('no exec')));
        // Without a home inside there is nowhere else to go.
        await roots.decide(PLACE, ['/workspaces/web'], '', probeOf({ '/workspaces/web': 'refused' }).probe);

        expect(roots.rootOf(PLACE, '/workspaces/gone')).toBe('/workspaces/worktree/gone');
        expect(roots.rootOf(PLACE, '/workspaces/app')).toBe('/workspaces/worktree/app');
        expect(roots.rootOf(PLACE, '/workspaces/web')).toBe('/workspaces/worktree/web');

        const { probe, asked } = probeOf({ '/workspaces/app': 'refused' });
        await roots.decide(PLACE, ['/workspaces/app'], '/home/node', probe);

        expect(asked).toHaveLength(1);
        expect(roots.rootOf(PLACE, '/workspaces/app')).toBe('/home/node/worktree/app');
    });

    test('keep a decision across a restart, asking nothing again', async () => {
        const path = join(home, 'environment-worktrees.json');
        await new InsideWorktreeRoots(path).decide(PLACE, ['/workspaces/app/'], '/home/node', probeOf({ '/workspaces/app': 'refused' }).probe);

        const again = new InsideWorktreeRoots(path);
        const { probe, asked } = probeOf({ '/workspaces/app': 'writable' });
        await again.decide(PLACE, ['/workspaces/app'], '/home/node', probe);

        expect(asked).toEqual([]);
        expect(again.rootOf(PLACE, '/workspaces/app')).toBe('/home/node/worktree/app');
    });
});
