import { resolve } from 'node:path';
import { CodedError } from '@adecore/agents';
import { FS_WRITE_MAX_BYTES, type FsCreateResult } from '@ruimte/contracts';
import type { Area } from '../area.ts';
import { ReplyTurns } from '../backpressure.ts';
import { bestEffort } from '../best-effort.ts';
import { pieceReply } from '../bytes/piece-reply.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { Dispatcher } from '../dispatcher.ts';
import { browseDirectories, browseInside, browseTarget } from '../fs/browse.ts';
import { planByteWrite, publishBytes, type ByteWrite } from '../fs/byte-uploads.ts';
import { createEntry, planCreate } from '../fs/create.ts';
import { planDelete } from '../fs/delete.ts';
import { findInFile } from '../fs/find-in-file.ts';
import { grepFiles } from '../fs/grep.ts';
import type { InsideCopies } from '../fs/inside-copies.ts';
import {
    indexLinesInside,
    listInside,
    locateInside,
    planCreateInside,
    planDeleteInside,
    planRenameInside,
    readBytesInside,
    readInside,
    writeInside
} from '../fs/inside-files.ts';
import { liesIn, onlyIn } from '../fs/inside-lookup.ts';
import { changeRefusal, InsideError, type InsidePlace, type InsidePlaces } from '../fs/inside-place.ts';
import { grepInside, listInsideFiles, searchInside } from '../fs/inside-search.ts';
import type { InsideWatcher } from '../fs/inside-watch.ts';
import { indexLines } from '../fs/line-index.ts';
import { listDirectory } from '../fs/list.ts';
import { locateFile, type LocateDeps } from '../fs/locate.ts';
import { readBytesWithin } from '../fs/read-bytes-within.ts';
import { readFile } from '../fs/read.ts';
import { planRename } from '../fs/rename.ts';
import { revealInFileManager, revealInside } from '../fs/reveal.ts';
import { listSearchableFiles, searchFiles } from '../fs/search.ts';
import { Uploads, uploadedText } from '../fs/uploads.ts';
import type { FolderWatcher } from '../fs/watch.ts';
import { refuseOutside } from '../fs/within.ts';
import { narrowTo, writeTextFile, type WriteBoundary } from '../fs/write.ts';
import { cachedRepos } from '../git/machine.ts';
import type { FileMove, LanguageHost } from '../language/host.ts';
import type { Timers } from '../timers.ts';
import type { ClientConnection } from '../wire.ts';
import { namedOnce } from './named-once.ts';

class UploadClosedError extends CodedError<'closed'> {}

/* What the machine does for its own files only. */
class NotInsideError extends CodedError<'not-inside'> {}

/* What an edit of a project's servers may touch: the project itself when it runs inside an environment, else what the client that asked may touch on the machine. */
interface EditBounds {
    boundary(): Promise<WriteBoundary>;
    place(): Promise<InsidePlace | null>;
}

/*
 * How the host writes and makes the files a server's edit touches. A server inside names files a process beside it controls,
 * so its edit keeps to its own project and every step goes through the project's files there, also in the folder this machine
 * has. One edit is made in one place: what the first step was judged by holds for the last.
 */
function editsOf({ boundary, place: ask }: EditBounds): Omit<FileMove, 'move'> {
    let asked: Promise<InsidePlace | null> | undefined;
    const placeOf = (): Promise<InsidePlace | null> => (asked ??= ask());

    return {
        refusal: async (paths) => {
            const place = await placeOf();

            return place === null ? null : await changeRefusal(place, paths);
        },
        write: async (path, text) => {
            const place = await placeOf();
            const read = place === null ? await readFile(path) : await readInside(place, path);

            if (read.kind !== 'text') {
                return;
            }
            if (place === null) {
                await writeTextFile(path, text, read.mtime, await boundary());
            } else {
                await writeInside(place, path, text, read.mtime);
            }
        },
        create: async (path, text) => {
            const place = await placeOf();
            const file = { path, kind: 'file' as const, text };

            if (place === null) {
                await createEntry(file, await boundary());
            } else {
                await (await planCreateInside(place, file)).run();
            }
        },
        rename: async (from, to, overwrite) => {
            refuseCrossing(from, to);
            const place = await placeOf();

            await (place === null ? await planRename(from, to, await boundary(), { overwrite }) : await planRenameInside(place, from, to, { overwrite })).run();
        },
        delete: async (path) => {
            const place = await placeOf();

            await (place === null ? await planDelete(path, await boundary()) : await planDeleteInside(place, path)).run();
        }
    };
}

