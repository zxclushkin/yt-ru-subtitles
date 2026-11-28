import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

from aiohttp.test_utils import AioHTTPTestCase

SERVER_DIR = Path(__file__).resolve().parent.parent / "server"
sys.path.insert(0, str(SERVER_DIR))

import server  # noqa: E402
import music_pipeline  # noqa: E402
import downloader  # noqa: E402


class TestServerHelpers(unittest.TestCase):
    def test_pick_english_subtitle_track_prefers_manual_en(self):
        info = {
            "subtitles": {
                "fr": [{"ext": "json3", "url": "https://example.com/fr"}],
                "en-GB": [{"ext": "json3", "url": "https://example.com/en-gb"}],
                "en": [{"ext": "vtt", "url": "https://example.com/en.vtt"}, {"ext": "json3", "url": "https://example.com/en.json3"}],
            },
            "automatic_captions": {
                "en": [{"ext": "json3", "url": "https://example.com/auto-en.json3"}],
            },
        }
        picked = server.pick_english_subtitle_track(info)
        self.assertEqual(picked, ("https://example.com/en.json3", False, "en"))

    def test_pick_english_subtitle_track_falls_back_to_auto(self):
        info = {
            "subtitles": {},
            "automatic_captions": {
                "en": [{"ext": "json3", "url": "https://example.com/auto-en.json3"}],
            },
        }
        picked = server.pick_english_subtitle_track(info)
        self.assertEqual(picked, ("https://example.com/auto-en.json3", True, "en"))

    def test_split_whisper_segment_splits_long_speech_by_words(self):
        words = []
        t = 0.0
        sample = (
            "This is a very long sentence that goes on for a while, "
            "and it should definitely be split cleanly into two readable subtitle chunks."
        ).split()
        for w in sample:
            words.append(SimpleNamespace(word=" " + w, start=t, end=t + 0.35))
            t += 0.36
        seg = SimpleNamespace(start=0.0, end=t, text=" ".join(sample), words=words)

        chunks = server.split_whisper_segment(seg, max_chars=75, max_dur=5.0)
        self.assertGreaterEqual(len(chunks), 2)
        for ch in chunks:
            self.assertLessEqual(len(ch["text"]), 75)
            self.assertGreater(ch["end"], ch["start"])
            # Per-word timings are attached and stay aligned 1:1 with the chunk text
            self.assertEqual(len(ch["words"]), len(ch["text"].split()))
        self.assertEqual(" ".join(c["text"] for c in chunks), " ".join(sample))

    def test_short_segment_keeps_word_timings(self):
        words = [
            SimpleNamespace(word=" Sit", start=1.0, end=1.3),
            SimpleNamespace(word=" down", start=1.35, end=1.8),
        ]
        seg = SimpleNamespace(start=1.0, end=1.8, text=" Sit down", words=words)
        chunks = server.split_whisper_segment(seg)
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0]["text"], "Sit down")
        self.assertEqual([w["text"] for w in chunks[0]["words"]], ["Sit", "down"])

    def test_hallucination_filter(self):
        def mk(text, no_speech=0.1, logprob=-0.3):
            return SimpleNamespace(text=text, no_speech_prob=no_speech, avg_logprob=logprob)

        self.assertTrue(server.is_whisper_hallucination(mk(" Thank you.")))
        self.assertTrue(server.is_whisper_hallucination(mk(" We'll be right back.")))
        self.assertTrue(server.is_whisper_hallucination(mk("Outro music")))
        self.assertTrue(server.is_whisper_hallucination(mk("Weak in a", no_speech=0.9, logprob=-1.2)))
        self.assertTrue(server.is_whisper_hallucination(mk("BADDY", no_speech=0.4, logprob=-0.95)))
        self.assertTrue(server.is_whisper_hallucination(mk("Hey", no_speech=0.72, logprob=-0.4)))
        self.assertFalse(server.is_whisper_hallucination(mk("Bitch, be humble, sit down")))
        self.assertFalse(server.is_whisper_hallucination(mk("Thank you for the opportunity, man")))

    def test_build_initial_prompt_strips_video_noise(self):
        self.assertEqual(
            server.build_initial_prompt("IDK & Eminem — WELCOME (Prd. By J Dilla) [Official Music Video]"),
            "IDK & Eminem — WELCOME",
        )
        self.assertIsNone(server.build_initial_prompt(""))

    def test_music_pipeline_detection_and_lrc_alignment(self):
        self.assertTrue(
            music_pipeline.is_likely_music_video(
                "IDK & Eminem — WELCOME (Prd. By J Dilla) [Official Music Video]", "IDK", {}, 162.0
            )
        )
        self.assertFalse(
            music_pipeline.is_likely_music_video(
                "It's a Double Entendre | Ep. 1 - Podcast", "Shady Podcast", {}, 2400.0
            )
        )
        artist, track, queries = music_pipeline.parse_artist_and_track(
            "IDK & Eminem — WELCOME (Prd. By J Dilla) [Official Music Video]", "IDK"
        )
        self.assertEqual(artist, "IDK & Eminem")
        self.assertEqual(track, "WELCOME")
        self.assertIn("IDK WELCOME", queries)

        sample_lrc = (
            "[00:01.00] I remember syrup sandwiches and crime allowances\n"
            "[00:04.50] Finesse a fella with some counterfeits\n"
            "[00:08.00] Parmesan where my accountant lives\n"
        )
        # Simulate music video where song starts +13.5s later due to intro skit
        whisper_words = [
            (14.5, "remember"),
            (14.9, "syrup"),
            (15.3, "sandwiches"),
            (15.8, "and"),
            (16.1, "crime"),
            (16.5, "allowances"),
            (18.0, "finesse"),
            (18.4, "a"),
            (18.6, "fella"),
            (21.5, "parmesan"),
            (21.9, "where"),
            (22.2, "my"),
            (22.5, "accountant"),
        ]
        offset, hits = music_pipeline.align_lrc_with_whisper_words(sample_lrc, whisper_words, 184.0)
        self.assertIsNotNone(offset)
        self.assertGreaterEqual(hits, 3)
        self.assertAlmostEqual(offset, 13.5, delta=0.8)

        shifted = music_pipeline.parse_lrc_lines(sample_lrc, total_duration_sec=184.0, offset_sec=offset)
        self.assertEqual(len(shifted), 3)
        self.assertAlmostEqual(shifted[0]["start"], 14.5, delta=0.8)

    def test_parse_lrc_lines_blank_markers_and_trim_colliding_intro(self):
        # Empty LRC timestamp markers (e.g. We Will Rock You [01:31.14]) must not chop sung line < 2.6s,
        # while still respecting real instrumental gaps before the next lyric.
        lrc = (
            "[00:24.16] We will, we will rock you\n"
            "[00:27.32] \n"
            "[00:30.40] We will, we will rock you\n"
            "[00:31.50] \n"
        )
        segs = music_pipeline.parse_lrc_lines(lrc, total_duration_sec=135.0, offset_sec=5.3)
        self.assertEqual(len(segs), 2)
        self.assertAlmostEqual(segs[0]["start"], 29.46, delta=0.05)
        self.assertAlmostEqual(segs[0]["end"], 32.62, delta=0.1)
        # Second line has blank marker only 1.1s later -> preserved for at least 2.6s
        self.assertGreaterEqual(segs[1]["end"] - segs[1]["start"], 2.55)

        # Album-only early ad-lib colliding with spoken MV intro gets trimmed
        aligned_lrc = [
            {"start": 6.29, "end": 9.0, "text": "You are appreciated"},
            {"start": 12.15, "end": 14.24, "text": "When I was young, me and my mama had beef"},
        ]
        whisper_segs = [
            {"start": 1.3, "end": 9.6, "text": "When I was pregnant in jail I thought I was gonna have a baby"},
            {"start": 12.2, "end": 14.3, "text": "When I was young me and my mama had beef"},
        ]
        trimmed = music_pipeline.trim_colliding_lrc_intro(aligned_lrc, whisper_segs)
        self.assertEqual(len(trimmed), 1)
        self.assertEqual(trimmed[0]["text"], "When I was young, me and my mama had beef")

    def test_downloader_url_normalization_filename_and_format_summary(self):
        # Supports youtube.com/watch, youtu.be, shorts, live, and rejects non-YouTube URLs
        self.assertEqual(
            downloader.normalize_youtube_url("https://youtu.be/-tJYN-eG1zk?t=12"),
            ("-tJYN-eG1zk", "https://www.youtube.com/watch?v=-tJYN-eG1zk"),
        )
        self.assertEqual(
            downloader.normalize_youtube_url("https://www.youtube.com/shorts/abcDEF12345"),
            ("abcDEF12345", "https://www.youtube.com/watch?v=abcDEF12345"),
        )
        self.assertEqual(downloader.normalize_youtube_url("https://evil.example.com/watch?v=12345678901"), (None, None))

        # Safe filename & RFC 5987 Content-Disposition for Cyrillic/Windows forbidden chars
        safe = downloader.sanitize_filename('Queen: "We Will Rock You" / Клип?', "mp4")
        self.assertEqual(safe, "Queen We Will Rock You Клип.mp4")
        cd = downloader.build_content_disposition(safe)
        self.assertIn("attachment;", cd)
        self.assertIn("filename*=UTF-8''", cd)

        # Deduplicated format summarization
        fake_info = {
            "id": "-tJYN-eG1zk",
            "title": "Queen - We Will Rock You",
            "channel": "Queen Official",
            "duration": 135,
            "thumbnail": "https://i.ytimg.com/vi/-tJYN-eG1zk/maxresdefault.jpg",
            "formats": [
                {"vcodec": "none", "acodec": "mp4a.40.2", "ext": "m4a", "filesize": 2_200_000, "abr": 128},
                {"vcodec": "avc1.640028", "acodec": "none", "ext": "mp4", "height": 1080, "fps": 30, "filesize": 20_000_000, "tbr": 1200},
                {"vcodec": "vp9", "acodec": "none", "ext": "webm", "height": 1080, "fps": 30, "filesize": 18_000_000, "tbr": 1100},
                {"vcodec": "avc1.4d401f", "acodec": "none", "ext": "mp4", "height": 720, "fps": 30, "filesize": 10_000_000, "tbr": 600},
            ],
        }
        summary = downloader.summarize_video_formats(fake_info)
        self.assertEqual(summary["durationSec"], 135)
        self.assertEqual([q["id"] for q in summary["qualities"]], ["1080", "720"])
        self.assertEqual(summary["qualities"][0]["estBytes"], 22_200_000)
        self.assertEqual(len(summary["audioOptions"]), 2)

        # Format selector builds H.264+AAC priority for <=1080p and MP3 extractor for audio_mp3
        opts_1080 = downloader.build_ytdlp_options("video", "1080", "out.%(ext)s")
        self.assertIn("avc1", opts_1080["format"])
        self.assertEqual(opts_1080["merge_output_format"], "mp4")
        opts_mp3 = downloader.build_ytdlp_options("audio_mp3", "best", "out.%(ext)s")
        self.assertEqual(opts_mp3["postprocessors"][0]["preferredcodec"], "mp3")


