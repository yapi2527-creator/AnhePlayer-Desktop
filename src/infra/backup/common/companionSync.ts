/**
 * WebDAV 扩展同步文件的纯逻辑。
 * 歌单仍使用 AnhePlayerBackup.json，这里只处理 Android/桌面端都可增量合并的分区。
 * 格式、哈希与 Android 端 CompanionSyncMapper 保持一致，修改时必须同步两端样例。
 */

export const COMPANION_SYNC_PATH = '/AnhePlayer/AnhePlayerSyncData.json';
export const COMPANION_MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
export const COMPANION_MAX_RADIO_ITEMS = 500;
export const COMPANION_MAX_ONLINE_PLAYLIST_ITEMS = 500;
export const COMPANION_MAX_LX_SOURCE_ITEMS = 20;
export const COMPANION_MAX_LX_SCRIPT_CHARS = 2 * 1024 * 1024;

export type CompanionSection = 'domesticRadio' | 'onlinePlaylists' | 'lxSources';

const SUPPORTED_ONLINE_PLAYLIST_SOURCES = new Set(['wy', 'tx', 'kg', 'kw']);

export interface ISyncEntry {
    key: string;
    fingerprint: string;
    value: Record<string, unknown>;
}

export interface IParsedSection {
    entries: ISyncEntry[];
    /** 当前版本不支持或无法校验的条目原样保留，不参与合并和本机导入。 */
    passthrough: Record<string, unknown>[];
}

export type CompanionDocument = Record<string, unknown>;

export interface ICompanionMergeResult {
    entries: ISyncEntry[];
    conflicts: number;
}

export interface IRadioFields {
    id: string;
    name: string;
    country: string;
}

export interface ILxPayload {
    key: string;
    name: string;
    script: string;
    version?: string;
    url?: string;
    addedAt: number;
}

export interface IOnlinePlaylistFields {
    sourceId: string;
    playlistId: string;
    name: string;
    coverUrl?: string;
    subtitle: string;
    songCount?: number;
    bookmarkedAt: number;
}

export interface IOnlinePlaylistPayload extends IOnlinePlaylistFields {
    key: string;
}

