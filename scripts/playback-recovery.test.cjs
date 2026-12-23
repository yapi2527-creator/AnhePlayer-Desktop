// 用虚拟时钟验证播放编排，不启动 UI、访问在线音源或修改用户数据。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const sourceRoot = path.resolve(__dirname, '../src');
const trackRoot = 'renderer/mainWindow/core/trackPlayer';
const compiled = new Map();

function virtualClock() {
    let now = 0;
    let seq = 0;
    const timers = new Map();
    const setTimeout = (callback, ms) => {
        timers.set(++seq, { at: now + ms, callback });
        return seq;
    };
    return {
        performance: { now: () => now },
        setTimeout,
        clearTimeout: (id) => timers.delete(id),
        after: (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms)),
        async advance(to) {
            assert.ok(to >= now);
            await flush();
            for (;;) {
                const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
                if (!next || next[1].at > to) break;
                const [id, timer] = next;
                now = timer.at;
                timers.delete(id);
                timer.callback();
                await flush();
            }
            now = to;
        },
    };
}

function loadModules(clock, stubs = {}) {
    const context = vm.createContext({ ...clock, AbortController, Error });
    const loaded = new Map();
    function load(relative) {
        const file = path.resolve(sourceRoot, relative);
        if (loaded.has(file)) return loaded.get(file);
        if (!compiled.has(file)) {
            const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
                compilerOptions: {
                    module: ts.ModuleKind.CommonJS,
                    target: ts.ScriptTarget.ES2022,
                    esModuleInterop: true,
                },
            });
            compiled.set(
                file,
                new vm.Script(`(function(exports, require) { ${outputText}\n})`, {
                    filename: file,
                }),
            );
        }
        const exports = {};
        loaded.set(file, exports);
        compiled.get(file).runInContext(context)(exports, (name) => {
            if (Object.hasOwn(stubs, name)) return stubs[name];
            if (name.startsWith('@infra/') || name.startsWith('@common/')) {
                return load(`${name.slice(1)}.ts`);
            }
            if (name.startsWith('.')) return load(path.resolve(path.dirname(file), `${name}.ts`));
            throw new Error(`没有为测试依赖注入替身：${name}`);
        });
        return exports;
    }
    return load;
}

function recovery() {
    const clock = virtualClock();
    const { runPlaybackRecovery, PlaybackStartError, PLAYBACK_BUDGET_MS, SOURCE_GROUP_BUDGET_MS } =
        loadModules(clock)(`${trackRoot}/playbackRecovery.ts`);
    const controller = new AbortController();
    return {
        clock,
        controller,
        PlaybackStartError,
        run: (options) =>
            runPlaybackRecovery({
                window: { deadline: PLAYBACK_BUDGET_MS, signal: controller.signal },
                sourceGroupBudgetMs: SOURCE_GROUP_BUDGET_MS,
                ...options,
            }),
    };
}

test('网络重试只接受明确断网，不把 HTTP、解码、脚本错误和超时当成断网', () => {
    const load = loadModules(virtualClock());
    const { shouldRetryPlaybackNetwork, PlaybackStartError } = load(
        `${trackRoot}/playbackRecovery.ts`,
    );
    const { LxRuntimeError } = load('infra/pluginManager/common/lxRuntime.ts');
    assert.equal(
        shouldRetryPlaybackNetwork(
            new PlaybackStartError('media', { kind: 'media-error', code: 2, network: true }),
        ),
        true,
    );
    assert.equal(shouldRetryPlaybackNetwork(new LxRuntimeError({ code: 'network' })), true);
    assert.equal(
        shouldRetryPlaybackNetwork(
            new PlaybackStartError('media', {
                kind: 'playback-stalled',
                network: false,
                waitingForData: true,
            }),
        ),
        true,
    );
    assert.equal(
        shouldRetryPlaybackNetwork(
            new PlaybackStartError('media', { kind: 'startup-no-progress', waitingForData: true }),
        ),
        true,
    );
    for (const status of [401, 403, 404, 410, 429, 500, 503]) {
        assert.equal(
            shouldRetryPlaybackNetwork(
                new PlaybackStartError('media', { kind: 'fetch-error', network: true, status }),
            ),
            false,
        );
        assert.equal(
            shouldRetryPlaybackNetwork(new LxRuntimeError({ code: 'http-status', status })),
            false,
        );
    }
    for (const error of [
        new PlaybackStartError('blocked'),
        new PlaybackStartError('timeout'),
        new PlaybackStartError('media', { kind: 'media-error', code: 3 }),
        new PlaybackStartError('media', { kind: 'unsupported-resource' }),
        new PlaybackStartError('media', { kind: 'startup-no-progress' }),
        new PlaybackStartError('media', { kind: 'playback-stalled', waitingForData: false }),
        new LxRuntimeError({ code: 'script-error' }),
        new LxRuntimeError({ code: 'no-url' }),
        new LxRuntimeError({ code: 'tls' }),
        new LxRuntimeError({ code: 'timeout' }),
    ]) {
        assert.equal(shouldRetryPlaybackNetwork(error), false);
    }
});

test('HLS 候选线路在被选中前能起播，模块加载期间取消的线路不得复活', async () => {
    const opened = [];
    class Hls extends EventEmitter {
        static isSupported = () => true;
        static Events = { MANIFEST_PARSED: 'parsed', ERROR: 'error' };
        static DefaultConfig = { loader: class {} };
        attachMedia() {}
        loadSource(url) {
            opened.push(url);
            this.emit('parsed');
        }
        destroy() {}
    }
    class AudioDevice {
        async play() {
            this.onplaying();
        }
        pause() {}
        removeAttribute() {}
        load() {}
    }
    const clock = virtualClock();
    const load = loadModules(
        { ...clock, Audio: AudioDevice },
        {
            'hls.js': Hls,
            jotai: require('jotai/vanilla'),
            nanoid: {},
            '@common/constant': { LogLevel: {} },
            '@common/radioBrowser': { DOMESTIC_RADIO_PLATFORM: 'domestic' },
            '@common/mp3Stream': {},
            '@infra/radio/domesticCatalog': {},
            '@infra/radio/hlsTitles': { observeHlsRadioTitle() {} },
            '@infra/radio/mp3Mse': {},
            '@infra/radio/qingtingPrograms': {},
            '@infra/radio/streams': {},
            '@infra/requestForwarder/renderer': { isReady: () => true },
            '@infra/tauriBridge/ipc': { tauriListen() {} },
            './radioHistory': {},
            '@renderer/mainWindow/core/trackPlayer': {},
            '@renderer/mainWindow/core/trackPlayer/diagnostics': {
                logPlayback() {},
                summarizeSource() {},
            },
            '@renderer/mainWindow/core/trackPlayer/store': {},
        },
    );
    const { radioAudioPlayer: player } = load(
        'renderer/mainWindow/pages/RadioPage/services/radioAudioPlayer.ts',
    );
    const session = { station: { platform: 'global' }, startedAt: 0 };
    player.session = session;
    const start = (id) =>
        player.startLine(session, { isHls: true, url: `https://fixture.invalid/${id}.m3u8` }, 1000);
    const cancelled = start('old');
    const rejected = assert.rejects(cancelled.ready);
    cancelled.dispose();
    const candidate = start('current');
    const ready = Promise.all([rejected, candidate.ready]);
    await clock.advance(1000);
    await ready;
    assert.deepEqual(opened, ['https://fixture.invalid/current.m3u8']);
    candidate.dispose();
});

test('热点外网中断但 onLine 仍为 true，媒体持续缺数据进入有限同线恢复', async () => {
    const PlayerState = { None: 0, Playing: 1, Paused: 2, Buffering: 3 };
    let tick;
    // 仅替换音频设备与时钟，不创建 DOM、WebView 或 UI 测试脚手架。
    class AudioDevice {
        src = 'https://fixture.invalid/audio';
        currentTime = 37;
        paused = false;
        seeking = false;
        readyState = 0;
        buffered = { length: 0 };
        seekable = { length: 0 };
        addEventListener() {}
        pause() {
            this.paused = true;
        }
    }
    const clock = {
        ...virtualClock(),
        Audio: AudioDevice,
        HTMLMediaElement: { HAVE_FUTURE_DATA: 3 },
        location: { href: 'https://fixture.invalid/app' },
        navigator: { onLine: true },
        document: { visibilityState: 'visible' },
        setInterval: (callback) => {
            tick = callback;
            return 1;
        },
        clearInterval() {},
    };
    const load = loadModules(clock, {
        eventemitter3: EventEmitter,
        'hls.js': {},
        '@common/constant': { PlayerState, ErrorReason: { EmptyResource: 0 }, LogLevel: {} },
        '@infra/requestForwarder/renderer': {},
        '@infra/tauriBridge/bridges/data/pathUtils': { isWindowsHost: () => false },
        './streamSpec': {},
        './diagnostics': {
            logPlayback() {},
            playbackSessionId: 'test',
            summarizeSource: () => ({}),
            summarizePlaybackError: () => ({}),
        },
    });
    const { createAudioController } = load(`${trackRoot}/audioController.ts`);
    const { shouldRetryPlaybackNetwork, PlaybackStartError } = load(
        `${trackRoot}/playbackRecovery.ts`,
    );
    const controller = createAudioController();
    let issue;
    controller.on('error', (_reason, detail) => {
        issue = detail;
    });
    controller.playRequested = true;
    controller.observedPlaying = true;
    controller.confirmedProgress = true;
    controller.startProgressWatch();
    await clock.advance(12_000);
    tick();
    assert.equal(issue.kind, 'playback-stalled');
    assert.equal(issue.network, false);
    assert.equal(issue.waitingForData, true);
    assert.equal(shouldRetryPlaybackNetwork(new PlaybackStartError('media', issue)), true);
});

