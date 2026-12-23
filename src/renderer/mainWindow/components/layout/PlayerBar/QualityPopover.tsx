import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, LoaderCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@common/cn';
import { LOCAL_PLUGIN_HASH, LOCAL_PLUGIN_NAME, QUALITY_KEYS } from '@common/constant';
import { isSameMedia } from '@common/mediaKey';
import { isRadioMedia } from '@common/radioBrowser';
import pluginManager from '@infra/pluginManager/renderer';
import {
    useActiveSourceHash,
    usePluginAvailability,
    usePluginMeta,
    usePlugins,
} from '@infra/pluginManager/renderer/hooks';
import { canReuseMusicId } from '@infra/pluginManager/common/mediaUtil';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { KUGOU_CONCEPT_SOURCE } from '@infra/kugouAccount/common/types';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import {
    useCurrentMusic,
    usePlaybackSource,
    useTrackQualityOverride,
} from '@renderer/mainWindow/core/trackPlayer/hooks';
import { currentMusicAtom, store } from '@renderer/mainWindow/core/trackPlayer/store';
import type { AudioStreamSpec } from '@renderer/mainWindow/core/trackPlayer/streamSpec';
import { showToast } from '../../ui/Toast';
import { formatSourcePlatform, getPlaybackPlatformLabel } from './sourcePlatformLabel';
import {
    describeQualitySwitchFailure,
    describeQualitySwitchSuccess,
    describeSourceSwitchFailure,
    describeSourceSwitchSuccess,
} from './qualityFeedback';
import type { TrackSwitchResult } from '@renderer/mainWindow/core/trackPlayer';

const QUALITY_OPTIONS = [...QUALITY_KEYS].reverse();
const QUALITY_SPECS: Record<IMusic.IQualityKey, string> = {
    low: '128K',
    standard: '320K',
    high: 'FLAC',
    super: 'Hi-Res / 24Bit',
};

interface ISourceCandidate {
    hash: string;
    platformLabel: string;
    scriptName?: string;
    scriptHash: string;
    version?: string;
    /** 同一平台可直接复用原曲 ID；跨平台需要搜索同名歌曲 */
    sameCatalog: boolean;
}

