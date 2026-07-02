/**
 * Backend factory.
 *
 * `'claude'` is wired to `ClaudeBackend` (a thin adapter over the existing
 * `agent/src/claude.ts` driver). `'codex'` is recognized but not implemented
 * yet (PR4).
 */
import { KNOWN_BACKEND_TYPES } from './types.js';
import { ClaudeBackend } from './claude.js';
export * from './types.js';
export { ClaudeBackend } from './claude.js';
export class UnknownBackendError extends Error {
    constructor(type) {
        super(`Unknown backend type: "${type}". Known types: ${KNOWN_BACKEND_TYPES.join(', ')}.`);
        this.name = 'UnknownBackendError';
    }
}
export class BackendNotImplementedError extends Error {
    constructor(type) {
        super(`Backend "${type}" is recognized but not yet implemented in this version.`);
        this.name = 'BackendNotImplementedError';
    }
}
/**
 * Validate that a string is a known BackendType.
 * Throws UnknownBackendError for unknown values.
 */
export function assertKnownBackendType(type) {
    if (!KNOWN_BACKEND_TYPES.includes(type)) {
        throw new UnknownBackendError(type);
    }
}
/**
 * Factory entry point. For recognized-but-not-yet-implemented backends
 * (currently: codex), throws BackendNotImplementedError. Throws
 * UnknownBackendError for unknown types.
 */
export function createBackend(type, _opts) {
    assertKnownBackendType(type);
    switch (type) {
        case 'claude':
            return new ClaudeBackend(_opts);
        case 'codex':
            throw new BackendNotImplementedError('codex');
        case 'copilot':
            throw new BackendNotImplementedError('copilot'); // CopilotBackend uses copilot.ts directly, not through AgentBackend
        default: {
            // exhaustiveness guard
            const _exhaustive = type;
            throw new UnknownBackendError(_exhaustive);
        }
    }
}
//# sourceMappingURL=index.js.map