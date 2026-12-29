import { ChatUiRefusal, type ChatUiHost, type ChatUiSource } from '@adecore/agents/chat';
import {
    GitFileSchema,
    GitFileStateSchema,
    GitLogResultSchema,
    GitOperationSchema,
    LaunchStateSchema,
    TaskSchema,
    type ChatInfo,
    type GitDiffResult,
    type GitFileState,
    type GitLogResult,
    type GitStatus,
    type LaunchStatus,
    type Task
} from '@ruimte/contracts';
import { z } from 'zod';
import { checkCwd } from '../agent-calls/project-paths.ts';
import { UI_SOURCE_ARGS } from '../context/ui-source-args.ts';
import type { AgentDatabases, DatabasePlace } from '../database/agent-databases.ts';
import { ifInside } from '../disk/machine-start.ts';
import type { FileChangeOptions } from '../git/diff.ts';
import type { WorktreePlace } from '../git/worktree-place.ts';
import { UiSourceAccessSchema } from './ui-access.ts';
import { onUiDisk, uiDiskOf, type UiDisk, type UiDiskHost } from './ui-disk.ts';
import { readUiProjectDiff, resolveUiProjectLink } from './ui-links.ts';

interface UiLaunch {
    launchId: string;
    name: string;
    port: number | null;
    url: string | null;
    status: Pick<LaunchStatus, 'state' | 'exitCode'> | null;
}

/*
 * `fsOf` is the file system a project lives on (`ProjectStore.fsOf`): for one inside an environment the reads, the
 * worktrees and git below run there, never on the machine at the same path.
 */
export interface UiSourceHosts extends UiDiskHost {
    place(chatId: string): DatabasePlace | null;
    // `hidden` for an agent that works out of sight, with no node or view to open.
    node(id: string): { projectId: string; title: string; canvasId: string | null; hidden: boolean } | null;
    worktreePaths(folder: string): Promise<string[]>;
    /* The worktree a chat started in `cwd` works in, whose databases its blocks read. */
    worktreeAt(folder: string, cwd: string): Promise<WorktreePlace | null>;
    gitStatus(cwd: string): Promise<GitStatus>;
    gitLog(cwd: string, limit: number): Promise<GitLogResult>;
    // `path` is relative to the root of the checkout `root`.
    gitDiff(root: string, path: string, options: FileChangeOptions): Promise<Pick<GitDiffResult, 'diff' | 'omitted'>>;
    launches(projectId: string): Promise<UiLaunch[]>;
    tasks(chatId: string): Task[];
    databases(): Pick<AgentDatabases, 'captureUiAccess' | 'authorizeUiRead' | 'query'>;
}

// A busy checkout lists thousands of files, and a reading stops at 64 KB.
const UI_STATUS_FILES = 50;

const UiGitStatusSchema = z.object({
    repo: z.boolean(),
    operation: GitOperationSchema.optional(),
    branch: z.string().nullable(),
    detached: z.boolean(),
    upstream: z.string().nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    counts: z.record(GitFileStateSchema, z.number().int().nonnegative()),
    files: z.array(GitFileSchema.pick({ path: true, state: true, status: true })).max(UI_STATUS_FILES),
    truncated: z.boolean()
});

/* The status a UI block reads: the branch, the counts per state and the first files, with `truncated` once any are left out. */
function uiGitStatus(status: GitStatus): z.infer<typeof UiGitStatusSchema> {
    const count = (state: GitFileState) => status.files.filter((file) => file.state === state).length;
    return {
        repo: status.repo,
        ...(status.operation === undefined ? {} : { operation: status.operation }),
        branch: status.branch,
        detached: status.detached,
        upstream: status.upstream,
        ahead: status.ahead,
        behind: status.behind,
        counts: { staged: count('staged'), unstaged: count('unstaged'), untracked: count('untracked'), conflicted: count('conflicted') },
        files: status.files.slice(0, UI_STATUS_FILES).map(({ path, state, status: letter }) => ({ path, state, status: letter })),
        truncated: status.truncated || status.files.length > UI_STATUS_FILES
    };
}

