const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const test = require('node:test');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

const src = resolve(__dirname, '../src');

function loadSource(path, stubs, loaded) {
    if (loaded.has(path)) return loaded.get(path).exports;
    const module = { exports: {} };
    loaded.set(path, module);
    const compiled = ts.transpileModule(readFileSync(path, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const importModule = (name) => {
        if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
        if (/^@(common|infra|renderer)\//.test(name)) {
            return loadSource(resolve(src, `${name.slice(1)}.ts`), stubs, loaded);
        }
        if (name.startsWith('.')) {
            const target = resolve(dirname(path), name);
            return loadSource(target.endsWith('.ts') ? target : `${target}.ts`, stubs, loaded);
        }
        throw new Error(`Unexpected import: ${name}`);
    };
    runInThisContext(`(function (module, exports, require) { ${compiled}\n})`, { filename: path })(
        module,
        module.exports,
        importModule,
    );
    return module.exports;
}

function loadSync() {
    const path = resolve(src, 'infra/backup/common/companionSync.ts');
    return loadSource(path, {}, new Map());
}

test('洛雪歌单返回值保留规范平台代码而不改动歌曲搜索', () => {
    const mediaUtil = loadSource(
        resolve(src, 'infra/pluginManager/common/mediaUtil.ts'),
        {},
        new Map(),
    );
    const sheets = mediaUtil.attachLxSourceKeyToSheetResult(
        'search',
        ['关键词', 1, 'sheet'],
        { isEnd: true, data: [{ platform: '网易云音乐', id: '123', title: '歌单' }] },
        'wy',
    );
    assert.equal(sheets.data[0].platform, '网易云音乐');
    assert.equal(sheets.data[0].lxSourceKey, 'wy');

    const songs = mediaUtil.attachLxSourceKeyToSheetResult(
        'search',
        ['关键词', 1, 'music'],
        { isEnd: true, data: [{ platform: '网易云音乐', id: '456', title: '歌曲' }] },
        'wy',
    );
    assert.equal(songs.data[0].lxSourceKey, undefined);

    const topLists = mediaUtil.attachLxSourceKeyToSheetResult(
        'getTopLists',
        [],
        [{ title: '流行榜', data: [{ platform: '非标准展示名', id: '789', title: '榜单歌单' }] }],
        'wy',
    );
    assert.equal(topLists[0].lxSourceKey, undefined);
    assert.equal(topLists[0].data[0].lxSourceKey, 'wy');
});

function createStoreHarness(
    t,
    {
        server = {},
        radio = [],
        radioStorage = {},
        online = [],
        onlineStorage = {},
        syncOnline = false,
    } = {},
) {
    const sync = loadSync();
    const serverFiles = { ...server };
    let localRadio = radio.map((item) => ({ ...item }));
    let localLx = [];
    let localOnline = online.map((item) => ({ ...item }));
    const storage = new Map();
    const localStorage = {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: (key) => storage.delete(key),
    };
    const config = {
        'backup.webdav.url': 'https://example.invalid/dav',
        'backup.webdav.username': 'test',
        'backup.webdav.password': 'unused',
        'backup.webdav.syncSongs': false,
        'backup.webdav.syncRadio': true,
        'backup.webdav.syncOnlinePlaylists': syncOnline,
        'backup.webdav.syncLxSources': false,
    };
    const previousWindow = globalThis.window;
    const previousStorage = globalThis.localStorage;
    globalThis.localStorage = localStorage;
    globalThis.window = {
        '@infra/app-config': { syncConfig: async () => ({ ...config }) },
    };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = previousStorage;
    });
    const stubs = {
        '@infra/backup/renderer/companionData': {
            readLocalRadioSection: async () => {
                if (radioStorage.readError) throw radioStorage.readError;
                return {
                    entries: sync.parseRadioItems(localRadio, (id) => id.startsWith('qtfm:'))
                        .entries,
                    passthrough: [],
                };
            },
            applyRadioEntries: async (entries) => {
                if (radioStorage.writeError) throw radioStorage.writeError;
                localRadio = entries.map((entry) => ({ ...entry.value }));
            },
            readLocalLxSection: async () => ({ entries: localLx, passthrough: [] }),
            applyLxEntries: async (entries) => {
                localLx = entries;
            },
            readLocalOnlinePlaylistSection: async () => {
                if (onlineStorage.readError) throw onlineStorage.readError;
                return {
                    entries: sync.parseOnlinePlaylistItems(localOnline).entries,
                    passthrough: [],
                };
            },
            applyOnlinePlaylistEntries: async (entries) => {
                if (onlineStorage.writeError) throw onlineStorage.writeError;
                localOnline = entries.map((entry) => ({ ...entry.value }));
            },
            subscribeOnlinePlaylistChange: async () => () => {},
        },
        '@infra/backup/common/restoreValidation': {
            parseBackupData: () => {
                throw new Error('unused');
            },
        },
        '@infra/radio/favorites': { subscribeRadioFavoriteChange: () => () => {} },
        './musicSheetStore': {
            onUserSheetsMutated: () => () => {},
            getExportableSheets: async () => [],
            getSheetMusicRaw: async () => [],
            importSheets: async () => ({ sheetsCount: 0, songsCount: 0 }),
            applySyncedSheets: async () => {},
        },
        './tauriFs': { readTextFile: async () => null, writeTextFile: async () => true },
        '../../ipc': {
            tauriInvoke: async (command, args) => {
                if (command === 'webdav_get') return serverFiles[args.path] ?? null;
                if (command === 'webdav_put') {
                    serverFiles[args.path] = args.content;
                    return null;
                }
                throw new Error(`unexpected command ${command}`);
            },
        },
    };
    const { backupStore } = loadSource(
        resolve(src, 'infra/tauriBridge/bridges/data/backupStore.ts'),
        stubs,
        new Map(),
    );
    return {
        sync,
        backupStore,
        serverFiles,
        storage,
        getRadio: () => localRadio,
        getOnline: () => localOnline,
    };
}

