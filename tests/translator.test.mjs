import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const translator = require('../extension/src/translator.js');

test('prioritizeBatchIndices orders current playback batch first, then forward, then earlier', () => {
  const segs = Array.from({ length: 10 }, (_, i) => ({
    id: i,
    startMs: i * 5000,
    endMs: (i + 1) * 5000,
    en: `Line ${i}`,
    ru: ''
  }));
  const batches = translator.buildBatches(segs, 3); // [0..2], [3..5], [6..8], [9..9]
  assert.equal(batches.length, 4);

  // Playback at 22s -> falls inside segment 4 -> batch 1
  const order = translator.prioritizeBatchIndices(segs, batches, 22000);
  assert.deepEqual(order, [1, 2, 3, 0]);
});

test('extractGeminiJson ignores thinking parts and parses JSON safely', () => {
  const resp = {
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: 'Let me think about translating these subtitles...' },
            { text: '```json\n{"items":[{"id":0,"en":"Hello!","ru":"Привет!"}]}\n```' }
          ]
        }
      }
    ]
  };
  const parsed = translator.extractGeminiJson(resp);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].ru, 'Привет!');
});

test('buildGeminiPayload attaches prevContext with Russian and nextContext lookahead', () => {
  const segs = [
    { id: 0, en: 'First line', ru: 'Первая строка' },
    { id: 1, en: 'Second line', ru: '' },
    { id: 2, en: 'Third line', ru: '' }
  ];
  const payload = translator.buildGeminiPayload(segs, 1, 2, {
    style: 'tech',
    videoTitle: 'GPU Intro',
    channelName: 'TechLab',
    customPrompt: 'Use informal tone'
  });

  const userMsg = JSON.parse(payload.contents[0].parts[0].text.split('\n\n')[1]);
  assert.equal(userMsg.prevContext.length, 1);
  assert.equal(userMsg.prevContext[0].ru, 'Первая строка');
  assert.equal(userMsg.items.length, 1);
  assert.equal(userMsg.items[0].id, 1);
  assert.equal(userMsg.nextContext.length, 1);
  assert.equal(userMsg.nextContext[0].id, 2);
  assert.ok(payload.systemInstruction.parts[0].text.includes('GPU Intro'));
  assert.ok(payload.systemInstruction.parts[0].text.includes('Use informal tone'));

  const lyricsInstr = translator.buildSystemInstruction({ style: 'lyrics' });
  const rhymeInstr = translator.buildSystemInstruction({ style: 'lyrics_rhyme' });
  assert.ok(lyricsInstr.includes('песен'));
  assert.ok(rhymeInstr.includes('рифм'));
  assert.ok(lyricsInstr.includes('привязку 1-к-1'));
  assert.ok(lyricsInstr.includes('НИКОГДА не переноси слова'));
  assert.ok(lyricsInstr.includes('восстанавливай знаки препинания'));
  assert.ok(lyricsInstr.includes('слова-паразиты'));
});

test('translateBatchWithGemini handles schema fallback and retries 429', async () => {
  const segs = [
    { id: 0, startMs: 0, endMs: 2000, en: 'hello world', ru: '' }
  ];
  let callCount = 0;
  const mockFetch = async (url, opts) => {
    callCount += 1;
    assert.equal(opts.headers['x-goog-api-key'], 'test-key');
    assert.ok(url.includes('gemini-3.8-flash:generateContent'));

    const body = JSON.parse(opts.body);
    if (callCount === 1) {
      assert.ok(body.generationConfig.responseSchema);
      return {
        ok: false,
        status: 400,
        headers: new Headers(),
        text: async () => JSON.stringify({ error: { message: 'Unsupported responseSchema field' } })
      };
    }
    assert.equal(body.generationConfig.responseSchema, undefined);
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: '{"items":[{"id":0,"en":"Hello, world!","ru":"Привет, мир!"}]}' }]
            }
          }
        ]
      })
    };
  };

  const out = await translator.translateBatchWithGemini(
    segs,
    0,
    1,
    { apiKey: 'test-key', model: 'models/gemini-3.8-flash' },
    mockFetch
  );
  assert.equal(callCount, 2);
  assert.equal(out[0].en, 'Hello, world!');
  assert.equal(out[0].ru, 'Привет, мир!');
});

test('translateBatchWithGemini auto-falls back when configured model returns 404', async () => {
  const segs = [{ id: 0, startMs: 0, endMs: 2000, en: 'Test line', ru: '' }];
  let fallbackChosen = null;
  const mockFetch = async (url) => {
    if (url.includes('missing-model:generateContent')) {
      return {
        ok: false,
        status: 404,
        headers: new Headers(),
        text: async () => JSON.stringify({ error: { message: 'Model not found' } })
      };
    }
    if (url.includes('/v1beta/models?pageSize=100')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: [
            { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] }
          ]
        })
      };
    }
    assert.ok(url.includes('gemini-2.5-flash:generateContent'));
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '{"items":[{"id":0,"en":"Test line","ru":"Тестовая строка"}]}' }] } }]
      })
    };
  };

  const out = await translator.translateBatchWithGemini(
    segs,
    0,
    1,
    {
      apiKey: 'test-key',
      model: 'missing-model',
      onModelFallback: (m) => { fallbackChosen = m; }
    },
    mockFetch
  );
  assert.equal(fallbackChosen, 'gemini-2.5-flash');
  assert.equal(out[0].ru, 'Тестовая строка');
});

test('buildBatches creates smaller fast initial batch around current playback time', () => {
  const segs = Array.from({ length: 40 }, (_, i) => ({
    id: i,
    startMs: i * 2000,
    endMs: (i + 1) * 2000,
    en: `Line ${i}`,
    ru: ''
  }));
  const batches = translator.buildBatches(segs, 24, { firstBatchSize: 10, fastFirstBatchAroundMs: 11000 });
  const order = translator.prioritizeBatchIndices(segs, batches, 11000);
  const firstBatch = batches[order[0]];
  assert.equal(firstBatch.endIdx - firstBatch.startIdx, 10);
  assert.equal(firstBatch.startIdx, 5);
});

test('translateBatchWithGemini auto-retries skipped IDs so repeated chorus lines are not left empty', async () => {
  const segs = [
    { id: 0, startMs: 0, endMs: 2000, en: 'Be humble, sit down', ru: '' },
    { id: 1, startMs: 2000, endMs: 4000, en: 'Be humble, sit down', ru: '' }
  ];
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    if (calls === 1) {
      // Model omits id:1 on first call
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"items":[{"id":0,"en":"Be humble, sit down","ru":"Будь скромнее, сядь"}]}' }] } }]
        })
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '{"items":[{"id":1,"en":"Be humble, sit down","ru":"Будь скромнее, присядь"}]}' }] } }]
      })
    };
  };

  const out = await translator.translateBatchWithGemini(segs, 0, 2, { apiKey: 'test-key' }, mockFetch);
  assert.equal(calls, 2);
  assert.equal(out[0].ru, 'Будь скромнее, сядь');
  assert.equal(out[1].ru, 'Будь скромнее, присядь');
});
