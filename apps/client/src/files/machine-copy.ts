import { insideOnlyPath } from '@ruimte/contracts';
import type { Transport } from '@/transport-api/transport';

/*
 * The path on the machine of a file, for what reads only the machine's disk: Quick Look, the clipboard and a browser. A
 * file that exists only inside an environment is copied out to the machine's temporary folder first; that copy is a
 * snapshot and never written back. `maxBytes` refuses a larger copy than the look at it is worth.
 */
export async function machinePathOf(transport: Transport, path: string, maxBytes?: number): Promise<string> {
    if (insideOnlyPath(path) === null) {
        return path;
    }

    const { copy } = await transport.request('fs.reveal', { path, copyOnly: true, ...(maxBytes === undefined ? {} : { maxBytes }) });

    return copy ?? path;
}
