/**
 * pluginManager — Renderer 层
 *
 * 提供插件管理的渲染进程 API：
 * - 双阶段初始化：先用本地缓存显示首帧，再异步加载最新数据
 * - jotai 状态管理：见 store.ts（pluginsAtom、pluginMetaAtom）
 * - callPluginMethod：统一方法调用
 * - adapters.getMediaSource：带音质回退的获取音源
 * - React Hooks：见 hooks.ts（usePlugins、usePluginMeta 等）
 */

import type {
    ICallPluginMethodParams,
    IGetMediaSourceParams,
    IGetMediaSourceResult,
    IPluginLoadFailure,
    IPluginMetaAll,
    IActivateSourceGroupParams,
} from '@appTypes/infra/pluginManager';
import { QUALITY_KEYS, LOCAL_PLUGIN_HASH } from '@common/constant';
import i18n from '@infra/i18n/renderer';
import logger from '@infra/logger/renderer';
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { CONTEXT_BRIDGE_KEY } from '../common/constant';
import { matchesPluginPlatform } from '../common/mediaUtil';
import { formatLxFailureMessage } from '../common/lxFailureText';
import { sortByPluginOrder } from '../common/sortByOrder';
import type { IPluginRollbackInfo } from '../common/pluginRollback';
import {
    describeLxFailure,
    withLxTimeout,
    type LxFailure,
    type LxMediaFailure,
    type LxPluginUpdateNotice,
} from '../common/lxRuntime';
import {
    store,
    pluginsAtom,
    pluginLoadFailuresAtom,
    pluginMetaAtom,
    pluginAvailabilityAtom,
    activeSourceHashAtom,
    pluginUpdateAlertsAtom,
    pluginUpdateAlertQueueAtom,
} from './store';
import type { IPluginAvailabilityResult } from './store';

export interface IPluginReplaceResult {
    success: boolean;
    message?: string;
    version?: string;
    sourceHash?: string;
    sourceName?: string;
}

// ─── Tauri Bridge 接口类型 ───

interface IMod {
    callPluginMethod(params: ICallPluginMethodParams): Promise<any>;
    installPlugin(urlOrPath: string): Promise<{ success: boolean; message?: string }>;
    installPluginFromCode?(code: string): Promise<{ success: boolean; message?: string }>;
    uninstallPlugin(hash: string): Promise<{ success: boolean; message?: string }>;
    updatePlugin(hash: string): Promise<IPluginReplaceResult>;
    replacePlugin?(targetSourceHash: string, urlOrPath: string): Promise<IPluginReplaceResult>;
    replacePluginFromCode?(targetSourceHash: string, code: string): Promise<IPluginReplaceResult>;
    getPluginRollbackInfo(sourceHash: string): Promise<IPluginRollbackInfo>;
    rollbackPlugin(
        sourceHash: string,
    ): Promise<{ success: boolean; message?: string; version?: string }>;
    updateAllPlugins(): Promise<{ updated: number; failed: number }>;
    getAllPlugins(): Promise<IPlugin.IPluginDelegate[]>;
    getPluginLoadFailures(): Promise<IPluginLoadFailure[]>;
    retryLoadPlugin(fileId: string): Promise<boolean>;
    setActiveSourceHash?(sourceHash: string): Promise<void>;
    activateSourceGroup?(params: IActivateSourceGroupParams): Promise<void>;
    getSourceSelectionRevision?(): number;
    getActiveSourceHash?(): Promise<string>;
    setPluginMeta(hash: string, meta: Partial<IPlugin.IPluginMeta>): Promise<void>;
    batchSetPluginMeta(
        updates: Array<{ hash: string; meta: Partial<IPlugin.IPluginMeta> }>,
    ): Promise<void>;
    getAllPluginMeta(): Promise<IPluginMetaAll>;
    getCachedPlugins(): IPlugin.IPluginDelegate[] | null;
    getLyric(musicItem: IMusic.IMusicItem): Promise<ILyric.ILyricSource | null>;
    getMediaSource(
        params: IGetMediaSourceParams & { hash: string },
    ): Promise<IGetMediaSourceResult | null>;
    onPluginListChanged(callback: (plugins: IPlugin.IPluginDelegate[]) => void): () => void;
    onPluginUpdateAlert(callback: (notice: LxPluginUpdateNotice) => void): () => void;
}

