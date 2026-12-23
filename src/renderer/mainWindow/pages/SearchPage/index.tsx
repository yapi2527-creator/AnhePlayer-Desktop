/**
 * SearchPage — 搜索结果页
 *
 * URL 格式: /search/:query（query 经 encodeURIComponent 编码）
 *
 * 布局：
 *   标题  "xxx的搜索结果"（xxx 以品牌色显示）
 *   TabBar  音乐 | 专辑 | 作者 | 歌单
 *   Chips   当前 type 可用的插件列表
 *   Body    根据 type 渲染对应 ResultComponent
 *
 * 状态全部由 jotai store 管理，方便未来前进/后退恢复。
 */

import { useEffect, useLayoutEffect, useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getPlatformLabel } from '@common/platformLabel';
import { useParams } from 'react-router';
import { useAtomValue, useSetAtom } from 'jotai/react';
import { useSortedSearchablePlugins } from '@infra/pluginManager/renderer/hooks';
import { PluginFeatureUnavailable } from '../../components/business/PluginFeatureUnavailable';
import { TabBar } from '../../components/ui/TabBar';
import { Chip } from '../../components/ui/Chip';
import { MusicResult } from './components/MusicResult';
import { AlbumResult } from './components/AlbumResult';
import { ArtistResult } from './components/ArtistResult';
import { SheetResult } from './components/SheetResult';
import {
    SEARCH_MEDIA_TYPES,
    SEARCH_TAB_LABEL_KEYS,
    type SearchMediaType,
    searchQueryAtom,
    searchResultsAtom,
    searchScrollTopAtom,
    activeMediaTypeAtom,
    activePluginPerTypeAtom,
    resetSearchForQuery,
    store,
} from './store';
import { resolveSearchScrollContainer, restoreSearchScrollPosition } from './scroll';
import { useSearch } from './useSearch';
import './index.scss';

// ── 组件映射 ──

const RESULT_COMPONENTS: Record<SearchMediaType, React.ComponentType<{ pluginHash: string }>> = {
    music: MusicResult,
    album: AlbumResult,
    artist: ArtistResult,
    sheet: SheetResult,
};

// ── SearchPage ──

