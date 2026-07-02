/**
 * Entra ID (Azure AD) authentication for the agent.
 *
 * Token lifecycle:
 *   1. Check ~/.agentlink/entra-token.json cache
 *   2. If valid → return silently
 *   3. If expired but refresh token valid → silent refresh
 *   4. Otherwise → interactive browser flow (opens system browser)
 *
 * Uses acquireTokenInteractive which opens the system browser on the managed
 * device, satisfying Conditional Access / Intune device compliance policies.
 * The cached token file stores the MSAL token cache serialized by msal-node.
 */
import { PublicClientApplication, LogLevel } from '@azure/msal-node';
import { execFile, spawn } from 'child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { CONFIG_DIR, loadConfig } from './config.js';
const TOKEN_CACHE_FILE = join(CONFIG_DIR, 'entra-token.json');
// Default client ID and tenant (shared Entra app registration with server).
// Can be overridden via ENTRA_CLIENT_ID / ENTRA_TENANT_ID env vars, or via
// `entraClientId` / `entraTenantId` fields in ~/.agentlink/config.json.
// Priority: env var > config file > default.
const DEFAULT_ENTRA_CLIENT_ID = '4c87999d-33ec-4675-aeb0-7dc1c17f536b';
const DEFAULT_ENTRA_TENANT_ID = '72f988bf-86f1-41af-91ab-2d7cd011db47';
function resolveEntraIds() {
    const fileConfig = loadConfig();
    const clientId = process.env.ENTRA_CLIENT_ID
        || fileConfig.entraClientId
        || DEFAULT_ENTRA_CLIENT_ID;
    const tenantId = process.env.ENTRA_TENANT_ID
        || fileConfig.entraTenantId
        || DEFAULT_ENTRA_TENANT_ID;
    return {
        clientId,
        tenantId,
        authority: `https://login.microsoftonline.com/${tenantId}`,
    };
}
// Scopes: openid + profile for ID token with oid/email claims
const SCOPES = ['openid', 'profile', 'email', 'offline_access'];
let msalApp = null;
function getMsalApp() {
    if (msalApp)
        return msalApp;
    const { clientId, authority } = resolveEntraIds();
    msalApp = new PublicClientApplication({
        auth: {
            clientId,
            authority,
        },
        system: {
            loggerOptions: {
                logLevel: LogLevel.Warning,
                loggerCallback: (_level, message) => {
                    console.error(`[Entra] ${message}`);
                },
            },
        },
    });
    // Load cached tokens
    loadCache();
    return msalApp;
}
export function loadCache() {
    if (!msalApp)
        return;
    try {
        if (existsSync(TOKEN_CACHE_FILE)) {
            const data = readFileSync(TOKEN_CACHE_FILE, 'utf-8');
            msalApp.getTokenCache().deserialize(data);
        }
    }
    catch (err) {
        console.warn('[Entra] Failed to load token cache:', err.message);
    }
}
function saveCache() {
    if (!msalApp)
        return;
    try {
        if (!existsSync(CONFIG_DIR)) {
            mkdirSync(CONFIG_DIR, { recursive: true });
        }
        const data = msalApp.getTokenCache().serialize();
        writeFileSync(TOKEN_CACHE_FILE, data, { encoding: 'utf-8', mode: 0o600 });
    }
    catch (err) {
        console.warn('[Entra] Failed to save token cache:', err.message);
    }
}
/**
 * Try to acquire a token silently from cache or via refresh token.
 * Returns null if interactive auth is required.
 */
async function acquireTokenSilent() {
    const app = getMsalApp();
    const cache = app.getTokenCache();
    const accounts = await cache.getAllAccounts();
    if (accounts.length === 0)
        return null;
    // Use the first account (single-user agent)
    const account = accounts[0];
    try {
        const result = await app.acquireTokenSilent({
            scopes: SCOPES,
            account,
            forceRefresh: true, // Always get a fresh ID token — cached ones may be expired
        });
        saveCache();
        return result;
    }
    catch (err) {
        // Silent acquisition failed — need interactive login
        console.warn('[Entra] Silent token acquisition failed:', err.message);
        return null;
    }
}
/**
 * Open a URL in the system browser. On Windows, writes a temp HTML redirect
 * file to avoid `cmd /c start` mangling URL query parameters (& as separator).
 */
