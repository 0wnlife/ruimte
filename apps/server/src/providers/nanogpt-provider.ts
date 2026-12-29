import {
    createChatCompletionsBackend,
    type ApprovalDecision,
    type BackendHost,
    type BackendLaunch,
    type ChatBackend,
    type TurnInput
} from '@adecore/agents/chat';
import { createApiChatProvider, type ChatProvider } from '@adecore/agents/providers';
import { errorText } from '../error-text.ts';
import { MACHINE_PLACES, type ChatPlaces } from './chat-places.ts';
import { NANOGPT_URL, type NanoGptService } from './nanogpt-service.ts';
import { ruimteApiTools } from './ruimte-api-tools.ts';

const NAME = 'NanoGPT';

/* A chat on NanoGPT's subscription API, its thread kept beside the key as `<session id>.json`, with Ruimte's tools beside the project's. */
function apiBackend(service: NanoGptService, request: NanoGptService['request']): (launch: BackendLaunch, host: BackendHost) => ChatBackend {
    return createChatCompletionsBackend({
        name: NAME,
        url: NANOGPT_URL,
        request,
        apiKey: () => service.apiKey,
        directory: () => service.directory,
        catalog: service.catalog,
        supportsTools: (model) => service.supportsTools(model),
        toolRounds: () => service.runLimits(),
        httpError: (status) => service.chatError(status),
        onUsage: (usage) => service.logUsage(usage),
        hostTools: (launch, host) => ruimteApiTools(launch, host),
        words: {
            noKey: 'Add a NanoGPT API key in Settings → Providers.',
            unknownModel: 'Refresh the NanoGPT subscription models in Settings.',
            disconnected: 'NanoGPT was disconnected in Settings.',
            failed: 'NanoGPT could not finish this turn. Check the connection and subscription settings.',
            approval: 'NanoGPT requests access to this project.'
        }
    });
}

/*
 * The chat's commands and file tools run in the daemon, so it works only for a project that runs on the machine. Asked as
 * it starts, at every turn, before each request, as each tool starts and before an approved one runs, since its project may
 * be bound to an environment while it runs.
 */
export function nanoGptBackend(service: NanoGptService, places: ChatPlaces = MACHINE_PLACES): (given: BackendLaunch, host: BackendHost) => ChatBackend {
    return (given, host) => {
        const { launch, check } = places.inDaemon(given);
        const refusal = (): string | null => {
            try {
                check();

                return null;
            } catch (e) {
                return `${NAME} ${errorText(e)}`;
            }
        };
        const require = (): void => {
            const reason = refusal();

            if (reason !== null) {
                throw new Error(reason);
            }
        };

        require();

        const backend = apiBackend(service, async (url, init) => {
            require();

            return service.request(url, init);
        })(launch, {
            ...host,
            onEvent: (event) => {
                // Said right before the tool runs, with nothing between, and a tool that could not be said does not run.
                if (event.type === 'tool.started') {
                    require();
                }
                host.onEvent(event);
            }
        });
        const sendTurn = backend.sendTurn.bind(backend);
        const respondApproval = backend.respondApproval.bind(backend);

        return Object.assign(backend, {
            sendTurn: (input: TurnInput): void => {
                const reason = refusal();

                if (reason === null) {
                    sendTurn(input);
                } else {
                    host.onEvent({ type: 'turn.done', state: 'error', costUsd: 0, error: reason });
                }
            },
            respondApproval: (requestId: string, decision: ApprovalDecision, message?: string): boolean => {
                const reason = decision === 'deny' ? null : refusal();

                return reason === null ? respondApproval(requestId, decision, message) : respondApproval(requestId, 'deny', reason);
            }
        });
    };
}

export function createNanoGptProvider(service: NanoGptService, places?: ChatPlaces): ChatProvider {
    return createApiChatProvider({
        kind: 'nanogpt',
        name: NAME,
        version: 'Subscription',
        service,
        createBackend: nanoGptBackend(service, places)
    });
}
