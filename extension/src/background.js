'use strict';

importScripts('subtitle_utils.js', 'translator.js');

const {
  parseYouTubeJson3,
  parseYouTubeXml,
  mergeCuesIntoSentences,
  isLikelyMusicVideo,
  parseArtistAndTrack,
  selectBestLrclibCandidate,
  buildAlignedLrclibCues,
  buildSrt
} = globalThis.YTRuSubtitleUtils;

const {
  DEFAULT_GEMINI_MODEL,
  buildBatches,
  prioritizeBatchIndices,
  translateBatchWithGemini,
  translateBatchFreeGoogle,
  fetchGeminiModels
} = globalThis.YTRuTranslator;

const SETTINGS_KEY = 'ytRuSettings';
const CACHE_INDEX_KEY = 'ytRuCacheIndex';
const CACHE_PREFIX = 'ytRuCache:';
const MAX_CACHED_VIDEOS = 20;

const DEFAULT_SETTINGS = {
  enabled: true,
  displayMode: 'dual', // 'dual' | 'ru' | 'en'
  ruFirst: true,
  geminiApiKey: '',
  geminiModel: DEFAULT_GEMINI_MODEL,
  translationStyle: 'auto',
  customPrompt: '',
  useFreeFallbackIfNoKey: true,
  whisperServerUrl: 'http://127.0.0.1:8765',
  whisperModel: 'large-v3-turbo',
  autoWhisperOnMissing: true,
  fontSizeRu: 24,
  fontSizeEn: 16,
  bgOpacity: 0.72,
  bottomOffsetPct: 8,
  syncOffsetMs: 0
};

// Active per-video sessions keyed by videoId
const sessions = new Map();
let globalJobSeq = 0;

// Active & recent YouTube video/audio download jobs
const downloadByJobId = new Map();
const downloadByVideoId = new Map();
let latestDownloadJobId = null;

function sanitizeChromeDownloadFilename(name, fallbackExt) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120);
  if (cleaned && /\.[a-z0-9]{2,5}$/i.test(cleaned)) return cleaned;
  const ext = String(fallbackExt || 'mp4').replace(/[^a-z0-9]/gi, '') || 'mp4';
  return `${cleaned || 'youtube_video'}.${ext}`;
}

