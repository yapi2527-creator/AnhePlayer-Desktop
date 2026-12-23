/**
 * appConfig — 一次性偏好升级
 *
 * QQ 音乐 / 酷狗概念版 / 汽水音乐入口默认隐藏。老用户的 hiddenNavItems 数组已经存在时，
 * 仅靠默认值不会补上新入口，因此用独立标记做一次性合并：
 * - 只补 QQ / 酷狗概念版 / 汽水，不覆盖用户对网易云、电台的既有选择；
 * - 标记写入后不再执行，用户后续手动显示入口不会被再次隐藏。
 *
 * 酷狗概念版与汽水账号专区分批上线；已完成旧版默认入口升级的老用户仍需
 * 各自补一次新入口隐藏，因此使用独立的一次性迁移标记。
 */
import type { HiddenNavItem, IAppConfig } from '@appTypes/infra/appConfig';

export const DEFAULT_HIDDEN_NAV_ITEMS: HiddenNavItem[] = [
    'qq-music',
    'kugou-music',
    'qishui-music',
];

export interface HiddenNavMigrationResult {
    config: IAppConfig;
    changed: boolean;
}

export function migrateHiddenNavItems(config: IAppConfig): HiddenNavMigrationResult {
    let nextConfig = config;
    let changed = false;

    if (config['customize.hiddenNavDefaultsApplied'] !== true) {
        const current = Array.isArray(config['customize.hiddenNavItems'])
            ? config['customize.hiddenNavItems']
            : [];
        nextConfig = {
            ...nextConfig,
            'customize.hiddenNavItems': Array.from(
                new Set([...current, ...DEFAULT_HIDDEN_NAV_ITEMS]),
            ),
            'customize.hiddenNavDefaultsApplied': true,
        };
        changed = true;
    }

    if (config['customize.hiddenKugouNavApplied'] !== true) {
        const current = Array.isArray(nextConfig['customize.hiddenNavItems'])
            ? nextConfig['customize.hiddenNavItems']
            : [];
        nextConfig = {
            ...nextConfig,
            'customize.hiddenNavItems': Array.from(new Set([...current, 'kugou-music'])),
            'customize.hiddenKugouNavApplied': true,
        };
        changed = true;
    }

    if (config['customize.hiddenQishuiNavApplied'] !== true) {
        const current = Array.isArray(nextConfig['customize.hiddenNavItems'])
            ? nextConfig['customize.hiddenNavItems']
            : [];
        nextConfig = {
            ...nextConfig,
            'customize.hiddenNavItems': Array.from(new Set([...current, 'qishui-music'])),
            'customize.hiddenQishuiNavApplied': true,
        };
        changed = true;
    }

    return { config: nextConfig, changed };
}
