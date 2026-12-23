/* eslint-disable @typescript-eslint/no-require-imports */
/*
 * 非 UI 回归：音源更新通知只写入管理页状态，不自动弹窗或入队。
 * 通过 TypeScript transpile + VM 载入真实 handler，并以真实纯函数/记录守卫校验边界。
 * 不挂载 React，不调用 Tauri、网络或用户存储。
 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

const MODULES = {
    handler: resolve(__dirname, '../src/renderer/mainWindow/common/pluginUpdateAlerts.ts'),
    lxRuntime: resolve(__dirname, '../src/infra/pluginManager/common/lxRuntime.ts'),
    pluginManager: resolve(__dirname, '../src/infra/pluginManager/renderer/index.ts'),
};
const MODAL_MANAGER_ID = '@renderer/mainWindow/components/ui/Modal/modalManager';
const compiled = new Map();

function compile(filename) {
    if (!compiled.has(filename)) {
        const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
            },
        });
        compiled.set(filename, outputText);
    }
    return compiled.get(filename);
}

function runCommonJs(filename, dependencies, globals = {}) {
    const module = { exports: {} };
    runInNewContext(
        compile(filename),
        {
            URL,
            ...globals,
            module,
            exports: module.exports,
            require(id) {
                if (!Object.hasOwn(dependencies, id)) {
                    throw new Error(`Unexpected import: ${id}`);
                }
                return dependencies[id];
            },
        },
        { filename },
    );
    return module.exports;
}

/** 只包装 lxRuntime 的纯 URL 归一化函数，便于确认 handler 确实经过它过滤。 */
function createLxRuntimeSpy() {
    const actual = runCommonJs(MODULES.lxRuntime, {});
    const readCalls = [];
    return {
        readCalls,
        dependency: {
            ...actual,
            readLxUpdateUrl(value) {
                readCalls.push(value);
                return actual.readLxUpdateUrl(value);
            },
        },
    };
}

/**
 * 以真实 pluginManager 的 record/isSourceEnabled 作为 mock 后端，校验实际记录契约。
 * 仅替换 jotai store、Tauri/日志等模块依赖，不初始化桥接、不触碰磁盘。
 */
function createPluginManagerBackend() {
    const createAtom = (initialValue) => ({ initialValue });
    const values = new Map();
    const store = {
        get(atom) {
            return values.has(atom) ? values.get(atom) : atom.initialValue;
        },
        set(atom, value) {
            values.set(atom, value);
        },
    };
    const state = {
        store,
        pluginsAtom: createAtom([]),
        pluginLoadFailuresAtom: createAtom([]),
        pluginMetaAtom: createAtom({}),
        pluginAvailabilityAtom: createAtom({}),
        activeSourceHashAtom: createAtom(''),
        pluginUpdateAlertsAtom: createAtom({}),
        pluginUpdateAlertQueueAtom: createAtom([]),
    };
    const exports = runCommonJs(
        MODULES.pluginManager,
        {
            '@common/constant': { QUALITY_KEYS: [], LOCAL_PLUGIN_HASH: '本地' },
            '@infra/i18n/renderer': { t: (key) => key },
            '@infra/logger/renderer': { warn() {}, error() {}, info() {} },
            '@infra/tauriBridge/ipc': {
                tauriInvoke() {
                    throw new Error('非 UI 测试不得调用 Tauri');
                },
            },
            '../common/constant': { CONTEXT_BRIDGE_KEY: '@infra/plugin-manager' },
            '../common/mediaUtil': { matchesPluginPlatform: () => false },
            '../common/lxFailureText': { formatLxFailureMessage: () => undefined },
            '../common/sortByOrder': { sortByPluginOrder: (plugins) => plugins },
            '../common/lxRuntime': {
                describeLxFailure: () => ({ code: 'script-error' }),
                withLxTimeout: (promise) => promise,
            },
            './store': state,
        },
        { window: { '@infra/plugin-manager': {} } },
    );
    assert.equal(typeof exports.default?.recordPluginUpdateAlert, 'function');
    return { manager: exports.default, state };
}

