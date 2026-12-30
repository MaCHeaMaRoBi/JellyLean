#!/usr/bin/env node
/* Audio negotiation through the real App and Api, with a simulated server.
   No TV or browser: node test/playback.js */
'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var ROOT = path.resolve(__dirname, '..');
var passed = 0;

function boot(prefs, source) {
    var requests = [], opened = [], errors = [];
    var win = {
        console: console, Promise: Promise, setTimeout: setTimeout, clearTimeout: clearTimeout,
        document: { readyState: 'loading', addEventListener: function () {} },
        Store: { pref: function (key, fallback) {
            return prefs[key] === undefined ? fallback : prefs[key];
        } },
        U: {
            ticksToMs: function (ticks) { return ticks / 10000; },
            msToTicks: function (ms) { return ms * 10000; },
            setPendingFocus: function () {}, captureFocus: function () {}, clear: function () {},
            toast: function (message) { errors.push(message); }
        },
        Player: { mode: 'avplay' },
        SyncPlay: { isEnabled: function () { return false; } },
        Screens: { player: { render: function (root, params) { opened.push(params); } } },
        fetch: function (url, options) {
            var body = JSON.parse(options.body);
            requests.push(body);
            var response = JSON.parse(JSON.stringify(source));
            var video = response.MediaStreams.filter(function (s) { return s.Type === 'Video'; })[0];
            var audios = response.MediaStreams.filter(function (s) { return s.Type === 'Audio'; });
            var audio = audios.filter(function (s) { return s.Index === body.AudioStreamIndex; })[0]
                || audios.filter(function (s) { return s.Index === response.DefaultAudioStreamIndex; })[0]
                || audios.filter(function (s) { return s.IsDefault; })[0] || audios[0];
            var profile = body.DeviceProfile;
            var properties = { Width: 'Width', Height: 'Height', VideoLevel: 'Level', VideoBitDepth: 'BitDepth' };
            var compatible = profile.CodecProfiles.filter(function (p) {
                return p.Type === 'Video' && p.Codec.split(',').indexOf(video.Codec) !== -1;
            }).every(function (p) {
                return p.Conditions.every(function (c) {
                    var value = video[properties[c.Property]];
                    return value === undefined || value <= Number(c.Value);
                });
            });
            response.SupportsDirectPlay = body.EnableDirectPlay && compatible && profile.DirectPlayProfiles.some(function (p) {
                return p.Type === 'Video' && p.Container.split(',').indexOf(response.Container) !== -1 &&
                    p.VideoCodec.split(',').indexOf(video.Codec) !== -1 &&
                    p.AudioCodec.split(',').indexOf(audio.Codec) !== -1;
            });
            /* MediaInfoHelper disables HTTP direct stream. Non-direct playback
               gets an HLS URL using the profile, not a fictional DirectStreamUrl. */
            response.SupportsDirectStream = response.SupportsDirectPlay;
            response.DefaultAudioStreamIndex = audio.Index;
            var hls = profile.TranscodingProfiles.filter(function (p) { return p.Protocol === 'hls'; })[0];
            var outputAudio = hls.AudioCodec.split(',').indexOf(audio.Codec) !== -1
                ? audio.Codec : hls.AudioCodec.split(',')[0];
            response.TranscodingUrl = response.SupportsDirectPlay ? null : '/Videos/movie/master.m3u8?VideoCodec=' +
                encodeURIComponent(hls.VideoCodec) + '&AudioCodec=' + outputAudio +
                '&AudioStreamIndex=' + audio.Index + '&allowVideoStreamCopy=' + (body.AllowVideoStreamCopy !== false);
            return Promise.resolve({ ok: true, text: function () {
                return Promise.resolve(JSON.stringify({ PlaySessionId: 'session', MediaSources: [response] }));
            } });
        }
    };
    win.window = win;
    ['js/api.js', 'js/audio.js', 'js/app.js'].forEach(function (file) {
        vm.runInNewContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), win, { filename: file });
    });
    win.Api.configure({ serverUrl: 'http://example.test', userId: 'user' });
    win.Api.transcodeOutput = function () { return Promise.resolve(null); };
    return { win: win, requests: requests, opened: opened, errors: errors };
}

