/*
 * The file patterns a language server inside may have this machine match. The daemon matches every changed file against each
 * of them with a regular expression, on the one thread everything else runs on, so a server decides neither how many there are
 * nor how long one takes.
 */

const MAX_PATTERNS = 5_000;
const MAX_LENGTH = 1_000;
// The wildcards a match may have to try against each other. A server asks for `folder/**/src/**/*.test.*` at the most, which is four.
const MAX_WILDCARDS = 5;

/* A pattern no path matches. */
const NOTHING = '';
const PATTERN_KEYS: ReadonlySet<string> = new Set(['glob', 'globPattern', 'pattern']);

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* The most wildcards on one way through a pattern: those of a group are the most any of its alternatives has. */
export function wildcardsIn(pattern: string): number {
    // Per open group, the count before it, the most of the alternatives so far and the count of the one being read.
    const groups: { before: number; most: number }[] = [];
    let count = 0;

    for (const [part] of pattern.matchAll(/\*+|[{},]/g)) {
        const group = groups.at(-1);

        if (part.startsWith('*')) {
            count++;
        } else if (part === '{') {
            groups.push({ before: count, most: 0 });
            count = 0;
        } else if (group !== undefined) {
            group.most = Math.max(group.most, count);
            count = 0;
            if (part === '}') {
                groups.pop();
                count = group.before + group.most;
            }
        }
    }

    // A group that never closes counts whole.
    return groups.reduce((sum, { before, most }) => sum + before + most, count);
}

/* What a server registers, held to what this machine is willing to match. */
export class WatchBounds {
    private readonly dropped: (line: string) => void;
    /* How many patterns each registration that stands has. */
    private readonly counts = new Map<unknown, number>();

    constructor(dropped: (line: string) => void) {
        this.dropped = dropped;
    }

    /* A message with the patterns it registers bounded; any other message as it is. */
    bounded<Message>(message: Message): Message {
        if (!isFields(message)) {
            return message;
        }
        if (message.method === 'client/registerCapability' && isFields(message.params) && Array.isArray(message.params.registrations)) {
            const registrations = message.params.registrations.filter((registration) => this.takes(registration));

            return { ...message, params: { ...message.params, registrations: this.walk(registrations) } };
        }
        // The protocol spells the field this way.
        if (message.method === 'client/unregisterCapability' && isFields(message.params) && Array.isArray(message.params.unregisterations)) {
            for (const registration of message.params.unregisterations) {
                this.counts.delete(isFields(registration) ? registration.id : undefined);
            }
        }
        if (isFields(message.result) && isFields(message.result.capabilities)) {
            return { ...message, result: { ...message.result, capabilities: this.walk(message.result.capabilities) } };
        }

        return message;
    }

    /* Whether the patterns of a registration still fit beside those that stand. */
    private takes(registration: unknown): boolean {
        if (!isFields(registration)) {
            return true;
        }

        const count = countPatterns(registration);
        const others = [...this.counts].reduce((sum, [id, known]) => (id === registration.id ? sum : sum + known), 0);

        if (count > 0 && others + count > MAX_PATTERNS) {
            this.dropped(`Left out what it registered for ${String(registration.method)}: more than ${MAX_PATTERNS} file patterns`);

            return false;
        }
        this.counts.set(registration.id, count);

        return true;
    }

    private walk(value: unknown, key = ''): unknown {
        if (typeof value === 'string') {
            return PATTERN_KEYS.has(key) ? this.pattern(value) : value;
        }
        if (Array.isArray(value)) {
            return value.map((item) => this.walk(item, key));
        }

        return isFields(value) ? Object.fromEntries(Object.entries(value).map(([name, member]) => [name, this.walk(member, name)])) : value;
    }

    private pattern(pattern: string): string {
        if (pattern.length > MAX_LENGTH) {
            this.dropped(`Left out a file pattern of ${pattern.length} characters, more than ${MAX_LENGTH}`);

            return NOTHING;
        }

        // Any number of folders twice in a row is any number of folders.
        const plain = pattern.replace(/(?:\*{2,}\/)+/g, '**/');

        if (wildcardsIn(plain) > MAX_WILDCARDS) {
            this.dropped(`Left out the file pattern ${plain}: more than ${MAX_WILDCARDS} wildcards`);

            return NOTHING;
        }

        return plain;
    }
}

function countPatterns(value: unknown, key = ''): number {
    if (typeof value === 'string') {
        return PATTERN_KEYS.has(key) ? 1 : 0;
    }
    if (Array.isArray(value)) {
        return value.reduce<number>((sum, item) => sum + countPatterns(item, key), 0);
    }

    return isFields(value) ? Object.entries(value).reduce((sum, [name, member]) => sum + countPatterns(member, name), 0) : 0;
}
