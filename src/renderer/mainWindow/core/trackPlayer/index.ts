/**
 * TrackPlayer — 编排层（单例，唯一对外 API）
 *
 * 协调 AudioController、PlayQueue、LyricManager 三大子模块，
 * 通过 jotai atoms 驱动 UI，通过 AppSync 同步状态到辅助窗口和 Tauri bridge。
 */
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import type { IAppState } from '@appTypes/infra/appSync';
import {
    PlayerState,
    RepeatMode,
    QUALITY_KEYS,
    LogLevel,
    LOCAL_PLUGIN_NAME,
} from '@common/constant';
import { isSameMedia } from '@common/mediaKey';
import musicItemToSlim from '@common/musicItemToSlim';
import delay from '@common/delay';
import throttle from '@common/throttle';
import { isRadioMedia, isRadioPlatform, type IRadioStation } from '@common/radioBrowser';
import {
    isRadioFavorite,
    loadRadioFavorites,
    subscribeRadioFavoriteChange,
    toggleRadioFavorite,
} from '@infra/radio/favorites';
import { resolveStationStreams } from '@infra/radio/streams';
import musicSheet from '@infra/musicSheet/renderer';
import mediaMeta from '@infra/mediaMeta/renderer';
import localMusic from '@infra/localMusic/renderer';
import pluginManager from '@infra/pluginManager/renderer';
import { canReuseMusicId } from '@infra/pluginManager/common/mediaUtil';
import {
    describeLxFailure,
    LxRuntimeError,
    throwIfLxCancelled,
    type LxFailure,
    type LxMediaFailure,
} from '@infra/pluginManager/common/lxRuntime';
import { findMatchingMusicOnPlugin } from '@infra/tauriBridge/bridges/pluginManager/trackMatcher';
import appConfig from '@infra/appConfig/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import neteaseAccount from '@infra/neteaseAccount/renderer';
import kugouConcept from '@infra/kugouAccount/renderer';
import subsonic, {
    getCachedSubsonicArtwork,
    isSubsonicCoverRef,
    parseSubsonicPlatform,
    resolveSubsonicArtwork,
} from '@infra/subsonic/renderer';
import requestForwarder from '@infra/requestForwarder/renderer';
import { conceptQualityToKey, qualityKeyToConcept } from '@infra/kugouAccount/common/playback';
import { KUGOU_CONCEPT_SOURCE } from '@infra/kugouAccount/common/types';
import { tauriInvoke, tauriListen } from '@infra/tauriBridge/ipc';
import { pathToAssetUrl } from '@infra/tauriBridge/bridges/fsUtil';
import {
    isWmaPath,
    isWmaPlaybackError,
    prepareWmaSource,
    resolveLocalPathOf,
    toWmaPlaybackError,
    wmaErrorMessageKey,
    WmaCode,
    WmaPlaybackError,
} from '@infra/tauriBridge/bridges/data/wmaTranscode';
import { addToRecentlyPlayed } from '../recentlyPlayed';
import appSync from '@infra/appSync/renderer/main';
import { syncKV } from '@renderer/common/kvStore';
import { REPEAT_MODE_MAP } from '@renderer/common/repeatModeMap';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import i18n from '@infra/i18n/renderer';
import LyricParser from '@common/lyricParser';
import { type IAudioController, createAudioController } from './audioController';
import { AUDIO_FADE_DEFAULT_DURATION_MS, AUDIO_FADE_DEFAULT_ENABLED } from './audioFade';
import {
    PLAYBACK_BUDGET_MS,
    PlaybackStartError,
    playbackTimeLeft,
    runPlaybackRecovery,
    SOURCE_GROUP_BUDGET_MS,
    withinPlaybackWindow,
    type PlaybackRecoveryResult,
    type PlaybackSourceGroup,
    type PlaybackWindow,
} from './playbackRecovery';
import PlayQueue from './playQueue';
import LyricManager from './lyricManager';
import type { IPlayOptions, IResolvedMediaSource } from './types';
import { parseAudioStreamSpec, type AudioStreamSpec } from './streamSpec';
import { logPlayback, playbackSessionId, summarizePlaybackError } from './diagnostics';
import {
    store,
    currentMusicAtom,
    musicQueueAtom,
    playerStateAtom,
    repeatModeAtom,
    progressAtom,
    volumeAtom,
    speedAtom,
    trackQualityOverrideAtom,
    currentLyricAtom,
    playbackSourceAtom,
} from './store';

const TRACK_RESOLVE_BUDGET_MS = 8_000;
const ACCOUNT_RESOLVE_BUDGET_MS = 2_500;
const SOURCE_MATCH_TIMEOUT_MS = 4_000;
const SOURCE_RECOVERY_ATTEMPT_MS = 6_000;
const NEXT_PRELOAD_START_SECONDS = 3;
const NEXT_ADDRESS_LEAD_SECONDS = 30;
const NEXT_ADDRESS_BUDGET_MS = 3_000;
const NEXT_ADDRESS_MAX_AGE_MS = 60_000;
/** 预加载整首音频的安全上限与超时（避免极端超大文件或卡死连接占用内存） */
const PRELOAD_AUDIO_MAX_BYTES = 120 * 1024 * 1024;
const PRELOAD_AUDIO_TIMEOUT_MS = 3 * 60_000;
const STREAM_SPEC_HEADER_BYTES = 4_096;
/** 本地 WMA 首播转码独立预算：不占在线源的 8s/12s，切歌/暂停仍可取消。 */
const WMA_PREPARE_TIMEOUT_MS = 5 * 60_000;
const SOURCE_RECOVERY_BUDGET_MS = 90_000;
const wmaDeps = { invoke: tauriInvoke, toAssetUrl: pathToAssetUrl };

interface TrackSource {
    media: IResolvedMediaSource;
    music: IMusic.IMusicItem;
    provider:
        | 'downloaded'
        | 'plugin'
        | 'netease-account'
        | 'kugou-concept'
        | 'radio'
        | 'local-wma'
        | 'subsonic';
    hash?: string;
    sourceHash?: string;
    alternate?: boolean;
    /** 用户在播放栏手动指定的来源，区别于失败后的自动换源 */
    manual?: boolean;
    requestedQuality?: IMusic.IQualityKey;
    prefetchedAddress?: boolean;
    streamSpec?: AudioStreamSpec | null;
}

/** 手动切换音质/换源的失败原因，用于界面提示与本地播放日志定位。 */
export type TrackSwitchFailureReason =
    | 'busy'
    | 'invalid'
    | 'cancelled'
    | 'quality-unavailable'
    | 'resolve-failed'
    | 'start-failed'
    | 'rollback-failed'
    | 'blocked';

export interface TrackSwitchResult {
    ok: boolean;
    reason?: TrackSwitchFailureReason;
    /** 脱敏后的取流失败原因（仅 code/status/content） */
    failure?: LxFailure;
    /** 失败后原线路的恢复结果 */
    rollback?: 'restored' | 'paused' | 'cleared' | 'none';
    requestedQuality?: IMusic.IQualityKey;
    resolvedQuality?: IMusic.IQualityKey;
    platform?: string;
    pluginHash?: string;
}

/** 只记录脱敏后的失败类别，不把原始异常文本写入日志或界面。 */
function switchFailureDetail(error: unknown): LxFailure | undefined {
    if (error instanceof PlaybackStartError) {
        return error.kind === 'timeout' ? { code: 'timeout' } : undefined;
    }
    return describeLxFailure(error);
}

interface NextAddressAttempt {
    queue: readonly IMusicItemSlim[];
    fromIndex: number;
    targetIndex: number;
    quality: IMusic.IQualityKey;
    fallbackOrder: 'higher' | 'lower';
    expiresAt: number;
    controller: AbortController;
    ready?: TrackSource;
}

interface PlaybackTask extends PlaybackWindow {
    id: number;
    startedAt: number;
    controller: AbortController;
    seekPosition?: number;
    /** 切音质还在取地址时，旧线路的故障仍由正常恢复流程处理。 */
    watchingPreviousSource?: boolean;
    autoAdvanceAt?: number;
    defaultSourceHash: string;
    defaultSourceRevision: number;
    sourceCommitToken: number;
}

/** Rust local_parse_meta 的返回结构（camelCase） */
interface ILocalAudioMeta {
    title?: string | null;
    artist?: string | null;
    album?: string | null;
    albumArtist?: string | null;
    year?: string | null;
    track?: number | null;
    disc?: number | null;
    genre?: string | null;
    duration?: number | null;
}

/** 本地标签里的占位文案不算有效元数据 */
const META_PLACEHOLDERS = new Set([
    '<unknown>',
    'unknown',
    'unknown artist',
    'unknown album',
    'unknown title',
    '未知',
    '未知歌手',
    '未知专辑',
    '未知艺术家',
    'n/a',
    'null',
]);

function pickMetaText(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value !== 'string') continue;
        const trimmed = value.trim();
        if (trimmed && !META_PLACEHOLDERS.has(trimmed.toLowerCase())) return trimmed;
    }
    return undefined;
}

function pickPositiveNumber(...values: unknown[]): number | undefined {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
        if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
            const parsed = Number(value);
            if (parsed > 0) return parsed;
        }
    }
    return undefined;
}

function pickPositiveInt(...values: unknown[]): number | undefined {
    const value = pickPositiveNumber(...values);
    return value !== undefined ? Math.floor(value) : undefined;
}

/**
 * 本地文件曲目合并：内嵌标签与本地封面优先，在线 getMusicInfo 只填补空缺。
 * 下载歌曲保留原始 platform/id，避免破坏歌单、收藏与下载记录。
 */
function mergeLocalFirstInfo(
    base: IMusic.IMusicItem,
    localMeta: ILocalAudioMeta | null,
    localInfo: Partial<IMusic.IMusicItem> | null,
    onlineInfo: Partial<IMusic.IMusicItem> | null,
): IMusic.IMusicItem {
    const local = localMeta ?? {};
    const localPatch = localInfo && typeof localInfo === 'object' ? localInfo : null;
    const online = onlineInfo && typeof onlineInfo === 'object' ? onlineInfo : null;

    const merged: IMusic.IMusicItem = {
        ...base,
        title: pickMetaText(local.title, base.title, online?.title) ?? base.title ?? '',
        artist: pickMetaText(local.artist, base.artist, online?.artist) ?? base.artist ?? '',
        album: pickMetaText(local.album, base.album, online?.album) ?? base.album ?? '',
        artwork: pickMetaText(localPatch?.artwork, base.artwork, online?.artwork),
        platform: base.platform,
        id: base.id,
    };

    const duration = pickPositiveNumber(local.duration, base.duration, online?.duration);
    if (duration !== undefined) merged.duration = duration;
    const albumArtist = pickMetaText(local.albumArtist, base.albumArtist, online?.albumArtist);
    if (albumArtist !== undefined) merged.albumArtist = albumArtist;
    const year = pickMetaText(local.year, base.year, online?.year);
    if (year !== undefined) merged.year = year;
    const track = pickPositiveInt(local.track, base.track, online?.track);
    if (track !== undefined) merged.track = track;
    const disc = pickPositiveInt(local.disc, base.disc, online?.disc);
    if (disc !== undefined) merged.disc = disc;
    const genre = pickMetaText(local.genre, base.genre, online?.genre);
    if (genre !== undefined) merged.genre = genre;

    return merged;
}

// ─── AppSync 桥接 ───

/**
 * 订阅 store → appSync 桥接。
 * 注意：这些 subscriptions 故意不清理——主窗口生命周期 === 应用生命周期，
 * store.sub 返回的 unsub 函数不需要调用。
 */
function setupAppSyncBridge(): void {
    // 计算当前歌曲是否已收藏
    const getIsFavorite = () => {
        const music = store.get(currentMusicAtom);
        if (!music) return false;
        return isRadioMedia(music) ? isRadioFavorite(music) : musicSheet.isFavoriteMusic(music);
    };

    store.sub(currentMusicAtom, () => {
        const musicItem = store.get(currentMusicAtom);
        const platform = musicItem?.platform;
        if (isRadioPlatform(platform)) void loadRadioFavorites(platform);
        appSync.syncAppState({
            musicItem,
            isFavorite: getIsFavorite(),
        });
    });
    store.sub(playerStateAtom, () => {
        appSync.syncAppState({ playerState: store.get(playerStateAtom) });
    });
    store.sub(repeatModeAtom, () => {
        appSync.syncAppState({ repeatMode: store.get(repeatModeAtom) });
    });
    // 歌词行变化时只推送当前行；全量歌词仅在 parser 引用变化（切歌/刷新/清空）时推送一次
    let lastLyricParser: LyricParser | null | undefined;
    store.sub(currentLyricAtom, () => {
        const lyric = store.get(currentLyricAtom);
        const parser = lyric?.parser ?? null;
        const patch: Partial<IAppState> = {
            currentLrc: lyric?.currentLrc ?? null,
        };
        if (parser !== lastLyricParser) {
            lastLyricParser = parser;
            patch.fullLyric = parser ? parser.getLyricItems() : null;
        }
        appSync.syncAppState(patch);
    });

    // 收藏状态变化时同步
    musicSheet.subscribeFavoriteChange(() => {
        appSync.syncAppState({ isFavorite: getIsFavorite() });
    });
    subscribeRadioFavoriteChange(() => {
        appSync.syncAppState({ isFavorite: getIsFavorite() });
    });

    // 进度同步节流 1s——辅助窗口不需要实时精度
    const throttledProgressSync = throttle(
        (progress: { currentTime: number; duration: number }) => {
            appSync.syncAppState({ progress });
        },
        1000,
    );
    store.sub(progressAtom, () => {
        throttledProgressSync(store.get(progressAtom));
    });

    // 获取当前完整状态快照
    const getCurrentState = (): Partial<IAppState> => ({
        musicItem: store.get(currentMusicAtom),
        playerState: store.get(playerStateAtom),
        repeatMode: store.get(repeatModeAtom),
        progress: store.get(progressAtom),
        currentLrc: store.get(currentLyricAtom)?.currentLrc ?? null,
        fullLyric: store.get(currentLyricAtom)?.parser?.getLyricItems() ?? null,
        isFavorite: getIsFavorite(),
    });

    // 初始同步：store.sub 仅监听后续变化，此处补推一次当前状态
    appSync.syncAppState(getCurrentState());

    // 辅助窗口新订阅时（或启动早于本函数执行），由 provider 定向补发全量快照
    appSync.setSnapshotProvider(getCurrentState);
}