/* Column names as row keys: a repeated name gets `_2`, `_3` and so on, so no column overwrites another. */
function uniqueNames(names: readonly string[]): string[] {
    const used = new Set<string>();
    return names.map((original) => {
        let name = original;
        for (let suffix = 2; used.has(name); suffix++) {
            name = `${original}_${suffix}`;
        }
        used.add(name);
        return name;
    });
}

export function ruimteUiSources(host: UiSourceHosts): ChatUiHost {
    const place = (info: ChatInfo): DatabasePlace => {
        const current = host.place(info.chatId);
        if (!current) {
            throw new ChatUiRefusal('access-unavailable', 'This chat is no longer in a project.');
        }
        return current;
    };
    const diskOf = (info: ChatInfo): UiDisk => uiDiskOf(host, place(info).projectId);
    // Every read runs with git on the project's own file system, so one inside an environment reads its repositories there.
    const onDisk = <T>(info: ChatInfo, work: (disk: UiDisk) => Promise<T>): Promise<T> => {
        const disk = diskOf(info);
        return onUiDisk(disk, () => work(disk));
    };
    // The folder the reply was written in, so a chat that moved since reads the file its agent read.
    const databasePlace = (info: ChatInfo, input: unknown): Promise<DatabasePlace> => {
        const current = place(info);
        return onDisk(info, async () => ({ ...current, worktree: await host.worktreeAt(current.folder, UiSourceAccessSchema.parse(input).cwd) }));
    };
    const authorize = async (info: ChatInfo, input: unknown) => {
        const access = UiSourceAccessSchema.parse(input);
        const current = place(info);
        if (current.projectId !== access.projectId || (await diskOf(info).real(current.folder)) !== access.folder) {
            throw new ChatUiRefusal('access-unavailable', 'This chat has moved to another project.');
        }
        return access;
    };
    const repository = async (info: ChatInfo, input: unknown, args: Record<string, unknown>) => {
        const access = await authorize(info, input);
        const disk = diskOf(info);
        const cwd = await checkCwd(place(info).folder, disk.path.resolve(access.cwd, String(args.repo)), host.worktreePaths, disk.fs);
        const real = await disk.real(cwd);
        if (!access.roots.some((root) => disk.within(root, real))) {
            throw new ChatUiRefusal('outside-project', 'This repository is outside the project the agent wrote this in.');
        }
        return cwd;
    };
    const authorizeOnly = (info: ChatInfo, input: unknown) =>
        onDisk(info, async () => {
            await authorize(info, input);
        });
    /*
     * Whatever authorize throws reads as not allowed, without the time of the last read. A repository that is gone
     * is no refusal, so it passes here and fails in the read, which `repository` checks again before anything is read.
     */
    const authorizeRepository = (info: ChatInfo, input: unknown, args: Record<string, unknown>) =>
        onDisk(info, async (disk) => {
            const access = await authorize(info, input);
            if ((await disk.realOrNull(disk.path.resolve(access.cwd, String(args.repo)))) === null) {
                return;
            }
            await repository(info, input, args);
        });
    const sources = {
        'git.status': {
            args: UI_SOURCE_ARGS['git.status'],
            result: UiGitStatusSchema,
            authorize: authorizeRepository,
            read: (info, args, _signal, access) => onDisk(info, async () => uiGitStatus(await host.gitStatus(await repository(info, access, args))))
        },
        'git.log': {
            args: UI_SOURCE_ARGS['git.log'],
            result: GitLogResultSchema,
            authorize: authorizeRepository,
            read: (info, args, _signal, access) => onDisk(info, async () => host.gitLog(await repository(info, access, args), Number(args.limit)))
        },
        'launch.status': {
            args: UI_SOURCE_ARGS['launch.status'],
            result: z.object({
                name: z.string(),
                launchId: z.string(),
                state: z.enum(['unstarted', ...LaunchStateSchema.options]),
                port: z.number().int().nullable(),
                url: z.string().nullable(),
                exitCode: z.number().int().nullable()
            }),
            authorize: authorizeOnly,
            read: async (info, args) => {
                const launches = await host.launches(place(info).projectId);
                const exact = launches.find((launch) => launch.launchId === args.name);
                const named = launches.filter((launch) => launch.name.toLowerCase() === String(args.name).toLowerCase());
                const launch = exact ?? (named.length === 1 ? named[0] : undefined);
                if (!launch) {
                    throw new ChatUiRefusal('no-unique-match', 'This project has no unique launch with that name.');
                }
                return {
                    name: launch.name,
                    launchId: launch.launchId,
                    state: launch.status?.state ?? 'unstarted',
                    port: launch.port,
                    url: launch.url,
                    exitCode: launch.status?.exitCode ?? null
                };
            }
        },
        'chat.tasks': {
            args: UI_SOURCE_ARGS['chat.tasks'],
            result: z.array(TaskSchema.pick({ id: true, childId: true, title: true, status: true, createdAt: true, settledAt: true })).max(100),
            authorize: authorizeOnly,
            read: async (info) =>
                host
                    .tasks(info.chatId)
                    .slice(-100)
                    .map(({ id, childId, title, status, createdAt, settledAt }) => ({ id, childId, title, status, createdAt, settledAt }))
        },
        'database.query': {
            args: UI_SOURCE_ARGS['database.query'],
            result: z.object({
                connection: z.string(),
                schema: z.string().nullable(),
                columns: z.array(z.string()),
                rows: z.array(z.record(z.string(), z.unknown())).max(100),
                hasMore: z.boolean(),
                elapsedMs: z.number()
            }),
            authorize: (info, input, args) =>
                onDisk(info, async () => {
                    const access = await authorize(info, input);
                    await host.databases().authorizeUiRead(await databasePlace(info, input), String(args.connection), access.databases);
                }),
            read: async (info, args, signal, input) => {
                const access = UiSourceAccessSchema.parse(input);
                const answer = await host.databases().query(await databasePlace(info, input), info.chatId, String(args.connection), String(args.sql), {
                    schema: args.schema as string | null,
                    limit: Number(args.limit),
                    signal,
                    uiAccess: access.databases
                });
                const columns = uniqueNames(answer.result.columns.map((column) => column.name));
                return {
                    connection: answer.connection,
                    schema: answer.schema,
                    columns,
                    rows: answer.result.rows.map((row) => Object.fromEntries(columns.map((key, index) => [key, row[index] ?? null]))),
                    hasMore: answer.result.hasMore,
                    elapsedMs: answer.result.elapsedMs
                };
            }
        }
    } satisfies Record<string, ChatUiSource>;
    const capturePlace = async (info: ChatInfo, current: DatabasePlace, disk: UiDisk) => {
        const [folder, cwd, trees] = await Promise.all([
            disk.real(current.folder),
            disk.real(info.cwd),
            host.worktreePaths(current.folder).catch(ifInside([]))
        ]);
        const roots = [folder, ...(await Promise.all(trees.map(disk.realOrNull))).filter((tree): tree is string => tree !== null)];
        if (!roots.some((root) => disk.within(root, cwd))) {
            throw new ChatUiRefusal('outside-project', "The agent's chat is outside its project.");
        }
        return { projectId: current.projectId, folder, cwd, roots };
    };
    return {
        sources,
        link: (info, access, target) => resolveUiProjectLink(host, info, access, target),
        diff: (info, access, request) => readUiProjectDiff(host, info, access, request),
        capture: async (info) => {
            const current = place(info);
            const [access, databases] = await Promise.all([
                onDisk(info, (disk) => capturePlace(info, current, disk)),
                host.databases().captureUiAccess(current)
            ]);
            return { ...access, databases };
        }
    };
}
