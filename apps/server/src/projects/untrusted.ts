import { realpathSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import type { AgentLineageStore } from '@adecore/agents/coordination';
import type { ChatProvider } from '@adecore/agents/providers';
import { isWithin } from '@adecore/utils/path';
import { locationKey, type InsideLocation } from '../environments/location.ts';
import { openerOf } from '../opener.ts';

/*
 * Where a folder lies: on the machine, or inside an instance of an environment under that instance's key (the
 * `ProjectFs.key` of its file guest, `locationKey`). A path inside can equal a folder here, so a record of a folder
 * always names its place, and a folder of one place never answers for the same path in another.
 */
export const MACHINE_PLACE = 'machine';

export function placeOfLocation(location: InsideLocation | null): string {
    return location === null ? MACHINE_PLACE : locationKey(location);
}

/* A folder made from another machine's work, and the place it lies in. */
export interface PlacedFolder {
    place: string;
    path: string;
}

interface UntrustedFoldersDeps {
    lineage: Pick<AgentLineageStore, 'peerOf' | 'startedBy' | 'forkedFrom'>;
    folders(): readonly PlacedFolder[];
    /* Where a chat or a terminal started, for the node that is one; null for none. */
    cwdOf(nodeId: string): string | null;
    /* The place the node's cwd lies in: inside the instance its project lives in, else the machine. Absent on a machine with no environments. */
    placeOf?(nodeId: string): string;
}

function realOrSelf(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return resolve(path);
    }
}

function withinPosix(folder: string, path: string): boolean {
    const relative = posix.relative(folder, path);
    return relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative));
}

/*
 * What came from another machine is never run on its own configuration: the files in a folder it sent
 * carry settings, hooks and tools that machine chose. A node is untrusted when it was given by such a
 * machine or opened by one that was, however many agents lie in between, and when it works in a folder
 * made from that machine's work.
 */
export class UntrustedFolders {
    private readonly deps: UntrustedFoldersDeps;

    constructor(deps: UntrustedFoldersDeps) {
        this.deps = deps;
    }

    /* Whether this node or an agent above it was given by another machine. */
    fromPeer(nodeId: string): boolean {
        const { lineage } = this.deps;
        const seen = new Set<string>();
        let current: string | null = nodeId;
        while (current !== null && !seen.has(current)) {
            seen.add(current);
            if (lineage.peerOf(current) !== null || openerOf(current).kind === 'peer') {
                return true;
            }
            // A fork carries the files and the conversation of the chat it was cut from.
            current = lineage.startedBy(current) ?? lineage.forkedFrom(current);
        }
        return false;
    }

    /*
     * Whether `path` lies in a folder made from another machine's work, in the same place. On the machine the folders are
     * compared by their real paths; inside a path is POSIX and compared as it is, since a cwd there was resolved through
     * the instance's guest before anything started in it.
     */
    inFolder(path: string, place: string = MACHINE_PLACE): boolean {
        const folders = this.deps.folders().filter((folder) => folder.place === place);
        if (folders.length === 0) {
            return false;
        }
        if (place !== MACHINE_PLACE) {
            const inside = posix.resolve(path);
            return folders.some((folder) => withinPosix(posix.resolve(folder.path), inside));
        }
        const real = realOrSelf(path);
        return folders.some((folder) => isWithin(realOrSelf(folder.path), real));
    }

    /* The question every start and every turn asks of a node. */
    node(nodeId: string): boolean {
        if (this.fromPeer(nodeId)) {
            return true;
        }
        const cwd = this.deps.cwdOf(nodeId);
        return cwd !== null && this.inFolder(cwd, this.deps.placeOf?.(nodeId) ?? MACHINE_PLACE);
    }
}

/* What keeps a provider from being started in an untrusted place, or null when it can be. */
export function untrustedStartProblem(provider: ChatProvider, terminal: boolean): string | null {
    if (terminal) {
        return 'A terminal agent cannot run there: it cannot be kept from loading the settings, hooks and tools of files that came from another machine';
    }
    const { name, ignoresProjectConfig } = provider;
    return ignoresProjectConfig === true
        ? null
        : `${name} cannot run there: it cannot be kept from loading the settings, hooks and tools of files that came from another machine. Use a Claude agent instead`;
}
