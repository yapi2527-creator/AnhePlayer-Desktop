/**
 * LyricManager — 歌词获取、AMLL 数据解析与逐行追踪
 *
 * 通过 pluginManager 获取歌词源，使用 LyricParser 解析，
 * 播放进度变化时更新当前歌词行并写入 jotai atom。
 */
import LyricParser from '@common/lyricParser';
import { compositeKey } from '@common/mediaKey';
import pluginManager from '@infra/pluginManager/renderer';
import mediaMeta from '@infra/mediaMeta/renderer';
import neteaseAccount from '@infra/neteaseAccount/renderer';
import kugouConcept from '@infra/kugouAccount/renderer';
import { KUGOU_CONCEPT_SOURCE } from '@infra/kugouAccount/common/types';
import subsonic, { parseSubsonicPlatform } from '@infra/subsonic/renderer';
import { store, currentLyricAtom, progressAtom, associatedLyricAtom } from './store';

/** 歌词偏移写入 mediaMeta 的防抖延迟（ms） */
const OFFSET_PERSIST_DELAY = 500;
/** 预加载歌词缓存时长（ms）与上限条数 */
const PREFETCH_LYRIC_TTL_MS = 60_000;
const PREFETCH_LYRIC_MAX = 4;

class LyricManager {
    private parser: LyricParser | null = null;
    private currentMusicKey: string | null = null;
    /** 当前歌曲的 platform + musicId，用于写入 mediaMeta */
    private currentPlatform: string | null = null;
    private currentMusicId: string | null = null;
    /** 用户调整的歌词偏移（秒），正值表示歌词提前，负值表示歌词延后 */
    private userOffset = 0;
    /** 防抖写入 mediaMeta 的定时器 */
    private persistTimer: ReturnType<typeof setTimeout> | undefined = undefined;
    /** 下一首预加载歌词缓存，切歌时直接复用 */
    private prefetchedLyrics = new Map<
        string,
        { source: ILyric.ILyricSource; expiresAt: number }
    >();
    /** 正在预加载中的歌词请求，避免切歌时重复发起 */
    private prefetchedPending = new Map<string, Promise<ILyric.ILyricSource | null>>();

    /** 预加载下一首歌词（仅写入短期内存缓存，不影响当前播放状态） */
    async prefetchLyric(musicItem: IMusic.IMusicItem): Promise<void> {
        const key = compositeKey(musicItem.platform, musicItem.id);
        const now = Date.now();
        const cached = this.prefetchedLyrics.get(key);
        if (cached && cached.expiresAt > now) return;
        if (this.prefetchedPending.has(key)) return;

        const request = (async () => {
            try {
                const meta = await mediaMeta.getMeta(musicItem.platform, String(musicItem.id));
                const source = await this.resolveLyricSource(musicItem, meta);
                if (this.hasLyricSource(source)) {
                    this.cachePrefetchedLyric(key, source);
                    return source;
                }
                return null;
            } catch {
                return null;
            } finally {
                this.prefetchedPending.delete(key);
            }
        })();
        this.prefetchedPending.set(key, request);
        await request;
    }

    /** 获取并解析歌词 */
    async fetchLyric(musicItem: IMusic.IMusicItem): Promise<void> {
        const key = compositeKey(musicItem.platform, musicItem.id);
        this.currentMusicKey = key;
        this.currentPlatform = musicItem.platform;
        this.currentMusicId = String(musicItem.id);

        // 从 mediaMeta 恢复该歌曲的歌词偏移和关联歌词信息
        const meta = await mediaMeta.getMeta(musicItem.platform, String(musicItem.id));
        // 等待期间可能已切歌，丢弃本次结果，避免覆盖新歌的偏移与关联歌词
        if (this.currentMusicKey !== key) return;
        this.userOffset = meta?.lyricOffset ?? 0;
        store.set(associatedLyricAtom, meta?.associatedLyric?.musicItem ?? null);

        try {
            let lyricSource = this.consumePrefetchedLyric(key);
            if (!lyricSource) {
                const pending = this.prefetchedPending.get(key);
                if (pending) {
                    lyricSource = await pending;
                    if (this.currentMusicKey !== key) return;
                    // 若刚刚预加载完成写入缓存，同步消费避免重复滞留
                    this.prefetchedLyrics.delete(key);
                }
            }
            if (!lyricSource) {
                lyricSource = await this.resolveLyricSource(musicItem, meta);
            }

            // 切歌了，丢弃旧结果
            if (this.currentMusicKey !== key) return;

            if (!this.hasLyricSource(lyricSource)) {
                this.parser = null;
                store.set(currentLyricAtom, null);
                return;
            }

            this.parser = new LyricParser(lyricSource?.rawLrc ?? '', {
                musicItem,
                translation: lyricSource?.translation,
                lyricSource: lyricSource ?? undefined,
            });

            // C-17: 初始定位到当前播放时间（恢复播放等场景，避免歌词从头开始）
            const currentTime = store.get(progressAtom).currentTime;
            store.set(currentLyricAtom, {
                parser: this.parser,
                currentLrc: this.parser.getPosition(currentTime + this.userOffset) ?? undefined,
            });
        } catch {
            if (this.currentMusicKey === key) {
                this.parser = null;
                store.set(currentLyricAtom, null);
            }
        }
    }