test('WebKit FLAC 异常时长按曲目预期显示，且播放几秒被提前 ended 时进入故障恢复而不是自动切歌', () => {
    const PlayerState = { None: 0, Playing: 1, Paused: 2, Buffering: 3 };
    class AudioDevice {
        src = 'https://fixture.invalid/flac';
        currentTime = 3.78;
        duration = 2477.152;
        paused = false;
        ended = false;
        seeking = false;
        readyState = 4;
        networkState = 2;
        volume = 1;
        playbackRate = 1;
        buffered = { length: 1, start: () => 0, end: () => 168.08 };
        seekable = { length: 1, start: () => 0, end: () => 2477.152 };
        error = null;
        addEventListener() {}
        removeAttribute() {}
        hasAttribute() {
            return true;
        }
        load() {}
        pause() {
            this.paused = true;
        }
        play() {
            return Promise.resolve();
        }
    }
    const clock = {
        ...virtualClock(),
        Audio: AudioDevice,
        HTMLMediaElement: { HAVE_NOTHING: 0, HAVE_FUTURE_DATA: 3 },
        location: { href: 'https://fixture.invalid/app' },
        navigator: {},
        document: { visibilityState: 'visible' },
    };
    const load = loadModules(clock, {
        eventemitter3: EventEmitter,
        'hls.js': {},
        '@common/constant': {
            PlayerState,
            ErrorReason: { EmptyResource: 0 },
            LogLevel: { Warn: 'warn' },
        },
        '@infra/requestForwarder/renderer': { isProxyRequired: () => false },
        '@infra/tauriBridge/bridges/data/pathUtils': { isWindowsHost: () => false },
        './streamSpec': {},
        './diagnostics': {
            logPlayback() {},
            playbackSessionId: 'test',
            summarizeSource: () => ({}),
            summarizePlaybackError: () => ({}),
        },
    });
    const { createAudioController } = load(`${trackRoot}/audioController.ts`);
    const controller = createAudioController();
    const events = [];
    let issue;
    controller.on('timeUpdate', (progress) => events.push(['time', progress]));
    controller.on('ended', () => events.push(['ended']));
    controller.on('error', (_reason, detail) => {
        issue = detail;
        events.push(['error', detail]);
    });
    controller.prepareTrack({
        platform: 'wy',
        id: '240479',
        title: '香水有毒',
        artist: '胡杨林',
        duration: 290.7,
    });
    controller.setTrackSource(
        { url: 'http://127.0.0.1:1/proxy', quality: 'high' },
        {
            platform: 'wy',
            id: '240479',
            title: '香水有毒',
            artist: '胡杨林',
            duration: 290.7,
        },
    );
    controller.playRequested = true;
    controller.observedPlaying = true;
    controller.confirmedProgress = true;
    const audio = controller.audio;
    audio.ontimeupdate();
    assert.equal(events[0][1].duration, 290.7);
    // 模拟 WebKit 在 ended 时把 duration 回写为 currentTime
    audio.ended = true;
    audio.duration = 3.78;
    audio.paused = true;
    audio.onended();
    assert.equal(issue.kind, 'premature-ended');
    assert.equal(
        events.some(([name]) => name === 'ended'),
        false,
    );
});

test('网络波动按 1/2/4 秒重试同一线路，没有备源也能恢复', async () => {
    const { clock, run, PlaybackStartError } = recovery();
    const calls = [];
    let plays = 0;
    const result = run({
        primary: async () => '原源',
        retryNetwork: async (source) => {
            calls.push([source, clock.performance.now()]);
            return source;
        },
        play: async () => {
            if (++plays <= 3)
                throw new PlaybackStartError('media', { kind: 'media-error', network: true });
        },
    });
    await clock.advance(7_000);
    assert.equal((await result).source, '原源');
    assert.deepEqual(calls, [
        ['原源', 1_000],
        ['原源', 3_000],
        ['原源', 7_000],
    ]);
});

test('持续断网最多重试三次，不换源且不会启动无限等待', async () => {
    const { clock, run, PlaybackStartError } = recovery();
    let retries = 0;
    let alternatives = 0;
    const result = run({
        primary: async () => '原源',
        alternatives: async () => {
            alternatives++;
            return [async () => '备源'];
        },
        retryNetwork: async (source) => {
            retries++;
            return source;
        },
        play: async () => {
            throw new PlaybackStartError('media', { kind: 'fetch-error', network: true });
        },
    });
    await clock.advance(7_000);
    assert.equal((await result).status, 'network-failed');
    assert.equal(retries, 3);
    assert.equal(alternatives, 0);
    await clock.advance(30_000);
    assert.equal(retries, 3);
});

test('取址断网可重取原来源；重试后出现解码故障则走原有备源而不继续网络重试', async () => {
    const { clock, run, PlaybackStartError } = recovery();
    const calls = [];
    const result = run({
        primary: async () => {
            throw new Error('network');
        },
        retryNetwork: async (source) => {
            calls.push(source);
            return '原源';
        },
        alternatives: async () => [async () => '备源'],
        play: async (source) => {
            if (source === '原源')
                throw new PlaybackStartError('media', { kind: 'media-error', code: 3 });
        },
    });
    await clock.advance(1_000);
    assert.equal((await result).source, '备源');
    assert.deepEqual(calls, [undefined]);
});

test('取消网络重试的延时和在途取址后，迟到结果不能起播', async () => {
    for (const cancelAt of [500, 1_100]) {
        const { clock, controller, run, PlaybackStartError } = recovery();
        let retried = 0;
        let played = 0;
        let requestSignal;
        const result = run({
            failure: {
                error: new PlaybackStartError('media', { kind: 'fetch-error', network: true }),
                source: '原源',
            },
            retryNetwork: async (_source, { signal }) => {
                requestSignal = signal;
                retried++;
                return clock.after(3_000, '迟到');
            },
            play: async () => {
                played++;
            },
        });
        await clock.advance(cancelAt);
        controller.abort();
        await flush();
        assert.equal((await result).status, 'cancelled');
        await clock.advance(12_000);
        assert.equal(retried, cancelAt < 1_000 ? 0 : 1);
        assert.equal(played, 0);
        if (requestSignal) assert.equal(requestSignal.aborted, true);
    }
});

test('网络重试和取址共用 12 秒期限，最后的迟到响应不能起播', async () => {
    const { clock, run, PlaybackStartError } = recovery();
    let played = 0;
    let signal;
    const result = run({
        failure: {
            error: new PlaybackStartError('media', { kind: 'media-error', network: true }),
            source: '原源',
        },
        retryNetwork: async (_source, window) => {
            signal = window.signal;
            return clock.after(20_000, '迟到');
        },
        play: async () => {
            played++;
        },
    });
    await clock.advance(12_000);
    assert.equal((await result).status, 'network-failed');
    assert.equal(signal.aborted, true);
    await clock.advance(30_000);
    assert.equal(played, 0);
});

test('已知断网后重载仍无响应，按网络期限停止而不把超时误当坏源', async () => {
    const { clock, run, PlaybackStartError } = recovery();
    let alternatives = 0;
    const result = run({
        failure: {
            error: new PlaybackStartError('media', { kind: 'fetch-error', network: true }),
            source: '原源',
        },
        retryNetwork: async (source) => source,
        alternatives: async () => {
            alternatives++;
            return [async () => '备源'];
        },
        play: async () => new Promise(() => {}),
    });
    await clock.advance(12_000);
    assert.equal((await result).status, 'network-failed');
    assert.equal(alternatives, 0);
});

test('不允许网络重试的本地源仍沿用原有失败处理，不增加重试等待', async () => {
    const { clock, run, PlaybackStartError } = recovery();
    let retries = 0;
    const result = run({
        primary: async () => '本地源',
        canRetryNetwork: () => false,
        retryNetwork: async (source) => {
            retries++;
            return source;
        },
        play: async () => {
            throw new PlaybackStartError('media', { kind: 'media-error', network: true });
        },
    });
    await clock.advance(100);
    assert.equal((await result).status, 'failed');
    assert.equal(retries, 0);
});

test('第 3.5 秒准备备源，慢主源不用等到取流超时才进入换源', async () => {
    const { clock, run } = recovery();
    const events = [];
    const note = (name) => events.push([name, clock.performance.now()]);
    const result = run({
        primary: async ({ signal }) => {
            signal.addEventListener('abort', () => note('原取流取消'), { once: true });
            return clock.after(8_000, '原源迟到');
        },
        alternatives: async () => [
            async () => {
                note('开始搜歌和取流');
                return clock.after(4_000, '备用');
            },
        ],
        play: async (source) => {
            note(`尝试${source}`);
            await clock.after(1_000);
        },
    });
    await clock.advance(8_500);
    assert.equal((await result).source, '备用');
    assert.deepEqual(events, [
        ['开始搜歌和取流', 3_500],
        ['原取流取消', 7_500],
        ['尝试备用', 7_500],
    ]);
});

