import { FS_GREP_MAX_RESULTS, FS_SEARCH_MAX_RESULTS, type FsGrepMatch, type FsGrepResult, type FsSearchResult } from '@ruimte/contracts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { cacheKey, type FsPlace } from '../disk/fs-place.ts';
import { toPosix } from '../disk/posix-path.ts';
import { readAll, type FsName, type ProjectFs } from '../disk/project-fs.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';
import { repositoryRoot } from '../git/run.ts';
import { MAX_FILE_BYTES } from './grep-lines.ts';
import { GrepThread } from './grep-thread.ts';
import { grepResult, ripgrepFlags, toRegExp, type GrepOptions } from './grep.ts';
import { insideFailure, judgeFolder, mayRead, namesOpenBelow, type InsidePlace } from './inside-place.ts';
import { looksBinary, SNIFF_BYTES } from './read.ts';
import { rankFiles } from './search.ts';
import { classifyEntry } from './visibility.ts';

/*
 * `fs.search` and `fs.grep` in a folder that exists only inside an environment. Git lists the files and ripgrep finds
 * the ones that hold a hit, both run inside through the file guest; without them a walk through the port stands in.
 * Every line that goes out is of a file the guest handed over and matched on a thread of the machine (`grep-thread.ts`),
 * never on the daemon's own: that a file holds a hit says nothing of how long its other lines take a person's pattern.
 */

// As on the machine: a walk outside a repository stops here.
const WALK_MAX_FILES = 20_000;
const WALK_MAX_DEPTH = 12;
// Every keystroke searches again; one listing per folder serves the keystrokes that follow it.
const LISTING_TTL_MS = 10_000;
const LISTINGS_MAX = 32;
// Without ripgrep inside every file is read through the port, which a big tree makes slow; past this many the answer is cut short.
const READ_MAX_FILES = 5000;

// Git or ripgrep inside that takes longer than this gives way to the walk.
const SEARCH_TIMEOUT_MS = 30_000;

type Listing = { files: string[]; truncated: boolean };

const listings = new Map<string, { listing: Promise<Listing>; at: number }>();

async function gitListing(fs: ProjectFs, cwd: string): Promise<string[] | null> {
    try {
        const run = await fs.spawn(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd, timeoutMs: SEARCH_TIMEOUT_MS });

        return run.code === 0
            ? new TextDecoder()
                  .decode(run.stdout)
                  .split('\0')
                  .filter((entry) => entry !== '')
            : null;
    } catch {
        return null;
    }
}

/* A folder or file that went away or cannot be read has nothing to find; a guest that no longer answers fails the search. */
function refuseSilentGuest(e: unknown): void {
    if (e instanceof ProjectFsError && (e.code === 'ended' || e.code === 'timeout')) {
        throw insideFailure(e);
    }
}

/* Folder by folder, so what is never shown (`node_modules`) is never listed either and spends none of a list's room. */
async function walkListing(fs: ProjectFs, cwd: string): Promise<Listing> {
    const files: string[] = [];
    let folders = [cwd];

    for (let level = 0; level < WALK_MAX_DEPTH && folders.length > 0; level++) {
        const below: string[] = [];

        for (const folder of folders) {
            const entries = await fs.names(folder).catch((e: unknown): FsName[] => {
                refuseSilentGuest(e);

                return [];
            });

            for (const { name, kind } of entries) {
                if (classifyEntry(name) !== 'always') {
                    continue;
                }
                if (kind === 'directory') {
                    below.push(fs.path.join(folder, name));
                } else if (kind === 'file') {
                    files.push(toPosix(fs.path.relative(cwd, fs.path.join(folder, name))));
                    if (files.length >= WALK_MAX_FILES) {
                        return { files, truncated: true };
                    }
                }
            }
        }
        folders = below;
    }

    return { files, truncated: false };
}

/* The files a search of a folder inside walks, relative to it: what git keeps, or the walk that stands in for it. */
export function listInsideFiles(fs: ProjectFs, cwd: string, now: () => number = Date.now): Promise<Listing> {
    const key = cacheKey(fs.place, cwd);
    const cached = listings.get(key);

    listings.delete(key);
    if (cached !== undefined && now() - cached.at < LISTING_TTL_MS) {
        listings.set(key, cached);

        return cached.listing;
    }

    const listing = (async (): Promise<Listing> => {
        const fromGit = await gitListing(fs, cwd);

        return fromGit === null ? walkListing(fs, cwd) : { files: fromGit, truncated: false };
    })();

    listings.set(key, { listing, at: now() });
    listing.catch(() => listings.delete(key));
    for (const oldest of listings.keys()) {
        if (listings.size <= LISTINGS_MAX) {
            break;
        }
        listings.delete(oldest);
    }

    return listing;
}

