import { expect, jest, test } from 'bun:test';
import { ANSWER_TIMEOUT_MS, type ServerFrame } from '@ruimte/contracts';
import { Dispatcher } from '../dispatcher.ts';
import { launchesArea } from './launches.ts';

test('a start whose environment takes too long is answered with why, before the client gives up', async () => {
    jest.useFakeTimers();

    try {
        const dispatcher = new Dispatcher();
        const runner = { start: () => new Promise<never>(() => undefined) };
        launchesArea({ runner } as never).handlers?.(dispatcher);
        const replies: ServerFrame[] = [];
        const client = { id: 'client-1', closed: false, send: (frame: ServerFrame) => replies.push(frame) };
        const start = dispatcher.handle(client, JSON.stringify({ id: 'start', type: 'launch.start', payload: { projectId: 'p1', launchId: 'web' } }));

        await Promise.resolve();
        jest.advanceTimersByTime(ANSWER_TIMEOUT_MS);
        await start;

        expect(replies).toMatchObject([
            { id: 'start', ok: false, error: { code: 'launch-timeout', message: expect.stringContaining('longer than 50 seconds') } }
        ]);
    } finally {
        jest.useRealTimers();
    }
});
