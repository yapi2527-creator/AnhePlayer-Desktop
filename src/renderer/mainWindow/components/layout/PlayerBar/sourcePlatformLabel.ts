import { formatSourcePlatform } from '@common/platformLabel';

export { formatSourcePlatform };

export function getPlaybackPlatformLabel(
    plugins: readonly IPlugin.IPluginDelegate[],
    platform?: string,
    pluginHash?: string,
    includeCode = true,
): string | undefined {
    const plugin = pluginHash
        ? plugins.find((candidate) => candidate.hash === pluginHash)
        : undefined;
    // 同目录切换可能仍保留原曲的平台名，实际线路以提供音频的 delegate 为准。
    if (plugin) return formatSourcePlatform(plugin.platform, plugin.lxSourceKey, includeCode);
    return platform ? formatSourcePlatform(platform, undefined, includeCode) : undefined;
}