/* Drops every listing of an environment's folders, as a burst there may have changed what they hold. */
export function forgetInsideListings(place: FsPlace): void {
    const folders = cacheKey(place, '');

    for (const key of [...listings.keys()]) {
        if (key.startsWith(folders)) {
            listings.delete(key);
        }
    }
}

/* Git keeps dot files a person may name; tool state and OS rubbish stay out, as `fs.list` never shows them. */
function isOpenName(path: string): boolean {
    return path.split('/').every((segment) => segment !== '.git' && classifyEntry(segment, { inRepository: true }) !== 'never');
}

/* `fs.search` inside: the files of the folder ranked against the query. */
export async function searchInside(place: InsidePlace, cwd: string, query: string, limit = 20): Promise<FsSearchResult> {
    const { asked: root, real } = await judgeFolder(place, cwd);
    const isOpen = await namesOpenBelow(place, real);
    const listed = await listInsideFiles(place.fs, root);
    const wanted = Math.min(limit, FS_SEARCH_MAX_RESULTS);
    const files: string[] = [];

    for (const { path } of rankFiles(
        listed.files.filter((file) => isOpenName(file) && isOpen(file)),
        query.trim(),
        []
    )) {
        if (files.length >= wanted) {
            break;
        }

        files.push(path);
    }

    return { files, truncated: listed.truncated };
}

/* The files ripgrep says hold a hit, relative to `cwd`, or null when ripgrep is not there or could not search. */
async function filesWithHits(fs: ProjectFs, cwd: string, query: string, options: GrepOptions): Promise<string[] | null> {
    try {
        const inRepository = (await onGit(gitExecutorOn(fs), () => repositoryRoot(cwd))) !== null;
        const args = ['rg', '--files-with-matches', '--null', ...ripgrepFlags(options, inRepository), '--', query, '.'];
        const run = await fs.spawn(args, { cwd, timeoutMs: SEARCH_TIMEOUT_MS });

        // 1 is no hit at all; anything above is ripgrep missing or refusing, which the walk answers instead.
        if (run.code > 1) {
            return null;
        }

        return new TextDecoder()
            .decode(run.stdout)
            .split('\0')
            .filter((path) => path !== '')
            .map((path) => path.replace(/^\.\//, ''))
            .sort();
    } catch {
        return null;
    }
}

async function readText(fs: ProjectFs, path: string): Promise<string | null> {
    try {
        const bytes = await readAll(fs, path, MAX_FILE_BYTES);

        if (looksBinary(bytes.subarray(0, SNIFF_BYTES), bytes.length > SNIFF_BYTES)) {
            return null;
        }

        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (e) {
        refuseSilentGuest(e);

        return null;
    }
}

/* `fs.grep` inside, answered with what it found so far once the time of a search without ripgrep on the machine is up. */
export async function grepInside(place: InsidePlace, cwd: string, query: string, options: GrepOptions = {}): Promise<FsGrepResult> {
    const trimmed = query.trim();
    const limit = Math.min(options.limit ?? FS_GREP_MAX_RESULTS, FS_GREP_MAX_RESULTS);

    if (trimmed === '') {
        return grepResult([], false);
    }

    const pattern = toRegExp(trimmed, options);
    const { asked: root, real } = await judgeFolder(place, cwd);
    const hits = await filesWithHits(place.fs, root, trimmed, options);
    let candidates: string[];
    let truncated = false;

    if (hits !== null) {
        candidates = hits.filter(isOpenName);
    } else {
        const listed = await listInsideFiles(place.fs, root);

        candidates = listed.files.filter(isOpenName);
        truncated = listed.truncated || candidates.length > READ_MAX_FILES;
        candidates = candidates.slice(0, READ_MAX_FILES);
    }

    const matches: FsGrepMatch[] = [];

    const thread = new GrepThread(pattern, options.budget);

    try {
        for (const path of candidates) {
            const file = place.fs.path.join(root, path);
            // The name came from a program inside, and a link in the folder leads anywhere.
            const content = (await mayRead(place, [real], file)) ? await readText(place.fs, file) : null;

            if (content === null && !thread.stopped) {
                continue;
            }
            if (
                content === null ||
                (await thread.search({ kind: 'text', path, content }, limit - matches.length, (found) => matches.push(...found))) !== 'searched'
            ) {
                truncated = true;
                break;
            }
        }
    } finally {
        thread.end();
    }

    return grepResult(matches, truncated);
}
