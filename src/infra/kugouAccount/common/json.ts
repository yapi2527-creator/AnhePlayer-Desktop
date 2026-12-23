export type JsonObject = Record<string, any>;

export function asObject(value: unknown): JsonObject {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function text(value: unknown, ...keys: string[]): string {
    const source = asObject(value);
    for (const key of keys) {
        const field = source[key];
        if (typeof field === 'string' && field !== 'null' && field.trim() !== '') {
            return field;
        }
        if (typeof field === 'number' && Number.isFinite(field)) {
            return String(field);
        }
    }
    return '';
}

export function number(value: unknown, ...keys: string[]): number | null {
    const raw = text(value, ...keys);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
}

export function rows(value: unknown, ...keys: string[]): JsonObject[] {
    const source = asObject(value);
    for (const key of keys) {
        const field = source[key];
        if (Array.isArray(field)) {
            return field.filter(
                (item): item is JsonObject =>
                    !!item && typeof item === 'object' && !Array.isArray(item),
            );
        }
    }
    return [];
}

export function obj(value: unknown, key: string): JsonObject {
    return asObject(asObject(value)[key]);
}

/**
 * 酷狗部分接口（如歌单 listid）以 JSON 数字返回 64 位整数。
 * JavaScript Number 只有 53 位精度，需要在 JSON.parse 前把超出安全位数的整数保留为字符串。
 * 只扫描字符串之外的数字 token，不改写字符串内容和普通数值。
 */
export function quoteUnsafeJsonIntegers(raw: string): string {
    let output = '';
    let inString = false;
    let escaped = false;
    for (let index = 0; index < raw.length; index++) {
        const char = raw[index];
        if (inString) {
            output += char;
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
            continue;
        }
        if (char === '"') {
            inString = true;
            output += char;
            continue;
        }
        if (char === '-' || (char >= '0' && char <= '9')) {
            let end = index + 1;
            while (end < raw.length && raw[end] >= '0' && raw[end] <= '9') end++;
            let fractional = false;
            if (raw[end] === '.') {
                fractional = true;
                end++;
                while (end < raw.length && raw[end] >= '0' && raw[end] <= '9') end++;
            }
            if (raw[end] === 'e' || raw[end] === 'E') {
                fractional = true;
                end++;
                if (raw[end] === '+' || raw[end] === '-') end++;
                while (end < raw.length && raw[end] >= '0' && raw[end] <= '9') end++;
            }
            const token = raw.slice(index, end);
            const startsNumber = index === 0 || !/[A-Za-z0-9_$]/.test(raw[index - 1]);
            if (startsNumber && !fractional && token.replace(/^-/, '').length >= 16) {
                output += `"${token}"`;
            } else {
                output += token;
            }
            index = end - 1;
            continue;
        }
        output += char;
    }
    return output;
}

export function parseJsonPreservingIds(raw: string): unknown {
    return JSON.parse(quoteUnsafeJsonIntegers(raw));
}
