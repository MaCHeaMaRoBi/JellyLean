#!/usr/bin/env node
/* Parametric equalizer logic: config cleaning, limits, stepping, labels,
   node Q conversion, presets and whether the engine can be processed.
   No browser or dependencies:
     node test/eq.js */
'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var ROOT = path.resolve(__dirname, '..');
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

function boot(withAudio, playerMode) {
    var prefs = {};
    var win = {
        Store: {
            pref: function (key, fallback) { return prefs[key] === undefined ? fallback : prefs[key]; },
            setPref: function (key, value) { prefs[key] = value; }
        },
        Player: { mode: playerMode || 'html5' },
        console: console
    };
    if (withAudio) win.AudioContext = function FakeAudioContext() {};
    win.window = win;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/eq.js'), 'utf8'), win,
        { filename: 'js/eq.js' });
    return { Eq: win.Eq, prefs: prefs, win: win };
}

function json(value) { return JSON.stringify(value); }

console.log('equalizer config');

test('defaults are off, zero preamp and no bands', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.strictEqual(json(Eq.config()), json({ enabled: false, preamp: 0, bands: [] }));
});

test('stored values are clamped and unknown types become Peak', function () {
    var app = boot(true, 'html5');
    app.prefs.eq = {
        enabled: true,
        preamp: 99,
        bands: [
            { type: 'bogus', freq: 5, gain: 99, q: 0 },
            { type: 'highshelf', freq: 50000, gain: -99, q: 100 }
        ]
    };
    var cfg = app.Eq.config();
    assert.strictEqual(cfg.enabled, true);
    assert.strictEqual(cfg.preamp, 12);
    assert.strictEqual(json(cfg.bands[0]),
        json({ type: 'peaking', freq: 20, gain: 24, q: 0.1 }));
    assert.strictEqual(json(cfg.bands[1]),
        json({ type: 'highshelf', freq: 20000, gain: -24, q: 30 }));
});

test('a non-object or non-array config falls back safely', function () {
    var app = boot(true, 'html5');
    app.prefs.eq = 'garbage';
    assert.strictEqual(json(app.Eq.config()), json({ enabled: false, preamp: 0, bands: [] }));
    app.prefs.eq = { enabled: true, bands: 'nope' };
    assert.strictEqual(json(app.Eq.config()), json({ enabled: true, preamp: 0, bands: [] }));
});

test('setters persist and clamp, add/remove address the right band', function () {
    var app = boot(true, 'html5');
    var Eq = app.Eq;
    Eq.setEnabled(true);
    assert.strictEqual(Eq.config().enabled, true);
    assert.strictEqual(Eq.setPreamp(50), 12);
    assert.strictEqual(Eq.config().preamp, 12);
    assert.strictEqual(Eq.setPreamp(-50), -24);
    assert.strictEqual(Eq.setPreamp(2), 2);

    var index = Eq.addBand();
    assert.strictEqual(index, 0);
    assert.strictEqual(json(Eq.config().bands[0]), json({ type: 'peaking', freq: 1000, gain: 0, q: 1 }));
    var changed = Eq.setBand(0, 'freq', 1234);
    assert.strictEqual(changed.freq, 1234);
    assert.strictEqual(Eq.setBand(5, 'gain', 3), null, 'a missing band is a no-op');
    Eq.setBand(0, 'gain', 99);
    assert.strictEqual(Eq.config().bands[0].gain, 24, 'setBand returns the stored value');

    Eq.addBand();
    Eq.removeBand(0);
    assert.strictEqual(Eq.config().bands.length, 1);
    Eq.removeBand(0);
    assert.strictEqual(Eq.config().bands.length, 0);

    Eq.reset();
    assert.strictEqual(json(Eq.config()), json({ enabled: true, preamp: 0, bands: [] }),
        'reset keeps the on/off switch but clears preamp and bands');
});

console.log('stepping');

