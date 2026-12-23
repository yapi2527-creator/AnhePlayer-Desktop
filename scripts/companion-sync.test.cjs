const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

const modulePath = resolve(__dirname, '../src/infra/backup/common/companionSync.ts');
const moduleObject = { exports: {} };
const compiled = ts.transpileModule(readFileSync(modulePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
runInThisContext(`(function (module, exports, require) { ${compiled}\n})`, {
    filename: modulePath,
})(moduleObject, moduleObject.exports, require);
const sync = moduleObject.exports;

test('与 Android 端使用相同的音源标识和条目指纹', () => {
    assert.equal(
        sync.lxIdentityKey('测试音源 v1', '1', 'https://example.com/a.js', 'old'),
        'name:3db6effec047e2a24',
    );
    assert.equal(sync.lxFingerprint('old'), 'bd2b9bd6bb729f7a3');
    const entry = sync.makeRadioEntry({ id: 'qtfm:42', name: '测试台', country: 'cn' }, () => true);
    assert.equal(entry.fingerprint, 'cfdf021046537ef4e');
    assert.deepEqual(entry.value, { id: 'qtfm:42', name: '测试台', country: 'CN' });
});

test('首次同步取并集，有基线后才传播删除', () => {
    const bass = { key: 'bass', fingerprint: 'old', value: { id: 'bass' } };
    const jazz = { key: 'jazz', fingerprint: 'jazz', value: { id: 'jazz' } };
    const first = sync.mergeEntries([bass], [jazz], undefined);
    assert.deepEqual(
        first.entries.map((entry) => entry.key),
        ['bass', 'jazz'],
    );
    assert.equal(first.conflicts, 0);

    const base = sync.fingerprintRecord(first.entries);
    const afterDelete = sync.mergeEntries([], first.entries, base);
    assert.deepEqual(afterDelete.entries, []);
    assert.equal(afterDelete.conflicts, 0);
});

test('删除与修改冲突时保留仍存在的内容', () => {
    const base = { bass: 'old' };
    const edited = { key: 'bass', fingerprint: 'new', value: { id: 'bass' } };
    const outcome = sync.mergeEntries([], [edited], base);
    assert.deepEqual(outcome.entries, [edited]);
    assert.equal(outcome.conflicts, 1);
});

test('缺失分区不被视为删除，未知分区与条目保持原样', () => {
    const raw = JSON.stringify({
        version: 1,
        futureRoot: true,
        sections: {
            onlinePlaylists: { items: [{ sourceId: 'wy', playlistId: '1' }] },
            domesticRadio: {
                items: [
                    { id: 'qtfm:42', name: '测试台', country: 'CN' },
                    { id: 'new-station', name: '新版电台' },
                ],
            },
        },
    });
    const document = sync.parseCompanionDocument(raw);
    assert.equal(sync.sectionItems(document, 'lxSources'), undefined);
    const parsed = sync.parseRadioItems(
        sync.sectionItems(document, 'domesticRadio'),
        (id) => id === 'qtfm:42',
    );
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.passthrough.length, 1);
    const online = sync.parseOnlinePlaylistItems(sync.sectionItems(document, 'onlinePlaylists'));
    assert.equal(online.entries.length, 0);
    assert.equal(online.passthrough.length, 1);
    const next = sync.withSections(document, { lxSources: [] });
    const encoded = sync.encodeCompanionDocument(next);
    assert.match(encoded, /futureRoot/);
    assert.match(encoded, /onlinePlaylists/);
    assert.match(encoded, /new-station/);
});

test('在线歌单与 Android 端使用相同的公开字段和指纹', () => {
    const entry = sync.makeOnlinePlaylistEntry({
        sourceId: 'wy',
        playlistId: ' 123 ',
        name: ' 公开歌单 ',
        coverUrl: 'https://example.com/cover.jpg',
        subtitle: ' 创建者 ',
        songCount: 3,
        bookmarkedAt: 100,
    });
    assert.equal(entry.key, 'wy:123');
    assert.equal(entry.fingerprint, '9f39f96bef497ae733');
    assert.deepEqual(entry.value, {
        sourceId: 'wy',
        playlistId: '123',
        name: '公开歌单',
        coverUrl: 'https://example.com/cover.jpg',
        subtitle: '创建者',
        songCount: 3,
        bookmarkedAt: 100,
    });
    const payload = sync.onlinePlaylistPayload(entry);
    assert.equal(payload.key, 'wy:123');
    assert.equal(payload.coverUrl, 'https://example.com/cover.jpg');
});

test('在线歌单过滤非公开字段与不支持的来源，并保留未知条目', () => {
    const parsed = sync.parseOnlinePlaylistItems([
        {
            sourceId: 'wy',
            playlistId: '1',
            name: '有效歌单',
            coverUrl: 'http://insecure.example/cover.jpg',
            subtitle: 'x'.repeat(200),
            songCount: 0,
            bookmarkedAt: -10,
            cookie: 'private-cookie',
            musicList: [{ id: 'track' }],
        },
        { sourceId: 'wy', playlistId: '1', name: '重复条目', bookmarkedAt: 1 },
        { sourceId: 'qs', playlistId: '2', name: '汽水账号歌单', cookie: 'remote-only' },
        { sourceId: 'mg', playlistId: '3', name: '未知平台歌单' },
        { sourceId: 'wy', playlistId: '4' },
    ]);
    assert.equal(parsed.entries.length, 1);
    const entry = parsed.entries[0];
    assert.deepEqual(entry.value, {
        sourceId: 'wy',
        playlistId: '1',
        name: '有效歌单',
        subtitle: 'x'.repeat(120),
        bookmarkedAt: 0,
    });
    assert.equal(parsed.passthrough.length, 3);
    assert.equal(entry.value.cookie, undefined);
    assert.equal(entry.value.musicList, undefined);
    assert.equal(parsed.passthrough[0].cookie, 'remote-only');
});

test('在线歌单首次取并集，有基线后传播删除', () => {
    const wy = sync.makeOnlinePlaylistEntry({
        sourceId: 'wy',
        playlistId: '1',
        name: '网易歌单',
        subtitle: '',
        bookmarkedAt: 10,
    });
    const tx = sync.makeOnlinePlaylistEntry({
        sourceId: 'tx',
        playlistId: '2',
        name: 'QQ 歌单',
        subtitle: '',
        bookmarkedAt: 20,
    });
    const first = sync.mergeEntries([wy], [tx], undefined);
    assert.deepEqual(
        first.entries.map((entry) => entry.key),
        ['tx:2', 'wy:1'],
    );
    const base = sync.fingerprintRecord(first.entries);
    const afterDelete = sync.mergeEntries([], first.entries, base);
    assert.deepEqual(afterDelete.entries, []);
    assert.equal(afterDelete.conflicts, 0);
});

test('更高版本文件拒绝改写', () => {
    assert.throws(() => sync.parseCompanionDocument('{"version":2,"sections":{}}'), /升级/);
});

test('音源记录不携带未知字段', () => {
    const parsed = sync.parseLxItems([
        { name: '测试音源', script: 'body', cookie: 'secret' },
        { name: '新版音源', script: 'x' },
    ]);
    assert.equal(parsed.entries.length, 2);
    assert.equal(parsed.entries[0].value.cookie, undefined);
    assert.deepEqual(Object.keys(parsed.entries[0].value).sort(), ['addedAt', 'name', 'script']);
});
