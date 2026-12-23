// 汽水账号桥接、DTO 归一化、扩展功能默认隐藏与汽水平台匹配的非 UI 测试。
// 使用内存对象验证协议容错，不启动应用、不访问网络、不读取真实账号。
/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const src = path.resolve(__dirname, '../src');

function loadTs(file, requireModule = require, windowObject) {
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
        },
    });
    const module = { exports: {} };
    new Function('exports', 'module', 'require', 'window', outputText)(
        module.exports,
        module,
        requireModule,
        windowObject,
    );
    return module.exports;
}

const normalize = loadTs(path.join(src, 'infra/qishuiAccount/common/normalize.ts'));
const qishuiConstants = loadTs(path.join(src, 'infra/qishuiAccount/common/constant.ts'));
const mediaUtil = loadTs(path.join(src, 'infra/pluginManager/common/mediaUtil.ts'));
const migrate = loadTs(path.join(src, 'infra/appConfig/common/migrate.ts'));

function accountBridge(invoke) {
    const windowObject = {};
    const dependencies = {
        '@infra/qishuiAccount/common/constant': qishuiConstants,
        '@infra/qishuiAccount/common/normalize': normalize,
        '../ipc': { tauriInvoke: invoke },
    };
    const bridge = loadTs(
        path.join(src, 'infra/tauriBridge/bridges/qishuiAccountBridge.ts'),
        (name) => dependencies[name] ?? require(name),
        windowObject,
    );
    bridge.registerQishuiAccountBridge();
    return windowObject[qishuiConstants.CONTEXT_BRIDGE_KEY];
}

const PROFILE = {
    uid: '7146240707408168993',
    nickname: '风宝',
    avatarUrl: 'https://cdn.example/a.jpg',
    douyinId: 'anhe',
    isVip: true,
};

test('汽水会话只返回展示资料与 scope，不泄露凭据字段', async () => {
    const calls = [];
    const bridge = accountBridge(async (command, args) => {
        calls.push({ command, args });
        if (command === qishuiConstants.QISHUI_COMMANDS.session) {
            return { profile: { ...PROFILE, ticket: 'must-not-leak' }, scope: 'scope-1' };
        }
        return null;
    });
    const status = await bridge.getStatus(true);
    assert.deepEqual(status, { connected: true, profile: PROFILE, scope: 'scope-1' });
    assert.deepEqual(calls[0], {
        command: qishuiConstants.QISHUI_COMMANDS.session,
        args: { force: true },
    });
    assert.equal(JSON.stringify(status).includes('must-not-leak'), false);
});

test('汽水二维码登录按协议创建、轮询并兑换，授权码只兑换一次', async () => {
    const calls = [];
    let checks = 0;
    const bridge = accountBridge(async (command, args) => {
        calls.push({ command, args });
        if (command === qishuiConstants.QISHUI_COMMANDS.createQr) {
            return {
                token: 'qr-token',
                scanUrl: 'https://open.douyin.com/qr',
                expiresAt: Date.now() + 60000,
            };
        }
        if (command === qishuiConstants.QISHUI_COMMANDS.checkQr) {
            checks++;
            return checks === 1
                ? { status: 'waiting', message: '等待抖音扫码' }
                : { status: 'confirmed', message: '已授权', authCode: 'auth-code-1' };
        }
        if (command === qishuiConstants.QISHUI_COMMANDS.completeQr) {
            return { profile: PROFILE, scope: 'scope-2' };
        }
        return null;
    });
    const statuses = [];
    bridge.onStatusChanged((status) => statuses.push(status));
    const ticket = await bridge.createQr();
    assert.equal(ticket.token, 'qr-token');
    assert.equal((await bridge.checkQr(ticket.token)).status, 'waiting');
    const confirmed = await bridge.checkQr(ticket.token);
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.authCode, 'auth-code-1');
    const status = await bridge.completeQrLogin(confirmed.authCode);
    assert.equal(status.connected, true);
    assert.equal(status.scope, 'scope-2');
    assert.deepEqual(statuses, [{ connected: true, profile: PROFILE, scope: 'scope-2' }]);
    assert.deepEqual(calls.at(-1), {
        command: qishuiConstants.QISHUI_COMMANDS.completeQr,
        args: { authCode: 'auth-code-1' },
    });
});

