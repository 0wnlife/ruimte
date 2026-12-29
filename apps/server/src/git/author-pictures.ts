import { tmpdir } from 'node:os';
import type { GitAuthorsResult } from '@ruimte/contracts';
import { cacheKey } from '../disk/fs-place.ts';
import { currentGit, gitInside } from './executor.ts';
import { ghOutput, runGh, type GhRunner } from './github.ts';
import { git } from './run.ts';

// Authors change rarely; a log that reloads on every status should not ask GitHub each time.
const KEPT_MS = 60 * 60_000;

// gh fills `{owner}/{repo}` from the folder's remotes, so a repository not on GitHub fails here and keeps no pictures.
const COMMITS = [
    'api',
    'repos/{owner}/{repo}/commits?per_page=100',
    '--jq',
    '[.[] | select(.author.id != null) | {email: .commit.author.email, id: .author.id}]'
];

type Author = GitAuthorsResult['authors'][number];

const SLUG_PART = /^[A-Za-z0-9._-]+$/;

/* `owner/repo` of a GitHub remote in any spelling git takes (HTTPS, SSH, scp-style), or null for another host. */
export function githubSlugOf(url: string): string | null {
    const match =
        /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|[^@\s]+@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
            url.trim()
        );
    if (match === null || !SLUG_PART.test(match[1]!) || !SLUG_PART.test(match[2]!) || match[2] === '.' || match[2] === '..') {
        return null;
    }
    return `${match[1]}/${match[2]}`;
}

/*
 * Where gh runs and which repository it names. gh is the machine's own CLI and fills `{owner}/{repo}` from the folder's
 * remotes, which a checkout inside an environment has only there: git inside reads `origin`, and gh is handed the name.
 */
async function ghPlace(cwd: string): Promise<{ args: string[]; cwd: string } | null> {
    if (!gitInside()) {
        return { args: COMMITS, cwd };
    }
    const remote = await git(['remote', 'get-url', 'origin'], cwd);
    const slug = remote === null ? null : githubSlugOf(remote);
    return slug === null ? null : { args: COMMITS.map((arg) => arg.replace('{owner}/{repo}', slug)), cwd: tmpdir() };
}

/*
 * Which GitHub account wrote with which address, as GitHub linked the repository's last hundred commits.
 * Only the repository's own name goes to GitHub, which already holds those commits; an address never does.
 */
export async function readAuthors(run: GhRunner, cwd: string): Promise<Author[]> {
    const place = await ghPlace(cwd);
    if (place === null) {
        return [];
    }
    const parsed: unknown = JSON.parse(await ghOutput(run, place.args, place.cwd));
    const authors = new Map<string, number>();

    if (!Array.isArray(parsed)) {
        return [];
    }

    for (const entry of parsed as Array<{ email?: unknown; id?: unknown }>) {
        if (typeof entry.email === 'string' && entry.email !== '' && Number.isSafeInteger(entry.id) && (entry.id as number) > 0) {
            authors.set(entry.email.toLowerCase(), entry.id as number);
        }
    }

    return [...authors].map(([email, id]) => ({ email, id }));
}

/* The authors per folder, read at most once an hour. A read that failed keeps its empty answer just as long, so a folder off GitHub costs one gh. */
export class AuthorPictures {
    private readonly known = new Map<string, { at: number; authors: Promise<Author[]> }>();
    private readonly run: GhRunner;
    private readonly now: () => number;

    constructor(run: GhRunner = runGh, now: () => number = Date.now) {
        this.run = run;
        this.now = now;
    }

    authorsOf(cwd: string): Promise<Author[]> {
        // The same path inside an environment is another checkout.
        const key = cacheKey(currentGit().fs.place, cwd);
        const kept = this.known.get(key);

        if (kept !== undefined && this.now() - kept.at < KEPT_MS) {
            return kept.authors;
        }

        const authors = readAuthors(this.run, cwd).catch(() => []);
        this.known.set(key, { at: this.now(), authors });

        return authors;
    }
}

export const authorPictures = new AuthorPictures();