export default function SearchPage() {
    const { t } = useTranslation();
    const { query } = useParams<{ query: string }>();
    // react-router 已对 URL 参数自动解码，无需再调用 decodeURIComponent

    const activeType = useAtomValue(activeMediaTypeAtom);
    const pluginPerType = useAtomValue(activePluginPerTypeAtom);
    const results = useAtomValue(searchResultsAtom);
    const setActiveType = useSetAtom(activeMediaTypeAtom);
    const setPluginPerType = useSetAtom(activePluginPerTypeAtom);

    const { search } = useSearch();
    const rootRef = useRef<HTMLDivElement>(null);
    const queryRef = useRef(query);
    queryRef.current = query;

    // 内存快照中的关键词与路由一致时可立即复用；新关键词等待 layout effect 重置后再搜索
    const [readyQuery, setReadyQuery] = useState<string | null>(() =>
        query && store.get(searchQueryAtom) === query ? query : null,
    );

    // 滚动恢复状态机：StrictMode 重跑 effect 时可安全重启，用户主动切 Tab/来源后不再误恢复
    const restoreStateRef = useRef<'idle' | 'restoring' | 'done'>('idle');
    const cancelRestoreRef = useRef<(() => void) | null>(null);
    const isRestoringScrollRef = useRef(false);

    const cancelPendingScrollRestore = useCallback(() => {
        cancelRestoreRef.current?.();
        cancelRestoreRef.current = null;
        isRestoringScrollRef.current = false;
        restoreStateRef.current = 'done';
    }, []);

    // ── query 变化：同关键词返回复用快照，新关键词重置快照与滚动位置 ──
    useLayoutEffect(() => {
        if (!query) {
            setReadyQuery(null);
            return;
        }

        if (store.get(searchQueryAtom) !== query) {
            // 新关键词：作废旧快照与迟到请求，回到音乐 Tab 并从顶部开始
            cancelPendingScrollRestore();
            resetSearchForQuery(query);
            const container = resolveSearchScrollContainer(rootRef.current);
            if (container) container.scrollTop = 0;
        }

        setReadyQuery(query);
    }, [query, cancelPendingScrollRestore]);

    // ── 滚动位置持久化：监听主内容容器并写入内存快照（不写入 URL） ──
    useEffect(() => {
        const container = resolveSearchScrollContainer(rootRef.current);
        if (!container) return;

        const handleScroll = () => {
            if (isRestoringScrollRef.current) return;
            if (store.get(searchQueryAtom) !== queryRef.current) return;
            const nextScrollTop = Math.max(0, container.scrollTop);
            if (store.get(searchScrollTopAtom) !== nextScrollTop) {
                store.set(searchScrollTopAtom, nextScrollTop);
            }
        };

        container.addEventListener('scroll', handleScroll, { passive: true });
        return () => container.removeEventListener('scroll', handleScroll);
    }, []);

    // 点击结果卡片前同步抓取精确滚动位置（scroll 事件可能尚未派发）
    const handleResultClickCapture = useCallback(() => {
        if (isRestoringScrollRef.current) return;
        if (store.get(searchQueryAtom) !== queryRef.current) return;
        const container = resolveSearchScrollContainer(rootRef.current);
        if (!container) return;
        const nextScrollTop = Math.max(0, container.scrollTop);
        if (store.get(searchScrollTopAtom) !== nextScrollTop) {
            store.set(searchScrollTopAtom, nextScrollTop);
        }
    }, []);

    // ── 当前 type 下可用的插件列表 ──
    const availablePlugins = useSortedSearchablePlugins(activeType);

    // ── 当前激活的插件 hash ──
    const activePluginHash = useMemo(() => {
        const stored = pluginPerType[activeType];
        // 如果之前有选择且仍然可用 → 继续使用
        if (stored && availablePlugins.some((p) => p.hash === stored)) {
            return stored;
        }
        // 否则 fallback 到第一个
        return availablePlugins[0]?.hash ?? '';
    }, [pluginPerType, activeType, availablePlugins]);

    // ── 自动触发搜索（当 query/type/plugin 变化时） ──
    // 有意不依赖 results：通过 store.get 读取最新快照避免无限循环。
    useEffect(() => {
        if (!query || readyQuery !== query || !activePluginHash) return;

        // 避免重复发起：用 store.get 取最新快照（不依赖渲染周期的 results）
        const currentResults = store.get(searchResultsAtom);
        const existing = currentResults[activeType]?.[activePluginHash];
        if (existing && existing.query === query && existing.data.length > 0) {
            // 已有数据，不重复搜索
            return;
        }
        if (existing && existing.status !== undefined && existing.query === query) {
            // 已在请求中或已有状态
            return;
        }

        search(query, activeType, activePluginHash);
    }, [readyQuery, query, activeType, activePluginHash, search]);

    // ── 从详情返回后恢复滚动位置 ──
    const resultDataLength = results[activeType]?.[activePluginHash]?.data.length ?? 0;
    useEffect(() => {
        if (!query || readyQuery !== query) return;
        if (restoreStateRef.current !== 'idle') return;

        const container = resolveSearchScrollContainer(rootRef.current);
        if (!container) {
            restoreStateRef.current = 'done';
            return;
        }

        const target = store.get(searchScrollTopAtom);
        if (target <= 0) {
            container.scrollTop = 0;
            restoreStateRef.current = 'done';
            return;
        }

        // 数据尚未渲染时先等待，避免虚拟列表高度不足导致滚动被夹到 0
        if (resultDataLength <= 0) return;

        restoreStateRef.current = 'restoring';
        isRestoringScrollRef.current = true;
        const cancel = restoreSearchScrollPosition(container, target, () => {
            restoreStateRef.current = 'done';
            cancelRestoreRef.current = null;
            isRestoringScrollRef.current = false;
            if (store.get(searchQueryAtom) === query) {
                const actualScrollTop = Math.max(0, container.scrollTop);
                if (store.get(searchScrollTopAtom) !== actualScrollTop) {
                    store.set(searchScrollTopAtom, actualScrollTop);
                }
            }
        });
        cancelRestoreRef.current = cancel;

        return () => {
            cancel();
            if (cancelRestoreRef.current === cancel) cancelRestoreRef.current = null;
            isRestoringScrollRef.current = false;
            if (restoreStateRef.current !== 'done') {
                restoreStateRef.current = 'idle';
            }
        };
    }, [readyQuery, query, activeType, activePluginHash, resultDataLength]);

    // ── 切换 Tab ──
    const handleTabChange = useCallback(
        (key: string) => {
            cancelPendingScrollRestore();
            setActiveType(key as SearchMediaType);
        },
        [cancelPendingScrollRestore, setActiveType],
    );

    // ── 切换插件 ──
    const handlePluginChange = useCallback(
        (hash: string) => {
            cancelPendingScrollRestore();
            setPluginPerType((prev) => ({
                ...prev,
                [activeType]: hash,
            }));
        },
        [activeType, cancelPendingScrollRestore, setPluginPerType],
    );

    // ── 渲染 ──
    const ResultComponent = RESULT_COMPONENTS[activeType];

    const tabItems = useMemo(
        () =>
            SEARCH_MEDIA_TYPES.map((key) => ({
                key,
                label: t(SEARCH_TAB_LABEL_KEYS[key]),
            })),
        [t],
    );

    return (
        <div className="p-search" ref={rootRef} onClickCapture={handleResultClickCapture}>
            {/* 标题 */}
            <div className="p-search__header">
                <h2 className="p-search__title">
                    <span className="p-search__title-keyword">「{query}」</span>
                    {t('search.result_title')}
                </h2>

                <div className="p-search__filters">
                    {/* Tab Bar */}
                    <TabBar items={tabItems} activeKey={activeType} onChange={handleTabChange} />

                    {/* Plugin Chips */}
                    <div className="p-search__plugins">
                        {availablePlugins.map((plugin) => (
                            <Chip
                                key={plugin.hash}
                                label={getPlatformLabel(plugin.lxSourceKey || plugin.platform)}
                                active={plugin.hash === activePluginHash}
                                onClick={() => handlePluginChange(plugin.hash)}
                            />
                        ))}
                    </div>
                </div>
            </div>

            {/* 结果区 */}
            <div className="p-search__result-body">
                {activePluginHash ? (
                    <ResultComponent pluginHash={activePluginHash} />
                ) : (
                    <PluginFeatureUnavailable featureName={t('common.search')} />
                )}
            </div>
        </div>
    );
}
