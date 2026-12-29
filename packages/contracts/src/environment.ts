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
    // Whether it copies what is on in `environment.copies` beside the agent accounts.
    copiesHome: z.boolean().optional()
});
export type EnvironmentInfo = z.infer<typeof EnvironmentInfoSchema>;

// How long the reason of a state may be; a machine keeps the end of a longer one, where a failed command says why.
export const MAX_ENVIRONMENT_DETAIL = 4000;

// How long what an environment reports beside a state that is fine may be; a machine keeps the start of a longer one.
export const MAX_ENVIRONMENT_NOTICE = 2000;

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
    // Only while ready: what the environment wants the person to know all the same, such as what it could not copy. Only for the machine's owner.
    notice: z.string().max(MAX_ENVIRONMENT_NOTICE).optional(),
    // Only while ready: which CLIs are inside.
    clis: z.array(EnvironmentCliSchema).max(64).optional(),
    install: EnvironmentInstallSchema.optional(),
    // The agent accounts are inside as a copy, so a rebuild or a removal takes the conversations the CLIs keep there. In every state, as last seen.
    accountsCopied: z.boolean().optional()
});
export type EnvironmentStatus = z.infer<typeof EnvironmentStatusSchema>;

/*
 * What a person has copied into every environment at its start: the agent accounts and what of their home folder is on.
 * Only for the machine's owner, to read as to change, since it names where sign-ins and keys are.
 */
const CopyIdSchema = z.string().min(1).max(4200);
const CopyPathSchema = z.string().min(1).max(4096);
// How many notes an item has and how long the detail of one is; a machine leaves out what is past either.
export const MAX_ENVIRONMENT_COPY_NOTES = 200;
export const MAX_ENVIRONMENT_COPY_NOTE_DETAIL = 4096;

export const EnvironmentCopySchema = z.object({
    id: CopyIdSchema,
    // `accounts` for all of them and those still to come, `account`, `home` or `own`. No enum, as the group and the notes: a client passes over a word it does not know.
    kind: z.string().max(64),
    // Of a `home` item: `usual`, `tools`, `shell` or `cloud`.
    group: z.string().max(64).optional(),
    // The CLI of an account.
    title: z.string().max(256).optional(),
    paths: z.array(z.object({ path: CopyPathSchema, there: z.boolean() })).max(16),
    on: z.boolean(),
    // For a project: what the machine's list says.
    machine: z.boolean().optional(),
    // Added by the person where they look now, so it can be removed there.
    removable: z.boolean().optional(),
    // What a person should know of it as it is now, each with the program or path it is about. Of the settings, what will not
    // work inside: `helper`, `command` (no detail), `outside` or `absolute`. Why it stays out while it is on: `kept`, `written`
    // or `untold`. Of a path of their own in an item that is off, still copied: `within` there, `through` at that item.
    notes: z
        .array(z.object({ code: z.string().max(64), detail: z.string().max(MAX_ENVIRONMENT_COPY_NOTE_DETAIL) }))
        .max(MAX_ENVIRONMENT_COPY_NOTES)
        .optional()
});
export type EnvironmentCopy = z.infer<typeof EnvironmentCopySchema>;

export const EnvironmentCopiesSchema = z.object({
    items: z.array(EnvironmentCopySchema).max(1000),
    // Why nothing is copied: the machine cannot read its list.
    unreadable: z.string().max(4000).optional()
});
export type EnvironmentCopies = z.infer<typeof EnvironmentCopiesSchema>;

// Null for the machine's own list; a project's choice counts for that project alone.
const CopyScopeSchema = z.object({ projectId: ProjectIdSchema.nullable() });

const ProjectPayloadSchema = z.object({ projectId: ProjectIdSchema });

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
    // Each of these answers the list as it is afterwards. A change counts from the next start of an environment.
    'environment.copies': { payload: CopyScopeSchema, result: EnvironmentCopiesSchema },
    // `accounts` as the id is every account at once.
    'environment.setCopy': { payload: CopyScopeSchema.extend({ id: CopyIdSchema, on: z.boolean() }), result: EnvironmentCopiesSchema },
    'environment.addCopy': { payload: CopyScopeSchema.extend({ path: CopyPathSchema }), result: EnvironmentCopiesSchema },
    'environment.removeCopy': { payload: CopyScopeSchema.extend({ id: CopyIdSchema }), result: EnvironmentCopiesSchema }
} as const;

export const ENVIRONMENT_EVENT_SCHEMAS = {
    // To the clients that hold the project, whenever its environment changes state.
    'environment.changed': EnvironmentStatusSchema
} as const;
