import { dirname } from 'node:path';
import { isBelow } from '@adecore/utils/path';
import { z } from 'zod';
import { heldFiles, isLinkInTheWay } from './held-files.ts';
import { makeOwnFolder, readOwnText } from './own-files.ts';
import { PROJECT_WRITE_IO, writeChangedFiles, type ProjectWriteIO } from './project-write.ts';

const IntentSchema = z.object({
    version: z.literal(1),
    files: z.array(z.object({ path: z.string(), before: z.string().nullable(), after: z.string().nullable() }))
});

/* `null` before means the file is absent; `null` after means it is left as it is. */
export interface PairedFile {
    path: string;
    before: string | null;
    after: string | null;
}

/* A file moved under a write before its first byte was written: nothing changed, so nothing waits on recovery. */
export class PairedWriteRaced extends Error {}

/* An interrupted write that cannot finish without overwriting an edit made since. */
export class PairedWriteStuck extends Error {}

interface PairedWriteTargets {
    readonly root: string;
    readonly paths: readonly string[];
}

/* The files of a recovery, read and written only through folders held open, so a link that appears meanwhile leads nowhere. */
function recoveryFiles(intentPath: string, targets: PairedWriteTargets): Pick<ReturnType<typeof heldFiles>, 'read' | 'write' | 'remove'> {
    const held = heldFiles(targets.root);

    const at = async <T>(path: string, work: () => Promise<T>): Promise<T> => {
        if (!isBelow(targets.root, path)) {
            throw new PairedWriteStuck(`The recovery destination ${path} is outside its storage folder`);
        }

        try {
            return await work();
        } catch (e) {
            if (isLinkInTheWay(e)) {
                throw new PairedWriteStuck(
                    `The recovery destination ${path} passes through a symbolic link. Delete ${intentPath} to keep the files as they are now.`
                );
            }

            throw e;
        }
    };

    return {
        read: (path) => at(path, () => held.read(path)),
        write: (path, text) => at(path, () => held.write(path, text)),
        remove: (path) => at(path, () => held.remove(path))
    };
}

/*
 * Writes files that belong together so that a crash leaves them all before or all after. The intent
 * is durable before the first file changes; recovery finishes it forward. The files are written in the
 * order given, so the one that carries a revision goes last.
 */
export async function writePaired(intentPath: string, files: readonly PairedFile[], io: ProjectWriteIO = PROJECT_WRITE_IO): Promise<void> {
    await makeOwnFolder(dirname(intentPath));
    await io.write(intentPath, JSON.stringify({ version: 1, files }), 0o600, { durable: true });
    for (const file of files) {
        if ((await readOwnText(file.path)) !== file.before) {
            await io.remove(intentPath);
            throw new PairedWriteRaced('The files changed while you saved. Nothing was saved');
        }
    }
    await writeChangedFiles(files, io);
    await io.remove(intentPath);
}

/* Finishes an interrupted `writePaired`, unless a file was edited since; then it says which intent to delete. */
export async function recoverPaired(intentPath: string, targets: PairedWriteTargets): Promise<'none' | 'recovered'> {
    // By its name alone, so a folder a person linked elsewhere stands in the way of nothing without a save to finish.
    if ((await readOwnText(intentPath)) === null) {
        return 'none';
    }
    const held = recoveryFiles(intentPath, targets);
    const text = await held.read(intentPath);
    if (text === null) {
        return 'none';
    }
    const { files } = IntentSchema.parse(JSON.parse(text));
    const paths = new Set(files.map((file) => file.path));

    if (paths.size !== files.length || files.some((file) => !targets.paths.includes(file.path))) {
        throw new PairedWriteStuck(`The interrupted save contains an unexpected destination. Delete ${intentPath} to keep the files as they are now.`);
    }

    const unwritten: { path: string; after: string }[] = [];
    for (const { path, before, after } of files) {
        const current = await held.read(path);
        if (current !== before && current !== after) {
            throw new PairedWriteStuck(`${path} changed since an interrupted save started. Delete ${intentPath} to keep the files as they are now.`);
        }
        if (after !== null && current !== after) {
            unwritten.push({ path, after });
        }
    }
    for (const { path, after } of unwritten) {
        await held.write(path, after);
    }
    await held.remove(intentPath);
    return 'recovered';
}
