import { createRequire } from 'module';
/** Enable timestamped console output — call once at startup for daemon/log mode. */
export function enableLogTimestamps() {
    for (const [method, level] of [['log', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR'], ['info', 'INFO']]) {
        const orig = console[method];
        console[method] = (...args) => orig(`[${new Date().toISOString()}] [${level}]`, ...args);
    }
}
// Auto-enable timestamps when output is redirected (daemon mode / nohup)
if (!process.stdout.isTTY)
    enableLogTimestamps();
import { saveRuntimeState, clearRuntimePid, writePidFile, encodeBase64Url } from './config.js';
import { connect, disconnect, getE2EKey } from './connection.js';
import { shutdownScheduler } from './scheduler.js';
const require = createRequire(import.meta.url);
const qrcode = require('qrcode-terminal');
/** Highlight a URL with bold + underline ANSI codes if stdout supports color. */
function highlightUrl(url) {
    if (!process.stdout.isTTY)
        return url;
    return `\x1b[1;4;36m${url}\x1b[0m`;
}
export async function start(config, daemon = false, pidFile) {
    console.log('[AgentLink] Starting agent...');
    console.log(`[AgentLink] Working directory: ${config.dir}`);
    console.log(`[AgentLink] Relay server: ${config.server}`);
    console.log(`[AgentLink] Agent name: ${config.name}`);
    // Derive the HTTP base URL from the WebSocket URL for session URL display
    const httpBase = config.server
        .replace(/^wss:/, 'https:')
        .replace(/^ws:/, 'http:');
    try {
        const sessionId = await connect(config);
        const e2eKey = getE2EKey();
        const e2eFragment = e2eKey ? `#/?k=${encodeBase64Url(e2eKey)}` : '';
        const sessionUrl = `${httpBase}/${config.entra ? 'ms' : 's'}/${sessionId}${e2eFragment}`;
        // Persist runtime state so `agentlink status` can read it
        saveRuntimeState({
            pid: process.pid,
            sessionId,
            sessionUrl,
            server: config.server,
            name: config.name,
            dir: config.dir,
            startedAt: new Date().toISOString(),
            agent: config.agent,
        });
        console.log('');
        console.log(`[AgentLink] Session URL: ${highlightUrl(sessionUrl)}`);
        qrcode.generate(sessionUrl, { small: true }, (code) => {
            process.stdout.write(code + '\n');
        });
        console.log('[AgentLink] Waiting for connections...');
        // Write PID file for test harness (foreground mode)
        if (pidFile) {
            writePidFile(pidFile, { pid: process.pid, sessionUrl, password: config.password });
        }
        // Keep process alive, handle graceful shutdown
        const shutdown = () => {
            console.log('\n[AgentLink] Shutting down...');
            shutdownScheduler();
            clearRuntimePid();
            disconnect();
            process.exit(0);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
    }
    catch (err) {
        const msg = err.message || String(err);
        console.error(`\n[AgentLink] Failed to connect to server: ${config.server}`);
        if (msg.includes('ECONNREFUSED')) {
            console.error('[AgentLink] Connection refused. Is the server running?');
            console.error('[AgentLink] Check with: agentlink-server status');
        }
        else if (msg.includes('ENOTFOUND') || msg.includes('EAI_AGAIN')) {
            console.error('[AgentLink] Server address not found. Check the URL is correct.');
            console.error(`[AgentLink] Current server: ${config.server}`);
            console.error('[AgentLink] Update with: agentlink-client config set server <url>');
        }
        else if (msg.includes('ETIMEDOUT') || msg.includes('ENETUNREACH')) {
            console.error('[AgentLink] Network timeout. Check your internet connection and firewall.');
        }
        else if (msg.includes('ECONNRESET') || msg.includes('socket hang up')) {
            console.error('[AgentLink] Connection was reset by the server.');
        }
        else {
            console.error(`[AgentLink] Error: ${msg}`);
        }
        process.exit(1);
    }
}
//# sourceMappingURL=index.js.map