const mod = window[CONTEXT_BRIDGE_KEY as any] as unknown as IMod;

// ─── 内部状态 ───

/** 初始化完成标志 */
let isInitialized = false;

/** 插件就绪 Promise（异步数据加载完成后 resolve） */
let readyResolve: (() => void) | null = null;
const readyPromise = new Promise<void>((resolve) => {
    readyResolve = resolve;
});

// ─── 初始化 ───

/**
 * 双阶段初始化。
 * Phase 1: 从本地缓存同步加载首帧数据。
 * Phase 2: 异步获取最新数据并更新状态。
 */
async function setup(): Promise<void> {
    if (isInitialized) return;
    isInitialized = true;

    // Phase 1: 缓存首帧
    const cached = mod.getCachedPlugins();
    if (cached) {
        store.set(pluginsAtom, cached);
    }

    // 注册监听
    mod.onPluginListChanged((plugins) => {
        store.set(pluginsAtom, plugins);
        pruneStaleUpdateAlerts(plugins);
    });

    // Phase 2: 异步获取最新数据
    try {
        const [plugins, meta, activeHash, loadFailures] = await Promise.all([
            mod.getAllPlugins(),
            mod.getAllPluginMeta(),
            mod.getActiveSourceHash ? mod.getActiveSourceHash() : Promise.resolve(''),
            mod.getPluginLoadFailures(),
        ]);

        store.set(pluginsAtom, plugins);
        store.set(pluginLoadFailuresAtom, loadFailures);
        store.set(pluginMetaAtom, meta);
        if (activeHash) {
            store.set(activeSourceHashAtom, activeHash);
        } else if (plugins.length > 0) {
            const firstLx = plugins.find((p) => p.hash !== LOCAL_PLUGIN_HASH);
            if (firstLx?.sourceHash) {
                store.set(activeSourceHashAtom, firstLx.sourceHash);
            }
        }
    } catch (err) {
        console.error('[PluginManager Renderer] Failed to load initial data:', err);
    }

    readyResolve?.();
}

// ─── 核心 API ───

/** 等待插件数据就绪 */
function whenReady(): Promise<void> {
    return readyPromise;
}

/** 调用插件方法 */
async function callPluginMethod<
    T extends keyof IPlugin.IPluginInstanceMethods = keyof IPlugin.IPluginInstanceMethods,
>(
    params: ICallPluginMethodParams<T>,
): Promise<Awaited<ReturnType<IPlugin.IPluginInstanceMethods[T]>>> {
    return mod.callPluginMethod(params);
}

/** 桥接层发生替换/安装/卸载/回退后同步 meta 与当前激活音源，避免旧 sourceHash 残留。 */
async function syncPluginStateFromBridge(): Promise<void> {
    try {
        const [meta, activeHash] = await Promise.all([
            mod.getAllPluginMeta(),
            mod.getActiveSourceHash ? mod.getActiveSourceHash() : Promise.resolve(''),
        ]);
        store.set(pluginMetaAtom, meta);
        if (typeof activeHash === 'string') {
            store.set(activeSourceHashAtom, activeHash);
        }
    } catch (err) {
        console.error('[PluginManager Renderer] Failed to sync state from bridge:', err);
    }
}

function pruneStaleUpdateAlerts(plugins: IPlugin.IPluginDelegate[]): void {
    const validHashes = new Set(plugins.map((p) => p.sourceHash).filter(Boolean) as string[]);
    const currentAlerts = store.get(pluginUpdateAlertsAtom);
    const alertKeys = Object.keys(currentAlerts);
    if (alertKeys.some((key) => !validHashes.has(key))) {
        const nextAlerts: Record<string, LxPluginUpdateNotice> = {};
        for (const key of alertKeys) {
            if (validHashes.has(key)) nextAlerts[key] = currentAlerts[key];
        }
        store.set(pluginUpdateAlertsAtom, nextAlerts);
    }

    const currentQueue = store.get(pluginUpdateAlertQueueAtom);
    if (currentQueue.some((key) => !validHashes.has(key))) {
        store.set(
            pluginUpdateAlertQueueAtom,
            currentQueue.filter((key) => validHashes.has(key)),
        );
    }
}