/** 与移动端 PlaylistBackupMapper.hashText 完全一致的双路 FNV-1a。 */
export function stableHash(raw: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= ch;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}${raw.length.toString(16)}`;
}

export function emptyCompanionDocument(now = Date.now()): CompanionDocument {
    return { version: 1, updatedAt: now, sections: {} };
}

export function parseCompanionDocument(raw: string): CompanionDocument | null {
    if (!raw.trim()) return null;
    assertDocumentSize(raw, '远程同步数据超过大小限制');
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error('同步数据文件格式无效');
    }
    if (!isRecord(parsed)) throw new Error('同步数据文件格式无效');
    const version = parsed.version;
    if (typeof version !== 'number' || !Number.isInteger(version)) {
        throw new Error('同步数据文件格式无效');
    }
    if (version > 1) throw new Error('同步数据来自更新版本，请先升级应用');
    if (version !== 1) throw new Error('同步数据文件格式无效');
    if (parsed.sections !== undefined && !isRecord(parsed.sections)) {
        throw new Error('同步数据文件格式无效');
    }
    return parsed;
}

export function sectionItems(
    document: CompanionDocument | null | undefined,
    section: CompanionSection,
): Record<string, unknown>[] | undefined {
    if (!document) return undefined;
    const sections = isRecord(document.sections) ? document.sections : {};
    if (!Object.prototype.hasOwnProperty.call(sections, section)) return undefined;
    const sectionValue = sections[section];
    if (!isRecord(sectionValue)) throw new Error('同步文件分区格式无效');
    const items = sectionValue.items;
    if (items === undefined) return [];
    if (!Array.isArray(items) || items.some((item) => !isRecord(item))) {
        throw new Error('同步文件条目格式无效');
    }
    return items as Record<string, unknown>[];
}

export function withSections(
    document: CompanionDocument,
    replacements: Partial<Record<CompanionSection, Record<string, unknown>[]>>,
    now = Date.now(),
): CompanionDocument {
    if (Object.keys(replacements).length === 0) return document;
    const currentSections = isRecord(document.sections) ? document.sections : {};
    const nextSections: Record<string, unknown> = { ...currentSections };
    for (const [section, items] of Object.entries(replacements)) {
        nextSections[section] = { items };
    }
    return { ...document, version: 1, updatedAt: now, sections: nextSections };
}

export function encodeCompanionDocument(document: CompanionDocument): string {
    const encoded = JSON.stringify(document);
    assertDocumentSize(encoded, '同步数据超过大小限制，请减少洛雪音源数量');
    return encoded;
}

export function mergeEntries(
    localEntries: ISyncEntry[],
    remoteEntries: ISyncEntry[],
    base: Record<string, string> | undefined,
): ICompanionMergeResult {
    const local = new Map(localEntries.map((entry) => [entry.key, entry]));
    const remote = new Map(remoteEntries.map((entry) => [entry.key, entry]));
    const keys = new Set<string>([...local.keys(), ...remote.keys(), ...Object.keys(base ?? {})]);
    let conflicts = 0;
    const merged: ISyncEntry[] = [];
    for (const key of keys) {
        const localEntry = local.get(key);
        const remoteEntry = remote.get(key);
        const baseFingerprint =
            base && Object.prototype.hasOwnProperty.call(base, key) ? base[key] : undefined;
        const localFingerprint = localEntry?.fingerprint;
        const remoteFingerprint = remoteEntry?.fingerprint;

        if (baseFingerprint === undefined) {
            if (localEntry && remoteEntry) {
                merged.push(localEntry);
                if (localFingerprint !== remoteFingerprint) conflicts++;
            } else if (localEntry) {
                merged.push(localEntry);
            } else if (remoteEntry) {
                merged.push(remoteEntry);
            }
            continue;
        }

        const localChanged = localFingerprint !== baseFingerprint;
        const remoteChanged = remoteFingerprint !== baseFingerprint;
        if (!localChanged && !remoteChanged) {
            if (localEntry) merged.push(localEntry);
            continue;
        }
        if (localChanged && !remoteChanged) {
            if (localEntry) merged.push(localEntry);
        } else if (!localChanged && remoteChanged) {
            if (remoteEntry) merged.push(remoteEntry);
        } else if (localFingerprint === remoteFingerprint) {
            if (localEntry) merged.push(localEntry);
        } else {
            // 两边改成不同内容，或一边删除一边修改：保留仍存在的内容。
            const kept = localEntry ?? remoteEntry;
            if (kept) merged.push(kept);
            conflicts++;
        }
    }
    merged.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return { entries: merged, conflicts };
}

export function fingerprintRecord(entries: ISyncEntry[]): Record<string, string> {
    return Object.fromEntries(entries.map((entry) => [entry.key, entry.fingerprint]));
}

export function makeRadioEntry(
    fields: IRadioFields,
    supported: (id: string) => boolean,
): ISyncEntry | null {
    const id = fields.id.trim();
    if (!id || !supported(id)) return null;
    const name = fields.name.trim().slice(0, 160) || id;
    const rawCountry = fields.country.trim().toUpperCase();
    const country = rawCountry.length === 2 ? rawCountry : 'CN';
    return {
        key: id,
        fingerprint: stableHash(`${id}\0${name}\0${country}`),
        value: { id, name, country },
    };
}

export function parseRadioItems(
    items: Record<string, unknown>[],
    supported: (id: string) => boolean,
): IParsedSection {
    const entries: ISyncEntry[] = [];
    const passthrough: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const item of items) {
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        const name = typeof item.name === 'string' ? item.name.trim().slice(0, 160) : '';
        if (!id || !name || !supported(id)) {
            passthrough.push(item);
            continue;
        }
        const rawCountry =
            typeof item.country === 'string' ? item.country.trim().toUpperCase() : '';
        const country = rawCountry.length === 2 ? rawCountry : 'CN';
        const entry: ISyncEntry = {
            key: id,
            fingerprint: stableHash(`${id}\0${name}\0${country}`),
            value: { id, name, country },
        };
        if (seen.has(id)) continue;
        seen.add(id);
        entries.push(entry);
    }
    return { entries, passthrough };
}

export function radioFields(entry: ISyncEntry): IRadioFields | null {
    const id = typeof entry.value.id === 'string' ? entry.value.id.trim() : '';
    const name = typeof entry.value.name === 'string' ? entry.value.name.trim().slice(0, 160) : '';
    if (!id || !name) return null;
    const rawCountry =
        typeof entry.value.country === 'string' ? entry.value.country.trim().toUpperCase() : '';
    return { id, name, country: rawCountry.length === 2 ? rawCountry : 'CN' };
}

export function isSupportedOnlinePlaylistSource(sourceId: string): boolean {
    // 与 Android LxSearchSource + LxPlaylistClient.supports 保持一致：
    // 仅公开歌单目录可用部分，汽水（qs）与未识别的平台不参与同步。
    return SUPPORTED_ONLINE_PLAYLIST_SOURCES.has(sourceId.trim());
}

export function cleanOnlinePlaylistCoverUrl(raw?: string | null): string | undefined {
    const value = raw?.trim();
    if (!value || value.length > 2048 || !value.startsWith('https://')) return undefined;
    return value;
}

export function onlinePlaylistKey(sourceId: string, playlistId: string): string {
    return `${sourceId.trim()}:${playlistId.trim()}`;
}

export function onlinePlaylistFingerprint(fields: IOnlinePlaylistFields): string {
    return stableHash(
        [
            fields.sourceId,
            fields.playlistId,
            fields.name,
            fields.coverUrl ?? '',
            fields.subtitle,
            fields.songCount !== undefined ? String(fields.songCount) : '',
            String(fields.bookmarkedAt),
        ].join('\0'),
    );
}

export function makeOnlinePlaylistEntry(fields: IOnlinePlaylistFields): ISyncEntry | null {
    const sourceId = typeof fields.sourceId === 'string' ? fields.sourceId.trim() : '';
    if (!isSupportedOnlinePlaylistSource(sourceId)) return null;
    const playlistId = typeof fields.playlistId === 'string' ? fields.playlistId.trim() : '';
    const name = typeof fields.name === 'string' ? fields.name.trim().slice(0, 160) : '';
    if (!playlistId || playlistId.length > 256 || !name) return null;
    const coverUrl = cleanOnlinePlaylistCoverUrl(fields.coverUrl);
    const subtitle =
        typeof fields.subtitle === 'string' ? fields.subtitle.trim().slice(0, 120) : '';
    const songCount = sanitizePlaylistSongCount(fields.songCount);
    const bookmarkedAt = sanitizePlaylistBookmarkedAt(fields.bookmarkedAt);
    const clean: IOnlinePlaylistFields = {
        sourceId,
        playlistId,
        name,
        subtitle,
        bookmarkedAt,
    };
    if (coverUrl) clean.coverUrl = coverUrl;
    if (songCount !== undefined) clean.songCount = songCount;
    const value: Record<string, unknown> = {
        sourceId: clean.sourceId,
        playlistId: clean.playlistId,
        name: clean.name,
    };
    if (clean.coverUrl) value.coverUrl = clean.coverUrl;
    value.subtitle = clean.subtitle;
    if (clean.songCount !== undefined) value.songCount = clean.songCount;
    value.bookmarkedAt = clean.bookmarkedAt;
    return {
        key: onlinePlaylistKey(clean.sourceId, clean.playlistId),
        fingerprint: onlinePlaylistFingerprint(clean),
        value,
    };
}

export function parseOnlinePlaylistItems(items: Record<string, unknown>[]): IParsedSection {
    const entries: ISyncEntry[] = [];
    const passthrough: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const item of items) {
        const entry = makeOnlinePlaylistEntry({
            sourceId: typeof item.sourceId === 'string' ? item.sourceId : '',
            playlistId: typeof item.playlistId === 'string' ? item.playlistId : '',
            name: typeof item.name === 'string' ? item.name : '',
            coverUrl: typeof item.coverUrl === 'string' ? item.coverUrl : undefined,
            subtitle: typeof item.subtitle === 'string' ? item.subtitle : '',
            songCount: parseStoredInteger(item.songCount, 2147483647) ?? undefined,
            bookmarkedAt: parseStoredInteger(item.bookmarkedAt, Number.MAX_SAFE_INTEGER) ?? 0,
        });
        if (!entry) {
            passthrough.push(item);
            continue;
        }
        if (seen.has(entry.key)) continue;
        seen.add(entry.key);
        entries.push(entry);
    }
    return { entries, passthrough };
}

export function onlinePlaylistPayload(entry: ISyncEntry): IOnlinePlaylistPayload | null {
    const parsed = parseOnlinePlaylistItems([entry.value]).entries[0];
    if (!parsed) return null;
    const value = parsed.value;
    const payload: IOnlinePlaylistPayload = {
        key: parsed.key,
        sourceId: value.sourceId as string,
        playlistId: value.playlistId as string,
        name: value.name as string,
        subtitle: value.subtitle as string,
        bookmarkedAt: value.bookmarkedAt as number,
    };
    if (typeof value.coverUrl === 'string') payload.coverUrl = value.coverUrl;
    if (typeof value.songCount === 'number') payload.songCount = value.songCount;
    return payload;
}

export function normalizeLxBaseName(name: string, version?: string): string {
    const trimmed = name.trim();
    if (!trimmed || trimmed === '自定义音源') return trimmed;
    const cleanVersion = version?.trim().replace(/^[vV]/, '');
    if (cleanVersion) {
        const suffix = ` v${cleanVersion}`;
        if (trimmed.toLowerCase().endsWith(suffix.toLowerCase())) {
            return trimmed.slice(0, trimmed.length - suffix.length).trim();
        }
    }
    return trimmed;
}

export function cleanLxUrl(raw?: string | null): string | undefined {
    const value = raw?.trim();
    if (!value || value.length > 2048) return undefined;
    try {
        const url = new URL(value);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) return value;
    } catch {
        // 非标准 URL 不参与同步。
    }
    return undefined;
}

export function lxIdentityKey(
    name: string,
    version: string | undefined,
    url: string | undefined,
    script: string,
): string {
    const baseName = normalizeText(normalizeLxBaseName(name, version));
    if (baseName && baseName !== '自定义音源') return `name:${stableHash(baseName)}`;
    const cleanUrl = cleanLxUrl(url);
    if (cleanUrl) return `url:${stableHash(cleanUrl)}`;
    return `hash:${stableHash(script)}`;
}

export function lxFingerprint(script: string): string {
    // 只按脚本内容判断变化；桌面插件管理器不能单独改写展示元数据，
    // 不把名称/版本/更新地址写入基线，避免两端反复冲突。
    return stableHash(script);
}

export function makeLxEntry(record: ILxPayload): ISyncEntry | null {
    const name = record.name.trim().slice(0, 200);
    if (!name || !record.script || record.script.length > COMPANION_MAX_LX_SCRIPT_CHARS)
        return null;
    const version = record.version?.trim().slice(0, 100) || undefined;
    const url = cleanLxUrl(record.url);
    const addedAt = Math.max(0, Math.trunc(record.addedAt || 0));
    const value: Record<string, unknown> = { name, script: record.script, addedAt };
    if (version) value.version = version;
    if (url) value.url = url;
    return {
        key: lxIdentityKey(name, version, url, record.script),
        fingerprint: lxFingerprint(record.script),
        value,
    };
}

export function parseLxItems(items: Record<string, unknown>[]): IParsedSection {
    const entries: ISyncEntry[] = [];
    const passthrough: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const item of items) {
        const name = typeof item.name === 'string' ? item.name.trim().slice(0, 200) : '';
        const script = typeof item.script === 'string' ? item.script : '';
        if (!name || !script || script.length > COMPANION_MAX_LX_SCRIPT_CHARS) {
            passthrough.push(item);
            continue;
        }
        const version =
            typeof item.version === 'string'
                ? item.version.trim().slice(0, 100) || undefined
                : undefined;
        const url = cleanLxUrl(typeof item.url === 'string' ? item.url : undefined);
        const addedAt =
            typeof item.addedAt === 'number' && Number.isFinite(item.addedAt)
                ? Math.max(0, Math.trunc(item.addedAt))
                : 0;
        const entry = makeLxEntry({ key: '', name, script, version, url, addedAt });
        if (!entry || seen.has(entry.key)) {
            if (!entry) passthrough.push(item);
            continue;
        }
        seen.add(entry.key);
        entries.push(entry);
    }
    return { entries, passthrough };
}

export function lxPayload(entry: ISyncEntry): ILxPayload | null {
    const parsed = parseLxItems([entry.value]).entries[0];
    if (!parsed) return null;
    const name = typeof entry.value.name === 'string' ? entry.value.name.trim().slice(0, 200) : '';
    const script = typeof entry.value.script === 'string' ? entry.value.script : '';
    if (!name || !script) return null;
    const version =
        typeof entry.value.version === 'string'
            ? entry.value.version.trim().slice(0, 100) || undefined
            : undefined;
    const url = cleanLxUrl(typeof entry.value.url === 'string' ? entry.value.url : undefined);
    const addedAt =
        typeof entry.value.addedAt === 'number' && Number.isFinite(entry.value.addedAt)
            ? Math.max(0, Math.trunc(entry.value.addedAt))
            : 0;
    return { key: parsed.key, name, script, version, url, addedAt };
}

export function itemsFromEntries(
    entries: ISyncEntry[],
    passthrough: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
    return [...entries.map((entry) => entry.value), ...passthrough];
}

function sanitizePlaylistSongCount(value: unknown): number | undefined {
    const parsed = parseStoredInteger(value, 2147483647);
    return parsed !== null && parsed > 0 ? parsed : undefined;
}

function sanitizePlaylistBookmarkedAt(value: unknown): number {
    const parsed = parseStoredInteger(value, Number.MAX_SAFE_INTEGER);
    return parsed !== null && parsed > 0 ? parsed : 0;
}

/** 对齐 Android JSON primitive 的 intOrNull/longOrNull：仅接受整数内容（数字或纯数字字符串）。 */
function parseStoredInteger(value: unknown, max: number): number | null {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value <= max && value >= -max ? value : null;
    }
    if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) {
        const parsed = Number(value);
        return Number.isSafeInteger(parsed) && parsed <= max && parsed >= -max ? parsed : null;
    }
    return null;
}

function normalizeText(raw: string): string {
    return raw.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertDocumentSize(raw: string, message: string) {
    if (new TextEncoder().encode(raw).length > COMPANION_MAX_DOCUMENT_BYTES) {
        throw new Error(message);
    }
}