test('只同步所选分区，写入独立文件并保留移动端的在线歌单分区', async (t) => {
    const online = {
        version: 1,
        sections: {
            onlinePlaylists: { items: [{ sourceId: 'wy', playlistId: '42' }] },
            lxSources: { items: [{ name: '云端音源', script: 'keep', addedAt: 1 }] },
            futureSection: { anything: true },
        },
    };
    const harness = createStoreHarness(t, {
        server: { '/AnhePlayer/AnhePlayerSyncData.json': JSON.stringify(online) },
        radio: [{ id: 'qtfm:1', name: '一台', country: 'CN' }],
    });
    const result = await harness.backupStore.syncWebDAV();
    assert.equal(result.success, true);
    assert.equal(result.radioCount, 1);
    assert.equal(result.sheetsCount, 0);
    assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerBackup.json'], undefined);
    const written = JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']);
    assert.deepEqual(written.sections.onlinePlaylists, online.sections.onlinePlaylists);
    assert.deepEqual(written.sections.futureSection, online.sections.futureSection);
    assert.deepEqual(written.sections.lxSources, online.sections.lxSources);
    assert.deepEqual(written.sections.domesticRadio.items, [
        { id: 'qtfm:1', name: '一台', country: 'CN' },
    ]);

    const noop = await harness.backupStore.syncWebDAV();
    assert.equal(noop.success, true);
    assert.equal(noop.direction, 'noop');
});

