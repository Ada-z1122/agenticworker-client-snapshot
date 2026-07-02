import { execSync } from 'child_process';
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { getLogDir, loadRuntimeState, clearRuntimeState, killProcess, isProcessAlive, } from './config.js';
const SERVICE_NAME = 'agentlink';
const LAUNCHD_LABEL = 'com.agentlink.agent';
function getCliPath() {
    const __filename = fileURLToPath(import.meta.url);
    return resolve(dirname(__filename), 'cli.js');
}
function getNodePath() {
    return process.execPath;
}
/** Build extra CLI args string for password (used in systemd/bat templates). */
function buildExtraArgs(config) {
    let args = '';
    if (config.password)
        args += ` --password "${config.password}"`;
    if (config.msentra)
        args += ' --msentra';
    else if (config.entra)
        args += ' --entra';
    return args;
}
/** Build extra plist <string> entries for password (used in launchd template). */
function buildPlistExtraArgs(config) {
    let entries = '';
    if (config.password) {
        entries += `        <string>--password</string>\n        <string>${config.password}</string>\n`;
    }
    if (config.msentra) {
        entries += `        <string>--msentra</string>\n`;
    }
    else if (config.entra) {
        entries += `        <string>--entra</string>\n`;
    }
    return entries;
}
// ── Linux (systemd) ──
function isRoot() {
    return process.getuid?.() === 0;
}
function getSystemdUnitPath() {
    if (isRoot()) {
        return join('/etc/systemd/system', `${SERVICE_NAME}.service`);
    }
    return join(homedir(), '.config', 'systemd', 'user', `${SERVICE_NAME}.service`);
}
function systemctl(...args) {
    const cmd = isRoot()
        ? `systemctl ${args.join(' ')}`
        : `systemctl --user ${args.join(' ')}`;
    execSync(cmd);
}
function generateSystemdUnit(config) {
    const nodePath = getNodePath();
    const cliPath = getCliPath();
    const logDir = getLogDir();
    const nodeBinDir = dirname(nodePath);
    const extraArgs = buildExtraArgs(config);
    const userSection = isRoot()
        ? ''
        : `Environment=PATH=${nodeBinDir}:${homedir()}/.local/bin:${homedir()}/.npm-global/bin:/usr/local/bin:/usr/bin:/bin\n`;
    return `[Unit]
Description=AgentLink Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${nodePath} ${cliPath} start --server "${config.server}" --dir "${config.dir}" --name "${config.name}"${extraArgs}
WorkingDirectory=${config.dir}
Restart=on-failure
RestartSec=10
${userSection}StandardOutput=append:${logDir}/agent.log
StandardError=append:${logDir}/agent.err

[Install]
WantedBy=${isRoot() ? 'multi-user.target' : 'default.target'}
`;
}
function linuxInstall(config) {
    const unitPath = getSystemdUnitPath();
    mkdirSync(dirname(unitPath), { recursive: true });
    mkdirSync(getLogDir(), { recursive: true });
    writeFileSync(unitPath, generateSystemdUnit(config));
    systemctl('daemon-reload');
    systemctl('enable', SERVICE_NAME);
    // Only start via systemd if no agent is already running
    const state = loadRuntimeState();
    if (state?.pid && isProcessAlive(state.pid)) {
        console.log(`Agent is already running (PID ${state.pid}). Skipping start.`);
        console.log(`Service will manage the agent on next boot.`);
    }
    else {
        systemctl('start', SERVICE_NAME);
    }
    const scope = isRoot() ? 'system' : 'user';
    const ctl = isRoot() ? 'systemctl' : 'systemctl --user';
    const jctl = isRoot() ? 'journalctl' : 'journalctl --user';
    console.log(`Service installed and started (${scope}-level).`);
    console.log(`\nUnit file: ${unitPath}`);
    console.log('\nUseful commands:');
    console.log(`  ${ctl} status ${SERVICE_NAME}`);
    console.log(`  ${jctl} -u ${SERVICE_NAME} -f`);
    if (!isRoot()) {
        console.log('\nTo run when not logged in:');
        console.log('  sudo loginctl enable-linger $(whoami)');
    }
}
function linuxUninstall() {
    try {
        systemctl('stop', `${SERVICE_NAME} 2>/dev/null`);
    }
    catch { }
    try {
        systemctl('disable', `${SERVICE_NAME} 2>/dev/null`);
    }
    catch { }
    const unitPath = getSystemdUnitPath();
    if (existsSync(unitPath)) {
        unlinkSync(unitPath);
    }
    try {
        systemctl('daemon-reload');
    }
    catch { }
    console.log('Service uninstalled.');
}
// ── macOS (launchd plist) ──
function getLaunchdPlistPath() {
    return join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}
