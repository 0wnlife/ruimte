import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { CodedError } from '@adecore/agents';
import { fileExists } from '@adecore/utils/fs';
import { PROJECT_DIR, type FsBrowseResult } from '@ruimte/contracts';
import { orUnseen } from '../disk/fs-error.ts';
import { isDirectory } from '../disk/is-directory.ts';
import type { FsKind } from '../disk/project-fs.ts';
import { PROJECT_FILE } from '../projects/project-files.ts';
import { judgeRead, type InsidePlace } from './inside-place.ts';
import { classifyEntry } from './visibility.ts';

type BrowseErrorCode = 'cwd-required' | 'windows-path';

class BrowseError extends CodedError<BrowseErrorCode> {}

interface BrowseOptions {
    home?: string;
    platform?: NodeJS.Platform;
    /* Whether dot-folders come along even when the typed prefix does not start with a dot. */
    hidden?: boolean;
}

function visible(name: string, showHidden: boolean): boolean {
    const visibility = classifyEntry(name);
    return visibility !== 'never' && (showHidden || visibility === 'always');
}

function endsWithSeparator(path: string): boolean {
    return path.endsWith('/') || path.endsWith('\\');
}

function looksWindows(path: string): boolean {
    return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

/* `~` becomes the home directory; a relative path counts from `cwd`; anything else is taken as is. */
export function resolveBrowsePath(partialPath: string, cwd: string | undefined, options: BrowseOptions = {}): string {
    const home = options.home ?? homedir();
    const platform = options.platform ?? process.platform;
    const trimmed = partialPath.trim();
    if (platform !== 'win32' && looksWindows(trimmed)) {
        throw new BrowseError('windows-path', 'That is a Windows path. This machine does not run Windows.');
    }
    if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
        return join(home, trimmed.slice(1));
    }
    if (trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed === '.' || trimmed === '..') {
        if (!cwd) {
            throw new BrowseError('cwd-required', 'A relative path needs an open project to count from');
        }
        return resolve(cwd, trimmed);
    }
    return isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd ?? home, trimmed);
}

interface BrowseTarget {
    parentPath: string;
    typedName: string;
}

export function browseTarget(partialPath: string, cwd: string | undefined, options: BrowseOptions = {}): BrowseTarget {
    const trimmed = partialPath.trim();
    const target = resolveBrowsePath(trimmed, cwd, options);
    const wholeDirectory = endsWithSeparator(trimmed) || trimmed === '~' || trimmed === '.' || trimmed === '..';

    return {
        parentPath: wholeDirectory ? target : dirname(target),
        typedName: wholeDirectory ? '' : basename(target)
    };
}

/*
 * Directories that complete what was typed. A path ending in a separator lists that directory;
 * otherwise the last segment filters its parent by prefix. Dot-folders and build output stay hidden
 * unless the prefix starts with a dot or the caller asks for them. Names alone decide, since this
 * answers a keystroke and has no time to ask git. A directory that cannot be read lists as empty,
 * and `exists` tells it apart from one that is not there. A folder typed in full is listed when it is
 * hidden or a link too, since a client offers to create a name that is not in the list.
 */
export async function browseDirectories(partialPath: string, cwd: string | undefined, options: BrowseOptions = {}): Promise<FsBrowseResult> {
    return await completeFolder(browseTarget(partialPath, cwd, options), MACHINE_FOLDERS, options.hidden === true);
}

/* The same for a folder that exists only inside an environment, held to the project's own folders there. */
export async function browseInside(place: InsidePlace, target: BrowseTarget, options: Pick<BrowseOptions, 'hidden'> = {}): Promise<FsBrowseResult> {
    const { fs } = place;
    const kindOf = async (path: string): Promise<FsKind | null> => (await orUnseen(fs.stat(path)))?.kind ?? null;
    const folders: FolderReader = {
        names: async (folder) => (await fs.names(folder)).map(({ name, kind }) => ({ name, isDirectory: kind === 'directory' })),
        isDirectory: async (path) => (await kindOf(path)) === 'directory',
        isFile: async (path) => (await kindOf(path)) === 'file'
    };

    return await completeFolder({ ...target, parentPath: await judgeRead(place, target.parentPath) }, folders, options.hidden === true);
}

/* What completing a path asks of the file system it is in. */
interface FolderReader {
    names(folder: string): Promise<Array<{ name: string; isDirectory: boolean }>>;
    isDirectory(path: string): Promise<boolean>;
    isFile(path: string): Promise<boolean>;
}

const MACHINE_FOLDERS: FolderReader = {
    names: async (folder) => (await readdir(folder, { withFileTypes: true })).map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() })),
    isDirectory,
    isFile: fileExists
};

async function completeFolder({ parentPath, typedName }: BrowseTarget, folders: FolderReader, hidden: boolean): Promise<FsBrowseResult> {
    let names: Awaited<ReturnType<FolderReader['names']>>;
    try {
        names = await folders.names(parentPath);
    } catch {
        return { parentPath: trimTrailing(parentPath), entries: [], exists: await folders.isDirectory(parentPath) };
    }
    const prefix = typedName.toLowerCase();
    const showHidden = hidden || prefix.startsWith('.');
    const typedInFull = names.some((entry) => entry.name === typedName) && (await folders.isDirectory(join(parentPath, typedName)));
    const matches = names
        .filter((entry) =>
            typedInFull && entry.name === typedName
                ? visible(entry.name, true)
                : entry.isDirectory && entry.name.toLowerCase().startsWith(prefix) && visible(entry.name, showHidden)
        )
        .sort((a, b) => a.name.localeCompare(b.name));
    const entries = await Promise.all(
        matches.map(async (entry) => {
            const fullPath = join(parentPath, entry.name);
            return { name: entry.name, fullPath, hasCanvas: await folders.isFile(join(fullPath, PROJECT_DIR, PROJECT_FILE)) };
        })
    );
    return { parentPath: trimTrailing(parentPath), entries, exists: true };
}

/* A separator on the end says "list this", which the answer no longer means; a root keeps its, since `C:` alone is no full path. */
function trimTrailing(path: string): string {
    return path.endsWith(sep) && path !== parse(path).root ? path.slice(0, -1) : path;
}
