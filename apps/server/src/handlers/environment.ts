import { CodedError } from '@adecore/agents';
import type { EnvironmentManageAction } from '@ruimte/contracts';
import type { Area } from '../area.ts';
import { bestEffort } from '../best-effort.ts';
import { ClientSinks } from '../client-sinks.ts';
import type { Environments } from '../environments/environments.ts';
import type { EnvironmentAction, EnvironmentStatus, EnvironmentTarget } from '../environments/provider.ts';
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
                fitting: await environments.detect(targetOf(projectId))
            }));
            // Any client may ask: opening a terminal makes an environment ready too, so status holds back nothing more.
            dispatcher.register('environment.status', async ({ projectId, worktrees }) => {
                const project = targetOf(projectId).projectId;

                return worktrees === true ? await environments.beforeDiscard(project) : await environments.status(project);
            });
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
            dispatcher.register(
                'environment.control',
                ({ projectId, action }) => {
                    const bound = boundOf(projectId);

                    assertControllable(projectId);

                    return answerFor(projectId, bound, action, environments.control(projectId, action));
                },
                { owner: true }
            );
            // Only the owner, as a control: a rebuild or a removal discards what is inside. Refused while that holds work, whoever asks and however the question was answered.
            dispatcher.register(
                'environment.manage',
                async ({ projectId, environment, action }) => {
                    assertManageable(projectId, environment, action);

                    const checked = await environments.checkDiscard(projectId);

                    // The check took a while, in which another client may have come first.
                    assertManageable(projectId, environment, action);

                    return answerFor(projectId, environment, action, environments.discard(checked, action));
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

    // Answered before the control runs, since the request answers at once and could not take a refusal back.
    function assertControllable(projectId: string): void {
        if (!environments.serves(projectId)) {
            throw new CodedError('environment-not-running', 'The extension of this environment is not running');
        }
        if (environments.isControlling(projectId)) {
            throw new CodedError('environment-busy', 'The environment is already starting or stopping');
        }
    }

    function assertManageable(projectId: string, environment: string, action: EnvironmentManageAction): void {
        assertSame(boundOf(projectId), environment);
        assertControllable(projectId);
        if (!environments.offers(projectId, action)) {
            throw new CodedError('environment-action-unsupported', `This environment cannot ${action === 'rebuild' ? 'be rebuilt' : 'be removed'} from Ruimte`);
        }
    }

    /* What a control under way answers. Its end comes as `environment.changed`: a start may build an image for longer than a request waits. */
    function answerFor(projectId: string, environment: string, action: EnvironmentAction, running: Promise<EnvironmentStatus>): EnvironmentStatus {
        void bestEffort(`Environment ${action}`, running);

        return environments.controllingStatus(projectId, environment, action);
    }
}
