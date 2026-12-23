import { number, obj, rows, text, type JsonObject } from './json';
import { KUGOU_CONCEPT_ID_PREFIX, KUGOU_CONCEPT_SOURCE } from './types';
import type { IKugouCollection, IKugouSongPage, IKugouTrackInfo } from './types';

export const DAILY_RECOMMEND_LIMIT = 30;

const HASH_PATTERN = /^[a-f0-9]{32}$/;

function clean(value: string): string {
    return value
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim();
}

function cover(value: string): string | null {
    const normalized = value.replace(/\{size\}/g, '480').replace(/http:\/\//g, 'https://');
    return normalized.startsWith('https://') ? normalized : null;
}

function substringBefore(value: string, separator: string): string {
    const index = value.indexOf(separator);
    return index >= 0 ? value.slice(0, index) : '';
}

function substringAfter(value: string, separator: string): string {
    const index = value.indexOf(separator);
    return index >= 0 ? value.slice(index + separator.length) : value;
}

function joinNonEmpty(rowsValue: JsonObject[], ...keys: string[]): string {
    return rowsValue
        .map((row) => text(row, ...keys))
        .filter((value) => value.trim() !== '')
        .join('、');
}

export function songHash(item: JsonObject): string | null {
    const audio = obj(item, 'audio_info');
    const deprecated = obj(item, 'deprecated');
    const trans = obj(item, 'trans_param');
    const relatedGoods = rows(item, 'relate_goods');
    const candidates = [
        text(item, 'hash', 'FileHash', 'filehash'),
        text(item, 'hash_128'),
        text(audio, 'hash', 'hash_128'),
        text(deprecated, 'hash'),
        ...relatedGoods.map((row) => text(row, 'hash', 'hash_128')),
        text(item, 'HQFileHash', '320hash', 'hash_320'),
        text(item, 'SQFileHash', 'sqhash', 'hash_flac'),
        text(item, 'ResFileHash', 'res_hash'),
        text(audio, 'hash_320', 'hash_flac'),
        text(trans, 'ogg_320_hash', 'ogg_128_hash'),
    ];
    for (const candidate of candidates) {
        const lower = candidate.toLowerCase();
        if (HASH_PATTERN.test(lower)) return lower;
    }
    return null;
}

export function kugouTrackInfo(song: IMusic.IMusicItem): IKugouTrackInfo | null {
    const raw = song._kugou;
    const hashFromId = song.id?.startsWith(KUGOU_CONCEPT_ID_PREFIX)
        ? song.id.slice(KUGOU_CONCEPT_ID_PREFIX.length).toLowerCase()
        : '';
    if (!HASH_PATTERN.test(hashFromId)) return null;
    if (raw && typeof raw === 'object' && typeof raw.hash === 'string') {
        const hash = raw.hash.toLowerCase();
        if (HASH_PATTERN.test(hash) && hash === hashFromId) {
            return {
                version: 1,
                hash,
                album_id: String(raw.album_id ?? ''),
                album_audio_id: String(raw.album_audio_id ?? ''),
                hash_320: String(raw.hash_320 ?? ''),
                hash_flac: String(raw.hash_flac ?? ''),
            };
        }
    }
    return {
        version: 1,
        hash: hashFromId,
        album_id: '',
        album_audio_id: '',
        hash_320: '',
        hash_flac: '',
    };
}

export function song(item: JsonObject): IMusic.IMusicItem | null {
    const audio = obj(item, 'audio_info');
    const deprecated = obj(item, 'deprecated');
    const relatedGoods = rows(item, 'relate_goods');
    const hash = songHash(item);
    if (!hash) return null;
    const related =
        relatedGoods.find(
            (row) => text(row, 'hash', 'hash_128').toLowerCase() === hash.toLowerCase(),
        ) ?? {};
    const relatedInfo = obj(related, 'info');
    const combinedName = clean(text(item, 'name', 'filename', 'FileName'));
    let singer = clean(
        text(item, 'singername', 'SingerName', 'author_name', 'singer') ||
            joinNonEmpty(rows(item, 'authors'), 'author_name', 'name') ||
            joinNonEmpty(rows(item, 'singerinfo'), 'name', 'author_name') ||
            substringBefore(combinedName, ' - '),
    );
    if (!singer) singer = '未知歌手';
    const title = clean(
        text(
            item,
            'ori_audio_name',
            'OriSongName',
            'SongName',
            'songname',
            'songname_original',
            'audio_name',
        ) ||
            text(related, 'songname', 'ori_audio_name') ||
            substringAfter(combinedName, ' - ') ||
            combinedName,
    );
    if (!title) return null;
    const album = obj(item, 'album_info');
    const albumInfo = obj(item, 'albuminfo');
    const albumId =
        text(item, 'album_id', 'AlbumID') ||
        text(album, 'album_id') ||
        text(albumInfo, 'id') ||
        text(related, 'album_id');
    const albumName = clean(
        text(item, 'album_name', 'AlbumName', 'albumname') ||
            text(albumInfo, 'name') ||
            text(album, 'album_name') ||
            text(related, 'albumname', 'album_name'),
    );
    const trans = obj(item, 'trans_param');
    const image = cover(
        text(item, 'Image', 'image', 'cover', 'sizable_cover', 'imgurl') ||
            text(trans, 'union_cover', 'sizable_cover', 'album_sizable_cover') ||
            text(relatedInfo, 'image'),
    );
    const seconds =
        number(item, 'Duration', 'duration', 'time_length') ??
        number(deprecated, 'duration') ??
        number(relatedInfo, 'duration');
    const milliseconds =
        number(item, 'timelen', 'timelength', 'timeLength') ?? number(audio, 'timelength');
    let duration = -1;
    if (seconds !== null && seconds > 0) duration = Math.trunc(seconds);
    else if (milliseconds !== null && milliseconds > 0) duration = Math.trunc(milliseconds / 1000);
    const audioId =
        text(item, 'album_audio_id', 'MixSongID', 'mixsongid') ||
        text(obj(item, 'base'), 'album_audio_id') ||
        text(related, 'album_audio_id') ||
        text(item, 'audio_id', 'Audioid', 'songid', 'ID');
    const trackInfo: IKugouTrackInfo = {
        version: 1,
        hash,
        album_id: albumId,
        album_audio_id: audioId,
        hash_320: text(item, 'HQFileHash', '320hash', 'hash_320') || text(audio, 'hash_320'),
        hash_flac: text(item, 'SQFileHash', 'sqhash', 'hash_flac') || text(audio, 'hash_flac'),
    };
    const result: IMusic.IMusicItem = {
        id: `${KUGOU_CONCEPT_ID_PREFIX}${hash}`,
        platform: KUGOU_CONCEPT_SOURCE,
        title,
        artist: singer,
        album: albumName || undefined,
        artwork: image ?? undefined,
        duration: duration > 0 ? duration : undefined,
        sourceId: hash,
        _kugou: trackInfo,
    };
    return result;
}

export function songs(rowsValue: JsonObject[]): IMusic.IMusicItem[] {
    const seen = new Set<string>();
    const output: IMusic.IMusicItem[] = [];
    for (const row of rowsValue) {
        const parsed = song(row);
        if (!parsed || seen.has(parsed.id)) continue;
        seen.add(parsed.id);
        output.push(parsed);
    }
    return output;
}

export function dailySongs(data: JsonObject): IMusic.IMusicItem[] {
    return songs(rows(data, 'song_list', 'songs', 'songlist', 'list')).slice(
        0,
        DAILY_RECOMMEND_LIMIT,
    );
}

export function playlist(item: JsonObject): IKugouCollection | null {
    const id = text(
        item,
        'global_collection_id',
        'GlobalCollectionId',
        'GlobalCollectionID',
        'gid',
        'Gid',
    );
    if (!id) return null;
    const title = clean(text(item, 'specialname', 'SpecialName', 'name', 'title'));
    return {
        id,
        title: title || '酷狗歌单',
        coverUrl: cover(text(item, 'flexible_cover', 'imgurl', 'ImgUrl', 'cover', 'pic')),
        description: clean(text(item, 'intro', 'description')),
        songs: [],
    };
}

export function rank(item: JsonObject): IKugouCollection | null {
    const id = text(item, 'rankid', 'rank_id');
    if (!id) return null;
    return {
        id,
        title: clean(text(item, 'rankname', 'rank_name', 'name')),
        coverUrl: cover(text(item, 'imgurl', 'cover')),
        description: clean(text(item, 'intro')),
        songs: [],
    };
}

export function page(
    body: JsonObject,
    pageNumber: number,
    limit = 15,
    ...rowKeys: string[]
): IKugouSongPage {
    const data = obj(body, 'data');
    let rowValues = rows(data, ...rowKeys);
    if (rowValues.length === 0) rowValues = rows(body, ...rowKeys);
    const total = number(data, 'total', 'count', 'total_count');
    const info = obj(data, 'list_info');
    return {
        songs: songs(rowValues),
        hasMore: total !== null ? pageNumber * limit < total : rowValues.length >= limit,
        title: clean(text(info, 'name')),
        description: clean(text(info, 'intro')),
        coverUrl: cover(text(info, 'pic')),
    };
}

export function containsClaimDate(body: Record<string, any>, date: string): boolean {
    const inspect = (value: unknown): boolean => {
        if (Array.isArray(value)) return value.some(inspect);
        if (!value || typeof value !== 'object') return false;
        const record = value as Record<string, any>;
        const claimedDate = text(record, 'receive_day', 'receive_date', 'claim_date');
        if (claimedDate === date && number(record, 'status', 'receive_status') === 1) {
            return true;
        }
        return Object.values(record).some(inspect);
    };
    return inspect(body);
}