function openBrowser(url) {
    return new Promise((resolve, reject) => {
        if (process.platform === 'win32') {
            // cmd /c start treats '&' as command separator, truncating the URL.
            // Write a temp HTML file that redirects to the full URL instead.
            const tmpFile = join(CONFIG_DIR, 'entra-redirect.html');
            if (!existsSync(CONFIG_DIR))
                mkdirSync(CONFIG_DIR, { recursive: true });
            writeFileSync(tmpFile, `<html><head><meta http-equiv="refresh" content="0;url=${url}"></head></html>`);
            const child = spawn('cmd', ['/c', 'start', '', tmpFile], { stdio: 'ignore', windowsHide: true });
            child.on('error', reject);
            child.on('close', () => resolve());
        }
        else {
            const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
            execFile(cmd, [url], (err) => err ? reject(err) : resolve());
        }
    });
}
/**
 * Build a polished HTML page shown in the user's browser after successful login.
 * Includes AgenticWorker branding, checkmark animation, and auto-close countdown.
 */
function buildSuccessTemplate() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>AgenticWorker — Signed In</title>
<style>
  @font-face {
    font-family: 'Space Grotesk';
    font-style: normal;
    font-weight: 300 700;
    font-display: swap;
    src: url('/vendor/SpaceGrotesk-latin.woff2') format('woff2');
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Space Grotesk', system-ui, sans-serif;
    background: #f7f8fa;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #1f2937;
  }
  .card {
    background: #ffffff;
    border: 1px solid #e5e7eb;
    border-radius: 12px;
    padding: 40px 48px;
    text-align: center;
    max-width: 520px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.06);
  }
  .logo {
    font-size: 14px;
    font-weight: 600;
    color: #6b7280;
    margin-bottom: 24px;
  }
  .checkmark {
    width: 56px; height: 56px;
    margin: 0 auto 20px;
    border-radius: 50%;
    background: #ecfdf5;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  h1 {
    font-size: 18px;
    font-weight: 600;
    margin-bottom: 8px;
    color: #111827;
  }
  p {
    color: #6b7280;
    font-size: 14px;
    line-height: 1.5;
  }
  .countdown {
    margin-top: 20px;
    padding-top: 16px;
    border-top: 1px solid #f3f4f6;
    font-size: 12px;
    color: #9ca3af;
  }
  #seconds { color: #374151; font-weight: 600; }
</style>
</head>
<body>
  <div class="card">
    <div class="logo">AgenticWorker</div>
    <div class="checkmark">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="20 6 9 17 4 12"></polyline>
      </svg>
    </div>
    <h1>Signed in successfully</h1>
    <p>Protected by Microsoft Entra — only you can access this session.</p>
    <p style="margin-top:10px;font-size:12px;color:#9ca3af;">You can close this window and return to your terminal.</p>
    <div class="countdown">This window closes in <span id="seconds">5</span>s</div>
  </div>
  <script>
    let n = 5;
    const el = document.getElementById('seconds');
    const t = setInterval(() => {
      n -= 1;
      if (el) el.textContent = String(n);
      if (n <= 0) { clearInterval(t); window.close(); }
    }, 1000);
  </script>
</body>
</html>`;
}
/**
 * Build an HTML error page with AgenticWorker branding. MSAL replaces {{error}} with
 * the error message before serving to the browser.
 */
function buildErrorTemplate() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>AgenticWorker — Sign-in Failed</title>
<style>
  @font-face {
    font-family: 'Space Grotesk';
    font-style: normal;
    font-weight: 300 700;
    font-display: swap;
    src: url('/vendor/SpaceGrotesk-latin.woff2') format('woff2');
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Space Grotesk', system-ui, sans-serif;
    background: #f7f8fa;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #1f2937;
  }
  .card {
    background: #ffffff;
    border: 1px solid #e5e7eb;
    border-radius: 12px;
    padding: 40px 48px;
    text-align: center;
    max-width: 480px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.06);
  }
  .logo {
    font-size: 14px;
    font-weight: 600;
    color: #6b7280;
    margin-bottom: 24px;
  }
  .icon {
    width: 56px; height: 56px;
    margin: 0 auto 20px;
    border-radius: 50%;
    background: #fef2f2;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  h1 { font-size: 18px; font-weight: 600; margin-bottom: 8px; color: #111827; }
  p { color: #6b7280; font-size: 14px; line-height: 1.5; }
  .error-box {
    margin-top: 20px;
    padding: 12px 14px;
    background: #fef2f2;
    border: 1px solid #fecaca;
    border-radius: 8px;
    font-family: Consolas, "Courier New", monospace;
    font-size: 12px;
    color: #b91c1c;
    text-align: left;
    word-break: break-word;
  }
  .hint {
    margin-top: 16px;
    padding-top: 14px;
    border-top: 1px solid #f3f4f6;
    font-size: 12px;
    color: #9ca3af;
  }
</style>
</head>
<body>
  <div class="card">
    <div class="logo">AgenticWorker</div>
    <div class="icon">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
        <line x1="18" y1="6" x2="6" y2="18"></line>
        <line x1="6" y1="6" x2="18" y2="18"></line>
      </svg>
    </div>
    <h1>Sign-in failed</h1>
    <p>We couldn't complete authentication with Microsoft Entra.</p>
    <div class="error-box">{{error}}</div>
    <div class="hint">Close this window and try again in your terminal.</div>
  </div>
</body>
</html>`;
}
/**
 * Interactive browser login. Opens the system browser on the managed device,
 * which satisfies Conditional Access / Intune device compliance policies.
 * Uses MSAL's default loopback server (random port) for the auth code redirect.
 * Azure allows any localhost port for public client apps without explicit registration.
 */