async function fetchVideoDownloadInfo(serverUrl, { videoId, url }) {
  const base = String(serverUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 22000);
  try {
    const res = await fetch(`${base}/api/video-info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId: videoId || '', url: url || '' }),
      signal: ctrl.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Сервер вернул ошибку ${res.status}`);
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Превышено время ожидания получения форматов видео');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function triggerChromeDownload(serverUrl, job) {
  const base = String(serverUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
  const fileUrl = `${base}/api/downloads/${encodeURIComponent(job.jobId)}/file`;
  const safeFilename = sanitizeChromeDownloadFilename(job.filename, job.ext);
  try {
    const dlId = await chrome.downloads.download({
      url: fileUrl,
      filename: safeFilename,
      saveAs: false
    });
    job.chromeDownloadId = dlId;
    job.savedToChrome = true;
    return dlId;
  } catch (_) {
    // Fallback without explicit filename so Chrome uses server's RFC 5987 Content-Disposition
    const dlId = await chrome.downloads.download({
      url: fileUrl,
      saveAs: false
    });
    job.chromeDownloadId = dlId;
    job.savedToChrome = true;
    return dlId;
  }
}

function serializeDownloadJob(job) {
  if (!job) return null;
  return {
    jobId: job.jobId,
    videoId: job.videoId,
    url: job.url,
    mode: job.mode,
    quality: job.quality,
    embedSubs: Boolean(job.embedSubs),
    subsEmbedded: Boolean(job.subsEmbedded),
    status: job.status,
    stage: job.stage,
    progress: job.progress || 0,
    downloadedBytes: job.downloadedBytes || 0,
    totalBytes: job.totalBytes || 0,
    speedBytes: job.speedBytes || 0,
    etaSec: job.etaSec ?? null,
    title: job.title || '',
    filename: job.filename || '',
    fileSize: job.fileSize || 0,
    ext: job.ext || '',
    chromeDownloadId: job.chromeDownloadId ?? null,
    savedToChrome: Boolean(job.savedToChrome),
    error: job.error || ''
  };
}

function startDownloadPolling(serverUrl, job) {
  const base = String(serverUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
  const swKeepAlive = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 20000);

  (async () => {
    try {
      while (true) {
        await new Promise((r) => setTimeout(r, 650));
        const res = await fetch(`${base}/api/downloads/${encodeURIComponent(job.jobId)}`);
        if (!res.ok) {
          throw new Error(`Ошибка проверки статуса загрузки (${res.status})`);
        }
        const data = await res.json();
        Object.assign(job, {
          status: data.status || job.status,
          stage: data.stage || job.stage,
          progress: typeof data.progress === 'number' ? data.progress : job.progress,
          downloadedBytes: data.downloadedBytes || 0,
          totalBytes: data.totalBytes || 0,
          speedBytes: data.speedBytes || 0,
          etaSec: data.etaSec ?? null,
          title: data.title || job.title,
          filename: data.filename || job.filename,
          fileSize: data.fileSize || job.fileSize,
          ext: data.ext || job.ext,
          subsEmbedded: Boolean(data.subsEmbedded),
          error: data.error || ''
        });

        if (job.status === 'completed') {
          if (!job.savedToChrome) {
            try {
              await triggerChromeDownload(base, job);
            } catch (dlErr) {
              job.error = `Файл готов на сервере, но Chrome не смог его сохранить: ${dlErr.message || dlErr}`;
            }
          }
          break;
        }
        if (job.status === 'failed' || job.status === 'cancelled') {
          break;
        }
      }
    } catch (err) {
      if (job.status === 'running') {
        job.status = 'failed';
        job.stage = 'failed';
        job.error = err && err.message ? err.message : String(err);
      }
    } finally {
      clearInterval(swKeepAlive);
    }
  })();
}

async function startVideoDownload(msg) {
  const settings = await getSettings();
  const base = String(settings.whisperServerUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
  const mode = msg.mode || 'video';
  const quality = msg.quality || '1080';
  let subtitleSrt = '';
  let embedSubs = Boolean(msg.embedSubs) && mode === 'video';

  if (embedSubs && msg.videoId) {
    const session = sessions.get(msg.videoId);
    if (session && Array.isArray(session.segments) && session.segments.length > 0) {
      subtitleSrt = buildSrt(session.segments, msg.subsMode || (settings.displayMode === 'ru' ? 'ru' : 'dual'));
    } else {
      embedSubs = false;
    }
  }

  const res = await fetch(`${base}/api/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      videoId: msg.videoId || '',
      url: msg.url || '',
      title: msg.title || '',
      mode,
      quality,
      embedSubs,
      subtitleSrt
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.jobId) {
    throw new Error(data.error || `Не удалось запустить загрузку (${res.status})`);
  }

  const resolvedVideoId = data.videoId || msg.videoId || '';
  const job = {
    jobId: data.jobId,
    videoId: resolvedVideoId,
    url: msg.url || (resolvedVideoId ? `https://www.youtube.com/watch?v=${resolvedVideoId}` : ''),
    mode,
    quality,
    embedSubs: embedSubs && Boolean(subtitleSrt),
    subsEmbedded: false,
    status: 'running',
    stage: 'preparing',
    progress: 2,
    downloadedBytes: 0,
    totalBytes: 0,
    speedBytes: 0,
    etaSec: null,
    title: msg.title || '',
    filename: '',
    fileSize: 0,
    ext: '',
    chromeDownloadId: null,
    savedToChrome: false,
    error: ''
  };

  downloadByJobId.set(job.jobId, job);
  if (resolvedVideoId) {
    downloadByVideoId.set(resolvedVideoId, job);
  }
  latestDownloadJobId = job.jobId;
  startDownloadPolling(base, job);
  return serializeDownloadJob(job);
}

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return Object.assign({}, DEFAULT_SETTINGS, stored[SETTINGS_KEY] || {});
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = Object.assign({}, current, partial || {});
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  // Notify all YouTube tabs about updated appearance/settings
  const tabs = await chrome.tabs.query({ url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'] });
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: next }).catch(() => {});
  }
  return next;
}

function resolveEffectiveStyle(settings, session) {
  const chosen = (settings && settings.translationStyle) || 'auto';
  if (chosen !== 'auto') return chosen;
  const s = session || {};
  if (
    s.source === 'lrclib' ||
    s.source === 'whisper_vocals' ||
    isLikelyMusicVideo({
      title: s.title,
      channelName: s.channelName,
      category: s.category,
      durationSec: s.durationSec
    })
  ) {
    return 'lyrics';
  }
  const t = String(s.title || '');
  if (
    /\b(?:tutorial|coding|programming|python|javascript|typescript|react|rust|c\+\+|golang|gpu|shader|unreal|godot|unity|docker|kubernetes|linux|ai|llm|neural|machine\s+learning|math|physics|chemistry|algorithm|lecture|course|computer\s+science)\b/i.test(
      t
    )
  ) {
    return 'tech';
  }
  if (/\b(?:video\s*essay|documentary|history\s+of|biography|philosophy|cinema|film\s+analysis)\b/i.test(t)) {
    return 'literary';
  }
  return 'natural';
}

function buildCacheKey(videoId, source, settings, effectiveStyle) {
  const hasKey = Boolean(String(settings.geminiApiKey || '').trim());
  const engine = hasKey ? `gemini:${settings.geminiModel}` : 'google_free';
  const styleKey = effectiveStyle || settings.translationStyle || 'natural';
  const promptHash = hashSimple(`${styleKey}|${settings.customPrompt || ''}`);
  return `${videoId}::${source}::${engine}::${promptHash}`;
}

function hashSimple(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

async function readCachedVideo(cacheKey) {
  try {
    const fullKey = CACHE_PREFIX + cacheKey;
    const res = await chrome.storage.local.get(fullKey);
    return res[fullKey] || null;
  } catch (_) {
    return null;
  }
}

async function writeCachedVideo(cacheKey, videoId, payload) {
  try {
    const fullKey = CACHE_PREFIX + cacheKey;
    const idxRes = await chrome.storage.local.get(CACHE_INDEX_KEY);
    let index = Array.isArray(idxRes[CACHE_INDEX_KEY]) ? idxRes[CACHE_INDEX_KEY] : [];
    index = index.filter((item) => item.cacheKey !== cacheKey);
    index.push({ cacheKey, videoId, updatedAt: Date.now() });

    const toRemove = [];
    while (index.length > MAX_CACHED_VIDEOS) {
      const oldest = index.shift();
      if (oldest) toRemove.push(CACHE_PREFIX + oldest.cacheKey);
    }
    if (toRemove.length) {
      await chrome.storage.local.remove(toRemove);
    }
    await chrome.storage.local.set({
      [CACHE_INDEX_KEY]: index,
      [fullKey]: payload
    });
  } catch (_) {}
}

async function clearCacheForVideo(videoId) {
  try {
    const idxRes = await chrome.storage.local.get(CACHE_INDEX_KEY);
    const index = Array.isArray(idxRes[CACHE_INDEX_KEY]) ? idxRes[CACHE_INDEX_KEY] : [];
    const keep = [];
    const removeKeys = [];
    for (const item of index) {
      if (item.videoId === videoId) {
        removeKeys.push(CACHE_PREFIX + item.cacheKey);
      } else {
        keep.push(item);
      }
    }
    if (removeKeys.length) {
      await chrome.storage.local.remove(removeKeys);
    }
    await chrome.storage.local.set({ [CACHE_INDEX_KEY]: keep });
  } catch (_) {}
}

function getOrCreateSession(videoId) {
  let s = sessions.get(videoId);
  if (!s) {
    s = {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: '',
      channelName: '',
      source: 'none',
      status: 'idle',
      statusText: '',
      progress: 0,
      segments: [],
      translatedCount: 0,
      totalCount: 0,
      engineUsed: '',
      error: '',
      currentTimeMs: 0,
      syncOffsetMs: 0,
      tabIds: new Set(),
      jobToken: 0,
      abortController: null
    };
    sessions.set(videoId, s);
  }
  return s;
}

function serializeSession(session) {
  if (!session) return null;
  return {
    videoId: session.videoId,
    url: session.url,
    title: session.title,
    channelName: session.channelName,
    source: session.source,
    status: session.status,
    statusText: session.statusText,
    progress: session.progress,
    translatedCount: session.translatedCount,
    totalCount: session.totalCount,
    engineUsed: session.engineUsed,
    error: session.error,
    syncOffsetMs: session.syncOffsetMs || 0,
    segments: session.segments
  };
}

function broadcastToSessionTabs(session, message) {
  for (const tabId of Array.from(session.tabIds)) {
    chrome.tabs.sendMessage(tabId, message).catch(() => {
      session.tabIds.delete(tabId);
    });
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJsonWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const externalSignal = options && options.signal;
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs || 12000);
  try {
    const resp = await fetch(url, Object.assign({}, options, { signal: controller.signal }));
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {}
    return { ok: resp.ok, status: resp.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

async function checkWhisperHealth(serverUrl) {
  const base = String(serverUrl || DEFAULT_SETTINGS.whisperServerUrl).replace(/\/+$/, '');
  try {
    const res = await fetchJsonWithTimeout(`${base}/api/health`, { method: 'GET' }, 3500);
    if (!res.ok || !res.json) {
      return { online: false, error: `HTTP ${res.status}` };
    }
    return Object.assign({ online: true }, res.json);
  } catch (err) {
    return {
      online: false,
      error: 'Сервер не запущен (ожидается на ' + base + ')'
    };
  }
}

async function fetchCaptionsFromLocalServer(serverUrl, videoId, videoUrl, signal) {
  const base = String(serverUrl || DEFAULT_SETTINGS.whisperServerUrl).replace(/\/+$/, '');
  try {
    const res = await fetchJsonWithTimeout(
      `${base}/api/youtube-captions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId, url: videoUrl }),
        signal
      },
      25000
    );
    if (!res.ok || !res.json) return null;
    return res.json;
  } catch (_) {
    return null;
  }
}

function mapServerSegmentsToMergedCues(serverSegments) {
  const rawCues = (serverSegments || []).map((seg) => {
    const startMs = Math.round(Number(seg.start) * 1000);
    const endMs = Math.round(Number(seg.end) * 1000);
    const cue = { startMs, endMs, text: seg.text || '' };
    if (Array.isArray(seg.words) && seg.words.length > 0) {
      const words = seg.words
        .map((w) => ({ startMs: Math.round(Number(w.start) * 1000), text: String(w.text || '').trim() }))
        .filter((w) => w.text);
      if (words.length === String(cue.text).trim().split(/\s+/).filter(Boolean).length) {
        cue.words = words;
        const lastEnd = Math.round(Number(seg.words[seg.words.length - 1].end) * 1000);
        if (Number.isFinite(lastEnd) && lastEnd > startMs) {
          cue.speechEndMs = lastEnd;
        }
      }
    }
    return cue;
  });
  return mergeCuesIntoSentences(rawCues, {
    isAutoGenerated: false,
    respectCueBoundaries: true,
    maxChars: 78,
    softBreakChars: 42,
    maxDurationMs: 4200,
    gapBreakMs: 600,
    softGapMs: 300
  });
}

async function runWhisperTranscription(session, settings, jobToken, forceWhisper) {
  const base = String(settings.whisperServerUrl || DEFAULT_SETTINGS.whisperServerUrl).replace(/\/+$/, '');
  const signal = session.abortController.signal;

  const health = await checkWhisperHealth(base);
  if (!health.online) {
    throw new Error(
      'Локальный Whisper-сервер не запущен. Запустите server/start_server.bat, чтобы распознавать речь на видео без субтитров.'
    );
  }
  if (!health.whisperAvailable) {
    throw new Error(
      'На локальном сервере не установлен faster-whisper. Запустите server/start_server.bat для автоматической установки.'
    );
  }

  session.status = 'whisper_downloading';
  session.statusText = 'Whisper: подготовка аудио...';
  session.progress = 5;
  broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });

  const startRes = await fetchJsonWithTimeout(
    `${base}/api/transcribe`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: session.videoId,
        url: session.url,
        title: session.title,
        channelName: session.channelName,
        model: settings.whisperModel || 'large-v3-turbo',
        language: 'en',
        force: Boolean(forceWhisper)
      }),
      signal
    },
    15000
  );

  if (!startRes.ok || !startRes.json || !startRes.json.jobId) {
    const msg = (startRes.json && startRes.json.error) || startRes.text || `HTTP ${startRes.status}`;
    throw new Error(`Ошибка запуска Whisper: ${msg}`);
  }

  const jobId = startRes.json.jobId;
  let lastStreamRawCount = 0;
  let streamTranslateInFlight = false;
  const streamTranslatedMap = new Map();
  const hasGeminiKey = Boolean(String(settings.geminiApiKey || '').trim());

  const makeStreamKey = (s) => `${Math.round(s.startMs / 200)}|${s.en}`;
  const applyStreamTranslations = (segs) => {
    for (const s of segs) {
      const hit = streamTranslatedMap.get(makeStreamKey(s));
      if (hit && hit.ru) {
        s.ru = hit.ru;
        if (hit.en) s.en = hit.en;
      }
    }
  };

  while (true) {
    if (session.jobToken !== jobToken || signal.aborted) {
      throw new Error('Aborted');
    }

    const pollRes = await fetchJsonWithTimeout(`${base}/api/jobs/${encodeURIComponent(jobId)}`, { method: 'GET', signal }, 10000);
    if (!pollRes.ok || !pollRes.json) {
      throw new Error('Потеряна связь с локальным Whisper-сервером');
    }

    const job = pollRes.json;
    if (job.title && !session.title) {
      session.title = job.title;
    }

    if (job.status === 'failed') {
      throw new Error(job.error || 'Ошибка Whisper при распознавании');
    }

    if (job.status === 'completed') {
      const merged = mapServerSegmentsToMergedCues(job.segments || []);
      applyStreamTranslations(merged);
      return {
        segments: merged,
        source: job.source || 'whisper'
      };
    }

    const pct = Math.max(0, Math.min(99, Math.round(Number(job.progress) || 0)));
    session.progress = pct;
    if (job.stage === 'downloading') {
      session.status = 'whisper_downloading';
      session.statusText = `Whisper: загрузка аудио ${pct}%`;
    } else if (job.stage === 'fetching_lyrics') {
      session.status = 'whisper_downloading';
      session.statusText = 'Поиск точного текста песни (LRCLIB)...';
    } else if (job.stage === 'isolating_vocals') {
      session.status = 'whisper_transcribing';
      session.statusText = `Изоляция вокала от бита ${pct}%...`;
    } else if (job.stage === 'loading_model') {
      session.status = 'whisper_transcribing';
      session.statusText = `Whisper: загрузка модели ${settings.whisperModel}...`;
    } else {
      session.status = 'whisper_transcribing';
      const devLabel = health.device === 'cuda' ? 'GPU' : 'CPU';
      session.statusText = `Whisper (${devLabel}): распознавание ${pct}%`;
    }

    // Stream partial segments to player as Whisper transcribes
    const rawArr = Array.isArray(job.segments) ? job.segments : [];
    if (rawArr.length >= 4 && rawArr.length >= lastStreamRawCount + 4) {
      lastStreamRawCount = rawArr.length;
      const partial = mapServerSegmentsToMergedCues(rawArr);
      if (partial.length > 0) {
        applyStreamTranslations(partial);
        session.source = job.source || 'whisper';
        session.segments = partial;
        session.totalCount = partial.length;
        session.translatedCount = partial.filter((s) => Boolean(s.ru)).length;

        // Kick off background translation of early locked segments around current playback time
        const stableLimit = Math.max(0, partial.length - 2);
        if (!streamTranslateInFlight && stableLimit >= 4 && (hasGeminiKey || settings.useFreeFallbackIfNoKey)) {
          const targetMs = session.currentTimeMs || 0;
          let startIdx = 0;
          for (let i = 0; i < stableLimit; i += 1) {
            if (partial[i].endMs >= targetMs && !partial[i].ru) {
              startIdx = i;
              break;
            }
          }
          const endIdx = Math.min(stableLimit, startIdx + 10);
          const needTranslate = partial.slice(startIdx, endIdx).some((s) => !s.ru);
          if (needTranslate && endIdx > startIdx) {
            streamTranslateInFlight = true;
            const snapshot = partial.slice();
            (async () => {
              try {
                const updates = hasGeminiKey
                  ? await translateBatchWithGemini(snapshot, startIdx, endIdx, {
                      apiKey: settings.geminiApiKey,
                      model: settings.geminiModel,
                      style: resolveEffectiveStyle(settings, session),
                      customPrompt: settings.customPrompt,
                      videoTitle: session.title,
                      channelName: session.channelName,
                      signal
                    })
                  : await translateBatchFreeGoogle(snapshot, startIdx, endIdx, signal);
                if (session.jobToken !== jobToken || signal.aborted) return;
                for (let k = 0; k < updates.length; k += 1) {
                  const origSeg = snapshot[startIdx + k];
                  if (origSeg && updates[k] && updates[k].ru) {
                    streamTranslatedMap.set(makeStreamKey(origSeg), updates[k]);
                  }
                }
                if (Array.isArray(session.segments) && session.segments.length > 0) {
                  applyStreamTranslations(session.segments);
                  session.translatedCount = session.segments.filter((s) => Boolean(s.ru)).length;
                  broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
                }
              } catch (_) {
              } finally {
                streamTranslateInFlight = false;
              }
            })();
          }
        }
      }
    }

    broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
    await sleep(1000);
  }
}

async function translateSessionSegments(session, settings, jobToken, cacheKey) {
  const signal = session.abortController.signal;
  const segments = session.segments;
  if (!segments.length) {
    session.status = 'ready';
    session.statusText = 'Субтитры пусты';
    broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
    return;
  }

  const hasGeminiKey = Boolean(String(settings.geminiApiKey || '').trim());
  if (!hasGeminiKey && !settings.useFreeFallbackIfNoKey) {
    throw new Error('Укажите Google Gemini API ключ в настройках расширения');
  }

  let activeModel = settings.geminiModel;
  const effectiveStyle = resolveEffectiveStyle(settings, session);
  session.engineUsed = hasGeminiKey ? `Gemini (${activeModel})` : 'Google Translate (без ключа)';
  session.status = 'translating';
  session.totalCount = segments.length;
  session.translatedCount = segments.filter((s) => Boolean(s.ru)).length;
  session.progress = Math.max(8, Math.round((session.translatedCount / Math.max(1, segments.length)) * 100));
  session.statusText = hasGeminiKey ? 'Gemini: перевод...' : 'Перевод...';
  broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });

  const batchSize = hasGeminiKey ? 24 : 18;
  const batches = buildBatches(
    segments,
    batchSize,
    hasGeminiKey ? { firstBatchSize: 10, fastFirstBatchAroundMs: session.currentTimeMs } : undefined
  );
  const completedBatches = new Set();
  const inFlightBatches = new Set();

  // Check already-translated batches (e.g. partial reuse)
  for (const b of batches) {
    let allDone = true;
    for (let i = b.startIdx; i < b.endIdx; i += 1) {
      if (!segments[i].ru) {
        allDone = false;
        break;
      }
    }
    if (allDone) completedBatches.add(b.batchIndex);
  }

  function pickNextBatch() {
    const order = prioritizeBatchIndices(segments, batches, session.currentTimeMs);
    for (const idx of order) {
      if (!completedBatches.has(idx) && !inFlightBatches.has(idx)) {
        return batches[idx];
      }
    }
    return null;
  }

  const concurrency = hasGeminiKey ? 2 : 1;
  let fatalError = null;

  async function worker() {
    while (!fatalError) {
      if (session.jobToken !== jobToken || signal.aborted) return;
      const batch = pickNextBatch();
      if (!batch) return;

      inFlightBatches.add(batch.batchIndex);
      try {
        let updates;
        if (hasGeminiKey) {
          updates = await translateBatchWithGemini(
            segments,
            batch.startIdx,
            batch.endIdx,
            {
              apiKey: settings.geminiApiKey,
              model: activeModel,
              style: effectiveStyle,
              customPrompt: settings.customPrompt,
              videoTitle: session.title,
              channelName: session.channelName,
              signal,
              onModelFallback: (fallbackModel) => {
                activeModel = fallbackModel;
                session.engineUsed = `Gemini (${fallbackModel})`;
                saveSettings({ geminiModel: fallbackModel }).catch(() => {});
              }
            }
          );
        } else {
          updates = await translateBatchFreeGoogle(segments, batch.startIdx, batch.endIdx, signal);
        }

        if (session.jobToken !== jobToken || signal.aborted) return;

        for (let k = 0; k < updates.length; k += 1) {
          const idx = batch.startIdx + k;
          if (segments[idx] && segments[idx].id === updates[k].id) {
            segments[idx].en = updates[k].en || segments[idx].en;
            segments[idx].ru = updates[k].ru || segments[idx].ru;
          }
        }
        completedBatches.add(batch.batchIndex);
        session.translatedCount = segments.filter((s) => Boolean(s.ru)).length;
        session.progress = Math.round((completedBatches.size / batches.length) * 100);
        session.statusText = `${hasGeminiKey ? 'Gemini' : 'Перевод'}: ${completedBatches.size}/${batches.length}`;

        broadcastToSessionTabs(session, {
          type: 'SUBTITLES_PATCH',
          videoId: session.videoId,
          updates,
          translatedCount: session.translatedCount,
          totalCount: session.totalCount,
          progress: session.progress,
          status: session.status,
          statusText: session.statusText,
          engineUsed: session.engineUsed
        });
      } catch (err) {
        if (err && (err.name === 'AbortError' || err.message === 'Aborted')) return;
        fatalError = err;
        return;
      } finally {
        inFlightBatches.delete(batch.batchIndex);
      }
    }
  }

  const workers = [];
  for (let w = 0; w < concurrency; w += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  if (session.jobToken !== jobToken || signal.aborted) return;

  if (fatalError) {
    throw fatalError;
  }

  session.status = 'ready';
  session.progress = 100;
  session.statusText = `Готово (${session.source === 'whisper' ? 'Whisper' : 'YouTube'} + ${hasGeminiKey ? 'Gemini' : 'Google'})`;

  await writeCachedVideo(cacheKey, session.videoId, {
    videoId: session.videoId,
    title: session.title,
    channelName: session.channelName,
    source: session.source,
    engineUsed: session.engineUsed,
    segments: session.segments,
    savedAt: Date.now()
  });

  broadcastToSessionTabs(session, {
    type: 'SUBTITLES_STATE',
    state: serializeSession(session)
  });
}

async function tryFetchLrclibSegmentsInBrowser(meta, rawAutoCues, signal) {
  const { queries } = parseArtistAndTrack(meta.title || '', meta.channelName || '');
  if (!queries.length) return null;

  const candidates = [];
  const seenIds = new Set();

  for (const q of queries.slice(0, 3)) {
    if (signal && signal.aborted) return null;
    try {
      const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
      const res = await fetchJsonWithTimeout(
        url,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal
        },
        5500
      );
      if (res.ok && Array.isArray(res.json)) {
        for (const item of res.json) {
          if (item && !seenIds.has(item.id)) {
            seenIds.add(item.id);
            candidates.push(item);
          }
        }
        if (candidates.some((c) => c && c.syncedLyrics && !c.instrumental)) {
          break;
        }
      }
    } catch (_) {}
  }

  const best = selectBestLrclibCandidate(candidates, meta);
  if (!best) return null;

  const alignedCues = buildAlignedLrclibCues(best, rawAutoCues, meta.durationSec);
  if (!alignedCues || alignedCues.length < 4) return null;

  const merged = mergeCuesIntoSentences(alignedCues, {
    isAutoGenerated: false,
    respectCueBoundaries: true,
    maxChars: 78,
    softBreakChars: 42,
    maxDurationMs: 4400,
    gapBreakMs: 600,
    softGapMs: 300
  });
  return merged.length >= 4 ? merged : null;
}

async function startVideoPipeline(params, tabId) {
  const {
    videoId,
    url,
    title,
    channelName,
    category,
    durationSec,
    captionStatus,
    format,
    payload,
    isAuto,
    currentTimeMs,
    forceWhisper,
    forceRetranslate
  } = params;

  const settings = await getSettings();
  const session = getOrCreateSession(videoId);
  if (tabId) session.tabIds.add(tabId);
  if (url) session.url = url;
  if (title) session.title = title;
  if (channelName) session.channelName = channelName;
  if (category) session.category = category;
  if (typeof durationSec === 'number' && durationSec > 0) session.durationSec = durationSec;
  if (typeof currentTimeMs === 'number') session.currentTimeMs = currentTimeMs;

  if (!settings.enabled && !forceWhisper && !forceRetranslate) {
    return serializeSession(session);
  }

  // If already ready or translating the exact same source and not forcing reload, return current session
  if (
    !forceWhisper &&
    !forceRetranslate &&
    (session.status === 'ready' || session.status === 'translating') &&
    session.segments.length > 0
  ) {
    return serializeSession(session);
  }

  // Cancel any prior in-flight job on this video
  if (session.abortController) {
    try {
      session.abortController.abort();
    } catch (_) {}
  }
  const jobToken = ++globalJobSeq;
  session.jobToken = jobToken;
  session.abortController = new AbortController();
  session.error = '';
  session.progress = 0;
  session.segments = [];
  session.translatedCount = 0;
  session.totalCount = 0;
  session.status = 'extracting';
  session.statusText = forceWhisper ? 'Запуск Whisper...' : 'Подготовка субтитров...';

  broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });

  (async () => {
    const swKeepAlive = setInterval(() => {
      try {
        chrome.runtime.getPlatformInfo(() => {});
      } catch (_) {}
    }, 20000);
    try {
      let segments = null;
      let sourceKind = 'none';
      const musicMeta = {
        title: session.title,
        channelName: session.channelName,
        category: session.category || '',
        durationSec: session.durationSec || 0,
        rawCaptionPayload: payload
      };

      if (!forceWhisper && captionStatus === 'captions_found' && payload) {
        const rawCues = format === 'json3' ? parseYouTubeJson3(payload) : parseYouTubeXml(payload);
        if (rawCues.length > 0) {
          // Prefer studio LRCLIB lyrics over censored/garbled YouTube auto-captions on music videos
          if (isAuto && isLikelyMusicVideo(musicMeta)) {
            session.statusText = 'Поиск точного текста песни (LRCLIB)...';
            broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
            const lrcSegs = await tryFetchLrclibSegmentsInBrowser(musicMeta, rawCues, session.abortController.signal);
            if (lrcSegs) {
              segments = lrcSegs;
              sourceKind = 'lrclib';
            }
          }
          if (!segments) {
            segments = mergeCuesIntoSentences(rawCues, { isAutoGenerated: Boolean(isAuto) });
            sourceKind = isAuto ? 'youtube_auto' : 'youtube_manual';
          }
        }
      }

      if (!segments && !forceWhisper && (captionStatus === 'needs_server_captions' || captionStatus === 'captions_found')) {
        session.statusText = 'Загрузка субтитров через локальный сервер...';
        broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
        const srvCap = await fetchCaptionsFromLocalServer(
          settings.whisperServerUrl,
          videoId,
          session.url,
          session.abortController.signal
        );
        if (srvCap && srvCap.found && srvCap.rawJson3) {
          if (srvCap.title && !session.title) {
            session.title = srvCap.title;
            musicMeta.title = srvCap.title;
          }
          musicMeta.rawCaptionPayload = srvCap.rawJson3;
          const rawCues = parseYouTubeJson3(srvCap.rawJson3);
          if (rawCues.length > 0) {
            if (srvCap.isAuto && isLikelyMusicVideo(musicMeta)) {
              const lrcSegs = await tryFetchLrclibSegmentsInBrowser(musicMeta, rawCues, session.abortController.signal);
              if (lrcSegs) {
                segments = lrcSegs;
                sourceKind = 'lrclib';
              }
            }
            if (!segments) {
              segments = mergeCuesIntoSentences(rawCues, { isAutoGenerated: Boolean(srvCap.isAuto) });
              sourceKind = srvCap.isAuto ? 'youtube_auto' : 'youtube_manual';
            }
          }
        }
      }

      // For music videos with NO YouTube captions at all:
      // Prefer local server audio-anchored LRCLIB alignment when server is online (prevents MV intro drift
      // like We Will Rock You +5.3s); fall back to direct browser LRCLIB when server is offline.
      if (!segments && !forceWhisper && isLikelyMusicVideo(musicMeta)) {
        const serverOnline =
          settings.autoWhisperOnMissing &&
          (await checkWhisperHealth(settings.whisperServerUrl)).online;
        if (!serverOnline) {
          session.statusText = 'Поиск точного текста песни (LRCLIB)...';
          broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
          const lrcSegs = await tryFetchLrclibSegmentsInBrowser(musicMeta, null, session.abortController.signal);
          if (lrcSegs) {
            segments = lrcSegs;
            sourceKind = 'lrclib';
          }
        }
      }

      if (!segments && (forceWhisper || settings.autoWhisperOnMissing)) {
        const whisperResult = await runWhisperTranscription(session, settings, jobToken, forceWhisper);
        segments = whisperResult.segments;
        sourceKind = whisperResult.source || 'whisper';
      }

      if (session.jobToken !== jobToken || session.abortController.signal.aborted) return;

      if (!segments || segments.length === 0) {
        throw new Error(
          'Английские субтитры не найдены. Включите авто-Whisper или запустите server/start_server.bat.'
        );
      }

      session.source = sourceKind;
      session.segments = segments;
      session.totalCount = segments.length;

      const effectiveStyle = resolveEffectiveStyle(settings, session);
      const cacheKey = buildCacheKey(videoId, sourceKind, settings, effectiveStyle);
      if (!forceRetranslate) {
        const cached = await readCachedVideo(cacheKey);
        if (cached && Array.isArray(cached.segments) && cached.segments.length === segments.length) {
          session.segments = cached.segments;
          session.translatedCount = cached.segments.filter((s) => Boolean(s.ru)).length;
          session.engineUsed = cached.engineUsed || '';
          session.status = 'ready';
          session.progress = 100;
          session.statusText = 'Загружено из кэша';
          broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
          return;
        }
      }

      // Broadcast raw EN segments immediately so user sees progress & EN text while Gemini works
      broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
      await translateSessionSegments(session, settings, jobToken, cacheKey);
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.message === 'Aborted')) return;
      if (session.jobToken !== jobToken) return;
      session.status = 'error';
      session.error = err && err.message ? err.message : String(err);
      session.statusText = session.error;
      broadcastToSessionTabs(session, { type: 'SUBTITLES_STATE', state: serializeSession(session) });
    } finally {
      clearInterval(swKeepAlive);
    }
  })();

  return serializeSession(session);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender && sender.tab ? sender.tab.id : null;

  (async () => {
    switch (msg && msg.type) {
      case 'GET_SETTINGS': {
        return { ok: true, settings: await getSettings() };
      }

      case 'SAVE_SETTINGS': {
        const next = await saveSettings(msg.settings);
        return { ok: true, settings: next };
      }

      case 'START_VIDEO_SUBTITLES': {
        const state = await startVideoPipeline(msg, tabId);
        return { ok: true, state };
      }

      case 'UPDATE_PLAYBACK_TIME': {
        const session = sessions.get(msg.videoId);
        if (session && typeof msg.currentTimeMs === 'number') {
          session.currentTimeMs = msg.currentTimeMs;
        }
        return { ok: true };
      }

      case 'GET_VIDEO_STATE': {
        const session = sessions.get(msg.videoId);
        if (session && tabId) session.tabIds.add(tabId);
        return { ok: true, state: serializeSession(session) };
      }

      case 'SET_VIDEO_SYNC_OFFSET': {
        if (!msg.videoId) return { ok: false, error: 'No videoId' };
        const session = getOrCreateSession(msg.videoId);
        const clamped = Math.max(-30000, Math.min(30000, Math.round(Number(msg.syncOffsetMs) || 0)));
        session.syncOffsetMs = clamped;
        broadcastToSessionTabs(session, {
          type: 'VIDEO_SYNC_UPDATED',
          videoId: session.videoId,
          syncOffsetMs: clamped
        });
        return { ok: true, syncOffsetMs: clamped };
      }

      case 'FORCE_WHISPER': {
        const { videoId, url, title, channelName, tabId: targetTabId } = msg;
        const session = getOrCreateSession(videoId);
        if (targetTabId) session.tabIds.add(targetTabId);
        await clearCacheForVideo(videoId);
        const state = await startVideoPipeline(
          {
            videoId,
            url: url || session.url,
            title: title || session.title,
            channelName: channelName || session.channelName,
            captionStatus: 'force_whisper',
            forceWhisper: true,
            forceRetranslate: true,
            currentTimeMs: session.currentTimeMs
          },
          targetTabId || tabId
        );
        return { ok: true, state };
      }

      case 'ENSURE_TAB_INJECTED': {
        const injected = await injectScriptsIntoTab(msg.tabId);
        return { ok: injected };
      }

      case 'RETRANSLATE_VIDEO': {
        const { videoId, tabId: targetTabId } = msg;
        await clearCacheForVideo(videoId);
        const session = sessions.get(videoId);
        if (targetTabId) {
          try {
            await chrome.tabs.sendMessage(targetTabId, { type: 'TRIGGER_RELOAD_SUBTITLES', forceRetranslate: true });
          } catch (_) {
            await injectScriptsIntoTab(targetTabId);
          }
        } else if (session) {
          broadcastToSessionTabs(session, { type: 'TRIGGER_RELOAD_SUBTITLES', forceRetranslate: true });
        }
        if (session) {
          session.status = 'idle';
          session.segments = [];
        }
        return { ok: true };
      }

      case 'CHECK_WHISPER_HEALTH': {
        const settings = await getSettings();
        const health = await checkWhisperHealth(msg.serverUrl || settings.whisperServerUrl);
        return { ok: true, health };
      }

      case 'LIST_GEMINI_MODELS': {
        const models = await fetchGeminiModels(msg.apiKey);
        return { ok: true, models };
      }

      case 'TEST_GEMINI_KEY': {
        const sample = [{ id: 0, startMs: 0, endMs: 2000, en: 'Hello world, this is a subtitle translation test.', ru: '' }];
        let usedModel = msg.model || DEFAULT_GEMINI_MODEL;
        const res = await translateBatchWithGemini(sample, 0, 1, {
          apiKey: msg.apiKey,
          model: usedModel,
          style: 'natural',
          onModelFallback: (fallbackModel) => {
            usedModel = fallbackModel;
            saveSettings({ geminiModel: fallbackModel }).catch(() => {});
          }
        });
        return { ok: true, sampleRu: res[0] ? res[0].ru : '', usedModel };
      }

      case 'EXPORT_SRT': {
        const session = sessions.get(msg.videoId);
        if (!session || !session.segments.length) {
          return { ok: false, error: 'Нет готовых субтитров для экспорта' };
        }
        const srt = buildSrt(session.segments, msg.mode || 'dual');
        return { ok: true, srt, title: session.title || msg.videoId };
      }

      case 'GET_VIDEO_DOWNLOAD_INFO': {
        const settings = await getSettings();
        const info = await fetchVideoDownloadInfo(settings.whisperServerUrl, {
          videoId: msg.videoId,
          url: msg.url
        });
        return { ok: true, info };
      }

      case 'START_VIDEO_DOWNLOAD': {
        const job = await startVideoDownload(msg);
        return { ok: true, job };
      }

      case 'GET_DOWNLOAD_STATE': {
        let job = null;
        if (msg.jobId && downloadByJobId.has(msg.jobId)) {
          job = downloadByJobId.get(msg.jobId);
        } else if (msg.videoId && downloadByVideoId.has(msg.videoId)) {
          job = downloadByVideoId.get(msg.videoId);
        } else if (latestDownloadJobId && downloadByJobId.has(latestDownloadJobId)) {
          job = downloadByJobId.get(latestDownloadJobId);
        }
        let anyRunning = false;
        for (const item of downloadByJobId.values()) {
          if (item.status === 'running') {
            anyRunning = true;
            if (!job) job = item;
          }
        }
        return { ok: true, job: serializeDownloadJob(job), anyRunning };
      }

      case 'CANCEL_VIDEO_DOWNLOAD': {
        const job = msg.jobId ? downloadByJobId.get(msg.jobId) : null;
        if (!job) return { ok: false, error: 'Загрузка не найдена' };
        const settings = await getSettings();
        const base = String(settings.whisperServerUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
        await fetch(`${base}/api/downloads/${encodeURIComponent(job.jobId)}/cancel`, { method: 'POST' }).catch(() => {});
        job.stage = 'cancelling';
        return { ok: true, job: serializeDownloadJob(job) };
      }

      case 'RETRY_SAVE_DOWNLOAD': {
        const job = msg.jobId ? downloadByJobId.get(msg.jobId) : null;
        if (!job || job.status !== 'completed') return { ok: false, error: 'Файл не готов' };
        const settings = await getSettings();
        await triggerChromeDownload(settings.whisperServerUrl, job);
        return { ok: true, job: serializeDownloadJob(job) };
      }

      case 'SHOW_DOWNLOADED_FILE': {
        if (typeof msg.downloadId === 'number') {
          chrome.downloads.show(msg.downloadId);
          return { ok: true };
        }
        return { ok: false, error: 'Файл ещё не сохранён в Chrome' };
      }

      default:
        return { ok: false, error: 'Unknown message type' };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));

  return true; // keep async response channel open
});

async function injectScriptsIntoTab(tabId) {
  if (!tabId) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/page_hook.js'],
      world: 'MAIN'
    });
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['src/content.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/subtitle_utils.js', 'src/content.js'],
      world: 'ISOLATED'
    });
    return true;
  } catch (_) {
    return false;
  }
}

async function injectAllOpenYouTubeTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'] });
    for (const tab of tabs) {
      await injectScriptsIntoTab(tab.id);
    }
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(() => {
  injectAllOpenYouTubeTabs();
});

chrome.runtime.onStartup.addListener(() => {
  injectAllOpenYouTubeTabs();
});

