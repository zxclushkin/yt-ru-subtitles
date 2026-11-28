import json
import logging
import re
import statistics
import subprocess
import threading
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np

log = logging.getLogger("yt_ru_server")

MODELS_DIR = Path(__file__).resolve().parent / "models"
MODELS_DIR.mkdir(parents=True, exist_ok=True)

KIM_VOCAL_MODEL_PATH = MODELS_DIR / "Kim_Vocal_2.onnx"
KIM_VOCAL_URLS = (
    "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx",
    "https://huggingface.co/seanghay/uvr_models/resolve/main/Kim_Vocal_2.onnx",
)

NOISE_BRACKETS_RE = re.compile(
    r"\[[^\]]*\]|\([^)]*(?:official|music\s+video|lyric\s*video|visualizer|audio|hd|4k|hq|remaster(?:ed)?|explicit|clean|prod\.?|prd\.?|dir\.?|directed\s+by)[^)]*\)",
    re.IGNORECASE,
)
FEAT_RE = re.compile(r"\b(?:feat\.?|ft\.?|featuring)\b.*$", re.IGNORECASE)
MUSIC_TITLE_HINT_RE = re.compile(
    r"\b(?:official\s+(?:music\s+)?video|official\s+audio|lyric\s+video|visualizer|music\s+video|prod\.?\s+by|prd\.?\s+by|feat\.?|ft\.?)\b",
    re.IGNORECASE,
)
LRC_LINE_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]")
WORD_NORM_RE = re.compile(r"[^a-z0-9']+")


def normalize_tokens(text: str) -> List[str]:
    cleaned = WORD_NORM_RE.sub(" ", (text or "").lower())
    return [t for t in cleaned.split() if t]


def is_likely_music_video(
    title: str,
    channel_name: str = "",
    info: Optional[Dict[str, Any]] = None,
    duration_sec: float = 0.0,
) -> bool:
    info = info or {}
    cats = [str(c).lower() for c in (info.get("categories") or [])]
    if "music" in cats:
        return True
    if info.get("track") and info.get("artist"):
        return True
    ch = (channel_name or str(info.get("uploader") or info.get("channel") or "")).lower()
    if ch.endswith("vevo") or ch.endswith("- topic") or "records" in ch:
        return True
    if MUSIC_TITLE_HINT_RE.search(title or ""):
        return True
    if re.search(r"\s[-–—]\s", title or "") and 60 <= duration_sec <= 480:
        # Exclude obvious non-music formats
        if not re.search(r"\b(?:podcast|episode|ep\.?\s*\d|tutorial|lecture|interview|review|gameplay)\b", title or "", re.I):
            return True
    return False


def parse_artist_and_track(
    title: str,
    channel_name: str = "",
    info: Optional[Dict[str, Any]] = None,
) -> Tuple[str, str, List[str]]:
    info = info or {}
    meta_artist = str(info.get("artist") or "").strip()
    meta_track = str(info.get("track") or "").strip()

    cleaned_title = NOISE_BRACKETS_RE.sub(" ", title or "")
    cleaned_title = re.sub(r"\s{2,}", " ", cleaned_title).strip()

    artist = ""
    track = ""
    sep_match = re.split(r"\s+[-–—]\s+", cleaned_title, maxsplit=1)
    if len(sep_match) == 2:
        artist, track = sep_match[0].strip(), sep_match[1].strip()
    else:
        track = cleaned_title
        artist = re.sub(r"(?:VEVO|\s*-\s*Topic|Official)$", "", channel_name or str(info.get("uploader") or ""), flags=re.I).strip()

    if meta_artist and not artist:
        artist = meta_artist
    if meta_track and (not track or len(meta_track) >= 2):
        track = meta_track or track

    clean_track_core = FEAT_RE.sub("", track).strip(" -–—()[]")
    primary_artist = re.split(r"\s*(?:,|&| x | and |\bfeat\.?|\bft\.?)\s*", artist, flags=re.I)[0].strip()

    queries: List[str] = []
    for cand in (
        f"{artist} {clean_track_core}".strip(),
        f"{primary_artist} {clean_track_core}".strip(),
        f"{meta_artist} {meta_track}".strip(),
        cleaned_title,
    ):
        if cand and len(cand) >= 3 and cand not in queries:
            queries.append(cand)

    return artist, clean_track_core or track, queries


