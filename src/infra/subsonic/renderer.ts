import { tauriInvoke } from '@infra/tauriBridge/ipc';

export type SubsonicAuthMode = 'TOKEN' | 'API_KEY';
export type SubsonicLibraryKind = 'songs' | 'albums' | 'artists' | 'playlists' | 'favorites';

export interface SubsonicAccountInput {
    id?: string;
    name: string;
    baseUrl: string;
    username: string;
    secret: string;
    authMode: SubsonicAuthMode;
}

export interface SubsonicAccount {
    id: string;
    name: string;
    baseUrl: string;
    username: string;
    authMode: SubsonicAuthMode;
    serverType: string;
    serverVersion: string;
    apiVersion: string;
    openSubsonic: boolean;
    extensions: string[];
}

export interface SubsonicServerInfo {
    serverType: string;
    serverVersion: string;
    apiVersion: string;
    openSubsonic: boolean;
    extensions: string[];
}

export interface SubsonicItem {
    id: string;
    platform: string;
    title: string;
    name?: string;
    artist?: string;
    album?: string;
    artwork?: string;
    worksNum?: number;
    description?: string;
    duration?: number;
    coverArtId?: string;
}

/** 与 Rust 端 ALBUM_PAGE_SIZE 保持一致，用于判断是否还有下一页 */
export const SUBSONIC_ALBUMS_PAGE_SIZE = 50;

const service = {
    listAccounts: () => tauriInvoke<SubsonicAccount[]>('subsonic_accounts'),
    test: (account: SubsonicAccountInput) =>
        tauriInvoke<SubsonicServerInfo>('subsonic_test', { account }),
    save: (account: SubsonicAccountInput) =>
        tauriInvoke<SubsonicAccount>('subsonic_save', { account }),
    remove: async (id: string) => {
        await tauriInvoke<void>('subsonic_delete', { id });
        forgetAccountArtwork(id);
    },
    list: (accountId: string, kind: 'albums' | 'artists' | 'playlists' | 'favorites', offset = 0) =>
        tauriInvoke<SubsonicItem[]>('subsonic_list', { accountId, kind, offset }),
    search: (accountId: string, query: string, kind: SubsonicLibraryKind) =>
        tauriInvoke<SubsonicItem[]>('subsonic_search', { accountId, query, kind }),
    detail: (accountId: string, kind: 'albums' | 'artists' | 'playlists', itemId: string) =>
        tauriInvoke<IMusic.IMusicItem[]>('subsonic_detail', { accountId, kind, itemId }),
    streamUrl: (accountId: string, songId: string) =>
        tauriInvoke<string>('subsonic_stream_url', { accountId, songId }),
    lyrics: (accountId: string, songId: string) =>
        tauriInvoke<string | null>('subsonic_lyrics', { accountId, songId }),
    cover: (accountId: string, coverId: string, size?: number) =>
        tauriInvoke<ArrayBuffer | Uint8Array | number[]>('subsonic_cover', {
            accountId,
            coverId,
            size,
        }),
    star: (accountId: string, songId: string, starred: boolean) =>
        tauriInvoke<void>('subsonic_star', { accountId, songId, starred }),
};

export function parseSubsonicPlatform(platform: string): string | null {
    return platform.startsWith('subsonic:') ? platform.slice('subsonic:'.length) || null : null;
}

// 封面并发上限：列表按需懒加载时限制并发，避免同时打满 IPC 与服务端。
const MAX_CONCURRENT_COVERS = 4;
// 封面缓存按字符数估算内存预算，超限时淘汰最久未使用的封面。
const ARTWORK_CACHE_MAX_CHARS = 32 * 1024 * 1024;
// 缺失或无效封面的失败冷却时间，避免列表滚动时反复打无效请求。
const FAILED_ARTWORK_COOLDOWN_MS = 60_000;
const artworkCache = new Map<string, string>();
const artworkPending = new Map<string, Promise<string | undefined>>();
const artworkFailedAt = new Map<string, number>();
let artworkCacheChars = 0;
let activeCovers = 0;

interface CoverWaiter {
    grant: () => void;
}

const coverWaiters: CoverWaiter[] = [];

export interface ResolveSubsonicArtworkOptions {
    /** 向服务端请求缩略图的最大边长（像素），默认不缩放 */
    size?: number;
    /** 组件卸载或切换查询时用于取消尚未开始执行的排队请求 */
    signal?: AbortSignal;
}

export function isSubsonicCoverRef(artwork: string | undefined): artwork is string {
    return Boolean(artwork?.startsWith('subsonic-cover:'));
}

function parseSubsonicCoverRef(
    artwork: string | undefined,
    size?: number,
): { accountId: string; coverId: string; key: string } | null {
    if (!isSubsonicCoverRef(artwork)) return null;
    const [, accountId, coverId] = artwork.split(':');
    if (!accountId || !coverId) return null;
    const sizeKey = size && size > 0 ? String(Math.round(size)) : 'full';
    return { accountId, coverId, key: `${accountId}:${coverId}:${sizeKey}` };
}