test('合法 URL 无起播事件时换源；备源准备好也不会提前停止仍有机会的主源', async () => {
    const { clock, run } = recovery();
    const events = [];
    const result = run({
        primary: () => clock.after(2_000, '原地址'),
        alternatives: async () => [async () => '备地址'],
        play: (source, { signal }) => {
            events.push([source, clock.performance.now()]);
            if (source === '原地址') {
                signal.addEventListener(
                    'abort',
                    () => events.push(['关闭原线路', clock.performance.now()]),
                    { once: true },
                );
                return new Promise(() => {});
            }
            return clock.after(250);
        },
    });
    await clock.advance(5_999);
    assert.deepEqual(events, [['原地址', 2_000]]);
    await clock.advance(6_250);
    assert.equal((await result).source, '备地址');
    assert.deepEqual(events.slice(1), [
        ['关闭原线路', 6_000],
        ['备地址', 6_000],
    ]);
});

test('主源真正起播后取消后台取流；未到切换时机不使用已经就绪的备源', async () => {
    const { clock, run } = recovery();
    const played = [];
    let cancelled = 0;
    const result = run({
        primary: async () => '原源',
        alternatives: async () => [
            async () => '备源',
            async ({ signal }) => {
                signal.addEventListener('abort', () => cancelled++, { once: true });
                return new Promise(() => {});
            },
        ],
        play: (source) => {
            played.push(source);
            return clock.after(5_000);
        },
    });
    await clock.advance(12_000);
    assert.equal((await result).source, '原源');
    assert.deepEqual(played, ['原源']);
    assert.equal(cancelled, 1);
});

test('备源准备最多并发两个；给更高优先级的同平台候选短暂等待时间', async () => {
    const { clock, run } = recovery();
    let inflight = 0;
    let max = 0;
    const started = [];
    const job =
        (label, ms, value = label) =>
        async ({ signal }) => {
            started.push(label);
            max = Math.max(max, ++inflight);
            signal.addEventListener('abort', () => inflight--, { once: true });
            return clock.after(ms, value);
        };
    const result = run({
        primary: async () => null,
        alternatives: async () => [job('同平台', 700), job('其它平台', 500), job('候选三', 2_000)],
        play: () => clock.after(100),
    });
    await clock.advance(600);
    assert.deepEqual(started, ['同平台', '其它平台']);
    await clock.advance(800);
    assert.equal((await result).source, '同平台');
    assert.equal(max, 2);
    assert.equal(inflight, 0);
});

test('原源和备源连续不出声，不延长 12 秒总预算；取消后不继续播放', async () => {
    const current = recovery();
    const { clock, run } = current;
    const attempts = [];
    let finishedAt = null;
    const result = run({
        primary: async () => '原源',
        alternatives: async () => [
            async () => '备用一',
            async () => '备用二',
            async () => '备用三',
        ],
        play: (source) => {
            attempts.push([source, clock.performance.now()]);
            return new Promise(() => {});
        },
    }).then((value) => {
        finishedAt = clock.performance.now();
        return value;
    });
    await clock.advance(11_999);
    assert.equal(finishedAt, null);
    await clock.advance(12_000);
    assert.equal((await result).status, 'timeout');
    assert.equal(finishedAt, 12_000);
    assert.deepEqual(attempts, [
        ['原源', 0],
        ['备用一', 6_000],
        ['备用二', 9_000],
    ]);

    const cancelled = recovery();
    const played = [];
    let cancelledSignal;
    const pending = cancelled.run({
        primary: async () => null,
        alternatives: async () => [
            async ({ signal }) => {
                cancelledSignal = signal;
                return cancelled.clock.after(4_000, '迟到地址');
            },
        ],
        play: async (source) => {
            played.push(source);
        },
    });
    await cancelled.clock.advance(1_000);
    cancelled.controller.abort();
    assert.equal((await pending).status, 'cancelled');
    await cancelled.clock.advance(12_000);
    assert.equal(cancelledSignal.aborted, true);
    assert.deepEqual(played, []);
});

test('主源耗尽当前脚本包 30 秒后进入下一包，当前包无备用平台也不能阻塞下一包', async () => {
    const current = recovery();
    const { clock, run } = current;
    const attempts = [];
    const result = run({
        window: { deadline: 90_000, signal: current.controller.signal },
        primarySourceGroupKey: 'source-a',
        primary: async () => 'source-a-primary',
        alternativeGroups: async () => [
            { key: 'source-a', jobs: [] },
            { key: 'source-b', jobs: [async () => 'source-b-backup'] },
        ],
        play: (source, { signal }) => {
            attempts.push([source, clock.performance.now()]);
            if (source === 'source-a-primary')
                return new Promise((_, reject) => {
                    signal.addEventListener('abort', () => reject(new Error('primary timeout')), {
                        once: true,
                    });
                });
            return clock.after(100);
        },
    });
    await clock.advance(30_000);
    await clock.advance(30_100);
    assert.equal((await result).source, 'source-b-backup');
    assert.deepEqual(attempts, [
        ['source-a-primary', 0],
        ['source-b-backup', 30_000],
    ]);
});

test('拉流网络错误只刷新一次；解码失败与自动播放限制不反复刷新', async () => {
    const { clock, run, PlaybackStartError } = recovery();
    const calls = [];
    const result = run({
        primary: async () => '旧地址',
        alternatives: async () => [async () => '备源'],
        refresh: async (source) => {
            calls.push(`刷新:${source}`);
            return '新地址';
        },
        play: async (source) => {
            calls.push(source);
            if (source !== '备源')
                throw new PlaybackStartError('media', {
                    kind: 'media-error',
                    code: 2,
                    network: true,
                });
        },
    });
    await clock.advance(100);
    assert.equal((await result).source, '备源');
    assert.deepEqual(calls, ['旧地址', '刷新:旧地址', '新地址', '备源']);

    for (const blocked of [false, true]) {
        const other = recovery();
        let backup = 0;
        const result = other.run({
            primary: async () => '主源',
            alternatives: async () => [
                async () => {
                    backup++;
                    return '备用';
                },
            ],
            refresh: async () => {
                throw new Error('不应该刷新');
            },
            play: async (source) => {
                if (source === '主源')
                    throw new other.PlaybackStartError(blocked ? 'blocked' : 'media', {
                        kind: 'media-error',
                        code: 3,
                    });
            },
        });
        await other.clock.advance(1_000);
        assert.equal((await result).status, blocked ? 'blocked' : 'playing');
        assert.equal(backup, blocked ? 0 : 1);
    }
});

