import {
    ACCOUNT_COLLECTED_SONGS_PATH,
    ACCOUNT_DETAIL_PATH,
    ACCOUNT_DETAIL_ROUTER,
    ACCOUNT_LIST_PATH,
    ACCOUNT_LIST_ROUTER,
    ACCOUNT_QUERY,
    ACCOUNT_SONGS_PATH,
    KugouAccountPagination,
    collectedSongsQuery,
    detailBody,
    detailCounts,
    listBody,
    playlists as parseAccountPlaylists,
    songs as parseAccountSongs,
    songsBody,
} from './accountPlaylists';
import { KugouApi, KugouApiError } from './api';
import {
    decryptDevice,
    decryptLogin,
    encryptDevice,
    encryptHex,
    encryptLogin,
    parameterKey,
    rsa,
    randomKey,
    mid as computeMid,
    utf8Text,
} from './crypto';
import {
    number,
    obj,
    parseJsonPreservingIds,
    rows as jsonRows,
    text,
    type JsonObject,
} from './json';
import * as lyricsProtocol from './lyrics';
import {
    DEFAULT_QUALITY,
    KugouPlaybackError,
    normalizeQuality,
    query as buildPlaybackQuery,
    resolvedStream,
    unavailable as playbackUnavailable,
    urls as playbackUrls,
} from './playback';
import * as parser from './parser';
import {
    KUGOU_CONCEPT_SOURCE,
    KugouAccountSelectionError,
    type IKugouAccountPage,
    type IKugouAccountPlaylist,
    type IKugouAccountState,
    type IKugouClaimRecord,
    type IKugouCollection,
    type IKugouCollectionPage,
    type IKugouHomeData,
    type IKugouLoginAccount,
    type IKugouPreferenceStore,
    type IKugouQrLogin,
    type IKugouQrStatus,
    type IKugouResolvedStream,
    type IKugouSession,
    type IKugouSessionStore,
    type IKugouSongPage,
    type IKugouTrackInfo,
    type IKugouTransport,
    type KugouClaimStatus,
    type KugouClaimTrigger,
    type KugouCollectionType,
    type KugouPlaybackQuality,
    type KugouRadioModeKey,
} from './types';

const DEVICE = 'Pixel 7';
const BRAND = 'google';
const MANUFACTURER = 'Google';
const MAX_PAGES = 200;
const RENEW_INTERVAL_MS = 20 * 60 * 60 * 1000;
const RENEW_RETRY_MS = 30 * 60 * 1000;
const CLAIM_RETRY_MS = 15 * 60 * 1000;
const SERVER_TIME_LIMIT_MS = 2 * 24 * 60 * 60 * 1000;

export const RADIO_MODES: Array<{
    key: KugouRadioModeKey;
    apiValue: string;
    title: string;
    subtitle: string;
    playlistId: string;
}> = [
    {
        key: 'heart',
        apiValue: 'normal',
        title: '红心电台',
        subtitle: '根据你的口味持续刷新',
        playlistId: 'kgc_radio_normal',
    },
    {
        key: 'niche',
        apiValue: 'small',
        title: '小众电台',
        subtitle: '给你一点不那么主流的惊喜',
        playlistId: 'kgc_radio_small',
    },
    {
        key: 'peak',
        apiValue: 'peak',
        title: '速览电台',
        subtitle: '切到更带劲的高能推荐频道',
        playlistId: 'kgc_radio_peak',
    },
];

export function radioModeOf(
    playlistId: string | undefined | null,
    title?: string | null,
): KugouRadioModeKey | null {
    const found = RADIO_MODES.find((mode) => mode.playlistId === playlistId);
    if (found) return found.key;
    if (playlistId === undefined || playlistId === null || playlistId === '') {
        return title === '红心电台' ? 'heart' : null;
    }
    return null;
}

export function createEmptySession(): IKugouSession {
    const uuid =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
    return {
        guid: uuid.replace(/-/g, ''),
        dfid: '',
        userId: '0',
        token: '',
        t1: '',
        nickname: '',
        vipType: '0',
        vipToken: '',
        renewedAt: 0,
        accountScope: '',
        accountExpired: false,
    };
}

function newScope(): string {
    return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function normalizeSession(raw: Partial<IKugouSession> | null | undefined): IKugouSession {
    const base = createEmptySession();
    const next: IKugouSession = {
        guid: typeof raw?.guid === 'string' && raw.guid ? raw.guid : base.guid,
        dfid: typeof raw?.dfid === 'string' ? raw.dfid : '',
        userId: typeof raw?.userId === 'string' && raw.userId ? raw.userId : '0',
        token: typeof raw?.token === 'string' ? raw.token : '',
        t1: typeof raw?.t1 === 'string' ? raw.t1 : '',
        nickname: typeof raw?.nickname === 'string' ? raw.nickname : '',
        vipType: typeof raw?.vipType === 'string' ? raw.vipType : '0',
        vipToken: typeof raw?.vipToken === 'string' ? raw.vipToken : '',
        renewedAt: typeof raw?.renewedAt === 'number' ? raw.renewedAt : 0,
        accountScope: typeof raw?.accountScope === 'string' ? raw.accountScope : '',
        accountExpired: raw?.accountExpired === true,
    };
    if (isSessionLoggedIn(next) && !next.accountScope) next.accountScope = newScope();
    return next;
}

export function isSessionLoggedIn(session: IKugouSession): boolean {
    return session.userId !== '0' && session.userId.trim() !== '' && session.token.trim() !== '';
}

function claimDay(serverNow: number): string {
    const format = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    });
    return format.format(new Date(serverNow));
}

function isAuthExpiredError(error: unknown): error is KugouApiError {
    return error instanceof KugouApiError && error.authenticationExpired;
}

function errorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message) return error.message;
    if (typeof error === 'string' && error) return error;
    return fallback;
}

export interface IKugouServiceDeps {
    transport: IKugouTransport;
    sessionStore: IKugouSessionStore;
    preferenceStore: IKugouPreferenceStore;
    device?: string;
    now?: () => number;
}

export class KugouConceptService {
    private readonly api: KugouApi;
    private readonly sessionStore: IKugouSessionStore;
    private readonly prefs: IKugouPreferenceStore;
    private readonly device: string;
    private readonly listeners = new Set<(state: IKugouAccountState) => void>();
    private session: IKugouSession = createEmptySession();
    private state: IKugouAccountState = {
        status: 'RESTORING',
        userId: null,
        nickname: '',
        vipDescription: '',
        autoClaimVip: true,
        claimStatus: 'IDLE',
        claimMessage: '',
        lastClaimCheck: null,
        lastClaimAt: null,
        lastClaimTrigger: null,
        lastClaimDay: '',
        error: null,
        accountScope: null,
    };
    private restored: Promise<void> | null = null;
    private version = 0;
    private readonly qrVersions = new Map<string, number>();
    private readonly accountPlaylists = new Map<string, IKugouAccountPlaylist>();
    private readonly accountSongsSources = new Map<string, string>();
    private devicePromise: Promise<void> | null = null;
    private renewalPromise: Promise<void> | null = null;
    private claimPromise: Promise<KugouClaimStatus> | null = null;
    private sessionWriteQueue: Promise<void> = Promise.resolve();

