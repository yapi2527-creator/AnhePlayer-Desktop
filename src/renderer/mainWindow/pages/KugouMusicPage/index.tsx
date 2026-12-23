import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
    ArrowLeft,
    Download,
    FolderPlus,
    Gift,
    ListMusic,
    LogIn,
    LogOut,
    Music2,
    Radio,
    RefreshCw,
    Sparkles,
    User,
} from 'lucide-react';
import { RequestStatus } from '@common/constant';
import kugouConcept, { useKugouAccountState } from '@infra/kugouAccount/renderer';
import {
    KUGOU_CONCEPT_SOURCE,
    type IKugouAccountPlaylist,
    type IKugouCollection,
    type KugouCollectionType,
} from '@infra/kugouAccount/common/types';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { TabBar, type TabItem } from '../../components/ui/TabBar';
import { SongToolbar } from '../../components/ui/SongToolbar';
import { SongTable, type RowInteractionDetail } from '../../components/business/SongTable';
import { FavoriteButton } from '../../components/business/FavoriteButton';
import { Button } from '../../components/ui/Button';
import { Chip } from '../../components/ui/Chip';
import { ListFooter } from '../../components/ui/ListFooter';
import MediaGrid, { type IMediaGridItem } from '../../components/ui/MediaGrid';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import { showContextMenu } from '../../components/ui/ContextMenu/contextMenuManager';
import { showModal } from '../../components/ui/Modal/modalManager';
import { showToast } from '../../components/ui/Toast';
import { KugouLoginPanel } from '../../components/kugou/KugouLoginPanel';
import { errorMessage, showKugouApiError } from '../../components/kugou/errorFeedback';
import './index.scss';

type KugouTab = 'recommend' | 'browse' | 'account';
type BrowseKind = 'playlist' | 'rank';

interface GridItem extends IMediaGridItem {
    description?: string;
    songCount?: number | null;
}

interface CollectionView {
    key: string;
    source: 'collection' | 'account';
    type?: KugouCollectionType;
    id: string;
    title: string;
    description?: string;
    songs: IMusic.IMusicItem[];
    page: number;
    hasMore: boolean;
    status: RequestStatus;
    loadMoreStatus: RequestStatus;
    playAllLoading?: boolean;
}

function toCollectionGrid(item: IKugouCollection): GridItem {
    return {
        id: item.id,
        title: item.title,
        artwork: item.coverUrl ?? undefined,
        artist: item.description,
        description: item.description,
        platform: KUGOU_CONCEPT_SOURCE,
    };
}

