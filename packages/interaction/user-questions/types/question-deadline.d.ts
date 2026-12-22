import type { QuestionTimeoutEvent } from './types.ts';
/** A hold cancels expiry for every observer without ending the question. */
export declare class QuestionDeadline {
    private readonly expired;
    private readonly closed;
    private readonly held;
    private readonly expiresAt;
    private readonly timer;
    /** Cancellation of the answer request, independent of the caller's Turn. */
    readonly signal: AbortSignal;
    constructor(timeoutMs: number, expired: Error);
    /** Check the deadline even when the event loop has delayed the timer callback. */
    checkExpiry(): void;
    /**
     * Permanently disable expiry for a live request.
     * @returns Whether the request was still open.
     */
    hold(): boolean;
    /**
     * Report the current deadline without taking ownership of the timer.
     * @param signal - Observer lifetime.
     * @returns Remaining duration followed by a permanent hold, or only the hold on reconnect.
     */
    watch(signal: AbortSignal): AsyncGenerator<QuestionTimeoutEvent, void>;
    /**
     * End the request and its observers.
     * @param reason - Expiry, disposal, or completion of the answer request.
     */
    close(reason: Error): void;
}
