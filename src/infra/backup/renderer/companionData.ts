import {
    DOMESTIC_RADIO_PLATFORM,
    isDomesticRadioId,
    type IRadioStation,
} from '@common/radioBrowser';
import { safeParse } from '@common/safeSerialize';
import { PLATFORM_LABEL_MAP } from '@common/platformLabel';
import { getRadioFavoritesSnapshot, replaceRadioFavorites } from '@infra/radio/favorites';
import { musicSheetStore } from '@infra/tauriBridge/bridges/data/musicSheetStore';
import { CONTEXT_BRIDGE_KEY as PLUGIN_BRIDGE_KEY } from '@infra/pluginManager/common/constant';
import type { IStarredSheetItem } from '@appTypes/infra/musicSheet';
import {
    COMPANION_MAX_ONLINE_PLAYLIST_ITEMS,
    makeLxEntry,
    makeOnlinePlaylistEntry,
    lxPayload,
    onlinePlaylistPayload,
    isSupportedOnlinePlaylistSource,
    parseRadioItems,
    radioFields,
    type IOnlinePlaylistFields,
    type IOnlinePlaylistPayload,
    type IParsedSection,
    type ISyncEntry,
} from '../common/companionSync';

interface IInstalledLxSource {
    sourceHash: string;
    name: string;
    version?: string;
    url?: string;
    code: string;
}

interface IPluginSyncBridge {
    getInstalledLxSources?: () => Promise<IInstalledLxSource[]>;
    installPluginFromCode?: (code: string) => Promise<{ success: boolean; message?: string }>;
    replacePluginFromCode?: (
        targetSourceHash: string,
        code: string,
    ) => Promise<{ success: boolean; message?: string }>;
    uninstallPlugin?: (hash: string) => Promise<{ success: boolean; message?: string }>;
    uninstallLxSource?: (sourceHash: string) => Promise<{ success: boolean; message?: string }>;
    getActiveSourceHash?: () => Promise<string> | string;
    setActiveSourceHash?: (hash: string) => Promise<void> | void;
}

function pluginBridge(): IPluginSyncBridge {
    return ((window as any)[PLUGIN_BRIDGE_KEY] ?? {}) as IPluginSyncBridge;
}

function requirePluginBridge(): Required<Pick<IPluginSyncBridge, 'getInstalledLxSources'>> &
    IPluginSyncBridge {
    const bridge = pluginBridge();
    if (typeof bridge.getInstalledLxSources !== 'function') {
        throw new Error('当前版本无法读取已安装的音源脚本，请先完成初始化');
    }
    return bridge as Required<Pick<IPluginSyncBridge, 'getInstalledLxSources'>> & IPluginSyncBridge;
}

export async function readLocalRadioSection(): Promise<IParsedSection> {
    const stations = await getRadioFavoritesSnapshot(DOMESTIC_RADIO_PLATFORM);
    return parseRadioItems(
        stations.map((station) => ({
            id: station.id,
            name: station.title,
            country: station.radioBrowser.countryCode || 'CN',
        })),
        isDomesticRadioId,
    );
}

export async function applyRadioEntries(entries: ISyncEntry[]): Promise<void> {
    const current = await getRadioFavoritesSnapshot(DOMESTIC_RADIO_PLATFORM);
    const currentById = new Map(current.map((station) => [station.id, station]));
    const next: IRadioStation[] = [];
    for (const entry of entries) {
        const fields = radioFields(entry);
        if (!fields || !isDomesticRadioId(fields.id)) continue;
        const existing = currentById.get(fields.id);
        if (existing) {
            next.push(existing);
            continue;
        }
        // 新设备只重建目录标识和展示元数据；播放地址仍由当前目录按 ID 解析。
        next.push({
            platform: DOMESTIC_RADIO_PLATFORM,
            id: fields.id,
            title: fields.name,
            artist: '',
            album: '',
            radioBrowser: {
                country: fields.country === 'CN' ? '中国' : fields.country,
                countryCode: fields.country,
                language: '',
                tags: [],
                codec: '',
                bitrate: 0,
                clickCount: 0,
                clickTrend: 0,
                votes: 0,
            },
        } as IRadioStation);
    }
    await replaceRadioFavorites(DOMESTIC_RADIO_PLATFORM, next);
}

