import { Button, Banner } from '@adecore/ui';
import { CircleAlert, GitBranch } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDiagram } from '@/state/diagram';
import { useDrawing } from '@/state/drawing';
import { ProjectStoresContext } from '@/state/front';
import { projectIdIn, usePlacesOnPage } from '@/state/places';
import { useProject } from '@/state/project';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { fireAndForget } from '@/transport-api/transport';
import { clientsOf } from '@/workspace/connections';

/* What was not saved in the projects on this page, each with a banner of its own, since the canvases of several may be on screen. */
export function ProjectBanner() {
    const places = usePlacesOnPage();

    return places.map((place, index) => (
        <ProjectStoresContext key={index === 0 ? 'window' : projectIdIn(place)} value={place}>
            <BannerOf place={place} named={places.length > 1} />
        </ProjectStoresContext>
    ));
}

// One banner slot a project: a conflict outranks a failed save, since only the conflict can lose edits.
function BannerOf({ place, named }: { place: WorkspaceStores; named: boolean }) {
    const { t } = useTranslation(['shell', 'common']);
    const [retrying, setRetrying] = useState(false);
    const name = useProject((s) => s.current?.name ?? '');
    const projectConflict = useProject((s) => s.conflict);
    const drawingConflict = useDrawing((s) => s.conflict);
    const diagramConflict = useDiagram((s) => s.conflict);
    const projectError = useProject((s) => s.error);
    const drawingError = useDrawing((s) => s.error);
    const diagramError = useDiagram((s) => s.error);
    const files = [
        { file: 'project', kind: 'projects', conflict: projectConflict, error: projectError },
        { file: 'drawing', kind: 'drawings', conflict: drawingConflict, error: drawingError },
        { file: 'diagram', kind: 'diagrams', conflict: diagramConflict, error: diagramError }
    ] as const;
    const shown = files.find((entry) => entry.conflict !== null) ?? files.find((entry) => entry.error !== null);
    if (!shown?.conflict && !shown?.error) {
        return null;
    }
    const { file, kind, conflict, error } = shown;
    const resolve = (choice: 'theirs' | 'mine'): void => void clientsOf(place)[kind].resolveConflict(choice);
    const retry = (): void => {
        setRetrying(true);
        void fireAndForget('client.flush', clientsOf(place)[kind].flush()).finally(() => setRetrying(false));
    };
    const told = (message: string): string => (named ? t('projectBanner.inProject', { project: name, message }) : message);
    return conflict ? (
        <Banner icon={GitBranch} tone="attention" message={told(t(`projectBanner.conflict.${file}`))}>
            <Button size="sm" onClick={() => resolve('theirs')}>
                {t('projectBanner.takeTheirs')}
            </Button>
            <Button size="sm" variant="primary" onClick={() => resolve('mine')}>
                {t('projectBanner.keepMine')}
            </Button>
        </Banner>
    ) : (
        <Banner icon={CircleAlert} tone="error" message={told(error ?? '')}>
            <Button size="sm" disabled={retrying} onClick={retry}>
                {t('common:action.retry')}
            </Button>
        </Banner>
    );
}