function acquireCoverSlot(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (activeCovers < MAX_CONCURRENT_COVERS) {
        activeCovers += 1;
        return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
        const onAbort = () => {
            const index = coverWaiters.indexOf(waiter);
            if (index >= 0) coverWaiters.splice(index, 1);
            resolve(false);
        };
        const waiter: CoverWaiter = {
            grant: () => {
                signal?.removeEventListener('abort', onAbort);
                resolve(true);
            },
        };
        coverWaiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function releaseCoverSlot(): void {
    const next = coverWaiters.shift();
    // 名额直接转交给等待者，activeCovers 保持不变，避免插队导致并发超限
    if (next) next.grant();
    else activeCovers = Math.max(0, activeCovers - 1);
}

function readCachedArtwork(key: string): string | undefined {
    const cached = artworkCache.get(key);
    if (cached === undefined) return undefined;
    artworkCache.delete(key);
    artworkCache.set(key, cached);
    return cached;
}

function isRecentlyFailed(key: string): boolean {
    const failedAt = artworkFailedAt.get(key);
    if (failedAt === undefined) return false;
    if (Date.now() - failedAt < FAILED_ARTWORK_COOLDOWN_MS) return true;
    artworkFailedAt.delete(key);
    return false;
}

function cacheArtwork(key: string, dataUrl: string): void {
    artworkFailedAt.delete(key);
    const previous = artworkCache.get(key);
    if (previous !== undefined) {
        artworkCache.delete(key);
        artworkCacheChars -= previous.length;
    }
    // 单张封面超过预算时只返回不缓存，避免把已有缓存挤空
    if (dataUrl.length > ARTWORK_CACHE_MAX_CHARS) return;
    artworkCache.set(key, dataUrl);
    artworkCacheChars += dataUrl.length;
    while (artworkCacheChars > ARTWORK_CACHE_MAX_CHARS) {
        const oldestKey = artworkCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = artworkCache.get(oldestKey);
        artworkCache.delete(oldestKey);
        artworkCacheChars -= oldest?.length ?? 0;
    }
}

function forgetAccountArtwork(accountId: string): void {
    const prefix = `${accountId}:`;
    for (const key of [...artworkCache.keys()]) {
        if (!key.startsWith(prefix)) continue;
        const value = artworkCache.get(key);
        artworkCache.delete(key);
        artworkCacheChars -= value?.length ?? 0;
    }
    for (const key of [...artworkFailedAt.keys()]) {
        if (key.startsWith(prefix)) artworkFailedAt.delete(key);
    }
}

/** 同步读取已缓存的音乐服务器封面，供组件首帧无闪烁渲染。 */
export function getCachedSubsonicArtwork(
    artwork: string | undefined,
    size?: number,
): string | undefined {
    const parsed = parseSubsonicCoverRef(artwork, size);
    if (!parsed) return artwork;
    return readCachedArtwork(parsed.key);
}

/** 等待进行中的共享请求，但调用方取消时立即返回，不中断底层共享拉取。 */
function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise<T | undefined>((resolve) => {
        const onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            () => {
                signal.removeEventListener('abort', onAbort);
                resolve(undefined);
            },
        );
    });
}

/** Tauri 原始字节响应为 ArrayBuffer；兼容回退通道可能返回的 Uint8Array 或数字数组。 */
function toBytes(
    payload: ArrayBuffer | Uint8Array | number[] | null | undefined,
): Uint8Array | null {
    if (!payload) return null;
    if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
    if (ArrayBuffer.isView(payload)) {
        return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
    }
    if (Array.isArray(payload)) return Uint8Array.from(payload);
    return null;
}

function imageMime(bytes: Uint8Array): string {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
        return 'image/png';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
    if (
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
    )
        return 'image/webp';
    return 'application/octet-stream';
}

function toDataUrl(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return `data:${imageMime(bytes)};base64,${btoa(binary)}`;
}

export async function resolveSubsonicArtwork(
    artwork: string | undefined,
    options?: ResolveSubsonicArtworkOptions,
): Promise<string | undefined> {
    const size = options?.size;
    const signal = options?.signal;
    const parsed = parseSubsonicCoverRef(artwork, size);
    if (!parsed) return artwork;
    if (signal?.aborted) return undefined;
    const { accountId, coverId, key } = parsed;
    const cached = readCachedArtwork(key);
    if (cached) return cached;
    if (isRecentlyFailed(key)) return undefined;
    const existing = artworkPending.get(key);
    if (existing) return awaitWithSignal(existing, signal);

    const acquired = await acquireCoverSlot(signal);
    if (!acquired) return undefined;

    // 排队等待槽位期间，可能已被其他组件拉取完成或已取消，复查后再发 IPC
    if (signal?.aborted) {
        releaseCoverSlot();
        return undefined;
    }
    const cachedAfterWait = readCachedArtwork(key);
    if (cachedAfterWait) {
        releaseCoverSlot();
        return cachedAfterWait;
    }
    if (isRecentlyFailed(key)) {
        releaseCoverSlot();
        return undefined;
    }
    const pendingAfterWait = artworkPending.get(key);
    if (pendingAfterWait) {
        releaseCoverSlot();
        return awaitWithSignal(pendingAfterWait, signal);
    }

    const request = (async () => {
        try {
            const bytes = toBytes(await service.cover(accountId, coverId, size));
            if (!bytes?.length) {
                artworkFailedAt.set(key, Date.now());
                return undefined;
            }
            const dataUrl = toDataUrl(bytes);
            cacheArtwork(key, dataUrl);
            return dataUrl;
        } catch {
            artworkFailedAt.set(key, Date.now());
            return undefined;
        } finally {
            artworkPending.delete(key);
            releaseCoverSlot();
        }
    })();
    artworkPending.set(key, request);
    return awaitWithSignal(request, signal);
}

export default service;