/**
 * 读取 PC 已收藏（星标）的公开在线歌单。
 *
 * 复用 music-sheet.json 中的 starred 列表：标题、封面、星标时间来自条目本身，
 * 创建者/简介与曲目总数从 starSheet 保存的原始歌单元数据读取；不带出曲目明细或其他扩展字段。
 */
export async function readLocalOnlinePlaylistSection(): Promise<IParsedSection> {
    const starred = await musicSheetStore.getStarredSheets();
    const entries = starred
        .map((item) => makeOnlinePlaylistEntry(starredSheetOnlineFields(item)))
        .filter((entry): entry is ISyncEntry => entry !== null);
    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return { entries, passthrough: [] };
}

/**
 * 把合并后的公开在线歌单收藏写回 PC 星标列表。
 * 仅移除/更新本端可识别的在线歌单，未识别的平台星标条目保持原样。
 */
export async function applyOnlinePlaylistEntries(
    entries: ISyncEntry[],
    observedEntries?: ISyncEntry[],
): Promise<void> {
    const targetByKey = new Map<
        string,
        { key: string; fingerprint: string; payload: IOnlinePlaylistPayload }
    >();
    for (const entry of entries) {
        const payload = onlinePlaylistPayload(entry);
        if (!payload) continue;
        const canonical = makeOnlinePlaylistEntry(payload);
        if (canonical) {
            targetByKey.set(canonical.key, {
                key: canonical.key,
                fingerprint: canonical.fingerprint,
                payload,
            });
        }
    }

    const current = await musicSheetStore.getStarredSheets();
    const currentByKey = new Map<
        string,
        { item: IStarredSheetItem; fingerprint: string; payload: IOnlinePlaylistPayload }
    >();
    for (const item of current) {
        const entry = makeOnlinePlaylistEntry(starredSheetOnlineFields(item));
        if (!entry || currentByKey.has(entry.key)) continue;
        const payload = onlinePlaylistPayload(entry);
        if (payload) currentByKey.set(entry.key, { item, fingerprint: entry.fingerprint, payload });
    }

    if (observedEntries) {
        const observedByKey = new Map(observedEntries.map((entry) => [entry.key, entry]));
        // 保留 WebDAV 等待期间发生的本地添加、更新和取消收藏，避免旧合并快照回滚用户操作。
        for (const key of observedByKey.keys()) {
            if (!currentByKey.has(key)) targetByKey.delete(key);
        }
        for (const [key, existing] of currentByKey) {
            const observed = observedByKey.get(key);
            if (!observed || observed.fingerprint !== existing.fingerprint) {
                const currentEntry = makeOnlinePlaylistEntry(existing.payload);
                if (currentEntry) {
                    targetByKey.set(key, {
                        key,
                        fingerprint: currentEntry.fingerprint,
                        payload: existing.payload,
                    });
                }
            }
        }
    }

    if (targetByKey.size > COMPANION_MAX_ONLINE_PLAYLIST_ITEMS) {
        throw new Error('要同步的条目超过数量限制，请减少后重试');
    }

    const removals: Array<{ key: string; platform: string; id: string }> = [];
    const upserts: IMusic.IMusicSheetItem[] = [];
    for (const [key, existing] of currentByKey) {
        if (!targetByKey.has(key)) {
            removals.push({ key, platform: existing.item.platform, id: existing.item.id });
        }
    }
    for (const target of targetByKey.values()) {
        const existing = currentByKey.get(target.key);
        if (existing && existing.fingerprint === target.fingerprint) continue;
        upserts.push(onlinePlaylistSheet(target.payload));
    }
    if (!removals.length && !upserts.length) return;

    // 渲染层单例持有星标列表的 React/Jotai 状态，需要等桥接注册后再动态加载。
    const { default: musicSheet } = await import('@infra/musicSheet/renderer');
    for (const removal of removals) {
        await musicSheet.unstarMusicSheet(removal);
    }
    for (const sheet of upserts) {
        await musicSheet.starMusicSheet(sheet);
    }

    // 渲染层入口会吞掉存储异常，这里回读内存数据确认合并结果已真正应用。
    const after = await musicSheetStore.getStarredSheets();
    const afterKeys = new Set<string>();
    for (const item of after) {
        const entry = makeOnlinePlaylistEntry(starredSheetOnlineFields(item));
        if (entry) afterKeys.add(entry.key);
    }
    for (const key of targetByKey.keys()) {
        if (!afterKeys.has(key)) throw new Error('在线歌单收藏写入失败');
    }
    for (const removal of removals) {
        if (afterKeys.has(removal.key)) throw new Error('在线歌单收藏删除失败');
    }
}

