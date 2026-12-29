import type { ProcessGroup } from '@ruimte/contracts';
import { holdProcesses } from '@/processes/feed';
import { orNull, type Transport } from '@/transport-api/transport';

/* What a terminal still runs by name, without its shell: a CLI by its own name, whatever runtime it runs on. */
export function programsOf(groups: readonly ProcessGroup[], nodeId: string): string[] {
    const processes = groups.filter((group) => group.kind === 'terminal' && group.nodeId === nodeId).flatMap((group) => group.processes);

    return [...new Set(processes.filter(({ depth }) => depth === 1).map(({ family, name }) => family ?? name))];
}

/* What runs in these terminals right now. Empty for one with only its shell, and for all of them on a machine that cannot tell. */
export async function programsIn(transport: Transport, nodeIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
    if (nodeIds.length === 0) {
        return new Map();
    }

    const letGo = holdProcesses(transport);

    try {
        // What the processes panel asks too, so asking it again changes nothing for that.
        const answer = await orNull('processes.subscribe', transport.request('processes.subscribe', { scope: 'ruimte', sort: 'cpu' }));
        const groups = answer?.sample?.groups ?? [];

        return new Map(nodeIds.map((nodeId) => [nodeId, programsOf(groups, nodeId)]));
    } finally {
        letGo();
    }
}
