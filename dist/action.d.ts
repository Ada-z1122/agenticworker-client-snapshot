export interface ActionIndexEntry {
    action_item_id: string;
    recap_id: string | null;
    sidecar_action_index: number | null;
    owner: string;
    action_text: string;
    status: string;
    due: string | null;
    session_id: string | null;
    created_at: string;
    updated_at: string;
    item_path: string;
    source_type: string;
    source_ref: string | null;
    source_display?: string | null;
    source_link?: string | null;
    meeting_name?: string;
    work_dir?: string;
    session_cwd?: string | null;
}
export declare function listActions(): Promise<ActionIndexEntry[]>;
export declare function getActionDetail(actionItemId: string): Promise<Record<string, unknown>>;
export declare function startAction(actionItemId: string, sessionId: string): Promise<Record<string, unknown>>;
