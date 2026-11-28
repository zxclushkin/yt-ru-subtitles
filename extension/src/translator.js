(function (root) {
  'use strict';

  const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';
  const RECOMMENDED_MODELS = [
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Рекомендуемая — быстрая и точная)' },
    { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash' },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (Максимальная скорость / экономия)' },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite' }
  ];

  const STYLE_PROMPTS = {
    natural:
      'Стиль перевода: живой, естественный разговорный русский язык. Переводи идиомы и сленг по смыслу, а не дословно. Избегай канцелярита и машинных оборотов.',
    tech:
      'Стиль перевода: точный технический и образовательный русский язык (IT, наука, гайды). Используй принятую профессиональную терминологию, избегай искажения терминов.',
    literary:
      'Стиль перевода: выразительный, грамотный литературно-документальный русский язык, подходящий для видеоэссе, документальных фильмов и аналитики.',
    lyrics:
      'Стиль перевода: перевод песен, рэпа и музыкальных текстов. Сохраняй точный смысл, метафоры, игру слов, уличный сленг и эмоциональную подачу оригинала без буквальной кальки. В обычных разговорных вставках (если это реакция или клип) переводи естественно.',
    lyrics_rhyme:
      'Стиль перевода: поэтический перевод песен и рэпа на русский язык. Передавай главный смысл, образы и настроение оригинала, по возможности сохраняя ритм, лаконичность строки и рифму с соседними строками. Разговорные вставки (вне текста песни) переводи естественно.'
  };

  const RESPONSE_SCHEMA = {
    type: 'OBJECT',
    properties: {
      items: {
        type: 'ARRAY',
        description: 'Translated subtitle items in the exact same order and with matching IDs.',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'INTEGER', description: 'Exact segment id from input.' },
            en: { type: 'STRING', description: 'Original English line with restored punctuation and capitalization.' },
            ru: { type: 'STRING', description: 'Natural, concise Russian subtitle translation.' }
          },
          required: ['id', 'en', 'ru']
        }
      }
    },
    required: ['items']
  };

  function normalizeModelId(model) {
    const raw = String(model || DEFAULT_GEMINI_MODEL).trim();
    return raw.replace(/^models\//i, '') || DEFAULT_GEMINI_MODEL;
  }

  /**
   * Partition segments into batches of batchSize cues.
   * When options.firstBatchSize and options.fastFirstBatchAroundMs are provided,
   * splits a smaller initial batch around the current playback position for faster first render.
   */
  function buildBatches(segments, batchSize, options) {
    const size = Math.max(1, Number(batchSize) || 26);
    const firstSize = options && Number(options.firstBatchSize) > 0 ? Math.min(size, Math.max(1, Number(options.firstBatchSize))) : 0;
    const aroundMs = options && typeof options.fastFirstBatchAroundMs === 'number' ? Math.max(0, options.fastFirstBatchAroundMs) : null;

    if (!firstSize || firstSize >= size || aroundMs === null || segments.length <= firstSize) {
      const batches = [];
      for (let start = 0; start < segments.length; start += size) {
        const end = Math.min(segments.length, start + size);
        batches.push({
          batchIndex: batches.length,
          startIdx: start,
          endIdx: end
        });
      }
      return batches;
    }

    let anchorIdx = 0;
    for (let i = 0; i < segments.length; i += 1) {
      if (segments[i].endMs >= aroundMs) {
        anchorIdx = i;
        break;
      }
    }

    const ranges = [];
    for (let pos = 0; pos < anchorIdx; pos += size) {
      ranges.push([pos, Math.min(anchorIdx, pos + size)]);
    }
    const fastEnd = Math.min(segments.length, anchorIdx + firstSize);
    ranges.push([anchorIdx, fastEnd]);
    for (let pos = fastEnd; pos < segments.length; pos += size) {
      ranges.push([pos, Math.min(segments.length, pos + size)]);
    }

    return ranges.map(([startIdx, endIdx], idx) => ({
      batchIndex: idx,
      startIdx,
      endIdx
    }));
  }

  /**
   * Order batch indices so playback position (currentTimeMs) translates first,
   * followed by forward batches, then earlier batches.
   */
  function prioritizeBatchIndices(segments, batches, currentTimeMs) {
    if (!batches.length) return [];
    const targetMs = Math.max(0, Number(currentTimeMs) || 0);

    let currentBatchIdx = 0;
    for (let i = 0; i < batches.length; i += 1) {
      const b = batches[i];
      const firstSeg = segments[b.startIdx];
      const lastSeg = segments[b.endIdx - 1];
      if (lastSeg.endMs >= targetMs && firstSeg.startMs <= targetMs) {
        currentBatchIdx = i;
        break;
      }
      if (firstSeg.startMs > targetMs) {
        currentBatchIdx = Math.max(0, i);
        break;
      }
    }

    const order = [];
    for (let i = currentBatchIdx; i < batches.length; i += 1) {
      order.push(i);
    }
    for (let i = currentBatchIdx - 1; i >= 0; i -= 1) {
      order.push(i);
    }
    return order;
  }

  function buildSystemInstruction(options) {
    const style = (options && options.style) || 'natural';
    const styleDesc = STYLE_PROMPTS[style] || STYLE_PROMPTS.natural;
    const videoTitle = options && options.videoTitle ? String(options.videoTitle).trim() : '';
    const channelName = options && options.channelName ? String(options.channelName).trim() : '';
    const customPrompt = options && options.customPrompt ? String(options.customPrompt).trim() : '';

    const lines = [
      'Ты — профессиональный переводчик и редактор субтитров YouTube (с английского языка на русский).',
      'Твоя задача — сделать субтитры максимально качественными, читаемыми и точными по смыслу.',
      styleDesc,
      'Правила:',
      '1. Учитывай контекст соседних реплик (prevContext и nextContext) ТОЛЬКО для выбора правильного значения слов, рода, числа и грамматического времени.',
      '2. Перевод (поле "ru") должен быть кратким и ёмким, удобным для чтения за время показа субтитра на экране (без лишних вводных слов).',
      '3. В поле "en" верни английскую реплику с аккуратно восстановленной пунктуацией и заглавными буквами (если они отсутствуют в автосубтитрах), не искажая исходные слова.',
      '4. Строго соблюдай привязку 1-к-1 для каждого "id" из массива "items": не объединяй, не пропускай и не добавляй строки, и НИКОГДА не переноси слова, части фраз или смысл из соседнего "id" (или prevContext/nextContext) в текущую строку — каждый "id" привязан к своему таймкоду.',
      '5. Если реплика является обрывком фразы, переводи ТОЛЬКО слова из этого "id" в близком к оригиналу порядке, чтобы слова из следующей строки не появлялись на экране раньше, чем их произнесут.',
      '6. В автосубтитрах без знаков препинания аккуратно восстанавливай знаки препинания по смыслу внутри текущего "id" (учитывая prevContext/nextContext и ошибки распознавания имён/терминов) и опускай пустые слова-паразиты вроде "um/uh".'
    ];

    if (videoTitle || channelName) {
      lines.push(`Контекст видео: название="${videoTitle || 'неизвестно'}", канал="${channelName || 'неизвестно'}".`);
    }
    if (customPrompt) {
      lines.push(`Дополнительные требования пользователя / глоссарий: ${customPrompt}`);
    }
    return lines.join('\n');
  }

  function buildGeminiPayload(segments, startIdx, endIdx, options) {
    const prevContext = [];
    for (let i = Math.max(0, startIdx - 3); i < startIdx; i += 1) {
      prevContext.push({
        id: segments[i].id,
        en: segments[i].en,
        ru: segments[i].ru || ''
      });
    }

    const items = [];
    for (let i = startIdx; i < endIdx; i += 1) {
      items.push({
        id: segments[i].id,
        en: segments[i].en
      });
    }

    const nextContext = [];
    for (let i = endIdx; i < Math.min(segments.length, endIdx + 2); i += 1) {
      nextContext.push({
        id: segments[i].id,
        en: segments[i].en
      });
    }

    const userInput = {
      prevContext,
      items,
      nextContext
    };

    return {
      systemInstruction: {
        parts: [{ text: buildSystemInstruction(options) }]
      },
      contents: [
        {
          role: 'user',
          parts: [
            {
              text:
                'Переведи каждую реплику из массива "items" на русский язык. ' +
                'Поля prevContext и nextContext даны только для понимания контекста — переводить и возвращать нужно ТОЛЬКО элементы из "items".\n\n' +
                JSON.stringify(userInput)
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA
      }
    };
  }

  /**
   * Extract non-thought text from Gemini generateContent response and parse JSON.
   */
  function extractGeminiJson(responseJson) {
    const candidate = responseJson && Array.isArray(responseJson.candidates) ? responseJson.candidates[0] : null;
    if (!candidate) {
      const blockReason = responseJson && responseJson.promptFeedback && responseJson.promptFeedback.blockReason;
      throw new Error(blockReason ? `Gemini заблокировал запрос (${blockReason})` : 'Пустой ответ от Gemini API');
    }

    const parts = (candidate.content && Array.isArray(candidate.content.parts)) ? candidate.content.parts : [];
    const textParts = parts.filter((p) => p && typeof p.text === 'string' && !p.thought).map((p) => p.text);
    const rawText = (textParts.length ? textParts.join('') : parts.map((p) => p.text || '').join('')).trim();

    if (!rawText) {
      throw new Error(`Gemini не вернул текст (finishReason: ${candidate.finishReason || 'unknown'})`);
    }

    const cleaned = rawText
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      return { items: parsed };
    }
    if (parsed && Array.isArray(parsed.items)) {
      return parsed;
    }
    throw new Error('Неожиданный формат JSON от Gemini API');
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function translateBatchWithGemini(segments, startIdx, endIdx, config, fetchImpl) {
    const fetchFn = fetchImpl || fetch;
    const apiKey = String(config.apiKey || '').trim();
    if (!apiKey) {
      throw new Error('Не указан Google Gemini API ключ');
    }

    const model = normalizeModelId(config.model);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const payload = buildGeminiPayload(segments, startIdx, endIdx, config);

    let useSchema = true;
    const maxAttempts = 4;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (config.signal && config.signal.aborted) {
        throw new Error('Aborted');
      }

      const bodyObj = useSchema
        ? payload
        : Object.assign({}, payload, {
            generationConfig: {
              temperature: 0.2,
              responseMimeType: 'application/json'
            }
          });

      try {
        const resp = await fetchFn(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify(bodyObj),
          signal: config.signal
        });

        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          let errMsg = `HTTP ${resp.status}`;
          try {
            const errJson = JSON.parse(errText);
            if (errJson && errJson.error && errJson.error.message) {
              errMsg = errJson.error.message;
            }
          } catch (_) {
            if (errText) errMsg = errText.slice(0, 220);
          }

          // Fallback without responseSchema if a particular model rejects schema constraints
          if (resp.status === 400 && useSchema && /schema|json/i.test(errMsg)) {
            useSchema = false;
            continue;
          }

          if (resp.status === 401 || resp.status === 403) {
            throw new Error(`Ошибка доступа Gemini API (${resp.status}): проверьте API ключ. ${errMsg}`);
          }
          if (resp.status === 404) {
            if (!config._retriedModelFallback) {
              try {
                const models = await fetchGeminiModels(apiKey, fetchFn);
                const flashCandidates = models
                  .map((m) => m.id)
                  .filter((id) => id !== model && /flash/i.test(id));
                const pick =
                  flashCandidates.find((id) => !/lite|preview|exp/i.test(id)) ||
                  flashCandidates[0] ||
                  (models[0] && models[0].id);
                if (pick) {
                  if (typeof config.onModelFallback === 'function') {
                    config.onModelFallback(pick);
                  }
                  return await translateBatchWithGemini(
                    segments,
                    startIdx,
                    endIdx,
                    Object.assign({}, config, { model: pick, _retriedModelFallback: true }),
                    fetchFn
                  );
                }
              } catch (_) {}
            }
            throw new Error(`Модель "${model}" не найдена или недоступна (${errMsg}). Нажмите «Обновить по ключу» и выберите другую модель.`);
          }

          if ((resp.status === 429 || resp.status >= 500) && attempt < maxAttempts) {
            const retryAfter = parseFloat(resp.headers.get('retry-after') || '0');
            const delayMs = retryAfter > 0 ? retryAfter * 1000 : 1200 * Math.pow(2, attempt - 1);
            await sleep(Math.min(delayMs, 12000));
            continue;
          }

          throw new Error(`Gemini API ошибка: ${errMsg}`);
        }

        const data = await resp.json();
        const parsed = extractGeminiJson(data);
        const byId = new Map();
        for (const item of parsed.items) {
          if (item && typeof item.id === 'number') {
            byId.set(item.id, item);
          }
        }

        const translated = [];
        const missingOffsets = [];
        for (let i = startIdx; i < endIdx; i += 1) {
          const orig = segments[i];
          const match = byId.get(orig.id);
          const ruVal = match && typeof match.ru === 'string' && match.ru.trim() ? match.ru.trim() : '';
          translated.push({
            id: orig.id,
            en: match && typeof match.en === 'string' && match.en.trim() ? match.en.trim() : orig.en,
            ru: ruVal
          });
          if (!ruVal && orig.en && orig.en.trim()) {
            missingOffsets.push(i - startIdx);
          }
        }

        // Repair any skipped IDs (e.g. repeated chorus lines or partial model omissions)
        if (missingOffsets.length > 0 && !config._isMissingRetry) {
          const missingSegs = missingOffsets.map((off) => segments[startIdx + off]);
          try {
            const retried = await translateBatchWithGemini(
              missingSegs,
              0,
              missingSegs.length,
              Object.assign({}, config, { _isMissingRetry: true }),
              fetchFn
            );
            for (let mIdx = 0; mIdx < missingOffsets.length; mIdx += 1) {
              if (retried[mIdx] && retried[mIdx].ru) {
                translated[missingOffsets[mIdx]].ru = retried[mIdx].ru;
                if (retried[mIdx].en) translated[missingOffsets[mIdx]].en = retried[mIdx].en;
              }
            }
          } catch (_) {}

          const stillMissingOffsets = missingOffsets.filter((off) => !translated[off].ru);
          if (stillMissingOffsets.length > 0 && config.allowFreeFallbackOnMissing !== false && !fetchImpl) {
            try {
              const stillSegs = stillMissingOffsets.map((off) => segments[startIdx + off]);
              const freeRes = await translateBatchFreeGoogle(stillSegs, 0, stillSegs.length, config.signal);
              for (let mIdx = 0; mIdx < stillMissingOffsets.length; mIdx += 1) {
                if (freeRes[mIdx] && freeRes[mIdx].ru) {
                  translated[stillMissingOffsets[mIdx]].ru = freeRes[mIdx].ru;
                }
              }
            } catch (_) {}
          }
        }

        return translated;
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        lastError = err;
        if (attempt < maxAttempts && !/API ключ|не найдена|доступа/i.test(err.message || '')) {
          await sleep(1000 * attempt);
          continue;
        }
        throw err;
      }
    }

    throw lastError || new Error('Не удалось перевести батч через Gemini API');
  }

  /**
   * Free fallback translator via translate.googleapis.com when user has not entered an API key.
   */
  async function translateBatchFreeGoogle(segments, startIdx, endIdx, signal, fetchImpl) {
    const fetchFn = fetchImpl || fetch;
    const chunk = [];
    for (let i = startIdx; i < endIdx; i += 1) {
      chunk.push(`[#${segments[i].id}] ${segments[i].en}`);
    }
    const combined = chunk.join('\n');
    const url =
      'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ru&dt=t&q=' +
      encodeURIComponent(combined);

    const resp = await fetchFn(url, { method: 'GET', signal });
    if (!resp.ok) {
      throw new Error(`Google Translate HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const translatedText = Array.isArray(data && data[0])
      ? data[0].map((part) => (part && part[0] ? part[0] : '')).join('')
      : '';

    const lineMap = new Map();
    const markerRe = /\[#(\d+)\]\s*([\s\S]*?)(?=\n?\[#\d+\]|$)/g;
    let m;
    while ((m = markerRe.exec(translatedText)) !== null) {
      lineMap.set(parseInt(m[1], 10), m[2].trim());
    }

    // Fallback line-by-line split if markers got altered
    const rawLines = translatedText.split('\n');
    const results = [];
    for (let i = startIdx; i < endIdx; i += 1) {
      const orig = segments[i];
      const offset = i - startIdx;
      const fallbackLine = (rawLines[offset] || '').replace(/^\[#\d+\]\s*/, '').trim();
      results.push({
        id: orig.id,
        en: orig.en,
        ru: lineMap.get(orig.id) || fallbackLine
      });
    }
    return results;
  }

  /**
   * Fetch available Gemini models for the provided API key.
   */
  async function fetchGeminiModels(apiKey, fetchImpl) {
    const fetchFn = fetchImpl || fetch;
    const key = String(apiKey || '').trim();
    if (!key) throw new Error('Введите API ключ');

    const url = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100';
    const resp = await fetchFn(url, {
      method: 'GET',
      headers: { 'x-goog-api-key': key }
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Ошибка проверки ключа (${resp.status}): ${txt.slice(0, 180)}`);
    }
    const data = await resp.json();
    const models = (data.models || [])
      .filter((m) => {
        const methods = m.supportedGenerationMethods || [];
        const name = String(m.name || '').toLowerCase();
        return (
          methods.includes('generateContent') &&
          name.includes('gemini') &&
          !/embedding|imagen|veo|tts|aqa|robotics/i.test(name)
        );
      })
      .map((m) => ({
        id: String(m.name || '').replace(/^models\//, ''),
        label: m.displayName ? `${m.displayName} (${String(m.name).replace(/^models\//, '')})` : String(m.name)
      }));

    return models;
  }

  const api = {
    DEFAULT_GEMINI_MODEL,
    RECOMMENDED_MODELS,
    STYLE_PROMPTS,
    normalizeModelId,
    buildBatches,
    prioritizeBatchIndices,
    buildSystemInstruction,
    buildGeminiPayload,
    extractGeminiJson,
    translateBatchWithGemini,
    translateBatchFreeGoogle,
    fetchGeminiModels
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YTRuTranslator = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
