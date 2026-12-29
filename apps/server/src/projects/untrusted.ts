import { realpathSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import type { AgentLineageStore } from '@adecore/agents/coordination';
import type { ChatProvider } from '@adecore/agents/providers';
import { isWithin } from '@adecore/utils/path';
import { orUnseen } from '../disk/fs-error.ts';
import { storedPlace } from '../disk/fs-place.ts';
import { isInside } from '../disk/paths.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { locationKey, type InsideLocation } from '../environments/location.ts';
import { openerOf } from '../opener.ts';

/*
 * Where a folder lies: on the machine, or inside an instance of an environment under that instance's key (the
 * `storedPlace` of its file guest, `locationKey`). A path inside can equal a folder here, so a record of a folder
 * always names its place, and a folder of one place never answers for the same path in another.
 */
export function placeOfLocation(location: InsideLocation | null): string | null {
    return location === null ? null : locationKey(location);
}

/* A folder made from another machine's work, and the place it lies in. */
export interface PlacedFolder {
    // Null for the machine.
    place: string | null;
    path: string;
}

/* Where a node works; `place` as in `PlacedFolder`. */
export interface NodeHome {
    place: string | null;
}

interface UntrustedFoldersDeps {
    lineage: Pick<AgentLineageStore, 'peerOf' | 'startedBy' | 'forkedFrom'>;
    folders(): readonly PlacedFolder[];
    /* Where a chat or a terminal started, for the node that is one; null for none. */
    cwdOf(nodeId: string): string | null;
    /* Where the node's project lives, which is where its cwd lies; null when no one project this machine knows holds it. */
    homeOf(nodeId: string): NodeHome | null;
}

function followedKey(place: string, path: string): string {
    return `${place}\0${path}`;
}

function realOrSelf(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return resolve(path);
    }
}

/*
 * What came from another machine is never run on its own configuration: the files in a folder it sent
 * carry settings, hooks and tools that machine chose. A node is untrusted when it was given by such a
 * machine or opened by one that was, however many agents lie in between, and when it works in a folder
 * made from that machine's work.
 */
export class UntrustedFolders {
    private readonly deps: UntrustedFoldersDeps;
    // What a path inside led to at its last `follow`, per place.
    private readonly followed = new Map<string, string>();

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
     * Reads where a path inside an environment leads, and the untrusted folders of that place, for `inFolder` and `node`,
     * which answer at once and so cannot ask there themselves. Every start inside asks it once its environment is ready.
     */
    async follow(path: string, fs: ProjectFs): Promise<void> {
        const place = storedPlace(fs.place);
        if (place === null) {
            return;
        }
        const folders = this.deps.folders().filter((folder) => folder.place === place);
        await Promise.all(
            [path, ...folders.map((folder) => folder.path)].map(async (asked) => {
                const real = await orUnseen(fs.realpath(asked));
                if (real === null) {
                    this.followed.delete(followedKey(place, asked));
                } else {
                    this.followed.set(followedKey(place, asked), real);
                }
            })
        );
    }

    /*
     * Whether `path` lies in a folder made from another machine's work, in the same place. On the machine the folders are
     * compared by their real paths; inside as they are written and by where they led when `follow` last asked.
     */
    inFolder(path: string, place: string | null = null): boolean {
        const folders = this.deps.folders().filter((folder) => folder.place === place);
        if (folders.length === 0) {
            return false;
        }
        if (place !== null) {
            const real = this.followed.get(followedKey(place, path)) ?? path;
            return folders.some(
                (folder) => isInside(posix, folder.path, path) || isInside(posix, this.followed.get(followedKey(place, folder.path)) ?? folder.path, real)
            );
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
        if (cwd === null) {
            return false;
        }
        const home = this.deps.homeOf(nodeId);
        // A node whose place cannot be told may work in any, so the path counts in every one.
        const places = home === null ? new Set(this.deps.folders().map((folder) => folder.place)) : [home.place];
        return [...places].some((place) => this.inFolder(cwd, place));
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
