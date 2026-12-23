import { useState, useEffect, useCallback, useRef } from 'react';
import { CONTEXT_BRIDGE_KEY } from './common/constant';
import type {
    IQishuiAccountBridge,
    IQishuiAccountStatus,
    IQishuiPlaylistPage,
    IQishuiPlaylistTracks,
    IQishuiQrCheck,
    IQishuiQrTicket,
} from '@appTypes/infra/qishuiAccount';

// Tauri bridge 在入口模块加载时同步注入
const mod = (typeof window !== 'undefined'
    ? (window as any)[CONTEXT_BRIDGE_KEY]
    : undefined) as unknown as IQishuiAccountBridge | undefined;

const DISCONNECTED: IQishuiAccountStatus = { connected: false, profile: null, scope: null };

class QishuiAccountRenderer {
    public async getStatus(force?: boolean): Promise<IQishuiAccountStatus> {
        if (!mod) return DISCONNECTED;
        return mod.getStatus(force);
    }

    public async createQr(): Promise<IQishuiQrTicket> {
        if (!mod) throw new Error('汽水音乐账号服务不可用');
        return mod.createQr();
    }

    public async checkQr(token: string): Promise<IQishuiQrCheck> {
        if (!mod) throw new Error('汽水音乐账号服务不可用');
        return mod.checkQr(token);
    }

    public async completeQrLogin(authCode: string): Promise<IQishuiAccountStatus> {
        if (!mod) throw new Error('汽水音乐账号服务不可用');
        return mod.completeQrLogin(authCode);
    }

    public async logout(): Promise<boolean> {
        if (!mod) return false;
        return mod.logout();
    }

    public async getPlaylists(
        collected: boolean,
        expectedScope: string,
    ): Promise<IQishuiPlaylistPage> {
        if (!mod) return { items: [] };
        return mod.getPlaylists(collected, expectedScope);
    }

    public async getPlaylistTracks(
        playlistId: string,
        cursor: string | null,
        expectedScope: string,
    ): Promise<IQishuiPlaylistTracks> {
        if (!mod) return { title: '', songs: [], nextCursor: null };
        return mod.getPlaylistTracks(playlistId, cursor, expectedScope);
    }

    public onStatusChanged(callback: (status: IQishuiAccountStatus) => void): () => void {
        if (!mod) return () => {};
        return mod.onStatusChanged(callback);
    }
}

const qishuiAccount = new QishuiAccountRenderer();
export default qishuiAccount;

/**
 * React Hook: 监听汽水音乐账号状态。
 * refresh 会在需要时重新读取原生会话并更新本 Hook 的状态。
 */
export function useQishuiAccountStatus() {
    const [status, setStatus] = useState<IQishuiAccountStatus>(DISCONNECTED);
    const requestId = useRef(0);

    const refresh = useCallback(async (force = true) => {
        const id = ++requestId.current;
        const next = await qishuiAccount.getStatus(force);
        if (id === requestId.current) setStatus(next);
        return next;
    }, []);

    useEffect(() => {
        const unsub = qishuiAccount.onStatusChanged((newStatus) => {
            requestId.current++;
            setStatus(newStatus);
        });
        void refresh(false);

        return () => {
            requestId.current++;
            unsub();
        };
    }, [refresh]);

    return { status, refresh };
}