async function acquireTokenInteractive() {
    const app = getMsalApp();
    const request = {
        scopes: SCOPES,
        openBrowser,
        successTemplate: buildSuccessTemplate(),
        errorTemplate: buildErrorTemplate(),
    };
    const result = await app.acquireTokenInteractive(request);
    saveCache();
    return result;
}
/**
 * Acquire an Entra ID token for agent authentication.
 *
 * Strategy:
 *   1. Try silent (cached/refresh) → no user interaction
 *   2. If interactive needed:
 *      - Opens system browser for login (satisfies Conditional Access)
 *      - No TTY requirement — browser handles the UI
 */
export async function acquireEntraToken(allowInteractive = true) {
    // Try silent first
    const silent = await acquireTokenSilent();
    if (silent?.idToken) {
        const claims = parseIdTokenClaims(silent.idToken);
        console.log(`[Entra] Authenticated silently as ${claims.email}`);
        return {
            idToken: silent.idToken,
            email: claims.email,
            oid: claims.oid,
        };
    }
    // Need interactive auth
    if (!allowInteractive) {
        throw new Error('Entra token expired or not found. Run "agentlink-client entra-login" to re-authenticate.');
    }
    console.log('[Entra] Opening browser for authentication...');
    let result;
    try {
        result = await acquireTokenInteractive();
    }
    catch (err) {
        console.error('[Entra] Interactive authentication failed:', err.message);
        throw err;
    }
    if (!result.idToken) {
        throw new Error('Interactive login did not return an ID token');
    }
    const claims = parseIdTokenClaims(result.idToken);
    console.log(`[Entra] Authenticated as ${claims.email}`);
    return {
        idToken: result.idToken,
        email: claims.email,
        oid: claims.oid,
    };
}
/**
 * Re-acquire a fresh token (e.g., when the server reports token_expired).
 * Forces a refresh from cache, or interactive if refresh fails.
 */
export async function refreshEntraToken(allowInteractive = false) {
    // Force cache reload in case it was modified externally
    loadCache();
    return acquireEntraToken(allowInteractive);
}
/**
 * Parse the basic claims from an ID token (JWT) without full verification.
 * Agent doesn't need to verify the token — the server does that.
 */
export function parseIdTokenClaims(idToken) {
    try {
        const parts = idToken.split('.');
        if (parts.length !== 3)
            throw new Error('Invalid JWT format');
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        return {
            oid: payload.oid || '',
            email: payload.preferred_username || payload.email || 'unknown',
        };
    }
    catch (err) {
        console.warn('[Entra] Failed to parse ID token claims:', err.message);
        return { oid: '', email: 'unknown' };
    }
}
/**
 * Check if there is a cached Entra token without acquiring one.
 */
/**
 * Extract the `exp` claim (Unix timestamp) from a JWT without verification.
 */
export function getTokenExp(idToken) {
    try {
        const parts = idToken.split('.');
        if (parts.length !== 3)
            return null;
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        return typeof payload.exp === 'number' ? payload.exp : null;
    }
    catch {
        return null;
    }
}
/**
 * Check if a JWT token is expired (based on `exp` claim vs current time).
 */
export function isTokenExpired(idToken) {
    const exp = getTokenExp(idToken);
    if (!exp)
        return true; // Can't parse → treat as expired
    return exp < Date.now() / 1000;
}
export async function hasCachedToken() {
    try {
        const app = getMsalApp();
        const accounts = await app.getTokenCache().getAllAccounts();
        return accounts.length > 0;
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=entra.js.map