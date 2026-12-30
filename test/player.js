#!/usr/bin/env node
/* Playback engine resolution from the Settings pref: Auto, AVPlay or HTML5,
   with and without Samsung's webapis.avplay. No browser or dependencies:
     node test/player.js */
'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var ROOT = path.resolve(__dirname, '..');
var CODE = fs.readFileSync(path.join(ROOT, 'js/player.js'), 'utf8');
var passed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ok   ' + name);
    } catch (e) {
        console.error('  FAIL ' + name + '\n       ' + (e && e.message));
        process.exitCode = 1;
    }
}

function boot(hasAvplay, prefs, avplay) {
    prefs = prefs || {};
    var win = {
        Store: {
            pref: function (key, fallback) { return prefs[key] === undefined ? fallback : prefs[key]; },
            setPref: function (key, value) { prefs[key] = value; }
        },
        U: {
            emitter: function (obj) { return obj; }
        },
        console: console
    };
    if (hasAvplay) win.webapis = { avplay: avplay || {} };
    win.window = win;
    vm.runInNewContext(CODE, win, { filename: 'js/player.js' });
    return { Player: win.Player, prefs: prefs };
}

/* A decoder and clock the test drives: plays in real time unless told not to. */
function decoder(startMs, bitrate) {
    var now = 1e6, pos = 0, timers = [], ids = 0, listener, events = [], on = true, seeks = [];
    var list = function () { return { classList: { add: function () {}, remove: function () {} } }; };
    var FakeDate = function () {};
    FakeDate.now = function () { return now; };
    var win = {
        console: console, Date: FakeDate,
        setInterval: function (f, ms) { timers.push({ id: ++ids, f: f, ms: ms, at: now + ms }); return ids; },
        clearInterval: function (id) { timers = timers.filter(function (t) { return t.id !== id; }); },
        setTimeout: function () { return 0; }, clearTimeout: function () {},
        document: { body: list(), documentElement: list() },
        Store: { pref: function (k, fallback) { return fallback; } },
        webapis: { avplay: {
            open: function () {}, setDisplayRect: function () {}, setDisplayMethod: function () {},
            setListener: function (l) { listener = l; }, prepareAsync: function (ok) { ok(); },
            getDuration: function () { return 7200000; }, getCurrentTime: function () { return pos; },
            seekTo: function (ms) { seeks.push(ms); pos = ms; }, play: function () {}, stop: function () {}, close: function () {}
        } }
    };
    win.window = win;
    vm.createContext(win);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/util.js'), 'utf8'), win);
    win.U.$ = list;
    vm.runInContext(CODE, win);
    win.Player.on('stalled', function () { events.push('stalled'); });
    win.Player.open({ url: 'x', startMs: startMs, mediaSource: { Bitrate: bitrate } });
    return {
        Player: win.Player, events: events, seeks: seeks,
        freeze: function () { on = false; },
        thaw: function () { on = true; },
        run: function (ms) {
            for (var end = now + ms; now < end;) {
                now += 500;
                if (on) { pos += 500; listener.oncurrentplaytime(pos); }
                timers.slice().forEach(function (t) { if (now >= t.at) { t.at += t.ms; t.f(); } });
            }
        }
    };
}

[500, 1500, 4000, 10000].forEach(function (after) {
    test('rewinding ' + after / 1000 + ' s after a resume is not a dead stream', function () {
        var d = decoder(3600000, 10640000);
        d.run(after);
        d.Player.seekTo(d.Player.getPosition() - 60000);
        d.run(60000);
        assert.deepStrictEqual(d.events, []);
    });
});

test('a stream that never shows a picture is still reported', function () {
    var d = decoder(3600000, 10640000);
    d.freeze();
    d.run(60000);
    assert.deepStrictEqual(d.events, ['stalled']);
});

/* The first picture comes after `wait` ms; then the film plays. */
function slowStart(startMs, wait) {
    var d = decoder(startMs, 9200000);
    d.freeze();
    d.run(wait);
    d.thaw();
    d.run(10000);
    return d.events;
}

test('a resume may take longer to load than a start from the beginning', function () {
    assert.deepStrictEqual(slowStart(683000, 30000), [], 'resume');
    assert.deepStrictEqual(slowStart(0, 30000), ['stalled'], 'from the beginning');
});

test('a resume that never shows a picture is reported after its longer wait', function () {
    assert.deepStrictEqual(slowStart(683000, 44000), ['stalled']);
});