test('汽水登录只保留扫码命令，不再暴露手机号验证码接口', async () => {
    assert.equal('sendSms' in qishuiConstants.QISHUI_COMMANDS, false);
    assert.equal('loginSms' in qishuiConstants.QISHUI_COMMANDS, false);
    assert.equal(
        Object.values(qishuiConstants.QISHUI_COMMANDS).some((command) => /sms/i.test(command)),
        false,
    );
    const bridge = accountBridge(async () => null);
    assert.equal(typeof bridge.createQr, 'function');
    assert.equal(typeof bridge.checkQr, 'function');
    assert.equal(typeof bridge.completeQrLogin, 'function');
    assert.equal('sendSms' in bridge, false);
    assert.equal('loginSms' in bridge, false);
});

test('汽水私有列表携带 expectedScope，会话失配时广播断开并抛出稳定错误码', async () => {
    const calls = [];
    let sessionReads = 0;
    const bridge = accountBridge(async (command, args) => {
        calls.push({ command, args });
        if (command === qishuiConstants.QISHUI_COMMANDS.session) {
            sessionReads++;
            // 会话已失效：重新读取返回 null
            return null;
        }
        if (command === qishuiConstants.QISHUI_COMMANDS.playlists) {
            throw new Error('QISHUI_SESSION_CHANGED');
        }
        return null;
    });
    const statuses = [];
    bridge.onStatusChanged((status) => statuses.push(status));
    await assert.rejects(() => bridge.getPlaylists(false, 'scope-1'), /QISHUI_SESSION_CHANGED/);
    assert.deepEqual(
        calls.find(({ command }) => command === qishuiConstants.QISHUI_COMMANDS.playlists),
        {
            command: qishuiConstants.QISHUI_COMMANDS.playlists,
            args: { collected: false, expectedScope: 'scope-1' },
        },
    );
    assert.deepEqual(calls.at(-1), {
        command: qishuiConstants.QISHUI_COMMANDS.session,
        args: { force: true },
    });
    assert.deepEqual(statuses.at(-1), { connected: false, profile: null, scope: null });
});

test('汽水歌单详情返回归一化曲目、游标与原始数字 ID', async () => {
    const bridge = accountBridge(async (command, args) => {
        assert.equal(command, qishuiConstants.QISHUI_COMMANDS.playlistTracks);
        assert.deepEqual(args, {
            playlistId: '9007199254740993011',
            cursor: 'page/+002=',
            expectedScope: 'scope-1',
        });
        return {
            title: '我的歌单',
            nextCursor: 'next-cursor',
            songs: [
                {
                    id: '7146240707408168993',
                    platform: 'qs',
                    title: '歌曲',
                    artist: '歌手',
                    album: '专辑',
                    artwork: 'https://cdn.example/cover.jpg',
                    duration: 202.052,
                    songmid: '7146240707408168993',
                    raw: {
                        id: '7146240707408168993',
                        name: '歌曲',
                        artists: [{ id: 'a1', name: '歌手' }],
                        album: { id: 'al1', name: '专辑' },
                        vid: 'v123',
                        bit_rates: [
                            {
                                br: 320000,
                                size: 8000000,
                                quality: 'higher',
                                url: 'https://secret.example/audio',
                            },
                        ],
                    },
                },
            ],
        };
    });
    const page = await bridge.getPlaylistTracks('9007199254740993011', 'page/+002=', 'scope-1');
    assert.equal(page.title, '我的歌单');
    assert.equal(page.nextCursor, 'next-cursor');
    const song = page.songs[0];
    assert.equal(song.id, 'qs_7146240707408168993');
    assert.equal(song.platform, 'qs');
    assert.equal(song.songmid, '7146240707408168993');
    assert.equal(song.duration, 202);
    assert.equal(song.vid, 'v123');
    assert.equal(song.bit_rates.length, 1);
    assert.equal(song.bit_rates[0].quality, 'higher');
    assert.equal(song.bit_rates[0].url, undefined);
    assert.equal(JSON.stringify(song).includes('secret.example'), false);
});

