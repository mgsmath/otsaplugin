/* Translation libraries. Bundled works arrive as local scripts; imported
 * .otzenpacks use Otzaria's local file server to read the index, manifest and
 * individual works by byte range. The settings store file tokens, never URLs. */
(function () {
  'use strict';

  var NS = (window.OtzEn = window.OtzEn || {});
  var Data = (NS.Data = {});
  var FOOTER_BYTES = 12;
  var INDEX_LIMIT = 2 * 1024 * 1024;
  var RECORD_LIMIT = 32 * 1024 * 1024;
  var STAGES = ['tanakh', 'mishnah', 'talmud', 'halakhah', 'musar', 'siddur', 'other'];
  var LABELS = {
    tanakh: 'Tanakh', mishnah: 'Mishnah', talmud: 'Talmud', halakhah: 'Halakhah',
    musar: 'Musar', siddur: 'Siddur', other: 'Other works',
  };
  var owns = function (obj, key) { return obj && Object.prototype.hasOwnProperty.call(obj, key); };

  var bundle = { manifest: null, chunks: Object.create(null) };
  window.__OTZ_EN = {
    manifest: function (m) { bundle.manifest = m; },
    chunk: function (key, payload) { bundle.chunks[key] = payload; },
  };

  var bundlePromise;
  var imports = Object.create(null);
  var current = null;
  var initialising = null;
  var pending = Promise.resolve();
  var appliedKey = '';

  function injectScript(src) {
    return new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = src;
      el.async = false;
      el.onload = resolve;
      el.onerror = function () { reject(new Error('Could not load built-in translation data.')); };
      document.head.appendChild(el);
    });
  }

  function record(obj) { return obj && typeof obj === 'object' && !Array.isArray(obj); }
  function validateManifest(m) {
    if (!m || m.formatVersion !== NS.PACK_FORMAT_VERSION || !record(m.books)) {
      throw new Error('This translation library is invalid or uses an unsupported format.');
    }
    Object.keys(m.books).forEach(function (key) {
      if (!record(m.books[key]) || typeof m.books[key].chunk !== 'string' || !m.books[key].chunk) {
        throw new Error('This translation library has an invalid book entry.');
      }
    });
    return m;
  }

  function loadBundle() {
    if (!bundlePromise) bundlePromise = injectScript('data/manifest.js').then(function () {
      return validateManifest(bundle.manifest);
    });
    return bundlePromise;
  }

  function workGroup(book) {
    var stage = String(book.stage || (book.cat && book.cat[0]) || '').toLowerCase();
    return owns(LABELS, stage) ? stage : 'other';
  }

  function safeInteger(n) { return typeof n === 'number' && isFinite(n) && n >= 0 && Math.floor(n) === n && n <= 9007199254740991; }

  function range(file, start, length, limit) {
    if (!safeInteger(start) || !safeInteger(length) || length < 1 || length > limit || start > file.size - length) {
      return Promise.reject(new Error('This translation library contains an invalid file range.'));
    }
    var end = start + length - 1;
    return fetch(file.url, { headers: { Range: 'bytes=' + start + '-' + end } }).then(function (res) {
      if (res.status !== 206) throw new Error('Could not read the selected file. Try locating it again.');
      return res.arrayBuffer();
    }).then(function (buf) {
      if (buf.byteLength !== length) throw new Error('The selected file is incomplete.');
      return new TextDecoder('utf-8').decode(new Uint8Array(buf));
    });
  }

  function recordRange(file, entry) {
    if (!record(entry) || !safeInteger(entry.offset) || !safeInteger(entry.length) || entry.offset > file.indexStart - entry.length) {
      return Promise.reject(new Error('This translation library has an invalid index entry.'));
    }
    return range(file, entry.offset, entry.length, RECORD_LIMIT).then(JSON.parse);
  }

  function openFile(token, force) {
    if (imports[token] && !force) return imports[token];
    var opening = window.Otzaria.call('fs.resolveFileUrl', { token: token }).then(function (res) {
      var info = NS.unwrap(res, 'fs.resolveFileUrl');
      if (!info || !info.url || !safeInteger(info.size) || info.size <= FOOTER_BYTES) {
        throw new Error('This translation library is unavailable or incomplete.');
      }
      var file = { url: info.url, size: info.size, name: info.name, cache: Object.create(null) };
      var footerStart = file.size - FOOTER_BYTES;
      return range(file, footerStart, FOOTER_BYTES, FOOTER_BYTES).then(function (tail) {
        if (!/^\d{12}$/.test(tail)) throw new Error('This file is not an .otzenpack library.');
        var len = Number(tail);
        file.indexStart = footerStart - len;
        return range(file, file.indexStart, len, INDEX_LIMIT);
      }).then(function (text) {
        var index = JSON.parse(text);
        if (!record(index) || !record(index.chunks)) throw new Error('This translation library has no index.');
        file.index = index;
        return recordRange(file, index.manifest);
      }).then(function (manifest) {
        file.manifest = validateManifest(manifest);
        Object.keys(manifest.books).forEach(function (key) {
          var chunk = manifest.books[key].chunk;
          if (!owns(file.index.chunks, chunk)) throw new Error('This translation library is missing a book file.');
          var entry = file.index.chunks[chunk];
          if (!record(entry) || !safeInteger(entry.offset) || !safeInteger(entry.length) ||
            entry.length < 1 || entry.length > RECORD_LIMIT || entry.offset > file.indexStart - entry.length) {
            throw new Error('This translation library has an invalid book index.');
          }
        });
        return file;
      });
    });
    imports[token] = opening;
    opening.catch(function () { if (imports[token] === opening) delete imports[token]; });
    return opening;
  }

  function options(raw, legacy) {
    var disabled = [];
    var rows = [];
    var seen = Object.create(null);
    if (raw && Array.isArray(raw.builtinDisabled)) {
      disabled = STAGES.filter(function (group) { return raw.builtinDisabled.indexOf(group) !== -1; });
    }
    if (raw && Array.isArray(raw.imports)) {
      raw.imports.forEach(function (row) {
        if (!row || typeof row.token !== 'string' || !row.token || seen[row.token]) return;
        seen[row.token] = true;
        rows.push({ token: row.token, name: typeof row.name === 'string' ? row.name : '', enabled: row.enabled !== false });
      });
    } else if (!raw && legacy && legacy.dataSource === 'imported' && typeof legacy.importToken === 'string' && legacy.importToken) {
      rows.push({ token: legacy.importToken, name: '', enabled: true });
    }
    return { builtinDisabled: disabled, imports: rows };
  }

  function configure(config, persist) {
    // Resolve manifests in order, without fetching book contents. A failed
    // file remains in Settings so it can be replaced without losing its slot.
    var opened = [];
    var chain = Promise.resolve();
    config.imports.forEach(function (row) {
      chain = chain.then(function () {
        if (!row.enabled) return { row: row, file: null, missing: false };
        return openFile(row.token).then(function (file) {
          if (!row.name && file.name) row.name = file.name;
          return { row: row, file: file, missing: false };
        }, function (err) {
          NS.log('Library unavailable', err && err.code);
          return { row: row, file: null, missing: true };
        });
      }).then(function (entry) { opened.push(entry); });
    });
    return Promise.all([loadBundle(), chain]).then(function (results) {
      var bundled = results[0];
      var books = Object.create(null);
      var aliases = Object.create(null);
      var routes = Object.create(null);
      var groupCounts = Object.create(null);
      var rows = [];
      var sources = [];
      var segments = 0;
      function add(manifest, file, include) {
        var sourceIds = null;
        Object.keys(manifest.books).forEach(function (work) {
          var entry = manifest.books[work];
          if (!include(entry) || owns(books, work)) return;
          if (!sourceIds) {
            sourceIds = Object.create(null);
            (Array.isArray(manifest.sources) ? manifest.sources : []).forEach(function (source) {
              if (!source || !safeInteger(source.id) || owns(sourceIds, source.id)) return;
              sourceIds[source.id] = sources.length;
              sources.push(Object.assign({}, source, { id: sources.length }));
            });
          }
          var ids = Array.isArray(entry.src) ? entry.src.filter(function (id) { return owns(sourceIds, id); }) : [];
          books[work] = Object.assign({}, entry, { chunk: work, src: ids.map(function (id) { return sourceIds[id]; }) });
          segments += Number(entry.n) || 0;
          routes[work] = { chunk: entry.chunk, file: file, sourceIds: sourceIds };
        });
        Object.keys(manifest.titleIndex || {}).forEach(function (alias) {
          var values = manifest.titleIndex[alias];
          if (!Array.isArray(values)) values = [values];
          values.forEach(function (work) {
            if (typeof work !== 'string' || !owns(manifest.books, work) || !include(manifest.books[work])) return;
            var list = aliases[alias] || (aliases[alias] = []);
            if (list.indexOf(work) === -1) list.push(work);
          });
        });
      }
      opened.forEach(function (entry, index) {
        var row = entry.row;
        rows.push({
          kind: 'otzenpack', token: row.token, name: row.name || 'Imported library', enabled: row.enabled,
          missing: entry.missing, books: entry.file ? Object.keys(entry.file.manifest.books).length : null,
          canMoveUp: index > 0, canMoveDown: index + 1 < opened.length,
        });
        if (entry.file) add(entry.file.manifest, entry.file, function () { return true; });
      });
      Object.keys(bundled.books).forEach(function (key) {
        var group = workGroup(bundled.books[key]);
        groupCounts[group] = (groupCounts[group] || 0) + 1;
      });
      STAGES.forEach(function (group) {
        if (!groupCounts[group]) return;
        rows.push({ kind: 'built-in', group: group, name: LABELS[group], books: groupCounts[group],
          enabled: config.builtinDisabled.indexOf(group) === -1 });
      });
      add(bundled, null, function (book) { return config.builtinDisabled.indexOf(workGroup(book)) === -1; });
      var titleIndex = Object.create(null);
      Object.keys(aliases).forEach(function (key) {
        titleIndex[key] = aliases[key].length === 1 ? aliases[key][0] : aliases[key];
      });
      var next = {
        rows: rows,
        routes: routes,
        manifest: { formatVersion: NS.PACK_FORMAT_VERSION, books: books, titleIndex: titleIndex,
          sources: sources, stats: { books: Object.keys(books).length, segments: segments } },
      };
      return Promise.resolve(persist ? persist() : null).then(function () {
        current = next;
        appliedKey = JSON.stringify(config);
        return current.manifest;
      });
    });
  }

  Data.init = function () {
    if (current) return Promise.resolve(current.manifest);
    if (!initialising) {
      var migrate = !NS.settings.librarySources && NS.settings.dataSource === 'imported' && NS.settings.importToken;
      var config = options(NS.settings.librarySources, NS.settings);
      initialising = configure(config).then(function (manifest) {
        if (migrate) {
          NS.settings.librarySources = config;
          NS.saveSettings();
        }
        return manifest;
      });
    }
    return initialising;
  };
  Data.manifest = function () { return current ? Promise.resolve(current.manifest) : Data.init(); };
  Data.rows = function () { return current ? current.rows : []; };

  function rawBook(route) {
    if (!route.file) {
      if (owns(bundle.chunks, route.chunk)) return Promise.resolve(bundle.chunks[route.chunk]);
      return injectScript('data/chunk-' + encodeURIComponent(route.chunk) + '.js').then(function () {
        if (!owns(bundle.chunks, route.chunk)) throw new Error('The built-in book file is missing.');
        return bundle.chunks[route.chunk];
      });
    }
    var file = route.file;
    if (!owns(file.cache, route.chunk)) {
      file.cache[route.chunk] = recordRange(file, file.index.chunks[route.chunk]).catch(function (err) {
        delete file.cache[route.chunk];
        throw err;
      });
    }
    return file.cache[route.chunk];
  }

  Data.book = function (work) {
    var route = current && current.routes[work];
    if (!route) return Promise.reject(new Error('This book is not in the enabled libraries.'));
    if (!route.result) route.result = rawBook(route).then(function (payload) {
      if (!payload || payload.book !== work || !Array.isArray(payload.units)) {
        throw new Error('The selected library returned invalid data for this book.');
      }
      // Per-file provenance IDs can collide even when the books do not. Map
      // only the view, leaving the cached original valid after priority changes.
      return Object.assign({}, payload, { units: payload.units.map(function (unit) {
        if (!Array.isArray(unit.p)) return unit;
        return Object.assign({}, unit, { p: unit.p.map(function (run) {
          return [run[0], owns(route.sourceIds, run[1]) ? route.sourceIds[run[1]] : -1];
        }) });
      }) });
    }).then(function (payload) {
      // The book is open and the reader is looking at it: build the word
      // analysis indexes now, so the first right-click is not the slow one.
      // After the reader has the book, not before it: the indexes cost a second
      // or two on a large tractate, and the book must not wait for them.
      if (NS.WordAnalysis && NS.WordAnalysis.warm) {
        setTimeout(function () {
          NS.WordAnalysis.warm(payload);
        }, 0);
      }
      return payload;
    }).catch(function (err) {
      route.result = null;
      throw err;
    });
    return route.result;
  };

  function serial(fn) {
    var task = pending.then(fn);
    pending = task.catch(function () {});
    return task;
  }

  function update(edit) {
    return serial(function () {
      return Data.init().then(function () {
        var config = options(NS.settings.librarySources, NS.settings);
        return Promise.resolve(edit(config)).then(function (changed) {
          if (!changed) return null;
          return configure(config, function () {
            var previous = NS.settings.librarySources;
            NS.settings.librarySources = config;
            return NS.saveSettingsNow().catch(function (err) {
              NS.settings.librarySources = previous;
              NS.log('Could not save translation libraries', err && err.code);
              throw new Error('Could not save the library change. Check the plugin storage permissions and try again.');
            });
          });
        });
      });
    });
  }

  Data.pickLibrary = function (replaceToken) {
    return update(function (config) {
      return window.Otzaria.call('fs.pickUserFile', {
        title: 'Choose an .otzenpack translation library', extensions: ['otzenpack'], access: 'read',
      }).then(function (res) {
        var info = NS.unwrap(res, 'fs.pickUserFile');
        if (!info || info.cancelled) return false;
        if (typeof info.token !== 'string' || !info.token) throw new Error('No file was selected.');
        var old = config.imports.findIndex(function (row) { return row.token === replaceToken; });
        var existing = config.imports.findIndex(function (row) { return row.token === info.token; });
        if (existing !== -1 && existing !== old && replaceToken) throw new Error('That library is already on the list.');
        return openFile(info.token, true).then(function (file) {
          var row = { token: info.token, name: file.name || info.name || 'Imported library', enabled: true };
          if (old >= 0) {
            row.enabled = config.imports[old].enabled;
            config.imports[old] = row;
            if (replaceToken !== info.token) delete imports[replaceToken];
          } else if (existing >= 0) config.imports[existing] = row;
          else config.imports.unshift(row);
          return true;
        });
      });
    });
  };

  Data.setLibraryEnabled = function (row, enabled) {
    return update(function (config) {
      if (row.kind === 'built-in') {
        config.builtinDisabled = config.builtinDisabled.filter(function (group) { return group !== row.group; });
        if (!enabled && STAGES.indexOf(row.group) !== -1) config.builtinDisabled.push(row.group);
      } else {
        var entry = config.imports.find(function (item) { return item.token === row.token; });
        if (!entry) return false;
        entry.enabled = !!enabled;
        if (row.missing) delete imports[row.token];
      }
      return true;
    });
  };

  Data.moveLibrary = function (token, direction) {
    return update(function (config) {
      var from = config.imports.findIndex(function (row) { return row.token === token; });
      var next = from + direction;
      if (from < 0 || next < 0 || next >= config.imports.length) return false;
      var row = config.imports.splice(from, 1)[0];
      config.imports.splice(next, 0, row);
      return true;
    });
  };

  Data.removeLibrary = function (token) {
    return update(function (config) {
      var before = config.imports.length;
      config.imports = config.imports.filter(function (row) { return row.token !== token; });
      delete imports[token];
      return config.imports.length !== before;
    });
  };

  // A background plugin instance can outlive Settings in the foreground.
  // Re-read saved choices on its next selection; do not reopen unchanged packs.
  var syncing = null;
  Data.syncLibrarySettings = function () {
    if (syncing) return syncing;
    syncing = serial(function () {
      return window.Otzaria.call('storage.get', { key: 'settings' }).then(function (res) {
        var stored = NS.unwrap(res, 'storage.get');
        if (!stored || !stored.librarySources) return null;
        var config = options(stored.librarySources);
        if (JSON.stringify(config) === appliedKey) return null;
        return configure(config).then(function (manifest) {
          NS.settings.librarySources = config;
          return manifest;
        });
      });
    });
    function clear() { syncing = null; }
    syncing.then(clear, clear);
    return syncing;
  };
})();