/** 记录音源更新通知；仅在当前音源启用且未被标记忽略时才返回 true 以便入队弹窗。 */
function recordPluginUpdateAlert(
    notice: LxPluginUpdateNotice,
    options?: { enqueue?: boolean },
): void {
    if (!notice.sourceHash) return;
    store.set(pluginUpdateAlertsAtom, {
        ...store.get(pluginUpdateAlertsAtom),
        [notice.sourceHash]: notice,
    });
    if (options?.enqueue) {
        const queue = store.get(pluginUpdateAlertQueueAtom);
        if (!queue.includes(notice.sourceHash)) {
            store.set(pluginUpdateAlertQueueAtom, [...queue, notice.sourceHash]);
        }
    }
}

function removePluginUpdateAlertFromQueue(sourceHash: string): void {
    const queue = store.get(pluginUpdateAlertQueueAtom);
    if (queue.includes(sourceHash)) {
        store.set(
            pluginUpdateAlertQueueAtom,
            queue.filter((item) => item !== sourceHash),
        );
    }
}

function clearPluginUpdateAlert(sourceHash: string): void {
    const current = store.get(pluginUpdateAlertsAtom);
    if (Object.prototype.hasOwnProperty.call(current, sourceHash)) {
        const next = { ...current };
        delete next[sourceHash];
        store.set(pluginUpdateAlertsAtom, next);
    }
    removePluginUpdateAlertFromQueue(sourceHash);
}

function isSourceEnabled(sourceHash: string): boolean {
    const delegates = store
        .get(pluginsAtom)
        .filter((p) => p.sourceHash === sourceHash && p.hash !== LOCAL_PLUGIN_HASH);
    if (delegates.length === 0) return true;
    const meta = store.get(pluginMetaAtom);
    return delegates.some((d) => meta[d.hash]?.enabled !== false);
}

/** 安装插件 */
async function installPlugin(urlOrPath: string): Promise<{ success: boolean; message?: string }> {
    const result = await mod.installPlugin(urlOrPath);
    if (result.success) await syncPluginStateFromBridge();
    return result;
}

/** 以代码内容安装插件（WebView2 拖拽无真实路径时的通道；非 Tauri 环境返回失败） */
async function installPluginFromCode(
    code: string,
): Promise<{ success: boolean; message?: string }> {
    if (typeof mod.installPluginFromCode !== 'function') {
        return { success: false, message: 'Not supported in current environment' };
    }
    const result = await mod.installPluginFromCode(code);
    if (result.success) await syncPluginStateFromBridge();
    return result;
}

/** 仅重新读取和加载失败的已安装脚本。 */
async function retryLoadPlugin(fileId: string): Promise<boolean> {
    const success = await mod.retryLoadPlugin(fileId);
    store.set(pluginLoadFailuresAtom, await mod.getPluginLoadFailures());
    return success;
}

/** 卸载插件 */
async function uninstallPlugin(hash: string): Promise<{ success: boolean; message?: string }> {
    const result = await mod.uninstallPlugin(hash);
    if (result.success) await syncPluginStateFromBridge();
    return result;
}

/** 更新插件 */
async function updatePlugin(hash: string): Promise<IPluginReplaceResult> {
    const result = await mod.updatePlugin(hash);
    if (result.success) await syncPluginStateFromBridge();
    return result;
}

/** 人工选择本地脚本文件或网络链接替换指定音源 */
async function replacePlugin(
    targetSourceHash: string,
    urlOrPath: string,
): Promise<IPluginReplaceResult> {
    if (typeof mod.replacePlugin !== 'function') {
        return { success: false, message: 'Not supported in current environment' };
    }
    const result = await mod.replacePlugin(targetSourceHash, urlOrPath);
    if (result.success) {
        clearPluginUpdateAlert(targetSourceHash);
        await syncPluginStateFromBridge();
    }
    return result;
}

/** 直接以脚本内容替换指定音源 */
async function replacePluginFromCode(
    targetSourceHash: string,
    code: string,
): Promise<IPluginReplaceResult> {
    if (typeof mod.replacePluginFromCode !== 'function') {
        return { success: false, message: 'Not supported in current environment' };
    }
    const result = await mod.replacePluginFromCode(targetSourceHash, code);
    if (result.success) {
        clearPluginUpdateAlert(targetSourceHash);
        await syncPluginStateFromBridge();
    }
    return result;
}

/** 查询是否存在单代上一版 */
async function getPluginRollbackInfo(sourceHash: string): Promise<IPluginRollbackInfo> {
    return mod.getPluginRollbackInfo(sourceHash);
}

