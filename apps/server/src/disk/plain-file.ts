import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/*
 * The text of a plain file of at most `maxBytes`; null for one that is not there, is something else or is larger. For a file
 * whoever made it may have made a pipe, whose open would wait forever, or a link to a device, which has no end.
 */
export async function readPlainFile(path: string, maxBytes: number): Promise<string | null> {
    // Windows has no such flag and no pipe by a path like this one.
    const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null);

    if (handle === null) {
        return null;
    }

    try {
        const found = await handle.stat();

        if (!found.isFile() || found.size > maxBytes) {
            return null;
        }

        // Never more than the size that was judged: the file may grow while it is read.
        const text = Buffer.alloc(found.size);
        const { bytesRead } = await handle.read(text, 0, found.size, 0);

        return text.toString('utf8', 0, bytesRead);
    } catch {
        return null;
    } finally {
        await handle.close();
    }
}
