import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Image, Music2, Pencil, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RequestStatus } from '@common/constant';
import { getPlatformLabel } from '@common/platformLabel';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import { ScrollArea } from '@renderer/mainWindow/components/ui/ScrollArea';
import TabBar from '@renderer/mainWindow/components/ui/TabBar';
import { Artwork } from '@renderer/mainWindow/components/ui/Artwork';
import { StatusPlaceholder } from '@renderer/mainWindow/components/ui/StatusPlaceholder';
import { useCurrentMusic } from '@renderer/mainWindow/core/trackPlayer/hooks';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import mediaMeta from '@infra/mediaMeta/renderer';
import musicSheet from '@infra/musicSheet/renderer';
import localMusic from '@infra/localMusic/renderer';
import pluginManager from '@infra/pluginManager/renderer';
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { isAudioTagWriteSupported } from '@common/audioTagWrite';
import './index.scss';

interface MusicTagEditorModalProps {
    close: () => void;
    musicItem?: IMusic.IMusicItem;
    localPath?: string | null;
}

interface PluginSearchResult {
    loading: boolean;
    data: IMusic.IMusicItem[];
    error?: boolean;
}

function getYear(value: unknown): string {
    return String(value ?? '').match(/\d{4}/)?.[0] ?? '';
}

function getItemYear(item: IMusic.IMusicItem): string {
    return getYear(item.year ?? item.releaseDate ?? item.date);
}

