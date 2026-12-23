import pluginManager from '@infra/pluginManager/renderer';
import { matchesPluginPlatform } from '@infra/pluginManager/common/mediaUtil';
import downloadManager from '@infra/downloadManager/renderer';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import i18n from '@infra/i18n/renderer';
import { lxDownloadMusic } from './common/lxDownload';

export interface IKugouLxDownloadOptions {
    quality?: IMusic.IQualityKey;
    sourceHash?: string;
}

function findKugouSourcePlugins() {
    return pluginManager
        .getSortedSupportedPlugin('getMediaSource')
        .filter((item) => matchesPluginPlatform(item, 'kg'));
}

/**
 * 酷狗概念版下载边界：仅在用户显式选择洛雪下载时，
 * 通过白名单转换后的 kg 曲目交给支持酷狗的洛雪插件，不进入通用下载音源链路。
 */
export async function downloadConceptSongsWithLx(
    songs: IMusic.IMusicItem[],
    options: IKugouLxDownloadOptions = {},
): Promise<boolean> {
    if (songs.length === 0) return false;
    const candidates = findKugouSourcePlugins();
    const plugin = options.sourceHash
        ? candidates.find(
              (item) => item.hash === options.sourceHash || item.sourceHash === options.sourceHash,
          )
        : candidates[0];
    if (!plugin) {
        showToast(i18n.t('kugou.lx_download_plugin_missing'), { type: 'warn' });
        return false;
    }
    const quality = options.quality ?? 'standard';
    let added = 0;
    let lastError: unknown = null;
    for (const song of songs) {
        try {
            const musicItem = lxDownloadMusic(song);
            await downloadManager.addTask({
                musicItem,
                quality,
                sourceHash: plugin.hash,
                kugouConcept: true,
            });
            added += 1;
        } catch (error) {
            lastError = error;
        }
    }
    if (added > 0) {
        showToast(i18n.t('kugou.lx_download_added'), { type: 'info' });
        return true;
    }
    const message =
        lastError instanceof Error && lastError.message
            ? lastError.message
            : i18n.t('kugou.lx_download_failed');
    showToast(message, { type: 'warn' });
    return false;
}

export async function downloadConceptSongWithLx(
    song: IMusic.IMusicItem,
    options: IKugouLxDownloadOptions = {},
): Promise<boolean> {
    return downloadConceptSongsWithLx([song], options);
}
