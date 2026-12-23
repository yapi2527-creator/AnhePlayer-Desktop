import { mid as computeMid, streamKey } from './crypto';
import { asObject, number, text, type JsonObject } from './json';
import { KUGOU_CONCEPT_ID_PREFIX, KUGOU_CONCEPT_SOURCE } from './types';
import type {
    IKugouResolvedStream,
    IKugouSession,
    IKugouTrackInfo,
    KugouPlaybackAccess,
    KugouPlaybackQuality,
} from './types';

export const DEFAULT_QUALITY: KugouPlaybackQuality = '128k';
export const SUPPORTED_QUALITIES: KugouPlaybackQuality[] = ['128k', '320k', 'flac'];
const QUALITY_TRACKER: Record<KugouPlaybackQuality, string> = {
    '128k': '128',
    '320k': '320',
    flac: 'flac',
};

export class KugouPlaybackError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'KugouPlaybackError';
    }
}

export function normalizeQuality(quality: string | undefined | null): KugouPlaybackQuality {
    return SUPPORTED_QUALITIES.includes(quality as KugouPlaybackQuality)
        ? (quality as KugouPlaybackQuality)
        : DEFAULT_QUALITY;
}

export function query(
    info: IKugouTrackInfo,
    session: IKugouSession,
    quality: string = DEFAULT_QUALITY,
): Record<string, string> {
    const hash = info.hash.toLowerCase();
    const normalized = normalizeQuality(quality);
    return {
        album_id: info.album_id || '0',
        area_code: '1',
        hash,
        ssa_flag: 'is_fromtrack',
        version: '11430',
        page_id: '967177915',
        quality: QUALITY_TRACKER[normalized],
        album_audio_id: info.album_audio_id || '0',
        behavior: 'play',
        pid: '411',
        cmd: '26',
        pidversion: '3001',
        IsFreePart: '1',
        ppage_id: '356753938,823673182,967485191',
        cdnBackup: '1',
        module: '',
        clientver: '11430',
        key: streamKey(hash, computeMid(session.guid), session.userId),
    };
}

function collectUrls(value: unknown): string[] {
    if (typeof value === 'string') return [value.trim()];
    if (Array.isArray(value)) return value.flatMap(collectUrls);
    return [];
}

export function isSafePlaybackUrl(value: string): boolean {
    // URL 会把 http:///no-host 归一化成合法主机，先校验协议后的双斜线与主机首字符。
    if (!/^https?:\/\/[^/?#\s]/i.test(value)) return false;
    try {
        const url = new URL(value);
        return (
            ['http:', 'https:'].includes(url.protocol) &&
            !!url.hostname &&
            !url.username &&
            !url.password &&
            !url.hash
        );
    } catch {
        return false;
    }
}

export function urls(response: JsonObject): string[] {
    const all = [
        ...collectUrls(response.url),
        ...collectUrls(response.backupUrl),
        ...collectUrls(response.backup_url),
    ];
    const seen = new Set<string>();
    return all.filter((value) => {
        if (!value || seen.has(value) || !isSafePlaybackUrl(value)) return false;
        seen.add(value);
        return true;
    });
}

export function unavailable(response: JsonObject): KugouPlaybackError {
    const status = number(response, 'status');
    return new KugouPlaybackError(
        status === 3
            ? '这首歌暂无可用播放权限'
            : '酷狗没有返回可播放的音频地址，请刷新推荐或在官方客户端确认歌曲权限',
    );
}

export function resolvedFormat(response: JsonObject, candidates: string[] = []): string {
    const explicit = text(
        response,
        'extName',
        'extname',
        'ext_name',
        'filetype',
        'fileType',
        'format',
    ).toLowerCase();
    if (explicit) return explicit;
    for (const url of candidates) {
        const path = url.split(/[?#]/)[0];
        const match = /\.([a-z0-9]{2,5})$/i.exec(path);
        if (match) return match[1].toLowerCase();
    }
    return '';
}

/** 按接口实际返回的格式和码率判断真实音质，不把请求档位当作解析档位。 */
export function resolvedQuality(
    response: JsonObject,
    candidates: string[] = [],
): KugouPlaybackQuality {
    const format = resolvedFormat(response, candidates);
    const bitRate = number(response, 'bitRate', 'bitrate', 'bit_rate') ?? 0;
    if (format === 'flac' || format === 'ape' || bitRate >= 600_000) return 'flac';
    if (bitRate >= 192_000) return '320k';
    return '128k';
}

export function resolvedStream(
    response: JsonObject,
    candidates: string[],
    now: number,
): IKugouResolvedStream {
    const expiry = number(response, 'expire', 'expires', 'expire_time');
    let remoteExpiry: number;
    if (expiry === null) remoteExpiry = now + 5 * 60_000;
    else if (expiry > 1_000_000_000_000) remoteExpiry = expiry;
    else if (expiry > 1_000_000_000) remoteExpiry = expiry * 1000;
    else remoteExpiry = now + expiry * 1000;
    const expiresAt = Date.now() + Math.max(0, remoteExpiry - now);
    const preview = number(response, 'is_free_part', 'is_trial');
    let access: KugouPlaybackAccess = 'UNKNOWN';
    if (preview === 1) access = 'PREVIEW';
    else if (preview === 0) access = 'FULL';
    return {
        urls: candidates,
        expiresAt,
        access,
        quality: resolvedQuality(response, candidates),
        format: resolvedFormat(response, candidates),
        bitRate: number(response, 'bitRate', 'bitrate', 'bit_rate'),
    };
}

export function qualityKeyToConcept(quality: IMusic.IQualityKey | undefined): KugouPlaybackQuality {
    switch (quality) {
        case 'standard':
            return '320k';
        case 'high':
            return 'flac';
        default:
            return '128k';
    }
}

export function conceptQualityToKey(quality: KugouPlaybackQuality): IMusic.IQualityKey {
    switch (quality) {
        case '320k':
            return 'standard';
        case 'flac':
            return 'high';
        default:
            return 'low';
    }
}

export function parseTrackInfo(sourceData: unknown): IKugouTrackInfo | null {
    if (!sourceData || typeof sourceData !== 'object') return null;
    const info = asObject(sourceData);
    const hash = text(info, 'hash').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(hash)) return null;
    return {
        version: 1,
        hash,
        album_id: text(info, 'album_id'),
        album_audio_id: text(info, 'album_audio_id'),
        hash_320: text(info, 'hash_320'),
        hash_flac: text(info, 'hash_flac'),
    };
}

export function isConceptSong(music: IMusic.IMusicItem | null | undefined): boolean {
    return (
        !!music &&
        music.platform === KUGOU_CONCEPT_SOURCE &&
        typeof music.id === 'string' &&
        music.id.startsWith(KUGOU_CONCEPT_ID_PREFIX)
    );
}
