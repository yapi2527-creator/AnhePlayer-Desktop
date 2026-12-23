import CryptoJS from 'crypto-js';
import { number, text, type JsonObject } from './json';
import { song as parseSong, songHash } from './parser';
import type { IKugouAccountPage, IKugouAccountPlaylist, IKugouSession } from './types';

export const ACCOUNT_PAGE_SIZE = 30;
export const ACCOUNT_MAX_PAGES = 200;
export const ACCOUNT_LIST_ROUTER = 'cloudlist.service.kugou.com';
export const ACCOUNT_LIST_PATH = '/v8/get_all_list';
export const ACCOUNT_SONGS_PATH = '/v4/get_list_all_file';
export const ACCOUNT_COLLECTED_SONGS_PATH = '/pubsongs/v2/get_other_list_file_nofilt';
export const ACCOUNT_DETAIL_PATH = '/v3/get_list_info';
export const ACCOUNT_DETAIL_ROUTER = 'pubsongs.kugou.com';
export const ACCOUNT_QUERY: Record<string, string> = { plat: '1' };

const LIST_ROW_KEYS = ['info', 'lists', 'list', 'data', 'Lists'];
const SONG_ROW_KEYS = ['songs', 'info', 'list', 'lists', 'data', 'song_list', 'songlist'];

function invalid(): never {
    throw new Error('酷狗账号歌单响应结构异常，请稍后重试');
}

function isLoggedIn(session: IKugouSession): boolean {
    return session.userId !== '0' && session.userId.trim() !== '' && session.token.trim() !== '';
}

function total(data: unknown, ...keys: string[]): number | null {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const container = data as JsonObject;
    let found: unknown;
    let present = false;
    for (const key of keys) {
        if (container[key] !== undefined && container[key] !== null) {
            found = container[key];
            present = true;
            break;
        }
    }
    if (!present) return null;
    if (typeof found !== 'number' && typeof found !== 'string') invalid();
    const parsed = Number(found);
    if (!Number.isInteger(parsed) || parsed < 0) invalid();
    return parsed;
}

function fingerprint(ids: string[]): string {
    return CryptoJS.SHA256(ids.join('\u0000')).toString(CryptoJS.enc.Hex);
}

export function pageOf<T>(
    items: T[],
    rowValues: JsonObject[],
    totalCount: number | null,
    ids: string[],
): IKugouAccountPage<T> {
    if (rowValues.length > ACCOUNT_PAGE_SIZE) invalid();
    return {
        items,
        rawCount: rowValues.length,
        total: totalCount,
        fingerprint: fingerprint(ids),
    };
}

export class KugouAccountPagination {
    public page = 0;
    public rawCount = 0;
    public hasMore = true;
    private readonly fingerprints: Set<string>;

    constructor(fingerprints?: Set<string>) {
        this.fingerprints = fingerprints ? new Set(fingerprints) : new Set();
    }

    public requireNextPage(): number {
        if (!this.hasMore) throw new Error('歌单已加载完');
        if (this.page >= ACCOUNT_MAX_PAGES) {
            throw new Error('达到安全加载上限，尚未完整加载，请分批浏览');
        }
        return this.page + 1;
    }

    public advance(result: IKugouAccountPage<unknown>): KugouAccountPagination {
        this.requireNextPage();
        if (result.rawCount < 0 || result.rawCount > ACCOUNT_PAGE_SIZE) {
            throw new Error('酷狗歌单分页数量异常，请刷新后重试');
        }
        if (result.rawCount > 0 && this.fingerprints.has(result.fingerprint)) {
            throw new Error('酷狗分页未前进，请刷新后重试');
        }
        const next = new KugouAccountPagination(this.fingerprints);
        next.page = this.page + 1;
        next.rawCount = this.rawCount + result.rawCount;
        next.hasMore =
            result.rawCount === ACCOUNT_PAGE_SIZE &&
            (result.total === null || result.total === 0 || next.rawCount < result.total);
        next.fingerprints.add(result.fingerprint);
        return next;
    }
}

export function listBody(session: IKugouSession, page: number): JsonObject {
    if (!Number.isInteger(page) || page < 1 || page > ACCOUNT_MAX_PAGES || !isLoggedIn(session)) {
        throw new Error('酷狗账号登录状态无效');
    }
    return {
        userid: session.userId,
        token: session.token,
        total_ver: 0,
        type: 2,
        page,
        pagesize: ACCOUNT_PAGE_SIZE,
    };
}

