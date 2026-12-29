import type { RandomAccess } from './archive-streams.ts';
import type { FsPlace } from './fs-place.ts';

/* What the bytes of an archive claim to be, and the file they were read from. */
export interface InspectedArchive {
    path: string;
    size: number;
    mtime: number;
    mime: string | null;
}

/*
 * Where the bytes of an archive come from: a file on the machine, or one of a project that lives inside an environment,
 * read through its file guest. The reader takes the archive apart the same way from either, so nothing about a format
 * is decided twice, and a path inside is never looked up on the machine.
 */
export interface ArchiveSource {
    /* Where the file lies, so a cache never takes one place's file for another's. */
    readonly place: FsPlace;
    readonly path: string;
    inspect(): Promise<InspectedArchive>;
    /* The file open for reads at offsets while `work` runs. */
    withFile<T>(work: (file: RandomAccess) => Promise<T>): Promise<T>;
    /* The file's bytes from the start, in the pieces they come in. */
    bytes(): AsyncGenerator<Uint8Array>;
}
