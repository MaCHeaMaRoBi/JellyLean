/* Application shell: boot, routing, remote keys and the playback pipeline. */
(function (global) {
    'use strict';

    var KEY = {
        BACK: 10009,
        EXIT: 10182,
        ENTER: 13,
        LEFT: 37,
        UP: 38,
        RIGHT: 39,
        DOWN: 40,
        ESCAPE: 27,
        BACKSPACE: 8
    };

    var DIRECTIONS = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };

    var root = null;
    var stack = [];
    var mounted = null;
    var syncWired = false;
    var pendingItemId = null;

    /* ------------------------------------------------------------- routing */

    function moduleFor(name) {
        return global.Screens && global.Screens[name];
    }

    function mount(frame, restore) {
        var mod = moduleFor(frame.name);
        U.setPendingFocus(restore ? frame.memo : null);

        if (!mod || typeof mod.render !== 'function') {
            console.error('Unknown screen:', frame.name);
            if (frame.name === 'home') return;
            stack = [{ name: 'home', params: {} }];
            mount(stack[0]);
            return;
        }

        if (mounted && mounted.module && typeof mounted.module.destroy === 'function') {
            try {
                mounted.module.destroy();
            } catch (e) {
                console.error('destroy ' + mounted.name, e);
            }
        }

        U.clear(root);

        mounted = { name: frame.name, params: frame.params, module: mod };

        try {
            mod.render(root, frame.params);
        } catch (e) {
            console.error('render ' + frame.name, e);
            U.clear(root);
            root.appendChild(UI.empty('This screen failed to load. Press BACK to go home.'));
        }
    }

    function go(name, params, replace) {
        var frame = { name: name, params: params || {} };

        /* Remember where focus was so BACK lands on the same card. */
        if (stack.length) stack[stack.length - 1].memo = U.captureFocus();

        if (replace && stack.length) {
            stack[stack.length - 1] = frame;
        } else if (stack.length && stack[stack.length - 1].name === name && name === 'player') {
            /* Never stack players on top of each other. */
            stack[stack.length - 1] = frame;
        } else {
            stack.push(frame);
        }

        mount(frame);
    }

    var App = {
        go: function (name, params, options) {
            go(name, params, !!(options && options.replace));
        },

        /* Top-level destinations (tabs) restart the history at Home, so BACK from
           any tab returns Home instead of walking through every tab visited. */
        tab: function (name, params) {
            if (mounted && mounted.name === name && name === 'home') return;
            var frame = { name: name, params: params || {} };
            stack = name === 'home' ? [frame] : [{ name: 'home', params: {} }, frame];
            mount(frame);
        },

        back: function () {
            if (stack.length > 1) {
                stack.pop();
                mount(stack[stack.length - 1], true);
                return;
            }
            if (!stack.length || stack[0].name !== 'home') {
                stack = [{ name: 'home', params: {} }];
                mount(stack[0]);
            }
        },

        exitApp: function () {
            try {
                if (global.tizen && global.tizen.application) {
                    global.tizen.application.getCurrentApplication().exit();
                }
            } catch (e) {
                console.warn('exit failed', e);
            }
        }
    };

    /* --------------------------------------------------------------- keys */

    /* "Typing" means the field is in edit mode (readonly removed). A focused
       but readonly field is an ordinary focusable: arrows navigate and OK
       starts editing, so moving through a form never raises the TV keyboard. */
    function isTextInput(node) {
        return UI.textField.isEditing(node);
    }

    function bindKeys() {
        document.addEventListener('keydown', function (event) {
            /* The player screen owns every key while it is open. */
            if (mounted && mounted.name === 'player') return;

            var code = event.keyCode;
            var active = document.activeElement;

            var isBack = code === KEY.BACK || code === KEY.ESCAPE ||
                (code === KEY.BACKSPACE && !isTextInput(active));

            if (isBack) {
                event.preventDefault();
                if (isTextInput(active)) {
                    /* Leave the field (closes the TV keyboard) and land on
                       whatever sits below it, never on nothing. */
                    active.blur();
                    if (!U.moveFocus(document, 'down')) U.rescueFocus(root);
                    return;
                }
                /* Nothing to go back to before login, unless the picker was
                   opened from Settings. */
                if (mounted && mounted.name === 'setup') {
                    if (mounted.params && mounted.params.picker && stack.length > 1) {
                        App.back();
                        return;
                    }
                    App.exitApp();
                    return;
                }
                if (mounted && mounted.name === 'home' && stack.length <= 1) {
                    /* First BACK returns to the top of Home; the second leaves. */
                    var homeTab = U.$('[data-nav="home"]');
                    var onTop = !active || U.isNav(active);
                    if (!onTop && homeTab) { U.focusNode(homeTab); return; }
                    App.exitApp();
                    return;
                }
                App.back();
                return;
            }

            if (code === KEY.EXIT) {
                event.preventDefault();
                App.exitApp();
                return;
            }

            /* Focus must never be lost: if it fell to <body> (a rebuilt list, a
               closed panel) any remote key first puts it back. */
            if ((DIRECTIONS[code] || code === KEY.ENTER) && (!active || active === document.body)) {
                if (U.rescueFocus(root)) { event.preventDefault(); return; }
            }

            if (DIRECTIONS[code]) {
                var dir = DIRECTIONS[code];
                /* Inside a text field, left/right must edit the text. Up/down
                   instead leave the field, otherwise the TV's on-screen
                   keyboard traps focus and the buttons below are unreachable.
                   Keeping the input as the current node lets the spatial
                   search pick the button underneath it. */
                if (isTextInput(active) && (dir === 'left' || dir === 'right')) return;
                /* A value row (Settings → Equalizer) takes LEFT/RIGHT to step
                   its value instead of moving focus. */
                if ((dir === 'left' || dir === 'right') && active &&
                        typeof active.onAdjust === 'function') {
                    event.preventDefault();
                    active.onAdjust(dir === 'right' ? 1 : -1);
                    return;
                }
                if (U.moveFocus(document, dir)) event.preventDefault();
                return;
            }

            if (code === KEY.ENTER) {
                if (!active || isTextInput(active)) return;
                if (active.getAttribute && active.getAttribute('data-focusable') !== null) {
                    event.preventDefault();
                    active.click();
                }
            }
        }, false);
    }

    /* Samsung does not pause AVPlay when the app is hidden, so audio keeps
       playing under the TV menu after HOME or standby. Pausing here emits
       'paused', which also sends the position to the server: a TV switched off
       from the menu never gets a clean exit, and the 10 s tick is throttled
       while hidden. */
    function bindLifecycle() {
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) return;
            var P = global.Player;
            if (P && P.isOpen() && !P.isPaused()) P.pause();
        });
    }

    function registerTvKeys() {
        var tvinput = global.tizen && global.tizen.tvinput;
        if (!tvinput || !tvinput.registerKey) return;

        var keys = [
            ['MediaPlayPause', 10252],
            ['MediaPlay', 415],
            ['MediaPause', 19],
            ['MediaStop', 413],
            ['MediaFastForward', 417],
            ['MediaRewind', 412]
        ];

        for (var i = 0; i < keys.length; i++) {
            try {
                tvinput.registerKey(keys[i][0], keys[i][1]);
            } catch (e) {
                console.warn('registerKey ' + keys[i][0], e);
            }
        }
    }

    /* ------------------------------------------------------------ playback */

    /* Everything the last playback negotiated, kept so Settings can show what
       the TV actually asked the server for. The TV has no logs, so this is the
       only shot at diagnosing "audio but black picture" after the fact. */
    function describePlayback(result) {
        var source = result.source || {};
        var streams = source.MediaStreams || [];
        var video = null;
        var audio = null;

        for (var i = 0; i < streams.length; i++) {
            if (!video && streams[i].Type === 'Video') video = streams[i];
            if (!audio && streams[i].Type === 'Audio') audio = streams[i];
        }

        function codec(stream) {
            if (!stream) return '?';
            var label = stream.Codec || '?';
            if (stream.Width && stream.Height) label += ' ' + stream.Width + '\u00d7' + stream.Height;
            if (stream.Codec === 'h264' && stream.Level) label += ' L' + (stream.Level / 10);
            if (stream.BitDepth && stream.BitDepth > 8) label += ' ' + stream.BitDepth + '-bit';
            return label;
        }

        return {
            method: result.method,
            container: source.Container || '?',
            video: codec(video),
            audio: audio
                ? (audio.Codec || '?') + (audio.Channels ? ' ' + audio.Channels + 'ch' : '')
                : '?',
            bitrate: video && video.BitRate ? Math.round(video.BitRate / 1000) + 'k' : '?',
            at: Date.now()
        };
    }

    /* The source streams describe the file, not what the transcoder emits, so a
       4K HEVC remux would report "hevc 3840x2160" even while the TV receives
       1080p H.264. Ask the master playlist for the real target and attach it to
       the same record, unless another playback has already replaced it. */
    function watchTranscodeOutput(record, url) {
        Api.transcodeOutput(Api.withApiKey(url)).then(function (output) {
            if (!output || !output.resolution || App.lastPlayback !== record) return;
            record.output = output.resolution + ' @ ' + output.bitrate + ' Mbps';
        });
    }

    App.lastPlayback = null;

    /* Start in the viewer's language. Direct play always opens the container's
       default track, so a different one has to be selected afterwards (AVPlay
       can do that itself for tracks the TV decodes) or negotiated up front (a
       server stream takes AudioStreamIndex). Nothing is done when the viewer has
       no preference or the file lacks the language. Explicit tracks still
       need to be applied inside AVPlay when the server chooses direct play. */
    function chooseStartAudio(item, opts, result, base) {
        if (!result || !result.source || !global.AudioPrefs) return result;

        var explicit = opts.audioIndex !== undefined && opts.audioIndex !== null;
        var want = explicit ? AudioPrefs.pick(result.source, opts.audioIndex)
            : AudioPrefs.preferredStream(item, result.source, {
                surround: base.surround,
                flac: base.flac,
                html5: Player.mode !== 'avplay'
            });
        if (!want) return result;
        if (explicit && want.Index !== opts.audioIndex) return result;

        if (result.method === 'DirectPlay') {
            if (Player.mode === 'avplay' && AudioPrefs.directPlayable(want, base.surround, base.flac)) {
                result.audioIndex = want.Index;
                result.audioInPlace = true;
                return result;
            }
        }
        if (explicit) return result;
        if (result.method !== 'DirectPlay') {
            var current = result.source.DefaultAudioStreamIndex;
            var have = AudioPrefs.pick(result.source, current);
            if (have && have.Index === want.Index) return result;
        }

        /* Needs the server: renegotiate for that track. The outcome replaces
           the first one only when it actually came back. */
        return Api.negotiate(item.Id, {
            startTicks: base.startTicks,
            forceTranscode: base.forceTranscode || result.subtitleIndex >= 0,
            disableDirectPlay: true,
            maxBitrate: base.maxBitrate,
            surround: base.surround,
            hevc: base.hevc,
            uhd: base.uhd,
            flac: base.flac,
            html5: Player.mode !== 'avplay',
            subtitleIndex: result.subtitleIndex,
            audioIndex: want.Index,
            mediaSourceId: result.source.Id
        }).then(function (next) {
            if (!next || !next.source) return result;
            next.subtitleIndex = result.subtitleIndex;
            next.audioIndex = want.Index;
            return next;
        }).catch(function () { return result; });
    }

    App.playItem = function (item, options) {
        if (!item || !item.Id) return Promise.resolve();

        var opts = options || {};
        var startMs;

        if (opts.startMs !== undefined && opts.startMs !== null) {
            startMs = opts.startMs;
        } else if (opts.startTicks !== undefined && opts.startTicks !== null) {
            startMs = U.ticksToMs(opts.startTicks);
        } else {
            startMs = U.ticksToMs((item.UserData && item.UserData.PlaybackPositionTicks) || 0);
        }
        startMs = Math.max(0, Math.round(startMs));

        var startTicks = U.msToTicks(startMs);
        pendingItemId = item.Id;

        /* In a group, publishing the new queue is what makes everybody follow.
           The local player opens right away and the echoed queue event is
           ignored by App.wireSyncPlay because the item already matches. */
        if (SyncPlay.isEnabled() && !opts.fromGroup) {
            SyncPlay.startGroupPlayback(item.Id, startTicks);
        }

        var forceTranscode = opts.forceTranscode !== undefined
            ? !!opts.forceTranscode
            : Store.pref('forceTranscode', false);

        /* A saved image track can only be shown by a transcode with that track
           burned in, so discover the source first, then renegotiate with its
           id and index. Text tracks need no second call. */
        var maxBitrate = Store.pref('maxBitrate', 0);

        /* What the TV is told it can decode: Settings > Playback. */
        var surround = Store.pref('audioOutput', 'surround') !== 'stereo';
        var hevc = Store.pref('allowHevc', false) === true;
        var uhd = Store.pref('maxResolution', '1080') === '4k';
        var flac = Store.pref('allowFlac', false) === true;
        /* HTML5 <video> does not inherit the TV's AVPlay decoding claims. */
        var html5Engine = Player.mode !== 'avplay';

        return Api.negotiate(item.Id, {
            startTicks: startTicks,
            forceTranscode: forceTranscode,
            disableDirectPlay: opts.disableDirectPlay,
            maxBitrate: maxBitrate,
            surround: surround,
            hevc: hevc,
            uhd: uhd,
            flac: flac,
            html5: html5Engine,
            subtitleIndex: opts.subtitleIndex,
            audioIndex: opts.audioIndex,
            mediaSourceId: opts.mediaSourceId
        }).then(function (result) {
            if (!result || !result.source) {
                throw new Error('the server returned no media sources');
            }

            if (opts.subtitleIndex !== undefined && opts.subtitleIndex !== null &&
                    opts.subtitleIndex >= 0) {
                result.subtitleIndex = opts.subtitleIndex;
            }

            var noIndex = opts.subtitleIndex === undefined || opts.subtitleIndex === null ||
                opts.subtitleIndex < 0;
            var image = noIndex && global.Subtitles
                ? Subtitles.imagePreference(item, result.source)
                : null;

            if (!image) return result;

            return Api.negotiate(item.Id, {
                startTicks: startTicks,
                forceTranscode: true,
                maxBitrate: maxBitrate,
                surround: surround,
                hevc: hevc,
                uhd: uhd,
                flac: flac,
                html5: html5Engine,
                subtitleIndex: image.Index,
                audioIndex: opts.audioIndex,
                mediaSourceId: result.source.Id
            }).then(function (burned) {
                if (!burned || !burned.source) return result;
                burned.subtitleIndex = image.Index;
                return burned;
            }).catch(function () {
                /* Keep the picture playing without the track rather than
                   refusing to start the item. The picker can try again. */
                return result;
            });
        }).then(function (result) {
            return chooseStartAudio(item, opts, result, {
                startTicks: startTicks,
                forceTranscode: forceTranscode,
                maxBitrate: maxBitrate,
                surround: surround,
                hevc: hevc,
                uhd: uhd,
                flac: flac
            });
        }).then(function (result) {
            if (!result || !result.source) {
                throw new Error('the server returned no media sources');
            }

            App.lastPlayback = describePlayback(result);

            if (result.method === 'Transcode' && result.url) {
                watchTranscodeOutput(App.lastPlayback, result.url);
            }

            var output = result.method === 'Transcode' ? Api.transcodeInfo(result.url) : null;
            go('player', {
                item: item,
                source: result.source,
                url: Api.withApiKey(result.url),
                playMethod: result.method,
                playSessionId: result.playSessionId,
                startMs: startMs,
                subtitleIndex: result.subtitleIndex,
                audioIndex: result.audioIndex !== undefined ? result.audioIndex : opts.audioIndex,
                audioInPlace: !!result.audioInPlace,
                allowVideoFallback: !forceTranscode && !(result.subtitleIndex >= 0) &&
                    hevc && !!output && /^(hevc|h265)$/i.test(output.videoCodec),
                retriedTranscode: !!opts.retriedTranscode
            });
            pendingItemId = null;
        }).catch(function (err) {
            pendingItemId = null;
            U.toast('Could not start playback: ' + (err && err.message ? err.message : 'unknown error'));
            /* A failed restart happens after the player has torn itself down,
               so the remote would be dead on a blank screen. Return to the
               screen that asked for playback. */
            if (mounted && mounted.name === 'player') App.back();
        });
    };

    App.playItemById = function (itemId, startMs, fromGroup) {
        return Api.item(itemId).then(function (item) {
            return App.playItem(item, { startMs: startMs || 0, fromGroup: !!fromGroup });
        }).catch(function (err) {
            U.toast('Could not load that item: ' + (err && err.message ? err.message : 'error'));
        });
    };

    /* ------------------------------------------------------------- syncplay */

    function wireSyncPlay() {
        if (syncWired) return;
        syncWired = true;

        SyncPlay.on('load', function (payload) {
            if (!payload || !payload.itemId) return;

            var playing = Player.getItem();
            var startMs = U.ticksToMs(payload.startTicks || 0);

            /* The echoed queue for an item this client already asked to play. */
            if (pendingItemId === payload.itemId) return;

            if (playing && playing.Id === payload.itemId && mounted && mounted.name === 'player') {
                if (Math.abs(Player.getPosition() - startMs) > 1500) Player.seekTo(startMs);
                return;
            }

            App.playItemById(payload.itemId, startMs, true);
        });

        SyncPlay.on('stop', function () {
            if (mounted && mounted.name === 'player' &&
                    global.Screens.player && typeof global.Screens.player.stop === 'function') {
                global.Screens.player.stop();
            }
        });

        SyncPlay.on('notice', function (message) {
            if (Store.pref('syncPlayNotices', true)) U.toast(message);
        });

        SyncPlay.on('disabled', function () {
            U.toast('SyncPlay group ended');
        });
    }

    /* ---------------------------------------------------------------- boot */

    /* Every account change starts from a blank session: the old socket, the
       cached Seerr status and the screen stack all belong to the old viewer. */
    function resetSession() {
        SyncPlay.disconnect();
        if (global.Seerr) Seerr.reset();
        UI.resetViews();
        pendingItemId = null;
        stack = [];
    }

    function configureAuth(auth) {
        Api.configure({
            serverUrl: auth.serverUrl,
            token: auth.token,
            userId: auth.userId,
            deviceId: Store.deviceId(),
            deviceName: Store.deviceName()
        });
    }

    function startApp() {
        stack = [{ name: 'home', params: {} }];
        wireSyncPlay();
        SyncPlay.connect();
        mount(stack[0]);
    }

    App.afterLogin = function () {
        resetSession();
        startApp();
    };

    /* Switch to an account already stored on this TV. */
    App.switchAccount = function (id) {
        var account = Store.switchAccount(id);
        if (!account) return false;
        resetSession();
        configureAuth(account);
        startApp();
        return true;
    };

    App.logout = function () {
        SyncPlay.disconnect();
        UI.resetViews();
        /* Revoke the Seerr session before the Jellyfin token is gone; the
           local Seerr key is cleared with the rest of the auth state. */
        if (global.Seerr) Seerr.disconnect();
        Api.logout();
        Store.clearAuth();
        pendingItemId = null;
        stack = [];
        /* Setup shows the picker when another account is still stored. */
        go('setup', {}, true);
    };

    /* Tizen 2.3/2.4 (2015-2016 TVs) run WebKit r152340, which has neither
       Promise nor fetch: the first request throws before it leaves the TV, so
       Connect looks dead and the server sees nothing. Say why instead. */
    function tooOldTv() {
        if (global.Promise && global.fetch) return '';
        var match = /Tizen\s+([\d.]+)/i.exec(global.navigator.userAgent || '');
        return 'This TV runs ' + (match ? 'Tizen ' + match[1] : 'a browser') +
            ' without Promise and fetch.\nJellyLean needs Tizen 3.0 (2017) or newer.';
    }

    App.init = function () {
        var unsupported = tooOldTv();
        if (unsupported) {
            if (global.__bootLog) global.__bootLog(unsupported);
            return;
        }

        root = U.$('#app');
        U.listen();
        if (!root) {
            console.error('#app is missing');
            return;
        }

        bindKeys();
        bindLifecycle();
        registerTvKeys();

        /* A dead token must not leave every screen stuck on HTTP 401, and it
           must drop only the account that failed: another viewer on this TV
           keeps their login. */
        Api.onUnauthorized(function () {
            var others = Store.accounts().length > 1;
            resetSession();
            Store.clearAuth();
            go('setup', {}, true);
            U.toast(others ? 'Your session expired. Choose another profile.'
                : 'Your session expired. Sign in again.');
        });

        if (!Store.isLoggedIn()) {
            go('setup');
            return;
        }

        configureAuth(Store.auth());

        /* Validate the stored token once; a server that is merely offline still
           lets the user into the UI, where the retry buttons live. */
        Api.currentUser().then(function () {
            startApp();
        }).catch(function (err) {
            if (err && err.status === 401) {
                Store.clearAuth();
                stack = [];
                go('setup', {}, true);
                return;
            }
            startApp();
        });
    };

    global.App = App;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', App.init);
    } else {
        App.init();
    }
})(window);
