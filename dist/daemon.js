import { start, enableLogTimestamps } from './index.js';
import { warmExecPaths } from './sdk.js';
enableLogTimestamps();
// Seed executable path cache from env vars passed by the foreground process.
// Must run before start() so resolveBrainCommand/resolveClaudeCommand find the tools.
warmExecPaths();
const configArg = process.argv[2];
if (!configArg) {
    console.error('daemon: missing config argument');
    process.exit(1);
}
let config;
try {
    const parsed = JSON.parse(configArg);
    // Handle ephemeral flag passed from CLI — set env before start()
    if (parsed.ephemeral) {
        process.env.AGENTLINK_NO_STATE = '1';
        delete parsed.ephemeral;
    }
    config = parsed;
}
catch {
    console.error('daemon: invalid config JSON');
    process.exit(1);
}
// Pick up Entra token passed from CLI via env var
const entraTokenEnv = process.env.AGENTLINK_ENTRA_TOKEN;
if (entraTokenEnv) {
    delete process.env.AGENTLINK_ENTRA_TOKEN; // Don't leave JWT in env
    import('./connection.js').then(({ setEntraToken }) => {
        import('./entra.js').then(({ parseIdTokenClaims }) => {
            const claims = parseIdTokenClaims(entraTokenEnv);
            setEntraToken({ idToken: entraTokenEnv, email: claims.email, oid: claims.oid });
            startDaemon();
        });
    });
}
else if (config.entra) {
    // No env var token (e.g. service restart) — try loading from cache
    import('./entra.js').then(({ acquireEntraToken }) => {
        acquireEntraToken(false).then((token) => {
            import('./connection.js').then(({ setEntraToken }) => {
                setEntraToken(token);
                console.log(`[Daemon] Entra token loaded from cache: ${token.email}`);
                startDaemon();
            });
        }).catch((err) => {
            console.warn(`[Daemon] Entra token not available from cache: ${err.message}`);
            console.warn('[Daemon] Agent will attempt token refresh on connection.');
            console.warn('[Daemon] Run "agentlink-client entra-login" to re-authenticate.');
            // Keep entra enabled — connection.ts will try refreshEntraToken on registration
            // and start a retry timer if that fails too
            startDaemon();
        });
    });
}
else {
    startDaemon();
}
function startDaemon() {
    start(config, true).catch((err) => {
        console.error(`daemon: ${err.message}`);
        process.exit(1);
    });
}
//# sourceMappingURL=daemon.js.map