/* Parametric equalizer.
   Settings live in the device pref 'eq': { enabled, preamp, bands: [...] },
   any number of bands, each { type, freq, gain, q }. The filters are Web
   Audio BiquadFilter nodes, so they can only shape sound that passes through
   a <video> element: the HTML5 engine. AVPlay decodes and outputs audio in
   the TV's native pipeline, which no web API can tap, so there the EQ is
   stored but inert (Settings says so). Named Eq because nothing in the page
   uses that name. */
(function (global) {
    'use strict';

    var LIMITS = {
        freq: { min: 20, max: 20000 },
        gain: { min: -24, max: 24 },
        q: { min: 0.1, max: 30 },
        preamp: { min: -24, max: 12 }
    };

    /* value: the BiquadFilter type. gain/q: whether that setting does anything
       for the type (Web Audio ignores gain for pass/notch filters and Q for
       shelves, whose slope is fixed). */
    var TYPES = [
        { value: 'peaking', label: 'Peak', gain: true, q: true },
        { value: 'lowshelf', label: 'Low shelf', gain: true, q: false },
        { value: 'highshelf', label: 'High shelf', gain: true, q: false },
        { value: 'lowpass', label: 'Low pass', gain: false, q: true },
        { value: 'highpass', label: 'High pass', gain: false, q: true },
        { value: 'bandpass', label: 'Band pass', gain: false, q: true },
        { value: 'notch', label: 'Notch', gain: false, q: true }
    ];

    function typeInfo(value) {
        for (var i = 0; i < TYPES.length; i++) if (TYPES[i].value === value) return TYPES[i];
        return TYPES[0];
    }

    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

    function num(v, fallback) {
        var n = Number(v);
        return isFinite(n) ? n : fallback;
    }

    function newBand() {
        return { type: 'peaking', freq: 1000, gain: 0, q: 1 };
    }

    function cleanBand(s) {
        s = s || {};
        return {
            type: typeInfo(s.type).value,
            freq: Math.round(clamp(num(s.freq, 1000), LIMITS.freq.min, LIMITS.freq.max)),
            gain: clamp(num(s.gain, 0), LIMITS.gain.min, LIMITS.gain.max),
            q: clamp(num(s.q, 1), LIMITS.q.min, LIMITS.q.max)
        };
    }

    /* Always a complete, sane config, whatever is (or is not) stored. */
    function config() {
        var stored = global.Store ? global.Store.pref('eq', null) : null;
        if (!stored || typeof stored !== 'object') stored = {};
        var bands = [];
        var list = stored.bands instanceof Array ? stored.bands : [];
        for (var i = 0; i < list.length; i++) bands.push(cleanBand(list[i]));
        return {
            enabled: stored.enabled === true,
            preamp: clamp(num(stored.preamp, 0), LIMITS.preamp.min, LIMITS.preamp.max),
            bands: bands
        };
    }

    function save(cfg) {
        if (global.Store) global.Store.setPref('eq', cfg);
        apply();
    }

    function setEnabled(on) { var c = config(); c.enabled = !!on; save(c); }

    function setPreamp(db) {
        var c = config();
        c.preamp = clamp(db, LIMITS.preamp.min, LIMITS.preamp.max);
        save(c);
        return c.preamp;
    }

    /* Changes one field of band `index`; returns the stored (clamped) band. */
    function setBand(index, field, value) {
        var c = config();
        if (!c.bands[index]) return null;
        c.bands[index][field] = value;
        c.bands[index] = cleanBand(c.bands[index]);
        save(c);
        return c.bands[index];
    }

    function addBand() {
        var c = config();
        c.bands.push(newBand());
        save(c);
        return c.bands.length - 1;
    }

    function removeBand(index) {
        var c = config();
        c.bands.splice(index, 1);
        save(c);
    }

    function reset() {
        var c = config();
        save({ enabled: c.enabled, preamp: 0, bands: [] });
    }

    /* --------------------------------------------------------------- steps */

    /* Fine steps for the remote's LEFT/RIGHT; `speed` grows while the key is
       held, so a long press crosses the range quickly. Frequency steps scale
       with the frequency so every value from 20 Hz up can be reached. */
    function stepFreq(hz, dir, speed) {
        var unit = hz < 100 ? 1 : hz < 1000 ? 5 : hz < 10000 ? 50 : 100;
        /* Stepping down across a boundary uses the lower range's unit. */
        if (dir < 0) unit = hz <= 100 ? 1 : hz <= 1000 ? 5 : hz <= 10000 ? 50 : 100;
        var next = Math.round(hz / unit) * unit + dir * unit * speed;
        return clamp(next, LIMITS.freq.min, LIMITS.freq.max);
    }

    function stepGain(db, dir, speed, limit) {
        var next = Math.round((db + dir * 0.5 * speed) * 2) / 2;
        return clamp(next, limit.min, limit.max);
    }

    function stepQ(q, dir, speed) {
        var unit = q < 1 || (dir < 0 && q <= 1) ? 0.05 : q < 5 || (dir < 0 && q <= 5) ? 0.1 : 0.5;
        var next = Math.round((q + dir * unit * speed) * 100) / 100;
        return clamp(next, LIMITS.q.min, LIMITS.q.max);
    }

    /* ----------------------------------------------------------- labels */

    function hzLabel(hz) {
        if (hz < 1000) return hz + ' Hz';
        var k = hz / 1000;
        return (Math.round(k * 100) / 100) + ' kHz';
    }

    function dbLabel(db) {
        var text = Math.abs(db).toFixed(1).replace(/\.0$/, '');
        return (db > 0 ? '+' : db < 0 ? '\u2212' : '') + text + ' dB';
    }

    function qLabel(q) { return 'Q ' + q.toFixed(2); }

    function bandSummary(band) {
        var t = typeInfo(band.type);
        var parts = [t.label, hzLabel(band.freq)];
        if (t.gain) parts.push(dbLabel(band.gain));
        if (t.q) parts.push(qLabel(band.q));
        return parts.join(' \u00b7 ');
    }

    /* ------------------------------------------------------------ Web Audio */

    var Ctx = global.AudioContext || global.webkitAudioContext;
    var ctx = null;
    var preampNode = null;
    var filters = [];
    var attachedTo = null;
    var wiring = '';

    /* The engine Player is running decides it; this is read at call time so
       script order does not matter. */
    function canProcess() {
        return !!Ctx && !(global.Player && global.Player.mode === 'avplay');
    }

    function dbToLinear(db) { return Math.pow(10, db / 20); }

    /* Web Audio reads Q in dB for lowpass and highpass (resonance at the
       cutoff), and as a plain factor for the others. Settings always shows a
       Q factor, so it is converted here. */
    function nodeQ(band) {
        if (band.type === 'lowpass' || band.type === 'highpass') return 20 * Math.log(band.q) / Math.LN10;
        return band.q;
    }

    /* The chain is rebuilt only when its shape changes (on/off, band count or
       a type); a held LEFT/RIGHT only moves parameters, so it never clicks. */
    function rewire(cfg) {
        var shape = cfg.enabled ? 'on:' + cfg.bands.map(function (b) { return b.type; }).join(',') : 'off';
        if (shape === wiring) return;
        wiring = shape;

        try { preampNode.disconnect(); } catch (e) { /* not connected */ }
        for (var i = 0; i < filters.length; i++) {
            try { filters[i].disconnect(); } catch (e) { /* not connected */ }
        }
        filters = [];

        var last = preampNode;
        if (cfg.enabled) {
            for (var j = 0; j < cfg.bands.length; j++) {
                var f = ctx.createBiquadFilter();
                f.type = cfg.bands[j].type;
                last.connect(f);
                last = f;
                filters.push(f);
            }
        }
        last.connect(ctx.destination);
    }

    function apply() {
        if (!ctx) return;
        var cfg = config();
        rewire(cfg);
        preampNode.gain.value = cfg.enabled ? dbToLinear(cfg.preamp) : 1;
        for (var i = 0; i < filters.length; i++) {
            var b = cfg.bands[i];
            filters[i].frequency.value = b.freq;
            filters[i].gain.value = b.gain;
            filters[i].Q.value = nodeQ(b);
        }
    }

    /* Called before the <video> element gets a source. A MediaElementSource
       can be made only once per element and then owns its output for good, so
       the graph is built the first time the EQ is wanted and kept after that
       (bypassed when the EQ is switched off). Cross-origin media is silenced
       by Web Audio unless fetched with CORS; Jellyfin allows any origin by
       default, so the element asks for it once the graph exists. */
    function prepare(videoEl) {
        if (!videoEl || !canProcess()) return;
        if (attachedTo === videoEl) { apply(); return; }
        if (attachedTo || !config().enabled) return;

        try {
            videoEl.crossOrigin = 'anonymous';
            ctx = new Ctx();
            var source = ctx.createMediaElementSource(videoEl);
            preampNode = ctx.createGain();
            source.connect(preampNode);
            attachedTo = videoEl;
            wiring = '';
            videoEl.addEventListener('playing', resume);
            apply();
            resume();
        } catch (e) {
            console.warn('Equalizer unavailable', e);
            ctx = null;
            filters = [];
        }
    }

    /* Browsers start an AudioContext suspended until a user gesture, and a
       captured element is silent while its context is. Resume at every
       chance: playback start, and the first key or tap if none came yet. */
    var gestureArmed = false;

    function resume() {
        if (!ctx) return;
        if (ctx.state === 'running') return;
        try { ctx.resume(); } catch (e) { /* ignore */ }
        if (ctx && ctx.state !== 'running') armGestureResume();
    }

    function armGestureResume() {
        if (gestureArmed || !global.document) return;
        gestureArmed = true;
        var events = ['keydown', 'mousedown', 'touchstart'];
        function onGesture() {
            for (var i = 0; i < events.length; i++) global.document.removeEventListener(events[i], onGesture, true);
            gestureArmed = false;
            if (ctx) { try { ctx.resume(); } catch (e) { /* ignore */ } }
        }
        for (var i = 0; i < events.length; i++) global.document.addEventListener(events[i], onGesture, true);
    }

    /* A <video> that Web Audio has captured keeps its sound inside this
       page's audio graph for good: switching the equalizer off only bypasses
       it, and on a device where captured audio comes out silent that leaves
       the element mute. The way back to the native path is a fresh element
       (Player does the swap), so the graph is dropped here. */
    function isCaptured(videoEl) { return !!videoEl && attachedTo === videoEl; }

    function release() {
        var old = ctx;
        ctx = null;
        preampNode = null;
        filters = [];
        attachedTo = null;
        wiring = '';
        if (old && old.close) { try { old.close(); } catch (e) { /* ignore */ } }
    }

    global.Eq = {
        TYPES: TYPES,
        LIMITS: LIMITS,
        typeInfo: typeInfo,
        config: config,
        setEnabled: setEnabled,
        setPreamp: setPreamp,
        setBand: setBand,
        addBand: addBand,
        removeBand: removeBand,
        reset: reset,
        stepFreq: stepFreq,
        stepGain: stepGain,
        stepQ: stepQ,
        hzLabel: hzLabel,
        dbLabel: dbLabel,
        qLabel: qLabel,
        bandSummary: bandSummary,
        canProcess: canProcess,
        prepare: prepare,
        resume: resume,
        isCaptured: isCaptured,
        release: release,
        apply: apply
    };
})(typeof window !== 'undefined' ? window : this);