test('在线歌单分区同步公开收藏元信息并保留未知条目', async (t) => {
    const remote = {
        version: 1,
        futureRoot: true,
        sections: {
            onlinePlaylists: {
                items: [
                    {
                        sourceId: 'wy',
                        playlistId: '8',
                        name: '远端歌单',
                        coverUrl: 'https://example.com/8.jpg',
                        subtitle: '创建者',
                        songCount: 8,
                        bookmarkedAt: 80,
                        musicList: [{ id: 'track-secret' }],
                    },
                    { sourceId: 'qs', playlistId: 'private', name: '汽水账号歌单', cookie: 'x' },
                ],
            },
            futureSection: { items: [{ keep: true }] },
        },
    };
    const harness = createStoreHarness(t, {
        server: { '/AnhePlayer/AnhePlayerSyncData.json': JSON.stringify(remote) },
        online: [
            {
                sourceId: 'wy',
                playlistId: '123',
                name: '本机歌单',
                coverUrl: 'https://example.com/123.jpg',
                subtitle: '创建者：作者',
                songCount: 3,
                bookmarkedAt: 100,
            },
        ],
        syncOnline: true,
    });
    const result = await harness.backupStore.syncWebDAV();
    assert.equal(result.success, true);
    assert.equal(result.onlinePlaylistsCount, 2);
    assert.equal(result.sheetsCount, 0);
    assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerBackup.json'], undefined);
    const written = JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']);
    assert.equal(written.futureRoot, true);
    assert.deepEqual(written.sections.futureSection, remote.sections.futureSection);
    assert.equal(written.sections.onlinePlaylists.items.length, 3);
    assert.deepEqual(
        written.sections.onlinePlaylists.items.find((item) => item.playlistId === '8'),
        {
            sourceId: 'wy',
            playlistId: '8',
            name: '远端歌单',
            coverUrl: 'https://example.com/8.jpg',
            subtitle: '创建者',
            songCount: 8,
            bookmarkedAt: 80,
        },
    );
    assert.deepEqual(
        written.sections.onlinePlaylists.items.find((item) => item.playlistId === 'private'),
        remote.sections.onlinePlaylists.items[1],
    );
    assert.deepEqual(
        harness
            .getOnline()
            .map((item) => `${item.sourceId}:${item.playlistId}`)
            .sort(),
        ['wy:123', 'wy:8'],
    );
    assert.equal(harness.getOnline().find((item) => item.playlistId === '8').musicList, undefined);

    const noop = await harness.backupStore.syncWebDAV();
    assert.equal(noop.success, true);
    assert.equal(noop.direction, 'noop');

    // 本机取消收藏后，通过基线向远端传播删除，未知条目仍保留。
    const removedIndex = harness.getOnline().findIndex((item) => item.playlistId === '123');
    harness.getOnline().splice(removedIndex, 1);
    const deleted = await harness.backupStore.syncWebDAV();
    assert.equal(deleted.success, true);
    assert.equal(deleted.direction, 'push');
    assert.equal(deleted.onlinePlaylistsCount, 1);
    const afterDelete = JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']);
    assert.deepEqual(
        afterDelete.sections.onlinePlaylists.items.map((item) => item.playlistId),
        ['8', 'private'],
    );
    assert.deepEqual(
        afterDelete.sections.onlinePlaylists.items.find((item) => item.playlistId === 'private'),
        remote.sections.onlinePlaylists.items[1],
    );
});

test('在线歌单分区开关关闭时保留远端副本且不触碰本机收藏', async (t) => {
    const remoteOnline = {
        items: [
            {
                sourceId: 'tx',
                playlistId: '9',
                name: '安卓歌单',
                subtitle: '创建者：安卓',
                songCount: 2,
                bookmarkedAt: 50,
            },
        ],
    };
    const harness = createStoreHarness(t, {
        server: {
            '/AnhePlayer/AnhePlayerSyncData.json': JSON.stringify({
                version: 1,
                sections: { onlinePlaylists: remoteOnline },
            }),
        },
        radio: [{ id: 'qtfm:1', name: '一台', country: 'CN' }],
        online: [
            { sourceId: 'wy', playlistId: '1', name: '本机歌单', subtitle: '', bookmarkedAt: 10 },
        ],
        syncOnline: false,
    });
    const result = await harness.backupStore.syncWebDAV();
    assert.equal(result.success, true);
    assert.equal(result.radioCount, 1);
    assert.equal(result.onlinePlaylistsCount, 0);
    const written = JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']);
    assert.deepEqual(written.sections.onlinePlaylists, remoteOnline);
    assert.deepEqual(harness.getOnline(), [
        { sourceId: 'wy', playlistId: '1', name: '本机歌单', subtitle: '', bookmarkedAt: 10 },
    ]);
});

