import { messageOf } from '@adecore/ui';
import type { EnvironmentCopies, FromMachine } from '@ruimte/contracts';
import i18next from 'i18next';
import { useEffect, useState } from 'react';
import { LOCAL_ENDPOINT_ID } from '@/state/endpoints';
import { hasLocalMachine } from '@/state/local-machine';
import { transportFor } from '@/transport';
import type { Transport } from '@/transport-api/transport';
import { useMachineAnswers } from '@/transport/features';

export type Copies = FromMachine<EnvironmentCopies>;
export type Copy = Copies['items'][number];

/* Only the app on the machine itself reads or changes what is copied, since the list names where sign-ins and keys are. */
export function useCopiesOffered(): boolean {
    const answers = useMachineAnswers(LOCAL_ENDPOINT_ID, 'environment.copies');

    return hasLocalMachine() && answers;
}

function link(): Transport {
    const transport = transportFor(LOCAL_ENDPOINT_ID);

    if (transport === null) {
        throw new Error(i18next.t('settings:agents.copies.unreachable'));
    }

    return transport;
}

export interface CopiesState {
    copies: Copies | null;
    error: string | null;
    busy: boolean;
    set(id: string, on: boolean): Promise<boolean>;
    add(path: string): Promise<boolean>;
    remove(id: string): Promise<boolean>;
}

/* The list of the machine, or of one project for `projectId`. Read once, as it is drawn: key what uses it on the project. */
export function useCopies(projectId: string | null): CopiesState {
    const [copies, setCopies] = useState<Copies | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        let left = false;
        const read = async (): Promise<void> => {
            try {
                const listed = await link().request('environment.copies', { projectId });

                if (!left) {
                    setCopies(listed);
                }
            } catch (e) {
                if (!left) {
                    setError(messageOf(e));
                }
            }
        };

        void read();

        return () => {
            left = true;
        };
    }, [projectId]);

    // Every change answers the list as it is afterwards, so what is on screen is never a guess.
    const change = async (request: () => Promise<Copies>): Promise<boolean> => {
        setBusy(true);
        setError(null);

        const changed = await request().then(
            (listed) => {
                setCopies(listed);
                return true;
            },
            (e: unknown) => {
                setError(messageOf(e));
                return false;
            }
        );

        setBusy(false);

        return changed;
    };

    return {
        copies,
        error,
        busy,
        set: (id, on) => change(async () => link().request('environment.setCopy', { projectId, id, on })),
        add: (path) => change(async () => link().request('environment.addCopy', { projectId, path })),
        remove: (id) => change(async () => link().request('environment.removeCopy', { projectId, id }))
    };
}
