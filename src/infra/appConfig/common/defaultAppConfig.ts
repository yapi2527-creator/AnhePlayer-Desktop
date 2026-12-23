/**
 * appConfig — 默认配置值
 *
 * 提供应用配置的默认值，作为配置加载失败或重置时的回退。
 */
import { DEFAULT_RADIO_MODE } from '@common/radioBrowser';
import type { IAppConfig } from '@appTypes/infra/appConfig';

const defaultAppConfig: IAppConfig = {
    '$schema-version': 1,
    'playMusic.whenQualityMissing': 'lower',
    'playMusic.defaultQuality': 'standard',
    'playMusic.clickMusicList': 'replace',
    'playMusic.caseSensitiveInSearch': false,
    'playMusic.whenDeviceRemoved': 'play',
    'playMusic.autoMatchCover': true,
    'playMusic.audioFadeEnabled': true,
    'playMusic.audioFadeDurationMs': 500,
    'radio.mode': DEFAULT_RADIO_MODE,
    'radio.domesticRegion': '',
    'radio.bitrate': 'all',
    'radio.internationalCountryCode': 'CN',
    'radio.internationalLanguage': 'chinese',
    'normal.closeBehavior': 'minimize',
    'normal.checkUpdate': true,
    'normal.maxHistoryLength': 30,
    'normal.cacheSizeLimitMB': 1024,
    'normal.autoClearCache': true,
    'download.defaultQuality': 'standard',
    'download.whenQualityMissing': 'lower',
    'download.filenameFormat': 'title-artist',
    'kugou.lxDownloadSourceHash': '',
    'kugou.lxDownloadQuality': '',
    'lyric.enableDesktopLyric': false,
    'lyric.enableEffects': false,
    'lyric.alwaysOnTop': true,
    'lyric.lockLyric': false,
    'lyric.fontData': null,
    'lyric.fontColor': '#ffffff',
    'lyric.strokeColor': '#f5c542',
    'lyric.fontSize': 48,
    'lyric.autoMatch': true,
    'shortCut.enableLocal': true,
    'shortCut.enableGlobal': false,
    'download.concurrency': 5,
    'normal.musicListHideColumns': ['duration'],
    // 本地音乐沿用移动端默认：按入库时间倒序展示
    'localMusic.sortBy': 'createdAt',
    'localMusic.sortDescending': true,
    'backup.resumeBehavior': 'append',
    'backup.webdav.autoSync': false,
    'backup.webdav.syncSongs': true,
    'backup.webdav.syncRadio': true,
    'backup.webdav.syncOnlinePlaylists': true,
    'backup.webdav.syncLxSources': false,
    'normal.language': 'zh-CN',
    'customize.brandName': '',
    'customize.startupPage': 'favorite',
    // 第三方音乐账号入口默认隐藏；网易云与电台保持原有默认可见
    'customize.hiddenNavItems': ['qq-music', 'kugou-music', 'qishui-music'],
    'customize.hiddenNavDefaultsApplied': false,
    // 分批上线的账号入口分别迁移，兼容已经完成旧版默认入口升级的用户
    'customize.hiddenKugouNavApplied': false,
    'customize.hiddenQishuiNavApplied': false,
    // 默认保留模糊观感；开启后走 global.scss 的 :root.no-blur 降级
    'customize.reduceBlur': false,
    // 默认直连；用户可在设置 → 网络里手动填写 HTTP 代理
    'network.proxy.enabled': false,
    'network.proxy.host': '',
    'network.proxy.port': '',
    'network.proxy.username': '',
    'network.proxy.password': '',
};

export default defaultAppConfig;
