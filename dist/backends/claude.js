/**
 * ClaudeBackend — adapter implementing AgentBackend over the existing
 * agent/src/claude.ts subprocess driver and agent/src/history.ts JSONL reader.
 *
 * Design (locked decisions, see docs/2026-05-09-pr3-claude-backend.md):
 *   - claude.ts is unchanged; this class wraps it.
 *   - For Claude, `backendThreadId === backendSessionId` (single-thread sessions).
 *   - Emits NormalizedEvents only via on(listener). In PR3 the runtime
 *     facade does NOT yet subscribe to these events or translate them back
 *     to legacy wire frames — connection.ts still uses the re-exported
 *     claude.ts surface directly. PR4 wires the runtime to call
 *     getBackend().on(...) and routes outbound traffic through the
 *     translation pipeline; the NormalizedEvents emitted here are currently
 *     consumed only by the contract tests.
 *   - listSessions / readSession / deleteSession / renameSession delegate
 *     to history.ts directly.
 *
 * The class subscribes to claude.ts's outbound traffic via the multi-listener
 * `addSendFn` / `addOnSessionStarted` hooks (returning unsubscribe handles
 * stored on the instance). Because these hooks support fanout, multiple
 * ClaudeBackend instances can coexist with the legacy connection.ts
 * subscribers without clobbering each other; shutdown() detaches cleanly.
 */
