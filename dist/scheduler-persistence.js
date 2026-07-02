/**
 * Persistence layer for the Loop scheduler.
 *
 * Handles disk I/O for:
 *  - loops.json (Loop definitions)
 *  - loop-executions/<loopId>/index.jsonl (per-loop execution metadata)
 *  - loop-executions/<loopId>/<executionId>.jsonl (per-execution raw message log)
 *
 * Pure I/O — no scheduling, no in-memory state. Atomic write for loops.json
 * (write tmp → rename) to survive crashes.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, renameSync, } from 'fs';
import { join } from 'path';
import { CONFIG_DIR } from './config.js';
const LOOPS_FILE = join(CONFIG_DIR, 'loops.json');
const EXECUTIONS_DIR = join(CONFIG_DIR, 'loop-executions');
// ── Loops ──────────────────────────────────────────────────────────────────
export function loadLoopsFromDisk() {
    try {
        if (!existsSync(LOOPS_FILE))
            return [];
        const raw = readFileSync(LOOPS_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed))
            return [];
        return parsed;
    }
    catch (err) {
        console.error(`[Scheduler] Failed to load loops.json: ${err.message}`);
        return [];
    }
}
export function saveLoopsToDisk(loops) {
    try {
        if (!existsSync(CONFIG_DIR)) {
            mkdirSync(CONFIG_DIR, { recursive: true });
        }
        const tmpFile = LOOPS_FILE + '.tmp';
        writeFileSync(tmpFile, JSON.stringify(loops, null, 2) + '\n', 'utf-8');
        renameSync(tmpFile, LOOPS_FILE);
    }
    catch (err) {
        console.error(`[Scheduler] Failed to save loops.json: ${err.message}`);
    }
}
// ── Executions ─────────────────────────────────────────────────────────────
export function ensureExecutionDir(loopId) {
    const dir = join(EXECUTIONS_DIR, loopId);
    if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
    }
}
export function getExecutionIndexPath(loopId) {
    return join(EXECUTIONS_DIR, loopId, 'index.jsonl');
}
export function getExecutionLogPath(loopId, executionId) {
    return join(EXECUTIONS_DIR, loopId, `${executionId}.jsonl`);
}
export function appendExecutionIndex(loopId, execution) {
    try {
        ensureExecutionDir(loopId);
        const line = JSON.stringify(execution) + '\n';
        appendFileSync(getExecutionIndexPath(loopId), line, 'utf-8');
    }
    catch (err) {
        console.error(`[Scheduler] Failed to append execution index: ${err.message}`);
    }
}
export function updateExecutionIndex(loopId, execution) {
    try {
        const indexPath = getExecutionIndexPath(loopId);
        if (!existsSync(indexPath)) {
            appendExecutionIndex(loopId, execution);
            return;
        }
        const raw = readFileSync(indexPath, 'utf-8');
        const lines = raw.trim().split('\n').filter(l => l.trim());
        const updated = [];
        let found = false;
        for (const line of lines) {
            try {
                const entry = JSON.parse(line);
                if (entry.id === execution.id) {
                    updated.push(JSON.stringify(execution));
                    found = true;
                }
                else {
                    updated.push(line);
                }
            }
            catch {
                updated.push(line); // preserve unparseable lines
            }
        }
        if (!found) {
            updated.push(JSON.stringify(execution));
        }
        writeFileSync(indexPath, updated.join('\n') + '\n', 'utf-8');
    }
    catch (err) {
        console.error(`[Scheduler] Failed to update execution index: ${err.message}`);
    }
}
/**
 * Read the execution index for a loop, sorted by startedAt descending.
 * Caller is responsible for merging in-memory running-state overrides.
 */
export function readExecutionIndex(loopId, limit) {
    try {
        const indexPath = getExecutionIndexPath(loopId);
        if (!existsSync(indexPath))
            return [];
        const raw = readFileSync(indexPath, 'utf-8');
        const lines = raw.trim().split('\n').filter(l => l.trim());
        const executions = [];
        for (const line of lines) {
            try {
                executions.push(JSON.parse(line));
            }
            catch {
                // skip unparseable lines
            }
        }
        executions.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
        return executions.slice(0, limit);
    }
    catch (err) {
        console.error(`[Scheduler] Failed to read execution index: ${err.message}`);
        return [];
    }
}
export function appendToExecutionLog(loopId, executionId, msg) {
    try {
        ensureExecutionDir(loopId);
        const line = JSON.stringify(msg) + '\n';
        appendFileSync(getExecutionLogPath(loopId, executionId), line, 'utf-8');
    }
    catch (err) {
        console.error(`[Scheduler] Failed to append execution log: ${err.message}`);
    }
}
export function readExecutionLog(loopId, executionId) {
    try {
        const logPath = getExecutionLogPath(loopId, executionId);
        if (!existsSync(logPath))
            return [];
        const raw = readFileSync(logPath, 'utf-8');
        const lines = raw.trim().split('\n').filter(l => l.trim());
        const result = [];
        for (const line of lines) {
            try {
                const data = JSON.parse(line);
                const ts = data.timestamp || undefined;
                if (data.type === 'user' && data.message?.content) {
                    const content = data.message.content;
                    if (Array.isArray(content)) {
                        for (const block of content) {
                            if (block.type === 'tool_result' && block.content) {
                                const text = typeof block.content === 'string'
                                    ? block.content
                                    : JSON.stringify(block.content);
                                for (let i = result.length - 1; i >= 0; i--) {
                                    if (result[i].role === 'tool' && result[i].toolId === block.tool_use_id) {
                                        result[i].toolOutput = text;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    else if (typeof content === 'string' && content.trim()) {
                        result.push({ role: 'user', content, timestamp: ts });
                    }
                }
                if (data.type === 'assistant' && data.message?.content && Array.isArray(data.message.content)) {
                    const textParts = [];
                    const toolBlocks = [];
                    for (const block of data.message.content) {
                        if (block.type === 'text' && block.text) {
                            textParts.push(block.text);
                        }
                        else if (block.type === 'tool_use') {
                            toolBlocks.push(block);
                        }
                    }
                    if (textParts.length > 0) {
                        result.push({ role: 'assistant', content: textParts.join('\n\n'), timestamp: ts });
                    }
                    for (const tool of toolBlocks) {
                        result.push({
                            role: 'tool',
                            content: '',
                            toolName: tool.name,
                            toolInput: JSON.stringify(tool.input || {}),
                            toolId: tool.id,
                            timestamp: ts,
                        });
                    }
                }
            }
            catch {
                // skip unparseable lines
            }
        }
        return result;
    }
    catch (err) {
        console.error(`[Scheduler] Failed to read execution log: ${err.message}`);
        return [];
    }
}
//# sourceMappingURL=scheduler-persistence.js.map