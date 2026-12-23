import { mid as computeMid, signature, utf8Bytes, utf8Text } from './crypto';
import { asObject, number, parseJsonPreservingIds, text } from './json';
import type {
    IKugouHttpRequest,
    IKugouHttpResponse,
    IKugouSession,
    IKugouTransport,
} from './types';

const ALLOWED_HOSTS = new Set([
    'gateway.kugou.com',
    'userservice.kugou.com',
    'login-user.kugou.com',
    'loginserviceretry.kugou.com',
    'kugouvip.kugou.com',
    'lyrics.kugou.com',
]);

export class KugouApiError extends Error {
    public readonly code: number | null;
    public readonly authenticationExpired: boolean;
    public readonly ineligible: boolean;

    constructor(
        code: number | null,
        message: string,
        authenticationExpired = false,
        ineligible = false,
    ) {
        super(message);
        this.name = 'KugouApiError';
        this.code = code;
        this.authenticationExpired = authenticationExpired;
        this.ineligible = ineligible;
    }
}

export interface IKugouRequestOptions {
    path: string;
    query?: Record<string, string>;
    body?: unknown;
    post?: boolean;
    host?: string;
    router?: string;
    web?: boolean;
    includeAccount?: boolean;
    defaults?: boolean;
    extraHeaders?: Record<string, string>;
    checkBusiness?: boolean;
    sessionOverride?: IKugouSession;
}

export interface IKugouRawResponse {
    statusCode: number;
    headers: Record<string, string>;
    bytes: Uint8Array;
}

function responseBytes(response: IKugouHttpResponse): Uint8Array {
    if (response.bytes !== undefined) {
        return response.bytes instanceof Uint8Array
            ? response.bytes
            : Uint8Array.from(response.bytes);
    }
    return utf8Bytes(response.body ?? '');
}

function normalizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
    const output: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers ?? {})) {
        output[key.toLowerCase()] = value;
    }
    return output;
}

export class KugouApi {
    private readonly transport: IKugouTransport;
    private readonly getSession: () => IKugouSession;
    private serverOffset = 0;
    public hasConfirmedServerTime = false;

    constructor(transport: IKugouTransport, getSession: () => IKugouSession) {
        this.transport = transport;
        this.getSession = getSession;
    }

    public get serverNow(): number {
        return Date.now() + this.serverOffset;
    }

    public buildRequest(options: IKugouRequestOptions): IKugouHttpRequest {
        const host = options.host ?? 'gateway.kugou.com';
        if (!ALLOWED_HOSTS.has(host)) throw new Error('不支持的酷狗接口主机');
        const current = options.sessionOverride ?? this.getSession();
        const time = String(Math.floor(this.serverNow / 1000));
        const params: Record<string, string> = {};
        if (options.defaults !== false) {
            params.dfid = current.dfid || '-';
            params.mid = computeMid(current.guid);
            params.uuid = '-';
            params.appid = '3116';
            params.clientver = '11440';
            params.clienttime = time;
            if (options.includeAccount !== false && this.isLoggedIn(current)) {
                params.token = current.token;
                params.userid = current.userId;
            }
        }
        Object.assign(params, options.query ?? {});
        const rawBody = options.body === undefined ? '' : this.serializeBody(options.body);
        const post = options.post ?? options.body !== undefined;
        params.signature = signature(params, rawBody, options.web ?? false);
        const url = new URL(`https://${host}${options.path}`);
        for (const [key, value] of Object.entries(params)) {
            url.searchParams.append(key, value);
        }
        const headers: Record<string, string> = {
            'User-Agent': 'Android15-1070-11440-46-0-DiscoveryDRADProtocol-wifi',
            dfid: current.dfid || '-',
            mid: computeMid(current.guid),
            clienttime: params.clienttime ?? time,
            'kg-rc': '1',
            'kg-thash': '5d816a0',
            'kg-rec': '1',
            'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
        };
        if (options.router) headers['x-router'] = options.router;
        Object.assign(headers, options.extraHeaders ?? {});
        if (post) {
            headers['Content-Type'] = rawBody.startsWith('{')
                ? 'application/json; charset=utf-8'
                : 'text/plain; charset=utf-8';
        }
        return {
            url: url.toString(),
            method: post ? 'POST' : 'GET',
            headers,
            body: post ? rawBody : undefined,
            timeoutMs: 35_000,
        };
    }

