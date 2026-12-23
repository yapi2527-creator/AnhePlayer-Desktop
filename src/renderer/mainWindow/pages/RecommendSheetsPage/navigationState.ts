export interface RecommendSheetsSnapshot {
    pluginHash: string;
    tag: IMedia.IUnique;
    sheets: IMusic.IMusicSheetItem[];
    isEnd: boolean;
    page: number;
    scrollTop: number;
}

// 只保留最近的浏览历史快照，不落盘，也不按所有平台和标签无限积累列表。
const MAX_SNAPSHOTS = 8;
const snapshots = new Map<string, RecommendSheetsSnapshot>();

export function getRecommendSheetsSnapshot(locationKey: string) {
    return snapshots.get(locationKey);
}

export function saveRecommendSheetsSnapshot(
    locationKey: string,
    snapshot: RecommendSheetsSnapshot,
) {
    snapshots.delete(locationKey);
    snapshots.set(locationKey, snapshot);
    if (snapshots.size > MAX_SNAPSHOTS) {
        const oldestKey = snapshots.keys().next().value;
        if (oldestKey !== undefined) snapshots.delete(oldestKey);
    }
}