test('在线歌单读取失败中止同步，落盘失败保留旧基线并可重试拉取', async (t) => {
    const onlineStorage = {};
    const harness = createStoreHarness(t, {
        online: [
            { sourceId: 'wy', playlistId: '1', name: '一台歌单', subtitle: '', bookmarkedAt: 10 },
        ],
        onlineStorage,
        syncOnline: true,
    });
    assert.equal((await harness.backupStore.syncWebDAV()).success, true);
    const baseline = [...harness.storage.entries()];
    const remote = JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']);
    remote.sections.onlinePlaylists.items.push({
        sourceId: 'tx',
        playlistId: '2',
        name: '二台歌单',
        subtitle: '',
        bookmarkedAt: 20,
    });
    harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'] = JSON.stringify(remote);
    const remoteBefore = harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'];

    onlineStorage.readError = new Error('收藏读取失败');
    assert.equal((await harness.backupStore.syncWebDAV()).success, false);
    assert.deepEqual([...harness.storage.entries()], baseline);
    assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], remoteBefore);
    onlineStorage.readError = null;

    onlineStorage.writeError = new Error('收藏写入失败');
    assert.equal((await harness.backupStore.syncWebDAV()).success, false);
    assert.deepEqual([...harness.storage.entries()], baseline);
    assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], remoteBefore);
    assert.equal(harness.getOnline().length, 1);
    onlineStorage.writeError = null;

    const retried = await harness.backupStore.syncWebDAV();
    assert.equal(retried.success, true);
    assert.equal(retried.direction, 'pull');
    assert.equal(harness.getOnline().length, 2);
});

test('在线歌单超过数量上限时中止同步', async (t) => {
    const online = Array.from({ length: 501 }, (_, index) => ({
        sourceId: 'wy',
        playlistId: String(index + 1),
        name: `歌单${index + 1}`,
        subtitle: '',
        bookmarkedAt: 1,
    }));
    const harness = createStoreHarness(t, { online, syncOnline: true });
    const result = await harness.backupStore.syncWebDAV();
    assert.equal(result.success, false);
    assert.match(result.error, /数量限制/);
    assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], undefined);
    assert.equal(harness.storage.size, 0);
});

test('拒绝超限的远端在线歌单与超限并集，且有界清洗元数据', async (t) => {
    const sync = loadSync();
    assert.equal(
        sync.makeOnlinePlaylistEntry({
            sourceId: 'wy',
            playlistId: 'x'.repeat(257),
            name: '无效 ID',
            subtitle: '',
            bookmarkedAt: 1,
        }),
        null,
    );
    const longName = sync.makeOnlinePlaylistEntry({
        sourceId: 'wy',
        playlistId: '1',
        name: '歌'.repeat(200),
        subtitle: '描述'.repeat(100),
        bookmarkedAt: 1,
    });
    assert.equal(longName.value.name.length, 160);
    assert.equal(longName.value.subtitle.length, 120);

    const makeEntry = (sourceId, playlistId) => ({
        sourceId,
        playlistId: String(playlistId),
        name: `歌单${playlistId}`,
        subtitle: '',
        bookmarkedAt: 1,
    });
    const remoteOverflow = Array.from({ length: 501 }, (_, i) => makeEntry('wy', i + 1));
    const remoteRaw = JSON.stringify({
        version: 1,
        sections: { domesticRadio: { items: [] }, onlinePlaylists: { items: remoteOverflow } },
    });
    const remoteHarness = createStoreHarness(t, {
        server: { '/AnhePlayer/AnhePlayerSyncData.json': remoteRaw },
        syncOnline: true,
    });
    const remoteResult = await remoteHarness.backupStore.syncWebDAV();
    assert.equal(remoteResult.success, false);
    assert.match(remoteResult.error, /远程同步条目超过数量限制/);
    assert.equal(remoteHarness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], remoteRaw);

    const local = Array.from({ length: 300 }, (_, i) => makeEntry('tx', i + 1));
    const remote = Array.from({ length: 300 }, (_, i) => makeEntry('wy', i + 1001));
    const unionRaw = JSON.stringify({
        version: 1,
        sections: { domesticRadio: { items: [] }, onlinePlaylists: { items: remote } },
    });
    const unionHarness = createStoreHarness(t, {
        server: { '/AnhePlayer/AnhePlayerSyncData.json': unionRaw },
        online: local,
        syncOnline: true,
    });
    const unionResult = await unionHarness.backupStore.syncWebDAV();
    assert.equal(unionResult.success, false);
    assert.match(unionResult.error, /合并后的同步条目超过数量限制/);
    assert.equal(unionHarness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], unionRaw);
    assert.equal(unionHarness.getOnline().length, 300);
});

