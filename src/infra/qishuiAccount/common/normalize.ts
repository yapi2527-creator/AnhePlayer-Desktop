/**
 * 汽水音乐账号 DTO 归一化
 *
 * Rust 侧直接返回应用现有的 IMusic / 洛雪字段；这里只做容错补齐：
 * - 统一 platform 为 qs，保证进入项目现有汽水播放路径；
 * - 只保留展示字段与脚本需要的目录字段（songmid / vid / bit_rates 等），
 *   不复制 raw 中可能出现的 player_info、headers、url 等播放凭据。
 */
import type {
    IQishuiPlaylistItem,
    IQishuiPlaylistPage,
    IQishuiPlaylistTracks,
    IQishuiQrCheck,
    IQishuiQrTicket,
    IQishuiUserProfile,
} from '@appTypes/infra/qishuiAccount';

const QISHUI_PLATFORM = 'qs';
const QISHUI_ID_PREFIX = 'qs_';

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as UnknownRecord)
        : null;
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function idText(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
        const result = text(value);
        if (result) return result;
    }
    return '';
}

function normalizeUrl(value: unknown): string {
    const url = text(value);
    if (url.startsWith('//')) return `https:${url}`;
    if (url.startsWith('http://')) return `https://${url.slice(7)}`;
    return url.startsWith('https://') ? url : '';
}

function numberValue(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
}

function cleanText(value: unknown): string {
    return String(value ?? '')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .trim();
}

function sanitizeBitRates(value: unknown): Array<Record<string, unknown>> | undefined {
    if (!Array.isArray(value)) return undefined;
    const rows = value
        .map((entry) => {
            const item = asRecord(entry);
            if (!item) return null;
            const out: Record<string, unknown> = {};
            if (item.br !== undefined) out.br = item.br;
            if (item.size !== undefined) out.size = item.size;
            const quality = text(item.quality);
            if (quality) out.quality = quality;
            return Object.keys(out).length ? out : null;
        })
        .filter((entry): entry is Record<string, unknown> => entry !== null);
    return rows.length ? rows : undefined;
}

interface INormalizedArtist {
    id?: string;
    name: string;
}

function normalizeArtists(value: unknown): INormalizedArtist[] {
    if (!Array.isArray(value)) return [];
    const artists: INormalizedArtist[] = [];
    for (const entry of value) {
        const item = asRecord(entry);
        if (!item) continue;
        const name = cleanText(item.name);
        if (!name) continue;
        const id = text(item.id);
        artists.push(id ? { id, name } : { name });
    }
    return artists;
}

/** 解析汽水账号资料；uid 缺失时视为未登录 */
export function normalizeQishuiProfile(value: unknown): IQishuiUserProfile | null {
    const root = asRecord(value);
    if (!root) return null;
    const profile = asRecord(root.profile) ?? root;
    const uid = idText(profile.uid, profile.userId, profile.id);
    if (!uid) return null;
    return {
        uid,
        nickname: text(profile.nickname) || '汽水音乐用户',
        avatarUrl: normalizeUrl(profile.avatarUrl ?? profile.avatar_url) || null,
        douyinId: text(profile.douyinId ?? profile.douyin_id),
        isVip: profile.isVip === true || profile.is_vip === true,
    };
}

export function normalizeQishuiQrTicket(value: unknown): IQishuiQrTicket {
    const root = asRecord(value);
    if (!root) throw new Error('获取汽水登录二维码失败，请稍后重试');
    const token = text(root.token);
    const scanUrl = text(root.scanUrl);
    if (!token || !scanUrl) throw new Error('获取汽水登录二维码失败，请稍后重试');
    const qrcode = text(root.qrcode);
    const expiresAt = numberValue(root.expiresAt) ?? Date.now() + 300_000;
    return {
        token,
        scanUrl,
        qrcode: qrcode || null,
        expiresAt,
    };
}

const QR_STATUSES: IQishuiQrCheck['status'][] = [
    'waiting',
    'scanned',
    'confirmed',
    'expired',
    'failed',
];

export function normalizeQishuiQrCheck(value: unknown): IQishuiQrCheck {
    const root = asRecord(value);
    const rawStatus = text(root?.status).toLowerCase();
    const status = (QR_STATUSES as string[]).includes(rawStatus)
        ? (rawStatus as IQishuiQrCheck['status'])
        : 'waiting';
    return {
        status,
        message: text(root?.message),
        authCode: text(root?.authCode) || undefined,
    };
}

