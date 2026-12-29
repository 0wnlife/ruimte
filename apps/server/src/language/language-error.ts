import { CodedError } from '@adecore/agents';
import { LANGUAGE_ERROR_CODES, type LanguageErrorCode } from '@ruimte/contracts';

/* A refusal of the language side with the code a client reads. */
export class LanguageError extends CodedError<LanguageErrorCode> {}

/* Whether nobody could be asked, so the question has no answer yet. */
export function isUnavailable(error: unknown): boolean {
    return error instanceof LanguageError && error.code === LANGUAGE_ERROR_CODES.unavailable;
}