export default function MusicTagEditorModal({
    close,
    musicItem: propMusicItem,
    localPath: propLocalPath,
}: MusicTagEditorModalProps) {
    const { t } = useTranslation();
    const currentMusic = useCurrentMusic();
    const targetMusic = propMusicItem ?? (currentMusic as IMusic.IMusicItem | null);
    const [localPath, setLocalPath] = useState<string | null>(
        () => propLocalPath?.trim() || targetMusic?.localPath || null,
    );
    const [isResolvingLocalPath, setIsResolvingLocalPath] = useState(
        () => !propLocalPath?.trim() && !targetMusic?.localPath && !!targetMusic,
    );
    const [view, setView] = useState<'actions' | 'tags'>('actions');
    const [title, setTitle] = useState(targetMusic?.title ?? '');
    const [artist, setArtist] = useState(targetMusic?.artist ?? '');
    const [album, setAlbum] = useState(targetMusic?.album ?? '');
    const [year, setYear] = useState(() => getItemYear(targetMusic ?? ({} as IMusic.IMusicItem)));
    const [query, setQuery] = useState(() =>
        [targetMusic?.title, targetMusic?.artist].filter(Boolean).join(' '),
    );
    const [activePluginKey, setActivePluginKey] = useState('');
    const [results, setResults] = useState<Record<string, PluginSearchResult>>({});
    const [isSaving, setIsSaving] = useState(false);
    const searchIdRef = useRef(0);
    const initialSearchDone = useRef(false);

    useEffect(() => {
        let cancelled = false;
        const knownPath = propLocalPath?.trim() || targetMusic?.localPath || null;
        if (knownPath) {
            setLocalPath(knownPath);
            setIsResolvingLocalPath(false);
            return;
        }
        setLocalPath(null);
        if (!targetMusic) {
            setIsResolvingLocalPath(false);
            return;
        }

        setIsResolvingLocalPath(true);
        void (async () => {
            try {
                const meta = await mediaMeta
                    .getMeta(targetMusic.platform, String(targetMusic.id))
                    .catch((): null => null);
                if (cancelled) return;
                if (meta?.downloadData?.path) {
                    setLocalPath(meta.downloadData.path);
                    return;
                }

                const queuedItem = trackPlayer
                    .getPlayQueue()
                    .getRawItem(targetMusic as IMedia.IMediaBase);
                if (queuedItem?.localPath) {
                    setLocalPath(queuedItem.localPath);
                    return;
                }

                const rawItem = await musicSheet.getRawMusicItem(
                    targetMusic.platform,
                    String(targetMusic.id),
                );
                if (!cancelled) setLocalPath(rawItem?.localPath ?? null);
            } catch {
                if (!cancelled) setLocalPath(null);
            } finally {
                if (!cancelled) setIsResolvingLocalPath(false);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [propLocalPath, targetMusic]);

    const plugins = useMemo(() => pluginManager.getSearchablePlugins('music'), []);
    const tabItems = useMemo(
        () =>
            plugins.map((plugin) => ({
                key: plugin.hash,
                label: getPlatformLabel(plugin.lxSourceKey || plugin.platform),
            })),
        [plugins],
    );

    useEffect(() => {
        if (!activePluginKey && plugins[0]) setActivePluginKey(plugins[0].hash);
    }, [activePluginKey, plugins]);

    const doSearch = useCallback(
        (searchQuery: string) => {
            const normalizedQuery = searchQuery.trim();
            if (!normalizedQuery || plugins.length === 0) return;
            const searchId = ++searchIdRef.current;
            const initial: Record<string, PluginSearchResult> = {};
            for (const plugin of plugins) initial[plugin.hash] = { loading: true, data: [] };
            setResults(initial);

            for (const plugin of plugins) {
                pluginManager
                    .callPluginMethod({
                        hash: plugin.hash,
                        method: 'search',
                        args: [normalizedQuery, 1, 'music'],
                    })
                    .then((result) => {
                        if (searchIdRef.current !== searchId) return;
                        setResults((previous) => ({
                            ...previous,
                            [plugin.hash]: {
                                loading: false,
                                data: (result?.data as IMusic.IMusicItem[]) ?? [],
                            },
                        }));
                    })
                    .catch(() => {
                        if (searchIdRef.current !== searchId) return;
                        setResults((previous) => ({
                            ...previous,
                            [plugin.hash]: { loading: false, data: [], error: true },
                        }));
                    });
            }
        },
        [plugins],
    );

    useEffect(() => {
        if (view !== 'tags' || initialSearchDone.current || !query.trim()) return;
        initialSearchDone.current = true;
        doSearch(query);
    }, [doSearch, query, view]);

    const handleOpenCover = useCallback(() => {
        close();
        showModal('CoverManageModal', {
            musicItem: targetMusic ?? undefined,
            localPath: localPath ?? undefined,
        });
    }, [close, localPath, targetMusic]);

    const handleOpenLyrics = useCallback(() => {
        close();
        showModal('SearchLyricModal', {
            musicItem: targetMusic ?? undefined,
            localPath,
        });
    }, [close, localPath, targetMusic]);

    const handleSelectCandidate = useCallback((candidate: IMusic.IMusicItem) => {
        setTitle(candidate.title ?? '');
        setArtist(candidate.artist ?? '');
        setAlbum(candidate.album ?? '');
        setYear(getItemYear(candidate));
    }, []);

    const handleSaveTags = useCallback(async () => {
        if (!targetMusic || !localPath || !title.trim() || isSaving) return;
        if (!isAudioTagWriteSupported(localPath)) {
            showToast(t('music_tag.tags_unsupported'), { type: 'warn' });
            return;
        }
        if (year.trim() && !/^\d{4}$/.test(year.trim())) {
            showToast(t('music_tag.year_invalid'), { type: 'warn' });
            return;
        }

        setIsSaving(true);
        try {
            const savedTitle = title.trim();
            const savedArtist = artist.trim();
            const savedAlbum = album.trim();
            const written = await tauriInvoke<boolean>('write_audio_meta', {
                filePath: localPath,
                coverUrl: null,
                lyrics: null,
                title: savedTitle,
                artist: savedArtist || null,
                album: savedAlbum || null,
                year: year.trim() || null,
            });
            if (!written) throw new Error('音频标签未发生写入');
            trackPlayer.updateCurrentMusicTags(targetMusic, {
                title: savedTitle,
                artist: savedArtist || targetMusic.artist,
                album: savedAlbum || targetMusic.album,
                ...(year.trim() ? { year: year.trim() } : {}),
            });
            try {
                const refreshed = await localMusic.refreshFileMetadata(targetMusic, localPath);
                trackPlayer.updateCurrentMusicTags(targetMusic, {
                    title: refreshed.title,
                    artist: refreshed.artist,
                    album: refreshed.album,
                    ...(typeof refreshed.year === 'string' ? { year: refreshed.year } : {}),
                });
                showToast(t('music_tag.tags_saved'));
            } catch {
                showToast(t('music_tag.tags_saved_refresh_failed'), { type: 'warn' });
            }
            close();
        } catch {
            showToast(t('music_tag.tags_save_failed'), { type: 'warn' });
        } finally {
            setIsSaving(false);
        }
    }, [album, artist, close, isSaving, localPath, t, targetMusic, title, year]);

    const activeResult = results[activePluginKey];
    const resultStatus = !activeResult
        ? RequestStatus.Idle
        : activeResult.loading
          ? RequestStatus.Pending
          : activeResult.error
            ? RequestStatus.Error
            : RequestStatus.Done;

    return (
        <Modal
            open
            onClose={close}
            title={view === 'tags' ? t('music_tag.edit_tags') : t('music_tag.editor')}
            size="lg"
            footer={
                view === 'tags' ? (
                    <div className="b-music-tag-editor__footer">
                        <Button
                            variant="secondary"
                            onClick={() => setView('actions')}
                            disabled={isSaving}
                            icon={<ArrowLeft size={16} />}
                        >
                            {t('app.nav_back')}
                        </Button>
                        <Button
                            onClick={handleSaveTags}
                            disabled={!localPath || !title.trim()}
                            loading={isSaving}
                        >
                            {t('common.save')}
                        </Button>
                    </div>
                ) : undefined
            }
        >
            <div className="b-music-tag-editor">
                {targetMusic && (
                    <div className="b-music-tag-editor__track">
                        <Artwork src={targetMusic.artwork} size="lg" rounded="md" />
                        <div className="b-music-tag-editor__track-info">
                            <div className="b-music-tag-editor__track-title">
                                {targetMusic.title || t('media.unknown_title')}
                            </div>
                            <div className="b-music-tag-editor__track-subtitle">
                                {[targetMusic.artist, targetMusic.album]
                                    .filter(Boolean)
                                    .join(' · ')}
                            </div>
                        </div>
                    </div>
                )}

                {view === 'actions' ? (
                    <>
                        <div className="b-music-tag-editor__actions">
                            <Button
                                variant="secondary"
                                icon={<Image size={16} />}
                                onClick={handleOpenCover}
                                disabled={isResolvingLocalPath}
                            >
                                {t('music_tag.match_cover')}
                            </Button>
                            <Button
                                variant="secondary"
                                icon={<Pencil size={16} />}
                                onClick={() => setView('tags')}
                                disabled={!localPath}
                            >
                                {t('music_tag.edit_tags')}
                            </Button>
                            <Button
                                variant="secondary"
                                icon={<Music2 size={16} />}
                                onClick={handleOpenLyrics}
                                disabled={isResolvingLocalPath}
                            >
                                {t('music_tag.match_lyrics')}
                            </Button>
                        </div>
                        {!localPath && (
                            <div className="b-music-tag-editor__hint">
                                {isResolvingLocalPath
                                    ? t('music_tag.locating_local_file')
                                    : t('music_tag.local_only_hint')}
                            </div>
                        )}
                    </>
                ) : (
                    <>
                        <div className="b-music-tag-editor__fields">
                            <div className="b-music-tag-editor__hint">
                                {t('music_tag.blank_tag_keeps_existing')}
                            </div>
                            <label className="b-music-tag-editor__field">
                                <span>{t('media.title')}</span>
                                <Input
                                    value={title}
                                    onChange={(event) => setTitle(event.target.value)}
                                />
                            </label>
                            <label className="b-music-tag-editor__field">
                                <span>{t('media.artist')}</span>
                                <Input
                                    value={artist}
                                    onChange={(event) => setArtist(event.target.value)}
                                />
                            </label>
                            <label className="b-music-tag-editor__field">
                                <span>{t('media.album')}</span>
                                <Input
                                    value={album}
                                    onChange={(event) => setAlbum(event.target.value)}
                                />
                            </label>
                            <label className="b-music-tag-editor__field">
                                <span>{t('music_tag.year')}</span>
                                <Input
                                    value={year}
                                    inputMode="numeric"
                                    onChange={(event) =>
                                        setYear(event.target.value.replace(/\D/g, '').slice(0, 4))
                                    }
                                />
                            </label>
                        </div>

                        <div className="b-music-tag-editor__search">
                            <Input
                                prefix={<Search size={16} />}
                                placeholder={t('music_tag.search_placeholder')}
                                value={query}
                                onChange={(event) => setQuery(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') doSearch(query);
                                }}
                                allowClear
                                onClear={() => setQuery('')}
                            />
                            <Button
                                variant="secondary"
                                icon={<Search size={16} />}
                                onClick={() => doSearch(query)}
                                disabled={!query.trim() || plugins.length === 0}
                            >
                                {t('music_tag.search_matches')}
                            </Button>
                        </div>

                        {plugins.length === 0 ? (
                            <StatusPlaceholder
                                status={RequestStatus.Done}
                                isEmpty
                                emptyTitle={t('music_tag.no_plugin')}
                            />
                        ) : (
                            <>
                                <TabBar
                                    items={tabItems}
                                    activeKey={activePluginKey}
                                    onChange={setActivePluginKey}
                                    className="b-music-tag-editor__tabs"
                                />
                                <ScrollArea className="b-music-tag-editor__results">
                                    <StatusPlaceholder
                                        status={resultStatus}
                                        isEmpty={(activeResult?.data.length ?? 0) === 0}
                                        emptyTitle={t('music_tag.no_result')}
                                        errorTitle={t('music_tag.search_failed')}
                                        onRetry={() => doSearch(query)}
                                    />
                                    {resultStatus === RequestStatus.Done &&
                                        (activeResult?.data ?? []).map((candidate) => (
                                            <button
                                                key={
                                                    candidate.platform + ':' + String(candidate.id)
                                                }
                                                type="button"
                                                className="b-music-tag-editor__result"
                                                onClick={() => handleSelectCandidate(candidate)}
                                            >
                                                <Artwork
                                                    src={candidate.artwork}
                                                    size="md"
                                                    rounded="sm"
                                                />
                                                <span className="b-music-tag-editor__result-info">
                                                    <span className="b-music-tag-editor__result-title">
                                                        {candidate.title ||
                                                            t('media.unknown_title')}
                                                    </span>
                                                    <span className="b-music-tag-editor__result-subtitle">
                                                        {[
                                                            candidate.artist,
                                                            candidate.album,
                                                            candidate.platform,
                                                        ]
                                                            .filter(Boolean)
                                                            .join(' · ')}
                                                    </span>
                                                </span>
                                            </button>
                                        ))}
                                </ScrollArea>
                            </>
                        )}
                    </>
                )}
            </div>
        </Modal>
    );
}
