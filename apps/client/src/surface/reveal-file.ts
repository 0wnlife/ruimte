import { messageOf } from '@adecore/ui';
import { insideOnlyPath } from '@ruimte/contracts';
import i18next from 'i18next';
import { useToasts } from '@/state/toasts';
import type { Transport } from '@/transport-api/transport';

/* What the row that reveals a file says: the file manager gets a copy of one that exists only inside an environment. */
export function revealFileLabel(path: string, app: string): string {
    return i18next.t(insideOnlyPath(path) === null ? 'panels:file.revealIn' : 'panels:file.revealCopyIn', { app });
}

/*
 * Whether the file manager can show a folder. One that exists only inside an environment is no folder of the machine, and a
 * copy would not stand for it.
 */
export function canRevealFolder(path: string): boolean {
    return insideOnlyPath(path) === null;
}

/* Shows a file or folder in the file manager of its machine, and says so when the machine cannot. */
export function revealFile(transport: Transport, path: string): void {
    void transport.request('fs.reveal', { path }).catch((error: unknown) => {
        const message = messageOf(error);

        useToasts.getState().show({ kind: 'error', title: i18next.t('panels:file.revealFailed'), description: message, output: message });
    });
}
