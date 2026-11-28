import asyncio
import json
import logging
import os
import re

# Avoid hf_xet 64-connection throttling/stalls and symlink warnings on Windows
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
import shutil
import site
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from aiohttp import ClientSession, ClientTimeout, web

from downloader import (
    ALLOWED_DOWNLOAD_MODES,
    ALLOWED_VIDEO_QUALITIES,
    DownloadCancelledError,
    build_content_disposition,
    cleanup_old_downloads,
    detect_js_runtimes,
    normalize_youtube_url,
    run_download_job_sync,
    summarize_video_formats,
)
from music_pipeline import (
    align_lrc_with_whisper_words,
    build_lyrics_prompt_hint,
    is_likely_music_video,
    parse_lrc_lines,
    search_lrclib,
    trim_colliding_lrc_intro,
    vocal_separator,
)

BASE_DIR = Path(__file__).resolve().parent
CACHE_DIR = BASE_DIR / "cache"
TMP_DIR = BASE_DIR / "tmp"
DOWNLOADS_DIR = BASE_DIR / "downloads"
CACHE_DIR.mkdir(parents=True, exist_ok=True)
TMP_DIR.mkdir(parents=True, exist_ok=True)
DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)

HOST = os.environ.get("YT_RU_HOST", "127.0.0.1")
PORT = int(os.environ.get("YT_RU_PORT", "8765"))

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,32}$")
ALLOWED_MODELS = ("large-v3-turbo", "medium", "small", "base", "tiny")
# Bump when transcription settings/output format change so stale caches are ignored
TRANSCRIBE_CACHE_VERSION = 4


def whisper_cache_path(video_id: str, model_name: str) -> Path:
    return CACHE_DIR / f"{video_id}_{model_name}_v{TRANSCRIBE_CACHE_VERSION}.json"

logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] %(levelname)s: %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("yt_ru_server")


def configure_cuda_and_ffmpeg() -> Optional[str]:
    """Ensure pip-installed NVIDIA CUDA/cuDNN DLL dirs and ffmpeg are discoverable on Windows."""
    if sys.platform == "win32":
        candidate_roots: List[Path] = []
        extra_paths = list(sys.path)
        try:
            extra_paths.extend(site.getsitepackages())
        except Exception:
            pass
        try:
            extra_paths.append(site.getusersitepackages())
        except Exception:
            pass
        for p in extra_paths:
            if p:
                candidate_roots.append(Path(p))
        seen = set()
        for root in candidate_roots:
            nvidia_dir = root / "nvidia"
            if not nvidia_dir.is_dir():
                continue
            for bin_dir in nvidia_dir.glob("*/bin"):
                resolved = str(bin_dir.resolve())
                if resolved in seen:
                    continue
                seen.add(resolved)
                try:
                    os.add_dll_directory(resolved)
                except OSError:
                    pass
                os.environ["PATH"] = resolved + os.pathsep + os.environ.get("PATH", "")

    ffmpeg_path = shutil.which("ffmpeg")
    if not ffmpeg_path and sys.platform == "win32":
        winget_root = Path.home() / "AppData/Local/Microsoft/WinGet/Packages"
        if winget_root.is_dir():
            for exe in winget_root.rglob("ffmpeg.exe"):
                ffmpeg_path = str(exe)
                bin_parent = str(exe.parent)
                os.environ["PATH"] = bin_parent + os.pathsep + os.environ.get("PATH", "")
                break

    if not ffmpeg_path:
        try:
            import imageio_ffmpeg  # type: ignore

            ffmpeg_path = imageio_ffmpeg.get_ffmpeg_exe()
            if ffmpeg_path:
                bin_parent = str(Path(ffmpeg_path).parent)
                os.environ["PATH"] = bin_parent + os.pathsep + os.environ.get("PATH", "")
        except Exception:
            pass

    return ffmpeg_path


FFMPEG_PATH = configure_cuda_and_ffmpeg()

try:
    import yt_dlp  # type: ignore
except ImportError:
    yt_dlp = None

try:
    import av  # type: ignore
    import ctranslate2  # type: ignore
    from faster_whisper import WhisperModel  # type: ignore

    # PyAV >= 17 removed the deprecated `metadata_errors` kwarg still passed by faster-whisper.
    _orig_av_open = av.open

    def _compat_av_open(*args: Any, **kwargs: Any) -> Any:
        try:
            return _orig_av_open(*args, **kwargs)
        except TypeError as exc:
            if "metadata_errors" in str(exc) and "metadata_errors" in kwargs:
                clean_kwargs = dict(kwargs)
                clean_kwargs.pop("metadata_errors", None)
                return _orig_av_open(*args, **clean_kwargs)
            raise

    av.open = _compat_av_open  # type: ignore[assignment]

    WHISPER_AVAILABLE = True
except ImportError:
    av = None
    ctranslate2 = None
    WhisperModel = None
    WHISPER_AVAILABLE = False


def decode_audio_to_float32(audio_path: Path, sample_rate: int = 16000) -> Any:
    """Decode audio via ffmpeg into 16kHz mono float32 numpy array; fallback to path string."""
    if not FFMPEG_PATH:
        return str(audio_path)
    try:
        import numpy as np  # type: ignore

        cmd = [
            FFMPEG_PATH,
            "-nostdin",
            "-threads",
            "0",
            "-i",
            str(audio_path),
            "-f",
            "s16le",
            "-ac",
            "1",
            "-acodec",
            "pcm_s16le",
            "-ar",
            str(sample_rate),
            "-",
        ]
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        if proc.stdout:
            return np.frombuffer(proc.stdout, np.int16).flatten().astype(np.float32) / 32768.0
    except Exception as exc:
        log.warning("ffmpeg audio decode failed (%s), falling back to PyAV", exc)
    return str(audio_path)


