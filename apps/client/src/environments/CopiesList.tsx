import { Button, FormError, IconButton, Input, Skeleton, Switch } from '@adecore/ui';
import { SettingsRow } from '@adecore/ui/settings';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCopies, type CopiesState, type Copy } from '@/environments/copies';
import { SettingsSection } from '@/machines/SettingsSection';

/* The tools' own names, which no language translates. */
const NAMES: Readonly<Record<string, string>> = {
    git: 'Git',
    gh: 'GitHub CLI',
    ssh: 'SSH',
    netrc: '.netrc',
    npm: 'npm',
    cargo: 'Cargo',
    composer: 'Composer',
    pip: 'pip',
    bunfig: 'Bun',
    docker: 'Docker',
    gnupg: 'GnuPG',
    vim: 'Vim',
    nvim: 'Neovim',
    tmux: 'tmux',
    zsh: 'zsh',
    bash: 'bash',
    profile: '.profile',
    aws: 'AWS',
    azure: 'Azure',
    gcloud: 'Google Cloud',
    kube: 'Kubernetes'
};

const GROUPS = ['usual', 'tools', 'shell', 'cloud'] as const;
type Group = (typeof GROUPS)[number];

const NOTES = ['helper', 'command', 'outside', 'absolute', 'kept', 'written', 'untold', 'within', 'through'] as const;

/* A group of a newer machine stands with the tools, which say nothing special. */
function groupOf(copy: Copy): Group {
    return GROUPS.find((group) => group === copy.group) ?? 'tools';
}

function CopyRow({ copy, state, projectId, first }: { copy: Copy; state: CopiesState; projectId: string | null; first?: boolean }) {
    const { t } = useTranslation('settings');
    const own = copy.kind === 'own';
    const there = copy.paths.filter((path) => path.there);
    const label =
        copy.kind === 'accounts' ? t('agents.copies.accounts.label') : own ? (copy.paths[0]?.path ?? copy.id) : (copy.title ?? NAMES[copy.id] ?? copy.id);
    // Two accounts of one CLI have one name, so their switches carry the folder as well.
    const name = copy.kind === 'account' ? `${label}, ${copy.paths[0]?.path ?? copy.id}` : label;
    const differs = projectId !== null && copy.machine !== undefined && copy.machine !== copy.on;
    const missing = there.length === 0 && copy.kind !== 'accounts';

    return (
        <SettingsRow
            searchId={first === true ? 'agents.copies' : undefined}
            label={own ? <span className="font-mono break-all">{label}</span> : label}
            description={copy.kind === 'accounts' ? t('agents.copies.accounts.description') : copy.id === 'ssh' ? t('agents.copies.sshWarning') : undefined}
            indent={copy.kind === 'account'}
            muted={missing}
            control={
                <div className="flex items-center gap-2">
                    {copy.removable === true && (
                        <IconButton
                            icon={Trash2}
                            label={t('agents.copies.remove', { path: label })}
                            disabled={state.busy}
                            onClick={() => void state.remove(copy.id)}
                        />
                    )}
                    <Switch checked={copy.on} disabled={state.busy} onCheckedChange={(on) => void state.set(copy.id, on)} label={name} />
                </div>
            }
        >
            <div className="flex flex-col gap-1 text-xs text-text-muted">
                {!own && there.length > 0 && (
                    <ul className="flex flex-col gap-0.5">
                        {there.map(({ path }) => (
                            <li key={path} className="font-mono break-all">
                                {path}
                            </li>
                        ))}
                    </ul>
                )}
                {missing && <p>{t('agents.copies.missing')}</p>}
                {differs && <p>{t(copy.on ? 'agents.copies.differs.added' : 'agents.copies.differs.left')}</p>}
                {copy.notes?.map((note) => {
                    const code = NOTES.find((known) => known === note.code);

                    return code === undefined ? null : (
                        <p key={`${note.code}:${note.detail}`} className="break-words">
                            {t(`agents.copies.notes.${code}`, { detail: note.detail })}
                        </p>
                    );
                })}
            </div>
        </SettingsRow>
    );
}

function AddCopy({ state }: { state: CopiesState }) {
    const { t } = useTranslation('settings');
    const [path, setPath] = useState('');
    const typed = path.trim();

    return (
        <form
            className="flex items-center gap-2 px-4.5 py-3"
            onSubmit={(e) => {
                e.preventDefault();

                if (typed !== '' && !state.busy) {
                    void state.add(typed).then((added) => {
                        if (added) {
                            setPath('');
                        }
                    });
                }
            }}
        >
            <Input
                mono
                className="min-w-0 grow"
                value={path}
                placeholder="~/.config/example"
                aria-label={t('agents.copies.own.path')}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setPath(e.target.value)}
            />
            <Button type="submit" variant="secondary" disabled={typed === '' || state.busy}>
                {t('agents.copies.own.add')}
            </Button>
        </form>
    );
}

/*
 * What goes into an environment as a copy, for the machine or for one project alone, with what a person should know before
 * turning something on. In settings it names the computer it is about.
 */
export function CopiesList({ projectId }: { projectId: string | null }) {
    const { t } = useTranslation('settings');
    const state = useCopies(projectId);
    const { copies, error } = state;
    const scope = projectId === null ? 'computer' : undefined;
    const title = projectId === null ? t('agents.copies.title') : undefined;
    const description = projectId === null ? t('agents.copies.description') : undefined;

    if (copies === null || copies.unreadable !== undefined) {
        return (
            <SettingsSection title={title} description={description} scope={scope}>
                <div className="px-4.5 py-3">
                    {copies?.unreadable !== undefined ? (
                        <FormError className="break-words">{copies.unreadable}</FormError>
                    ) : error !== null ? (
                        <FormError className="break-words">{error}</FormError>
                    ) : (
                        <Skeleton className="h-4 w-48" />
                    )}
                </div>
            </SettingsSection>
        );
    }

    const accounts = copies.items.filter((copy) => copy.kind === 'accounts' || copy.kind === 'account');
    const home = copies.items.filter((copy) => copy.kind === 'home');
    const own = copies.items.filter((copy) => copy.kind === 'own');
    const rows = (items: readonly Copy[], leads = false) =>
        items.map((copy, i) => <CopyRow key={copy.id} copy={copy} state={state} projectId={projectId} first={leads && i === 0} />);

    return (
        <>
            <SettingsSection title={title} description={description} scope={scope}>
                {rows([...accounts, ...home.filter((copy) => groupOf(copy) === 'usual')], projectId === null)}
            </SettingsSection>
            {error !== null && <FormError className="break-words">{error}</FormError>}
            <SettingsSection title={t('agents.copies.own.title')} description={t('agents.copies.own.description')}>
                {rows(own)}
                <AddCopy state={state} />
            </SettingsSection>
            {GROUPS.filter((group) => group !== 'usual').map((group) => {
                const items = home.filter((copy) => groupOf(copy) === group);

                return items.length === 0 ? null : (
                    <SettingsSection key={group} title={t(`agents.copies.groups.${group}.title`)} description={t(`agents.copies.groups.${group}.description`)}>
                        {rows(items)}
                    </SettingsSection>
                );
            })}
        </>
    );
}
