/* MKV keyframe index reader.
   Reads just the Matroska Cues (via HTTP Range) so an AVPlay direct play can
   seek to a keyframe instead of loading from a distant one. Entirely optional:
   any failure, missing Range support or timeout returns null and the caller
   seeks the way it did before. */
(function (global) {
    'use strict';

    var ID = {
        EBML: 0x1A45DFA3,
        SEGMENT: 0x18538067,
        SEEK_HEAD: 0x114D9B74,
        SEEK: 0x4DBB,
        SEEK_ID: 0x53AB,
        SEEK_POSITION: 0x53AC,
        INFO: 0x1549A966,
        TIMESTAMP_SCALE: 0x2AD7B1,
        CUES: 0x1C53BB6B,
        CUE_POINT: 0xBB,
        CUE_TIME: 0xB3,
        CUE_TRACK_POSITIONS: 0xB7,
        CUE_TRACK: 0xF7
    };

    var PREFIX_BYTES = 131072;          /* EBML header + SeekHead + Info */
    var MAX_CUES_BYTES = 4 * 1024 * 1024;
    var READ_TIMEOUT_MS = 6000;

    function vintLength(first, max) {
        if (!first) return 0;
        var mask = 0x80, len = 1;
        while (len <= max && !(first & mask)) { mask >>= 1; len++; }
        return len > max ? 0 : len;
    }

    function readId(buf, offset, end) {
        if (offset >= end) return null;
        var len = vintLength(buf[offset], 4);
        if (!len || offset + len > end) return null;
        var value = 0;
        for (var i = 0; i < len; i++) value = value * 256 + buf[offset + i];
        return { id: value, length: len };
    }

    function readSize(buf, offset, end) {
        if (offset >= end) return null;
        var first = buf[offset];
        var len = vintLength(first, 8);
        if (!len || offset + len > end) return null;

        var mask = 0x80 >> (len - 1);
        var value = first & (mask - 1);
        var allOnes = value === (mask - 1);
        for (var i = 1; i < len; i++) {
            var b = buf[offset + i];
            value = value * 256 + b;
            if (b !== 0xFF) allOnes = false;
        }
        return { value: value, length: len, unknown: allOnes };
    }

    function readUint(buf, offset, end) {
        if (offset >= end) return null;
        var value = 0;
        for (var i = offset; i < end; i++) value = value * 256 + buf[i];
        return value;
    }

    function headerAt(buf, offset, end) {
        var id = readId(buf, offset, end);
        if (!id) return null;
        var size = readSize(buf, offset + id.length, end);
        if (!size) return null;
        return {
            id: id.id,
            headerLength: id.length + size.length,
            size: size.unknown ? null : size.value,
            unknown: size.unknown
        };
    }

    /* Visits the complete children inside [start, end); a partial trailing
       element simply ends the walk. */
    function walk(buf, start, end, fn) {
        var p = start;
        while (p < end) {
            var h = headerAt(buf, p, end);
            if (!h) return;
            var dataStart = p + h.headerLength;
            var dataEnd = h.unknown ? end : dataStart + h.size;
            if (dataEnd > end) return;
            if (fn(h.id, dataStart, dataEnd) === false) return;
            p = dataEnd;
        }
    }

    function parseSeekHead(buf, start, end) {
        var positions = {};
        walk(buf, start, end, function (id, seekStart, seekEnd) {
            if (id !== ID.SEEK) return;
            var seekId = null, position = null;
            walk(buf, seekStart, seekEnd, function (part, partStart, partEnd) {
                if (part === ID.SEEK_ID) seekId = readUint(buf, partStart, partEnd);
                else if (part === ID.SEEK_POSITION) position = readUint(buf, partStart, partEnd);
            });
            if (seekId !== null && position !== null) positions[seekId] = position;
        });
        return positions;
    }

    function parseInfoScale(buf, start, end) {
        var scale = null;
        walk(buf, start, end, function (id, partStart, partEnd) {
            if (id === ID.TIMESTAMP_SCALE) {
                scale = readUint(buf, partStart, partEnd);
                return false;
            }
        });
        return scale;
    }

    function parseCues(buf, start, end, scale) {
        var byTrack = {};
        var order = [];

        walk(buf, start, end, function (id, pointStart, pointEnd) {
            if (id !== ID.CUE_POINT) return;
            var time = null;
            var tracks = [];
            walk(buf, pointStart, pointEnd, function (part, partStart, partEnd) {
                if (part === ID.CUE_TIME) {
                    time = readUint(buf, partStart, partEnd);
                } else if (part === ID.CUE_TRACK_POSITIONS) {
                    var track = null;
                    walk(buf, partStart, partEnd, function (field, fieldStart, fieldEnd) {
                        if (field === ID.CUE_TRACK) {
                            track = readUint(buf, fieldStart, fieldEnd);
                            return false;
                        }
                    });
                    if (track !== null) tracks.push(track);
                }
            });
            if (time === null || !tracks.length) return;
            for (var i = 0; i < tracks.length; i++) {
                if (!byTrack[tracks[i]]) {
                    byTrack[tracks[i]] = [];
                    order.push(tracks[i]);
                }
                byTrack[tracks[i]].push(Math.round(time * scale / 1000000));
            }
        });

        var best = null;
        for (var t = 0; t < order.length; t++) {
            var list = byTrack[order[t]];
            if (!best || list.length > best.length) best = list;
        }
        if (!best) return [];

        best.sort(function (a, b) { return a - b; });
        var unique = [];
        for (var k = 0; k < best.length; k++) {
            if (k === 0 || best[k] !== best[k - 1]) unique.push(best[k]);
        }
        return unique;
    }

    function parsePrefix(bytes, knownSize) {
        var header = headerAt(bytes, 0, bytes.length);
        if (!header || header.id !== ID.EBML || header.unknown) return null;

        var p = header.headerLength + header.size;
        if (p >= bytes.length) return null;
        var segment = headerAt(bytes, p, bytes.length);
        if (!segment || segment.id !== ID.SEGMENT) return null;

        var segmentDataStart = p + segment.headerLength;
        var seekHead = null, scale = null, cues = null;
        var limit = bytes.length;
        var cur = segmentDataStart;

        while (cur < limit) {
            var h = headerAt(bytes, cur, limit);
            if (!h) break;
            var dataStart = cur + h.headerLength;
            if (h.unknown) break;
            var dataEnd = dataStart + h.size;
            if (dataEnd > limit) break;

            if (h.id === ID.SEEK_HEAD) seekHead = parseSeekHead(bytes, dataStart, dataEnd);
            else if (h.id === ID.INFO) {
                var found = parseInfoScale(bytes, dataStart, dataEnd);
                if (found !== null) scale = found;
            } else if (h.id === ID.CUES) cues = { start: dataStart, end: dataEnd };
            cur = dataEnd;
        }

        return {
            segmentDataStart: segmentDataStart,
            seekHead: seekHead,
            scale: scale || 1000000,
            cues: cues
        };
    }

    function load(url, options) {
        options = options || {};
        var timeoutMs = options.timeoutMs || READ_TIMEOUT_MS;
        var deadline = Date.now() + timeoutMs;
        var knownSize = Number(options.size) || 0;
        var fetchFn = options.fetch || (global.fetch ? function (u, o) { return global.fetch(u, o); } : null);
        if (!fetchFn || !url) return Promise.resolve(null);

        function read(start, end) {
            if (knownSize > 0 && end >= knownSize) end = knownSize - 1;
            if (start < 0) start = 0;
            if (end < start) return Promise.reject(new Error('bad range'));

            return new Promise(function (resolve, reject) {
                var remaining = deadline - Date.now();
                if (remaining <= 0) { reject(new Error('timeout')); return; }
                var done = false;
                var timer = setTimeout(function () {
                    if (done) return;
                    done = true;
                    reject(new Error('timeout'));
                }, remaining);

                function finish(error, value) {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    if (error) reject(error);
                    else resolve(value);
                }

                var request;
                try {
                    request = fetchFn(url, {
                        headers: { Range: 'bytes=' + start + '-' + end },
                        cache: 'no-store'
                    });
                } catch (e) { finish(e); return; }

                Promise.resolve(request).then(function (res) {
                    var status = res && res.status;
                    if (status !== 206) {
                        if (status === 200 && start === 0) {
                            var length = 0;
                            try { length = Number(res.headers.get('content-length')) || 0; } catch (e) { length = 0; }
                            if (length && length <= end - start + 1) {
                                if (!knownSize) knownSize = length;
                                return res.arrayBuffer();
                            }
                        }
                        throw new Error('Range not supported (HTTP ' + status + ')');
                    }
                    try {
                        var range = res.headers.get('content-range') || '';
                        var match = /^bytes \d+-\d+\/(\d+)$/.exec(range);
                        if (match) {
                            var total = Number(match[1]);
                            if (total > 0) knownSize = total;
                        }
                    } catch (e) { /* total stays unknown */ }
                    return res.arrayBuffer();
                }).then(function (buffer) {
                    finish(null, { bytes: new Uint8Array(buffer), total: knownSize });
                }, function (error) { finish(error); });
            });
        }

        var prefixEnd = knownSize > 0 ? Math.min(knownSize - 1, PREFIX_BYTES - 1) : PREFIX_BYTES - 1;
        return read(0, prefixEnd).then(function (first) {
            var meta = parsePrefix(first.bytes, first.total);
            if (!meta) return null;
            if (meta.cues) return parseCues(first.bytes, meta.cues.start, meta.cues.end, meta.scale);

            if (!meta.seekHead || meta.seekHead[ID.CUES] === undefined) return null;
            var cuesAt = meta.segmentDataStart + meta.seekHead[ID.CUES];
            if (cuesAt < 0 || (first.total > 0 && cuesAt >= first.total)) return null;

            return read(cuesAt, cuesAt + 11).then(function (head) {
                var header = headerAt(head.bytes, 0, head.bytes.length);
                if (!header || header.id !== ID.CUES) return null;
                var size = header.size;
                var fileSize = head.total || first.total || knownSize;
                if (header.unknown) {
                    if (!fileSize || fileSize <= cuesAt + header.headerLength) return null;
                    size = fileSize - (cuesAt + header.headerLength);
                }
                if (!(size > 0) || size > MAX_CUES_BYTES) return null;
                return read(cuesAt, cuesAt + header.headerLength + size - 1).then(function (body) {
                    if (body.bytes.length < header.headerLength + size) return null;
                    return parseCues(body.bytes, header.headerLength, header.headerLength + size, meta.scale);
                });
            });
        }).catch(function () { return null; });
    }

    /* Nearest keyframe to `ms` within `windowMs`, or null. Ties keep the
       earlier keyframe. */
    function nearest(times, ms, windowMs) {
        if (!times || !times.length) return null;
        var target = Number(ms);
        if (!isFinite(target)) return null;
        var max = windowMs === undefined ? 6000 : Number(windowMs);
        var best = null, bestDiff = Infinity;
        for (var i = 0; i < times.length; i++) {
            var diff = Math.abs(times[i] - target);
            if (diff <= max && diff < bestDiff) {
                best = times[i];
                bestDiff = diff;
            }
        }
        return best;
    }

    global.MkvCues = {
        load: load,
        nearest: nearest,
        ID: ID
    };
})(window);