test('WebDAV 备份拒绝超限的在线歌单并集', async (t) => {
    const makeEntry = (sourceId, playlistId) => ({
        sourceId,
        playlistId: String(playlistId),
        name: `歌单${playlistId}`,
        subtitle: '',
        bookmarkedAt: 1,
    });
    const local = Array.from({ length: 300 }, (_, i) => makeEntry('tx', i + 1));
    const remote = Array.from({ length: 300 }, (_, i) => makeEntry('wy', i + 1001));
    const raw = JSON.stringify({
        version: 1,
        sections: { onlinePlaylists: { items: remote } },
    });
    const harness = createStoreHarness(t, {
        server: { '/AnhePlayer/AnhePlayerSyncData.json': raw },
        online: local,
        syncOnline: true,
    });

    const result = await harness.backupStore.backupToWebDAV();
    assert.equal(result.success, false);
    assert.match(result.error, /合并后的同步条目超过数量限制/);
    assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], raw);
});

test('同步和备份均将透传条目计入在线歌单数量上限', async (t) => {
    const makeEntry = (sourceId, playlistId) => ({
        sourceId,
        playlistId: String(playlistId),
        name: `歌单${playlistId}`,
        subtitle: '',
        bookmarkedAt: 1,
    });
    const passthrough = Array.from({ length: 499 }, (_, i) => ({
        sourceId: 'unknown',
        playlistId: `legacy-${i}`,
        name: `兼容条目${i}`,
    }));
    const raw = JSON.stringify({
        version: 1,
        sections: {
            onlinePlaylists: {
                items: [makeEntry('wy', 'remote'), ...passthrough],
            },
        },
    });
    const local = [makeEntry('tx', 'local-1'), makeEntry('tx', 'local-2')];

    for (const operation of ['syncWebDAV', 'backupToWebDAV']) {
        const harness = createStoreHarness(t, {
            server: { '/AnhePlayer/AnhePlayerSyncData.json': raw },
            online: local,
            syncOnline: true,
        });
        const result = await harness.backupStore[operation]();
        assert.equal(result.success, false);
        assert.match(result.error, /合并后的同步条目超过数量限制/);
        assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], raw);
    }
});

