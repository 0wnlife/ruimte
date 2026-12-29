import { stat } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { CodedError } from '@adecore/agents';
import { shownPath, type FsRevealResult } from '@ruimte/contracts';
import { orAbsent } from '../disk/fs-error.ts';
import { isOnMachine } from '../disk/inside-path.ts';
import type { InsideCopies } from './inside-copies.ts';
import { judgeFolder, type InsidePlace } from './inside-place.ts';

type RevealErrorCode = 'path-not-found' | 'reveal-failed' | 'reveal-inside-folder';

class RevealError extends CodedError<RevealErrorCode> {}

/*
 * The file manager's command line per platform: a folder opens, a file is selected inside its folder.
 * On macOS a folder with an extension may be a bundle, which `open` would launch, so it is selected too.
 */
export function revealCommand(path: string, isDirectory: boolean, platform: NodeJS.Platform = process.platform): string[] {
    switch (platform) {
        case 'darwin':
            return isDirectory && extname(path) === '' ? ['open', path] : ['open', '-R', path];
        case 'win32':
            return isDirectory ? ['explorer', path] : ['explorer', `/select,${path}`];
        default:
            // No portable "select this file"; the folder is the best a Linux desktop offers.
            return ['xdg-open', isDirectory ? path : dirname(path)];
    }
}

export async function revealInFileManager(path: string): Promise<void> {
    let isDirectory: boolean;
    try {
        isDirectory = (await stat(path)).isDirectory();
    } catch {
        throw new RevealError('path-not-found', `${path} does not exist`);
    }
    try {
        const proc = Bun.spawn(revealCommand(path, isDirectory), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
        proc.unref();
    } catch (e) {
        throw new RevealError('reveal-failed', e instanceof Error ? e.message : 'The file manager could not be started');
    }
}

/*
 * `fs.reveal` for what exists only inside an environment, which the machine's file manager cannot see: the file is copied
 * out to the machine (`InsideCopies`) and the copy is what opens, answered as `copy`. A folder has no copy that stands for
 * it in a file manager, so it is copied only for `copyOnly`, and a client opens the files panel on it instead. A link that
 * leads to a folder of the machine needs no copy: its real path here is the answer, which `judgeFolder` held to the
 * machine's own rules.
 */
export async function revealInside(
    place: InsidePlace,
    path: string,
    { copyOnly = false, maxBytes }: { copyOnly?: boolean; maxBytes?: number },
    copies: Pick<InsideCopies, 'copy'>,
    reveal: (path: string) => Promise<void> = revealInFileManager
): Promise<FsRevealResult> {
    const { asked, real } = await judgeFolder(place, path);
    const found = await orAbsent(place.fs.stat(asked));

    if (found === null) {
        throw new RevealError('path-not-found', `${shownPath(asked)} does not exist`);
    }
    if (isOnMachine(place.fs, real)) {
        if (!copyOnly) {
            await reveal(real);
        }

        return { copy: real };
    }
    if (found.kind === 'directory' && !copyOnly) {
        throw new RevealError(
            'reveal-inside-folder',
            `${shownPath(asked)} is a folder inside an environment, which the file manager of this machine cannot open`
        );
    }

    const copy = await copies.copy(place.fs, asked, { maxBytes });

    if (!copyOnly) {
        await reveal(copy);
    }

    return { copy };
}
