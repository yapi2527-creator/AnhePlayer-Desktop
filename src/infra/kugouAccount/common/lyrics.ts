import { base64ToBytes, utf8Text } from './crypto';
import { number, obj, rows, text, type JsonObject } from './json';

export function searchQuery(
    hash: string,
    audioId: string,
    durationSeconds: number,
    keyword: string,
): Record<string, string> {
    return {
        album_audio_id: audioId || '0',
        appid: '3116',
        clientver: '11440',
        duration: String(Math.max(0, durationSeconds) * 1000),
        hash,
        keyword,
        lrctxt: '1',
        man: 'no',
    };
}

function ensureSuccess(body: JsonObject): boolean {
    const status = number(body, 'status');
    const resultCode = number(body, 'errcode');
    const errorCode = number(body, 'error_code', 'errorcode', 'errno');
    if (status === 404 || resultCode === 404 || errorCode === 404) return false;
    if (
        (status === 1 || status === 200) &&
        (resultCode === null || resultCode === 0 || resultCode === 200) &&
        (errorCode === null || errorCode === 0)
    ) {
        return true;
    }
    const code =
        (errorCode !== null && errorCode !== 0 ? errorCode : null) ??
        (resultCode !== null && resultCode !== 0 && resultCode !== 200 ? resultCode : null) ??
        status;
    throw new Error(`酷狗歌词请求失败${code !== null ? `（状态码 ${code}）` : ''}`);
}

export function candidate(body: JsonObject): JsonObject | null {
    if (!ensureSuccess(body)) return null;
    const direct = rows(body, 'candidates');
    const candidates = direct.length > 0 ? direct : rows(obj(body, 'data'), 'candidates');
    return (
        candidates.find((item) => text(item, 'id') !== '' && text(item, 'accesskey') !== '') ?? null
    );
}

export function downloadQuery(candidateValue: JsonObject): Record<string, string> {
    return {
        ver: '1',
        client: 'android',
        id: text(candidateValue, 'id'),
        accesskey: text(candidateValue, 'accesskey'),
        fmt: 'lrc',
        charset: 'utf8',
    };
}

export function decodeContent(body: JsonObject): string | null {
    if (!ensureSuccess(body)) return null;
    const encoded = text(body, 'content') || text(obj(body, 'data'), 'content');
    if (!encoded) return null;
    let bytes: Uint8Array;
    try {
        bytes = base64ToBytes(encoded);
    } catch {
        throw new Error('酷狗歌词内容编码无效，请重试');
    }
    let content: string;
    try {
        content = utf8Text(bytes);
    } catch {
        throw new Error('酷狗歌词不是有效的 UTF-8 文本，请重试');
    }
    if (content.startsWith('\ufeff')) content = content.slice(1);
    return content.trim() !== '' ? content : null;
}