test('PC 星标在线歌单可导入收藏元信息并与 Android 字段往返一致', async () => {
    const sync = loadSync();
    let starred = [
        {
            platform: '网易云音乐',
            id: '123',
            title: '网易歌单',
            artwork: 'https://example.com/a.jpg',
            raw: JSON.stringify({
                platform: '网易云音乐',
                lxSourceKey: 'wy',
                id: '123',
                title: '网易歌单',
                artwork: 'https://example.com/a.jpg',
                artist: '作者',
                description: '简介',
                worksNum: 7,
                musicList: [{ id: 'secret-track' }],
                cookie: 'private-cookie',
            }),
            sortOrder: 0,
            starredAt: 1000,
        },
        {
            platform: 'QQ音乐',
            id: '456',
            title: 'QQ 歌单',
            artwork: null,
            raw: JSON.stringify({
                platform: 'QQ音乐',
                id: '456',
                title: 'QQ 歌单',
                description: '每周更新',
                worksNum: 9,
            }),
            sortOrder: 0,
            starredAt: 2000,
        },
        {
            platform: 'qs',
            id: '789',
            title: '汽水账号歌单',
            artwork: null,
            raw: '{}',
            sortOrder: 0,
            starredAt: 3000,
        },
        {
            platform: 'mg',
            id: '111',
            title: '咪咕歌单',
            artwork: null,
            raw: '{}',
            sortOrder: 0,
            starredAt: 4000,
        },
    ];
    const fakeStore = {
        getStarredSheets: async () => starred.map((item) => ({ ...item })),
        starSheet: async (sheet) => {
            const entry = {
                platform: sheet.platform,
                id: String(sheet.id),
                title: sheet.title ?? null,
                artwork: sheet.artwork ?? null,
                raw: JSON.stringify(sheet),
                sortOrder: 0,
                starredAt: Date.now(),
            };
            const index = starred.findIndex(
                (item) => item.platform === entry.platform && item.id === entry.id,
            );
            if (index >= 0) starred[index] = entry;
            else starred.push(entry);
        },
        unstarSheet: async (platform, id) => {
            starred = starred.filter(
                (item) => !(item.platform === platform && item.id === String(id)),
            );
        },
    };
    const fakeRenderer = {
        default: {
            starMusicSheet: async (sheet) => {
                await fakeStore.starSheet(sheet);
            },
            unstarMusicSheet: async (base) => {
                await fakeStore.unstarSheet(base.platform, base.id);
            },
            subscribeStarredChange: () => () => {},
        },
    };
    const dataModule = loadSource(
        resolve(src, 'infra/backup/renderer/companionData.ts'),
        {
            '@infra/radio/favorites': {
                getRadioFavoritesSnapshot: async () => [],
                replaceRadioFavorites: async () => {},
            },
            '@infra/pluginManager/common/constant': { CONTEXT_BRIDGE_KEY: '@infra/plugin-manager' },
            '@infra/tauriBridge/bridges/data/musicSheetStore': { musicSheetStore: fakeStore },
            '@infra/musicSheet/renderer': fakeRenderer,
        },
        new Map(),
    );

    const local = await dataModule.readLocalOnlinePlaylistSection();
    assert.deepEqual(
        local.entries.map((entry) => entry.key),
        ['tx:456', 'wy:123'],
    );
    const byKey = Object.fromEntries(local.entries.map((entry) => [entry.key, entry.value]));
    assert.deepEqual(byKey['wy:123'], {
        sourceId: 'wy',
        playlistId: '123',
        name: '网易歌单',
        coverUrl: 'https://example.com/a.jpg',
        subtitle: '创建者：作者',
        songCount: 7,
        bookmarkedAt: 1000,
    });
    assert.equal(byKey['wy:123'].musicList, undefined);
    assert.equal(byKey['wy:123'].cookie, undefined);
    assert.deepEqual(byKey['tx:456'], {
        sourceId: 'tx',
        playlistId: '456',
        name: 'QQ 歌单',
        subtitle: '每周更新',
        songCount: 9,
        bookmarkedAt: 2000,
    });

    const androidEntry = sync.makeOnlinePlaylistEntry({
        sourceId: 'kg',
        playlistId: '77',
        name: '酷狗歌单',
        coverUrl: 'https://example.com/77.jpg',
        subtitle: '创建者：安卓',
        songCount: 12,
        bookmarkedAt: 500,
    });
    await dataModule.applyOnlinePlaylistEntries([...local.entries, androidEntry]);
    const added = starred.find((item) => item.platform === 'kg' && item.id === '77');
    assert.ok(added);
    const addedRaw = JSON.parse(added.raw);
    assert.equal(addedRaw.musicList, undefined);
    assert.equal(addedRaw.cookie, undefined);
    assert.deepEqual(addedRaw.__companionSync, {
        sourceId: 'kg',
        subtitle: '创建者：安卓',
        bookmarkedAt: 500,
    });
    const afterAdd = await dataModule.readLocalOnlinePlaylistSection();
    assert.equal(
        afterAdd.entries.find((entry) => entry.key === 'kg:77').fingerprint,
        androidEntry.fingerprint,
    );
    assert.deepEqual(
        afterAdd.entries.map((entry) => entry.key),
        ['kg:77', 'tx:456', 'wy:123'],
    );

    await dataModule.applyOnlinePlaylistEntries(
        afterAdd.entries.filter((entry) => entry.key !== 'kg:77'),
    );
    assert.equal(
        starred.some((item) => item.platform === 'kg' && item.id === '77'),
        false,
    );
    assert.equal(
        starred.some((item) => item.platform === 'qs' && item.id === '789'),
        true,
    );
    assert.equal(
        starred.some((item) => item.platform === 'mg' && item.id === '111'),
        true,
    );

    const observedBeforeConcurrentChange = await dataModule.readLocalOnlinePlaylistSection();
    starred = starred.filter((item) => !(item.platform === '网易云音乐' && item.id === '123'));
    starred.push({
        platform: 'kw',
        id: '88',
        title: '同步期间新收藏',
        artwork: null,
        raw: JSON.stringify({
            platform: 'kw',
            lxSourceKey: 'kw',
            id: '88',
            title: '同步期间新收藏',
        }),
        sortOrder: 0,
        starredAt: 5000,
    });
    await dataModule.applyOnlinePlaylistEntries(
        observedBeforeConcurrentChange.entries,
        observedBeforeConcurrentChange.entries,
    );
    const afterConcurrentChange = await dataModule.readLocalOnlinePlaylistSection();
    assert.equal(
        afterConcurrentChange.entries.some((entry) => entry.key === 'wy:123'),
        false,
    );
    assert.equal(
        afterConcurrentChange.entries.some((entry) => entry.key === 'kw:88'),
        true,
    );
});

