import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FakeWatch } from '@adecore/agents/testing';
import type { CommandApprovals } from '../sessions/command-approvals.ts';
import { SessionError } from '../sessions/manager.ts';
import { LaunchRunner } from './runner.ts';
import { DESCRIBED_ON_MACHINE } from './spelling.ts';
import { LaunchStore, type WorktreeTaskChoices } from './store.ts';

/** The tasks chosen for worktrees, by project, kept in `chosen`. */
export function choicesIn(chosen: Record<string, string> = {}): WorktreeTaskChoices {
    return {
        choiceOf: (projectId) => (chosen[projectId] === undefined ? null : { launchId: chosen[projectId] }),
        choose: async (projectId, launchId) => {
            if (launchId === null) {
                delete chosen[projectId];
            } else {
                chosen[projectId] = launchId;
            }
        }
    };
}

/** The store over project `p1` in `folder`, with its watch faked. */
export function launchStoreFor(
    folder: string,
    approvals: CommandApprovals,
    fake: FakeWatch,
    options: Partial<ConstructorParameters<typeof LaunchStore>[0]> = {}
): LaunchStore {
    return new LaunchStore({
        projects: {
            folderOf: (projectId) => (projectId === 'p1' ? folder : null),
            worktreePaths: () => Promise.resolve([]),
            environmentOf: () => null,
            describedIn: () => Promise.resolve(DESCRIBED_ON_MACHINE)
        },
        approvals,
        afterSettle: choicesIn(),
        beforeStart: choicesIn(),
        seams: fake,
        ...options
    });
}

/** A runner whose sessions all fail to start, as they do in an environment that stopped after it was last asked about. */
export function runnerInStoppedEnvironment(): LaunchRunner {
    return new LaunchRunner({
        store: { environmentOf: () => 'docker/container' } as unknown as LaunchStore,
        sessions: {
            create: () => Promise.reject(new SessionError('spawn-failed', 'the environment is gone')),
            interrupt: () => undefined,
            signal: async () => undefined,
            remove: async () => undefined,
            observeExit: () => () => undefined
        },
        checkCwd: async () => undefined,
        placeOf: async (_projectId, anew) => (anew ? { notReady: 'Start it first.' } : { network: 'net:[42]' })
    });
}

/** Edits the first launch in `launches.json` behind the store's back and delivers the watch event for it. */
export async function editLaunchOnDisk(
    fake: FakeWatch,
    folder: string,
    where: 'shared' | 'private',
    edit: (launch: Record<string, unknown>) => void
): Promise<void> {
    const directory = where === 'shared' ? join(folder, '.ruimte') : join(folder, '.ruimte', 'private');
    const path = join(directory, 'launches.json');
    const file = JSON.parse(await readFile(path, 'utf8'));
    edit(file.launches[0]);
    await writeFile(path, JSON.stringify(file));
    fake.on(directory).emit('launches.json');
    await fake.settle();
}