test('汽水曲目归一化保留字符串大整数 ID 与脚本目录字段，不复制播放凭据', () => {
    const song = normalize.normalizeQishuiSong({
        id: '7421906048496879923',
        platform: 'qs',
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        artwork: 'https://cdn.example/cover.jpg',
        duration: 269,
        songmid: '7421906048496879923',
        raw: {
            id: '7421906048496879923',
            vid: 'v02ad6g',
            media_type: 'track',
            bit_rates: [{ br: 132231, size: 2858176, quality: 'higher', extra: 'drop' }],
            player_info: { token: 'private-player-token' },
        },
    });
    assert.equal(song.id, 'qs_7421906048496879923');
    assert.equal(song.songmid, '7421906048496879923');
    assert.equal(song.platform, 'qs');
    assert.equal(song.duration, 269);
    assert.equal(song.vid, 'v02ad6g');
    assert.equal(song.raw.id, '7421906048496879923');
    assert.equal(song.raw.bit_rates.length, 1);
    assert.equal(song.raw.bit_rates[0].extra, undefined);
    assert.equal(JSON.stringify(song).includes('private-player-token'), false);
    assert.equal(normalize.normalizeQishuiSong({ title: '缺少 ID' }), null);
});

test('汽水歌单列表归一化去重并丢弃无效条目', () => {
    const page = normalize.normalizeQishuiPlaylistPage({
        items: [
            {
                id: 'p1',
                name: '我创建的',
                creator: '风宝',
                songCount: 12,
                artwork: 'https://cdn.example/p.jpg',
            },
            { id: 'p1', name: '重复' },
            { id: '0', name: '无效' },
            { id: 'p2', name: '' },
        ],
    });
    assert.equal(page.items.length, 2);
    assert.equal(page.items[0].id, 'p1');
    assert.equal(page.items[0].songCount, 12);
    assert.equal(page.items[1].name, '未命名歌单');
});

test('汽水歌单 ID 校验拒绝全零、非数字与超长值', () => {
    assert.equal(normalize.isValidQishuiPlaylistId('9007199254740993011'), true);
    assert.equal(normalize.isValidQishuiPlaylistId('0'), false);
    assert.equal(normalize.isValidQishuiPlaylistId('12a'), false);
    assert.equal(normalize.isValidQishuiPlaylistId(''), false);
});

test('老 hiddenNavItems 只补 QQ / 酷狗概念版 / 汽水，不覆盖原选择', () => {
    const result = migrate.migrateHiddenNavItems({
        'customize.hiddenNavItems': ['radio'],
        'customize.hiddenNavDefaultsApplied': false,
    });
    assert.equal(result.changed, true);
    assert.deepEqual(result.config['customize.hiddenNavItems'], [
        'radio',
        'qq-music',
        'kugou-music',
        'qishui-music',
    ]);
    assert.equal(result.config['customize.hiddenNavDefaultsApplied'], true);
    assert.equal(result.config['customize.hiddenKugouNavApplied'], true);
    assert.equal(result.config['customize.hiddenQishuiNavApplied'], true);

    const again = migrate.migrateHiddenNavItems(result.config);
    assert.equal(again.changed, false);
});

test('已完成 QQ 升级的老用户仍会补上酷狗与汽水入口默认隐藏', () => {
    const result = migrate.migrateHiddenNavItems({
        'customize.hiddenNavItems': ['qq-music'],
        'customize.hiddenNavDefaultsApplied': true,
        'customize.hiddenKugouNavApplied': false,
        'customize.hiddenQishuiNavApplied': false,
    });
    assert.equal(result.changed, true);
    assert.deepEqual(result.config['customize.hiddenNavItems'], [
        'qq-music',
        'kugou-music',
        'qishui-music',
    ]);
    assert.equal(result.config['customize.hiddenKugouNavApplied'], true);
    assert.equal(result.config['customize.hiddenQishuiNavApplied'], true);
    assert.equal(migrate.migrateHiddenNavItems(result.config).changed, false);

    // 用户手动显示账号入口后，不再被一次性迁移重新隐藏
    const shown = {
        ...result.config,
        'customize.hiddenNavItems': ['qq-music'],
    };
    assert.equal(migrate.migrateHiddenNavItems(shown).changed, false);
});