function trackPlayer({
    provider,
    sourceSelection,
    legacyPlayError,
    tracks = 2,
    backupPlatform = 'tx',
    globals = {},
    activateSourceGroup,
    accountProvider,
} = {}) {
    const clock = { ...virtualClock(), ...globals };
    const PlayerState = { None: 0, Playing: 1, Paused: 2, Buffering: 3 };
    const ErrorReason = { EmptyResource: 0 };
    const atoms = Object.fromEntries(
        [
            'currentMusic',
            'playerState',
            'playbackSource',
            'trackQualityOverride',
            'progress',
            'speed',
            'repeatMode',
        ].map((key) => [`${key}Atom`, key]),
    );
    const values = new Map([
        ['trackQualityOverride', null],
        ['speed', 1],
        ['progress', { currentTime: 0, duration: Infinity }],
    ]);
    const config = new Map([['playMusic.defaultQuality', 'high']]);
    // 模拟旧版持久化偏好，确认移除设置后不会再影响恢复行为。
    if (legacyPlayError !== undefined) config.set('playMusic.playError', legacyPlayError);
    const kv = new Map();
    const playlist = Array.from({ length: tracks }, (_, id) => ({
        platform: 'tx',
        id: `${id + 1}`,
        title: '测试歌曲',
        artist: '测试者',
    }));
    const original = {
        hash: 'primary',
        sourceHash: 'source-a',
        platform: 'tx',
        supportedMethod: ['getMediaSource'],
    };
    const backup = {
        ...original,
        hash: 'backup',
        sourceHash: 'source-b',
        platform: backupPlatform,
        supportedMethod: ['getMediaSource', 'search'],
    };
    const trace = [];
    const history = [];
    let activeSourceHash = 'source-a';
    let sourceSelectionRevision = 0;
    const sourceActivations = [];
    const log = (...data) => trace.push(data);
    const media = new EventEmitter();
    let abortPlay;
    Object.assign(media, {
        hasSource: false,
        playerState: PlayerState.None,
        source: null,
        change(state) {
            this.playerState = state;
            this.emit('stateChange', state);
        },
        clearSource() {
            this.hasSource = false;
            this.source = null;
            this.change(PlayerState.Paused);
        },
        fail(issue) {
            this.hasSource = false;
            this.change(PlayerState.Paused);
            this.emit('error', ErrorReason.EmptyResource, issue);
        },
        prepareTrack() {
            this.clearSource();
            this.change(PlayerState.None);
        },
        setTrackSource(source) {
            this.source = source;
            this.hasSource = true;
            log('assign', source.url);
        },
        setSpeed() {},
        seekTo(seconds) {
            log('seek', seconds);
        },
        playUntilProgress(signal) {
            this.change(PlayerState.Buffering);
            return new Promise((resolve, reject) => {
                const dispose = () => {
                    signal.removeEventListener('abort', abortPlay);
                    this.off('progressed', confirmed);
                    this.go = null;
                };
                const confirmed = () => {
                    dispose();
                    this.change(PlayerState.Playing);
                    resolve();
                };
                this.go = () => this.emit('progressed');
                this.on('progressed', confirmed);
                abortPlay = () => {
                    dispose();
                    this.clearSource();
                    reject(new Error('cancelled'));
                };
                signal.addEventListener('abort', abortPlay, { once: true });
            });
        },
        pause() {
            this.change(PlayerState.Paused);
        },
    });
    const load = loadModules(clock, {
        '@common/constant': {
            PlayerState,
            ErrorReason,
            RepeatMode: { Loop: 'loop' },
            LogLevel: { Warn: 'warn', Error: 'error' },
            QUALITY_KEYS: ['low', 'standard', 'high', 'super'],
            LOCAL_PLUGIN_NAME: '本地',
        },
        '@common/musicItemToSlim': (x) => x,
        '@common/radioBrowser': { isRadioMedia: () => false },
        '@infra/radio/favorites': {},
        '@infra/radio/streams': {},
        '@infra/musicSheet/renderer': {
            getRawMusicItem: async (_platform, id) => playlist.find((song) => song.id === id),
        },
        // 这些用例只验证在线歌曲播放，不访问本地曲库或 WebView 存储。
        '@infra/mediaMeta/renderer': { getMeta: async () => null },
        '@infra/localMusic/renderer': {},
        '@infra/pluginManager/renderer': {
            getPluginByPlatform: () => (sourceSelection ? sourceSelection.preferred : original),
            getPluginByHash: (hash) => [original, backup].find((p) => p.hash === hash),
            getSortedSupportedPlugin: () => sourceSelection?.enabled ?? [original, backup],
            getPluginMeta: () => ({}),
            getPlugins: () => [original, backup],
            getActiveSourceHash: () => activeSourceHash,
            getSourceSelectionRevision: () => sourceSelectionRevision,
            activateSourceGroup: async (params, options) => {
                sourceActivations.push({ params, options });
                if (activateSourceGroup) {
                    await activateSourceGroup(params, options, {
                        get activeSourceHash() {
                            return activeSourceHash;
                        },
                        set activeSourceHash(value) {
                            activeSourceHash = value;
                            sourceSelectionRevision++;
                        },
                    });
                } else {
                    activeSourceHash = params.sourceHash;
                    sourceSelectionRevision++;
                }
            },
            callPluginMethod: async ({ method, hash }) => {
                if (method !== 'search') return null;
                log('search', hash);
                return { data: [{ ...playlist[0], id: 'target', platform: backupPlatform }] };
            },
            adapters: {
                getMediaSource: (params) => {
                    params.onPluginAttempt?.(params.hash);
                    log('resolve', params.hash, params.musicItem.id);
                    return provider(params, clock);
                },
            },
        },
        '@infra/appConfig/renderer': {
            getConfigByKey: (key) => config.get(key),
        },
        '@infra/downloadManager/renderer': { isDownloaded: () => false },
        '@infra/fsUtil/renderer': {},
        '@infra/requestForwarder/renderer': {
            isReady: () => false,
            buildProxyUrl: (url) => url,
        },
        '@infra/subsonic/renderer': {
            __esModule: true,
            default: {
                streamUrl: async (accountId, songId) =>
                    `https://subsonic.invalid/${accountId}/${songId}?s=salt`,
            },
            getCachedSubsonicArtwork: () => undefined,
            isSubsonicCoverRef: (artwork) => Boolean(artwork?.startsWith?.('subsonic-cover:')),
            parseSubsonicPlatform: (platform) =>
                platform?.startsWith?.('subsonic:')
                    ? platform.slice('subsonic:'.length) || null
                    : null,
            resolveSubsonicArtwork: async () => undefined,
        },
        '@infra/neteaseAccount/renderer': { getMusicUrl: accountProvider },
        'crypto-js': require('crypto-js'),
        '@infra/kugouAccount/renderer': {
            __esModule: true,
            default: {
                resolveStream: async () => {
                    throw new Error('酷狗账号未登录');
                },
                resolveLyrics: async () => null,
            },
        },
        '@infra/tauriBridge/ipc': {},
        '@infra/appSync/renderer/main': {},
        '@infra/i18n/renderer': { t: (key) => key },
        '@renderer/common/kvStore': {
            syncKV: {
                set: (key, value) => kv.set(key, value),
                remove: (key) => kv.delete(key),
            },
        },
        '@renderer/common/repeatModeMap': {},
        '@renderer/mainWindow/components/ui/Toast': {
            showToast: (key, options) => log('toast', key, options?.description),
        },
        '../recentlyPlayed': { addToRecentlyPlayed: async (song) => history.push(song.id) },
        './audioController': {},
        './playQueue': {},
        './lyricManager': {},
        './diagnostics': { logPlayback: log, summarizePlaybackError: (issue) => issue },
        './store': {
            ...atoms,
            store: {
                get: (key) => values.get(key),
                set: (key, value) => values.set(key, value),
            },
        },
    });
    const player = load(`${trackRoot}/index.ts`).default;
    let index = -1;
    player.playQueue = {
        isEmpty: false,
        queue: playlist,
        getCurrentIndex: () => index,
        getNextIndex: () => (index + 1) % playlist.length,
        setCurrentIndex: (i) => {
            index = i;
        },
        getRawItem: (song) => song,
    };
    player.audioController = media;
    player.lyricManager = { fetchLyric() {}, updatePosition() {} };
    player.bindAudioEvents();
    return {
        player,
        media,
        clock,
        values,
        kv,
        trace,
        history,
        config,
        PlayerState,
        ErrorReason,
        sourceActivations,
        get activeSourceHash() {
            return activeSourceHash;
        },
        get sourceSelectionRevision() {
            return sourceSelectionRevision;
        },
    };
}

// 直接验证取流编排，避免把音频起播确认混入账号降档与取消契约。
function accountSourceFixture(provider) {
    const account = { url: 'https://fixture.invalid/account', quality: 'standard' };
    const fixture = trackPlayer({ provider, accountProvider: async () => account });
    const music = { platform: 'wy', id: '1', title: '测试歌曲', artist: '测试者' };
    const controller = new AbortController();
    return {
        ...fixture,
        account,
        controller,
        resolve: (options) =>
            fixture.player.resolveTrackSource(
                music,
                'high',
                { signal: controller.signal, deadline: 8_000 },
                options,
            ),
    };
}

test('网易云账号静默降档时优先采用所选插件的高音质', async () => {
    const fixture = accountSourceFixture(async () => ({
        url: 'https://fixture.invalid/high',
        quality: 'high',
    }));
    const source = await fixture.resolve();
    assert.equal(source.provider, 'plugin');
    assert.equal(source.media.quality, 'high');
});

test('插件无地址、异常或同等低档时保留网易云账号保底', async () => {
    for (const provider of [
        async () => null,
        async () => {
            throw new Error('无可用插件地址');
        },
        async () => ({ url: 'https://fixture.invalid/low', quality: 'low' }),
        async () => ({ url: 'https://fixture.invalid/standard', quality: 'standard' }),
    ]) {
        const fixture = accountSourceFixture(provider);
        const source = await fixture.resolve();
        assert.equal(source.provider, 'netease-account');
        assert.equal(source.media.url, fixture.account.url);
    }
});

test('显式请求高音质时插件失败不能误接收低档账号保底', async () => {
    let order;
    const fixture = accountSourceFixture(async (params) => {
        order = Array.from(params.qualityOrder);
        return null;
    });
    await assert.rejects(fixture.resolve({ explicitQuality: true }));
    assert.deepEqual(order, ['high']);
});

test('账号保底等待插件时取消，迟到插件结果不能把取消变成保底成功', async () => {
    let pluginSignal;
    let finishPlugin;
    const fixture = accountSourceFixture((params) => {
        pluginSignal = params.signal;
        return new Promise((resolve) => {
            finishPlugin = resolve;
        });
    });
    const pending = fixture.resolve();
    const rejected = assert.rejects(pending, (error) => error.message.includes('cancelled'));
    await flush();
    assert.ok(pluginSignal);
    fixture.controller.abort();
    await rejected;
    assert.equal(pluginSignal.aborted, true);
    finishPlugin({ url: 'https://fixture.invalid/late', quality: 'high' });
    await flush();
});

test('首选插件优先命中当前脚本包，可用入口中只有同目录才可复用歌曲 ID', () => {
    const preferred = { hash: 'primary', platform: 'QQ音乐', lxSourceKey: 'tx' };
    const sameSource = { hash: 'backup', platform: '备用 QQ', lxSourceKey: 'tx' };
    const wrongSource = { hash: 'other', platform: 'QQ音乐', lxSourceKey: 'kg' };
    const sourceSelection = { preferred, enabled: [wrongSource, sameSource, preferred] };
    const { player } = trackPlayer({ sourceSelection });
    assert.equal(player.getPreferredPlugin('QQ音乐'), preferred);
    sourceSelection.enabled = [wrongSource, sameSource];
    assert.equal(player.getPreferredPlugin('QQ音乐'), sameSource);
    sourceSelection.enabled = [wrongSource];
    assert.equal(player.getPreferredPlugin('QQ音乐'), undefined);
});

test('没有首选插件时按平台名称或源标识匹配，只有跨平台候选时留给搜索换源', () => {
    const qq = { hash: 'qq', platform: 'QQ音乐', lxSourceKey: 'tx' };
    const other = { hash: 'other', platform: '酷狗' };
    const { player } = trackPlayer({ sourceSelection: { enabled: [other, qq] } });
    assert.equal(player.getPreferredPlugin('QQ音乐'), qq);
    assert.equal(player.getPreferredPlugin('tx'), qq);
    assert.equal(player.getPreferredPlugin('网易云'), undefined);
    assert.equal(player.getPreferredPlugin(''), undefined);
});

