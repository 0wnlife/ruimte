import type { DraftLink } from '@/state/text-drafts';
import { transportFor } from '@/transport/index';
import { readLargeText } from '@/transport/large-text';
import { writeMachineText } from '@/transport/write-text';
import { connectionsOn } from '@/workspace/connections';

export function liveDraftLink(endpointId: string): DraftLink | null {
    const transport = transportFor(endpointId);
    if (transport === null) {
        return null;
    }
    return {
        read: async (path) => {
            const read = await transport.request('fs.read', { path });

            return read.kind === 'too-large' ? readLargeText(endpointId, path, read, null) : read;
        },
        write: (path, text, expectedMtime) => writeMachineText(transport, path, text, expectedMtime),
        // The file may be in any project on this page, so each of them is waited for.
        projectOpen: async () => {
            await Promise.all(connectionsOn(endpointId).map(({ projects }) => projects.whenOpen()));
        }
    };
}
