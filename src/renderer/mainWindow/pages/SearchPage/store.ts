/**
 * SearchPage — Jotai Store
 *
 * 使用 jotai atom 管理搜索状态，便于：
 * 1. 跨组件共享（TabBar、Chips、ResultBody）
 * 2. 未来前进/后退时恢复搜索快照
 *
 * 数据结构：
 *   searchResults[mediaType][pluginHash] → IPluginSearchResult
 *   每条记录保存当前 plugin + type 组合下的分页、数据、状态。
 */

import { atom, getDefaultStore } from 'jotai';
import { RequestStatus } from '@common/constant';

// ── 外部常量 ──

/** 搜索页支持的 4 种媒体类型（排除 lyric） */
export const SEARCH_MEDIA_TYPES = ['music', 'album', 'artist', 'sheet'] as const;
export type SearchMediaType = (typeof SEARCH_MEDIA_TYPES)[number];

export const SEARCH_TAB_LABEL_KEYS: Record<SearchMediaType, string> = {
    music: 'media.type_music',
    album: 'media.type_album',
    artist: 'media.type_artist',
    sheet: 'media.type_sheet',
};

// ── 单条搜索记录 ──

export interface IPluginSearchResult<T extends SearchMediaType = SearchMediaType> {
    /** 搜索关键词（用于校验 stale 响应） */
    query: string;
    /** 本次搜索/翻页请求令牌（仅内部用于丢弃迟到响应，不参与渲染） */
    requestToken?: number;
    /** 当前已加载到第几页 */
    page: number;
    /** 是否到底 */
    isEnd: boolean;
    /** 请求状态 */
    status: RequestStatus;
    /** 可向用户展示的请求失败原因 */
    errorMessage?: string;
    /** 累积结果 */
    data: IMedia.SupportMediaItem[T][];
}

// ── 完整结果映射 ──

/**
 * searchResults[mediaType][pluginHash] → IPluginSearchResult
 */
export type SearchResultMap = {
    [T in SearchMediaType]: Record<string, IPluginSearchResult<T>>;
};

function emptyResultMap(): SearchResultMap {
    return {
        music: {},
        album: {},
        artist: {},
        sheet: {},
    };
}

// ── Atoms ──

/** 当前搜索关键词（由路由 params 驱动，同时标识内存快照所属关键词） */
export const searchQueryAtom = atom<string>('');

/** 全部搜索结果 */
export const searchResultsAtom = atom<SearchResultMap>(emptyResultMap());

/** 当前激活的媒体类型 tab */
export const activeMediaTypeAtom = atom<SearchMediaType>('music');

/** 当前搜索快照的结果列表滚动位置（只驻留内存，不写入 URL） */
export const searchScrollTopAtom = atom<number>(0);

/**
 * 每种媒体类型各自记忆上次选中的插件 hash。
 * 值为 pluginHash，空字符串表示尚未选择（将使用第一个可用插件）。
 */
export const activePluginPerTypeAtom = atom<Record<SearchMediaType, string>>({
    music: '',
    album: '',
    artist: '',
    sheet: '',
});

// ── Store 实例 ──

export const store = getDefaultStore();

// ── 请求代际 / 令牌 ──

/** 搜索快照代际：新关键词重置结果时递增，用于丢弃上一关键词的迟到响应 */
let searchGeneration = 0;

/** 请求令牌：每次 search/loadMore 递增，防止同一 slot 的旧请求覆盖新请求 */
let searchRequestToken = 0;

export function getSearchGeneration(): number {
    return searchGeneration;
}

export function nextSearchRequestToken(): number {
    return ++searchRequestToken;
}

/** 当前关键词是否仍与内存快照一致 */
export function isActiveSearchQuery(query: string): boolean {
    return store.get(searchQueryAtom) === query;
}

/**
 * 校验异步搜索响应是否仍属于当前关键词、代际与 slot。
 * 任一环节变化（新关键词、重新搜索、重试）都应丢弃该响应。
 */
export function isSearchRequestCurrent<T extends SearchMediaType>(
    type: T,
    pluginHash: string,
    query: string,
    generation: number,
    requestToken: number,
): boolean {
    if (generation !== searchGeneration) return false;
    if (store.get(searchQueryAtom) !== query) return false;

    const current = getPluginResult(type, pluginHash);
    return current?.query === query && current.requestToken === requestToken;
}

// ── 工具函数 ──

/** 获取某个 plugin + type 组合下的搜索结果 */
export function getPluginResult<T extends SearchMediaType>(
    type: T,
    pluginHash: string,
): IPluginSearchResult<T> | undefined {
    const map = store.get(searchResultsAtom);
    return map[type][pluginHash] as IPluginSearchResult<T> | undefined;
}

/** 更新某个 plugin + type 组合下的搜索结果（immutable） */
export function setPluginResult<T extends SearchMediaType>(
    type: T,
    pluginHash: string,
    updater:
        | Partial<IPluginSearchResult<T>>
        | ((prev: IPluginSearchResult<T>) => Partial<IPluginSearchResult<T>>),
): void {
    const map = store.get(searchResultsAtom);
    const prev =
        (map[type][pluginHash] as IPluginSearchResult<T>) ??
        ({
            query: '',
            page: 0,
            isEnd: false,
            status: RequestStatus.Idle,
            data: [],
        } satisfies IPluginSearchResult<T>);
    const patch = typeof updater === 'function' ? updater(prev) : updater;
    const next: SearchResultMap = {
        ...map,
        [type]: {
            ...map[type],
            [pluginHash]: { ...prev, ...patch },
        },
    };
    store.set(searchResultsAtom, next);
}

/** 重置全部搜索结果并推进代际，使旧请求的迟到响应失效 */
export function resetSearchResults(): void {
    searchGeneration += 1;
    store.set(searchResultsAtom, emptyResultMap());
}

/**
 * 新关键词：重置结果、当前 Tab、滚动位置与请求代际。
 * 按既有约束不重置 activePluginPerTypeAtom，保留用户此前选择的插件偏好。
 */
export function resetSearchForQuery(query: string): void {
    resetSearchResults();
    store.set(searchQueryAtom, query);
    store.set(activeMediaTypeAtom, 'music');
    store.set(searchScrollTopAtom, 0);
}