def _token_overlap_ratio(needle_tokens: List[str], hay_tokens: List[str]) -> float:
    if not needle_tokens:
        return 0.0
    hay_set = set(hay_tokens)
    hits = sum(1 for t in needle_tokens if t in hay_set)
    return hits / len(needle_tokens)


def search_lrclib(
    title: str,
    channel_name: str = "",
    duration_sec: float = 0.0,
    info: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """Query LRCLIB for studio-accurate synced or plain lyrics matching the track."""
    artist, track, queries = parse_artist_and_track(title, channel_name, info)
    track_tokens = normalize_tokens(track)
    artist_tokens = normalize_tokens(artist or channel_name)
    if not track_tokens or not queries:
        return None

    candidates: List[Dict[str, Any]] = []
    seen_ids = set()

    for q in queries[:3]:
        url = "https://lrclib.net/api/search?" + urllib.parse.urlencode({"q": q})
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "YouTubeRuSubtitles/1.1 (https://github.com/local/yt-ru-subtitles)",
                "Accept": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=6) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
                if isinstance(data, list):
                    for item in data:
                        if isinstance(item, dict) and item.get("id") not in seen_ids:
                            seen_ids.add(item.get("id"))
                            candidates.append(item)
                if any(c.get("syncedLyrics") for c in candidates):
                    break
        except Exception as exc:
            log.warning("LRCLIB search failed for '%s': %s", q, exc)

    if not candidates:
        return None

    best_synced: Optional[Tuple[float, Dict[str, Any]]] = None
    best_plain: Optional[Tuple[float, Dict[str, Any]]] = None

    want_remix = bool(re.search(r"\b(?:remix|live|instrumental|acoustic|sped\s+up|slowed)\b", title or "", re.I))

    for item in candidates:
        if item.get("instrumental"):
            continue
        cand_track = str(item.get("trackName") or "")
        cand_artist = str(item.get("artistName") or "")
        cand_combined_tokens = normalize_tokens(f"{cand_artist} {cand_track}")
        cand_track_tokens = normalize_tokens(cand_track)

        title_cov = max(
            _token_overlap_ratio(track_tokens, cand_track_tokens),
            _token_overlap_ratio(track_tokens, cand_combined_tokens),
        )
        if title_cov < 0.65:
            continue

        artist_cov = _token_overlap_ratio(artist_tokens[:2], cand_combined_tokens) if artist_tokens else 0.5
        if artist_tokens and artist_cov == 0.0:
            continue

        cand_is_remix = bool(re.search(r"\b(?:remix|live|acoustic|sped\s+up|slowed|karaoke)\b", f"{cand_track} {item.get('albumName', '')}", re.I))
        if cand_is_remix and not want_remix:
            continue

        cand_dur = float(item.get("duration") or 0.0)
        dur_diff = abs(cand_dur - duration_sec) if (cand_dur > 0 and duration_sec > 0) else 15.0
        if duration_sec > 0 and cand_dur > 0 and dur_diff > 130.0:
            continue

        score = title_cov * 50.0 + artist_cov * 30.0
        if dur_diff <= 2.5:
            score += 45.0 - dur_diff * 4.0
        elif dur_diff <= 10.0:
            score += 22.0 - dur_diff
        else:
            score += max(0.0, 12.0 - dur_diff * 0.1)

        if item.get("syncedLyrics"):
            if best_synced is None or score > best_synced[0]:
                best_synced = (score, item)
        if item.get("plainLyrics"):
            if best_plain is None or score > best_plain[0]:
                best_plain = (score, item)

    if best_synced is not None:
        chosen = best_synced[1]
        cand_dur = float(chosen.get("duration") or 0.0)
        return {
            "kind": "synced",
            "id": chosen.get("id"),
            "artistName": chosen.get("artistName") or "",
            "trackName": chosen.get("trackName") or "",
            "duration": cand_dur,
            "durationDiff": abs(cand_dur - duration_sec) if (cand_dur > 0 and duration_sec > 0) else 0.0,
            "syncedLyrics": str(chosen.get("syncedLyrics") or ""),
            "plainLyrics": str(chosen.get("plainLyrics") or ""),
        }

    if best_plain is not None:
        chosen = best_plain[1]
        return {
            "kind": "plain",
            "id": chosen.get("id"),
            "artistName": chosen.get("artistName") or "",
            "trackName": chosen.get("trackName") or "",
            "duration": float(chosen.get("duration") or 0.0),
            "durationDiff": 0.0,
            "syncedLyrics": "",
            "plainLyrics": str(chosen.get("plainLyrics") or ""),
        }

    return None


