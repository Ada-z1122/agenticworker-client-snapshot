/**
 * Message processing helpers extracted from claude.ts.
 *
 * Pure (or near-pure) functions used by processOutput() to handle
 * different Claude stdout message types. No module-level state access.
 */
// ── Helpers ──────────────────────────────────────────────────────────────
/** Build a control_response JSON payload for writing to Claude's stdin. */
export function buildControlResponse(requestId, updatedInput) {
    return {
        type: 'control_response',
        response: {
            subtype: 'success',
            request_id: requestId,
            response: {
                behavior: 'allow',
                updatedInput,
            },
        },
    };
}
// ── Message processing helpers (used by processOutput) ───────────────────
/**
 * Handle a 'result' message from Claude: send errors and turn_completed.
 * Returns true so the caller can `continue`.
 */
export function handleResultMessage(msg, state, sendWithConvId) {
    state.stateVersion++;
    state.turnActive = false;
    if (state.heartbeatTimer) {
        clearInterval(state.heartbeatTimer);
        state.heartbeatTimer = null;
    }
    state.lastActivityAt = Date.now();
    // If the result contains an error, send it as an error message for the chat
    if (msg.is_error || (msg.subtype === 'error_response')) {
        const errorText = typeof msg.result === 'string' ? msg.result
            : typeof msg.error === 'string' ? msg.error
                : '';
        if (errorText) {
            // Detect model_not_supported errors and send a specific error code
            const errorCode = (msg.error_code === 'model_not_supported' || errorText.includes('model_not_supported'))
                ? 'model_not_supported' : undefined;
            sendWithConvId({ type: 'error', message: errorText, code: errorCode });
        }
    }
    // Signal turn_completed with usage stats
    const modelUsageValues = Object.values(msg.modelUsage || {});
    const usage = msg.usage;
    const inputTokens = Number(usage?.input_tokens ?? 0);
    const cacheRead = Number(usage?.cache_read_input_tokens ?? 0);
    const cacheCreation = Number(usage?.cache_creation_input_tokens ?? 0);
    const modelName = Object.keys(msg.modelUsage || {})[0] || '';
    let contextWindow = Number(modelUsageValues[0]?.contextWindow ?? 200000);
    // CLI may report incorrect contextWindow for extended-context models; override based on model name
    if (modelName.includes('-1m') && contextWindow < 1000000)
        contextWindow = 1000000;
    sendWithConvId({
        type: 'turn_completed',
        workDir: state.workDir,
        sessionTitle: state.sessionTitle || 'Untitled',
        claudeSessionId: state.claudeSessionId,
        turnId: state.turnId,
        stateVersion: state.stateVersion,
        usage: {
            inputTokens,
            outputTokens: Number(usage?.output_tokens ?? 0),
            cacheReadTokens: cacheRead,
            totalCost: msg.total_cost_usd ?? 0,
            durationMs: msg.duration_ms ?? 0,
            model: modelName,
            contextWindow,
        },
    });
}
/**
 * Handle an 'assistant' message: compute text delta and forward tool_use blocks.
 * Returns the updated lastSentText for delta tracking.
 */
export function handleAssistantMessage(msg, lastSentText, sendWithConvId) {
    const message = msg.message;
    const content = message.content;
    if (!Array.isArray(content))
        return lastSentText;
    // Extract full text from all text blocks
    const fullText = content
        .filter((b) => b.type === 'text')
        .map((b) => b.text || '')
        .join('');
    // Compute delta (new text since last emit)
    if (fullText.length > lastSentText.length) {
        const delta = fullText.slice(lastSentText.length);
        lastSentText = fullText;
        sendWithConvId({
            type: 'claude_output',
            data: { type: 'content_block_delta', delta },
        });
    }
    // Forward tool_use blocks as-is (they appear once)
    // Filter out AskUserQuestion — handled via control_request path
    const toolBlocks = content.filter((b) => b.type === 'tool_use' && b.name !== 'AskUserQuestion');
    if (toolBlocks.length > 0) {
        sendWithConvId({
            type: 'claude_output',
            data: { type: 'tool_use', tools: toolBlocks },
        });
    }
    return lastSentText;
}
/**
 * Check if a user message is a task-notification (background task completed/failed).
 * These are system-injected and should not trigger visible output in the web UI.
 */
export function isTaskNotification(msg) {
    const message = msg.message;
    if (!message?.content)
        return false;
    const raw = typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
            ? message.content
                .filter(b => b.type === 'text')
                .map(b => b.text || '')
                .join('')
            : '';
    return raw.includes('<task-notification>');
}
/**
 * Handle a 'user' (tool_result) message: detect command output or forward as-is.
 * Returns true if a command output was extracted (caller should `continue`).
 */
export function handleUserMessage(msg, sendWithConvId) {
    const message = msg.message;
    if (message && message.content) {
        const raw = typeof message.content === 'string'
            ? message.content
            : Array.isArray(message.content)
                ? message.content
                    .filter(b => b.type === 'text')
                    .map(b => b.text || '')
                    .join('')
                : '';
        const stdoutMatch = raw.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
        const stderrMatch = raw.match(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/);
        const cmdOutput = (stdoutMatch && stdoutMatch[1].trim()) || (stderrMatch && stderrMatch[1].trim());
        if (cmdOutput) {
            sendWithConvId({ type: 'command_output', content: cmdOutput });
            return true;
        }
    }
    sendWithConvId({ type: 'claude_output', data: msg });
    return false;
}
//# sourceMappingURL=claude-message-helpers.js.map