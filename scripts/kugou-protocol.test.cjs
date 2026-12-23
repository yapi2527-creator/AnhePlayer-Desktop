// 酷狗概念版协议、解析、账号状态机、播放取流与洛雪下载边界的非 UI 回归测试。
// 全部使用合成数据与内存传输替身，不访问网络、不读取真实账号凭据。
/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const src = path.resolve(__dirname, '../src');
const modules = new Map();

function loadTs(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
        },
    });
    const localRequire = (name) => {
        if (name.startsWith('.')) {
            const target = path.resolve(path.dirname(file), name);
            return loadTs(target.endsWith('.ts') ? target : `${target}.ts`);
        }
        return require(name);
    };
    new Function('exports', 'module', 'require', outputText)(module.exports, module, localRequire);
    return module.exports;
}

function common(name) {
    return loadTs(path.join(src, 'infra/kugouAccount/common', `${name}.ts`));
}

const cryptoLib = common('crypto');
const jsonLib = common('json');
const apiLib = common('api');
const parser = common('parser');
const playback = common('playback');
const lyrics = common('lyrics');
const accountPlaylists = common('accountPlaylists');
const lxDownload = common('lxDownload');
const serviceLib = common('service');
const typesLib = common('types');

const HASH = 'abcdef0123456789abcdef0123456789';
const HASH_320 = '1234567890abcdef1234567890abcdef';
const SESSION = {
    guid: 'test-installation',
    dfid: 'test-dfid',
    userId: 'test-user',
    token: 'test-token',
    t1: 'previous-t1',
    nickname: '',
    vipType: '0',
    vipToken: '',
    renewedAt: 0,
    accountScope: 'scope-a',
    accountExpired: false,
};

const encode = (text) => new TextEncoder().encode(text);
const response = (body, headers = {}, statusCode = 200) => ({
    statusCode,
    headers: { date: new Date().toUTCString(), ...headers },
    bytes: encode(typeof body === 'string' ? body : JSON.stringify(body)),
});

test('酷狗签名按参数排序并包含原始请求体', () => {
    const params = { z: '中文', a: '1' };
    const body = '{"a":1}';
    assert.equal(
        cryptoLib.signature(params, body),
        cryptoLib.md5(
            `LnT6xpN3khm36zse0QzvmgTZ3waWdRSAa=1z=中文${body}LnT6xpN3khm36zse0QzvmgTZ3waWdRSA`,
        ),
    );
    assert.equal(
        cryptoLib.signature(params, body),
        cryptoLib.signature({ a: '1', z: '中文' }, body),
    );
    assert.notEqual(cryptoLib.signature(params, body), cryptoLib.signature(params, '{}'));
    assert.equal(cryptoLib.md5('abc'), '900150983cd24fb0d6963f7d28e17f72');
    assert.notEqual(cryptoLib.signature(params, body, true), cryptoLib.signature(params, body));
    assert.equal(
        cryptoLib.parameterKey('1794009600'),
        cryptoLib.md5('3116LnT6xpN3khm36zse0QzvmgTZ3waWdRSA114401794009600'),
    );
    assert.equal(
        cryptoLib.streamKey(HASH, '123', 'u-1'),
        cryptoLib.md5(`${HASH}185672dd44712f60bb1736df5a377e823116123u-1`),
    );
});

test('酷狗 AES 登录/设备加密与 MD5 mid 可往返，RSA 公钥匹配官方 SPKI', () => {
    assert.equal(
        cryptoLib.mid('anhe-test-installation'),
        BigInt(`0x${cryptoLib.md5('anhe-test-installation')}`).toString(10),
    );
    const key16 = 'abcdefghijklmnop';
    const nodeCipher = nodeCrypto.createCipheriv(
        'aes-128-cbc',
        Buffer.from(key16, 'utf8'),
        Buffer.from(key16, 'utf8'),
    );
    const expectedHex = Buffer.concat([
        nodeCipher.update(Buffer.from('中文测试', 'utf8')),
        nodeCipher.final(),
    ]).toString('hex');
    assert.equal(cryptoLib.encryptHex('中文测试', key16, key16), expectedHex);

    const loginKey = 'test-login-key';
    const loginCipher = cryptoLib.encryptLogin('中文测试', loginKey);
    assert.equal(cryptoLib.decryptLogin(loginCipher, loginKey), '中文测试');

    const deviceCipher = cryptoLib.encryptDevice('{"device":"test"}', 'key6');
    assert.equal(
        cryptoLib.decryptDevice(cryptoLib.base64ToBytes(deviceCipher), 'key6'),
        '{"device":"test"}',
    );

    assert.equal(cryptoLib.rsa('{}', true).length, 256);
    assert.equal(cryptoLib.rsa('{}').length, 256);
    assert.throws(() => cryptoLib.rsa('a'.repeat(118)));

    const publicKeyDer = Buffer.from(
        'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO01rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTXLgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ08/q6ifSioBszvb3QiwIDAQAB',
        'base64',
    );
    const jwk = nodeCrypto
        .createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' })
        .export({ format: 'jwk' });
    const modulus = BigInt(`0x${Buffer.from(jwk.n, 'base64url').toString('hex')}`);
    const exponent = BigInt(`0x${Buffer.from(jwk.e, 'base64url').toString('hex')}`);
    const padded = Buffer.alloc(128);
    Buffer.from('{}', 'utf8').copy(padded);
    const rawValue = BigInt(`0x${padded.toString('hex')}`);
    let encrypted = 1n;
    let base = rawValue % modulus;
    let power = exponent;
    while (power > 0n) {
        if (power & 1n) encrypted = (encrypted * base) % modulus;
        base = (base * base) % modulus;
        power >>= 1n;
    }
    assert.equal(cryptoLib.rsa('{}', true), encrypted.toString(16).padStart(256, '0'));
});

