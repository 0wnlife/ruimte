import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bestEffort } from '../best-effort.ts';
import { hostFs } from './host-fs.ts';
import { isOnMachine } from './inside-path.ts';
import { isSegment } from './paths.ts';
import { READ_CHUNK, type ProjectFs } from './project-fs.ts';

// The folders of the copies made of files an agent hands a tool, which are gone once the file is open.
export const AGENT_FILE_PREFIX = 'ruimte-agent-file-';
/*
 * The folders of the copies a device of the machine reads, which are gone once the device took them. Each names the home of
 * the daemon that made it: an installed one and a development one share the temporary folder, and only its own daemon knows
 * whether a device still reads a copy.
 */
export function devicePrefixOf(home: string): string {
    return `ruimte-device-file-${createHash('sha1').update(home).digest('hex').slice(0, 12)}-`;
}

// An app bundle a device is handed has many files, but never this many.
export const DEVICE_BUNDLE_MAX_ENTRIES = 20_000;

/* A copy on the machine of a file or folder from inside an environment, gone once `remove` ran. */
export interface CopiedOut {
    path: string;
    /* What its files weigh together. */
    bytes: number;
    remove(): Promise<void>;
}

export interface CopyOutRules {
    /* What one copy may weigh and hold, so a copy never fills the machine's disk. */
    maxBytes: number;
    maxEntries: number;
    /*
     * What a link inside a folder becomes: refused, since where it leads was judged inside and a link on the machine
     * would lead somewhere else, or left out of the copy.
     */
    links: 'refuse' | 'skip';
    /* The error a refusal throws, in the words of whoever asked for the copy. */
    refuse(message: string): Error;
    /*
     * Makes room for this many bytes before they are written, or throws. Without it only the limits above count, for a copy
     * that is gone again at once.
     */
    claim?(bytes: number): Promise<void>;
    /*
     * Judges a file or folder of this machine that the environment shows, by its real path, and throws for one that stays out
     * of the copy. Without it nothing of this machine is copied.
     */
    judgeOwn?(path: string): Promise<void>;
    /* The prefix of the folder of its own each copy gets in `temp`. */
    prefix: string;
}

interface CopyBudget {
    bytes: number;
    entries: number;
}

function spend(rules: CopyOutRules, budget: CopyBudget, bytes: number, path: string): void {
    budget.bytes += bytes;
    budget.entries += 1;
    if (budget.bytes > rules.maxBytes || budget.entries > rules.maxEntries) {
        throw rules.refuse(
            `${path} is too large to copy out of its environment: at most ${Math.round(rules.maxBytes / 1024 / 1024)} MiB in ${rules.maxEntries} files`
        );
    }
}

/*
 * Where an entry from inside lands in `parent` on the machine. The name is the environment's word, which a program there
 * can make anything, `../x` included, so it is refused unless it is one plain name, and where it lands is checked again.
 */
function targetIn(parent: string, name: string, rules: CopyOutRules): string {
    const target = join(parent, name);
    if (!isSegment(hostFs.path, name) || dirname(target) !== parent) {
        throw rules.refuse(`${JSON.stringify(name)} is no file name on this machine, so it is not copied out of its environment`);
    }
    return target;
}

/*
 * Refuses what is this machine's own, shown inside, unless the caller judges it: it needs no copy, and one would lie outside the machine's rules for it,
 * which keep its keys and its state to itself. `real` is past every link.
 */
async function refuseOwn(fs: ProjectFs, real: string, rules: CopyOutRules): Promise<void> {
    if (!isOnMachine(fs, real)) {
        return;
    }
    if (rules.judgeOwn === undefined) {
        throw rules.refuse(`${real} is a file or folder of this machine, so it is not copied out of an environment`);
    }
    await rules.judgeOwn(real);
}

async function copyFile(fs: ProjectFs, from: string, to: string, rules: CopyOutRules, budget: CopyBudget): Promise<void> {
    const { size, mode } = await fs.stat(from);
    spend(rules, budget, size, from);
    await rules.claim?.(size);
    // Only the permission bits a reader needs (an executable), never a set-id bit.
    const file = await open(to, 'wx', mode & 0o755);
    try {
        for (let offset = 0; offset < size;) {
            const length = Math.min(READ_CHUNK, size - offset);
            const piece = await fs.read(from, { offset, length });
            // More than was asked for would go past the size the budget counted.
            if (piece.byteLength === 0 || piece.byteLength > length) {
                throw rules.refuse(`${from} changed while it was copied out of its environment`);
            }
            await file.write(piece);
            offset += piece.byteLength;
        }
    } finally {
        await file.close();
    }
}

async function copyFolder(fs: ProjectFs, from: string, to: string, rules: CopyOutRules, budget: CopyBudget): Promise<void> {
    // Not recursive: the folder is new in a folder of its own, so one already there is refused.
    await mkdir(to, { mode: 0o700 });
    // Every name, since a list may be cut short and a copy that misses files would say nothing of it.
    for (const entry of await fs.names(from, { whole: true })) {
        const target = targetIn(to, entry.name, rules);
        const source = fs.path.join(from, entry.name);
        await refuseOwn(fs, source, rules);
        if (entry.kind === 'directory') {
            spend(rules, budget, 0, source);
            await copyFolder(fs, source, target, rules, budget);
        } else if (entry.kind === 'file') {
            await copyFile(fs, source, target, rules, budget);
        } else if (rules.links === 'refuse') {
            throw rules.refuse(
                `${source} is ${entry.kind === 'symlink' ? 'a link' : 'no file or folder'}; a folder from inside an environment is copied out only without links`
            );
        }
    }
}

/*
 * Copies a file or a folder from inside an environment, entry by entry through its `ProjectFs`, to a folder of its own
 * in `temp` on the machine, for what reads only the machine's disk. `real` is the path inside as the caller judged it
 * there. The copy keeps the name, whose extension says what it is. What an environment shows of this machine is refused
 * unless `judgeOwn` lets it through.
 */
export async function copyOut(fs: ProjectFs, real: string, temp: string, rules: CopyOutRules): Promise<CopiedOut> {
    const folder = await mkdtemp(join(temp, rules.prefix));
    const remove = (): Promise<void> => bestEffort('copy out of an environment', rm(folder, { recursive: true, force: true }));
    const budget: CopyBudget = { bytes: 0, entries: 0 };
    let path: string;
    try {
        path = targetIn(folder, fs.path.basename(real), rules);
        // A link leads elsewhere by its real path, and may lead somewhere else than when the caller judged it.
        const from = await fs.realpath(real);
        await refuseOwn(fs, from, rules);
        const kind = (await fs.stat(from)).kind;
        if (kind === 'directory') {
            await copyFolder(fs, from, path, rules, budget);
        } else if (kind === 'file') {
            await copyFile(fs, from, path, rules, budget);
        } else {
            throw rules.refuse(`${real} is no file or folder`);
        }
    } catch (e) {
        await remove();
        throw e;
    }
    return { path, bytes: budget.bytes, remove };
}
