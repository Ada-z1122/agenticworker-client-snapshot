export interface BriefingEntry {
    date: string;
    title: string;
    tldr: string;
    action_today: number;
    action_week: number;
    fyi_count: number;
    file_size: number;
}
export declare function listBriefings(brainHome: string): Promise<BriefingEntry[]>;
export declare function getBriefingDetail(brainHome: string, date: string): Promise<{
    date: string;
    content: string;
}>;