test('seeking ahead does not count as playing', function () {
    var d = decoder(0, 10640000);
    d.freeze();
    d.Player.seekTo(600000);
    d.run(60000);
    assert.deepStrictEqual(d.events, ['stalled']);
});

test('a seek past the end is clamped to the duration', function () {
    var d = decoder(0, 10640000);
    d.run(500);
    d.Player.seekTo(999999999);
    assert.strictEqual(d.Player.getPosition(), 7200000);
    assert.strictEqual(d.seeks[d.seeks.length - 1], 7200000);
});

/* A minimal AVPlay for the direct-play start and seek behaviour. */
function avplayHarness(opts) {
    opts = opts || {};
    var calls = [], pos = 0, prepared = false, preTarget = 0, listener;
    var list = function () { return { classList: { add: function () {}, remove: function () {} } }; };
    var av = {
        open: function () { calls.push(['open']); },
        setDisplayRect: function () {},
        setDisplayMethod: function () {},
        setListener: function (value) { listener = value; },
        setBufferingParam: function (group, key, value) { calls.push(['buffering', group, key, value]); },
        seekTo: function (ms, ok, err) {
            calls.push([prepared ? 'seek' : 'preseek', ms]);
            if (!prepared) {
                if (opts.refuse === 'throw') throw { name: 'InvalidStateError' };
                if (opts.refuse === 'error') {
                    if (err) err({ name: 'PLAYER_ERROR_INVALID_STATE' });
                    return;
                }
                preTarget = ms;
                if (ok) ok();
                return;
            }
            pos = ms;
            if (ok) ok();
        },
        prepareAsync: function (ok) {
            calls.push(['prepare']);
            prepared = true;
            if (opts.taken) pos = preTarget + 40;
            else if (opts.preparedAt !== undefined) pos = opts.preparedAt;
            else pos = 0;
            ok();
        },
        getDuration: function () { return 7200000; },
        getCurrentTime: function () { return pos; },
        play: function () {
            calls.push(['play']);
            if (opts.syncEvents) listener.onevent('PLAYING');
        },
        pause: function () {
            calls.push(['pause']);
            if (opts.syncEvents) listener.onevent('PAUSED');
        },
        stop: function () {},
        close: function () {}
    };
    var win = {
        console: console,
        setInterval: function () { return 1; },
        clearInterval: function () {},
        setTimeout: function () { return 1; },
        clearTimeout: function () {},
        document: { body: list(), documentElement: list() },
        Store: { pref: function (key, fallback) { return fallback; } },
        webapis: { avplay: av }
    };
    win.window = win;
    vm.createContext(win);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/util.js'), 'utf8'), win);
    win.U.$ = function () { return null; };
    vm.runInContext(CODE, win);
    return { Player: win.Player, calls: calls };
}

test('AVPlay pause and resume events expose the new playback state', function () {
    [false, true].forEach(function (syncEvents) {
        var h = avplayHarness({ syncEvents: syncEvents }), events = [];
        h.Player.on('paused', function () { events.push(['paused', h.Player.isPaused()]); });
        h.Player.on('playing', function () { events.push(['playing', h.Player.isPaused()]); });
        h.Player.open({ url: 'x' });
        h.Player.pause();
        h.Player.resume();
        assert.strictEqual(JSON.stringify(events), JSON.stringify([
            ['playing', false], ['paused', true], ['playing', false]
        ]));
    });
});

