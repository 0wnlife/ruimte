import { CodedError } from '@adecore/agents';
import { FS_WRITE_MAX_BYTES, type FsCreateResult } from '@ruimte/contracts';
import type { Area } from '../area.ts';
import { ReplyTurns } from '../backpressure.ts';
import { bestEffort } from '../best-effort.ts';
import { pieceReply } from '../bytes/piece-reply.ts';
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
import { judgeRead, type InsidePlace, type InsidePlaces } from '../fs/inside-place.ts';
import { grepInside, listInsideFiles, searchInside } from '../fs/inside-search.ts';
import type { InsideWatcher } from '../fs/inside-watch.ts';
import { indexLines } from '../fs/line-index.ts';
import { listDirectory } from '../fs/list.ts';
import { locateFile } from '../fs/locate.ts';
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

class UploadClosedError extends CodedError<'closed'> {}

/* What the machine does for its own files only, refused for a project inside instead of done to the same path here. */
class NotInsideError extends CodedError<'not-inside'> {}

/* How the host writes and makes the files a server's edit touches, inside the boundary of the client that asked. */
function editsOf(boundary: WriteBoundary): Omit<FileMove, 'move'> {
    return {
        write: async (path, text) => {
            const read = await readFile(path);
            if (read.kind === 'text') {
                await writeTextFile(path, text, read.mtime, boundary);
            }
        },
        create: async (path, text) => {
            await createEntry({ path, kind: 'file', text }, boundary);
        },
        rename: async (from, to, overwrite) => {
            await (await planRename(from, to, boundary, { overwrite })).run();
        },
        delete: async (path) => {
            await (await planDelete(path, boundary)).run();
        }
    };
}

/* The same for a project inside an environment: an edit's files change there, under the place's rules, never on the machine. */
function insideEditsOf(place: InsidePlace): Omit<FileMove, 'move'> {
    return {
        write: async (path, text) => {
            const read = await readInside(place, path);
            if (read.kind === 'text') {
                await writeInside(place, path, text, read.mtime);
            }
        },
        create: async (path, text) => {
            await (await planCreateInside(place, { path, kind: 'file', text })).run();
        },
        rename: async (from, to, overwrite) => {
            await (await planRenameInside(place, from, to, { overwrite })).run();
        },
        delete: async (path) => {
            await (await planDeleteInside(place, path)).run();
        }
    };
}

export interface FsDeps {
    watcher: FolderWatcher;
    /*
     * A request that names a project living inside an environment goes there through its file guest, under the guest's
     * jail and the project's own folder and worktrees; every other keeps the machine's rules below.
     */
    inside: InsidePlaces;
    insideWatcher: InsideWatcher;
    /* The machine's copies of files inside, for its file manager and what else reads only its disk. */
    copies: InsideCopies;
    boundaryOf(clientId: string): Promise<WriteBoundary>;
    machineHome: Pick<MachineHome, 'refuse' | 'policy'>;
    language: Pick<LanguageHost, 'renameFiles' | 'createFiles' | 'deleteFiles' | 'saved'>;
    timers: Timers;
}

/*
 * Where the pieces of an upload go: over a text file read at `expectedMtime`, or as bytes under `fs.writeBytesStart`. A
 * text upload keeps the project inside an environment it was started for, so its commit is written there.
 */
type UploadTarget = { kind: 'text'; path: string; expectedMtime: number; projectId?: string } | { kind: 'bytes'; write: ByteWrite };

export function fsArea(deps: FsDeps): Area {
    const { watcher, insideWatcher } = deps;
    const reads = new ReplyTurns(deps.timers);
    // Text from the editor and bytes from an extension each have a budget of their own, so neither pushes out the other.
    const uploads = new Uploads<UploadTarget>(deps.timers, (target) => target.kind);

    return {
        name: 'fs',
        sources: [watcher, insideWatcher],
        holders: [watcher, insideWatcher],
        handlers: (dispatcher) => registerRequests(dispatcher, deps, reads, uploads),
        closed: (clientId) => {
            reads.drop(clientId);
            uploads.drop(clientId);
        }
    };
}

/* The socket may have closed while the target was judged, and its cleanup ran before the upload existed. */
function refuseClosed(client: ClientConnection): void {
    if (client.closed) {
        throw new UploadClosedError('closed', 'The connection closed before the upload started');
    }
}

