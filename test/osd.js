#!/usr/bin/env node
/* OSD regression test. Needs jsdom (npm i jsdom); skipped when it is absent.
   Checks that nothing pins the player OSD: it must fade after a few idle
   seconds even with the playback-info panel open or a control focused.
     node test/osd.js
     PLAYER_JS=/path/old-player-screen.js node test/osd.js   (compare versions)  */
'use strict';

var fs = require('fs');
var path = require('path');
var root = path.join(__dirname, '..');
var JSDOM;
try { JSDOM = require('jsdom').JSDOM; } catch (e) {
    try { JSDOM = require(path.join(process.env.JSDOM_DIR || '/tmp/jd', 'node_modules', 'jsdom')).JSDOM; }
    catch (e2) { console.log('osd test skipped: jsdom not installed'); process.exit(0); }
}

var html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/<script[^>]*><\/script>/g, '');
var dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/' });
var w = dom.window;

/* A controllable clock so "5 seconds later" takes no time. */
var now = 0, nextId = 1, timers = [];
w.setTimeout = function (fn, ms) { var id = nextId++; timers.push({ id: id, fn: fn, at: now + (ms || 0) }); return id; };
w.clearTimeout = function (id) { timers = timers.filter(function (t) { return t.id !== id; }); };
w.setInterval = function () { return nextId++; };
w.clearInterval = function () {};
function advance(ms) {
    var end = now + ms;
    for (;;) {
        var due = timers.filter(function (t) { return t.at <= end; })
            .sort(function (a, b) { return a.at - b.at; })[0];
        if (!due) break;
        timers = timers.filter(function (t) { return t !== due; });
        now = due.at;
        due.fn();
    }
    now = end;
}

['js/util.js', 'js/store.js', 'js/api.js', 'js/icons.js', 'js/ui.js', 'js/player.js',
 'js/subtitles.js', 'js/audio.js', 'js/skipintro.js', 'js/syncplay.js',
 'js/screens/player-audio.js'].forEach(function (f) {
    w.eval(fs.readFileSync(path.join(root, f), 'utf8'));
});
w.eval(fs.readFileSync(process.env.PLAYER_JS || path.join(root, 'js/screens/player-screen.js'), 'utf8'));

w.App = { back: function () {}, exitApp: function () {}, playItem: function () { return Promise.resolve(); } };
w.Player.open = function () {};
w.Player.pause = function () {};
w.Player.resume = function () {};
w.Player.seekTo = function () {};
w.Api.reportStart = w.Api.reportProgress = w.Api.reportStopped = function () { return Promise.resolve(); };
w.SkipIntro.load = function () {};

var item = { Id: 'i1', Type: 'Movie', Name: 'Test' };
w.Screens.player.render(w.document.body, {
    item: item, url: 'http://x/stream', playMethod: 'DirectPlay', startMs: 0,
    source: { Id: 's', Container: 'mkv', MediaStreams: [] }
});

var osd = w.document.getElementById('osd');
var info = w.document.getElementById('playbackInfo');
var track = w.document.getElementById('progressTrack');
var hint = w.document.getElementById('osdHint');
function key(code) {
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { keyCode: code, which: code, bubbles: true, cancelable: true }));
}
function faded() { return osd.classList.contains('faded'); }
function inOsd() { var a = w.document.activeElement; return !!a && osd.contains(a); }
function seekActive() { return track.classList.contains('seek-active'); }

var failures = 0;
function check(name, ok) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) failures++; }

/* 1. idle OSD fades */
check('visible right after opening', !faded());
check('timeline indicates seek mode with the seek hint', seekActive() && hint.textContent.indexOf('\u221210s') >= 0);
advance(5200);
check('fades after idle without a seek highlight', faded() && !seekActive());

/* 2. info panel must not pin the OSD */
key(457); /* INFO */
check('INFO shows the playback info', !info.classList.contains('hidden') && !faded());
advance(5200);
check('info panel still readable after 5 s', !info.classList.contains('hidden') && !faded());
advance(5000);
check('OSD and info panel both gone after the info delay', faded() && info.classList.contains('hidden'));

/* 3. a focused control must not pin the OSD */
key(38); /* UP -> focus controls */
check('UP focuses a control and changes the hint', inOsd() && !faded() && !seekActive() &&
    hint.textContent.indexOf('Controls') >= 0 && hint.textContent.indexOf('Timeline') >= 0);
key(40);
check('DOWN returns to the highlighted timeline', !inOsd() && seekActive() &&
    hint.textContent.indexOf('\u221210s') >= 0);
key(38);
advance(5200);
check('OSD fades even with a control focused', faded() && !seekActive());
check('focus leaves the hidden controls', !inOsd());

