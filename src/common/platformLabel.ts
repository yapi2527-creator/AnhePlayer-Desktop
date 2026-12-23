export const PLATFORM_LABEL_MAP: Record<string, string> = {
    kw: '酷我音乐',
    kg: '酷狗音乐',
    kg_concept: '酷狗概念版',
    tx: 'QQ音乐',
    wy: '网易云音乐',
    mg: '咪咕音乐',
    qs: '汽水',
    qishui: '汽水',
    subsonic: '音乐服务器',
    bili: 'B站',
    local: '本地音乐',
};

/** 将平台标识（如 wy / kw / kg）转换为可展示的平台名称。 */
export function getPlatformLabel(platform?: string): string {
    const value = (platform ?? '').trim();
    if (!value) return '';
    const code = value.startsWith('subsonic:') ? 'subsonic' : value;
    return PLATFORM_LABEL_MAP[code] ?? PLATFORM_LABEL_MAP[code.toLowerCase()] ?? value;
}

export function formatSourcePlatform(
    platform: string,
    lxSourceKey?: string,
    includeCode = true,
): string {
    const code = (lxSourceKey || platform || '').trim();
    const name = getPlatformLabel(code) || platform;
    return includeCode && name && name !== code ? `${name} (${code})` : name || code;
}