function refuseCrossing(from: string, to: string): void {
    if (readInsideOnly(from)?.owner !== readInsideOnly(to)?.owner) {
        throw new NotInsideError('not-inside', 'A file does not move between this machine and a folder only an environment has');
    }
}

/* What answers for the paths that exist only inside an environment; every other path keeps to the machine's rules. */
export interface InsideFiles {
    places: InsidePlaces;
    watcher: InsideWatcher;
    /* The machine's copies of files inside, for its file manager and what else reads only its disk. */
    copies: InsideCopies;
}

export interface FsDeps {
    watcher: FolderWatcher;
    inside: InsideFiles;
    boundaryOf(clientId: string): Promise<WriteBoundary>;
    machineHome: Pick<MachineHome, 'refuse' | 'policy'>;
    language: Pick<LanguageHost, 'renameFiles' | 'createFiles' | 'deleteFiles' | 'saved'>;
    timers: Timers;
}

/* Where the pieces of an upload go: over a text file read at `expectedMtime`, or as bytes under `fs.writeBytesStart`. */
type UploadTarget = { kind: 'text'; path: string; expectedMtime: number; editOf?: string } | { kind: 'bytes'; write: ByteWrite };

export function fsArea(deps: FsDeps): Area {
    const { watcher, inside } = deps;
    const reads = new ReplyTurns(deps.timers);
    // Text from the editor and bytes from an extension each have a budget of their own, so neither pushes out the other.
    const uploads = new Uploads<UploadTarget>(deps.timers, (target) => target.kind);

    return {
        name: 'fs',
        sources: [watcher, inside.watcher],
        holders: [watcher, inside.watcher],
        handlers: (dispatcher) => {
            registerWatches(dispatcher, deps);
            registerRequests(namedOnce(dispatcher, inside.places), deps, reads, uploads);
        },
        closed: (clientId) => {
            reads.drop(clientId);
            uploads.drop(clientId);
        }
    };
}

/* The project whose servers hear of a change: a path that exists only inside names its own. */
function projectOf(place: InsidePlace | null, named: string): string {
    return place?.projectId ?? named;
}

/* The socket may have closed while the target was judged, and its cleanup ran before the upload existed. */
function refuseClosed(client: ClientConnection): void {
    if (client.closed) {
        throw new UploadClosedError('closed', 'The connection closed before the upload started');
    }
}

/* The watches, each kept under the path the client asked for: that is what it hears of and lets go by. */
function registerWatches(dispatcher: Dispatcher, { watcher, inside, machineHome }: Pick<FsDeps, 'watcher' | 'inside' | 'machineHome'>): void {
    dispatcher.register('fs.watch', async (payload, client) => {
        if (readInsideOnly(payload.path) !== null) {
            await inside.watcher.watch(client.id, payload.path);

            return {};
        }

        await machineHome.refuse(payload.path);
        await watcher.watch(client.id, payload.path, await machineHome.policy());

        // The socket may have closed while the path was judged, and its cleanup ran before this watch existed.
        if (client.closed) {
            watcher.detachAll(client.id);
        }

        return {};
    });

    dispatcher.register('fs.unwatch', (payload, client) => {
        (readInsideOnly(payload.path) === null ? watcher : inside.watcher).unwatch(client.id, payload.path);
        return {};
    });
}

