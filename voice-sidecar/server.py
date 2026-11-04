"""
NEXUS voice sidecar — local speech-to-text and text-to-speech over HTTP, bound to 127.0.0.1.

  GET  /health          -> which engines are configured / loaded
  POST /stt             -> body: raw audio (webm/ogg/wav) ; returns {"text", "language", "duration"}
  POST /tts             -> body: {"text": "...", "voice": "..."} ; returns audio/wav

Engines (all optional, loaded lazily on first use, nothing is downloaded unless you allow it):
  STT  faster-whisper (MIT)   NEXUS_STT_MODEL=base.en | small | <path to a CTranslate2 model dir>
  TTS  kokoro-onnx (MIT; Kokoro weights Apache-2.0)  NEXUS_KOKORO_MODEL=<kokoro-v1.0.onnx> NEXUS_KOKORO_VOICES=<voices-v1.0.bin>
       piper (GPL-3.0) — run as a separate executable, never imported: NEXUS_PIPER_EXE=<piper.exe> NEXUS_PIPER_MODEL=<voice.onnx>

Run:  python server.py            (see JARVIS_SETUP_WINDOWS.md)
"""
import io, json, os, subprocess, sys, tempfile, threading, time, wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("NEXUS_VOICE_HOST", "127.0.0.1")
PORT = int(os.environ.get("NEXUS_VOICE_PORT", "8765"))
MAX_AUDIO = 15 * 1024 * 1024
STT_MODEL = os.environ.get("NEXUS_STT_MODEL", "base.en")
STT_DEVICE = os.environ.get("NEXUS_STT_DEVICE", "auto")          # auto | cpu | cuda
STT_COMPUTE = os.environ.get("NEXUS_STT_COMPUTE", "default")     # int8 on CPU, float16 on CUDA, etc.
ALLOW_DOWNLOAD = os.environ.get("NEXUS_ALLOW_MODEL_DOWNLOAD", "0") == "1"
TTS_ENGINE = os.environ.get("NEXUS_TTS_ENGINE", "kokoro")         # kokoro | piper | none
KOKORO_MODEL = os.environ.get("NEXUS_KOKORO_MODEL", "")
KOKORO_VOICES = os.environ.get("NEXUS_KOKORO_VOICES", "")
KOKORO_VOICE = os.environ.get("NEXUS_KOKORO_VOICE", "bm_george")
PIPER_EXE = os.environ.get("NEXUS_PIPER_EXE", "")
PIPER_MODEL = os.environ.get("NEXUS_PIPER_MODEL", "")

_lock = threading.Lock()
_stt = None
_kokoro = None


def load_stt():
    global _stt
    with _lock:
        if _stt is None:
            try:
                from faster_whisper import WhisperModel
            except ImportError as e:
                raise RuntimeError("faster-whisper is not installed: pip install -r requirements.txt") from e
            is_path = os.path.isdir(STT_MODEL)
            if not is_path and not ALLOW_DOWNLOAD:
                # Only use an already-cached model unless downloads were explicitly allowed.
                os.environ.setdefault("HF_HUB_OFFLINE", "1")
            t = time.time()
            _stt = WhisperModel(STT_MODEL, device=STT_DEVICE, compute_type=STT_COMPUTE, local_files_only=not (ALLOW_DOWNLOAD or is_path))
            print(f"[stt] loaded {STT_MODEL} on {STT_DEVICE} in {time.time() - t:.1f}s", flush=True)
    return _stt


def load_kokoro():
    global _kokoro
    with _lock:
        if _kokoro is None:
            if not (KOKORO_MODEL and KOKORO_VOICES and os.path.exists(KOKORO_MODEL) and os.path.exists(KOKORO_VOICES)):
                raise RuntimeError("Kokoro model files not configured: set NEXUS_KOKORO_MODEL and NEXUS_KOKORO_VOICES")
            from kokoro_onnx import Kokoro
            _kokoro = Kokoro(KOKORO_MODEL, KOKORO_VOICES)
    return _kokoro


