import { createContext, useContext } from 'react';
import { openArtifact } from '@/output/open';
import { useEndpoints } from '@/state/endpoints';
import { usePressPlace } from '@/state/places';
import { useProject } from '@/state/project';

/* `versionId` null follows the newest version, as the Output view does; `shown` is the version the person clicked, `machineId` as in `openArtifact`. */
type OpenArtifact = (artifactId: string, title: string, versionId: string | null, shown: string, machineId?: string) => void;

/* A surface that shows Output itself, such as a routine's run, opens a version there rather than leaving for the Output view. */
export const ArtifactOpenerContext = createContext<OpenArtifact | null>(null);

export function useOpenArtifact(): OpenArtifact {
    const placeOfPress = usePressPlace();
    const opener = useContext(ArtifactOpenerContext);

    return opener ?? ((artifactId, title, versionId, _shown, machineId) => openArtifact(placeOfPress(), artifactId, title, versionId, machineId));
}

/* The machine to name when Output read from `endpointId` is opened, undefined for the machine of the window's project. */
export function useOutputMachineId(endpointId: string): string | undefined {
    const own = useProject((s) => s.currentEndpointId);
    const daemonId = useEndpoints((s) => s.endpoints.find((entry) => entry.id === endpointId)?.daemonId);

    return own === null || own === endpointId ? undefined : (daemonId ?? endpointId);
}
