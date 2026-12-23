export const KUGOU_CONCEPT_SOURCE = 'kg_concept';
export const KUGOU_CONCEPT_ID_PREFIX = 'kgc_';

export type KugouPlaybackQuality = '128k' | '320k' | 'flac';
export type KugouAccountStatus = 'SIGNED_OUT' | 'RESTORING' | 'SIGNED_IN' | 'EXPIRED';
export type KugouClaimStatus =
    | 'IDLE'
    | 'CHECKING'
    | 'CLAIMED'
    | 'ALREADY_CLAIMED'
    | 'NOT_CLAIMED'
    | 'INELIGIBLE'
    | 'ERROR'
    | 'NEED_LOGIN'
    | 'NEED_OFFICIAL_APP';
export type KugouClaimTrigger = 'auto' | 'manual' | 'check';

export interface IKugouClaimRecord {
    day: string;
    status: KugouClaimStatus;
    message: string;
    checkedAt: number | null;
    claimedAt: number | null;
    trigger: KugouClaimTrigger | null;
}
export type KugouRadioModeKey = 'heart' | 'niche' | 'peak';
export type KugouCollectionType = 'playlist' | 'rank';
export type KugouPlaybackAccess = 'FULL' | 'PREVIEW' | 'UNKNOWN';

export interface IKugouTrackInfo {
    version: number;
    hash: string;
    album_id: string;
    album_audio_id: string;
    hash_320: string;
    hash_flac: string;
}

export interface IKugouSession {
    guid: string;
    dfid: string;
    userId: string;
    token: string;
    t1: string;
    nickname: string;
    vipType: string;
    vipToken: string;
    renewedAt: number;
    accountScope: string;
    accountExpired: boolean;
}

export interface IKugouAccountState {
    status: KugouAccountStatus;
    userId: string | null;
    nickname: string;
    vipDescription: string;
    autoClaimVip: boolean;
    claimStatus: KugouClaimStatus;
    claimMessage: string;
    lastClaimCheck: number | null;
    lastClaimAt: number | null;
    lastClaimTrigger: KugouClaimTrigger | null;
    lastClaimDay: string;
    error: string | null;
    accountScope: string | null;
}

export interface IKugouQrLogin {
    key: string;
    url: string;
}

export interface IKugouQrStatus {
    status: number;
    message: string;
}

export interface IKugouLoginAccount {
    userId: string;
    nickname: string;
}

export class KugouAccountSelectionError extends Error {
    public readonly accounts: IKugouLoginAccount[];

    constructor(accounts: IKugouLoginAccount[]) {
        super('请选择要登录的酷狗账号');
        this.name = 'KugouAccountSelectionError';
        this.accounts = accounts;
    }
}

export interface IKugouCollection {
    id: string;
    title: string;
    coverUrl: string | null;
    description: string;
    songs: IMusic.IMusicItem[];
}

export interface IKugouSongPage {
    songs: IMusic.IMusicItem[];
    hasMore: boolean;
    title: string;
    description: string;
    coverUrl: string | null;
}

export interface IKugouCollectionPage {
    collections: IKugouCollection[];
    hasMore: boolean;
}

export interface IKugouHomeData {
    radioSongs: IMusic.IMusicItem[];
    dailySongs: IMusic.IMusicItem[];
    playlists: IKugouCollection[];
    ranks: IKugouCollection[];
    newSongs: IMusic.IMusicItem[];
    errors: Record<string, string>;
}

export interface IKugouAccountPlaylist {
    listId: string;
    globalId: string;
    ownGlobalId: string;
    creatorId: string;
    title: string;
    coverUrl: string | null;
    songCount: number | null;
    isDefault: boolean;
    isCollected: boolean;
}

export interface IKugouAccountPage<T> {
    items: T[];
    rawCount: number;
    total: number | null;
    fingerprint: string;
}

export interface IKugouResolvedStream {
    urls: string[];
    expiresAt: number;
    access: KugouPlaybackAccess;
    /** 服务端实际返回的音频档位，可能与请求档位不同（发生降档） */
    quality: KugouPlaybackQuality;
    format: string;
    bitRate: number | null;
}

export interface IKugouHttpRequest {
    url: string;
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
}

export interface IKugouHttpResponse {
    statusCode: number;
    headers: Record<string, string>;
    body?: string;
    bytes?: number[] | Uint8Array;
}

export type IKugouTransport = (request: IKugouHttpRequest) => Promise<IKugouHttpResponse>;

export interface IKugouSessionStore {
    read(): Promise<Partial<IKugouSession> | null>;
    write(session: IKugouSession): Promise<void>;
    clear(): Promise<void>;
}

export interface IKugouPreferenceStore {
    get(key: string): string | null;
    set(key: string, value: string | null): void;
}
