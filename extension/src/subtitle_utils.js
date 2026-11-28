(function (root) {
  'use strict';

  const ABBREV_RE = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|U\.S|U\.K|No|Vol|Fig|Inc|Ltd|approx)\.$/i;
  const SENTENCE_END_RE = /[.!?…]["')\]»]*$/;
  const INTERNAL_SENTENCE_BREAK_RE = /[.!?…]["')\]»]*\s+[A-ZА-ЯЁ]/;
  const CLAUSE_END_RE = /[,;:—–-]["')\]»]*$/;
  const CLAUSE_START_RE = /^(?:and|but|so|because|however|although|though|while|when|where|which|that|if|unless|since|until|or|yet|therefore)\b/i;
  const STRONG_CONJUNCTION_RE = /^(?:because|although|though|while|whereas|whenever|wherever|unless|until|since|however|therefore)\b/i;
  const DISCOURSE_START_RE = /^(?:obviously|actually|basically|honestly|literally|essentially|apparently|unfortunately|fortunately|meanwhile|however|furthermore|moreover|therefore|otherwise|instead|anyway|anyways|personally|specifically|especially|normally|usually|naturally|clearly|seriously|frankly|luckily|sadly|wait|listen|look)\b/i;
  const TRAILING_BOUND_WORD_RE = /(?:(?:^|\s)(?:is|are|was|were|am|be|been|being|have|has|had|do|does|did|will|would|shall|should|can|could|may|might|must|the|a|an|to|of|in|on|at|for|with|from|by|as|into|onto|about|over|under|between|through|without|against|during|before|after|around|that|this|these|those|which|who|whom|whose|and|but|or|nor|so|very|too|quite|rather|how|because|if|unless|while|although|though|since|until|not|my|your|his|her|its|our|their|i'm|you're|he's|she's|it's|we're|they're|isn't|aren't|wasn't|weren't|don't|doesn't|didn't|won't|wouldn't|can't|couldn't|shouldn't|there's|that's|what's|who's)|(?:^|\s)(?:and|but|or|so)\s+then)$/i;
  const PHRASAL_PARTICLE_RE = /^(?:up|down|off|away|back|over|out|into|onto|about|around)$/i;
  const PURE_SUBJECT_PRONOUN_RE = /^(?:i|he|she|we|they)$/i;
  const LONE_SUBJECT_PRONOUN_RE = /^(?:i|you|we|they|he|she|it)$/i;
  const SUBJECT_FOLLOWING_VERB_RE = /^(?:am|is|are|was|were|be|been|do|does|did|have|has|had|can|could|will|would|should|might|must|just|never|always|really|still|also|even|only|ever|don't|doesn't|didn't|can't|couldn't|won't|wouldn't|wasn't|weren't|went|got|had|did|think|thought|know|knew|remember|feel|felt|mean|brought|need|needs|want|wanted|like|love|loved|hate|saw|seen|say|says|said|told|look|looked|tried|started|used|took|gave|made)$/i;
  const OBJECT_CLAUSE_PREV_WORD_RE = /^(?:that|if|whether|when|where|why|how|what|who|which|think|thought|know|knew|believe|remember|said|told|asked|mean|like|because|since|while|although|though|for|with|about|from|into|everything|anything|nothing|something|someone|anyone|everyone|thing|things|way|ways|time|times|place|person|people|moment)$/i;
  const SPEAKER_MARKER_RE = /(?:^|\s)>>+/;
  const STAGE_EFFECT_WORDS = 'music(?:\\s+and\\s+singing)?|singing|applause|laughter|laughing|cheering|silence|sighs?|groans?|cough(?:ing)?|gasp(?:ing)?|screaming|intro|outro|instrumental|музыка|аплодисменты|смех';
  const BRACKETED_STAGE_ONLY_RE = new RegExp(`^[\\[(]\\s*(?:${STAGE_EFFECT_WORDS})\\s*[\\])]$`, 'i');
  const NOTE_STAGE_ONLY_RE = /^(?:music(?:\s+and\s+singing)?|singing|instrumental|музыка)$/i;
  const INLINE_STAGE_EFFECT_RE = new RegExp(`[\\[(]\\s*(?:${STAGE_EFFECT_WORDS})\\s*[\\])]`, 'gi');

  const HTML_ENTITIES = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&nbsp;': ' ',
    '&ndash;': '–',
    '&mdash;': '—',
    '&hellip;': '…'
  };

  function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str)
      .replace(/&(amp|lt|gt|quot|#39|apos|nbsp|ndash|mdash|hellip);/g, (m) => HTML_ENTITIES[m] || m)
      .replace(/&#(\d+);/g, (_, dec) => {
        const code = Number(dec);
        return Number.isFinite(code) ? String.fromCodePoint(code) : _;
      })
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : _;
      });
  }

  function cleanCaptionText(text) {
    if (!text) return '';
    const decoded = decodeHtmlEntities(text);
    const hadMusicNote = /[\u266A-\u266C]/.test(decoded);
    const trimmedDecoded = decoded.trim();
    if (BRACKETED_STAGE_ONLY_RE.test(trimmedDecoded)) {
      return '';
    }
    let cleaned = decoded
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/[\u266A-\u266C]+/g, ' ')
      .replace(INLINE_STAGE_EFFECT_RE, ' ')
      .replace(/(?:^|\s)>>+\s*/g, ' ')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

    if (!cleaned || BRACKETED_STAGE_ONLY_RE.test(cleaned) || (hadMusicNote && NOTE_STAGE_ONLY_RE.test(cleaned))) {
      return '';
    }
    return cleaned;
  }

  function splitMultiLineManualCue(startMs, endMs, rawText, speakerChange) {
    const lines = decodeHtmlEntities(rawText)
      .split(/\r?\n/)
      .map((l) => cleanCaptionText(l))
      .filter(Boolean);
    if (lines.length <= 1) {
      const single = lines[0] || cleanCaptionText(rawText);
      if (!single) return [];
      const cue = { startMs, endMs, text: single };
      if (speakerChange) cue.speakerChange = true;
      return [cue];
    }
    const joined = lines.join(' ');
    // Short wrapped single bar (e.g. 2-3 short lines <= 64 chars and <= 4s): keep unified,
    // otherwise split along author's explicit line breaks proportionally.
    if (joined.length <= 64 && endMs - startMs <= 4000) {
      const cue = { startMs, endMs, text: joined };
      if (speakerChange) cue.speakerChange = true;
      return [cue];
    }
    const totalChars = lines.reduce((acc, l) => acc + Math.max(1, l.length), 0);
    const spanMs = Math.max(lines.length * 250, endMs - startMs);
    const cues = [];
    let cursor = startMs;
    for (let i = 0; i < lines.length; i += 1) {
      const share = Math.max(1, lines[i].length) / totalChars;
      const nextEnd = i === lines.length - 1 ? Math.max(cursor + 250, endMs) : Math.max(cursor + 250, Math.round(cursor + spanMs * share));
      const cue = { startMs: cursor, endMs: nextEnd, text: lines[i], explicitLine: true };
      if (i === 0 && speakerChange) cue.speakerChange = true;
      cues.push(cue);
      cursor = nextEnd;
    }
    return cues;
  }

  /**
   * Parse YouTube timedtext JSON3 payload into normalized raw cues.
   * @param {string|object} jsonOrText
   * @returns {Array<{startMs: number, endMs: number, text: string}>}
   */
  function findNextSpokenOffset(segs, fromIndex) {
    for (let j = fromIndex; j < segs.length; j += 1) {
      const s = segs[j];
      if (!s || typeof s.utf8 !== 'string') continue;
      if (!cleanCaptionText(s.utf8)) continue;
      if (typeof s.tOffsetMs === 'number') {
        return s.tOffsetMs;
      }
      return null;
    }
    return null;
  }

  function normalizeAndClampCues(raw) {
    raw.sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < raw.length - 1; i += 1) {
      const nextStart = raw[i + 1].startMs;
      if (raw[i].endMs > nextStart) {
        raw[i].endMs = Math.max(raw[i].startMs + 150, nextStart);
      }
      if (typeof raw[i].speechEndMs === 'number' && raw[i].speechEndMs > nextStart) {
        raw[i].speechEndMs = Math.max(raw[i].startMs + 150, nextStart);
      }
    }
    return raw;
  }

  function extractJson3EventCues(ev) {
    if (!ev || !Array.isArray(ev.segs) || typeof ev.tStartMs !== 'number') {
      return [];
    }

    let lastOffset = 0;
    let hasWordOffsets = false;
    for (const seg of ev.segs) {
      if (!seg || !seg.utf8 || !seg.utf8.trim()) continue;
      if (typeof seg.tOffsetMs === 'number') {
        hasWordOffsets = true;
        if (seg.tOffsetMs > lastOffset) lastOffset = seg.tOffsetMs;
      }
    }

    const fallbackDur = Math.max(800, lastOffset + 650);
    const rawDur = typeof ev.dDurationMs === 'number' && ev.dDurationMs > 0 ? ev.dDurationMs : fallbackDur;
    const evEndMs = Math.round(ev.tStartMs + rawDur);

    const out = [];
    let chunkRaw = '';
    let chunkStartOffset = null;
    let chunkLastOffset = null;
    let chunkWords = [];
    let pendingSpeakerChange = false;

    const pushChunk = (text, forcedEndMs) => {
      const startOff = chunkStartOffset !== null ? chunkStartOffset : 0;
      const lastOff = chunkLastOffset !== null ? chunkLastOffset : startOff;
      const startMs = Math.max(0, Math.round(ev.tStartMs + startOff));
      const endMs = Math.max(startMs + 200, forcedEndMs !== null ? forcedEndMs : evEndMs);
      const cue = { startMs, endMs, text };
      if (hasWordOffsets) {
        // Track actual last spoken word end so rolling YouTube display durations do not hide real pauses.
        const spokenEnd = Math.round(ev.tStartMs + lastOff + 450);
        cue.speechEndMs = Math.max(startMs + 250, Math.min(endMs, spokenEnd));
        if (chunkWords.length > 0) {
          cue.words = chunkWords.slice();
        }
      }
      if (pendingSpeakerChange) {
        cue.speakerChange = true;
      }
      out.push(cue);
      chunkRaw = '';
      chunkStartOffset = null;
      chunkLastOffset = null;
      chunkWords = [];
      pendingSpeakerChange = false;
    };

    for (let i = 0; i < ev.segs.length; i += 1) {
      const seg = ev.segs[i];
      const piece = seg && typeof seg.utf8 === 'string' ? seg.utf8 : '';
      if (!piece) continue;

      const hasSpeakerMarker = SPEAKER_MARKER_RE.test(piece);
      const cleanPiece = cleanCaptionText(piece);
      const pieceSpoken = Boolean(cleanPiece);
      const hasOffset = typeof seg.tOffsetMs === 'number';

      if (hasSpeakerMarker && chunkStartOffset !== null) {
        const prevText = cleanCaptionText(chunkRaw);
        if (prevText.length >= 3) {
          const splitEnd = hasOffset ? Math.round(ev.tStartMs + seg.tOffsetMs) : null;
          pushChunk(prevText, splitEnd);
        }
      }
      if (hasSpeakerMarker) {
        pendingSpeakerChange = true;
      }

      if (pieceSpoken && hasWordOffsets && hasOffset && chunkStartOffset !== null && chunkLastOffset !== null) {
        const wordGap = seg.tOffsetMs - chunkLastOffset;
        const prevText = cleanCaptionText(chunkRaw);
        const clauseBreak =
          prevText.length >= 16 &&
          !isTrailingBoundWord(prevText) &&
          ((wordGap >= 420 && CLAUSE_END_RE.test(prevText)) ||
            (wordGap >= 220 && DISCOURSE_START_RE.test(cleanPiece)));
        if ((wordGap >= 800 && prevText.length >= 6) || clauseBreak) {
          pushChunk(prevText, Math.round(ev.tStartMs + seg.tOffsetMs));
        }
      }

      if (pieceSpoken) {
        const off = hasOffset ? seg.tOffsetMs : 0;
        if (chunkStartOffset === null) chunkStartOffset = off;
        if (chunkLastOffset === null || off >= chunkLastOffset) chunkLastOffset = off;
        const wStartMs = Math.max(0, Math.round(ev.tStartMs + off));
        const subWords = cleanPiece.split(/\s+/).filter(Boolean);
        if (hasWordOffsets) {
          const nextSegOff = findNextSpokenOffset(ev.segs, i + 1);
          const segSpanEnd = nextSegOff !== null && nextSegOff > off
            ? Math.round(ev.tStartMs + nextSegOff)
            : Math.min(evEndMs, wStartMs + Math.max(250, subWords.length * 220));
          const step = subWords.length > 1 ? Math.max(80, Math.floor((segSpanEnd - wStartMs) / subWords.length)) : 0;
          for (let wIdx = 0; wIdx < subWords.length; wIdx += 1) {
            chunkWords.push({
              startMs: wStartMs + wIdx * step,
              text: subWords[wIdx]
            });
          }
        }
      }

      chunkRaw += piece;

      if (hasWordOffsets && chunkStartOffset !== null) {
        const chunkText = cleanCaptionText(chunkRaw);
        const sentenceSplit =
          chunkText.length >= 3 && !/\b\d+\.$/.test(chunkText) && endsSentence(chunkText);
        const commaClauseSplit =
          chunkText.length >= 18 && !/\d,$/.test(chunkText) && CLAUSE_END_RE.test(chunkText);
        if (sentenceSplit || commaClauseSplit) {
          const nextOff = findNextSpokenOffset(ev.segs, i + 1);
          if (nextOff !== null && nextOff > chunkStartOffset) {
            pushChunk(chunkText, Math.round(ev.tStartMs + nextOff));
          }
        }
      }
    }

    const finalText = cleanCaptionText(chunkRaw);
    if (finalText) {
      if (!hasWordOffsets && /\r?\n/.test(chunkRaw)) {
        const startOff = chunkStartOffset !== null ? chunkStartOffset : 0;
        const startMs = Math.max(0, Math.round(ev.tStartMs + startOff));
        const endMs = Math.max(startMs + 200, evEndMs);
        for (const subCue of splitMultiLineManualCue(startMs, endMs, chunkRaw, pendingSpeakerChange)) {
          out.push(subCue);
        }
        chunkRaw = '';
        pendingSpeakerChange = false;
      } else {
        pushChunk(finalText, null);
      }
    }

    return out;
  }

  function parseYouTubeJson3(jsonOrText) {
    let data = jsonOrText;
    if (typeof jsonOrText === 'string') {
      const trimmed = jsonOrText.trim();
      if (!trimmed) return [];
      data = JSON.parse(trimmed);
    }
    if (!data || !Array.isArray(data.events)) {
      return [];
    }

    const raw = [];
    for (let i = 0; i < data.events.length; i += 1) {
      const cues = extractJson3EventCues(data.events[i]);
      for (const cue of cues) {
        raw.push(cue);
      }
    }

    return normalizeAndClampCues(raw);
  }

  function parseSrv3Segments(innerHtml) {
    const sTagRe = /<s\b([^>]*)>([\s\S]*?)<\/s>/gi;
    const segs = [];
    let m;
    while ((m = sTagRe.exec(innerHtml)) !== null) {
      const text = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ''));
      if (!text) continue;
      const tMatch = m[1].match(/\bt="(\d+)"/i);
      const seg = { utf8: text };
      if (tMatch) seg.tOffsetMs = parseInt(tMatch[1], 10);
      segs.push(seg);
    }
    return segs;
  }

  /**
   * Parse YouTube timedtext XML (classic <text> or srv3 <p>) as fallback.
   * @param {string} xmlText
   * @returns {Array<{startMs: number, endMs: number, text: string}>}
   */
  function parseYouTubeXml(xmlText) {
    if (!xmlText || typeof xmlText !== 'string') return [];
    const raw = [];

    // Format 1: <text start="1.23" dur="2.45">...</text>
    const textTagRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let match;
    while ((match = textTagRe.exec(xmlText)) !== null) {
      const attrs = match[1];
      const inner = match[2].replace(/<[^>]+>/g, ' ');
      const text = cleanCaptionText(inner);
      if (!text) continue;

      const startMatch = attrs.match(/\bstart="([^"]+)"/i);
      const durMatch = attrs.match(/\bdur="([^"]+)"/i);
      const startSec = startMatch ? parseFloat(startMatch[1]) : NaN;
      if (!Number.isFinite(startSec)) continue;
      const durSec = durMatch ? parseFloat(durMatch[1]) : 2.5;
      const startMs = Math.max(0, Math.round(startSec * 1000));
      const endMs = Math.max(startMs + 250, Math.round((startSec + (Number.isFinite(durSec) && durSec > 0 ? durSec : 2.5)) * 1000));
      raw.push({ startMs, endMs, text });
    }

    if (raw.length === 0) {
      // Format 2 (srv3): <p t="1230" d="2450">...</p>
      const pTagRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
      while ((match = pTagRe.exec(xmlText)) !== null) {
        const attrs = match[1];
        const tMatch = attrs.match(/\bt="(\d+)"/i);
        const dMatch = attrs.match(/\bd="(\d+)"/i);
        if (!tMatch) continue;
        const startMs = parseInt(tMatch[1], 10);
        const durMs = dMatch ? parseInt(dMatch[1], 10) : 2500;
        const rawDur = durMs > 0 ? durMs : 2500;

        const segs = parseSrv3Segments(match[2]);
        if (segs.length > 0 && segs.some((s) => typeof s.tOffsetMs === 'number')) {
          for (const cue of extractJson3EventCues({ tStartMs: startMs, dDurationMs: rawDur, segs })) {
            raw.push(cue);
          }
          continue;
        }

        const inner = match[2].replace(/<[^>]+>/g, ' ');
        const text = cleanCaptionText(inner);
        if (!text) continue;
        const endMs = Math.max(startMs + 250, startMs + rawDur);
        raw.push({ startMs, endMs, text });
      }
    }

    return normalizeAndClampCues(raw);
  }

  function normalizeWord(w) {
    return w.toLowerCase().replace(/^[^a-z0-9а-яё']+|[^a-z0-9а-яё']+$/gi, '');
  }

  function countWordOverlap(prevText, nextText) {
    const prevWords = prevText.trim().split(/\s+/).filter(Boolean);
    const nextWords = nextText.trim().split(/\s+/).filter(Boolean);
    if (prevWords.length === 0 || nextWords.length === 0) return 0;

    const maxOverlap = Math.min(12, prevWords.length, nextWords.length);
    for (let k = maxOverlap; k >= 2; k -= 1) {
      let matched = true;
      for (let i = 0; i < k; i += 1) {
        if (normalizeWord(prevWords[prevWords.length - k + i]) !== normalizeWord(nextWords[i])) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return k;
      }
    }

    if (
      nextWords.length === 1 &&
      prevWords.length >= 1 &&
      normalizeWord(prevWords[prevWords.length - 1]) === normalizeWord(nextWords[0])
    ) {
      return 1;
    }
    return 0;
  }

  /**
   * Remove rolling ASR duplicate overlap between end of prevText and start of nextText.
   */
  function trimWordOverlap(prevText, nextText) {
    const k = countWordOverlap(prevText, nextText);
    if (k === 0) return nextText.trim();
    const nextWords = nextText.trim().split(/\s+/).filter(Boolean);
    return nextWords.slice(k).join(' ').trim();
  }

  function isTrailingBoundWord(text) {
    if (!text) return false;
    return TRAILING_BOUND_WORD_RE.test(text.trim());
  }

  function endsSentence(text) {
    if (!text) return false;
    if (!SENTENCE_END_RE.test(text)) return false;
    return !ABBREV_RE.test(text);
  }

  function hasInternalSentenceEnd(text) {
    if (!text) return false;
    const m = INTERNAL_SENTENCE_BREAK_RE.exec(text);
    if (!m) return false;
    const prefix = text.slice(0, m.index + 1);
    return !ABBREV_RE.test(prefix);
  }

  /**
   * Merge fragmented captions/ASR chunks into complete clauses & sentences
   * while preserving accurate time synchronization.
   *
   * @param {Array<{startMs: number, endMs: number, text: string}>} rawCues
   * @param {object} [options]
   * @returns {Array<{id: number, startMs: number, endMs: number, en: string, ru: string}>}
   */
  function isSubjectPronounBeforeVerb(atoms, idx) {
    if (idx < 0 || idx + 1 >= atoms.length) return false;
    const prevRaw = atoms[idx].text.trim();
    if (/[,.;:!?…]$/.test(prevRaw)) return false;
    const prevClean = normalizeWord(prevRaw);
    if (!LONE_SUBJECT_PRONOUN_RE.test(prevClean)) return false;
    const nextFirst = normalizeWord(atoms[idx + 1].text.split(/\s+/)[0] || '');
    if (PURE_SUBJECT_PRONOUN_RE.test(prevClean) && !/^(?:and|but|or|so|because|right|though)$/i.test(nextFirst)) {
      return true;
    }
    return SUBJECT_FOLLOWING_VERB_RE.test(nextFirst);
  }

  function isNewClauseSubjectStart(atoms, idx) {
    if (idx <= 0 || idx + 1 >= atoms.length) return false;
    const nextWord = normalizeWord(atoms[idx].text);
    if (!LONE_SUBJECT_PRONOUN_RE.test(nextWord) && nextWord !== 'there') return false;
    const afterNext = normalizeWord(atoms[idx + 1].text.split(/\s+/)[0] || '');
    if (!SUBJECT_FOLLOWING_VERB_RE.test(afterNext)) return false;
    const prevLast = normalizeWord(atoms[idx - 1].text.split(/\s+/).pop() || '');
    return !OBJECT_CLAUSE_PREV_WORD_RE.test(prevLast) && !TRAILING_BOUND_WORD_RE.test(atoms[idx - 1].text);
  }

  function isQuestionClauseStarter(atoms, idx) {
    if (idx < 0 || idx + 1 >= atoms.length) return false;
    const w0 = normalizeWord(atoms[idx].text);
    const w1 = normalizeWord(atoms[idx + 1].text.split(/\s+/)[0] || '');
    return (
      ((w0 === 'is' || w0 === 'are' || w0 === 'was' || w0 === 'were' || w0 === 'does' || w0 === 'do' || w0 === 'did') &&
        (w1 === 'that' || w1 === 'this' || w1 === 'it' || w1 === 'he' || w1 === 'she' || w1 === 'there' || w1 === 'how')) ||
      ((w0 === 'what' || w0 === 'how' || w0 === 'why' || w0 === 'wherever' || w0 === 'anywhere') &&
        (w1 === 'i' || w1 === 'you' || w1 === 'we' || w1 === 'they' || w1 === 'it' || w1 === 'he' || w1 === 'she' || w1 === 'is' || w1 === 'am'))
    );
  }

  function scoreSplitBoundary(atoms, endIdx, chars, dur, blockLen, opts) {
    const prev = atoms[endIdx];
    const next = atoms[endIdx + 1];
    const gap = next.startMs - prev.endMs;
    const prevTail = prev.text.trim();
    const nextFirstRaw = next.text.trim().split(/\s+/)[0] || '';
    const nextClean = normalizeWord(nextFirstRaw);

    let remChars = 0;
    for (let k = endIdx + 1; k < blockLen; k += 1) {
      remChars += (remChars > 0 ? 1 : 0) + atoms[k].text.length;
      if (remChars >= 24) break;
    }

    let score = -140; // Split cost so intact clauses stay unified
    if (chars > opts.maxChars || dur > opts.maxDurationMs) {
      score -= 260;
    }

    if (CLAUSE_END_RE.test(prevTail) && !/\d,$/.test(prevTail)) {
      if (chars >= 22 && remChars >= 16) {
        score += 480;
      } else if (chars >= 16 && remChars >= 14) {
        score += 240;
      }
    }

    if (gap >= opts.softGapMs) {
      if (chars >= 18 && remChars >= 14) {
        score += 320;
      } else if (chars >= 12 && remChars >= 10) {
        score += 110;
      }
    }
    if (chars >= 12 && (DISCOURSE_START_RE.test(nextFirstRaw) || /^(?:yeah|yes|no|well|okay|ok)$/i.test(nextClean))) {
      score += 280;
    }
    if (chars >= 12 && isQuestionClauseStarter(atoms, endIdx + 1)) {
      score += 240;
    }
    if (chars >= 14 && STRONG_CONJUNCTION_RE.test(nextClean)) {
      score += 210;
    } else if (CLAUSE_START_RE.test(nextClean) && nextClean !== 'that') {
      score += chars >= 28 ? 160 : (chars >= 16 ? 80 : 0);
    }
    if (chars >= 12 && isNewClauseSubjectStart(atoms, endIdx + 1)) {
      score += 150;
    }
    if (chars >= 36 && chars <= opts.maxChars) {
      score += 40;
    }

    if (isTrailingBoundWord(prevTail)) {
      score -= 500;
    }
    if (isSubjectPronounBeforeVerb(atoms, endIdx)) {
      score -= 440;
    }
    if (PHRASAL_PARTICLE_RE.test(nextClean)) {
      score -= 400;
    }
    if (chars < 12 && !endsSentence(prevTail)) {
      score -= 360;
    } else if (chars < 18 && !CLAUSE_END_RE.test(prevTail) && gap < opts.softGapMs) {
      score -= 260;
    }
    if (remChars > 0 && remChars < 14) {
      score -= 320;
    }

    return score;
  }

  function hasCleanInternalBlockBreak(atoms) {
    let leftChars = 0;
    let totalChars = 0;
    for (let k = 0; k < atoms.length; k += 1) {
      totalChars += (k > 0 ? 1 : 0) + atoms[k].text.length;
    }
    for (let k = 0; k < atoms.length - 1; k += 1) {
      leftChars += (k > 0 ? 1 : 0) + atoms[k].text.length;
      const rightChars = totalChars - leftChars - 1;
      const prevTail = atoms[k].text.trim();
      const nextRaw = atoms[k + 1].text.trim().split(/\s+/)[0] || '';
      if (leftChars >= 30 && rightChars >= 18 && CLAUSE_END_RE.test(prevTail) && !/\d,$/.test(prevTail) && !isTrailingBoundWord(prevTail)) {
        return true;
      }
      if (leftChars >= 18 && rightChars >= 18 && DISCOURSE_START_RE.test(nextRaw) && !isTrailingBoundWord(prevTail)) {
        return true;
      }
    }
    return false;
  }

  function splitAtomBlockIntoSegments(atoms, opts) {
    const n = atoms.length;
    if (n === 0) return [];

    const bestScore = new Array(n + 1).fill(-Infinity);
    const nextIdx = new Array(n + 1).fill(n);
    bestScore[n] = 0;
    const allowWholeSpan = !hasCleanInternalBlockBreak(atoms);

    for (let i = n - 1; i >= 0; i -= 1) {
      let chars = 0;
      const segStartMs = atoms[i].startMs;
      let maxPrevEnd = segStartMs + 250;

      for (let j = i; j < n; j += 1) {
        chars += (j > i ? 1 : 0) + atoms[j].text.length;
        maxPrevEnd = Math.max(maxPrevEnd, atoms[j].endMs);
        const dur = maxPrevEnd - segStartMs;

        if (j > i && (chars > opts.maxChars + 22 || dur > opts.maxDurationMs + 900)) {
          break;
        }

        if (j === n - 1) {
          let endBonus = -120;
          if (chars <= opts.maxChars && dur <= opts.maxDurationMs) {
            endBonus = allowWholeSpan || i > 0 ? 220 : 120;
          } else if (chars <= opts.maxChars + 14 && dur <= opts.maxDurationMs + 700) {
            endBonus = 80;
          }
          const cand = endBonus + bestScore[n];
          if (cand > bestScore[i]) {
            bestScore[i] = cand;
            nextIdx[i] = n;
          }
        } else {
          const bScore = scoreSplitBoundary(atoms, j, chars, dur, n, opts);
          const cand = bScore + bestScore[j + 1];
          if (cand > bestScore[i]) {
            bestScore[i] = cand;
            nextIdx[i] = j + 1;
          }
        }
      }
    }

    const out = [];
    let pos = 0;
    while (pos < n) {
      const endPos = Math.max(pos + 1, nextIdx[pos]);
      const slice = atoms.slice(pos, endPos);
      const startMs = slice[0].startMs;
      const last = slice[slice.length - 1];
      out.push({
        startMs,
        endMs: Math.max(startMs + 350, last.endMs),
        text: slice.map((a) => a.text).join(' ')
      });
      pos = endPos;
    }
    return out;
  }

  function mergeCuesIntoSentences(rawCues, options) {
    const opts = Object.assign(
      {
        maxChars: 76,
        softBreakChars: 39,
        maxDurationMs: 3700,
        gapBreakMs: 650,
        softGapMs: 300,
        isAutoGenerated: true
      },
      options || {}
    );

    if (!Array.isArray(rawCues) || rawCues.length === 0) {
      return [];
    }

    const sorted = rawCues
      .map((c) => {
        const startMs = Math.max(0, Math.round(Number(c.startMs) || 0));
        const endMs = Math.max(0, Math.round(Number(c.endMs) || 0));
        const rawSpeechEnd = typeof c.speechEndMs === 'number' ? Math.round(c.speechEndMs) : null;
        return {
          startMs,
          endMs,
          speechEndMs: rawSpeechEnd !== null ? Math.max(startMs + 250, rawSpeechEnd) : null,
          speakerChange: Boolean(c.speakerChange),
          words: Array.isArray(c.words) ? c.words : null,
          text: cleanCaptionText(c.text)
        };
      })
      .filter((c) => c.text.length > 0)
      .sort((a, b) => a.startMs - b.startMs);

    if (sorted.length === 0) return [];

    // Deduplicate rolling ASR overlaps while keeping per-word timestamps aligned
    const dedupAtoms = [];
    let prevCueText = '';
    let prevCueRawEndMs = 0;
    let prevCueSpeechEndMs = 0;

    for (let i = 0; i < sorted.length; i += 1) {
      const cue = sorted[i];
      const rawGap = i > 0 ? cue.startMs - prevCueRawEndMs : Infinity;
      const overlapCount = i > 0 && opts.isAutoGenerated && rawGap < 450
        ? countWordOverlap(prevCueText, cue.text)
        : 0;

      const cueWords = cue.text.split(/\s+/).filter(Boolean);
      const keptWords = overlapCount > 0 ? cueWords.slice(overlapCount) : cueWords;
      const cueEndCap = cue.speechEndMs !== null
        ? Math.min(cue.endMs, cue.speechEndMs)
        : cue.endMs;

      if (keptWords.length === 0) {
        if (dedupAtoms.length > 0) {
          const lastAtom = dedupAtoms[dedupAtoms.length - 1];
          lastAtom.endMs = Math.max(lastAtom.endMs, cueEndCap);
        }
        prevCueText = cue.text;
        prevCueRawEndMs = Math.max(prevCueRawEndMs, cue.endMs);
        prevCueSpeechEndMs = Math.max(prevCueSpeechEndMs, cue.speechEndMs !== null ? cue.speechEndMs : cue.endMs);
        continue;
      }

      if (cue.words && cue.words.length === cueWords.length) {
        const sliced = overlapCount > 0 ? cue.words.slice(overlapCount) : cue.words;
        for (let k = 0; k < sliced.length; k += 1) {
          const wStart = overlapCount > 0 && k === 0
            ? Math.max(sliced[k].startMs, Math.min(Math.max(sliced[k].startMs, cueEndCap - 250), prevCueSpeechEndMs))
            : sliced[k].startMs;
          const nextWStart = k + 1 < sliced.length ? sliced[k + 1].startMs : cueEndCap;
          const estWordEnd = wStart + Math.max(240, Math.min(500, sliced[k].text.length * 50 + 140));
          const wEnd = k + 1 < sliced.length && nextWStart - wStart > 520
            ? Math.min(nextWStart, estWordEnd)
            : Math.max(wStart + 120, Math.min(cueEndCap, nextWStart));
          dedupAtoms.push({
            startMs: wStart,
            endMs: wEnd,
            text: sliced[k].text,
            cueIdx: i,
            speakerChange: k === 0 && cue.speakerChange
          });
        }
      } else {
        const keptText = keptWords.join(' ');
        const effStart = overlapCount > 0
          ? Math.max(cue.startMs, Math.min(Math.max(cue.startMs, cue.endMs - 250), prevCueSpeechEndMs))
          : cue.startMs;
        dedupAtoms.push({
          startMs: effStart,
          endMs: Math.max(effStart + 300, cueEndCap),
          text: keptText,
          cueIdx: i,
          speakerChange: cue.speakerChange
        });
      }

      prevCueText = cue.text;
      prevCueRawEndMs = cue.endMs;
      prevCueSpeechEndMs = cue.speechEndMs !== null ? cue.speechEndMs : cue.endMs;
    }

    // Split flat atoms into continuous blocks on hard boundaries (sentences, speaker markers, long pauses)
    const blocks = [];
    let currentBlock = [];
    let blockChars = 0;

    // Whisper segments are already whole lyric lines/phrases: keep their boundaries as the
    // primary split points and never break inside a line just because a sung note is long.
    const respectCues = Boolean(opts.respectCueBoundaries);
    const cueChars = new Map();
    if (respectCues) {
      for (const a of dedupAtoms) {
        const prevLen = cueChars.get(a.cueIdx);
        cueChars.set(a.cueIdx, prevLen === undefined ? a.text.length : prevLen + 1 + a.text.length);
      }
    }

    for (let i = 0; i < dedupAtoms.length; i += 1) {
      const atom = dedupAtoms[i];
      if (currentBlock.length > 0) {
        const prev = currentBlock[currentBlock.length - 1];
        const gap = atom.startMs - prev.endMs;
        const prevText = prev.text.trim();
        const endsCleanSentence =
          endsSentence(prevText) &&
          blockChars >= 3 &&
          !/\b\d+\.$/.test(prevText) &&
          !/^(?:[A-Za-z]\.){2,}$/.test(prevText);
        const hasInternalSent = prev.text.length >= 12 && hasInternalSentenceEnd(prev.text);
        const capitalizedStarterAfterClause =
          blockChars >= 8 &&
          CLAUSE_END_RE.test(prevText) &&
          /^(?:So|And|But|Well|Now|Okay|Yeah|Wait|Look)\b/.test(atom.text.trim());

        let shouldBreak;
        if (respectCues) {
          if (atom.cueIdx !== prev.cueIdx) {
            const nextCueChars = cueChars.get(atom.cueIdx) || atom.text.length;
            const glueShortLine =
              !atom.speakerChange &&
              !endsCleanSentence &&
              blockChars < 16 &&
              gap < 400 &&
              blockChars + 1 + nextCueChars <= opts.softBreakChars + 12;
            shouldBreak = !glueShortLine;
          } else {
            shouldBreak = atom.speakerChange || endsCleanSentence || hasInternalSent;
          }
        } else {
          const prevBoundPause =
            (isTrailingBoundWord(prevText) || PURE_SUBJECT_PRONOUN_RE.test(normalizeWord(prevText))) &&
            gap < 1050;
          shouldBreak =
            atom.speakerChange ||
            endsCleanSentence ||
            hasInternalSent ||
            (gap >= opts.gapBreakMs && !prevBoundPause) ||
            capitalizedStarterAfterClause;
        }

        if (shouldBreak) {
          blocks.push(currentBlock);
          currentBlock = [];
          blockChars = 0;
        }
      }

      currentBlock.push(atom);
      blockChars += (currentBlock.length > 1 ? 1 : 0) + atom.text.length;
    }
    if (currentBlock.length > 0) {
      blocks.push(currentBlock);
    }

    const segments = [];
    for (const block of blocks) {
      if (respectCues) {
        const text = block.map((a) => a.text).join(' ');
        const blockStart = block[0].startMs;
        const blockEnd = Math.max(...block.map((a) => a.endMs));
        if (text.length <= opts.maxChars && blockEnd - blockStart <= opts.maxDurationMs) {
          segments.push({ startMs: blockStart, endMs: Math.max(blockStart + 350, blockEnd), text });
          continue;
        }
      }
      for (const seg of splitAtomBlockIntoSegments(block, opts)) {
        segments.push(seg);
      }
    }

    // Ensure clean monotonic non-overlapping bounds and readable minimum duration
    const result = [];
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const nextStart = i < segments.length - 1 ? segments[i + 1].startMs : Infinity;
      const prevEnd = i > 0 ? result[i - 1].endMs : 0;
      const startMs = Math.max(prevEnd, seg.startMs);
      const minReadableDur = Math.max(1150, Math.min(2000, seg.text.length * 38));
      let endMs = Math.max(startMs + 400, seg.endMs);

      if (endMs - startMs < minReadableDur && nextStart > endMs) {
        endMs = Math.min(nextStart, Math.max(endMs + 250, startMs + minReadableDur));
      } else if (nextStart - endMs > 300 && endMs - startMs < 2400) {
        endMs = Math.min(nextStart, endMs + 250);
      }

      // Stitch tiny micro-gaps (<= 260ms) so the subtitle box doesn't flicker between consecutive bars
      if (
        nextStart < Infinity &&
        nextStart > endMs &&
        nextStart - endMs <= 260 &&
        nextStart - startMs <= opts.maxDurationMs + 800
      ) {
        endMs = nextStart;
      }

      if (endMs > nextStart) {
        endMs = Math.max(startMs + 150, nextStart);
      }

      result.push({
        id: i,
        startMs,
        endMs,
        en: seg.text,
        ru: ''
      });
    }

    return result;
  }

  /**
   * Binary search for the active segment at timeMs.
   * @param {Array<{startMs: number, endMs: number}>} segments
   * @param {number} timeMs
   * @returns {number} index or -1
   */
  function findActiveCueIndex(segments, timeMs) {
    if (!Array.isArray(segments) || segments.length === 0) return -1;
    let lo = 0;
    let hi = segments.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cue = segments[mid];
      if (timeMs < cue.startMs) {
        hi = mid - 1;
      } else if (timeMs >= cue.endMs) {
        lo = mid + 1;
      } else {
        return mid;
      }
    }
    return -1;
  }

  /**
   * Select the best English caption track from YouTube playerResponse captionTracks.
   */
  function selectBestEnglishTrack(captionTracks) {
    if (!Array.isArray(captionTracks) || captionTracks.length === 0) {
      return null;
    }

    const isEnglish = (t) => {
      const code = String(t && t.languageCode || '').toLowerCase();
      return code === 'en' || code.startsWith('en-') || code.startsWith('en_');
    };

    const isAuto = (t) => {
      if (!t) return false;
      if (t.kind === 'asr') return true;
      return typeof t.vssId === 'string' && t.vssId.startsWith('a.');
    };

    const englishTracks = captionTracks.filter(isEnglish);
    if (englishTracks.length === 0) return null;

    // Score tracks: manual exact 'en' > manual 'en-*' > auto exact 'en' > auto 'en-*'
    englishTracks.sort((a, b) => {
      const score = (t) => {
        const autoPenalty = isAuto(t) ? 10 : 0;
        const code = String(t.languageCode || '').toLowerCase();
        const regionPenalty = code === 'en' ? 0 : code === 'en-us' ? 1 : 2;
        return autoPenalty + regionPenalty;
      };
      return score(a) - score(b);
    });

    const chosen = englishTracks[0];
    return {
      track: chosen,
      isAuto: isAuto(chosen),
      languageCode: chosen.languageCode || 'en'
    };
  }

  function formatSrtTimestamp(ms) {
    const clamped = Math.max(0, Math.round(ms));
    const hours = Math.floor(clamped / 3600000);
    const minutes = Math.floor((clamped % 3600000) / 60000);
    const seconds = Math.floor((clamped % 60000) / 1000);
    const millis = clamped % 1000;
    const pad2 = (n) => String(n).padStart(2, '0');
    const pad3 = (n) => String(n).padStart(3, '0');
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${pad3(millis)}`;
  }

  function buildSrt(segments, mode) {
    if (!Array.isArray(segments) || segments.length === 0) return '';
    const subMode = mode || 'ru';
    const blocks = [];
    let seq = 1;
    for (const seg of segments) {
      let body = '';
      if (subMode === 'dual') {
        const ru = (seg.ru || '').trim();
        const en = (seg.en || '').trim();
        body = ru && en ? `${ru}\n${en}` : (ru || en);
      } else if (subMode === 'en') {
        body = (seg.en || '').trim();
      } else {
        body = (seg.ru || seg.en || '').trim();
      }
      if (!body) continue;
      blocks.push(`${seq}\n${formatSrtTimestamp(seg.startMs)} --> ${formatSrtTimestamp(seg.endMs)}\n${body}`);
      seq += 1;
    }
    return blocks.join('\n\n') + (blocks.length ? '\n' : '');
  }

  const MUSIC_NOISE_BRACKETS_RE = /\[[^\]]*\]|\([^)]*(?:official|music\s+video|lyric\s*video|visualizer|audio|hd|4k|hq|remaster(?:ed)?|explicit|clean|prod\.?|prd\.?|dir\.?|directed\s+by)[^)]*\)/gi;
  const MUSIC_TITLE_HINT_RE = /\b(?:official\s+(?:music\s+)?video|official\s+audio|lyric\s+video|visualizer|music\s+video|prod\.?\s+by|prd\.?\s+by|feat\.?|ft\.?)\b/i;
  const NON_MUSIC_TITLE_RE = /\b(?:podcast|episode|ep\.?\s*\d|tutorial|lecture|interview|review|gameplay|walkthrough|reaction|reacts)\b/i;
  const LRC_TIME_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

  function tokenizeAlphaNum(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/[^a-z0-9']+/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
  }

  function isLikelyMusicVideo(meta) {
    const m = meta || {};
    const title = String(m.title || '');
    const channel = String(m.channelName || '').toLowerCase();
    const category = String(m.category || '').toLowerCase();
    const dur = Number(m.durationSec) || 0;

    if (NON_MUSIC_TITLE_RE.test(title)) {
      return false;
    }
    if (category === 'music') {
      return true;
    }
    if (channel.endsWith('vevo') || channel.endsWith('- topic') || channel.includes('records')) {
      return true;
    }
    if (MUSIC_TITLE_HINT_RE.test(title)) {
      return true;
    }
    if (/\s[-–—]\s/.test(title) && (dur === 0 || (dur >= 55 && dur <= 500))) {
      return true;
    }
    if (m.rawCaptionPayload && (dur === 0 || dur <= 500)) {
      const musicTags = String(m.rawCaptionPayload).match(/[\u266A-\u266C]|\[music\]/gi);
      if (musicTags && musicTags.length >= 3) {
        return true;
      }
    }
    return false;
  }

  function parseArtistAndTrack(title, channelName) {
    const cleaned = String(title || '')
      .replace(MUSIC_NOISE_BRACKETS_RE, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

    let artist = '';
    let track = '';
    const parts = cleaned.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      artist = parts[0].trim();
      track = parts.slice(1).join(' - ').trim();
    } else {
      track = cleaned;
      artist = String(channelName || '')
        .replace(/(?:VEVO|\s*-\s*Topic|Official)$/i, '')
        .trim();
    }

    const coreTrack = track
      .replace(/\b(?:feat\.?|ft\.?|featuring)\b.*$/i, '')
      .replace(/^[-\s()[\]]+|[-\s()[\]]+$/g, '')
      .trim();
    const primaryArtist = artist.split(/\s*(?:,|&| x | and |\bfeat\.?|\bft\.?)\s*/i)[0].trim();

    const queries = [];
    for (const q of [
      `${artist} ${coreTrack}`.trim(),
      `${primaryArtist} ${coreTrack}`.trim(),
      cleaned
    ]) {
      if (q && q.length >= 3 && !queries.includes(q)) {
        queries.push(q);
      }
    }

    return {
      artist,
      track: coreTrack || track,
      queries
    };
  }

  function tokenOverlapRatio(needle, hay) {
    if (!needle.length) return 0;
    const set = new Set(hay);
    let hits = 0;
    for (const t of needle) {
      if (set.has(t)) hits += 1;
    }
    return hits / needle.length;
  }

  function selectBestLrclibCandidate(candidates, meta) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const m = meta || {};
    const durationSec = Number(m.durationSec) || 0;
    const { artist, track } = parseArtistAndTrack(m.title || '', m.channelName || '');
    const trackTokens = tokenizeAlphaNum(track);
    const artistTokens = tokenizeAlphaNum(artist || m.channelName || '');
    if (!trackTokens.length) return null;

    const wantVariant = /\b(?:remix|live|acoustic|sped\s+up|slowed)\b/i.test(String(m.title || ''));
    let best = null;
    let bestScore = -Infinity;

    for (const item of candidates) {
      if (!item || item.instrumental || !item.syncedLyrics) continue;
      const candTrack = String(item.trackName || '');
      const candArtist = String(item.artistName || '');
      const candTrackTokens = tokenizeAlphaNum(candTrack);
      const candAllTokens = tokenizeAlphaNum(`${candArtist} ${candTrack}`);

      const titleCov = Math.max(
        tokenOverlapRatio(trackTokens, candTrackTokens),
        tokenOverlapRatio(trackTokens, candAllTokens)
      );
      if (titleCov < 0.65) continue;

      const artistCov = artistTokens.length
        ? tokenOverlapRatio(artistTokens.slice(0, 2), candAllTokens)
        : 0.5;
      if (artistTokens.length && artistCov === 0) continue;

      const candIsVariant = /\b(?:remix|live|acoustic|sped\s+up|slowed|karaoke)\b/i.test(
        `${candTrack} ${item.albumName || ''}`
      );
      if (candIsVariant && !wantVariant) continue;

      const candDur = Number(item.duration) || 0;
      const durDiff = durationSec > 0 && candDur > 0 ? Math.abs(candDur - durationSec) : 12;
      if (durationSec > 0 && candDur > 0 && durDiff > 130) continue;

      let score = titleCov * 50 + artistCov * 30;
      if (durDiff <= 2.5) {
        score += 45 - durDiff * 4;
      } else if (durDiff <= 10) {
        score += 22 - durDiff;
      } else {
        score += Math.max(0, 12 - durDiff * 0.1);
      }

      if (score > bestScore) {
        bestScore = score;
        best = {
          id: item.id,
          artistName: candArtist,
          trackName: candTrack,
          duration: candDur,
          durationDiff: durationSec > 0 && candDur > 0 ? Math.abs(candDur - durationSec) : 0,
          syncedLyrics: String(item.syncedLyrics)
        };
      }
    }

    return best;
  }

  function parseLrcToCues(lrcText, totalDurationSec, offsetSec) {
    const shift = Number(offsetSec) || 0;
    const maxDur = Number(totalDurationSec) || 0;
    const entries = [];

    for (const rawLine of String(lrcText || '').split(/\r?\n/)) {
      LRC_TIME_RE.lastIndex = 0;
      const matches = [];
      let m;
      while ((m = LRC_TIME_RE.exec(rawLine)) !== null) {
        matches.push(m);
      }
      if (!matches.length) continue;

      const lyric = rawLine
        .replace(LRC_TIME_RE, '')
        .replace(/^[\u266A-\u266C\s]+|[\u266A-\u266C\s]+$/g, '')
        .trim();

      for (const hit of matches) {
        const mins = parseInt(hit[1], 10);
        const secs = parseInt(hit[2], 10);
        const fracRaw = hit[3] || '0';
        const divisor = fracRaw.length === 3 ? 1000 : fracRaw.length === 2 ? 100 : 10;
        const tsSec = mins * 60 + secs + parseInt(fracRaw, 10) / divisor + shift;
        entries.push({ tsSec, lyric });
      }
    }

    entries.sort((a, b) => a.tsSec - b.tsSec);
    if (!entries.length) return [];

    const cues = [];
    for (let i = 0; i < entries.length; i += 1) {
      const { tsSec, lyric } = entries[i];
      if (!lyric || tsSec < -0.5) continue;
      const startSec = Math.max(0, tsSec);
      let nextLyricSec = null;
      let nextBlankSec = null;
      for (let j = i + 1; j < entries.length; j += 1) {
        const cand = Math.max(0, entries[j].tsSec);
        if (cand <= startSec + 0.15) continue;
        if (entries[j].lyric) {
          nextLyricSec = cand;
          break;
        }
        if (nextBlankSec === null) {
          nextBlankSec = cand;
        }
      }

      const naturalDur = Math.max(2.2, Math.min(5.2, lyric.length * 0.085 + 1.0));
      let endSec = startSec + naturalDur;
      if (nextBlankSec !== null) {
        endSec = Math.max(startSec + Math.min(2.6, naturalDur), Math.min(endSec, nextBlankSec));
        if (nextLyricSec !== null) {
          endSec = Math.min(endSec, nextLyricSec);
        }
      } else if (nextLyricSec !== null) {
        endSec = Math.min(nextLyricSec, nextLyricSec - startSec <= 4.8 ? nextLyricSec : endSec);
      }
      if (maxDur > 0) {
        endSec = Math.min(maxDur, endSec);
      }
      endSec = Math.max(startSec + 0.35, endSec);

      cues.push({
        startMs: Math.round(startSec * 1000),
        endMs: Math.round(endSec * 1000),
        text: lyric
      });
    }
    return cues;
  }

  function buildAlignedLrclibCues(lrcMatch, refAutoCues, totalDurationSec) {
    if (!lrcMatch || !lrcMatch.syncedLyrics) return null;
    const durSec = Number(totalDurationSec) || 0;
    const baseLrc = parseLrcToCues(lrcMatch.syncedLyrics, 0, 0);
    if (baseLrc.length < 4) return null;

    if (Array.isArray(refAutoCues) && refAutoCues.length >= 4) {
      const lrcWords = [];
      for (const c of baseLrc) {
        const toks = tokenizeAlphaNum(c.text);
        if (!toks.length) continue;
        const span = Math.max(0.2, (c.endMs - c.startMs) / 1000);
        const step = span / toks.length;
        for (let k = 0; k < toks.length; k += 1) {
          lrcWords.push({ sec: c.startMs / 1000 + k * step, w: toks[k] });
        }
      }

      const refWords = [];
      for (const rc of refAutoCues) {
        if (Array.isArray(rc.words) && rc.words.length > 0) {
          for (const wObj of rc.words) {
            const clean = tokenizeAlphaNum(wObj.text)[0];
            if (clean) refWords.push({ sec: wObj.startMs / 1000, w: clean });
          }
        } else {
          const toks = tokenizeAlphaNum(rc.text);
          if (!toks.length) continue;
          const span = Math.max(0.2, (rc.endMs - rc.startMs) / 1000);
          const step = span / toks.length;
          for (let k = 0; k < toks.length; k += 1) {
            refWords.push({ sec: rc.startMs / 1000 + k * step, w: toks[k] });
          }
        }
      }

      const lrcNgrams = new Map();
      for (let i = 0; i < lrcWords.length - 2; i += 1) {
        const k = `${lrcWords[i].w}|${lrcWords[i + 1].w}|${lrcWords[i + 2].w}`;
        if (k.length < 9) continue;
        const arr = lrcNgrams.get(k) || [];
        arr.push(lrcWords[i].sec);
        lrcNgrams.set(k, arr);
      }

      const deltas = [];
      for (let i = 0; i < refWords.length - 2; i += 1) {
        const k = `${refWords[i].w}|${refWords[i + 1].w}|${refWords[i + 2].w}`;
        const hits = lrcNgrams.get(k);
        if (hits && hits.length === 1) {
          deltas.push(refWords[i].sec - hits[0]);
        }
      }

      if (deltas.length >= 3) {
        deltas.sort((a, b) => a - b);
        const med = deltas[Math.floor(deltas.length / 2)];
        const inliers = deltas.filter((d) => Math.abs(d - med) <= 1.8);
        if (inliers.length >= 3) {
          inliers.sort((a, b) => a - b);
          const rawOffset = inliers[Math.floor(inliers.length / 2)];
          const offsetSec = Math.abs(rawOffset) < 0.35 && lrcMatch.durationDiff <= 2.4 ? 0 : rawOffset;
          const aligned = parseLrcToCues(lrcMatch.syncedLyrics, durSec, offsetSec);
          if (!aligned.length) return null;

          // Trim any early album-only LRC ad-libs (e.g. "[00:06] You are appreciated" in Dear Mama)
          // when refAutoCues has completely different spoken intro dialogue at that timestamp.
          let songStartIdx = 0;
          for (let idx = 0; idx < Math.min(5, aligned.length); idx += 1) {
            const lrcCue = aligned[idx];
            const lrcToks = tokenizeAlphaNum(lrcCue.text);
            const overlappingRef = refAutoCues.filter(
              (rc) => rc.endMs > lrcCue.startMs - 1200 && rc.startMs < lrcCue.endMs + 1200
            );
            if (!overlappingRef.length) break;
            const refToks = tokenizeAlphaNum(overlappingRef.map((rc) => rc.text).join(' '));
            if (tokenOverlapRatio(lrcToks, refToks) >= 0.34) {
              songStartIdx = idx;
              break;
            }
            // Spoken dialogue overlaps this LRC ad-lib with zero shared words -> skip this LRC ad-lib
            if (refToks.length >= 4) {
              songStartIdx = idx + 1;
            }
          }

          const trimmedAligned = aligned.slice(songStartIdx);
          if (!trimmedAligned.length) return null;

          const firstStartMs = trimmedAligned[0].startMs;
          const lastEndMs = trimmedAligned[trimmedAligned.length - 1].endMs;
          const introCues = refAutoCues
            .filter((c) => c.startMs < firstStartMs - 350 && cleanCaptionText(c.text))
            .map((c) => ({
              startMs: c.startMs,
              endMs: Math.min(c.endMs, firstStartMs - 80),
              text: c.text
            }))
            .filter((c) => c.endMs > c.startMs + 200);
          const outroCues = refAutoCues.filter((c) => c.startMs >= lastEndMs + 1500 && cleanCaptionText(c.text));
          return introCues.concat(trimmedAligned, outroCues);
        }
      }
    }

    if (lrcMatch.durationDiff <= 2.4) {
      return parseLrcToCues(lrcMatch.syncedLyrics, durSec, 0);
    }
    return null;
  }

  const api = {
    decodeHtmlEntities,
    cleanCaptionText,
    parseYouTubeJson3,
    parseYouTubeXml,
    trimWordOverlap,
    mergeCuesIntoSentences,
    findActiveCueIndex,
    selectBestEnglishTrack,
    isLikelyMusicVideo,
    parseArtistAndTrack,
    selectBestLrclibCandidate,
    parseLrcToCues,
    buildAlignedLrclibCues,
    formatSrtTimestamp,
    buildSrt
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YTRuSubtitleUtils = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