def parse_lrc_lines(lrc_text: str, total_duration_sec: float = 0.0, offset_sec: float = 0.0) -> List[Dict[str, Any]]:
    """Parse LRC `[mm:ss.xx]` lines into timed segments with clean readable end bounds."""
    timed_entries: List[Tuple[float, str]] = []
    for raw_line in (lrc_text or "").splitlines():
        matches = list(LRC_LINE_RE.finditer(raw_line))
        if not matches:
            continue
        lyric = LRC_LINE_RE.sub("", raw_line).strip()
        lyric = re.sub(r"^[\u266A-\u266C\s]+|[\u266A-\u266C\s]+$", "", lyric).strip()
        for m in matches:
            mins = int(m.group(1))
            secs = int(m.group(2))
            frac_str = m.group(3) or "0"
            frac = int(frac_str) / (1000.0 if len(frac_str) == 3 else 100.0 if len(frac_str) == 2 else 10.0)
            ts = mins * 60.0 + secs + frac + offset_sec
            timed_entries.append((ts, lyric))

    timed_entries.sort(key=lambda x: x[0])
    if not timed_entries:
        return []

    segments: List[Dict[str, Any]] = []
    for idx, (ts, lyric) in enumerate(timed_entries):
        if not lyric or ts < -0.5:
            continue
        start = max(0.0, ts)
        next_lyric_ts: Optional[float] = None
        next_blank_ts: Optional[float] = None
        for j in range(idx + 1, len(timed_entries)):
            cand_ts = max(0.0, timed_entries[j][0])
            if cand_ts <= start + 0.15:
                continue
            if timed_entries[j][1]:
                next_lyric_ts = cand_ts
                break
            if next_blank_ts is None:
                next_blank_ts = cand_ts

        natural_dur = max(2.2, min(5.2, len(lyric) * 0.085 + 1.0))
        end = start + natural_dur
        if next_blank_ts is not None:
            # Respect empty instrumental marker, but never chop a sung line shorter than 2.6s
            end = max(start + min(2.6, natural_dur), min(end, next_blank_ts))
            if next_lyric_ts is not None:
                end = min(end, next_lyric_ts)
        elif next_lyric_ts is not None:
            end = min(next_lyric_ts, next_lyric_ts if next_lyric_ts - start <= 4.8 else end)
        if total_duration_sec > 0:
            end = min(total_duration_sec, end)
        end = max(start + 0.35, end)

        segments.append(
            {
                "start": round(start, 3),
                "end": round(end, 3),
                "text": lyric,
            }
        )

    return segments


