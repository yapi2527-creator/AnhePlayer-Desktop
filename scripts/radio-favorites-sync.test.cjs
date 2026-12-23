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
        if (name === 'jotai/vanilla' || name === 'jotai/react' || name === 'react')
            return require(name);
        throw new Error(`Unexpected import: ${name}`);
    };
    runInThisContext(`(function (module, exports, require) { ${compiled}\n})`, { filename: path })(
        module,
        module.exports,
        importModule,
    );
    return module.exports;
}

const sync = loadSource(resolve(src, 'infra/backup/common/companionSync.ts'), {}, new Map());
const { DOMESTIC_RADIO_PLATFORM } = loadSource(
    resolve(src, 'common/radioBrowser.ts'),
    {},
    new Map(),
);

function radioStation(id, title) {
    return {
        platform: DOMESTIC_RADIO_PLATFORM,
        id,
        title,
        artist: '',
        album: '',
        radioBrowser: {
            country: '中国',
            countryCode: 'CN',
            language: '',
            tags: [],
            codec: '',
            bitrate: 0,
            clickCount: 0,
            clickTrend: 0,
            votes: 0,
        },
    };
}

function createHarness(
    t,
    { initial = [], failGet = false, failSet = false, failMigration = false } = {},
) {
    const storage = new Map();
    if (initial.length) storage.set('domesticRadioFavorites', structuredClone(initial));
    const values = {
        failGet,
        failSet,
        setAttempts: 0,
    };
    const warnings = [];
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
        'backup.webdav.syncOnlinePlaylists': false,
        'backup.webdav.syncLxSources': false,
    };
    const previousWindow = globalThis.window;
    const previousStorage = globalThis.localStorage;
    globalThis.localStorage = localStorage;
    globalThis.window = globalThis.window ?? {};
    globalThis.window['@infra/app-config'] = { syncConfig: async () => ({ ...config }) };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = previousStorage;
    });

    const serverFiles = {
        '/AnhePlayer/AnhePlayerSyncData.json': sync.encodeCompanionDocument(
            sync.withSections(sync.emptyCompanionDocument(1), {
                domesticRadio: [{ id: 'qtfm:2', name: '远端二台', country: 'CN' }],
            }),
        ),
    };
    const stubs = {
        '@renderer/common/kvStore': {
            asyncKV: {
                get: async (key) => {
                    if (values.failGet) throw new Error('模拟读取失败');
                    return structuredClone(storage.get(key));
                },
                set: async (key, value) => {
                    values.setAttempts++;
                    if (values.failSet) throw new Error('模拟写入失败');
                    storage.set(key, structuredClone(value));
                },
            },
        },
        '@infra/logger/renderer': {
            default: {
                warn: (...args) => warnings.push(args),
            },
        },
        '@infra/tauriBridge/bridges/data/musicSheetStore': {
            musicSheetStore: {
                migrateLegacyRadioFavorites: async () => {
                    if (failMigration) throw new Error('模拟旧收藏迁移读取失败');
                },
            },
        },
        '@infra/backup/common/restoreValidation': {
            parseBackupData: () => {
                throw new Error('unused');
            },
        },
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
                    return true;
                }
                throw new Error(`unexpected command ${command}`);
            },
        },
    };
    const loaded = new Map();
    const favorites = loadSource(resolve(src, 'infra/radio/favorites.ts'), stubs, loaded);
    const { backupStore } = loadSource(
        resolve(src, 'infra/tauriBridge/bridges/data/backupStore.ts'),
        stubs,
        loaded,
    );
    return { sync, favorites, backupStore, storage, serverFiles, values, warnings };
}

