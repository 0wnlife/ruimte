import { IconButton } from '@adecore/ui';
import { useTranslation } from 'react-i18next';
import { useFolderInRepo } from '@/controllers/git-repos';
import { useGitStatus } from '@/controllers/git-watch';
import { panelLabel, type PanelEntry } from '@/shell/panels';
import { useEndpointId } from '@/state/current-endpoint';
import { isThisMachine } from '@/state/local-machine';
import { useProject } from '@/state/project';
import { useUi } from '@/state/ui';

interface PanelButtonProps {
    entry: PanelEntry;
    active: boolean;
    tooltipSide: 'left' | 'right';
}

/* A toggle in a rail: it opens its panel and closes it again, since the panel's header has no close button of its own. */
export function PanelButton({ entry, active, tooltipSide }: PanelButtonProps) {
    const { t } = useTranslation('shell');
    const changes = useChanges(entry.kind === 'git');
    const dirty = changes > 0;
    const badge = entry.badge?.() ?? null;

    return (
        <IconButton
            icon={entry.icon}
            label={dirty ? t('panel.gitChanges', { count: changes }) : panelLabel(entry)}
            tooltipSide={tooltipSide}
            active={active}
            className={dirty || badge !== null ? 'relative' : undefined}
            onClick={() => useUi.getState().togglePanel(entry.kind)}
        >
            {badge !== null && (
                <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-xs text-accent-text"
                >
                    {badge}
                </span>
            )}
            {/* Gray as the unsaved dot is: it says there is something to commit, not that something is wrong. */}
            {dirty && <span aria-hidden="true" className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-text-faint" />}
        </IconButton>
    );
}

/* The changes in the project folder's own checkout, which is what the panel shows first; it shares the watch the git and files panels hold. */
function useChanges(enabled: boolean): number {
    const folder = useProject((s) => s.current?.folder ?? null);
    const endpointId = useEndpointId();
    // Only a checkout of this machine is watched for the dot: a project elsewhere would hold a watch on that machine all the while.
    const candidate = enabled && isThisMachine(endpointId) ? folder : null;
    const repo = useFolderInRepo(candidate);

    return useGitStatus(repo ? candidate : null)?.files.length ?? 0;
}
