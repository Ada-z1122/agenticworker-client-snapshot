/**
 * Backend abstraction for AgentLink.
 *
 * Stage 1: defines the interface only. ClaudeBackend implementation lives in
 * agent/src/claude.ts (refactor to backends/claude/* is a follow-up PR).
 */
export const KNOWN_BACKEND_TYPES = ['claude', 'codex', 'copilot'];
/** Helper: minimal capabilities object for a stub/unknown backend. */
export function emptyCapabilities() {
    const cap = () => ({ supported: false });
    return {
        lifecycle: {
            persistentProcess: false,
            resumableSessions: false,
            concurrentTurns: false,
            backgroundTurns: false,
            fork: cap(),
            compaction: cap(),
        },
        approvals: {
            command: cap(),
            fileChange: cap(),
            permissions: cap(),
            genericTool: cap(),
            userInput: cap(),
        },
        streaming: {
            text: false,
            reasoning: cap(),
            plan: cap(),
            usage: { supported: false },
            processOutput: cap(),
            fsWatch: cap(),
            remoteControl: { supported: false },
        },
        history: { list: false, pagination: { supported: false }, read: false, rename: false, delete: false, search: false },
        models: { list: cap(), switchPerSession: false, switchPerTurn: false },
        tools: { itemTypes: [], fallbackRenderer: false, specializedRenderers: [] },
        integrations: {
            accountInfo: cap(),
            codeReview: cap(),
            mcpManagement: cap(),
            hooks: cap(),
            personalitySwitch: cap(),
            skills: cap(),
        },
        copilotOptions: {
            model: false,
            context: false,
            reasoningEffort: false,
            attachments: false,
        },
        sandboxModes: [],
    };
}
/**
 * Capabilities declared by the ClaudeBackend adapter (current implementation
 * as of 2026-05-09). These reflect what the adapter exposes through the
 * AgentBackend interface — not the full surface of the underlying claude CLI.
 * For example, claude.ts has restartConversation and an interactive /compact
 * flow, but neither is wired through AgentBackend.fork / AgentBackend.compact
 * yet, so both are reported as unsupported.
 */
export function claudeCapabilities() {
    const yes = (details) => ({ supported: true, details });
    const no = () => ({ supported: false });
    return {
        lifecycle: {
            persistentProcess: true,
            resumableSessions: true,
            concurrentTurns: true, // multiple conversations = multiple processes
            backgroundTurns: false,
            fork: no(), // restartConversation exists but its signature doesn't match AgentBackend.fork
            compaction: no(), // claude.ts has no programmatic compact API
        },
        approvals: {
            command: no(), // Claude uses bypassPermissions; no per-command approval
            fileChange: no(),
            permissions: no(),
            genericTool: yes(), // tool permission via permission-prompt-tool stdio
            userInput: yes(), // AskUserQuestion via control_request
        },
        streaming: {
            text: true,
            reasoning: yes(), // thinking blocks
            plan: yes(), // EnterPlanMode tool
            usage: { supported: true, details: { incremental: false } },
            processOutput: no(), // Bash background mode is approximated, not first-class
            fsWatch: no(),
            remoteControl: { supported: false },
        },
        history: {
            list: true,
            pagination: { supported: true, details: { surfaces: ['workdir', 'global'], modeEcho: true, requestIdEcho: true } },
            read: true,
            rename: true,
            delete: true,
            search: true,
        },
        models: { list: no(), switchPerSession: true, switchPerTurn: false },
        tools: {
            itemTypes: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Task', 'Agent', 'WebFetch', 'WebSearch', 'TodoWrite'],
            fallbackRenderer: true,
            specializedRenderers: ['Edit', 'EnterPlanMode'],
        },
        integrations: {
            accountInfo: no(),
            codeReview: no(),
            mcpManagement: no(),
            hooks: no(),
            personalitySwitch: no(),
            skills: no(),
        },
        copilotOptions: {
            model: false,
            context: false,
            reasoningEffort: false,
            attachments: false,
        },
        sandboxModes: ['unrestricted'], // Claude runs with bypassPermissions
    };
}
/**
 * Capabilities declared by the CopilotBackend adapter.
 * Copilot CLI uses `--output-format json` JSONL, per-turn process spawning,
 * and `~/.copilot/session-state/` for session persistence.
 */
export function copilotCapabilities() {
    const yes = (details) => ({ supported: true, details });
    const no = () => ({ supported: false });
    return {
        lifecycle: {
            persistentProcess: false, // each turn = new process
            resumableSessions: true, // --resume=<sessionId>
            concurrentTurns: false,
            backgroundTurns: false,
            fork: no(),
            compaction: no(), // /compact is interactive-only
        },
        approvals: {
            command: no(), // --allow-all bypasses tool/path/url prompts
            fileChange: no(),
            permissions: no(),
            genericTool: no(),
            userInput: no(), // no stdin protocol for ask_user in -p mode
        },
        streaming: {
            text: true, // assistant.message_delta
            reasoning: yes(), // assistant.reasoning_delta
            plan: no(),
            usage: { supported: true, details: { incremental: false } },
            processOutput: no(),
            fsWatch: no(),
            remoteControl: { supported: false },
        },
        history: {
            list: true, // read workspace.yaml files
            pagination: { supported: true, details: { surfaces: ['workdir', 'global'], modeEcho: true, requestIdEcho: true } },
            read: true, // parse events.jsonl
            rename: true, // edit workspace.yaml name field
            delete: true, // filesystem delete
            search: false,
        },
        models: {
            list: no(), // /model is interactive-only
            switchPerSession: true, // --model flag
            switchPerTurn: true, // new process per turn
        },
        tools: {
            itemTypes: ['powershell', 'bash', 'create', 'edit', 'read', 'grep', 'glob'],
            fallbackRenderer: true,
            specializedRenderers: [],
        },
        integrations: {
            accountInfo: no(),
            codeReview: no(),
            mcpManagement: no(),
            hooks: no(),
            personalitySwitch: no(),
            skills: no(),
        },
        copilotOptions: {
            model: true,
            context: true,
            reasoningEffort: true,
            attachments: true,
        },
        sandboxModes: ['unrestricted'], // --allow-all
    };
}
//# sourceMappingURL=types.js.map