    private async resolveLyricSource(
        musicItem: IMusic.IMusicItem,
        meta: Awaited<ReturnType<typeof mediaMeta.getMeta>>,
    ): Promise<ILyric.ILyricSource | null> {
        let lyricSource: ILyric.ILyricSource | null = null;
        const subsonicAccountId = parseSubsonicPlatform(musicItem.platform);
        const hasManualAssociatedLyric =
            !!meta?.associatedLyric && meta.associatedLyric.source !== 'auto';
        if (subsonicAccountId && !hasManualAssociatedLyric) {
            try {
                const rawLrc = await subsonic.lyrics(subsonicAccountId, String(musicItem.id));
                if (rawLrc) lyricSource = { rawLrc } as ILyric.ILyricSource;
            } catch {
                // 服务器歌词不可用时继续尝试手动关联或自动匹配歌词
            }
        }
        if (!lyricSource && musicItem.platform === KUGOU_CONCEPT_SOURCE) {
            try {
                const rawLrc = await kugouConcept.resolveLyrics(musicItem);
                if (rawLrc) lyricSource = { rawLrc } as ILyric.ILyricSource;
            } catch {
                // 酷狗歌词失败时继续尝试本平台插件兜底。
            }
        }
        if (!lyricSource) {
            lyricSource = await pluginManager.adapters.getLyric(musicItem);
        }

        // 若插件未获取到歌词且属于网易云平台，尝试从网易云接口获取官方歌词
        if (!this.hasLyricSource(lyricSource) && musicItem.platform === 'wy') {
            try {
                const officialLyric = await neteaseAccount.getLyric(String(musicItem.id));
                if (officialLyric?.rawLrc || officialLyric?.yrc) {
                    lyricSource = officialLyric;
                }
            } catch {
                // ignore
            }
        }
        return lyricSource;
    }

    private cachePrefetchedLyric(key: string, source: ILyric.ILyricSource): void {
        const now = Date.now();
        for (const [k, entry] of this.prefetchedLyrics) {
            if (entry.expiresAt <= now) this.prefetchedLyrics.delete(k);
        }
        this.prefetchedLyrics.delete(key);
        this.prefetchedLyrics.set(key, { source, expiresAt: now + PREFETCH_LYRIC_TTL_MS });
        while (this.prefetchedLyrics.size > PREFETCH_LYRIC_MAX) {
            const oldestKey = this.prefetchedLyrics.keys().next().value;
            if (oldestKey === undefined) break;
            this.prefetchedLyrics.delete(oldestKey);
        }
    }

    private consumePrefetchedLyric(key: string): ILyric.ILyricSource | null {
        const cached = this.prefetchedLyrics.get(key);
        if (!cached) return null;
        this.prefetchedLyrics.delete(key);
        return cached.expiresAt > Date.now() ? cached.source : null;
    }

    /** 根据播放进度更新当前歌词行 */
    updatePosition(currentTime: number): void {
        if (!this.parser) return;

        const lyricItem = this.parser.getPosition(currentTime + this.userOffset);
        const prev = store.get(currentLyricAtom);

        if (prev?.currentLrc?.index !== lyricItem?.index) {
            store.set(currentLyricAtom, {
                parser: this.parser,
                currentLrc: lyricItem ?? undefined,
            });
        }
    }

    /** 重置 */
    reset(): void {
        this.parser = null;
        this.currentMusicKey = null;
        this.currentPlatform = null;
        this.currentMusicId = null;
        this.userOffset = 0;
        clearTimeout(this.persistTimer);
        this.prefetchedLyrics.clear();
        store.set(currentLyricAtom, null);
        store.set(associatedLyricAtom, null);
    }

    /** 获取当前用户歌词偏移（秒） */
    getUserOffset(): number {
        return this.userOffset;
    }

    /** 设置用户歌词偏移（秒），并立即刷新当前歌词行 */
    setUserOffset(offset: number): void {
        this.userOffset = offset;
        const currentTime = store.get(progressAtom).currentTime;
        this.updatePosition(currentTime);

        // 防抖写入 mediaMeta
        clearTimeout(this.persistTimer);
        const platform = this.currentPlatform;
        const musicId = this.currentMusicId;
        if (platform && musicId) {
            this.persistTimer = setTimeout(() => {
                // 确保写入时仍是同一首歌
                if (this.currentPlatform !== platform || this.currentMusicId !== musicId) return;
                if (offset === 0) {
                    mediaMeta.setMeta(platform, musicId, { lyricOffset: null });
                } else {
                    mediaMeta.setMeta(platform, musicId, { lyricOffset: offset });
                }
            }, OFFSET_PERSIST_DELAY);
        }
    }

    /** 强制重新加载当前歌曲歌词（用于关联/取消关联歌词后刷新） */
    async refreshLyric(musicItem: IMusic.IMusicItem): Promise<void> {
        // 清除当前与预加载缓存，让 fetchLyric 强制重新加载
        this.parser = null;
        this.currentMusicKey = null;
        this.prefetchedLyrics.delete(compositeKey(musicItem.platform, musicItem.id));
        store.set(currentLyricAtom, null);
        await this.fetchLyric(musicItem);
    }

    private hasLyricSource(source: ILyric.ILyricSource | null | undefined): boolean {
        return !!(
            source?.rawLrc ||
            source?.ttml ||
            source?.yrc ||
            source?.qrc ||
            source?.krc ||
            source?.lines?.length ||
            source?.translation
        );
    }
}

export default LyricManager;
