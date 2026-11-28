import logging
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, quote, urlparse

log = logging.getLogger("yt_ru_downloader")


def detect_js_runtimes() -> Dict[str, Dict[str, Any]]:
    """Detect available JS runtimes (node/deno) for yt-dlp YouTube EJS extraction."""
    runtimes: Dict[str, Dict[str, Any]] = {}
    if shutil.which("deno"):
        runtimes["deno"] = {}
    if shutil.which("node"):
        runtimes["node"] = {}
    return runtimes

ALLOWED_VIDEO_QUALITIES = ("best", "2160", "1440", "1080", "720", "480", "360")
ALLOWED_DOWNLOAD_MODES = ("video", "audio_mp3", "audio_m4a")
STANDARD_HEIGHTS = (2160, 1440, 1080, 720, 480, 360)

HEIGHT_LABELS: Dict[int, str] = {
    2160: "4K",
    1440: "2K",
    1080: "Full HD",
    720: "HD",
    480: "SD",
    360: "Эконом",
}

INVALID_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
WHITESPACE_RE = re.compile(r"\s+")
YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
}
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,32}$")


class DownloadCancelledError(Exception):
    """Raised inside yt-dlp hooks when a user cancels an active download job."""


def normalize_youtube_url(raw_url: str, video_id: str = "") -> Tuple[Optional[str], Optional[str]]:
    """Validate and normalize a YouTube URL or bare videoId into (video_id, canonical_url)."""
    raw_url = (raw_url or "").strip()
    video_id = (video_id or "").strip()

    if raw_url:
        try:
            parsed = urlparse(raw_url)
        except Exception:
            return None, None
        host = (parsed.hostname or "").lower()
        if parsed.scheme not in ("http", "https") or host not in YOUTUBE_HOSTS:
            return None, None

        vid = ""
        if host in ("youtu.be", "www.youtu.be"):
            seg = (parsed.path or "").strip("/").split("/")[0]
            vid = seg
        else:
            qs = parse_qs(parsed.query)
            if "v" in qs and qs["v"]:
                vid = qs["v"][0]
            else:
                m = re.match(r"^/(?:shorts|live|embed)/([A-Za-z0-9_-]{6,32})", parsed.path or "")
                if m:
                    vid = m.group(1)

        if vid and VIDEO_ID_RE.match(vid):
            return vid, f"https://www.youtube.com/watch?v={vid}"
        if video_id and VIDEO_ID_RE.match(video_id):
            return video_id, f"https://www.youtube.com/watch?v={video_id}"
        return None, None

    if video_id and VIDEO_ID_RE.match(video_id):
        return video_id, f"https://www.youtube.com/watch?v={video_id}"
    return None, None


