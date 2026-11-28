(function () {
  'use strict';

  if (window.__ytRuSubsPageHookLoaded) return;
  window.__ytRuSubsPageHookLoaded = true;

  const SOURCE_TAG = 'yt-ru-subs-page';
  const TARGET_TAG = 'yt-ru-subs-content';

  // Map<videoId, Array<{ lang, kind, body, format, capturedAt }>>
  const capturedByVideo = new Map();
  const waiters = new Map(); // key: videoId -> Set<resolveFn>

  function notifyWaiters(videoId, entry) {
    const set = waiters.get(videoId);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try {
        fn(entry);
      } catch (_) {}
    }
  }

  function recordTimedtext(rawUrl, bodyText) {
    if (!bodyText || !bodyText.trim()) return;
    try {
      const u = new URL(rawUrl, location.origin);
      if (!u.pathname.includes('/api/timedtext')) return;
      if (u.searchParams.get('tlang')) return;
      const videoId = u.searchParams.get('v') || getCurrentVideoIdFromUrl();
      if (!videoId) return;
      const lang = (u.searchParams.get('lang') || '').toLowerCase();
      const kind = (u.searchParams.get('kind') || '').toLowerCase();
      const trimmed = bodyText.trim();
      const format = trimmed.startsWith('{') ? 'json3' : 'xml';

      const entry = {
        videoId,
        lang,
        kind,
        body: trimmed,
        format,
        capturedAt: Date.now()
      };

      const list = capturedByVideo.get(videoId) || [];
      // Keep latest for each (lang, kind)
      const filtered = list.filter((x) => !(x.lang === lang && x.kind === kind));
      filtered.push(entry);
      capturedByVideo.set(videoId, filtered);
      if (capturedByVideo.size > 20) {
        const oldestKey = capturedByVideo.keys().next().value;
        capturedByVideo.delete(oldestKey);
      }

      notifyWaiters(videoId, entry);
      window.postMessage(
        {
          source: SOURCE_TAG,
          type: 'YT_RU_TIMEDTEXT_INTERCEPTED',
          videoId,
          lang,
          kind,
          format,
          body: trimmed
        },
        '*'
      );
    } catch (_) {}
  }

  function getCurrentVideoIdFromUrl() {
    try {
      const u = new URL(location.href);
      const v = u.searchParams.get('v');
      if (v) return v;
      const m = u.pathname.match(/\/shorts\/([a-zA-Z0-9_-]{6,})/);
      if (m) return m[1];
      const live = u.pathname.match(/\/live\/([a-zA-Z0-9_-]{6,})/);
      if (live) return live[1];
    } catch (_) {}
    return null;
  }

  // Hook window.fetch passively
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const promise = origFetch.apply(this, arguments);
      try {
        const urlStr = typeof input === 'string' ? input : (input && input.url) || '';
        if (urlStr.includes('/api/timedtext')) {
          promise
            .then((resp) => {
              if (resp && resp.ok) {
                resp
                  .clone()
                  .text()
                  .then((text) => recordTimedtext(urlStr, text))
                  .catch(() => {});
              }
            })
            .catch(() => {});
        }
      } catch (_) {}
      return promise;
    };
  }

  // Hook XMLHttpRequest passively
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      this.__ytRuSubsUrl = typeof url === 'string' ? url : String(url || '');
    } catch (_) {}
    return origXhrOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    try {
      const urlStr = this.__ytRuSubsUrl || '';
      if (urlStr.includes('/api/timedtext')) {
        this.addEventListener('load', function () {
          try {
            if (this.status >= 200 && this.status < 300 && typeof this.responseText === 'string') {
              recordTimedtext(urlStr, this.responseText);
            }
          } catch (_) {}
        });
      }
    } catch (_) {}
    return origXhrSend.apply(this, arguments);
  };

  function getPlayerResponseForVideo(videoId) {
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getPlayerResponse === 'function') {
        const pr = player.getPlayerResponse();
        if (pr && pr.videoDetails && (!videoId || pr.videoDetails.videoId === videoId)) {
          return pr;
        }
      }
    } catch (_) {}

    try {
      const initPr = window.ytInitialPlayerResponse;
      if (initPr && initPr.videoDetails && (!videoId || initPr.videoDetails.videoId === videoId)) {
        return initPr;
      }
    } catch (_) {}

    return null;
  }

  async function waitForPlayerResponse(videoId, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 2600);
    while (Date.now() < deadline) {
      const pr = getPlayerResponseForVideo(videoId);
      if (pr) return pr;
      await new Promise((r) => setTimeout(r, 150));
    }
    return getPlayerResponseForVideo(videoId);
  }

  function isEnglishCode(code) {
    const c = String(code || '').toLowerCase();
    return c === 'en' || c.startsWith('en-') || c.startsWith('en_');
  }

  function pickBestEnglishTrack(captionTracks) {
    if (!Array.isArray(captionTracks) || captionTracks.length === 0) return null;
    const enTracks = captionTracks.filter((t) => isEnglishCode(t && t.languageCode));
    if (enTracks.length === 0) return null;

    const isAuto = (t) => t.kind === 'asr' || (typeof t.vssId === 'string' && t.vssId.startsWith('a.'));
    enTracks.sort((a, b) => {
      const score = (t) => {
        const autoPen = isAuto(t) ? 10 : 0;
        const c = String(t.languageCode || '').toLowerCase();
        const codePen = c === 'en' ? 0 : c === 'en-us' ? 1 : 2;
        return autoPen + codePen;
      };
      return score(a) - score(b);
    });
    const best = enTracks[0];
    return {
      track: best,
      isAuto: isAuto(best),
      languageCode: best.languageCode || 'en'
    };
  }

  function findCapturedEnglish(videoId) {
    const list = capturedByVideo.get(videoId) || [];
    const enList = list.filter((x) => isEnglishCode(x.lang));
    if (enList.length === 0) return null;
    enList.sort((a, b) => {
      const aAuto = a.kind === 'asr' ? 1 : 0;
      const bAuto = b.kind === 'asr' ? 1 : 0;
      if (aAuto !== bAuto) return aAuto - bAuto;
      const aJson = a.format === 'json3' ? 0 : 1;
      const bJson = b.format === 'json3' ? 0 : 1;
      if (aJson !== bJson) return aJson - bJson;
      return b.capturedAt - a.capturedAt;
    });
    return enList[0];
  }

  async function tryFetchTrackDirectly(baseUrl) {
    if (!baseUrl) return null;
    try {
      const u = new URL(baseUrl, location.origin);
      u.searchParams.set('fmt', 'json3');
      const resp = await origFetch(u.toString(), { credentials: 'include' });
      if (resp.ok) {
        const text = (await resp.text()).trim();
        if (text) {
          return {
            body: text,
            format: text.startsWith('{') ? 'json3' : 'xml'
          };
        }
      }
    } catch (_) {}
    return null;
  }

  async function probePlayerCaptions(videoId, languageCode) {
    const player = document.getElementById('movie_player');
    if (!player || typeof player.setOption !== 'function' || typeof player.getOption !== 'function') {
      return null;
    }

    const nativeCapContainer = document.querySelector('.ytp-caption-window-container');
    const prevVisibility = nativeCapContainer ? nativeCapContainer.style.visibility : '';
    let prevTrack = null;
    try {
      prevTrack = player.getOption('captions', 'track');
    } catch (_) {}

    const waitPromise = new Promise((resolve) => {
      let set = waiters.get(videoId);
      if (!set) {
        set = new Set();
        waiters.set(videoId, set);
      }
      const timer = setTimeout(() => {
        set.delete(onEntry);
        resolve(null);
      }, 1800);

      function onEntry(entry) {
        if (isEnglishCode(entry.lang)) {
          clearTimeout(timer);
          set.delete(onEntry);
          resolve(entry);
        }
      }
      set.add(onEntry);
    });

    try {
      if (nativeCapContainer) nativeCapContainer.style.visibility = 'hidden';
      if (typeof player.loadModule === 'function') {
        player.loadModule('captions');
      }
      player.setOption('captions', 'track', { languageCode });
    } catch (_) {}

    const captured = await waitPromise;

    try {
      if (prevTrack && prevTrack.languageCode) {
        player.setOption('captions', 'track', prevTrack);
      } else {
        player.setOption('captions', 'track', {});
      }
    } catch (_) {}
    if (nativeCapContainer) {
      nativeCapContainer.style.visibility = prevVisibility;
    }

    return captured;
  }

  async function handleGetVideoData(videoId) {
    const pr = await waitForPlayerResponse(videoId, 2600);
    const details = (pr && pr.videoDetails) || {};
    const micro = (pr && pr.microformat && pr.microformat.playerMicroformatRenderer) || {};
    const title = details.title || document.title.replace(/ - YouTube$/, '').trim();
    const channelName = details.author || '';
    const lengthSeconds = Number(details.lengthSeconds || 0) || 0;
    const category = String(micro.category || '') || (details.musicVideoType ? 'Music' : '');

    const captionTracks =
      (pr &&
        pr.captions &&
        pr.captions.playerCaptionsTracklistRenderer &&
        pr.captions.playerCaptionsTracklistRenderer.captionTracks) ||
      [];

    const chosen = pickBestEnglishTrack(captionTracks);
    if (!chosen) {
      return {
        status: 'no_english_captions',
        videoId,
        title,
        channelName,
        lengthSeconds,
        category,
        availableLanguages: captionTracks.map((t) => t.languageCode).filter(Boolean)
      };
    }

    // 1. Already intercepted? Prefer json3 captures (word-level tOffsetMs) before reusing xml.
    const cached = findCapturedEnglish(videoId);
    if (cached && cached.format === 'json3' && (!chosen.isAuto ? cached.kind !== 'asr' : true)) {
      return {
        status: 'captions_found',
        videoId,
        title,
        channelName,
        lengthSeconds,
        category,
        isAuto: cached.kind === 'asr',
        languageCode: cached.lang || chosen.languageCode,
        format: cached.format,
        payload: cached.body
      };
    }

    // 1b. Check PerformanceResourceTiming for any /api/timedtext already fetched before hook attached
    try {
      const perfEntries = performance.getEntriesByType('resource') || [];
      for (let i = perfEntries.length - 1; i >= 0; i -= 1) {
        const entryName = perfEntries[i] && perfEntries[i].name;
        if (!entryName || !entryName.includes('/api/timedtext')) continue;
        const pu = new URL(entryName);
        if (pu.searchParams.get('v') === videoId && isEnglishCode(pu.searchParams.get('lang')) && !pu.searchParams.get('tlang')) {
          const fromPerf = await tryFetchTrackDirectly(entryName);
          if (fromPerf) {
            return {
              status: 'captions_found',
              videoId,
              title,
              channelName,
              lengthSeconds,
              category,
              isAuto: (pu.searchParams.get('kind') || '').toLowerCase() === 'asr' || chosen.isAuto,
              languageCode: pu.searchParams.get('lang') || chosen.languageCode,
              format: fromPerf.format,
              payload: fromPerf.body
            };
          }
        }
      }
    } catch (_) {}

    // 2. Direct same-origin fetch of timedtext baseUrl
    const direct = await tryFetchTrackDirectly(chosen.track.baseUrl);
    if (direct) {
      return {
        status: 'captions_found',
        videoId,
        title,
        channelName,
        lengthSeconds,
        category,
        isAuto: chosen.isAuto,
        languageCode: chosen.languageCode,
        format: direct.format,
        payload: direct.body
      };
    }

    // 3. Player probe (handles pot-protected tracks when direct fetch returns empty)
    const probed = await probePlayerCaptions(videoId, chosen.languageCode);
    if (probed) {
      return {
        status: 'captions_found',
        videoId,
        title,
        channelName,
        lengthSeconds,
        category,
        isAuto: probed.kind === 'asr' || chosen.isAuto,
        languageCode: probed.lang || chosen.languageCode,
        format: probed.format,
        payload: probed.body
      };
    }

    // 3b. Reuse non-json3 cached capture if direct json3 fetch and player probe could not fetch one.
    if (cached && (!chosen.isAuto ? cached.kind !== 'asr' : true)) {
      return {
        status: 'captions_found',
        videoId,
        title,
        channelName,
        lengthSeconds,
        category,
        isAuto: cached.kind === 'asr',
        languageCode: cached.lang || chosen.languageCode,
        format: cached.format,
        payload: cached.body
      };
    }

    // 4. Fallback to local server yt-dlp caption extraction
    return {
      status: 'needs_server_captions',
      videoId,
      title,
      channelName,
      lengthSeconds,
      category,
      isAuto: chosen.isAuto,
      languageCode: chosen.languageCode
    };
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== TARGET_TAG || msg.type !== 'YT_RU_GET_VIDEO_DATA') return;

    const { requestId, videoId } = msg;
    try {
      const result = await handleGetVideoData(videoId);
      window.postMessage(
        Object.assign({ source: SOURCE_TAG, type: 'YT_RU_VIDEO_DATA_RESULT', requestId }, result),
        '*'
      );
    } catch (err) {
      window.postMessage(
        {
          source: SOURCE_TAG,
          type: 'YT_RU_VIDEO_DATA_RESULT',
          requestId,
          status: 'error',
          videoId,
          error: err && err.message ? err.message : String(err)
        },
        '*'
      );
    }
  });
})();
