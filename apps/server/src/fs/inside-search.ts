import { FS_GREP_MAX_RESULTS, FS_SEARCH_MAX_RESULTS, shownPath, type FsGrepMatch, type FsGrepResult, type FsSearchResult } from '@ruimte/contracts';
import { orUnread, ProjectFsError } from '../disk/fs-error.ts';
import { cacheKey, type FsPlace } from '../disk/fs-place.ts';
import { isSegment } from '../disk/paths.ts';
import { toPosix } from '../disk/posix-path.ts';
import { readAll, STDERR_MAX_BYTES, type ProjectFs } from '../disk/project-fs.ts';
import { gitExecutorOn } from '../git/executor.ts';
import { MAX_FILE_BYTES } from './grep-lines.ts';
import { GrepThread } from './grep-thread.ts';
import { grepResult, ripgrepFlags, toRegExp, type GrepOptions } from './grep.ts';
import { insideFailure, judgeFolder, mayRead, namesOpenBelow, type InsidePlace } from './inside-place.ts';
import { looksBinary, SNIFF_BYTES } from './read.ts';
import { rankFiles } from './search.ts';
import { classifyEntry } from './visibility.ts';

/*
 * `fs.search` and `fs.grep` in a folder that exists only inside an environment. Git lists the files and ripgrep finds
 * the ones that hold a hit, both run inside through the file guest; where one is missing a walk through the port stands in.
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
// Far past the names of the files one search can hold a hit in; the environment decides what its ripgrep prints.
const HITS_MAX_BYTES = 32 * 1024 * 1024;

/*
 * How long a search looks for its files, git, ripgrep and the walk together. What it has by then is what it goes on with.
 * With the time its thread gets (`grep-thread.ts`) and one last call the guest does not answer, a client still hears it.
 */
const FIND_MS = 20_000;

/* What is left of the time of a search. */
export interface SearchTime {
    left(): number;
}

export function searchTime(ms = FIND_MS, now: () => number = Date.now): SearchTime {
    const end = now() + ms;

    return { left: () => Math.max(0, end - now()) };
}

type Listing = { files: string[]; truncated: boolean };

const listings = new Map<string, { listing: Promise<Listing>; at: number }>();

/*
 * The names a program inside printed, relative to the folder it ran in. A program there can print anything, so one that is no
 * plain path below that folder is dropped.
 */
