import { FS_READ_MAX_TEXT_BYTES, FS_WRITE_MAX_BYTES, type FsWriteResult } from '@ruimte/contracts';
import i18next from 'i18next';
import { TransportError, type Transport } from '@/transport-api/transport';
import { machineAnswers } from '@/transport/features';
import { uploadPieces } from '@/transport/upload-pieces';

type WritingTransport = Pick<Transport, 'request' | 'connection'>;

function textWriteLimit(answersPieces: boolean): number {
    return answersPieces ? FS_WRITE_MAX_BYTES : FS_READ_MAX_TEXT_BYTES;
}

/*
 * Saves text over a file read at `expectedMtime`, in one frame when it fits and in pieces when it does not. `editOf` is the
 * project whose language server's edit is in the text.
 */
export async function writeMachineText(
    transport: WritingTransport,
    path: string,
    text: string,
    expectedMtime: number,
    editOf: string | null = null
): Promise<FsWriteResult> {
    const encoded = new TextEncoder().encode(text);
    const edit = editOf === null ? {} : { editOf };

    if (encoded.byteLength <= FS_READ_MAX_TEXT_BYTES) {
        return transport.request('fs.write', { path, text, expectedMtime, ...edit });
    }

    if (encoded.byteLength > textWriteLimit(machineAnswers(transport.connection, 'fs.writeStart'))) {
        throw new TransportError('too-large', i18next.t('panels:file.edit.tooLargeToSave'));
    }

    const { uploadId } = await transport.request('fs.writeStart', { path, size: encoded.byteLength, expectedMtime, ...edit });

    await uploadPieces(transport, uploadId, encoded);

    return transport.request('fs.writeCommit', { uploadId });
}