test('同步快照加载失败时 reject，不用空列表覆盖已有收藏或远端', async (t) => {
    const local = radioStation('qtfm:1', '本机一台');
    const harness = createHarness(t, { initial: [local], failGet: true });
    const remoteBefore = harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'];

    await assert.rejects(
        harness.favorites.getRadioFavoritesSnapshot(DOMESTIC_RADIO_PLATFORM),
        /模拟读取失败/,
    );
    assert.deepEqual(harness.storage.get('domesticRadioFavorites'), [local]);

    // 用户点击收藏仍保留日志降级，不向外抛出未处理的 rejection。
    await harness.favorites.loadRadioFavorites(DOMESTIC_RADIO_PLATFORM);
    assert.equal(harness.warnings.length, 1);
    assert.match(harness.warnings[0][0], /访问本机电台收藏失败/);

    const attempted = await harness.backupStore.syncWebDAV();
    assert.equal(attempted.success, false);
    assert.match(attempted.error, /模拟读取失败/);
    assert.equal(harness.serverFiles['/AnhePlayer/AnhePlayerSyncData.json'], remoteBefore);
    assert.equal(harness.storage.has('anhe-webdav-sync-meta'), false);
});

test('同步快照遇到旧收藏迁移读取失败时 reject，不返回空数组', async (t) => {
    const local = radioStation('qtfm:1', '本机一台');
    const harness = createHarness(t, { initial: [local], failMigration: true });

    await assert.rejects(
        harness.favorites.getRadioFavoritesSnapshot(DOMESTIC_RADIO_PLATFORM),
        /模拟旧收藏迁移读取失败/,
    );
    assert.deepEqual(harness.storage.get('domesticRadioFavorites'), [local]);
});

test('同步替换在 IndexedDB 写入失败时 reject，不推进成功基线', async (t) => {
    const local = radioStation('qtfm:1', '本机一台');
    const remote = radioStation('qtfm:2', '远端二台');
    const third = radioStation('qtfm:3', '远端三台');
    const harness = createHarness(t, { initial: [local] });
    const first = await harness.backupStore.syncWebDAV();
    assert.equal(first.success, true);
    const baselineBefore = harness.storage.get('anhe-webdav-sync-meta');
    const localBefore = structuredClone(harness.storage.get('domesticRadioFavorites'));
    assert.ok(baselineBefore);
    assert.ok(localBefore.some((station) => station.id === remote.id));

    const remotePath = '/AnhePlayer/AnhePlayerSyncData.json';
    const remoteDocument = JSON.parse(harness.serverFiles[remotePath]);
    remoteDocument.sections.domesticRadio.items.push({
        id: third.id,
        name: third.title,
        country: 'CN',
    });
    harness.serverFiles[remotePath] = JSON.stringify(remoteDocument);
    harness.values.failSet = true;

    await assert.rejects(
        harness.favorites.replaceRadioFavorites(DOMESTIC_RADIO_PLATFORM, [local, remote, third]),
        /模拟写入失败/,
    );
    const attempted = await harness.backupStore.syncWebDAV();
    assert.equal(attempted.success, false);
    assert.match(attempted.error, /模拟写入失败/);
    assert.deepEqual(harness.storage.get('domesticRadioFavorites'), localBefore);
    assert.equal(harness.storage.get('anhe-webdav-sync-meta'), baselineBefore);
    // 合并结果已写远端但本机未应用；旧基线保留，下次同步仍会重新尝试落本机，不会当作删除。
    const written = JSON.parse(harness.serverFiles[remotePath]);
    assert.deepEqual(
        written.sections.domesticRadio.items.map((item) => item.id).sort(),
        [local.id, remote.id, third.id].sort(),
    );
});

test('点击收藏的存储失败仍走友好日志提示，不向调用方抛错', async (t) => {
    const station = radioStation('qtfm:1', '本机一台');
    const harness = createHarness(t, { failSet: true });

    await harness.favorites.toggleRadioFavorite(station);
    assert.equal(harness.values.setAttempts, 1);
    assert.equal(harness.warnings.length, 1);
    assert.match(harness.warnings[0][0], /访问本机电台收藏失败/);
    assert.equal(harness.storage.has('domesticRadioFavorites'), false);
});
