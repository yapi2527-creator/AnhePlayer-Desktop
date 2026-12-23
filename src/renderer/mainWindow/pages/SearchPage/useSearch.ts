/**
 * useSearch — 搜索页核心 Hook
 *
 * 提供：
 * - search(query, type, pluginHash)  首次搜索
 * - loadMore(type, pluginHash)       加载更多
 * - 自动处理：首页数据为空但未结束时自动拉取下一页
 *
 * 防腐设计：
 * - fetchPage 写入前检查搜索代际、当前关键词与请求令牌（防止新关键词/重试被迟到响应覆盖）
 * - autoContinue 仅追踪本轮新增数据量而非累积量（M1 修复）
 */

import { useCallback } from 'react';
import { RequestStatus } from '@common/constant';
import pluginManager from '@infra/pluginManager/renderer';
import {
    type SearchMediaType,
    getPluginResult,
    setPluginResult,
    getSearchGeneration,
    nextSearchRequestToken,
    isActiveSearchQuery,
    isSearchRequestCurrent,
} from './store';

/** 最大自动续页次数（防止死循环） */
const MAX_AUTO_CONTINUE = 3;

/** 迟到响应统一返回值：不写 store，也不触发自动续页 */
const STALE_RESULT = { success: false, isEnd: true, dataLen: 0 };

/**
 * 执行一次搜索请求并写入 store。
 *
 * 写入前会校验代际、当前关键词、slot 关键词与请求令牌，
 * 防止迟到响应覆盖新关键词或新一次搜索。
 */
async function fetchPage<T extends SearchMediaType>(
    query: string,
    page: number,
    type: T,
    pluginHash: string,
    generation: number,
    requestToken: number,
): Promise<{ success: boolean; isEnd: boolean; dataLen: number }> {
    try {
        const result = await pluginManager.callPluginMethod({
            hash: pluginHash,
            method: 'search',
            args: [query, page, type],
        });

        // ── Stale guard：写入前确认关键词、代际与请求令牌均未变化 ──
        if (!isSearchRequestCurrent(type, pluginHash, query, generation, requestToken)) {
            return STALE_RESULT;
        }

        const current = getPluginResult(type, pluginHash);
        if (!current) return STALE_RESULT;

        const resData = (result?.data ?? []) as IMedia.SupportMediaItem[T][];
        const resIsEnd = result?.isEnd ?? true;

        if (__DEV__) {
            console.log(
                `[useSearch] ${pluginHash} / ${type} / page ${page}:`,
                `${resData.length} items, isEnd=${resIsEnd}`,
                resData,
            );
        }

        const prevData = (current.data ?? []) as IMedia.SupportMediaItem[T][];

        setPluginResult(type, pluginHash, {
            query,
            page,
            isEnd: resIsEnd,
            status: RequestStatus.Done,
            errorMessage: undefined,
            data: page === 1 ? resData : [...prevData, ...resData],
        });

        return { success: true, isEnd: resIsEnd, dataLen: resData.length };
    } catch (err) {
        // 过期请求的失败同样不能写入当前快照
        if (!isSearchRequestCurrent(type, pluginHash, query, generation, requestToken)) {
            return STALE_RESULT;
        }

        console.error(`[useSearch] search failed: ${pluginHash} / ${type} / page ${page}`, err);
        setPluginResult(type, pluginHash, {
            status: RequestStatus.Error,
            errorMessage:
                err instanceof Error && err.message.startsWith('汽水') ? err.message : undefined,
        });
        return { success: false, isEnd: true, dataLen: 0 };
    }
}

/**
 * 自动续页：如果当前页返回空数据但 isEnd 为 false，自动拉取下一页。
 * 最多续 MAX_AUTO_CONTINUE 次。
 *
 * 只检查每轮 fetchPage 的返回值（dataLen）判断是否继续，
 * 不依赖累积数据量（避免 loadMore 场景下已有数据导致立即 break）。
 */
async function autoContinue<T extends SearchMediaType>(
    query: string,
    startPage: number,
    type: T,
    pluginHash: string,
    generation: number,
    requestToken: number,
): Promise<void> {
    let page = startPage;
    for (let i = 0; i < MAX_AUTO_CONTINUE; i++) {
        const prev = getPluginResult(type, pluginHash);
        if (
            !prev ||
            prev.isEnd ||
            prev.query !== query ||
            prev.requestToken !== requestToken ||
            !isSearchRequestCurrent(type, pluginHash, query, generation, requestToken)
        ) {
            break;
        }

        page += 1;
        setPluginResult(type, pluginHash, { status: RequestStatus.Pending });

        const result = await fetchPage(query, page, type, pluginHash, generation, requestToken);
        // 请求失败、到底、或获取到新数据 → 停止自动续页
        if (!result.success || result.isEnd || result.dataLen > 0) break;
    }
}

export function useSearch() {
    /**
     * 首次搜索：从第 1 页开始。
     * 会重置该 slot 并签发新的请求令牌，旧请求返回后会被 stale guard 丢弃。
     */
    const search = useCallback(async (query: string, type: SearchMediaType, pluginHash: string) => {
        if (!query.trim() || !pluginHash) return;
        if (!isActiveSearchQuery(query)) return;

        const generation = getSearchGeneration();
        const requestToken = nextSearchRequestToken();

        // 初始化状态
        setPluginResult(type, pluginHash, {
            query,
            requestToken,
            page: 1,
            isEnd: false,
            status: RequestStatus.Pending,
            errorMessage: undefined,
            data: [],
        });

        const result = await fetchPage(query, 1, type, pluginHash, generation, requestToken);

        // 首页无数据且未到底 → 自动续页
        if (result.success && !result.isEnd && result.dataLen === 0) {
            await autoContinue(query, 1, type, pluginHash, generation, requestToken);
        }
    }, []);

    /**
     * 加载更多：在当前 page 基础上 +1。
     */
    const loadMore = useCallback(async (type: SearchMediaType, pluginHash: string) => {
        const prev = getPluginResult(type, pluginHash);
        if (!prev || prev.isEnd || prev.status === RequestStatus.Pending) return;

        const nextPage = prev.page + 1;
        const { query } = prev;
        if (!query || !isActiveSearchQuery(query)) return;

        const generation = getSearchGeneration();
        const requestToken = nextSearchRequestToken();

        setPluginResult(type, pluginHash, {
            status: RequestStatus.Pending,
            errorMessage: undefined,
            requestToken,
        });

        const result = await fetchPage(query, nextPage, type, pluginHash, generation, requestToken);

        // 本页无数据且未到底 → 自动续页
        if (result.success && !result.isEnd && result.dataLen === 0) {
            await autoContinue(query, nextPage, type, pluginHash, generation, requestToken);
        }
    }, []);

    return { search, loadMore };
}
