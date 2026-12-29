import { NO_FILE } from './inside-glob.ts';

/*
 * What a language server inside may have standing here: the features, documents and files it registers for, at its start and
 * later. The daemon keeps all of it and works through it for every document and every changed file, on the one thread
 * everything else runs on, so the server decides neither how many there are nor how large they get. What one pattern costs is
 * bounded where it is matched (`inside-glob.ts`).
 */

const MAX_REGISTRATIONS = 2_000;
const MAX_PATTERNS = 5_000;
const MAX_PATTERN_LENGTH = 1_000;
/* The characters of everything that stands, as JSON. */
const MAX_SIZE = 4_000_000;

const PATTERN_KEYS: ReadonlySet<string> = new Set(['glob', 'globPattern', 'pattern']);
/* What the start of a server left standing, which no registration is called. */
const START = Symbol('start');

type Fields = Record<string, unknown>;

interface Weight {
    registrations: number;
    patterns: number;
    size: number;
}

function isFields(value: unknown): value is Fields {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* What a server registers, held to what this machine is willing to keep and match. */
export class RegistrationBounds {
    private readonly dropped: (line: string) => void;
    private readonly standing = new Map<unknown, Weight>();
    private readonly total: Weight = { registrations: 0, patterns: 0, size: 0 };

    constructor(dropped: (line: string) => void) {
        this.dropped = dropped;
    }

    /* A message with what it registers bounded, and what is no registration left out of it; any other message as it is. */
    bounded<Message>(message: Message): Message {
        if (!isFields(message)) {
            return message;
        }
        if (message.method === 'client/registerCapability') {
            const asked = isFields(message.params) && Array.isArray(message.params.registrations) ? message.params.registrations.filter(isFields) : [];
            const registrations = asked.filter((registration) => this.takes(registration.id, registration, 1));

            if (registrations.length < asked.length) {
                this.dropped(`Left out ${asked.length - registrations.length} of the ${asked.length} things it registered for: more than this machine keeps`);
            }

            return { ...message, params: { registrations: registrations.map((registration) => this.shaped(registration)) } };
        }
        if (message.method === 'client/unregisterCapability') {
            // The protocol spells the field this way.
            const gone = isFields(message.params) && Array.isArray(message.params.unregisterations) ? message.params.unregisterations.filter(isFields) : [];

            gone.forEach(({ id }) => this.leaves(id));

            return { ...message, params: { unregisterations: gone } };
        }
        if (isFields(message.result) && isFields(message.result.capabilities)) {
            const { capabilities } = message.result;

            if (this.takes(START, capabilities, 0)) {
                return { ...message, result: { ...message.result, capabilities: this.shaped(capabilities) } };
            }
            this.dropped('Left out everything it says it can do: more than this machine keeps');

            return { ...message, result: { ...message.result, capabilities: {} } };
        }

        return message;
    }

    /* Whether something fits beside what stands, the one it takes the place of not counted. */
    private takes(id: unknown, value: Fields, registrations: number): boolean {
        const { total } = this;
        const known = this.standing.get(id) ?? { registrations: 0, patterns: 0, size: 0 };
        const weight: Weight = { registrations, patterns: countPatterns(value), size: JSON.stringify(value).length };

        if (
            total.registrations - known.registrations + weight.registrations > MAX_REGISTRATIONS ||
            total.patterns - known.patterns + weight.patterns > MAX_PATTERNS ||
            total.size - known.size + weight.size > MAX_SIZE
        ) {
            return false;
        }
        this.leaves(id);
        this.standing.set(id, weight);
        this.add(weight, 1);

        return true;
    }

    private leaves(id: unknown): void {
        const known = this.standing.get(id);

        if (known !== undefined) {
            this.standing.delete(id);
            this.add(known, -1);
        }
    }

    private add({ registrations, patterns, size }: Weight, sign: 1 | -1): void {
        this.total.registrations += sign * registrations;
        this.total.patterns += sign * patterns;
        this.total.size += sign * size;
    }

    /* A copy in which every list of files is one a match can walk, and no pattern is longer than one may be. */
    private shaped(value: Fields): Fields {
        return Object.fromEntries(
            Object.entries(value).map(([name, member]) => {
                if (name === 'documentSelector' && member !== null) {
                    return [name, (Array.isArray(member) ? member : []).filter(isFields).map((filter) => this.filter(filter))];
                }
                if (name === 'watchers') {
                    return [name, (Array.isArray(member) ? member : []).filter(isWatcher).map((watcher) => this.watcher(watcher))];
                }
                if (name === 'filters') {
                    return [name, (Array.isArray(member) ? member : []).filter(isOperationFilter).map((filter) => this.operationFilter(filter))];
                }

                return [name, isFields(member) ? this.shaped(member) : member];
            })
        );
    }

    private filter(filter: Fields): Fields {
        return filter.pattern === undefined ? filter : { ...filter, pattern: typeof filter.pattern === 'string' ? this.pattern(filter.pattern) : NO_FILE };
    }

    private watcher(watcher: Watcher): Watcher {
        const { globPattern } = watcher;

        return {
            ...watcher,
            globPattern: typeof globPattern === 'string' ? this.pattern(globPattern) : { ...globPattern, pattern: this.pattern(globPattern.pattern) }
        };
    }

    private operationFilter(filter: OperationFilter): OperationFilter {
        return { ...filter, pattern: { ...filter.pattern, glob: this.pattern(filter.pattern.glob) } };
    }

    private pattern(pattern: string): string {
        if (pattern.length <= MAX_PATTERN_LENGTH) {
            return pattern;
        }
        this.dropped(`Left out a file pattern of ${pattern.length} characters, more than ${MAX_PATTERN_LENGTH}`);

        return NO_FILE;
    }
}

type Watcher = Fields & { globPattern: string | (Fields & { pattern: string }) };
type OperationFilter = Fields & { pattern: Fields & { glob: string } };

function isWatcher(value: unknown): value is Watcher {
    if (!isFields(value) || typeof value.globPattern === 'string') {
        return isFields(value);
    }

    const { globPattern } = value;

    return (
        isFields(globPattern) &&
        typeof globPattern.pattern === 'string' &&
        (typeof globPattern.baseUri === 'string' || (isFields(globPattern.baseUri) && typeof globPattern.baseUri.uri === 'string'))
    );
}

function isOperationFilter(value: unknown): value is OperationFilter {
    return isFields(value) && isFields(value.pattern) && typeof value.pattern.glob === 'string';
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