/** 回退到本地保存的上一版 */
async function rollbackPlugin(
    sourceHash: string,
): Promise<{ success: boolean; message?: string; version?: string }> {
    const result = await mod.rollbackPlugin(sourceHash);
    if (result.success) {
        clearPluginUpdateAlert(sourceHash);
        await syncPluginStateFromBridge();
    }
    return result;
}

/** 批量更新全部插件 */
async function updateAllPlugins(): Promise<{ updated: number; failed: number }> {
    const result = await mod.updateAllPlugins();
    if (result.updated > 0) await syncPluginStateFromBridge();
    return result;
}

/** 设置插件 meta（排序、用户变量等） */
async function setPluginMeta(hash: string, meta: Partial<IPlugin.IPluginMeta>): Promise<void> {
    await mod.setPluginMeta(hash, meta);

    // 本地更新 meta atom
    const currentMeta = store.get(pluginMetaAtom);
    store.set(pluginMetaAtom, {
        ...currentMeta,
        [hash]: { ...currentMeta[hash], ...meta },
    });
}

/**
 * 批量设置插件 meta（单次 IPC + 单次落盘）。
 * 先同步更新本地 atom（确保 UI 即时响应），再异步持久化到磁盘。
 * 如果 IPC 失败则回滚 atom 到之前的状态；联动操作可要求继续向上传递错误。
 */
async function batchSetPluginMeta(
    updates: Array<{ hash: string; meta: Partial<IPlugin.IPluginMeta> }>,
    options?: { throwOnError?: boolean },
): Promise<void> {
    // 保存旧值以备回滚
    const previousMeta = store.get(pluginMetaAtom);

    // 先同步更新本地 atom
    const newMeta = { ...previousMeta };
    for (const { hash, meta } of updates) {
        newMeta[hash] = { ...newMeta[hash], ...meta };
    }
    store.set(pluginMetaAtom, newMeta);

    // 再异步持久化
    try {
        await mod.batchSetPluginMeta(updates);
    } catch (err) {
        // IPC 失败则回滚
        console.error('[PluginManager Renderer] batchSetPluginMeta failed, rolling back:', err);
        store.set(pluginMetaAtom, previousMeta);
        if (options?.throwOnError) throw err;
    }
}

/** 获取当前插件列表（快照） */
function getPlugins(): IPlugin.IPluginDelegate[] {
    return store.get(pluginsAtom);
}

/** 获取当前插件 meta（快照） */
function getPluginMeta(): IPluginMetaAll {
    return store.get(pluginMetaAtom);
}

/** 通过 hash 获取单个插件 */
function getPluginByHash(hash: string): IPlugin.IPluginDelegate | undefined {
    return store.get(pluginsAtom).find((p) => p.hash === hash);
}

/** 通过 platform 获取单个插件（优先当前激活音源） */
function getPluginByPlatform(platform: string): IPlugin.IPluginDelegate | undefined {
    const activeHash = store.get(activeSourceHashAtom);
    const plugins = store.get(pluginsAtom);
    if (activeHash) {
        const match = plugins.find(
            (p) => p.sourceHash === activeHash && matchesPluginPlatform(p, platform),
        );
        if (match) return match;
    }
    const meta = store.get(pluginMetaAtom);
    const enabled = plugins.find(
        (p) => matchesPluginPlatform(p, platform) && meta[p.hash]?.enabled !== false,
    );
    if (enabled) return enabled;
    return plugins.find((p) => matchesPluginPlatform(p, platform));
}

/** 设置当前激活的音源源文件哈希 */
async function setActiveSourceHash(sourceHash: string): Promise<void> {
    const previous = store.get(activeSourceHashAtom);
    store.set(activeSourceHashAtom, sourceHash);
    try {
        if (mod.setActiveSourceHash) {
            await mod.setActiveSourceHash(sourceHash);
        }
    } catch (error) {
        store.set(activeSourceHashAtom, previous);
        throw error;
    }
}

