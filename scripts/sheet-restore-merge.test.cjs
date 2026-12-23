// 非 UI 回归：追加恢复时把备份中缺少的歌曲按备份顺序插到已有歌单顶部，不再复制同名歌单。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

const src = resolve(__dirname, '..', 'src');

function loadModule(path, stubs = {}, loaded = new Map()) {
    if (loaded.has(path)) return loaded.get(path).exports;
    const module = { exports: {} };
    loaded.set(path, module);
    const compiled = ts.transpileModule(readFileSync(path, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const importModule = (name) => {
        if (Object.hasOwn(stubs, name)) return stubs[name];
        if (/^@(common|infra|renderer)\//.test(name)) {
            return loadModule(resolve(src, `${name.slice(1)}.ts`), stubs, loaded);
        }
        if (name.startsWith('.')) {
            return loadModule(resolve(path, '..', `${name}.ts`), stubs, loaded);
        }
        if (['jotai/vanilla', 'jotai/react', 'nanoid', 'react'].includes(name)) {
            return require(name);
        }
        throw new Error(`Unexpected import: ${name}`);
    };
    runInThisContext(`(function (module, exports, require) { ${compiled}\n})`, {
        filename: path,
    })(module, module.exports, importModule);
    return module.exports;
}

const song = (id, title) => ({
    platform: 'wy',
    id,
    title,
    artist: '',
    album: '',
    duration: null,
    artwork: null,
    raw: JSON.stringify({ platform: 'wy', id, title, artist: '', album: '' }),
});

function storeFixture() {
    const old1 = song('111', '旧歌1');
    const old2 = song('222', '旧歌2');
    let data = {
        sheets: [{ id: 'sheet1', title: '通勤歌单', type: 'user', sortOrder: 0 }],
        relations: [
            { sheetId: 'sheet1', platform: 'wy', musicId: '111', sortOrder: 5, addedAt: 1 },
            { sheetId: 'sheet1', platform: 'wy', musicId: '222', sortOrder: 10, addedAt: 1 },
        ],
        items: {
            [`wy\0${old1.id}`]: { ...old1 },
            [`wy\0${old2.id}`]: { ...old2 },
        },
        starred: [],
    };
    const stubs = {
        './jsonFile': {
            JsonFileStore: class {
                load = async () => data;
                get = () => data;
                isLoaded = () => true;
                scheduleSave() {}
                async replaceData(next) {
                    data = next;
                }
            },
        },
        './tauriFs': { getUserDataFile: (p) => p },
        './pathUtils': { pathKey: (p) => p },
        '@renderer/common/kvStore': {
            asyncKV: { get: async () => undefined, set: async () => {}, setMany: async () => {} },
        },
        '@infra/logger/renderer': {
            default: { warn() {}, info() {}, debug() {}, error() {} },
        },
    };
    return {
        stubs,
        get data() {
            return data;
        },
    };
}

test('追加恢复只把缺少的歌按备份顺序放顶部，原歌单与歌单位置不复制', async () => {
    const fixture = storeFixture();
    const { musicSheetStore } = loadModule(
        resolve(src, 'infra/tauriBridge/bridges/data/musicSheetStore.ts'),
        fixture.stubs,
    );

    await musicSheetStore.importSheets(
        [
            {
                id: 'sheet1',
                title: '通勤歌单',
                musicList: [
                    song('333', '新歌1'),
                    song('111', '旧歌1'),
                    song('444', '新歌2'),
                ],
            },
            {
                id: 'sheet2',
                title: '新歌单',
                musicList: [song('555', '甲'), song('666', '乙')],
            },
        ],
        'append',
    );

    const userSheets = fixture.data.sheets.filter(
        (sheet) => sheet.id !== 'favorite' && sheet.id !== '__play_queue__' && sheet.id !== '__downloaded__',
    );
    assert.equal(userSheets.filter((sheet) => sheet.title === '通勤歌单').length, 1);
    assert.deepEqual(
        (await musicSheetStore.getSheetDetail('sheet1')).musicList.map((item) => item.title),
        ['新歌1', '新歌2', '旧歌1', '旧歌2'],
    );
    assert.equal(fixture.data.sheets.some((sheet) => sheet.id === 'sheet2'), true);
    assert.deepEqual(
        (await musicSheetStore.getSheetDetail('sheet2')).musicList.map((item) => item.title),
        ['甲', '乙'],
    );
});