test('短信、续期、扫码与播放请求保持 HTTPS 网关、签名和凭据边界', () => {
    const api = new apiLib.KugouApi(
        async () => response({}),
        () => SESSION,
    );
    const smsBody = JSON.stringify({ businessid: 5, mobile: 'test-mobile', plat: 3 });
    const sms = api.buildRequest({
        path: '/v7/send_mobile_code',
        query: {},
        body: smsBody,
        post: true,
        router: 'login.user.kugou.com',
        includeAccount: false,
    });
    const smsUrl = new URL(sms.url);
    assert.equal(smsUrl.protocol, 'https:');
    assert.equal(smsUrl.host, 'gateway.kugou.com');
    assert.equal(smsUrl.pathname, '/v7/send_mobile_code');
    assert.equal(sms.method, 'POST');
    assert.equal(sms.headers['x-router'], 'login.user.kugou.com');
    assert.equal(sms.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(sms.body, smsBody);
    assert.equal(sms.headers.dfid, SESSION.dfid);
    assert.equal(sms.headers.mid, cryptoLib.mid(SESSION.guid));
    assert.equal(smsUrl.searchParams.get('mobile'), null);
    assert.equal(smsUrl.searchParams.get('token'), null);
    assert.equal(smsUrl.searchParams.get('userid'), null);
    assert.equal(sms.headers.Authorization, undefined);
    const smsParams = Object.fromEntries(smsUrl.searchParams.entries());
    delete smsParams.signature;
    assert.equal(smsUrl.searchParams.get('signature'), cryptoLib.signature(smsParams, smsBody));

    const qr = api.buildRequest({
        path: '/v2/qrcode',
        query: { appid: '1001', srcappid: '2919' },
        host: 'login-user.kugou.com',
        web: true,
        includeAccount: false,
    });
    const qrUrl = new URL(qr.url);
    assert.equal(qr.method, 'GET');
    assert.equal(qrUrl.host, 'login-user.kugou.com');
    assert.equal(qr.headers['x-router'], undefined);
    assert.equal(qrUrl.searchParams.get('token'), null);
    const qrParams = Object.fromEntries(qrUrl.searchParams.entries());
    delete qrParams.signature;
    assert.equal(qrUrl.searchParams.get('signature'), cryptoLib.signature(qrParams, '', true));

    assert.throws(() =>
        api.buildRequest({
            path: '/v7/send_mobile_code',
            body: '{}',
            host: 'login.user.kugou.com',
        }),
    );
    assert.throws(() =>
        api.buildRequest({ path: '/v7/send_mobile_code', body: '{}', host: 'example.test' }),
    );

    const info = { hash: HASH, album_id: '9007199254740993', album_audio_id: '9007199254740995' };
    const query = playback.query(info, SESSION, 'flac');
    const audio = api.buildRequest({
        path: '/v5/url',
        query,
        router: 'trackercdn.kugou.com',
        sessionOverride: SESSION,
    });
    const audioUrl = new URL(audio.url);
    assert.equal(audioUrl.host, 'gateway.kugou.com');
    assert.equal(audioUrl.pathname, '/v5/url');
    assert.equal(audio.url.startsWith('https://'), true);
    assert.equal(audio.method, 'GET');
    assert.equal(audio.headers['x-router'], 'trackercdn.kugou.com');
    assert.equal(audioUrl.searchParams.get('quality'), 'flac');
    assert.equal(audioUrl.searchParams.get('album_id'), '9007199254740993');
    assert.equal(audioUrl.searchParams.get('album_audio_id'), '9007199254740995');
    assert.equal(audioUrl.searchParams.get('clientver'), '11430');
    assert.equal(audioUrl.searchParams.get('version'), '11430');
    assert.equal(audioUrl.searchParams.get('cdnBackup'), '1');
    assert.equal(audioUrl.searchParams.get('IsFreePart'), '1');
    assert.equal(audioUrl.searchParams.get('userid'), SESSION.userId);
    assert.equal(audioUrl.searchParams.get('token'), SESSION.token);
    assert.equal(
        audioUrl.searchParams.get('key'),
        cryptoLib.md5(
            `${HASH}185672dd44712f60bb1736df5a377e823116${cryptoLib.mid(SESSION.guid)}${SESSION.userId}`,
        ),
    );
    const audioParams = Object.fromEntries(audioUrl.searchParams.entries());
    delete audioParams.signature;
    assert.equal(audioUrl.searchParams.get('signature'), cryptoLib.signature(audioParams));
});

test('响应解析保留超长整数、业务错误脱敏且不自行推断登录失效', async () => {
    const parsed = jsonLib.parseJsonPreservingIds(
        '{"listid":9007199254740993002,"name":"9007199254740993002","time":1794009600123,"ratio":1.5}',
    );
    assert.equal(parsed.listid, '9007199254740993002');
    assert.equal(parsed.name, '9007199254740993002');
    assert.equal(parsed.time, 1794009600123);
    assert.equal(parsed.ratio, 1.5);

    const apiWith = (handler) => new apiLib.KugouApi(handler, () => SESSION);
    const big = await apiWith(async () =>
        response('{"status":1,"data":{"info":[{"listid":9007199254740993002}]}}'),
    ).request({ path: '/v8/get_all_list', body: {} });
    assert.equal(big.data.info[0].listid, '9007199254740993002');

    await assert.rejects(
        () =>
            apiWith(async () =>
                response(
                    JSON.stringify({
                        status: 0,
                        error_code: 20010,
                        error_msg:
                            'debug token=test-secret https://example.test/?token=test-secret',
                    }),
                ),
            ).request({ path: '/v2/special_recommend', body: {} }),
        (error) => {
            assert.equal(error instanceof apiLib.KugouApiError, true);
            assert.equal(error.code, 20010);
            assert.equal(error.authenticationExpired, false);
            assert.equal(error.message.includes('test-secret'), false);
            assert.equal(error.message.includes('https://'), false);
            return true;
        },
    );

    const classify = async (body) => {
        try {
            await apiWith(async () => response(body)).request({ path: '/test', body: {} });
            assert.fail('应识别为业务失败');
        } catch (error) {
            return error;
        }
    };
    assert.equal(
        (await classify({ status: 0, error_msg: '登录已失效' })).authenticationExpired,
        true,
    );
    assert.equal(
        (await classify({ status: 0, error_msg: '当前账号不符合领取条件' })).ineligible,
        true,
    );
    const risk = await classify({ status: 0, error_code: 20028 });
    assert.equal(risk.code, 20028);
    assert.equal(risk.authenticationExpired, false);

    const raw = await apiWith(async () => response({ status: 0, error_code: 123 })).request({
        path: '/v5/url',
        checkBusiness: false,
    });
    assert.equal(raw.status, 0);

    await assert.rejects(
        () =>
            apiWith(async () => response({}, { 'ssa-code': '1' })).request({
                path: '/test',
                body: {},
            }),
        (error) => error instanceof apiLib.KugouApiError && error.code === 20028,
    );

    await assert.rejects(
        () =>
            apiWith(async () => {
                throw 'timeout';
            }).request({ path: '/test' }),
        /超时/,
    );
    await assert.rejects(
        () =>
            apiWith(async () => {
                throw { message: 'network' };
            }).request({ path: '/test' }),
        /连接中断/,
    );
});

test('解析器兼容概念版、电台与歌单数据并只把声明日期视为已领取', () => {
    const raw = {
        FileHash: HASH.toUpperCase(),
        OriSongName: '<em>晴天</em>',
        SingerName: '歌手',
        AlbumID: '9007199254740993',
        MixSongID: '9007199254740995',
        Duration: 269,
        Image: 'https://example.com/{size}.jpg',
        token: 'private-token',
        url: 'https://private.test/audio',
    };
    const song = parser.song(raw);
    assert.equal(song.id, `kgc_${HASH}`);
    assert.equal(song.platform, typesLib.KUGOU_CONCEPT_SOURCE);
    assert.equal(song.title, '晴天');
    assert.equal(song.duration, 269);
    assert.equal(song.artwork, 'https://example.com/480.jpg');
    assert.equal(song._kugou.album_id, '9007199254740993');
    assert.equal(song._kugou.album_audio_id, '9007199254740995');
    assert.equal(JSON.stringify(song).includes('private-token'), false);

    const named = parser.song({
        hash: HASH,
        name: '歌手 - 歌名',
        timelen: 123000,
        fileid: 'not-a-hash',
    });
    assert.equal(named.title, '歌名');
    assert.equal(named.artist, '歌手');
    assert.equal(named.duration, 123);
    assert.equal(parser.song({ fileid: '123', name: '坏记录' }), null);

    const radio = parser.song({
        hash: HASH,
        ori_audio_name: '电台歌曲',
        singerinfo: [{ name: '歌手' }],
        time_length: 210,
        relate_goods: [
            { hash: HASH_320, album_id: 'wrong', album_audio_id: 'wrong' },
            {
                hash: HASH.toUpperCase(),
                album_id: '9007199254740993',
                album_audio_id: '9007199254740995',
                albumname: '专辑',
                info: { image: 'https://image.example.test/{size}.jpg' },
            },
        ],
    });
    assert.equal(radio._kugou.album_id, '9007199254740993');
    assert.equal(radio._kugou.album_audio_id, '9007199254740995');
    assert.equal(radio.album, '专辑');
    assert.equal(radio.artwork, 'https://image.example.test/480.jpg');

    const hash128 = parser.song({
        hash: '0',
        hash_128: HASH,
        songname: '歌曲',
        songid: '9007199254740997',
        time_length: 180,
    });
    assert.equal(hash128.sourceId, HASH);
    assert.equal(hash128._kugou.album_audio_id, '9007199254740997');

    const mismatched = parser.song({
        hash: HASH,
        songname: '歌曲',
        relate_goods: [{ hash: HASH_320, album_id: 'wrong' }],
    });
    assert.equal(mismatched._kugou.album_id, '');
    assert.equal(mismatched._kugou.album_audio_id, '');

    const page = parser.page(
        { status: 1, data: { total: 30, lists: [{ FileHash: 'bad' }] } },
        1,
        15,
        'lists',
    );
    assert.equal(page.songs.length, 0);
    assert.equal(page.hasMore, true);

    assert.equal(parser.containsClaimDate({ status: 1, data: { is_vip: 1 } }, '2026-11-07'), false);
    assert.equal(
        parser.containsClaimDate(
            { data: [{ receive_day: '2026-11-06', status: 1 }] },
            '2026-11-07',
        ),
        false,
    );
    assert.equal(
        parser.containsClaimDate(
            { data: [{ receive_day: '2026-11-07', status: 0 }] },
            '2026-11-07',
        ),
        false,
    );
    assert.equal(
        parser.containsClaimDate(
            { data: [{ receive_day: '2026-11-07', status: 1 }] },
            '2026-11-07',
        ),
        true,
    );
});

test('播放质量、音频候选与试听标记遵循概念版协议', () => {
    assert.equal(playback.normalizeQuality(''), '128k');
    assert.equal(playback.normalizeQuality('flac24bit'), '128k');
    assert.equal(playback.normalizeQuality('FLAC'), '128k');
    assert.deepEqual(playback.SUPPORTED_QUALITIES, ['128k', '320k', 'flac']);
    assert.equal(playback.qualityKeyToConcept('low'), '128k');
    assert.equal(playback.qualityKeyToConcept('standard'), '320k');
    assert.equal(playback.qualityKeyToConcept('high'), 'flac');
    assert.equal(playback.qualityKeyToConcept('super'), '128k');
    assert.equal(playback.conceptQualityToKey('128k'), 'low');
    assert.equal(playback.conceptQualityToKey('320k'), 'standard');
    assert.equal(playback.conceptQualityToKey('flac'), 'high');

    const info = { hash: HASH, album_id: '1', album_audio_id: '2' };
    assert.equal(playback.query(info, SESSION).quality, '128');
    assert.equal(playback.query(info, SESSION, '320k').quality, '320');
    assert.equal(playback.query(info, SESSION, 'flac').quality, 'flac');

    const urls = playback.urls({
        url: ['https://audio.example.test/main', 'http://audio.example.test/second'],
        backupUrl: ['https://audio.example.test/main', ['http://backup.example.test/song']],
        backup_url: 'https://backup.example.test/song',
    });
    assert.deepEqual(urls, [
        'https://audio.example.test/main',
        'http://audio.example.test/second',
        'http://backup.example.test/song',
        'https://backup.example.test/song',
    ]);
    assert.deepEqual(playback.urls({ url: null, backup_url: 'https://backup.example.test/song' }), [
        'https://backup.example.test/song',
    ]);
    assert.deepEqual(
        playback.urls({
            url: [
                '',
                ' ',
                'https://',
                'http:///no-host',
                'file:///song',
                'ftp://audio.example.test/song',
                'https://user:password@audio.example.test/song',
                'https://audio.example.test:99999/song',
                'https://audio.example.test/song#fragment',
                true,
                123,
                {},
            ],
        }),
        [],
    );
    assert.match(playback.unavailable({ status: 3 }).message, /播放权限/);
    const now = 1_700_000_000_000;
    const originalNow = Date.now;
    Date.now = () => now;
    try {
        const resolved = playback.resolvedStream(
            { expire: 300, is_free_part: 1 },
            ['https://audio.example.test/main'],
            now,
        );
        assert.equal(resolved.access, 'PREVIEW');
        assert.equal(resolved.expiresAt, now + 300_000);
        const full = playback.resolvedStream({ is_trial: 0 }, ['https://a'], now);
        assert.equal(full.access, 'FULL');
        assert.equal(full.expiresAt, now + 300_000);
        const downgraded = playback.resolvedStream(
            { extName: 'mp3', bitRate: 128031, is_free_part: 0 },
            ['https://audio.example.test/song.mp3'],
            now,
        );
        assert.equal(downgraded.quality, '128k');
        assert.equal(downgraded.format, 'mp3');
        assert.equal(downgraded.bitRate, 128031);
        const high = playback.resolvedStream(
            { extName: 'mp3', bitRate: 320032 },
            ['https://audio.example.test/song.mp3'],
            now,
        );
        assert.equal(high.quality, '320k');
        const lossless = playback.resolvedStream(
            { extName: 'flac', bitRate: 900000 },
            ['https://audio.example.test/song.flac'],
            now,
        );
        assert.equal(lossless.quality, 'flac');
        assert.equal(lossless.format, 'flac');
        const flacByUrl = playback.resolvedStream(
            {},
            ['https://audio.example.test/song.flac'],
            now,
        );
        assert.equal(flacByUrl.quality, 'flac');
    } finally {
        Date.now = originalNow;
    }
});

test('歌词协议接受 200 语义、去除 BOM 且对失败信息脱敏', () => {
    assert.equal(lyrics.searchQuery(HASH, '9007199254740995', 269, '测试歌曲').duration, '269000');
    assert.equal(lyrics.searchQuery('hash', '', -1, 'title').duration, '0');

    const search = {
        status: 200,
        errcode: 200,
        candidates: [{ id: '9007199254740993', accesskey: 'test-lyric-key' }],
    };
    const candidate = lyrics.candidate(search);
    assert.equal(candidate.id, '9007199254740993');
    assert.equal(lyrics.downloadQuery(candidate).fmt, 'lrc');
    assert.equal(lyrics.downloadQuery(candidate).id, '9007199254740993');

    const nested = lyrics.candidate({
        status: 1,
        data: {
            candidates: [
                { id: 'bad' },
                { accesskey: 'bad' },
                { id: 'valid', accesskey: 'valid-key' },
            ],
        },
    });
    assert.equal(nested.id, 'valid');
    assert.equal(lyrics.candidate({ status: 404, errcode: 404, candidates: [] }), null);
    assert.equal(lyrics.candidate({ status: 200, errcode: 200, candidates: [] }), null);
    assert.equal(lyrics.decodeContent({ status: 404, error_code: 404 }), null);
    assert.equal(lyrics.decodeContent({ status: 200, error_code: 0, content: '' }), null);

    const lrc = '[00:01.00]第一句歌词\n[00:02.50]第二句歌词\n';
    const content = cryptoLib.bytesToBase64(encode(lrc));
    assert.equal(lyrics.decodeContent({ status: 200, error_code: 0, content }), lrc);
    assert.equal(
        lyrics.decodeContent({
            status: 200,
            error_code: 0,
            content: cryptoLib.bytesToBase64(encode(`\ufeff[00:01.00]中文`)),
        }),
        '[00:01.00]中文',
    );
    assert.equal(
        lyrics.decodeContent({
            status: 200,
            error_code: 0,
            content: cryptoLib.bytesToBase64(encode(' \n')),
        }),
        null,
    );
    assert.throws(
        () =>
            lyrics.decodeContent({
                status: 200,
                error_code: 0,
                content: '%%%private-data%%%',
            }),
        (error) => error.message.includes('private-data') === false,
    );
    assert.throws(
        () =>
            lyrics.decodeContent({
                status: 200,
                error_code: 0,
                content: Buffer.from([0xc3, 0x28]).toString('base64'),
            }),
        /UTF-8/,
    );
    assert.throws(
        () =>
            lyrics.candidate({
                status: 200,
                errcode: 200,
                error_code: 123,
                errmsg: 'test-token https://private.example.test?accesskey=test-key',
            }),
        (error) => {
            assert.match(error.message, /123/);
            assert.equal(error.message.includes('test-token'), false);
            assert.equal(error.message.includes('https://'), false);
            return true;
        },
    );
});

test('账号歌单请求、响应校验与分页遵循原始行数与真实归属', () => {
    const list = accountPlaylists.listBody(SESSION, 1);
    assert.deepEqual(list, {
        userid: SESSION.userId,
        token: SESSION.token,
        total_ver: 0,
        type: 2,
        page: 1,
        pagesize: 30,
    });
    assert.equal(
        accountPlaylists.songsBody(SESSION, '9007199254740993002', 2).listid,
        '9007199254740993002',
    );
    const collectedQuery = accountPlaylists.collectedSongsQuery('collection_3_999_1_0', 2);
    assert.equal(collectedQuery.begin_idx, '30');
    assert.equal(collectedQuery.pagesize, '30');
    assert.equal(collectedQuery.global_collection_id, 'collection_3_999_1_0');
    const detail = accountPlaylists.detailBody(SESSION, ['gid-a', 'gid-b']);
    assert.equal(detail.data[0].userid, 0);
    assert.equal(detail.userid, SESSION.userId);
    assert.equal(detail.token, SESSION.token);

    const detailMap = accountPlaylists.detailCounts({
        status: 1,
        data: [
            { global_collection_id: 'gid-1', count: 93 },
            { global_collection_id: 'gid-2', count: '41' },
            { global_collection_id: 'gid-3', count: 0 },
        ],
    });
    assert.deepEqual(
        [...detailMap.entries()],
        [
            ['gid-1', 93],
            ['gid-2', 41],
        ],
    );
    assert.deepEqual(
        [
            ...accountPlaylists
                .detailCounts({
                    status: 1,
                    data: { global_collection_id: 'gid-1', count: 93 },
                })
                .entries(),
        ],
        [['gid-1', 93]],
    );
    assert.equal(accountPlaylists.detailCounts({ status: 1, data: {} }).size, 0);

    const rowsBody = jsonLib.parseJsonPreservingIds(`{
        "status": 1,
        "data": {
            "userid": "${SESSION.userId}",
            "list_count": 4,
            "info": [
                {
                    "listid": 9007199254740993002,
                    "list_create_gid": "gid-created",
                    "name": "自建",
                    "count": 2,
                    "list_create_userid": "${SESSION.userId}",
                    "pic": "http://example.test/{size}/cover.jpg"
                },
                {
                    "listid": "2",
                    "global_collection_id": "gid-collected",
                    "name": "收藏",
                    "list_create_userid": "other-user"
                },
                { "listid": "3", "name": "默认", "is_def": 2 },
                { "listid": "4", "name": "收藏专辑", "authors": [] }
            ]
        }
    }`);
    const rows = accountPlaylists.playlists(rowsBody, SESSION.userId);
    assert.equal(rows.rawCount, 4);
    assert.equal(rows.total, 4);
    assert.deepEqual(
        rows.items.map((item) => item.listId),
        ['9007199254740993002', '2', '3'],
    );
    assert.equal(rows.items[0].coverUrl, 'https://example.test/480/cover.jpg');
    assert.equal(rows.items[0].isCollected, false);
    assert.equal(rows.items[1].globalId, 'gid-collected');
    assert.equal(rows.items[1].ownGlobalId, 'gid-collected');
    assert.equal(rows.items[1].isCollected, true);
    assert.equal(rows.items[2].isDefault, true);

    const collected = accountPlaylists.playlists(
        {
            status: 1,
            data: {
                info: [
                    {
                        listid: '3',
                        name: '示例收藏歌单',
                        count: 93,
                        type: 1,
                        global_collection_id: `collection_3_${SESSION.userId}_3_0`,
                        list_create_userid: '20002',
                        list_create_listid: '11',
                        list_create_gid: 'collection_3_20002_11_0',
                    },
                ],
            },
        },
        SESSION.userId,
    ).items[0];
    assert.equal(collected.globalId, 'collection_3_20002_11_0');
    assert.equal(collected.ownGlobalId, `collection_3_${SESSION.userId}_3_0`);
    assert.equal(collected.isCollected, true);

    const counts = accountPlaylists.playlists(
        {
            status: 1,
            data: {
                info: [
                    { listid: '1', name: 'A', count: 0, m_count: 85 },
                    { listid: '2', name: 'B', count: 93, m_count: 85 },
                    { listid: '3', name: 'C', songcount: 93 },
                    { listid: '4', name: 'D', count: 0, songcount: 0 },
                ],
            },
        },
        SESSION.userId,
    ).items;
    assert.deepEqual(
        counts.map((item) => item.songCount),
        [85, 93, 93, 0],
    );

    for (const bad of [
        { status: 1, data: { userid: SESSION.userId, list_count: 0 } },
        { status: 0, data: { list_count: 0, info: [] } },
        { status: 1, data: { userid: 'other-user', list_count: 0, info: [] } },
        { status: 1, data: { userid: SESSION.userId, list_count: 1, info: [{}] } },
        { status: 1, data: { list_count: -1, info: [] } },
        { status: 1, data: { list_count: 'invalid', info: [] } },
        { status: 1, data: { info: 'not-array' } },
    ]) {
        assert.throws(() => accountPlaylists.playlists(bad, SESSION.userId));
    }

    const songRow = (fileId, hash) => ({
        fileid: fileId,
        hash,
        name: '歌手 - 歌名',
        timelen: 180000,
        userid: SESSION.userId,
        token: SESSION.token,
        url: 'https://private.test/audio',
    });
    const parsedSongs = accountPlaylists.songs({
        status: 1,
        data: {
            count: 3,
            songs: [songRow('1', HASH), songRow('2', HASH), { fileid: '3', name: '无哈希占位' }],
        },
    });
    assert.equal(parsedSongs.rawCount, 3);
    assert.equal(parsedSongs.total, 3);
    assert.deepEqual(
        parsedSongs.items.map((item) => item.id),
        [`kgc_${HASH}`, `kgc_${HASH}`],
    );
    for (const item of parsedSongs.items) {
        assert.equal(item.platform, typesLib.KUGOU_CONCEPT_SOURCE);
        assert.equal(JSON.stringify(item).includes(SESSION.token), false);
        assert.equal(JSON.stringify(item).includes(SESSION.userId), false);
    }
    assert.throws(() => accountPlaylists.songs({ status: 1, data: { count: 1, songs: [{}] } }));
    assert.throws(() => accountPlaylists.songs({ status: 1, data: { count: 1 } }));
    assert.throws(() => accountPlaylists.songs({ status: 1, data: { count: 1, info: null } }));
    assert.equal(
        accountPlaylists.songs({ status: 1, data: { count: 0, info: [] } }).items.length,
        0,
    );

    const full = (fingerprint) => ({
        items: [],
        rawCount: 30,
        total: null,
        fingerprint,
    });
    let pagination = new accountPlaylists.KugouAccountPagination();
    const first = pagination.advance(full('p1'));
    assert.equal(first.hasMore, true);
    assert.equal(first.requireNextPage(), 2);
    assert.throws(() => first.advance(full('p1')));
    const short = pagination.advance({
        items: [],
        rawCount: 1,
        total: 6001,
        fingerprint: 'short',
    });
    assert.equal(short.hasMore, false);
    for (let index = 0; index < 200; index++) {
        pagination = pagination.advance(full(`page-${index}`));
    }
    assert.equal(pagination.hasMore, true);
    assert.throws(() => pagination.requireNextPage());
});

test('洛雪下载仅重新构造白名单字段并拒绝不一致标识', () => {
    const song = parser.song({
        hash: HASH.toUpperCase(),
        audio_name: '歌名',
        singername: '歌手',
        album_name: '专辑',
        Image: 'https://example.invalid/cover.jpg',
        album_id: '9007199254740993',
        album_audio_id: '9007199254740995',
        hash_320: HASH_320,
        hash_flac: 'bad',
        Duration: 269,
        token: 'private-token',
        userid: 'private-user',
        url: 'https://private.invalid/signed-audio',
    });
    assert.equal(song.platform, typesLib.KUGOU_CONCEPT_SOURCE);
    const target = lxDownload.lxDownloadMusic(song);
    assert.equal(target.id, `kg_${HASH}`);
    assert.equal(target.platform, 'kg');
    assert.equal(target.songmid, HASH);
    assert.equal(target.meta.albumId, '9007199254740993');
    assert.deepEqual(
        target.meta.qualitys.map((item) => item.type),
        ['128k', '320k'],
    );
    assert.deepEqual(Object.keys(target.meta._qualitys), ['128k', '320k']);
    assert.deepEqual(lxDownload.lxDownloadQualityKeys(song), ['low', 'standard']);
    assert.equal(lxDownload.isKugouConceptQualityAvailable(target, 'low'), true);
    assert.equal(lxDownload.isKugouConceptQualityAvailable(target, 'standard'), true);
    assert.equal(lxDownload.isKugouConceptQualityAvailable(target, 'high'), false);
    assert.equal(lxDownload.isKugouConceptQualityAvailable(target, 'super'), false);
    assert.equal(
        lxDownload.KUGOU_CONCEPT_QUALITY_MISSING_MESSAGE,
        '没有当前选择的品质，请重新选择品质后再下载',
    );
    assert.equal(target.raw.hash_320, HASH_320);
    assert.equal(target.raw.album_audio_id, '9007199254740995');
    assert.equal(lxDownload.lxDownloadId(song), `kg_${HASH}`);
    assert.equal('_kugou' in target, false);
    assert.equal('sourceData' in target, false);
    for (const secret of [
        'private-token',
        'private-user',
        'private.invalid',
        'Authorization',
        'kgc_',
    ]) {
        assert.equal(JSON.stringify(target).includes(secret), false, secret);
    }
    assert.equal(JSON.stringify(target).includes(HASH_320), true);

    const localArtwork = lxDownload.lxDownloadMusic({
        ...song,
        artwork: 'file:///private/local-cover.jpg',
        duration: -1,
    });
    assert.equal(localArtwork.meta.picUrl, undefined);

    for (const invalid of [
        { ...song, platform: 'kg' },
        { ...song, id: `kgc_${HASH_320}` },
        { ...song, sourceId: HASH_320 },
        { ...song, _kugou: null },
        { ...song, _kugou: { version: 1, hash: 'bad-private-token' } },
    ]) {
        assert.equal(lxDownload.lxDownloadId(invalid), null);
        assert.throws(
            () => lxDownload.lxDownloadMusic(invalid),
            /歌曲缺少一致的酷狗标识，无法使用洛雪下载/,
        );
    }
});

test('账号服务支持扫码登录、失效续期重试、每日领取复核与退出', async () => {
    const requests = [];
    const store = { value: null };
    const prefs = new Map([['auto_claim', '0']]);
    let urlAttempts = 0;
    let recordDay = '2000-01-01';
    let claimedOnServer = false;
    const transport = async (request) => {
        const url = new URL(request.url);
        const pathname = url.pathname;
        requests.push({ request, pathname, url, body: request.body });
        if (pathname === '/risk/v2/r_register_dev') {
            return response({ status: 1, data: { dfid: 'dfid-test' } });
        }
        if (pathname === '/v2/qrcode') {
            return response({ status: 1, data: { qrcode: 'qr-key' } });
        }
        if (pathname === '/v2/get_userinfo_qrcode') {
            return response({
                status: 1,
                data: {
                    status: 4,
                    userid: 'u-1',
                    token: 'token-1',
                    nickname: '昵称',
                },
            });
        }
        if (pathname === '/v3/get_my_info') {
            return response({ status: 1, data: { nickname: '昵称' } });
        }
        if (pathname === '/v1/get_union_vip') {
            return response({ status: 1, data: { busi_vip: [] } });
        }
        if (pathname === '/v5/url') {
            urlAttempts++;
            if (urlAttempts === 1) {
                return response({ status: 0, error_msg: '登录已失效' });
            }
            return response({
                status: 1,
                url: ['http://audio.example.test/song.mp3?sign=A%2Fb'],
                expire: 300,
                is_free_part: 0,
            });
        }
        if (pathname === '/v5/login_by_token') {
            return response({
                status: 1,
                data: { userid: 'u-1', token: 'token-2', t1: 'new-t1' },
            });
        }
        if (pathname === '/youth/v1/activity/get_month_vip_record') {
            return response({
                status: 1,
                data: [{ receive_day: recordDay, status: claimedOnServer ? 1 : 0 }],
            });
        }
        if (pathname === '/youth/v1/recharge/receive_vip_listen_song') {
            claimedOnServer = true;
            return response({ status: 1, data: {} });
        }
        throw new Error(`unexpected ${request.method} ${pathname}`);
    };
    const service = new serviceLib.KugouConceptService({
        transport,
        sessionStore: {
            async read() {
                return store.value;
            },
            async write(session) {
                store.value = session;
            },
            async clear() {
                store.value = null;
            },
        },
        preferenceStore: {
            get(key) {
                return prefs.get(key) ?? null;
            },
            set(key, value) {
                if (value === null) prefs.delete(key);
                else prefs.set(key, value);
            },
        },
        device: 'test-device',
    });
    await service.initialize();
    assert.equal(service.getState().status, 'SIGNED_OUT');

    const qr = await service.createQrLogin();
    assert.equal(qr.key, 'qr-key');
    assert.equal(
        qr.url,
        'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=3116&qrcode=qr-key',
    );
    assert.ok(store.value.dfid);
    const qrStatus = await service.checkQrLogin('qr-key');
    assert.equal(qrStatus.status, 4);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(service.getState().status, 'SIGNED_IN');
    assert.equal(service.getState().userId, 'u-1');
    const scope = service.getState().accountScope;
    assert.ok(scope);
    assert.equal(service.isAccountScopeActive(scope), true);
    assert.equal(store.value.userId, 'u-1');
    assert.equal(store.value.token, 'token-1');

    const song = parser.song({
        hash: HASH,
        audio_name: '歌名',
        singername: '歌手',
        album_id: '9007199254740993',
        album_audio_id: '9007199254740995',
        time_length: 200,
    });
    const stream = await service.resolveStream(song, '128k');
    assert.deepEqual(stream.urls, ['http://audio.example.test/song.mp3?sign=A%2Fb']);
    assert.equal(stream.access, 'FULL');
    assert.ok(stream.expiresAt > Date.now());
    assert.equal(urlAttempts, 2);
    assert.equal(store.value.token, 'token-2');
    const renewRequest = requests.find((item) => item.pathname === '/v5/login_by_token');
    assert.ok(renewRequest);
    assert.equal(new URL(renewRequest.request.url).host, 'gateway.kugou.com');
    assert.equal(renewRequest.request.headers['x-router'], 'login.user.kugou.com');
    assert.equal(renewRequest.body.includes('token-1'), false);
    assert.equal(renewRequest.body.includes('previous-t1'), false);
    const renewed = JSON.parse(renewRequest.body);
    assert.equal(renewed.userid, 'u-1');
    assert.equal(renewed.plat, 1);
    assert.equal(typeof renewed.pk, 'string');
    assert.equal(renewed.pk.length, 256);
    assert.equal(renewed.pk, renewed.pk.toUpperCase());
    const firstAudio = requests.find((item) => item.pathname === '/v5/url');
    const secondAudio = requests.filter((item) => item.pathname === '/v5/url')[1];
    assert.equal(firstAudio.url.searchParams.get('token'), 'token-1');
    assert.equal(secondAudio.url.searchParams.get('token'), 'token-2');
    assert.equal(
        secondAudio.url.searchParams.get('key'),
        cryptoLib.md5(
            `${HASH}185672dd44712f60bb1736df5a377e823116${cryptoLib.mid(store.value.guid)}u-1`,
        ),
    );

    const claimed = await service.claimDailyVip(true);
    assert.equal(claimed, 'CLAIMED');
    assert.equal(service.getState().claimStatus, 'CLAIMED');
    assert.equal(service.getState().lastClaimTrigger, 'manual');
    assert.equal(typeof service.getState().lastClaimAt, 'number');
    const persistedClaim = JSON.parse(prefs.get('claim_result_u-1'));
    assert.equal(persistedClaim.status, 'CLAIMED');
    assert.equal(persistedClaim.trigger, 'manual');
    assert.equal(typeof persistedClaim.claimedAt, 'number');
    await new Promise((resolve) => setTimeout(resolve, 0));
    recordDay = service.getState().lastClaimDay;
    const checked = await service.checkDailyVipStatus();
    assert.equal(checked, 'CLAIMED');
    assert.equal(service.getState().lastClaimTrigger, 'check');
    const again = await service.claimDailyVip(true);
    assert.equal(again, 'ALREADY_CLAIMED');
    const receiveRequests = requests.filter(
        (item) => item.pathname === '/youth/v1/recharge/receive_vip_listen_song',
    );
    assert.equal(receiveRequests.length, 1);

    await service.logout();
    assert.equal(service.getState().status, 'SIGNED_OUT');
    assert.equal(service.getState().lastClaimAt, null);
    assert.equal(service.getState().lastClaimTrigger, null);
    assert.equal(service.isAccountScopeActive(scope), false);
    assert.equal(await service.claimDailyVip(true), 'NEED_LOGIN');
});

test('领取结果在重启后可恢复且重新检查不主动提交领取', async () => {
    const saved = {
        guid: 'claim-installation',
        dfid: 'claim-dfid',
        userId: 'u-claim',
        token: 'token-claim',
        t1: 't1-claim',
        nickname: '领取测试',
        vipType: '0',
        vipToken: '',
        renewedAt: Date.now(),
        accountScope: 'claim-scope',
        accountExpired: false,
    };
    const prefs = new Map([
        ['auto_claim', '0'],
        [
            'claim_result_u-claim',
            JSON.stringify({
                day: '2026-12-19',
                status: 'CLAIMED',
                message: '今日畅听 VIP 领取成功',
                checkedAt: 1797600010000,
                claimedAt: 1797600000000,
                trigger: 'manual',
            }),
        ],
    ]);
    const requests = [];
    const service = new serviceLib.KugouConceptService({
        transport: async (request) => {
            const pathname = new URL(request.url).pathname;
            requests.push(pathname);
            if (pathname === '/v3/get_my_info') {
                return response({ status: 1, data: { nickname: '领取测试' } });
            }
            if (pathname === '/v1/get_union_vip') {
                return response({ status: 1, data: { busi_vip: [] } });
            }
            if (pathname === '/v5/login_by_token') {
                return response({
                    status: 1,
                    data: { userid: 'u-claim', token: 'token-claim-2', t1: 't1-claim-2' },
                });
            }
            if (pathname === '/youth/v1/activity/get_month_vip_record') {
                return response({
                    status: 1,
                    data: [{ receive_day: '2000-01-01', status: 0 }],
                });
            }
            throw new Error(`unexpected ${request.method} ${pathname}`);
        },
        sessionStore: {
            async read() {
                return saved;
            },
            async write() {},
            async clear() {},
        },
        preferenceStore: {
            get(key) {
                return prefs.get(key) ?? null;
            },
            set(key, value) {
                if (value === null) prefs.delete(key);
                else prefs.set(key, value);
            },
        },
        device: 'claim-device',
    });
    await service.initialize();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(service.getState().status, 'SIGNED_IN');
    assert.equal(service.getState().claimStatus, 'CLAIMED');
    assert.equal(service.getState().lastClaimTrigger, 'manual');
    assert.equal(service.getState().lastClaimAt, 1797600000000);

    const checked = await service.checkDailyVipStatus();
    assert.equal(checked, 'NOT_CLAIMED', service.getState().claimMessage);
    assert.equal(service.getState().lastClaimTrigger, 'check');
    assert.equal(requests.filter((path) => path.includes('receive_vip_listen_song')).length, 0);
    const persisted = JSON.parse(prefs.get('claim_result_u-claim'));
    assert.equal(persisted.status, 'NOT_CLAIMED');
    assert.equal(persisted.trigger, 'check');
});

test('账号资料刷新与登出并发时，旧会话写入不会覆盖登出结果', async () => {
    const saved = {
        guid: 'refresh-race-installation',
        dfid: 'refresh-race-dfid',
        userId: 'u-refresh-race',
        token: 'token-refresh-race',
        t1: 't1-refresh-race',
        nickname: '旧昵称',
        vipType: '0',
        vipToken: '',
        renewedAt: Date.now(),
        accountScope: 'refresh-race-scope',
        accountExpired: false,
    };
    let signalProfileWriteStarted;
    const profileWriteStarted = new Promise((resolve) => {
        signalProfileWriteStarted = resolve;
    });
    let releaseProfileWrite;
    const profileWriteGate = new Promise((resolve) => {
        releaseProfileWrite = resolve;
    });
    const writes = [];
    const store = { value: saved };
    const service = new serviceLib.KugouConceptService({
        transport: async (request) => {
            const pathname = new URL(request.url).pathname;
            if (pathname === '/v3/get_my_info') {
                return response({ status: 1, data: { nickname: '新昵称' } });
            }
            if (pathname === '/v1/get_union_vip') {
                return response({ status: 1, data: { busi_vip: [] } });
            }
            throw new Error(`unexpected ${pathname}`);
        },
        sessionStore: {
            async read() {
                return store.value;
            },
            async write(session) {
                if (session.userId === saved.userId && session.nickname === '新昵称') {
                    signalProfileWriteStarted();
                    await profileWriteGate;
                }
                store.value = { ...session };
                writes.push({ ...session });
            },
            async clear() {
                store.value = null;
            },
        },
        preferenceStore: {
            get(key) {
                return key === 'auto_claim' ? '0' : null;
            },
            set() {},
        },
        device: 'refresh-race-device',
    });

    await service.initialize();
    await Promise.race([
        profileWriteStarted,
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error('profile write timeout')), 1000),
        ),
    ]);
    const logout = service.logout();
    releaseProfileWrite();
    await logout;

    assert.equal(service.getState().status, 'SIGNED_OUT');
    assert.equal(store.value.userId, '0');
    assert.equal(store.value.token, '');
    assert.equal(writes.at(-1).userId, '0');
});

