// ── Loop (Scheduled Tasks) message handlers extracted from connection.ts ──
import { createLoop, updateLoop, deleteLoop, listLoops, getLoop, runLoopNow, cancelLoopExecution, listLoopExecutions, getLoopExecutionMessages, getRunningExecutions, } from './scheduler.js';
export function handleCreateLoop(msg, workDir, send) {
    try {
        const loop = createLoop({
            name: msg.name,
            prompt: msg.prompt,
            schedule: msg.schedule,
            scheduleType: msg.scheduleType,
            scheduleConfig: msg.scheduleConfig,
            workDir,
            brainMode: msg.brainMode,
        });
        send({ type: 'loop_created', loop });
    }
    catch (err) {
        send({ type: 'error', message: err.message });
    }
}
export function handleUpdateLoop(msg, send) {
    try {
        const loop = updateLoop(msg.loopId, msg.updates);
        if (loop) {
            send({ type: 'loop_updated', loop });
        }
        else {
            send({ type: 'error', message: `Loop not found: ${msg.loopId}` });
        }
    }
    catch (err) {
        send({ type: 'error', message: err.message });
    }
}
export function handleDeleteLoop(msg, send) {
    const deleted = deleteLoop(msg.loopId);
    if (deleted) {
        send({ type: 'loop_deleted', loopId: msg.loopId });
    }
    else {
        send({ type: 'error', message: 'Loop not found or could not be deleted.' });
    }
}
export function handleListLoops(workDir, send) {
    send({ type: 'loops_list', loops: listLoops(workDir) });
}
export function handleGetLoop(msg, send) {
    const loop = getLoop(msg.loopId);
    if (loop) {
        send({ type: 'loop_detail', loop });
    }
    else {
        send({ type: 'error', message: `Loop not found: ${msg.loopId}` });
    }
}
export function handleRunLoop(msg, send) {
    try {
        runLoopNow(msg.loopId);
    }
    catch (err) {
        send({ type: 'error', message: err.message });
    }
}
export function handleCancelLoopExecution(msg) {
    cancelLoopExecution(msg.loopId);
}
export function handleListLoopExecutions(msg, send) {
    const executions = listLoopExecutions(msg.loopId, msg.limit);
    send({ type: 'loop_executions_list', loopId: msg.loopId, executions });
}
export function handleGetLoopExecutionMessages(msg, send) {
    const messages = getLoopExecutionMessages(msg.loopId, msg.executionId);
    send({ type: 'loop_execution_messages', loopId: msg.loopId, executionId: msg.executionId, messages });
}
export function handleQueryLoopStatus(send) {
    const running = [];
    for (const [execId, exec] of getRunningExecutions()) {
        running.push({ executionId: execId, loopId: exec.loopId, conversationId: exec.conversationId });
    }
    send({ type: 'loop_status', loops: listLoops(), runningExecutions: running });
}
//# sourceMappingURL=loop-handlers.js.map