def detect_gpu_info() -> Tuple[str, str]:
    """Return ('cuda'|'cpu', human_readable_gpu_name)."""
    if not WHISPER_AVAILABLE or ctranslate2 is None:
        return "cpu", ""
    try:
        if ctranslate2.get_cuda_device_count() > 0:
            gpu_name = "NVIDIA CUDA GPU"
            try:
                out = subprocess.check_output(
                    ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                    stderr=subprocess.DEVNULL,
                    timeout=3,
                    text=True,
                ).strip()
                if out:
                    gpu_name = out.splitlines()[0].strip()
            except Exception:
                pass
            return "cuda", gpu_name
    except Exception:
        pass
    return "cpu", ""


def split_whisper_segment(seg: Any, max_chars: int = 105, max_dur: float = 6.0) -> List[Dict[str, Any]]:
    """Split an overly long Whisper segment cleanly using word-level timestamps.

    Each chunk carries per-word timings (`words`) so the extension can do semantic
    splitting with exact word boundaries instead of guessing.
    """
    text = (getattr(seg, "text", "") or "").strip()
    start = float(getattr(seg, "start", 0.0))
    end = float(getattr(seg, "end", start + 1.0))
    if not text:
        return []

    words = getattr(seg, "words", None)
    if not words:
        return [{"start": round(start, 3), "end": round(max(start + 0.3, end), 3), "text": text}]

    def make_chunk(items: List[Tuple[float, float, str]]) -> Dict[str, Any]:
        return {
            "start": round(items[0][0], 3),
            "end": round(max(items[0][0] + 0.3, items[-1][1]), 3),
            "text": " ".join(item[2] for item in items),
            "words": [
                {"start": round(ws, 3), "end": round(we, 3), "text": wt}
                for ws, we, wt in items
            ],
        }

    chunks: List[Dict[str, Any]] = []
    cur_words: List[Tuple[float, float, str]] = []
    cur_len = 0

    # Glue sub-word tokens ("Kool" + "-Aid", "y" + "'all", "A" + ".V.") back into whole words
    merged_words: List[Tuple[float, float, str]] = []
    for w in words:
        raw = getattr(w, "word", "") or ""
        w_text = raw.strip()
        if not w_text:
            continue
        w_start = float(getattr(w, "start", start))
        w_end = float(getattr(w, "end", w_start + 0.2))
        if merged_words and not raw[:1].isspace():
            ps, _pe, pt = merged_words[-1]
            merged_words[-1] = (ps, max(w_end, _pe), pt + w_text)
        else:
            merged_words.append((w_start, w_end, w_text))

    for w_start, w_end, w_text in merged_words:
        if not cur_words:
            cur_words.append((w_start, w_end, w_text))
            cur_len = len(w_text)
            continue

        chunk_start = cur_words[0][0]
        projected_len = cur_len + 1 + len(w_text)
        projected_dur = w_end - chunk_start
        prev_word_text = cur_words[-1][2]
        pause_gap = w_start - cur_words[-1][1]

        should_split = (
            projected_len > max_chars
            or projected_dur > max_dur
            or (cur_len >= 48 and (prev_word_text.endswith((",", ".", "!", "?", ";", ":")) or pause_gap >= 0.45))
        )

        if should_split:
            chunks.append(make_chunk(cur_words))
            cur_words = [(w_start, w_end, w_text)]
            cur_len = len(w_text)
        else:
            cur_words.append((w_start, w_end, w_text))
            cur_len = projected_len

    if cur_words:
        chunks.append(make_chunk(cur_words))

    return chunks


# Typical Whisper hallucinations on silence/instrumental parts (YouTube outro boilerplate etc.)
HALLUCINATION_RE = re.compile(
    r"^\W*(?:"
    r"thank(?:s| you)(?: (?:so|very) much)?(?: for watching| for listening)?(?: guys| everyone)?"
    r"|(?:please )?(?:like and )?subscribe(?: to (?:my|the|our) channel)?"
    r"|we'?ll be right back|see you (?:next time|in the next (?:video|one))|bye(?:[- ]bye)?"
    r"|(?:outro |intro |background )?music|applause|laughter|silence|you"
    r"|subtitles by .*|transcri(?:bed|ption) by .*|amara\.org.*"
    r")\W*$",
    re.IGNORECASE,
)


def is_whisper_hallucination(seg: Any) -> bool:
    text = (getattr(seg, "text", "") or "").strip()
    if not text:
        return True
    if HALLUCINATION_RE.match(text):
        return True
    no_speech = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
    avg_logprob = float(getattr(seg, "avg_logprob", 0.0) or 0.0)
    words = text.split()
    # Very short low-confidence fragments over pure music/drums (e.g. "BADDY" on stomp-clap)
    if len(words) <= 2 and (no_speech > 0.65 or avg_logprob < -0.85):
        return True
    return len(words) <= 3 and no_speech > 0.75 and avg_logprob < -0.9


def build_initial_prompt(title: str) -> Optional[str]:
    clean = re.sub(r"\[[^\]]*\]|\([^)]*(?:official|video|audio|lyrics?|prod|prd)\b[^)]*\)", " ", title or "", flags=re.I)
    clean = re.sub(r"\s{2,}", " ", clean).strip(" -|")
    if not clean:
        return None
    return clean[:120]


class WhisperManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._model: Optional[Any] = None
        self._model_name: Optional[str] = None
        self.device, self.gpu_name = detect_gpu_info()
        self.compute_type = "float16" if self.device == "cuda" else "int8"

    def get_model(self, model_name: str) -> Any:
        if not WHISPER_AVAILABLE or WhisperModel is None:
            raise RuntimeError("faster-whisper не установлен. Запустите start_server.bat для установки.")

        target = model_name if model_name in ALLOWED_MODELS else "large-v3-turbo"
        with self._lock:
            if self._model is not None and self._model_name == target:
                return self._model

            # Release previous model before loading a different size
            self._model = None
            self._model_name = None

            if self.device == "cuda":
                for ctype in ("float16", "int8_float16"):
                    try:
                        log.info("Loading Whisper model '%s' on CUDA (%s)...", target, ctype)
                        self._model = WhisperModel(target, device="cuda", compute_type=ctype)
                        self._model_name = target
                        self.compute_type = ctype
                        return self._model
                    except Exception as exc:
                        log.warning("CUDA load (%s) failed: %s", ctype, exc)

                log.warning("Falling back to CPU int8 for Whisper model '%s'", target)
                self.device = "cpu"
                self.compute_type = "int8"

            log.info("Loading Whisper model '%s' on CPU (int8)...", target)
            self._model = WhisperModel(target, device="cpu", compute_type="int8")
            self._model_name = target
            return self._model

    @property
    def loaded_model_name(self) -> Optional[str]:
        return self._model_name


whisper_mgr = WhisperManager()
jobs: Dict[str, Dict[str, Any]] = {}
active_video_jobs: Dict[Tuple[str, str], str] = {}
jobs_lock = threading.Lock()


def is_valid_youtube_url(url: str) -> bool:
    return bool(re.match(r"^https?://(?:www\.|m\.)?(?:youtube\.com|youtu\.be)/", url or ""))


def pick_english_subtitle_track(info: Dict[str, Any]) -> Optional[Tuple[str, bool, str]]:
    """Return (json3_url, is_auto, lang_code) from yt-dlp extract_info dict."""
    for is_auto, key in ((False, "subtitles"), (True, "automatic_captions")):
        tracks_map = info.get(key) or {}
        if not isinstance(tracks_map, dict):
            continue
        candidates = []
        for lang_code in tracks_map.keys():
            lc = str(lang_code).lower()
            if lc == "en" or lc.startswith("en-") or lc.startswith("en_"):
                prio = 0 if lc == "en" else 1 if lc == "en-us" else 2
                candidates.append((prio, lang_code))
        candidates.sort()
        for _, lang_code in candidates:
            entries = tracks_map.get(lang_code) or []
            for entry in entries:
                if entry.get("ext") == "json3" and entry.get("url"):
                    return entry["url"], is_auto, lang_code
    return None


async def handle_health(_request: web.Request) -> web.Response:
    return web.json_response(
        {
            "ok": True,
            "whisperAvailable": WHISPER_AVAILABLE,
            "ytdlpAvailable": yt_dlp is not None,
            "ffmpegAvailable": bool(FFMPEG_PATH),
            "downloadAvailable": yt_dlp is not None,
            "device": whisper_mgr.device,
            "gpuName": whisper_mgr.gpu_name,
            "computeType": whisper_mgr.compute_type,
            "loadedModel": whisper_mgr.loaded_model_name,
            "models": list(ALLOWED_MODELS),
        }
    )


async def handle_youtube_captions(request: web.Request) -> web.Response:
    if yt_dlp is None:
        return web.json_response({"found": False, "error": "yt-dlp не установлен"})

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"found": False, "error": "Invalid JSON"}, status=400)

    video_id = str(body.get("videoId") or "").strip()
    url = str(body.get("url") or f"https://www.youtube.com/watch?v={video_id}").strip()

    if not VIDEO_ID_RE.match(video_id) or not is_valid_youtube_url(url):
        return web.json_response({"found": False, "error": "Некорректный YouTube URL или videoId"}, status=400)

    def _extract() -> Dict[str, Any]:
        ydl_opts = {
            "skip_download": True,
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "socket_timeout": 15,
        }
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            return ydl.extract_info(url, download=False)

    try:
        info = await asyncio.to_thread(_extract)
        picked = pick_english_subtitle_track(info or {})
        if not picked:
            return web.json_response(
                {
                    "found": False,
                    "title": (info or {}).get("title") or "",
                }
            )
        sub_url, is_auto, lang_code = picked
        async with ClientSession(timeout=ClientTimeout(total=15)) as session:
            async with session.get(sub_url) as resp:
                if resp.status != 200:
                    return web.json_response({"found": False, "error": f"Subtitle HTTP {resp.status}"})
                raw_text = await resp.text()
                return web.json_response(
                    {
                        "found": True,
                        "isAuto": is_auto,
                        "language": lang_code,
                        "title": (info or {}).get("title") or "",
                        "rawJson3": raw_text,
                    }
                )
    except Exception as exc:
        log.warning("yt-dlp caption extraction failed for %s: %s", video_id, exc)
        return web.json_response({"found": False, "error": str(exc)})