    private serializeBody(body: unknown): string {
        return typeof body === 'string' ? body : JSON.stringify(body);
    }

    private isLoggedIn(session: IKugouSession): boolean {
        return (
            session.userId !== '0' && session.userId.trim() !== '' && session.token.trim() !== ''
        );
    }

    public async raw(options: IKugouRequestOptions): Promise<IKugouRawResponse> {
        const request = this.buildRequest(options);
        let response: IKugouHttpResponse;
        try {
            response = await this.transport(request);
        } catch (error) {
            if (error instanceof KugouApiError) throw error;
            const rawMessage =
                error && typeof error === 'object' && 'message' in error
                    ? (error as { message?: unknown }).message
                    : error;
            const message = typeof rawMessage === 'string' ? rawMessage : '';
            if (/timeout|超时/i.test(message)) {
                throw new Error('酷狗请求超时，请检查网络后重试');
            }
            throw new Error('酷狗连接中断，请检查网络或稍后重试');
        }
        const headers = normalizeHeaders(response.headers);
        this.updateServerTime(headers['date']);
        if (headers['ssa-code'] !== undefined) {
            throw new KugouApiError(20028, '账号需要安全验证，请前往官方酷狗 APP 完成');
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new Error(`酷狗请求失败（HTTP ${response.statusCode}）`);
        }
        return { statusCode: response.statusCode, headers, bytes: responseBytes(response) };
    }

    public async request(options: IKugouRequestOptions): Promise<Record<string, any>> {
        const response = await this.raw(options);
        let parsed: unknown;
        try {
            parsed = parseJsonPreservingIds(utf8Text(response.bytes));
        } catch {
            throw new Error('酷狗接口返回了无法识别的内容');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('酷狗接口返回了无法识别的内容');
        }
        const body = asObject(parsed);
        if (options.checkBusiness !== false) this.ensureSuccess(body);
        return body;
    }

    public updateServerTime(date: string | undefined): void {
        if (!date) {
            this.hasConfirmedServerTime = false;
            return;
        }
        const remote = Date.parse(date);
        if (!Number.isFinite(remote)) {
            this.hasConfirmedServerTime = false;
            return;
        }
        const offset = remote - Date.now();
        this.hasConfirmedServerTime = Math.abs(offset) < 2 * 24 * 60 * 60 * 1000;
        if (this.hasConfirmedServerTime) this.serverOffset = offset;
    }

    public ensureSuccess(body: Record<string, any>): void {
        const status = number(body, 'status');
        const code = number(body, 'error_code', 'errcode', 'errorcode', 'errno');
        if (status === 0 || (code !== null && code !== 0)) {
            const message = text(body, 'error_msg', 'errmsg', 'message').toLowerCase();
            const expired = [
                'token expired',
                'invalid token',
                'token无效',
                'token已过期',
                'token过期',
                '登录已失效',
                '登录状态失效',
                '登录已过期',
            ].some((value) => message.includes(value));
            const ineligible = [
                '不符合领取',
                '不满足领取',
                '未达到领取',
                '未满足领取',
                '没有领取资格',
            ].some((value) => message.includes(value));
            let safeMessage: string;
            if (code === 20028) {
                safeMessage = '账号需要安全验证，请前往官方酷狗 APP 完成';
            } else if (code === 131001) {
                safeMessage = '今日已领取 VIP';
            } else if (expired) {
                safeMessage = '酷狗登录已失效，请重新登录';
            } else if (ineligible) {
                safeMessage = '当前账号暂不符合领取条件，请在官方客户端查看资格';
            } else {
                safeMessage = `酷狗暂时无法完成请求${code !== null ? `（错误码 ${code}）` : ''}`;
            }
            throw new KugouApiError(code, safeMessage, expired, ineligible);
        }
    }
}