export function songsBody(session: IKugouSession, listId: string, page: number): JsonObject {
    if (
        !Number.isInteger(page) ||
        page < 1 ||
        page > ACCOUNT_MAX_PAGES ||
        !isLoggedIn(session) ||
        !listId.trim()
    ) {
        throw new Error('酷狗歌单参数无效');
    }
    return {
        listid: listId,
        userid: session.userId,
        token: session.token,
        area_code: 1,
        show_relate_goods: 0,
        allplatform: 1,
        show_cover: 1,
        type: 0,
        page,
        pagesize: ACCOUNT_PAGE_SIZE,
    };
}

export function collectedSongsQuery(globalId: string, page: number): Record<string, string> {
    if (!Number.isInteger(page) || page < 1 || page > ACCOUNT_MAX_PAGES || !globalId.trim()) {
        throw new Error('酷狗收藏歌单参数无效');
    }
    return {
        area_code: '1',
        begin_idx: String((page - 1) * ACCOUNT_PAGE_SIZE),
        plat: '1',
        type: '1',
        mode: '1',
        personal_switch: '1',
        extend_fields: 'abtags,hot_cmt,popularization',
        pagesize: String(ACCOUNT_PAGE_SIZE),
        global_collection_id: globalId,
    };
}

export function detailBody(session: IKugouSession, globalIds: string[]): JsonObject {
    if (
        globalIds.length === 0 ||
        globalIds.length > ACCOUNT_PAGE_SIZE ||
        globalIds.some((id) => !id.trim()) ||
        !isLoggedIn(session)
    ) {
        throw new Error('酷狗歌单详情参数无效');
    }
    return {
        data: globalIds.map((globalId) => ({
            global_collection_id: globalId,
            userid: 0,
            specialid: 0,
        })),
        userid: session.userId,
        token: session.token,
    };
}

function songCountOf(row: JsonObject): number | null {
    const counts = ['songcount', 'song_count', 'count', 'm_count', 'audio_total']
        .map((key) => number(row, key))
        .filter((value): value is number => value !== null);
    if (counts.length === 0) return null;
    const max = Math.max(...counts);
    return max >= 0 ? max : null;
}

export function detailCounts(body: JsonObject): Map<string, number> {
    if (number(body, 'status') !== 1) invalid();
    const root = body.data;
    if (root === undefined || root === null) return new Map();
    let list: JsonObject[];
    if (Array.isArray(root)) {
        list = root.map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
            return item as JsonObject;
        });
    } else if (root && typeof root === 'object') {
        const rootObj = root as JsonObject;
        let found: unknown[] | null = null;
        for (const key of LIST_ROW_KEYS) {
            if (Array.isArray(rootObj[key])) {
                found = rootObj[key];
                break;
            }
        }
        list = (found ?? [rootObj]).map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
            return item as JsonObject;
        });
    } else {
        invalid();
    }
    const output = new Map<string, number>();
    for (const row of list) {
        const gid = text(row, 'global_collection_id', 'list_create_gid', 'gid');
        if (!gid) continue;
        const count = songCountOf(row);
        if (count !== null && count > 0) output.set(gid, count);
    }
    return output;
}

function dataContainer(body: JsonObject, ...rowKeys: string[]): unknown {
    if (number(body, 'status') !== 1) invalid();
    const root = body.data;
    if (root === undefined || root === null) invalid();
    const hasRows = (value: unknown): boolean => {
        if (Array.isArray(value)) return true;
        if (!value || typeof value !== 'object') return false;
        return rowKeys.some((key) => Array.isArray((value as JsonObject)[key]));
    };
    if (hasRows(root)) return root;
    if (root && typeof root === 'object') {
        const nested = (root as JsonObject).data;
        if (
            nested !== undefined &&
            nested !== null &&
            (hasRows(nested) ||
                (typeof nested === 'object' &&
                    !Array.isArray(nested) &&
                    Object.prototype.hasOwnProperty.call(nested, 'count')))
        ) {
            return nested;
        }
    }
    return root;
}

function extractRows(data: unknown, keys: string[]): JsonObject[] {
    if (Array.isArray(data)) {
        return data.map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
            return item as JsonObject;
        });
    }
    if (data && typeof data === 'object') {
        for (const key of keys) {
            const value = (data as JsonObject)[key];
            if (Array.isArray(value)) {
                return value.map((item) => {
                    if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
                    return item as JsonObject;
                });
            }
        }
    }
    invalid();
}

