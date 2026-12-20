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

function boot(hasAvplay, prefs) {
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
    if (hasAvplay) win.webapis = { avplay: {} };
    win.window = win;
    vm.runInNewContext(CODE, win, { filename: 'js/player.js' });
    return { Player: win.Player, prefs: prefs };
}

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

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
