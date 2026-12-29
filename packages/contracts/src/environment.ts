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
    actions: z.array(EnvironmentManageActionSchema).max(8).optional(),
    // Whether its provider lists instances a project can live in (`environment.instances`). Absent from an older machine.
    instances: z.boolean().optional()
});
export type EnvironmentInfo = z.infer<typeof EnvironmentInfoSchema>;

// How long the reason of a state may be; a machine keeps the end of a longer one, where a failed command says why.
export const MAX_ENVIRONMENT_DETAIL = 4000;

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

// One running copy of an environment a provider lists (`instances`), such as a container: what a project can live in.
const InstanceIdSchema = z.string().min(1).max(512);

/* An instance of an environment, which a project living in it names together with its path inside. */
export const EnvironmentPlaceSchema = z.object({ environment: EnvironmentIdSchema, instance: InstanceIdSchema });
export type EnvironmentPlace = z.infer<typeof EnvironmentPlaceSchema>;

export const EnvironmentInstanceSchema = z.object({
    id: InstanceIdSchema,
    title: z.string().max(256),
    detail: z.string().max(2000).optional()
});
export type EnvironmentInstance = z.infer<typeof EnvironmentInstanceSchema>;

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
    // The instance a project lives in; absent for a project on the machine, bound or not.
    location: EnvironmentPlaceSchema.optional(),
    // The agent accounts are inside as a copy, so a rebuild or a removal takes the conversations the CLIs keep there. In every state, as last seen.
    accountsCopied: z.boolean().optional()
});
export type EnvironmentStatus = z.infer<typeof EnvironmentStatusSchema>;

// Without a project (a machine since `environment.browse`), every environment, with none fitting.
const EnvironmentListPayloadSchema = z.object({ projectId: ProjectIdSchema.optional() });

export const EnvironmentListResultSchema = z.object({
    environments: z.array(EnvironmentInfoSchema).max(200),
    // The ones that say they fit this project, to offer first.
    fitting: z.array(EnvironmentIdSchema).max(200)
});

export const EnvironmentBindPayloadSchema = z.object({ projectId: ProjectIdSchema, environment: EnvironmentIdSchema.nullable() });
const ProjectPayloadSchema = z.object({ projectId: ProjectIdSchema });
export const EnvironmentControlPayloadSchema = z.object({ projectId: ProjectIdSchema, action: z.enum(['start', 'stop', 'restart']) });
// `environment` is the one the person was asked about, so an answer given late never reaches another one bound since.
export const EnvironmentManagePayloadSchema = z.object({ projectId: ProjectIdSchema, environment: EnvironmentIdSchema, action: EnvironmentManageActionSchema });
export const EnvironmentInstallPayloadSchema = z.object({ projectId: ProjectIdSchema, environment: EnvironmentIdSchema, kind: CliKindSchema });

export const EnvironmentInstancesPayloadSchema = z.object({ environment: EnvironmentIdSchema });
export const EnvironmentInstancesResultSchema = z.object({
    instances: z.array(EnvironmentInstanceSchema).max(500)
});
export type EnvironmentInstancesResult = z.infer<typeof EnvironmentInstancesResultSchema>;

export const EnvironmentBrowsePayloadSchema = z.object({
    environment: EnvironmentIdSchema,
    instance: InstanceIdSchema,
    // A POSIX path inside; empty for the instance's home folder.
    path: z.string().max(4096)
});
export const EnvironmentBrowseResultSchema = z.object({
    // The folder listed, absolute inside.
    path: z.string().min(1).max(4096),
    // Null at the root.
    parent: z.string().max(4096).nullable(),
    folders: z.array(z.object({ name: z.string().max(1024), path: z.string().max(4096) })).max(5000),
    // Whether the folder holds more folders than the list.
    truncated: z.boolean()
});
export type EnvironmentBrowseResult = z.infer<typeof EnvironmentBrowseResultSchema>;

export const ENVIRONMENT_REQUEST_SCHEMAS = {
    'environment.list': { payload: EnvironmentListPayloadSchema, result: EnvironmentListResultSchema },
    'environment.status': { payload: ProjectPayloadSchema, result: EnvironmentStatusSchema },
    // A person's choice; terminals and agents that already run stay where they are.
    'environment.bind': { payload: EnvironmentBindPayloadSchema, result: EnvironmentStatusSchema },
    // Answers at once with `starting` or `stopping`; how it ends comes as `environment.changed`, since a start may build an image first.
    'environment.control': { payload: EnvironmentControlPayloadSchema, result: EnvironmentStatusSchema },
    // Rebuilds the environment from its configuration, or removes what its start created, only where its provider lists
    // the action, and refuses with `environment-changed` once the project is bound to another. Answers at once with `starting` or `stopping`, as `environment.control` does; the end comes as `environment.changed`.
    'environment.manage': { payload: EnvironmentManagePayloadSchema, result: EnvironmentStatusSchema },
    // Installs an agent CLI inside a ready environment with the CLI's own installer, refusing as `environment.manage` does. Answers at once with `install`
    // set; how it ends comes as `environment.changed`.
    'environment.install': { payload: EnvironmentInstallPayloadSchema, result: EnvironmentStatusSchema },
    // Owner only: the instances of an environment whose provider lists them, for a project to live in. Empty for one that does not.
    'environment.instances': { payload: EnvironmentInstancesPayloadSchema, result: EnvironmentInstancesResultSchema },
    // Owner only: the folders inside an instance, for a folder picker; never files. The instance must be ready.
    'environment.browse': { payload: EnvironmentBrowsePayloadSchema, result: EnvironmentBrowseResultSchema }
} as const;

export const ENVIRONMENT_EVENT_SCHEMAS = {
    // To the clients that hold the project, whenever its environment changes state.
    'environment.changed': EnvironmentStatusSchema
} as const;
