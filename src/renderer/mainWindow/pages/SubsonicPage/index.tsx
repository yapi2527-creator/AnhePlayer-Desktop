import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Heart, Plus, RefreshCw, Server, Trash2 } from 'lucide-react';
import { RequestStatus } from '@common/constant';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Select } from '@renderer/mainWindow/components/ui/Select';
import { TabBar, type TabItem } from '@renderer/mainWindow/components/ui/TabBar';
import { SongTable } from '@renderer/mainWindow/components/business/SongTable';
import { SongToolbar } from '@renderer/mainWindow/components/ui/SongToolbar';
import { StatusPlaceholder } from '@renderer/mainWindow/components/ui/StatusPlaceholder';
import { MediaGrid } from '@renderer/mainWindow/components/ui/MediaGrid';
import { ListFooter } from '@renderer/mainWindow/components/ui/ListFooter';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import subsonic, {
    SUBSONIC_ALBUMS_PAGE_SIZE,
    type SubsonicAccount,
    type SubsonicAccountInput,
    type SubsonicAuthMode,
    type SubsonicItem,
} from '@infra/subsonic/renderer';
import './index.scss';

type LibraryTab = 'songs' | 'albums' | 'artists' | 'playlists' | 'favorites';
type DetailKind = 'albums' | 'artists' | 'playlists';

const LIBRARY_TABS: LibraryTab[] = ['songs', 'albums', 'artists', 'playlists', 'favorites'];
const SEARCH_DEBOUNCE_MS = 300;

function messageOf(error: unknown, fallback: string): string {
    return typeof error === 'string' && error.trim() ? error : fallback;
}

