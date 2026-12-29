import { expect, test } from 'bun:test';
import type { Transport } from '@/transport-api/transport';
import { machinePathOf } from './machine-copy.ts';

test('only a file that exists only inside an environment is copied out', async () => {
    const asked: unknown[] = [];
    const transport = {
        request: async (type: string, payload: unknown) => {
            asked.push([type, payload]);

            return { copy: '/tmp/ruimte-inside-1/a.png' };
        }
    } as unknown as Transport;
    const inside = '/.ruimte-inside/0123456789ab/workspaces/app.worktrees/fix/a.png';

    expect(await machinePathOf(transport, '/home/dev/app/a.png')).toBe('/home/dev/app/a.png');
    expect(asked).toEqual([]);
    expect(await machinePathOf(transport, inside)).toBe('/tmp/ruimte-inside-1/a.png');
    expect(asked).toEqual([['fs.reveal', { path: inside, copyOnly: true }]]);

    await machinePathOf(transport, inside, 1024);
    expect(asked[1]).toEqual(['fs.reveal', { path: inside, copyOnly: true, maxBytes: 1024 }]);
});
