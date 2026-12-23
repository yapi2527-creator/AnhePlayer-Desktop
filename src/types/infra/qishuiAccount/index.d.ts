export interface IQishuiUserProfile {
    uid: string;
    nickname: string;
    avatarUrl?: string | null;
    douyinId?: string;
    isVip?: boolean;
}

export interface IQishuiAccountStatus {
    connected: boolean;
    profile: IQishuiUserProfile | null;
    /** 当前账号会话标记；账号切换或退出后变化，用于丢弃旧账号响应 */
    scope?: string | null;
}

export interface IQishuiQrTicket {
    token: string;
    /** 二维码内容（抖音授权深链） */
    scanUrl: string;
    /** 上游下发的官方二维码 PNG（base64，无前缀） */
    qrcode?: string | null;
    expiresAt: number;
}

export type IQishuiQrStatus = 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'failed';

export interface IQishuiQrCheck {
    status: IQishuiQrStatus;
    message: string;
    authCode?: string;
}

export interface IQishuiPlaylistItem {
    id: string;
    name: string;
    creator?: string;
    songCount?: number;
    artwork?: string;
}

export interface IQishuiPlaylistPage {
    items: IQishuiPlaylistItem[];
}

export interface IQishuiPlaylistTracks {
    title: string;
    songs: IMusic.IMusicItem[];
    /** null 表示已到底；undefined 表示服务端未提供下一页游标 */
    nextCursor?: string | null;
}

/** 汽水音乐账号渲染层接口 */
export interface IQishuiAccountBridge {
    getStatus(force?: boolean): Promise<IQishuiAccountStatus>;
    createQr(): Promise<IQishuiQrTicket>;
    checkQr(token: string): Promise<IQishuiQrCheck>;
    completeQrLogin(authCode: string): Promise<IQishuiAccountStatus>;
    logout(): Promise<boolean>;
    getPlaylists(collected: boolean, expectedScope: string): Promise<IQishuiPlaylistPage>;
    getPlaylistTracks(
        playlistId: string,
        cursor: string | null,
        expectedScope: string,
    ): Promise<IQishuiPlaylistTracks>;
    onStatusChanged(callback: (status: IQishuiAccountStatus) => void): () => void;
}
