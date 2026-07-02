/**
 * Pure user-message transformation functions, extracted from history.ts.
 *
 * No I/O, no side effects — these operate on raw text from JSONL files and
 * produce displayable history entries. Unit-testable in isolation.
 */
export const PLAN_MODE_NOTICE_RE = /^\[SYSTEM NOTICE: Plan mode has been (activated|deactivated)\.[^\]]*\]\s*/;
const SKILL_CONTEXT_XML_RE = /<skill-context\s+name=(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/skill-context>/;
const SKILL_BASE_DIR_RE = /^\s*Base directory for this skill:\s*(.+?)(?:\r?\n){2}([\s\S]*)$/;
/** Convert a workdir path to its Claude CLI project-folder name. */
export function pathToProjectFolder(workDir) {
    const sanitized = workDir.replace(/[^a-zA-Z0-9]/g, '-');
    if (sanitized.length <= 200)
        return sanitized;
    // Hash for long paths (matches Claude CLI's Java-style hashCode)
    let hash = 0;
    for (let i = 0; i < workDir.length; i++) {
        hash = (hash << 5) - hash + workDir.charCodeAt(i);
        hash |= 0;
    }
    return `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}
/**
 * Messages that are pure CLI commands — always hidden.
 *
 * Only matches tags that define the message TYPE (the entire message IS a
 * command). Uses startsWith to avoid false positives when users quote or
 * reference these tags in their own messages.
 *
 * Claude CLI versions emit different tag orders:
 *   - v2.1.177+ (cli):     <command-name> first
 *   - v2.1.119  (sdk-cli): <command-message> first
 * Both forms must be recognized as hidden commands.
 *
 * Context-injection tags (<system-reminder>, <user-prompt-submit-hook>,
 * <available-deferred-tools>, <task-notification>) are NOT checked here —
 * they are stripped by stripSystemTags() instead, preserving any real user
 * text that accompanies them.
 */
export function isHiddenCommand(text) {
    const t = text.trimStart();
    return t.startsWith('<local-command-caveat>') ||
        t.startsWith('<command-name>') ||
        t.startsWith('<command-message>');
}
/**
 * Extract the command name (e.g. "/goal") from a CLI command message.
 * Handles both tag orders: <command-name> first or <command-message> first.
 */
export function extractCommandName(text) {
    const match = text.match(/<command-name>([\s\S]*?)<\/command-name>/);
    return match ? match[1].trim() : null;
}
/**
 * Extract the <command-args> value from a Claude CLI slash command message.
 * Returns null if no <command-args> tag is found or args are empty.
 */
export function extractCommandArgs(text) {
    try {
        const match = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
        if (!match)
            return null;
        const args = match[1].trim();
        return args || null;
    }
    catch {
        return null;
    }
}
/** Strip system-injected tags from user/assistant text */
export function stripSystemTags(text) {
    return text
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
        .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/g, '')
        .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '')
        .replace(/<user-prompt-submit-hook>[\s\S]*?<\/user-prompt-submit-hook>/g, '')
        .replace(/<available-deferred-tools>[\s\S]*?<\/available-deferred-tools>/g, '')
        .trim();
}
function countLines(text) {
    if (!text)
        return 0;
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').length;
}
function skillNameFromBaseDir(baseDir) {
    const parts = baseDir.trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
    const skillsIdx = parts.map(p => p.toLowerCase()).lastIndexOf('skills');
    if (skillsIdx !== -1 && parts[skillsIdx + 1])
        return parts[skillsIdx + 1];
    return parts[parts.length - 1] || 'skill';
}
export function parseSkillContext(text) {
    const xmlMatch = text.match(SKILL_CONTEXT_XML_RE);
    if (xmlMatch && xmlMatch.index !== undefined) {
        const before = text.slice(0, xmlMatch.index).trim();
        const after = text.slice(xmlMatch.index + xmlMatch[0].length).trim();
        const content = xmlMatch[3].trim();
        return {
            skillName: xmlMatch[2],
            content,
            before,
            after,
            lineCount: countLines(content),
        };
    }
    const baseMatch = text.match(SKILL_BASE_DIR_RE);
    if (baseMatch) {
        const skillBaseDir = baseMatch[1].trim();
        const content = baseMatch[2].trim();
        return {
            skillName: skillNameFromBaseDir(skillBaseDir),
            skillBaseDir,
            content,
            before: '',
            after: '',
            lineCount: countLines(content),
        };
    }
    return null;
}
export function removeSkillContext(text) {
    const withoutXml = text.replace(SKILL_CONTEXT_XML_RE, '').trim();
    return withoutXml.match(SKILL_BASE_DIR_RE) ? '' : withoutXml;
}
/** Extract displayable output from local command stdout/stderr tags */
export function extractCommandOutput(text) {
    const stdoutMatch = text.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
    if (stdoutMatch)
        return stdoutMatch[1].trim();
    const stderrMatch = text.match(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/);
    if (stderrMatch)
        return stderrMatch[1].trim();
    return null;
}
/**
 * Process a raw user message text through the full cleanup pipeline.
 * Each step can filter, transform, or emit synthetic prefix entries.
 *
 * Steps (in order):
 *  1. Skip hidden CLI commands
 *  2. Extract command output (e.g. /cost results)
 *  3. Strip system-injected XML tags
 *  4. Extract plan mode notices → synthetic EnterPlanMode/ExitPlanMode dividers
 */
export function processUserMessage(text, ts) {
    const none = { prefixEntries: [], userEntry: null };
    // 1. Hidden command → skip entirely
    if (isHiddenCommand(text))
        return none;
    // 2. Command output → return as-is with flag
    const cmdOutput = extractCommandOutput(text);
    if (cmdOutput) {
        return {
            prefixEntries: [],
            userEntry: { role: 'user', content: cmdOutput, timestamp: ts, isCommandOutput: true },
        };
    }
    // 3. Strip system tags
    let cleaned = stripSystemTags(text);
    if (!cleaned)
        return none;
    const prefixEntries = [];
    const skillContext = parseSkillContext(cleaned);
    if (skillContext) {
        prefixEntries.push({
            role: 'skill-context',
            content: skillContext.content,
            skillName: skillContext.skillName,
            skillBaseDir: skillContext.skillBaseDir,
            lineCount: skillContext.lineCount,
            timestamp: ts,
        });
        cleaned = [skillContext.before, skillContext.after].filter(Boolean).join('\n\n').trim();
    }
    // 4. Plan mode notice → synthetic tool divider + cleaned text
    const planMatch = cleaned.match(PLAN_MODE_NOTICE_RE);
    if (planMatch) {
        const planMode = planMatch[1] === 'activated' ? 'enter' : 'exit';
        prefixEntries.push({
            role: 'tool', content: '',
            toolName: planMode === 'enter' ? 'EnterPlanMode' : 'ExitPlanMode',
            toolInput: '{}', toolId: `plan-${ts || Date.now()}`,
            timestamp: ts,
        });
        cleaned = cleaned.replace(PLAN_MODE_NOTICE_RE, '');
    }
    if (!cleaned)
        return { prefixEntries, userEntry: null };
    return { prefixEntries, userEntry: { role: 'user', content: cleaned, timestamp: ts } };
}
/**
 * Clean user message text for display (title, preview, context).
 * Strips all system artifacts without emitting synthetic entries.
 */
export function cleanUserText(text) {
    if (isHiddenCommand(text))
        return '';
    if (extractCommandOutput(text))
        return '';
    let cleaned = stripSystemTags(text);
    cleaned = removeSkillContext(cleaned);
    if (cleaned)
        cleaned = cleaned.replace(PLAN_MODE_NOTICE_RE, '');
    return cleaned;
}
//# sourceMappingURL=history-message-transform.js.map