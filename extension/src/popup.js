(function () {
  'use strict';

  const { RECOMMENDED_MODELS, DEFAULT_GEMINI_MODEL } = globalThis.YTRuTranslator;

  let activeTabId = null;
  let activeVideo = null;
  let activeVideoState = null;
  let currentSettings = null;
  let pollTimer = null;
  let debounceTimer = null;
  let availableModels = RECOMMENDED_MODELS.slice();
  let apiAccordionInitialized = false;
  const attemptedInjectTabs = new Set();

  const el = {
    enabledToggle: document.getElementById('enabledToggle'),
    sourceBadge: document.getElementById('sourceBadge'),
    sourceBadgeText: document.getElementById('sourceBadgeText'),
    engineBadge: document.getElementById('engineBadge'),
    videoTitle: document.getElementById('videoTitle'),
    progressWrap: document.getElementById('progressWrap'),
    progressFill: document.getElementById('progressFill'),
    statusText: document.getElementById('statusText'),
    progressPct: document.getElementById('progressPct'),
    videoErrorBox: document.getElementById('videoErrorBox'),
    modeButtons: Array.from(document.querySelectorAll('.seg-btn')),
    forceWhisperBtn: document.getElementById('forceWhisperBtn'),
    retranslateBtn: document.getElementById('retranslateBtn'),
    exportSrtBtn: document.getElementById('exportSrtBtn'),
    syncMinusBtn: document.getElementById('syncMinusBtn'),
    syncResetBtn: document.getElementById('syncResetBtn'),
    syncPlusBtn: document.getElementById('syncPlusBtn'),
    tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
    tabPanels: Array.from(document.querySelectorAll('.tab-panel')),
    apiAccordion: document.getElementById('apiAccordion'),
    apiSummaryBtn: document.getElementById('apiSummaryBtn'),
    apiStatusDot: document.getElementById('apiStatusDot'),
    apiSummaryText: document.getElementById('apiSummaryText'),
    apiSummaryAction: document.getElementById('apiSummaryAction'),
    geminiApiKey: document.getElementById('geminiApiKey'),
    toggleKeyVisBtn: document.getElementById('toggleKeyVisBtn'),
    eyeOpenIcon: document.getElementById('eyeOpenIcon'),
    eyeClosedIcon: document.getElementById('eyeClosedIcon'),
    testKeyBtn: document.getElementById('testKeyBtn'),
    keyTestResult: document.getElementById('keyTestResult'),
    geminiModelSelect: document.getElementById('geminiModelSelect'),
    customModelInput: document.getElementById('customModelInput'),
    refreshModelsBtn: document.getElementById('refreshModelsBtn'),
    translationStyle: document.getElementById('translationStyle'),
    customPrompt: document.getElementById('customPrompt'),
    useFreeFallback: document.getElementById('useFreeFallback'),
    previewSubsBox: document.getElementById('previewSubsBox'),
    previewPrimary: document.getElementById('previewPrimary'),
    previewSecondary: document.getElementById('previewSecondary'),
    ruFirstToggle: document.getElementById('ruFirstToggle'),
    fontSizeRu: document.getElementById('fontSizeRu'),
    fontSizeRuVal: document.getElementById('fontSizeRuVal'),
    fontSizeEn: document.getElementById('fontSizeEn'),
    fontSizeEnVal: document.getElementById('fontSizeEnVal'),
    bgOpacity: document.getElementById('bgOpacity'),
    bgOpacityVal: document.getElementById('bgOpacityVal'),
    bottomOffsetPct: document.getElementById('bottomOffsetPct'),
    bottomOffsetPctVal: document.getElementById('bottomOffsetPctVal'),
    checkWhisperBtn: document.getElementById('checkWhisperBtn'),
    whisperHealthStatus: document.getElementById('whisperHealthStatus'),
    whisperHealthText: document.getElementById('whisperHealthText'),
    whisperModel: document.getElementById('whisperModel'),
    whisperServerUrl: document.getElementById('whisperServerUrl'),
    autoWhisperToggle: document.getElementById('autoWhisperToggle')
  };

  function sendMessage(msg) {
    return chrome.runtime.sendMessage(msg);
  }

  async function savePartialSettings(partial) {
    const res = await sendMessage({ type: 'SAVE_SETTINGS', settings: partial });
    if (res && res.ok) {
      currentSettings = res.settings;
      updateApiSummaryUi();
      updateLivePreview();
    }
    return res;
  }

  function debouncedSave(partial, delayMs) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      savePartialSettings(partial);
    }, delayMs || 350);
  }

  function formatCompactEngine(engineUsed) {
    if (!engineUsed) return '';
    return String(engineUsed)
      .replace(/^Gemini\s*\(([^)]+)\)$/i, '$1')
      .replace(/^Google Translate.*$/i, 'Google Translate');
  }

  function renderModelOptions(selectedModel) {
    const modelId = selectedModel || DEFAULT_GEMINI_MODEL;
    el.geminiModelSelect.innerHTML = '';

    let foundInList = false;
    for (const m of availableModels) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label.replace(/\s*\(Рекомендуемая — быстрая и точная\)/, ' (Рекомендуемая)');
      if (m.id === modelId) foundInList = true;
      el.geminiModelSelect.appendChild(opt);
    }

    const customOpt = document.createElement('option');
    customOpt.value = '__custom__';
    customOpt.textContent = 'Своя модель (вручную)...';
    el.geminiModelSelect.appendChild(customOpt);

    if (foundInList) {
      el.geminiModelSelect.value = modelId;
      el.customModelInput.hidden = true;
    } else {
      el.geminiModelSelect.value = '__custom__';
      el.customModelInput.hidden = false;
      el.customModelInput.value = modelId;
    }
  }

  function updateApiSummaryUi() {
    if (!currentSettings) return;
    const hasKey = Boolean(String(currentSettings.geminiApiKey || '').trim());
    const model = currentSettings.geminiModel || DEFAULT_GEMINI_MODEL;
    el.apiStatusDot.classList.toggle('configured', hasKey);
    if (hasKey) {
      el.apiSummaryText.textContent = `Gemini API · ${model}`;
    } else {
      el.apiSummaryText.textContent = 'Ключ Gemini не задан (Google фолбэк)';
    }
    const isOpen = el.apiAccordion.classList.contains('open');
    el.apiSummaryAction.textContent = isOpen ? 'Скрыть' : 'Изменить';
  }

  function updateLivePreview() {
    if (!el.previewSubsBox || !currentSettings) return;
    const mode = currentSettings.displayMode || 'dual';
    const ruFirst = currentSettings.ruFirst !== false;
    const sizeRu = Math.max(11, Math.min(20, Math.round((Number(currentSettings.fontSizeRu) || 24) * 0.56)));
    const sizeEn = Math.max(9, Math.min(15, Math.round((Number(currentSettings.fontSizeEn) || 16) * 0.62)));
    const op = currentSettings.bgOpacity ?? 0.72;

    el.previewSubsBox.style.background = `rgba(10, 12, 18, ${op})`;

    const sampleRu = 'Ведь в моём ДНК — верность и честь';
    const sampleEn = 'Got loyalty, got royalty inside my DNA';

    if (mode === 'ru') {
      el.previewPrimary.textContent = sampleRu;
      el.previewPrimary.style.fontSize = `${sizeRu}px`;
      el.previewPrimary.style.color = '#ffffff';
      el.previewSecondary.hidden = true;
    } else if (mode === 'en') {
      el.previewPrimary.textContent = sampleEn;
      el.previewPrimary.style.fontSize = `${sizeRu}px`;
      el.previewPrimary.style.color = '#ffffff';
      el.previewSecondary.hidden = true;
    } else {
      el.previewSecondary.hidden = false;
      if (ruFirst) {
        el.previewPrimary.textContent = sampleRu;
        el.previewPrimary.style.fontSize = `${sizeRu}px`;
        el.previewPrimary.style.color = '#ffffff';
        el.previewSecondary.textContent = sampleEn;
        el.previewSecondary.style.fontSize = `${sizeEn}px`;
        el.previewSecondary.style.color = '#dbeafe';
      } else {
        el.previewPrimary.textContent = sampleEn;
        el.previewPrimary.style.fontSize = `${sizeEn}px`;
        el.previewPrimary.style.color = '#dbeafe';
        el.previewSecondary.textContent = sampleRu;
        el.previewSecondary.style.fontSize = `${sizeRu}px`;
        el.previewSecondary.style.color = '#ffffff';
      }
    }
  }

  function renderSyncOffset(offsetMs) {
    const ms = Math.round(Number(offsetMs) || 0);
    const sec = (ms / 1000).toFixed(1);
    const label = ms > 0 ? `+${sec}с` : ms < 0 ? `−${Math.abs(Number(sec)).toFixed(1)}с` : '0.0с';
    el.syncResetBtn.textContent = label;
    el.syncResetBtn.classList.toggle('shifted', ms !== 0);
  }

  function applySettingsToUi(s) {
    currentSettings = s;
    el.enabledToggle.checked = Boolean(s.enabled);
    el.geminiApiKey.value = s.geminiApiKey || '';
    renderModelOptions(s.geminiModel);

    const styleVal = s.translationStyle || 'auto';
    el.translationStyle.value = Array.from(el.translationStyle.options).some((o) => o.value === styleVal)
      ? styleVal
      : 'auto';
    el.customPrompt.value = s.customPrompt || '';
    el.useFreeFallback.checked = s.useFreeFallbackIfNoKey !== false;

    if (!apiAccordionInitialized) {
      apiAccordionInitialized = true;
      const hasKey = Boolean(String(s.geminiApiKey || '').trim());
      el.apiAccordion.classList.toggle('open', !hasKey);
    }
    updateApiSummaryUi();

    el.ruFirstToggle.checked = s.ruFirst !== false;
    el.fontSizeRu.value = s.fontSizeRu || 24;
    el.fontSizeRuVal.textContent = `${el.fontSizeRu.value} px`;
    el.fontSizeEn.value = s.fontSizeEn || 16;
    el.fontSizeEnVal.textContent = `${el.fontSizeEn.value} px`;

    const opacityPct = Math.round((s.bgOpacity ?? 0.72) * 100);
    el.bgOpacity.value = opacityPct;
    el.bgOpacityVal.textContent = `${opacityPct}%`;

    el.bottomOffsetPct.value = s.bottomOffsetPct ?? 8;
    el.bottomOffsetPctVal.textContent = `${el.bottomOffsetPct.value}%`;

    el.whisperModel.value = s.whisperModel || 'large-v3-turbo';
    el.whisperServerUrl.value = s.whisperServerUrl || 'http://127.0.0.1:8765';
    el.autoWhisperToggle.checked = s.autoWhisperOnMissing !== false;

    for (const btn of el.modeButtons) {
      btn.classList.toggle('active', btn.dataset.mode === (s.displayMode || 'dual'));
    }
    updateLivePreview();
  }

  function extractVideoIdFromUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      if (!u.hostname.includes('youtube.com')) return null;
      if (u.pathname === '/watch') return u.searchParams.get('v');
      const m = u.pathname.match(/\/(?:shorts|live)\/([a-zA-Z0-9_-]{6,})/);
      return m ? m[1] : null;
    } catch (_) {
      return null;
    }
  }

  function renderVideoState(state) {
    activeVideoState = state || null;
    if (!activeVideo || !activeVideo.videoId) {
      el.sourceBadge.className = 'badge badge-neutral';
      el.sourceBadgeText.textContent = 'Нет активного видео';
      el.engineBadge.textContent = '';
      el.videoTitle.textContent = 'Откройте видео на YouTube для показа субтитров';
      el.progressWrap.hidden = true;
      el.videoErrorBox.hidden = true;
      el.forceWhisperBtn.disabled = true;
      el.retranslateBtn.disabled = true;
      el.exportSrtBtn.disabled = true;
      renderSyncOffset(0);
      return;
    }

    el.forceWhisperBtn.disabled = false;
    el.retranslateBtn.disabled = false;
    el.videoTitle.textContent = (state && state.title) || activeVideo.title || `Видео ${activeVideo.videoId}`;
    renderSyncOffset(state && typeof state.syncOffsetMs === 'number' ? state.syncOffsetMs : 0);

    if (!state) {
      el.sourceBadge.className = 'badge badge-neutral';
      el.sourceBadgeText.textContent = 'Ожидание субтитров';
      el.engineBadge.textContent = '';
      el.progressWrap.hidden = true;
      el.videoErrorBox.hidden = true;
      el.exportSrtBtn.disabled = true;
      return;
    }

    const sourceMap = {
      lrclib: { text: 'LRCLIB · Текст песни', cls: 'badge badge-lrclib' },
      youtube_manual: { text: 'YouTube · Ручные EN', cls: 'badge badge-yt' },
      youtube_auto: { text: 'YouTube · Авто EN', cls: 'badge badge-yt-auto' },
      whisper_vocals: { text: 'Whisper · Чистый вокал', cls: 'badge badge-whisper' },
      whisper: { text: 'Whisper · Аудио GPU', cls: 'badge badge-whisper' },
      none: { text: 'Подготовка...', cls: 'badge badge-neutral' }
    };
    const badgeMeta = sourceMap[state.source] || sourceMap.none;
    el.sourceBadge.className = badgeMeta.cls;
    el.sourceBadgeText.textContent = badgeMeta.text;
    el.engineBadge.textContent = formatCompactEngine(state.engineUsed);

    const hasSegments = Array.isArray(state.segments) && state.segments.length > 0;
    el.exportSrtBtn.disabled = !hasSegments;
    el.forceWhisperBtn.classList.toggle('needs-attention', state.status === 'error' && !hasSegments);

    if (state.status === 'error') {
      el.progressWrap.hidden = true;
      el.videoErrorBox.hidden = false;
      el.videoErrorBox.textContent = state.error || 'Неизвестная ошибка';
    } else if (state.status === 'ready') {
      el.videoErrorBox.hidden = true;
      el.progressWrap.hidden = false;
      el.progressWrap.classList.add('is-ready');
      el.statusText.textContent = `✓ Готово · ${state.totalCount || (state.segments && state.segments.length) || 0} строк`;
      el.progressPct.textContent = '';
    } else if (state.status && state.status !== 'idle') {
      el.videoErrorBox.hidden = true;
      el.progressWrap.hidden = false;
      el.progressWrap.classList.remove('is-ready');
      const pct = Math.max(4, Math.min(100, Math.round(state.progress || 0)));
      el.progressFill.style.width = `${pct}%`;
      el.progressPct.textContent = `${pct}%`;
      if (state.status === 'translating' && state.totalCount > 0) {
        const cleanStatus = (state.statusText || 'Перевод').replace(/^Whisper:.*$/i, 'Перевод');
        el.statusText.textContent = `${cleanStatus} (${state.translatedCount}/${state.totalCount})`;
      } else {
        el.statusText.textContent = state.statusText || 'Обработка...';
      }
    } else {
      el.progressWrap.hidden = true;
      el.videoErrorBox.hidden = true;
    }
  }

  async function refreshActiveTabAndState() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab) {
        activeVideo = null;
        renderVideoState(null);
        return;
      }
      activeTabId = tab.id;

      let pageVideo = null;
      try {
        pageVideo = await chrome.tabs.sendMessage(tab.id, { type: 'GET_CURRENT_PAGE_VIDEO' });
      } catch (_) {
        const fallbackVid = extractVideoIdFromUrl(tab.url);
        if (fallbackVid && !attemptedInjectTabs.has(tab.id)) {
          attemptedInjectTabs.add(tab.id);
          await sendMessage({ type: 'ENSURE_TAB_INJECTED', tabId: tab.id }).catch(() => null);
          try {
            pageVideo = await chrome.tabs.sendMessage(tab.id, { type: 'GET_CURRENT_PAGE_VIDEO' });
          } catch (_) {}
        }
      }

      const vid = (pageVideo && pageVideo.videoId) || extractVideoIdFromUrl(tab.url);
      if (!vid) {
        activeVideo = null;
        renderVideoState(null);
        return;
      }

      activeVideo = {
        videoId: vid,
        url: (pageVideo && pageVideo.url) || tab.url,
        title: (pageVideo && pageVideo.title) || (tab.title || '').replace(/ - YouTube$/, '').trim(),
        channelName: (pageVideo && pageVideo.channelName) || ''
      };

      const stRes = await sendMessage({ type: 'GET_VIDEO_STATE', videoId: vid });
      renderVideoState(stRes && stRes.ok ? stRes.state : null);
    } catch (_) {
      renderVideoState(null);
    }
  }

  async function checkWhisperStatus() {
    el.whisperHealthStatus.className = 'whisper-status';
    el.whisperHealthText.textContent = 'Проверка локального сервера...';
    const res = await sendMessage({
      type: 'CHECK_WHISPER_HEALTH',
      serverUrl: el.whisperServerUrl.value.trim()
    });
    const h = res && res.health;
    if (!h || !h.online) {
      el.whisperHealthStatus.className = 'whisper-status offline';
      el.whisperHealthText.textContent = 'Оффлайн · запустите server/start_server.bat';
      return;
    }
    el.whisperHealthStatus.className = 'whisper-status online';
    if (!h.whisperAvailable) {
      el.whisperHealthText.textContent = 'Сервер активен, но faster-whisper не установлен';
    } else {
      const gpuInfo = h.device === 'cuda' ? `${h.gpuName || 'CUDA GPU'}` : 'CPU режим';
      const loaded = h.loadedModel ? ` · ${h.loadedModel}` : '';
      el.whisperHealthText.textContent = `Онлайн · ${gpuInfo}${loaded}`;
    }
  }

  function showKeyHint(cls, text) {
    el.keyTestResult.hidden = !text;
    el.keyTestResult.className = cls ? `hint ${cls}` : 'hint';
    el.keyTestResult.textContent = text || '';
  }

  function wireEvents() {
    for (const btn of el.tabButtons) {
      btn.addEventListener('click', () => {
        for (const b of el.tabButtons) b.classList.remove('active');
        for (const p of el.tabPanels) p.classList.remove('active');
        btn.classList.add('active');
        const target = document.getElementById(`tab-${btn.dataset.tab}`);
        if (target) target.classList.add('active');
        if (btn.dataset.tab === 'whisper') checkWhisperStatus();
      });
    }

    el.apiSummaryBtn.addEventListener('click', () => {
      el.apiAccordion.classList.toggle('open');
      updateApiSummaryUi();
    });

    el.enabledToggle.addEventListener('change', () => {
      savePartialSettings({ enabled: el.enabledToggle.checked });
    });

    for (const btn of el.modeButtons) {
      btn.addEventListener('click', () => {
        for (const b of el.modeButtons) b.classList.remove('active');
        btn.classList.add('active');
        savePartialSettings({ displayMode: btn.dataset.mode });
      });
    }

    el.forceWhisperBtn.addEventListener('click', async () => {
      if (!activeVideo) return;
      el.forceWhisperBtn.disabled = true;
      await sendMessage({
        type: 'FORCE_WHISPER',
        tabId: activeTabId,
        videoId: activeVideo.videoId,
        url: activeVideo.url,
        title: activeVideo.title,
        channelName: activeVideo.channelName
      });
      await refreshActiveTabAndState();
    });

    el.retranslateBtn.addEventListener('click', async () => {
      if (!activeVideo) return;
      await sendMessage({
        type: 'RETRANSLATE_VIDEO',
        tabId: activeTabId,
        videoId: activeVideo.videoId
      });
      await refreshActiveTabAndState();
    });

    el.exportSrtBtn.addEventListener('click', async () => {
      if (!activeVideo) return;
      const mode = currentSettings && currentSettings.displayMode === 'ru' ? 'ru' : 'dual';
      const res = await sendMessage({
        type: 'EXPORT_SRT',
        videoId: activeVideo.videoId,
        mode
      });
      if (!res || !res.ok || !res.srt) return;
      const blob = new Blob([res.srt], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeName = String(res.title || activeVideo.videoId)
        .replace(/[<>:"/\\|?*]+/g, '_')
        .slice(0, 70);
      a.href = url;
      a.download = `${safeName}.${mode}.srt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    const updateVideoSyncOffset = async (nextMs) => {
      if (!activeVideo || !activeVideo.videoId) return;
      const clamped = Math.max(-30000, Math.min(30000, Math.round(nextMs)));
      renderSyncOffset(clamped);
      const res = await sendMessage({
        type: 'SET_VIDEO_SYNC_OFFSET',
        videoId: activeVideo.videoId,
        syncOffsetMs: clamped
      });
      if (res && res.ok && activeVideoState) {
        activeVideoState.syncOffsetMs = clamped;
      }
    };

    el.syncMinusBtn.addEventListener('click', (e) => {
      const step = e.shiftKey ? 1000 : 200;
      const cur = (activeVideoState && Number(activeVideoState.syncOffsetMs)) || 0;
      updateVideoSyncOffset(cur - step);
    });

    el.syncPlusBtn.addEventListener('click', (e) => {
      const step = e.shiftKey ? 1000 : 200;
      const cur = (activeVideoState && Number(activeVideoState.syncOffsetMs)) || 0;
      updateVideoSyncOffset(cur + step);
    });

    el.syncResetBtn.addEventListener('click', () => {
      updateVideoSyncOffset(0);
    });

    // Gemini API settings
    el.toggleKeyVisBtn.addEventListener('click', () => {
      const isHidden = el.geminiApiKey.type === 'password';
      el.geminiApiKey.type = isHidden ? 'text' : 'password';
      el.eyeOpenIcon.hidden = isHidden;
      el.eyeClosedIcon.hidden = !isHidden;
    });

    el.geminiApiKey.addEventListener('input', () => {
      debouncedSave({ geminiApiKey: el.geminiApiKey.value.trim() }, 300);
    });

    el.testKeyBtn.addEventListener('click', async () => {
      const apiKey = el.geminiApiKey.value.trim();
      const model =
        el.geminiModelSelect.value === '__custom__'
          ? el.customModelInput.value.trim()
          : el.geminiModelSelect.value;

      if (!apiKey) {
        showKeyHint('err', 'Сначала вставьте Google Gemini API ключ');
        return;
      }

      await savePartialSettings({ geminiApiKey: apiKey, geminiModel: model || DEFAULT_GEMINI_MODEL });
      showKeyHint('', `Проверка ${model}...`);

      const res = await sendMessage({ type: 'TEST_GEMINI_KEY', apiKey, model });
      if (res && res.ok) {
        if (res.usedModel && res.usedModel !== model) {
          renderModelOptions(res.usedModel);
        }
        showKeyHint('ok', `Работает (${res.usedModel || model}): «${res.sampleRu}»`);
      } else {
        showKeyHint('err', (res && res.error) || 'Ошибка проверки ключа');
      }
    });

    el.refreshModelsBtn.addEventListener('click', async () => {
      const apiKey = el.geminiApiKey.value.trim();
      if (!apiKey) {
        showKeyHint('err', 'Введите API ключ для загрузки моделей');
        return;
      }
      showKeyHint('', 'Загрузка списка моделей...');
      const res = await sendMessage({ type: 'LIST_GEMINI_MODELS', apiKey });
      if (res && res.ok && Array.isArray(res.models) && res.models.length > 0) {
        const merged = [];
        const seen = new Set();
        for (const m of RECOMMENDED_MODELS.concat(res.models)) {
          if (!seen.has(m.id)) {
            seen.add(m.id);
            merged.push(m);
          }
        }
        availableModels = merged;
        const currentVal =
          el.geminiModelSelect.value === '__custom__'
            ? el.customModelInput.value.trim()
            : el.geminiModelSelect.value;
        renderModelOptions(currentVal);
        showKeyHint('ok', `Доступно моделей: ${res.models.length}`);
      } else {
        showKeyHint('err', (res && res.error) || 'Не удалось получить модели');
      }
    });

    el.geminiModelSelect.addEventListener('change', () => {
      if (el.geminiModelSelect.value === '__custom__') {
        el.customModelInput.hidden = false;
        el.customModelInput.focus();
      } else {
        el.customModelInput.hidden = true;
        savePartialSettings({ geminiModel: el.geminiModelSelect.value });
      }
    });

    el.customModelInput.addEventListener('input', () => {
      const val = el.customModelInput.value.trim();
      if (val) debouncedSave({ geminiModel: val }, 350);
    });

    el.translationStyle.addEventListener('change', () => {
      savePartialSettings({ translationStyle: el.translationStyle.value });
    });

    el.customPrompt.addEventListener('input', () => {
      debouncedSave({ customPrompt: el.customPrompt.value }, 400);
    });

    el.useFreeFallback.addEventListener('change', () => {
      savePartialSettings({ useFreeFallbackIfNoKey: el.useFreeFallback.checked });
    });

    // Appearance sliders with instant live preview
    el.ruFirstToggle.addEventListener('change', () => {
      savePartialSettings({ ruFirst: el.ruFirstToggle.checked });
    });

    el.fontSizeRu.addEventListener('input', () => {
      const val = Number(el.fontSizeRu.value);
      el.fontSizeRuVal.textContent = `${val} px`;
      if (currentSettings) currentSettings.fontSizeRu = val;
      updateLivePreview();
      debouncedSave({ fontSizeRu: val }, 80);
    });

    el.fontSizeEn.addEventListener('input', () => {
      const val = Number(el.fontSizeEn.value);
      el.fontSizeEnVal.textContent = `${val} px`;
      if (currentSettings) currentSettings.fontSizeEn = val;
      updateLivePreview();
      debouncedSave({ fontSizeEn: val }, 80);
    });

    el.bgOpacity.addEventListener('input', () => {
      const pct = Number(el.bgOpacity.value);
      el.bgOpacityVal.textContent = `${pct}%`;
      if (currentSettings) currentSettings.bgOpacity = pct / 100;
      updateLivePreview();
      debouncedSave({ bgOpacity: pct / 100 }, 80);
    });

    el.bottomOffsetPct.addEventListener('input', () => {
      const val = Number(el.bottomOffsetPct.value);
      el.bottomOffsetPctVal.textContent = `${val}%`;
      debouncedSave({ bottomOffsetPct: val }, 80);
    });

    el.whisperModel.addEventListener('change', () => {
      savePartialSettings({ whisperModel: el.whisperModel.value });
    });

    el.whisperServerUrl.addEventListener('input', () => {
      debouncedSave({ whisperServerUrl: el.whisperServerUrl.value.trim() }, 350);
    });

    el.autoWhisperToggle.addEventListener('change', () => {
      savePartialSettings({ autoWhisperOnMissing: el.autoWhisperToggle.checked });
    });

    el.checkWhisperBtn.addEventListener('click', checkWhisperStatus);
  }

  async function init() {
    const res = await sendMessage({ type: 'GET_SETTINGS' });
    if (res && res.ok && res.settings) {
      applySettingsToUi(res.settings);
    }
    wireEvents();
    await refreshActiveTabAndState();
    checkWhisperStatus();

    pollTimer = setInterval(refreshActiveTabAndState, 900);
    window.addEventListener('unload', () => {
      if (pollTimer) clearInterval(pollTimer);
    });
  }

  init();
})();
