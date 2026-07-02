const BRAIN_SERVER = 'http://localhost:8001';
/**
 * List all Brain sessions from GET /api/sessions.
 * Merges on_disk + live status. Self-Talks pinned first, rest sorted by logEntries desc.
 */
export async function listBrainSessions() {
    const res = await fetch(`${BRAIN_SERVER}/api/sessions`);
    if (!res.ok)
        throw new Error(`BrainServer /api/sessions returned ${res.status}`);
    const data = await res.json();
    const sessions = (data.on_disk || []).map((s) => ({
        sessionId: s.session_id,
        name: s.name || s.session_id,
        logEntries: s.log_entries || 0,
        status: data.live?.[s.session_id]?.status,
    }));
    // Sort: Self-Talks first, then by logEntries desc
    sessions.sort((a, b) => {
        if (a.sessionId === 'Self-Talks')
            return -1;
        if (b.sessionId === 'Self-Talks')
            return 1;
        return b.logEntries - a.logEntries;
    });
    return sessions;
}
/**
 * Fetch messages for a session from GET /api/sessions/{sessionId}/messages.
 */
export async function loadBrainChatEntries(sessionId) {
    const res = await fetch(`${BRAIN_SERVER}/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=500`);
    if (!res.ok)
        throw new Error(`BrainServer /messages for ${sessionId} returned ${res.status}`);
    const data = await res.json();
    return data.messages || [];
}
/**
 * Send a message to a Brain session via POST /api/sessions/{sessionId}/tasks.
 */
export async function sendBrainChatMessage(sessionId, text) {
    const res = await fetch(`${BRAIN_SERVER}/api/sessions/${encodeURIComponent(sessionId)}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, msg_type: 'task' }),
    });
    if (!res.ok)
        throw new Error(`BrainServer /tasks for ${sessionId} returned ${res.status}`);
}
/**
 * Check session status via GET /api/sessions/{sessionId}/status.
 */
export async function getBrainSessionStatus(sessionId) {
    const res = await fetch(`${BRAIN_SERVER}/api/sessions/${encodeURIComponent(sessionId)}/status`);
    if (!res.ok)
        throw new Error(`BrainServer /status for ${sessionId} returned ${res.status}`);
    const data = await res.json();
    return data.status || 'unknown';
}
/**
 * Delete a Brain session via DELETE /api/sessions/{sessionId}.
 */
export async function deleteBrainSession(sessionId) {
    const res = await fetch(`${BRAIN_SERVER}/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    if (!res.ok)
        throw new Error(`BrainServer DELETE /api/sessions/${sessionId} returned ${res.status}`);
}
//# sourceMappingURL=brain-chat.js.map