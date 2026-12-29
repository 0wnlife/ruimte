import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, posix, resolve } from 'node:path';
import { isBelow } from '@adecore/utils/path';
import { ICON_MAX_BYTES, PROJECT_DIR, clipText } from '@ruimte/contracts';
import { cacheKey } from '../disk/fs-place.ts';
import { hostFs } from '../disk/host-fs.ts';
import { readAll, type ProjectFs } from '../disk/project-fs.ts';
import { looksLikeSvg, sniffMime } from '../disk/sniff.ts';
import { ICON_EXTENSION_BY_MIME } from './project-files.ts';

// `.idea/.name` holds one line. A file that is bigger is not that file.
export const NAME_MAX_BYTES = 4 * 1024;
const NAME_MAX_CHARS = 64;

// A folder is not re-read on every list; an icon dropped in by hand shows up within this window.
const DERIVE_TTL_MS = 5 * 60 * 1000;

// Only the `index.html` at the root is scanned, and only this far in: the head is at the top.
const HTML_SCAN_BYTES = 16 * 1024;

export const IDEA_NAME_FILE = '.idea/.name';

/*
 * Where a project may declare its icon, best first. Ours comes before the editors' because it is
 * the one a person sets from inside the app; the favicons are last because they are a guess.
 */
const ICON_CANDIDATES = [
    `${PROJECT_DIR}/icon.svg`,
    `${PROJECT_DIR}/icon.png`,
    `${PROJECT_DIR}/icon.jpg`,
    `${PROJECT_DIR}/icon.jpeg`,
    `${PROJECT_DIR}/icon.gif`,
    `${PROJECT_DIR}/icon.webp`,
    `${PROJECT_DIR}/icon.heic`,
    `${PROJECT_DIR}/icon.heif`,
    '.idea/icon.svg',
    '.idea/icon.png',
    '.vscode/icon.svg',
    '.vscode/icon.png',
    'favicon.svg',
    'favicon.ico',
    'favicon.png',
    'public/favicon.svg',
    'public/favicon.ico',
    'public/favicon.png',
    'public/icon.svg',
    'public/icon.png',
    'app/favicon.ico',
    'app/icon.svg',
    'app/icon.png',
    'src/favicon.svg',
    'src/favicon.ico',
    'src/app/favicon.ico',
    'src/app/icon.svg',
    'src/app/icon.png',
    'assets/icon.svg',
    'assets/icon.png',
    'assets/logo.svg',
    'assets/logo.png'
] as const;

const HTML_CANDIDATE = 'index.html';

const ICON_INPUTS: ReadonlySet<string> = new Set([...ICON_CANDIDATES, ...ICON_CANDIDATES.map(darkVariantOf), HTML_CANDIDATE]);

/*
 * Whether a file, by its path in the project folder with `/` between the parts, is one an icon is derived from.
 * A favicon `index.html` names elsewhere is not among them, so a change there shows once the cache lets go of it.
 */
export function isIconInput(path: string): boolean {
    return ICON_INPUTS.has(path);
}

/* The folders under the project folder that hold an icon input, besides the folder itself, each after its parent. */
export const ICON_INPUT_FOLDERS: readonly string[] = [
    ...new Set(ICON_CANDIDATES.filter((candidate) => candidate.includes('/')).map((candidate) => candidate.slice(0, candidate.lastIndexOf('/'))))
];

export interface DerivedIcon {
    // Relative to the folder, so it reads as "from .idea/icon.svg" without leaking the path.
    from: string;
    mime: string;
    // Changes whenever the bytes do, so the URL is safe to cache forever.
    version: string;
    lightPath: string;
    // `<name>_dark.<ext>` next to the file, for the dark theme.
    darkPath: string | null;
    darkMime: string | null;
}

interface DerivedIdentity {
    icon: DerivedIcon | null;
    // The folder itself could not be read (unmounted, no permission); nothing was ruled out.
    unresolved: boolean;
}

const EMPTY: DerivedIdentity = { icon: null, unresolved: false };

