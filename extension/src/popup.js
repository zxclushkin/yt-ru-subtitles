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

  // Video downloader UI state
  let dlMode = 'video'; // 'video' | 'audio_mp3' | 'audio_m4a'
  let dlSelectedQuality = '1080';
  let dlVideoInfo = null;
  let dlInfoLoadedForUrl = '';
  let dlInfoLoading = false;
  let dlUrlManuallyEdited = false;
  let dlServerOnline = true;
  let dlActiveJob = null;
  let dlTrackedJobId = null;
  let dlUrlDebounce = null;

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
    autoWhisperToggle: document.getElementById('autoWhisperToggle'),
    // Video Downloader tab
    dlTabLiveDot: document.getElementById('dlTabLiveDot'),
    dlRefreshInfoBtn: document.getElementById('dlRefreshInfoBtn'),
    dlOfflineBox: document.getElementById('dlOfflineBox'),
    dlRetryHealthBtn: document.getElementById('dlRetryHealthBtn'),
    dlUrlInput: document.getElementById('dlUrlInput'),
    dlDurationBadge: document.getElementById('dlDurationBadge'),
    dlModeButtons: Array.from(document.querySelectorAll('.dl-mode-btn')),
    dlQualityField: document.getElementById('dlQualityField'),
    dlQualitySelect: document.getElementById('dlQualitySelect'),
    dlEstSizeLabel: document.getElementById('dlEstSizeLabel'),
    dlAudioSummary: document.getElementById('dlAudioSummary'),
    dlAudioSummaryText: document.getElementById('dlAudioSummaryText'),
    dlEmbedSubsWrap: document.getElementById('dlEmbedSubsWrap'),
    dlEmbedSubsToggle: document.getElementById('dlEmbedSubsToggle'),
    dlEmbedSubsTag: document.getElementById('dlEmbedSubsTag'),
    dlStartBtn: document.getElementById('dlStartBtn'),
    dlStartBtnText: document.getElementById('dlStartBtnText'),
    dlJobCard: document.getElementById('dlJobCard'),
    dlJobStage: document.getElementById('dlJobStage'),
    dlJobPct: document.getElementById('dlJobPct'),
    dlJobBarWrap: document.getElementById('dlJobBarWrap'),
    dlJobBarFill: document.getElementById('dlJobBarFill'),
    dlJobDetail: document.getElementById('dlJobDetail'),
    dlCancelBtn: document.getElementById('dlCancelBtn'),
    dlJobActions: document.getElementById('dlJobActions'),
    dlShowFolderBtn: document.getElementById('dlShowFolderBtn'),
    dlSaveAgainBtn: document.getElementById('dlSaveAgainBtn')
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
      const host = u.hostname.toLowerCase();
      if (host === 'youtu.be' || host === 'www.youtu.be') {
        const seg = u.pathname.replace(/^\/+/, '').split('/')[0];
        return /^[a-zA-Z0-9_-]{6,32}$/.test(seg) ? seg : null;
      }
      if (!host.includes('youtube.com')) return null;
      if (u.pathname === '/watch') return u.searchParams.get('v');
      const m = u.pathname.match(/\/(?:shorts|live|embed)\/([a-zA-Z0-9_-]{6,32})/);
      return m ? m[1] : null;
    } catch (_) {
      return null;
    }
  }

  function formatBytesRu(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
    if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
    return `${n} Б`;
  }

  function formatDurationBadge(sec) {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    if (!total) return '';
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function getDownloadTarget() {
    const inputVal = (el.dlUrlInput && el.dlUrlInput.value.trim()) || '';
    if (inputVal) {
      const vid = extractVideoIdFromUrl(inputVal);
      if (vid) {
        const matchesActive = activeVideo && activeVideo.videoId === vid;
        return {
          videoId: vid,
          url: inputVal,
          title: (matchesActive && ((activeVideoState && activeVideoState.title) || activeVideo.title)) || (dlVideoInfo && dlVideoInfo.title) || ''
        };
      }
      return { videoId: '', url: inputVal, title: '' };
    }
    if (activeVideo && activeVideo.videoId) {
      return {
        videoId: activeVideo.videoId,
        url: activeVideo.url || `https://www.youtube.com/watch?v=${activeVideo.videoId}`,
        title: (activeVideoState && activeVideoState.title) || activeVideo.title || ''
      };
    }
    return null;
  }

  function renderDownloadQualityOptions() {
    const prevVal = el.dlQualitySelect.value || dlSelectedQuality || '1080';
    el.dlQualitySelect.innerHTML = '';

    const qualities =
      dlVideoInfo && Array.isArray(dlVideoInfo.qualities) && dlVideoInfo.qualities.length > 0
        ? dlVideoInfo.qualities
        : [
            { id: '1080', label: '1080p · Full HD', estBytes: 0 },
            { id: '720', label: '720p · HD', estBytes: 0 },
            { id: '480', label: '480p · SD', estBytes: 0 },
            { id: '360', label: '360p · Эконом', estBytes: 0 }
          ];

    for (const q of qualities) {
      const opt = document.createElement('option');
      opt.value = q.id;
      const sizeStr = q.estBytes ? ` (~${formatBytesRu(q.estBytes)})` : '';
      opt.textContent = `${q.label}${sizeStr}`;
      el.dlQualitySelect.appendChild(opt);
    }

    const bestOpt = document.createElement('option');
    bestOpt.value = 'best';
    bestOpt.textContent = 'Максимум (лучшее доступное)';
    el.dlQualitySelect.appendChild(bestOpt);

    if (Array.from(el.dlQualitySelect.options).some((o) => o.value === prevVal)) {
      el.dlQualitySelect.value = prevVal;
    } else if (qualities.some((q) => q.id === '1080')) {
      el.dlQualitySelect.value = '1080';
    } else {
      el.dlQualitySelect.value = qualities[0].id;
    }
    dlSelectedQuality = el.dlQualitySelect.value;
  }

  function updateDownloadControlsUi() {
    if (!el.dlStartBtn) return;
    el.dlOfflineBox.hidden = dlServerOnline;

    const isVideo = dlMode === 'video';
    el.dlQualityField.hidden = !isVideo;
    el.dlAudioSummary.hidden = isVideo;
    el.dlEmbedSubsWrap.hidden = !isVideo;

    for (const btn of el.dlModeButtons) {
      btn.classList.toggle('active', btn.dataset.dlMode === dlMode);
    }

    const target = getDownloadTarget();
    const hasValidTarget = Boolean(target && target.videoId);

    // Update estimated size hint
    let selectedSizeStr = '';
    if (isVideo) {
      const qVal = el.dlQualitySelect.value || dlSelectedQuality;
      const found =
        dlVideoInfo && Array.isArray(dlVideoInfo.qualities)
          ? dlVideoInfo.qualities.find((q) => q.id === qVal)
          : null;
      selectedSizeStr = found && found.estBytes ? `~${formatBytesRu(found.estBytes)}` : '';
      el.dlEstSizeLabel.textContent = dlInfoLoading ? 'загрузка...' : selectedSizeStr;
    } else {
      const foundAudio =
        dlVideoInfo && Array.isArray(dlVideoInfo.audioOptions)
          ? dlVideoInfo.audioOptions.find((a) => a.id === dlMode)
          : null;
      selectedSizeStr = foundAudio && foundAudio.estBytes ? `~${formatBytesRu(foundAudio.estBytes)}` : '';
      if (dlMode === 'audio_mp3') {
        el.dlAudioSummaryText.textContent = `MP3 · 320 kbps${selectedSizeStr ? ` · ${selectedSizeStr}` : ''}`;
      } else {
        el.dlAudioSummaryText.textContent = `M4A · Оригинал AAC${selectedSizeStr ? ` · ${selectedSizeStr}` : ''}`;
      }
    }

    // Subtitle embedding availability
    const canEmbedSubs = Boolean(
      isVideo &&
        hasValidTarget &&
        activeVideo &&
        activeVideo.videoId === target.videoId &&
        activeVideoState &&
        Array.isArray(activeVideoState.segments) &&
        activeVideoState.segments.length > 0
    );
    el.dlEmbedSubsToggle.disabled = !canEmbedSubs;
    el.dlEmbedSubsWrap.classList.toggle('is-disabled', !canEmbedSubs);
    if (!canEmbedSubs) {
      el.dlEmbedSubsToggle.checked = false;
      el.dlEmbedSubsTag.textContent = 'нет субтитров';
      el.dlEmbedSubsTag.className = 'dl-subs-tag muted';
    } else {
      const count = activeVideoState.segments.length;
      el.dlEmbedSubsTag.textContent = `${count} строк готовы`;
      el.dlEmbedSubsTag.className = 'dl-subs-tag';
    }

    // Duration badge
    const durStr = dlVideoInfo && dlVideoInfo.durationSec ? formatDurationBadge(dlVideoInfo.durationSec) : '';
    el.dlDurationBadge.hidden = !durStr;
    el.dlDurationBadge.textContent = durStr;

    // Primary button label & state
    const isRunning = Boolean(dlActiveJob && dlActiveJob.status === 'running');
    el.dlStartBtn.disabled = !dlServerOnline || !hasValidTarget || isRunning;
    if (isRunning) {
      el.dlStartBtnText.textContent = 'Идёт загрузка...';
    } else if (!hasValidTarget) {
      el.dlStartBtnText.textContent = 'Вставьте ссылку или откройте YouTube';
    } else if (dlMode === 'audio_mp3') {
      el.dlStartBtnText.textContent = `Скачать MP3${selectedSizeStr ? ` (${selectedSizeStr})` : ''}`;
    } else if (dlMode === 'audio_m4a') {
      el.dlStartBtnText.textContent = `Скачать M4A${selectedSizeStr ? ` (${selectedSizeStr})` : ''}`;
    } else {
      const qVal = el.dlQualitySelect.value || dlSelectedQuality;
      const qText = qVal === 'best' ? 'Макс.' : `${qVal}p`;
      el.dlStartBtnText.textContent = `Скачать MP4 · ${qText}${selectedSizeStr ? ` (${selectedSizeStr})` : ''}`;
    }
  }

  function renderDownloadJob(job, anyRunning) {
    dlActiveJob = job || null;
    if (el.dlTabLiveDot) {
      el.dlTabLiveDot.hidden = !(anyRunning || (job && job.status === 'running'));
    }
    if (!job) {
      el.dlJobCard.hidden = true;
      updateDownloadControlsUi();
      return;
    }

    el.dlJobCard.hidden = false;
    el.dlJobCard.classList.remove('is-done', 'is-error');

    const stageLabels = {
      preparing: 'Подготовка потоков...',
      downloading_video: 'Загрузка видео...',
      downloading_audio: 'Загрузка аудио...',
      merging: 'Склейка видео и аудио (ffmpeg)...',
      converting: 'Конвертация аудио (ffmpeg)...',
      embedding_subs: 'Вшивание русских субтитров...',
      cancelling: 'Отмена загрузки...',
      completed: job.subsEmbedded ? '✓ Сохранено в «Загрузки» (+субтитры)' : '✓ Сохранено в «Загрузки»',
      cancelled: 'Загрузка отменена',
      failed: 'Ошибка загрузки'
    };

    if (job.status === 'running') {
      el.dlJobStage.textContent = stageLabels[job.stage] || 'Загрузка...';
      const pct = Math.max(2, Math.min(99, Math.round(job.progress || 0)));
      el.dlJobPct.textContent = `${pct}%`;
      el.dlJobBarWrap.hidden = false;
      el.dlJobBarFill.style.width = `${pct}%`;
      el.dlCancelBtn.hidden = job.stage === 'cancelling';
      el.dlJobActions.hidden = true;

      const parts = [];
      if (job.downloadedBytes > 0 && job.totalBytes > 0) {
        parts.push(`${formatBytesRu(job.downloadedBytes)} / ${formatBytesRu(job.totalBytes)}`);
      } else if (job.downloadedBytes > 0) {
        parts.push(formatBytesRu(job.downloadedBytes));
      }
      if (job.speedBytes > 0) {
        parts.push(`${formatBytesRu(job.speedBytes)}/с`);
      }
      if (typeof job.etaSec === 'number' && job.etaSec > 0 && job.etaSec < 36000) {
        parts.push(`~${job.etaSec}с`);
      }
      el.dlJobDetail.textContent = parts.length > 0 ? parts.join(' · ') : job.title || 'Подключение к YouTube...';
    } else if (job.status === 'completed') {
      el.dlJobCard.classList.add('is-done');
      el.dlJobStage.textContent = stageLabels.completed;
      el.dlJobPct.textContent = formatBytesRu(job.fileSize);
      el.dlJobBarWrap.hidden = true;
      el.dlCancelBtn.hidden = true;
      el.dlJobActions.hidden = false;
      el.dlShowFolderBtn.disabled = typeof job.chromeDownloadId !== 'number';
      el.dlJobDetail.textContent = job.error ? job.error : job.filename || job.title || 'Файл готов';
    } else {
      el.dlJobCard.classList.add('is-error');
      el.dlJobStage.textContent = stageLabels[job.status] || 'Ошибка загрузки';
      el.dlJobPct.textContent = '';
      el.dlJobBarWrap.hidden = true;
      el.dlCancelBtn.hidden = true;
      el.dlJobActions.hidden = true;
      el.dlJobDetail.textContent = job.error || 'Не удалось скачать видео';
    }

    updateDownloadControlsUi();
  }

  async function refreshDownloadState() {
    try {
      const target = getDownloadTarget();
      const res = await sendMessage({
        type: 'GET_DOWNLOAD_STATE',
        jobId: dlTrackedJobId || undefined,
        videoId: (target && target.videoId) || (activeVideo && activeVideo.videoId) || undefined
      });
      if (res && res.ok) {
        if (res.job && res.job.status === 'running') {
          dlTrackedJobId = res.job.jobId;
        }
        renderDownloadJob(res.job, res.anyRunning);
      }
    } catch (_) {}
  }

  async function loadVideoDownloadInfo(force) {
    const target = getDownloadTarget();
    if (!target || !target.videoId) {
      dlVideoInfo = null;
      dlInfoLoadedForUrl = '';
      renderDownloadQualityOptions();
      updateDownloadControlsUi();
      return;
    }
    if (!dlServerOnline) {
      updateDownloadControlsUi();
      return;
    }
    const cacheKey = target.videoId;
    if (!force && dlInfoLoadedForUrl === cacheKey && dlVideoInfo) {
      updateDownloadControlsUi();
      return;
    }
    dlInfoLoading = true;
    updateDownloadControlsUi();
    try {
      const res = await sendMessage({
        type: 'GET_VIDEO_DOWNLOAD_INFO',
        videoId: target.videoId,
        url: target.url
      });
      if (res && res.ok && res.info) {
        dlVideoInfo = res.info;
        dlInfoLoadedForUrl = cacheKey;
        renderDownloadQualityOptions();
      }
    } catch (_) {
      // keep default quality presets
    } finally {
      dlInfoLoading = false;
      updateDownloadControlsUi();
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
        updateDownloadControlsUi();
        await refreshDownloadState();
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
        updateDownloadControlsUi();
        await refreshDownloadState();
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

      if (!dlUrlManuallyEdited && el.dlUrlInput) {
        const canonical = `https://www.youtube.com/watch?v=${vid}`;
        if (el.dlUrlInput.value !== canonical) {
          el.dlUrlInput.value = canonical;
          dlVideoInfo = null;
          dlInfoLoadedForUrl = '';
        }
      }
      updateDownloadControlsUi();
      await refreshDownloadState();
    } catch (_) {
      renderVideoState(null);
      await refreshDownloadState();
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
      dlServerOnline = false;
      el.whisperHealthStatus.className = 'whisper-status offline';
      el.whisperHealthText.textContent = 'Оффлайн · запустите server/start_server.bat';
      updateDownloadControlsUi();
      return;
    }
    dlServerOnline = true;
    el.whisperHealthStatus.className = 'whisper-status online';
    if (!h.whisperAvailable) {
      el.whisperHealthText.textContent = 'Сервер активен, но faster-whisper не установлен';
    } else {
      const gpuInfo = h.device === 'cuda' ? `${h.gpuName || 'CUDA GPU'}` : 'CPU режим';
      const loaded = h.loadedModel ? ` · ${h.loadedModel}` : '';
      el.whisperHealthText.textContent = `Онлайн · ${gpuInfo}${loaded}`;
    }
    updateDownloadControlsUi();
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
        if (btn.dataset.tab === 'download') {
          checkWhisperStatus().then(() => loadVideoDownloadInfo(false));
          refreshDownloadState();
        }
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

    // YouTube Video Downloader events
    for (const btn of el.dlModeButtons) {
      btn.addEventListener('click', () => {
        dlMode = btn.dataset.dlMode || 'video';
        updateDownloadControlsUi();
      });
    }

    el.dlQualitySelect.addEventListener('change', () => {
      dlSelectedQuality = el.dlQualitySelect.value || '1080';
      updateDownloadControlsUi();
    });

    el.dlUrlInput.addEventListener('input', () => {
      dlUrlManuallyEdited = true;
      dlVideoInfo = null;
      dlInfoLoadedForUrl = '';
      updateDownloadControlsUi();
      if (dlUrlDebounce) clearTimeout(dlUrlDebounce);
      dlUrlDebounce = setTimeout(() => {
        loadVideoDownloadInfo(false);
      }, 450);
    });

    el.dlRefreshInfoBtn.addEventListener('click', () => {
      checkWhisperStatus().then(() => loadVideoDownloadInfo(true));
    });

    el.dlRetryHealthBtn.addEventListener('click', () => {
      checkWhisperStatus().then(() => loadVideoDownloadInfo(false));
    });

    el.dlStartBtn.addEventListener('click', async () => {
      const target = getDownloadTarget();
      if (!target || !target.videoId) return;
      el.dlStartBtn.disabled = true;
      el.dlStartBtnText.textContent = 'Запуск...';
      try {
        const res = await sendMessage({
          type: 'START_VIDEO_DOWNLOAD',
          videoId: target.videoId,
          url: target.url,
          title: target.title,
          mode: dlMode,
          quality: el.dlQualitySelect.value || dlSelectedQuality || '1080',
          embedSubs: Boolean(el.dlEmbedSubsToggle.checked && !el.dlEmbedSubsToggle.disabled),
          subsMode: currentSettings && currentSettings.displayMode === 'ru' ? 'ru' : 'dual'
        });
        if (res && res.ok && res.job) {
          dlTrackedJobId = res.job.jobId;
          renderDownloadJob(res.job, true);
        } else {
          renderDownloadJob(
            {
              status: 'failed',
              stage: 'failed',
              error: (res && res.error) || 'Не удалось запустить загрузку'
            },
            false
          );
        }
      } catch (err) {
        renderDownloadJob(
          {
            status: 'failed',
            stage: 'failed',
            error: err && err.message ? err.message : String(err)
          },
          false
        );
      }
    });

    el.dlCancelBtn.addEventListener('click', async () => {
      if (!dlActiveJob || !dlActiveJob.jobId) return;
      el.dlCancelBtn.hidden = true;
      await sendMessage({ type: 'CANCEL_VIDEO_DOWNLOAD', jobId: dlActiveJob.jobId });
      await refreshDownloadState();
    });

    el.dlShowFolderBtn.addEventListener('click', async () => {
      if (!dlActiveJob || typeof dlActiveJob.chromeDownloadId !== 'number') return;
      await sendMessage({ type: 'SHOW_DOWNLOADED_FILE', downloadId: dlActiveJob.chromeDownloadId });
    });

    el.dlSaveAgainBtn.addEventListener('click', async () => {
      if (!dlActiveJob || !dlActiveJob.jobId) return;
      const res = await sendMessage({ type: 'RETRY_SAVE_DOWNLOAD', jobId: dlActiveJob.jobId });
      if (res && res.ok && res.job) {
        renderDownloadJob(res.job, false);
      }
    });
  }

  async function init() {
    const res = await sendMessage({ type: 'GET_SETTINGS' });
    if (res && res.ok && res.settings) {
      applySettingsToUi(res.settings);
    }
    wireEvents();
    renderDownloadQualityOptions();
    await refreshActiveTabAndState();
    checkWhisperStatus();

    pollTimer = setInterval(refreshActiveTabAndState, 900);
    window.addEventListener('unload', () => {
      if (pollTimer) clearInterval(pollTimer);
    });
  }

  init();
})();