    constructor(deps: IKugouServiceDeps) {
        this.sessionStore = deps.sessionStore;
        this.prefs = deps.preferenceStore;
        this.device = deps.device ?? DEVICE;
        this.api = new KugouApi(deps.transport, () => this.session);
        this.state = { ...this.state, autoClaimVip: this.prefs.get('auto_claim') !== '0' };
    }

    public subscribe(listener: (state: IKugouAccountState) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    public getState(): IKugouAccountState {
        return this.state;
    }

    public getSession(): IKugouSession {
        return this.session;
    }

    private setState(patch: Partial<IKugouAccountState>): void {
        this.state = { ...this.state, ...patch };
        for (const listener of this.listeners) {
            try {
                listener(this.state);
            } catch {
                // 状态订阅异常不能打断协议处理。
            }
        }
    }

    private claimRecordKey(userId: string): string {
        return `claim_result_${userId}`;
    }

    private persistClaimRecord(): void {
        if (!isSessionLoggedIn(this.session)) return;
        const status = this.state.claimStatus;
        if (status === 'IDLE' || status === 'CHECKING') return;
        const record: IKugouClaimRecord = {
            day: this.state.lastClaimDay || claimDay(this.api.serverNow),
            status,
            message: this.state.claimMessage,
            checkedAt: this.state.lastClaimCheck,
            claimedAt: this.state.lastClaimAt,
            trigger: this.state.lastClaimTrigger,
        };
        try {
            this.prefs.set(this.claimRecordKey(this.session.userId), JSON.stringify(record));
        } catch {
            // 本地读取失败时不影响本次领取结果展示。
        }
    }

    private hydrateClaimRecord(userId: string): void {
        const raw = this.prefs.get(this.claimRecordKey(userId));
        if (!raw) return;
        try {
            const record = JSON.parse(raw) as Partial<IKugouClaimRecord>;
            const status = record?.status;
            if (
                status !== 'CLAIMED' &&
                status !== 'ALREADY_CLAIMED' &&
                status !== 'NOT_CLAIMED' &&
                status !== 'INELIGIBLE' &&
                status !== 'ERROR' &&
                status !== 'NEED_LOGIN' &&
                status !== 'NEED_OFFICIAL_APP'
            ) {
                return;
            }
            const trigger =
                record.trigger === 'auto' ||
                record.trigger === 'manual' ||
                record.trigger === 'check'
                    ? record.trigger
                    : null;
            this.setState({
                claimStatus: status,
                claimMessage: typeof record.message === 'string' ? record.message : '',
                lastClaimCheck: typeof record.checkedAt === 'number' ? record.checkedAt : null,
                lastClaimAt: typeof record.claimedAt === 'number' ? record.claimedAt : null,
                lastClaimTrigger: trigger,
                lastClaimDay: typeof record.day === 'string' ? record.day : '',
            });
        } catch {
            // 损坏的历史领取记录直接忽略。
        }
    }

    private setClaimState(patch: Partial<IKugouAccountState>, trigger?: KugouClaimTrigger): void {
        this.setState(trigger ? { ...patch, lastClaimTrigger: trigger } : patch);
        this.persistClaimRecord();
    }

    public initialize(): Promise<void> {
        if (this.restored) return this.restored;
        this.setState({ status: 'RESTORING', error: null });
        let restoredOk = false;
        this.restored = (async () => {
            try {
                const saved = await this.sessionStore.read();
                this.session = normalizeSession(saved);
                await this.writeSession(this.session);
                this.version += 1;
                this.publishSession();
                if (isSessionLoggedIn(this.session)) {
                    this.hydrateClaimRecord(this.session.userId);
                }
                restoredOk = true;
            } catch {
                this.session = createEmptySession();
                this.version += 1;
                this.setState({
                    status: 'SIGNED_OUT',
                    error: '酷狗账号恢复失败，请重新登录',
                });
            }
        })();
        // 恢复完成即释放 awaitRestored；后续网络刷新异步执行，避免 refreshAccount 等待 restored 造成死锁。
        void this.restored.then(async () => {
            if (!restoredOk) return;
            if (isSessionLoggedIn(this.session)) {
                await this.optional(() => this.refreshAccount());
            }
            this.onForeground();
        });
        return this.restored;
    }

    public async awaitRestored(): Promise<void> {
        if (!this.restored) await this.initialize();
        else await this.restored;
    }

    private async optional<T>(action: () => Promise<T>): Promise<T | null> {
        try {
            return await action();
        } catch {
            return null;
        }
    }

    private publishSession(): void {
        const changedScope =
            this.state.accountScope !== this.session.accountScope ||
            !isSessionLoggedIn(this.session);
        if (changedScope) {
            this.accountPlaylists.clear();
            this.accountSongsSources.clear();
        }
        const loggedIn = isSessionLoggedIn(this.session);
        const status = !loggedIn
            ? 'SIGNED_OUT'
            : this.session.accountExpired
              ? 'EXPIRED'
              : 'SIGNED_IN';
        this.setState({
            status,
            userId: loggedIn ? this.session.userId : null,
            nickname: this.session.nickname,
            accountScope: loggedIn ? this.session.accountScope : null,
            autoClaimVip: this.prefs.get('auto_claim') !== '0',
            error: null,
        });
    }

    private async save(next: IKugouSession): Promise<void> {
        await this.writeSession(next);
        this.session = next;
        this.version += 1;
        this.publishSession();
    }

    private checkVersion(expected: number): void {
        if (this.version !== expected) throw new Error('酷狗账号已变化，请重试');
    }

    private async ensureDevice(): Promise<void> {
        await this.awaitRestored();
        if (this.session.dfid) return;
        if (this.devicePromise) return this.devicePromise;
        const run = (async () => {
            const expected = this.version;
            const devicePayload = {
                availableRamSize: 4 * 1024 * 1024 * 1024,
                availableRomSize: 32 * 1024 * 1024 * 1024,
                availableSDSize: 32 * 1024 * 1024 * 1024,
                basebandVer: '',
                batteryLevel: 80,
                batteryStatus: 3,
                brand: BRAND,
                manufacturer: MANUFACTURER,
                device: this.device,
                buildSerial: 'unknown',
                imei: this.session.guid,
                imsi: '',
                uuid: this.session.guid,
            };
            const key = randomKey(6);
            const encrypted = encryptDevice(JSON.stringify(devicePayload), key);
            const p = rsa(
                JSON.stringify({
                    aes: key,
                    uid: this.session.userId,
                    token: this.session.token,
                }),
            );
            const raw = await this.api.raw({
                path: '/risk/v2/r_register_dev',
                query: { part: '1', platid: '1', p },
                body: encrypted,
                post: true,
                host: 'userservice.kugou.com',
                includeAccount: false,
            });
            let decoded: JsonObject | null = null;
            try {
                const parsed = parseJsonPreservingIds(utf8Text(raw.bytes));
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    decoded = parsed as JsonObject;
                }
            } catch {
                decoded = null;
            }
            if (!decoded) {
                try {
                    const parsed = parseJsonPreservingIds(decryptDevice(raw.bytes, key));
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        decoded = parsed as JsonObject;
                    }
                } catch {
                    decoded = null;
                }
            }
            if (!decoded) throw new Error('酷狗设备注册失败');
            this.api.ensureSuccess(decoded);
            const dfid = text(obj(decoded, 'data'), 'dfid');
            if (!dfid) throw new Error('酷狗没有返回设备注册信息，请稍后重试');
            this.checkVersion(expected);
            await this.save({ ...this.session, dfid });
        })();
        this.devicePromise = run;
        try {
            await run;
        } finally {
            if (this.devicePromise === run) this.devicePromise = null;
        }
    }

    private accountUnavailable(): boolean {
        return !isSessionLoggedIn(this.session) || this.state.status === 'EXPIRED';
    }

    private async requireAccount(): Promise<void> {
        await this.awaitRestored();
        if (this.accountUnavailable()) {
            throw new Error('请前往设置登录酷狗账号');
        }
        await this.renewSessionIfNeeded();
        if (this.accountUnavailable()) {
            throw new Error('请前往设置登录酷狗账号');
        }
    }

    private async completeLogin(data: JsonObject, expected: number): Promise<void> {
        this.checkVersion(expected);
        const userId = text(data, 'userid', 'kugouid');
        const token = text(data, 'token');
        if (!userId || userId === '0' || !token) {
            throw new Error('酷狗登录响应缺少有效账号信息');
        }
        await this.save({
            ...this.session,
            userId,
            token,
            t1: text(data, 't1'),
            nickname: text(data, 'nickname', 'nick_name'),
            vipType: text(data, 'vip_type'),
            vipToken: text(data, 'vip_token'),
            renewedAt: this.api.serverNow,
            accountScope: newScope(),
            accountExpired: false,
        });
        this.setState({
            claimStatus: 'IDLE',
            claimMessage: '',
            lastClaimCheck: null,
            lastClaimAt: null,
            lastClaimTrigger: null,
            lastClaimDay: '',
            vipDescription: '',
        });
        this.hydrateClaimRecord(userId);
        this.onForeground();
        void this.optional(() => this.refreshAccount());
    }

    private unpackLogin(data: JsonObject, key: string): JsonObject {
        const encrypted = text(data, 'secu_params');
        if (!encrypted) return data;
        const decodedText = decryptLogin(encrypted, key);
        let decrypted: JsonObject | null = null;
        try {
            const parsed = JSON.parse(decodedText) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                decrypted = parsed as JsonObject;
            }
        } catch {
            decrypted = null;
        }
        return { ...data, ...(decrypted ?? { token: decodedText }) };
    }

    private async renewSessionIfNeeded(force = false, expectedVersion?: number): Promise<void> {
        if (this.renewalPromise) return this.renewalPromise;
        const run = (async () => {
            await this.ensureDevice();
            if (expectedVersion !== undefined && this.version !== expectedVersion) return;
            const current = this.session;
            if (!isSessionLoggedIn(current) || this.state.status === 'EXPIRED') return;
            const now = this.api.serverNow;
            if (
                !force &&
                current.renewedAt > 0 &&
                now - current.renewedAt >= 0 &&
                now - current.renewedAt < RENEW_INTERVAL_MS
            ) {
                return;
            }
            const attemptKey = `renew_attempt_${current.userId}`;
            const lastAttempt = Number(this.prefs.get(attemptKey) ?? 0);
            if (!force && now - lastAttempt >= 0 && now - lastAttempt < RENEW_RETRY_MS) {
                return;
            }
            const expected = this.version;
            this.prefs.set(attemptKey, String(now));
            try {
                const key = randomKey(16);
                const time = now;
                const body = {
                    dfid: current.dfid || '-',
                    p3: encryptHex(
                        JSON.stringify({
                            clienttime: Math.trunc(time / 1000),
                            token: current.token,
                        }),
                        'c24f74ca2820225badc01946dba4fdf7',
                        'adc01946dba4fdf7',
                    ),
                    plat: 1,
                    t1: encryptHex(
                        `${current.t1}|${time}`,
                        '5e4ef500e9597fe004bd09a46d8add98',
                        '04bd09a46d8add98',
                    ),
                    t2: encryptHex(
                        `${current.guid}|0f607264fc6318a92b9e13c65db7cd3c||${this.device}|${time}`,
                        'fd14b35e3f81af3817a20ae7adae7020',
                        '17a20ae7adae7020',
                    ),
                    t3: 'MCwwLDAsMCwwLDAsMCwwLDA=',
                    pk: rsa(JSON.stringify({ clienttime_ms: time, key }), true).toUpperCase(),
                    params: encryptLogin('{}', key),
                    userid: current.userId,
                    clienttime_ms: time,
                    dev: this.device,
                };
                const response = await this.api.request({
                    path: '/v5/login_by_token',
                    router: 'login.user.kugou.com',
                    body,
                    sessionOverride: current,
                });
                this.checkVersion(expected);
                const data = this.unpackLogin(obj(response, 'data'), key);
                const userId = text(data, 'userid', 'kugouid') || current.userId;
                const token = text(data, 'token');
                if (userId !== current.userId || !token) {
                    throw new Error('酷狗续期响应未确认原账号，请重新登录');
                }
                this.checkVersion(expected);
                await this.save({
                    ...current,
                    token,
                    t1: text(data, 't1') || current.t1,
                    vipType: text(data, 'vip_type') || current.vipType,
                    vipToken: text(data, 'vip_token') || current.vipToken,
                    renewedAt: this.api.serverNow,
                });
            } catch (error) {
                this.checkVersion(expected);
                if (isAuthExpiredError(error)) {
                    await this.markExpired();
                } else {
                    this.setState({ error: '账号安全续期暂未完成，可稍后重试或重新登录' });
                }
                throw error;
            }
        })();
        this.renewalPromise = run;
        try {
            await run;
        } finally {
            if (this.renewalPromise === run) this.renewalPromise = null;
        }
    }

    private async markExpired(): Promise<void> {
        this.accountPlaylists.clear();
        this.accountSongsSources.clear();
        const next: IKugouSession = {
            ...this.session,
            accountScope: newScope(),
            accountExpired: true,
        };
        this.session = next;
        this.version += 1;
        this.setState({
            status: 'EXPIRED',
            accountScope: next.accountScope,
            claimStatus: 'NEED_LOGIN',
            error: '酷狗登录已失效，请重新登录',
            lastClaimCheck: this.api.serverNow,
            lastClaimDay: claimDay(this.api.serverNow),
        });
        this.persistClaimRecord();
        try {
            await this.writeSession(next);
        } catch {
            // 过期状态保存失败不阻止界面提示重新登录。
        }
    }

    public async createQrLogin(): Promise<IKugouQrLogin> {
        await this.ensureDevice();
        const expected = this.version;
        const body = await this.api.request({
            path: '/v2/qrcode',
            host: 'login-user.kugou.com',
            web: true,
            includeAccount: false,
            query: {
                appid: '1001',
                type: '1',
                plat: '4',
                srcappid: '2919',
                qrcode_txt: 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=3116&',
            },
        });
        this.checkVersion(expected);
        const key = text(obj(body, 'data'), 'qrcode');
        if (!key) throw new Error('酷狗未返回登录二维码');
        this.qrVersions.set(key, expected);
        return {
            key,
            url: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=3116&qrcode=${encodeURIComponent(key)}`,
        };
    }

    public async checkQrLogin(key: string): Promise<IKugouQrStatus> {
        const expected = this.qrVersions.get(key);
        if (expected === undefined) throw new Error('二维码已失效，请刷新');
        this.checkVersion(expected);
        const body = await this.api.request({
            path: '/v2/get_userinfo_qrcode',
            host: 'login-user.kugou.com',
            web: true,
            includeAccount: false,
            query: { plat: '4', appid: '3116', srcappid: '2919', qrcode: key },
        });
        this.checkVersion(expected);
        const data = obj(body, 'data');
        const status = number(data, 'status') ?? 1;
        if (status === 4) {
            await this.completeLogin(data, expected);
            this.qrVersions.clear();
        } else if (status === 0) {
            this.qrVersions.delete(key);
        }
        return {
            status,
            message:
                status === 0
                    ? '二维码已过期'
                    : status === 2
                      ? '已扫码，请在酷狗确认授权'
                      : status === 4
                        ? '登录成功'
                        : '请用酷狗扫描二维码',
        };
    }

    public async requestSms(mobile: string): Promise<void> {
        if (!/^1\d{10}$/.test(mobile)) throw new Error('请输入正确的手机号');
        await this.ensureDevice();
        await this.api.request({
            path: '/v7/send_mobile_code',
            router: 'login.user.kugou.com',
            post: true,
            includeAccount: false,
            body: { businessid: 5, mobile, plat: 3 },
        });
    }

    public async loginWithSms(mobile: string, code: string, userId?: string | null): Promise<void> {
        if (!/^1\d{10}$/.test(mobile) || !/^\d{4,8}$/.test(code)) {
            throw new Error('请检查手机号和验证码');
        }
        await this.ensureDevice();
        const expected = this.version;
        const time = this.api.serverNow;
        const key = randomKey(16);
        const encrypted = encryptLogin(JSON.stringify({ mobile, code }), key);
        const t1 = encryptHex(`|${time}`, '5e4ef500e9597fe004bd09a46d8add98', '04bd09a46d8add98');
        const t2 = encryptHex(
            `${this.session.guid}|0f607264fc6318a92b9e13c65db7cd3c||${this.device}|${time}`,
            'fd14b35e3f81af3817a20ae7adae7020',
            '17a20ae7adae7020',
        );
        const body: JsonObject = {
            plat: 1,
            support_multi: 1,
            t1,
            t2,
            clienttime_ms: time,
            mobile: `${mobile.slice(0, 2)}*****${mobile.slice(-1)}`,
            key: parameterKey(String(time)),
            pk: rsa(JSON.stringify({ clienttime_ms: time, key }), true).toUpperCase(),
            params: encrypted,
            dfid: this.session.dfid,
            dev: this.device,
            gitversion: '5f0b7c4',
        };
        if (userId) body.userid = userId;
        const result = await this.api.request({
            path: '/v7/login_by_verifycode',
            host: 'loginserviceretry.kugou.com',
            body,
            includeAccount: false,
            extraHeaders: {
                'support-calm': '1',
                'User-Agent': 'Android16-1070-11440-130-0-LOGIN-wifi',
            },
            checkBusiness: false,
        });
        const choices: IKugouLoginAccount[] = jsonRows(obj(result, 'data'), 'info_list')
            .map((item): IKugouLoginAccount | null => {
                const id = text(item, 'userid', 'kugouid');
                if (!id) return null;
                return { userId: id, nickname: text(item, 'nickname', 'nick_name') || id };
            })
            .filter((item): item is IKugouLoginAccount => item !== null);
        if (choices.length > 0 && !userId) {
            throw new KugouAccountSelectionError(choices);
        }
        this.api.ensureSuccess(result);
        this.checkVersion(expected);
        await this.completeLogin(this.unpackLogin(obj(result, 'data'), key), expected);
    }

    public async refreshAccount(): Promise<void> {
        await this.requireAccount();
        await this.ensureDevice();
        const expected = this.version;
        const current = this.session;
        try {
            const nowSeconds = Math.trunc(this.api.serverNow / 1000);
            const body = {
                visit_time: nowSeconds,
                usertype: 1,
                userid: current.userId,
                p: rsa(
                    JSON.stringify({ token: current.token, clienttime: nowSeconds }),
                    true,
                ).toUpperCase(),
            };
            const profileResponse = await this.api.request({
                path: '/v3/get_my_info',
                query: { plat: '1' },
                body,
                router: 'usercenter.kugou.com',
                sessionOverride: current,
            });
            this.checkVersion(expected);
            const profile = obj(profileResponse, 'data');
            const name = text(profile, 'nickname', 'nick_name', 'username') || current.nickname;
            try {
                await this.writeSession({ ...current, nickname: name });
            } catch {
                // 昵称缓存失败不影响本次账号刷新。
            }
            this.checkVersion(expected);
            this.session = { ...this.session, nickname: name };
            this.setState({ status: 'SIGNED_IN', nickname: name, error: null });
            try {
                const vipResponse = await this.api.request({
                    path: '/v1/get_union_vip',
                    host: 'kugouvip.kugou.com',
                    query: { busi_type: 'concept' },
                    sessionOverride: current,
                });
                this.checkVersion(expected);
                const entries = jsonRows(obj(vipResponse, 'data'), 'busi_vip', 'vip_list');
                const active = entries.filter((item) => number(item, 'is_vip') === 1);
                const vipDescription =
                    active.length === 0
                        ? '暂无已确认的 VIP 权益'
                        : active
                              .map((item) => {
                                  const kind =
                                      text(item, 'product_name', 'vip_name', 'product_type') ||
                                      'VIP';
                                  const end = text(item, 'end_time', 'expire_time', 'vip_end_time');
                                  return end ? `${kind}（到期：${end}）` : kind;
                              })
                              .join('；');
                this.checkVersion(expected);
                this.setState({ vipDescription });
            } catch {
                this.checkVersion(expected);
                this.setState({ vipDescription: 'VIP 状态暂时无法确认' });
            }
        } catch (error) {
            this.checkVersion(expected);
            if (isAuthExpiredError(error)) {
                await this.markExpired();
            } else {
                this.setState({ error: '账号状态暂时无法验证，请检查网络或稍后重试' });
            }
            throw error;
        }
    }

    public async logout(): Promise<void> {
        await this.awaitRestored();
        await this.save({
            ...this.session,
            userId: '0',
            token: '',
            t1: '',
            nickname: '',
            vipType: '0',
            vipToken: '',
            renewedAt: 0,
            accountScope: '',
            accountExpired: false,
        });
        this.qrVersions.clear();
        this.setState({
            status: 'SIGNED_OUT',
            userId: null,
            nickname: '',
            vipDescription: '',
            autoClaimVip: this.prefs.get('auto_claim') !== '0',
            claimStatus: 'IDLE',
            claimMessage: '',
            lastClaimCheck: null,
            lastClaimAt: null,
            lastClaimTrigger: null,
            lastClaimDay: '',
            error: null,
            accountScope: null,
        });
    }

    public setAutoClaimVip(enabled: boolean): void {
        this.prefs.set('auto_claim', enabled ? '1' : '0');
        this.setState({ autoClaimVip: enabled });
        if (enabled) this.onForeground();
    }

    public async setPlaybackQuality(quality: KugouPlaybackQuality): Promise<void> {
        this.prefs.set('playback_quality', normalizeQuality(quality));
    }

    public getPlaybackQuality(): KugouPlaybackQuality {
        return normalizeQuality(this.prefs.get('playback_quality'));
    }

    private writeSession(session: IKugouSession): Promise<void> {
        const write = this.sessionWriteQueue.then(() => this.sessionStore.write(session));
        this.sessionWriteQueue = write.catch(() => {});
        return write;
    }

    public getServerTimeConfirmed(): boolean {
        return this.api.hasConfirmedServerTime;
    }

    public onForeground(): void {
        if (
            !this.restored ||
            !isSessionLoggedIn(this.session) ||
            this.state.status === 'EXPIRED' ||
            !this.state.autoClaimVip
        ) {
            return;
        }
        void this.optional(() => this.claimDailyVip(false));
    }

    public claimDailyVip(manual = false): Promise<KugouClaimStatus> {
        return this.runClaimAction(manual ? 'manual' : 'auto');
    }

    /** 仅重新检查领取状态与本地记录，不主动提交领取（自动领取开关关闭时也可用）。 */
    public checkDailyVipStatus(): Promise<KugouClaimStatus> {
        return this.runClaimAction('check');
    }

    private runClaimAction(trigger: KugouClaimTrigger): Promise<KugouClaimStatus> {
        if (this.claimPromise) return this.claimPromise;
        const run = this.claimDailyVipInternal(trigger);
        this.claimPromise = run;
        void run.finally(() => {
            if (this.claimPromise === run) this.claimPromise = null;
        });
        return run;
    }

    private async claimDailyVipInternal(trigger: KugouClaimTrigger): Promise<KugouClaimStatus> {
        const manual = trigger === 'manual';
        const isCheck = trigger === 'check';
        await this.awaitRestored();
        if (!isSessionLoggedIn(this.session) || this.state.status === 'EXPIRED') {
            this.setState({
                claimStatus: 'NEED_LOGIN',
                claimMessage: '请先登录酷狗账号',
                lastClaimCheck: this.api.serverNow,
                lastClaimTrigger: trigger,
                lastClaimDay: claimDay(this.api.serverNow),
            });
            return 'NEED_LOGIN';
        }
        if (trigger === 'auto' && !this.state.autoClaimVip) return 'IDLE';
        const checkingUser = this.session.userId;
        try {
            await this.requireAccount();
            await this.ensureDevice();
        } catch {
            if (this.session.userId !== checkingUser) return 'IDLE';
            const status: KugouClaimStatus = this.accountUnavailable() ? 'NEED_LOGIN' : 'ERROR';
            const now = this.api.serverNow;
            this.setClaimState(
                {
                    claimStatus: status,
                    claimMessage:
                        status === 'NEED_LOGIN'
                            ? '请重新登录酷狗账号'
                            : '账号或网络状态尚未确认，请稍后重试',
                    lastClaimCheck: now,
                    lastClaimDay: claimDay(now),
                },
                trigger,
            );
            return status;
        }
        const expected = this.version;
        const current: IKugouSession = { ...this.session };
        const day = claimDay(this.api.serverNow);
        const key = `claim_${current.userId}_${day}`;
        const pendingKey = `pending_${key}`;
        if (trigger !== 'check' && this.prefs.get(key) === '1') {
            this.checkVersion(expected);
            const now = this.api.serverNow;
            this.setClaimState(
                {
                    claimStatus: 'ALREADY_CLAIMED',
                    claimMessage: '今日免费 VIP 权益已领取（不代表已升级概念版 VIP）',
                    lastClaimCheck: now,
                    lastClaimDay: day,
                    lastClaimAt: this.state.lastClaimAt ?? now,
                },
                trigger,
            );
            return 'ALREADY_CLAIMED';
        }
        const attemptKey = `attempt_${current.userId}`;
        const lastAttempt = Number(this.prefs.get(attemptKey) ?? 0);
        if (
            trigger === 'auto' &&
            this.api.serverNow - lastAttempt >= 0 &&
            this.api.serverNow - lastAttempt < CLAIM_RETRY_MS
        ) {
            return this.state.claimStatus;
        }
        this.checkVersion(expected);
        const previouslyClaimed =
            this.state.claimStatus === 'CLAIMED' && this.state.lastClaimDay === day;
        this.setState({
            claimStatus: 'CHECKING',
            claimMessage: '正在检查今日领取状态',
            lastClaimCheck: this.api.serverNow,
            lastClaimTrigger: trigger,
            lastClaimDay: day,
        });
        this.prefs.set(attemptKey, String(this.api.serverNow));
        try {
            const record = await this.api.request({
                path: '/youth/v1/activity/get_month_vip_record',
                query: { latest_limit: '100' },
                sessionOverride: current,
            });
            this.checkVersion(expected);
            if (!this.api.hasConfirmedServerTime) {
                throw new Error('未能确认官方当前日期，请检查设备时钟后重试');
            }
            if (day !== claimDay(this.api.serverNow)) {
                throw new Error('领取日期已变化，请重新检查');
            }
            const already = parser.containsClaimDate(record, day);
            const pending = this.prefs.get(pendingKey) === '1';

            if (isCheck) {
                if (already) {
                    const status: KugouClaimStatus = previouslyClaimed
                        ? 'CLAIMED'
                        : 'ALREADY_CLAIMED';
                    this.prefs.set(key, '1');
                    this.prefs.set(pendingKey, null);
                    const now = this.api.serverNow;
                    this.setClaimState(
                        {
                            claimStatus: status,
                            claimMessage:
                                status === 'CLAIMED'
                                    ? '今日畅听 VIP 领取成功'
                                    : '服务端已确认今日免费权益领取（会员类型请查看账号资料）',
                            lastClaimCheck: now,
                            lastClaimDay: day,
                            lastClaimAt: this.state.lastClaimAt ?? now,
                        },
                        trigger,
                    );
                    return status;
                }
                if (pending) {
                    const now = this.api.serverNow;
                    this.setClaimState(
                        {
                            claimStatus: 'ERROR',
                            claimMessage: '上次领取结果待服务端确认，暂不重复提交',
                            lastClaimCheck: now,
                            lastClaimDay: day,
                        },
                        trigger,
                    );
                    return 'ERROR';
                }
                this.prefs.set(key, null);
                const now = this.api.serverNow;
                this.setClaimState(
                    {
                        claimStatus: 'NOT_CLAIMED',
                        claimMessage: '今日畅听 VIP 尚未领取，可点击检查并领取',
                        lastClaimCheck: now,
                        lastClaimDay: day,
                    },
                    trigger,
                );
                return 'NOT_CLAIMED';
            }

            if (pending && !already) {
                const now = this.api.serverNow;
                this.setClaimState(
                    {
                        claimStatus: 'ERROR',
                        claimMessage: '上次领取结果待服务端确认，暂不重复提交',
                        lastClaimCheck: now,
                        lastClaimDay: day,
                    },
                    trigger,
                );
                return 'ERROR';
            }
            if (!already) {
                if (!manual && !this.state.autoClaimVip) throw new Error('自动领取已关闭');
                if (day !== claimDay(this.api.serverNow)) {
                    throw new Error('领取日期已变化，请重新检查');
                }
                this.prefs.set(pendingKey, '1');
                const response = await this.api.request({
                    path: '/youth/v1/recharge/receive_vip_listen_song',
                    query: { source_id: '90139', receive_day: day },
                    post: true,
                    sessionOverride: current,
                });
                this.checkVersion(expected);
                if (number(response, 'status') !== 1) {
                    throw new Error('领取结果未确认，请稍后检查');
                }
            }
            const status: KugouClaimStatus = already ? 'ALREADY_CLAIMED' : 'CLAIMED';
            this.prefs.set(key, '1');
            this.prefs.set(pendingKey, null);
            const now = this.api.serverNow;
            this.setClaimState(
                {
                    claimStatus: status,
                    claimMessage: already
                        ? '服务端已确认今日免费权益领取（会员类型请查看账号资料）'
                        : '今日畅听 VIP 领取成功',
                    lastClaimCheck: now,
                    lastClaimDay: day,
                    lastClaimAt: now,
                },
                trigger,
            );
            void this.optional(() => this.refreshAccount());
            return status;
        } catch (error) {
            if (this.version !== expected) return 'IDLE';
            let status: KugouClaimStatus = 'ERROR';
            if (error instanceof KugouApiError && error.code === 131001) {
                status = 'ALREADY_CLAIMED';
                this.prefs.set(key, '1');
                this.prefs.set(pendingKey, null);
            } else if (error instanceof KugouApiError && error.code === 20028) {
                status = 'NEED_OFFICIAL_APP';
            } else if (isAuthExpiredError(error)) {
                await this.markExpired();
                status = 'NEED_LOGIN';
            } else if (error instanceof KugouApiError && error.ineligible) {
                status = 'INELIGIBLE';
            }
            if (error instanceof KugouApiError && status !== 'ALREADY_CLAIMED') {
                this.prefs.set(pendingKey, null);
            }
            const messages: Record<KugouClaimStatus, string> = {
                ALREADY_CLAIMED: '今日免费 VIP 权益已领取（不代表已升级概念版 VIP）',
                NEED_OFFICIAL_APP: '账号需要验证，请前往官方酷狗 APP 处理',
                NEED_LOGIN: '登录已失效，请重新登录',
                INELIGIBLE: '当前账号暂不符合领取条件，请在官方客户端查看资格',
                ERROR: errorMessage(error, '领取未完成，请检查网络或稍后复核'),
                NOT_CLAIMED: '今日畅听 VIP 尚未领取，可点击检查并领取',
                IDLE: '',
                CHECKING: '',
                CLAIMED: '',
            };
            const now = this.api.serverNow;
            this.setClaimState(
                {
                    claimStatus: status,
                    claimMessage: messages[status],
                    lastClaimCheck: now,
                    lastClaimDay: day,
                    ...(status === 'ALREADY_CLAIMED' && this.state.lastClaimAt == null
                        ? { lastClaimAt: now }
                        : {}),
                },
                trigger,
            );
            return status;
        }
    }

    public isAccountScopeActive(expectedScope: string): boolean {
        return (
            !!expectedScope &&
            this.state.accountScope === expectedScope &&
            this.state.status === 'SIGNED_IN'
        );
    }

    private checkAccountScope(expectedScope: string): void {
        if (!this.isAccountScopeActive(expectedScope)) {
            throw new Error('酷狗账号授权已变化，请返回我的歌单重新打开');
        }
    }

    private async accountSnapshot(expectedScope: string): Promise<IKugouSession> {
        await this.awaitRestored();
        this.checkAccountScope(expectedScope);
        await this.requireAccount();
        await this.ensureDevice();
        this.checkAccountScope(expectedScope);
        if (this.session.accountScope !== expectedScope || !isSessionLoggedIn(this.session)) {
            throw new Error('酷狗账号授权已变化');
        }
        return { ...this.session };
    }

    private async accountPlaylistRequest(
        path: string,
        current: IKugouSession,
        body?: JsonObject,
        query: Record<string, string> = {},
        router: string | null = ACCOUNT_LIST_ROUTER,
    ): Promise<JsonObject> {
        try {
            const response = await this.api.request({
                path,
                query,
                body,
                router: router ?? undefined,
                sessionOverride: current,
            });
            this.checkAccountScope(current.accountScope);
            return response;
        } catch (error) {
            this.checkAccountScope(current.accountScope);
            if (error instanceof KugouApiError && error.authenticationExpired) {
                if (this.session.token === current.token) await this.markExpired();
            }
            throw error;
        }
    }

    public async getAccountPlaylists(
        accountScope: string,
        page = 1,
    ): Promise<IKugouAccountPage<IKugouAccountPlaylist>> {
        const current = await this.accountSnapshot(accountScope);
        const body = listBody(current, page);
        const response = await this.accountPlaylistRequest(
            ACCOUNT_LIST_PATH,
            current,
            body,
            ACCOUNT_QUERY,
        );
        const parsed = parseAccountPlaylists(response, current.userId);
        const resolved = await this.resolveAccountPlaylistCounts(parsed.items, current);
        const result = { ...parsed, items: resolved };
        this.checkAccountScope(accountScope);
        for (const item of result.items) this.accountPlaylists.set(item.listId, item);
        while (this.accountPlaylists.size > MAX_PAGES * 30) {
            const first = this.accountPlaylists.keys().next().value;
            if (first === undefined) break;
            this.accountPlaylists.delete(first);
        }
        return result;
    }

    private async resolveAccountPlaylistCounts(
        items: IKugouAccountPlaylist[],
        current: IKugouSession,
    ): Promise<IKugouAccountPlaylist[]> {
        const pending = items.filter(
            (item) => item.globalId && (item.isCollected || (item.songCount ?? 0) <= 0),
        );
        if (pending.length === 0) return items;
        const counts = new Map<string, number>();
        const gids = Array.from(new Set(pending.map((item) => item.globalId)));
        for (let offset = 0; offset < gids.length; offset += 30) {
            const chunk = gids.slice(offset, offset + 30);
            try {
                const response = await this.accountPlaylistRequest(
                    ACCOUNT_DETAIL_PATH,
                    current,
                    detailBody(current, chunk),
                    {},
                    ACCOUNT_DETAIL_ROUTER,
                );
                for (const [gid, count] of detailCounts(response)) counts.set(gid, count);
            } catch {
                // 补数失败不拖垮歌单列表。
            }
        }
        if (counts.size === 0) return items;
        return items.map((item) => {
            const resolved = counts.get(item.globalId);
            const useDetail =
                resolved !== undefined &&
                resolved > 0 &&
                (item.isCollected || (item.songCount ?? 0) <= 0);
            return useDetail ? { ...item, songCount: resolved } : item;
        });
    }

    public async getAccountPlaylist(
        accountScope: string,
        listId: string,
    ): Promise<IKugouAccountPlaylist> {
        await this.awaitRestored();
        this.checkAccountScope(accountScope);
        const cached = this.accountPlaylists.get(listId);
        if (cached) return cached;
        let pagination = new KugouAccountPagination();
        while (pagination.hasMore) {
            const result = await this.getAccountPlaylists(
                accountScope,
                pagination.requireNextPage(),
            );
            pagination = pagination.advance(result);
            const found = result.items.find((item) => item.listId === listId);
            if (found) return found;
        }
        throw new Error('当前账号列表中没有此歌单，请返回列表刷新');
    }

    public async getAccountPlaylistSongs(
        accountScope: string,
        listId: string,
        page = 1,
    ): Promise<IKugouAccountPage<IMusic.IMusicItem>> {
        const playlist = await this.getAccountPlaylist(accountScope, listId);
        const current = await this.accountSnapshot(accountScope);
        const result = await this.accountPlaylistSongsPage(playlist, current, page);
        if (result.total !== null && result.total > 0 && result.total !== playlist.songCount) {
            if (this.isAccountScopeActive(accountScope)) {
                const cached = this.accountPlaylists.get(listId);
                if (cached)
                    this.accountPlaylists.set(listId, { ...cached, songCount: result.total });
            }
        }
        this.checkAccountScope(accountScope);
        return result;
    }

    private async accountPlaylistSongsPage(
        playlist: IKugouAccountPlaylist,
        current: IKugouSession,
        page: number,
    ): Promise<IKugouAccountPage<IMusic.IMusicItem>> {
        const sourceList: Array<string | null> = [];
        if (playlist.isCollected) {
            if (playlist.globalId) sourceList.push(playlist.globalId);
            if (playlist.ownGlobalId) sourceList.push(playlist.ownGlobalId);
        }
        sourceList.push(null);
        const sources = sourceList.map((gid) => ({ gid, key: gid ?? '' }));
        const distinct = sources.filter(
            (source, index) => sources.findIndex((item) => item.key === source.key) === index,
        );
        const resolvedKey = this.accountSongsSources.get(playlist.listId);
        const ordered =
            page <= 1
                ? distinct
                : [distinct.find((source) => source.key === resolvedKey) ?? distinct[0]];
        let partial: IKugouAccountPage<IMusic.IMusicItem> | null = null;
        let empty: IKugouAccountPage<IMusic.IMusicItem> | null = null;
        let failure: unknown = null;
        for (const source of ordered) {
            let result: IKugouAccountPage<IMusic.IMusicItem> | null = null;
            try {
                const response =
                    source.gid !== null
                        ? await this.accountPlaylistRequest(
                              ACCOUNT_COLLECTED_SONGS_PATH,
                              current,
                              undefined,
                              collectedSongsQuery(source.gid, page),
                              null,
                          )
                        : await this.accountPlaylistRequest(
                              ACCOUNT_SONGS_PATH,
                              current,
                              songsBody(current, playlist.listId, page),
                              ACCOUNT_QUERY,
                          );
                result = parseAccountSongs(response);
            } catch (error) {
                if (isAuthExpiredError(error)) throw error;
                if (failure === null) failure = error;
                continue;
            }
            if (result.rawCount > 0 && result.items.length > 0) {
                if (source.key !== distinct[0].key) {
                    this.accountSongsSources.set(playlist.listId, source.key);
                }
                return result;
            }
            if (result.rawCount > 0) {
                if (!partial) partial = result;
            } else if (!empty) {
                empty = result;
            }
        }
        const fallback = partial ?? empty;
        if (fallback) return fallback;
        throw failure instanceof Error
            ? failure
            : new Error('酷狗账号歌单曲目读取失败，请稍后重试');
    }

    public async getAllAccountPlaylistSongs(
        accountScope: string,
        listId: string,
    ): Promise<IMusic.IMusicItem[]> {
        let pagination = new KugouAccountPagination();
        const result: IMusic.IMusicItem[] = [];
        while (pagination.hasMore) {
            const page = await this.getAccountPlaylistSongs(
                accountScope,
                listId,
                pagination.requireNextPage(),
            );
            pagination = pagination.advance(page);
            result.push(...page.items);
        }
        this.checkAccountScope(accountScope);
        return result;
    }

    public async loadDailyRecommendSongs(): Promise<IMusic.IMusicItem[]> {
        await this.requireAccount();
        await this.ensureDevice();
        const response = await this.api.request({
            path: '/everyday_song_recommend',
            query: { platform: 'ios' },
            post: true,
            router: 'everydayrec.service.kugou.com',
        });
        return parser.dailySongs(obj(response, 'data'));
    }

    public async loadHome(mode: KugouRadioModeKey = 'heart'): Promise<IKugouHomeData> {
        await this.ensureDevice();
        const errors: Record<string, string> = {};
        const part = async <T>(name: string, fallback: T, action: () => Promise<T>): Promise<T> => {
            try {
                return await action();
            } catch (error) {
                errors[name] = errorMessage(error, '加载失败');
                return fallback;
            }
        };
        const loggedIn = isSessionLoggedIn(this.session);
        const [radioSongs, dailySongs, playlists, ranks, newSongs] = await Promise.all([
            loggedIn
                ? part('radio', [] as IMusic.IMusicItem[], () => this.radioSongs(mode))
                : Promise.resolve([] as IMusic.IMusicItem[]),
            loggedIn
                ? part('daily', [] as IMusic.IMusicItem[], () => this.loadDailyRecommendSongs())
                : Promise.resolve([] as IMusic.IMusicItem[]),
            part('playlists', [] as IKugouCollection[], async () => {
                const result = await this.getPlaylists();
                return result.collections.slice(0, 6);
            }),
            part('ranks', [] as IKugouCollection[], async () => {
                const all = await this.getRanks();
                return Promise.all(
                    all.slice(0, 3).map(async (rank) => {
                        const songs = await this.getCollectionSongs('rank', rank.id);
                        return { ...rank, songs: songs.songs.slice(0, 3) };
                    }),
                );
            }),
            part('new', [] as IMusic.IMusicItem[], async () => {
                const response = await this.api.request({
                    path: '/musicadservice/container/v1/newsong_publish',
                    body: {
                        rank_id: 21608,
                        userid: this.session.userId,
                        page: 1,
                        pagesize: 6,
                        tags: [],
                    },
                });
                const data = response.data;
                const rowValues = Array.isArray(data)
                    ? data.filter(
                          (item): item is JsonObject =>
                              !!item && typeof item === 'object' && !Array.isArray(item),
                      )
                    : jsonRows(obj(response, 'data'), 'songs', 'songlist', 'list', 'info');
                return parser.songs(rowValues).slice(0, 6);
            }),
        ]);
        return { radioSongs, dailySongs, playlists, ranks, newSongs, errors };
    }

    public async radioSongs(mode: KugouRadioModeKey = 'heart'): Promise<IMusic.IMusicItem[]> {
        await this.requireAccount();
        await this.ensureDevice();
        const expected = this.version;
        const current = { ...this.session };
        if (!isSessionLoggedIn(current) || this.state.status !== 'SIGNED_IN') {
            throw new Error('请前往设置登录酷狗账号');
        }
        const modeConfig = RADIO_MODES.find((item) => item.key === mode) ?? RADIO_MODES[0];
        const time = this.api.serverNow;
        const body = {
            appid: 3116,
            clienttime: time,
            mid: computeMid(current.guid),
            action: 'play',
            recommend_source_locked: 0,
            song_pool_id: 0,
            callerid: 0,
            m_type: 1,
            platform: 'ios',
            area_code: 1,
            remain_songcnt: 0,
            clientver: 11440,
            is_overplay: 0,
            mode: modeConfig.apiValue,
            key: parameterKey(String(time)),
            userid: current.userId,
            kguid: current.userId,
            token: current.token,
        };
        const response = await this.api.request({
            path: '/v2/personal_recommend',
            body,
            router: 'persnfm.service.kugou.com',
            sessionOverride: current,
        });
        this.checkVersion(expected);
        const data = obj(response, 'data');
        return parser.songs(jsonRows(data, 'song_list', 'songs', 'songlist', 'list'));
    }

    public async getPlaylists(page = 1): Promise<IKugouCollectionPage> {
        await this.ensureDevice();
        const time = String(Math.trunc(this.api.serverNow / 1000));
        const body = {
            appid: 3116,
            mid: computeMid(this.session.guid),
            clientver: 11440,
            platform: 'android',
            clienttime: time,
            userid: this.session.userId,
            module_id: 1,
            page,
            pagesize: 15,
            key: parameterKey(time),
            special_recommend: {
                withtag: 1,
                withsong: 0,
                sort: 1,
                ugc: 1,
                is_selected: 0,
                withrecommend: 1,
                area_code: 1,
                categoryid: 0,
            },
            req_multi: 1,
            retrun_min: 5,
            return_special_falg: 1,
        };
        const response = await this.api.request({
            path: '/v2/special_recommend',
            body,
            router: 'specialrec.service.kugou.com',
        });
        const rowValues = jsonRows(obj(response, 'data'), 'special_list', 'lists');
        return {
            collections: rowValues
                .map((item) => parser.playlist(item))
                .filter((item): item is IKugouCollection => item !== null),
            hasMore: rowValues.length >= 15,
        };
    }

    public async getRanks(): Promise<IKugouCollection[]> {
        await this.ensureDevice();
        const response = await this.api.request({
            path: '/ocean/v6/rank/list',
            query: { plat: '2', withsong: '0', parentid: '0' },
        });
        return jsonRows(obj(response, 'data'), 'info', 'list')
            .map((item) => parser.rank(item))
            .filter((item): item is IKugouCollection => item !== null);
    }

    public async getCollectionSongs(
        type: KugouCollectionType,
        id: string,
        page = 1,
    ): Promise<IKugouSongPage> {
        await this.ensureDevice();
        if (!id.trim() || page <= 0) throw new Error('酷狗合集参数无效');
        if (type === 'rank') {
            const body = {
                show_portrait_mv: 1,
                show_type_total: 1,
                filter_original_remarks: 1,
                area_code: 1,
                pagesize: 15,
                rank_cid: 0,
                type: 1,
                page,
                rank_id: id,
            };
            const response = await this.api.request({
                path: '/openapi/kmr/v2/rank/audio',
                body,
                extraHeaders: { 'kg-tid': '369' },
            });
            return parser.page(response, page, 15, 'songlist', 'songs');
        }
        const query = {
            area_code: '1',
            begin_idx: String((page - 1) * 15),
            plat: '1',
            type: '1',
            mode: '1',
            personal_switch: '1',
            extend_fields: 'abtags,hot_cmt,popularization',
            pagesize: '15',
            global_collection_id: id,
        };
        const response = await this.api.request({
            path: '/pubsongs/v2/get_other_list_file_nofilt',
            query,
        });
        return parser.page(response, page, 15, 'songs', 'list');
    }

    public async getAllCollectionSongs(
        type: KugouCollectionType,
        id: string,
    ): Promise<IMusic.IMusicItem[]> {
        await this.ensureDevice();
        const result = new Map<string, IMusic.IMusicItem>();
        const expected = this.version;
        let emptyPages = 0;
        for (let page = 1; page <= MAX_PAGES; page++) {
            const response = await this.getCollectionSongs(type, id, page);
            this.checkVersion(expected);
            const previous = result.size;
            for (const item of response.songs) result.set(item.id, item);
            emptyPages = result.size === previous ? emptyPages + 1 : 0;
            if (!response.hasMore) return Array.from(result.values());
            if (emptyPages >= 2) {
                throw new Error('酷狗分页没有返回新歌曲，未将不完整歌单作为全部播放');
            }
        }
        throw new Error('歌单超过安全加载上限，请分批播放');
    }

    public async resolveStream(
        song: IMusic.IMusicItem,
        qualityOverride?: KugouPlaybackQuality,
    ): Promise<IKugouResolvedStream> {
        await this.requireAccount();
        await this.ensureDevice();
        if (song.platform !== KUGOU_CONCEPT_SOURCE) throw new Error('不是概念版歌曲');
        const info: IKugouTrackInfo | null = parser.kugouTrackInfo(song);
        if (!info) throw new Error('歌曲缺少概念版参数');
        if (song.id !== `kgc_${info.hash}`) throw new Error('概念版歌曲参数不正确');
        const quality = normalizeQuality(
            qualityOverride ?? this.getPlaybackQuality() ?? DEFAULT_QUALITY,
        );
        for (let attempt = 0; attempt <= 1; attempt++) {
            const expected = this.version;
            const current = { ...this.session };
            if (!isSessionLoggedIn(current) || this.state.status !== 'SIGNED_IN') {
                throw new Error('请前往设置登录酷狗账号');
            }
            const response = await this.api.request({
                path: '/v5/url',
                query: buildPlaybackQuery(info, current, quality),
                router: 'trackercdn.kugou.com',
                checkBusiness: false,
                sessionOverride: current,
            });
            this.checkVersion(expected);
            try {
                this.api.ensureSuccess(response);
            } catch (error) {
                if (isAuthExpiredError(error) && attempt === 0) {
                    await this.renewSessionIfNeeded(true, expected);
                    continue;
                }
                if (isAuthExpiredError(error)) await this.markExpired();
                throw error;
            }
            const candidates = playbackUrls(response);
            if (candidates.length === 0) throw playbackUnavailable(response);
            return resolvedStream(response, candidates, this.api.serverNow);
        }
        throw new KugouPlaybackError('酷狗账号续期后仍无法播放，请重新登录');
    }

    public async resolveLyrics(song: IMusic.IMusicItem): Promise<string | null> {
        if (song.platform !== KUGOU_CONCEPT_SOURCE) return null;
        const info = parser.kugouTrackInfo(song);
        if (!info) return null;
        const keyword = `${song.title} ${song.artist}`;
        const search = await this.api.request({
            path: '/v1/search',
            host: 'lyrics.kugou.com',
            includeAccount: false,
            defaults: false,
            checkBusiness: false,
            query: lyricsProtocol.searchQuery(
                info.hash,
                info.album_audio_id,
                song.duration ?? 0,
                keyword,
            ),
        });
        const matched = lyricsProtocol.candidate(search);
        if (!matched) return null;
        const download = await this.api.request({
            path: '/download',
            host: 'lyrics.kugou.com',
            includeAccount: false,
            defaults: false,
            checkBusiness: false,
            query: lyricsProtocol.downloadQuery(matched),
        });
        return lyricsProtocol.decodeContent(download);
    }
}

export { KugouApiError, KugouPlaybackError };
export const KUGOU_SERVER_TIME_LIMIT_MS = SERVER_TIME_LIMIT_MS;
