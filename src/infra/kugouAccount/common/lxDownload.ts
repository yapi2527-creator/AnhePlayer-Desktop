import { kugouTrackInfo } from './parser';
import { KUGOU_CONCEPT_ID_PREFIX, KUGOU_CONCEPT_SOURCE } from './types';

const HASH_PATTERN = /^[a-f0-9]{32}$/;
const INVALID_SONG = '歌曲缺少一致的酷狗标识，无法使用洛雪下载';

export const KUGOU_CONCEPT_QUALITY_KEYS: IMusic.IQualityKey[] = ['low', 'standard', 'high'];
export const KUGOU_CONCEPT_QUALITY_MISSING_MESSAGE = '没有当前选择的品质，请重新选择品质后再下载';

function validHash(value: string): string | null {
    const lower = value.toLowerCase();
    return HASH_PATTERN.test(lower) ? lower : null;
}

/** 仅供用户显式选择洛雪下载；重新构造白名单字段，不把概念版原始 sourceData 整包交给用户音源。 */
export function lxDownloadMusic(song: IMusic.IMusicItem): IMusic.IMusicItem {
    if (
        song.platform !== KUGOU_CONCEPT_SOURCE ||
        typeof song.id !== 'string' ||
        !song.id.startsWith(KUGOU_CONCEPT_ID_PREFIX)
    ) {
        throw new Error(INVALID_SONG);
    }
    const rawInfo = song._kugou;
    if (
        !rawInfo ||
        typeof rawInfo !== 'object' ||
        typeof rawInfo.hash !== 'string' ||
        !validHash(rawInfo.hash)
    ) {
        throw new Error(INVALID_SONG);
    }
    const info = kugouTrackInfo(song);
    if (!info) throw new Error(INVALID_SONG);
    const hash = validHash(info.hash);
    if (
        !hash ||
        info.hash !== hash ||
        song.id !== KUGOU_CONCEPT_ID_PREFIX + hash ||
        String(song.sourceId ?? '').toLowerCase() !== hash
    ) {
        throw new Error(INVALID_SONG);
    }
    const hqHash = validHash(info.hash_320);
    const flacHash = validHash(info.hash_flac);
    const qualities: Array<{ type: string }> = [{ type: '128k' }];
    if (hqHash) qualities.push({ type: '320k' });
    if (flacHash) qualities.push({ type: 'flac' });
    const albumId = /^\d+$/.test(info.album_id) ? info.album_id : undefined;
    const artwork =
        typeof song.artwork === 'string' && /^https?:\/\//.test(song.artwork) ? song.artwork : '';
    const raw: Record<string, string> = {};
    if (hqHash) raw.hash_320 = hqHash;
    if (flacHash) raw.hash_flac = flacHash;
    if (/^\d+$/.test(info.album_audio_id)) raw.album_audio_id = info.album_audio_id;
    const meta = {
        songId: hash,
        albumName: song.album || '',
        albumId,
        picUrl: artwork || undefined,
        qualitys: qualities,
        _qualitys: Object.fromEntries(qualities.map((item) => [item.type, {}])),
    };
    return {
        id: `kg_${hash}`,
        platform: 'kg',
        title: song.title,
        artist: song.artist,
        album: song.album,
        artwork: song.artwork,
        duration: song.duration,
        songmid: hash,
        hash,
        name: song.title,
        singer: song.artist,
        albumName: song.album,
        albumId,
        img: song.artwork,
        types: qualities,
        _types: qualities,
        meta,
        raw,
    } as IMusic.IMusicItem;
}

export function lxDownloadId(song: IMusic.IMusicItem): string | null {
    try {
        return lxDownloadMusic(song).id;
    } catch {
        return null;
    }
}

/** 从洛雪转换后的曲目元数据读取可用品质；仅保留概念版真实三档。 */
export function lxItemQualityKeys(item: IMusic.IMusicItem): IMusic.IQualityKey[] {
    const types = ((item as any).types ?? (item as any)._types ?? []) as Array<{
        type?: string;
    }>;
    const available = new Set(
        Array.isArray(types) ? types.map((entry) => String(entry?.type ?? '').toLowerCase()) : [],
    );
    const keys: IMusic.IQualityKey[] = [];
    if (available.has('128k')) keys.push('low');
    if (available.has('320k')) keys.push('standard');
    if (available.has('flac')) keys.push('high');
    return keys;
}

/** 原始概念版歌曲或转换后的 kg 曲目均可查询可用品质。 */
export function lxDownloadQualityKeys(song: IMusic.IMusicItem): IMusic.IQualityKey[] {
    const item = song.platform === KUGOU_CONCEPT_SOURCE ? lxDownloadMusic(song) : song;
    return lxItemQualityKeys(item);
}

export function isKugouConceptQualityAvailable(
    item: IMusic.IMusicItem,
    quality: IMusic.IQualityKey,
): boolean {
    if (!KUGOU_CONCEPT_QUALITY_KEYS.includes(quality)) return false;
    return lxItemQualityKeys(item).includes(quality);
}