export default function KugouMusicPage() {
    const { t } = useTranslation();
    const account = useKugouAccountState();
    const loggedIn = account.status === 'SIGNED_IN' && !!account.accountScope;
    const scope = account.accountScope ?? '';
    const claimTone =
        account.claimStatus === 'CLAIMED' || account.claimStatus === 'ALREADY_CLAIMED'
            ? 'success'
            : account.claimStatus === 'ERROR' || account.claimStatus === 'NEED_LOGIN'
              ? 'danger'
              : account.claimStatus === 'NEED_OFFICIAL_APP' || account.claimStatus === 'INELIGIBLE'
                ? 'warning'
                : 'info';

    const [activeTab, setActiveTab] = useState<KugouTab>('recommend');
    const [showLogin, setShowLogin] = useState(false);
    const [loggingOut, setLoggingOut] = useState(false);
    const [refreshing, setRefreshing] = useState(false);

    const [dailySongs, setDailySongs] = useState<IMusic.IMusicItem[]>([]);
    const [dailyStatus, setDailyStatus] = useState<RequestStatus>(RequestStatus.Idle);

    const [browseKind, setBrowseKind] = useState<BrowseKind>('playlist');
    const [browsePlaylists, setBrowsePlaylists] = useState<GridItem[]>([]);
    const [browseRanks, setBrowseRanks] = useState<GridItem[]>([]);
    const [browseStatus, setBrowseStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [browseLoadMore, setBrowseLoadMore] = useState<RequestStatus>(RequestStatus.Done);
    const [browsePage, setBrowsePage] = useState(1);
    const [browseHasMore, setBrowseHasMore] = useState(true);

    const [accountLists, setAccountLists] = useState<IKugouAccountPlaylist[]>([]);
    const [accountStatus, setAccountStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [accountLoadMore, setAccountLoadMore] = useState<RequestStatus>(RequestStatus.Done);
    const [accountPage, setAccountPage] = useState(1);
    const [accountHasMore, setAccountHasMore] = useState(true);
    const [accountListTotal, setAccountListTotal] = useState<number | null>(null);

    const [collection, setCollection] = useState<CollectionView | null>(null);

    const seqRef = useRef({
        daily: 0,
        browse: 0,
        account: 0,
        collection: 0,
    });
    const lastClaimErrorRef = useRef('');
    const accountRawCountRef = useRef(0);
    const accountDetailRawRef = useRef({ key: '', rawCount: 0 });

    useEffect(() => {
        if (account.claimStatus !== 'ERROR') return;
        const detail = account.claimMessage || t('kugou.claim_failed');
        const key = `${account.lastClaimCheck ?? ''}:${detail}`;
        if (lastClaimErrorRef.current === key) return;
        lastClaimErrorRef.current = key;
        showKugouApiError(detail, t('kugou.claim_failed'));
    }, [account.claimStatus, account.claimMessage, account.lastClaimCheck, t]);

    // 账号变化时丢弃旧账号列表、详情与每日推荐。
    useEffect(() => {
        seqRef.current.daily++;
        seqRef.current.account++;
        seqRef.current.collection++;
        accountRawCountRef.current = 0;
        accountDetailRawRef.current = { key: '', rawCount: 0 };
        setDailySongs([]);
        setDailyStatus(RequestStatus.Idle);
        setAccountLists([]);
        setAccountStatus(RequestStatus.Idle);
        setAccountPage(1);
        setAccountHasMore(true);
        setAccountListTotal(null);
        setCollection(null);
    }, [scope, loggedIn]);

    const loadDaily = useCallback(
        async (force = false) => {
            if (!force && dailyStatus === RequestStatus.Pending) return;
            const seq = ++seqRef.current.daily;
            setDailyStatus(RequestStatus.Pending);
            try {
                const songs = await kugouConcept.loadDailyRecommendSongs();
                if (seq !== seqRef.current.daily) return;
                setDailySongs(songs);
                setDailyStatus(RequestStatus.Done);
            } catch (error) {
                if (seq !== seqRef.current.daily) return;
                setDailyStatus(RequestStatus.Error);
                showKugouApiError(error, t('kugou.load_failed'));
            }
        },
        [dailyStatus, t],
    );

    const loadBrowse = useCallback(
        async (kind: BrowseKind, page = 1, append = false) => {
            const seq = ++seqRef.current.browse;
            if (append) setBrowseLoadMore(RequestStatus.Pending);
            else {
                setBrowseStatus(RequestStatus.Pending);
                setBrowsePlaylists([]);
                setBrowseRanks([]);
            }
            try {
                if (kind === 'rank') {
                    const ranks = await kugouConcept.getRanks();
                    if (seq !== seqRef.current.browse) return;
                    setBrowseRanks(ranks.map(toCollectionGrid));
                    setBrowseHasMore(false);
                    setBrowsePage(1);
                    setBrowseStatus(RequestStatus.Done);
                    setBrowseLoadMore(RequestStatus.Done);
                    return;
                }
                const result = await kugouConcept.getPlaylists(page);
                if (seq !== seqRef.current.browse) return;
                const incoming = result.collections.map(toCollectionGrid);
                setBrowsePlaylists((previous) => {
                    if (!append) return incoming;
                    const seen = new Set(previous.map((item) => item.id));
                    return [...previous, ...incoming.filter((item) => !seen.has(item.id))];
                });
                setBrowsePage(page);
                setBrowseHasMore(result.hasMore);
                setBrowseStatus(RequestStatus.Done);
                setBrowseLoadMore(RequestStatus.Done);
            } catch (error) {
                if (seq !== seqRef.current.browse) return;
                if (append) setBrowseLoadMore(RequestStatus.Error);
                else setBrowseStatus(RequestStatus.Error);
                showKugouApiError(error, t('kugou.load_failed'));
            }
        },
        [t],
    );

    const loadAccountPage = useCallback(
        async (page = 1, append = false) => {
            if (!scope) return;
            const seq = ++seqRef.current.account;
            if (append) setAccountLoadMore(RequestStatus.Pending);
            else setAccountStatus(RequestStatus.Pending);
            try {
                const result = await kugouConcept.getAccountPlaylists(scope, page);
                if (seq !== seqRef.current.account || !kugouConcept.isAccountScopeActive(scope)) {
                    return;
                }
                setAccountLists((previous) => {
                    if (!append) return result.items;
                    const seen = new Set(previous.map((item) => item.listId));
                    return [...previous, ...result.items.filter((item) => !seen.has(item.listId))];
                });
                if (result.total !== null) setAccountListTotal(result.total);
                const rawCount = (append ? accountRawCountRef.current : 0) + result.rawCount;
                accountRawCountRef.current = rawCount;
                setAccountPage(page);
                setAccountHasMore(
                    page < 200 &&
                        result.rawCount >= 30 &&
                        (result.total === null || result.total === 0 || rawCount < result.total),
                );
                setAccountStatus(RequestStatus.Done);
                setAccountLoadMore(RequestStatus.Done);
            } catch (error) {
                if (seq !== seqRef.current.account) return;
                if (append) setAccountLoadMore(RequestStatus.Error);
                else setAccountStatus(RequestStatus.Error);
                showKugouApiError(error, t('kugou.load_failed'));
            }
        },
        [scope, t],
    );

    const openCollection = useCallback(
        async (
            target: {
                source: 'collection';
                type: KugouCollectionType;
                id: string;
                title: string;
                description?: string;
            },
            page = 1,
        ) => {
            const seq = ++seqRef.current.collection;
            const key = `${target.source}:${target.type}:${target.id}`;
            setCollection((previous) => ({
                key,
                source: target.source,
                type: target.type,
                id: target.id,
                title: target.title,
                description: target.description,
                songs: page === 1 ? [] : (previous?.songs ?? []),
                page,
                hasMore: true,
                status: page === 1 ? RequestStatus.Pending : RequestStatus.Done,
                loadMoreStatus: page === 1 ? RequestStatus.Done : RequestStatus.Pending,
            }));
            try {
                const result = await kugouConcept.getCollectionSongs(target.type, target.id, page);
                if (seq !== seqRef.current.collection) return;
                setCollection((previous) => {
                    if (!previous || previous.key !== key) return previous;
                    const existing = page === 1 ? [] : previous.songs;
                    const seen = new Set(existing.map((item) => item.id));
                    return {
                        ...previous,
                        title: result.title || previous.title,
                        description: result.description || previous.description,
                        songs: [...existing, ...result.songs.filter((item) => !seen.has(item.id))],
                        page,
                        hasMore: result.hasMore,
                        status: RequestStatus.Done,
                        loadMoreStatus: RequestStatus.Done,
                    };
                });
            } catch (error) {
                if (seq !== seqRef.current.collection) return;
                setCollection((previous) => {
                    if (!previous || previous.key !== key) return previous;
                    return page === 1
                        ? { ...previous, status: RequestStatus.Error }
                        : { ...previous, loadMoreStatus: RequestStatus.Error };
                });
                showKugouApiError(error, t('kugou.load_failed'));
            }
        },
        [t],
    );

    const openAccountPlaylist = useCallback(
        async (item: IKugouAccountPlaylist, page = 1) => {
            if (!scope) return;
            const seq = ++seqRef.current.collection;
            const key = `account:${item.listId}`;
            setCollection((previous) => ({
                key,
                source: 'account',
                id: item.listId,
                title: item.title,
                songs: page === 1 ? [] : (previous?.songs ?? []),
                page,
                hasMore: true,
                status: page === 1 ? RequestStatus.Pending : RequestStatus.Done,
                loadMoreStatus: page === 1 ? RequestStatus.Done : RequestStatus.Pending,
            }));
            try {
                const result = await kugouConcept.getAccountPlaylistSongs(scope, item.listId, page);
                if (seq !== seqRef.current.collection) return;
                if (!kugouConcept.isAccountScopeActive(scope)) return;
                const previousRaw =
                    page === 1 || accountDetailRawRef.current.key !== key
                        ? 0
                        : accountDetailRawRef.current.rawCount;
                const rawCount = previousRaw + result.rawCount;
                accountDetailRawRef.current = { key, rawCount };
                setCollection((previous) => {
                    if (!previous || previous.key !== key) return previous;
                    const existing = page === 1 ? [] : previous.songs;
                    const seen = new Set(existing.map((music) => music.id));
                    return {
                        ...previous,
                        songs: [
                            ...existing,
                            ...result.items.filter((music) => !seen.has(music.id)),
                        ],
                        page,
                        hasMore:
                            page < 200 &&
                            result.rawCount >= 30 &&
                            (result.total === null ||
                                result.total === 0 ||
                                rawCount < result.total),
                        status: RequestStatus.Done,
                        loadMoreStatus: RequestStatus.Done,
                    };
                });
            } catch (error) {
                if (seq !== seqRef.current.collection) return;
                setCollection((previous) => {
                    if (!previous || previous.key !== key) return previous;
                    return page === 1
                        ? { ...previous, status: RequestStatus.Error }
                        : { ...previous, loadMoreStatus: RequestStatus.Error };
                });
                showKugouApiError(error, t('kugou.load_failed'));
            }
        },
        [scope, t],
    );

    useEffect(() => {
        if (activeTab !== 'recommend' || !loggedIn) return;
        if (dailyStatus === RequestStatus.Idle) void loadDaily();
    }, [activeTab, loggedIn, dailyStatus, loadDaily]);

    useEffect(() => {
        if (activeTab !== 'browse') return;
        if (browseStatus === RequestStatus.Idle) void loadBrowse(browseKind, 1, false);
    }, [activeTab, browseKind, browseStatus, loadBrowse]);

    useEffect(() => {
        if (activeTab !== 'account' || !loggedIn || !scope) return;
        if (accountStatus === RequestStatus.Idle) void loadAccountPage(1, false);
    }, [activeTab, loggedIn, scope, accountStatus, loadAccountPage]);

    const resetAll = useCallback(() => {
        setDailySongs([]);
        setDailyStatus(RequestStatus.Idle);
        setBrowsePlaylists([]);
        setBrowseRanks([]);
        setBrowseStatus(RequestStatus.Idle);
        setBrowseHasMore(true);
        setBrowsePage(1);
        setAccountLists([]);
        setAccountStatus(RequestStatus.Idle);
        setAccountHasMore(true);
        setAccountPage(1);
        setAccountListTotal(null);
        accountRawCountRef.current = 0;
        setCollection(null);
    }, []);

    const handleRefresh = useCallback(async () => {
        if (refreshing) return;
        setRefreshing(true);
        try {
            if (loggedIn) {
                await kugouConcept.refreshAccount();
                showToast(t('kugou.account_refreshed'), { type: 'info' });
            }
            if (collection) {
                if (collection.source === 'account') {
                    const found = accountLists.find((item) => item.listId === collection.id);
                    if (found) void openAccountPlaylist(found, 1);
                } else if (collection.type) {
                    void openCollection(
                        {
                            source: 'collection',
                            type: collection.type,
                            id: collection.id,
                            title: collection.title,
                            description: collection.description,
                        },
                        1,
                    );
                }
                return;
            }
            seqRef.current.daily++;
            seqRef.current.browse++;
            seqRef.current.account++;
            setDailyStatus(RequestStatus.Idle);
            setBrowseStatus(RequestStatus.Idle);
            setAccountStatus(RequestStatus.Idle);
            if (activeTab === 'account' && loggedIn) {
                void loadAccountPage(1, false);
            } else if (activeTab === 'browse') {
                void loadBrowse(browseKind, 1, false);
            } else if (loggedIn) {
                void loadDaily(true);
            }
        } catch (error) {
            showKugouApiError(error, t('kugou.load_failed'));
        } finally {
            setRefreshing(false);
        }
    }, [
        activeTab,
        accountLists,
        browseKind,
        collection,
        loadAccountPage,
        loadBrowse,
        loadDaily,
        loggedIn,
        openAccountPlaylist,
        openCollection,
        refreshing,
        t,
    ]);

    const handleLogout = useCallback(async () => {
        if (loggingOut) return;
        setLoggingOut(true);
        try {
            await kugouConcept.logout();
            resetAll();
            showToast(t('kugou.logout_success'), { type: 'info' });
        } catch (error) {
            showToast(errorMessage(error, t('kugou.logout_failed')), { type: 'warn' });
        } finally {
            setLoggingOut(false);
        }
    }, [loggingOut, resetAll, t]);

    const handleTabChange = useCallback((key: string) => {
        setActiveTab(key as KugouTab);
        setCollection(null);
    }, []);

    const playAll = useCallback(async () => {
        if (!collection) return;
        if (collection.songs.length > 0 && !collection.hasMore) {
            trackPlayer.playMusicWithReplaceQueue(collection.songs);
            return;
        }
        if (collection.playAllLoading) return;
        const target = collection;
        const seq = seqRef.current.collection;
        setCollection((previous) =>
            previous?.key === target.key ? { ...previous, playAllLoading: true } : previous,
        );
        try {
            let all: IMusic.IMusicItem[] = [];
            if (target.source === 'account') {
                if (!scope) throw new Error(t('kugou.login_required'));
                all = await kugouConcept.getAllAccountPlaylistSongs(scope, target.id);
            } else if (target.type) {
                all = await kugouConcept.getAllCollectionSongs(target.type, target.id);
            }
            if (seq !== seqRef.current.collection) return;
            if (all.length === 0) throw new Error(t('kugou.empty_songs'));
            trackPlayer.playMusicWithReplaceQueue(all);
        } catch (error) {
            const message = errorMessage(error, t('kugou.play_all_failed'));
            if (message === t('kugou.empty_songs') || message === t('kugou.login_required')) {
                showToast(message, { type: 'warn' });
            } else {
                showKugouApiError(error, t('kugou.play_all_failed'));
            }
        } finally {
            setCollection((previous) =>
                previous?.key === target.key ? { ...previous, playAllLoading: false } : previous,
            );
        }
    }, [collection, scope, t]);

    const addToSheet = useCallback((songs: IMusic.IMusicItem[]) => {
        if (songs.length === 0) return;
        showModal('AddMusicToSheetModal', { musicItems: songs });
    }, []);

    const handleRowContextMenu = useCallback(
        ({ selectedItems }: RowInteractionDetail, event: MouseEvent) => {
            showContextMenu(
                'MusicItemMenu',
                { x: event.clientX, y: event.clientY },
                { musicItems: selectedItems as IMusic.IMusicItem[] },
            );
        },
        [],
    );

    const openDownloadModal = useCallback((item: IMusic.IMusicItemBase) => {
        showModal('KugouLxDownloadModal', { songs: [item as IMusic.IMusicItem] });
    }, []);

    const tabItems: TabItem[] = useMemo(
        () => [
            { key: 'recommend', label: t('kugou.tab_recommend'), icon: <Sparkles size={16} /> },
            { key: 'browse', label: t('kugou.tab_browse'), icon: <ListMusic size={16} /> },
            { key: 'account', label: t('kugou.tab_account'), icon: <User size={16} /> },
        ],
        [t],
    );

    const playAllDaily = useCallback(() => {
        if (dailySongs.length === 0) return;
        trackPlayer.playMusicWithReplaceQueue(dailySongs);
    }, [dailySongs]);

    const songStatusColumn = useCallback(
        (item: IMusic.IMusicItemBase) => (
            <>
                <FavoriteButton musicItem={item} size="sm" />
                <button
                    type="button"
                    className="c-kugou-music__lx-download"
                    title={t('common.download')}
                    aria-label={t('common.download')}
                    onClick={(event) => {
                        event.stopPropagation();
                        openDownloadModal(item);
                    }}
                    onDoubleClick={(event) => event.stopPropagation()}
                >
                    <Download size={16} />
                </button>
            </>
        ),
        [openDownloadModal, t],
    );

    const renderCollection = (view: CollectionView) => {
        const isDetailPending = view.status === RequestStatus.Pending && view.songs.length === 0;
        const isDetailError = view.status === RequestStatus.Error && view.songs.length === 0;
        return (
            <>
                <div className="c-kugou-music__detail-header">
                    <Button
                        variant="ghost"
                        size="sm"
                        icon={<ArrowLeft size={16} />}
                        onClick={() => {
                            seqRef.current.collection++;
                            setCollection(null);
                        }}
                    >
                        {t('kugou.back')}
                    </Button>
                    <div className="c-kugou-music__detail-title">
                        <span>{view.title || t('kugou.unnamed_collection')}</span>
                        <span className="c-kugou-music__detail-count">
                            {view.hasMore
                                ? t('kugou.loaded_count', { count: view.songs.length })
                                : t('kugou.total_count', { count: view.songs.length })}
                        </span>
                    </div>
                </div>
                {view.description && (
                    <p className="c-kugou-music__detail-desc">{view.description}</p>
                )}
                <div className="c-kugou-music__toolbar">
                    <SongToolbar
                        onPlayAll={() => void playAll()}
                        playAllLabel={
                            view.playAllLoading
                                ? t('kugou.play_all_loading')
                                : view.hasMore
                                  ? t('kugou.play_all_lazy')
                                  : undefined
                        }
                        disabled={view.songs.length === 0 || !!view.playAllLoading}
                    >
                        <Button
                            variant="secondary"
                            size="md"
                            icon={<FolderPlus size={16} />}
                            onClick={() => addToSheet(view.songs)}
                            disabled={view.songs.length === 0}
                        >
                            {t('playlist.add_to_sheet_menu')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="md"
                            icon={<RefreshCw size={16} />}
                            onClick={() => void handleRefresh()}
                        >
                            {t('common.retry')}
                        </Button>
                    </SongToolbar>
                </div>
                {isDetailPending ? (
                    <StatusPlaceholder status={RequestStatus.Pending} />
                ) : isDetailError ? (
                    <StatusPlaceholder
                        status={RequestStatus.Error}
                        onRetry={() => {
                            if (view.source === 'account') {
                                const found = accountLists.find((item) => item.listId === view.id);
                                if (found) void openAccountPlaylist(found, 1);
                            } else if (view.type) {
                                void openCollection(
                                    {
                                        source: 'collection',
                                        type: view.type,
                                        id: view.id,
                                        title: view.title,
                                        description: view.description,
                                    },
                                    1,
                                );
                            }
                        }}
                    />
                ) : (
                    <>
                        <SongTable
                            data={view.songs}
                            enableSelection
                            statusColumn={songStatusColumn}
                            onRowContextMenu={handleRowContextMenu}
                        />
                        {view.hasMore && (
                            <PageMore
                                status={view.loadMoreStatus}
                                load={() => {
                                    if (view.source === 'account') {
                                        const found = accountLists.find(
                                            (item) => item.listId === view.id,
                                        );
                                        if (found) void openAccountPlaylist(found, view.page + 1);
                                    } else if (view.type) {
                                        void openCollection(
                                            {
                                                source: 'collection',
                                                type: view.type,
                                                id: view.id,
                                                title: view.title,
                                                description: view.description,
                                            },
                                            view.page + 1,
                                        );
                                    }
                                }}
                            />
                        )}
                    </>
                )}
            </>
        );
    };

    const renderRecommend = () => {
        if (!loggedIn) {
            return (
                <div className="c-kugou-music__login-callout">
                    <div>
                        <h3>{t('kugou.unlogged_title')}</h3>
                        <p>{t('kugou.unlogged_desc')}</p>
                    </div>
                    <Button
                        variant="primary"
                        size="md"
                        icon={<LogIn size={16} />}
                        onClick={() => setShowLogin(true)}
                    >
                        {t('kugou.login')}
                    </Button>
                </div>
            );
        }
        return (
            <>
                <div className="c-kugou-music__meta-banner">
                    <div>
                        <span className="c-kugou-music__meta-title">
                            {t('kugou.daily_recommend')}
                        </span>
                        <span>{t('kugou.daily_recommend_desc')}</span>
                    </div>
                    <span>{t('kugou.total_count', { count: dailySongs.length })}</span>
                </div>
                <div className="c-kugou-music__toolbar">
                    <SongToolbar onPlayAll={playAllDaily} disabled={dailySongs.length === 0}>
                        <Button
                            variant="secondary"
                            size="md"
                            icon={<FolderPlus size={16} />}
                            onClick={() => addToSheet(dailySongs)}
                            disabled={dailySongs.length === 0}
                        >
                            {t('playlist.add_to_sheet_menu')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="md"
                            icon={<RefreshCw size={16} />}
                            onClick={() => void handleRefresh()}
                        >
                            {t('common.retry')}
                        </Button>
                    </SongToolbar>
                </div>
                {dailyStatus === RequestStatus.Pending && dailySongs.length === 0 ? (
                    <StatusPlaceholder status={RequestStatus.Pending} />
                ) : dailyStatus === RequestStatus.Error && dailySongs.length === 0 ? (
                    <StatusPlaceholder
                        status={RequestStatus.Error}
                        onRetry={() => void handleRefresh()}
                    />
                ) : (
                    <SongTable
                        data={dailySongs}
                        requestStatus={RequestStatus.Done}
                        enableSelection
                        statusColumn={songStatusColumn}
                        onRowContextMenu={handleRowContextMenu}
                    />
                )}
            </>
        );
    };

    const renderBrowse = () => {
        if (browseStatus === RequestStatus.Pending) {
            return <StatusPlaceholder status={RequestStatus.Pending} />;
        }
        if (
            browseStatus === RequestStatus.Error &&
            browsePlaylists.length === 0 &&
            browseRanks.length === 0
        ) {
            return (
                <StatusPlaceholder
                    status={RequestStatus.Error}
                    onRetry={() => void loadBrowse(browseKind, 1, false)}
                />
            );
        }
        return (
            <>
                <div className="c-kugou-music__sub-tabs">
                    <Chip
                        label={t('kugou.browse_playlists')}
                        active={browseKind === 'playlist'}
                        onClick={() => {
                            if (browseKind === 'playlist') return;
                            setBrowseKind('playlist');
                            setBrowseStatus(RequestStatus.Idle);
                        }}
                    />
                    <Chip
                        label={t('kugou.browse_ranks')}
                        active={browseKind === 'rank'}
                        onClick={() => {
                            if (browseKind === 'rank') return;
                            setBrowseKind('rank');
                            setBrowseStatus(RequestStatus.Idle);
                        }}
                    />
                </div>
                {browseKind === 'playlist' ? (
                    <>
                        <MediaGrid
                            data={browsePlaylists}
                            requestStatus={browseStatus}
                            onRetry={() => void loadBrowse('playlist', 1, false)}
                            onItemClick={(item) =>
                                void openCollection({
                                    source: 'collection',
                                    type: 'playlist',
                                    id: item.id,
                                    title: item.title,
                                    description: item.description,
                                })
                            }
                            getSubtitle={(item) => item.description}
                            emptyTitle={t('kugou.empty_playlists')}
                        />
                        {browseHasMore && (
                            <PageMore
                                status={browseLoadMore}
                                load={() => void loadBrowse('playlist', browsePage + 1, true)}
                            />
                        )}
                    </>
                ) : (
                    <MediaGrid
                        data={browseRanks}
                        requestStatus={browseStatus}
                        onRetry={() => void loadBrowse('rank', 1, false)}
                        onItemClick={(item) =>
                            void openCollection({
                                source: 'collection',
                                type: 'rank',
                                id: item.id,
                                title: item.title,
                                description: item.description,
                            })
                        }
                        getSubtitle={(item) => item.description}
                        emptyTitle={t('kugou.empty_ranks')}
                    />
                )}
            </>
        );
    };

    const renderAccount = () => {
        if (!loggedIn || !scope) {
            return (
                <div className="c-kugou-music__empty-card">
                    <Music2 size={44} strokeWidth={1.5} color="var(--color-text-secondary)" />
                    <p>{t('kugou.account_login_guide')}</p>
                    <Button
                        variant="primary"
                        size="md"
                        icon={<LogIn size={16} />}
                        onClick={() => setShowLogin(true)}
                    >
                        {t('kugou.login')}
                    </Button>
                </div>
            );
        }
        if (accountStatus === RequestStatus.Pending) {
            return <StatusPlaceholder status={RequestStatus.Pending} />;
        }
        if (accountStatus === RequestStatus.Error && accountLists.length === 0) {
            return (
                <StatusPlaceholder
                    status={RequestStatus.Error}
                    onRetry={() => void loadAccountPage(1, false)}
                />
            );
        }
        const defaultLists = accountLists.filter((item) => item.isDefault);
        const createdLists = accountLists.filter((item) => !item.isDefault && !item.isCollected);
        const collectedLists = accountLists.filter((item) => item.isCollected);
        const renderGroup = (title: string, items: IKugouAccountPlaylist[]) => {
            if (items.length === 0) {
                return (
                    <section className="c-kugou-music__section">
                        <div className="c-kugou-music__section-head">
                            <h3>{title}</h3>
                        </div>
                        <p className="c-kugou-music__empty-inline">{t('kugou.empty_group')}</p>
                    </section>
                );
            }
            return (
                <section className="c-kugou-music__section">
                    <div className="c-kugou-music__section-head">
                        <h3>{title}</h3>
                        <span className="c-kugou-music__detail-count">
                            {t('kugou.group_count', { count: items.length })}
                        </span>
                    </div>
                    <MediaGrid
                        data={items.map((item) => ({
                            id: item.listId,
                            title: item.title,
                            artwork: item.coverUrl ?? undefined,
                            artist:
                                item.songCount != null
                                    ? t('kugou.song_count', { count: item.songCount })
                                    : t('kugou.song_count_unknown'),
                            platform: KUGOU_CONCEPT_SOURCE,
                        }))}
                        onItemClick={(gridItem) => {
                            const found = items.find((item) => item.listId === gridItem.id);
                            if (found) void openAccountPlaylist(found, 1);
                        }}
                        getSubtitle={(item) => item.artist}
                        emptyTitle={t('kugou.empty_playlists')}
                    />
                </section>
            );
        };
        return (
            <>
                <div className="c-kugou-music__meta-banner">
                    <div>
                        <span className="c-kugou-music__meta-title">
                            {t('kugou.account_playlists_title')}
                        </span>
                        <span>{t('kugou.account_playlists_desc')}</span>
                    </div>
                    <span>
                        {accountListTotal != null
                            ? t('kugou.list_total', { count: accountListTotal })
                            : t('kugou.loaded_count', { count: accountLists.length })}
                    </span>
                </div>
                {renderGroup(t('kugou.group_default'), defaultLists)}
                {renderGroup(t('kugou.group_created'), createdLists)}
                {renderGroup(t('kugou.group_collected'), collectedLists)}
                {accountHasMore && (
                    <PageMore
                        status={accountLoadMore}
                        load={() => void loadAccountPage(accountPage + 1, true)}
                    />
                )}
            </>
        );
    };

    return (
        <div className="c-kugou-music">
            <div className="c-kugou-music__header">
                {loggedIn ? (
                    <>
                        <div className="c-kugou-music__user">
                            <div className="c-kugou-music__avatar">
                                <User size={26} />
                            </div>
                            <div className="c-kugou-music__user-info">
                                <div className="c-kugou-music__user-name-row">
                                    <span className="c-kugou-music__nickname">
                                        {account.nickname || t('kugou.default_nickname')}
                                    </span>
                                    <span className="c-kugou-music__status-tag">
                                        {t('kugou.connected_status')}
                                    </span>
                                </div>
                                <div className="c-kugou-music__user-sub">
                                    <span>{account.vipDescription || t('kugou.vip_unknown')}</span>
                                </div>
                            </div>
                        </div>
                        <div className="c-kugou-music__actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<Gift size={14} />}
                                onClick={() => showModal('KugouClaimResultModal')}
                            >
                                <span className="c-kugou-music__claim-result-label">
                                    {t('kugou.claim_result_action')}
                                    <span
                                        className={`c-kugou-music__claim-dot c-kugou-music__claim-dot--${claimTone}`}
                                    />
                                </span>
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<RefreshCw size={14} />}
                                loading={refreshing}
                                onClick={() => void handleRefresh()}
                            >
                                {t('kugou.refresh')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<LogOut size={14} />}
                                loading={loggingOut}
                                onClick={() => void handleLogout()}
                            >
                                {t('kugou.logout')}
                            </Button>
                        </div>
                    </>
                ) : (
                    <div className="c-kugou-music__unlogged">
                        <div className="c-kugou-music__unlogged-left">
                            <div className="c-kugou-music__unlogged-icon">
                                <Radio size={26} />
                            </div>
                            <div className="c-kugou-music__unlogged-text">
                                <h3>{t('kugou.unlogged_title')}</h3>
                                <p>{t('kugou.unlogged_desc_short')}</p>
                            </div>
                        </div>
                        <Button
                            variant="primary"
                            size="md"
                            icon={<LogIn size={16} />}
                            onClick={() => setShowLogin((value) => !value)}
                        >
                            {t('kugou.login')}
                        </Button>
                    </div>
                )}
            </div>

            {!loggedIn && showLogin && (
                <div className="c-kugou-music__login-card">
                    <KugouLoginPanel
                        onSuccess={() => {
                            setShowLogin(false);
                            resetAll();
                        }}
                    />
                </div>
            )}

            {loggedIn && (
                <>
                    <div className="c-kugou-music__toolbar-row">
                        <div className="c-kugou-music__tabs">
                            <TabBar
                                items={tabItems}
                                activeKey={activeTab}
                                onChange={handleTabChange}
                            />
                        </div>
                    </div>

                    {collection
                        ? renderCollection(collection)
                        : activeTab === 'recommend'
                          ? renderRecommend()
                          : activeTab === 'browse'
                            ? renderBrowse()
                            : renderAccount()}
                </>
            )}
        </div>
    );
}

function PageMore({ status, load }: { status: RequestStatus; load: () => void }) {
    const { t } = useTranslation();
    if (status === RequestStatus.Pending || status === RequestStatus.Error) {
        return <ListFooter status={status} onRetry={load} />;
    }
    return (
        <div className="c-kugou-music__more">
            <Button variant="secondary" size="sm" onClick={load}>
                {t('kugou.load_more')}
            </Button>
        </div>
    );
}
