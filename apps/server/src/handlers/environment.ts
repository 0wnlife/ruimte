import { CodedError } from '@adecore/agents';
import type { Area } from '../area.ts';
import { bestEffort } from '../best-effort.ts';
import { ClientSinks } from '../client-sinks.ts';
import type { Environments } from '../environments/environments.ts';
import { LocationNotReady } from '../environments/location.ts';
import { controlState, type EnvironmentAction, type EnvironmentStatus, type EnvironmentTarget } from '../environments/provider.ts';
import { errorText } from '../error-text.ts';

interface EnvironmentDeps {
    environments: Environments;
    /* The folder of a project of this machine; null for one it does not know. */
    folderOf(projectId: string): string | null;
    /* The clients that have the project open, the only ones its environment's news reaches, as with `project.changed`. */
    holdersOf(projectId: string): string[];
}

/* Lists, binds, starts and stops the environments a project's terminals and agents run in (`src/environments`). */
export function environmentArea({ environments, folderOf, holdersOf }: EnvironmentDeps): Area {
    const sinks = new ClientSinks();

    environments.onChange((status) => {
        for (const clientId of holdersOf(status.projectId)) {
            sinks.to(clientId, { event: 'environment.changed', payload: status });
        }
    });

    const targetOf = (projectId: string): Omit<EnvironmentTarget, 'shares'> => {
        const folder = folderOf(projectId);

        if (folder === null) {
            throw new CodedError('project-not-found', `No project ${projectId} on this machine`);
        }

        return { projectId, folder };
    };

    return {
        name: 'environment',
        sources: [sinks],
        handlers: (dispatcher) => {
            dispatcher.register('environment.list', async ({ projectId }) => ({
                environments: environments.list(),
                // A project inside lives where it is, so nothing else fits it.
                fitting: projectId === undefined || environments.locationOf(projectId) !== null ? [] : await environments.detect(targetOf(projectId))
            }));
            // Any client may ask: opening a terminal makes an environment ready too, so status holds back nothing more.
            dispatcher.register('environment.status', async ({ projectId }) => {
                try {
                    return await environments.status(targetOf(projectId).projectId);
                } catch (e) {
                    throw e instanceof CodedError ? e : new CodedError('environment-not-found', errorText(e));
                }
            });
            // Only the owner: unbinding runs a project on the machine again, and a client elsewhere must not decide that.
            dispatcher.register(
                'environment.bind',
                async ({ projectId, environment }) => {
                    if (environments.locationOf(targetOf(projectId).projectId) !== null) {
                        throw new CodedError('environment-located', 'This project lives inside its environment, so it runs nowhere else');
                    }
                    try {
                        return await environments.bind(projectId, environment);
                    } catch (e) {
                        throw e instanceof CodedError ? e : new CodedError('environment-not-found', errorText(e));
                    }
                },
                { owner: true }
            );
            dispatcher.register('environment.control', ({ projectId, action }) => controlOf(boundOf(projectId), projectId, action), { owner: true });
            // Only the owner, as a control: a rebuild or a removal discards what is inside.
            dispatcher.register(
                'environment.manage',
                ({ projectId, environment, action }) => {
                    const bound = boundOf(projectId);

                    assertSame(bound, environment);

                    return controlOf(bound, projectId, action);
                },
                { owner: true }
            );
            // Only the owner: it runs an installer from the network inside, as the user programs run as there.
            dispatcher.register(
                'environment.install',
                ({ projectId, environment, kind }) => {
                    assertSame(boundOf(projectId), environment);

                    try {
                        return environments.install(projectId, kind);
                    } catch (e) {
                        throw e instanceof CodedError ? e : new CodedError('environment-not-ready', errorText(e));
                    }
                },
                { owner: true }
            );
            // Only the owner: it lists what runs on this machine, which a project inside is picked from.
            dispatcher.register(
                'environment.instances',
                async ({ environment }) => {
                    try {
                        return { instances: (await environments.instances(environment)).slice(0, 500) };
                    } catch (e) {
                        throw new CodedError('environment-not-found', errorText(e));
                    }
                },
                { owner: true }
            );
            // Only the owner: it shows the folders inside, as the folder picker on the machine does.
            dispatcher.register(
                'environment.browse',
                async ({ environment, instance, path }) => {
                    try {
                        return await environments.files.browse({ environment, instance }, path);
                    } catch (e) {
                        throw new CodedError(e instanceof LocationNotReady ? 'environment-not-ready' : 'environment-browse-failed', errorText(e));
                    }
                },
                { owner: true }
            );
        },
        stop: [{ phase: 'halt', label: 'Ending the relays into environments', run: () => environments.dispose() }]
    };

    function boundOf(projectId: string): string {
        const environment = environments.bindingOf(targetOf(projectId).projectId);

        if (environment === null) {
            throw new CodedError('environment-not-bound', 'This project runs on the machine, in no environment');
        }

        return environment;
    }

    // Another client may have bound the project elsewhere while the person read the question.
    function assertSame(bound: string, asked: string): void {
        if (bound !== asked) {
            throw new CodedError('environment-changed', `This project runs in ${bound} now, no longer in ${asked}`);
        }
    }

    function controlOf(environment: string, projectId: string, action: EnvironmentAction): EnvironmentStatus {
        // Answered here, since the request answers before the control runs and could not take a refusal back.
        if (!environments.serves(projectId)) {
            throw new CodedError('environment-not-running', 'The extension of this environment is not running');
        }
        if ((action === 'rebuild' || action === 'remove') && !environments.offers(projectId, action)) {
            throw new CodedError('environment-action-unsupported', `This environment cannot ${action === 'rebuild' ? 'be rebuilt' : 'be removed'} from Ruimte`);
        }
        if (environments.isControlling(projectId)) {
            throw new CodedError('environment-busy', 'The environment is already starting or stopping');
        }
        // Its end comes as `environment.changed`: a start may build an image for longer than a request waits.
        void bestEffort(`Environment ${action}`, environments.control(projectId, action));

        const location = environments.locationOf(projectId);

        return {
            projectId,
            environment,
            state: controlState(action),
            ready: false,
            busy: true,
            ...(location === null ? {} : { location: { ...location } })
        };
    }
}