const ICON_MIMES = new Set(Object.keys(ICON_EXTENSION_BY_MIME));

/*
 * What a folder may declare as its icon. An .ico is taken here on its four-byte signature alone,
 * looser than the general sniff, since the folder pointed at this file by name.
 */
export function sniffIconMime(bytes: Uint8Array): string | null {
    // An .ico with image type 1; type 2 is a cursor, which is not an icon we want to serve.
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
        return 'image/vnd.microsoft.icon';
    }
    const mime = sniffMime(bytes) ?? (looksLikeSvg(bytes) ? 'image/svg+xml' : null);
    return mime !== null && ICON_MIMES.has(mime) ? mime : null;
}

interface StampedFile {
    path: string;
    size: number;
    mtimeMs: number;
}

export interface ImageFile extends StampedFile {
    mime: string;
    // What was read and sniffed, so a caller that checks the bytes serves those and not a file swapped in since.
    bytes: Uint8Array;
}

/* The whole of a jailed file, read on the file system it lies on, or null when it is gone or past `maxBytes`. */
async function bytesOf(fs: ProjectFs, path: string, maxBytes: number): Promise<Uint8Array | null> {
    try {
        return fs.place.kind === 'machine' ? await readFile(path) : await readAll(fs, path, maxBytes);
    } catch {
        return null;
    }
}

/*
 * Resolves a candidate to a real file inside the folder. A symlink that points out of the folder
 * is refused after `realpath`, so a repository cannot hand the daemon someone's private key.
 */
async function jailedFile(folder: string, candidate: string, fs: ProjectFs = hostFs): Promise<StampedFile | null> {
    if (fs.place.kind !== 'machine') {
        return jailedFileOn(fs, folder, candidate);
    }
    if (candidate.includes('\0') || isAbsolute(candidate)) {
        return null;
    }
    const path = resolve(folder, candidate);
    if (!isBelow(folder, path)) {
        return null;
    }
    try {
        const real = await realpath(path);
        if (!isBelow(await realpath(folder), real)) {
            return null;
        }
        const info = await stat(real);
        return info.isFile() ? { path: real, size: info.size, mtimeMs: info.mtimeMs } : null;
    } catch {
        return null;
    }
}

/* The same jail on an environment's files, in its own (POSIX) paths: a path inside is never looked up on the machine. */
async function jailedFileOn(fs: ProjectFs, folder: string, candidate: string): Promise<StampedFile | null> {
    const paths = fs.path;
    const below = (root: string, path: string) => {
        const rest = paths.relative(root, path);
        return rest !== '' && rest !== '..' && !rest.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rest);
    };
    if (candidate.includes('\0') || paths.isAbsolute(candidate)) {
        return null;
    }
    const path = paths.resolve(folder, candidate);
    if (!below(folder, path)) {
        return null;
    }
    try {
        const real = await fs.realpath(path);
        if (!below(await fs.realpath(folder), real)) {
            return null;
        }
        const info = await fs.stat(real);
        return info.kind === 'file' ? { path: real, size: info.size, mtimeMs: info.mtimeMs } : null;
    } catch {
        return null;
    }
}

/* An icon file inside the folder, after the jail, the size cap and the sniff; null for anything else. */
export async function readImage(folder: string, candidate: string, fs: ProjectFs = hostFs): Promise<ImageFile | null> {
    const file = await jailedFile(folder, candidate, fs);
    if (!file || file.size === 0 || file.size > ICON_MAX_BYTES) {
        return null;
    }
    const bytes = await bytesOf(fs, file.path, ICON_MAX_BYTES);
    // Held to the cap again: the file may have grown between the stat and the read.
    if (bytes === null || bytes.length === 0 || bytes.length > ICON_MAX_BYTES) {
        return null;
    }
    const mime = sniffIconMime(bytes);
    if (!mime) {
        return null;
    }
    // The cap is checked again on what was read: the file may have grown since the stat.
    if (bytes.length === 0 || bytes.length > ICON_MAX_BYTES) {
        return null;
    }
    return { path: file.path, mime, size: file.size, mtimeMs: file.mtimeMs, bytes };
}