// ─── TrackPlayer ───

class TrackPlayer {
    private audioController!: IAudioController;
    private playQueue!: PlayQueue;
    private lyricManager!: LyricManager;

    // 进度持久化节流
    private lastProgressWriteTime = 0;
    private readonly PROGRESS_WRITE_INTERVAL = 10_000; // 10s

    // 连续播放错误计数
    private consecutiveErrors = 0;
    private readonly MAX_CONSECUTIVE_ERRORS = 3;
    private playbackActionId = 0;
    private playbackTask: PlaybackTask | null = null;
    private sourceCommitToken = 0;
    private pendingSourceCommit: { task: PlaybackTask; controller: AbortController } | null = null;
    private restoreController: AbortController | null = null;
    private activeSource: TrackSource | null = null;
    private announcedSource: TrackSource | null = null;
    private historyPending = false;
    private nextAddress: NextAddressAttempt | null = null;
    /** 本地曲库重建后同步队列展示快照 */
    private disposeLocalLibraryListener: (() => void) | null = null;
    /** devicechange 监听句柄：仅在配置了非默认输出设备时挂载 */
    private deviceChangeHandler: (() => void) | null = null;

    // ─── 启动恢复 ───

    async setup(): Promise<void> {
        // 1. 创建子模块
        this.audioController = createAudioController('web-audio');
        this.playQueue = new PlayQueue();
        this.lyricManager = new LyricManager();

        // 2. 恢复持久化状态（localStorage 同步读取，首帧可用）
        const volume = syncKV.get('player.volume') ?? 1;
        const speed = syncKV.get('player.speed') ?? 1;
        const repeatMode = syncKV.get('player.repeatMode') ?? RepeatMode.Queue;
        const savedMusic = syncKV.get('player.currentMusic');
        const savedProgress = syncKV.get('player.currentProgress') ?? 0;
        const preferredQuality = this.getRequestedQuality();

        logPlayback('player-setup', {
            version: globalContext.appVersion,
            userAgent: navigator.userAgent,
            quality: preferredQuality,
            speed,
            repeatMode,
        });
        window.addEventListener('online', () => logPlayback('network-online'));
        window.addEventListener('offline', () => logPlayback('network-offline', {}, LogLevel.Warn));
        document.addEventListener('visibilitychange', () =>
            logPlayback('visibility-change', {
                visibility: document.visibilityState,
            }),
        );

        store.set(volumeAtom, volume);
        store.set(speedAtom, speed);
        store.set(repeatModeAtom, repeatMode);

        this.audioController.setVolume(volume);
        this.audioController.setSpeed(speed);
        this.audioController.setFadeConfig?.(
            appConfig.getConfigByKey('playMusic.audioFadeEnabled') ?? AUDIO_FADE_DEFAULT_ENABLED,
            appConfig.getConfigByKey('playMusic.audioFadeDurationMs') ??
                AUDIO_FADE_DEFAULT_DURATION_MS,
        );

        // 3. 恢复播放队列（异步 IPC）
        await this.playQueue.setup();

        // 3.1 本地曲库重扫后刷新队列与当前歌曲的展示快照
        this.disposeLocalLibraryListener?.();
        this.disposeLocalLibraryListener = localMusic.onLibraryChanged(() => {
            void this.refreshLocalLibrarySnapshots();
        });

        // 3.5 恢复 Shuffle 状态（纯内存导航，需在 setup 后重建）
        if (repeatMode === RepeatMode.Shuffle) {
            this.playQueue.enterShuffle();
        }

        // 4. 恢复当前歌曲（仅恢复音乐，隔离电台）
        if (savedMusic && !isRadioMedia(savedMusic)) {
            store.set(currentMusicAtom, musicItemToSlim(savedMusic));
            store.set(progressAtom, {
                currentTime: savedProgress,
                duration: savedMusic.duration || Infinity,
            });

            // 音源恢复可能触发网络请求，不能阻塞主窗口首帧；失败也不影响 UI 启动。
            void this.restoreSavedMusic(savedMusic, savedProgress, preferredQuality);
        } else if (savedMusic && isRadioMedia(savedMusic)) {
            syncKV.remove('player.currentMusic');
            store.set(currentMusicAtom, null);
        }

        // 5. 绑定事件
        this.bindAudioEvents();
        this.bindAppSyncCommands();
        setupAppSyncBridge();
        this.bindMediaSession();

        // 6. beforeunload 兜底
        window.addEventListener('beforeunload', () => {
            syncKV.set('player.currentProgress', store.get(progressAtom).currentTime);
        });

        // 7. 恢复音频输出设备
        const device = appConfig.getConfigByKey('playMusic.audioOutputDevice');
        if (device?.deviceId) {
            // Chromium 未授予麦克风权限时无法切换到非默认输出设备，
            // 先确保 Rust 侧已为应用页面预置权限。
            void tauriInvoke('grant_audio_output_permission')
                .catch(() => {})
                .then(() => this.audioController.setSinkId(device.deviceId))
                .catch(() => {});
        }

        // 8. 监听配置变化
        appConfig.onConfigUpdated((patch) => {
            if ('playMusic.defaultQuality' in patch || 'playMusic.whenQualityMissing' in patch)
                this.cancelNextAddress();
            if ('playMusic.audioOutputDevice' in patch) {
                this.audioController
                    .setSinkId(patch['playMusic.audioOutputDevice']?.deviceId ?? '')
                    .catch(() => {});
                this.syncDeviceChangeListener();
            }
            if ('playMusic.audioFadeEnabled' in patch || 'playMusic.audioFadeDurationMs' in patch) {
                this.audioController.setFadeConfig?.(
                    appConfig.getConfigByKey('playMusic.audioFadeEnabled') ??
                        AUDIO_FADE_DEFAULT_ENABLED,
                    appConfig.getConfigByKey('playMusic.audioFadeDurationMs') ??
                        AUDIO_FADE_DEFAULT_DURATION_MS,
                );
            }
        });
        store.sub(musicQueueAtom, () => this.cancelNextAddress());

        // 9. 监听音频输出设备断开（懒挂载，见 syncDeviceChangeListener）
        this.syncDeviceChangeListener();
    }

    // ─── 播放控制 ───

    /** 播放指定位置 */
    async playIndex(
        index: number,
        options: IPlayOptions = { restartOnSameMedia: true },
    ): Promise<void> {
        if (this.playQueue.isEmpty) return;
        const queue = this.playQueue.queue;
        index = ((index % queue.length) + queue.length) % queue.length;
        const targetSlim = queue[index];
        const same = this.playQueue.getCurrentIndex() === index && this.isCurrentMusic(targetSlim);
        const restart = options.restartOnSameMedia !== false;
        const resumeAt = same && !restart ? store.get(progressAtom).currentTime : 0;
        const prefetched = !same ? this.takeReadyNextAddress(queue, index) : undefined;
        const task = this.beginPlaybackTask();
        task.autoAdvanceAt = options.autoAdvanceAt;
        // 明确重播 WMA 时重查源文件修订值；普通暂停/继续仍保留正在读取的租约。
        const reuse =
            same &&
            this.audioController.hasSource &&
            !(restart && this.activeSource?.provider === 'local-wma')
                ? this.activeSource
                : null;
        logPlayback('track-play-request', {
            actionId: task.id,
            platform: targetSlim.platform,
            index,
        });
        this.playQueue.setCurrentIndex(index);
        if (!same) {
            store.set(trackQualityOverrideAtom, null);
            this.historyPending = !isRadioMedia(targetSlim);
            this.announcedSource = null;
            store.set(currentMusicAtom, targetSlim);
        }
        if (!same || restart) this.resetProgress();
        if (
            !same &&
            this.audioController.playerState === PlayerState.Playing &&
            typeof this.audioController.fadeOutForSkip === 'function'
        ) {
            await this.audioController.fadeOutForSkip(task.signal);
            if (!this.isPlaybackTaskActive(task, targetSlim)) {
                prefetched?.media.releaseLocalCache?.();
                return;
            }
        }
        if (!reuse) {
            this.activeSource = null;
            this.audioController.prepareTrack(targetSlim);
            store.set(playbackSourceAtom, null);
        }
        await this.playTrack(task, targetSlim, { reuse, resumeAt, restart, prefetched });
    }

    /** 播放单首歌曲（如不在队列则追加到队尾） */
    async playMusic(item: IMusic.IMusicItem): Promise<void> {
        const queueIndex = this.playQueue.findIndex(item);
        if (queueIndex !== -1) {
            await this.playIndex(queueIndex);
        } else {
            this.playQueue.append([item]);
            await this.playIndex(this.playQueue.queue.length - 1);
        }
    }

    /** @deprecated 电台已完全独立于音乐播放器，保留方法签名避免外部异常 */
    async tuneRadio(_station: IRadioStation): Promise<void> {
        // no-op: radio is isolated in radioAudioPlayer
    }

    /**
     * 替换队列并播放。统一接口，不区分本地/远程歌单。
     * @param list       歌曲列表（IMusicItem 或 IMusicItemSlim）
     * @param options.startItem    起始播放歌曲
     * @param options.fromSheetId  可选性能优化提示：若来自某本地歌单，Rust 侧用 INSERT...SELECT
     */
    async playMusicWithReplaceQueue(
        list: (IMusic.IMusicItem | IMusicItemSlim)[],
        options?: { startItem?: IMedia.IMediaBase; fromSheetId?: string },
    ): Promise<void> {
        const startItem = options?.startItem;
        const startIndex = startItem ? list.findIndex((it) => isSameMedia(it, startItem)) : 0;

        this.playQueue.setQueue(list, {
            playIndex: Math.max(startIndex, 0),
            fromSheetId: options?.fromSheetId,
        });
        await this.playIndex(Math.max(startIndex, 0));
    }

    /** 手动切到下一首（与 repeatMode 无关，始终前进） */
    async skipToNext(): Promise<void> {
        if (this.playQueue.isEmpty) {
            this.clearPlayback();
            return;
        }
        await this.playIndex(this.playQueue.getNextIndex());
    }

    /** 手动切到上一首（与 repeatMode 无关，始终后退） */
    async skipToPrev(): Promise<void> {
        if (this.playQueue.isEmpty) {
            this.clearPlayback();
            return;
        }
        await this.playIndex(this.playQueue.getPrevIndex());
    }

    /** 下一首播放：将歌曲插入当前播放曲目之后 */
    addNext(items: (IMusic.IMusicItem | IMusicItemSlim)[]): void {
        this.playQueue.addNext(items);
    }

    /** 从队列中移除歌曲。若移除了当前正在播放的曲目，自动切到下一首或清空 */
    async removeMusic(targets: IMedia.IMediaBase | IMedia.IMediaBase[]): Promise<void> {
        const currentMusic = this.playQueue.getCurrentMusic();
        const currentIdx = this.playQueue.getCurrentIndex();
        const bases = Array.isArray(targets) ? targets : [targets];
        const wasCurrentRemoved =
            currentMusic != null && bases.some((t) => isSameMedia(t, currentMusic));

        this.playQueue.remove(targets);

        if (wasCurrentRemoved) {
            if (!this.playQueue.isEmpty) {
                // 有下一首：播放原位置（被删歌曲的后继者现在占据此位置）
                const nextIdx = Math.min(currentIdx, this.playQueue.queue.length - 1);
                await this.playIndex(nextIdx);
            } else {
                this.clearPlayback();
            }
        }
    }

    pause(): void {
        this.playbackActionId++;
        this.cancelPlaybackTask();
        this.audioController.pause();
        // 换源等待时底层已暂停，不会再发 stateChange，仍需退出界面的缓冲状态。
        store.set(playerStateAtom, PlayerState.Paused);
    }

    resume(): void {
        if (this.playbackTask || this.audioController.playerState === PlayerState.Playing) return;
        const idx = this.playQueue.getCurrentIndex();
        if (idx >= 0) {
            void this.playIndex(idx, { restartOnSameMedia: false });
            return;
        }
        const music = store.get(currentMusicAtom);
        if (music) {
            const task = this.beginPlaybackTask();
            const reuse = this.audioController.hasSource ? this.activeSource : null;
            if (!reuse) {
                this.activeSource = null;
                this.audioController.prepareTrack(music);
            }
            void this.playTrack(task, music, {
                resumeAt: store.get(progressAtom).currentTime,
                reuse,
            });
        }
    }

    togglePlayPause(): void {
        if (
            this.audioController.playerState === PlayerState.Playing ||
            this.audioController.playerState === PlayerState.Buffering ||
            store.get(playerStateAtom) === PlayerState.Buffering
        ) {
            this.pause();
        } else {
            this.resume();
        }
    }

    seekTo(seconds: number): void {
        if (isRadioMedia(store.get(currentMusicAtom)) || !Number.isFinite(seconds)) return;
        this.sourceCommitToken++;
        this.cancelPendingSourceCommit();
        this.cancelNextAddress();
        const position = Math.max(0, seconds);
        if (this.playbackTask) this.playbackTask.seekPosition = position;
        // 显式拖动的目标独立于媒体进度确认，暂停取消任务后也要保留这个断点。
        store.set(progressAtom, { ...store.get(progressAtom), currentTime: position });
        syncKV.set('player.currentProgress', position);
        this.audioController.seekTo(position);
    }

    // ─── 队列代理 ───

    getPlayQueue(): PlayQueue {
        return this.playQueue;
    }

    /** 重置播放器：清空当前播放状态 + 清空队列 */
    reset(): void {
        this.clearPlayback();
        this.playQueue.clear();
    }