async function activateSourceGroup(
    params: IActivateSourceGroupParams,
    options?: { signal?: AbortSignal; guard?: () => boolean },
): Promise<void> {
    const signal = options?.signal ?? params.signal;
    const assertCurrent = () => {
        if (signal?.aborted || options?.guard?.() === false)
            throw new Error('Source default save cancelled');
    };
    assertCurrent();
    const previousActive = store.get(activeSourceHashAtom);
    const previousMeta = store.get(pluginMetaAtom);
    if (!mod.activateSourceGroup) {
        throw new Error('Conditional source activation is unavailable');
    }
    try {
        await mod.activateSourceGroup({ ...params, signal });
        const plugins = store.get(pluginsAtom);
        const nextMeta = { ...previousMeta };
        for (const plugin of plugins) {
            if (!plugin.sourceHash) continue;
            nextMeta[plugin.hash] = {
                ...nextMeta[plugin.hash],
                enabled: plugin.sourceHash === params.sourceHash,
            };
        }
        store.set(pluginMetaAtom, nextMeta);
        store.set(activeSourceHashAtom, params.sourceHash);
    } catch (error) {
        // 期间主人已经手动换源时，旧请求不能用旧 atom 快照覆盖新选择。
        if (getSourceSelectionRevision() === params.expectedSelectionEpoch) {
            store.set(activeSourceHashAtom, previousActive);
            store.set(pluginMetaAtom, previousMeta);
        }
        throw error;
    }
}

function getSourceSelectionRevision(): number {
    return mod.getSourceSelectionRevision?.() ?? 0;
}

const getSourceSelectionEpoch = getSourceSelectionRevision;

/** 获取当前激活的音源源文件哈希 */
function getActiveSourceHash(): string {
    return store.get(activeSourceHashAtom);
}

/**
 * 获取支持指定方法的插件列表。
 * @param enabledOnly 仅返回已启用的插件（默认 true）
 */
function getSupportedPlugin(
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
    enabledOnly = true,
): IPlugin.IPluginDelegate[] {
    const meta = enabledOnly ? store.get(pluginMetaAtom) : null;
    return store
        .get(pluginsAtom)
        .filter(
            (p) =>
                p.supportedMethod.includes(featureMethod) &&
                (!meta || meta[p.hash]?.enabled !== false),
        );
}

/**
 * 获取支持指定方法的插件列表（按 meta.order 排序）。
 * @param enabledOnly 仅返回已启用的插件（默认 true）
 */
function getSortedSupportedPlugin(
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
    enabledOnly = true,
): IPlugin.IPluginDelegate[] {
    const meta = store.get(pluginMetaAtom);
    return sortByPluginOrder(
        store
            .get(pluginsAtom)
            .filter(
                (p) =>
                    p.supportedMethod.includes(featureMethod) &&
                    (!enabledOnly || meta[p.hash]?.enabled !== false),
            ),
        meta,
    );
}

/**
 * 获取支持搜索功能的插件列表（可选按搜索类型过滤）。
 * @param enabledOnly 仅返回已启用的插件（默认 true）
 */
function getSearchablePlugins(
    supportedSearchType?: IMedia.SupportMediaType,
    enabledOnly = true,
): IPlugin.IPluginDelegate[] {
    return getSupportedPlugin('search', enabledOnly).filter((p) =>
        supportedSearchType && p.supportedSearchType
            ? p.supportedSearchType.includes(supportedSearchType)
            : true,
    );
}

/**
 * 获取支持搜索功能的已排序插件列表。
 * @param enabledOnly 仅返回已启用的插件（默认 true）
 */
function getSortedSearchablePlugins(
    supportedSearchType?: IMedia.SupportMediaType,
    enabledOnly = true,
): IPlugin.IPluginDelegate[] {
    return getSortedSupportedPlugin('search', enabledOnly).filter((p) =>
        supportedSearchType && p.supportedSearchType
            ? p.supportedSearchType.includes(supportedSearchType)
            : true,
    );
}

/** 判断指定 platform 的插件是否支持某个方法 */
function isSupportFeatureMethod(
    platform: string,
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
): boolean {
    if (!platform) return false;
    return (
        store
            .get(pluginsAtom)
            .find((p) => p.platform === platform)
            ?.supportedMethod?.includes(featureMethod) ?? false
    );
}

/** 获取插件的 primaryKey 定义 */
function getPluginPrimaryKey(pluginItem: { platform?: string }): string[] {
    return store.get(pluginsAtom).find((p) => p.platform === pluginItem.platform)?.primaryKey ?? [];
}

// ─── Adapters ───