function createHarness() {
    const backend = createPluginManagerBackend();
    const recordCalls = [];
    const enabledChecks = [];
    const syncCalls = [];
    const modalCalls = [];
    const syncData = new Map();
    const syncKV = {
        get(key) {
            syncCalls.push({ op: 'get', key });
            return syncData.get(key);
        },
        set(key, value) {
            syncCalls.push({ op: 'set', key });
            syncData.set(key, value);
        },
        remove(key) {
            syncCalls.push({ op: 'remove', key });
            syncData.delete(key);
        },
    };
    const pluginManager = {
        recordPluginUpdateAlert(...args) {
            recordCalls.push(args);
            return backend.manager.recordPluginUpdateAlert(...args);
        },
        isSourceEnabled(sourceHash) {
            enabledChecks.push(sourceHash);
            return backend.manager.isSourceEnabled(sourceHash);
        },
    };
    const lxRuntime = createLxRuntimeSpy();
    const exports = runCommonJs(MODULES.handler, {
        '@infra/pluginManager/common/lxRuntime': lxRuntime.dependency,
        '@infra/pluginManager/renderer': pluginManager,
        '@renderer/common/kvStore': { syncKV },
        [MODAL_MANAGER_ID]: {
            showModal(...args) {
                modalCalls.push(args);
            },
        },
    });
    assert.equal(typeof exports.handleIncomingPluginUpdateAlert, 'function');
    return {
        handler: exports.handleIncomingPluginUpdateAlert,
        backend,
        recordCalls,
        enabledChecks,
        syncCalls,
        modalCalls,
        lxRuntime,
    };
}

const plain = (value) => JSON.parse(JSON.stringify(value));

function seedSource(backend, sourceHash, enabled) {
    const hash = `test:${sourceHash.slice(0, 16)}`;
    backend.state.store.set(backend.state.pluginsAtom, [{ hash, sourceHash }]);
    backend.state.store.set(backend.state.pluginMetaAtom, { [hash]: { enabled } });
    assert.equal(backend.manager.isSourceEnabled(sourceHash), enabled);
    return hash;
}

function storedAlerts(harness) {
    return harness.backend.state.store.get(harness.backend.state.pluginUpdateAlertsAtom);
}

function alertQueue(harness) {
    return harness.backend.state.store.get(harness.backend.state.pluginUpdateAlertQueueAtom);
}

function sampleNotice(sourceHash) {
    return {
        sourceHash,
        sourceName: '更新提示测试音源',
        version: '1.2.3',
        log: '发现新版本\n请由用户决定是否前往下载并手动替换。',
        updateUrl: 'https://example.com/plugins/demo.js?channel=stable#notes',
    };
}

test('合法 notice 只记录通知，不自动入队或打开弹窗', () => {
    const harness = createHarness();
    const sourceHash = 'a'.repeat(64);
    seedSource(harness.backend, sourceHash, true);
    const notice = sampleNotice(sourceHash);

    assert.equal(harness.handler(notice), undefined);

    const calls = harness.recordCalls;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 1, '不得传 enqueue 选项');
    assert.equal(calls[0][0], storedAlerts(harness)[sourceHash]);
    assert.deepEqual(plain(storedAlerts(harness)[sourceHash]), notice);
    assert.deepEqual(plain(alertQueue(harness)), []);
    assert.deepEqual(harness.modalCalls, []);
    assert.deepEqual(harness.syncCalls, []);
    assert.deepEqual(harness.enabledChecks, []);
    assert.deepEqual(harness.lxRuntime.readCalls, [notice.updateUrl]);
});

test('禁用来源仍保留通知记录，不自动入队或打开弹窗', () => {
    const harness = createHarness();
    const sourceHash = 'b'.repeat(64);
    seedSource(harness.backend, sourceHash, false);
    const notice = {
        sourceHash,
        sourceName: '已禁用的测试音源',
        version: '2.0.0',
        log: '禁用期间收到的更新说明仍应保留。',
    };

    assert.equal(harness.handler(notice), undefined);

    const stored = storedAlerts(harness)[sourceHash];
    assert.ok(stored);
    assert.deepEqual(plain(stored), notice);
    assert.equal(stored.updateUrl, undefined);
    assert.equal(harness.recordCalls.length, 1);
    assert.notEqual(harness.recordCalls[0][1]?.enqueue, true);
    assert.deepEqual(plain(alertQueue(harness)), []);
    assert.deepEqual(harness.modalCalls, []);
    assert.deepEqual(harness.lxRuntime.readCalls, []);
});