    // ─── 设置 ───

    setVolume(volume: number): void {
        this.audioController.setVolume(volume);
        // volumeChange 事件会自动更新 atom 和 localStorage
    }

    setSpeed(speed: number): void {
        if (isRadioMedia(store.get(currentMusicAtom))) return;
        this.audioController.setSpeed(speed);
    }

    async setQuality(quality: IMusic.IQualityKey): Promise<TrackSwitchResult> {
        const current = store.get(currentMusicAtom);
        const fail = (
            reason: TrackSwitchFailureReason,
            extra: Partial<TrackSwitchResult> = {},
        ): TrackSwitchResult => {
            const result: TrackSwitchResult = {
                ok: false,
                reason,
                requestedQuality: quality,
                ...extra,
            };
            logPlayback(
                'quality-switch-failed',
                {
                    reason,
                    requestedQuality: quality,
                    resolvedQuality: result.resolvedQuality,
                    rollback: result.rollback,
                    failure: result.failure,
                },
                LogLevel.Warn,
            );
            return result;
        };
        if (!current || isRadioMedia(current) || current.platform === LOCAL_PLUGIN_NAME)
            return fail('invalid');
        if (this.playbackTask) return fail('busy');
        if (!QUALITY_KEYS.includes(quality)) return fail('invalid');
        const previous = this.audioController.hasSource ? this.activeSource : null;
        if (previous?.requestedQuality === quality && previous.media.quality === quality) {
            store.set(trackQualityOverrideAtom, quality);
            logPlayback('quality-switch-success', {
                quality,
                reused: true,
                provider: previous.provider,
                hash: previous.hash,
                resolvedQuality: previous.media.quality,
            });
            return {
                ok: true,
                requestedQuality: quality,
                resolvedQuality: previous.media.quality,
                platform: previous.media.sourcePlatform ?? previous.music.platform,
                pluginHash: previous.provider === 'plugin' ? previous.hash : undefined,
            };
        }
        const wasPlaying =
            this.audioController.playerState === PlayerState.Playing ||
            this.audioController.playerState === PlayerState.Buffering;
        const loadingState = this.audioController.playerState;
        const task = this.beginPlaybackTask();
        task.watchingPreviousSource = wasPlaying && previous != null;
        let position = store.get(progressAtom).currentTime;
        let replaced = false;
        store.set(playerStateAtom, PlayerState.Buffering);
        logPlayback('quality-switch-start', {
            actionId: task.id,
            quality,
            previousProvider: previous?.provider,
            previousHash: previous?.hash,
            previousQuality: previous?.media.quality,
            playing: wasPlaying,
        });
        try {
            const source = await withinPlaybackWindow(
                task,
                TRACK_RESOLVE_BUDGET_MS,
                async (stage) => {
                    const music = await this.getPlayableMusicItem(current);
                    return this.resolveTrackSource(music, quality, stage, {
                        explicitQuality: true,
                    });
                },
            );
            if (!this.isPlaybackTaskActive(task, current)) return fail('cancelled');
            // 手动指定档位失败时保留原线路，不把自动降档当成切换成功。
            if (source?.media.quality !== quality) {
                return fail('quality-unavailable', {
                    resolvedQuality: source?.media.quality,
                    platform: source
                        ? (source.media.sourcePlatform ?? source.music.platform)
                        : undefined,
                });
            }
            task.watchingPreviousSource = false;
            position = task.seekPosition ?? store.get(progressAtom).currentTime;
            replaced = true;
            if (wasPlaying) {
                // 给旧音质回滚留一点时间；解析失败时不停止原音频。
                await withinPlaybackWindow(
                    { ...task, deadline: task.deadline - 1_500 },
                    Infinity,
                    (stage) => this.startTrackSource(source, position, stage.signal),
                );
                if (!this.isPlaybackTaskActive(task, current)) return fail('cancelled');
                this.commitTrackSource(source, current, task);
            } else {
                this.loadTrackSource(source, position);
                store.set(playbackSourceAtom, null);
            }
            store.set(trackQualityOverrideAtom, quality);
            logPlayback('quality-switch-success', {
                actionId: task.id,
                quality,
                provider: source.provider,
                hash: source.hash,
                platform: source.media.sourcePlatform ?? source.music.platform,
                resolvedQuality: source.media.quality,
                elapsedMs: Math.round(performance.now() - task.startedAt),
            });
            return {
                ok: true,
                requestedQuality: quality,
                resolvedQuality: source.media.quality,
                platform: source.media.sourcePlatform ?? source.music.platform,
                pluginHash: source.provider === 'plugin' ? source.hash : undefined,
            };
        } catch (error) {
            if (!this.isPlaybackTaskActive(task, current)) return fail('cancelled');
            let rollback: TrackSwitchResult['rollback'] = 'none';
            if (replaced) {
                const rolledBack =
                    previous &&
                    wasPlaying &&
                    (await withinPlaybackWindow(task, Infinity, (stage) =>
                        this.startTrackSource(
                            previous,
                            task.seekPosition ?? position,
                            stage.signal,
                        ),
                    ).then(
                        () => true,
                        () => false,
                    ));
                if (!this.isPlaybackTaskActive(task, current)) return fail('cancelled');
                if (rolledBack && previous) {
                    this.commitTrackSource(previous, current, task);
                    rollback = 'restored';
                } else if (previous) {
                    this.loadTrackSource(previous, task.seekPosition ?? position);
                    this.audioController.pause();
                    store.set(playbackSourceAtom, null);
                    store.set(playerStateAtom, PlayerState.Paused);
                    rollback = 'paused';
                } else {
                    this.audioController.clearSource();
                    this.activeSource = null;
                    store.set(playbackSourceAtom, null);
                    rollback = 'cleared';
                }
            }
            const failure = switchFailureDetail(error);
            if (error instanceof PlaybackStartError && error.kind === 'blocked') {
                return fail('blocked', { rollback });
            }
            if (!replaced) return fail('resolve-failed', { failure });
            if (rollback === 'paused' || rollback === 'cleared')
                return fail('rollback-failed', {
                    rollback,
                    failure,
                    resolvedQuality: previous?.media.quality,
                });
            return fail('start-failed', {
                rollback,
                failure,
                resolvedQuality: previous?.media.quality,
            });
        } finally {
            if (this.playbackTask === task) {
                this.playbackTask = null;
                task.controller.abort();
                store.set(
                    playerStateAtom,
                    this.audioController.playerState === PlayerState.None
                        ? loadingState
                        : this.audioController.playerState,
                );
            }
        }
    }

    /**
     * 手动换源：把当前歌曲切换到指定插件重新取流，`null` 表示恢复默认链路。
     * 与自动换源的区别是用户主动选择，失败时回滚到原线路，不消耗备源队列。
     */
    async setPlaybackSource(pluginHash: string | null): Promise<TrackSwitchResult> {
        const current = store.get(currentMusicAtom);
        const requestedQuality = this.getRequestedQuality();
        const fail = (
            reason: TrackSwitchFailureReason,
            extra: Partial<TrackSwitchResult> = {},
        ): TrackSwitchResult => {
            const result: TrackSwitchResult = {
                ok: false,
                reason,
                requestedQuality,
                ...extra,
            };
            logPlayback(
                'source-switch-failed',
                {
                    targetHash: pluginHash,
                    reason,
                    requestedQuality,
                    resolvedQuality: result.resolvedQuality,
                    rollback: result.rollback,
                    failure: result.failure,
                },
                LogLevel.Warn,
            );
            return result;
        };
        if (!current || isRadioMedia(current) || current.platform === LOCAL_PLUGIN_NAME)
            return fail('invalid');
        if (this.playbackTask) return fail('busy');
        const plugin = pluginHash ? pluginManager.getPluginByHash(pluginHash) : undefined;
        if (
            pluginHash &&
            (!plugin ||
                plugin.platform === LOCAL_PLUGIN_NAME ||
                !plugin.supportedMethod.includes('getMediaSource'))
        )
            return fail('invalid');

        const previous = this.audioController.hasSource ? this.activeSource : null;
        // 已经在该插件线路上时只记录选中态，不重复取流。
        if (pluginHash && previous?.provider === 'plugin' && previous.hash === pluginHash) {
            previous.manual = true;
            if (this.announcedSource === previous)
                this.markPlaybackSource(previous, current.platform, false);
            logPlayback('source-switch-success', {
                targetHash: pluginHash,
                reused: true,
                provider: previous.provider,
                hash: previous.hash,
                platform: previous.media.sourcePlatform ?? previous.music.platform,
                requestedQuality,
                resolvedQuality: previous.media.quality,
            });
            return {
                ok: true,
                requestedQuality,
                resolvedQuality: previous.media.quality,
                platform: previous.media.sourcePlatform ?? previous.music.platform,
                pluginHash: previous.hash,
            };
        }
        const quality = requestedQuality;
        const wasPlaying =
            this.audioController.playerState === PlayerState.Playing ||
            this.audioController.playerState === PlayerState.Buffering;
        const loadingState = this.audioController.playerState;
        this.cancelNextAddress();
        const task = this.beginPlaybackTask();
        task.watchingPreviousSource = wasPlaying && previous != null;
        let position = store.get(progressAtom).currentTime;
        let replaced = false;
        store.set(playerStateAtom, PlayerState.Buffering);
        logPlayback('source-switch-start', {
            actionId: task.id,
            targetHash: pluginHash,
            requestedQuality: quality,
            previousProvider: previous?.provider,
            previousHash: previous?.hash,
            previousQuality: previous?.media.quality,
            playing: wasPlaying,
        });
        try {
            const source = await withinPlaybackWindow(
                task,
                TRACK_RESOLVE_BUDGET_MS,
                async (stage) => {
                    const music = await this.getPlayableMusicItem(current);
                    if (!plugin) return this.resolveTrackSource(music, quality, stage);
                    return this.resolveManualPluginSource(music, plugin, quality, stage);
                },
            );
            if (!this.isPlaybackTaskActive(task, current)) return fail('cancelled');
            if (!source) return fail('resolve-failed', { failure: { code: 'no-url' } });
            source.manual = pluginHash != null;
            task.watchingPreviousSource = false;
            position = task.seekPosition ?? store.get(progressAtom).currentTime;
            replaced = true;
            if (wasPlaying) {
                await withinPlaybackWindow(
                    { ...task, deadline: task.deadline - 1_500 },
                    Infinity,
                    (stage) => this.startTrackSource(source, position, stage.signal),
                );
                if (!this.isPlaybackTaskActive(task, current)) return fail('cancelled');
                this.commitTrackSource(source, current, task);
            } else {
                // 暂停时只装载线路，不自动出声，恢复后沿用该线路。
                this.loadTrackSource(source, position);
                this.markPlaybackSource(source, current.platform, false);
            }
            logPlayback('source-switch-success', {
                actionId: task.id,
                targetHash: pluginHash,
                provider: source.provider,
                hash: source.hash,
                platform: source.media.sourcePlatform ?? source.music.platform,
                requestedQuality: source.requestedQuality ?? quality,
                resolvedQuality: source.media.quality,
                elapsedMs: Math.round(performance.now() - task.startedAt),
            });
            return {
                ok: true,
                requestedQuality: source.requestedQuality ?? quality,
                resolvedQuality: source.media.quality,
                platform: source.media.sourcePlatform ?? source.music.platform,
                pluginHash: source.provider === 'plugin' ? source.hash : undefined,
            };
        } catch (error) {
            if (!this.isPlaybackTaskActive(task, current)) return fail('cancelled');
            let rollback: TrackSwitchResult['rollback'] = 'none';
            if (replaced) {
                const rolledBack =
                    previous &&
                    wasPlaying &&
                    (await withinPlaybackWindow(task, Infinity, (stage) =>
                        this.startTrackSource(
                            previous,
                            task.seekPosition ?? position,
                            stage.signal,
                        ),
                    ).then(
                        () => true,
                        () => false,
                    ));
                if (!this.isPlaybackTaskActive(task, current)) return fail('cancelled');
                if (rolledBack && previous) {
                    this.commitTrackSource(previous, current, task);
                    rollback = 'restored';
                } else if (previous) {
                    this.loadTrackSource(previous, task.seekPosition ?? position);
                    this.audioController.pause();
                    store.set(playbackSourceAtom, null);
                    store.set(playerStateAtom, PlayerState.Paused);
                    rollback = 'paused';
                } else {
                    this.audioController.clearSource();
                    this.activeSource = null;
                    store.set(playbackSourceAtom, null);
                    rollback = 'cleared';
                }
            }
            const failure = switchFailureDetail(error);
            if (error instanceof PlaybackStartError && error.kind === 'blocked') {
                return fail('blocked', { rollback });
            }
            if (!replaced) return fail('resolve-failed', { failure });
            if (rollback === 'paused' || rollback === 'cleared')
                return fail('rollback-failed', {
                    rollback,
                    failure,
                    resolvedQuality: previous?.media.quality,
                });
            return fail('start-failed', {
                rollback,
                failure,
                resolvedQuality: previous?.media.quality,
            });
        } finally {
            if (this.playbackTask === task) {
                this.playbackTask = null;
                task.controller.abort();
                store.set(
                    playerStateAtom,
                    this.audioController.playerState === PlayerState.None
                        ? loadingState
                        : this.audioController.playerState,
                );
            }
        }
    }

    async readStreamSpec(signal: AbortSignal): Promise<AudioStreamSpec | null> {
        const source = this.activeSource;
        if (!source || source !== this.announcedSource || source.provider === 'radio') return null;
        if (source.streamSpec !== undefined) return source.streamSpec;
        const spec = await this.audioController.readStreamSpec(signal);
        if (signal.aborted || this.activeSource !== source || this.announcedSource !== source)
            return null;
        source.streamSpec = spec;
        return spec;
    }

