import {
    ActionRefusal,
    type ActionCall,
    type ActionControlResult,
    type ActionInput,
    type ActionName,
    type ActionOutput,
    type ActionRegistry,
    type ActionResult
} from '@ruimte/actions';
import { loadClientActionRegistry, loadedClientActionRegistry } from '@/action-port/client-action-loader';
import { placeInFront, placesOnPage, settledPlace } from '@/state/places';
import type { WorkspaceStores } from '@/state/workspace-stores';

export const PERSON_ACTION_CALL: ActionCall<void> = {
    actor: { kind: 'person', id: 'local-person' },
    context: undefined
};

interface PerformOptions {
    /* The person already answered the app's own dialog before this runs, so the action's question is theirs to answer. */
    confirmed?: boolean;
    /* The project it is about, for a caller that knows; without one it is the project in front as the call is made. */
    place?: WorkspaceStores;
}

/*
 * Runs an action as the person at this window. Throws the refusal with the machine's own code, so a
 * surface that says how it went can tell a diverged branch from a failure. Once the registry is loaded the
 * action starts in the same turn, so a gesture that shows a view has shown it when the call returns.
 */
export async function perform<Name extends ActionName>(name: Name, input: ActionInput<Name>, options: PerformOptions = {}): Promise<ActionOutput<Name>> {
    const place = settledPlace(options.place ?? placeInFront());

    return performIn((loadedClientActionRegistry() ?? (await loadClientActionRegistry()))(place), name, input, options);
}

/* The registry builds out of every feature, so it loads with the workspace, or with the first action before that, and not with the start screen. */
export async function clientRegistry(place: WorkspaceStores = placeInFront()): Promise<ActionRegistry<void>> {
    return (loadedClientActionRegistry() ?? (await loadClientActionRegistry()))(settledPlace(place));
}

/* A confirmation or an undo belongs to the registry that asked for it or offered it, so each project on this page is asked for the token. */
async function answeredByIssuer<Result extends ActionControlResult | ActionResult>(
    ask: (actions: ActionRegistry<void>) => Promise<Result>,
    unknown: string
): Promise<Result> {
    const isUnknown = (result: Result): boolean => result.status === 'failed' && result.error.code === unknown;
    const [own, ...guests] = placesOnPage();
    let result = await ask(await clientRegistry(own));

    for (const place of guests) {
        if (!isUnknown(result)) {
            break;
        }

        result = await ask(await clientRegistry(place));
    }

    return result;
}

export function answerConfirmation(token: string, approved: boolean, call: ActionCall<void>): Promise<ActionResult> {
    return answeredByIssuer((actions) => actions.confirm(token, approved, call), 'unknown-confirmation');
}

export function undoByToken(token: string, call: ActionCall<void>): Promise<ActionControlResult> {
    return answeredByIssuer((actions) => actions.undo(token, call), 'unknown-undo');
}

export async function performIn<Name extends ActionName>(
    actions: ActionRegistry<void>,
    name: Name,
    input: ActionInput<Name>,
    { confirmed = false }: PerformOptions = {}
): Promise<ActionOutput<Name>> {
    const asked = await actions.execute(name, input, PERSON_ACTION_CALL);
    if (asked.status === 'needs_confirmation' && !confirmed) {
        throw new ActionRefusal('confirmation-required', `“${name}” asked a person for a confirmation their own dialog should have given.`);
    }
    const result = asked.status === 'needs_confirmation' ? await actions.confirm(asked.confirmationToken, true, PERSON_ACTION_CALL) : asked;
    if (result.status === 'failed') {
        throw new ActionRefusal(result.error.code, result.error.message, result.error.details);
    }
    if (result.status === 'needs_confirmation') {
        throw new ActionRefusal('confirmation-loop', `“${name}” asked a second time.`);
    }
    return result.output as ActionOutput<Name>;
}

/* A person sees what happened on screen, so a surface that says nothing itself catches a refusal with this. */
export function ignoreRefusal(): null {
    return null;
}

export type CreatableViewKind = ActionInput<'view.create'>['kind'];
export type CreatableNodeKind = ActionInput<'node.create'>['kind'];

/* The id prefix of an operation a git run streams its progress under. */
export const GIT_OPERATION = 'git:';

export const VOICE_ACTION_CALL: ActionCall<void> = {
    actor: { kind: 'voice', id: 'voice-session' },
    context: undefined
};