def wav_bytes(samples, sr):
    import numpy as np
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm)
    return buf.getvalue()


def synth(text, voice):
    if TTS_ENGINE == "kokoro":
        k = load_kokoro()
        samples, sr = k.create(text, voice=voice or KOKORO_VOICE, speed=1.0, lang="en-gb" if (voice or KOKORO_VOICE).startswith("b") else "en-us")
        return wav_bytes(samples, sr)
    if TTS_ENGINE == "piper":
        if not (PIPER_EXE and PIPER_MODEL):
            raise RuntimeError("Piper not configured: set NEXUS_PIPER_EXE and NEXUS_PIPER_MODEL")
        # Separate process (GPL-3.0): text in on stdin, WAV out on stdout. No shell, fixed argv.
        p = subprocess.run([PIPER_EXE, "--model", PIPER_MODEL, "--output_file", "-"], input=text.encode("utf-8"), capture_output=True, timeout=60)
        if p.returncode != 0:
            raise RuntimeError("piper failed: " + p.stderr.decode("utf-8", "replace")[-300:])
        return p.stdout
    raise RuntimeError("TTS engine is 'none'")


class H(BaseHTTPRequestHandler):
    server_version = "nexus-voice/1"

    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)

    def _body(self):
        n = int(self.headers.get("content-length") or 0)
        if n <= 0 or n > MAX_AUDIO:
            raise ValueError("missing or oversized body")
        return self.rfile.read(n)

    def do_GET(self):
        if self.path != "/health":
            return self._json(404, {"error": "not found"})
        self._json(200, {
            "ok": True,
            "stt": f"faster-whisper {STT_MODEL} ({STT_DEVICE},{STT_COMPUTE}){' loaded' if _stt else ''}",
            "tts": TTS_ENGINE + (f" {KOKORO_VOICE}" if TTS_ENGINE == "kokoro" else ""),
            "downloads_allowed": ALLOW_DOWNLOAD,
        })

    def do_POST(self):
        try:
            if self.path == "/stt":
                audio = self._body()
                suffix = ".webm" if "webm" in (self.headers.get("content-type") or "") else ".ogg" if "ogg" in (self.headers.get("content-type") or "") else ".wav"
                with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as f:
                    f.write(audio); path = f.name
                try:
                    t = time.time()
                    segs, info = load_stt().transcribe(path, beam_size=1, vad_filter=True, language=os.environ.get("NEXUS_STT_LANGUAGE") or None)
                    text = " ".join(s.text.strip() for s in segs).strip()
                    return self._json(200, {"text": text, "language": info.language, "duration": round(info.duration, 2), "elapsed_s": round(time.time() - t, 2)})
                finally:
                    os.unlink(path)
            if self.path == "/tts":
                req = json.loads(self._body() or b"{}")
                text = str(req.get("text", ""))[:2000].strip()
                if not text:
                    return self._json(400, {"error": "empty text"})
                wav = synth(text, str(req.get("voice") or ""))
                self.send_response(200); self.send_header("content-type", "audio/wav"); self.send_header("content-length", str(len(wav))); self.end_headers(); self.wfile.write(wav)
                return
            self._json(404, {"error": "not found"})
        except (ValueError, json.JSONDecodeError) as e:
            self._json(400, {"error": str(e)})
        except Exception as e:  # engine not installed / not configured / failed
            self._json(503, {"error": str(e)})

    def log_message(self, fmt, *args):
        sys.stderr.write("[voice] " + (fmt % args) + "\n")


if __name__ == "__main__":
    if HOST not in ("127.0.0.1", "localhost", "::1") and os.environ.get("NEXUS_VOICE_ALLOW_LAN") != "1":
        sys.exit("Refusing to bind the voice sidecar to a non-loopback address (set NEXUS_VOICE_ALLOW_LAN=1 to override).")
    print(f"NEXUS voice sidecar on http://{HOST}:{PORT}  stt={STT_MODEL}  tts={TTS_ENGINE}", flush=True)
    ThreadingHTTPServer((HOST, PORT), H).serve_forever()