def run_whisper_job_sync(
    job_id: str,
    video_id: str,
    url: str,
    model_name: str,
    language: str,
    hint_title: str = "",
    hint_channel: str = "",
    prefer_whisper_audio: bool = False,
) -> None:
    audio_path: Optional[Path] = None
    try:
        with jobs_lock:
            job = jobs[job_id]
            job["stage"] = "downloading"
            job["progress"] = 3

        # 1. Fast metadata probe first so exact-duration LRCLIB matches skip audio download completely
        meta_opts: Dict[str, Any] = {
            "skip_download": True,
            "noplaylist": True,
            "quiet": True,
            "no_warnings": True,
            "socket_timeout": 15,
        }
        info: Dict[str, Any] = {}
        try:
            with yt_dlp.YoutubeDL(meta_opts) as ydl_meta:
                info = ydl_meta.extract_info(url, download=False) or {}
        except Exception as exc:
            log.warning("[%s] Metadata probe warning: %s", job_id[:8], exc)

        title = str(info.get("title") or hint_title or "").strip()
        channel_name = str(hint_channel or info.get("uploader") or info.get("channel") or "").strip()
        duration = float(info.get("duration") or 0.0)

        with jobs_lock:
            if title:
                jobs[job_id]["title"] = title
            if duration > 0:
                jobs[job_id]["durationSec"] = duration

        is_music = (language or "en").lower().startswith("en") and is_likely_music_video(
            title, channel_name, info, duration
        )
        lrc_match: Optional[Dict[str, Any]] = None
        if is_music and title:
            with jobs_lock:
                jobs[job_id]["stage"] = "fetching_lyrics"
                jobs[job_id]["progress"] = 8
            lrc_match = search_lrclib(title, channel_name, duration, info)

        # 2. Download audio track (always verify LRCLIB timestamps against actual video audio
        # so Official Music Video intros with shifted timing like We Will Rock You never drift!)
        with jobs_lock:
            jobs[job_id]["stage"] = "downloading"
            jobs[job_id]["progress"] = 10

        out_tpl = str(TMP_DIR / f"{job_id}.%(ext)s")

        def progress_hook(d: Dict[str, Any]) -> None:
            if d.get("status") == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                downloaded = d.get("downloaded_bytes") or 0
                if total > 0:
                    pct = int(10 + 15 * min(1.0, downloaded / total))
                    with jobs_lock:
                        jobs[job_id]["progress"] = pct

        ydl_opts: Dict[str, Any] = {
            "format": "bestaudio/best",
            "outtmpl": out_tpl,
            "noplaylist": True,
            "quiet": True,
            "no_warnings": True,
            "progress_hooks": [progress_hook],
            "socket_timeout": 20,
        }
        if FFMPEG_PATH:
            ydl_opts["ffmpeg_location"] = str(Path(FFMPEG_PATH).parent)

        log.info("[%s] Downloading audio for %s...", job_id[:8], video_id)
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            dl_info = ydl.extract_info(url, download=True) or {}
            title = str(dl_info.get("title") or title or "").strip()
            duration = float(dl_info.get("duration") or duration or 0.0)
            prepared = Path(ydl.prepare_filename(dl_info))
            if prepared.exists():
                audio_path = prepared
            else:
                matches = list(TMP_DIR.glob(f"{job_id}.*"))
                if matches:
                    audio_path = matches[0]

        if not audio_path or not audio_path.exists():
            raise RuntimeError("Не удалось скачать аудиодорожку с YouTube")

        # Re-check music/LRCLIB if metadata wasn't available prior to download
        if not is_music and (language or "en").lower().startswith("en") and is_likely_music_video(title, channel_name, dl_info, duration):
            is_music = True
            lrc_match = search_lrclib(title, channel_name, duration, dl_info)

        source_used = "whisper"
        plain_hint = (lrc_match or {}).get("plainLyrics") or ""
        has_synced_to_align = bool(
            not prefer_whisper_audio and lrc_match and lrc_match.get("kind") == "synced" and lrc_match.get("syncedLyrics")
        )

        # 3. Prepare audio: isolate vocals via MDX-Net GPU when transcribing music without synced LRC
        if is_music and not has_synced_to_align and FFMPEG_PATH:
            try:
                with jobs_lock:
                    jobs[job_id]["title"] = title
                    jobs[job_id]["durationSec"] = duration
                    jobs[job_id]["stage"] = "isolating_vocals"
                    jobs[job_id]["progress"] = 26

                def on_sep_prog(frac: float) -> None:
                    with jobs_lock:
                        jobs[job_id]["progress"] = int(26 + 18 * min(1.0, frac))

                log.info("[%s] Isolating vocals from beat for '%s'...", job_id[:8], title)
                audio_input: Any = vocal_separator.isolate_vocals_16k(audio_path, FFMPEG_PATH, on_progress=on_sep_prog)
                source_used = "whisper_vocals"
            except Exception as sep_exc:
                log.warning("[%s] Vocal isolation failed (%s), falling back to raw audio", job_id[:8], sep_exc)
                audio_input = decode_audio_to_float32(audio_path)
        else:
            audio_input = decode_audio_to_float32(audio_path)

        transcribe_base_pct = 45 if source_used == "whisper_vocals" else 28
        with jobs_lock:
            jobs[job_id]["title"] = title
            jobs[job_id]["durationSec"] = duration
            jobs[job_id]["source"] = source_used
            jobs[job_id]["stage"] = "loading_model"
            jobs[job_id]["progress"] = transcribe_base_pct - 2

        model = whisper_mgr.get_model(model_name)

        with jobs_lock:
            jobs[job_id]["stage"] = "transcribing"
            jobs[job_id]["progress"] = transcribe_base_pct

        prompt_text = build_lyrics_prompt_hint(title, plain_hint) if is_music else build_initial_prompt(title)
        # Fast-path audio anchor alignment when synced LRCLIB lyrics exist:
        # only transcribe the first ~95s on GPU (~1.5s on RTX 4060!) to measure exact MV intro offset.
        anchor_pass_input = audio_input
        fast_anchor_only = False
        if has_synced_to_align and lrc_match and hasattr(audio_input, "shape") and len(audio_input) > 16000 * 95:
            anchor_pass_input = audio_input[: 16000 * 95]
            fast_anchor_only = True

        log.info(
            "[%s] Transcribing with Whisper '%s' on %s (music=%s, fast_lrc_anchor=%s)...",
            job_id[:8],
            model_name,
            whisper_mgr.device,
            is_music,
            fast_anchor_only,
        )
        segments_iter, trans_info = model.transcribe(
            anchor_pass_input,
            language=language or "en",
            task="transcribe",
            vad_filter=not is_music,
            vad_parameters={"threshold": 0.35, "min_silence_duration_ms": 600, "speech_pad_ms": 300} if not is_music else None,
            word_timestamps=True,
            beam_size=5,
            condition_on_previous_text=False,
            initial_prompt=prompt_text,
            repetition_penalty=1.18 if is_music else 1.05,
            no_repeat_ngram_size=4 if is_music else 0,
            no_speech_threshold=0.9 if is_music else 0.65,
            log_prob_threshold=-1.5 if is_music else -1.0,
            hallucination_silence_threshold=2.0,
        )

        total_dur = float(duration or getattr(trans_info, "duration", 0) or 1.0)
        progress_den = float(getattr(trans_info, "duration", 0) or total_dur or 1.0)
        collected: List[Dict[str, Any]] = []
        whisper_word_anchors: List[Tuple[float, str]] = []
        last_stream_push = time.time()

        for seg in segments_iter:
            if not is_whisper_hallucination(seg):
                for w in getattr(seg, "words", None) or []:
                    wt = (getattr(w, "word", "") or "").strip()
                    if wt:
                        whisper_word_anchors.append((float(getattr(w, "start", 0.0)), wt))
                pieces = split_whisper_segment(seg)
                collected.extend(pieces)

            pct = int(transcribe_base_pct + (99 - transcribe_base_pct) * min(1.0, float(getattr(seg, "end", 0)) / max(1.0, progress_den)))
            now = time.time()
            with jobs_lock:
                jobs[job_id]["progress"] = pct
                jobs[job_id]["processedSec"] = round(float(getattr(seg, "end", 0)), 1)
                # Stream partial segments when not waiting for global LRC alignment
                if not has_synced_to_align and collected and (now - last_stream_push >= 1.2 or len(collected) <= 6):
                    jobs[job_id]["segments"] = list(collected)
                    last_stream_push = now

        # 4. Align LRCLIB synced lyrics directly to real video audio word anchors
        lrc_applied = False
        if has_synced_to_align and lrc_match:
            offset_sec, anchor_hits = align_lrc_with_whisper_words(
                lrc_match["syncedLyrics"], whisper_word_anchors, total_dur
            )
            if offset_sec is not None and anchor_hits >= 3:
                aligned_lrc = parse_lrc_lines(
                    lrc_match["syncedLyrics"], total_duration_sec=total_dur, offset_sec=offset_sec
                )
                aligned_lrc = trim_colliding_lrc_intro(aligned_lrc, collected)
                if aligned_lrc:
                    first_lrc_start = aligned_lrc[0]["start"]
                    last_lrc_end = aligned_lrc[-1]["end"]
                    intro_segs = [
                        {
                            "start": s["start"],
                            "end": min(s["end"], round(first_lrc_start - 0.08, 3)),
                            "text": s["text"],
                        }
                        for s in collected
                        if s["start"] < first_lrc_start - 0.45 and min(s["end"], first_lrc_start - 0.08) > s["start"] + 0.25
                    ]
                    outro_segs = [] if fast_anchor_only else [s for s in collected if s["start"] >= last_lrc_end + 1.5]
                    collected = intro_segs + aligned_lrc + outro_segs
                    source_used = "lrclib"
                    lrc_applied = True
                    log.info(
                        "[%s] Audio-aligned LRCLIB lyrics with offset %+0.2fs (%d anchors, +%d intro skit segs)",
                        job_id[:8],
                        offset_sec,
                        anchor_hits,
                        len(intro_segs),
                    )
            elif lrc_match.get("durationDiff", 99.0) <= 2.4 and not whisper_word_anchors:
                # Fallback if audio had very sparse lyrics but duration matches
                fallback_lrc = parse_lrc_lines(lrc_match["syncedLyrics"], total_duration_sec=total_dur, offset_sec=0.0)
                if fallback_lrc:
                    collected = fallback_lrc
                    source_used = "lrclib"
                    lrc_applied = True

        # If fast 95s anchor pass didn't match LRCLIB (e.g. different live version), transcribe full vocal-isolated track
        if fast_anchor_only and not lrc_applied:
            log.info("[%s] LRCLIB anchors did not align cleanly; running full vocal-isolated Whisper...", job_id[:8])
            if FFMPEG_PATH:
                try:
                    with jobs_lock:
                        jobs[job_id]["stage"] = "isolating_vocals"
                        jobs[job_id]["progress"] = 35
                    audio_input = vocal_separator.isolate_vocals_16k(audio_path, FFMPEG_PATH)
                    source_used = "whisper_vocals"
                except Exception:
                    pass
            with jobs_lock:
                jobs[job_id]["stage"] = "transcribing"
                jobs[job_id]["source"] = source_used
            full_iter, _ = model.transcribe(
                audio_input,
                language=language or "en",
                task="transcribe",
                vad_filter=False,
                word_timestamps=True,
                beam_size=5,
                condition_on_previous_text=False,
                initial_prompt=prompt_text,
                repetition_penalty=1.18,
                no_repeat_ngram_size=4,
                no_speech_threshold=0.9,
                log_prob_threshold=-1.5,
                hallucination_silence_threshold=2.0,
            )
            collected = []
            full_word_anchors: List[Tuple[float, str]] = []
            for seg in full_iter:
                if not is_whisper_hallucination(seg):
                    for w in getattr(seg, "words", None) or []:
                        wt = (getattr(w, "word", "") or "").strip()
                        if wt:
                            full_word_anchors.append((float(getattr(w, "start", 0.0)), wt))
                    collected.extend(split_whisper_segment(seg))
                pct = int(45 + 54 * min(1.0, float(getattr(seg, "end", 0)) / max(1.0, total_dur)))
                with jobs_lock:
                    jobs[job_id]["progress"] = pct
                    jobs[job_id]["processedSec"] = round(float(getattr(seg, "end", 0)), 1)
                    if collected:
                        jobs[job_id]["segments"] = list(collected)

            # Retry LRCLIB alignment on full audio (handles MVs with >95s spoken intro skits)
            if has_synced_to_align and lrc_match and full_word_anchors:
                offset_sec, anchor_hits = align_lrc_with_whisper_words(
                    lrc_match["syncedLyrics"], full_word_anchors, total_dur
                )
                if offset_sec is not None and anchor_hits >= 3:
                    aligned_lrc = parse_lrc_lines(
                        lrc_match["syncedLyrics"], total_duration_sec=total_dur, offset_sec=offset_sec
                    )
                    aligned_lrc = trim_colliding_lrc_intro(aligned_lrc, collected)
                    if aligned_lrc:
                        first_lrc_start = aligned_lrc[0]["start"]
                        last_lrc_end = aligned_lrc[-1]["end"]
                        intro_segs = [
                            {
                                "start": s["start"],
                                "end": min(s["end"], round(first_lrc_start - 0.08, 3)),
                                "text": s["text"],
                            }
                            for s in collected
                            if s["start"] < first_lrc_start - 0.45 and min(s["end"], first_lrc_start - 0.08) > s["start"] + 0.25
                        ]
                        outro_segs = [s for s in collected if s["start"] >= last_lrc_end + 1.5]
                        collected = intro_segs + aligned_lrc + outro_segs
                        source_used = "lrclib"
                        log.info(
                            "[%s] Full-pass aligned LRCLIB lyrics with offset %+0.2fs (%d anchors, +%d intro segs)",
                            job_id[:8],
                            offset_sec,
                            anchor_hits,
                            len(intro_segs),
                        )

        cache_file = whisper_cache_path(video_id, model_name)
        cache_payload = {
            "videoId": video_id,
            "model": model_name,
            "source": source_used,
            "title": title,
            "durationSec": total_dur,
            "segments": collected,
            "createdAt": int(time.time()),
        }
        cache_file.write_text(json.dumps(cache_payload, ensure_ascii=False), encoding="utf-8")

        with jobs_lock:
            jobs[job_id]["source"] = source_used
            jobs[job_id]["status"] = "completed"
            jobs[job_id]["stage"] = "completed"
            jobs[job_id]["progress"] = 100
            jobs[job_id]["segments"] = collected
        log.info("[%s] Finished %d segments (%s) for %s", job_id[:8], len(collected), source_used, video_id)

    except Exception as exc:
        log.exception("[%s] Whisper job failed", job_id[:8])
        with jobs_lock:
            jobs[job_id]["status"] = "failed"
            jobs[job_id]["error"] = str(exc)
    finally:
        with jobs_lock:
            active_video_jobs.pop((video_id, model_name), None)
        if audio_path and audio_path.exists():
            try:
                audio_path.unlink()
            except OSError:
                pass


