(function () {
  'use strict';

  if (window.__ytRuSubsContentLoaded) return;
  window.__ytRuSubsContentLoaded = true;

  const PAGE_SOURCE = 'yt-ru-subs-page';
  const CONTENT_SOURCE = 'yt-ru-subs-content';
  const { findActiveCueIndex } = globalThis.YTRuSubtitleUtils;

  let settings = {
    enabled: true,
    displayMode: 'dual',
    ruFirst: true,
    fontSizeRu: 24,
    fontSizeEn: 16,
    bgOpacity: 0.72,
    bottomOffsetPct: 8,
    syncOffsetMs: 0
  };

  let currentVideoId = null;
  let currentVideoMeta = { title: '', channelName: '', category: '', lengthSeconds: 0, url: '' };
  let videoSyncOffsetMs = 0;
  let segments = [];
  let segmentIndexById = new Map();
  let sessionState = null;

  let overlayEl = null;
  let boxEl = null;
  let linePrimaryEl = null;
  let lineSecondaryEl = null;
  let statusPillEl = null;
  let statusTextEl = null;
  let statusProgressFillEl = null;
  let playerBtnEl = null;
  let playerBtnModeEl = null;

  let pillHideTimer = null;
  let pillDismissedForVideo = false;
  let rafId = null;
  let routePollTimer = null;
  let attachedVideoEl = null;
  let lastPlaybackSyncTs = 0;
  let lastRenderSignature = '';
  let reqSeq = 0;
  let isTornDown = false;
  const pendingPageRequests = new Map();

  function isContextValid() {
    if (isTornDown) return false;
    try {
      return Boolean(chrome && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function teardownOrphanedInstance() {
    if (isTornDown) return;
    isTornDown = true;
    stopRafLoop();
    if (routePollTimer !== null) {
      clearInterval(routePollTimer);
      routePollTimer = null;
    }
    if (pillHideTimer !== null) {
      clearTimeout(pillHideTimer);
      pillHideTimer = null;
    }
    window.removeEventListener('yt-navigate-finish', handleRouteChange);
    window.removeEventListener('yt-page-data-updated', onPageDataUpdated);
    window.removeEventListener('popstate', handleRouteChange);
    window.removeEventListener('message', onWindowMessage);
    document.removeEventListener('keydown', onKeyDown);
  }

  async function safeSendMessage(msg) {
    if (!isContextValid()) {
      teardownOrphanedInstance();
      return null;
    }
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (err) {
      const text = String((err && err.message) || err || '');
      if (/Extension context invalidated/i.test(text)) {
        teardownOrphanedInstance();
      }
      return null;
    }
  }

  function extractVideoIdFromUrl(href) {
    try {
      const u = new URL(href || location.href);
      if (u.pathname === '/watch') {
        return u.searchParams.get('v');
      }
      const shorts = u.pathname.match(/\/shorts\/([a-zA-Z0-9_-]{6,})/);
      if (shorts) return shorts[1];
      const live = u.pathname.match(/\/live\/([a-zA-Z0-9_-]{6,})/);
      if (live) return live[1];
    } catch (_) {}
    return null;
  }

  function getPlayerContainer() {
    return (
      document.getElementById('movie_player') ||
      document.getElementById('shorts-player') ||
      document.querySelector('.html5-video-player')
    );
  }

  function getVideoElement() {
    const player = getPlayerContainer();
    if (player) {
      const v = player.querySelector('video.html5-main-video') || player.querySelector('video');
      if (v) return v;
    }
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function ensureOverlayElements() {
    const player = getPlayerContainer();
    if (!player) return false;

    if (!overlayEl || !player.contains(overlayEl)) {
      if (overlayEl && overlayEl.parentElement) overlayEl.remove();
      overlayEl = document.createElement('div');
      overlayEl.id = 'yt-ru-subs-overlay';
      overlayEl.className = 'yt-ru-subs-overlay yt-ru-hidden';

      boxEl = document.createElement('div');
      boxEl.className = 'yt-ru-subs-box';
      boxEl.title = 'Клик — скопировать фразу · Перетаскивание вверх/вниз — высота субтитров';

      linePrimaryEl = document.createElement('p');
      linePrimaryEl.className = 'yt-ru-line';
      lineSecondaryEl = document.createElement('p');
      lineSecondaryEl.className = 'yt-ru-line';

      boxEl.appendChild(linePrimaryEl);
      boxEl.appendChild(lineSecondaryEl);
      overlayEl.appendChild(boxEl);
      player.appendChild(overlayEl);
      wireBoxInteractions(boxEl);
    }

    if (!statusPillEl || !player.contains(statusPillEl)) {
      if (statusPillEl && statusPillEl.parentElement) statusPillEl.remove();
      statusPillEl = document.createElement('div');
      statusPillEl.id = 'yt-ru-subs-status';
      statusPillEl.className = 'yt-ru-status-pill yt-ru-pill-hidden';

      const dot = document.createElement('span');
      dot.className = 'yt-ru-status-dot';

      statusTextEl = document.createElement('span');
      statusTextEl.className = 'yt-ru-status-text';

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'yt-ru-status-close';
      closeBtn.textContent = '×';
      closeBtn.title = 'Скрыть уведомление';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pillDismissedForVideo = true;
        statusPillEl.classList.add('yt-ru-pill-hidden');
      });

      const progTrack = document.createElement('div');
      progTrack.className = 'yt-ru-status-progress';
      statusProgressFillEl = document.createElement('div');
      statusProgressFillEl.className = 'yt-ru-status-progress-fill';
      progTrack.appendChild(statusProgressFillEl);

      statusPillEl.appendChild(dot);
      statusPillEl.appendChild(statusTextEl);
      statusPillEl.appendChild(closeBtn);
      statusPillEl.appendChild(progTrack);
      player.appendChild(statusPillEl);
    }

    applyAppearanceStyles();
    ensurePlayerButton(player);
    attachVideoListeners();
    return true;
  }

  function ensurePlayerButton(player) {
    try {
      const rightControls = player.querySelector('.ytp-right-controls');
      if (!rightControls) return;

      if (!playerBtnEl || !rightControls.contains(playerBtnEl)) {
        if (playerBtnEl && playerBtnEl.parentElement) playerBtnEl.remove();
        playerBtnEl = document.createElement('button');
        playerBtnEl.type = 'button';
        playerBtnEl.className = 'ytp-button yt-ru-player-btn';
        playerBtnEl.setAttribute('aria-label', 'Русские субтитры (YouTube RU Subtitles)');

        const badge = document.createElement('span');
        badge.className = 'yt-ru-btn-badge';
        badge.textContent = 'RU';

        playerBtnModeEl = document.createElement('span');
        playerBtnModeEl.className = 'yt-ru-btn-submode';

        playerBtnEl.appendChild(badge);
        playerBtnEl.appendChild(playerBtnModeEl);
        playerBtnEl.addEventListener('click', (e) => {
          e.stopPropagation();
          cycleDisplayQuickMode();
        });

        const ccBtn = rightControls.querySelector('.ytp-subtitles-button');
        if (ccBtn && ccBtn.parentElement && rightControls.contains(ccBtn.parentElement)) {
          ccBtn.parentElement.insertBefore(playerBtnEl, ccBtn);
        } else {
          rightControls.prepend(playerBtnEl);
        }
      }
      updatePlayerButtonState();
    } catch (_) {}
  }

  function updatePlayerButtonState() {
    if (!playerBtnEl) return;
    if (settings.enabled) {
      playerBtnEl.classList.add('yt-ru-btn-active');
      const shortLabel = settings.displayMode === 'dual' ? '2x' : settings.displayMode === 'en' ? 'EN' : '';
      if (playerBtnModeEl) playerBtnModeEl.textContent = shortLabel;
      const modeName =
        settings.displayMode === 'dual'
          ? 'Двойные (RU + EN)'
          : settings.displayMode === 'ru'
            ? 'Только RU'
            : 'Только EN';
      playerBtnEl.title = `YouTube RU Subtitles: ${modeName} (клик — переключить, Alt+R — вкл/выкл)`;
    } else {
      playerBtnEl.classList.remove('yt-ru-btn-active');
      if (playerBtnModeEl) playerBtnModeEl.textContent = '';
      playerBtnEl.title = 'YouTube RU Subtitles: Выкл (клик — включить)';
    }
  }

  async function cycleDisplayQuickMode() {
    let patch;
    if (!settings.enabled) {
      patch = { enabled: true, displayMode: 'dual' };
    } else if (settings.displayMode === 'dual') {
      patch = { enabled: true, displayMode: 'ru' };
    } else {
      patch = { enabled: false };
    }
    const res = await safeSendMessage({ type: 'SAVE_SETTINGS', settings: patch });
    if (res && res.ok) {
      settings = res.settings;
      applyAppearanceStyles();
      updatePlayerButtonState();
      lastRenderSignature = '';
      renderCurrentCue();
      if (settings.enabled && currentVideoId && segments.length === 0) {
        loadCurrentVideoSubtitles(false);
      }
    }
  }

  function applyAppearanceStyles() {
    if (!overlayEl) return;
    overlayEl.style.setProperty('--yt-ru-size-ru', `${settings.fontSizeRu || 24}px`);
    overlayEl.style.setProperty('--yt-ru-size-en', `${settings.fontSizeEn || 16}px`);
    overlayEl.style.setProperty('--yt-ru-bg-opacity', String(settings.bgOpacity ?? 0.72));
    overlayEl.style.setProperty('--yt-ru-bottom', `${settings.bottomOffsetPct ?? 8}%`);
  }

  function showToastPill(message, durationMs) {
    if (!statusPillEl || !statusTextEl) return;
    if (pillHideTimer) {
      clearTimeout(pillHideTimer);
      pillHideTimer = null;
    }
    statusPillEl.classList.remove('yt-ru-pill-working', 'yt-ru-pill-error', 'yt-ru-pill-hidden');
    statusPillEl.classList.add('yt-ru-pill-ready');
    statusTextEl.textContent = message;
    pillHideTimer = setTimeout(() => {
      if (sessionState && sessionState.status && sessionState.status !== 'ready' && sessionState.status !== 'idle') {
        updateStatusPill(sessionState);
      } else if (statusPillEl) {
        statusPillEl.classList.add('yt-ru-pill-hidden');
      }
    }, durationMs || 1500);
  }

  function wireBoxInteractions(box) {
    let pointerId = null;
    let startY = 0;
    let startBottomPct = 8;
    let moved = false;

    box.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    box.addEventListener('dblclick', (e) => {
      e.stopPropagation();
    });

    box.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      pointerId = e.pointerId;
      startY = e.clientY;
      startBottomPct = Number(settings.bottomOffsetPct ?? 8);
      moved = false;
      try {
        box.setPointerCapture(pointerId);
      } catch (_) {}
    });

    box.addEventListener('pointermove', (e) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      const dy = startY - e.clientY;
      if (!moved && Math.abs(dy) < 5) return;
      moved = true;
      box.classList.add('yt-ru-dragging');
      if (overlayEl) overlayEl.classList.add('yt-ru-dragging-overlay');

      const player = getPlayerContainer();
      const playerH = (player && player.clientHeight) || 540;
      const deltaPct = (dy / playerH) * 100;
      const nextPct = Math.max(2, Math.min(32, Math.round((startBottomPct + deltaPct) * 2) / 2));
      settings.bottomOffsetPct = nextPct;
      applyAppearanceStyles();
    });

    const finishPointer = (e) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      e.stopPropagation();
      try {
        box.releasePointerCapture(pointerId);
      } catch (_) {}
      pointerId = null;
      box.classList.remove('yt-ru-dragging');
      if (overlayEl) overlayEl.classList.remove('yt-ru-dragging-overlay');

      if (moved) {
        const savedPct = Math.round(Number(settings.bottomOffsetPct ?? 8));
        settings.bottomOffsetPct = savedPct;
        applyAppearanceStyles();
        safeSendMessage({ type: 'SAVE_SETTINGS', settings: { bottomOffsetPct: savedPct } });
      } else {
        const lines = [linePrimaryEl && linePrimaryEl.textContent, lineSecondaryEl && lineSecondaryEl.textContent]
          .map((s) => (s || '').trim())
          .filter((s) => s && s !== 'Перевод...');
        if (lines.length && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard
            .writeText(lines.join('\n'))
            .then(() => {
              box.classList.add('yt-ru-copied');
              setTimeout(() => box.classList.remove('yt-ru-copied'), 650);
              showToastPill('Фраза скопирована в буфер', 1400);
            })
            .catch(() => {});
        }
      }
    };

    box.addEventListener('pointerup', finishPointer);
    box.addEventListener('pointercancel', finishPointer);
  }

  function updateStatusPill(state) {
    if (!statusPillEl || !statusTextEl) return;
    if (pillHideTimer) {
      clearTimeout(pillHideTimer);
      pillHideTimer = null;
    }

    if (!settings.enabled || !state || state.status === 'idle' || pillDismissedForVideo) {
      statusPillEl.classList.add('yt-ru-pill-hidden');
      return;
    }

    statusPillEl.classList.remove('yt-ru-pill-working', 'yt-ru-pill-ready', 'yt-ru-pill-error', 'yt-ru-pill-hidden');

    if (state.status === 'error') {
      statusPillEl.classList.add('yt-ru-pill-error');
      statusTextEl.textContent = state.error || state.statusText || 'Ошибка перевода';
      return;
    }

    if (state.status === 'ready') {
      statusPillEl.classList.add('yt-ru-pill-ready');
      statusTextEl.textContent = state.statusText || 'Субтитры готовы';
      pillHideTimer = setTimeout(() => {
        if (statusPillEl) statusPillEl.classList.add('yt-ru-pill-hidden');
      }, 2600);
      return;
    }

    statusPillEl.classList.add('yt-ru-pill-working');
    const pct = Math.max(5, Math.min(99, Math.round(Number(state.progress) || 0)));
    if (statusProgressFillEl) {
      statusProgressFillEl.style.width = `${pct}%`;
    }
    if (state.status === 'translating' && state.totalCount > 0) {
      const cleanLabel = (state.statusText || 'Перевод').replace(/^Whisper:.*$/i, 'Перевод');
      statusTextEl.textContent = `${cleanLabel} (${state.translatedCount || 0}/${state.totalCount})`;
    } else {
      statusTextEl.textContent = state.statusText || 'Обработка субтитров...';
    }
  }

  function setSegments(nextSegments) {
    segments = Array.isArray(nextSegments) ? nextSegments : [];
    segmentIndexById = new Map();
    for (let i = 0; i < segments.length; i += 1) {
      segmentIndexById.set(segments[i].id, i);
    }
    lastRenderSignature = '';
    renderCurrentCue();
  }

  function applySegmentUpdates(updates) {
    if (!Array.isArray(updates) || updates.length === 0) return;
    for (const u of updates) {
      const idx = segmentIndexById.get(u.id);
      if (idx !== undefined && segments[idx]) {
        if (u.en) segments[idx].en = u.en;
        if (u.ru) segments[idx].ru = u.ru;
      }
    }
    lastRenderSignature = '';
    renderCurrentCue();
  }

  function renderCurrentCue() {
    if (!overlayEl || !linePrimaryEl || !lineSecondaryEl) return;

    const video = getVideoElement();
    const player = getPlayerContainer();
    const isAdShowing = Boolean(
      player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))
    );
    if (!settings.enabled || !video || !segments.length || isAdShowing) {
      if (lastRenderSignature !== 'HIDDEN') {
        overlayEl.classList.add('yt-ru-hidden');
        lastRenderSignature = 'HIDDEN';
      }
      return;
    }

    const offsetMs = Number(videoSyncOffsetMs) || 0;
    const timeMs = Math.round((video.currentTime || 0) * 1000) - offsetMs;
    const nativeCap = player && player.querySelector('.ytp-caption-window-container');
    if (nativeCap) {
      nativeCap.style.opacity = settings.enabled && segments.length > 0 ? '0' : '';
    }
    const idx = findActiveCueIndex(segments, timeMs);
    if (idx < 0) {
      if (lastRenderSignature !== 'NONE') {
        overlayEl.classList.add('yt-ru-hidden');
        lastRenderSignature = 'NONE';
      }
      return;
    }

    const cue = segments[idx];
    const ruText = (cue.ru || '').trim();
    const enText = (cue.en || '').trim();
    const mode = settings.displayMode || 'dual';
    const ruFirst = settings.ruFirst !== false;
    const isStillWorking = Boolean(
      !sessionState ||
        sessionState.status === 'translating' ||
        sessionState.status === 'extracting' ||
        sessionState.status === 'whisper_downloading' ||
        sessionState.status === 'whisper_transcribing'
    );

    const sig = `${cue.id}|${mode}|${ruFirst}|${isStillWorking}|${ruText}|${enText}`;
    if (sig === lastRenderSignature) return;
    lastRenderSignature = sig;

    let topText = '';
    let topClass = 'yt-ru-line';
    let bottomText = '';
    let bottomClass = 'yt-ru-line';

    if (mode === 'ru') {
      if (ruText) {
        topText = ruText;
        topClass = 'yt-ru-line yt-ru-line-ru';
      } else if (isStillWorking) {
        topText = enText ? `${enText} (перевод...)` : '';
        topClass = 'yt-ru-line yt-ru-line-pending';
      } else {
        topText = enText;
        topClass = 'yt-ru-line yt-ru-line-ru';
      }
    } else if (mode === 'en') {
      topText = enText;
      topClass = 'yt-ru-line yt-ru-line-ru';
    } else {
      // dual
      const ruDisplay = ruText || (isStillWorking ? 'Перевод...' : '');
      const ruCls = ruText ? 'yt-ru-line yt-ru-line-ru' : 'yt-ru-line yt-ru-line-pending';
      const enCls = 'yt-ru-line yt-ru-line-en';

      if (ruFirst) {
        topText = ruDisplay;
        topClass = ruCls;
        bottomText = enText;
        bottomClass = enCls;
      } else {
        topText = enText;
        topClass = enCls;
        bottomText = ruDisplay;
        bottomClass = ruCls;
      }
    }

    if (!topText && !bottomText) {
      overlayEl.classList.add('yt-ru-hidden');
      return;
    }

    linePrimaryEl.className = topClass;
    linePrimaryEl.textContent = topText;
    linePrimaryEl.style.display = topText ? '' : 'none';

    lineSecondaryEl.className = bottomClass;
    lineSecondaryEl.textContent = bottomText;
    lineSecondaryEl.style.display = bottomText ? '' : 'none';

    overlayEl.classList.remove('yt-ru-hidden');
  }

  function maybeSyncPlaybackTime(force) {
    if (!currentVideoId || !sessionState || sessionState.status !== 'translating') return;
    const now = Date.now();
    if (!force && now - lastPlaybackSyncTs < 2500) return;
    const video = getVideoElement();
    if (!video) return;
    lastPlaybackSyncTs = now;
    safeSendMessage({
      type: 'UPDATE_PLAYBACK_TIME',
      videoId: currentVideoId,
      currentTimeMs: Math.round((video.currentTime || 0) * 1000)
    });
  }

  function startRafLoop() {
    if (rafId !== null) return;
    const tick = () => {
      rafId = null;
      const v = getVideoElement();
      renderCurrentCue();
      if (v && !v.paused && !v.ended) {
        maybeSyncPlaybackTime(false);
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
  }

  function stopRafLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function attachVideoListeners() {
    const v = getVideoElement();
    if (!v || v === attachedVideoEl) return;
    attachedVideoEl = v;

    v.addEventListener('timeupdate', renderCurrentCue);
    v.addEventListener('seeked', () => {
      renderCurrentCue();
      maybeSyncPlaybackTime(true);
    });
    v.addEventListener('play', startRafLoop);
    v.addEventListener('playing', startRafLoop);
    v.addEventListener('pause', () => {
      stopRafLoop();
      renderCurrentCue();
    });
    v.addEventListener('ended', () => {
      stopRafLoop();
      renderCurrentCue();
    });

    if (!v.paused && !v.ended) {
      startRafLoop();
    }
  }

  function requestVideoDataFromPage(videoId) {
    return new Promise((resolve) => {
      const requestId = ++reqSeq;
      const timer = setTimeout(() => {
        pendingPageRequests.delete(requestId);
        resolve({ status: 'no_english_captions', videoId });
      }, 6500);

      pendingPageRequests.set(requestId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });

      window.postMessage(
        {
          source: CONTENT_SOURCE,
          type: 'YT_RU_GET_VIDEO_DATA',
          requestId,
          videoId
        },
        '*'
      );
    });
  }

  async function loadCurrentVideoSubtitles(forceRetranslate) {
    const videoId = extractVideoIdFromUrl(location.href);
    if (!videoId) return;

    ensureOverlayElements();
    if (!settings.enabled && !forceRetranslate) {
      updatePlayerButtonState();
      return;
    }

    const pageData = await requestVideoDataFromPage(videoId);
    // Abort if user already navigated elsewhere while waiting
    if (extractVideoIdFromUrl(location.href) !== videoId) return;

    const video = getVideoElement();
    const videoDurSec = video && Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration) : 0;
    currentVideoMeta = {
      title: pageData.title || document.title.replace(/ - YouTube$/, '').trim(),
      channelName: pageData.channelName || '',
      category: pageData.category || '',
      lengthSeconds: Number(pageData.lengthSeconds) || videoDurSec,
      url: location.href
    };

    const currentTimeMs = video ? Math.round((video.currentTime || 0) * 1000) : 0;

    const resp = await safeSendMessage({
      type: 'START_VIDEO_SUBTITLES',
      videoId,
      url: location.href,
      title: currentVideoMeta.title,
      channelName: currentVideoMeta.channelName,
      category: currentVideoMeta.category,
      durationSec: currentVideoMeta.lengthSeconds,
      captionStatus: pageData.status,
      format: pageData.format,
      payload: pageData.payload,
      isAuto: pageData.isAuto,
      currentTimeMs,
      forceRetranslate: Boolean(forceRetranslate)
    });

    if (resp && resp.ok && resp.state && resp.state.videoId === currentVideoId) {
      sessionState = resp.state;
      if (typeof resp.state.syncOffsetMs === 'number') {
        videoSyncOffsetMs = resp.state.syncOffsetMs;
      }
      if (Array.isArray(resp.state.segments) && resp.state.segments.length > 0) {
        setSegments(resp.state.segments);
      }
      updateStatusPill(sessionState);
    }
  }

  function handleRouteChange() {
    if (!isContextValid()) {
      teardownOrphanedInstance();
      return;
    }
    const nextVideoId = extractVideoIdFromUrl(location.href);
    if (nextVideoId === currentVideoId) {
      ensureOverlayElements();
      return;
    }

    currentVideoId = nextVideoId;
    currentVideoMeta = { title: '', channelName: '', category: '', lengthSeconds: 0, url: location.href };
    videoSyncOffsetMs = 0;
    sessionState = null;
    pillDismissedForVideo = false;
    setSegments([]);
    updateStatusPill(null);

    if (!nextVideoId) {
      stopRafLoop();
      return;
    }

    setTimeout(() => {
      if (!isContextValid()) {
        teardownOrphanedInstance();
        return;
      }
      if (extractVideoIdFromUrl(location.href) === nextVideoId) {
        loadCurrentVideoSubtitles(false);
      }
    }, 250);
  }

  function onPageDataUpdated() {
    if (!isContextValid()) {
      teardownOrphanedInstance();
      return;
    }
    ensureOverlayElements();
  }

  // Receive messages from MAIN-world page_hook.js
  function onWindowMessage(event) {
    if (!isContextValid()) {
      teardownOrphanedInstance();
      return;
    }
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== PAGE_SOURCE) return;

    if (msg.type === 'YT_RU_VIDEO_DATA_RESULT') {
      const resolver = pendingPageRequests.get(msg.requestId);
      if (resolver) {
        pendingPageRequests.delete(msg.requestId);
        resolver(msg);
      }
    } else if (msg.type === 'YT_RU_TIMEDTEXT_INTERCEPTED') {
      // If we caught English timedtext on the fly and current session had no segments or errored
      const lang = String(msg.lang || '').toLowerCase();
      const isEn = lang === 'en' || lang.startsWith('en-') || lang.startsWith('en_');
      if (
        isEn &&
        msg.videoId === currentVideoId &&
        settings.enabled &&
        (!sessionState || sessionState.status === 'error' || sessionState.status === 'idle')
      ) {
        const video = getVideoElement();
        const videoDurSec = video && Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration) : 0;
        safeSendMessage({
          type: 'START_VIDEO_SUBTITLES',
          videoId: currentVideoId,
          url: location.href,
          title: currentVideoMeta.title || document.title.replace(/ - YouTube$/, '').trim(),
          channelName: currentVideoMeta.channelName || '',
          category: currentVideoMeta.category || '',
          durationSec: currentVideoMeta.lengthSeconds || videoDurSec,
          captionStatus: 'captions_found',
          format: msg.format,
          payload: msg.body,
          isAuto: msg.kind === 'asr',
          currentTimeMs: video ? Math.round((video.currentTime || 0) * 1000) : 0
        });
      }
    }
  }
  window.addEventListener('message', onWindowMessage);

  // Receive updates from background.js & popup.js
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;

    if (msg.type === 'SETTINGS_UPDATED') {
      const prevEnabled = settings.enabled;
      settings = Object.assign({}, settings, msg.settings || {});
      applyAppearanceStyles();
      updatePlayerButtonState();
      lastRenderSignature = '';
      renderCurrentCue();
      if (!prevEnabled && settings.enabled && currentVideoId && segments.length === 0) {
        loadCurrentVideoSubtitles(false);
      }
      if (!settings.enabled) {
        updateStatusPill(null);
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'SUBTITLES_STATE') {
      const state = msg.state;
      if (!state || state.videoId !== currentVideoId) return;
      sessionState = state;
      if (typeof state.syncOffsetMs === 'number') {
        videoSyncOffsetMs = state.syncOffsetMs;
      }
      if (Array.isArray(state.segments)) {
        setSegments(state.segments);
      }
      updateStatusPill(state);
      return;
    }

    if (msg.type === 'VIDEO_SYNC_UPDATED') {
      if (msg.videoId !== currentVideoId) return;
      videoSyncOffsetMs = Number(msg.syncOffsetMs) || 0;
      if (sessionState) sessionState.syncOffsetMs = videoSyncOffsetMs;
      lastRenderSignature = '';
      renderCurrentCue();
      return;
    }

    if (msg.type === 'SUBTITLES_PATCH') {
      if (msg.videoId !== currentVideoId) return;
      if (!sessionState) sessionState = { videoId: msg.videoId };
      sessionState.status = msg.status;
      sessionState.statusText = msg.statusText;
      sessionState.progress = msg.progress;
      sessionState.translatedCount = msg.translatedCount;
      sessionState.totalCount = msg.totalCount;
      sessionState.engineUsed = msg.engineUsed;
      applySegmentUpdates(msg.updates);
      updateStatusPill(sessionState);
      return;
    }

    if (msg.type === 'TRIGGER_RELOAD_SUBTITLES') {
      pillDismissedForVideo = false;
      loadCurrentVideoSubtitles(Boolean(msg.forceRetranslate));
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'GET_CURRENT_PAGE_VIDEO') {
      sendResponse({
        ok: true,
        videoId: currentVideoId,
        url: location.href,
        title: currentVideoMeta.title || document.title.replace(/ - YouTube$/, '').trim(),
        channelName: currentVideoMeta.channelName || ''
      });
    }
  });

  // Keyboard shortcuts: Alt+R (toggle), Alt+[ / Alt+] (sync ±0.2s, Shift ±1.0s), Alt+\ (reset sync)
  function onKeyDown(e) {
    if (!isContextValid()) {
      teardownOrphanedInstance();
      return;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (document.activeElement && document.activeElement.isContentEditable)) {
      return;
    }
    if (!currentVideoId) return;

    if (e.code === 'KeyR' && !e.shiftKey) {
      e.preventDefault();
      safeSendMessage({ type: 'SAVE_SETTINGS', settings: { enabled: !settings.enabled } }).then((res) => {
        if (res && res.ok) {
          settings = res.settings;
          updatePlayerButtonState();
          lastRenderSignature = '';
          renderCurrentCue();
          if (settings.enabled) {
            showToastPill('Субтитры включены', 1300);
            if (segments.length === 0) loadCurrentVideoSubtitles(false);
          }
        }
      });
      return;
    }

    if (e.code === 'BracketLeft' || e.code === 'BracketRight' || e.code === 'Backslash') {
      e.preventDefault();
      const step = e.shiftKey ? 1000 : 200;
      const nextMs =
        e.code === 'Backslash'
          ? 0
          : Math.max(-30000, Math.min(30000, videoSyncOffsetMs + (e.code === 'BracketRight' ? step : -step)));
      videoSyncOffsetMs = nextMs;
      lastRenderSignature = '';
      renderCurrentCue();
      safeSendMessage({ type: 'SET_VIDEO_SYNC_OFFSET', videoId: currentVideoId, syncOffsetMs: nextMs });
      const sec = (nextMs / 1000).toFixed(1);
      const label = nextMs > 0 ? `+${sec}с` : nextMs < 0 ? `−${Math.abs(Number(sec)).toFixed(1)}с` : '0.0с';
      showToastPill(`Тайминг видео: ${label}`, 1400);
    }
  }
  document.addEventListener('keydown', onKeyDown);

  async function init() {
    // Clean up any stale DOM elements left behind before extension reload
    document
      .querySelectorAll('#yt-ru-subs-overlay, #yt-ru-subs-status, .yt-ru-player-btn')
      .forEach((node) => node.remove());

    const res = await safeSendMessage({ type: 'GET_SETTINGS' });
    if (res && res.ok && res.settings) {
      settings = res.settings;
    }

    window.addEventListener('yt-navigate-finish', handleRouteChange);
    window.addEventListener('yt-page-data-updated', onPageDataUpdated);
    window.addEventListener('popstate', handleRouteChange);

    // Lightweight periodic check for SPA URL changes or player DOM replacement
    routePollTimer = setInterval(() => {
      if (!isContextValid()) {
        teardownOrphanedInstance();
        return;
      }
      const urlVid = extractVideoIdFromUrl(location.href);
      if (urlVid !== currentVideoId) {
        handleRouteChange();
      } else if (currentVideoId) {
        ensureOverlayElements();
      }
    }, 900);

    handleRouteChange();
  }

  init();
})();
