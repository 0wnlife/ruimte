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