/** 适配器命名空间，封装需要额外业务逻辑的方法 */
const adapters = {
    /**
     * 获取音源（带音质回退和重试）。
     * 实际处理在 bridge runtime（直接调用插件，无多次 bridge 开销）。
     *
     * @example
     * ```ts
     * const result = await pluginManager.adapters.getMediaSource({
     *     hash,
     *     musicItem,
     *     quality: 'high',
     *     qualityOrder: ['high', 'standard', 'low'],
     *     qualityFallbackOrder: 'lower',
     * });
     * ```
     */
    async getMediaSource(
        params: IGetMediaSourceParams & { hash: string },
    ): Promise<IGetMediaSourceResult | null> {
        return mod.getMediaSource(params);
    },

    /**
     * 获取歌词（含多步回退：本地文件 → 插件 → lrcUrl）。
     * 实际处理在 bridge runtime（需要文件访问），通过 bridge 调用。
     *
     * @example
     * ```ts
     * const lyric = await pluginManager.adapters.getLyric(musicItem);
     * ```
     */
    async getLyric(musicItem: IMusic.IMusicItem): Promise<ILyric.ILyricSource | null> {
        return mod.getLyric(musicItem);
    },
};

// ─── 音源可用性检测 ───

/** 单次探测超时（毫秒）：搜索 + 取播放地址 + 拉流校验 */
const CHECK_TIMEOUT = 45_000;
const CHECK_SEARCH_TIMEOUT = 5_000;
const CHECK_PROBE_RESERVE = 5_000;
/** 并发探测数，避免同时打满多个音源接口 */
const CHECK_CONCURRENCY = 4;
/**
 * 搜索探测关键词：优先使用免费歌曲，避免只命中热门 VIP 曲目。
 * 首轮失败后还会尝试后续关键词与固定测试歌曲。
 */
const CHECK_SEARCH_QUERIES = ['小手牵大手', '海阔天空', '周杰伦'];

export interface IPluginCheckSummary {
    available: number;
    unavailable: number;
    unsupported: number;
}

/**
 * 无搜索能力的插件使用的固定测试歌曲。
 * 字段与洛雪 musicInfo 对齐，插件按 hash/songmid/contentId 等取源。
 */
const TEST_MUSIC: Record<string, IMusic.IMusicItem> = {
    wy: {
        platform: 'wy',
        id: '1357375695',
        songmid: 1357375695,
        title: '海阔天空',
        artist: 'Beyond',
        album: '乐与怒',
    },
    tx: {
        platform: 'tx',
        id: '001yS0N33yPm1B',
        songmid: '001yS0N33yPm1B',
        strMediaMid: '002MX8Ea4e5RDS',
        title: '海阔天空',
        artist: 'BEYOND',
    },
    kw: {
        platform: 'kw',
        id: '321946135',
        songmid: 321946135,
        hash: 'MUSIC_321946135',
        title: '海阔天空',
        artist: 'G.E.M.邓紫棋',
    },
    kg: {
        platform: 'kg',
        id: 'C41E80A18D1448FA47086372999C7F43',
        hash: 'C41E80A18D1448FA47086372999C7F43',
        songmid: 3261014,
        title: '海阔天空',
        artist: 'BEYOND',
    },
    mg: {
        platform: 'mg',
        id: '6005752DXKE',
        songmid: '6005752DXKE',
        copyrightId: '6005752DXKE',
        contentId: '600913000009337537',
        albumId: '1133556323',
        title: '海阔天空',
        artist: 'Beyond',
    },
} as unknown as Record<string, IMusic.IMusicItem>;

/** 判断响应类型是否明显不是音频（错误页、JSON 报错体等） */
function isNonAudioContentType(contentType: string): boolean {
    const type = (contentType || '').toLowerCase();
    if (!type) return false;
    return (
        type.startsWith('text/') ||
        type.startsWith('image/') ||
        type.includes('json') ||
        type.includes('xml') ||
        type.includes('html')
    );
}

/** Range 请求只检查响应头，不下载媒体。 */
async function probeMediaSource(
    media: IPlugin.IMediaSourceResult,
    timeout: number,
): Promise<LxFailure | undefined> {
    const headers: Record<string, string> = { ...(media.headers || {}) };
    if (media.userAgent) headers['user-agent'] = media.userAgent;

    const result = await withLxTimeout(
        tauriInvoke<{
            statusCode: number;
            contentType: string;
        } | null>('probe_media_url', { url: media.url, headers, timeout }),
        timeout,
    );
    if (!result) return { code: 'invalid-response' };
    const status = result.statusCode;
    if (status !== 200 && status !== 206) return { code: 'http-status', status };
    if (isNonAudioContentType(result.contentType)) {
        const contentType = result.contentType.toLowerCase();
        return {
            code: 'invalid-response',
            status,
            content: contentType.includes('html')
                ? 'html'
                : contentType.includes('json')
                  ? 'json'
                  : 'text',
        };
    }
}