function generateLaunchdPlist(config) {
    const nodePath = getNodePath();
    const cliPath = getCliPath();
    const logDir = getLogDir();
    const extraEntries = buildPlistExtraArgs(config);
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${nodePath}</string>
        <string>${cliPath}</string>
        <string>start</string>
        <string>--server</string>
        <string>${config.server}</string>
        <string>--dir</string>
        <string>${config.dir}</string>
        <string>--name</string>
        <string>${config.name}</string>
${extraEntries}    </array>
    <key>WorkingDirectory</key>
    <string>${config.dir}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    <string>${logDir}/agent.log</string>
    <key>StandardErrorPath</key>
    <string>${logDir}/agent.err</string>
</dict>
</plist>
`;
}
function macInstall(config) {
    const plistPath = getLaunchdPlistPath();
    mkdirSync(dirname(plistPath), { recursive: true });
    mkdirSync(getLogDir(), { recursive: true });
    if (existsSync(plistPath)) {
        try {
            execSync(`launchctl unload "${plistPath}" 2>/dev/null`);
        }
        catch { }
    }
    writeFileSync(plistPath, generateLaunchdPlist(config));
    // Only load/start via launchd if no agent is already running
    const state = loadRuntimeState();
    if (state?.pid && isProcessAlive(state.pid)) {
        console.log('Service installed. Agent is already running — skipping start.');
        console.log(`Service will manage the agent on next boot.`);
    }
    else {
        execSync(`launchctl load "${plistPath}"`);
        console.log('Service installed and started.');
    }
    console.log(`\nPlist file: ${plistPath}`);
    console.log('\nUseful commands:');
    console.log(`  launchctl list | grep ${LAUNCHD_LABEL}`);
}
function macUninstall() {
    const plistPath = getLaunchdPlistPath();
    if (existsSync(plistPath)) {
        try {
            execSync(`launchctl unload "${plistPath}"`);
        }
        catch { }
        unlinkSync(plistPath);
    }
    console.log('Service uninstalled.');
}
// ── Windows (Startup folder .bat) ──
function getStartupBatPath() {
    const startupDir = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    return join(startupDir, `${SERVICE_NAME}.bat`);
}
function generateStartupBat(config) {
    const nodePath = getNodePath();
    const cliPath = getCliPath();
    const extraArgs = buildExtraArgs(config);
    return `@echo off\r\n"${nodePath}" "${cliPath}" start --daemon --server "${config.server}" --dir "${config.dir}" --name "${config.name}"${extraArgs}\r\n`;
}
function winInstall(config) {
    mkdirSync(getLogDir(), { recursive: true });
    const batPath = getStartupBatPath();
    writeFileSync(batPath, generateStartupBat(config));
    console.log('Startup script installed.');
    console.log(`\nStartup file: ${batPath}`);
    // Only start the agent if one isn't already running
    const state = loadRuntimeState();
    if (state?.pid && isProcessAlive(state.pid)) {
        console.log(`\nAgent is already running (PID ${state.pid}). Skipping start.`);
        console.log(`  URL: ${state.sessionUrl}`);
    }
    else {
        console.log('\nStarting agent now...');
        try {
            execSync(`"${getNodePath()}" "${getCliPath()}" start --daemon --server "${config.server}" --dir "${config.dir}" --name "${config.name}"${buildExtraArgs(config)}`, { stdio: 'inherit', windowsHide: true });
        }
        catch {
            console.error('Failed to start agent. Check logs in ~/.agentlink/logs/');
        }
    }
}
function winUninstall() {
    const batPath = getStartupBatPath();
    if (existsSync(batPath)) {
        unlinkSync(batPath);
        console.log(`Removed startup file: ${batPath}`);
    }
    // Stop running agent if any
    const state = loadRuntimeState();
    if (state?.pid && isProcessAlive(state.pid)) {
        console.log(`Stopping agent (PID ${state.pid})...`);
        killProcess(state.pid);
        clearRuntimeState();
    }
    console.log('Service uninstalled.');
}
// ── Platform dispatch ──
/** Check whether the auto-start service is already installed on this platform. */
export function isServiceInstalled() {
    const p = process.platform;
    try {
        if (p === 'linux')
            return existsSync(getSystemdUnitPath());
        if (p === 'darwin')
            return existsSync(getLaunchdPlistPath());
        if (p === 'win32')
            return existsSync(getStartupBatPath());
    }
    catch { /* swallow */ }
    return false;
}
export function serviceInstall(config) {
    const p = process.platform;
    console.log('Installing AgentLink service...');
    console.log(`  Server:    ${config.server}`);
    console.log(`  Directory: ${config.dir}`);
    console.log(`  Name:      ${config.name}`);
    console.log('');
    if (p === 'linux')
        linuxInstall(config);
    else if (p === 'darwin')
        macInstall(config);
    else if (p === 'win32')
        winInstall(config);
    else {
        console.error(`Unsupported platform: ${p}`);
        console.error('Run the agent directly: agentlink-client start --daemon');
        process.exit(1);
    }
}
export function serviceUninstall() {
    const p = process.platform;
    console.log('Uninstalling AgentLink service...');
    if (p === 'linux')
        linuxUninstall();
    else if (p === 'darwin')
        macUninstall();
    else if (p === 'win32')
        winUninstall();
    else {
        console.error(`Unsupported platform: ${p}`);
        process.exit(1);
    }
}
//# sourceMappingURL=service.js.map