function darkVariantOf(candidate: string): string {
    const ext = extname(candidate);
    return `${candidate.slice(0, candidate.length - ext.length)}_dark${ext}`;
}

function versionOf(light: StampedFile, dark: StampedFile | null): string {
    const stamp = (file: StampedFile): string => `${Math.round(file.mtimeMs)}-${file.size}`;
    return dark ? `${stamp(light)}.${stamp(dark)}` : stamp(light);
}

async function toDerived(folder: string, candidate: string, light: ImageFile, fs: ProjectFs): Promise<DerivedIcon> {
    const dark = await readImage(folder, darkVariantOf(candidate), fs);
    return {
        from: candidate,
        mime: light.mime,
        version: versionOf(light, dark),
        lightPath: light.path,
        darkPath: dark?.path ?? null,
        darkMime: dark?.mime ?? null
    };
}

/*
 * The file to serve for a derived icon, held against the folder again: the cache is minutes old,
 * and a symlink swapped in since must not reach a file outside it. `bytes` are what was judged, read on the file
 * system the project lives on (`fs`); for a project inside an environment they are the only thing to serve, since
 * its path means another file on the machine.
 */
export async function servedIcon(
    folder: string,
    icon: DerivedIcon,
    theme: 'light' | 'dark',
    fs: ProjectFs = hostFs
): Promise<{ path: string; mime: string; bytes: Uint8Array } | null> {
    const file = await readImage(folder, theme === 'dark' && icon.darkPath !== null ? darkVariantOf(icon.from) : icon.from, fs);
    return file === null ? null : { path: file.path, mime: file.mime, bytes: file.bytes };
}

export function faviconHref(html: string): string | null {
    for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
        const rel = tag
            .match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^"'>\s]+))/i)
            ?.slice(1)
            .join('')
            .toLowerCase();
        if (!rel || !/(^|\s)(icon|shortcut)(\s|$)/.test(rel.replace(/-/g, ' '))) {
            continue;
        }
        const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
        if (href && !href.startsWith('data:') && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//')) {
            return href;
        }
    }
    return null;
}