    setRepeatMode(mode: RepeatMode): void {
        const prev = store.get(repeatModeAtom);
        if (mode !== prev) this.cancelNextAddress();

        if (mode === RepeatMode.Shuffle && prev !== RepeatMode.Shuffle) {
            this.playQueue.enterShuffle();
        } else if (prev === RepeatMode.Shuffle && mode !== RepeatMode.Shuffle) {
            this.playQueue.exitShuffle();
        }

        store.set(repeatModeAtom, mode);
        syncKV.set('player.repeatMode', mode);
    }

    toggleRepeatMode(): void {
        const current = store.get(repeatModeAtom);
        this.setRepeatMode(REPEAT_MODE_MAP[current].next);
    }

    /** 获取用户歌词偏移（秒） */
    getLyricOffset(): number {
        return this.lyricManager.getUserOffset();
    }

    /** 逐字歌词专用的真实媒体时间（秒），不增加全局 atom 的更新频率。 */
    getPlaybackPosition(): number {
        return this.audioController.currentTime;
    }

    /** 设置用户歌词偏移（秒），正值提前，负值延后 */
    setLyricOffset(offset: number): void {
        this.lyricManager.setUserOffset(offset);
    }

    /** 强制重新加载当前歌曲歌词（关联/取消关联歌词后调用） */
    async refreshLyric(expectedMusic?: IMedia.IMediaBase): Promise<void> {
        const musicItem = store.get(currentMusicAtom);
        if (!musicItem || isRadioMedia(musicItem)) return;
        if (expectedMusic && !isSameMedia(musicItem, expectedMusic)) return;
        await this.lyricManager.refreshLyric(musicItem as IMusic.IMusicItem);
    }

    /** 手动更换或内嵌封面后，立即刷新当前播放曲目的封面显示 */
    updateCurrentMusicArtwork(musicItem: IMedia.IMediaBase, artwork: string, persist = true): void {
        if (!this.isCurrentMusic(musicItem)) return;
        const current = store.get(currentMusicAtom);
        if (!current) return;
        const savedRaw = syncKV.get('player.currentMusic');
        const raw = savedRaw && isSameMedia(savedRaw, current) ? savedRaw : current;
        const next = { ...raw, artwork } as IMusic.IMusicItem;
        if (persist) {
            this.setCurrentMusic(next, false);
        } else {
            // 仅更新内存展示态，避免把音乐服务器封面的 base64 data URL 写入 localStorage
            store.set(currentMusicAtom, musicItemToSlim(next));
        }
    }

    /** 本地音乐标签写入后，同步当前播放器的标题、音乐人与专辑显示。 */
    updateCurrentMusicTags(
        musicItem: IMedia.IMediaBase,
        tags: Partial<Pick<IMusic.IMusicItem, 'title' | 'artist' | 'album' | 'year'>>,
    ): void {
        if (!this.isCurrentMusic(musicItem)) return;
        const current = store.get(currentMusicAtom);
        if (!current) return;
        const savedRaw = syncKV.get('player.currentMusic');
        const raw = savedRaw && isSameMedia(savedRaw, current) ? savedRaw : current;
        this.setCurrentMusic({ ...raw, ...tags } as IMusic.IMusicItem, false);
    }

    async setAudioOutputDevice(deviceId?: string): Promise<void> {
        await this.audioController.setSinkId(deviceId ?? '');
    }

    /** 清空当前播放状态 */
    clearPlayback(): void {
        this.playbackActionId++;
        this.cancelPlaybackTask();
        this.audioController.reset();
        this.lyricManager.reset();
        this.activeSource = null;
        this.announcedSource = null;
        this.historyPending = false;
        store.set(currentMusicAtom, null);
        store.set(playerStateAtom, PlayerState.None);
        store.set(playbackSourceAtom, null);
        store.set(trackQualityOverrideAtom, null);
        this.resetProgress();
        syncKV.remove('player.currentMusic');
    }

    // ─── 事件绑定 ───

    private bindAudioEvents(): void {
        this.audioController.on('stateChange', (state) => {
            store.set(playerStateAtom, state);
            if (state === PlayerState.Paused) {
                syncKV.set('player.currentProgress', store.get(progressAtom).currentTime);
            }
        });

        this.audioController.on('progressed', () => {
            this.consecutiveErrors = 0;
            logPlayback('playback-progress-confirmed', {
                actionId: this.playbackActionId,
                provider: this.activeSource?.provider,
            });
        });

        this.audioController.on('timeUpdate', (progress) => {
            store.set(progressAtom, progress);
            this.lyricManager.updatePosition(progress.currentTime);
            this.maybePrepareNextAddress(progress);

            // 每 10 秒写一次 localStorage，最大丢失 10 秒进度
            const now = Date.now();
            if (now - this.lastProgressWriteTime >= this.PROGRESS_WRITE_INTERVAL) {
                syncKV.set('player.currentProgress', progress.currentTime);
                this.lastProgressWriteTime = now;
            }
        });

        this.audioController.on('ended', async () => {
            const autoAdvanceAt = performance.now();
            this.resetProgress();
            if (isRadioMedia(store.get(currentMusicAtom))) {
                store.set(playerStateAtom, PlayerState.Paused);
                return;
            }
            const repeatMode = store.get(repeatModeAtom);
            if (repeatMode === RepeatMode.Loop) {
                // 自然播完 + 单曲循环 → 重播
                await this.playIndex(this.playQueue.getCurrentIndex(), {
                    restartOnSameMedia: true,
                });
            } else {
                // 自然播完 → 下一首（不用 skipToNext，因为它是手动操作语义）
                await this.playIndex(this.playQueue.getNextIndex(), { autoAdvanceAt });
            }
        });

        this.audioController.on('error', (reason, detail) => {
            logPlayback(
                'audio-error-received',
                { reason, error: summarizePlaybackError(detail) },
                LogLevel.Error,
            );
            // 起播/恢复任务自身等待媒体结果；这里只接管已交付的线路。
            const music = store.get(currentMusicAtom);
            const pending = this.playbackTask;
            if ((pending && !pending.watchingPreviousSource) || !this.activeSource || !music)
                return;
            const source = this.activeSource;
            const task = this.beginPlaybackTask(pending?.deadline);
            const error = new PlaybackStartError('media', detail);
            this.playTrack(task, music, {
                resumeAt: pending?.seekPosition ?? store.get(progressAtom).currentTime,
                failure: { error, source },
            }).catch((err) => {
                logPlayback(
                    'error-handler-failed',
                    { error: summarizePlaybackError(err) },
                    LogLevel.Error,
                );
            });
        });

        this.audioController.on('volumeChange', (volume) => {
            store.set(volumeAtom, volume);
            syncKV.set('player.volume', volume);
        });

        this.audioController.on('speedChange', (speed) => {
            if (isRadioMedia(store.get(currentMusicAtom))) return;
            store.set(speedAtom, speed);
            syncKV.set('player.speed', speed);
        });
    }

    private bindAppSyncCommands(): void {
        appSync.onCommand('play/pause', () => this.togglePlayPause());
        appSync.onCommand('skip-next', () => this.skipToNext());
        appSync.onCommand('skip-previous', () => this.skipToPrev());
        appSync.onCommand('volume-up', () =>
            this.setVolume(Math.min(1, store.get(volumeAtom) + 0.05)),
        );
        appSync.onCommand('volume-down', () =>
            this.setVolume(Math.max(0, store.get(volumeAtom) - 0.05)),
        );
        appSync.onCommand('set-repeat-mode', (mode) => this.setRepeatMode(mode));
        appSync.onCommand('like/dislike', () => {
            const music = store.get(currentMusicAtom);
            if (!music) return;
            if (isRadioMedia(music)) {
                void toggleRadioFavorite(music, () => this.getPlayableMusicItem(music));
            } else if (musicSheet.isFavoriteMusic(music)) {
                musicSheet.removeMusicFromFavorite(music);
            } else {
                musicSheet.addMusicToFavorite(music);
            }
        });
    }

    private bindMediaSession(): void {
        const platform = globalThis.globalContext?.platform;
        if (platform === 'linux' || platform === 'darwin') {
            this.bindNativeMediaSession();
            return;
        }
        const session = navigator.mediaSession;
        if (typeof session?.setActionHandler !== 'function') return;

        const actions: Array<[MediaSessionAction, () => unknown]> = [
            ['nexttrack', () => this.skipToNext()],
            ['previoustrack', () => this.skipToPrev()],
            ['play', () => this.resume()],
            ['pause', () => this.pause()],
        ];
        for (const [action, handler] of actions) {
            try {
                session.setActionHandler(action, handler);
            } catch {
                // 部分 WebView 只支持部分媒体键，不影响播放器初始化。
            }
        }
    }

    private bindNativeMediaSession(): void {
        void tauriListen<{ action: string; position?: number }>(
            'desktop-media-command',
            (event) => {
                switch (event.action) {
                    case 'play':
                        this.resume();
                        break;
                    case 'pause':
                        this.pause();
                        break;
                    case 'toggle':
                        this.togglePlayPause();
                        break;
                    case 'next':
                        void this.skipToNext();
                        break;
                    case 'previous':
                        void this.skipToPrev();
                        break;
                    case 'seek':
                        if (typeof event.position === 'number' && Number.isFinite(event.position)) {
                            this.seekTo(Math.max(0, event.position));
                        }
                        break;
                }
            },
        );
        const publish = throttle(() => {
            const music = store.get(currentMusicAtom);
            const state = store.get(playerStateAtom);
            const progress = store.get(progressAtom);
            void tauriInvoke('desktop_media_update', {
                state: {
                    title: music?.title,
                    artist: music?.artist,
                    album: music?.album,
                    duration: Number.isFinite(progress.duration) ? progress.duration : null,
                    position: progress.currentTime,
                    status: !music
                        ? 'stopped'
                        : state === PlayerState.Playing
                          ? 'playing'
                          : 'paused',
                },
            }).catch(() => {});
        }, 1000);
        store.sub(currentMusicAtom, publish);
        store.sub(playerStateAtom, publish);
        store.sub(progressAtom, publish);
        publish();
    }

    // ─── 错误处理 ───

    private beginPlaybackTask(deadline?: number): PlaybackTask {
        this.cancelPlaybackTask();
        const startedAt = performance.now();
        const controller = new AbortController();
        const sourceCommitToken = ++this.sourceCommitToken;
        const defaultSourceHash = pluginManager.getActiveSourceHash();
        return (this.playbackTask = {
            id: ++this.playbackActionId,
            startedAt,
            deadline: deadline ?? startedAt + PLAYBACK_BUDGET_MS,
            controller,
            signal: controller.signal,
            defaultSourceHash,
            defaultSourceRevision: pluginManager.getSourceSelectionRevision(),
            sourceCommitToken,
        });
    }

    private cancelPlaybackTask(): void {
        this.cancelNextAddress();
        this.cancelPendingSourceCommit();
        const task = this.playbackTask;
        this.playbackTask = null;
        task?.controller.abort();
        this.restoreController?.abort();
        this.restoreController = null;
    }

    private cancelPendingSourceCommit(): void {
        const pending = this.pendingSourceCommit;
        this.pendingSourceCommit = null;
        pending?.controller.abort();
    }

    private isPlaybackTaskActive(task: PlaybackTask, music: IMusicItemSlim): boolean {
        return this.playbackTask === task && !task.signal.aborted && this.isCurrentMusic(music);
    }

    private getRequestedQuality(): IMusic.IQualityKey {
        return store.get(trackQualityOverrideAtom) ?? this.getDefaultQuality();
    }

    private getDefaultQuality(): IMusic.IQualityKey {
        const preferred = appConfig.getConfigByKey('playMusic.defaultQuality');
        return preferred && QUALITY_KEYS.includes(preferred) ? preferred : 'standard';
    }

    private cancelNextAddress(): void {
        const attempt = this.nextAddress;
        this.nextAddress = null;
        if (!attempt) return;
        attempt.controller.abort();
        attempt.ready?.media.releaseLocalCache?.();
        attempt.ready = undefined;
    }

    private takeReadyNextAddress(
        queue: readonly IMusicItemSlim[],
        index: number,
    ): TrackSource | undefined {
        const attempt = this.nextAddress;
        if (
            !attempt?.ready ||
            attempt.queue !== queue ||
            attempt.fromIndex !== this.playQueue.getCurrentIndex() ||
            attempt.targetIndex !== index ||
            attempt.quality !== this.getDefaultQuality() ||
            attempt.fallbackOrder !== this.getQualityFallbackOrder() ||
            performance.now() > attempt.expiresAt
        )
            return undefined;
        const ready = attempt.ready;
        attempt.ready = undefined;
        this.nextAddress = null;
        // 若仍在后台补全整首 Blob，立即中止下载；已完成的 Blob 归属权转移给本次播放
        attempt.controller.abort();
        return ready;
    }

    private preloadNextArtwork(artwork: string | null | undefined, signal: AbortSignal): void {
        if (!artwork || signal.aborted) return;
        if (isSubsonicCoverRef(artwork)) {
            void resolveSubsonicArtwork(artwork, { size: 512, signal });
            return;
        }
        if (typeof Image === 'function' && /^https?:\/\//i.test(artwork)) {
            const img = new Image();
            const onAbort = () => {
                img.src = '';
            };
            signal.addEventListener('abort', onAbort, { once: true });
            img.onload = img.onerror = () => signal.removeEventListener('abort', onAbort);
            img.src = artwork;
        }
    }

    private buildMediaHeaders(source: IResolvedMediaSource): Record<string, string> | undefined {
        const headers: Record<string, string> = {};
        if (source.headers) Object.assign(headers, source.headers);
        if (source.userAgent) headers['User-Agent'] = source.userAgent;
        return Object.keys(headers).length > 0 ? headers : undefined;
    }