function plainNames(fs: ProjectFs, printed: string): string[] {
    return printed
        .split('\0')
        .map((name) => name.replace(/^\.\//, ''))
        .filter((name) => name.split('/').every((segment) => isSegment(fs.path, segment)));
}

/* What git keeps in a folder, or null when there is no git or the folder is in no repository. A git that is cut off fails the search. */
async function gitListing(fs: ProjectFs, cwd: string, time: SearchTime): Promise<string[] | null> {
    const { code, stdout, timedOut } = await gitExecutorOn(fs).run(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], cwd, {
        timeoutMs: Math.max(1, time.left())
    });

    if (timedOut) {
        throw new ProjectFsError('timeout', `Git took too long to list the files of ${shownPath(cwd)}`);
    }

    return code === 0 ? plainNames(fs, new TextDecoder().decode(stdout)) : null;
}

/* Folder by folder, so what is never shown (`node_modules`) is never listed either and spends none of a list's room. */
async function walkListing(fs: ProjectFs, cwd: string, time: SearchTime): Promise<Listing> {
    const files: string[] = [];
    let folders = [cwd];
    let truncated = false;

    for (let level = 0; level < WALK_MAX_DEPTH && folders.length > 0; level++) {
        const below: string[] = [];

        for (const folder of folders) {
            if (time.left() === 0) {
                return { files, truncated: true };
            }

            const entries = await orUnread(fs.names(folder));

            if (entries === null || entries === 'unread') {
                truncated ||= entries === 'unread';
                continue;
            }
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

    return { files, truncated };
}

/* The files a search of a folder inside walks, relative to it: what git keeps, or the walk that stands in for it. */
export function listInsideFiles(fs: ProjectFs, cwd: string, time: SearchTime = searchTime(), now: () => number = Date.now): Promise<Listing> {
    const key = cacheKey(fs.place, cwd);
    const cached = listings.get(key);

    listings.delete(key);
    if (cached !== undefined && now() - cached.at < LISTING_TTL_MS) {
        listings.set(key, cached);

        return cached.listing;
    }

    const listing = (async (): Promise<Listing> => {
        const fromGit = await gitListing(fs, cwd, time);

        return fromGit === null ? walkListing(fs, cwd, time) : { files: fromGit, truncated: false };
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
export async function searchInside(place: InsidePlace, cwd: string, query: string, limit = 20, time: SearchTime = searchTime()): Promise<FsSearchResult> {
    const { asked: root, real } = await judgeFolder(place, cwd);
    const isOpen = await namesOpenBelow(place, real);
    const listed = await listInsideFiles(place.fs, root, time);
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

/*
 * The files ripgrep says hold a hit, relative to `cwd`, or null when it is not there or refuses the pattern, which the walk
 * answers instead. One that is cut off, or that could not read everything, gives the files it told of until then.
 */
async function filesWithHits(fs: ProjectFs, cwd: string, query: string, options: GrepOptions, time: SearchTime): Promise<Listing | null> {
    const { code: inRepository } = await gitExecutorOn(fs).run(['rev-parse', '--git-dir'], cwd, { timeoutMs: Math.max(1, time.left()) });
    const args = ['rg', '--files-with-matches', '--null', ...ripgrepFlags(options, inRepository === 0), '--', query, '.'];
    const decoder = new TextDecoder();
    let printed = '';
    let truncated = false;

    try {
        const { code } = await fs.run(args, {
            cwd,
            timeoutMs: Math.max(1, time.left()),
            stdout: { maxBytes: HITS_MAX_BYTES, past: 'stop' },
            stderr: { maxBytes: STDERR_MAX_BYTES, past: 'discard' },
            onOutput: (chunk, stream) => {
                if (stream === 'stdout') {
                    printed += decoder.decode(chunk, { stream: true });
                }
            }
        });

        // 1 is no hit at all. Above it something could not be searched, or nothing was.
        if (code > 1 && printed === '') {
            return null;
        }
        truncated = code > 1;
    } catch (e) {
        if (!(e instanceof ProjectFsError) || !['not-started', 'timeout', 'too-large'].includes(e.code)) {
            throw insideFailure(e);
        }
        if (e.code === 'not-started') {
            return null;
        }
        truncated = true;
    }

    // Past the last end of a name is one that was cut off.
    return { files: plainNames(fs, printed.slice(0, printed.lastIndexOf('\0') + 1)).sort(), truncated };
}

/* The text of a file, or null for one that is not text, too large or cannot be read. */
async function readText(fs: ProjectFs, path: string): Promise<string | null> {
    const bytes = await orUnread(readAll(fs, path, MAX_FILE_BYTES));

    if (bytes === null || bytes === 'unread' || looksBinary(bytes.subarray(0, SNIFF_BYTES), bytes.length > SNIFF_BYTES)) {
        return null;
    }

    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
}

/* `fs.grep` inside, answered with what it found so far once the time of a search without ripgrep on the machine is up. */
export async function grepInside(
    place: InsidePlace,
    cwd: string,
    query: string,
    options: GrepOptions = {},
    time: SearchTime = searchTime()
): Promise<FsGrepResult> {
    const trimmed = query.trim();
    const limit = Math.min(options.limit ?? FS_GREP_MAX_RESULTS, FS_GREP_MAX_RESULTS);

    if (trimmed === '') {
        return grepResult([], false);
    }

    const pattern = toRegExp(trimmed, options);
    const { asked: root, real } = await judgeFolder(place, cwd);
    const hits = await filesWithHits(place.fs, root, trimmed, options, time);
    let candidates: string[];
    let truncated = false;

    if (hits !== null) {
        candidates = hits.files.filter(isOpenName);
        truncated = hits.truncated;
    } else {
        const listed = await listInsideFiles(place.fs, root, time);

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
