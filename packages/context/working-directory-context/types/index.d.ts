/**
 * Session directory validation and scoped working-directory context.
 * @module @deepseek-ai/dsh-working-directory-context
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
/** Cordis plugin name. */
export declare const name = "working-directory-context";
/** The prompt registry that carries the entry, and the owner of the directory it names. */
export declare const inject: string[];
/** Visibility of the directory in model requests. */
export interface Config {
    /** Keep the directory when optional runtime context is suppressed. Defaults to true. */
    required?: boolean;
}
/** Directory context settings for the Host or a preset. */
export declare const Config: z<Config>;
/**
 * Name the Session's directory or the selected execution host's directory when the model cannot switch hosts.
 * The Host validates the local directory through `ctx.workingDirectory.ensure` before assembly, which may commit
 * a recovery. It restores the literal entry after other listeners run, before optional context is suppressed.
 * @param ctx - plugin context. Disposing the validation listener fails an assembly in progress with
 *   `WorkingDirectoryError` `WORKING_DIRECTORY_UNAVAILABLE`.
 * @param config - a scoped `required: false` overrides visibility and leaves validation to the Host.
 */
export declare function apply(ctx: Context, config?: Config): void;
