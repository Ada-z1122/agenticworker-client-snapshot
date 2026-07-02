type SendFn = (msg: Record<string, unknown>) => void;
export declare function handleCreateTeam(msg: {
    instruction: string;
    template?: string;
    leadPrompt?: string;
    agents?: Record<string, unknown>;
}, workDir: string, send: SendFn): void;
export declare function handleDissolveTeam(): void;
export declare function handleListTeams(workDir: string | undefined, send: SendFn): void;
export declare function handleGetTeam(msg: {
    teamId: string;
}, send: SendFn): void;
export declare function handleGetTeamAgentHistory(msg: {
    teamId: string;
    agentId: string;
}, send: SendFn): void;
export declare function handleDeleteTeam(msg: {
    teamId: string;
}, send: SendFn): void;
export declare function handleRenameTeam(msg: {
    teamId: string;
    newTitle: string;
}, send: SendFn): void;
export {};
