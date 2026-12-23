import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Download } from 'lucide-react';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Artwork } from '@renderer/mainWindow/components/ui/Artwork';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import {
    useActiveSourceHash,
    useSortedSupportedPlugins,
} from '@infra/pluginManager/renderer/hooks';
import { matchesPluginPlatform } from '@infra/pluginManager/common/mediaUtil';
import { LOCAL_PLUGIN_HASH } from '@common/constant';
import appConfig from '@infra/appConfig/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import type { IAppConfig } from '@appTypes/infra/appConfig';
import type { IDownloadTask } from '@appTypes/infra/downloadManager';
import {
    KUGOU_CONCEPT_QUALITY_KEYS,
    lxDownloadQualityKeys,
} from '@infra/kugouAccount/common/lxDownload';
import { downloadConceptSongsWithLx } from '@infra/kugouAccount/lxDownloader';
import './index.scss';

const QUALITY_OPTIONS: Array<{ key: IMusic.IQualityKey; labelKey: string; specKey: string }> = [
    { key: 'low', labelKey: 'quality.kugou_low', specKey: 'quality.kugou_low_spec' },
    { key: 'standard', labelKey: 'quality.kugou_standard', specKey: 'quality.kugou_standard_spec' },
    { key: 'high', labelKey: 'quality.kugou_high', specKey: 'quality.kugou_high_spec' },
];

export interface KugouLxDownloadModalProps {
    close: () => void;
    /** 待下载的原始概念版歌曲（下载页重试时可不传，自动从任务恢复） */
    songs?: IMusic.IMusicItem[];
    /** 已失败的酷狗概念版下载任务，传入后为重新选择品质并重试 */
    task?: IDownloadTask;
}

function resolveDefaultQuality(task?: IDownloadTask): IMusic.IQualityKey {
    if (task?.quality && KUGOU_CONCEPT_QUALITY_KEYS.includes(task.quality)) {
        return task.quality;
    }
    const saved = appConfig.getConfigByKey('kugou.lxDownloadQuality');
    if (saved && KUGOU_CONCEPT_QUALITY_KEYS.includes(saved)) return saved;
    const configured = appConfig.getConfigByKey('download.defaultQuality');
    if (configured === 'low' || configured === 'standard' || configured === 'high') {
        return configured;
    }
    return 'high';
}

