import type { Volatile } from '@deepseek-ai/cordis';
/** Public preset roster and selection configuration. */
export type { AgentPreset } from './types.ts';
/** Registry selection policy. */
export interface Config {
    /** Deployment default when the caller omits a preset. Without one, such a caller fails. */
    default?: string;
    /** User-selected default; edited through Settings. */
    selectedDefault: Volatile<string | undefined>;
}