function registerRequests(
    dispatcher: Dispatcher,
    { watcher, insideWatcher, inside, copies, boundaryOf, machineHome, language }: FsDeps,
    reads: ReplyTurns,
    uploads: Uploads<UploadTarget>
): void {
    dispatcher.register('fs.browse', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            return browseInside(place, payload.partialPath, payload.cwd, { hidden: payload.hidden });
        }
        if (payload.cwd) {
            await machineHome.refuse(payload.cwd);
        }

        await machineHome.refuse(browseTarget(payload.partialPath, payload.cwd).parentPath);

        return browseDirectories(payload.partialPath, payload.cwd, { hidden: payload.hidden });
    });

    dispatcher.register('fs.search', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            return searchInside(place, payload.cwd, payload.query, payload.limit);
        }
        await machineHome.refuse(payload.cwd);
        return searchFiles(payload.cwd, payload.query, payload.limit, await machineHome.policy());
    });

    dispatcher.register('fs.grep', async (payload, client) => {
        const options = { regex: payload.regex, caseSensitive: payload.caseSensitive, wholeWord: payload.wholeWord, limit: payload.limit };
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            return grepInside(place, payload.cwd, payload.query, options);
        }
        await machineHome.refuse(payload.cwd);
        return grepFiles(payload.cwd, payload.query, {
            regex: payload.regex,
            caseSensitive: payload.caseSensitive,
            wholeWord: payload.wholeWord,
            limit: payload.limit,
            policy: await machineHome.policy()
        });
    });

    dispatcher.register('fs.lineIndex', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);

        if (place !== null) {
            return indexLinesInside(place, payload);
        }

        await machineHome.refuse(payload.path);

        return indexLines(payload);
    });

    dispatcher.register('fs.findInFile', async (payload, client) => {
        // The search runs in a worker that opens the file itself, on the machine.
        if ((await inside.heldPlaceOf(client.id, payload.projectId)) !== null) {
            throw new NotInsideError('not-inside', 'Searching in a file this large does not work inside an environment yet');
        }

        await machineHome.refuse(payload.path);

        return findInFile(payload);
    });

    dispatcher.register('fs.locate', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            return locateInside(place, payload, async (folder) => (await listInsideFiles(place.fs, folder)).files);
        }
        await machineHome.refuse(payload.cwd);
        return locateFile(payload, {
            repos: (folder) => cachedRepos(folder),
            policy: await machineHome.policy(),
            list: async (folder) => (await listSearchableFiles(folder)).files
        });
    });

    dispatcher.register('fs.list', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId, payload.within);
        if (place !== null) {
            return listInside(place, payload.path, { depth: payload.depth, hidden: payload.hidden });
        }
        await machineHome.refuse(payload.path);
        await refuseOutside(payload.path, payload.within);

        return listDirectory(payload.path, { depth: payload.depth, hidden: payload.hidden, policy: await machineHome.policy() });
    });

    dispatcher.register(
        'fs.read',
        async (payload, client) => {
            const place = await inside.heldPlaceOf(client.id, payload.projectId, payload.within);
            if (place !== null) {
                await reads.take(client);

                try {
                    return await readInside(place, payload.path);
                } catch (e) {
                    reads.done(client.id);
                    throw e;
                }
            }
            await machineHome.refuse(payload.path);
            await refuseOutside(payload.path, payload.within);
            await reads.take(client);

            // A read that throws ends its turn here; one that answers ends it in `replied`, once its reply is on the channel.
            try {
                return await readFile(payload.path, { known: payload.knownVersion, now: Date.now() });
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
            const place = await inside.heldPlaceOf(client.id, payload.projectId, payload.within);
            if (place !== null) {
                const written = await writeInside(place, payload.path, payload.text, payload.expectedMtime);
                // Its servers run inside, and hear of the save by the project, since the same path here is another file.
                void bestEffort('language.saved', language.saved(payload.path, payload.text, place.projectId));
                return written;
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
        const place = await inside.heldPlaceOf(client.id, payload.projectId, payload.within);

        if (place !== null) {
            const { bytes, ...header } = await readBytesInside(place, payload);

            return pieceReply(payload, client, header, bytes);
        }

        await machineHome.refuse(payload.path);

        const { bytes, ...header } = await readBytesWithin(payload, await narrowTo(await boundaryOf(client.id), payload.within));

        return pieceReply(payload, client, header, bytes);
    });

    dispatcher.register('fs.writeStart', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place === null) {
            await machineHome.refuse(payload.path);
        }
        refuseClosed(client);

        const target: UploadTarget = {
            kind: 'text',
            path: payload.path,
            expectedMtime: payload.expectedMtime,
            ...(place === null ? {} : { projectId: place.projectId })
        };

        return { uploadId: uploads.start(client.id, payload.size, target) };
    });

    dispatcher.register('fs.writeBytesStart', async (payload, client) => {
        // Publishing the bytes takes a file handle and a link beside the target, which the file guest does not have.
        if ((await inside.heldPlaceOf(client.id, payload.projectId)) !== null) {
            throw new NotInsideError('not-inside', 'An extension cannot write bytes into a project inside an environment yet');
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
            const place = await inside.heldPlaceOf(client.id, target.projectId);

            if (place !== null) {
                const written = await writeInside(place, target.path, text, target.expectedMtime, FS_WRITE_MAX_BYTES);

                void bestEffort('language.saved', language.saved(target.path, text, place.projectId));

                return written;
            }

            if (target.projectId !== undefined) {
                throw new UploadClosedError('closed', 'The project of that upload is no longer open here');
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
        const place = await inside.heldPlaceOf(client.id, payload.projectId, payload.within);
        if (place !== null) {
            // Checked before a server hears of it, since what a server answers may change files.
            const plan = await planCreateInside(place, payload);
            let made: FsCreateResult | undefined;
            const edited = await language.createFiles(client.id, place.projectId, payload.path, payload.kind === 'directory', payload.edits !== false, {
                ...insideEditsOf(place),
                move: async () => {
                    made = await plan.run();
                }
            });
            return edited.length > 0 ? { ...made!, edited } : made!;
        }
        await machineHome.refuse(payload.path);
        const boundary = await narrowTo(await boundaryOf(client.id), payload.within);
        const plan = await planCreate(payload, boundary);
        if (payload.projectId === undefined) {
            return plan.run();
        }
        let made: FsCreateResult | undefined;
        const edited = await language.createFiles(client.id, payload.projectId, payload.path, payload.kind === 'directory', payload.edits !== false, {
            ...editsOf(boundary),
            move: async () => {
                made = await plan.run();
            }
        });
        return edited.length > 0 ? { ...made!, edited } : made!;
    });

    dispatcher.register('fs.delete', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            const plan = await planDeleteInside(place, payload.path);
            const edited = await language.deleteFiles(client.id, place.projectId, payload.path, payload.edits !== false, {
                ...insideEditsOf(place),
                move: plan.run
            });
            return edited.length > 0 ? { edited } : {};
        }
        await machineHome.refuse(payload.path);
        const boundary = await boundaryOf(client.id);
        const plan = await planDelete(payload.path, boundary);
        if (payload.projectId === undefined) {
            await plan.run();
            return {};
        }
        const edited = await language.deleteFiles(client.id, payload.projectId, payload.path, payload.edits !== false, {
            ...editsOf(boundary),
            move: plan.run
        });
        return edited.length > 0 ? { edited } : {};
    });

    dispatcher.register('fs.rename', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            const plan = await planRenameInside(place, payload.path, payload.to, { overwrite: payload.overwrite });
            const edited = await language.renameFiles(client.id, place.projectId, payload.path, payload.to, payload.edits !== false, {
                ...insideEditsOf(place),
                move: plan.run
            });
            return edited.length > 0 ? { edited } : {};
        }
        await Promise.all([machineHome.refuse(payload.path), machineHome.refuse(payload.to)]);
        const boundary = await boundaryOf(client.id);
        const plan = await planRename(payload.path, payload.to, boundary, { overwrite: payload.overwrite });
        if (payload.projectId === undefined) {
            await plan.run();
            return {};
        }
        const edited = await language.renameFiles(client.id, payload.projectId, payload.path, payload.to, payload.edits !== false, {
            ...editsOf(boundary),
            move: plan.run
        });
        return edited.length > 0 ? { edited } : {};
    });

    dispatcher.register('fs.watch', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            await judgeRead(place, payload.path);
            insideWatcher.watch(client.id, place, payload.path);
            if (client.closed) {
                insideWatcher.detachAll(client.id);
            }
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

    dispatcher.register('fs.unwatch', async ({ projectId, path }, client) => {
        // A watch inside is the project's; the same path on the machine is another folder and keeps its watch.
        if (projectId !== undefined && insideWatcher.unwatch(client.id, projectId, path)) {
            return {};
        }
        if (projectId === undefined || (await inside.onMachine(projectId))) {
            watcher.unwatch(client.id, path);
        }
        return {};
    });

    dispatcher.register('fs.reveal', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            return revealInside(place, payload.path, payload.copyOnly === true, copies);
        }
        await machineHome.refuse(payload.path);
        await revealInFileManager(payload.path);
        return {};
    });
}