test('frequency steps by the band it is in, and clamps at the ends', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.strictEqual(Eq.stepFreq(440, 1, 1), 445);
    assert.strictEqual(Eq.stepFreq(440, -1, 1), 435);
    assert.strictEqual(Eq.stepFreq(100, 1, 1), 105);
    assert.strictEqual(Eq.stepFreq(100, -1, 1), 99, 'stepping below 100 Hz uses 1 Hz units');
    assert.strictEqual(Eq.stepFreq(1000, 1, 1), 1050);
    assert.strictEqual(Eq.stepFreq(1000, -1, 1), 995);
    assert.strictEqual(Eq.stepFreq(10000, 1, 1), 10100);
    assert.strictEqual(Eq.stepFreq(10000, -1, 1), 9950);
    assert.strictEqual(Eq.stepFreq(440, 1, 5), 465, 'speed multiplies the step');
    assert.strictEqual(Eq.stepFreq(20, -1, 10), 20);
    assert.strictEqual(Eq.stepFreq(20000, 1, 10), 20000);
});

test('gain steps in half dB, preamp has its own ceiling', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.strictEqual(Eq.stepGain(0, 1, 1, Eq.LIMITS.gain), 0.5);
    assert.strictEqual(Eq.stepGain(0, -1, 1, Eq.LIMITS.gain), -0.5);
    assert.strictEqual(Eq.stepGain(0, 1, 5, Eq.LIMITS.gain), 2.5);
    assert.strictEqual(Eq.stepGain(24, 1, 1, Eq.LIMITS.gain), 24);
    assert.strictEqual(Eq.stepGain(-24, -1, 1, Eq.LIMITS.gain), -24);
    assert.strictEqual(Eq.stepGain(12, 1, 1, Eq.LIMITS.preamp), 12);
    assert.strictEqual(Eq.stepGain(-24, -1, 1, Eq.LIMITS.preamp), -24);
});

test('Q steps finely at the bottom and clamps', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.strictEqual(Eq.stepQ(1, 1, 1), 1.1);
    assert.strictEqual(Eq.stepQ(1, -1, 1), 0.95);
    assert.strictEqual(Eq.stepQ(0.1, -1, 1), 0.1);
    assert.strictEqual(Eq.stepQ(5, 1, 1), 5.5);
    assert.strictEqual(Eq.stepQ(5, -1, 1), 4.9);
    assert.strictEqual(Eq.stepQ(30, 1, 5), 30);
});

console.log('labels and node Q');

test('frequency, gain and Q labels read naturally at TV distance', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.strictEqual(Eq.hzLabel(20), '20 Hz');
    assert.strictEqual(Eq.hzLabel(440), '440 Hz');
    assert.strictEqual(Eq.hzLabel(1000), '1 kHz');
    assert.strictEqual(Eq.hzLabel(1200), '1.2 kHz');
    assert.strictEqual(Eq.hzLabel(19500), '19.5 kHz');
    assert.strictEqual(Eq.dbLabel(0), '0 dB');
    assert.strictEqual(Eq.dbLabel(3), '+3 dB');
    assert.strictEqual(Eq.dbLabel(3.5), '+3.5 dB');
    assert.strictEqual(Eq.dbLabel(-1.5), '\u22121.5 dB');
    assert.strictEqual(Eq.qLabel(1), 'Q 1.00');
    assert.strictEqual(Eq.qLabel(0.1), 'Q 0.10');
});

test('band summaries include only the fields a type uses', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.strictEqual(Eq.bandSummary({ type: 'peaking', freq: 1000, gain: 3, q: 1 }),
        'Peak \u00b7 1 kHz \u00b7 +3 dB \u00b7 Q 1.00');
    assert.strictEqual(Eq.bandSummary({ type: 'lowshelf', freq: 100, gain: 6, q: 1 }),
        'Low shelf \u00b7 100 Hz \u00b7 +6 dB');
    assert.strictEqual(Eq.bandSummary({ type: 'notch', freq: 500, gain: 0, q: 4 }),
        'Notch \u00b7 500 Hz \u00b7 Q 4.00');
});