function formatCheckFailure(stage: 'search' | 'resolve' | 'probe', failure: LxFailure): string {
    return (
        formatLxFailureMessage(
            failure,
            (key, options) => String(i18n.t(key, options as never)),
            stage,
        ) ?? i18n.t('plugin.source_check_failed')
    );
}

/**
 * 检测单个平台音源是否真的能播放。
 * 流程：搜索（或固定测试歌曲）→ 完整取源 → 拉流探活。
 */
async function checkSinglePlugin(hash: string): Promise<IPluginAvailabilityResult> {
    const plugin = getPluginByHash(hash);
    if (!plugin) {
        return { state: 'unavailable', message: '插件未加载', checkedAt: Date.now() };
    }

    // 没有取源能力（如纯搜索插件）无法判断播放能力
    if (!plugin.supportedMethod.includes('getMediaSource')) {
        return {
            state: 'unsupported',
            message: i18n.t('plugin.source_check_no_playback'),
            checkedAt: Date.now(),
        };
    }

    const startedAt = performance.now();
    const remaining = () => Math.floor(CHECK_TIMEOUT - (performance.now() - startedAt));
    let stage: 'search' | 'resolve' | 'probe' = 'search';
    let lastFailure: LxFailure | LxMediaFailure = { code: 'no-url' };
    let attempted = 0;

    const failed = (failure: LxFailure | LxMediaFailure): IPluginAvailabilityResult => {
        logger.warn('[lx-plugin]', {
            event: 'source-check-failed',
            stage,
            hash,
            failure,
            attempted,
            elapsedMs: Math.round(performance.now() - startedAt),
        });
        return {
            state: 'unavailable',
            message: formatCheckFailure(stage, failure),
            checkedAt: Date.now(),
        };
    };

    // 固定测试曲始终兜底：搜索不可用时仍能检测，搜索到的曲目也只是多候选的一部分。
    const sourceKey = plugin.lxSourceKey ?? plugin.platform;
    const fixedCandidates: IMusic.IMusicItem[] = TEST_MUSIC[sourceKey]
        ? [TEST_MUSIC[sourceKey] as unknown as IMusic.IMusicItem]
        : [];
    let candidates: IMusic.IMusicItem[] = [...fixedCandidates];
    if (
        plugin.supportedMethod.includes('search') &&
        (!plugin.supportedSearchType || plugin.supportedSearchType.includes('music'))
    ) {
        for (const query of CHECK_SEARCH_QUERIES) {
            if (remaining() <= CHECK_PROBE_RESERVE + 2_000) break;
            try {
                const searched = await withLxTimeout(
                    callPluginMethod({
                        hash,
                        method: 'search',
                        args: [query, 1, 'music'],
                        timeoutMs: CHECK_SEARCH_TIMEOUT,
                    }),
                    CHECK_SEARCH_TIMEOUT,
                );
                const list = Array.isArray(searched)
                    ? searched
                    : Array.isArray(searched?.data)
                      ? searched.data
                      : [];
                candidates = candidates.concat(
                    list.filter((item): item is IMusic.IMusicItem => {
                        if (!item || typeof item !== 'object') return false;
                        const record = item as Record<string, unknown>;
                        return ['id', 'songmid', 'hash', 'rid', 'copyrightId', 'contentId'].some(
                            (key) => record[key] != null && record[key] !== '',
                        );
                    }),
                );
            } catch (error) {
                lastFailure = describeLxFailure(error);
            }
        }
    }

    // 搜索结果与固定曲会重复，按 ID 去重，避免重复撞同一个失败后端。
    const seen = new Set<string>();
    candidates = candidates.filter((item) => {
        const key = [item.id, item.songmid, item.hash, item.rid, item.copyrightId, item.contentId]
            .map((value) => String(value ?? ''))
            .join('|');
        if (!key.replace(/\|/g, '')) return false;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    if (!candidates.length) {
        if (lastFailure.code !== 'no-url') return failed(lastFailure);
        return {
            state: 'unsupported',
            message: i18n.t('plugin.source_check_no_test_music'),
            checkedAt: Date.now(),
        };
    }

    // 逐首尝试，任一搜索结果能取源并拉流成功即视为平台可用。
    for (const musicItem of candidates) {
        if (remaining() <= CHECK_PROBE_RESERVE + 1_000) break;
        attempted++;
        stage = 'resolve';
        let resolveFailure: LxMediaFailure | undefined;
        const budgetMs = Math.min(15_000, remaining() - CHECK_PROBE_RESERVE);
        if (budgetMs <= 0) {
            lastFailure = { code: 'timeout' };
            break;
        }
        let media: IGetMediaSourceResult | null;
        try {
            media = await withLxTimeout(
                adapters.getMediaSource({
                    hash,
                    musicItem,
                    quality: 'standard',
                    qualityOrder: QUALITY_KEYS,
                    qualityFallbackOrder: 'lower',
                    budgetMs,
                    exactSource: true,
                    onFailure: (detail) => {
                        resolveFailure = detail;
                    },
                }),
                remaining(),
            );
        } catch (error) {
            lastFailure = describeLxFailure(error);
            continue;
        }
        if (!media?.url) {
            lastFailure = resolveFailure ?? { code: 'no-url' };
            continue;
        }

        stage = 'probe';
        const probeTimeout = Math.min(12_000, remaining());
        if (probeTimeout <= 0) {
            lastFailure = { code: 'timeout' };
            break;
        }
        const probeFailure = await probeMediaSource(media, probeTimeout);
        if (probeFailure) {
            lastFailure = probeFailure;
            continue;
        }
        return { state: 'available', checkedAt: Date.now() };
    }

    return failed(lastFailure);
}

/**
 * 批量检测音源可用性。
 * 检测过程中实时写入 pluginAvailabilityAtom，UI 可展示「检测中」。
 */
async function checkPluginsAvailability(hashes: string[]): Promise<IPluginCheckSummary> {
    const summary: IPluginCheckSummary = { available: 0, unavailable: 0, unsupported: 0 };
    const queue = [...new Set(hashes)];

    // 先整体置为检测中
    const initial = { ...store.get(pluginAvailabilityAtom) };
    for (const hash of queue) {
        initial[hash] = { state: 'checking' };
    }
    store.set(pluginAvailabilityAtom, initial);

    // 简单的并发池，避免一次性发起过多网络请求
    const workers = Array.from({ length: Math.min(CHECK_CONCURRENCY, queue.length) }, async () => {
        while (queue.length > 0) {
            const hash = queue.shift()!;
            const result = await checkSinglePlugin(hash);
            store.set(pluginAvailabilityAtom, {
                ...store.get(pluginAvailabilityAtom),
                [hash]: result,
            });

            if (result.state === 'available') summary.available++;
            else if (result.state === 'unsupported') summary.unsupported++;
            else summary.unavailable++;
        }
    });
    await Promise.all(workers);

    return summary;
}

// ─── 导出 ───

export type { IPluginAvailabilityResult, PluginAvailabilityState } from './store';

const pluginManager = {
    setup,
    whenReady,
    callPluginMethod,
    onPluginUpdateAlert: (callback: (notice: LxPluginUpdateNotice) => void) =>
        mod.onPluginUpdateAlert(callback),
    recordPluginUpdateAlert,
    removePluginUpdateAlertFromQueue,
    clearPluginUpdateAlert,
    isSourceEnabled,
    checkPluginsAvailability,
    installPlugin,
    installPluginFromCode,
    retryLoadPlugin,
    uninstallPlugin,
    updatePlugin,
    replacePlugin,
    replacePluginFromCode,
    getPluginRollbackInfo,
    rollbackPlugin,
    updateAllPlugins,
    setActiveSourceHash,
    activateSourceGroup,
    getSourceSelectionRevision,
    getSourceSelectionEpoch,
    getActiveSourceHash,
    setPluginMeta,
    batchSetPluginMeta,
    getPlugins,
    getPluginMeta,
    getPluginByHash,
    getPluginByPlatform,
    getSupportedPlugin,
    getSortedSupportedPlugin,
    getSearchablePlugins,
    getSortedSearchablePlugins,
    isSupportFeatureMethod,
    getPluginPrimaryKey,
    adapters,
};

export default pluginManager;