async def handle_transcribe(request: web.Request) -> web.Response:
    if not WHISPER_AVAILABLE:
        return web.json_response(
            {"error": "faster-whisper не установлен. Запустите server/start_server.bat."},
            status=503,
        )
    if yt_dlp is None:
        return web.json_response({"error": "yt-dlp не установлен."}, status=503)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON"}, status=400)

    video_id = str(body.get("videoId") or "").strip()
    url = str(body.get("url") or f"https://www.youtube.com/watch?v={video_id}").strip()
    model_name = str(body.get("model") or "large-v3-turbo").strip()
    if model_name not in ALLOWED_MODELS:
        model_name = "large-v3-turbo"
    language = str(body.get("language") or "en").strip()
    force = bool(body.get("force", False))
    hint_title = str(body.get("title") or "").strip()
    hint_channel = str(body.get("channelName") or "").strip()

    if not VIDEO_ID_RE.match(video_id) or not is_valid_youtube_url(url):
        return web.json_response({"error": "Некорректный YouTube URL или videoId"}, status=400)

    # Check disk cache first unless forced
    cache_file = whisper_cache_path(video_id, model_name)
    if not force and cache_file.is_file():
        try:
            cached = json.loads(cache_file.read_text(encoding="utf-8"))
            job_id = uuid.uuid4().hex
            with jobs_lock:
                jobs[job_id] = {
                    "jobId": job_id,
                    "videoId": video_id,
                    "model": model_name,
                    "source": cached.get("source") or "whisper",
                    "status": "completed",
                    "stage": "completed",
                    "progress": 100,
                    "title": cached.get("title") or "",
                    "durationSec": cached.get("durationSec") or 0,
                    "processedSec": cached.get("durationSec") or 0,
                    "segments": cached.get("segments") or [],
                    "error": "",
                }
            return web.json_response({"jobId": job_id, "cached": True})
        except Exception:
            pass

    key = (video_id, model_name)
    with jobs_lock:
        existing_id = active_video_jobs.get(key)
        if existing_id and existing_id in jobs and jobs[existing_id]["status"] == "running":
            return web.json_response({"jobId": existing_id, "deduplicated": True})

        job_id = uuid.uuid4().hex
        jobs[job_id] = {
            "jobId": job_id,
            "videoId": video_id,
            "model": model_name,
            "source": "whisper",
            "status": "running",
            "stage": "queued",
            "progress": 0,
            "title": hint_title,
            "durationSec": 0,
            "processedSec": 0,
            "segments": [],
            "error": "",
        }
        active_video_jobs[key] = job_id

    asyncio.create_task(
        asyncio.to_thread(
            run_whisper_job_sync,
            job_id,
            video_id,
            url,
            model_name,
            language,
            hint_title,
            hint_channel,
            force,
        )
    )
    return web.json_response({"jobId": job_id})