test('播放中断网重载原线路，保留断点与音质，真实进度确认后才退出缓冲', async () => {
    const { player, media, clock, values, trace, PlayerState } = trackPlayer({
        provider: async ({ quality }) => ({ url: 'https://fixture.invalid/original', quality }),
    });
    const started = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await started;
    player.consecutiveErrors = 2;
    media.emit('timeUpdate', { currentTime: 37, duration: 180 });
    media.fail({ kind: 'media-error', code: 2, network: true });
    await clock.advance(1_100);
    assert.equal(values.get('playerState'), PlayerState.Buffering);
    assert.equal(media.source.url, 'https://fixture.invalid/original');
    assert.equal(media.source.quality, 'high');
    assert.equal(player.consecutiveErrors, 2);
    assert.deepEqual(
        trace.filter(([event]) => event === 'seek'),
        [['seek', 37]],
    );
    assert.equal(trace.filter(([event]) => event === 'resolve').length, 1);
    media.go();
    await flush();
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(values.get('currentMusic').id, '1');
    assert.equal(values.get('playbackSource').pluginHash, 'primary');
    assert.equal(values.get('playbackSource').resolvedQuality, 'high');
    assert.equal(player.consecutiveErrors, 0);
    assert.equal(
        trace.some(([event]) => event === 'error-skip-next'),
        false,
    );
});

test('取址持续断网不跳歌、不计入坏源计数，停止后保留当前曲目可手动继续', async () => {
    const { player, clock, values, trace, PlayerState } = trackPlayer({
        provider: async () => {
            throw new Error('network');
        },
    });
    player.consecutiveErrors = 1;
    const started = player.playIndex(0);
    await clock.advance(7_000);
    await started;
    assert.equal(values.get('playerState'), PlayerState.Paused);
    assert.equal(values.get('currentMusic').id, '1');
    assert.equal(player.consecutiveErrors, 1);
    assert.equal(trace.filter(([event]) => event === 'resolve').length, 4);
    assert.equal(
        trace.some(([event]) => event === 'error-skip-next'),
        false,
    );
    assert.ok(
        trace.some(([event, key]) => event === 'toast' && key === 'playback.network_retry_failed'),
    );
});

test('取址网络重试锁定首次插件和请求音质，不嵌套音质回退或瞬态重试', async () => {
    const calls = [];
    let fail = true;
    const { player, media, clock, values } = trackPlayer({
        provider: async (params) => {
            calls.push(params);
            if (fail) {
                fail = false;
                throw new Error('network');
            }
            return { url: 'https://fixture.invalid/original', quality: params.quality };
        },
    });
    const started = player.playIndex(0);
    await clock.advance(1_000);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].hash, calls[0].hash);
    assert.equal(calls[1].quality, 'high');
    assert.equal(calls[1].exactSource, true);
    assert.equal(calls[1].retryTransient, false);
    assert.deepEqual(Array.from(calls[1].qualityOrder), ['high']);
    media.go();
    await started;
    assert.equal(values.get('playbackSource').pluginHash, 'primary');
    assert.equal(values.get('playbackSource').resolvedQuality, 'high');
});

test('重试等待期间拖动进度再暂停恢复，保留新断点但不算实际播放确认', async () => {
    const { player, media, clock, values, kv, trace } = trackPlayer({
        provider: async ({ quality }) => ({ url: 'https://fixture.invalid/original', quality }),
    });
    const started = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await started;
    media.emit('timeUpdate', { currentTime: 37, duration: 180 });
    player.consecutiveErrors = 2;
    media.fail({ kind: 'media-error', code: 2, network: true });
    await clock.advance(500);
    player.seekTo(70);
    player.pause();
    assert.equal(values.get('progress').currentTime, 70);
    assert.equal(kv.get('player.currentProgress'), 70);
    assert.equal(player.consecutiveErrors, 2);
    player.resume();
    await clock.advance(600);
    assert.deepEqual(
        trace.filter(([event]) => event === 'seek'),
        [
            ['seek', 70],
            ['seek', 70],
        ],
    );
    media.go();
    await flush();
    assert.equal(player.consecutiveErrors, 0);
});

test('网络重试等待时暂停或切歌，旧重试不能重新出声或覆盖新曲目', async () => {
    for (const action of ['pause', 'skip']) {
        const { player, media, clock, values, trace, PlayerState } = trackPlayer({
            provider: async ({ quality, musicItem }) => ({
                url: `https://fixture.invalid/${musicItem.id}`,
                quality,
            }),
        });
        const started = player.playIndex(0);
        await clock.advance(100);
        media.go();
        await started;
        media.fail({ kind: 'fetch-error', network: true });
        await clock.advance(500);
        if (action === 'pause') {
            player.pause();
        } else {
            const next = player.playIndex(1);
            await clock.advance(600);
            media.go();
            await next;
        }
        await clock.advance(12_100);
        assert.equal(values.get('currentMusic').id, action === 'pause' ? '1' : '2');
        assert.equal(
            values.get('playerState'),
            action === 'pause' ? PlayerState.Paused : PlayerState.Playing,
        );
        assert.equal(
            trace.filter(([event, url]) => event === 'assign' && url.endsWith('/1')).length,
            1,
        );
        assert.equal(
            trace.some(([event]) => event === 'network-retry-exhausted'),
            false,
        );
    }
});

test('备源地址和无进度的 playing 不算成功；进度确认后更新来源、清零且保留歌单身份', async () => {
    const { player, media, clock, values, kv, trace, history, PlayerState } = trackPlayer({
        provider: async ({ hash }) =>
            hash === 'backup'
                ? { url: 'https://fixture.invalid/backup', quality: 'standard' }
                : null,
    });
    player.consecutiveErrors = 2;
    const play = player.playIndex(0);
    await clock.advance(100);
    assert.equal(values.get('playerState'), PlayerState.Buffering);
    assert.equal(values.get('playbackSource'), null);
    assert.equal(values.get('trackQualityOverride'), null);
    assert.deepEqual(history, []);
    assert.equal(
        trace.some(([kind]) => kind === 'toast'),
        false,
    );
    assert.deepEqual(
        trace.filter(([event]) => event === 'resolve'),
        [
            ['resolve', 'primary', '1'],
            ['resolve', 'backup', '1'],
        ],
    );
    media.emit('started');
    await flush();
    assert.equal(values.get('playbackSource'), null);
    assert.equal(player.consecutiveErrors, 2);
    media.go();
    await play;
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(values.get('playbackSource').platform, 'tx');
    assert.equal(kv.get('player.currentMusic').id, '1');
    assert.equal(values.get('playbackSource').requestedQuality, 'high');
    assert.equal(values.get('playbackSource').resolvedQuality, 'standard');
    assert.equal(kv.has('player.currentQuality'), false);
    assert.deepEqual(history, ['1']);
    assert.equal(
        trace.some(([event]) => event === 'search'),
        false,
    );
    assert.ok(
        trace.some(
            ([kind, key]) => kind === 'toast' && key === 'playback.source_same_catalog_toast',
        ),
    );
    assert.equal(player.consecutiveErrors, 0);
});

test('成功进度后保存备源包；暂停令待提交保存的 signal/guard 失效', async () => {
    let finishActivation;
    let activationOptions;
    const activationGate = new Promise((resolve) => {
        finishActivation = resolve;
    });
    const h = trackPlayer({
        provider: async ({ hash }) =>
            hash === 'backup'
                ? { url: 'https://fixture.invalid/backup', quality: 'standard' }
                : null,
        activateSourceGroup: async (params, options, state) => {
            activationOptions = options;
            await activationGate;
            if (options?.signal?.aborted || options?.guard?.() === false) return;
            state.activeSourceHash = params.sourceHash;
        },
    });
    const playing = h.player.playIndex(0);
    await h.clock.advance(100);
    assert.equal(h.media.source.url, 'https://fixture.invalid/backup');
    h.media.go();
    await playing;
    await flush();
    assert.equal(h.sourceActivations.length, 1);
    assert.equal(h.sourceActivations[0].params.sourceHash, 'source-b');
    assert.equal(typeof activationOptions?.guard, 'function');

    h.player.pause();
    assert.equal(activationOptions?.signal?.aborted, true);
    finishActivation();
    await flush();
    assert.equal(h.activeSourceHash, 'source-a');
});

test('固定跨平台换源，不受旧版失败偏好影响；按目标歌曲 ID 取流并保留队列和历史原曲', async () => {
    for (const legacyPlayError of [undefined, 'pause', 'skip', 'retry_with_source']) {
        const { player, media, clock, values, trace, history, PlayerState } = trackPlayer({
            legacyPlayError,
            backupPlatform: 'kg',
            provider: async ({ hash }) =>
                hash === 'backup'
                    ? { url: 'https://fixture.invalid/target', quality: 'standard' }
                    : null,
        });
        const playing = player.playIndex(0);
        await clock.advance(100);
        assert.deepEqual(
            trace.filter(([kind]) => kind === 'resolve' || kind === 'search'),
            [
                ['resolve', 'primary', '1'],
                ['search', 'backup'],
                ['resolve', 'backup', 'target'],
            ],
        );
        media.go();
        await playing;
        assert.equal(values.get('playerState'), PlayerState.Playing);
        assert.equal(values.get('currentMusic').id, '1');
        assert.equal(values.get('playbackSource').platform, 'kg');
        assert.equal(values.get('playbackSource').fallback, true);
        assert.deepEqual(history, ['1']);
        assert.equal(
            trace.some(([event]) => event === 'error-skip-next'),
            false,
        );
    }
});

