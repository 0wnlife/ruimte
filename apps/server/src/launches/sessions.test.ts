import { afterEach, expect, test } from 'bun:test';
import type { TerminalPlace } from '../environments/environments.ts';
import { makeHarness, type Harness } from '../sessions/test-helpers.ts';
import { managerSessions } from './sessions.ts';

let harness: Harness | null = null;

afterEach(async () => {
    await harness?.cleanup();
    harness = null;
});

test('a signal for a launch inside an environment goes to its process there, never to the exec client alone', async () => {
    const stopped: string[] = [];
    harness = await makeHarness({
        environments: {
            placeTerminal: (): Promise<TerminalPlace> =>
                Promise.resolve({
                    kind: 'inside',
                    terminal: {
                        shell: 'exec-client',
                        args: ['boot'],
                        stop: (signal: string) => void stopped.push(signal),
                        ended: () => undefined,
                        discard: () => undefined
                    }
                })
        }
    });
    const asked: number[] = [];
    const sessions = managerSessions(harness.manager, async (pid) => {
        asked.push(pid);

        // The exec client leads its own group in the foreground.
        return pid;
    });
    await sessions.create({ sessionId: 'launch-1', cwd: '/workspaces/app', exec: 'bun run dev', env: {} } as Parameters<typeof sessions.create>[0]);

    await sessions.signal('launch-1', 'SIGTERM');

    expect(stopped).toEqual(['TERM']);
    expect(asked).toEqual([]);
});