async def handle_job_status(request: web.Request) -> web.Response:
    job_id = request.match_info["job_id"]
    with jobs_lock:
        job = jobs.get(job_id)
        if not job:
            return web.json_response({"error": "Job not found"}, status=404)
        return web.json_response(dict(job))


download_jobs_lock = threading.Lock()
download_jobs: Dict[str, Dict[str, Any]] = {}
download_cancel_events: Dict[str, threading.Event] = {}
video_info_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}


def _public_download_job(job: Dict[str, Any]) -> Dict[str, Any]:
    out = {k: v for k, v in job.items() if k != "filePath"}
    if job.get("status") == "completed" and job.get("filePath"):
        out["downloadUrl"] = f"/api/downloads/{job['jobId']}/file"
    return out


async def handle_video_info(request: web.Request) -> web.Response:
    if yt_dlp is None:
        return web.json_response({"error": "yt-dlp не установлен."}, status=503)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON"}, status=400)

    raw_url = str(body.get("url") or "").strip()
    raw_vid = str(body.get("videoId") or "").strip()
    video_id, canonical_url = normalize_youtube_url(raw_url, raw_vid)
    if not video_id or not canonical_url:
        return web.json_response({"error": "Некорректная ссылка YouTube"}, status=400)

    now = time.time()
    cached = video_info_cache.get(video_id)
    if cached and (now - cached[0]) < 600:
        return web.json_response({"ok": True, "cached": True, **cached[1]})

    def _extract() -> Dict[str, Any]:
        ydl_opts: Dict[str, Any] = {
            "skip_download": True,
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "socket_timeout": 20,
        }
        js_rt = detect_js_runtimes()
        if js_rt:
            ydl_opts["js_runtimes"] = js_rt
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(canonical_url, download=False) or {}
        return summarize_video_formats(info)

    try:
        summary = await asyncio.to_thread(_extract)
        video_info_cache[video_id] = (time.time(), summary)
        return web.json_response({"ok": True, **summary})
    except Exception as exc:
        log.warning("video-info failed for %s: %s", video_id, exc)
        return web.json_response({"error": f"Не удалось получить форматы видео: {exc}"}, status=502)