def trim_colliding_lrc_intro(
    aligned_lrc: List[Dict[str, Any]],
    whisper_segments: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Drop early album-only LRC ad-libs that collide with unrelated spoken intro dialogue."""
    if not aligned_lrc or not whisper_segments:
        return aligned_lrc

    song_start_idx = 0
    for idx in range(min(5, len(aligned_lrc))):
        lrc_seg = aligned_lrc[idx]
        lrc_toks = normalize_tokens(lrc_seg["text"])
        overlap_w = [
            ws
            for ws in whisper_segments
            if ws["end"] > lrc_seg["start"] - 1.2 and ws["start"] < lrc_seg["end"] + 1.2
        ]
        if not overlap_w:
            break
        w_toks = normalize_tokens(" ".join(ws["text"] for ws in overlap_w))
        if _token_overlap_ratio(lrc_toks, w_toks) >= 0.34:
            song_start_idx = idx
            break
        if len(w_toks) >= 4:
            song_start_idx = idx + 1

    return aligned_lrc[song_start_idx:] or aligned_lrc


def align_lrc_with_whisper_words(
    lrc_text: str,
    whisper_words: List[Tuple[float, str]],
    total_duration_sec: float,
) -> Tuple[Optional[float], int]:
    """Compute median timestamp offset (video_sec - lrc_sec) using unique 3-word n-gram anchors."""
    raw_segs = parse_lrc_lines(lrc_text, total_duration_sec=0.0, offset_sec=0.0)
    if not raw_segs or len(whisper_words) < 6:
        return None, 0

    lrc_words: List[Tuple[float, str]] = []
    for seg in raw_segs:
        toks = normalize_tokens(seg["text"])
        if not toks:
            continue
        dur = max(0.2, seg["end"] - seg["start"])
        step = dur / len(toks)
        for k, tok in enumerate(toks):
            lrc_words.append((seg["start"] + k * step, tok))

    w_norm = [(t, WORD_NORM_RE.sub("", w.lower())) for t, w in whisper_words if WORD_NORM_RE.sub("", w.lower())]
    if len(lrc_words) < 4 or len(w_norm) < 4:
        return None, 0

    # Index 3-grams appearing at most twice in LRC so chorus repeats don't create false offsets
    lrc_ngrams: Dict[Tuple[str, str, str], List[float]] = {}
    for i in range(len(lrc_words) - 2):
        key = (lrc_words[i][1], lrc_words[i + 1][1], lrc_words[i + 2][1])
        if sum(len(x) for x in key) < 7:
            continue
        lrc_ngrams.setdefault(key, []).append(lrc_words[i][0])

    deltas: List[float] = []
    for i in range(len(w_norm) - 2):
        key = (w_norm[i][1], w_norm[i + 1][1], w_norm[i + 2][1])
        times = lrc_ngrams.get(key)
        if times and len(times) == 1:
            deltas.append(w_norm[i][0] - times[0])

    if len(deltas) < 3:
        return None, len(deltas)

    med = statistics.median(deltas)
    inliers = [d for d in deltas if abs(d - med) <= 1.6]
    if len(inliers) < 3:
        return None, len(inliers)

    return round(statistics.median(inliers), 3), len(inliers)


def build_lyrics_prompt_hint(title: str, plain_lyrics: str = "") -> str:
    base = re.sub(r"\s{2,}", " ", NOISE_BRACKETS_RE.sub(" ", title or "")).strip(" -|")
    if not plain_lyrics:
        return base[:160]
    seen = set()
    sample_lines = []
    for line in plain_lyrics.splitlines():
        cl = line.strip()
        if not cl or cl.startswith("["):
            continue
        low = cl.lower()
        if low in seen:
            continue
        seen.add(low)
        sample_lines.append(cl)
        if sum(len(x) for x in sample_lines) >= 420:
            break
    joined = " / ".join(sample_lines)
    return f"{base}: {joined}"[:550]


class VocalSeparator:
    """MDX-Net (`Kim_Vocal_2.onnx`) GPU/CPU vocal isolator producing 16 kHz mono float32 vocals."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._session: Optional[Any] = None

    def _ensure_model_file(self) -> Path:
        if KIM_VOCAL_MODEL_PATH.is_file() and KIM_VOCAL_MODEL_PATH.stat().st_size > 50_000_000:
            return KIM_VOCAL_MODEL_PATH
        tmp_path = KIM_VOCAL_MODEL_PATH.with_suffix(".onnx.part")
        last_err: Optional[Exception] = None
        for url in KIM_VOCAL_URLS:
            try:
                log.info("Downloading vocal isolation model Kim_Vocal_2.onnx (~66 MB)...")
                req = urllib.request.Request(url, headers={"User-Agent": "YouTubeRuSubtitles/1.1"})
                with urllib.request.urlopen(req, timeout=90) as resp, open(tmp_path, "wb") as out_f:
                    while True:
                        chunk = resp.read(1024 * 256)
                        if not chunk:
                            break
                        out_f.write(chunk)
                if tmp_path.stat().st_size > 50_000_000:
                    tmp_path.replace(KIM_VOCAL_MODEL_PATH)
                    return KIM_VOCAL_MODEL_PATH
            except Exception as exc:
                last_err = exc
        raise RuntimeError(f"Failed to download Kim_Vocal_2.onnx: {last_err}")

    def _get_session(self) -> Any:
        with self._lock:
            if self._session is not None:
                return self._session
            import onnxruntime as ort  # type: ignore

            model_file = self._ensure_model_file()
            avail = ort.get_available_providers()
            preferred = [p for p in ("DmlExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider") if p in avail]
            self._session = ort.InferenceSession(str(model_file), providers=preferred or ["CPUExecutionProvider"])
            log.info("Loaded Kim_Vocal_2.onnx vocal separator on %s", self._session.get_providers())
            return self._session

    @staticmethod
    def _stft_2ch(seg: np.ndarray, n_fft: int, hop: int, win: np.ndarray) -> np.ndarray:
        pad = n_fft // 2
        padded = np.pad(seg, ((0, 0), (pad, pad)), mode="reflect")
        n_frames = 1 + (padded.shape[1] - n_fft) // hop
        strides = (padded.strides[0], hop * padded.strides[1], padded.strides[1])
        frames = np.lib.stride_tricks.as_strided(padded, shape=(2, n_frames, n_fft), strides=strides)
        spec = np.fft.rfft(frames * win[None, None, :], n=n_fft, axis=-1)
        return np.transpose(spec, (0, 2, 1))

    @staticmethod
    def _istft_2ch(spec: np.ndarray, n_fft: int, hop: int, win: np.ndarray, length: int) -> np.ndarray:
        time_frames = np.fft.irfft(np.transpose(spec, (0, 2, 1)), n=n_fft, axis=-1) * win[None, None, :]
        n_frames = time_frames.shape[1]
        out_len = n_fft + hop * (n_frames - 1)
        out = np.zeros((2, out_len), dtype=np.float32)
        win_sq = (win * win).astype(np.float32)
        norm = np.zeros(out_len, dtype=np.float32)
        for f in range(n_frames):
            s = f * hop
            out[:, s : s + n_fft] += time_frames[:, f, :].astype(np.float32)
            norm[s : s + n_fft] += win_sq
        valid = norm > 1e-8
        out[:, valid] /= norm[valid]
        pad = n_fft // 2
        return out[:, pad : pad + length]

    def isolate_vocals_16k(
        self,
        audio_path: Path,
        ffmpeg_path: str,
        on_progress: Optional[Callable[[float], None]] = None,
    ) -> np.ndarray:
        sr = 44100
        n_fft = 6144
        hop = 1024
        dim_f = 3072
        dim_t = 256

        cmd = [
            ffmpeg_path,
            "-nostdin",
            "-threads",
            "0",
            "-i",
            str(audio_path),
            "-f",
            "f32le",
            "-ac",
            "2",
            "-ar",
            str(sr),
            "-",
        ]
        raw = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout
        wave = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).T
        orig_len = wave.shape[1]
        if orig_len == 0:
            return np.zeros(0, dtype=np.float32)

        sess = self._get_session()
        inp_name = sess.get_inputs()[0].name

        chunk_size = hop * (dim_t - 1)
        margin = hop * 16
        step = chunk_size - 2 * margin
        padded = np.pad(wave, ((0, 0), (margin, margin + chunk_size)), mode="constant")
        win = (0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(n_fft, dtype=np.float32) / n_fft)).astype(np.float32)

        out_wave = np.zeros_like(padded, dtype=np.float32)
        weight = np.zeros(padded.shape[1], dtype=np.float32)
        fade = np.ones(chunk_size, dtype=np.float32)
        fade_len = 2 * margin
        fade[:fade_len] = np.linspace(0.0, 1.0, fade_len, dtype=np.float32)
        fade[-fade_len:] = np.linspace(1.0, 0.0, fade_len, dtype=np.float32)

        starts = list(range(0, orig_len + margin, step))
        total_chunks = max(1, len(starts))

        for idx, start in enumerate(starts):
            seg = padded[:, start : start + chunk_size]
            if seg.shape[1] < chunk_size:
                seg = np.pad(seg, ((0, 0), (0, chunk_size - seg.shape[1])))

            spec = self._stft_2ch(seg, n_fft, hop, win)[:, :dim_f, :dim_t]
            spec_in = np.stack([spec[0].real, spec[0].imag, spec[1].real, spec[1].imag], axis=0)[None, ...].astype(np.float32)
            pred = sess.run(None, {inp_name: spec_in})[0][0]

            full_spec = np.zeros((2, n_fft // 2 + 1, dim_t), dtype=np.complex64)
            full_spec[0, :dim_f, :] = pred[0] + 1j * pred[1]
            full_spec[1, :dim_f, :] = pred[2] + 1j * pred[3]

            rec = self._istft_2ch(full_spec, n_fft, hop, win, chunk_size)
            out_wave[:, start : start + chunk_size] += rec * fade[None, :]
            weight[start : start + chunk_size] += fade

            if on_progress:
                on_progress((idx + 1) / total_chunks)

        valid = weight > 1e-6
        out_wave[:, valid] /= weight[valid]
        mono_44k = out_wave[:, margin : margin + orig_len].mean(axis=0)

        from scipy.signal import resample_poly  # type: ignore

        mono_16k = resample_poly(mono_44k, 160, 441).astype(np.float32)
        return mono_16k


vocal_separator = VocalSeparator()
