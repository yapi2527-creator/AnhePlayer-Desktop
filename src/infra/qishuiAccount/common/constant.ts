export const CONTEXT_BRIDGE_KEY = '@infra/qishui-account';

/** 与 Rust commands/qishui.rs 的 QISHUI_SESSION_CHANGED 保持一致 */
export const QISHUI_SESSION_CHANGED = 'QISHUI_SESSION_CHANGED';

export function isQishuiSessionChanged(error: unknown): boolean {
    const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
    return message === QISHUI_SESSION_CHANGED || message.includes(QISHUI_SESSION_CHANGED);
}

/** 与 Rust 命令名约定；协议调整时只需改这里 */
export const QISHUI_COMMANDS = {
    session: 'qishui_session',
    createQr: 'qishui_login_create_qr',
    checkQr: 'qishui_login_check_qr',
    completeQr: 'qishui_login_complete',
    logout: 'qishui_logout',
    playlists: 'qishui_playlists',
    playlistTracks: 'qishui_playlist_tracks',
} as const;
