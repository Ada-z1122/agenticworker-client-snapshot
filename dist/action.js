import { runActionItemsCli } from './recap.js';
const ACTION_ID_RE = /^action-[a-z0-9_-]+$/i;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]+$/;
function validateActionId(id) {
    if (!id || !ACTION_ID_RE.test(id)) {
        throw new Error(`Invalid actionItemId: ${id}`);
    }
}
function validateSessionId(id) {
    if (!id || id.length > 200 || !SESSION_ID_RE.test(id)) {
        throw new Error(`Invalid sessionId: ${id}`);
    }
}
export async function listActions() {
    const result = await runActionItemsCli(['list', '--json']);
    return Array.isArray(result) ? result : [];
}
export async function getActionDetail(actionItemId) {
    validateActionId(actionItemId);
    return await runActionItemsCli(['get', actionItemId, '--json']);
}
export async function startAction(actionItemId, sessionId) {
    validateActionId(actionItemId);
    validateSessionId(sessionId);
    return await runActionItemsCli(['start', actionItemId, '--session-id', sessionId, '--json']);
}
//# sourceMappingURL=action.js.map