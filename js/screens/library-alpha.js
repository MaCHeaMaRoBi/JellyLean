/* Library A-Z jump: a plain vertical list of the letters actually present in
   the current listing, like the filter screen, so the remote only moves up
   and down. Choosing one sets Sort back to Name A to Z and returns to the
   library starting at that letter. BACK returns without moving. */
(function (global) {
    'use strict';

    window.Screens = window.Screens || {};

    function letterOf(entry) {
        var name = String((entry && (entry.SortName || entry.Name)) || '').replace(/^\s+/, '');
        var ch = name.charAt(0).toUpperCase();
        return ch >= 'A' && ch <= 'Z' ? ch : '#';
    }

    window.Screens.libraryAlpha = {
        render: function (container, params) {
            var scope = params.scope;

            var shell = UI.screenShell({ backdrop: false, className: 'deep' });
            container.appendChild(shell.screen);
            var page = shell.scroll;

            var head = U.el('div', 'page-head');
            var titles = U.el('div', 'grow');
            titles.appendChild(U.el('h1', 'title', 'Jump to letter'));
            titles.appendChild(U.el('div', 'count',
                (params.title || 'Library') + '  \u00b7  Press BACK to stay where you were'));
            head.appendChild(titles);
            page.appendChild(head);

            var list = U.el('div', 'list');
            page.appendChild(list);

            var token = 0;

            function choose(letter, index) {
                global.Screens.library.sort.remember(scope, 'SortName', 'Ascending');
                global.Screens.library.alpha.request(scope, letter, index);
                App.back();
            }

            function load() {
                var mine = ++token;
                U.clear(list);
                list.appendChild(UI.spinner());

                Api.itemNames({
                    parentId: params.parentId,
                    recursive: params.recursive === true,
                    includeItemTypes: params.includeItemTypes,
                    filters: params.filters,
                    genres: params.genres
                }).then(function (entries) {
                    if (mine !== token) return;
                    U.clear(list);

                    if (!entries.length) {
                        list.appendChild(UI.empty('No titles to jump through.'));
                        return;
                    }

                    /* The server sorted by SortName, so the first entry for a
                       letter is where the library should start. Only letters
                       that exist get a row. */
                    var first = {};
                    var letters = [];
                    for (var i = 0; i < entries.length; i++) {
                        var letter = letterOf(entries[i]);
                        if (first[letter] === undefined) {
                            first[letter] = i;
                            letters.push(letter);
                        }
                    }
                    var ordered = [];
                    if (first['#'] !== undefined) ordered.push('#');
                    for (var c = 65; c <= 90; c++) {
                        var ch = String.fromCharCode(c);
                        if (first[ch] !== undefined) ordered.push(ch);
                    }

                    list.appendChild(UI.listRow({
                        title: 'Top',
                        desc: 'Start again from the first title.',
                        key: 'alpha-top',
                        onClick: function () { choose(null, 0); }
                    }));
                    ordered.forEach(function (ch) {
                        var key = 'alpha-' + (ch === '#' ? 'hash' : ch);
                        list.appendChild(UI.listRow({
                            title: ch,
                            key: key,
                            onClick: function () { choose(ch, first[ch]); }
                        }));
                    });
                    if (!container.querySelector('[data-autofocus]')) {
                        var firstRow = list.firstChild;
                        if (firstRow) firstRow.setAttribute('data-autofocus', '');
                    }
                    U.focusFirst(container);
                }).catch(function (err) {
                    if (mine !== token) return;
                    U.clear(list);
                    list.appendChild(UI.empty('Could not load titles: ' + (err.message || 'unknown error')));
                    list.appendChild(UI.buttonRow([UI.button({
                        label: 'Retry', icon: 'refresh', primary: true, key: 'alpha-retry',
                        onClick: load
                    })], { className: 'pad' }));
                    U.focusFirst(container);
                });
            }

            page.appendChild(U.el('div', 'shelf-end'));
            load();
        },

        destroy: function () {}
    };
})(window);
