import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MACHINE_PLACE, type UntrustedFolders } from '../../projects/untrusted.ts';

/*
 * Where a one-shot CLI run (commit message, conflict help, chat title) has its working directory. A
 * CLI loads the settings and hooks of the folder it starts in, so a folder made from another machine's
 * work gets an empty folder of the daemon's own instead; the prompt carries everything the run needs.
 */
export class OneShotPlace {
    private readonly empty: string;
    private readonly untrusted: Pick<UntrustedFolders, 'inFolder'>;

    constructor(home: string, untrusted: Pick<UntrustedFolders, 'inFolder'>) {
        this.empty = join(home, 'oneshot');
        this.untrusted = untrusted;
    }

    /*
     * `place` is where the folder lies (`PlacedFolder.place`). A one-shot CLI runs on the machine, and a folder inside an
     * environment is no folder here: the same path on the machine is another one, whose hooks are nobody's choice.
     */
    async cwdFor(folder: string, place: string = MACHINE_PLACE): Promise<string> {
        if (place === MACHINE_PLACE && !this.untrusted.inFolder(folder, place)) {
            return folder;
        }
        await mkdir(this.empty, { recursive: true });
        return this.empty;
    }
}
