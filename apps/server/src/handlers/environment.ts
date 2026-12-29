import { CodedError } from '@adecore/agents';
import type { Area } from '../area.ts';
import { isOwner } from '../auth/access.ts';
import { bestEffort } from '../best-effort.ts';
import { ClientSinks } from '../client-sinks.ts';
import { copiesOf } from '../environments/copies-list.ts';
import type { Environments } from '../environments/environments.ts';
import type { EnvironmentAction, EnvironmentStatus, EnvironmentTarget } from '../environments/provider.ts';
import type { SharedSet } from '../environments/shared-set.ts';
import { errorText } from '../error-text.ts';

interface EnvironmentDeps {
    environments: Environments;
    /* What a person has copied into them. */
    shared: SharedSet;
    /* The folder of a project of this machine; null for one it does not know. */
    folderOf(projectId: string): string | null;
    /* The clients that have the project open, the only ones its environment's news reaches, as with `project.changed`. */
    holdersOf(projectId: string): string[];
}

/* A status as a client may read it: a notice names what of the owner's list went inside or not, and only the owner reads that list. */
function statusFor(status: EnvironmentStatus, owner: boolean): EnvironmentStatus {
    const { notice: _notice, ...others } = status;

    return owner ? status : others;
}

/* Lists, binds, starts and stops the environments a project's terminals and agents run in (`src/environments`). */
export function environmentArea({ environments, shared, folderOf, holdersOf }: EnvironmentDeps): Area {
    const sinks = new ClientSinks();
    const owners = new Set<string>();

    environments.onChange((status) => {
        for (const clientId of holdersOf(status.projectId)) {
            sinks.to(clientId, { event: 'environment.changed', payload: statusFor(status, owners.has(clientId)) });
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
        opened: (clientId, access) => {
            if (isOwner(access)) {
                owners.add(clientId);
            }
        },
        closed: (clientId) => {
            owners.delete(clientId);
        },
        handlers: (dispatcher) => {
            dispatcher.register('environment.list', async ({ projectId }) => ({
                environments: environments.list(),
                fitting: await environments.detect(targetOf(projectId))
            }));
            // Any client may ask: opening a terminal makes an environment ready too, so status holds back nothing more.
            dispatcher.register('environment.status', async ({ projectId }, client) =>
                statusFor(await environments.status(targetOf(projectId).projectId), isOwner(client.access))
            );
            // Only the owner: unbinding runs a project on the machine again, and a client elsewhere must not decide that.
            dispatcher.register(
                'environment.bind',
                async ({ projectId, environment }) => {
                    try {
                        return await environments.bind(targetOf(projectId).projectId, environment);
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

                    return environments.install(projectId, kind);
                },
                { owner: true }
            );
            // Only the owner, reading it too: it says which keys and sign-ins go inside. No agent, peer or extension has a way in.
            dispatcher.register('environment.copies', ({ projectId }) => copiesOf(shared, scopeOf(projectId)), { owner: true });
            dispatcher.register(
                'environment.setCopy',
                ({ projectId, id, on }) => {
                    shared.set(scopeOf(projectId), id, on);

                    return copiesOf(shared, projectId);
                },
                { owner: true }
            );
            dispatcher.register(
                'environment.addCopy',
                async ({ projectId, path }) => {
                    await shared.add(scopeOf(projectId), path);

                    return await copiesOf(shared, projectId);
                },
                { owner: true }
            );
            dispatcher.register(
                'environment.removeCopy',
                ({ projectId, id }) => {
                    shared.remove(scopeOf(projectId), id);

                    return copiesOf(shared, projectId);
                },
                { owner: true }
            );
        },
        stop: [{ phase: 'halt', label: 'Ending the relays into environments', run: () => environments.dispose() }]
    };

    // A project this machine knows, or the machine's own list.
    function scopeOf(projectId: string | null): string | null {
        return projectId === null ? null : targetOf(projectId).projectId;
    }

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

        return environments.controllingStatus(projectId, environment, action);
    }
}