function registerRequests(
    dispatcher: Pick<Dispatcher, 'register'>,
    { inside, boundaryOf, machineHome, language }: Omit<FsDeps, 'watcher' | 'timers'>,
    reads: ReplyTurns,
    uploads: Uploads<UploadTarget>
): void {
    const editsFor = (clientId: string, projectId: string, within?: string): Omit<FileMove, 'move'> =>
        editsOf({
            boundary: async () => await narrowTo(await boundaryOf(clientId), within),
            place: async () => await inside.places.projectPlaceOf(clientId, projectId, within)
        });

    /*
     * Where a request lands that carries out an edit of a project's servers. A server inside an environment chose the path, so
     * the machine never opens it by its name here: whatever runs inside could put a link there after it was judged. Any other
     * request is a person's own and goes by its path.
     */
    const placeFor = async (clientId: string, editOf: string | undefined, path: string, within?: string): Promise<InsidePlace | null> =>
        (editOf === undefined ? null : await inside.places.projectPlaceOf(clientId, editOf, within)) ??
        (await inside.places.heldPlaceOf(clientId, path, within));
    // A client that made the edits itself is carrying out a server's edit.
    const editOf = (payload: { projectId?: string; edits?: boolean }): string | undefined => (payload.edits === false ? payload.projectId : undefined);

    dispatcher.register('fs.browse', async (payload, client) => {
        const target = browseTarget(payload.partialPath, payload.cwd);
        const place = await inside.places.heldPlaceOf(client.id, target.parentPath);

        if (place !== null) {
            return await browseInside(place, target, { hidden: payload.hidden });
        }
        if (payload.cwd) {
            await machineHome.refuse(payload.cwd);
        }

        await machineHome.refuse(target.parentPath);

        return browseDirectories(payload.partialPath, payload.cwd, { hidden: payload.hidden });
    });

    dispatcher.register('fs.search', async (payload, client) => {
        const place = await inside.places.heldPlaceOf(client.id, payload.cwd);

        if (place !== null) {
            return await searchInside(place, payload.cwd, payload.query, payload.limit);
        }

        await machineHome.refuse(payload.cwd);
        return searchFiles(payload.cwd, payload.query, payload.limit, await machineHome.policy());
    });

    dispatcher.register('fs.grep', async (payload, client) => {
        const { cwd, query, regex, caseSensitive, wholeWord, limit } = payload;
        const place = await inside.places.heldPlaceOf(client.id, cwd);

        if (place !== null) {
            return await grepInside(place, cwd, query, { regex, caseSensitive, wholeWord, limit });
        }

        await machineHome.refuse(cwd);
        return grepFiles(cwd, query, { regex, caseSensitive, wholeWord, limit, policy: await machineHome.policy() });
    });

    dispatcher.register('fs.lineIndex', async (payload, client) => {
        const place = await inside.places.heldPlaceOf(client.id, payload.path);

        if (place !== null) {
            return await indexLinesInside(place, payload);
        }

        await machineHome.refuse(payload.path);

        return indexLines(payload);
    });

    dispatcher.register('fs.findInFile', async (payload) => {
        // The search runs in a worker that opens the file itself, on the machine.
        if (readInsideOnly(payload.path) !== null) {
            throw new NotInsideError('not-inside', 'Searching in a file this large does not work inside an environment yet');
        }

        await machineHome.refuse(payload.path);

        return findInFile(payload);
    });

    dispatcher.register('fs.locate', async (payload, client) => {
        const place = await inside.places.heldPlaceOf(client.id, payload.cwd);

        if (place !== null) {
            return await locateInside(place, payload, async (folder) => (await listInsideFiles(place.fs, folder)).files);
        }

        await machineHome.refuse(payload.cwd);

        const deps: LocateDeps = {
            repos: (folder) => cachedRepos(folder),
            policy: await machineHome.policy(),
            list: async (folder) => (await listSearchableFiles(folder)).files
        };
        const folder = payload.folder ?? payload.cwd;
        const folders = [payload.cwd, folder];
        const named = inside.places.nameOf(folder, payload.path, payload.cwd);

        // An agent inside names a file by its path there, which this machine has under another name, or as another file.
        if (named.kind === 'here' || (await liesIn(folders, resolve(payload.cwd, payload.path)))) {
            const { matches } = await locateFile(payload, deps);

            // Tried from every folder of the project, a relative path may climb out of one, where the machine has files of its own.
            return { matches: inside.places.runsInside(folder) ? await onlyIn(folders, matches) : matches };
        }
        if (named.kind === 'not-ready') {
            throw new InsideError('environment-not-ready', named.reason);
        }
        if (named.path === null) {
            return { matches: [] };
        }

        const other = await inside.places.heldPlaceOf(client.id, named.path);
        const request = { ...payload, path: named.path };

        return other === null ? await locateFile(request, deps) : await locateInside(other, request, async () => []);
    });

    dispatcher.register('fs.list', async (payload, client) => {
        const place = await inside.places.heldPlaceOf(client.id, payload.path, payload.within);

        if (place !== null) {
            return await listInside(place, payload.path, { depth: payload.depth, hidden: payload.hidden });
        }

        await machineHome.refuse(payload.path);
        await refuseOutside(payload.path, payload.within);

        return listDirectory(payload.path, { depth: payload.depth, hidden: payload.hidden, policy: await machineHome.policy() });
    });

    dispatcher.register(
        'fs.read',
        async (payload, client) => {
            const place = await placeFor(client.id, payload.editOf, payload.path, payload.within);

            if (place === null) {
                await machineHome.refuse(payload.path);
                await refuseOutside(payload.path, payload.within);
            }
            await reads.take(client);

            // A read that throws ends its turn here; one that answers ends it in `replied`, once its reply is on the channel.
            try {
                return place === null ? await readFile(payload.path, { known: payload.knownVersion, now: Date.now() }) : await readInside(place, payload.path);
            } catch (e) {
                reads.done(client.id);
                throw e;
            }
        },
        { count: (payload) => [{ counter: 'files.opened', once: payload.path }], replied: (_payload, client) => reads.done(client.id) }
    );

    dispatcher.register(
        'fs.write',
        async (payload, client) => {
            const place = await placeFor(client.id, payload.editOf, payload.path, payload.within);

            if (place !== null) {
                const saved = await writeInside(place, payload.path, payload.text, payload.expectedMtime);

                void bestEffort('language.saved', language.saved(payload.path, payload.text));

                return saved;
            }

            await machineHome.refuse(payload.path);
            const boundary = await narrowTo(await boundaryOf(client.id), payload.within);
            const written = await writeTextFile(payload.path, payload.text, payload.expectedMtime, boundary);

            void bestEffort('language.saved', language.saved(payload.path, payload.text));

            return written;
        },
        { count: ['files.saved'] }
    );

    dispatcher.register('fs.readBytes', async (payload, client) => {
        const place = await inside.places.heldPlaceOf(client.id, payload.path, payload.within);

        if (place !== null) {
            const { bytes: piece, ...found } = await readBytesInside(place, payload);

            return pieceReply(payload, client, found, piece);
        }

        await machineHome.refuse(payload.path);

        const { bytes, ...header } = await readBytesWithin(payload, await narrowTo(await boundaryOf(client.id), payload.within));

        return pieceReply(payload, client, header, bytes);
    });

    dispatcher.register('fs.writeStart', async (payload, client) => {
        if ((await placeFor(client.id, payload.editOf, payload.path)) === null) {
            await machineHome.refuse(payload.path);
        }
        refuseClosed(client);

        const { path, expectedMtime } = payload;

        return { uploadId: uploads.start(client.id, payload.size, { kind: 'text', path, expectedMtime, editOf: payload.editOf }) };
    });

    dispatcher.register('fs.writeBytesStart', async (payload, client) => {
        // Publishing the bytes takes a file handle and a link beside the target, which the file guest does not have.
        if (readInsideOnly(payload.path) !== null) {
            throw new NotInsideError('not-inside', 'An extension cannot write bytes where only an environment has the folder yet');
        }

        await machineHome.refuse(payload.path);

        const write = await planByteWrite(payload, await narrowTo(await boundaryOf(client.id), payload.within));

        refuseClosed(client);

        return { uploadId: uploads.start(client.id, payload.size, { kind: 'bytes', write }) };
    });

    dispatcher.register('fs.writePiece', (payload, client) => {
        uploads.piece(client.id, payload.uploadId, payload.offset, payload.data);

        return {};
    });

    dispatcher.register(
        'fs.writeCommit',
        async (payload, client) => {
            const { target, bytes } = uploads.finish(client.id, payload.uploadId);

            if (target.kind === 'bytes') {
                await machineHome.refuse(target.write.path);

                // The boundary of now: a project closed since the start no longer holds what the upload was for.
                return publishBytes(target.write, bytes, await narrowTo(await boundaryOf(client.id), target.write.within));
            }

            const text = uploadedText(bytes);
            const place = await placeFor(client.id, target.editOf, target.path);

            if (place !== null) {
                const saved = await writeInside(place, target.path, text, target.expectedMtime, FS_WRITE_MAX_BYTES);

                void bestEffort('language.saved', language.saved(target.path, text));

                return saved;
            }

            await machineHome.refuse(target.path);

            const written = await writeTextFile(target.path, text, target.expectedMtime, await boundaryOf(client.id), FS_WRITE_MAX_BYTES);

            void bestEffort('language.saved', language.saved(target.path, text));

            return written;
        },
        { count: ['files.saved'] }
    );

    dispatcher.register('fs.writeAbort', (payload, client) => {
        uploads.abort(client.id, payload.uploadId);

        return {};
    });

    dispatcher.register('fs.create', async (payload, client) => {
        const place = await placeFor(client.id, editOf(payload), payload.path, payload.within);

        if (place === null) {
            await machineHome.refuse(payload.path);
        }
        const plan =
            place === null ? await planCreate(payload, await narrowTo(await boundaryOf(client.id), payload.within)) : await planCreateInside(place, payload);
        if (payload.projectId === undefined) {
            return plan.run();
        }
        const projectId = projectOf(place, payload.projectId);
        let made: FsCreateResult | undefined;
        const edited = await language.createFiles(client.id, projectId, payload.path, payload.kind === 'directory', payload.edits !== false, {
            ...editsFor(client.id, projectId, payload.within),
            move: async () => {
                made = await plan.run();
            }
        });
        return edited.length > 0 ? { ...made!, edited } : made!;
    });

    dispatcher.register('fs.delete', async (payload, client) => {
        const place = await placeFor(client.id, editOf(payload), payload.path);

        if (place === null) {
            await machineHome.refuse(payload.path);
        }
        const plan = place === null ? await planDelete(payload.path, await boundaryOf(client.id)) : await planDeleteInside(place, payload.path);
        if (payload.projectId === undefined) {
            await plan.run();
            return {};
        }
        const projectId = projectOf(place, payload.projectId);
        const edited = await language.deleteFiles(client.id, projectId, payload.path, payload.edits !== false, {
            ...editsFor(client.id, projectId),
            move: plan.run
        });
        return edited.length > 0 ? { edited } : {};
    });

    dispatcher.register('fs.rename', async (payload, client) => {
        refuseCrossing(payload.path, payload.to);

        const place = await placeFor(client.id, editOf(payload), payload.path);

        if (place === null) {
            await Promise.all([machineHome.refuse(payload.path), machineHome.refuse(payload.to)]);
        }
        const plan =
            place === null
                ? await planRename(payload.path, payload.to, await boundaryOf(client.id), { overwrite: payload.overwrite })
                : await planRenameInside(place, payload.path, payload.to, { overwrite: payload.overwrite });
        if (payload.projectId === undefined) {
            await plan.run();
            return {};
        }
        const projectId = projectOf(place, payload.projectId);
        const edited = await language.renameFiles(client.id, projectId, payload.path, payload.to, payload.edits !== false, {
            ...editsFor(client.id, projectId),
            move: plan.run
        });
        return edited.length > 0 ? { edited } : {};
    });

    dispatcher.register('fs.reveal', async (payload, client) => {
        const place = await inside.places.heldPlaceOf(client.id, payload.path);

        if (place !== null) {
            return await revealInside(place, payload.path, payload, inside.copies);
        }

        await machineHome.refuse(payload.path);
        // What the machine has itself needs no copy.
        if (payload.copyOnly !== true) {
            await revealInFileManager(payload.path);
        }
        return {};
    });
}