class TestServerEndpoints(AioHTTPTestCase):
    async def get_application(self):
        return server.create_app()

    async def test_health_and_cors_headers(self):
        resp = await self.client.request(
            "GET",
            "/api/health",
            headers={"Origin": "chrome-extension://abcdef123456"},
        )
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "chrome-extension://abcdef123456")
        data = await resp.json()
        self.assertTrue(data["ok"])
        self.assertIn("models", data)

    async def test_options_preflight(self):
        resp = await self.client.request(
            "OPTIONS",
            "/api/transcribe",
            headers={"Origin": "https://www.youtube.com"},
        )
        self.assertEqual(resp.status, 204)
        self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "https://www.youtube.com")

    async def test_unknown_job_returns_404_with_cors(self):
        resp = await self.client.request(
            "GET",
            "/api/jobs/nonexistent_id",
            headers={"Origin": "chrome-extension://xyz"},
        )
        self.assertEqual(resp.status, 404)
        self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "chrome-extension://xyz")

    async def test_download_endpoints_validation_and_file_serving(self):
        bad = await self.client.post("/api/download", json={"url": "https://not-youtube.com/watch?v=12345678901"})
        self.assertEqual(bad.status, 400)

        missing = await self.client.get("/api/downloads/no_such_job")
        self.assertEqual(missing.status, 404)

        # Verify completed download job streams file with RFC 5987 header and hides internal filePath
        sample_file = server.DOWNLOADS_DIR / "unit_test_sample.mp4"
        sample_file.write_bytes(b"FAKE_MP4_DATA_12345")
        job_id = "unit_test_dl_job"
        try:
            with server.download_jobs_lock:
                server.download_jobs[job_id] = {
                    "jobId": job_id,
                    "videoId": "-tJYN-eG1zk",
                    "status": "completed",
                    "stage": "completed",
                    "progress": 100,
                    "filename": "Queen Клип [720p].mp4",
                    "filePath": str(sample_file),
                    "fileSize": 19,
                    "ext": "mp4",
                }
            st = await self.client.get(f"/api/downloads/{job_id}")
            self.assertEqual(st.status, 200)
            st_data = await st.json()
            self.assertNotIn("filePath", st_data)
            self.assertEqual(st_data["downloadUrl"], f"/api/downloads/{job_id}/file")

            file_resp = await self.client.get(f"/api/downloads/{job_id}/file")
            self.assertEqual(file_resp.status, 200)
            self.assertIn("filename*=UTF-8''", file_resp.headers.get("Content-Disposition", ""))
            body = await file_resp.read()
            self.assertEqual(body, b"FAKE_MP4_DATA_12345")
        finally:
            with server.download_jobs_lock:
                server.download_jobs.pop(job_id, None)
            if sample_file.exists():
                sample_file.unlink()

    async def test_transcribe_uses_disk_cache_when_present(self):
        orig_whisper_avail = server.WHISPER_AVAILABLE
        server.WHISPER_AVAILABLE = True
        cache_file = server.whisper_cache_path("testVid1234", "small")
        try:
            cache_file.write_text(
                json.dumps(
                    {
                        "videoId": "testVid1234",
                        "model": "small",
                        "title": "Sample Video",
                        "durationSec": 12.0,
                        "segments": [{"start": 0.5, "end": 2.5, "text": "Cached speech."}],
                    }
                ),
                encoding="utf-8",
            )
            resp = await self.client.post(
                "/api/transcribe",
                json={
                    "videoId": "testVid1234",
                    "url": "https://www.youtube.com/watch?v=testVid1234",
                    "model": "small",
                },
            )
            self.assertEqual(resp.status, 200)
            payload = await resp.json()
            self.assertTrue(payload.get("cached"))
            job_resp = await self.client.get(f"/api/jobs/{payload['jobId']}")
            self.assertEqual(job_resp.status, 200)
            job_data = await job_resp.json()
            self.assertEqual(job_data["status"], "completed")
            self.assertEqual(job_data["segments"][0]["text"], "Cached speech.")
        finally:
            server.WHISPER_AVAILABLE = orig_whisper_avail
            if cache_file.exists():
                cache_file.unlink()


if __name__ == "__main__":
    unittest.main()
