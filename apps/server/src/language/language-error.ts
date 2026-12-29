import { CodedError } from '@adecore/agents';
import type { LanguageErrorCode } from '@ruimte/contracts';

/* A refusal of the language side with the code a client reads. */
export class LanguageError extends CodedError<LanguageErrorCode> {}