var paused = false, pauses = 0, resumes = 0, seekTarget = 0;
w.Player.isPaused = function () { return paused; };
w.Player.pause = function () { pauses++; paused = true; w.Player.emit('paused'); };
w.Player.resume = function () { resumes++; paused = false; w.Player.emit('playing'); };
w.Player.getPosition = function () { return 60000; };
w.Player.getDuration = function () { return 120000; };
w.Player.seekTo = function (target) { seekTarget = target; };
var playButton = w.document.querySelector('.osd-btn-play');
function actionIs(action) {
    return playButton.getAttribute('aria-label') === action &&
        playButton.title === action &&
        playButton.querySelector('path').getAttribute('d') ===
            w.Icons.el(action.toLowerCase(), 38).querySelector('path').getAttribute('d');
}
w.Player.emit('playing');
check('playing shows the Pause action', actionIs('Pause'));
key(19);
check('pausing shows the Play action', paused && actionIs('Play'));
key(415);
check('dedicated Play resumes and shows Pause', !paused && resumes === 1 && actionIs('Pause'));
key(415);
check('dedicated Play does not pause playback', !paused && pauses === 1);
key(10252);
check('Play/Pause still toggles playback', paused && actionIs('Play'));
w.Player.resume();
check('a playback event updates the button without a remote key', actionIs('Pause'));

var groupRequests = 0;
w.SyncPlay.isEnabled = function () { return true; };
w.SyncPlay.playPause = function () {
    groupRequests++;
    if (!paused) w.Player.pause();
};
key(10252);
check('SyncPlay pause confirms Paused and shows Play', paused && actionIs('Play') &&
    w.document.getElementById('osdCenterLabel').textContent === 'Paused');
key(415);
check('dedicated Play requests a SyncPlay resume', groupRequests === 2 &&
    w.document.getElementById('osdCenterLabel').textContent === 'Playing');
w.Player.resume();
key(415);
check('dedicated Play does not pause a playing SyncPlay group', groupRequests === 2 && actionIs('Pause'));
w.SyncPlay.isEnabled = function () { return false; };

key(417);
check('fast-forward seeks 30 seconds and says so', seekTarget === 90000 &&
    w.document.getElementById('osdCenterLabel').textContent === '+30 seconds');
key(412);
check('rewind seeks 30 seconds and says so', seekTarget === 30000 &&
    w.document.getElementById('osdCenterLabel').textContent === '-30 seconds');
key(39);
check('arrow seek reveals the seek highlight and retains 10-second feedback', seekActive() && seekTarget === 70000 &&
    w.document.getElementById('osdCenterLabel').textContent === '+10 seconds');

var skipBar = w.document.getElementById('skipBar');
var skipButton = w.document.getElementById('skipBtn');
skipBar.classList.remove('hidden');
key(38);
check('Skip focus hides the seek highlight', w.document.activeElement === skipButton &&
    !seekActive() && hint.textContent.indexOf('OK Skip') >= 0);
seekTarget = 0;
key(39);
check('leaving Skip highlights the timeline without seeking', seekActive() && seekTarget === 0);
skipBar.classList.add('hidden');

var quality = w.document.getElementById('qualityPanel');
w.document.querySelector('.osd-btn-quality').click();
check('Quality opens with a focused row', !quality.classList.contains('hidden') &&
    quality.contains(w.document.activeElement) && !seekActive() && hint.textContent === '');
advance(5000);
check('Quality remains open and focused after 5 seconds', !faded() &&
    !quality.classList.contains('hidden') && quality.contains(w.document.activeElement));
advance(16000);
check('Quality closes and releases focus when the picker timeout expires', faded() &&
    quality.classList.contains('hidden') && !inOsd() && !seekActive());
seekTarget = 0;
key(39);
check('seeking restores the highlight after Quality fades', seekTarget === 70000 && !faded() && seekActive());

/* Audio-only restarts must not discard the video profile or a previous fallback. */
var restart = null;
w.App.playItem = function (item, options) { restart = options; return Promise.resolve(); };
w.Player.getPosition = function () { return 12000; };
w.Api.warmTranscode = function () { return Promise.resolve(); };
var source = { Id: 'source', Container: 'mp4', MediaStreams: [
    { Type: 'Video', Index: 0, Codec: 'hevc' },
    { Type: 'Audio', Index: 1, Codec: 'truehd', Language: 'eng', Channels: 6 },
    { Type: 'Audio', Index: 2, Codec: 'ac3', Language: 'eng', Channels: 6 }
] };
function renderAudio(params) {
    w.Screens.player.destroy();
    restart = null;
    w.Screens.player.render(w.document.body, Object.assign({
        item: item, source: source, url: 'http://x/stream',
        audioIndex: 1, playMethod: 'DirectPlay'
    }, params));
}
function chooseAc3() {
    w.document.querySelector('.osd-btn-audio').click();
    w.document.querySelectorAll('#audioList .sub-row')[1].click();
}

renderAudio();
chooseAc3();
check('audio restart allows direct stream instead of forcing a video transcode',
    restart && restart.disableDirectPlay === true && restart.forceTranscode === false &&
    restart.audioIndex === 2 && restart.mediaSourceId === 'source' && restart.startMs === 12000);