def sanitize_filename(title: str, ext: str, fallback: str = "youtube_video") -> str:
    """Create a safe Windows/macOS/Linux filename with extension."""
    clean_ext = re.sub(r"[^a-zA-Z0-9]+", "", (ext or "mp4")).lower() or "mp4"
    base = INVALID_FILENAME_RE.sub(" ", str(title or ""))
    base = WHITESPACE_RE.sub(" ", base).strip(" ._")
    if not base:
        base = fallback
    if len(base) > 105:
        base = base[:105].rstrip(" ._")
    # Avoid reserved Windows device names
    if base.upper() in {
        "CON", "PRN", "AUX", "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }:
        base = f"{base}_video"
    return f"{base}.{clean_ext}"


def build_content_disposition(filename: str) -> str:
    """Build RFC 5987 Content-Disposition header supporting UTF-8/Cyrillic names cleanly."""
    ascii_fallback = re.sub(r"[^\x20-\x7e]+", "_", filename).replace('"', "'").strip(" _")
    if not ascii_fallback or ascii_fallback.startswith("."):
        ext = Path(filename).suffix or ".mp4"
        ascii_fallback = f"youtube_video{ext}"
    utf8_quoted = quote(filename, safe="")
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{utf8_quoted}'


def _estimate_format_bytes(fmt: Dict[str, Any], duration_sec: float) -> int:
    size = fmt.get("filesize") or fmt.get("filesize_approx")
    if size and size > 0:
        return int(size)
    tbr = fmt.get("tbr") or fmt.get("vbr") or fmt.get("abr")
    if tbr and duration_sec > 0:
        return int(float(tbr) * 1000.0 / 8.0 * duration_sec)
    return 0


def summarize_video_formats(info: Dict[str, Any]) -> Dict[str, Any]:
    """Summarize raw yt-dlp info_dict into clean deduplicated video/audio download choices."""
    duration = float(info.get("duration") or 0.0)
    formats = info.get("formats") or []

    # Best audio stream estimates
    best_audio_bytes = 0
    best_m4a_bytes = 0
    for f in formats:
        vcodec = f.get("vcodec") or "none"
        acodec = f.get("acodec") or "none"
        if vcodec == "none" and acodec != "none":
            est = _estimate_format_bytes(f, duration)
            if est > best_audio_bytes:
                best_audio_bytes = est
            if (f.get("ext") == "m4a" or str(acodec).startswith("mp4a")) and est > best_m4a_bytes:
                best_m4a_bytes = est

    # Group video streams by closest standard height bucket
    buckets: Dict[int, Dict[str, Any]] = {}
    for f in formats:
        vcodec = f.get("vcodec") or "none"
        if vcodec == "none":
            continue
        height = int(f.get("height") or 0)
        if height < 240:
            continue

        # Map exact or slightly non-standard aspect heights (e.g. 1072 -> 1080)
        bucket = None
        for std_h in STANDARD_HEIGHTS:
            if height >= std_h - 40:
                bucket = std_h
                break
        if bucket is None:
            continue

        fps = int(round(float(f.get("fps") or 0)))
        is_h264 = str(vcodec).startswith("avc1")
        has_audio = (f.get("acodec") or "none") != "none"
        video_bytes = _estimate_format_bytes(f, duration)
        est_total = video_bytes if has_audio else (video_bytes + (best_m4a_bytes or best_audio_bytes))

        # Prefer H.264 for <=1080p for universal MP4 playback; otherwise prefer highest fps/tbr
        rank = (
            1 if (bucket <= 1080 and is_h264) else 0,
            1 if fps >= 50 else 0,
            float(f.get("tbr") or 0.0),
        )
        prev = buckets.get(bucket)
        if prev is None or rank > prev["_rank"]:
            tag = HEIGHT_LABELS.get(bucket, "")
            fps_tag = "60" if fps >= 50 else ""
            label = f"{bucket}p{fps_tag}" + (f" · {tag}" if tag else "")
            buckets[bucket] = {
                "id": str(bucket),
                "height": bucket,
                "fps": fps or 30,
                "label": label,
                "ext": "mp4",
                "estBytes": int(est_total),
                "_rank": rank,
            }

    qualities: List[Dict[str, Any]] = []
    for std_h in STANDARD_HEIGHTS:
        if std_h in buckets:
            item = dict(buckets[std_h])
            item.pop("_rank", None)
            qualities.append(item)

    if not qualities:
        qualities = [
            {"id": "best", "height": 1080, "fps": 30, "label": "Максимум (MP4)", "ext": "mp4", "estBytes": 0},
            {"id": "720", "height": 720, "fps": 30, "label": "720p · HD", "ext": "mp4", "estBytes": 0},
        ]

    est_mp3_bytes = int(320 * 1000 / 8 * duration) if duration > 0 else best_audio_bytes
    est_m4a_bytes = best_m4a_bytes or best_audio_bytes or (int(128 * 1000 / 8 * duration) if duration > 0 else 0)

    return {
        "videoId": str(info.get("id") or ""),
        "title": str(info.get("title") or "").strip(),
        "channel": str(info.get("channel") or info.get("uploader") or "").strip(),
        "durationSec": int(round(duration)),
        "thumbnail": str(info.get("thumbnail") or ""),
        "qualities": qualities,
        "audioOptions": [
            {"id": "audio_mp3", "label": "MP3 · 320 kbps", "ext": "mp3", "estBytes": est_mp3_bytes},
            {"id": "audio_m4a", "label": "M4A · Оригинал AAC", "ext": "m4a", "estBytes": est_m4a_bytes},
        ],
    }


def build_ytdlp_options(
    mode: str,
    quality: str,
    out_template: str,
    ffmpeg_path: Optional[str] = None,
) -> Dict[str, Any]:
    """Build yt-dlp options dictionary for video MP4 or audio MP3/M4A downloads."""
    mode = mode if mode in ALLOWED_DOWNLOAD_MODES else "video"
    quality = quality if quality in ALLOWED_VIDEO_QUALITIES else "1080"

    opts: Dict[str, Any] = {
        "outtmpl": out_template,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 25,
        "retries": 5,
        "fragment_retries": 5,
        "concurrent_fragment_downloads": 4,
    }
    js_runtimes = detect_js_runtimes()
    if js_runtimes:
        opts["js_runtimes"] = js_runtimes
    if ffmpeg_path:
        opts["ffmpeg_location"] = str(Path(ffmpeg_path).parent)

    if mode == "audio_mp3":
        opts["format"] = "bestaudio/best"
        opts["postprocessors"] = [
            {
                "key": "FFmpegExtractAudio",
                "preferredcodec": "mp3",
                "preferredquality": "320",
            }
        ]
    elif mode == "audio_m4a":
        opts["format"] = "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio/best"
        opts["postprocessors"] = [
            {
                "key": "FFmpegExtractAudio",
                "preferredcodec": "m4a",
                "preferredquality": "0",
            }
        ]
    else:
        opts["merge_output_format"] = "mp4"
        if quality == "best":
            opts["format"] = "bestvideo+bestaudio/best"
            opts["format_sort"] = ["res", "fps", "vcodec:h264", "acodec:aac"]
        else:
            h = int(quality)
            if h <= 1080:
                opts["format"] = (
                    f"bestvideo[height<={h}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/"
                    f"bestvideo[height<={h}][ext=mp4]+bestaudio[ext=m4a]/"
                    f"bestvideo[height<={h}]+bestaudio/"
                    f"best[height<={h}]/best"
                )
            else:
                opts["format"] = (
                    f"bestvideo[height<={h}]+bestaudio/"
                    f"best[height<={h}]/best"
                )
                opts["format_sort"] = [f"res:{h}", "fps", "vcodec:h264", "acodec:aac"]

    return opts


def embed_soft_subtitles_mp4(
    video_path: Path,
    srt_text: str,
    ffmpeg_path: Optional[str],
    downloads_dir: Path,
    job_id: str,
) -> Path:
    """Mux UTF-8 SRT subtitles as a toggleable soft subtitle track inside MP4 without re-encoding."""
    if not ffmpeg_path or not srt_text or not srt_text.strip() or video_path.suffix.lower() != ".mp4":
        return video_path

    srt_path = downloads_dir / f"{job_id}.subs.srt"
    out_path = downloads_dir / f"{job_id}_subbed.mp4"
    try:
        srt_path.write_text(srt_text, encoding="utf-8")
        cmd = [
            ffmpeg_path,
            "-y",
            "-nostdin",
            "-i",
            str(video_path),
            "-sub_charenc",
            "UTF-8",
            "-i",
            str(srt_path),
            "-map",
            "0:v",
            "-map",
            "0:a?",
            "-map",
            "1:0",
            "-c:v",
            "copy",
            "-c:a",
            "copy",
            "-c:s",
            "mov_text",
            "-metadata:s:s:0",
            "language=rus",
            "-metadata:s:s:0",
            "title=YouTube RU Subtitles",
            "-movflags",
            "+faststart",
            str(out_path),
        ]
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
        if res.returncode == 0 and out_path.is_file() and out_path.stat().st_size > 1024:
            try:
                video_path.unlink()
            except OSError:
                pass
            return out_path
        log.warning("Subtitle muxing returned code %s; keeping original video", res.returncode)
    except Exception as exc:
        log.warning("Subtitle muxing failed (%s); keeping original video", exc)
    finally:
        for leftover in (srt_path,):
            try:
                if leftover.exists():
                    leftover.unlink()
            except OSError:
                pass
        if out_path.exists() and video_path.exists():
            try:
                out_path.unlink()
            except OSError:
                pass

    return video_path


def cleanup_old_downloads(downloads_dir: Path, max_age_sec: int = 1800, keep_prefixes: Optional[set] = None) -> int:
    """Remove finished/temp downloaded files older than max_age_sec to avoid filling disk."""
    removed = 0
    now = time.time()
    keep_prefixes = keep_prefixes or set()
    if not downloads_dir.is_dir():
        return 0
    for f in downloads_dir.iterdir():
        if not f.is_file():
            continue
        if any(f.name.startswith(pref) for pref in keep_prefixes):
            continue
        try:
            age = now - f.stat().st_mtime
            if age > max_age_sec:
                f.unlink()
                removed += 1
        except OSError:
            pass
    return removed


def find_downloaded_artifact(downloads_dir: Path, job_id: str, preferred_path: Optional[str] = None) -> Optional[Path]:
    """Locate the final downloaded media file for a job_id."""
    if preferred_path:
        p = Path(preferred_path)
        if p.is_file() and p.stat().st_size > 0:
            return p

    ignored_suffixes = {".part", ".ytdl", ".srt", ".tmp", ".temp"}
    preferred_exts = (".mp4", ".mp3", ".m4a", ".mkv", ".webm")
    candidates = [
        f
        for f in downloads_dir.glob(f"{job_id}*")
        if f.is_file() and f.suffix.lower() not in ignored_suffixes and not f.name.endswith(".part")
    ]
    if not candidates:
        return None
    for ext in preferred_exts:
        for c in candidates:
            if c.suffix.lower() == ext:
                return c
    return max(candidates, key=lambda p: p.stat().st_size)


def run_download_job_sync(
    yt_dlp_module: Any,
    downloads_dir: Path,
    ffmpeg_path: Optional[str],
    job_id: str,
    url: str,
    mode: str,
    quality: str,
    embed_subs: bool,
    subtitle_srt: str,
    hint_title: str,
    cancel_event: threading.Event,
    on_update: Callable[[Dict[str, Any]], None],
) -> Dict[str, Any]:
    """Execute a YouTube download job synchronously inside a worker thread."""
    out_template = str(downloads_dir / f"{job_id}.%(ext)s")
    ydl_opts = build_ytdlp_options(mode, quality, out_template, ffmpeg_path=ffmpeg_path)
    is_audio = mode in ("audio_mp3", "audio_m4a")
    state = {"stream_idx": 0, "final_filepath": None}

    def progress_hook(d: Dict[str, Any]) -> None:
        if cancel_event.is_set():
            raise DownloadCancelledError("Загрузка отменена")
        st = d.get("status")
        if st == "downloading":
            downloaded = int(d.get("downloaded_bytes") or 0)
            total = int(d.get("total_bytes") or d.get("total_bytes_estimate") or 0)
            speed = float(d.get("speed") or 0.0)
            eta = d.get("eta")
            frac = min(1.0, downloaded / total) if total > 0 else 0.0

            if is_audio:
                pct = int(5 + frac * 80)
                stage = "downloading_audio"
            elif state["stream_idx"] == 0:
                pct = int(5 + frac * 77)
                stage = "downloading_video"
            else:
                pct = int(82 + frac * 10)
                stage = "downloading_audio"

            on_update(
                {
                    "stage": stage,
                    "progress": max(4, min(94, pct)),
                    "downloadedBytes": downloaded,
                    "totalBytes": total,
                    "speedBytes": int(speed),
                    "etaSec": int(eta) if isinstance(eta, (int, float)) else None,
                }
            )
        elif st == "finished":
            if d.get("filename"):
                state["final_filepath"] = d["filename"]
            state["stream_idx"] += 1
            on_update(
                {
                    "stage": "merging" if not is_audio else "converting",
                    "progress": 93 if not is_audio else 88,
                    "speedBytes": 0,
                    "etaSec": None,
                }
            )

    def postprocessor_hook(d: Dict[str, Any]) -> None:
        if cancel_event.is_set():
            raise DownloadCancelledError("Загрузка отменена")
        st = d.get("status")
        if st == "started":
            on_update(
                {
                    "stage": "converting" if is_audio else "merging",
                    "progress": 94 if not is_audio else 92,
                    "speedBytes": 0,
                    "etaSec": None,
                }
            )
        elif st == "finished":
            fp = (d.get("info_dict") or {}).get("filepath")
            if fp:
                state["final_filepath"] = fp

    ydl_opts["progress_hooks"] = [progress_hook]
    ydl_opts["postprocessor_hooks"] = [postprocessor_hook]

    on_update({"stage": "preparing", "progress": 3})
    if cancel_event.is_set():
        raise DownloadCancelledError("Загрузка отменена")

    with yt_dlp_module.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=True) or {}
        title = str(info.get("title") or hint_title or "").strip()
        on_update({"title": title})
        requested = info.get("requested_downloads") or []
        if requested and isinstance(requested, list) and requested[0].get("filepath"):
            state["final_filepath"] = requested[0]["filepath"]

    if cancel_event.is_set():
        raise DownloadCancelledError("Загрузка отменена")

    artifact = find_downloaded_artifact(downloads_dir, job_id, state["final_filepath"])
    if not artifact or not artifact.is_file():
        raise RuntimeError("Файл не найден после завершения загрузки yt-dlp")

    subs_embedded = False
    if embed_subs and not is_audio and subtitle_srt and subtitle_srt.strip():
        on_update({"stage": "embedding_subs", "progress": 97})
        before_path = artifact
        artifact = embed_soft_subtitles_mp4(artifact, subtitle_srt, ffmpeg_path, downloads_dir, job_id)
        subs_embedded = artifact != before_path

    ext = artifact.suffix.lstrip(".") or ("mp3" if mode == "audio_mp3" else "m4a" if mode == "audio_m4a" else "mp4")
    quality_suffix = ""
    if not is_audio and quality != "best":
        quality_suffix = f" [{quality}p]"
    elif is_audio:
        quality_suffix = ""
    nice_name = sanitize_filename(f"{title}{quality_suffix}", ext, fallback=f"youtube_{job_id[:8]}")
    file_size = artifact.stat().st_size

    return {
        "title": title,
        "filePath": str(artifact),
        "filename": nice_name,
        "fileSize": file_size,
        "ext": ext,
        "subsEmbedded": subs_embedded,
    }
