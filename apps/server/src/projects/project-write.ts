import { open, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeAtomic } from '@adecore/utils/fs';
import { z } from 'zod';
import { hostFs } from '../disk/host-fs.ts';
import { pathsOf } from '../disk/path-flavor.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { bytesIn, makeFolder, onMachine, removeFile, writeWhole } from './project-disk.ts';
import { privateDirOf, privatePathOf, viewFilePathOf } from './project-files.ts';

const MoveSchema = z.object({ kind: z.enum(['drawing', 'diagram']), viewId: z.string(), shared: z.boolean(), bytes: z.string() });
const WriteSchema = z.object({
    version: z.literal(1),
    before: z.object({ text: z.string().nullable(), private: z.string().nullable() }),
    after: z.object({ text: z.string(), private: z.string() }),
    moves: z.array(MoveSchema)
});
type PendingWrite = z.infer<typeof WriteSchema>;

export interface ProjectWriteIO {
    write: typeof writeAtomic;
    remove(path: string): Promise<void>;
    /* The file system the files are read on and their folders made in; the machine's own without one. */
    fs?: ProjectFs;
}

async function removeDurable(path: string): Promise<void> {
    await rm(path, { force: true });
    if (process.platform !== 'win32') {
        const directory = await open(dirname(path), 'r');
        try {
            await directory.sync();
        } finally {
            await directory.close();
        }
    }
}

export const PROJECT_WRITE_IO: ProjectWriteIO = { write: writeAtomic, remove: removeDurable };

/* The writes of a project's files on its own file system: the machine's keep `machine`, which a test may have replaced. */
export function writeIOOn(fs: ProjectFs, machine: ProjectWriteIO = PROJECT_WRITE_IO): ProjectWriteIO {
    if (onMachine(fs)) {
        return machine;
    }

    return {
        fs,
        write: (path, data, mode) => writeWhole(fs, path, data, mode ?? 0o644),
        remove: (path) => removeFile(fs, path)
    };
}

function fsOf(io: ProjectWriteIO): ProjectFs {
    return io.fs ?? hostFs;
}

export function pendingWritePathOf(path: string): string {
    return pathsOf(path).join(privateDirOf(path), 'pending-save.json');
}

/* A file moved under a save before its first write: nothing was written, so nothing waits on recovery. */
export class ProjectWriteRaced extends Error {}

/* An interrupted save that cannot finish without overwriting an edit made since. */
export class ProjectWriteStuck extends Error {}

function stuck(path: string, why: string): ProjectWriteStuck {
    return new ProjectWriteStuck(
        `The interrupted project save needs recovery: ${why}. Delete ${pendingWritePathOf(path)} to keep the project files as they are now.`
    );
}

function bytesAt(path: string, fs: ProjectFs = hostFs): Promise<Buffer | null> {
    return bytesIn(fs, path);
}

export async function textAt(path: string, fs: ProjectFs = hostFs): Promise<string | null> {
    return (await bytesAt(path, fs))?.toString('utf8') ?? null;
}

export async function writeChangedFiles(files: ReadonlyArray<{ path: string; after: string | null }>, io: ProjectWriteIO): Promise<void> {
    for (const file of files) {
        if (file.after !== null && (await textAt(file.path, fsOf(io))) !== file.after) {
            await makeFolder(fsOf(io), fsOf(io).path.dirname(file.path));
            await io.write(file.path, file.after, 0o644, { durable: true });
        }
    }
}

function movePaths(path: string, move: PendingWrite['moves'][number]) {
    return {
        from: viewFilePathOf(path, move.kind, move.viewId, move.shared ? [] : [move.viewId]),
        to: viewFilePathOf(path, move.kind, move.viewId, move.shared ? [move.viewId] : [])
    };
}

async function checkMove(path: string, move: PendingWrite['moves'][number], fs: ProjectFs) {
    const { from, to } = movePaths(path, move);
    const source = await bytesAt(from, fs);
    const target = await bytesAt(to, fs);
    const expected = Buffer.from(move.bytes, 'base64');
    if ((source && !source.equals(expected)) || (target && !target.equals(expected)) || (!source && !target)) {
        throw stuck(path, `the file of ${move.viewId} changed since it started`);
    }
    return { from, to, source, target, expected };
}

function filesOf(path: string, pending: PendingWrite) {
    return [
        { path, before: pending.before.text, after: pending.after.text },
        { path: privatePathOf(path), before: pending.before.private, after: pending.after.private }
    ];
}

/* Recovery never overwrites an edit made after the interrupted save. */
async function checkUnmoved(path: string, pending: PendingWrite, fs: ProjectFs): Promise<void> {
    for (const file of filesOf(path, pending)) {
        const current = await textAt(file.path, fs);
        if (current !== file.before && current !== file.after) {
            throw stuck(path, `${file.path} changed since it started`);
        }
    }
    for (const move of pending.moves) {
        await checkMove(path, move, fs);
    }
}

async function apply(path: string, pending: PendingWrite, io: ProjectWriteIO): Promise<void> {
    await writeChangedFiles(filesOf(path, pending), io);
    for (const move of pending.moves) {
        const { from, to, target, expected } = await checkMove(path, move, fsOf(io));
        if (!target) {
            await makeFolder(fsOf(io), fsOf(io).path.dirname(to));
            await io.write(to, expected, 0o644, { durable: true });
        }
        const { source } = await checkMove(path, move, fsOf(io));
        if (source) {
            await io.remove(from);
        }
    }
    await io.remove(pendingWritePathOf(path));
}

export async function recoverProjectWrite(path: string, io: ProjectWriteIO): Promise<PendingWrite['after'] | null> {
    const text = await textAt(pendingWritePathOf(path), fsOf(io));
    if (text === null) {
        return null;
    }
    const pending = WriteSchema.parse(JSON.parse(text));
    await checkUnmoved(path, pending, fsOf(io));
    await apply(path, pending, io);
    return pending.after;
}

export async function writeProjectFiles(
    path: string,
    after: PendingWrite['after'],
    moved: readonly string[],
    shared: readonly string[],
    io: ProjectWriteIO
): Promise<void> {
    await recoverProjectWrite(path, io);
    const fs = fsOf(io);
    const before = { text: await textAt(path, fs), private: await textAt(privatePathOf(path), fs) };
    const moves: PendingWrite['moves'] = [];
    for (const viewId of moved) {
        for (const kind of ['drawing', 'diagram'] as const) {
            const move = { kind, viewId, shared: shared.includes(viewId), bytes: '' };
            const { from, to } = movePaths(path, move);
            const source = await bytesAt(from, fs);
            if (source === null) {
                continue;
            }
            if (await bytesAt(to, fs)) {
                throw new Error(`The project already has a file of ${viewId} in the folder it moves to. Keep one of the two, then try again`);
            }
            moves.push({ ...move, bytes: source.toString('base64') });
        }
    }
    if (before.text === after.text && before.private === after.private && moves.length === 0) {
        return;
    }
    await makeFolder(fs, privateDirOf(path));
    // The intent is durable before the first project file changes, including every view file's bytes.
    const pending: PendingWrite = { version: 1, before, after, moves };
    await io.write(pendingWritePathOf(path), JSON.stringify(pending), 0o600, { durable: true });
    try {
        await checkUnmoved(path, pending, fs);
    } catch (e) {
        if (!(e instanceof ProjectWriteStuck)) {
            throw e;
        }
        // A pull or a checkout between reading the files and writing the intent.
        await io.remove(pendingWritePathOf(path));
        throw new ProjectWriteRaced('The project changed while you saved. Nothing was saved');
    }
    await apply(path, pending, io);
}
