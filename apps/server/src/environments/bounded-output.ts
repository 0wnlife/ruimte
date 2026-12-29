import { MAX_ENVIRONMENT_DETAIL, MAX_ENVIRONMENT_NOTICE } from '@ruimte/contracts';

/* The end of a reason, where a failed build or command says why, within what the wire carries. */
export function shortDetail(detail: string): string {
    return detail.length <= MAX_ENVIRONMENT_DETAIL ? detail : `...${detail.slice(3 - MAX_ENVIRONMENT_DETAIL)}`;
}

/* The start of a notice, whose first lines say what it is about; null for one that says nothing. */
export function shortNotice(notice: string | undefined): string | null {
    const said = notice?.trim() ?? '';

    return said === '' ? null : said.length <= MAX_ENVIRONMENT_NOTICE ? said : `${said.slice(0, MAX_ENVIRONMENT_NOTICE - 3)}...`;
}

/* The whole of a stream as text; throws once it passes `limit` bytes, since what a program inside writes is not the machine's to trust. */
export async function wholeUpTo(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;

    for await (const chunk of stream) {
        size += chunk.byteLength;
        if (size > limit) {
            throw new Error(`wrote more than ${limit} bytes`);
        }
        text += decoder.decode(chunk, { stream: true });
    }

    return text + decoder.decode();
}

/* The last `limit` characters of a stream, which is read to its end, so its writer never waits on a full pipe. */
export async function lastOf(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
    const decoder = new TextDecoder();
    let text = '';

    for await (const chunk of stream) {
        text = (text + decoder.decode(chunk, { stream: true })).slice(-limit);
    }

    return text;
}
