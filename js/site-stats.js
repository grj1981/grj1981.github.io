// Site totals and article views with batched visit reporting.
'use strict';

(function() {
  var API_URL = '/api/site-stats';
  var EVENT_URL = '/api/site-stats-event';
  var SNAPSHOT_URL = '/api/site-stats-local.json';
  // The same-origin Worker route only matches requests without a query string.
  const PATH_API_URL = 'https://api.bytefisher.top/api/site-stats';
  var VISITOR_KEY = 'bytefisher_site_visitor';
  var LAST_STATS_KEY = 'bytefisher_site_stats';
  var PATH_STATS_KEY = 'bytefisher_path_stats';
  var PREVIEW_KEY = 'bytefisher_stats_preview';
  var TIMEOUT_MS = 4000;
  const ARTICLE_TIMEOUT_MS = 10000;
  var CACHE_TTL_MS = 10 * 60 * 1000;
  var PATH_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  var PATH_CACHE_MAX_ENTRIES = 500;
  var REFRESH_INTERVAL_MS = 30 * 60 * 1000;
  var BATCH_SIZE = 5;
  var MAX_BATCH_VIEWS = 20;
  var FLUSH_DELAY_MS = 15000;
  var MAX_PENDING_VIEWS = 50;
  var authoritativeStats = null;
  var pendingPv = 0;
  var pendingUvIncrement = 0;
  var pendingBatch = [];
  var flushTimer = null;
  var flushing = false;
  let currentArticleView = null;
  var fallbackVisitorId = null;

  function getCounter(id) {
    return document.getElementById(id);
  }

  function showContainer(id) {
    var el = getCounter(id);
    if (el) el.style.display = 'inline';
  }

  function setText(id, value) {
    var el = getCounter(id);
    if (el) el.textContent = value;
  }

  function formatNumber(value) {
    var num = Number(value || 0);
    if (!Number.isFinite(num) || num < 0) return '-';
    return num.toLocaleString();
  }

  function randomId() {
    var bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
      return Array.prototype.map.call(bytes, function(byte) {
        return byte.toString(16).padStart(2, '0');
      }).join('');
    }
    return String(Date.now()) + Math.random().toString(36).slice(2, 18);
  }

  function getVisitorIdentity() {
    try {
      var existing = localStorage.getItem(VISITOR_KEY);
      if (existing) {
        return { id: existing, isNew: false };
      }

      var id = randomId();
      localStorage.setItem(VISITOR_KEY, id);
      return { id: id, isNew: true };
    } catch (error) {
      if (!fallbackVisitorId) {
        fallbackVisitorId = randomId();
        return { id: fallbackVisitorId, isNew: true };
      }
      return { id: fallbackVisitorId, isNew: false };
    }
  }

  function isLocalPreview() {
    return location.hostname === 'localhost' ||
      location.hostname === '127.0.0.1' ||
      location.hostname === '[::1]';
  }

  function isPreviewEnabled() {
    if (!isLocalPreview()) return false;
    try {
      var flag = new URLSearchParams(location.search || '').get('stats-preview');
      if (flag === '0') {
        sessionStorage.setItem(PREVIEW_KEY, '0');
        return false;
      }
      if (flag === '1') {
        sessionStorage.removeItem(PREVIEW_KEY);
        return true;
      }
      return sessionStorage.getItem(PREVIEW_KEY) !== '0';
    } catch (error) {
      return true;
    }
  }

  function isArticlePage() {
    var type = null;
    if (typeof document.querySelector === 'function') {
      var content = document.querySelector('.content');
      type = content && content.getAttribute
        ? content.getAttribute('data-page-type')
        : null;
    }
    if (type) return type === 'post';
    return !!(window.CONFIG && window.CONFIG.page && window.CONFIG.page.isPost);
  }

  function readLastStats() {
    try {
      var payload = JSON.parse(localStorage.getItem(LAST_STATS_KEY) || '');
      return payload && payload.uv >= 0 && payload.pv >= 0 ? payload : null;
    } catch (error) {
      return null;
    }
  }

  function isCacheFresh(payload) {
    return !!(payload && payload.ts && (Date.now() - payload.ts < CACHE_TTL_MS));
  }

  function readPathStatsCache() {
    try {
      var payload = JSON.parse(localStorage.getItem(PATH_STATS_KEY) || '');
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
      return payload;
    } catch (error) {
      return {};
    }
  }

  function savePathStatsCache(cache) {
    try {
      var now = Date.now();
      var entries = Object.keys(cache).filter(function(key) {
        var entry = cache[key];
        if (!entry || typeof entry !== 'object') return false;
        var ts = Number(entry.ts);
        if (!Number.isFinite(ts) || now - ts > PATH_CACHE_TTL_MS) {
          delete cache[key];
          return false;
        }
        return true;
      });
      if (entries.length > PATH_CACHE_MAX_ENTRIES) {
        entries.sort(function(a, b) {
          return Number(cache[b].ts) - Number(cache[a].ts);
        });
        for (var i = PATH_CACHE_MAX_ENTRIES; i < entries.length; i++) {
          delete cache[entries[i]];
        }
      }
      localStorage.setItem(PATH_STATS_KEY, JSON.stringify(cache));
    } catch (error) {}
  }

  function readCachedPathCount(path) {
    var cache = readPathStatsCache();
    var entry = cache[path];
    if (!entry || typeof entry !== 'object') return null;
    var count = Number(entry.count);
    var ts = Number(entry.ts);
    if (!Number.isSafeInteger(count) || count < 0) return null;
    if (!Number.isFinite(ts) || Date.now() - ts > PATH_CACHE_TTL_MS) return null;
    return count;
  }

  function cachePathCounts(paths, ts) {
    if (!paths || typeof paths !== 'object' || Array.isArray(paths)) return;
    var cache = readPathStatsCache();
    var changed = false;
    Object.keys(paths).forEach(function(key) {
      var count = Number(paths[key]);
      if (!Number.isSafeInteger(count) || count < 0) return;
      var path = normalizePath(key);
      var existing = cache[path];
      if (existing && Number(existing.ts) > ts) return;
      if (existing && existing.count === count && Number(existing.ts) === ts) return;
      cache[path] = { count: count, ts: ts };
      changed = true;
    });
    if (changed) savePathStatsCache(cache);
  }

  function normalizeStats(data) {
    if (!data || data.uv == null || data.pv == null) return null;
    var uv = Number(data.uv);
    var pv = Number(data.pv);
    if (!Number.isFinite(uv) || !Number.isFinite(pv) || uv < 0 || pv < 0) {
      return null;
    }
    return { uv: uv, pv: pv };
  }

  function renderCurrentStats() {
    if (!authoritativeStats) return;

    setText('site_stats_value_uv', formatNumber(authoritativeStats.uv + pendingUvIncrement));
    setText('site_stats_value_pv', formatNumber(authoritativeStats.pv + pendingPv));
  }

  function setAuthoritativeStats(data, persist) {
    var normalized = normalizeStats(data);
    if (!normalized) return;

    if (authoritativeStats) {
      authoritativeStats = {
        uv: Math.max(authoritativeStats.uv, normalized.uv),
        pv: Math.max(authoritativeStats.pv, normalized.pv)
      };
    } else {
      authoritativeStats = normalized;
    }

    renderCurrentStats();

    if (!persist) return;
    try {
      localStorage.setItem(LAST_STATS_KEY, JSON.stringify({
        uv: authoritativeStats.uv,
        pv: authoritativeStats.pv,
        ts: Date.now()
      }));
    } catch (error) {}
  }

  function fetchSnapshot() {
    return fetch(SNAPSHOT_URL, { cache: 'no-cache' })
      .then(function(res) {
        if (!res.ok) throw new Error('Snapshot HTTP ' + res.status);
        return res.json();
      })
      .then(function(payload) {
        if (payload && !payload.errno && payload.data) {
          setAuthoritativeStats(payload.data, true);
          applySnapshotPaths(payload.data.paths, payload.generatedAt);
        }
      })
      .catch(function() {});
  }

  function refreshStats(force) {
    var cached = readLastStats();
    if (!force && isCacheFresh(cached)) return Promise.resolve();

    var controller = window.AbortController ? new AbortController() : null;
    var timer = controller ? setTimeout(function() {
      controller.abort();
    }, TIMEOUT_MS) : null;
    if (timer && timer.unref) timer.unref();

    return fetch(API_URL, {
      method: 'GET',
      cache: force ? 'no-store' : 'default',
      signal: controller ? controller.signal : undefined
    })
      .then(function(res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function(payload) {
        if (!payload || payload.errno || !payload.data) {
          throw new Error('Invalid stats response');
        }
        setAuthoritativeStats(payload.data, true);
      })
      .catch(function(error) {
        console.warn('Live site stats unavailable:', error);
      })
      .finally(function() {
        if (timer) clearTimeout(timer);
      });
  }

  function fetchPathStats(path) {
    const url = PATH_API_URL + '?path=' + encodeURIComponent(path);
    const controller = window.AbortController ? new AbortController() : null;
    const timer = controller ? setTimeout(() => {
      controller.abort();
    }, ARTICLE_TIMEOUT_MS) : null;
    if (timer && timer.unref) timer.unref();

    return fetch(url, {
      method: 'GET',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined
    })
      .then(function(res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function(payload) {
        if (!payload || payload.errno || !payload.data) {
          throw new Error('Invalid path stats response');
        }
        return payload.data;
      })
      .finally(function() {
        if (timer) clearTimeout(timer);
      });
  }

  function loadPreviewStats() {
    const path = normalizePath(location.pathname);
    return fetchPathStats(path)
      .then(data => {
        if (path !== normalizePath(location.pathname)) return;
        setAuthoritativeStats(data, false);
        renderArticleCount(path, data.paths);
        dispatchPathCounts(data.paths);
      })
      .catch(error => {
        console.warn('Local preview stats unavailable:', error);
        fetchSnapshot();
      });
  }

  function renderArticleCount(path, paths) {
    const count = paths && paths[path];
    if (!Number.isSafeInteger(count) || count < 0) return false;
    setText('site_stats_value_post', formatNumber(count));
    return true;
  }

  function isArticleCountTarget() {
    return isArticlePage() && !!getCounter('site_stats_value_post');
  }

  function renderCachedArticleCount() {
    if (!isArticleCountTarget()) return false;
    var path = normalizePath(location.pathname);
    var count = readCachedPathCount(path);
    if (count == null) return false;
    var paths = {};
    paths[path] = count;
    return renderArticleCount(path, paths);
  }

  function applySnapshotPaths(paths, generatedAt) {
    if (!paths || typeof paths !== 'object' || Array.isArray(paths)) return;
    var ts = Date.parse(generatedAt || '');
    if (!Number.isFinite(ts)) ts = Date.now();
    cachePathCounts(paths, ts);
    if (!isArticleCountTarget()) return;
    if (currentArticleView && currentArticleView.confirmed) return;
    var path = normalizePath(location.pathname);
    if (currentArticleView && currentArticleView.path !== path) return;
    if (!Object.prototype.hasOwnProperty.call(paths, path)) return;
    var count = Number(paths[path]);
    if (!Number.isSafeInteger(count) || count < 0) return;
    renderArticleCount(path, paths);
  }

  function updateArticleCount(batch, paths) {
    if (paths) cachePathCounts(paths, Date.now());
    const view = currentArticleView;
    if (!view || !batch.includes(view) || !getCounter('site_stats_value_post')) return;
    if (renderArticleCount(view.path, paths)) {
      view.confirmed = true;
      return;
    }

    // Requeued visits keep the same view ID and share a single read-only fallback.
    if (view.fallbackRequested) return;
    view.fallbackRequested = true;
    fetchPathStats(view.path)
      .then(data => {
        cachePathCounts(data.paths, Date.now());
        if (currentArticleView !== view || view.confirmed) return;
        renderArticleCount(view.path, data.paths);
      })
      .catch(error => console.warn('Article count unavailable:', error));
  }

  function normalizePath(value) {
    var path = String(value || '');
    try {
      path = decodeURIComponent(path);
    } catch (error) {}
    if (!path) return '/';
    path = path.replace(/\/index\.html$/, '/');
    if (path.charAt(path.length - 1) !== '/') path += '/';
    return path;
  }

  function dispatchPathCounts(paths) {
    if (!paths || typeof paths !== 'object') return;
    window.__bytefisherPathCounts = paths;
    try {
      window.dispatchEvent(new CustomEvent('bytefisher:pathview', {
        detail: { paths: paths }
      }));
    } catch (error) {}
  }

  function createVisitEvent() {
    return {
      view: randomId(),
      path: normalizePath(location.pathname)
    };
  }

  function scheduleFlush() {
    if (flushTimer || flushing || !pendingBatch.length) return;
    flushTimer = setTimeout(function() {
      flushTimer = null;
      flushBatch(false);
    }, FLUSH_DELAY_MS);
    if (flushTimer && flushTimer.unref) flushTimer.unref();
  }

  function settleBatch(count, uvCount) {
    pendingPv = Math.max(0, pendingPv - count);
    pendingUvIncrement = Math.max(0, pendingUvIncrement - uvCount);
    renderCurrentStats();
  }

  function requeueBatch(batch, uvCount) {
    pendingBatch = batch.concat(pendingBatch);
    pendingUvIncrement = Math.max(pendingUvIncrement, uvCount);
    if (pendingBatch.length > MAX_PENDING_VIEWS) {
      var overflow = pendingBatch.length - MAX_PENDING_VIEWS;
      pendingBatch = pendingBatch.slice(overflow);
      pendingPv = Math.max(0, pendingPv - overflow);
    }
    renderCurrentStats();
    scheduleFlush();
  }

  function buildBatchBody(batch) {
    return JSON.stringify({
      visitor: getVisitorIdentity().id,
      views: batch.map(function(event) {
        return { view: event.view, path: event.path };
      })
    });
  }

  function flushBatch(useBeacon) {
    if (flushing || !pendingBatch.length) return;

    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }

    var batch = pendingBatch.slice(0, MAX_BATCH_VIEWS);
    var batchUv = pendingUvIncrement;
    var body = buildBatchBody(batch);
    pendingBatch = pendingBatch.slice(MAX_BATCH_VIEWS);

    if (useBeacon && navigator.sendBeacon && window.Blob) {
      try {
        var queued = navigator.sendBeacon(
          EVENT_URL,
          new Blob([body], { type: 'application/json;charset=UTF-8' })
        );
        if (queued) {
          settleBatch(batch.length, batchUv);
          if (pendingBatch.length) flushBatch(true);
          return;
        }
      } catch (error) {}
    }

    flushing = true;
    const articleAtStart = currentArticleView;
    let flushAgain = false;
    var controller = window.AbortController ? new AbortController() : null;
    var timer = controller ? setTimeout(function() {
      controller.abort();
    }, ARTICLE_TIMEOUT_MS) : null;
    if (timer && timer.unref) timer.unref();

    fetch(EVENT_URL, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json;charset=UTF-8'
      },
      body: body,
      signal: controller ? controller.signal : undefined
    })
      .then(function(res) {
        if (!res.ok) throw new Error('Event HTTP ' + res.status);
        return res.json();
      })
      .then(function(payload) {
        if (!payload || payload.errno || !payload.data) {
          throw new Error('Site stats event rejected');
        }
        settleBatch(batch.length, batchUv);
        if (payload.data.pv != null && payload.data.uv != null) {
          setAuthoritativeStats(payload.data, true);
        }
        updateArticleCount(batch, payload.data.paths);
        if (payload.data.paths) {
          dispatchPathCounts(payload.data.paths);
        }
        flushAgain = pendingBatch.length >= BATCH_SIZE;
      })
      .catch(function(error) {
        requeueBatch(batch, batchUv);
        updateArticleCount(batch);
        console.warn('Site stats event unavailable:', error);
      })
      .finally(function() {
        if (timer) clearTimeout(timer);
        flushing = false;
        // A PJAX article queued during this request should not wait for the timer.
        if (flushAgain || (currentArticleView && currentArticleView !== articleAtStart)) {
          flushBatch(false);
        } else {
          scheduleFlush();
        }
      });
  }

  function queueVisitEvent() {
    if (isLocalPreview()) return;

    var visitor = getVisitorIdentity();
    if (visitor.isNew) pendingUvIncrement = 1;

    const view = createVisitEvent();
    currentArticleView = isArticlePage() ? view : null;
    pendingBatch.push(view);
    pendingPv += 1;
    renderCurrentStats();

    if (currentArticleView || pendingBatch.length >= BATCH_SIZE) {
      flushBatch(false);
    } else {
      scheduleFlush();
    }
  }

  function loadPageStats() {
    showContainer('site_stats_container_uv');
    showContainer('site_stats_container_pv');
    renderCachedArticleCount();

    if (isPreviewEnabled()) {
      loadPreviewStats();
      return;
    }

    var cached = readLastStats();
    var statsFresh = isCacheFresh(cached);
    if (statsFresh) {
      setAuthoritativeStats(cached, false);
    }

    var articlePathCached = isArticleCountTarget() &&
      readCachedPathCount(normalizePath(location.pathname)) != null;
    if (!statsFresh || (isArticleCountTarget() && !articlePathCached)) {
      fetchSnapshot();
    }

    queueVisitEvent();
  }

  function bindPjax() {
    if (window.__bytefisherSiteStatsBound) return;
    window.__bytefisherSiteStatsBound = true;
    window.addEventListener('pjax:success', loadPageStats);
  }

  function bindFlushEvents() {
    window.addEventListener('pagehide', function() {
      flushBatch(true);
    });
    document.addEventListener('visibilitychange', function() {
      if (document.visibilityState === 'hidden') flushBatch(true);
    });
  }

  function startAutoRefresh() {
    if (window.__bytefisherStatsTimer) return;
    var timer = setInterval(function() {
      if (isPreviewEnabled()) {
        loadPreviewStats();
        return;
      }
      if (!isLocalPreview() && pendingPv === 0) refreshStats(true);
    }, REFRESH_INTERVAL_MS);
    if (timer && timer.unref) timer.unref();
    window.__bytefisherStatsTimer = timer;
  }

  function init() {
    loadPageStats();
    bindPjax();
    bindFlushEvents();
    startAutoRefresh();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