export default function SubsonicPage() {
    const { t } = useTranslation();
    const [accounts, setAccounts] = useState<SubsonicAccount[]>([]);
    const [accountId, setAccountId] = useState('');
    const [tab, setTab] = useState<LibraryTab>('albums');
    const [query, setQuery] = useState('');
    const [debouncedQuery, setDebouncedQuery] = useState('');
    const [items, setItems] = useState<SubsonicItem[]>([]);
    const [songs, setSongs] = useState<IMusic.IMusicItem[]>([]);
    const [status, setStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [detail, setDetail] = useState<{ kind: DetailKind; item: SubsonicItem } | null>(null);
    const [editing, setEditing] = useState<SubsonicAccount | null>(null);
    const [showForm, setShowForm] = useState(false);
    const [busy, setBusy] = useState(false);
    const [albumsEnd, setAlbumsEnd] = useState(true);
    const [loadMoreStatus, setLoadMoreStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const libraryRequestRef = useRef(0);
    const albumsOffsetRef = useRef(0);
    const loadingMoreRef = useRef(false);
    const isComposingRef = useRef(false);
    const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const account = accounts.find((item) => item.id === accountId) ?? null;

    const scheduleDebouncedQuery = useCallback((nextValue: string, immediate = false) => {
        if (debounceTimerRef.current) {
            clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = null;
        }
        if (immediate || !nextValue.trim()) {
            setDebouncedQuery(nextValue);
            return;
        }
        debounceTimerRef.current = setTimeout(() => {
            debounceTimerRef.current = null;
            setDebouncedQuery(nextValue);
        }, SEARCH_DEBOUNCE_MS);
    }, []);

    useEffect(() => {
        return () => {
            if (debounceTimerRef.current) {
                clearTimeout(debounceTimerRef.current);
            }
        };
    }, []);

    const loadAccounts = useCallback(
        async (preserveId?: string) => {
            try {
                const next = await subsonic.listAccounts();
                setAccounts(next);
                const selected =
                    preserveId && next.some((item) => item.id === preserveId)
                        ? preserveId
                        : (next[0]?.id ?? '');
                setAccountId(selected);
                return next;
            } catch (error) {
                showToast(messageOf(error, t('subsonic.account_load_failed')), { type: 'warn' });
                return [];
            }
        },
        [t],
    );

    useEffect(() => {
        void loadAccounts();
    }, [loadAccounts]);

    const loadLibrary = useCallback(async () => {
        const requestId = ++libraryRequestRef.current;
        const isCurrentRequest = () => requestId === libraryRequestRef.current;
        setLoadMoreStatus(RequestStatus.Idle);
        if (!accountId) {
            albumsOffsetRef.current = 0;
            setAlbumsEnd(true);
            setItems([]);
            setSongs([]);
            setStatus(RequestStatus.Idle);
            return;
        }
        const trimmedQuery = debouncedQuery.trim();
        if (!detail && tab === 'songs' && !trimmedQuery) {
            albumsOffsetRef.current = 0;
            setAlbumsEnd(true);
            setSongs([]);
            setItems([]);
            setStatus(RequestStatus.Done);
            return;
        }
        // 新请求开始前清空旧结果，避免切标签或搜索期间被旧数据遮挡加载状态
        albumsOffsetRef.current = 0;
        setAlbumsEnd(true);
        setItems([]);
        setSongs([]);
        setStatus(RequestStatus.Pending);
        try {
            if (detail) {
                const result = await subsonic.detail(accountId, detail.kind, detail.item.id);
                if (!isCurrentRequest()) return;
                setSongs(result);
                setItems([]);
            } else if (trimmedQuery) {
                const result = await subsonic.search(accountId, trimmedQuery, tab);
                if (!isCurrentRequest()) return;
                if (tab === 'songs' || tab === 'favorites') {
                    setSongs(result as IMusic.IMusicItem[]);
                    setItems([]);
                } else {
                    setItems(result);
                    setSongs([]);
                }
            } else if (tab === 'favorites') {
                const favorites = (await subsonic.list(
                    accountId,
                    'favorites',
                )) as IMusic.IMusicItem[];
                if (!isCurrentRequest()) return;
                setSongs(favorites);
                setItems([]);
            } else if (tab !== 'songs') {
                const albums = tab === 'albums';
                const result = await subsonic.list(accountId, tab, 0);
                if (!isCurrentRequest()) return;
                albumsOffsetRef.current = result.length;
                setAlbumsEnd(!albums || result.length < SUBSONIC_ALBUMS_PAGE_SIZE);
                setItems(result);
                setSongs([]);
            }
            if (isCurrentRequest()) setStatus(RequestStatus.Done);
        } catch (error) {
            if (!isCurrentRequest()) return;
            albumsOffsetRef.current = 0;
            setAlbumsEnd(true);
            setItems([]);
            setSongs([]);
            setStatus(RequestStatus.Error);
            showToast(messageOf(error, t('subsonic.load_failed')), { type: 'warn' });
        }
    }, [accountId, detail, debouncedQuery, tab, t]);

    const loadMoreAlbums = useCallback(
        async (manual = false) => {
            if (!accountId || detail || debouncedQuery.trim() || tab !== 'albums' || albumsEnd)
                return;
            if (status === RequestStatus.Pending) return;
            // 滚动触发的自动加载在失败后暂停，等用户点击底部重试再继续，避免死循环重试
            if (!manual && loadMoreStatus === RequestStatus.Error) return;
            if (loadingMoreRef.current) return;
            loadingMoreRef.current = true;
            const requestId = libraryRequestRef.current;
            setLoadMoreStatus(RequestStatus.Pending);
            try {
                const result = await subsonic.list(accountId, 'albums', albumsOffsetRef.current);
                if (requestId !== libraryRequestRef.current) return;
                albumsOffsetRef.current += result.length;
                setAlbumsEnd(result.length < SUBSONIC_ALBUMS_PAGE_SIZE);
                setItems((current) => [...current, ...result]);
                setLoadMoreStatus(RequestStatus.Idle);
            } catch (error) {
                if (requestId !== libraryRequestRef.current) return;
                setLoadMoreStatus(RequestStatus.Error);
                showToast(messageOf(error, t('subsonic.load_failed')), { type: 'warn' });
            } finally {
                loadingMoreRef.current = false;
            }
        },
        [accountId, detail, debouncedQuery, tab, albumsEnd, loadMoreStatus, status, t],
    );

    useEffect(() => {
        return () => {
            libraryRequestRef.current += 1;
        };
    }, []);

    useEffect(() => {
        void loadLibrary();
    }, [loadLibrary]);

    const tabItems = useMemo<TabItem[]>(
        () => LIBRARY_TABS.map((key) => ({ key, label: t(`subsonic.tab_${key}`) })),
        [t],
    );

    const gridItems = useMemo(
        () =>
            items.map((item) => ({
                ...item,
                title: item.title || item.name || '',
            })) as IAlbum.IAlbumItem[],
        [items],
    );

    const handleSave = useCallback(
        async (input: SubsonicAccountInput) => {
            setBusy(true);
            try {
                const saved = await subsonic.save(input);
                await loadAccounts(saved.id);
                setShowForm(false);
                setEditing(null);
                showToast(t('subsonic.saved'), { type: 'info' });
            } catch (error) {
                showToast(messageOf(error, t('subsonic.save_failed')), { type: 'warn' });
            } finally {
                setBusy(false);
            }
        },
        [loadAccounts, t],
    );

    const handleDelete = useCallback(
        async (target: SubsonicAccount) => {
            if (!window.confirm(t('subsonic.delete_confirm', { name: target.name }))) return;
            setBusy(true);
            try {
                await subsonic.remove(target.id);
                const next = await loadAccounts();
                setAccountId(next[0]?.id ?? '');
                setDetail(null);
                showToast(t('subsonic.deleted'), { type: 'info' });
            } catch (error) {
                showToast(messageOf(error, t('subsonic.delete_failed')), { type: 'warn' });
            } finally {
                setBusy(false);
            }
        },
        [loadAccounts, t],
    );

    const handleOpenDetail = useCallback(
        (kind: DetailKind, item: SubsonicItem) => {
            setDetail({ kind, item });
            setQuery('');
            scheduleDebouncedQuery('', true);
        },
        [scheduleDebouncedQuery],
    );

    const handleStar = useCallback(
        async (item: IMusic.IMusicItem, starred: boolean) => {
            const serverId = item.platform.slice('subsonic:'.length);
            const songId = String(item.id);
            try {
                await subsonic.star(serverId, songId, starred);
                setSongs((current) =>
                    starred
                        ? current.map((song) =>
                              String(song.id) === songId ? { ...song, starred: true } : song,
                          )
                        : tab === 'favorites'
                          ? current.filter((song) => String(song.id) !== songId)
                          : current.map((song) =>
                                String(song.id) === songId ? { ...song, starred: false } : song,
                            ),
                );
            } catch (error) {
                showToast(messageOf(error, t('subsonic.favorite_failed')), { type: 'warn' });
            }
        },
        [tab, t],
    );

    const handlePlayAll = useCallback(() => {
        if (songs.length) void trackPlayer.playMusicWithReplaceQueue(songs);
    }, [songs]);

    const handlePlayOne = useCallback((item: IMusic.IMusicItem) => {
        void trackPlayer.playMusic(item);
    }, []);

    return (
        <div className="p-subsonic">
            <header className="p-subsonic__header">
                <div className="p-subsonic__heading">
                    <div className="p-subsonic__title-row">
                        {detail && (
                            <button
                                className="p-subsonic__back"
                                type="button"
                                aria-label={t('app.nav_back')}
                                onClick={() => setDetail(null)}
                            >
                                <ArrowLeft size={18} />
                            </button>
                        )}
                        <h2 className="p-subsonic__title">
                            {detail ? detail.item.title : t('subsonic.title')}
                        </h2>
                    </div>
                    <p className="p-subsonic__subtitle">
                        {detail?.item.artist || account?.name || t('subsonic.subtitle')}
                    </p>
                </div>
                <div className="p-subsonic__server-tools">
                    {accounts.length > 0 && (
                        <Select
                            value={accountId}
                            options={accounts.map((item) => ({ value: item.id, label: item.name }))}
                            onChange={(value) => {
                                setAccountId(value);
                                setDetail(null);
                            }}
                            disabled={busy}
                        />
                    )}
                    <Button
                        variant="secondary"
                        size="sm"
                        icon={<Plus size={15} />}
                        onClick={() => {
                            setEditing(null);
                            setShowForm(true);
                        }}
                    >
                        {t('subsonic.add_server')}
                    </Button>
                    {account && !showForm && (
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                                setEditing(account);
                                setShowForm(true);
                            }}
                        >
                            {t('common.edit')}
                        </Button>
                    )}
                </div>
            </header>

            {showForm && (
                <ServerForm
                    key={editing?.id ?? 'new'}
                    account={editing}
                    busy={busy}
                    onCancel={() => {
                        setShowForm(false);
                        setEditing(null);
                    }}
                    onSave={handleSave}
                    onDelete={editing ? () => void handleDelete(editing) : undefined}
                />
            )}

            {!showForm && !account && (
                <div className="p-subsonic__welcome">
                    <div className="p-subsonic__welcome-mark">
                        <Server size={30} />
                    </div>
                    <h3>{t('subsonic.empty_title')}</h3>
                    <p>{t('subsonic.empty_desc')}</p>
                    <Button
                        icon={<Plus size={16} />}
                        onClick={() => {
                            setEditing(null);
                            setShowForm(true);
                        }}
                    >
                        {t('subsonic.add_server')}
                    </Button>
                </div>
            )}

            {!showForm && account && (
                <>
                    {!detail && (
                        <div className="p-subsonic__browse-bar">
                            <TabBar
                                items={tabItems}
                                activeKey={tab}
                                onChange={(value) => setTab(value as LibraryTab)}
                            />
                            <div className="p-subsonic__search-row">
                                <Input
                                    value={query}
                                    onChange={(event) => {
                                        const next = event.target.value;
                                        setQuery(next);
                                        if (!isComposingRef.current) {
                                            scheduleDebouncedQuery(next);
                                        }
                                    }}
                                    onCompositionStart={() => {
                                        isComposingRef.current = true;
                                    }}
                                    onCompositionEnd={(event) => {
                                        isComposingRef.current = false;
                                        scheduleDebouncedQuery(event.currentTarget.value);
                                    }}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter' && !isComposingRef.current) {
                                            scheduleDebouncedQuery(query, true);
                                        }
                                    }}
                                    onClear={() => {
                                        isComposingRef.current = false;
                                        setQuery('');
                                        scheduleDebouncedQuery('', true);
                                    }}
                                    placeholder={t('subsonic.search_placeholder')}
                                    aria-label={t('subsonic.search_placeholder')}
                                    allowClear
                                />
                                <Button
                                    variant="secondary"
                                    size="sq"
                                    icon={<RefreshCw size={16} />}
                                    aria-label={t('common.refresh')}
                                    onClick={() => {
                                        if (query !== debouncedQuery) {
                                            scheduleDebouncedQuery(query, true);
                                        } else {
                                            void loadLibrary();
                                        }
                                    }}
                                />
                            </div>
                        </div>
                    )}
                    <section className="p-subsonic__results" aria-live="polite">
                        {detail || tab === 'songs' || tab === 'favorites' ? (
                            songs.length > 0 ? (
                                <>
                                    <SongToolbar
                                        onPlayAll={handlePlayAll}
                                        disabled={songs.length === 0}
                                    />
                                    <SongTable
                                        data={songs}
                                        requestStatus={status}
                                        onRetry={() => void loadLibrary()}
                                        onRowDoubleClick={({ item }) =>
                                            handlePlayOne(item as IMusic.IMusicItem)
                                        }
                                        statusColumn={(item) => {
                                            const song = item as IMusic.IMusicItem;
                                            const isFavorite =
                                                tab === 'favorites' || song.starred === true;
                                            return (
                                                <button
                                                    className={`p-subsonic__favorite${isFavorite ? ' is-active' : ''}`}
                                                    type="button"
                                                    title={t(
                                                        isFavorite
                                                            ? 'playlist.remove_from_favorites'
                                                            : 'playlist.add_to_favorites',
                                                    )}
                                                    aria-label={t(
                                                        isFavorite
                                                            ? 'playlist.remove_from_favorites'
                                                            : 'playlist.add_to_favorites',
                                                    )}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        void handleStar(song, !isFavorite);
                                                    }}
                                                >
                                                    <Heart
                                                        size={16}
                                                        fill={isFavorite ? 'currentColor' : 'none'}
                                                    />
                                                </button>
                                            );
                                        }}
                                    />
                                </>
                            ) : status === RequestStatus.Pending ? (
                                <StatusPlaceholder status={RequestStatus.Pending} />
                            ) : status === RequestStatus.Error ? (
                                <StatusPlaceholder
                                    status={RequestStatus.Error}
                                    onRetry={() => void loadLibrary()}
                                />
                            ) : (
                                <StatusPlaceholder
                                    status={RequestStatus.Done}
                                    isEmpty
                                    emptyTitle={t('subsonic.empty_results')}
                                />
                            )
                        ) : items.length > 0 ? (
                            <>
                                <MediaGrid
                                    data={gridItems}
                                    requestStatus={status}
                                    onRetry={() => void loadLibrary()}
                                    enableLoadMore={
                                        tab === 'albums' &&
                                        !debouncedQuery.trim() &&
                                        !albumsEnd &&
                                        items.length > 0
                                    }
                                    loadMoreStatus={loadMoreStatus}
                                    onLoadMore={() => void loadMoreAlbums()}
                                    onLoadMoreRetry={() => void loadMoreAlbums(true)}
                                    onItemClick={(item) =>
                                        handleOpenDetail(
                                            tab as DetailKind,
                                            item as unknown as SubsonicItem,
                                        )
                                    }
                                    getSubtitle={(item) =>
                                        tab === 'artists'
                                            ? item.worksNum != null
                                                ? t('media.works_count', { count: item.worksNum })
                                                : undefined
                                            : item.artist ||
                                              (item.worksNum != null
                                                  ? t('media.works_count', { count: item.worksNum })
                                                  : undefined)
                                    }
                                    emptyTitle={t('subsonic.empty_results')}
                                />
                                {tab === 'albums' && !debouncedQuery.trim() && albumsEnd && (
                                    <ListFooter status={RequestStatus.Done} />
                                )}
                            </>
                        ) : status === RequestStatus.Pending ? (
                            <StatusPlaceholder status={RequestStatus.Pending} />
                        ) : status === RequestStatus.Error ? (
                            <StatusPlaceholder
                                status={RequestStatus.Error}
                                onRetry={() => void loadLibrary()}
                            />
                        ) : (
                            <StatusPlaceholder
                                status={RequestStatus.Done}
                                isEmpty
                                emptyTitle={t('subsonic.empty_results')}
                            />
                        )}
                    </section>
                </>
            )}
            {account && !showForm && (
                <footer className="p-subsonic__account-footnote">
                    <span>
                        <Server size={13} /> {account.serverType || t('subsonic.server')}
                    </span>
                    <span>{account.serverVersion || account.apiVersion}</span>
                </footer>
            )}
        </div>
    );
}