test('手动换源：同平台插件直接取流，按断点接播且不弹自动换源提示', async () => {
    const { player, media, clock, values, trace } = trackPlayer({
        provider: async ({ hash, musicItem }) => ({
            url: `https://fixture.invalid/${hash}/${musicItem.id}`,
            quality: 'high',
        }),
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await playing;
    media.emit('timeUpdate', { currentTime: 42, duration: 200 });

    const switching = player.setPlaybackSource('backup');
    await clock.advance(200);
    assert.ok(trace.some(([type, seconds]) => type === 'seek' && seconds === 42));
    assert.equal(
        trace.some(([kind]) => kind === 'search'),
        false,
    );
    media.go();
    assert.equal((await switching).ok, true);
    assert.equal(values.get('playbackSource').pluginHash, 'backup');
    assert.equal(values.get('playbackSource').manual, true);
    assert.equal(values.get('playbackSource').fallback, false);
    assert.equal(values.get('playerState'), 1);
    assert.equal(
        trace.some(
            ([kind, key]) =>
                kind === 'toast' &&
                (key === 'playback.source_fallback_toast' ||
                    key === 'playback.source_same_catalog_toast'),
        ),
        false,
    );
});

test('手动换源：跨平台先匹配同名歌，再按目标歌曲 ID 取流', async () => {
    const { player, media, clock, values, trace } = trackPlayer({
        backupPlatform: 'kg',
        provider: async ({ hash, musicItem }) => ({
            url: `https://fixture.invalid/${hash}/${musicItem.id}`,
            quality: 'standard',
        }),
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await playing;
    trace.length = 0;

    const switching = player.setPlaybackSource('backup');
    await clock.advance(200);
    assert.deepEqual(
        trace.filter(([kind]) => kind === 'resolve' || kind === 'search'),
        [
            ['search', 'backup'],
            ['resolve', 'backup', 'target'],
        ],
    );
    media.go();
    assert.equal((await switching).ok, true);
    assert.equal(values.get('playbackSource').platform, 'kg');
    assert.equal(values.get('playbackSource').manual, true);
    assert.equal(
        trace.some(([kind, key]) => kind === 'toast' && key === 'playback.source_fallback_toast'),
        false,
    );
});

test('手动换源失败时保留原线路，不打断正在播放的音频', async () => {
    const { player, media, clock, values } = trackPlayer({
        provider: async ({ hash, musicItem }) => {
            if (hash === 'backup') throw new Error('network');
            return { url: `https://fixture.invalid/${hash}/${musicItem.id}`, quality: 'high' };
        },
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await playing;
    const original = media.source;

    const switching = player.setPlaybackSource('backup');
    await clock.advance(9_000);
    const switchResult = await switching;
    assert.equal(switchResult.ok, false);
    assert.equal(switchResult.reason, 'resolve-failed');
    assert.equal(switchResult.failure?.code, 'network');
    assert.equal(media.source, original);
    assert.equal(values.get('playerState'), 1);
    assert.equal(values.get('playbackSource').pluginHash, 'primary');
    assert.equal(values.get('playbackSource').manual, false);
});

test('手动换源选择自动后回到默认链路', async () => {
    const { player, media, clock, values } = trackPlayer({
        provider: async ({ hash, musicItem }) => ({
            url: `https://fixture.invalid/${hash}/${musicItem.id}`,
            quality: 'high',
        }),
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await playing;

    const toBackup = player.setPlaybackSource('backup');
    await clock.advance(200);
    media.go();
    await toBackup;
    assert.equal(values.get('playbackSource').manual, true);

    const backToAuto = player.setPlaybackSource(null);
    await clock.advance(200);
    media.go();
    assert.equal((await backToAuto).ok, true);
    assert.equal(values.get('playbackSource').pluginHash, 'primary');
    assert.equal(values.get('playbackSource').manual, false);
});

test('已在该插件的线路上时只记录选中态，不重复取流', async () => {
    const { player, media, clock, trace } = trackPlayer({
        provider: async ({ hash, musicItem }) => ({
            url: `https://fixture.invalid/${hash}/${musicItem.id}`,
            quality: 'high',
        }),
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await playing;
    trace.length = 0;

    assert.equal((await player.setPlaybackSource('primary')).ok, true);
    assert.equal(
        trace.some(([kind]) => kind === 'resolve'),
        false,
    );
});

test('暂停丢弃旧备源；新歌播放后旧取流结果也不能覆盖', async () => {
    const { player, media, clock, values, trace, PlayerState } = trackPlayer({
        provider: async ({ hash, musicItem }, clock) => {
            if (musicItem.id === '2')
                return { url: 'https://fixture.invalid/second', quality: 'high' };
            if (hash !== 'backup') return null;
            return clock.after(5_000, { url: 'https://fixture.invalid/old', quality: 'standard' });
        },
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    player.pause();
    assert.equal(values.get('playerState'), PlayerState.Paused);
    await first;
    const second = player.playIndex(1);
    await clock.advance(200);
    media.go();
    await second;
    await clock.advance(12_000);
    assert.equal(values.get('currentMusic').id, '2');
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.deepEqual(
        trace.filter(([kind]) => kind === 'assign'),
        [['assign', 'https://fixture.invalid/second']],
    );
});

test('所有来源都不能播时换源后跳过，连续三首失败停止；旧版偏好不再影响行为', async () => {
    for (const legacyPlayError of [undefined, 'pause', 'skip', 'retry_with_source']) {
        const { player, clock, values, trace, PlayerState } = trackPlayer({
            legacyPlayError,
            provider: async () => null,
        });
        await player.playIndex(0);
        await clock.advance(12_000);
        assert.equal(values.get('playerState'), PlayerState.Paused);
        assert.equal(player.consecutiveErrors, 3);
        assert.equal(trace.filter(([event]) => event === 'error-skip-next').length, 2);
        assert.equal(
            trace.some(([event, hash]) => event === 'resolve' && hash === 'backup'),
            true,
        );
    }
});

test('队列只有一首且所有来源失败时停止，不重复跳到自己', async () => {
    const { player, clock, values, trace, PlayerState } = trackPlayer({
        tracks: 1,
        provider: async () => null,
    });
    await player.playIndex(0);
    await clock.advance(12_000);
    assert.equal(values.get('playerState'), PlayerState.Paused);
    assert.equal(player.consecutiveErrors, 1);
    assert.equal(
        trace.some(([event, hash]) => event === 'resolve' && hash === 'backup'),
        true,
    );
    assert.equal(
        trace.some(([event]) => event === 'error-skip-next'),
        false,
    );
});

test('播放中故障会从原进度续播，切音质取流中的旧线路故障也不丢失', async () => {
    const { player, media, clock, values, trace, PlayerState } = trackPlayer({
        provider: async ({ hash, quality, signal }) => {
            if (hash === 'backup')
                return { url: 'https://fixture.invalid/backup', quality: 'standard' };
            if (quality === 'high') return { url: 'https://fixture.invalid/original', quality };
            signal.addEventListener('abort', () => trace.push(['quality-cancelled']), {
                once: true,
            });
            return clock.after(6_000, null);
        },
    });
    const started = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await started;
    media.emit('timeUpdate', { currentTime: 37, duration: 180 });
    const changingQuality = player.setQuality('super');
    await clock.advance(200);
    media.fail({ kind: 'media-error', code: 3 });
    await clock.advance(300);
    const cancelledQuality = await changingQuality;
    assert.equal(cancelledQuality.ok, false);
    assert.equal(cancelledQuality.reason, 'cancelled');
    assert.ok(trace.some(([event]) => event === 'quality-cancelled'));
    assert.deepEqual(
        trace.filter(([event]) => event === 'seek'),
        [['seek', 37]],
    );
    assert.equal(media.source.url, 'https://fixture.invalid/backup');
    media.go();
    await clock.advance(6_300);
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(values.get('currentMusic').id, '1');
    assert.equal(values.get('playbackSource').requestedQuality, 'high');
    assert.equal(values.get('playbackSource').resolvedQuality, 'standard');
});

test('仅本曲切换按断点接播，不改默认设置；下一首重新读取默认音质', async () => {
    const { player, media, clock, values, kv, trace, config } = trackPlayer({
        provider: async ({ quality, musicItem }) => ({
            url: `https://fixture.invalid/${musicItem.id}/${quality}`,
            quality,
        }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    media.emit('timeUpdate', { currentTime: 30, duration: 240 });

    const switchQuality = player.setQuality('super');
    await clock.advance(200);
    assert.ok(trace.some(([type, seconds]) => type === 'seek' && seconds === 30));
    media.go();
    assert.equal((await switchQuality).ok, true);
    assert.equal(values.get('trackQualityOverride'), 'super');
    assert.equal(values.get('playbackSource').resolvedQuality, 'super');
    assert.equal(config.get('playMusic.defaultQuality'), 'high');
    assert.equal(kv.has('player.currentQuality'), false);

    config.set('playMusic.defaultQuality', 'low');
    assert.match(media.source.url, /\/super$/);
    const next = player.playIndex(1);
    await clock.advance(300);
    media.go();
    await next;
    assert.match(media.source.url, /\/low$/);
    assert.equal(values.get('trackQualityOverride'), null);
    assert.equal(values.get('playbackSource').requestedQuality, 'low');
});

test('手动指定音质拿到其他档位时不替换正在播放的线路', async () => {
    const { player, media, clock, values, PlayerState } = trackPlayer({
        provider: async ({ quality }) => ({
            url: `https://fixture.invalid/${quality}`,
            quality: quality === 'super' ? 'low' : quality,
        }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    const original = media.source;
    const qualityResult = await player.setQuality('super');
    assert.equal(qualityResult.ok, false);
    assert.equal(qualityResult.reason, 'quality-unavailable');
    assert.equal(qualityResult.resolvedQuality, 'low');
    assert.equal(media.source, original);
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(values.get('trackQualityOverride'), null);
});

test('暂停时切换本曲音质不会自动出声，恢复后才公布线路', async () => {
    const { player, media, clock, values, PlayerState } = trackPlayer({
        provider: async ({ quality }) => ({ url: `https://fixture.invalid/${quality}`, quality }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    media.emit('timeUpdate', { currentTime: 27, duration: 180 });
    player.pause();

    assert.equal((await player.setQuality('low')).ok, true);
    assert.equal(values.get('playerState'), PlayerState.Paused);
    assert.equal(values.get('playbackSource'), null);
    assert.equal(media.go, null);

    player.resume();
    await clock.advance(200);
    media.go();
    await flush();
    assert.equal(values.get('playbackSource').requestedQuality, 'low');
    assert.equal(values.get('playbackSource').resolvedQuality, 'low');
});

test('同一模拟线路：默认自动预取下一首地址，把取流等待移到曲终前，不提前加载音频', async () => {
    const { player, media, clock, trace, history } = trackPlayer({
        provider: ({ quality, musicItem }) => {
            const source = { url: `https://fixture.invalid/${musicItem.id}`, quality };
            return musicItem.id === '2' ? clock.after(600, source) : Promise.resolve(source);
        },
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;

    media.emit('timeUpdate', { currentTime: 115, duration: 120 });
    await clock.advance(800);
    assert.equal(trace.filter(([event, , id]) => event === 'resolve' && id === '2').length, 1);
    assert.match(media.source.url, /\/1$/);
    assert.deepEqual(history, ['1']);

    await clock.advance(1_000);
    media.emit('ended');
    await clock.advance(1_100);
    media.go();
    await flush();
    const [, settled] = trace.find(
        ([event, details]) => event === 'track-playing' && details.autoAdvanceMs !== undefined,
    );
    assert.equal(settled.prefetchedAddress, true);
    assert.equal(settled.autoAdvanceMs, 100);
    assert.equal(trace.filter(([event, , id]) => event === 'resolve' && id === '2').length, 1);
    assert.deepEqual(history, ['1', '2']);
});

test('暂停取消正在预取的地址，迟到结果不会覆盖手动选择', async () => {
    let cancelled = false;
    const { player, media, clock, history, trace } = trackPlayer({
        tracks: 3,
        provider: ({ quality, musicItem, signal }) => {
            const source = { url: `https://fixture.invalid/${musicItem.id}`, quality };
            if (musicItem.id !== '2') return Promise.resolve(source);
            signal.addEventListener(
                'abort',
                () => {
                    cancelled = true;
                },
                { once: true },
            );
            return clock.after(2_000, source);
        },
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    media.emit('timeUpdate', { currentTime: 115, duration: 120 });
    await clock.advance(200);
    assert.ok(trace.some(([event, , id]) => event === 'resolve' && id === '2'));
    player.pause();
    assert.equal(cancelled, true);
    const next = player.playIndex(2);
    await clock.advance(300);
    media.go();
    await next;
    await clock.advance(2_500);
    assert.match(media.source.url, /\/3$/);
    assert.deepEqual(history, ['1', '3']);
});

test('提前整首预加载：起播 3 秒后预下载 Blob 并在自然切歌时直接复用本地 Blob URL', async () => {
    const revoked = [];
    const created = [];
    const fakeBytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
    const fakeUrl = {
        createObjectURL: () => {
            const blobUrl = `blob:test/${created.length + 1}`;
            created.push(blobUrl);
            return blobUrl;
        },
        revokeObjectURL: (url) => revoked.push(url),
    };
    const fakeFetch = async (url) => {
        assert.match(String(url), /^https:\/\/fixture\.invalid\/2$/);
        return {
            ok: true,
            headers: new Headers({
                'content-type': 'audio/mpeg',
                'content-length': String(fakeBytes.byteLength),
            }),
            body: {
                getReader() {
                    let sent = false;
                    return {
                        async read() {
                            if (sent) return { done: true, value: undefined };
                            sent = true;
                            return { done: false, value: fakeBytes };
                        },
                        async cancel() {},
                    };
                },
            },
        };
    };
    const { player, media, clock, trace } = trackPlayer({
        tracks: 2,
        globals: { fetch: fakeFetch, URL: fakeUrl, Blob, Uint8Array, Headers },
        provider: ({ quality, musicItem }) =>
            Promise.resolve({ url: `https://fixture.invalid/${musicItem.id}`, quality }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;

    // 播放满 3 秒即触发下一首预加载（不用等到曲终前 8 秒）
    media.emit('timeUpdate', { currentTime: 3, duration: 240 });
    await flush();
    await clock.advance(150);
    await flush();
    assert.equal(created.length, 1);

    // 即使当前歌曲又播放了超过 2 分钟，已预加载完成的 Blob 也不会过期
    await clock.advance(150_150);
    media.emit('ended');
    await clock.advance(150_250);
    media.go();
    await flush();
    assert.equal(media.source.url, created[0]);
    assert.equal(trace.filter(([event, , id]) => event === 'resolve' && id === '2').length, 1);
    assert.equal(revoked.length, 0);

    // 释放当前音源后应立即回收 Blob URL，避免内存泄漏
    media.source.releaseLocalCache?.();
    assert.deepEqual(revoked, [created[0]]);
});

test('队列筛选保留实际下标、顺序与重复曲目', () => {
    const { filterQueueEntries } = loadModules(virtualClock())(`${trackRoot}/queueSearch.ts`);
    const repeated = { id: '1', platform: 'tx', title: 'Ａ Letter', artist: 'Artist' };
    const queue = [
        { id: '1', platform: 'wy', title: '另一首', artist: 'Artist' },
        repeated,
        { ...repeated, artist: 'Someone else' },
        repeated,
    ];
    assert.deepEqual(
        Array.from(filterQueueEntries(queue, 'letter ａｒｔｉｓｔ'), ({ index }) => index),
        [1, 3],
    );
    assert.deepEqual(
        Array.from(filterQueueEntries(queue, '   '), ({ index }) => index),
        [0, 1, 2, 3],
    );
    assert.equal(filterQueueEntries(queue, '不匹配').length, 0);
});

test('音频规格只根据有效文件头展示，MP3 不推断位深', () => {
    const { parseAudioStreamSpec } = loadModules(virtualClock())(`${trackRoot}/streamSpec.ts`);
    const flac = new Uint8Array(42);
    flac.set(Buffer.from('fLaC'));
    flac[7] = 34;
    flac.set([0x17, 0x70, 0x03, 0x70], 18);
    const lossless = parseAudioStreamSpec(flac);
    assert.equal(lossless.format, 'FLAC');
    assert.equal(lossless.sampleRate, 96_000);
    assert.equal(lossless.bitDepth, 24);
    assert.equal(parseAudioStreamSpec(flac.subarray(0, 21)), null);

    const wav = Buffer.alloc(36);
    wav.write('RIFF', 0);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt32LE(48_000, 24);
    wav.writeUInt16LE(16, 34);
    assert.equal(parseAudioStreamSpec(wav).sampleRate, 48_000);
    assert.equal(parseAudioStreamSpec(wav).bitDepth, 16);

    const mp3 = new Uint8Array(421);
    mp3.set([0xff, 0xfb, 0x90, 0x64]);
    mp3.set([0xff, 0xfb, 0x90, 0x64], 417);
    const compressed = parseAudioStreamSpec(mp3);
    assert.equal(compressed.format, 'MP3');
    assert.equal(compressed.sampleRate, 44_100);
    assert.equal(compressed.bitDepth, undefined);
    assert.equal(parseAudioStreamSpec(mp3.subarray(0, 100)), null);
});

test('音频规格探测只取头部 Range，服务端不支持分段时不读正文', async () => {
    const { probeAudioStreamSpec } = loadModules(virtualClock())(`${trackRoot}/streamSpec.ts`);
    let request;
    let bodyOpened = false;
    const result = await probeAudioStreamSpec(
        'https://fixture.invalid/audio',
        new AbortController().signal,
        async (_url, options) => {
            request = options;
            return {
                status: 200,
                body: {
                    getReader() {
                        bodyOpened = true;
                    },
                },
            };
        },
    );
    assert.equal(result, null);
    assert.equal(request.headers.Range, 'bytes=0-2047');
    assert.equal(request.signal.aborted, true);
    assert.equal(bodyOpened, false);
});

test('暂停恢复和单曲循环复用同一地址，各自等待进度确认', async () => {
    const { player, media, clock, values, trace, PlayerState } = trackPlayer({
        tracks: 1,
        provider: async () => ({ url: 'https://fixture.invalid/music', quality: 'high' }),
    });
    const first = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await first;
    media.emit('timeUpdate', { currentTime: 37, duration: 180 });
    player.pause();
    player.resume();
    await clock.advance(200);
    assert.equal(values.get('playerState'), PlayerState.Buffering);
    assert.equal(values.get('progress').currentTime, 37);
    media.go();
    await flush();
    values.set('repeatMode', 'loop');
    media.change(PlayerState.Paused);
    media.emit('ended');
    await clock.advance(300);
    assert.equal(values.get('playerState'), PlayerState.Buffering);
    assert.deepEqual(
        trace.filter(([event]) => event === 'seek'),
        [['seek', 0]],
    );
    media.go();
    await flush();
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(trace.filter(([event]) => event === 'resolve').length, 1);
});

test('默认输出不访问设备枚举，指定设备时只挂载一次监听，切回默认时移除', () => {
    const listeners = new Set();
    const events = [];
    let deviceAccesses = 0;
    const mediaDevices = {
        addEventListener(type, handler) {
            assert.equal(type, 'devicechange');
            listeners.add(handler);
            events.push(['add', handler]);
        },
        removeEventListener(type, handler) {
            assert.equal(type, 'devicechange');
            listeners.delete(handler);
            events.push(['remove', handler]);
        },
    };
    const navigator = {
        get mediaDevices() {
            deviceAccesses++;
            return mediaDevices;
        },
    };
    const { player, config } = trackPlayer({ globals: { navigator } });
    player.syncDeviceChangeListener();
    config.set('playMusic.audioOutputDevice', { deviceId: 'default' });
    player.syncDeviceChangeListener();
    assert.equal(deviceAccesses, 0);

    config.set('playMusic.audioOutputDevice', { deviceId: 'speaker-a' });
    player.syncDeviceChangeListener();
    player.syncDeviceChangeListener();
    config.set('playMusic.audioOutputDevice', { deviceId: 'speaker-b' });
    player.syncDeviceChangeListener();
    assert.equal(deviceAccesses, 1);
    assert.equal(listeners.size, 1);

    config.set('playMusic.audioOutputDevice', { deviceId: 'default' });
    player.syncDeviceChangeListener();
    assert.equal(listeners.size, 0);
    assert.deepEqual(
        events.map(([type]) => type),
        ['add', 'remove'],
    );
    assert.equal(events[0][1], events[1][1]);
    assert.equal(player.deviceChangeHandler, null);
});

test('宿主没有设备枚举能力时不保留虚假的监听句柄', () => {
    const { player, config } = trackPlayer({ globals: { navigator: {} } });
    config.set('playMusic.audioOutputDevice', { deviceId: 'speaker-a' });
    player.syncDeviceChangeListener();
    assert.equal(player.deviceChangeHandler, null);
});

for (const behavior of ['play', 'pause']) {
    test(`指定设备断开后回落默认输出，按 ${behavior} 设置决定是否暂停`, async () => {
        const { player, media, clock, config } = trackPlayer({
            globals: { navigator: { mediaDevices: { enumerateDevices: async () => [] } } },
        });
        const outputs = [];
        let pauses = 0;
        media.setSinkId = async (deviceId) => outputs.push(deviceId);
        player.pause = () => pauses++;
        config.set('playMusic.audioOutputDevice', { deviceId: 'speaker-a' });
        config.set('playMusic.whenDeviceRemoved', behavior);
        const pending = player.handleDeviceChange();
        await clock.advance(100);
        await pending;
        assert.deepEqual(outputs, ['']);
        assert.equal(pauses, behavior === 'pause' ? 1 : 0);
    });
}

test('设备枚举期间切换输出，旧设备的迟到结果不能重置新输出或暂停', async () => {
    let resolveDevices;
    const enumeration = new Promise((resolve) => {
        resolveDevices = resolve;
    });
    const { player, media, clock, config } = trackPlayer({
        globals: { navigator: { mediaDevices: { enumerateDevices: () => enumeration } } },
    });
    const outputs = [];
    let pauses = 0;
    media.setSinkId = async (deviceId) => outputs.push(deviceId);
    player.pause = () => pauses++;
    config.set('playMusic.audioOutputDevice', { deviceId: 'speaker-a' });
    config.set('playMusic.whenDeviceRemoved', 'pause');
    const pending = player.handleDeviceChange();
    await clock.advance(100);
    config.set('playMusic.audioOutputDevice', { deviceId: 'speaker-b' });
    resolveDevices([]);
    await pending;
    assert.deepEqual(outputs, []);
    assert.equal(pauses, 0);
});

test('指定输出仍存在时不重置设备或暂停', async () => {
    const { player, media, clock, config } = trackPlayer({
        globals: {
            navigator: {
                mediaDevices: {
                    enumerateDevices: async () => [{ kind: 'audiooutput', deviceId: 'speaker-a' }],
                },
            },
        },
    });
    const outputs = [];
    let pauses = 0;
    media.setSinkId = async (deviceId) => outputs.push(deviceId);
    player.pause = () => pauses++;
    config.set('playMusic.audioOutputDevice', { deviceId: 'speaker-a' });
    config.set('playMusic.whenDeviceRemoved', 'pause');
    const pending = player.handleDeviceChange();
    await clock.advance(100);
    await pending;
    assert.deepEqual(outputs, []);
    assert.equal(pauses, 0);
});

test('加载播放任务进行中切换返回 busy 且不改动当前线路', async () => {
    const { player, media, clock } = trackPlayer({
        provider: async () => ({ url: 'https://fixture.invalid/original', quality: 'high' }),
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    const qualityBusy = await player.setQuality('low');
    assert.equal(qualityBusy.ok, false);
    assert.equal(qualityBusy.reason, 'busy');
    const sourceBusy = await player.setPlaybackSource('backup');
    assert.equal(sourceBusy.ok, false);
    assert.equal(sourceBusy.reason, 'busy');
    media.go();
    await playing;
});

test('切换音质取流失败时返回脱敏失败原因并保留原线路', async () => {
    let calls = 0;
    const { player, media, clock, values, PlayerState } = trackPlayer({
        provider: async () => {
            calls++;
            if (calls === 1) return { url: 'https://fixture.invalid/original', quality: 'high' };
            throw new Error('http 503');
        },
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await playing;
    const original = media.source;
    const result = await player.setQuality('super');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'resolve-failed');
    assert.equal(result.failure?.code, 'http-status');
    assert.equal(result.failure?.status, 503);
    assert.equal(media.source, original);
    assert.equal(values.get('playerState'), PlayerState.Playing);
});

test('切换音质起播失败时回滚原线路并返回结构化结果', async () => {
    const { player, media, clock, values, PlayerState } = trackPlayer({
        provider: async ({ quality }) => ({
            url: `https://fixture.invalid/${quality}`,
            quality,
        }),
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await playing;
    const originalSource = media.source;
    const originalPlayUntilProgress = media.playUntilProgress.bind(media);
    let failNext = true;
    media.playUntilProgress = (signal) => {
        if (failNext) {
            failNext = false;
            return Promise.reject(new Error('http 503'));
        }
        return originalPlayUntilProgress(signal);
    };
    const switching = player.setQuality('super');
    await clock.advance(200);
    // 回滚重载原线路后重新等待进度确认。
    media.go();
    const result = await switching;
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'start-failed');
    assert.equal(result.rollback, 'restored');
    assert.equal(result.resolvedQuality, 'high');
    assert.equal(values.get('playerState'), PlayerState.Playing);
    assert.equal(values.get('playbackSource').resolvedQuality, 'high');
    assert.equal(media.source.url, originalSource.url);
});

test('切换音质起播失败且原线路也无法恢复时暂停并返回 rollback-failed', async () => {
    const { player, media, clock, values, PlayerState } = trackPlayer({
        provider: async ({ quality }) => ({
            url: `https://fixture.invalid/${quality}`,
            quality,
        }),
    });
    const playing = player.playIndex(0);
    await clock.advance(100);
    media.go();
    await playing;
    media.playUntilProgress = () => Promise.reject(new Error('http 503'));
    const switching = player.setQuality('super');
    await clock.advance(200);
    const result = await switching;
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'rollback-failed');
    assert.equal(result.rollback, 'paused');
    assert.equal(values.get('playerState'), PlayerState.Paused);
    assert.equal(values.get('playbackSource'), null);
});

test('自动换源沿用用户请求音质，实际降档时提示并记录请求/实际音质', async () => {
    const seen = [];
    const { player, media, clock, values, trace, config } = trackPlayer({
        backupPlatform: 'kg',
        provider: async (params) => {
            seen.push({ hash: params.hash, quality: params.quality });
            if (params.hash === 'primary') return null;
            return { url: 'https://fixture.invalid/backup', quality: 'standard' };
        },
    });
    config.set('playMusic.defaultQuality', 'super');
    const playing = player.playIndex(0);
    await clock.advance(100);
    const backupCall = seen.find((call) => call.hash === 'backup');
    assert.equal(backupCall?.quality, 'super');
    media.go();
    await playing;
    assert.equal(values.get('playbackSource').requestedQuality, 'super');
    assert.equal(values.get('playbackSource').resolvedQuality, 'standard');
    const fallbackToast = trace.find(
        ([kind, key]) => kind === 'toast' && key === 'playback.source_fallback_toast',
    );
    assert.ok(fallbackToast);
    assert.equal(fallbackToast[2], 'playback.source_quality_downgraded');
});