test('危险 updateUrl 被安全归一化为 undefined，其余通知内容保留', () => {
    const dangerousUrls = [
        ['javascript 协议', 'javascript:alert(document.domain)'],
        ['大小写混淆的 javascript 协议', 'JaVaScRiPt:alert(1)'],
        ['data 协议', 'data:text/javascript,alert(1)'],
        ['file 协议', 'file:///C:/Windows/System32/calc.exe'],
        ['ftp 协议', 'ftp://example.com/update.js'],
        ['带用户名和密码的链接', ['https://user:', 'demo-only', '@example.com/update.js'].join('')],
        ['仅带用户名的链接', 'https://user@example.com/update.js'],
        ['协议相对地址', '//example.com/update.js'],
    ];

    for (const [label, value] of dangerousUrls) {
        const harness = createHarness();
        const sourceHash = 'c'.repeat(64);
        const notice = { ...sampleNotice(sourceHash), updateUrl: value };

        assert.equal(harness.handler(notice), undefined, label);

        const stored = storedAlerts(harness)[sourceHash];
        assert.ok(stored, label);
        assert.equal(stored.updateUrl, undefined, label);
        assert.equal(stored.sourceHash, sourceHash, label);
        assert.equal(stored.sourceName, notice.sourceName, label);
        assert.equal(stored.version, notice.version, label);
        assert.equal(stored.log, notice.log, label);
        assert.equal(notice.updateUrl, value, `${label}：不得改动输入通知`);
        assert.deepEqual(harness.lxRuntime.readCalls, [value], label);
        assert.equal(harness.recordCalls.length, 1, label);
        assert.deepEqual(plain(alertQueue(harness)), [], label);
        assert.deepEqual(harness.modalCalls, [], label);
    }
});

test('非法或超长 updateUrl 被清为 undefined，合法 HTTP(S) 链接保持原样', () => {
    const tooLong = `https://example.com/update.js?payload=${'a'.repeat(1024)}`;
    const invalidUrls = [
        ['相对地址', '/update.js'],
        ['缺少协议', 'example.com/update.js'],
        ['无法解析的主机', 'https://[invalid-host/update.js'],
        ['纯空白', '   '],
        ['超过 1024 字符', tooLong],
    ];

    for (const [label, value] of invalidUrls) {
        const harness = createHarness();
        const sourceHash = 'd'.repeat(64);
        const notice = { ...sampleNotice(sourceHash), updateUrl: value };

        harness.handler(notice);

        const stored = storedAlerts(harness)[sourceHash];
        assert.ok(stored, label);
        assert.equal(stored.updateUrl, undefined, label);
        assert.equal(stored.log, notice.log, label);
        assert.equal(notice.updateUrl, value, `${label}：不得改动输入通知`);
        assert.deepEqual(harness.lxRuntime.readCalls, [value], label);
        assert.deepEqual(plain(alertQueue(harness)), [], label);
        assert.deepEqual(harness.modalCalls, [], label);
    }

    const prefix = 'https://example.com/update.js?x=';
    const maxLengthUrl = `${prefix}${'b'.repeat(1024 - prefix.length)}`;
    assert.equal(maxLengthUrl.length, 1024);
    for (const value of ['http://example.com/plugin.js', maxLengthUrl]) {
        const harness = createHarness();
        const sourceHash = 'e'.repeat(64);
        const notice = { ...sampleNotice(sourceHash), updateUrl: value };

        harness.handler(notice);

        const stored = storedAlerts(harness)[sourceHash];
        assert.ok(stored);
        assert.equal(stored.updateUrl, value);
        assert.deepEqual(plain(stored), notice);
        assert.deepEqual(harness.lxRuntime.readCalls, [value]);
        assert.deepEqual(plain(alertQueue(harness)), []);
        assert.deepEqual(harness.modalCalls, []);
    }
});

test('缺 sourceHash 由真实记录守卫拒绝，不写入通知或队列', () => {
    // handler 自身不重复做身份校验；现有契约是委托真实 recordPluginUpdateAlert 的空值守卫。
    for (const [label, extra] of [
        ['缺少字段', {}],
        ['空字符串', { sourceHash: '' }],
    ]) {
        const harness = createHarness();
        const notice = {
            sourceName: '无标识的测试音源',
            version: '3.0.0',
            log: '缺少 sourceHash 的更新说明不应入库。',
            updateUrl: 'https://example.com/update.js',
            ...extra,
        };

        assert.equal(harness.handler(notice), undefined, label);

        assert.equal(harness.recordCalls.length, 1, `${label}：handler 仍委托记录入口`);
        assert.deepEqual(plain(storedAlerts(harness)), {}, label);
        assert.deepEqual(plain(alertQueue(harness)), [], label);
        assert.deepEqual(harness.modalCalls, [], label);
    }
});
