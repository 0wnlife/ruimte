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

export const EnvironmentInfoSchema = z.object({
    // `<extension>/<id>`.
    id: EnvironmentIdSchema,
    title: z.string().max(256),
    description: z.string().max(2000)
});
export type EnvironmentInfo = z.infer<typeof EnvironmentInfoSchema>;

// How long the reason of a state may be; a machine keeps the end of a longer one, where a failed command says why.
export const MAX_ENVIRONMENT_DETAIL = 4000;

export const EnvironmentStatusSchema = z.object({
    projectId: ProjectIdSchema,
    // Null while the project runs on the machine.
    environment: EnvironmentIdSchema.nullable(),
    state: EnvironmentStateSchema,
    // Whether a terminal or agent started now runs inside: running, with Ruimte's way in and hooks in place.
    ready: z.boolean(),
    // A start or stop Ruimte runs is under way, which refuses another one until it ended.
    busy: z.boolean().optional(),
    detail: z.string().max(MAX_ENVIRONMENT_DETAIL).optional()
});
export type EnvironmentStatus = z.infer<typeof EnvironmentStatusSchema>;

const ProjectPayloadSchema = z.object({ projectId: ProjectIdSchema });

export const EnvironmentListResultSchema = z.object({
    environments: z.array(EnvironmentInfoSchema).max(200),
    // The ones that say they fit this project, to offer first.
    fitting: z.array(EnvironmentIdSchema).max(200)
});

export const EnvironmentBindPayloadSchema = z.object({ projectId: ProjectIdSchema, environment: EnvironmentIdSchema.nullable() });
export const EnvironmentControlPayloadSchema = z.object({ projectId: ProjectIdSchema, action: z.enum(['start', 'stop', 'restart']) });

export const ENVIRONMENT_REQUEST_SCHEMAS = {
    'environment.list': { payload: ProjectPayloadSchema, result: EnvironmentListResultSchema },
    'environment.status': { payload: ProjectPayloadSchema, result: EnvironmentStatusSchema },
    // A person's choice; terminals and agents that already run stay where they are.
    'environment.bind': { payload: EnvironmentBindPayloadSchema, result: EnvironmentStatusSchema },
    // Answers at once with `starting` or `stopping`; how it ends comes as `environment.changed`, since a start may build an image first.
    'environment.control': { payload: EnvironmentControlPayloadSchema, result: EnvironmentStatusSchema }
} as const;

export const ENVIRONMENT_EVENT_SCHEMAS = {
    // To the clients that hold the project, whenever its environment changes state.
    'environment.changed': EnvironmentStatusSchema
} as const;