/** 汽水曲目：ID 全程按字符串处理，不经过浮点转换 */
export function normalizeQishuiSong(value: unknown): IMusic.IMusicItem | null {
    const raw = asRecord(value);
    if (!raw) return null;

    const rawTrack = asRecord(raw.raw);
    const songmid = idText(raw.songmid, raw.songId, rawTrack?.id);
    if (!songmid) return null;

    const title = cleanText(raw.title ?? raw.name) || '未知歌曲';
    const artist =
        text(raw.artist) ||
        (Array.isArray(rawTrack?.artists)
            ? rawTrack!.artists
                  .map((entry) => cleanText(asRecord(entry)?.name))
                  .filter(Boolean)
                  .join(' / ')
            : '') ||
        '未知歌手';
    const album = cleanText(raw.album ?? asRecord(rawTrack?.album)?.name ?? rawTrack?.albumName);
    const artwork = normalizeUrl(raw.artwork ?? raw.picUrl);
    const duration = numberValue(raw.duration);
    // Rust 侧已统一为秒；IMusic.duration 取整秒
    const seconds = duration !== undefined && duration >= 0 ? Math.round(duration) : undefined;
    const interval = text(raw.interval);

    const id = `${QISHUI_ID_PREFIX}${songmid}`;
    const vid = text(rawTrack?.vid ?? raw.vid) || undefined;
    const bitRates = sanitizeBitRates(rawTrack?.bit_rates ?? raw.bit_rates);
    const mediaType = text(rawTrack?.media_type ?? raw.media_type) || undefined;
    const artists = normalizeArtists(rawTrack?.artists);
    // 脚本兼容的目录 track：只保留目录字段，不复制 player_info 等播放凭据。
    const scriptTrack: Record<string, unknown> = {
        id: songmid,
        name: title,
        artists,
        singer: artist,
        albumName: album,
        album: {
            name: album,
            ...(text(asRecord(rawTrack?.album)?.id) ? { id: text(asRecord(rawTrack?.album)?.id) } : {}),
            ...(artwork ? { url_cover: artwork } : {}),
        },
    };
    if (duration !== undefined) scriptTrack.duration = duration;
    if (interval) scriptTrack.interval = interval;
    if (vid) scriptTrack.vid = vid;
    if (mediaType) scriptTrack.media_type = mediaType;
    if (bitRates) scriptTrack.bit_rates = bitRates;

    return {
        id,
        platform: QISHUI_PLATFORM,
        title,
        artist,
        album,
        artwork,
        duration: seconds,
        songmid,
        songId: songmid,
        vid,
        ...(bitRates ? { bit_rates: bitRates } : {}),
        raw: scriptTrack,
    };
}

export function normalizeQishuiSongs(value: unknown): IMusic.IMusicItem[] {
    const root = asRecord(value);
    const list = Array.isArray(value)
        ? value
        : Array.isArray(root?.songs)
          ? (root!.songs as unknown[])
          : [];
    return list.map(normalizeQishuiSong).filter((item): item is IMusic.IMusicItem => item !== null);
}

export function normalizeQishuiPlaylistItem(value: unknown): IQishuiPlaylistItem | null {
    const raw = asRecord(value);
    if (!raw) return null;
    const id = idText(raw.id, raw.playlistId);
    if (!id || id === '0') return null;
    return {
        id,
        name: cleanText(raw.name ?? raw.title) || '未命名歌单',
        creator: cleanText(raw.creator ?? raw.nickname),
        songCount: numberValue(raw.songCount ?? raw.song_count),
        artwork: normalizeUrl(raw.artwork ?? raw.url_cover ?? raw.cover) || undefined,
    };
}

export function normalizeQishuiPlaylistPage(value: unknown): IQishuiPlaylistPage {
    const root = asRecord(value);
    const list = Array.isArray(value)
        ? value
        : Array.isArray(root?.items)
          ? (root!.items as unknown[])
          : Array.isArray(root?.playlists)
            ? (root!.playlists as unknown[])
            : [];
    const seen = new Set<string>();
    const items: IQishuiPlaylistItem[] = [];
    for (const entry of list) {
        const item = normalizeQishuiPlaylistItem(entry);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
    }
    return { items };
}

export function normalizeQishuiPlaylistTracks(value: unknown): IQishuiPlaylistTracks {
    const root = asRecord(value);
    const songs = normalizeQishuiSongs(root?.songs ?? value);
    const title = cleanText(root?.title ?? root?.name);
    const nextRaw = root?.nextCursor ?? root?.next_cursor;
    const nextCursor =
        nextRaw === null
            ? null
            : typeof nextRaw === 'string' && nextRaw.trim()
              ? nextRaw.trim()
              : typeof nextRaw === 'number' && Number.isFinite(nextRaw)
                ? String(nextRaw)
                : null;
    return {
        title,
        songs,
        nextCursor,
    };
}

/** 校验歌单 ID：1~30 位数字且不全为 0 */
export function isValidQishuiPlaylistId(value: string): boolean {
    return /^[0-9]{1,30}$/.test(value) && /[1-9]/.test(value);
}
