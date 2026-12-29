import { expect, test } from 'bun:test';
import type { ProcessGroup, ProcessRow } from '@ruimte/contracts';
import { holdProcesses } from '@/processes/feed';
import { programsIn, programsOf } from '@/processes/running';
import type { Transport } from '@/transport-api/transport';

function process(name: string, depth: number, family: string | null = null): ProcessRow {
    return {
        pid: 1,
        startTime: 1,
        ppid: 0,
        name,
        path: null,
        readable: true,
        cpu: null,
        memory: null,
        diskRead: null,
        diskWrite: null,
        family,
        depth
    };
}

function group(nodeId: string, processes: ProcessRow[], kind: ProcessGroup['kind'] = 'terminal'): ProcessGroup {
    return { id: `${kind}:${nodeId}`, kind, nodeId, cpu: null, memory: null, diskRead: null, diskWrite: null, processes, hidden: 0 };
}

function machine(answer: () => Promise<unknown>) {
    const asked: string[] = [];
    const request = (type: string): Promise<unknown> => {
        asked.push(type);

        return type === 'processes.subscribe' ? answer() : Promise.resolve({});
    };

    return { asked, transport: { request } as unknown as Transport };
}

test('a terminal runs what its shell started, each once and a CLI by its own name', () => {
    const groups = [
        group('one', [process('zsh', 0), process('node', 1, 'claude'), process('vite', 1), process('vite', 1), process('esbuild', 2)]),
        group('two', [process('zsh', 0)])
    ];

    expect(programsOf(groups, 'one')).toEqual(['claude', 'vite']);
    expect(programsOf(groups, 'two')).toEqual([]);
});

test('asking what runs leaves the subscription of the panel alone', async () => {
    const { asked, transport } = machine(() => Promise.resolve({ sample: { groups: [group('one', [process('zsh', 0), process('vim', 1)])] } }));
    const closePanel = holdProcesses(transport);

    expect((await programsIn(transport, ['one'])).get('one')).toEqual(['vim']);
    expect(asked).toEqual(['processes.subscribe']);

    closePanel();
    expect(asked).toEqual(['processes.subscribe', 'processes.unsubscribe']);
});

test('a machine that cannot tell names nothing, and is not asked about no terminal', async () => {
    const { asked, transport } = machine(() => Promise.reject(new Error('No')));

    expect((await programsIn(transport, [])).size).toBe(0);
    expect(asked).toEqual([]);
    expect((await programsIn(transport, ['one'])).get('one')).toEqual([]);
    expect(asked).toEqual(['processes.subscribe', 'processes.unsubscribe']);
});
