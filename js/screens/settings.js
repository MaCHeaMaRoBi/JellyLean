/* Client settings and diagnostics. */
(function (global) {
    'use strict';

    window.Screens = window.Screens || {};

    /* Sign Out is two presses: one stray OK must not wipe the session. */
    var signOutTimer = null;

    /* The TV gives us no logs, so the last negotiated stream is the only way to
       tell "the server sent 1440p" from "the TV refused to decode it". */
    function lastPlaybackLine() {
        var last = App.lastPlayback;
        if (!last) return '';

        return 'Last playback: <b>' + U.esc(last.method) + '</b> ' +
            U.esc(last.container) + ' \u00b7 ' +
            U.esc(last.video) +
            (last.output ? ' \u2192 ' + U.esc(last.output) + ' (actual)' : '') +
            ' \u00b7 ' + U.esc(last.audio) + ' \u00b7 ' +
            U.esc(last.bitrate) + ' (source)';
    }

    function section(title) {
        return U.el('h2', 'section-title', title);
    }

    /* A row that cycles through a fixed set of values on OK. */
    function choiceRow(label, hint, options, value, onSelect, icon) {
        var index = 0;
        for (var i = 0; i < options.length; i++) {
            if (options[i].value === value) index = i;
        }
        var row = UI.listRow({
            title: label, desc: hint, icon: icon, value: options[index].label,
            key: 'set-' + label,
            onClick: function () {
                index = (index + 1) % options.length;
                row.setValue(options[index].label);
                onSelect(options[index].value);
            }
        });
        return row;
    }

    function toggleRow(label, hint, isOn, onToggle, icon) {
        var row = UI.listRow({
            title: label, desc: hint, icon: icon, value: isOn ? 'On' : 'Off',
            key: 'set-' + label,
            onClick: function () {
                isOn = !isOn;
                row.setValue(isOn ? 'On' : 'Off');
                onToggle(isOn);
            }
        });
        return row;
    }

    /* A row whose value LEFT/RIGHT steps; OK steps it up as well. Holding a
       direction speeds up, so a long range is still a short press. `step`
       gets (direction, speed) and returns the new value's label. */
    function stepperRow(label, hint, key, value, step, icon) {
        var lastAt = 0;
        var streak = 0;
        var row = UI.listRow({
            title: label, desc: hint, icon: icon, value: '\u2039 ' + value + ' \u203a', key: key,
            onClick: function () { adjust(1); }
        });
        function adjust(direction) {
            var now = Date.now();
            streak = now - lastAt < 250 ? streak + 1 : 0;
            lastAt = now;
            var speed = streak > 30 ? 20 : streak > 15 ? 5 : streak > 5 ? 2 : 1;
            row.setValue('\u2039 ' + step(direction, speed) + ' \u203a');
        }
        row.onAdjust = adjust;
        return row;
    }

    /* Parametric EQ: preamp plus any number of bands. Each band has a type
       (Peak, shelves, pass filters, notch) and its own frequency, gain and Q;
       rows a type ignores are left out. Adding, removing or retyping a band
       rebuilds the band list and puts focus back where the viewer was. */
    function equalizerSection(list) {
        var STEP_HINT = '\u25c0 \u25b6 to adjust, hold to go faster.';
        var box = U.el('div', 'eq-bands');
        list.appendChild(box);

        function render(focusKey) {
            while (box.firstChild) box.removeChild(box.firstChild);
            var cfg = Eq.config();

            function presetLabel() {
                var id = Eq.presetOf(Eq.config());
                return id === 'custom' ? 'Custom' : Eq.presetById(id).label;
            }

            function stepPreset(direction) {
                var current = Eq.presetOf(Eq.config());
                var index = -1;
                for (var p = 0; p < Eq.PRESETS.length; p++) {
                    if (Eq.PRESETS[p].id === current) index = p;
                }
                var next;
                if (index < 0) next = direction > 0 ? 0 : Eq.PRESETS.length - 1;
                else next = (index + direction + Eq.PRESETS.length) % Eq.PRESETS.length;
                Eq.applyPreset(Eq.PRESETS[next].id);
                render('set-eq-preset');
                U.toast('Equalizer preset: ' + Eq.PRESETS[next].label);
            }

            var presetRow = UI.listRow({
                title: 'Equalizer preset',
                desc: 'A starting point: Flat, Bass boost, Voice, Clarity or Night. OK or \u25c0 \u25b6 to change; editing any band makes it Custom.',
                icon: 'audio', value: presetLabel(), key: 'set-eq-preset',
                onClick: function () { stepPreset(1); }
            });
            presetRow.onAdjust = stepPreset;
            box.appendChild(presetRow);

            function refreshPreset() { presetRow.setValue(presetLabel()); }

            box.appendChild(stepperRow(
                'EQ preamp',
                'Overall level before the bands. Lower it when boosting so loud scenes do not clip. ' + STEP_HINT,
                'set-eq-preamp', Eq.dbLabel(cfg.preamp),
                function (dir, speed) {
                    var now = Eq.config().preamp;
                    var next = Eq.setPreamp(Eq.stepGain(now, dir, speed, Eq.LIMITS.preamp));
                    refreshPreset();
                    return Eq.dbLabel(next);
                }, 'audio'
            ));

            if (!cfg.bands.length) {
                var empty = statusBlock('set-eq-empty', 'No equalizer bands');
                empty.line.textContent = 'No bands yet. Add one below; you can add as many as you like.';
                box.appendChild(empty.box);
            }

            for (var i = 0; i < cfg.bands.length; i++) {
                (function (index, band) {
                    var n = index + 1;
                    var info = Eq.typeInfo(band.type);
                    var head = section('Band ' + n + '  \u00b7  ' + Eq.bandSummary(band));
                    box.appendChild(head);
                    function refreshHead(b) { head.textContent = 'Band ' + n + '  \u00b7  ' + Eq.bandSummary(b); }

                    var typeIndex = 0;
                    for (var t = 0; t < Eq.TYPES.length; t++) if (Eq.TYPES[t].value === band.type) typeIndex = t;
                    function setType(next) {
                        typeIndex = (next + Eq.TYPES.length) % Eq.TYPES.length;
                        Eq.setBand(index, 'type', Eq.TYPES[typeIndex].value);
                        render('set-eq-' + n + '-type');
                    }
                    var typeRow = UI.listRow({
                        title: 'Band ' + n + ' type',
                        desc: 'Peak, Low shelf, High shelf, Low pass, High pass, Band pass or Notch. OK or \u25c0 \u25b6 to change.',
                        icon: 'audio', value: info.label, key: 'set-eq-' + n + '-type',
                        onClick: function () { setType(typeIndex + 1); }
                    });
                    typeRow.onAdjust = function (dir) { setType(typeIndex + dir); };
                    box.appendChild(typeRow);

                    box.appendChild(stepperRow(
                        'Band ' + n + ' frequency',
                        (info.gain ? 'Centre or corner frequency, 20 Hz to 20 kHz. ' : 'Cutoff or centre frequency, 20 Hz to 20 kHz. ') + STEP_HINT,
                        'set-eq-' + n + '-freq', Eq.hzLabel(band.freq),
                        function (dir, speed) {
                            var b = Eq.config().bands[index];
                            b = Eq.setBand(index, 'freq', Eq.stepFreq(b.freq, dir, speed));
                            refreshHead(b);
                            refreshPreset();
                            return Eq.hzLabel(b.freq);
                        }, 'audio'
                    ));

                    if (info.gain) {
                        box.appendChild(stepperRow(
                            'Band ' + n + ' gain',
                            '\u221224 to +24 dB in 0.5 dB steps. ' + STEP_HINT,
                            'set-eq-' + n + '-gain', Eq.dbLabel(band.gain),
                            function (dir, speed) {
                                var b = Eq.config().bands[index];
                                b = Eq.setBand(index, 'gain', Eq.stepGain(b.gain, dir, speed, Eq.LIMITS.gain));
                                refreshHead(b);
                                refreshPreset();
                                return Eq.dbLabel(b.gain);
                            }, 'audio'
                        ));
                    }

                    if (info.q) {
                        box.appendChild(stepperRow(
                            'Band ' + n + ' Q',
                            'Width: low Q is broad and gentle, high Q is narrow (0.1 to 30). ' + STEP_HINT,
                            'set-eq-' + n + '-q', Eq.qLabel(band.q),
                            function (dir, speed) {
                                var b = Eq.config().bands[index];
                                b = Eq.setBand(index, 'q', Eq.stepQ(b.q, dir, speed));
                                refreshHead(b);
                                refreshPreset();
                                return Eq.qLabel(b.q);
                            }, 'audio'
                        ));
                    }

                    box.appendChild(UI.buttonRow([UI.button({
                        label: 'Remove band ' + n, icon: 'close', key: 'set-eq-' + n + '-remove',
                        onClick: function () {
                            Eq.removeBand(index);
                            var left = Eq.config().bands.length;
                            render(left ? 'set-eq-' + Math.min(n, left) + '-type' : 'set-eq-add');
                        }
                    })], { className: 'pad' }));
                })(i, cfg.bands[i]);
            }

            box.appendChild(UI.buttonRow([
                UI.button({
                    label: 'Add band', icon: 'plus', primary: true, key: 'set-eq-add',
                    onClick: function () {
                        var index = Eq.addBand();
                        render('set-eq-' + (index + 1) + '-type');
                    }
                }),
                UI.button({
                    label: 'Reset equalizer', icon: 'refresh', key: 'set-eq-reset',
                    onClick: function () {
                        Eq.reset();
                        render('set-eq-add');
                        U.toast('Equalizer reset: no bands, preamp 0 dB');
                    }
                })
            ], { className: 'pad' }));

            if (focusKey) {
                var target = box.querySelector('[data-key="' + focusKey + '"]');
                if (target) U.focusNode(target);
            }
        }

        render();
    }

    /* Read-only status text is one focus stop so DOWN reveals it. */
    function statusBlock(key, label) {
        var box = U.el('div', 'diagnostics');
        UI.focusable(box, label);
        box.setAttribute('data-key', key);
        box.setAttribute('data-row', key);
        var line = U.el('div', 'status-line');
        box.appendChild(line);
        return { box: box, line: line };
    }

    window.Screens.settings = {
        render: function (container) {
            var auth = Store.auth();

            var shell = UI.screenShell({ backdrop: false, className: 'deep' });
            container.appendChild(shell.screen);
            var page = shell.scroll;

            var head = U.el('div', 'page-head');
            var titles = U.el('div', 'grow');
            titles.appendChild(U.el('h1', 'title', 'Settings'));
            titles.appendChild(U.el('div', 'count',
                (auth.userName || auth.userId) + '  ·  ' + auth.serverUrl));
            head.appendChild(titles);
            page.appendChild(head);

            var list = U.el('div', 'list');
            page.appendChild(list);

            list.appendChild(section('Playback'));
            var engineChoice = Store.pref('engine', 'auto');
            if (engineChoice === 'avplay' && !Player.hasAvplay) engineChoice = 'auto';
            var engineOptions = [{ value: 'auto', label: 'Auto' }];
            if (Player.hasAvplay) engineOptions.push({ value: 'avplay', label: 'AVPlay' });
            engineOptions.push({ value: 'html5', label: 'HTML5' });
            list.appendChild(choiceRow(
                'Playback engine',
                'Auto uses AVPlay, the TV\u2019s hardware decoder, when there is one, and the HTML5 player in a browser. AVPlay handles more formats; HTML5 is the app\u2019s own player, and the equalizer works only there.',
                engineOptions,
                engineChoice,
                function (value) {
                    Store.setPref('engine', value);
                    U.toast('Takes effect on the next playback');
                },
                'tv'
            ));
            list.appendChild(toggleRow(
                'Auto-skip intros',
                'Jump past detected intros without asking (Intro Skipper / Media Segments).',
                Store.pref('autoSkipIntro', false),
                function (value) { Store.setPref('autoSkipIntro', value); },
                'skip'
            ));
            list.appendChild(toggleRow(
                'Force transcoding',
                'Always convert to HLS H.264. Use this if direct play shows a black screen or no audio.',
                Store.pref('forceTranscode', false),
                function (value) {
                    Store.setPref('forceTranscode', value);
                    U.toast('Takes effect on the next playback');
                },
                'transcode'
            ));
            list.appendChild(choiceRow(
                'Maximum bitrate',
                'Caps the video bitrate. Anything above it is transcoded by the server, so it also saves bandwidth on a slow network or Wi-Fi.',
                [
                    { value: 0, label: 'No limit' },
                    { value: 40, label: '40 Mbps' },
                    { value: 20, label: '20 Mbps' },
                    { value: 12, label: '12 Mbps' },
                    { value: 8, label: '8 Mbps' },
                    { value: 4, label: '4 Mbps' },
                    { value: 2, label: '2 Mbps' }
                ],
                Store.pref('maxBitrate', 0),
                function (value) {
                    Store.setPref('maxBitrate', value);
                    U.toast('Takes effect on the next playback');
                },
                'transcode'
            ));
            list.appendChild(choiceRow(
                'Maximum resolution',
                '1080p suits a Full HD panel: anything larger is transcoded down. Pick 4K on a 4K TV to direct play UHD files (HEVC also needs Allow HEVC direct play) and to let transcodes stay at 3840x2160.',
                [
                    { value: '1080', label: '1080p' },
                    { value: '4k', label: '4K' }
                ],
                Store.pref('maxResolution', '1080'),
                function (value) {
                    Store.setPref('maxResolution', value);
                    U.toast('Takes effect on the next playback');
                },
                'tv'
            ));
            list.appendChild(choiceRow(
                'Audio output',
                'Surround keeps up to 5.1 channels and needs a soundbar or receiver on HDMI ARC or optical, with the TV set to pass sound through. Stereo has the server mix everything down to two channels.',
                [
                    { value: 'surround', label: 'Surround (5.1)' },
                    { value: 'stereo', label: 'Stereo' }
                ],
                Store.pref('audioOutput', 'surround'),
                function (value) {
                    Store.setPref('audioOutput', value);
                    U.toast('Takes effect on the next playback');
                },
                'audio'
            ));
            list.appendChild(choiceRow(
                'Audio language',
                'Start movies and episodes in this language when the file has it. A track you pick in the player is remembered for that movie or series.',
                AudioPrefs.LANGUAGES,
                AudioPrefs.canon(Store.pref('audioLanguage', '')),
                function (value) {
                    Store.setPref('audioLanguage', value);
                    U.toast('Takes effect on the next playback');
                },
                'audio'
            ));
            list.appendChild(toggleRow(
                'Allow HEVC direct play',
                'Let the TV play H.265 files itself instead of the server converting them to H.264. If a movie shows sound with a black picture, turn this off.',
                Store.pref('allowHevc', false) === true,
                function (value) {
                    Store.setPref('allowHevc', value);
                    U.toast('Takes effect on the next playback');
                },
                'transcode'
            ));
            list.appendChild(toggleRow(
                'Allow FLAC direct play',
                'Let the TV decode FLAC audio itself instead of the server converting it. Newer Tizen TVs can; if a movie plays without sound, turn this off.',
                Store.pref('allowFlac', false) === true,
                function (value) {
                    Store.setPref('allowFlac', value);
                    U.toast('Takes effect on the next playback');
                },
                'audio'
            ));
            list.appendChild(toggleRow(
                'Autoplay next episode',
                'When an episode ends, offer the next one with a 10 second countdown.',
                Store.pref('autoAdvance', true),
                function (value) { Store.setPref('autoAdvance', value); },
                'forward'
            ));

            list.appendChild(section('Subtitles'));
            list.appendChild(choiceRow(
                'Subtitle size',
                'How tall the drawn text subtitles are. Large is easier to read from the far end of a big room.',
                [
                    { value: 'small', label: 'Small' },
                    { value: 'medium', label: 'Medium' },
                    { value: 'large', label: 'Large' }
                ],
                Store.pref('subtitleSize', 'medium'),
                function (value) {
                    Store.setPref('subtitleSize', value);
                    U.toast('Takes effect on the next playback');
                },
                'captions'
            ));
            list.appendChild(choiceRow(
                'Subtitle background',
                'A backdrop behind the subtitle text makes it easier to read over bright scenes. Soft dims the picture slightly; Opaque is solid black.',
                [
                    { value: 'none', label: 'None' },
                    { value: 'soft', label: 'Soft' },
                    { value: 'opaque', label: 'Opaque' }
                ],
                Store.pref('subtitleBg', 'none'),
                function (value) {
                    Store.setPref('subtitleBg', value);
                    U.toast('Takes effect on the next playback');
                },
                'captions'
            ));

            list.appendChild(section('Equalizer'));
            list.appendChild(toggleRow(
                'Equalizer',
                'Shape the sound with a parametric EQ: as many bands as you like, each with its own type, frequency, gain and Q. Changes apply right away.',
                Eq.config().enabled,
                function (value) { Eq.setEnabled(value); },
                'audio'
            ));
            if (!Eq.canProcess()) {
                var eqNote = statusBlock('set-eq-note', 'Equalizer availability');
                eqNote.line.innerHTML = Player.mode === 'avplay'
                    ? 'The equalizer cannot reach <b>AVPlay</b>: the TV plays sound through its own hardware path, which apps cannot filter. Settings are kept, but they shape sound only on the HTML5 engine. Use the TV\u2019s own Sound settings (Expert Settings \u2192 Equalizer) for now.'
                    : 'This browser has no Web Audio support, so the equalizer has no effect.';
                list.appendChild(eqNote.box);
            }
            equalizerSection(list);

            list.appendChild(section('SyncPlay'));
            list.appendChild(toggleRow(
                'SyncPlay notifications',
                'Show a message when somebody joins or leaves your group.',
                Store.pref('syncPlayNotices', true),
                function (value) { Store.setPref('syncPlayNotices', value); },
                'users'
            ));

            list.appendChild(section('Discover'));
            list.appendChild(choiceRow(
                'Where to Watch region',
                'Streaming availability on Discover comes from JustWatch via TMDB. Auto follows the TV language.',
                [
                    { value: '', label: 'Auto' },
                    { value: 'US', label: 'United States' },
                    { value: 'GB', label: 'United Kingdom' },
                    { value: 'RO', label: 'Romania' },
                    { value: 'DE', label: 'Germany' },
                    { value: 'FR', label: 'France' },
                    { value: 'NL', label: 'Netherlands' },
                    { value: 'ES', label: 'Spain' },
                    { value: 'IT', label: 'Italy' },
                    { value: 'PL', label: 'Poland' },
                    { value: 'CA', label: 'Canada' },
                    { value: 'AU', label: 'Australia' }
                ],
                Store.pref('watchRegion', ''),
                function (value) { Store.setPref('watchRegion', value); },
                'tv'
            ));

            /* Three ways to connect Seerr. Nothing is typed here: each option opens
               its own short screen (js/screens/seerr-connect.js) that asks only
               for what that option needs. */
            list.appendChild(UI.listRow({
                title: 'Seerr address',
                desc: 'Where Seerr runs on your network. Quick Connect, the Jellyfin password and an API key all use it.',
                icon: 'compass',
                value: (global.Seerr && Seerr.url()) || 'Not set',
                key: 'set-seerr-address',
                onClick: function () { App.go('seerrConnect', { method: 'address' }); }
            }));

            var seerr = statusBlock('set-seerr', 'Seerr discovery status');
            list.appendChild(seerr.box);

            function checkSeerr(force) {
                if (!global.Seerr) {
                    seerr.line.textContent = 'Seerr discovery: client not loaded.';
                    return;
                }
                if (!Seerr.configured()) {
                    seerr.line.innerHTML = 'Seerr discovery: <b>Not connected</b>' +
                        '<br>Choose Quick Connect, or use your Jellyfin password or an API key.';
                    return;
                }
                seerr.line.textContent = 'Checking Seerr\u2026';
                Seerr.status(force).then(function (status) {
                    if (status && status.available) {
                        seerr.line.innerHTML = 'Seerr discovery: <b>Connected</b>' +
                            (status.user && (status.user.displayName || status.user.username)
                                ? ' as ' + U.esc(status.user.displayName || status.user.username) : '') +
                            ' \u00b7 ' + (Seerr.mode() === 'session' ? 'Jellyfin sign-in' : 'API key');
                        return;
                    }
                    var why = status && status.error && status.error.status
                        ? status.error.message
                        : 'could not reach ' + U.esc(Seerr.url());
                    seerr.line.innerHTML = 'Seerr discovery: <b>Not reachable</b>' +
                        '<br>' + U.esc(why) + '.';
                }).catch(function () {
                    seerr.line.textContent = 'Seerr discovery: could not check Seerr.';
                });
            }

            function connectButton(label, icon, method, primary) {
                return UI.button({
                    label: label, icon: icon, primary: !!primary, key: 'set-seerr-' + method,
                    onClick: function () { App.go('seerrConnect', { method: method }); }
                });
            }
            var forget = UI.button({
                label: 'Disconnect Seerr', icon: 'logout', key: 'set-seerr-off',
                onClick: function () {
                    Seerr.disconnect().then(function () {
                        U.toast('Seerr disconnected');
                        checkSeerr(false);
                    });
                }
            });
            list.appendChild(UI.buttonRow([
                connectButton('Quick Connect', 'users', 'quick', true),
                connectButton('Use Jellyfin Password', 'users', 'password')
            ], { className: 'pad' }));
            list.appendChild(UI.buttonRow([
                connectButton('Use API Key', 'check', 'key'),
                forget
            ], { className: 'pad' }));
            checkSeerr(true);

            list.appendChild(section('Server & Device'));
            var device = statusBlock('set-device', 'Server and device details');
            device.line.innerHTML = 'Engine: <b>' + (Player.mode === 'avplay' ? 'AVPlay (native)' : 'HTML5 (development fallback)') + '</b>' +
                (Store.pref('engine', 'auto') === 'auto' ? ' (automatic)' : ' (chosen in Settings)') +
                '<br>Device ID: ' + U.esc(Store.deviceId().slice(0, 12)) + '…' +
                '<br>Client: JellyLean ' + Api.version +
                (lastPlaybackLine() ? '<br>' + lastPlaybackLine() : '');
            list.appendChild(device.box);

            var checkBtn = UI.button({ label: 'Test Server', icon: 'check', key: 'set-test' });
            checkBtn.onclick = function () {
                UI.iconize(checkBtn, 'check', 'Testing…');
                Api.publicInfo(Api.base).then(function (info) {
                    UI.iconize(checkBtn, 'check', 'Test Server');
                    U.toast('Connected to ' + (info.ServerName || 'Jellyfin') + ' ' + (info.Version || ''));
                }).catch(function (err) {
                    UI.iconize(checkBtn, 'check', 'Test Server');
                    U.toast('Server unreachable: ' + (err.message || 'error'));
                });
            };
            var switchUser = UI.button({
                label: 'Switch user', icon: 'users', key: 'set-switch-user'
            });
            switchUser.onclick = function () {
                App.go('setup', { picker: true });
            };
            var signOut = UI.button({
                label: 'Sign Out', icon: 'logout', key: 'set-signout'
            });
            signOut.onclick = function () {
                if (signOutTimer) {
                    clearTimeout(signOutTimer);
                    signOutTimer = null;
                    App.logout();
                    return;
                }
                UI.iconize(signOut, 'logout', 'Press OK again');
                signOut.setAttribute('aria-label', 'Press OK again to sign out');
                signOutTimer = setTimeout(function () {
                    signOutTimer = null;
                    UI.iconize(signOut, 'logout', 'Sign Out');
                    signOut.setAttribute('aria-label', 'Sign Out');
                }, 4000);
            };
            page.appendChild(UI.buttonRow([checkBtn, switchUser, signOut], { className: 'pad' }));
            page.appendChild(U.el('div', 'shelf-end'));

            U.focusFirst(container);
        },

        destroy: function () {
            if (signOutTimer) { clearTimeout(signOutTimer); signOutTimer = null; }
        }
    };
})(window);