renderAudio({ playMethod: 'Transcode', retriedTranscode: true });
chooseAc3();
check('changing audio after a video fallback cannot retry the failed video path',
    restart && restart.forceTranscode === true && restart.retriedTranscode === true);

renderAudio({ playMethod: 'Transcode', subtitleIndex: 4 });
chooseAc3();
check('changing audio preserves required image subtitle burn-in',
    restart && restart.forceTranscode === true && restart.subtitleIndex === 4);

renderAudio();
w.Player.emit('error', 'decoder failed');
check('video-error fallback preserves the selected source and audio',
    restart && restart.forceTranscode === true && restart.retriedTranscode === true &&
    restart.audioIndex === 1 && restart.mediaSourceId === 'source');

renderAudio({ playMethod: 'Transcode', allowVideoFallback: true, audioIndex: 2 });
w.Player.emit('error', 'HEVC HLS rejected');
check('HEVC HLS gets one full-video fallback while retaining the English audio choice',
    restart && restart.forceTranscode === true && restart.retriedTranscode === true && restart.audioIndex === 2);

var failedPlayback = 0;
w.App.back = function () { failedPlayback++; };
renderAudio({ playMethod: 'Transcode', allowVideoFallback: true, retriedTranscode: true });
w.Player.emit('error', 'fallback rejected');
check('a rejected HLS fallback cannot loop', restart === null && failedPlayback === 1);

/* AVPlay may omit TrueHD from its native track list, so an index mapping
   failure must request server-side track selection rather than loop. */
w.Player = Object.create(w.Player);
Object.defineProperty(w.Player, 'mode', { value: 'avplay' });
w.Player.getAudioTracks = function () {
    return { trusted: true, tracks: [{ index: 0, language: 'eng' }] };
};
renderAudio({ audioIndex: 2, audioInPlace: true });
w.Player.emit('ready');
check('an unmappable native track restarts with direct play disabled but direct stream allowed',
    restart && restart.disableDirectPlay === true && restart.forceTranscode === false &&
    restart.audioIndex === 2);

var nativeTrack = null;
w.Player.getAudioTracks = function () {
    return { trusted: true, tracks: [{ index: 4, language: 'eng' }, { index: 9, language: 'eng' }] };
};
w.Player.selectAudioTrack = function (index) { nativeTrack = index; return true; };
renderAudio();
chooseAc3();
check('a supported native audio switch still avoids a restart',
    nativeTrack === 9 && restart === null);
w.Player.emit('error', 'decoder failed');
check('video-error recovery keeps a successful native audio choice',
    restart && restart.audioIndex === 2);

w.Player.getAudioTracks = function () { return { trusted: true, tracks: [] }; };
renderAudio();
w.Player.emit('ready');
advance(2500);
check('confirmed missing audio requests server audio handling without forcing video conversion',
    restart && restart.disableDirectPlay === true && restart.forceTranscode === false &&
    restart.audioIndex === 1);

var serverSource = JSON.parse(JSON.stringify(source));
serverSource.DefaultAudioStreamIndex = 2;
serverSource.MediaStreams[1].IsDefault = true;
serverSource.MediaStreams[2].Language = 'ita';
[
    { name: 'the server-selected track rather than the container default', source: serverSource, want: 2 },
    { name: 'an explicit choice over the server-selected track', source: serverSource, index: 1, want: 1 },
    { name: 'server audio selection when no selected index is available', source: source, want: undefined },
    { name: 'server audio selection when the selected index is null',
        source: Object.assign({}, serverSource, { DefaultAudioStreamIndex: null }), want: undefined }
].forEach(function (choice) {
    renderAudio({ source: choice.source, audioIndex: choice.index });
    w.Player.emit('error', 'decoder failed');
    check('video-error recovery preserves ' + choice.name,
        restart && restart.audioIndex === choice.want && restart.forceTranscode === true);

    renderAudio({ source: choice.source, audioIndex: choice.index });
    w.Player.emit('ready');
    advance(2500);
    check('missing-audio recovery preserves ' + choice.name,
        restart && restart.audioIndex === choice.want && restart.disableDirectPlay === true &&
        restart.forceTranscode === false);
});

renderAudio({ playMethod: 'DirectStream' });
w.Player.emit('ready');
advance(2500);
check('the missing-audio retry does not loop on the resulting direct stream', restart === null);

w.Player.getAudioTracks = function () { return { trusted: false, tracks: [] }; };
renderAudio();
w.Player.emit('ready');
advance(2500);
check('an untrusted empty native track list cannot trigger an audio restart', restart === null);

w.Store.setPref('forceTranscode', true);
renderAudio({ playMethod: 'Transcode' });
chooseAc3();
check('the Force transcoding setting is preserved when switching audio',
    restart && restart.forceTranscode === true);
w.Store.setPref('forceTranscode', false);

console.log(failures ? 'FAIL' : 'PASS');
process.exit(failures ? 1 : 0);