def _run_download_worker(
    job_id: str,
    url: str,
    mode: str,
    quality: str,
    embed_subs: bool,
    subtitle_srt: str,
    hint_title: str,
    cancel_event: threading.Event,
) -> None:
    def on_update(patch: Dict[str, Any]) -> None:
        with download_jobs_lock:
            if job_id in download_jobs:
                download_jobs[job_id].update(patch)

    try:
        log.info("[%s] Starting download (%s, quality=%s, subs=%s) for %s", job_id[:8], mode, quality, embed_subs, url)
        result = run_download_job_sync(
            yt_dlp_module=yt_dlp,
            downloads_dir=DOWNLOADS_DIR,
            ffmpeg_path=FFMPEG_PATH,
            job_id=job_id,
            url=url,
            mode=mode,
            quality=quality,
            embed_subs=embed_subs,
            subtitle_srt=subtitle_srt,
            hint_title=hint_title,
            cancel_event=cancel_event,
            on_update=on_update,
        )
        with download_jobs_lock:
            if job_id in download_jobs:
                download_jobs[job_id].update(
                    {
                        "status": "completed",
                        "stage": "completed",
                        "progress": 100,
                        "speedBytes": 0,
                        "etaSec": 0,
                        "title": result["title"] or download_jobs[job_id].get("title") or "",
                        "filePath": result["filePath"],
                        "filename": result["filename"],
                        "fileSize": result["fileSize"],
                        "ext": result["ext"],
                        "subsEmbedded": result["subsEmbedded"],
                        "finishedAt": int(time.time()),
                    }
                )
        log.info(
            "[%s] Download ready: %s (%.1f MB, subs=%s)",
            job_id[:8],
            result["filename"],
            result["fileSize"] / (1024 * 1024),
            result["subsEmbedded"],
        )
    except DownloadCancelledError:
        log.info("[%s] Download cancelled by user", job_id[:8])
        with download_jobs_lock:
            if job_id in download_jobs:
                download_jobs[job_id]["status"] = "cancelled"
                download_jobs[job_id]["stage"] = "cancelled"
                download_jobs[job_id]["error"] = "Загрузка отменена"
        for leftover in DOWNLOADS_DIR.glob(f"{job_id}*"):
            try:
                leftover.unlink()
            except OSError:
                pass
    except Exception as exc:
        log.exception("[%s] Download job failed", job_id[:8])
        with download_jobs_lock:
            if job_id in download_jobs:
                download_jobs[job_id]["status"] = "failed"
                download_jobs[job_id]["stage"] = "failed"
                download_jobs[job_id]["error"] = str(exc)
        for leftover in DOWNLOADS_DIR.glob(f"{job_id}*"):
            try:
                leftover.unlink()
            except OSError:
                pass
    finally:
        with download_jobs_lock:
            download_cancel_events.pop(job_id, None)