function extractSongRows(data: unknown, totalCount: number | null): JsonObject[] {
    if (data === null) return [];
    if (Array.isArray(data)) {
        return data.map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
            return item as JsonObject;
        });
    }
    if (!data || typeof data !== 'object') invalid();
    const container = data as JsonObject;
    for (const key of SONG_ROW_KEYS) {
        const value = container[key];
        if (Array.isArray(value)) {
            return value.map((item) => {
                if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
                return item as JsonObject;
            });
        }
    }
    const hasMalformedField = SONG_ROW_KEYS.some(
        (key) => container[key] !== undefined && container[key] !== null,
    );
    if (hasMalformedField || (totalCount !== null && totalCount > 0)) invalid();
    return [];
}

export function playlists(
    body: JsonObject,
    userId: string,
): IKugouAccountPage<IKugouAccountPlaylist> {
    const data = dataContainer(body, ...LIST_ROW_KEYS);
    for (const container of [body.data, data]) {
        if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
        const echoed = text(container, 'userid', 'user_id', 'uid');
        if (echoed && echoed !== userId) invalid();
    }
    const rowValues = extractRows(data, LIST_ROW_KEYS);
    const items: IKugouAccountPlaylist[] = [];
    const seen = new Set<string>();
    for (const row of rowValues) {
        if (
            (row.authors !== undefined && row.authors !== null) ||
            (number(row, 'musiclib_id') ?? 0) > 0
        ) {
            continue;
        }
        const id = text(row, 'listid', 'list_id', 'id');
        if (!id) invalid();
        const title = text(row, 'name', 'list_name', 'specialname');
        if (!title) invalid();
        const creatorId = text(row, 'list_create_userid', 'create_userid', 'userid');
        const createListId = text(row, 'list_create_listid', 'create_listid', 'from_listid');
        const listType = number(row, 'type', 'list_type');
        const ownGid = text(row, 'global_collection_id', 'globalCollectionId', 'gid');
        const createGid = text(row, 'list_create_gid', 'create_gid');
        const isCollected =
            listType === 1 ||
            (creatorId !== '' && creatorId !== '0' && creatorId !== userId) ||
            (createListId !== '' && createListId !== '0' && createListId !== id) ||
            (ownGid !== '' && createGid !== '' && createGid !== ownGid);
        const coverUrlRaw = text(row, 'pic', 'sizable_cover', 'flexible_cover', 'cover', 'imgurl')
            .replace(/\{size\}/g, '480')
            .replace(/http:\/\//g, 'https://');
        if (seen.has(id)) continue;
        seen.add(id);
        items.push({
            listId: id,
            globalId: isCollected ? createGid || ownGid : ownGid || createGid,
            ownGlobalId: ownGid,
            creatorId,
            title,
            coverUrl: coverUrlRaw.startsWith('https://') ? coverUrlRaw : null,
            songCount: songCountOf(row),
            isDefault: (number(row, 'is_def') ?? 0) > 0,
            isCollected,
        });
    }
    return pageOf(
        items,
        rowValues,
        total(data, 'list_count', 'listCount', 'count'),
        rowValues.map((row) => text(row, 'listid', 'list_id', 'id')),
    );
}

export function songs(body: JsonObject): IKugouAccountPage<IMusic.IMusicItem> {
    const data = dataContainer(body, ...SONG_ROW_KEYS);
    const dataTotal =
        total(data, 'count', 'total', 'total_count') ??
        (data && typeof data === 'object' && !Array.isArray(data)
            ? total((data as JsonObject).list_info, 'count', 'total', 'total_count')
            : null);
    const rowValues = extractSongRows(data, dataTotal);
    if (rowValues.some((row) => Object.keys(row).length === 0)) invalid();
    const parsedSongs: IMusic.IMusicItem[] = [];
    for (const row of rowValues) {
        const parsed = parseSong(row);
        if (parsed) parsedSongs.push(parsed);
    }
    return pageOf(
        parsedSongs,
        rowValues,
        dataTotal,
        rowValues.map((row, index) => `${text(row, 'fileid')}:${songHash(row) ?? `row-${index}`}`),
    );
}

export function isAccountLoggedIn(session: IKugouSession): boolean {
    return isLoggedIn(session);
}