const QualityPopover = memo(function QualityPopover() {
    const { t } = useTranslation();
    const current = useCurrentMusic();
    const source = usePlaybackSource();
    const override = useTrackQualityOverride();
    const plugins = usePlugins();
    const pluginMeta = usePluginMeta();
    const availability = usePluginAvailability();
    const activeSourceHash = useActiveSourceHash();
    const [defaultQuality, setDefaultQuality] = useConfigValue('playMusic.defaultQuality');
    const [scope, setScope] = useState<'track' | 'default'>('track');
    const [chosenSource, setChosenSource] = useState<string | null | undefined>(undefined);
    const [hovered, setHovered] = useState(false);
    const [pinned, setPinned] = useState(false);
    const [pending, setPending] = useState<
        | { kind: 'quality'; quality: IMusic.IQualityKey }
        | { kind: 'source'; hash: string | null }
        | null
    >(null);
    const changing = pending != null;
    const translate = useCallback(
        (key: string, options?: Record<string, unknown>) => String(t(key, options as never)),
        [t],
    );
    const [inspected, setInspected] = useState<{
        source: NonNullable<typeof source>;
        spec: AudioStreamSpec | null;
    } | null>(null);
    const anchor = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const panelId = useId();
    const open = hovered || pinned;
    const currentPlatform = current?.platform;
    const isLocal = currentPlatform === LOCAL_PLUGIN_NAME;
    const isKugouConcept = currentPlatform === KUGOU_CONCEPT_SOURCE;
    const qualityVariant = isKugouConcept ? 'kugou' : 'default';
    const qualityOptions = useMemo(
        () =>
            isKugouConcept
                ? QUALITY_OPTIONS.filter((quality) => quality !== 'super')
                : QUALITY_OPTIONS,
        [isKugouConcept],
    );
    const qualitySpec = useCallback(
        (quality: IMusic.IQualityKey) =>
            isKugouConcept ? String(t(`quality.kugou_${quality}_spec`)) : QUALITY_SPECS[quality],
        [isKugouConcept, t],
    );
    const canSwitch = current != null && !isLocal && !isRadioMedia(current);
    const defaultQualityValue = defaultQuality ?? 'standard';
    // 当前实际生效的档位；override 只在切换成功且解析档位一致时写入，降级时以解析结果为准。
    const selectedQuality: IMusic.IQualityKey =
        scope === 'track'
            ? (override ??
              source?.resolvedQuality ??
              source?.requestedQuality ??
              defaultQualityValue)
            : defaultQualityValue;
    const spec = inspected?.source === source ? inspected.spec : null;
    const currentKey = current ? `${current.platform}:${current.id}` : '';

    // 切换歌曲后恢复默认来源选择（当前平台可用时选中当前平台，否则回退自动）。
    useEffect(() => {
        setChosenSource(undefined);
    }, [currentKey]);

    // 手动换源候选：已启用、能取流的在线音源；同平台放在前面
    const sourceCandidates = useMemo<ISourceCandidate[]>(() => {
        if (!open || !canSwitch || currentPlatform == null) return [];
        // 原目录查找取决于已激活音源、插件列表和启用状态。
        const original = pluginManager.getPluginByPlatform(currentPlatform);
        return plugins
            .filter(
                (plugin) =>
                    plugin.hash !== LOCAL_PLUGIN_HASH &&
                    plugin.platform !== LOCAL_PLUGIN_NAME &&
                    plugin.supportedMethod.includes('getMediaSource') &&
                    pluginMeta[plugin.hash]?.enabled !== false,
            )
            .map((plugin) => ({
                hash: plugin.hash,
                platformLabel: formatSourcePlatform(plugin.platform, plugin.lxSourceKey, false),
                scriptName: plugin.sourceName?.trim(),
                scriptHash: plugin.sourceHash || plugin.hash,
                version: plugin.version?.trim(),
                sameCatalog: canReuseMusicId(currentPlatform, plugin, original),
            }))
            .sort((left, right) => Number(right.sameCatalog) - Number(left.sameCatalog));
    }, [open, canSwitch, currentPlatform, plugins, pluginMeta, activeSourceHash]);

    // 打开面板时自动检测未检测过的音源节点；绿色正常、红色接口异常。
    useEffect(() => {
        if (!open || sourceCandidates.length === 0) return;
        const unchecked = sourceCandidates
            .map((candidate) => candidate.hash)
            .filter(
                (hash) =>
                    availability[hash] == null &&
                    !(source?.provider === 'plugin' && source.pluginHash === hash),
            );
        if (unchecked.length === 0) return;
        void pluginManager.checkPluginsAvailability(unchecked).catch(() => {});
    }, [open, sourceCandidates, availability, source?.provider, source?.pluginHash]);

    const isCandidatePlaying = (hash: string) =>
        source?.provider === 'plugin' && source.pluginHash === hash;
    const isCandidateUnavailable = (hash: string) =>
        !isCandidatePlaying(hash) && availability[hash]?.state === 'unavailable';
    const playingPluginHash =
        canSwitch && source?.provider === 'plugin' ? source.pluginHash : undefined;
    const playingCandidate = playingPluginHash
        ? sourceCandidates.find((candidate) => candidate.hash === playingPluginHash)
        : undefined;
    const currentPluginHash =
        canSwitch && currentPlatform != null
            ? pluginManager.getPluginByPlatform(currentPlatform)?.hash
            : undefined;
    const currentCandidate = sourceCandidates.find(
        (candidate) => candidate.hash === currentPluginHash,
    );
    const currentPlatformUnavailable = currentCandidate
        ? isCandidateUnavailable(currentCandidate.hash)
        : false;
    // 默认选中实际正在出声的插件（自动换源后可能是跨平台音源）；尚未起播或实际线路不是候选插件时，
    // 才回退到原曲平台插件 / 自动，避免继续选中已经失效的原平台。
    const defaultSourceSelection =
        playingCandidate != null
            ? playingCandidate.hash
            : source != null
              ? null
              : currentCandidate && !currentPlatformUnavailable
                ? currentCandidate.hash
                : null;

    // 实际线路离开手动选中的插件后，清除过期标记；解析中的空来源暂时保留选择。
    useEffect(() => {
        setChosenSource((value) => {
            if (typeof value !== 'string' || source == null) return value;
            if (source.provider === 'plugin' && value === source.pluginHash) return value;
            return undefined;
        });
    }, [source]);
    const selectedSourceHash: string | null =
        chosenSource === undefined
            ? defaultSourceSelection
            : chosenSource === null || sourceCandidates.some((c) => c.hash === chosenSource)
              ? chosenSource
              : defaultSourceSelection;
    const selectedCandidate = selectedSourceHash
        ? sourceCandidates.find((candidate) => candidate.hash === selectedSourceHash)
        : undefined;
    const autoSourcePending = pending?.kind === 'source' && pending.hash === null;
    // 单个音源包只在标题展示脚本名；多个包时保留行内名称，避免同名平台无法区分。
    const firstCandidate = sourceCandidates[0];
    const sharedScriptName =
        firstCandidate?.scriptName &&
        sourceCandidates.every((candidate) => candidate.scriptHash === firstCandidate.scriptHash)
            ? firstCandidate.scriptName
            : undefined;

    const cancelTimer = useCallback(() => {
        if (timer.current != null) clearTimeout(timer.current);
        timer.current = null;
    }, []);

    const close = useCallback(() => {
        cancelTimer();
        setHovered(false);
        setPinned(false);
    }, [cancelTimer]);

    useEffect(() => cancelTimer, [cancelTimer]);
    useEffect(() => {
        if (!pinned || !source) return;
        const controller = new AbortController();
        void trackPlayer.readStreamSpec(controller.signal).then((spec) => {
            if (!controller.signal.aborted) setInspected({ source, spec });
        });
        return () => controller.abort();
    }, [pinned, source]);
    useEffect(() => {
        if (!open) return;
        const onPointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && !anchor.current?.contains(event.target)) close();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            if (anchor.current?.contains(document.activeElement)) trigger.current?.focus();
            close();
        };
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [open, close]);

    const showSwitchToast = (message: {
        title: string;
        description?: string;
        type: 'info' | 'warn';
        duration?: number;
    }) => {
        showToast(message.title, {
            type: message.type,
            description: message.description,
            duration: message.duration,
        });
    };

    const selectQuality = async (quality: IMusic.IQualityKey) => {
        if (scope === 'default') {
            setDefaultQuality(quality);
            return;
        }
        if (!canSwitch || pending) return;
        setPending({ kind: 'quality', quality });
        try {
            const result = await trackPlayer
                .setQuality(quality)
                .catch((): TrackSwitchResult => ({ ok: false, reason: 'resolve-failed' }));
            if (result.ok) {
                showSwitchToast(
                    describeQualitySwitchSuccess(result, quality, translate, qualityVariant),
                );
                return;
            }
            if (result.reason === 'cancelled') return;
            if (!isSameMedia(current, store.get(currentMusicAtom))) return;
            showSwitchToast(
                describeQualitySwitchFailure(result, quality, translate, qualityVariant),
            );
        } finally {
            setPending(null);
        }
    };

    const sourcePlatform = getPlaybackPlatformLabel(
        plugins,
        source?.platform,
        source?.pluginHash,
        false,
    );
    const legacyRoute = !source
        ? null
        : source.provider === 'downloaded'
          ? t('quality.route_downloaded')
          : isLocal
            ? t('quality.route_local')
            : source.provider === 'netease-account'
              ? t('quality.route_account')
              : source.provider === 'kugou-concept'
                ? t('quality.route_kugou')
                : source.manual
                  ? t('quality.route_manual', {
                        platform: sourcePlatform,
                        interpolation: { escapeValue: false },
                    })
                  : source.fallback
                    ? t('quality.route_cross_platform', {
                          original:
                              source.originalPlatform &&
                              formatSourcePlatform(source.originalPlatform, undefined, false),
                          platform: sourcePlatform,
                          interpolation: { escapeValue: false },
                      })
                    : source.alternate
                      ? t('quality.route_backup', {
                            platform: sourcePlatform,
                            interpolation: { escapeValue: false },
                        })
                      : sourcePlatform;
    // 顶部「播放线路」同步当前选中来源；自动且当前平台不可用时给出降级提示。
    const routeText =
        !canSwitch || (source && source.provider !== 'plugin')
            ? (legacyRoute ?? (isLocal ? t('quality.route_local') : t('quality.route_pending')))
            : selectedSourceHash !== null && selectedCandidate
              ? selectedCandidate.platformLabel
              : currentPlatformUnavailable
                ? t('quality.route_auto_unavailable')
                : t('quality.source_auto');
    const describeQuality = (quality: IMusic.IQualityKey) =>
        `${t(`quality.${quality}_name`)} (${qualitySpec(quality)})`;
    // 相同档位只显示一次；发生降级时保留 请求 → 解析，不把请求档位当作实际音质。
    const requestResult =
        scope === 'track' &&
        source?.requestedQuality &&
        source.resolvedQuality &&
        source.requestedQuality !== source.resolvedQuality
            ? `${describeQuality(source.requestedQuality)} → ${describeQuality(source.resolvedQuality)}`
            : describeQuality(selectedQuality);

    const selectSource = async (pluginHash: string | null) => {
        if (!canSwitch || pending) return;
        if (pluginHash && isCandidateUnavailable(pluginHash)) {
            showToast(t('quality.source_unhealthy'), { type: 'warn' });
            return;
        }
        setPending({ kind: 'source', hash: pluginHash });
        try {
            const result = await trackPlayer
                .setPlaybackSource(pluginHash)
                .catch((): TrackSwitchResult => ({ ok: false, reason: 'resolve-failed' }));
            if (result.ok) {
                setChosenSource(pluginHash);
                const platformLabel =
                    getPlaybackPlatformLabel(
                        plugins,
                        result.platform ?? currentPlatform,
                        result.pluginHash,
                        false,
                    ) ??
                    result.platform ??
                    '';
                showSwitchToast(describeSourceSwitchSuccess(result, platformLabel, translate));
                return;
            }
            if (result.reason === 'cancelled') return;
            if (!isSameMedia(current, store.get(currentMusicAtom))) return;
            showSwitchToast(describeSourceSwitchFailure(result, translate));
        } finally {
            setPending(null);
        }
    };

    return (
        <div
            ref={anchor}
            className="l-player-bar__popover-anchor l-player-bar__popover-anchor--no-ml"
            onMouseEnter={() => {
                cancelTimer();
                timer.current = setTimeout(() => setHovered(true), 120);
            }}
            onMouseLeave={() => {
                cancelTimer();
                timer.current = setTimeout(() => {
                    if (!anchor.current?.contains(document.activeElement)) setHovered(false);
                }, 200);
            }}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) close();
            }}
        >
            <button
                ref={trigger}
                className="l-player-bar__quality"
                type="button"
                title={t('quality.switch')}
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                onClick={() => {
                    cancelTimer();
                    if (pinned) close();
                    else setPinned(true);
                }}
            >
                {source?.resolvedQuality
                    ? t(`quality.${source.resolvedQuality}_name`)
                    : t('quality.label')}
            </button>

            {open && (
                <section
                    id={panelId}
                    className="l-player-bar__popover l-player-bar__popover--quality is-visible"
                    aria-label={t('quality.switch')}
                    aria-busy={changing}
                >
                    <div className="l-player-bar__quality-scroll">
                        <div className="l-player-bar__quality-summary">
                            <div className="l-player-bar__quality-summary-row">
                                <span className="l-player-bar__quality-summary-label">
                                    {t('quality.route_label')}
                                </span>
                                <span className="l-player-bar__quality-summary-value">
                                    {routeText}
                                </span>
                            </div>
                            <div className="l-player-bar__quality-summary-row l-player-bar__quality-summary-row--result">
                                <span className="l-player-bar__quality-summary-label">
                                    {t('quality.request_parse')}
                                </span>
                                <span className="l-player-bar__quality-summary-value">
                                    {requestResult}
                                </span>
                            </div>
                            {spec && (
                                <div className="l-player-bar__quality-verification">
                                    <span className="l-player-bar__quality-verified">
                                        <span className="l-player-bar__quality-verified-dot" />
                                        {t('quality.verified')}
                                    </span>
                                    <span className="l-player-bar__quality-stream-spec">
                                        {`${spec.format} · ${spec.sampleRate / 1000} kHz${spec.bitDepth ? ` · ${spec.bitDepth} bit` : ''}`}
                                    </span>
                                </div>
                            )}
                        </div>
                        <div className="l-player-bar__quality-scope">
                            <button
                                type="button"
                                className="l-player-bar__quality-scope-btn"
                                aria-pressed={scope === 'track'}
                                onClick={() => setScope('track')}
                            >
                                {t('quality.this_track')}
                            </button>
                            <button
                                type="button"
                                className="l-player-bar__quality-scope-btn"
                                aria-pressed={scope === 'default'}
                                onClick={() => setScope('default')}
                            >
                                {t('quality.default_preference')}
                            </button>
                        </div>
                        {scope === 'track' && !canSwitch ? (
                            <p className="l-player-bar__quality-note">
                                {t('quality.track_unavailable')}
                            </p>
                        ) : (
                            <div className="l-player-bar__quality-list">
                                {qualityOptions.map((quality) => {
                                    const isPending =
                                        pending?.kind === 'quality' && pending.quality === quality;
                                    return (
                                        <button
                                            key={quality}
                                            type="button"
                                            className={cn(
                                                'l-player-bar__quality-option',
                                                selectedQuality === quality && 'is-active',
                                                isPending && 'is-pending',
                                            )}
                                            disabled={scope === 'track' && changing}
                                            aria-pressed={selectedQuality === quality}
                                            aria-busy={isPending || undefined}
                                            onClick={() => void selectQuality(quality)}
                                        >
                                            <span className="l-player-bar__quality-option-label">
                                                <span className="l-player-bar__quality-name">
                                                    {t(`quality.${quality}_name`)}
                                                </span>
                                                <span className="l-player-bar__quality-spec">
                                                    {qualitySpec(quality)}
                                                </span>
                                            </span>
                                            {isPending ? (
                                                <span className="l-player-bar__quality-option-pending">
                                                    <LoaderCircle
                                                        size={16}
                                                        className="l-player-bar__quality-option-spinner"
                                                        aria-hidden
                                                    />
                                                    {t('quality.switching')}
                                                </span>
                                            ) : (
                                                selectedQuality === quality && (
                                                    <Check
                                                        size={18}
                                                        className="l-player-bar__quality-option-check"
                                                        aria-hidden
                                                    />
                                                )
                                            )}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                        {scope === 'default' && (
                            <p className="l-player-bar__quality-note">
                                {t('quality.default_next_track')}
                            </p>
                        )}
                        <div className="l-player-bar__source-header">
                            <div className="l-player-bar__source-title">
                                {t('quality.source_title')}
                            </div>
                            {sharedScriptName && (
                                <span
                                    className="l-player-bar__source-package"
                                    title={sharedScriptName}
                                >
                                    {sharedScriptName}
                                </span>
                            )}
                        </div>
                        {!canSwitch ? (
                            <p className="l-player-bar__quality-note">
                                {t('quality.source_blocked')}
                            </p>
                        ) : (
                            <div className="l-player-bar__source-list">
                                <button
                                    type="button"
                                    className={cn(
                                        'l-player-bar__quality-option l-player-bar__quality-option--auto',
                                        selectedSourceHash === null && 'is-active',
                                        autoSourcePending && 'is-pending',
                                    )}
                                    disabled={changing}
                                    aria-pressed={selectedSourceHash === null}
                                    aria-busy={autoSourcePending || undefined}
                                    onClick={() => void selectSource(null)}
                                >
                                    <span className="l-player-bar__quality-option-label">
                                        {t('quality.source_auto')}
                                    </span>
                                    {autoSourcePending ? (
                                        <LoaderCircle
                                            size={16}
                                            className="l-player-bar__quality-option-spinner"
                                            aria-hidden
                                        />
                                    ) : (
                                        selectedSourceHash === null && (
                                            <Check
                                                size={18}
                                                className="l-player-bar__quality-option-check"
                                                aria-hidden
                                            />
                                        )
                                    )}
                                </button>
                                {sourceCandidates.map((candidate) => {
                                    const isCurrent = source?.pluginHash === candidate.hash;
                                    const checked = availability[candidate.hash];
                                    // 绿色表示节点可用，红色表示接口异常；检测中/未检测保持中性。
                                    const status = isCurrent ? 'current' : checked?.state;
                                    const statusLabel = isCurrent
                                        ? t('quality.source_current')
                                        : checked?.checkedAt
                                          ? `${t('quality.source_last_check')}${t(`plugin.source_${checked.state}`)} · ${new Date(checked.checkedAt).toLocaleString()}${checked.message ? ` · ${checked.message}` : ''}`
                                          : t(`plugin.source_${checked?.state ?? 'unchecked'}`);
                                    const rowPending =
                                        pending?.kind === 'source' &&
                                        pending.hash === candidate.hash;
                                    return (
                                        <button
                                            key={candidate.hash}
                                            type="button"
                                            className={cn(
                                                'l-player-bar__quality-option l-player-bar__quality-option--source',
                                                selectedSourceHash === candidate.hash &&
                                                    'is-active',
                                                rowPending && 'is-pending',
                                            )}
                                            disabled={changing}
                                            aria-pressed={selectedSourceHash === candidate.hash}
                                            aria-busy={rowPending || undefined}
                                            title={
                                                rowPending
                                                    ? `${candidate.platformLabel} · ${t('quality.switching')}`
                                                    : candidate.scriptName
                                                      ? `${candidate.platformLabel} · ${candidate.scriptName}`
                                                      : candidate.platformLabel
                                            }
                                            onClick={() => void selectSource(candidate.hash)}
                                        >
                                            <span
                                                className={cn(
                                                    'l-player-bar__source-status',
                                                    (status === 'current' ||
                                                        status === 'available') &&
                                                        'is-available',
                                                    status === 'unavailable' && 'is-unavailable',
                                                )}
                                                role="img"
                                                aria-label={statusLabel}
                                                title={statusLabel}
                                            />
                                            <span className="l-player-bar__source-details">
                                                <span className="l-player-bar__source-platform">
                                                    {candidate.platformLabel}
                                                </span>
                                            </span>
                                            <span className="l-player-bar__source-meta">
                                                {selectedSourceHash !== candidate.hash &&
                                                    candidate.sameCatalog &&
                                                    candidate.version && (
                                                        <span className="l-player-bar__source-version">
                                                            {/^v/i.test(candidate.version)
                                                                ? candidate.version
                                                                : `v${candidate.version}`}
                                                        </span>
                                                    )}
                                                {!candidate.sameCatalog && (
                                                    <span className="l-player-bar__source-cross">
                                                        {t('quality.source_cross_platform')}
                                                    </span>
                                                )}
                                            </span>
                                            {rowPending ? (
                                                <LoaderCircle
                                                    size={16}
                                                    className="l-player-bar__quality-option-spinner"
                                                    aria-hidden
                                                />
                                            ) : (
                                                selectedSourceHash === candidate.hash && (
                                                    <Check
                                                        size={18}
                                                        className="l-player-bar__quality-option-check"
                                                        aria-hidden
                                                    />
                                                )
                                            )}
                                        </button>
                                    );
                                })}
                                {sourceCandidates.length === 0 && (
                                    <p className="l-player-bar__quality-note">
                                        {t('quality.source_none')}
                                    </p>
                                )}
                            </div>
                        )}
                    </div>
                </section>
            )}
        </div>
    );
});

export default QualityPopover;