test('a direct-play resume tells AVPlay the place before prepare and uses a 4 s refill', function () {
    var h = avplayHarness({ taken: true });
    h.Player.open({ url: 'x', startMs: 600000, directPlay: true, keyframes: [594000, 600000] });
    assert.strictEqual(JSON.stringify(h.calls), JSON.stringify([
        ['open'],
        ['buffering', 'PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 4],
        ['preseek', 599960],
        ['prepare'],
        ['play']
    ]));
    assert.strictEqual(h.Player.getPosition(), 600000);
});

test('a resume AVPlay ignored falls back to a seek after prepare', function () {
    var h = avplayHarness({ taken: false });
    h.Player.open({ url: 'x', startMs: 600000, directPlay: true, keyframes: [594000, 600000] });
    assert.strictEqual(JSON.stringify(h.calls), JSON.stringify([
        ['open'],
        ['buffering', 'PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 4],
        ['preseek', 599960],
        ['prepare'],
        ['seek', 600000],
        ['play']
    ]));
});

test('a refused pre-prepare seek falls back and a stream keeps the old path', function () {
    var refused = avplayHarness({ refuse: 'error' });
    refused.Player.open({ url: 'x', startMs: 600000, directPlay: true });
    assert.ok(JSON.stringify(refused.calls).indexOf('["seek",600000]') !== -1);

    var stream = avplayHarness({});
    stream.Player.open({ url: 'x', startMs: 600000, directPlay: false });
    assert.strictEqual(JSON.stringify(stream.calls), JSON.stringify([
        ['open'], ['prepare'], ['seek', 600000], ['play']
    ]));
});

test('manual seeks snap to the nearest keyframe only when asked', function () {
    var h = avplayHarness({});
    h.Player.open({ url: 'x', startMs: 0, directPlay: true, keyframes: [0, 10000, 20000] });
    h.Player.seekTo(12500, true);
    assert.strictEqual(h.Player.getPosition(), 10000);
    h.Player.seekTo(12500, false);
    assert.strictEqual(h.Player.getPosition(), 12500);
});

test('a TV with AVPlay defaults to AVPlay under Auto', function () {
    var app = boot(true, {});
    assert.strictEqual(app.Player.hasAvplay, true);
    assert.strictEqual(app.Player.mode, 'avplay');
    assert.strictEqual(app.Player.engine(), 'AVPlay (hardware)');
});

test('Auto uses HTML5 in a browser without AVPlay', function () {
    var app = boot(false, {});
    assert.strictEqual(app.Player.hasAvplay, false);
    assert.strictEqual(app.Player.mode, 'html5');
    assert.strictEqual(app.Player.engine(), 'HTML5 <video>');
});

test('the explicit HTML5 choice wins on a TV and keeps hasAvplay for the settings', function () {
    var app = boot(true, { engine: 'html5' });
    assert.strictEqual(app.Player.mode, 'html5');
    assert.strictEqual(app.Player.engine(), 'HTML5 <video>');
    assert.strictEqual(app.Player.hasAvplay, true, 'AVPlay is still offered as a choice');
});

test('the explicit AVPlay choice is used when the TV has AVPlay', function () {
    var app = boot(true, { engine: 'avplay' });
    assert.strictEqual(app.Player.mode, 'avplay');
    assert.strictEqual(app.Player.engine(), 'AVPlay (hardware)');
});

test('asking for AVPlay where it does not exist falls back to HTML5', function () {
    var app = boot(false, { engine: 'avplay' });
    assert.strictEqual(app.Player.mode, 'html5');
    assert.strictEqual(app.Player.engine(), 'HTML5 <video>');
});

test('an unknown or absent pref behaves like Auto', function () {
    [undefined, 'bogus', null].forEach(function (value) {
        var app = boot(true, { engine: value });
        assert.strictEqual(app.Player.mode, 'avplay', String(value));
        var plain = boot(false, { engine: value });
        assert.strictEqual(plain.Player.mode, 'html5', String(value));
    });
});

test('changing the pref takes effect without reloading', function () {
    var app = boot(true, {});
    assert.strictEqual(app.Player.mode, 'avplay');
    app.prefs.engine = 'html5';
    assert.strictEqual(app.Player.mode, 'html5');
    app.prefs.engine = 'avplay';
    assert.strictEqual(app.Player.mode, 'avplay');
});

test('picture Fill stretches AVPlay full screen and Original restores letterbox', function () {
    var calls = [];
    var app = boot(true, {}, { setDisplayMethod: function (mode) { calls.push(mode); } });
    assert.strictEqual(app.Player.setPictureMode('fill'), 'fill');
    assert.strictEqual(app.prefs.pictureMode, 'fill');
    assert.deepStrictEqual(calls, ['PLAYER_DISPLAY_MODE_FULL_SCREEN']);
    assert.strictEqual(app.Player.setPictureMode('original'), 'original');
    assert.strictEqual(app.prefs.pictureMode, 'original');
    assert.deepStrictEqual(calls,
        ['PLAYER_DISPLAY_MODE_FULL_SCREEN', 'PLAYER_DISPLAY_MODE_LETTER_BOX']);
});

test('picture mode defaults to Original and tolerates firmware without setDisplayMethod', function () {
    var app = boot(true, {});
    assert.strictEqual(app.Player.setPictureMode('fill'), 'fill');
    assert.strictEqual(app.Player.setPictureMode('nonsense'), 'original');
    assert.strictEqual(app.prefs.pictureMode, 'original');
});

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
