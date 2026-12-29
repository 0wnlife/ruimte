import { z } from 'zod';

/*
 * Where a project's terminals and agents run: on the machine, or in an environment an extension defines
 * (`defineEnvironment`), such as a container. A person binds a project to one on this machine; the binding is
 * the machine's own and never in `project.json`.
 */
const ProjectIdSchema = z.string().min(1).max(256);
const EnvironmentIdSchema = z.string().min(1).max(256);

export const EnvironmentStateSchema = z.enum(['stopped', 'starting', 'running', 'stopping', 'failed', 'unknown']);
export type EnvironmentState = z.infer<typeof EnvironmentStateSchema>;

// What a person may ask of an environment beyond starting and stopping it, when its provider can (`environment.manage`).
export const EnvironmentManageActionSchema = z.enum(['rebuild', 'remove']);
export type EnvironmentManageAction = z.infer<typeof EnvironmentManageActionSchema>;

export const EnvironmentInfoSchema = z.object({
    // `<extension>/<id>`.
    id: EnvironmentIdSchema,
    title: z.string().max(256),
    description: z.string().max(2000),
    // Absent from a machine before `environment.manage`, which offers neither.
    actions: z.array(EnvironmentManageActionSchema).max(8).optional()
});
export type EnvironmentInfo = z.infer<typeof EnvironmentInfoSchema>;

// How long the reason of a state may be; a machine keeps the end of a longer one, where a failed command says why.
export const MAX_ENVIRONMENT_DETAIL = 4000;

export const MAX_ENVIRONMENT_PATH = 4096;
export const MAX_WORKTREES_INSIDE = 200;

const CliKindSchema = z.string().min(1).max(64);

// An agent CLI as a ready environment has it inside.
export const EnvironmentCliSchema = z.object({
    kind: CliKindSchema,
    title: z.string().max(256),
    installed: z.boolean(),
    // Whether Ruimte knows how to install it there (`environment.install`).
    installable: z.boolean()
});
export type EnvironmentCli = z.infer<typeof EnvironmentCliSchema>;

// An install of a CLI inside, while it runs or once it failed; a finished one shows only as `installed`.
export const EnvironmentInstallSchema = z.object({
    kind: CliKindSchema,
    state: z.enum(['installing', 'failed']),
    detail: z.string().max(MAX_ENVIRONMENT_DETAIL).optional()
});
export type EnvironmentInstall = z.infer<typeof EnvironmentInstallSchema>;

export const EnvironmentStatusSchema = z.object({
    projectId: ProjectIdSchema,
    // Null while the project runs on the machine.
    environment: EnvironmentIdSchema.nullable(),
    state: EnvironmentStateSchema,
    // Whether a terminal or agent started now runs inside: running, with Ruimte's way in and hooks in place.
    ready: z.boolean(),
    // A start or stop Ruimte runs is under way, which refuses another one until it ended.
    busy: z.boolean().optional(),
    detail: z.string().max(MAX_ENVIRONMENT_DETAIL).optional(),
    // Only while ready: which CLIs are inside.
    clis: z.array(EnvironmentCliSchema).max(64).optional(),
    install: EnvironmentInstallSchema.optional(),
    // The agent accounts are inside as a copy, so a rebuild or a removal takes the conversations the CLIs keep there. In every state, as last seen.
    accountsCopied: z.boolean().optional(),
    // The worktrees that exist only inside, which a rebuild or a removal takes. In every state, as git last listed them.
    worktreesInside: z.array(z.string().max(MAX_ENVIRONMENT_PATH)).max(MAX_WORKTREES_INSIDE).optional(),
    // Why the machine refuses a rebuild or a removal now: work inside would be lost, or that cannot be checked. Only for who asked with `worktrees`.
    discardRefused: z.string().max(MAX_ENVIRONMENT_DETAIL).optional()
});
export type EnvironmentStatus = z.infer<typeof EnvironmentStatusSchema>;

const ProjectPayloadSchema = z.object({ projectId: ProjectIdSchema });

export const EnvironmentStatusPayloadSchema = z.object({
    projectId: ProjectIdSchema,
    // For a person about to rebuild or remove the environment: names the worktrees of every project in it, and says whether that is refused now.
    worktrees: z.boolean().optional()
});

export const EnvironmentListResultSchema = z.object({
    environments: z.array(EnvironmentInfoSchema).max(200),
    // The ones that say they fit this project, to offer first.
    fitting: z.array(EnvironmentIdSchema).max(200)
});

export const EnvironmentBindPayloadSchema = z.object({ projectId: ProjectIdSchema, environment: EnvironmentIdSchema.nullable() });
export const EnvironmentControlPayloadSchema = z.object({ projectId: ProjectIdSchema, action: z.enum(['start', 'stop', 'restart']) });
// `environment` is the one the person was asked about, so an answer given late never reaches another one bound since.
export const EnvironmentManagePayloadSchema = z.object({ projectId: ProjectIdSchema, environment: EnvironmentIdSchema, action: EnvironmentManageActionSchema });
export const EnvironmentInstallPayloadSchema = z.object({ projectId: ProjectIdSchema, environment: EnvironmentIdSchema, kind: CliKindSchema });

export const ENVIRONMENT_REQUEST_SCHEMAS = {
    'environment.list': { payload: ProjectPayloadSchema, result: EnvironmentListResultSchema },
    'environment.status': { payload: EnvironmentStatusPayloadSchema, result: EnvironmentStatusSchema },
    // A person's choice; terminals and agents that already run stay where they are.
    'environment.bind': { payload: EnvironmentBindPayloadSchema, result: EnvironmentStatusSchema },
    // Answers at once with `starting` or `stopping`; how it ends comes as `environment.changed`, since a start may build an image first.
    'environment.control': { payload: EnvironmentControlPayloadSchema, result: EnvironmentStatusSchema },
    // Rebuilds the environment from its configuration, or removes what its start created, only where its provider lists
    // the action, and refuses with `environment-changed` once the project is bound to another, with `environment-holds-work` while work inside would be lost and with
    // `environment-unchecked` when that cannot be told. Answers at once with `starting` or `stopping`, as `environment.control` does; the end comes as `environment.changed`.
    'environment.manage': { payload: EnvironmentManagePayloadSchema, result: EnvironmentStatusSchema },
    // Installs an agent CLI inside a ready environment with the CLI's own installer, refusing as `environment.manage` does. Answers at once with `install`
    // set; how it ends comes as `environment.changed`.
    'environment.install': { payload: EnvironmentInstallPayloadSchema, result: EnvironmentStatusSchema }
} as const;

export const ENVIRONMENT_EVENT_SCHEMAS = {
    // To the clients that hold the project, whenever its environment changes state.
    'environment.changed': EnvironmentStatusSchema
} as const;