async def handle_start_download(request: web.Request) -> web.Response:
    if yt_dlp is None:
        return web.json_response({"error": "yt-dlp не установлен."}, status=503)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON"}, status=400)

    raw_url = str(body.get("url") or "").strip()
    raw_vid = str(body.get("videoId") or "").strip()
    video_id, canonical_url = normalize_youtube_url(raw_url, raw_vid)
    if not video_id or not canonical_url:
        return web.json_response({"error": "Некорректная ссылка YouTube"}, status=400)

    mode = str(body.get("mode") or "video").strip()
    if mode not in ALLOWED_DOWNLOAD_MODES:
        mode = "video"
    quality = str(body.get("quality") or "1080").strip()
    if quality not in ALLOWED_VIDEO_QUALITIES:
        quality = "1080"

    embed_subs = bool(body.get("embedSubs", False)) and mode == "video"
    subtitle_srt = str(body.get("subtitleSrt") or "") if embed_subs else ""
    hint_title = str(body.get("title") or "").strip()

    with download_jobs_lock:
        active_prefixes = {
            jid
            for jid, j in download_jobs.items()
            if j.get("status") == "running" or (time.time() - j.get("createdAt", 0)) < 1800
        }
    cleanup_old_downloads(DOWNLOADS_DIR, max_age_sec=1800, keep_prefixes=active_prefixes)

    job_id = uuid.uuid4().hex
    cancel_event = threading.Event()
    with download_jobs_lock:
        download_cancel_events[job_id] = cancel_event
        download_jobs[job_id] = {
            "jobId": job_id,
            "videoId": video_id,
            "url": canonical_url,
            "mode": mode,
            "quality": quality,
            "embedSubs": embed_subs and bool(subtitle_srt.strip()),
            "subsEmbedded": False,
            "status": "running",
            "stage": "preparing",
            "progress": 1,
            "downloadedBytes": 0,
            "totalBytes": 0,
            "speedBytes": 0,
            "etaSec": None,
            "title": hint_title,
            "filename": "",
            "fileSize": 0,
            "ext": "",
            "error": "",
            "createdAt": int(time.time()),
        }

    asyncio.create_task(
        asyncio.to_thread(
            _run_download_worker,
            job_id,
            canonical_url,
            mode,
            quality,
            embed_subs,
            subtitle_srt,
            hint_title,
            cancel_event,
        )
    )
    return web.json_response({"ok": True, "jobId": job_id, "videoId": video_id})


async def handle_download_status(request: web.Request) -> web.Response:
    job_id = request.match_info["job_id"]
    with download_jobs_lock:
        job = download_jobs.get(job_id)
        if not job:
            return web.json_response({"error": "Download job not found"}, status=404)
        return web.json_response(_public_download_job(job))


async def handle_cancel_download(request: web.Request) -> web.Response:
    job_id = request.match_info["job_id"]
    with download_jobs_lock:
        job = download_jobs.get(job_id)
        if not job:
            return web.json_response({"error": "Download job not found"}, status=404)
        ev = download_cancel_events.get(job_id)
        if ev:
            ev.set()
        if job.get("status") == "running":
            job["stage"] = "cancelling"
    return web.json_response({"ok": True, "jobId": job_id})


async def handle_download_file(request: web.Request) -> web.StreamResponse:
    job_id = request.match_info["job_id"]
    with download_jobs_lock:
        job = download_jobs.get(job_id)
        if not job or job.get("status") != "completed":
            return web.json_response({"error": "Файл ещё не готов или задача не найдена"}, status=404)
        file_path_str = job.get("filePath") or ""
        filename = job.get("filename") or f"youtube_{job_id[:8]}.mp4"

    fp = Path(file_path_str)
    if not fp.is_file():
        return web.json_response({"error": "Файл был очищен с диска. Повторите загрузку."}, status=404)

    return web.FileResponse(
        path=fp,
        headers={
            "Content-Disposition": build_content_disposition(filename),
            "Cache-Control": "no-store",
        },
    )


async def handle_clear_cache(_request: web.Request) -> web.Response:
    removed = 0
    for f in CACHE_DIR.glob("*.json"):
        try:
            f.unlink()
            removed += 1
        except OSError:
            pass
    return web.json_response({"ok": True, "removed": removed})


@web.middleware
async def cors_middleware(request: web.Request, handler: Any) -> web.StreamResponse:
    if request.method == "OPTIONS":
        resp: web.StreamResponse = web.Response(status=204)
    else:
        try:
            resp = await handler(request)
        except web.HTTPException as exc:
            resp = exc

    origin = request.headers.get("Origin", "*")
    if origin.startswith("chrome-extension://") or origin in (
        "https://www.youtube.com",
        "https://m.youtube.com",
    ) or origin.startswith("http://127.0.0.1") or origin.startswith("http://localhost"):
        resp.headers["Access-Control-Allow-Origin"] = origin
    else:
        resp.headers["Access-Control-Allow-Origin"] = "*"

    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    return resp


def create_app() -> web.Application:
    app = web.Application(middlewares=[cors_middleware])
    app.router.add_get("/api/health", handle_health)
    app.router.add_post("/api/youtube-captions", handle_youtube_captions)
    app.router.add_post("/api/transcribe", handle_transcribe)
    app.router.add_get("/api/jobs/{job_id}", handle_job_status)
    app.router.add_post("/api/video-info", handle_video_info)
    app.router.add_post("/api/download", handle_start_download)
    app.router.add_get("/api/downloads/{job_id}", handle_download_status)
    app.router.add_post("/api/downloads/{job_id}/cancel", handle_cancel_download)
    app.router.add_get("/api/downloads/{job_id}/file", handle_download_file)
    app.router.add_delete("/api/cache", handle_clear_cache)
    return app


def main() -> None:
    log.info("Starting YouTube RU Subtitles Whisper Server on http://%s:%d", HOST, PORT)
    log.info(
        "Capabilities -> whisper=%s, yt-dlp=%s, ffmpeg=%s, device=%s (%s)",
        WHISPER_AVAILABLE,
        yt_dlp is not None,
        bool(FFMPEG_PATH),
        whisper_mgr.device,
        whisper_mgr.gpu_name or "CPU",
    )
    app = create_app()
    web.run_app(app, host=HOST, port=PORT, print=None)


if __name__ == "__main__":
    main()