function ServerForm({
    account,
    busy,
    onCancel,
    onSave,
    onDelete,
}: {
    account: SubsonicAccount | null;
    busy: boolean;
    onCancel: () => void;
    onSave: (account: SubsonicAccountInput) => Promise<void>;
    onDelete?: () => void;
}) {
    const { t } = useTranslation();
    const [name, setName] = useState(account?.name ?? '');
    const [baseUrl, setBaseUrl] = useState(account?.baseUrl ?? '');
    const [username, setUsername] = useState(account?.username ?? '');
    const [secret, setSecret] = useState('');
    const [authMode, setAuthMode] = useState<SubsonicAuthMode>(account?.authMode ?? 'TOKEN');
    const [testing, setTesting] = useState(false);

    const makeInput = useCallback(
        (): SubsonicAccountInput => ({
            id: account?.id,
            name: name.trim(),
            baseUrl: baseUrl.trim(),
            username: username.trim(),
            secret,
            authMode,
        }),
        [account?.id, authMode, baseUrl, name, secret, username],
    );

    const testConnection = useCallback(async () => {
        setTesting(true);
        try {
            const info = await subsonic.test(makeInput());
            showToast(
                t('subsonic.connected', { server: info.serverType || t('subsonic.server') }),
                { type: 'info' },
            );
        } catch (error) {
            showToast(messageOf(error, t('subsonic.connection_failed')), { type: 'warn' });
        } finally {
            setTesting(false);
        }
    }, [makeInput, t]);

    return (
        <section className="p-subsonic__form">
            <div className="p-subsonic__form-heading">
                <div>
                    <h3>{account ? t('subsonic.edit_server') : t('subsonic.add_server')}</h3>
                    <p>{t('subsonic.form_hint')}</p>
                </div>
                <button
                    className="p-subsonic__form-close"
                    type="button"
                    aria-label={t('common.close')}
                    onClick={onCancel}
                >
                    ×
                </button>
            </div>
            <div className="p-subsonic__form-grid">
                <label className="p-subsonic__field">
                    <span>{t('subsonic.name')}</span>
                    <Input
                        value={name}
                        onChange={(event) => {
                            setName(event.target.value);
                        }}
                        placeholder={t('subsonic.name_placeholder')}
                    />
                </label>
                <label className="p-subsonic__field p-subsonic__field--wide">
                    <span>{t('subsonic.base_url')}</span>
                    <Input
                        value={baseUrl}
                        onChange={(event) => {
                            setBaseUrl(event.target.value);
                        }}
                        placeholder="https://music.example.com"
                    />
                </label>
                <label className="p-subsonic__field">
                    <span>{t('subsonic.auth_mode')}</span>
                    <Select
                        value={authMode}
                        options={[
                            { value: 'TOKEN', label: t('subsonic.auth_token') },
                            { value: 'API_KEY', label: t('subsonic.auth_api_key') },
                        ]}
                        onChange={(value) => {
                            setAuthMode(value as SubsonicAuthMode);
                        }}
                    />
                </label>
                {authMode === 'TOKEN' && (
                    <label className="p-subsonic__field">
                        <span>{t('subsonic.username')}</span>
                        <Input
                            value={username}
                            onChange={(event) => {
                                setUsername(event.target.value);
                            }}
                            autoComplete="username"
                        />
                    </label>
                )}
                <label className="p-subsonic__field p-subsonic__field--wide">
                    <span>
                        {authMode === 'TOKEN' ? t('subsonic.password') : t('subsonic.api_key')}
                    </span>
                    <Input
                        type="password"
                        value={secret}
                        onChange={(event) => {
                            setSecret(event.target.value);
                        }}
                        placeholder={account ? t('subsonic.secret_keep_hint') : ''}
                        autoComplete="new-password"
                    />
                </label>
            </div>
            <div className="p-subsonic__form-actions">
                {onDelete && (
                    <Button
                        variant="ghost"
                        size="sm"
                        danger
                        icon={<Trash2 size={15} />}
                        loading={busy}
                        disabled={busy || testing}
                        onClick={onDelete}
                    >
                        {t('common.delete')}
                    </Button>
                )}
                <span className="p-subsonic__form-spacer" />
                <Button variant="secondary" size="sm" disabled={busy || testing} onClick={onCancel}>
                    {t('common.cancel')}
                </Button>
                <Button
                    variant="secondary"
                    size="sm"
                    loading={testing}
                    disabled={
                        !name.trim() ||
                        !baseUrl.trim() ||
                        (!secret && !account) ||
                        (authMode === 'TOKEN' && !username.trim())
                    }
                    onClick={() => void testConnection()}
                >
                    {t('subsonic.test_connection')}
                </Button>
                <Button
                    size="sm"
                    loading={busy}
                    disabled={busy || testing}
                    onClick={() => void onSave(makeInput())}
                >
                    {t('common.save')}
                </Button>
            </div>
        </section>
    );
}