test('已完成汽水升级的老用户仍会补上酷狗概念版入口默认隐藏', () => {
    const result = migrate.migrateHiddenNavItems({
        'customize.hiddenNavItems': ['qq-music', 'qishui-music'],
        'customize.hiddenNavDefaultsApplied': true,
        'customize.hiddenKugouNavApplied': false,
        'customize.hiddenQishuiNavApplied': true,
    });
    assert.equal(result.changed, true);
    assert.deepEqual(result.config['customize.hiddenNavItems'], [
        'qq-music',
        'qishui-music',
        'kugou-music',
    ]);
    assert.equal(result.config['customize.hiddenKugouNavApplied'], true);
    assert.equal(migrate.migrateHiddenNavItems(result.config).changed, false);

    const shown = {
        ...result.config,
        'customize.hiddenNavItems': ['qq-music', 'qishui-music'],
    };
    assert.equal(migrate.migrateHiddenNavItems(shown).changed, false);
});

test('qs 与 qishui 来源键视为同一汽水目录', () => {
    assert.equal(mediaUtil.normalizeLxSourceKey('qishui'), 'qs');
    assert.equal(mediaUtil.normalizeLxSourceKey('qs'), 'qs');
    assert.equal(mediaUtil.normalizeLxSourceKey('tx'), 'tx');

    const qsPlugin = { platform: '汽水音源-qs', lxSourceKey: 'qs' };
    const qishuiPlugin = { platform: '汽水音源-qishui', lxSourceKey: 'qishui' };
    assert.equal(mediaUtil.matchesPluginPlatform(qsPlugin, 'qishui'), true);
    assert.equal(mediaUtil.matchesPluginPlatform(qishuiPlugin, 'qs'), true);
    assert.equal(mediaUtil.canReuseMusicId('qs', qishuiPlugin, qsPlugin), true);
    assert.equal(mediaUtil.canReuseMusicId('qs', { lxSourceKey: 'tx' }, qsPlugin), false);
});

test('汽水搜索目录补齐 vid 与 bit_rates，且不复制 player_info', async () => {
    const lxRuntime = loadTs(path.join(src, 'infra/pluginManager/common/lxRuntime.ts'));
    const qishuiSearch = loadTs(
        path.join(src, 'infra/pluginManager/worker/qishuiSearch.ts'),
        (name) => {
            if (name === '../common/lxRuntime') return lxRuntime;
            return require(name);
        },
    );
    const calls = [];
    const client = qishuiSearch.createQishuiSearchClient(async (method, url, options) => {
        calls.push({ method, url, options });
        if (url.includes('/client/token/get/')) {
            return {
                status: 200,
                data: {
                    err_no: 0,
                    client_token: 'token',
                    expires_time: Math.floor(Date.now() / 1000) + 3600,
                },
            };
        }
        return {
            status: 200,
            data: {
                err_no: 0,
                data: {
                    result_groups: [
                        {
                            id: 'tracks',
                            has_more: false,
                            data: [
                                {
                                    entity: {
                                        track: {
                                            base_info: {
                                                id: '7146240707408168993',
                                                name: '晴天',
                                                duration_ms: 202052,
                                            },
                                            related_info: {
                                                artist_links: [{ id: '1', name: '周杰伦' }],
                                                album_link: { id: 'al1', name: '叶惠美' },
                                            },
                                            display_info: {
                                                cover_url: 'https://cdn.example/cover.jpg',
                                            },
                                            player_info: {
                                                vid: 'v02ad6g',
                                                full: {
                                                    bit_rates: [
                                                        {
                                                            br: 132231,
                                                            size: 2858176,
                                                            quality: 'higher',
                                                            extra: 'drop',
                                                        },
                                                    ],
                                                },
                                                token: 'private-player-token',
                                            },
                                        },
                                    },
                                },
                            ],
                        },
                    ],
                },
            },
        };
    });
    const result = await client('晴天', 1);
    assert.equal(result.isEnd, true);
    assert.equal(result.tracks.length, 1);
    const track = result.tracks[0];
    assert.equal(track.vid, 'v02ad6g');
    assert.equal(track.bit_rates.length, 1);
    assert.equal(track.bit_rates[0].extra, undefined);
    assert.equal(JSON.stringify(result).includes('private-player-token'), false);
    assert.equal(calls.length, 2);
});