/** 订阅星标远程歌单变化，供 WebDAV 自动同步使用。 */
export async function subscribeOnlinePlaylistChange(listener: () => void): Promise<() => void> {
    const { default: musicSheet } = await import('@infra/musicSheet/renderer');
    return musicSheet.subscribeStarredChange(listener);
}

interface IStarredSyncMarker {
    sourceId?: unknown;
    subtitle?: unknown;
    bookmarkedAt?: unknown;
}

function starredSheetOnlineFields(item: IStarredSheetItem): IOnlinePlaylistFields {
    const parsed = safeParse<unknown>(item.raw);
    const raw = isRecord(parsed) ? parsed : {};
    const marker = isRecord(raw.__companionSync)
        ? (raw.__companionSync as IStarredSyncMarker)
        : null;
    const markerSubtitle =
        marker && typeof marker.subtitle === 'string' ? marker.subtitle : undefined;
    const artist = readText(raw.artist);
    const description = readText(raw.description);
    const subtitle = markerSubtitle ?? (artist ? `创建者：${artist}` : description);
    const markerBookmarkedAt =
        marker && typeof marker.bookmarkedAt === 'number' && Number.isFinite(marker.bookmarkedAt)
            ? Math.max(0, Math.trunc(marker.bookmarkedAt))
            : undefined;
    const sourceId = resolveOnlinePlaylistSourceId(item.platform, raw, marker?.sourceId);
    return {
        sourceId,
        playlistId: item.id,
        name: readText(item.title) || readText(raw.title),
        coverUrl: readText(item.artwork) || readText(raw.artwork) || undefined,
        subtitle,
        songCount: typeof raw.worksNum === 'number' ? raw.worksNum : undefined,
        bookmarkedAt: markerBookmarkedAt ?? item.starredAt,
    };
}

function onlinePlaylistSheet(payload: IOnlinePlaylistPayload): IMusic.IMusicSheetItem {
    const sheet: IMusic.IMusicSheetItem & {
        __companionSync?: { sourceId: string; subtitle: string; bookmarkedAt: number };
    } = {
        platform: payload.sourceId,
        id: payload.playlistId,
        title: payload.name,
        lxSourceKey: payload.sourceId,
        __companionSync: {
            sourceId: payload.sourceId,
            subtitle: payload.subtitle,
            bookmarkedAt: payload.bookmarkedAt,
        },
    };
    if (payload.coverUrl) sheet.artwork = payload.coverUrl;
    if (payload.songCount !== undefined) sheet.worksNum = payload.songCount;
    return sheet;
}

function resolveOnlinePlaylistSourceId(
    platform: string,
    raw: Record<string, unknown>,
    markerSourceId: unknown,
): string {
    const candidates = [readText(raw.lxSourceKey), readText(markerSourceId), readText(raw.platform), platform];
    for (const candidate of candidates) {
        if (isSupportedOnlinePlaylistSource(candidate)) return candidate;
    }
    for (const [sourceId, label] of Object.entries(PLATFORM_LABEL_MAP)) {
        if (isSupportedOnlinePlaylistSource(sourceId) && label === platform) return sourceId;
    }
    return platform;
}

