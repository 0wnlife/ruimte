import { fileUriToPath } from '@adecore/lsp';
import { isRecord } from '@adecore/utils/record';

/*
 * The most a server inside may have one answer change. A plan of an edit walks its files once per file that moves and the
 * whole text of a file once per part that names it, so all three are the server's to make expensive.
 */
const MAX_FILES = 10_000;
const MAX_OPERATIONS = 1_000;
const MAX_PARTS = 100;

/* What one edit touches, or why it can be nothing this machine makes. */
export type EditFiles = { paths: string[] } | { refusal: string };

function urisOf(edit: Record<string, unknown>): { uris: unknown[]; operations: number; parts: number } {
    const texts: unknown[] = isRecord(edit.changes) ? Object.keys(edit.changes) : [];
    const moved: unknown[] = [];
    let operations = 0;

    for (const change of Array.isArray(edit.documentChanges) ? edit.documentChanges : []) {
        if (isRecord(change) && isRecord(change.textDocument)) {
            texts.push(change.textDocument.uri);
        } else {
            operations++;
            moved.push(...(isRecord(change) ? (change.kind === 'rename' ? [change.oldUri, change.newUri] : [change.uri]) : [undefined]));
        }
    }

    return { uris: [...texts, ...moved], operations, parts: texts.length - new Set(texts).size };
}

/* Every file each of these edits of one answer writes, makes, moves or deletes. Nothing of an edit is trusted to have the shape of one. */
export function filesOfEdits(edits: readonly unknown[]): EditFiles[] {
    let files = 0;

    return edits.map((edit) => {
        if (!isRecord(edit)) {
            return { refusal: 'It is no edit' };
        }

        const { uris, operations, parts } = urisOf(edit);

        files += uris.length;
        if (files > MAX_FILES || operations > MAX_OPERATIONS || parts > MAX_PARTS) {
            return { refusal: 'It changes more at once than Ruimte makes for a server inside an environment' };
        }

        const paths: string[] = [];

        for (const uri of uris) {
            const path = typeof uri === 'string' ? fileUriToPath(uri) : null;

            if (path === null) {
                return { refusal: `${String(uri)} is no file of the project` };
            }
            paths.push(path);
        }

        return { paths };
    });
}