test('汽水搜索逐项清洗 bit_rates，顶层空数组或无效条目回退到首个有效非空档位', async () => {
    const lxRuntime = loadTs(path.join(src, 'infra/pluginManager/common/lxRuntime.ts'));
    const qishuiSearch = loadTs(path.join(src, 'infra/pluginManager/worker/qishuiSearch.ts'), (name) => {
        if (name === '../common/lxRuntime') return lxRuntime;
        return require(name);
    });
    const makeTrack = (id, top, full, preview) => ({
        base_info: { id, name: `歌曲-${id}`, duration_ms: 202052 },
        related_info: {
            artist_links: [{ id: '1', name: '周杰伦' }],
            album_link: { id: 'al1', name: '叶惠美' },
        },
        ...(top !== undefined ? { bit_rates: top } : {}),
        player_info: {
            vid: `vid-${id}`,
            ...(full !== undefined ? { full: { bit_rates: full } } : {}),
            ...(preview !== undefined ? { preview: { bit_rates: preview } } : {}),
            token: 'private-player-token',
        },
    });
    const client = qishuiSearch.createQishuiSearchClient(async (method, url) => {
        if (url.includes('/client/token/get/')) {
            return {
                status: 200,
                data: { err_no: 0, client_token: 'token', expires_time: Math.floor(Date.now() / 1000) + 3600 },
            };
        }
        return {
            status: 200,
            data: {
                err_no: 0,
                data: {
                    result_groups: [
                        {
                            id: 'tracks',
                            has_more: false,
                            data: [
                                makeTrack(
                                    'empty-top',
                                    [],
                                    [{ br: 320000, size: 8000000, quality: 'higher', extra: 'drop' }],
                                    [{ br: 1, quality: 'preview' }],
                                ),
                                makeTrack(
                                    'invalid-top',
                                    [null, {}, { quality: '' }],
                                    [],
                                    [{ br: 132231, size: 2858176, quality: 'medium', extra: 'drop' }],
                                ),
                                makeTrack(
                                    'valid-top',
                                    [{}, { br: 999000, size: 1000, quality: 'lossless', extra: 'drop' }],
                                    [{ br: 111, quality: 'higher' }],
                                    [],
                                ),
                                makeTrack('all-empty', [], [{}], [null]),
                            ].map((track) => ({ entity: { track } })),
                        },
                    ],
                },
            },
        };
    });
    const result = await client('晴天', 1);
    const [emptyTop, invalidTop, validTop, allEmpty] = result.tracks;
    assert.deepEqual(emptyTop.bit_rates, [{ br: 320000, size: 8000000, quality: 'higher' }]);
    assert.deepEqual(invalidTop.bit_rates, [{ br: 132231, size: 2858176, quality: 'medium' }]);
    assert.deepEqual(validTop.bit_rates, [{ br: 999000, size: 1000, quality: 'lossless' }]);
    assert.equal(allEmpty.bit_rates, undefined);
    assert.equal(JSON.stringify(result).includes('private-player-token'), false);
    assert.equal(JSON.stringify(result).includes('extra'), false);
});

test('汽水登录二维码本地编码可生成 SVG 路径', async () => {
    const toqr = await import('../src/renderer/common/qr/toqr.mjs');
    const matrix = toqr.toQR('https://open.douyin.com/oauth/qr?token=abc');
    const size = Math.round(Math.sqrt(matrix.length));
    assert.ok(size >= 21 && size <= 177);
    assert.equal(matrix.length, size * size);
    assert.ok(matrix.some((cell) => cell === 1));
});