    private isHlsMediaUrl(source: IResolvedMediaSource): boolean {
        const url = source.url ?? '';
        const format = (source as { format?: string }).format;
        return format === 'hls' || /\.m3u8(?:$|[?#])/i.test(url);
    }

    private async preloadFullAudioBlob(
        source: TrackSource,
        parentSignal: AbortSignal,
    ): Promise<{
        blobUrl: string;
        releaseLocalCache: () => void;
        streamSpec: AudioStreamSpec | null;
    } | null> {
        const rawUrl = source.media.url;
        if (
            !rawUrl ||
            parentSignal.aborted ||
            typeof fetch !== 'function' ||
            typeof URL?.createObjectURL !== 'function' ||
            typeof Blob !== 'function' ||
            rawUrl.startsWith('blob:') ||
            rawUrl.startsWith('data:') ||
            this.isHlsMediaUrl(source.media)
        )
            return null;

        let targetUrl = rawUrl;
        const headers = this.buildMediaHeaders(source.media);
        if (
            typeof requestForwarder.isProxyRequired === 'function' &&
            requestForwarder.isProxyRequired(rawUrl)
        ) {
            if (typeof requestForwarder.isReady !== 'function' || !requestForwarder.isReady())
                return null;
            targetUrl = requestForwarder.buildProxyUrl(rawUrl, headers);
        }

        const controller = new AbortController();
        const onParentAbort = () => controller.abort();
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
        const timer = setTimeout(() => controller.abort(), PRELOAD_AUDIO_TIMEOUT_MS);

        try {
            const response = await fetch(targetUrl, {
                method: 'GET',
                signal: controller.signal,
            });
            if (!response.ok || controller.signal.aborted) return null;

            const contentType = (response.headers?.get('content-type') ?? '').toLowerCase();
            if (
                contentType.includes('text/html') ||
                contentType.includes('application/json') ||
                contentType.includes('mpegurl')
            )
                return null;

            const contentLengthRaw = response.headers?.get('content-length');
            const contentLength = contentLengthRaw ? Number(contentLengthRaw) : NaN;
            if (Number.isFinite(contentLength) && contentLength > PRELOAD_AUDIO_MAX_BYTES)
                return null;

            let blob: Blob;
            const reader = response.body?.getReader?.();
            if (reader) {
                const chunks: BlobPart[] = [];
                let received = 0;
                try {
                    while (!controller.signal.aborted) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (!value?.byteLength) continue;
                        received += value.byteLength;
                        if (received > PRELOAD_AUDIO_MAX_BYTES) {
                            void reader.cancel().catch(() => {});
                            return null;
                        }
                        chunks.push(
                            value.buffer.slice(
                                value.byteOffset,
                                value.byteOffset + value.byteLength,
                            ) as ArrayBuffer,
                        );
                    }
                } catch {
                    void reader.cancel().catch(() => {});
                    return null;
                }
                if (controller.signal.aborted || received === 0) return null;
                const mime =
                    contentType.startsWith('audio/') || contentType.startsWith('video/mp4')
                        ? contentType.split(';')[0].trim()
                        : undefined;
                blob = new Blob(chunks, mime ? { type: mime } : undefined);
            } else {
                const fetched = await response.blob();
                if (
                    controller.signal.aborted ||
                    fetched.size === 0 ||
                    fetched.size > PRELOAD_AUDIO_MAX_BYTES
                )
                    return null;
                blob = fetched;
            }

            let streamSpec: AudioStreamSpec | null = null;
            try {
                const head = await blob.slice(0, STREAM_SPEC_HEADER_BYTES).arrayBuffer();
                streamSpec = parseAudioStreamSpec(new Uint8Array(head));
            } catch {
                streamSpec = null;
            }

            if (parentSignal.aborted) return null;
            const blobUrl = URL.createObjectURL(blob);
            let released = false;
            const releaseLocalCache = () => {
                if (released) return;
                released = true;
                URL.revokeObjectURL(blobUrl);
            };
            return { blobUrl, releaseLocalCache, streamSpec };
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
            parentSignal.removeEventListener('abort', onParentAbort);
        }
    }

    private attachFullAudioPreload(attempt: NextAddressAttempt, source: TrackSource): void {
        void this.preloadFullAudioBlob(source, attempt.controller.signal).then((preloaded) => {
            if (!preloaded) return;
            if (this.nextAddress !== attempt || attempt.controller.signal.aborted) {
                preloaded.releaseLocalCache();
                return;
            }
            attempt.ready = {
                ...source,
                media: {
                    ...source.media,
                    url: preloaded.blobUrl,
                    releaseLocalCache: preloaded.releaseLocalCache,
                },
                streamSpec: preloaded.streamSpec ?? source.streamSpec,
                prefetchedAddress: true,
            };
            attempt.expiresAt = Infinity;
        });
    }

    private maybePrepareNextAddress({
        currentTime,
        duration,
    }: {
        currentTime: number;
        duration: number;
    }): void {
        if (
            this.nextAddress ||
            this.playbackTask ||
            store.get(repeatModeAtom) === RepeatMode.Loop ||
            this.audioController.playerState !== PlayerState.Playing ||
            !this.activeSource ||
            this.activeSource !== this.announcedSource ||
            isRadioMedia(store.get(currentMusicAtom)) ||
            !Number.isFinite(currentTime) ||
            currentTime < 0 ||
            (Number.isFinite(duration) && currentTime >= duration)
        )
            return;
        const shouldPrepare =
            currentTime >= NEXT_PRELOAD_START_SECONDS ||
            (Number.isFinite(duration) && duration - currentTime <= NEXT_ADDRESS_LEAD_SECONDS);
        if (!shouldPrepare) return;
        const queue = this.playQueue.queue;
        const fromIndex = this.playQueue.getCurrentIndex();
        const targetIndex = this.playQueue.getNextIndex();
        const track = queue[targetIndex];
        if (
            fromIndex < 0 ||
            !track ||
            isSameMedia(queue[fromIndex], track) ||
            track.platform === LOCAL_PLUGIN_NAME ||
            isRadioMedia(track) ||
            downloadManager.isDownloaded(track)
        )
            return;

        const subsonicAccountId = parseSubsonicPlatform(track.platform);
        const plugin = subsonicAccountId ? undefined : this.getPreferredPlugin(track.platform);
        if (!subsonicAccountId && (!plugin || plugin.platform === LOCAL_PLUGIN_NAME)) return;

        const attempt: NextAddressAttempt = {
            queue,
            fromIndex,
            targetIndex,
            quality: this.getDefaultQuality(),
            fallbackOrder: this.getQualityFallbackOrder(),
            expiresAt: subsonicAccountId ? Infinity : performance.now() + NEXT_ADDRESS_MAX_AGE_MS,
            controller: new AbortController(),
        };
        this.nextAddress = attempt;
        const window = {
            deadline: performance.now() + NEXT_ADDRESS_BUDGET_MS,
            signal: attempt.controller.signal,
        };

        if (subsonicAccountId) {
            void withinPlaybackWindow(window, NEXT_ADDRESS_BUDGET_MS, async (stage) => {
                const music = await this.getPlayableMusicItem(track);
                throwIfLxCancelled(stage.signal);
                this.preloadNextArtwork(music.artwork, stage.signal);
                void this.lyricManager.prefetchLyric?.(music);
                const url = await subsonic.streamUrl(subsonicAccountId, String(music.id));
                throwIfLxCancelled(stage.signal);
                return {
                    media: { url, quality: attempt.quality },
                    music,
                    provider: 'subsonic' as const,
                    requestedQuality: attempt.quality,
                };
            }).then(
                (source) => {
                    if (
                        this.nextAddress === attempt &&
                        !attempt.controller.signal.aborted &&
                        source.provider === 'subsonic' &&
                        isSameMedia(source.music, track)
                    ) {
                        const ready: TrackSource = { ...source, prefetchedAddress: true };
                        attempt.ready = ready;
                        this.attachFullAudioPreload(attempt, ready);
                    }
                },
                () => {},
            );
            return;
        }

        // 在线洛雪歌曲：先取地址、封面与歌词，随后后台预下载整首音频到 Blob；不调用账号或跨平台兜底。
        void withinPlaybackWindow(window, NEXT_ADDRESS_BUDGET_MS, async (stage) => {
            const music = await this.getPlayableMusicItem(track);
            throwIfLxCancelled(stage.signal);
            this.preloadNextArtwork(music.artwork, stage.signal);
            void this.lyricManager.prefetchLyric?.(music);
            return this.resolvePluginSource(music, attempt.quality, plugin!.hash, stage, {
                exactSource: true,
                retryTransient: false,
            });
        }).then(
            (source) => {
                if (
                    this.nextAddress === attempt &&
                    !attempt.controller.signal.aborted &&
                    source.hash === plugin!.hash &&
                    isSameMedia(source.music, track)
                ) {
                    const ready: TrackSource = { ...source, prefetchedAddress: true };
                    attempt.ready = ready;
                    this.attachFullAudioPreload(attempt, ready);
                }
            },
            () => {},
        );
    }

    private async playTrack(
        task: PlaybackTask,
        track: IMusicItemSlim,
        options: {
            resumeAt: number;
            reuse?: TrackSource | null;
            restart?: boolean;
            prefetched?: TrackSource;
            failure?: { error: PlaybackStartError; source: TrackSource };
        },
    ): Promise<void> {
        const requestedQuality =
            options.reuse?.requestedQuality ??
            options.failure?.source.requestedQuality ??
            this.getRequestedQuality();
        const isLive = isRadioMedia(track);
        if (!options.failure && !isLive && track.platform !== LOCAL_PLUGIN_NAME) {
            // 普通在线歌曲固定 90 秒总窗口；后续 source group 只能在此窗口内切换。
            task.deadline = task.startedAt + SOURCE_RECOVERY_BUDGET_MS;
        }
        const failedHashes = new Set<string>();
        let rawMusic: Promise<IMusic.IMusicItem> | undefined;
        let originalMusic = this.playQueue.getRawItem(track) ?? (track as IMusic.IMusicItem);
        const loadTrack = () =>
            (rawMusic ??= withinPlaybackWindow(task, 1_500, () => this.getPlayableMusicItem(track))
                .catch(() => originalMusic)
                .then((music) => (originalMusic = music)));
        let initialHash = options.reuse?.hash ?? options.failure?.source.hash;
        const canTry = (hash: string) => hash !== initialHash && !failedHashes.has(hash);
        if (!options.reuse) store.set(playerStateAtom, PlayerState.Buffering);

        // 本地 WMA 首播转码使用独立预算，不占在线音源的 8s / 12s；
        // 失败时给出明确原因并停止，不退回在线同名音源。
        const wma =
            !options.reuse && !options.failure && !isLive
                ? await this.prepareLocalWmaTrack(track, task, loadTrack)
                : ({ state: 'skip' } as const);
        const preparedWma = wma.state === 'ready' ? wma.source : null;
        if (!this.isPlaybackTaskActive(task, track) || wma.state === 'cancelled') {
            preparedWma?.media.releaseLocalCache?.();
            options.prefetched?.media.releaseLocalCache?.();
            return;
        }
        if (wma.state === 'failed') {
            options.prefetched?.media.releaseLocalCache?.();
            this.playbackTask = null;
            task.controller.abort();
            this.finishPlaybackFailure(task, track, {
                status: 'failed',
                error: wma.error,
            });
            return;
        }
        const isWma =
            !!preparedWma ||
            options.reuse?.provider === 'local-wma' ||
            options.failure?.source.provider === 'local-wma';
        // 普通歌曲固定换源恢复，不再读取旧版播放失败偏好；电台和本地 WMA 保留独立处理。
        const shouldRecover =
            !isLive &&
            !isWma &&
            track.platform !== LOCAL_PLUGIN_NAME &&
            options.reuse?.provider !== 'downloaded' &&
            options.failure?.source.provider !== 'downloaded';
        let preparedSourceHandedOff = false;
        let prefetchedHandedOff = false;
        if (preparedWma) {
            // 转码耗时不计入起播预算，转码完成后重新给媒体起播留足时间。
            task.deadline = performance.now() + PLAYBACK_BUDGET_MS;
        }

        const result = await runPlaybackRecovery<TrackSource>({
            window: task,
            primary: options.failure
                ? undefined
                : async (stage) => {
                      if (preparedWma) return preparedWma;
                      if (options.reuse) return options.reuse;
                      const music = await loadTrack();
                      return this.resolveTrackSource(music, requestedQuality, stage, {
                          prefetched: options.prefetched,
                          onPluginAttempt: (hash) => {
                              initialHash = hash;
                          },
                      });
                  },
            failure: options.failure,
            alternativeGroups: shouldRecover
                ? async (stage) => {
                      if (this.activeSource?.provider === 'downloaded') return [];
                      const music = await loadTrack();
                      throwIfLxCancelled(stage.signal);
                      return this.alternativeSourceGroups(
                          music,
                          task,
                          canTry,
                          initialHash,
                          requestedQuality,
                      );
                  }
                : undefined,
            primarySourceGroupKey: shouldRecover
                ? (pluginManager.getPluginByHash(initialHash ?? '')?.sourceHash ??
                  pluginManager.getActiveSourceHash())
                : undefined,
            sourceGroupBudgetMs: SOURCE_GROUP_BUDGET_MS,
            refresh: shouldRecover
                ? (source, stage) => this.refreshTrackSource(source, stage, task.id)
                : undefined,
            retryNetwork:
                shouldRecover && track.platform !== LOCAL_PLUGIN_NAME
                    ? async (source, stage) => {
                          // 已交付的网络线路只重载，不因热点掉线换平台或降低音质。
                          if (source) return source;
                          const music = await loadTrack();
                          throwIfLxCancelled(stage.signal);
                          if (!initialHash) return null;
                          return this.resolvePluginSource(
                              music,
                              requestedQuality,
                              initialHash,
                              stage,
                              {
                                  exactSource: true,
                                  fixedQuality: true,
                                  retryTransient: false,
                              },
                          );
                      }
                    : undefined,
            canRetryNetwork: (source) => source?.provider !== 'downloaded',
            onNetworkRetry: (attempt) => {
                store.set(playerStateAtom, PlayerState.Buffering);
                logPlayback('network-retry', {
                    actionId: task.id,
                    attempt,
                    remainingMs: playbackTimeLeft(task),
                });
            },
            canUse: (source) => !source.hash || canTry(source.hash),
            onYieldPrimary: () => this.activeSource ?? undefined,
            onFailure: (error, source) => {
                if (source?.hash) failedHashes.add(source.hash);
                if (source && source === this.activeSource) this.audioController.clearSource();
                if (shouldRecover) store.set(playerStateAtom, PlayerState.Buffering);
                logPlayback(
                    'playback-attempt-failed',
                    {
                        actionId: task.id,
                        elapsedMs: Math.round(performance.now() - task.startedAt),
                        remainingMs: playbackTimeLeft(task),
                        provider: source?.provider,
                        hash: source?.hash,
                        failure:
                            error instanceof PlaybackStartError
                                ? { code: error.kind, media: summarizePlaybackError(error.issue) }
                                : describeLxFailure(error),
                    },
                    LogLevel.Warn,
                );
            },
            play: (source, stage) => {
                logPlayback('track-source-attempt', {
                    actionId: task.id,
                    provider: source.provider,
                    hash: source.hash,
                    sourceHash: source.sourceHash,
                    alternate: source.alternate === true,
                    elapsedMs: Math.round(performance.now() - task.startedAt),
                });
                if (source === options.reuse && this.audioController.hasSource) {
                    if (options.restart && !isLive)
                        this.audioController.seekTo(task.seekPosition ?? 0);
                    return this.audioController.playUntilProgress(stage.signal);
                }
                throwIfLxCancelled(stage.signal);
                if (source === preparedWma) preparedSourceHandedOff = true;
                if (source === options.prefetched) prefetchedHandedOff = true;
                return this.startTrackSource(
                    source,
                    task.seekPosition ?? options.resumeAt,
                    stage.signal,
                );
            },
        }).finally(() => {
            if (!preparedSourceHandedOff) preparedWma?.media.releaseLocalCache?.();
            if (!prefetchedHandedOff) options.prefetched?.media.releaseLocalCache?.();
        });

        if (!this.isPlaybackTaskActive(task, track) || result.status === 'cancelled') return;
        this.playbackTask = null;
        task.controller.abort();
        if (result.status === 'playing') {
            result.source.requestedQuality = requestedQuality;
            this.commitTrackSource(result.source, track, task);
            this.persistSuccessfulSourceGroup(result.source, track, task);
            if (!this.historyPending && (options.reuse || options.failure)) return;
            const music = isSameMedia(result.source.music, track)
                ? result.source.music
                : originalMusic;
            this.setCurrentMusic(music, !options.reuse && !options.failure);
            this.hydrateSubsonicArtwork(music);
            if (this.historyPending) {
                this.historyPending = false;
                void addToRecentlyPlayed(music).catch(() => {});
                void this.enrichMusicInfo(music, true).catch(() => {});
            }
            return;
        }

        if (result.status === 'blocked') {
            logPlayback('playback-autoplay-blocked', { actionId: task.id });
            store.set(playerStateAtom, PlayerState.Paused);
            showToast(i18n.t('playback.autoplay_blocked'), { type: 'warn' });
            return;
        }
        this.finishPlaybackFailure(
            task,
            track,
            isWma ? { status: 'failed', error: new WmaPlaybackError(WmaCode.Io) } : result,
        );
    }

    private async startTrackSource(
        source: TrackSource,
        position: number,
        signal: AbortSignal,
    ): Promise<void> {
        throwIfLxCancelled(signal);
        this.loadTrackSource(source, position);
        store.set(playerStateAtom, PlayerState.Buffering);
        return this.audioController.playUntilProgress(signal);
    }

    private loadTrackSource(source: TrackSource, position: number): void {
        this.activeSource = source;
        this.audioController.setTrackSource(source.media, source.music);
        this.audioController.setSpeed(isRadioMedia(source.music) ? 1 : store.get(speedAtom));
        if (position > 0 && !isRadioMedia(source.music)) this.audioController.seekTo(position);
    }

    private commitTrackSource(
        source: TrackSource,
        track: IMusicItemSlim,
        task: PlaybackTask,
    ): void {
        const previous = this.announcedSource;
        const sourceChanged =
            !previous ||
            previous.provider !== source.provider ||
            previous.hash !== source.hash ||
            !isSameMedia(previous.music, source.music);
        this.announcedSource = source;
        this.markPlaybackSource(source, track.platform, sourceChanged);
        logPlayback('track-playing', {
            actionId: task.id,
            provider: source.provider,
            hash: source.hash,
            alternate: source.alternate === true,
            requestedQuality: source.requestedQuality,
            quality: source.media.quality,
            elapsedMs: Math.round(performance.now() - task.startedAt),
            autoAdvanceMs:
                task.autoAdvanceAt === undefined
                    ? undefined
                    : Math.round(performance.now() - task.autoAdvanceAt),
            ...(task.autoAdvanceAt === undefined
                ? {}
                : { prefetchedAddress: source.prefetchedAddress === true }),
        });
    }

    /** 起播和进度确认已经完成后，才把成功脚本包设为默认；保存失败不影响当前音频。 */
    private persistSuccessfulSourceGroup(
        source: TrackSource,
        track: IMusicItemSlim,
        task: PlaybackTask,
    ): void {
        if (source.provider !== 'plugin' || !source.sourceHash) return;
        if (
            this.playbackActionId !== task.id ||
            !this.isCurrentMusic(track) ||
            pluginManager.getActiveSourceHash() !== task.defaultSourceHash ||
            pluginManager.getSourceSelectionRevision() !== task.defaultSourceRevision ||
            this.sourceCommitToken !== task.sourceCommitToken
        ) {
            logPlayback('source-default-save-skipped', {
                actionId: task.id,
                sourceHash: source.sourceHash,
                stage: 'default-save',
                reason: 'selection-changed',
            });
            return;
        }
        logPlayback('source-default-save-start', {
            actionId: task.id,
            sourceHash: source.sourceHash,
            stage: 'default-save',
        });
        // 播放恢复结束会 abort 原 task；默认源提交使用独立取消信号。
        this.cancelPendingSourceCommit();
        const controller = new AbortController();
        this.pendingSourceCommit = { task, controller };
        const isCurrent = () =>
            !controller.signal.aborted &&
            this.playbackActionId === task.id &&
            this.sourceCommitToken === task.sourceCommitToken &&
            this.isCurrentMusic(track) &&
            pluginManager.getActiveSourceHash() === task.defaultSourceHash &&
            pluginManager.getSourceSelectionRevision() === task.defaultSourceRevision;
        void pluginManager
            .activateSourceGroup(
                {
                    sourceHash: source.sourceHash,
                    expectedActiveSourceHash: task.defaultSourceHash,
                    expectedSelectionEpoch: task.defaultSourceRevision,
                },
                { signal: controller.signal, guard: isCurrent },
            )
            .then(() => {
                logPlayback('source-default-save-success', {
                    actionId: task.id,
                    sourceHash: source.sourceHash,
                    stage: 'default-save',
                });
            })
            .catch((error) => {
                logPlayback(
                    'source-default-save-failed',
                    {
                        actionId: task.id,
                        sourceHash: source.sourceHash,
                        stage: 'default-save',
                        failure: describeLxFailure(error),
                    },
                    LogLevel.Warn,
                );
            })
            .finally(() => {
                if (this.pendingSourceCommit?.controller === controller)
                    this.pendingSourceCommit = null;
            });
    }

    private finishPlaybackFailure(
        task: PlaybackTask,
        track: IMusicItemSlim,
        result: PlaybackRecoveryResult<TrackSource>,
    ): void {
        const stage = this.activeSource ? 'media' : 'resolve';
        this.activeSource = null;
        this.audioController.clearSource();
        store.set(playbackSourceAtom, null);
        store.set(playerStateAtom, PlayerState.Paused);
        if (isRadioMedia(track)) {
            showToast(i18n.t('radio.play_failed'), { type: 'warn' });
            return;
        }
        if (result.status === 'network-failed') {
            logPlayback(
                'network-retry-exhausted',
                { actionId: task.id, elapsedMs: Math.round(performance.now() - task.startedAt) },
                LogLevel.Warn,
            );
            showToast(i18n.t('playback.network_retry_failed'), { type: 'warn' });
            return;
        }
        // 本地 WMA 失败有确定原因（编码不支持、受保护、读取失败等），
        // 直接展示具体原因，不当作可换源的在线音源处理。
        if (result.status === 'failed' && isWmaPlaybackError(result.error)) {
            const wma = result.error;
            this.consecutiveErrors = 0;
            logPlayback(
                'wma-playback-blocked',
                { actionId: task.id, code: wma.code, stage },
                LogLevel.Warn,
            );
            showToast(
                i18n.t('local_music.wma_play_failed', {
                    reason: i18n.t(wmaErrorMessageKey(wma.code)),
                }) as string,
                { type: 'warn' },
            );
            return;
        }
        this.consecutiveErrors = Math.min(this.consecutiveErrors + 1, this.MAX_CONSECUTIVE_ERRORS);
        const limitReached = this.consecutiveErrors === this.MAX_CONSECUTIVE_ERRORS;
        const timedOut =
            result.status === 'timeout' ||
            (result.status === 'failed' &&
                ((result.error instanceof PlaybackStartError && result.error.kind === 'timeout') ||
                    describeLxFailure(result.error).code === 'timeout'));
        const skip = this.playQueue.queue.length > 1 && !limitReached;
        logPlayback(
            skip ? 'error-skip-next' : 'error-stop',
            {
                actionId: task.id,
                limitReached,
                consecutiveErrors: this.consecutiveErrors,
                stage,
                timedOut,
                elapsedMs: Math.round(performance.now() - task.startedAt),
            },
            LogLevel.Warn,
        );
        if (skip) {
            void this.skipToNext();
        } else {
            showToast(i18n.t(timedOut ? 'playback.start_timeout' : 'playback.source_unavailable'), {
                type: 'warn',
            });
        }
    }

    private alternativeSourceGroups(
        music: IMusic.IMusicItem,
        task: PlaybackTask,
        canTry: (hash: string) => boolean,
        primaryHash?: string,
        requestedQuality: IMusic.IQualityKey = this.getRequestedQuality(),
    ): PlaybackSourceGroup<TrackSource>[] {
        const original = pluginManager.getPluginByPlatform(music.platform);
        const sameCatalog = (plugin: IPlugin.IPluginDelegate) =>
            canReuseMusicId(music.platform, plugin, original);
        const candidates = pluginManager
            .getSortedSupportedPlugin('getMediaSource', false)
            .filter(
                (plugin) =>
                    plugin.platform !== LOCAL_PLUGIN_NAME &&
                    canTry(plugin.hash) &&
                    (sameCatalog(plugin) ||
                        (plugin.supportedMethod.includes('search') &&
                            (!plugin.supportedSearchType ||
                                plugin.supportedSearchType.includes('music')))),
            )
            .sort((left, right) => Number(sameCatalog(right)) - Number(sameCatalog(left)));
        const primarySourceHash =
            pluginManager.getPluginByHash(primaryHash ?? '')?.sourceHash ??
            pluginManager.getActiveSourceHash();
        const groups = new Map<string, IPlugin.IPluginDelegate[]>();
        for (const plugin of candidates) {
            const sourceHash = plugin.sourceHash ?? plugin.hash;
            const group = groups.get(sourceHash) ?? [];
            group.push(plugin);
            groups.set(sourceHash, group);
        }
        const orderedGroups = [...groups.entries()].sort(([left], [right]) => {
            if (left === primarySourceHash) return -1;
            if (right === primarySourceHash) return 1;
            const leftOrder = Math.min(
                ...groups
                    .get(left)!
                    .map((plugin) => pluginManager.getPluginMeta()[plugin.hash]?.order ?? 999999),
            );
            const rightOrder = Math.min(
                ...groups
                    .get(right)!
                    .map((plugin) => pluginManager.getPluginMeta()[plugin.hash]?.order ?? 999999),
            );
            return leftOrder - rightOrder || left.localeCompare(right);
        });
        // 即使当前脚本没有其它平台，也保留空组作为已消耗的 30 秒锚点。
        if (primarySourceHash && !groups.has(primarySourceHash)) {
            orderedGroups.unshift([primarySourceHash, []]);
        }
        return orderedGroups.map(([sourceHash, plugins]) => ({
            key: sourceHash,
            jobs: plugins.map((plugin) => async (window) => {
                if (!canTry(plugin.hash)) return null;
                const startedAt = performance.now();
                logPlayback('retry-start', {
                    actionId: task.id,
                    hash: plugin.hash,
                    sourceHash,
                    stage: 'resolve',
                    sameCatalog: sameCatalog(plugin),
                    requestedQuality,
                });
                try {
                    const candidate = sameCatalog(plugin)
                        ? music
                        : await findMatchingMusicOnPlugin(
                              music,
                              plugin,
                              Math.min(SOURCE_MATCH_TIMEOUT_MS, playbackTimeLeft(window)),
                              (params) => pluginManager.callPluginMethod(params),
                              window.signal,
                          );
                    throwIfLxCancelled(window.signal);
                    if (!candidate) {
                        logPlayback('retry-no-match', { actionId: task.id, hash: plugin.hash });
                        return null;
                    }
                    const source = await withinPlaybackWindow(
                        window,
                        SOURCE_RECOVERY_ATTEMPT_MS,
                        (stage) =>
                            this.resolvePluginSource(
                                candidate,
                                requestedQuality,
                                plugin.hash,
                                stage,
                                {
                                    exactSource: true,
                                },
                            ),
                    );
                    logPlayback('retry-source-ready', {
                        actionId: task.id,
                        hash: plugin.hash,
                        sourceHash,
                        stage: 'resolve',
                        requestedQuality,
                        resolvedQuality: source.media.quality,
                        elapsedMs: Math.round(performance.now() - startedAt),
                    });
                    return { ...source, alternate: true };
                } catch (error) {
                    if (!window.signal.aborted)
                        logPlayback(
                            'retry-failed',
                            {
                                actionId: task.id,
                                hash: plugin.hash,
                                sourceHash,
                                stage: 'resolve',
                                failure: describeLxFailure(error),
                                elapsedMs: Math.round(performance.now() - startedAt),
                            },
                            LogLevel.Warn,
                        );
                    return null;
                }
            }),
        }));
    }

    /** 手动换源取流：跨平台先按目标目录匹配同一首歌，匹配不到就放弃。 */
    private async resolveManualPluginSource(
        music: IMusic.IMusicItem,
        plugin: IPlugin.IPluginDelegate,
        quality: IMusic.IQualityKey,
        window: PlaybackWindow,
    ): Promise<TrackSource | null> {
        const original = pluginManager.getPluginByPlatform(music.platform);
        const sameCatalog = canReuseMusicId(music.platform, plugin, original);
        let candidate = music;
        if (!sameCatalog) {
            const matched = await findMatchingMusicOnPlugin(
                music,
                plugin,
                Math.min(SOURCE_MATCH_TIMEOUT_MS, playbackTimeLeft(window)),
                (params) => pluginManager.callPluginMethod(params),
                window.signal,
            );
            throwIfLxCancelled(window.signal);
            if (!matched) return null;
            candidate = matched;
        }
        return withinPlaybackWindow(window, SOURCE_RECOVERY_ATTEMPT_MS, (stage) =>
            this.resolvePluginSource(candidate, quality, plugin.hash, stage, {
                exactSource: true,
            }),
        );
    }

    private async refreshTrackSource(
        source: TrackSource,
        window: PlaybackWindow,
        actionId: number,
    ): Promise<TrackSource | null> {
        if (
            source.provider === 'downloaded' ||
            source.provider === 'radio' ||
            source.music.platform === LOCAL_PLUGIN_NAME
        )
            return null;
        logPlayback('retry-refresh-source', {
            actionId,
            provider: source.provider,
            hash: source.hash,
        });
        const quality =
            source.media.quality ?? source.requestedQuality ?? this.getRequestedQuality();
        if (source.provider === 'netease-account') {
            const result = await neteaseAccount.getMusicUrl(String(source.music.id), quality);
            return result?.url ? { ...source, media: { ...source.media, ...result } } : null;
        }
        if (source.provider === 'kugou-concept') {
            const conceptQuality = qualityKeyToConcept(quality);
            const stream = await kugouConcept.resolveStream(source.music, conceptQuality);
            const url = stream.urls[0];
            return url
                ? {
                      ...source,
                      media: {
                          ...source.media,
                          url,
                          quality: conceptQualityToKey(stream.quality),
                      },
                  }
                : null;
        }
        if (!source.hash) return null;
        const refreshed = await this.resolvePluginSource(
            source.music,
            quality,
            source.hash,
            window,
            {
                exactSource: true,
                fixedQuality: true,
            },
        );
        return { ...refreshed, alternate: source.alternate };
    }

    private async getPlayableMusicItem(musicItem: IMusicItemSlim): Promise<IMusic.IMusicItem> {
        const fullItem =
            (await musicSheet
                .getRawMusicItem(musicItem.platform, musicItem.id)
                .catch((): null => null)) ?? this.playQueue.getRawItem(musicItem);

        return fullItem ?? (musicItem as IMusic.IMusicItem);
    }

    /**
     * 记录实际播放来源，供播放栏展示。
     * 自动换源时额外弹出提示，避免用户误以为播放的是原平台歌曲。
     */
    private markPlaybackSource(
        source: TrackSource,
        originalPlatform: string,
        announce: boolean,
    ): void {
        const platform = source.media.sourcePlatform ?? source.music.platform;
        const fallback = originalPlatform !== platform;
        store.set(playbackSourceAtom, {
            platform,
            fallback,
            originalPlatform,
            requestedQuality: source.requestedQuality,
            resolvedQuality: source.media.quality,
            provider: source.provider,
            alternate: source.alternate === true,
            pluginHash: source.provider === 'plugin' ? source.hash : undefined,
            manual: source.manual === true,
        });
        if (!announce) return;
        // 自动换源可能按配置回退到较低档位，提示里明确展示实际降档。
        const requestedQuality = source.requestedQuality;
        const resolvedQuality = source.media.quality;
        const downgradeDescription =
            requestedQuality && resolvedQuality && requestedQuality !== resolvedQuality
                ? (i18n.t('playback.source_quality_downgraded', {
                      requested: i18n.t(`quality.${requestedQuality}`),
                      resolved: i18n.t(`quality.${resolvedQuality}`),
                  }) as string)
                : undefined;
        // 手动换源是用户主动选择，不再弹「已自动切换」的提示。
        if (fallback && !source.manual) {
            showToast(
                i18n.t('playback.source_fallback_toast', {
                    original: originalPlatform,
                    platform,
                }) as string,
                { type: 'warn', duration: 5000, description: downgradeDescription },
            );
        } else if (source.alternate) {
            showToast(i18n.t('playback.source_same_catalog_toast'), {
                description: downgradeDescription,
            });
        }
    }

    /**
     * 向插件请求补充元数据（如本地歌的内嵌封面），成功时更新当前歌曲。
     * 已下载/本地文件曲目优先读取内嵌标签与本地封面，在线结果只补空。
     * 仅当仍是同一首歌时才落地，避免异步结果覆盖后切换的歌曲。
     */
    private async enrichMusicInfo(
        musicItem: IMusic.IMusicItem,
        updateHistory = false,
    ): Promise<void> {
        // 音乐服务器曲目信息已由服务端返回，不走插件 getMusicInfo，避免覆盖已解析封面
        if (parseSubsonicPlatform(musicItem.platform)) return;
        const actionId = this.playbackActionId;
        const localPath = await this.resolveEnrichLocalPath(musicItem);

        const onlineInfoPromise =
            musicItem.platform !== LOCAL_PLUGIN_NAME && musicItem.platform !== KUGOU_CONCEPT_SOURCE
                ? pluginManager
                      .callPluginMethod({
                          platform: musicItem.platform,
                          method: 'getMusicInfo',
                          args: [musicItem],
                      })
                      .catch((): null => null)
                : Promise.resolve(null);

        const localMetaPromise = localPath
            ? this.readLocalAudioMeta(localPath)
            : Promise.resolve(null);

        // 本地插件按 localPath 重新解析内嵌/同目录/手动封面，下载歌曲同样适用
        const localInfoPromise = localPath
            ? pluginManager
                  .callPluginMethod({
                      platform: LOCAL_PLUGIN_NAME,
                      method: 'getMusicInfo',
                      args: [{ ...musicItem, localPath }],
                  })
                  .catch((): null => null)
            : Promise.resolve(null);

        const [onlineInfo, localMeta, localInfo] = await Promise.all([
            onlineInfoPromise,
            localMetaPromise,
            localInfoPromise,
        ]);
        if (actionId !== this.playbackActionId || !this.isCurrentMusic(musicItem)) return;

        const onlinePatch =
            onlineInfo && typeof onlineInfo === 'object' && !Array.isArray(onlineInfo)
                ? (onlineInfo as Partial<IMusic.IMusicItem>)
                : null;
        const enriched = localPath
            ? mergeLocalFirstInfo(musicItem, localMeta, localInfo, onlinePatch)
            : {
                  ...musicItem,
                  ...(onlinePatch ?? {}),
                  platform: musicItem.platform,
                  id: musicItem.id,
              };
        this.setCurrentMusic(enriched, false);
        if (updateHistory && !musicItem.artwork && enriched.artwork) {
            addToRecentlyPlayed(enriched).catch(() => {});
        }
    }

    /** 解析可读的本地文件路径：本地歌曲直接取，下载歌曲回退到下载记录 / mediaMeta */
    private async resolveEnrichLocalPath(musicItem: IMusic.IMusicItem): Promise<string | null> {
        const direct = resolveLocalPathOf(musicItem);
        if (direct) return direct;
        if (musicItem.platform === LOCAL_PLUGIN_NAME) return null;

        const downloaded = downloadManager.isDownloaded({
            platform: musicItem.platform,
            id: String(musicItem.id),
        });
        if (downloaded?.path) return downloaded.path;
        try {
            const meta = await mediaMeta.getMeta(musicItem.platform, String(musicItem.id));
            const path = meta?.downloadData?.path;
            return typeof path === 'string' && path ? path : null;
        } catch {
            return null;
        }
    }

    /** 读取文件内嵌标签；失败时返回 null，由调用方保留已有展示字段 */
    private async readLocalAudioMeta(filePath: string): Promise<ILocalAudioMeta | null> {
        try {
            return (await tauriInvoke<ILocalAudioMeta>('local_parse_meta', { filePath })) ?? null;
        } catch {
            return null;
        }
    }

    /**
     * 本地曲库重扫后刷新播放队列与当前歌曲的展示快照。
     * 持久化快照由 localMusicStore 回写 musicSheetStore，这里负责内存队列与当前歌曲。
     */
    private async refreshLocalLibrarySnapshots(): Promise<void> {
        try {
            await this.playQueue.refreshFromStorage();
        } catch {
            /* 队列重载失败时保留内存快照 */
        }

        const current = store.get(currentMusicAtom);
        if (!current || isRadioMedia(current)) return;
        try {
            const allItems = await localMusic.getAllMusicItems();
            const matched = allItems.find((item) => isSameMedia(item, current));
            if (!matched) return;

            const cachedRaw = this.playQueue.getRawItem(current);
            const savedRaw = syncKV.get('player.currentMusic');
            const raw = cachedRaw ?? (savedRaw && isSameMedia(savedRaw, current) ? savedRaw : null);
            const next: IMusic.IMusicItem = {
                ...(raw ?? (current as IMusic.IMusicItem)),
                title: pickMetaText(matched.title, current.title) ?? current.title,
                artist: pickMetaText(matched.artist, current.artist) ?? current.artist,
                album: pickMetaText(matched.album, current.album) ?? current.album ?? '',
            };
            const duration = pickPositiveNumber(matched.duration, current.duration);
            if (duration !== undefined) next.duration = duration;
            for (const field of ['albumArtist', 'year', 'track', 'disc', 'genre'] as const) {
                const value = matched[field];
                if (value !== undefined && value !== null && value !== '') next[field] = value;
            }
            if (matched.artwork) next.artwork = matched.artwork;
            this.setCurrentMusic(next, false);
        } catch {
            /* 曲库读取失败不影响播放 */
        }
    }

    /**
     * 确认当前播放歌曲——更新 atom、持久化、加载歌词。
     * @param fetchLyric 默认 true；元数据更新时传 false 避免重复加载
     */
    private setCurrentMusic(musicItem: IMusic.IMusicItem, fetchLyric = true): void {
        const displayMusic = isSubsonicCoverRef(musicItem.artwork)
            ? {
                  ...musicItem,
                  artwork: getCachedSubsonicArtwork(musicItem.artwork, 512) ?? musicItem.artwork,
              }
            : musicItem;
        store.set(currentMusicAtom, musicItemToSlim(displayMusic));
        syncKV.set('player.currentMusic', musicItem);
        if (isRadioMedia(musicItem)) {
            this.lyricManager.reset();
        } else if (fetchLyric) {
            this.lyricManager.fetchLyric(musicItem);
        }
    }

    /** 仅更新当前曲目的内存封面，避免提前完成被 isCurrentMusic 丢弃或污染持久化存储 */
    private hydrateSubsonicArtwork(music: IMusic.IMusicItem): void {
        if (!isSubsonicCoverRef(music.artwork)) return;
        const coverRef = music.artwork;
        const cached = getCachedSubsonicArtwork(coverRef, 512);
        if (cached) {
            this.updateCurrentMusicArtwork(music, cached, false);
            return;
        }
        void resolveSubsonicArtwork(coverRef, { size: 512 }).then((resolved) => {
            if (resolved && this.isCurrentMusic(music)) {
                this.updateCurrentMusicArtwork(music, resolved, false);
            }
        });
    }

    private resetProgress(): void {
        store.set(progressAtom, { currentTime: 0, duration: Infinity });
        syncKV.remove('player.currentProgress');
    }

    private isCurrentMusic(item: IMedia.IMediaBase | null): boolean {
        return isSameMedia(store.get(currentMusicAtom), item);
    }

    /**
     * 后台恢复上次歌曲的音源，避免网络异常时白屏等待几十秒甚至数分钟。
     * 恢复期间用户可能已手动接管播放，落地前必须再次确认，避免覆盖用户操作。
     */
    private async restoreSavedMusic(
        savedMusic: IMusic.IMusicItem,
        savedProgress: number,
        quality: IMusic.IQualityKey,
    ): Promise<void> {
        const controller = new AbortController();
        this.restoreController = controller;
        try {
            const window = {
                signal: controller.signal,
                deadline: performance.now() + TRACK_RESOLVE_BUDGET_MS,
            };
            const source = await withinPlaybackWindow(
                window,
                TRACK_RESOLVE_BUDGET_MS,
                async (stage) => {
                    const music =
                        (await musicSheet.getRawMusicItem(savedMusic.platform, savedMusic.id)) ??
                        savedMusic;
                    throwIfLxCancelled(stage.signal);
                    void this.lyricManager.fetchLyric(music).catch(() => {});
                    void this.enrichMusicInfo(music).catch(() => {});
                    return this.resolveTrackSource(music, quality, stage);
                },
            );
            if (source && !controller.signal.aborted && this.isCurrentMusic(savedMusic)) {
                // 启动时只预加载，不把地址就绪当作已切换或已播放。
                this.loadTrackSource(source, savedProgress);
                this.hydrateSubsonicArtwork(source.music);
            }
        } catch (error) {
            if (!controller.signal.aborted) {
                logPlayback(
                    'restore-source-failed',
                    { failure: describeLxFailure(error) },
                    LogLevel.Warn,
                );
            }
        } finally {
            if (this.restoreController === controller) this.restoreController = null;
        }
    }

    /**
     * 尝试使用已下载的本地文件作为音源。
     * @returns 成功时返回 IMediaSourceResult；文件不存在或未下载时返回 null
     */
    private async tryLocalSource(
        musicItem: { platform: string; id: string },
        targetQuality: IMusic.IQualityKey | undefined,
        signal: AbortSignal,
    ): Promise<IResolvedMediaSource | null> {
        const downloaded = downloadManager.isDownloaded(musicItem);
        if (!downloaded) return null;

        // 指定了目标音质时，仅在音质匹配时使用本地文件
        if (targetQuality && downloaded.quality !== targetQuality) return null;

        // 校验文件是否仍存在（用户可能手动删除）
        const exists = await fsUtil.isFile(downloaded.path);
        throwIfLxCancelled(signal);
        if (!exists) {
            // 文件已被外部删除，清理下载记录（不删文件，因为已不存在）
            downloadManager
                .removeDownload(musicItem.platform, String(musicItem.id), false)
                .catch(() => {});
            return null;
        }

        return {
            // WebView2 禁止页面加载 file:// 资源，本地文件必须走 asset 协议才能播放
            url: fsUtil.pathToAssetUrl(downloaded.path),
            quality: downloaded.quality,
        };
    }

    private resolveTrackSource(
        music: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
        window: PlaybackWindow,
        options: {
            explicitQuality?: boolean;
            prefetched?: TrackSource;
            onPluginAttempt?: (hash: string) => void;
        } = {},
    ): Promise<TrackSource | null> {
        // 本地 WMA 由 playTrack 的独立转码路径处理；启动恢复等在线预算内的调用
        // 不在这里触发长转码，否则会被 8s 预算取消。
        if (music.platform === LOCAL_PLUGIN_NAME && isWmaPath(resolveLocalPathOf(music) ?? '')) {
            return Promise.resolve(null);
        }
        return withinPlaybackWindow(window, TRACK_RESOLVE_BUDGET_MS, async (stage) => {
            if (isRadioMedia(music)) {
                const [stream] = await resolveStationStreams(music);
                return stream
                    ? { media: { ...stream, publicOnly: true }, music, provider: 'radio' }
                    : null;
            }
            const subsonicAccountId = parseSubsonicPlatform(music.platform);
            if (subsonicAccountId) {
                const prefetched = options.prefetched;
                if (
                    prefetched?.provider === 'subsonic' &&
                    prefetched.requestedQuality === quality &&
                    isSameMedia(prefetched.music, music)
                ) {
                    return prefetched;
                }
                const url = await subsonic.streamUrl(subsonicAccountId, String(music.id));
                throwIfLxCancelled(stage.signal);
                // 预先触发高清封面拉取（共享去重缓存），待 setCurrentMusic 生效后再统一回填展示态
                if (isSubsonicCoverRef(music.artwork)) {
                    void resolveSubsonicArtwork(music.artwork, { size: 512 });
                }
                return {
                    media: { url, quality },
                    music,
                    provider: 'subsonic',
                    requestedQuality: quality,
                };
            }
            const local = await this.tryLocalSource(
                music,
                options.explicitQuality ? quality : undefined,
                stage.signal,
            );
            if (local)
                return { media: local, music, provider: 'downloaded', requestedQuality: quality };
            if (music.platform === KUGOU_CONCEPT_SOURCE) {
                try {
                    // 概念版有独立音质偏好；只有用户本次显式切换音质时才覆盖该偏好。
                    const conceptQuality = options.explicitQuality
                        ? qualityKeyToConcept(quality)
                        : kugouConcept.getPlaybackQuality();
                    const stream = await kugouConcept.resolveStream(music, conceptQuality);
                    const url = stream.urls[0];
                    if (!url) throw new Error('酷狗未返回可播放的音频地址');
                    return {
                        media: { url, quality: conceptQualityToKey(stream.quality) },
                        music,
                        provider: 'kugou-concept',
                        requestedQuality: conceptQualityToKey(conceptQuality),
                    };
                } catch (error) {
                    if (!stage.signal.aborted) {
                        logPlayback(
                            'resolve-kugou-concept-failed',
                            { failure: describeLxFailure(error) },
                            LogLevel.Warn,
                        );
                    }
                    throw error;
                }
            }
            let accountFallback: TrackSource | null = null;
            if (music.platform === 'wy') {
                const account = await withinPlaybackWindow(stage, ACCOUNT_RESOLVE_BUDGET_MS, () =>
                    neteaseAccount.getMusicUrl(String(music.id), quality),
                ).catch((error: unknown): null => {
                    if (!stage.signal.aborted)
                        logPlayback(
                            'resolve-account-failed',
                            { failure: describeLxFailure(error) },
                            LogLevel.Warn,
                        );
                    return null;
                });
                if (account?.url && (!options.explicitQuality || account.quality === quality)) {
                    accountFallback = {
                        media: account,
                        music,
                        provider: 'netease-account',
                        requestedQuality: quality,
                    };
                    const requestedRank = QUALITY_KEYS.indexOf(quality);
                    const accountRank = QUALITY_KEYS.indexOf(account.quality);
                    // 网易云账号接口可能静默降档；先让用户选中的音源尝试更高档，
                    // 账号直链保留为该音源不可用时的低音质保底。
                    if (
                        options.explicitQuality ||
                        requestedRank < 0 ||
                        accountRank < 0 ||
                        accountRank >= requestedRank
                    ) {
                        return accountFallback;
                    }
                }
            }
            throwIfLxCancelled(stage.signal);
            const plugin = this.getPreferredPlugin(music.platform);
            if (!plugin) {
                if (accountFallback) return accountFallback;
                throw new LxRuntimeError({ code: 'plugin-not-found' });
            }
            const shouldKeepAccountFallback = (candidate: TrackSource): boolean => {
                if (!accountFallback) return false;
                const accountRank = QUALITY_KEYS.indexOf(accountFallback.media.quality ?? quality);
                const candidateRank = QUALITY_KEYS.indexOf(candidate.media.quality ?? quality);
                return accountRank >= 0 && candidateRank >= 0 && candidateRank <= accountRank;
            };
            const prefetched = options.prefetched;
            if (
                prefetched?.hash === plugin.hash &&
                prefetched.requestedQuality === quality &&
                isSameMedia(prefetched.music, music)
            ) {
                options.onPluginAttempt?.(plugin.hash);
                if (accountFallback && shouldKeepAccountFallback(prefetched))
                    return accountFallback;
                return prefetched;
            }
            try {
                const source = await this.resolvePluginSource(music, quality, plugin.hash, stage, {
                    onPluginAttempt: options.onPluginAttempt,
                    fixedQuality: options.explicitQuality && music.platform !== LOCAL_PLUGIN_NAME,
                });
                return accountFallback && shouldKeepAccountFallback(source)
                    ? accountFallback
                    : source;
            } catch (error) {
                throwIfLxCancelled(stage.signal);
                if (accountFallback) return accountFallback;
                throw error;
            }
        });
    }

    private getPreferredPlugin(platform: string): IPlugin.IPluginDelegate | undefined {
        const preferred = pluginManager.getPluginByPlatform(platform);
        const enabled = pluginManager.getSortedSupportedPlugin('getMediaSource');
        return (
            enabled.find((candidate) => candidate.hash === preferred?.hash) ??
            enabled.find((candidate) => canReuseMusicId(platform, candidate, preferred))
        );
    }

    private async resolvePluginSource(
        music: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
        hash: string,
        window: PlaybackWindow,
        options: {
            exactSource?: boolean;
            fixedQuality?: boolean;
            retryTransient?: boolean;
            onPluginAttempt?: (hash: string) => void;
        } = {},
    ): Promise<TrackSource> {
        throwIfLxCancelled(window.signal);
        const budgetMs = playbackTimeLeft(window);
        if (!budgetMs) throw new PlaybackStartError('timeout');
        const startedAt = performance.now();
        let failure: LxMediaFailure | undefined;
        const result = await pluginManager.adapters.getMediaSource({
            hash,
            musicItem: music,
            quality,
            qualityOrder: options.fixedQuality ? [quality] : QUALITY_KEYS,
            qualityFallbackOrder: this.getQualityFallbackOrder(),
            retryTransient: options.retryTransient ?? !options.fixedQuality,
            exactSource: options.exactSource,
            budgetMs,
            signal: window.signal,
            onPluginAttempt: options.onPluginAttempt,
            onFailure: (detail) => {
                failure = detail;
            },
        });
        throwIfLxCancelled(window.signal);
        logPlayback('resolve-result', {
            hash,
            requestedQuality: quality,
            resolvedQuality: result?.quality,
            hasSource: !!result?.url,
            failure,
            elapsedMs: Math.round(performance.now() - startedAt),
        });
        if (!result?.url) throw new LxRuntimeError(failure ?? { code: 'no-url' });
        const { resolvedPluginHash, sourceMusic, ...media } = result;
        return {
            media,
            music: sourceMusic ?? music,
            provider: 'plugin',
            hash: resolvedPluginHash ?? hash,
            sourceHash:
                pluginManager.getPluginByHash(resolvedPluginHash ?? hash)?.sourceHash ??
                resolvedPluginHash ??
                hash,
            requestedQuality: quality,
        };
    }

    /**
     * 本地 WMA 首播转码：独立于在线音源预算，切歌/暂停时取消。
     * 非 WMA 本地文件返回 `skip`，走原有插件链路。
     */
    private async prepareLocalWmaTrack(
        track: IMusicItemSlim,
        task: PlaybackTask,
        loadTrack: () => Promise<IMusic.IMusicItem>,
    ): Promise<
        | { state: 'skip' }
        | { state: 'cancelled' }
        | { state: 'failed'; error: WmaPlaybackError }
        | { state: 'ready'; source: TrackSource }
    > {
        if (track.platform !== LOCAL_PLUGIN_NAME) return { state: 'skip' };
        let music: IMusic.IMusicItem;
        try {
            music = await loadTrack();
        } catch {
            return { state: 'skip' };
        }
        const localPath = resolveLocalPathOf(music);
        if (!localPath || !isWmaPath(localPath)) return { state: 'skip' };

        if (task.signal.aborted) return { state: 'cancelled' };
        const taskId = `wma:${playbackSessionId}:${task.id}`;
        const scope = new AbortController();
        const abort = () => scope.abort();
        task.controller.signal.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => scope.abort(), WMA_PREPARE_TIMEOUT_MS);
        try {
            logPlayback('wma-prepare-start', { actionId: task.id });
            const { url, release } = await prepareWmaSource(localPath, {
                taskId,
                deps: wmaDeps,
                signal: scope.signal,
            });
            if (scope.signal.aborted) {
                release();
                if (task.signal.aborted) return { state: 'cancelled' };
                return { state: 'failed', error: new WmaPlaybackError(WmaCode.Timeout) };
            }
            logPlayback('wma-prepare-ready', { actionId: task.id });
            return {
                state: 'ready',
                source: {
                    media: { url, releaseLocalCache: release },
                    music,
                    provider: 'local-wma',
                },
            };
        } catch (error) {
            if (task.controller.signal.aborted) return { state: 'cancelled' };
            return {
                state: 'failed',
                error: scope.signal.aborted
                    ? new WmaPlaybackError(WmaCode.Timeout)
                    : toWmaPlaybackError(error),
            };
        } finally {
            clearTimeout(timer);
            task.controller.signal.removeEventListener('abort', abort);
        }
    }

