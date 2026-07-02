import type { AgentConfig } from './config.js';
/** Check whether the auto-start service is already installed on this platform. */
export declare function isServiceInstalled(): boolean;
export declare function serviceInstall(config: AgentConfig): void;
export declare function serviceUninstall(): void;
