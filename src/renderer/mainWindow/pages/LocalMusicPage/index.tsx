import { useState, useMemo, useCallback, useDeferredValue, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai/react';
import {
    ArrowDown,
    ArrowUp,
    Check,
    FolderSearch,
    Search,
    RefreshCw,
    ArrowDownUp,
} from 'lucide-react';
import { RequestStatus } from '@common/constant';
import { cn } from '@common/cn';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { TabBar, type TabItem } from '../../components/ui/TabBar';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { SongTable } from '../../components/business/SongTable';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import { showModal } from '../../components/ui/Modal/modalManager';
import { useStatusColumn, useRowContextMenu, useSelection } from './hooks';
import {
    filteredLocalMusicAtom,
    localMusicLoadingAtom,
    totalCountAtom,
    artistListAtom,
    albumListAtom,
    scanningAtom,
    ensureLocalMusicStore,
} from './store';
import { ArtistsTab } from './components/ArtistsTab';
import { AlbumsTab } from './components/AlbumsTab';
import { FoldersTab } from './components/FoldersTab';
import type { HideableColumn } from '../../components/business/SongTable';
import './index.scss';

// ─── Constants ───

const HIDE_COLUMNS: HideableColumn[] = ['platform'];

type LocalMusicSortBy = 'title' | 'artist' | 'album' | 'duration' | 'createdAt' | 'fileMtime';

const SORT_OPTIONS: Array<{
    value: LocalMusicSortBy;
    labelKey: string;
    shortLabelKey: string;
}> = [
    {
        value: 'title',
        labelKey: 'local_music.sort_by_title',
        shortLabelKey: 'local_music.sort_short_title',
    },
    {
        value: 'artist',
        labelKey: 'local_music.sort_by_artist',
        shortLabelKey: 'local_music.sort_short_artist',
    },
    {
        value: 'album',
        labelKey: 'local_music.sort_by_album',
        shortLabelKey: 'local_music.sort_short_album',
    },
    {
        value: 'duration',
        labelKey: 'local_music.sort_by_duration',
        shortLabelKey: 'local_music.sort_short_duration',
    },
    {
        value: 'createdAt',
        labelKey: 'local_music.sort_by_created_at',
        shortLabelKey: 'local_music.sort_short_created_at',
    },
    {
        value: 'fileMtime',
        labelKey: 'local_music.sort_by_file_mtime',
        shortLabelKey: 'local_music.sort_short_file_mtime',
    },
];

/** 未知旧值回退到默认排序，避免比较器拿到 undefined。 */
function normalizeSortBy(value: unknown): LocalMusicSortBy {
    return SORT_OPTIONS.some((option) => option.value === value)
        ? (value as LocalMusicSortBy)
        : 'createdAt';
}

// ─── Tab 定义 ───

type LocalMusicTab = 'songs' | 'artists' | 'albums' | 'folders';

const TAB_KEYS: LocalMusicTab[] = ['songs', 'artists', 'albums', 'folders'];

/**
 * LocalMusicPage — 本地音乐页面
 *
 * 路由: /local-music
 *
 * 功能：
 *   - 页头：标题 + "扫描文件夹" 按钮
 *   - TabBar：单曲 / 歌手 / 专辑 / 文件夹
 *   - 单曲 Tab：SongToolbar + SongTable
 *   - 歌手 Tab：master-detail 布局
 *   - 专辑 Tab：master-detail 布局
 *   - 文件夹 Tab：树形展开结构
 *   - 扫描文件夹 Modal
 *
 * 设计稿还原（像素级）：
 *   页面: pt --space-4
 *   页头: title-size bold, flex justify-between, mb --space-5
 *   TabBar: mb --space-4
 */
export default function LocalMusicPage() {
    const { t } = useTranslation();

    // ── 初始化 store ──
    useEffect(() => {
        ensureLocalMusicStore();
    }, []);

    // ── Tab 状态 ──
    const [activeTab, setActiveTab] = useState<LocalMusicTab>('songs');

    // ── 搜索 ──
    const [searchValue, setSearchValue] = useState('');
    const deferredSearch = useDeferredValue(searchValue);

    // ── 排序（与移动端一致持久化，升序/降序可单独切换） ──
    const [sortByConfig, setSortBy] = useConfigValue('localMusic.sortBy');
    const [sortDescendingConfig, setSortDescending] = useConfigValue('localMusic.sortDescending');
    const sortBy = normalizeSortBy(sortByConfig);
    const sortDescending = sortDescendingConfig ?? true;
    const [sortMenuOpen, setSortMenuOpen] = useState(false);

    // ── 从 store 读取数据（同步） ──
    const allSongs = useAtomValue(filteredLocalMusicAtom);
    const loading = useAtomValue(localMusicLoadingAtom);
    const totalCount = useAtomValue(totalCountAtom);
    const artistList = useAtomValue(artistListAtom);
    const albumList = useAtomValue(albumListAtom);
    const scanning = useAtomValue(scanningAtom);

    // ── Tab 项（带计数） ──
    const tabItems = useMemo<TabItem[]>(() => {
        const tabLabels: Record<LocalMusicTab, string> = {
            songs: t('local_music.tab_songs'),
            artists: t('local_music.tab_artists'),
            albums: t('local_music.tab_albums'),
            folders: t('local_music.tab_folders'),
        };
        return TAB_KEYS.map((key) => {
            let label = tabLabels[key];
            if (key === 'songs' && totalCount > 0) {
                label += ` (${totalCount})`;
            } else if (key === 'artists' && artistList.length > 0) {
                label += ` (${artistList.length})`;
            } else if (key === 'albums' && albumList.length > 0) {
                label += ` (${albumList.length})`;
            }
            return { key, label };
        });
    }, [t, totalCount, artistList.length, albumList.length]);

    // ── 搜索过滤 + 排序（仅 songs Tab） ──
    const filteredSongs = useMemo(() => {
        const keyword = deferredSearch.trim().toLowerCase();
        const matched = keyword
            ? allSongs.filter(
                  (item) =>
                      item.title.toLowerCase().includes(keyword) ||
                      (item.artist ?? '').toLowerCase().includes(keyword) ||
                      (item.album ?? '').toLowerCase().includes(keyword),
              )
            : [...allSongs];

        const multiplier = sortDescending ? -1 : 1;
        return matched.sort((a, b) => {
            let result: number;
            switch (sortBy) {
                case 'artist':
                    result = a.artist.localeCompare(b.artist, 'zh-CN');
                    break;
                case 'album':
                    result = (a.album ?? '').localeCompare(b.album ?? '', 'zh-CN');
                    break;
                case 'duration':
                    result = (a.duration ?? 0) - (b.duration ?? 0);
                    break;
                case 'createdAt':
                    result = (a.createdAt ?? 0) - (b.createdAt ?? 0);
                    break;
                case 'fileMtime':
                    result = (a.fileMtime ?? 0) - (b.fileMtime ?? 0);
                    break;
                default:
                    result = a.title.localeCompare(b.title, 'zh-CN');
            }
            if (result === 0 && sortBy !== 'title') {
                result = a.title.localeCompare(b.title, 'zh-CN');
            }
            return result * multiplier;
        });
    }, [allSongs, deferredSearch, sortBy, sortDescending]);

    // ── 多选 ──
    const { selectionProps } = useSelection([deferredSearch, sortBy, sortDescending]);

    useEffect(() => {
        if (!sortMenuOpen) return;
        const close = (event: MouseEvent) => {
            if (!(event.target as Element).closest('.p-local-music__sort')) {
                setSortMenuOpen(false);
            }
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setSortMenuOpen(false);
        };
        document.addEventListener('mousedown', close);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('mousedown', close);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [sortMenuOpen]);

    // ── 操作回调 ──
    const handleRowContextMenu = useRowContextMenu();

    const handleScanFolder = useCallback(() => {
        showModal('ScanFolderModal');
    }, []);

    // ── 状态列渲染 ──
    const statusColumn = useStatusColumn();

    const isEmpty = !loading && totalCount === 0;
    const activeSortOption = SORT_OPTIONS.find((o) => o.value === sortBy)!;
    const sortDirectionHint = t(
        sortDescending ? 'local_music.sort_descending_hint' : 'local_music.sort_ascending_hint',
    );

    const handleTabChange = useCallback((key: string) => {
        setActiveTab(key as LocalMusicTab);
        setSortMenuOpen(false);
    }, []);

    return (
        <div className="p-local-music">
            {/* ── 页头（标题 + 全局搜索 + 扫描文件夹） ── */}
            <div className="p-local-music__header">
                <div className="p-local-music__title-row">
                    <h2 className="p-local-music__title">{t('local_music.title')}</h2>
                    {scanning && <RefreshCw size={20} className="p-local-music__scan-indicator" />}
                </div>
                <div className="p-local-music__header-actions">
                    <Input
                        className="p-local-music__search"
                        prefix={<Search size={14} />}
                        placeholder={t('local_music.search_placeholder')}
                        value={searchValue}
                        onChange={(e) => setSearchValue(e.target.value)}
                        allowClear
                        onClear={() => setSearchValue('')}
                    />
                    <Button
                        variant="secondary"
                        size="md"
                        icon={<FolderSearch size={16} />}
                        onClick={handleScanFolder}
                    >
                        {t('local_music.scan_folder')}
                    </Button>
                </div>
            </div>

            {/* ── TabBar + 单曲排序控件 ── */}
            <div className="p-local-music__tab-row">
                <TabBar
                    items={tabItems}
                    activeKey={activeTab}
                    mode="scroll"
                    onChange={handleTabChange}
                />
                {activeTab === 'songs' && (
                    <div className="p-local-music__sort">
                        <div className="p-local-music__sort-split">
                            <button
                                type="button"
                                className={cn(
                                    'p-local-music__sort-trigger',
                                    sortMenuOpen && 'is-open',
                                )}
                                aria-haspopup="menu"
                                aria-expanded={sortMenuOpen}
                                title={t('local_music.sort_by', {
                                    label: t(activeSortOption.labelKey),
                                })}
                                onClick={() => setSortMenuOpen((open) => !open)}
                            >
                                <ArrowDownUp size={14} aria-hidden="true" />
                                <span>{t(activeSortOption.shortLabelKey)}</span>
                            </button>
                            <button
                                type="button"
                                className="p-local-music__sort-dir"
                                aria-label={sortDirectionHint}
                                title={sortDirectionHint}
                                onClick={() => setSortDescending(!sortDescending)}
                            >
                                {sortDescending ? (
                                    <ArrowDown size={14} aria-hidden="true" />
                                ) : (
                                    <ArrowUp size={14} aria-hidden="true" />
                                )}
                            </button>
                        </div>
                        {sortMenuOpen && (
                            <div className="p-local-music__sort-menu" role="menu">
                                {SORT_OPTIONS.map((option) => (
                                    <button
                                        key={option.value}
                                        type="button"
                                        className={cn(
                                            'p-local-music__sort-option',
                                            sortBy === option.value && 'is-active',
                                        )}
                                        role="menuitemradio"
                                        aria-checked={sortBy === option.value}
                                        onClick={() => {
                                            setSortBy(option.value);
                                            setSortMenuOpen(false);
                                        }}
                                    >
                                        <span className="p-local-music__sort-option-icon">
                                            {sortBy === option.value && (
                                                <Check size={15} aria-hidden="true" />
                                            )}
                                        </span>
                                        <span>{t(option.labelKey)}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* ── Tab 内容 ── */}
            <div className="p-local-music__body">
                {activeTab === 'songs' &&
                    (isEmpty ? (
                        <StatusPlaceholder
                            status={loading ? RequestStatus.Pending : RequestStatus.Done}
                            isEmpty={isEmpty}
                            emptyTitle={t('local_music.empty_title')}
                            emptyDescription={t('local_music.empty_desc')}
                        />
                    ) : (
                        <SongTable
                            data={filteredSongs}
                            requestStatus={RequestStatus.Done}
                            onRowContextMenu={handleRowContextMenu}
                            statusColumn={statusColumn}
                            hideColumns={HIDE_COLUMNS}
                            {...selectionProps}
                        />
                    ))}

                {activeTab === 'artists' && (
                    <ArtistsTab isEmpty={isEmpty} searchKeyword={deferredSearch} />
                )}

                {activeTab === 'albums' && (
                    <AlbumsTab isEmpty={isEmpty} searchKeyword={deferredSearch} />
                )}

                {activeTab === 'folders' && (
                    <FoldersTab isEmpty={isEmpty} searchKeyword={deferredSearch} />
                )}
            </div>
        </div>
    );
}
