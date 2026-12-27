#!/usr/bin/env node
/* MKV keyframe index reader: EBML parsing, range requests, Cues decoding and
   nearest-keyframe selection. No server or browser:
     node test/mkv.js */
'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var ROOT = path.resolve(__dirname, '..');
var CODE = fs.readFileSync(path.join(ROOT, 'js/mkv.js'), 'utf8');
var passed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ok   ' + name);
    } catch (e) {
        console.error('  FAIL ' + name + '\n       ' + (e && e.message));
        process.exitCode = 1;
    }
}

function hex(text) {
    var out = [];
    for (var i = 0; i < text.length; i += 2) out.push(parseInt(text.slice(i, i + 2), 16));
    return out;
}

function uintBytes(value, fixed) {
    var bytes = [];
    var n = value;
    while (n > 0) { bytes.unshift(n % 256); n = Math.floor(n / 256); }
    if (!bytes.length) bytes = [0];
    while (fixed && bytes.length < fixed) bytes.unshift(0);
    return bytes;
}

function sizeBytes(size) {
    /* Four-byte EBML size (enough for the synthetic test file). */
    return [0x10 | ((size >>> 24) & 0x0F), (size >>> 16) & 0xFF, (size >>> 8) & 0xFF, size & 0xFF];
}

function element(idHex, payload) {
    var id = hex(idHex);
    var body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
    return Buffer.concat([Buffer.from(id), Buffer.from(sizeBytes(body.length)), body]);
}

function syntheticMkv(scale, cueTimes) {
    var info = element('1549A966', element('2AD7B1', uintBytes(scale)));
    var cuePoints = [];
    cueTimes.forEach(function (time) {
        cuePoints.push(element('BB', Buffer.concat([
            element('B3', uintBytes(time)),
            element('B7', element('F7', uintBytes(1)))
        ])));
    });
    var cues = element('1C53BB6B', Buffer.concat(cuePoints));

    /* A cluster larger than the 128 KiB prefix forces Cues beyond it. */
    var cluster = element('1F43B675', Buffer.alloc(140000, 0x55));

    var seekEntry = function (position) {
        return element('4DBB', Buffer.concat([
            element('53AB', hex('1C53BB6B')),
            element('53AC', uintBytes(position, 4))
        ]));
    };
    var seekHeadLength = element('114D9B74', seekEntry(0)).length;
    var cuesOffset = seekHeadLength + info.length + cluster.length;
    var seekHead = element('114D9B74', seekEntry(cuesOffset));

    var segment = element('18538067', Buffer.concat([seekHead, info, cluster, cues]));
    return Buffer.concat([element('1A45DFA3', []), segment]);
}

function boot(handler) {
    var win = {
        console: console,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        fetch: function (url, options) { return handler(url, options); }
    };
    win.window = win;
    vm.runInNewContext(CODE, win, { filename: 'js/mkv.js' });
    return win.MkvCues;
}

function rangeFetch(file, requests) {
    return function (url, options) {
        var header = options.headers.Range;
        requests.push(header);
        var match = /^bytes=(\d+)-(\d+)$/.exec(header);
        if (!match) return Promise.reject(new Error('bad Range'));
        var start = Number(match[1]);
        var end = Math.min(Number(match[2]), file.length - 1);
        var slice = file.subarray(start, end + 1);
        var body = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
        return Promise.resolve({
            status: 206,
            headers: {
                get: function (name) {
                    if (name.toLowerCase() === 'content-range') {
                        return 'bytes ' + start + '-' + end + '/' + file.length;
                    }
                    return null;
                }
            },
            arrayBuffer: function () { return Promise.resolve(body); }
        });
    };
}

function json(value) { return JSON.stringify(value); }

(async function () {
    console.log('MKV cues');

    await test('reads Cues through range requests and returns keyframe times in ms', async function () {
        var file = syntheticMkv(1000000, [0, 4000, 9000, 15000, 22000]);
        var requests = [];
        var cues = await boot(rangeFetch(file, requests)).load('http://x/film.mkv', {
            size: file.length, timeoutMs: 1000
        });
        assert.strictEqual(json(cues), json([0, 4000, 9000, 15000, 22000]));
        assert.strictEqual(requests.length, 3, requests.join(' | '));
        assert.strictEqual(requests[0], 'bytes=0-131071');
        assert.ok(requests[1].indexOf('bytes=') === 0);
    });

    await test('applies TimestampScale to cue times', async function () {
        var file = syntheticMkv(100000000, [0, 40, 90]);
        var cues = await boot(rangeFetch(file, [])).load('http://x/film.mkv', {
            size: file.length, timeoutMs: 1000
        });
        assert.strictEqual(json(cues), json([0, 4000, 9000]));
    });

    await test('without MediaSource.Size the total comes from Content-Range', async function () {
        var file = syntheticMkv(1000000, [0, 4000]);
        var cues = await boot(rangeFetch(file, [])).load('http://x/film.mkv', { timeoutMs: 1000 });
        assert.strictEqual(json(cues), json([0, 4000]));
    });

    await test('a file without the element returns null', async function () {
        var file = Buffer.from('not a matroska file');
        var cues = await boot(rangeFetch(file, [])).load('http://x/x.mkv', {
            size: file.length, timeoutMs: 1000
        });
        assert.strictEqual(cues, null);
    });

    await test('a server that ignores Range returns null instead of downloading the film', async function () {
        var MkvCues = boot(function () {
            return Promise.resolve({
                status: 200,
                headers: { get: function () { return '6000000000'; } },
                arrayBuffer: function () { throw new Error('must not read the full file'); }
            });
        });
        var cues = await MkvCues.load('http://x/x.mkv', { size: 6000000000, timeoutMs: 1000 });
        assert.strictEqual(cues, null);
    });

    await test('a stalled request times out and returns null', async function () {
        var MkvCues = boot(function () { return new Promise(function () {}); });
        var cues = await MkvCues.load('http://x/x.mkv', { size: 1000, timeoutMs: 30 });
        assert.strictEqual(cues, null);
    });

    console.log('nearest keyframe');

    await test('picks the nearest keyframe inside the 6 s window', async function () {
        var MkvCues = boot(function () { return Promise.reject(new Error('unused')); });
        var times = [0, 10000, 20000, 40000];
        assert.strictEqual(MkvCues.nearest(times, 12500, 6000), 10000);
        assert.strictEqual(MkvCues.nearest(times, 15000, 6000), 10000, 'earlier keyframe on a tie');
        assert.strictEqual(MkvCues.nearest(times, 24000, 6000), 20000);
        assert.strictEqual(MkvCues.nearest(times, 33000, 6000), null, 'outside the window');
        assert.strictEqual(MkvCues.nearest([], 1000, 6000), null);
    });

    console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
})();
