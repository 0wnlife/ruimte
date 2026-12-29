import { useCopiesOffered } from '@/environments/copies';
import { CopiesList } from '@/environments/CopiesList';

/* What this computer's machine copies into every environment, in the settings. */
export function CopiesSection() {
    return useCopiesOffered() ? <CopiesList projectId={null} /> : null;
}