test('pass filters convert the Q factor to the dB Web Audio expects', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.ok(Math.abs(Eq.nodeQ({ type: 'lowpass', q: 10 }) - 20) < 1e-9);
    assert.ok(Math.abs(Eq.nodeQ({ type: 'highpass', q: 1 }) - 0) < 1e-9);
    assert.strictEqual(Eq.nodeQ({ type: 'peaking', q: 2.5 }), 2.5);
    assert.strictEqual(Eq.nodeQ({ type: 'lowshelf', q: 0.7 }), 0.7);
});

console.log('presets');

test('every preset is in range and round-trips through presetOf', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.ok(Eq.PRESETS.length >= 5, 'flat, bass, voice, clarity and night');
    Eq.PRESETS.forEach(function (p) {
        assert.ok(p.preamp >= Eq.LIMITS.preamp.min && p.preamp <= Eq.LIMITS.preamp.max, p.id + ' preamp');
        p.bands.forEach(function (b, i) {
            assert.strictEqual(Eq.typeInfo(b.type).value, b.type, p.id + ' band ' + i + ' type');
            assert.ok(b.freq >= Eq.LIMITS.freq.min && b.freq <= Eq.LIMITS.freq.max, p.id + ' band ' + i + ' freq');
            assert.ok(b.gain >= Eq.LIMITS.gain.min && b.gain <= Eq.LIMITS.gain.max, p.id + ' band ' + i + ' gain');
            assert.ok(b.q >= Eq.LIMITS.q.min && b.q <= Eq.LIMITS.q.max, p.id + ' band ' + i + ' q');
        });
        var applied = Eq.applyPreset(p.id);
        assert.ok(applied, p.id + ' applies');
        assert.strictEqual(Eq.presetOf(Eq.config()), p.id);
    });
});

test('the default config is Flat, an edit makes it Custom, reset returns to Flat', function () {
    var Eq = boot(true, 'html5').Eq;
    assert.strictEqual(Eq.presetOf(Eq.config()), 'flat');
    Eq.applyPreset('bass');
    assert.strictEqual(Eq.presetOf(Eq.config()), 'bass');
    Eq.setBand(0, 'gain', 9);
    assert.strictEqual(Eq.presetOf(Eq.config()), 'custom');
    Eq.setPreamp(1);
    assert.strictEqual(Eq.presetOf(Eq.config()), 'custom');
    Eq.reset();
    assert.strictEqual(Eq.presetOf(Eq.config()), 'flat');
});

test('applying a preset keeps the equalizer switch and does not alias the table', function () {
    var Eq = boot(true, 'html5').Eq;
    Eq.setEnabled(true);
    Eq.applyPreset('voice');
    assert.strictEqual(Eq.config().enabled, true);
    var before = json(Eq.PRESETS.filter(function (p) { return p.id === 'voice'; })[0].bands);
    Eq.setBand(0, 'freq', 250);
    assert.strictEqual(json(Eq.PRESETS.filter(function (p) { return p.id === 'voice'; })[0].bands), before);
    assert.strictEqual(Eq.applyPreset('missing'), null);
});

console.log('engine support');

test('the equalizer can process HTML5 audio but not AVPlay', function () {
    var app = boot(true, 'html5');
    assert.strictEqual(app.Eq.canProcess(), true);
    app.win.Player.mode = 'avplay';
    assert.strictEqual(app.Eq.canProcess(), false);
    app.win.Player.mode = 'html5';
    assert.strictEqual(app.Eq.canProcess(), true);
});

test('without Web Audio nothing can be processed', function () {
    assert.strictEqual(boot(false, 'html5').Eq.canProcess(), false);
});

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