test('已有登录会话恢复初始化不因资料刷新等待自身而死锁', async () => {
    const requests = [];
    const saved = {
        guid: 'restore-installation',
        dfid: 'restore-dfid',
        userId: 'u-restore',
        token: 'token-restore',
        t1: 't1-restore',
        nickname: '旧昵称',
        vipType: '0',
        vipToken: '',
        renewedAt: Date.now(),
        accountScope: 'restore-scope',
        accountExpired: false,
    };
    const service = new serviceLib.KugouConceptService({
        transport: async (request) => {
            const pathname = new URL(request.url).pathname;
            requests.push(pathname);
            if (pathname === '/v3/get_my_info') {
                return response({ status: 1, data: { nickname: '新昵称' } });
            }
            if (pathname === '/v1/get_union_vip') {
                return response({ status: 1, data: { busi_vip: [] } });
            }
            if (pathname === '/v5/login_by_token') {
                return response({
                    status: 1,
                    data: { userid: 'u-restore', token: 'token-restore', t1: 't1-restore' },
                });
            }
            if (pathname === '/v5/url') {
                return response({
                    status: 1,
                    url: ['https://audio.example.test/restored.mp3'],
                    expire: 300,
                    is_free_part: 0,
                });
            }
            throw new Error(`unexpected ${pathname}`);
        },
        sessionStore: {
            async read() {
                return saved;
            },
            async write() {},
            async clear() {},
        },
        preferenceStore: {
            get(key) {
                return key === 'auto_claim' ? '0' : null;
            },
            set() {},
        },
        device: 'restore-device',
    });
    await Promise.race([
        service.initialize(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('initialize timeout')), 1000)),
    ]);
    assert.equal(service.getState().status, 'SIGNED_IN');
    const song = parser.song({
        hash: HASH,
        audio_name: '恢复测试',
        singername: '歌手',
        album_id: '1',
        album_audio_id: '2',
        time_length: 180,
    });
    const stream = await service.resolveStream(song, '128k');
    assert.deepEqual(stream.urls, ['https://audio.example.test/restored.mp3']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(requests.includes('/v3/get_my_info'), true);
});
