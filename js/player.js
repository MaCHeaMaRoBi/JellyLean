/* Playback engine.
   Prefers Samsung's native AVPlay (hardware decode, HLS, the only reliable
   path on a 2017 TV). Falls back to a plain <video> element so the app can be
   developed and tested in a desktop browser. */
(function (global) {
    'use strict';

    /* Only $WEBAPIS matters here. Gating on the separate `tizen` global was how
       the TV silently ended up on the HTML5 engine and a black screen. */
    var hasAvplay = !!(global.webapis && global.webapis.avplay);
    var av = hasAvplay ? global.webapis.avplay : null;

    /* 'auto' uses AVPlay where the TV exposes it and HTML5 otherwise. The two
       explicit choices let a firmware that breaks one engine be escaped
       without a rebuild; the pref is read at open time. */
    function desiredMode() {
        var pref = global.Store ? global.Store.pref('engine', 'auto') : 'auto';
        if (pref === 'avplay' && hasAvplay) return 'avplay';
        if (pref === 'html5') return 'html5';
        return hasAvplay ? 'avplay' : 'html5';
    }

    /* Picture shape is a device pref: Original keeps the film inside the
       screen; Fill stretches it over the whole panel. AVPlay owns its display
       mode; HTML5 uses the video element's object-fit. */
    function pictureMode() {
        if (global.Store && global.Store.pref('pictureMode', 'original') === 'fill') return 'fill';
        return 'original';
    }

    function paintPictureMode() {
        var fill = pictureMode() === 'fill';
        if (state.mode === 'avplay' && av && typeof av.setDisplayMethod === 'function') {
            try {
                av.setDisplayMethod(fill ? 'PLAYER_DISPLAY_MODE_FULL_SCREEN'
                    : 'PLAYER_DISPLAY_MODE_LETTER_BOX');
            } catch (e) { console.warn('setDisplayMethod', e); }
        }
        if (videoEl) {
            if (fill) videoEl.classList.add('fill');
            else videoEl.classList.remove('fill');
        }
    }

    var state = {
        mode: desiredMode(),
        url: '',
        item: null,
        mediaSource: null,
        playSessionId: '',
        durationMs: 0,
        positionMs: 0,
        paused: true,
        opened: false,
        seekable: true,
        keyframes: null,
        directPlay: false
    };

    var videoEl = null;
    var surfaceEl = null;
    var tickTimer = null;
    var lastPlaytimeAt = 0;
    var lastSeekTarget = null;
    /* A resume loads from the keyframe before the saved place up to that place,
       and then the TV's own buffer: 17 MB in a 9 Mbps film whose keyframes are
       10 s apart. The bitrate budget alone gives up while that still loads. */
    var RESUME_STALL_MS = 40000;
    /* AVPlay rounds a start position given before prepare up to the next
       keyframe; asking this much before a keyframe lands on it. */
    var RESUME_LEAD_MS = 40;
    var stallTimer = null;
    var stallEmitted = false;
    var stallArmedAt = 0;
    var stallBaseMs = 0;

    /* AVPlay reports prepare results and errors asynchronously, and a closed
       session still delivers them. Every callback is tied to the open that
       created it, so a stale one cannot seek, play or error the new stream. */
    var generation = 0;

    var Player = U.emitter({});

    function stage() { return U.$('#stage'); }

    function emitTime() {
        Player.emit('timeupdate', state.positionMs, state.durationMs);
    }

    function startTicker() {
        stopTicker();
        tickTimer = setInterval(function () {
            if (!state.opened) return;
            if (state.mode === 'avplay') {
                /* oncurrentplaytime already carries the position; poll only if
                   that event has gone quiet, so a firmware that stops sending
                   it cannot freeze the clock (and a paused player never needs
                   a poll: the position is not moving). */
                if (av && !state.paused && Date.now() - lastPlaytimeAt > 2000) {
                    try { state.positionMs = av.getCurrentTime() || state.positionMs; } catch (e) { /* state not ready */ }
                }
            } else if (videoEl) {
                state.positionMs = Math.round((videoEl.currentTime || 0) * 1000);
                state.durationMs = Math.round((videoEl.duration || 0) * 1000) || state.durationMs;
            }
            emitTime();
        }, 500);
    }

    function stopTicker() {
        if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    }

    /* A direct-play stream can open "successfully" and still decode nothing —
       the classic black screen when the container/codec is not really
       supported. If no playback time is reported shortly after opening, say so
       so the caller can fall back to a server transcode. The wait scales with
       the bitrate (U.stallLimitMs): a slow NAS start is not a dead stream. */
    function streamBitrate() {
        var source = state.mediaSource;
        if (!source) return 0;
        if (source.Bitrate) return source.Bitrate;
        var streams = source.MediaStreams || [];
        for (var i = 0; i < streams.length; i++) {
            if (streams[i].Type === 'Video' && streams[i].BitRate) return streams[i].BitRate;
        }
        return 0;
    }

    function startWatchdog(floorMs) {
        stopWatchdog();
        stallEmitted = false;
        stallArmedAt = Date.now();
        /* Progress is measured against where this open started: a resume at
           0:30 already has positionMs above the threshold before any frame has
           decoded, which used to disable the check for every resumed item. */
        stallBaseMs = state.positionMs;
        var limit = U.stallLimitMs(streamBitrate(), floorMs);
        stallTimer = setInterval(function () {
            if (stallEmitted) return;
            /* Moving picture settles it, so stop here: a rewind later on would
               otherwise look like a stream that never started. */
            if (state.positionMs > stallBaseMs + 1500) { stopWatchdog(); return; }
            /* A paused player never reports progress; that is not a stall. */
            if (state.paused) { stallArmedAt = Date.now(); return; }
            if (Date.now() - stallArmedAt < limit) return;
            stallEmitted = true;
            Player.emit('stalled', state.mode);
        }, 2000);
    }

    function stopWatchdog() {
        if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
    }

    function showStage(show) {
        var node = stage();
        if (!node) return;
        if (show) node.classList.remove('hidden');
        else node.classList.add('hidden');

        document.body.classList[show ? 'add' : 'remove']('playing');

        /* Only AVPlay needs a transparent canvas; the HTML5 engine keeps the
           dark page behind its letterboxing. */
        if (state.mode === 'avplay') {
            document.documentElement.classList[show ? 'add' : 'remove']('playing');
        }
    }

    /* ------------------------------------------------------------- AVPlay */

    function avplayOpen(options, gen) {
        surfaceEl = U.$('#avplaySurface');
        if (surfaceEl) surfaceEl.classList.remove('hidden');

        /* AVPlay paints beneath the page. The HTML5 element would be an opaque
           black rectangle on top of it. */
        var fallback = U.$('#html5Video');
        if (fallback) fallback.classList.add('hidden');

        av.open(options.url);
        paintPictureMode();
        av.setDisplayRect(0, 0, window.innerWidth, window.innerHeight);

        av.setListener({
            oncurrentplaytime: function (ms) {
                if (gen !== generation) return;
                state.positionMs = ms;
                lastPlaytimeAt = Date.now();
            },
            onbufferingstart: function () { if (gen !== generation) return; Player.emit('buffering', true); },
            onbufferingprogress: function (percent) { if (gen !== generation) return; Player.emit('buffering-progress', percent); },
            onbufferingcomplete: function () { if (gen !== generation) return; Player.emit('buffering', false); },
            onstreamcompleted: function () {
                if (gen !== generation) return;
                state.paused = true;
                Player.emit('ended');
            },
            onevent: function (eventType) {
                if (gen !== generation) return;
                if (eventType === 'PLAYING') {
                    if (state.paused) {
                        state.paused = false;
                        Player.emit('playing');
                    }
                } else if (eventType === 'PAUSED') {
                    if (!state.paused) {
                        state.paused = true;
                        Player.emit('paused');
                    }
                } else if (eventType === 'STOP') {
                    Player.emit('stopped');
                }
            },
            onerror: function (error) {
                if (gen !== generation) return;
                Player.emit('error', (error && (error.message || error.name)) || 'AVPlay error');
            },
            onsubtitlechange: function () { /* subtitles are server-rendered/off */ },
            ondrmevent: function () { /* no DRM sources */ }
        });

        var startMs = options.startMs > 0 ? Math.round(options.startMs) : 0;
        var early = { tried: false, refused: false, target: 0 };

        /* Direct play only: a 4 s refill after a seek instead of AVPlay's
           larger default, leaving room in the connection for the first picture. */
        if (options.directPlay) {
            try {
                if (typeof av.setBufferingParam === 'function') {
                    av.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 4);
                }
            } catch (e) { /* firmware without buffering params */ }
        }

        /* Tell AVPlay the resume place before prepare so it does not load the
           beginning first. The TV starts at the next keyframe, so ask just
           before the keyframe the caller snapped to. */
        if (options.directPlay && startMs >= 1000) {
            early.tried = true;
            early.target = Math.max(0, startMs - RESUME_LEAD_MS);
            try {
                av.seekTo(early.target, function () { /* accepted */ },
                    function () { early.refused = true; });
            } catch (e) { early.refused = true; }
        }

        av.prepareAsync(function () {
            if (gen !== generation) return;
            state.opened = true;
            try { state.durationMs = av.getDuration() || 0; } catch (e) { state.durationMs = 0; }

            if (startMs > 0) {
                var at = 0;
                try { at = av.getCurrentTime() || 0; } catch (e) { at = 0; }
                var took = early.tried && !early.refused && at > 0 &&
                    (Math.abs(at - startMs) <= 2000 || (at < startMs && startMs - at <= 6500));
                /* TV ignored the start position or refused it: seek after
                   prepare as before. */
                if (!took) {
                    try { av.seekTo(startMs); } catch (e) { /* ignore */ }
                }
                state.positionMs = startMs;
            }

            startTicker();
            Player.emit('ready', state.durationMs);

            if (options.autoplay === false) {
                state.paused = true;
                Player.emit('paused');
            } else {
                try {
                    av.play();
                    /* This set never delivers AVPlay's PLAYING event, so
                       without this the app keeps reporting itself as paused:
                       SyncPlay would tell the group to hold, and the OSD would
                       draw a play glyph over running video. */
                    if (state.paused) {
                        state.paused = false;
                        Player.emit('playing');
                    }
                } catch (e) { Player.emit('error', String(e)); }
            }
        }, function (error) {
            if (gen !== generation) return;
            state.opened = false;
            Player.emit('error', (error && (error.message || error.name)) || 'Unable to open stream');
        });
    }

    /* -------------------------------------------------------------- HTML5 */

    function ensureVideoElement() {
        if (videoEl) return videoEl;
        videoEl = U.$('#html5Video');
        if (!videoEl) {
            videoEl = document.createElement('video');
            videoEl.id = 'html5Video';
            videoEl.setAttribute('playsinline', '');
            videoEl.setAttribute('preload', 'auto');
            stage().appendChild(videoEl);
        }
        videoEl.addEventListener('loadedmetadata', function () {
            state.durationMs = Math.round((videoEl.duration || 0) * 1000);
            Player.emit('ready', state.durationMs);
        });
        videoEl.addEventListener('playing', function () { state.paused = false; Player.emit('playing'); });
        videoEl.addEventListener('pause', function () { state.paused = true; Player.emit('paused'); });
        videoEl.addEventListener('waiting', function () { Player.emit('buffering', true); });
        videoEl.addEventListener('canplay', function () { Player.emit('buffering', false); });
        videoEl.addEventListener('seeking', function () { Player.emit('buffering', true); });
        videoEl.addEventListener('seeked', function () {
            state.positionMs = Math.round((videoEl.currentTime || 0) * 1000);
            Player.emit('seeked');
            Player.emit('buffering', false);
        });
        videoEl.addEventListener('ended', function () {
            state.paused = true;
            Player.emit('ended');
        });
        /* Visible only while this engine is the one playing. */
        videoEl.classList.remove('hidden');

        videoEl.addEventListener('error', function () {
            var error = videoEl.error;
            Player.emit('error', error ? ('Media error ' + error.code) : 'Media error');
        });
        return videoEl;
    }

    /* Throws the <video> away so the next one starts clean. */
    function dropVideoElement() {
        if (!videoEl) return;
        try { videoEl.pause(); videoEl.removeAttribute('src'); videoEl.load(); } catch (e) { /* ignore */ }
        if (videoEl.parentNode) videoEl.parentNode.removeChild(videoEl);
        videoEl = null;
    }

    function html5Open(options, gen) {
        var node = ensureVideoElement();
        /* An element the equalizer captured stays captured, so with the
           equalizer off a new one restores the plain audio path. */
        if (global.Eq && global.Eq.isCaptured(node) && !global.Eq.config().enabled) {
            global.Eq.release();
            dropVideoElement();
            node = ensureVideoElement();
        }
        node.classList.remove('hidden');
        paintPictureMode();
        /* Routes the element through the equalizer when it is on (js/eq.js).
           Must happen before src is set: it may switch the element to CORS. */
        if (global.Eq) { global.Eq.prepare(node); global.Eq.resume(); }
        node.src = options.url;
        state.opened = false;
        state.durationMs = 0;

        node.addEventListener('loadedmetadata', function onMeta() {
            node.removeEventListener('loadedmetadata', onMeta);
            /* Metadata for a replaced item must not seek or play the new one. */
            if (gen !== generation) return;
            state.opened = true;
            if (options.startMs > 0) {
                try { node.currentTime = options.startMs / 1000; } catch (e) { /* ignore */ }
                state.positionMs = options.startMs;
            }
            startTicker();
            if (options.autoplay === false) {
                state.paused = true;
                Player.emit('paused');
            } else {
                var p = node.play();
                if (p && p.catch) p.catch(function () { /* autoplay policy, user will press OK */ });
            }
        });
        node.load();
    }

    /* ------------------------------------------------------------ public */

    Player.hasAvplay = hasAvplay;
    /* What the settings page and the band badges ask: the engine that will
       play (before a title is opened) or the one that is playing now. */
    Object.defineProperty(Player, 'mode', {
        get: function () { return state.opened ? state.mode : desiredMode(); }
    });
    Player.engine = function () {
        return Player.mode === 'avplay' ? 'AVPlay (hardware)' : 'HTML5 <video>';
    };

    Player.open = function (options) {
        Player.close();
        state.mode = desiredMode();
        var gen = ++generation;
        state.url = options.url;
        state.item = options.item || null;
        state.mediaSource = options.mediaSource || null;
        state.playSessionId = options.playSessionId || '';
        state.positionMs = options.startMs || 0;
        state.keyframes = options.keyframes && options.keyframes.length ? options.keyframes : null;
        state.directPlay = options.directPlay === true;
        state.durationMs = 0;
        state.paused = true;
        state.opened = false;
        lastSeekTarget = null;
        lastPlaytimeAt = 0;

        showStage(true);

        if (state.mode === 'avplay') {
            try {
                avplayOpen(options, gen);
            } catch (e) {
                Player.emit('error', String(e));
            }
        } else {
            html5Open(options, gen);
        }

        /* A transcode warms up before its first segment exists, so the caller
           can ask for more patience than the bitrate budget alone gives. */
        startWatchdog(Math.max(options.stallFloorMs || 0, options.startMs > 0 ? RESUME_STALL_MS : 0));
        return Player;
    };

    Player.resume = function () {
        if (state.paused === false) return;
        if (state.mode === 'avplay' && av) {
            state.paused = false;
            try { av.play(); } catch (e) { console.warn(e); }
            /* AVPlay's own PLAYING/PAUSED events are swallowed because the flag
               is already set when they arrive, so announce the change here. */
            Player.emit('playing');
        } else if (videoEl) {
            /* The <video> element's own 'playing' listener announces it. */
            if (global.Eq) global.Eq.resume();
            var p = videoEl.play();
            if (p && p.catch) p.catch(function () {});
        }
        state.paused = false;
    };

    Player.pause = function () {
        if (state.paused) return;
        if (state.mode === 'avplay' && av) {
            state.paused = true;
            try { av.pause(); } catch (e) { console.warn(e); }
            Player.emit('paused');
        } else if (videoEl) {
            /* The element's own 'pause' listener announces it, once. */
            videoEl.pause();
        }
        state.paused = true;
    };

    /* Nearest keyframe to `ms` within 6 s for a direct MKV on AVPlay. */
    function nearestKeyframe(ms) {
        if (!state.keyframes || !state.keyframes.length) return null;
        if (state.mode !== 'avplay' || !state.directPlay) return null;
        var best = null, bestDiff = Infinity;
        for (var i = 0; i < state.keyframes.length; i++) {
            var diff = Math.abs(state.keyframes[i] - ms);
            if (diff <= 6000 && diff < bestDiff) {
                best = state.keyframes[i];
                bestDiff = diff;
            }
        }
        return best;
    }

    Player.seekTo = function (ms, snap) {
        var target = Math.max(0, Math.round(ms));
        if (snap) {
            var key = nearestKeyframe(target);
            if (key !== null) target = key;
        }
        /* Seeking past the end is out of range for AVPlay (it snaps back to
           where it was); clamp to the known title duration. */
        if (state.durationMs > 0 && target > state.durationMs) target = state.durationMs;
        state.positionMs = target;
        /* Still waiting for the first picture: measure from the new place. */
        stallBaseMs = target;
        stallArmedAt = Date.now();
        lastSeekTarget = target;
        if (state.mode === 'avplay' && av) {
            try { av.seekTo(target); } catch (e) { console.warn('seekTo', e); }
            Player.emit('seeked');
        } else if (videoEl) {
            try { videoEl.currentTime = target / 1000; } catch (e) { console.warn('seek', e); }
        }
        emitTime();
    };

    Player.setPictureMode = function (mode) {
        var value = mode === 'fill' ? 'fill' : 'original';
        if (global.Store) global.Store.setPref('pictureMode', value);
        paintPictureMode();
        return value;
    };

    Player.setSpeed = function (rate) {
        if (state.mode === 'avplay' && av && typeof av.setSpeed === 'function') {
            try { av.setSpeed(rate); } catch (e) { /* unsupported on this firmware */ }
        } else if (videoEl) {
            try { videoEl.playbackRate = rate; } catch (e) { /* ignore */ }
        }
    };

    /* The audio tracks AVPlay itself found in the stream, in container order,
       as { index, language }. Null when this is not AVPlay or the TV gave no
       track list at all. `trusted` is true only when the list also names a
       video track, i.e. it is a real listing: an empty audio list inside it
       means the TV found no audio it can decode. */
    Player.getAudioTracks = function () {
        if (state.mode !== 'avplay' || !av || typeof av.getTotalTrackInfo !== 'function') return null;

        var info;
        try { info = av.getTotalTrackInfo(); } catch (e) { return null; }
        if (!info || !info.length) return null;

        var tracks = [];
        var sawVideo = false;
        for (var i = 0; i < info.length; i++) {
            var type = String(info[i].type || '').toUpperCase();
            if (type === 'VIDEO') sawVideo = true;
            if (type !== 'AUDIO') continue;

            var language = '';
            try {
                var extra = typeof info[i].extra_info === 'string'
                    ? JSON.parse(info[i].extra_info) : (info[i].extra_info || {});
                language = extra.language || extra.track_lang || '';
            } catch (e) { /* the field is free-form on some firmware */ }
            tracks.push({ index: info[i].index, language: language });
        }
        return { tracks: tracks, trusted: sawVideo };
    };

    /* Switch the audio track of the stream that is open, without restarting
       it. False when this engine cannot, so the caller can restart instead. */
    Player.selectAudioTrack = function (avplayIndex) {
        if (state.mode !== 'avplay' || !av || typeof av.setSelectTrack !== 'function') return false;
        if (avplayIndex === undefined || avplayIndex === null || avplayIndex < 0) return false;
        try {
            av.setSelectTrack('AUDIO', avplayIndex);
            return true;
        } catch (e) {
            console.warn('setSelectTrack failed', e);
            return false;
        }
    };

    Player.getPosition = function () { return state.positionMs; };
    Player.getDuration = function () { return state.durationMs; };
    Player.isPaused = function () { return state.paused; };
    Player.isOpen = function () { return state.opened; };
    Player.getItem = function () { return state.item; };
    Player.getMediaSource = function () { return state.mediaSource; };
    Player.getPlaySessionId = function () { return state.playSessionId; };
    Player.getLastSeekTarget = function () { return lastSeekTarget; };

    Player.close = function () {
        /* Invalidate every callback the previous open left in flight. */
        generation++;
        stopTicker();
        stopWatchdog();
        if (state.mode === 'avplay' && av) {
            try { av.stop(); } catch (e) { /* not playing */ }
            try { av.close(); } catch (e) { /* not open */ }
            if (surfaceEl) surfaceEl.classList.add('hidden');
        } else if (videoEl) {
            try { videoEl.pause(); } catch (e) { /* ignore */ }
            videoEl.removeAttribute('src');
            try { videoEl.load(); } catch (e) { /* ignore */ }
            videoEl.classList.add('hidden');
        }
        state.opened = false;
        state.paused = true;
        state.positionMs = 0;
        state.durationMs = 0;
        showStage(false);
    };

    global.Player = Player;
})(window);