async function iconFromHtml(folder: string, fs: ProjectFs): Promise<DerivedIcon | null> {
    const file = await jailedFile(folder, HTML_CANDIDATE, fs);
    if (!file || file.size === 0) {
        return null;
    }
    let html: string;
    try {
        const head =
            fs.place.kind === 'machine' ? (await readFile(file.path)).subarray(0, HTML_SCAN_BYTES) : await fs.read(file.path, { length: HTML_SCAN_BYTES });
        html = Buffer.from(head).toString('utf8');
    } catch {
        return null;
    }
    const href = faviconHref(html);
    if (!href) {
        return null;
    }
    const cleaned = href.split(/[?#]/)[0]!.replace(/^\/+/, '');
    if (cleaned === '') {
        return null;
    }
    // A Vite or CRA page names its favicon as the browser sees it; on disk that is under `public/`.
    for (const candidate of [`public/${cleaned}`, cleaned]) {
        const light = await readImage(folder, candidate, fs);
        if (light) {
            return toDerived(folder, candidate, light, fs);
        }
    }
    return null;
}

/*
 * The name `.idea/.name` declares, or null when the folder declares none, read on the file system the
 * project lives on (`fs`), inside an environment too. Asked once, when a folder gets its first canvas; after that the name lives in `project.json` and this file is
 * never read again, so an editor renaming its own project never renames ours.
 */
export async function readIdeaName(folder: string, fs: ProjectFs = hostFs): Promise<string | null> {
    const file = await jailedFile(folder, IDEA_NAME_FILE, fs);
    if (!file || file.size === 0 || file.size > NAME_MAX_BYTES) {
        return null;
    }
    let text: string;
    try {
        text = fs.place.kind === 'machine' ? await readFile(file.path, 'utf8') : new TextDecoder().decode(await readAll(fs, file.path, NAME_MAX_BYTES));
    } catch {
        return null;
    }
    return ideaNameIn(text);
}

/* The name in the text of an `.idea/.name`. */
export function ideaNameIn(text: string): string | null {
    for (const line of text.split(/\r?\n/)) {
        // A name ends up in a window title and a menu row, so control characters go first.
        const cleaned = [...line]
            .filter((char) => char >= ' ' && char !== '\u007f')
            .join('')
            .trim();
        if (cleaned !== '') {
            return clipText(cleaned, NAME_MAX_CHARS);
        }
    }
    return null;
}

/*
 * What a folder says about itself: an icon file, if it has one. Nothing is written back and
 * nothing is remembered on disk, so a folder stays the source of truth for its icon. `fs` is the file system the
 * folder lives on, for a project inside an environment its instance's.
 */
export async function deriveIdentity(folder: string, fs: ProjectFs = hostFs): Promise<DerivedIdentity> {
    try {
        const isFolder = fs.place.kind === 'machine' ? (await stat(folder)).isDirectory() : (await fs.stat(folder)).kind === 'directory';
        if (!isFolder) {
            return EMPTY;
        }
    } catch {
        // The folder could not be read at all; that is not the same as "declares nothing".
        return { icon: null, unresolved: true };
    }
    for (const candidate of ICON_CANDIDATES) {
        const light = await readImage(folder, candidate, fs);
        if (light) {
            return { icon: await toDerived(folder, candidate, light, fs), unresolved: false };
        }
    }
    return { icon: await iconFromHtml(folder, fs), unresolved: false };
}

/*
 * Keeps a folder's answer for a few minutes; a folder that could not be read is asked again. A folder inside an
 * environment is kept apart from the same path on the machine; invalidating a path drops it on both.
 */
export class IdentityCache {
    private readonly entries = new Map<string, { at: number; identity: DerivedIdentity }>();
    // Bumped by `invalidate`, so an answer derived before the folder changed is not kept after it.
    private readonly generations = new Map<string, number>();
    private readonly ttlMs: number;
    private readonly now: () => number;
    // Only its path flavor counts: the machine's folders are keyed in it, a folder inside in POSIX whatever it is.
    private readonly machine: Pick<ProjectFs, 'place' | 'path'>;

    constructor(ttlMs: number = DERIVE_TTL_MS, now: () => number = Date.now, machine: Pick<ProjectFs, 'place' | 'path'> = hostFs) {
        this.ttlMs = ttlMs;
        this.now = now;
        this.machine = machine;
    }

    async resolve(folder: string, fs: ProjectFs = hostFs): Promise<DerivedIdentity> {
        const path = this.normalizeKey(folder, fs);
        const key = cacheKey(fs.place, path);
        const cached = this.entries.get(key);
        if (cached && this.now() - cached.at < this.ttlMs) {
            return cached.identity;
        }
        const generation = this.generations.get(path) ?? 0;
        const identity = await deriveIdentity(folder, fs);
        if (!identity.unresolved && (this.generations.get(path) ?? 0) === generation) {
            this.entries.set(key, { at: this.now(), identity });
        }
        return identity;
    }

    /* Drops the folder on the machine and the same path inside every instance, each read in its own flavor. */
    invalidate(folder: string): void {
        for (const path of new Set([this.normalizeKey(folder, this.machine), posix.resolve(folder)])) {
            for (const key of [...this.entries.keys()]) {
                if (key === path || key.endsWith(`\0${path}`)) {
                    this.entries.delete(key);
                }
            }
            this.generations.set(path, (this.generations.get(path) ?? 0) + 1);
        }
    }

    private normalizeKey(folder: string, fs: Pick<ProjectFs, 'place'>): string {
        if (fs.place.kind !== 'machine') {
            return posix.resolve(folder);
        }
        const paths = this.machine.path;
        const path = paths.resolve(folder);
        return path.length > 1 && path.endsWith(paths.sep) ? path.slice(0, -1) : path;
    }
}