import * as claude from '../claude.js';
import * as history from '../history.js';
import { claudeCapabilities, } from './types.js';
/** Internal: wrap a claudeSessionId into a BackendSessionRef. */
function refFor(sessionId) {
    const id = sessionId ?? '';
    return {
        backendType: 'claude',
        backendSessionId: id,
        backendThreadId: id,
        providerSessionId: id || null,
    };
}
export class ClaudeBackend {
    type = 'claude';
    // claudeCapabilities() now reflects this adapter's actual surface (fork &
    // compaction = false, since claude.ts has no programmatic compact API and
    // restartConversation's signature doesn't match AgentBackend.fork). No need
    // to override the capability flags here.
    capabilities = claudeCapabilities();
    listeners = new Set();
    /** Map from conversationId → most-recent backendSessionId we've observed.
     *  Lets us tag events that don't carry a session id (e.g. turn_completed). */
    convToSession = new Map();
    /** Map from placeholder ref id (e.g. 'pending:c1') → conversationId. Used
     *  to resolve startTurn() before session_started has populated convToSession. */
    pendingRefToConv = new Map();
    /** Map from conversationId → workDir provided to ensureSession(). Used as a
     *  fallback in startTurn() when claude.ts has no live ConversationState yet
     *  (e.g. first turn before session_started). */
    convToWorkDir = new Map();
    /** Unsubscribe handles for the multi-subscriber claude.ts hooks. */
    unsubSend;
    unsubSessionStarted;
    // Optional methods from AgentBackend — only present if capability declares it.
    compact; // claude.ts has no programmatic compact API
    fork; // restartConversation acts as fork but signature differs
    listModels; // capability says no
    renameSession;
    deleteSession;
    constructor(_opts) {
        // Wire interceptors. claude.ts now supports multi-subscriber fanout; we
        // capture the unsubscribe handles so shutdown() can detach cleanly without
        // racing the legacy connection.ts subscribers.
        this.unsubSend = claude.addSendFn((msg) => this.onClaudeSend(msg));
        this.unsubSessionStarted = claude.addOnSessionStarted((conversationId, claudeSessionId) => {
            if (conversationId) {
                this.convToSession.set(conversationId, claudeSessionId);
                // Keep pendingRefToConv entry alive until shutdown so callers that
                // still hold the original placeholder ref can resolve it later.
            }
            this.emit({ type: 'session_started', session: refFor(claudeSessionId) });
        });
        // Bind capability-gated methods.
        this.renameSession = async (workDir, session, title) => {
            history.renameSession(workDir, session.backendSessionId, title);
        };
        this.deleteSession = async (workDir, session) => {
            return history.deleteSession(workDir, session.backendSessionId);
        };
    }
    // ── Event subscription ─────────────────────────────────────────────────
    on(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }
    emit(event) {
        for (const fn of this.listeners) {
            try {
                fn(event);
            }
            catch (e) {
                console.error('[ClaudeBackend] listener threw', e);
            }
        }
    }
    // ── Lifecycle ──────────────────────────────────────────────────────────
    async start(_opts) {
        // claude.ts has no global start step — process spawn is lazy per-conversation.
    }
    async shutdown() {
        claude.abortAll();
        try {
            this.unsubSend();
        }
        catch { /* ignore */ }
        try {
            this.unsubSessionStarted();
        }
        catch { /* ignore */ }
        this.listeners.clear();
        this.convToSession.clear();
        this.pendingRefToConv.clear();
        this.convToWorkDir.clear();
    }
    // ── Session lifecycle ──────────────────────────────────────────────────
    async ensureSession(opts) {
        // Remember workDir so startTurn() can spawn Claude in the right directory
        // even before claude.ts has a live ConversationState for this conversation.
        if (opts.workDir) {
            this.convToWorkDir.set(opts.conversationId, opts.workDir);
        }
        // Claude's session is established lazily on the first chat message via
        // handleChat → startQuery. We can return a placeholder ref that carries
        // the resumeSessionId if provided; otherwise an empty ref that gets
        // filled in by the session_started event.
        const existing = claude.getConversation(opts.conversationId);
        const sid = opts.resumeSessionId ?? existing?.claudeSessionId ?? existing?.lastClaudeSessionId ?? '';
        if (sid) {
            this.convToSession.set(opts.conversationId, sid);
            return refFor(sid);
        }
        // No real session yet — emit a placeholder ref and remember the mapping
        // so startTurn() can recover the original conversationId from it.
        const placeholder = `pending:${opts.conversationId}`;
        this.pendingRefToConv.set(placeholder, opts.conversationId);
        return refFor(placeholder);
    }
    async startTurn(session, input) {
        // The conversationId is the AgentLink convId; we don't have it on
        // BackendSessionRef directly. For backwards compat we use backendSessionId
        // as the conversationId fallback when the runtime didn't supply a mapping.
        // (The runtime facade will pass a richer call signature in PR3 follow-up;
        // for the contract test the placeholder ref convention is sufficient.)
        const convId = this.findConvId(session) ?? session.backendSessionId;
        // Plumb resumeSessionId when the ref carries a real (non-placeholder) session
        // id and claude.ts has no live ConversationState yet — that's the only
        // scenario where we actually need to ask the CLI to resume. If a live
        // ConversationState already exists, claude.ts will reuse it and the
        // resumeSessionId would be ignored anyway. Placeholder ids ('pending:*')
        // are explicitly excluded so we never pass them to the CLI as a resume target.
        const sid = session.backendSessionId;
        const isPlaceholder = !sid || sid.startsWith('pending:');
        const hasLive = !!claude.getConversation(convId);
        const options = !isPlaceholder && !hasLive
            ? { resumeSessionId: sid }
            : undefined;
        claude.handleChat(convId, input.text, 
        // workDir must come from existing conversation state; if absent, claude.ts
        // will throw when it tries to spawn — caller must ensureSession first.
        claude.getConversation(convId)?.workDir ?? this.convToWorkDir.get(convId) ?? process.cwd(), options, input.files);
        this.emit({ type: 'turn_started', session });
    }
    async interruptTurn(session) {
        const convId = this.findConvId(session) ?? session.backendSessionId;
        claude.cancelExecution(convId);
    }
    // ── User input / approval ──────────────────────────────────────────────
    answerUserInput(answer) {
        claude.handleUserAnswer(answer.requestId, answer.answers);
    }
    answerApproval(answer) {
        claude.handleToolPermissionResponse(answer.requestId, answer.decision);
    }
    // ── History ────────────────────────────────────────────────────────────
    async listSessions(workDir) {
        const items = history.listSessions(workDir);
        return items.map((s) => ({
            session: refFor(s.sessionId),
            title: s.title,
            customTitle: s.customTitle,
            preview: s.preview,
            lastModified: s.lastModified,
        }));
    }
    async readSession(workDir, session) {
        const msgs = history.readSessionMessages(workDir, session.backendSessionId);
        return msgs;
    }
    // ── Internals ──────────────────────────────────────────────────────────
    /** Reverse-lookup: find the conversationId we associated with a session ref. */
    findConvId(session) {
        const sid = session.backendSessionId;
        if (!sid)
            return null;
        // Placeholder refs (returned by ensureSession before session_started) carry
        // the conversationId in pendingRefToConv. Resolve them first so we don't
        // accidentally pass 'pending:c1' as a conversationId to claude.handleChat.
        if (sid.startsWith('pending:')) {
            return this.pendingRefToConv.get(sid) ?? null;
        }
        for (const [conv, observedSid] of this.convToSession) {
            if (observedSid === sid)
                return conv;
        }
        return null;
    }
    /**
     * Translate a legacy outbound wire frame (as produced by claude.ts via the
     * SendFn closure) into a NormalizedEvent and fan out to listeners.
     *
     * In PR3 the runtime facade does NOT yet perform the reverse translation
     * back to legacy frames — connection.ts still uses the re-exported claude.ts
     * surface directly (see runtime.ts header comment). The NormalizedEvents
     * emitted here are currently consumed only by the contract tests; the raw
     * frame fanout below preserves wire fidelity for when PR4 wires the runtime
     * to translate. The `runtime.test.ts` suite verifies only that runtime.ts
     * re-exports the expected surface, not round-trip correctness.
     *
     * For frames that don't have a NormalizedEvent equivalent (or that the
     * runtime should pass through unchanged), we emit a `process_output`-shaped
     * event carrying the raw frame so the runtime can forward it verbatim.
     */
    onClaudeSend(msg) {
        const t = String(msg.type ?? '');
        const convId = typeof msg.conversationId === 'string' ? msg.conversationId : undefined;
        const sid = (convId && this.convToSession.get(convId)) || '';
        const session = refFor(sid);
        switch (t) {
            case 'session_started':
                // Already emitted via setOnSessionStarted callback; skip to avoid double-fire.
                return;
            case 'turn_completed':
                this.emit({ type: 'turn_completed', session });
                // Also forward the raw frame so the runtime can preserve fields like
                // conversationId / usage that connection.ts expects on the wire.
                this.emitRawFrame(msg);
                return;
            case 'execution_cancelled':
                this.emit({ type: 'turn_cancelled', session });
                this.emitRawFrame(msg);
                return;
            case 'context_compaction': {
                const status = msg.status === 'started' ? 'compact_started' : 'compact_completed';
                this.emit({ type: status, session });
                this.emitRawFrame(msg);
                return;
            }
            case 'ask_user_question': {
                const requestId = String(msg.requestId ?? '');
                const questions = msg.questions ?? [];
                this.emit({
                    type: 'user_input_requested',
                    session,
                    requestId,
                    request: {
                        source: 'ask_user_question',
                        questions: questions.map((q) => ({
                            question: String(q.question ?? ''),
                            header: q.header ? String(q.header) : undefined,
                            options: q.options ?? [],
                            multiSelect: Boolean(q.multiSelect),
                        })),
                    },
                });
                this.emitRawFrame(msg);
                return;
            }
            case 'tool_permission_request': {
                const requestId = String(msg.requestId ?? '');
                const toolName = String(msg.toolName ?? '');
                this.emit({
                    type: 'approval_requested',
                    session,
                    requestId,
                    request: { kind: 'tool', toolName, input: msg.input },
                });
                this.emitRawFrame(msg);
                return;
            }
            case 'error':
                this.emit({ type: 'error', session, message: String(msg.message ?? '') });
                this.emitRawFrame(msg);
                return;
            default:
                // Pass-through for everything else (claude_output, plan_mode_changed,
                // permission_mode_changed, btw_answer, etc). The runtime forwards raw.
                this.emitRawFrame(msg);
                return;
        }
    }
    /**
     * Special-purpose event used internally to ferry untranslated/raw frames
     * through to the runtime facade without losing fidelity. Encoded as a
     * `process_output` NormalizedEvent for now; PR4+ may add a dedicated kind.
     */
    emitRawFrame(msg) {
        const convId = typeof msg.conversationId === 'string' ? msg.conversationId : undefined;
        const sid = (convId && this.convToSession.get(convId)) || '';
        this.emit({
            type: 'process_output',
            session: refFor(sid),
            processId: '__raw__',
            chunk: JSON.stringify(msg),
        });
    }
}
//# sourceMappingURL=claude.js.map