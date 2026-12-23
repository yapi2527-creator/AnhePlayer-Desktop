/**
 * Tauri 桥接：汽水音乐账号
 *
 * 凭据、加密存储与账号接口都在 Rust 侧（commands/qishui.rs）完成，前端只拿展示资料与曲目目录。
 * 所有账号私有列表请求都带 expectedScope，原生侧拒绝跨账号请求；
 * 渲染层再叠加会话代数/请求序号，双重阻止旧数据回填。
 */
import {
    CONTEXT_BRIDGE_KEY,
    isQishuiSessionChanged,
    QISHUI_COMMANDS,
    QISHUI_SESSION_CHANGED,
} from '@infra/qishuiAccount/common/constant';
import {
    normalizeQishuiPlaylistPage,
    normalizeQishuiPlaylistTracks,
    normalizeQishuiProfile,
    normalizeQishuiQrCheck,
    normalizeQishuiQrTicket,
} from '@infra/qishuiAccount/common/normalize';
import type {
    IQishuiAccountBridge,
    IQishuiAccountStatus,
    IQishuiPlaylistPage,
    IQishuiPlaylistTracks,
    IQishuiQrCheck,
    IQishuiQrTicket,
} from '@appTypes/infra/qishuiAccount';
import { tauriInvoke } from '../ipc';

const DISCONNECTED: IQishuiAccountStatus = { connected: false, profile: null, scope: null };

function errorMessage(error: unknown, fallback: string): string {
    const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
    // 原生错误只透出受控的中文提示，不展示底层 URL、Header 或堆栈。
    return message && /[一-鿿]/.test(message) ? message : fallback;
}

export function registerQishuiAccountBridge(): void {
    const listeners = new Set<(status: IQishuiAccountStatus) => void>();
    let cachedStatus: IQishuiAccountStatus = DISCONNECTED;
    let generation = 0;
    let statusSequence = 0;
    let signingOut = false;

    const emit = (status: IQishuiAccountStatus) => {
        // 登录/退出广播优先于在途查询，迟到的读取或失败回退不能覆盖新状态。
        statusSequence++;
        cachedStatus = status;
        for (const listener of listeners) {
            try {
                listener(status);
            } catch {
                // 单个监听器异常不能让账号状态广播中断；不记录原生错误明细。
            }
        }
    };

    const readSession = async (
        fallback = cachedStatus,
        force = false,
    ): Promise<IQishuiAccountStatus> => {
        try {
            const view = await tauriInvoke<unknown>(QISHUI_COMMANDS.session, { force });
            if (!view || typeof view !== 'object') return DISCONNECTED;
            const record = view as Record<string, unknown>;
            const profile = normalizeQishuiProfile(record.profile);
            const scope = typeof record.scope === 'string' ? record.scope : '';
            if (!profile || !scope) return DISCONNECTED;
            return { connected: true, profile, scope };
        } catch {
            // 读取本地会话失败时保留上次状态，避免页面闪回登录引导。
            return fallback;
        }
    };

    const refreshStatus = async (force = false): Promise<IQishuiAccountStatus> => {
        if (signingOut) return DISCONNECTED;
        const started = generation;
        const sequence = ++statusSequence;
        const status = await readSession(cachedStatus, force);
        if (started !== generation || sequence !== statusSequence) return cachedStatus;
        cachedStatus = status;
        return status;
    };

    const statusFromLoginResult = (raw: unknown): IQishuiAccountStatus => {
        if (!raw || typeof raw !== 'object') return DISCONNECTED;
        const record = raw as Record<string, unknown>;
        const profile = normalizeQishuiProfile(record.profile);
        const scope = typeof record.scope === 'string' ? record.scope : '';
        return profile && scope ? { connected: true, profile, scope } : DISCONNECTED;
    };

    /**
     * 原生侧检测到会话与 expectedScope 不匹配时返回 QISHUI_SESSION_CHANGED。
     * 这里先重新读取会话并广播最新状态，再抛出稳定错误码供页面刷新/清空列表。
     */
    const invokeWithSessionGuard = async <T>(
        command: string,
        args?: Record<string, unknown>,
    ): Promise<T> => {
        if (signingOut) throw new Error(QISHUI_SESSION_CHANGED);
        const started = generation;
        try {
            const result = await tauriInvoke<T>(command, args);
            if (started !== generation) throw new Error(QISHUI_SESSION_CHANGED);
            return result;
        } catch (error) {
            if (isQishuiSessionChanged(error)) {
                if (started === generation) {
                    const current = await readSession(DISCONNECTED, true);
                    if (started === generation) emit(current);
                }
                throw new Error(QISHUI_SESSION_CHANGED);
            }
            throw new Error(errorMessage(error, '汽水音乐账号数据暂不可用'));
        }
    };

    const mod: IQishuiAccountBridge = {
        getStatus: refreshStatus,

        createQr: async (): Promise<IQishuiQrTicket> => {
            try {
                return normalizeQishuiQrTicket(
                    await tauriInvoke<unknown>(QISHUI_COMMANDS.createQr),
                );
            } catch (error) {
                throw new Error(errorMessage(error, '获取汽水登录二维码失败，请稍后重试'));
            }
        },

        checkQr: async (token: string): Promise<IQishuiQrCheck> => {
            try {
                return normalizeQishuiQrCheck(
                    await tauriInvoke<unknown>(QISHUI_COMMANDS.checkQr, { token }),
                );
            } catch (error) {
                throw new Error(errorMessage(error, '查询汽水扫码状态失败，请稍后重试'));
            }
        },

        completeQrLogin: async (authCode: string): Promise<IQishuiAccountStatus> => {
            if (signingOut) throw new Error(QISHUI_SESSION_CHANGED);
            const started = ++generation;
            try {
                const raw = await tauriInvoke<unknown>(QISHUI_COMMANDS.completeQr, { authCode });
                if (started !== generation) throw new Error(QISHUI_SESSION_CHANGED);
                const status = statusFromLoginResult(raw);
                if (status.connected) emit(status);
                return status;
            } catch (error) {
                if (isQishuiSessionChanged(error)) throw new Error(QISHUI_SESSION_CHANGED);
                throw new Error(errorMessage(error, '汽水授权登录失败，请稍后重试'));
            }
        },

        logout: async (): Promise<boolean> => {
            generation++;
            signingOut = true;
            emit(DISCONNECTED);
            try {
                await tauriInvoke(QISHUI_COMMANDS.logout);
                return true;
            } catch {
                return false;
            } finally {
                signingOut = false;
            }
        },

        getPlaylists: async (
            collected: boolean,
            expectedScope: string,
        ): Promise<IQishuiPlaylistPage> => {
            const raw = await invokeWithSessionGuard<unknown>(QISHUI_COMMANDS.playlists, {
                collected,
                expectedScope,
            });
            return normalizeQishuiPlaylistPage(raw);
        },

        getPlaylistTracks: async (
            playlistId: string,
            cursor: string | null,
            expectedScope: string,
        ): Promise<IQishuiPlaylistTracks> => {
            const raw = await invokeWithSessionGuard<unknown>(QISHUI_COMMANDS.playlistTracks, {
                playlistId,
                cursor,
                expectedScope,
            });
            return normalizeQishuiPlaylistTracks(raw);
        },

        onStatusChanged: (callback) => {
            listeners.add(callback);
            return () => {
                listeners.delete(callback);
            };
        },
    };

    (window as any)[CONTEXT_BRIDGE_KEY] = mod;
}