    /** 获取音质回退策略，'skip' 降级为 'lower' */
    private getQualityFallbackOrder(): 'higher' | 'lower' {
        const config = appConfig.getConfigByKey('playMusic.whenQualityMissing');
        return config === 'higher' ? 'higher' : 'lower';
    }

    /**
     * 按当前配置决定是否挂载 devicechange 监听。
     *
     * 只要触碰 navigator.mediaDevices（含仅注册 devicechange），Chromium 就会拉起
     * 常驻的 VideoCaptureService 进程并持有额外内存（PROJECT_RULES 1.4，实测约 8.5MB）。
     * 播放器只在用户确实选了非默认输出设备时才需要感知设备断开，因此改为懒挂载；
     * 未配置设备时原本的监听也会在内部直接 return，行为完全等价。
     */
    private syncDeviceChangeListener(): void {
        const deviceId = appConfig.getConfigByKey('playMusic.audioOutputDevice')?.deviceId;
        const shouldListen = !!deviceId && deviceId !== 'default';

        if (shouldListen && !this.deviceChangeHandler) {
            const mediaDevices = navigator.mediaDevices;
            if (!mediaDevices) return;
            const handler: () => void = () => {
                void this.handleDeviceChange();
            };
            this.deviceChangeHandler = handler;
            mediaDevices.addEventListener('devicechange', handler);
            return;
        }

        if (!shouldListen && this.deviceChangeHandler) {
            navigator.mediaDevices?.removeEventListener('devicechange', this.deviceChangeHandler);
            this.deviceChangeHandler = null;
        }
    }

    /** 已配置的输出设备被拔出时，按设置回落默认设备或暂停 */
    private async handleDeviceChange(): Promise<void> {
        try {
            const savedDevice = appConfig.getConfigByKey('playMusic.audioOutputDevice');
            if (!savedDevice?.deviceId || savedDevice.deviceId === 'default') return;

            await delay(100);
            const devices = await navigator.mediaDevices.enumerateDevices();
            const stillExists = devices.some(
                (d) => d.kind === 'audiooutput' && d.deviceId === savedDevice.deviceId,
            );

            // 枚举期间可能已切换输出设备；丢弃旧监听的迟到结果，不能重置新设备或暂停。
            if (
                appConfig.getConfigByKey('playMusic.audioOutputDevice')?.deviceId !==
                savedDevice.deviceId
            )
                return;

            if (!stillExists) {
                this.audioController.setSinkId('').catch(() => {});

                const behavior = appConfig.getConfigByKey('playMusic.whenDeviceRemoved') ?? 'play';
                if (behavior === 'pause') {
                    this.pause();
                }
            }
        } catch {
            /* enumerateDevices 失败时静默忽略 */
        }
    }
}

// ─── 单例导出 ───

const trackPlayer = new TrackPlayer();
export default trackPlayer;