export default function KugouLxDownloadModal({ close, songs, task }: KugouLxDownloadModalProps) {
    const { t } = useTranslation();
    const plugins = useSortedSupportedPlugins('getMediaSource');
    const activeSourceHash = useActiveSourceHash();

    const [selectedSource, setSelectedSource] = useState('');
    const [selectedQuality, setSelectedQuality] = useState<IMusic.IQualityKey>(() =>
        resolveDefaultQuality(task),
    );
    const [submitting, setSubmitting] = useState(false);

    const resolvedSongs = useMemo<IMusic.IMusicItem[]>(() => {
        if (task?.musicItemRaw) {
            try {
                const parsed = JSON.parse(task.musicItemRaw);
                if (parsed && typeof parsed === 'object') return [parsed as IMusic.IMusicItem];
            } catch {
                /* ignore invalid raw */
            }
        }
        return songs ?? [];
    }, [songs, task]);

    const sourceCandidates = useMemo(
        () =>
            plugins.filter(
                (plugin) =>
                    plugin.hash !== LOCAL_PLUGIN_HASH &&
                    plugin.supportedMethod.includes('getMediaSource') &&
                    matchesPluginPlatform(plugin, 'kg'),
            ),
        [plugins],
    );

    const defaultSourceHash = useMemo(() => {
        if (sourceCandidates.length === 0) return '';
        if (task?.sourceHash) {
            const taskSource = sourceCandidates.find(
                (plugin) =>
                    plugin.hash === task.sourceHash || plugin.sourceHash === task.sourceHash,
            );
            if (taskSource) return taskSource.hash;
        }
        const saved = appConfig.getConfigByKey('kugou.lxDownloadSourceHash');
        if (saved) {
            const savedSource = sourceCandidates.find(
                (plugin) => plugin.hash === saved || plugin.sourceHash === saved,
            );
            if (savedSource) return savedSource.hash;
        }
        const active = sourceCandidates.find(
            (plugin) => plugin.hash === activeSourceHash || plugin.sourceHash === activeSourceHash,
        );
        return (active ?? sourceCandidates[0]).hash;
    }, [activeSourceHash, sourceCandidates, task]);

    const effectiveSource = useMemo(() => {
        if (selectedSource && sourceCandidates.some((plugin) => plugin.hash === selectedSource)) {
            return selectedSource;
        }
        return defaultSourceHash;
    }, [defaultSourceHash, selectedSource, sourceCandidates]);

    const qualityAvailability = useMemo(() => {
        const map = new Map<IMusic.IQualityKey, boolean>();
        for (const option of QUALITY_OPTIONS) {
            const available =
                resolvedSongs.length > 0 &&
                resolvedSongs.every((song) => {
                    try {
                        return lxDownloadQualityKeys(song).includes(option.key);
                    } catch {
                        return false;
                    }
                });
            map.set(option.key, available);
        }
        return map;
    }, [resolvedSongs]);

    const qualityUnavailable = !qualityAvailability.get(selectedQuality);
    const displaySong = resolvedSongs[0];
    const isMulti = resolvedSongs.length > 1;
    const isRetry = Boolean(task);

    const handleSubmit = useCallback(async () => {
        if (submitting || !effectiveSource || resolvedSongs.length === 0) return;
        setSubmitting(true);
        try {
            appConfig.setConfig({
                'kugou.lxDownloadSourceHash': effectiveSource,
                'kugou.lxDownloadQuality': selectedQuality,
            } as IAppConfig);
            if (task) {
                await downloadManager.retryTaskWithOptions(task.id, {
                    quality: selectedQuality,
                    sourceHash: effectiveSource,
                });
                showToast(t('kugou.download_retry_started'), { type: 'info' });
                close();
            } else {
                const added = await downloadConceptSongsWithLx(songs ?? [], {
                    quality: selectedQuality,
                    sourceHash: effectiveSource,
                });
                if (added) close();
            }
        } catch (error) {
            showToast(
                error instanceof Error && error.message
                    ? error.message
                    : t('kugou.lx_download_failed'),
                { type: 'warn' },
            );
        } finally {
            setSubmitting(false);
        }
    }, [close, effectiveSource, resolvedSongs.length, selectedQuality, songs, submitting, t, task]);

    return (
        <Modal
            open
            onClose={close}
            title={isRetry ? t('kugou.download_reselect_title') : t('kugou.download_title')}
            size="md"
            footer={
                <>
                    <Button variant="secondary" onClick={close} disabled={submitting}>
                        {t('common.cancel')}
                    </Button>
                    <Button
                        variant="primary"
                        icon={<Download size={15} />}
                        onClick={() => void handleSubmit()}
                        disabled={submitting || !effectiveSource || resolvedSongs.length === 0}
                    >
                        {submitting
                            ? t('kugou.download_adding')
                            : isRetry
                              ? t('kugou.download_retry')
                              : t('kugou.download_start')}
                    </Button>
                </>
            }
        >
            <div className="kugou-lx-download-modal">
                <div className="kugou-lx-download-modal__song">
                    {isMulti ? (
                        <>
                            <div className="kugou-lx-download-modal__multi-icon">
                                <Download size={18} />
                            </div>
                            <div className="kugou-lx-download-modal__song-info">
                                <span className="kugou-lx-download-modal__song-title">
                                    {t('kugou.download_selected_count', {
                                        count: resolvedSongs.length,
                                    })}
                                </span>
                            </div>
                        </>
                    ) : (
                        <>
                            <Artwork
                                src={displaySong?.artwork}
                                className="kugou-lx-download-modal__artwork"
                                rounded="sm"
                                size="sm"
                                style={{ width: 44, height: 44 }}
                            />
                            <div className="kugou-lx-download-modal__song-info">
                                <span className="kugou-lx-download-modal__song-title">
                                    {displaySong?.title || task?.title || ''}
                                </span>
                                <span className="kugou-lx-download-modal__song-artist">
                                    {displaySong?.artist || task?.artist || ''}
                                </span>
                            </div>
                        </>
                    )}
                </div>

                <section className="kugou-lx-download-modal__section">
                    <div className="kugou-lx-download-modal__section-title">
                        {t('kugou.download_source_label')}
                    </div>
                    {sourceCandidates.length === 0 ? (
                        <p className="kugou-lx-download-modal__empty">
                            {t('kugou.download_source_empty')}
                        </p>
                    ) : (
                        <div className="kugou-lx-download-modal__sources">
                            {sourceCandidates.map((plugin) => {
                                const checked = plugin.hash === effectiveSource;
                                const isCurrent =
                                    plugin.hash === activeSourceHash ||
                                    plugin.sourceHash === activeSourceHash;
                                const name =
                                    plugin.sourceName?.trim() || plugin.platform || plugin.hash;
                                return (
                                    <button
                                        key={plugin.hash}
                                        type="button"
                                        className={`kugou-lx-download-modal__source${
                                            checked
                                                ? ' kugou-lx-download-modal__source--selected'
                                                : ''
                                        }`}
                                        onClick={() => setSelectedSource(plugin.hash)}
                                    >
                                        <span className="kugou-lx-download-modal__radio">
                                            {checked && <Check size={12} strokeWidth={3} />}
                                        </span>
                                        <span className="kugou-lx-download-modal__source-name">
                                            {name}
                                        </span>
                                        {isCurrent && (
                                            <span className="kugou-lx-download-modal__source-tag">
                                                {t('kugou.download_source_current')}
                                            </span>
                                        )}
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </section>

                <section className="kugou-lx-download-modal__section">
                    <div className="kugou-lx-download-modal__section-title">
                        {t('kugou.download_quality_label')}
                    </div>
                    <div className="kugou-lx-download-modal__qualities">
                        {QUALITY_OPTIONS.map((option) => {
                            const available = qualityAvailability.get(option.key) ?? false;
                            const checked = option.key === selectedQuality;
                            return (
                                <button
                                    key={option.key}
                                    type="button"
                                    className={`kugou-lx-download-modal__quality${
                                        checked ? ' kugou-lx-download-modal__quality--selected' : ''
                                    }${
                                        available
                                            ? ''
                                            : ' kugou-lx-download-modal__quality--unavailable'
                                    }`}
                                    disabled={!available}
                                    onClick={() => setSelectedQuality(option.key)}
                                >
                                    <span className="kugou-lx-download-modal__quality-name">
                                        {t(option.labelKey)}
                                    </span>
                                    {!available && (
                                        <span className="kugou-lx-download-modal__quality-tag">
                                            {t('kugou.download_quality_unavailable')}
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                    </div>
                    {qualityUnavailable && (
                        <p className="kugou-lx-download-modal__warning">
                            {t('kugou.quality_not_selected')}
                        </p>
                    )}
                </section>
            </div>
        </Modal>
    );
}
