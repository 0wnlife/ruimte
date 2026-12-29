import {
    LspSession,
    type CreatedFile,
    type DeletedFile,
    type FileOperation,
    type FileOperationFilter,
    type LspSessionOptions,
    type LspTransport,
    type RenamedFile
} from '@adecore/lsp';
import { insideFilterTakes, insideTakes, insideWatches, NO_FILE } from './inside-glob.ts';
import type { ServerPatterns } from './server.ts';

type Session = InstanceType<typeof LspSession>;
type AskedDocument = Parameters<Session['providerOptions']>[1];

/* The document a question is about, while it is asked. */
interface Asked {
    path: string | null;
}

/*
 * The filter of a document as the session of the library reads it, whose own match makes an expression of the pattern. This
 * one is matched before the library gets to: it reads as having no pattern where the pattern takes the document asked about,
 * and as one no file has where it does not. Like every accessor of a class it is not in what is sent to a client.
 */
class JudgedFilter {
    readonly language?: string;
    readonly scheme?: string;
    readonly #pattern: string;
    readonly #asked: Asked;

    constructor({ language, scheme, pattern }: { language?: string; scheme?: string; pattern: string }, asked: Asked) {
        Object.assign(this, language === undefined ? {} : { language }, scheme === undefined ? {} : { scheme });
        this.#pattern = pattern;
        this.#asked = asked;
    }

    get pattern(): string | undefined {
        const { path } = this.#asked;

        return path !== null && insideFilterTakes(this, this.#pattern, path) ? undefined : NO_FILE;
    }
}

type Fields = Record<string, unknown>;

/* A copy with every filter of a document that has a pattern judged here; the lists were held to their shape as they came in. */
function judged(value: unknown, asked: Asked): unknown {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return value;
    }

    return Object.fromEntries(
        Object.entries(value).map(([name, member]) => [
            name,
            name === 'documentSelector' && Array.isArray(member)
                ? member.map((filter: Fields) =>
                      typeof filter.pattern === 'string' ? new JudgedFilter({ ...filter, pattern: filter.pattern }, asked) : filter
                  )
                : judged(member, asked)
        ])
    );
}

function judgedMessage(message: unknown, asked: Asked): unknown {
    const { method, params, result } = message as { method?: string; params?: { registrations: Fields[] }; result?: Fields };

    if (method === 'client/registerCapability') {
        return { ...(message as Fields), params: { registrations: params!.registrations.map((registration) => judged(registration, asked)) } };
    }

    return typeof result?.capabilities === 'object'
        ? { ...(message as Fields), result: { ...result, capabilities: judged(result.capabilities, asked) } }
        : message;
}

/*
 * A session with a server inside: every pattern that server gives is matched by `inside-glob.ts`, and the library, which
 * makes a regular expression of one, never gets to see it.
 */
export class InsideSession extends LspSession {
    private readonly asked: Asked;

    constructor(transport: LspTransport, options: LspSessionOptions) {
        const asked: Asked = { path: null };

        super({ ...bound(transport), onMessage: (listener) => transport.onMessage((message) => listener(judgedMessage(message, asked))) }, options);
        this.asked = asked;
    }

    override providerOptions(method: string, document?: AskedDocument): ReturnType<Session['providerOptions']> {
        this.asked.path = document === undefined ? null : decodeURIComponent(new URL(document.uri).pathname);

        try {
            return super.providerOptions(method, document);
        } finally {
            this.asked.path = null;
        }
    }

    /* Every file, since the methods below already kept what the filters take. */
    override fileOperationFilters(operation: FileOperation): FileOperationFilter[] {
        return super.fileOperationFilters(operation).length === 0 ? [] : [{ pattern: { glob: '**' } }];
    }

    override willRenameFiles(files: readonly RenamedFile[], options?: Parameters<Session['willRenameFiles']>[1]): ReturnType<Session['willRenameFiles']> {
        return super.willRenameFiles(this.renamed('willRename', files), options);
    }

    override didRenameFiles(files: readonly RenamedFile[]): Promise<void> {
        return super.didRenameFiles(this.renamed('didRename', files));
    }

    override willCreateFiles(files: readonly CreatedFile[], options?: Parameters<Session['willCreateFiles']>[1]): ReturnType<Session['willCreateFiles']> {
        return super.willCreateFiles(this.taken('willCreate', files), options);
    }

    override didCreateFiles(files: readonly CreatedFile[]): Promise<void> {
        return super.didCreateFiles(this.taken('didCreate', files));
    }

    override willDeleteFiles(files: readonly DeletedFile[], options?: Parameters<Session['willDeleteFiles']>[1]): ReturnType<Session['willDeleteFiles']> {
        return super.willDeleteFiles(this.taken('willDelete', files), options);
    }

    override didDeleteFiles(files: readonly DeletedFile[]): Promise<void> {
        return super.didDeleteFiles(this.taken('didDelete', files));
    }

    private taken<File extends CreatedFile | DeletedFile>(operation: FileOperation, files: readonly File[]): File[] {
        const filters = super.fileOperationFilters(operation);

        return files.filter((file) => insideTakes(filters, file.uri, file.directory));
    }

    private renamed(operation: FileOperation, files: readonly RenamedFile[]): RenamedFile[] {
        const filters = super.fileOperationFilters(operation);

        return files.filter((file) => insideTakes(filters, file.oldUri, file.directory));
    }
}

/* For a server that runs inside an environment, whose patterns whatever runs there can choose. */
export const INSIDE_PATTERNS: ServerPatterns = {
    session: (transport, options) => new InsideSession(transport, options),
    watches: insideWatches
};

/* The methods of a transport on their own, since one may be a class. */
function bound(transport: LspTransport): Omit<LspTransport, 'onMessage'> {
    return {
        send: (message) => transport.send(message),
        onClose: (listener) => transport.onClose(listener),
        close: () => transport.close()
    };
}
