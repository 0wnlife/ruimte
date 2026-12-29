import { posix } from 'node:path';
import { FS_GREP_MAX_RESULTS, FS_SEARCH_MAX_RESULTS, type FsGrepMatch, type FsGrepResult, type FsSearchResult } from '@ruimte/contracts';
import { readAll, type ProjectFs } from '../disk/project-fs.ts';
import { matchLines, MAX_FILE_BYTES } from './grep-lines.ts';
import { GrepError, toRegExp, type GrepOptions } from './grep.ts';
import { judgeRead, type InsidePlace } from './inside-place.ts';
import { looksBinary, SNIFF_BYTES } from './read.ts';
import { rankFiles } from './search.ts';
import { classifyEntry } from './visibility.ts';

/*
 * `fs.search` and `fs.grep` for a project that lives inside an environment. Git lists the files and ripgrep finds
 * the ones that hold a hit, both run inside through the file guest; without them a walk through the port stands in.
 * Every line that goes out is read and matched here, from a file the guest handed over, as on the machine.
 */

// As on the machine: a walk outside a repository stops here.
const WALK_MAX_FILES = 20_000;
const WALK_MAX_DEPTH = 12;
// Every keystroke searches again; one listing per folder serves the keystrokes that follow it.
const LISTING_TTL_MS = 10_000;
const LISTINGS_MAX = 32;
// Without ripgrep inside every file is read through the port, which a big tree makes slow; past this many the answer is cut short.
const READ_MAX_FILES = 5000;

type Listing = { files: string[]; truncated: boolean };

const listings = new Map<string, { listing: Promise<Listing>; at: number }>();

async function gitListing(fs: ProjectFs, cwd: string): Promise<string[] | null> {
    try {
        const run = await fs.spawn(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd });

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

async function walkListing(fs: ProjectFs, cwd: string): Promise<Listing> {
    const entries = await fs.list(cwd, { depth: WALK_MAX_DEPTH, limit: WALK_MAX_FILES * 2 }).catch(() => []);
    const files: string[] = [];

    for (const entry of entries) {
        const relative = posix.relative(cwd, entry.path);

        if (entry.kind !== 'file' || relative.split('/').some((segment) => classifyEntry(segment) !== 'always')) {
            continue;
        }
        files.push(relative);
        if (files.length >= WALK_MAX_FILES) {
            return { files, truncated: true };
        }
    }

    return { files, truncated: entries.length >= WALK_MAX_FILES * 2 };
}

/* The files a search of a folder inside walks, relative to it: what git keeps, or the walk that stands in for it. */
export function listInsideFiles(fs: ProjectFs, cwd: string, now: () => number = Date.now): Promise<Listing> {
    const key = `${fs.key}\0${cwd}`;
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
export function forgetInsideListings(fsKey: string): void {
    for (const key of [...listings.keys()]) {
        if (key.startsWith(`${fsKey}\0`)) {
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
    const root = await judgeRead(place, cwd);
    const listed = await listInsideFiles(place.fs, root);
    const wanted = Math.min(limit, FS_SEARCH_MAX_RESULTS);
    const files: string[] = [];

    for (const { path } of rankFiles(listed.files.filter(isOpenName), query.trim(), [])) {
        if (files.length >= wanted) {
            break;
        }

        files.push(path);
    }

    return { files, truncated: listed.truncated };
}

/* The files ripgrep says hold a hit, relative to `cwd`, or null when ripgrep is not there or could not search. */
async function filesWithHits(fs: ProjectFs, cwd: string, query: string, options: GrepOptions): Promise<string[] | null> {
    const args = [
        'rg',
        '--files-with-matches',
        '--null',
        ...(options.regex ? ['--engine=auto'] : ['--fixed-strings']),
        options.caseSensitive ? '--case-sensitive' : '--ignore-case',
        ...(options.wholeWord ? ['--word-regexp'] : []),
        `--max-filesize=${MAX_FILE_BYTES}`,
        '--no-messages',
        '--',
        query,
        '.'
    ];

    try {
        const run = await fs.spawn(args, { cwd });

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
    } catch {
        return null;
    }
}

/*
 * `fs.grep` inside. A regular expression is matched only where ripgrep picked the files: matched here over a whole tree,
 * one that backtracks without end would hold the machine, and the machine has no worker that reads through the guest.
 */
export async function grepInside(place: InsidePlace, cwd: string, query: string, options: GrepOptions = {}): Promise<FsGrepResult> {
    const trimmed = query.trim();
    const limit = Math.min(options.limit ?? FS_GREP_MAX_RESULTS, FS_GREP_MAX_RESULTS);

    if (trimmed === '') {
        return { matches: [], files: 0, truncated: false };
    }

    const pattern = toRegExp(trimmed, options);
    const root = await judgeRead(place, cwd);
    const hits = await filesWithHits(place.fs, root, trimmed, options);
    let candidates: string[];
    let truncated = false;

    if (hits !== null) {
        candidates = hits.filter(isOpenName);
    } else {
        if (options.regex === true) {
            throw new GrepError('invalid-query', 'A regular expression inside this environment needs ripgrep there. Search for the text instead.');
        }

        const listed = await listInsideFiles(place.fs, root);

        candidates = listed.files.filter(isOpenName);
        truncated = listed.truncated || candidates.length > READ_MAX_FILES;
        candidates = candidates.slice(0, READ_MAX_FILES);
    }

    const matches: FsGrepMatch[] = [];

    for (const path of candidates) {
        if (matches.length >= limit) {
            truncated = true;
            break;
        }

        const content = await readText(place.fs, posix.join(root, path));

        if (content !== null) {
            matches.push(...matchLines(path, content, pattern, limit - matches.length));
        }
    }

    return { matches, files: new Set(matches.map((match) => match.path)).size, truncated };
}
