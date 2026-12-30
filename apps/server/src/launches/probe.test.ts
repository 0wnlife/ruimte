import { expect, test } from 'bun:test';
import type { PortReach } from '../disk/port-reach.ts';
import { probeFrom } from './probe.ts';

/* What answers on these addresses, and what was asked. */
function reachOver(answers: Record<string, boolean | Error>): PortReach & { asked: string[] } {
    const asked: string[] = [];

    return {
        asked,
        connects: async (host, port) => {
            asked.push(`${host} ${port}`);
            const answer = answers[host] ?? false;

            if (answer instanceof Error) {
                throw answer;
            }

            return answer;
        }
    };
}

test.each(['localhost', '0.0.0.0', '::', '127.0.0.1', '::1'])('a service on %s answers on either loopback', async (host) => {
    const reach = reachOver({ '::1': true });

    expect(await probeFrom(reach, host, 8000)).toBe(true);
    expect(reach.asked).toEqual(['127.0.0.1 8000', '::1 8000']);
});

test('another address is asked as it is', async () => {
    const reach = reachOver({ '10.0.0.2': true });

    expect(await probeFrom(reach, '10.0.0.2', 8000)).toBe(true);
    expect(reach.asked).toEqual(['10.0.0.2 8000']);
});

test('one that cannot be asked is no answer, and leaves the other its own', async () => {
    expect(await probeFrom(reachOver({ '127.0.0.1': new Error('it ended'), '::1': true }), 'localhost', 8000)).toBe(true);
    expect(await probeFrom(reachOver({ '127.0.0.1': new Error('it ended') }), 'localhost', 8000)).toBe(false);
});