var source = { Id: 'source', Container: 'mkv', MediaStreams: [
    { Type: 'Video', Index: 0, Codec: 'hevc', Width: 3840, Height: 2160, BitDepth: 10, Level: 153, BitRate: 33332004 },
    { Type: 'Audio', Index: 1, Language: 'eng', Codec: 'truehd', Channels: 6 },
    { Type: 'Audio', Index: 2, Language: 'eng', Codec: 'ac3', Channels: 6 },
    { Type: 'Audio', Index: 3, Language: 'ita', Codec: 'ac3', Channels: 6, IsDefault: true }
] };
var item = { Id: 'movie', Type: 'Movie' };

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ok   ' + name);
    } catch (e) {
        console.error('  FAIL ' + name + '\n       ' + e.stack);
        process.exitCode = 1;
    }
}

(async function () {
    await test('English AC3 is selected in place without forcing a 4K video conversion', async function () {
        var app = boot({ audioLanguage: 'eng', allowHevc: true, maxResolution: '4k' }, source);
        await app.win.App.playItem(item);
        assert.deepStrictEqual(app.errors, []);
        assert.strictEqual(app.requests.length, 1);
        assert.strictEqual(app.opened[0].playMethod, 'DirectPlay');
        assert.strictEqual(app.opened[0].audioIndex, 2);
        assert.strictEqual(app.opened[0].audioInPlace, true);
        assert.strictEqual(app.opened[0].allowVideoFallback, false);
    });

    await test('an explicit direct-play audio choice is actually applied inside AVPlay', async function () {
        var app = boot({ allowHevc: true, maxResolution: '4k' }, source);
        await app.win.App.playItem(item, { audioIndex: 2, mediaSourceId: source.Id });
        assert.strictEqual(app.opened[0].audioInPlace, true);
        assert.strictEqual(app.opened[0].audioIndex, 2);
    });

    await test('an audio restart can disable static playback without disabling video-copy negotiation', async function () {
        var app = boot({ allowHevc: true, maxResolution: '4k' }, source);
        await app.win.App.playItem(item, {
            disableDirectPlay: true, audioIndex: 2, mediaSourceId: source.Id, startMs: 12500
        });
        var request = app.requests[0];
        assert.strictEqual(request.EnableDirectPlay, false);
        assert.strictEqual(request.EnableDirectStream, true);
        assert.ok(request.DeviceProfile.DirectPlayProfiles.length);
        assert.ok(/hevc/.test(request.DeviceProfile.DirectPlayProfiles[0].VideoCodec));
        assert.strictEqual(request.AudioStreamIndex, 2);
        assert.strictEqual(request.MediaSourceId, source.Id);
        assert.strictEqual(app.opened[0].playMethod, 'Transcode');
        assert.strictEqual(app.win.Api.transcodeInfo(app.opened[0].url).videoCodec, 'hevc');
        assert.strictEqual(request.AllowVideoStreamCopy, true);
        assert.strictEqual(app.opened[0].allowVideoFallback, true);
        assert.strictEqual(app.opened[0].startMs, 12500);
        assert.strictEqual(app.opened[0].audioInPlace, false);
    });

    await test('an incompatible preferred soundtrack asks the server without forcing video conversion', async function () {
        var onlyTrueHd = JSON.parse(JSON.stringify(source));
        onlyTrueHd.MediaStreams.splice(2, 1);
        var app = boot({ audioLanguage: 'eng', allowHevc: true, maxResolution: '4k' }, onlyTrueHd);
        await app.win.App.playItem(item);
        assert.strictEqual(app.requests.length, 2);
        assert.strictEqual(app.requests[1].EnableDirectPlay, false);
        assert.strictEqual(app.requests[1].EnableDirectStream, true);
        assert.strictEqual(app.requests[1].AudioStreamIndex, 1);
        assert.strictEqual(app.opened[0].playMethod, 'Transcode');
        assert.strictEqual(app.win.Api.transcodeInfo(app.opened[0].url).videoCodec, 'hevc');
    });

    await test('explicit TrueHD selection is not replaced by the compatible AC3 alternative', async function () {
        var app = boot({ audioLanguage: 'eng' }, source);
        await app.win.App.playItem(item, { audioIndex: 1, mediaSourceId: source.Id });
        assert.strictEqual(app.requests[0].AudioStreamIndex, 1);
        assert.strictEqual(app.opened[0].audioIndex, 1);
        assert.strictEqual(app.opened[0].audioInPlace, false);
    });

    await test('explicit English TrueHD can use HEVC HLS with AC3 output', async function () {
        var app = boot({ allowHevc: true, maxResolution: '4k' }, source);
        await app.win.App.playItem(item, { disableDirectPlay: true, audioIndex: 1, mediaSourceId: source.Id });
        var output = app.win.Api.transcodeInfo(app.opened[0].url);
        assert.strictEqual(output.videoCodec, 'hevc');
        assert.strictEqual(output.audioCodec, 'ac3');
        assert.strictEqual(app.opened[0].audioIndex, 1);
        assert.strictEqual(app.requests[0].AllowVideoStreamCopy, true);
        assert.strictEqual(app.opened[0].allowVideoFallback, true);
    });

    await test('HTML5 does not use AVPlay compatibility to select an alternate soundtrack', async function () {
        var app = boot({ audioLanguage: 'eng', allowHevc: true, maxResolution: '4k' }, source);
        app.win.Player.mode = 'html5';
        await app.win.App.playItem(item);
        assert.strictEqual(app.requests[1].AudioStreamIndex, 1);
        assert.strictEqual(app.opened[0].audioInPlace, false);
        assert.ok(!/hevc/.test(app.requests[1].DeviceProfile.DirectPlayProfiles[0].VideoCodec));
        assert.strictEqual(app.opened[0].allowVideoFallback, false);
    });

    await test('without HEVC opt-in, an audio restart keeps the H.264-only HLS path', async function () {
        var app = boot({ maxResolution: '4k' }, source);
        await app.win.App.playItem(item, { disableDirectPlay: true, audioIndex: 2, mediaSourceId: source.Id });
        assert.strictEqual(app.win.Api.transcodeInfo(app.opened[0].url).videoCodec, 'h264');
        assert.strictEqual(app.opened[0].allowVideoFallback, false);
    });

    await test('the Force transcoding setting wins over audio-only restart options', async function () {
        var app = boot({ forceTranscode: true, allowHevc: true, maxResolution: '4k' }, source);
        await app.win.App.playItem(item, { disableDirectPlay: true, audioIndex: 2 });
        assert.strictEqual(app.requests[0].EnableDirectStream, false);
        assert.strictEqual(app.requests[0].DeviceProfile.DirectPlayProfiles.length, 0);
        assert.strictEqual(app.opened[0].playMethod, 'Transcode');
        assert.strictEqual(app.requests[0].AllowVideoStreamCopy, false);
        assert.strictEqual(app.win.Api.transcodeInfo(app.opened[0].url).videoCodec, 'h264');
        assert.strictEqual(app.opened[0].allowVideoFallback, false);
    });

    await test('a genuine video fallback remains forced through preferred-audio renegotiation', async function () {
        var app = boot({ audioLanguage: 'eng', allowHevc: true, maxResolution: '4k' }, source);
        await app.win.App.playItem(item, { forceTranscode: true, retriedTranscode: true });
        assert.strictEqual(app.requests.length, 2);
        app.requests.forEach(function (request) {
            assert.strictEqual(request.EnableDirectPlay, false);
            assert.strictEqual(request.EnableDirectStream, false);
            assert.strictEqual(request.DeviceProfile.DirectPlayProfiles.length, 0);
            assert.strictEqual(request.AllowVideoStreamCopy, false);
        });
        assert.strictEqual(app.opened[0].playMethod, 'Transcode');
        assert.strictEqual(app.opened[0].retriedTranscode, true);
    });

    await test('a saved image subtitle stays burned in during preferred-audio renegotiation', async function () {
        var app = boot({ audioLanguage: 'eng', allowHevc: true, maxResolution: '4k' }, source);
        app.win.Subtitles = { imagePreference: function () { return { Index: 4 }; } };
        await app.win.App.playItem(item);
        assert.strictEqual(app.requests.length, 3);
        app.requests.slice(1).forEach(function (request) {
            assert.strictEqual(request.EnableDirectStream, false);
            assert.strictEqual(request.SubtitleStreamIndex, 4);
            assert.strictEqual(request.AllowVideoStreamCopy, false);
            assert.strictEqual(request.DeviceProfile.TranscodingProfiles[0].VideoCodec, 'h264');
        });
        assert.strictEqual(app.opened[0].subtitleIndex, 4);
        assert.strictEqual(app.opened[0].allowVideoFallback, false);
    });

    console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
})();
