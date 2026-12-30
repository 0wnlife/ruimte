import { z } from 'zod';
import { ProjectFsError, type FsErrorCode } from '../disk/fs-error.ts';

/*
 * What the file guest (`guest.ts`) sends, each checked before anything is taken from it: the guest runs on the
 * environment's own `node` or `bun`, so an answer is as untrusted as any file in there.
 */

const FsErrorCodeSchema = z.enum([
    'not-found',
    'not-a-directory',
    'exists',
    'outside-root',
    'denied',
    'cross-device',
    'too-large',
    'not-started',
    'canceled',
    'timeout',
    'failed'
] satisfies FsErrorCode[]);

// A code of a guest that is not one it may answer with, `ended` included, still says that the call failed.
const RefusalSchema = z
    .object({ code: FsErrorCodeSchema.catch('failed'), message: z.string() })
    .transform(({ code, message }) => new ProjectFsError(code, message));

const bytes = z.base64().transform((text): Uint8Array => new Uint8Array(Buffer.from(text, 'base64')));

const FrameSchema = z.union([
    z.object({ ready: z.literal(true), platform: z.string() }).transform(({ platform }) => ({ kind: 'ready' as const, platform })),
    z.object({ a: z.int(), ok: z.literal(true), r: z.unknown() }).transform(({ a, r }) => ({ kind: 'answer' as const, id: a, result: r })),
    z.object({ a: z.int(), ok: z.literal(false), e: RefusalSchema }).transform(({ a, e }) => ({ kind: 'refusal' as const, id: a, error: e })),
    z.object({ o: z.int(), s: z.enum(['stdout', 'stderr']), d: bytes }).transform(({ o, s, d }) => ({ kind: 'output' as const, run: o, stream: s, chunk: d })),
    z.object({ w: z.int(), overflow: z.literal(true) }).transform(({ w }) => ({ kind: 'watch-overflow' as const, watch: w })),
    z.object({ w: z.int(), end: RefusalSchema }).transform(({ w, end }) => ({ kind: 'watch-end' as const, watch: w, error: end })),
    z
        .object({ w: z.int(), changes: z.array(z.object({ path: z.string(), kind: z.enum(['created', 'changed', 'removed']) })) })
        .transform(({ w, changes }) => ({ kind: 'watch-changes' as const, watch: w, changes }))
]);

export type GuestFrame = z.infer<typeof FrameSchema>;

/* A line as the frame it is, or null for one that is none, such as a banner the exec prints before the guest runs. */
export function guestFrameOf(line: string): GuestFrame | null {
    try {
        return FrameSchema.safeParse(JSON.parse(line)).data ?? null;
    } catch {
        return null;
    }
}

const kind = z.enum(['file', 'directory', 'symlink', 'other']);

/* What each operation answers. */
const StatSchema = z.object({
    kind,
    size: z.number().nonnegative(),
    mtimeMs: z.number(),
    mode: z.int().min(0).max(0o7777),
    identity: z.string().min(1)
});

export const RESULTS = {
    nothing: z.null(),
    accepted: z.boolean(),
    path: z.string().min(1),
    paths: z.array(z.string().min(1)),
    bytes,
    stat: StatSchema,
    listing: z.object({ entries: z.array(StatSchema.extend({ path: z.string(), name: z.string() })), truncated: z.boolean() }),
    names: z.object({ names: z.array(z.object({ name: z.string(), kind })), more: z.boolean() }),
    run: z.object({ code: z.int(), truncated: z.boolean() })
};
