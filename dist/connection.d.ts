import type { AgentConfig } from './config.js';
import { type EntraToken } from './entra.js';
/**
 * Set the Entra token for this connection. Called before connect()
 * after the CLI acquires the token (interactive browser flow or cache).
 */
export declare function setEntraToken(token: EntraToken): void;
/**
 * Connect to the relay server. Returns the sessionId on first successful registration.
 * Reconnects are handled internally — this Promise only covers the initial connect.
 */
export declare function connect(config: AgentConfig): Promise<string>;
/** Get the E2E key for embedding in the session URL. */
export declare function getE2EKey(): Uint8Array | null;
export declare function disconnect(): void;
export declare function send(msg: Record<string, unknown>): void;
/**
 * Called when a recap chat session starts to check if it's linked to an action item.
 * If so, calls CLI `start` to transition the action item to 'running' status.
 */
export declare function checkPendingActionItem(conversationId: string, claudeSessionId: string): void;