test('收藏读取失败时不推送删除，也不推进同步基线', async (t) => {
    const radioStorage = {};
    const harness = createStoreHarness(t, {
        radio: [{ id: 'qtfm:1', name: '一台', country: 'CN' }],
        radioStorage,
    });
    assert.equal((await harness.backupStore.syncWebDAV()).success, true);
    const baseline = [...harness.storage.entries()];
    const remoteBefore = harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'];
    radioStorage.readError = new Error('收藏读取失败');

    assert.equal((await harness.backupStore.syncWebDAV()).success, false);
    assert.deepEqual([...harness.storage.entries()], baseline);
    assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], remoteBefore);
});

test('收藏落盘失败保留旧基线，重试会拉取远端新增而不会将其误删', async (t) => {
    const radioStorage = {};
    const harness = createStoreHarness(t, {
        radio: [{ id: 'qtfm:1', name: '一台', country: 'CN' }],
        radioStorage,
    });
    assert.equal((await harness.backupStore.syncWebDAV()).success, true);
    const baseline = [...harness.storage.entries()];
    const remote = JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']);
    remote.sections.domesticRadio.items.push({ id: 'qtfm:2', name: '二台', country: 'CN' });
    harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'] = JSON.stringify(remote);
    radioStorage.writeError = new Error('收藏写入失败');

    assert.equal((await harness.backupStore.syncWebDAV()).success, false);
    assert.deepEqual([...harness.storage.entries()], baseline);
    assert.equal(harness.getRadio().length, 1);
    radioStorage.writeError = null;
    const retried = await harness.backupStore.syncWebDAV();
    assert.equal(retried.success, true);
    assert.equal(retried.direction, 'pull');
    assert.equal(harness.getRadio().length, 2);
    assert.deepEqual(
        JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']).sections
            .domesticRadio.items,
        remote.sections.domesticRadio.items,
    );
});

test('删除经基线传播，删除与修改冲突保留仍存在的一端', async (t) => {
    const harness = createStoreHarness(t, {
        radio: [{ id: 'qtfm:1', name: '一台', country: 'CN' }],
    });
    assert.equal((await harness.backupStore.syncWebDAV()).direction, 'push');

    harness.getRadio().length = 0;
    const deleted = await harness.backupStore.syncWebDAV();
    assert.equal(deleted.direction, 'push');
    assert.equal(deleted.radioCount, 0);
    let remote = JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']);
    assert.deepEqual(remote.sections.domesticRadio.items, []);

    // 另一端新建电台后，本机空白设备拉取进来。
    remote.sections.domesticRadio.items = [{ id: 'qtfm:2', name: '二台(旧)', country: 'CN' }];
    harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'] = JSON.stringify(remote);
    const pulled = await harness.backupStore.syncWebDAV();
    assert.equal(pulled.direction, 'pull');
    assert.deepEqual(harness.getRadio(), [{ id: 'qtfm:2', name: '二台(旧)', country: 'CN' }]);

    // 本机删除，同时另一端改名：保留仍存在的远端编辑并报告冲突。
    harness.getRadio().length = 0;
    remote = JSON.parse(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json']);
    remote.sections.domesticRadio.items = [{ id: 'qtfm:2', name: '二台(新)', country: 'CN' }];
    harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'] = JSON.stringify(remote);
    const conflicted = await harness.backupStore.syncWebDAV();
    assert.equal(conflicted.conflictsCount, 1);
    assert.deepEqual(harness.getRadio(), [{ id: 'qtfm:2', name: '二台(新)', country: 'CN' }]);
});
