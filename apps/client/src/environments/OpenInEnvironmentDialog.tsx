import { ChoiceCards, FormError, Icon, Input, messageOf, PromptDialog, ScrollArea, type Choice } from '@adecore/ui';
import type { EnvironmentInfo, EnvironmentInstance } from '@ruimte/contracts';
import { Box, Container, CornerLeftUp, Folder } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { browseInstance, insideEnvironments, listInstances, registerInside, startProjectInside, type InstanceRef } from '@/environments/actions';
import { openInEnvironmentDialog } from '@/environments/dialogs';
import { openFolderOn, openProject, projectSwitch } from '@/project/open';
import type { SwitchOutcome } from '@/project/project-switch';
import { TransportError } from '@/transport-api/transport';

type Loaded<T> = { kind: 'loading' } | { kind: 'failed'; reason: string } | { kind: 'done'; value: T };

/* One answer of the machine for the key it was asked with; a change of key shows loading until the new answer comes. */
function useAnswer<T>(key: string | null, ask: () => Promise<T>): Loaded<T> | null {
    const [answer, setAnswer] = useState<{ key: string; loaded: Loaded<T> } | null>(null);

    useEffect(() => {
        if (key === null) {
            return;
        }
        let current = true;
        ask().then(
            (value) => current && setAnswer({ key, loaded: { kind: 'done', value } }),
            (e: unknown) => current && setAnswer({ key, loaded: { kind: 'failed', reason: messageOf(e) } })
        );
        return () => {
            current = false;
        };
        // The key names everything `ask` reads, so a new closure with the same key asks nothing new.
        // oxlint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    if (key === null) {
        return null;
    }
    return answer !== null && answer.key === key ? answer.loaded : { kind: 'loading' };
}

function Notice({ loaded, loading }: { loaded: Loaded<unknown> | null; loading: string }) {
    if (loaded?.kind === 'loading') {
        return <p className="text-sm text-text-muted">{loading}</p>;
    }
    if (loaded?.kind === 'failed') {
        return <FormError>{loaded.reason}</FormError>;
    }
    return null;
}

/* The folders inside a running instance, one level at a time from its home folder; a folder clicked becomes the path. */
function InsideFolders({ endpointId, location, onPick }: { endpointId: string; location: InstanceRef; onPick(path: string): void }) {
    const { t } = useTranslation('shell');
    const [path, setPath] = useState('');
    const key = `${location.environment}\u0000${location.instance}\u0000${path}`;
    const listing = useAnswer(key, () => browseInstance(endpointId, location, path));
    const folders = listing?.kind === 'done' ? listing.value : null;
    const go = (next: string): void => {
        setPath(next);
        onPick(next);
    };

    return (
        <div className="flex flex-col gap-2">
            <Notice loaded={listing} loading={t('environment.inside.loadingFolders')} />
            <ScrollArea render={<ul />} className="max-h-56 overflow-hidden rounded-md border border-border" aria-label={t('environment.inside.folders')}>
                {folders?.parent != null && (
                    <li>
                        <button
                            type="button"
                            className="flex w-full items-center gap-2 px-2 py-1 text-left text-sm hover:bg-surface-raised"
                            onClick={() => go(folders.parent!)}
                        >
                            <Icon icon={CornerLeftUp} size={14} /> {t('environment.inside.up')}
                        </button>
                    </li>
                )}
                {(folders?.folders ?? []).map((folder) => (
                    <li key={folder.path}>
                        <button
                            type="button"
                            className="flex w-full items-center gap-2 px-2 py-1 text-left text-sm hover:bg-surface-raised"
                            onClick={() => go(folder.path)}
                        >
                            <Icon icon={Folder} size={14} /> <span className="truncate">{folder.name}</span>
                        </button>
                    </li>
                ))}
                {folders !== null && folders.folders.length === 0 && <li className="px-2 py-1 text-sm text-text-muted">{t('environment.inside.noFolders')}</li>}
            </ScrollArea>
            {folders?.truncated === true && <p className="text-xs text-text-muted">{t('environment.inside.truncated')}</p>}
        </div>
    );
}

/* Where a project inside an instance is looked for first, as a dev container mounts its workspace. */
function defaultPathOf(instance: EnvironmentInstance): string {
    const name = instance.title.trim().replace(/[\s/\\]+/g, '-');
    return name === '' ? '/workspaces' : `/workspaces/${name}`;
}

/* Whether an instance runs, told by listing its home folder: one that is not ready is never started to look. */
async function runs(endpointId: string, location: InstanceRef): Promise<boolean> {
    try {
        await browseInstance(endpointId, location, '');
        return true;
    } catch (e) {
        if (e instanceof TransportError && e.code === 'environment-not-ready') {
            return false;
        }
        throw e;
    }
}

function OpenInEnvironment({ endpointId }: { endpointId: string }) {
    const { t } = useTranslation('shell');
    const environments = useAnswer<EnvironmentInfo[]>(endpointId, () => insideEnvironments(endpointId));
    const [picked, setPicked] = useState<string | null>(null);
    const listed = environments?.kind === 'done' ? environments.value : [];
    // One environment needs no choice.
    const environment = picked ?? (listed.length === 1 ? listed[0]!.id : null);
    const instances = useAnswer<EnvironmentInstance[]>(environment, () => listInstances(endpointId, environment!));
    const [instanceId, setInstanceId] = useState<{ environment: string; id: string } | null>(null);
    const instance =
        instances?.kind === 'done' && instanceId !== null && instanceId.environment === environment
            ? (instances.value.find((each) => each.id === instanceId.id) ?? null)
            : null;
    const location = environment !== null && instance !== null ? { environment, instance: instance.id } : null;
    const locationKey = location === null ? null : `${location.environment}\u0000${location.instance}`;
    const running = useAnswer<boolean>(locationKey, () => runs(endpointId, location!));
    // The path typed or picked for this instance; until then, where a dev container keeps its workspace.
    const [typed, setTyped] = useState<{ key: string; path: string } | null>(null);
    const path = locationKey === null || instance === null ? '' : typed !== null && typed.key === locationKey ? typed.path : defaultPathOf(instance);
    const setPath = (next: string): void => {
        if (locationKey !== null) {
            setTyped({ key: locationKey, path: next });
        }
    };
    const stopped = running?.kind === 'done' && !running.value;

    const environmentChoices: Choice<string>[] = listed.map((each) => ({ value: each.id, title: each.title, description: each.description, icon: Container }));
    const instanceChoices: Choice<string>[] =
        instances?.kind === 'done' ? instances.value.map((each) => ({ value: each.id, title: each.title, description: each.detail ?? '', icon: Box })) : [];

    const throwIfFailed = (outcome: SwitchOutcome): void => {
        if (outcome === 'failed') {
            const state = projectSwitch.state;
            throw new Error(state.kind === 'failed' ? state.reason : t('environment.inside.openFailed'));
        }
    };

    const confirm = async (): Promise<void> => {
        if (location === null || instance === null || running?.kind !== 'done') {
            return;
        }
        const place = { ...location, title: instance.title };
        if (running.value) {
            throwIfFailed(await openFolderOn(endpointId, path, false, place));
        } else {
            // A stopped instance is started for the project at the typed path, which the machine knows by its id first.
            const summary = await registerInside(endpointId, place, path);
            await startProjectInside(endpointId, summary.projectId);
            throwIfFailed(await openProject(endpointId, summary.projectId));
        }
        openInEnvironmentDialog.set(null);
    };

    return (
        <PromptDialog
            open
            title={t('environment.inside.title')}
            titleIcon={Container}
            description={t('environment.inside.description')}
            confirmLabel={stopped ? t('environment.inside.startAndOpen') : t('environment.inside.open')}
            confirmBusyLabel={stopped ? t('environment.inside.starting') : t('environment.inside.opening')}
            confirmDisabled={running?.kind !== 'done' || !path.startsWith('/')}
            fallbackMessage={t('environment.inside.openFailed')}
            onConfirm={confirm}
            onOpenChange={(open) => !open && openInEnvironmentDialog.set(null)}
        >
            <div className="mt-4 flex flex-col gap-4">
                <Notice loaded={environments} loading={t('environment.loading')} />
                {environments?.kind === 'done' && listed.length === 0 && <p className="text-sm text-text-muted">{t('environment.inside.none')}</p>}
                {listed.length > 1 && (
                    <ChoiceCards
                        label={t('environment.inside.environment')}
                        orientation="vertical"
                        choices={environmentChoices}
                        value={environment ?? ''}
                        onValueChange={(next) => setPicked(next)}
                    />
                )}
                {environment !== null && (
                    <>
                        <Notice loaded={instances} loading={t('environment.inside.loadingInstances')} />
                        {instances?.kind === 'done' && instances.value.length === 0 && (
                            <p className="text-sm text-text-muted">{t('environment.inside.noInstances')}</p>
                        )}
                        {instanceChoices.length > 0 && (
                            <ChoiceCards
                                label={t('environment.inside.instance')}
                                orientation="vertical"
                                choices={instanceChoices}
                                value={instance?.id ?? ''}
                                onValueChange={(next) => setInstanceId({ environment, id: next })}
                            />
                        )}
                    </>
                )}
                {location !== null && (
                    <div className="flex flex-col gap-2">
                        <Notice loaded={running} loading={t('environment.inside.checking')} />
                        {stopped && <p className="text-sm text-text-muted">{t('environment.inside.notRunning')}</p>}
                        <Input mono aria-label={t('environment.inside.folder')} value={path} spellCheck={false} onChange={(e) => setPath(e.target.value)} />
                        {running?.kind === 'done' && running.value && (
                            <InsideFolders key={locationKey} endpointId={endpointId} location={location} onPick={setPath} />
                        )}
                    </div>
                )}
            </div>
        </PromptDialog>
    );
}

/* "Open in environment": a project whose folder exists only inside an instance of an environment, picked there. */
export function OpenInEnvironmentDialog() {
    const endpointId = openInEnvironmentDialog.useRequest()?.endpointId ?? null;
    return endpointId === null ? null : <OpenInEnvironment key={endpointId} endpointId={endpointId} />;
}
