/**
 * AgentRuntime — facade in front of the AgentBackend implementation.
 *
 * PR3 strategy: claude.ts stays unchanged. ClaudeBackend wraps it for the
 * AgentBackend interface (used by future Codex backend). connection.ts no
 * longer imports claude.ts directly — it goes through runtime.ts.
 *
 * The current runtime is a thin re-export of claude.ts's surface. Both the
 * legacy `ChatFile` type (from claude.ts) and the backend-neutral
 * `BackendFileAttachment` type are exported side-by-side; PR4+ will collapse
 * `ChatFile` into an alias once connection.ts stops referencing it. The
 * AgentBackend instance is constructed lazily on first import so that:
 *
 *   1) tests can `vi.mock('./claude.js', ...)` without forcing a backend
 *      construction order, and
 *   2) connection.ts can swap in a different backend (Codex) in PR4 by
 *      changing only this file — connection.ts stays untouched.
 *
 * Future evolution: replace the direct re-export shim with NormalizedEvent
 * subscription + outbound translation. As of PR3, claude.ts → ClaudeBackend
 * already round-trips frames losslessly via `process_output` raw fanout, so
 * the additional translation layer would be pure overhead. Adding Codex
 * (PR4) is the natural trigger to flip this from re-export to translate.
 *
 * NOTE (PR3 → PR4 boundary): connection.ts currently still imports the
 * legacy claude.ts surface through this file's re-exports and calls
 * `claudeHandleChat` etc. directly — it does NOT yet go through
 * `getBackend().startTurn(...)`. This is intentional for PR3: the
 * AgentBackend boundary is in place and contract-tested via mocked
 * unit tests (see test/agent/backends/contract-claude.test.ts), but
 * production code still uses the legacy path. PR4 will rewire connection.ts
 * to call `getBackend()` methods so the boundary is exercised end-to-end,
 * at which point the re-exports below can be removed.
 */
import { createBackend } from './backends/index.js';
// ── Backend type routing ──────────────────────────────────────────────────────
let currentBackendType = 'claude';
export function getBackendType() {
    return currentBackendType;
}
export function setBackendType(type) {
    currentBackendType = type;
}
export function isCopilotBackend() {
    return currentBackendType === 'copilot';
}
// ── Copilot re-exports (exposed for connection.ts routing) ────────────────────
export { addCopilotSendFn, handleCopilotChat, cancelCopilotExecution, listCopilotSessions, listCopilotSessionsPage, readCopilotSessionMessages, deleteCopilotSession, renameCopilotSession, listAllCopilotSessions, listAllCopilotSessionsPage, getCopilotConversation, getCopilotConversations, createCopilotPlaceholder, restartCopilotConversation, rebindCopilotConversation, cleanupAllCopilotConversations, copilotCapabilities, } from './copilot.js';
// ── Backend instance (singleton for this process) ───────────────────────────
let backendInstance = null;
/**
 * Get (or lazily construct) the runtime's backend. The backend type is
 * fixed at 'claude' for PR3; PR4 will add a config knob.
 */
export function getBackend() {
    if (!backendInstance) {
        backendInstance = createBackend('claude');
    }
    return backendInstance;
}
/** Test-only: reset the backend singleton between specs.
 *  Awaits shutdown() on the existing instance before nulling it out so the
 *  ClaudeBackend's addSendFn / addOnSessionStarted subscriptions are detached
 *  — otherwise stale instances keep receiving events and tests double-fire. */
export async function _resetBackendForTests() {
    if (backendInstance) {
        try {
            await backendInstance.shutdown();
        }
        catch { /* ignore */ }
    }
    backendInstance = null;
}
// ── Re-exports from claude.ts ────────────────────────────────────────────────
//
// During PR3, claude.ts remains the source of truth for the Claude driver.
// connection.ts imports these from runtime.ts so a future Codex backend can
// drop in without changing connection.ts.
export { handleChat, setSendFn, addSendFn, abort, abortAll, cancelExecution, handleUserAnswer, handleToolPermissionResponse, handleBtwQuestion, getConversation, getConversations, getIsCompacting, clearSessionId, evictByClaudeSessionId, rebindConversation, addOutputObserver, removeOutputObserver, addCloseObserver, removeCloseObserver, setOutputObserver, clearOutputObserver, setCloseObserver, clearCloseObserver, restartConversation, createPlaceholderConversation, getPendingQuestions, getPendingToolPermissions, setModel, getEffectiveModel, setOnSessionStarted, addOnSessionStarted, } from './claude.js';
//# sourceMappingURL=runtime.js.map