function readText(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readLocalLxSection(): Promise<IParsedSection> {
    const bridge = requirePluginBridge();
    const sources = await bridge.getInstalledLxSources();
    const entries: ISyncEntry[] = [];
    for (const source of sources) {
        const entry = makeLxEntry({
            key: '',
            name: source.name,
            script: source.code,
            version: source.version,
            url: source.url,
            addedAt: 0,
        });
        if (entry) entries.push(entry);
    }
    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return { entries, passthrough: [] };
}

/**
 * 把合并后的脚本集合应用到桌面端。脚本导入/替换由现有插件管理器在沙箱中解析注册，
 * 相同脚本不会重复执行；同步逻辑本身不访问更新地址，也不会改动当前选中的音源。
 */
export async function applyLxEntries(entries: ISyncEntry[]): Promise<void> {
    const bridge = requirePluginBridge();
    const currentSources = await bridge.getInstalledLxSources();
    const currentByKey = new Map(
        currentSources
            .map((source) => ({
                source,
                entry: makeLxEntry({
                    key: '',
                    name: source.name,
                    script: source.code,
                    version: source.version,
                    url: source.url,
                    addedAt: 0,
                }),
            }))
            .filter(({ entry }) => entry)
            .map(({ source, entry }) => [entry!.key, { source, entry: entry! }] as const),
    );
    const records = entries
        .map(lxPayload)
        .filter((record): record is NonNullable<typeof record> => record !== null);
    const nextKeys = new Set(records.map((record) => record.key));
    const activeBefore = await Promise.resolve(bridge.getActiveSourceHash?.() ?? '');
    const uninstalled = new Set<string>();

    // 先移除本端存在但合并结果已删除的脚本，再处理替换和新增，避免同名源互相覆盖。
    for (const [key, current] of currentByKey) {
        if (nextKeys.has(key)) continue;
        const remove = bridge.uninstallLxSource
            ? bridge.uninstallLxSource.bind(bridge)
            : bridge.uninstallPlugin?.bind(bridge);
        if (!remove) throw new Error('当前版本无法删除音源脚本');
        const result = await remove(current.source.sourceHash);
        if (!result.success) throw new Error(result.message || '删除音源脚本失败');
        uninstalled.add(current.source.sourceHash);
    }

    for (const record of records) {
        const existing = currentByKey.get(record.key);
        if (existing) {
            if (existing.source.code === record.script) continue;
            if (existing.source.sourceHash.startsWith('file:')) {
                // 加载失败的脚本按文件删除后重新导入，现有替换接口只接受已注册插件。
                if (!bridge.uninstallLxSource) throw new Error('当前版本无法更新音源脚本');
                const removed = await bridge.uninstallLxSource(existing.source.sourceHash);
                if (!removed.success) throw new Error(removed.message || '更新音源脚本失败');
                if (typeof bridge.installPluginFromCode !== 'function') {
                    throw new Error('当前版本无法导入音源脚本');
                }
                const added = await bridge.installPluginFromCode(record.script);
                if (!added.success) throw new Error(added.message || '更新音源脚本失败');
                continue;
            }
            if (typeof bridge.replacePluginFromCode !== 'function') {
                throw new Error('当前版本无法更新音源脚本');
            }
            const result = await bridge.replacePluginFromCode(
                existing.source.sourceHash,
                record.script,
            );
            if (!result.success) throw new Error(result.message || '更新音源脚本失败');
            continue;
        }
        // 同一脚本可能已在另一逻辑名称下安装，避免重复注册执行。
        if (
            currentSources.some(
                (source) => source.code === record.script && !uninstalled.has(source.sourceHash),
            )
        ) {
            continue;
        }
        if (typeof bridge.installPluginFromCode !== 'function') {
            throw new Error('当前版本无法导入音源脚本');
        }
        const result = await bridge.installPluginFromCode(record.script);
        if (!result.success) throw new Error(result.message || '导入音源脚本失败');
    }

    if (activeBefore && !uninstalled.has(activeBefore) && bridge.setActiveSourceHash) {
        const after = await bridge.getInstalledLxSources();
        if (after.some((source) => source.sourceHash === activeBefore)) {
            await Promise.resolve(bridge.setActiveSourceHash(activeBefore));
        }
    }
}
