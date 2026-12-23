#!/usr/bin/env python3
"""Local speech-to-text for the SpaceBot recorder agent, using faster-whisper.

Install once:   pip install faster-whisper
For an NVIDIA GPU also:   pip install nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*"
(the script finds those pip libraries by itself; no LD_LIBRARY_PATH is needed).

One file (the contract custom engines also follow):
    python3 whisper_local.py --audio chunk.wav --model auto --language en
    prints one JSON object on stdout:  {"words": [{"word", "start", "end"}], "text": "..."}

Many files, one model load (what the agent uses):
    python3 whisper_local.py --serve --model auto --language en --vocabulary Davis ...
    reads one JSON request per stdin line, {"id": 1, "audio": "chunk.wav"}, and answers one JSON
    line per request on stdout: {"id": 1, "words": [...], "text": "..."} or {"id": 1, "error": "..."}.
    The first line it prints is {"ready": true, "model": ..., "device": ..., "compute_type": ...}.
    Several --audio flags (without --serve) work too: one answer line per file, in order.

Times are seconds from the start of each audio file. Notes for the owner go to stderr, each line
starting with "whisper_local:". Exit code 3 means faster-whisper is not installed, 4 means ffmpeg
could not read the audio, 5 means no model could be loaded.

--model auto picks large-v3 (float16) when a working NVIDIA GPU is found, else a model that is
fast enough on a CPU (--cpu-model, default small, int8). If the GPU fails when the model loads or
at the first encode (a missing CUDA library only shows up then), it carries on on the CPU.
"""
import argparse
import glob
import json
import os
import subprocess
import sys
import time

SAMPLE_RATE = 16000
GPU_MODEL = "large-v3"
# Whisper reads at most 224 prompt tokens. Names are short, so this limit is generous and keeps
# the prompt from steering the decoder.
MAX_PROMPT_CHARS = 300
# faster-whisper's own temperature ladder: retry hotter when the output looks like a loop or has
# a poor average log-probability.
TEMPERATURES = (0.0, 0.2, 0.4, 0.6, 0.8, 1.0)


def note(message: str) -> None:
    print(f"whisper_local: {message}", file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- CUDA libraries


def nvidia_lib_dirs():
    """Folders with the pip-installed CUDA libraries (nvidia-cublas-cu12, nvidia-cudnn-cu12 ...)."""
    import importlib.util

    roots = []
    try:
        spec = importlib.util.find_spec("nvidia")
    except (ImportError, ValueError):
        spec = None
    if spec is not None and spec.submodule_search_locations:
        roots.extend(spec.submodule_search_locations)
    for entry in sys.path:
        candidate = os.path.join(entry, "nvidia")
        if os.path.isdir(candidate) and candidate not in roots:
            roots.append(candidate)
    dirs = []
    for root in roots:
        for lib in sorted(glob.glob(os.path.join(root, "*", "lib"))) + sorted(
            glob.glob(os.path.join(root, "*", "bin"))
        ):
            if os.path.isdir(lib) and lib not in dirs:
                dirs.append(lib)
    return dirs


def preload_nvidia_libs() -> list:
    """Load the pip CUDA libraries before ctranslate2 asks for them.

    Setting LD_LIBRARY_PATH inside a running process does nothing for the dynamic loader, but a
    library that is already loaded satisfies a later request for its name. So each library is
    opened by full path, dependencies first. Returns the file names that were loaded.
    """
    loaded = []
    dirs = nvidia_lib_dirs()
    if not dirs:
        return loaded
    if sys.platform == "win32":
        for d in dirs:
            try:
                os.add_dll_directory(d)
            except OSError:
                pass
        return loaded
    import ctypes

    order = ("libcudart", "libnvrtc", "libcublasLt", "libcublas", "libcudnn_graph", "libcudnn")
    files = []
    for d in dirs:
        files.extend(sorted(glob.glob(os.path.join(d, "lib*.so*"))))

    def rank(path: str) -> int:
        base = os.path.basename(path)
        for i, prefix in enumerate(order):
            if base.startswith(prefix + ".") or base.startswith(prefix + "-"):
                return i
        return len(order)

    for path in sorted(files, key=lambda p: (rank(p), p)):
        base = os.path.basename(path)
        # Only what ctranslate2 needs: the runtime, cuBLAS and cuDNN. The rest (nvblas, the
        # alternative nvrtc builds, cuDNN engines) is pulled in by those libraries when used.
        if not any(base.startswith(p + ".") for p in order):
            continue
        try:
            ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
            loaded.append(base)
        except OSError:
            pass
    return loaded


# --------------------------------------------------------------------------- audio


def decode_with_ffmpeg(path: str):
    """Read any audio file as 16 kHz mono float32 samples, using ffmpeg (which the agent needs anyway).

    faster-whisper can open files itself through PyAV, but PyAV releases do not always match the
    faster-whisper release or the Python version. Decoding here avoids that whole dependency.
    """
    import numpy as np

    out = subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-i", path,
            "-f", "f32le", "-ac", "1", "-ar", str(SAMPLE_RATE), "-",
        ],
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(out, dtype=np.float32)


# --------------------------------------------------------------------------- vocabulary


def build_prompt(terms) -> str:
    """A short prompt that spells the names and jargon the way the owner wants them.

    Whisper treats the prompt as the text that came just before, so it copies the spelling and
    style. It stays short and is a list, not a sentence: a long or chatty prompt is what makes the
    decoder invent text on silence.
    """
    seen = []
    for term in terms:
        term = " ".join(str(term).split())
        if term and term.lower() not in (t.lower() for t in seen):
            seen.append(term)
    if not seen:
        return ""
    prompt = "Glossary: " + ", ".join(seen) + "."
    if len(prompt) > MAX_PROMPT_CHARS:
        kept, size = [], len("Glossary: .")
        for term in seen:
            if size + len(term) + 2 > MAX_PROMPT_CHARS:
                break
            kept.append(term)
            size += len(term) + 2
        prompt = "Glossary: " + ", ".join(kept) + "."
    return prompt


# --------------------------------------------------------------------------- the engine


def is_gpu_failure(error: BaseException) -> bool:
    text = str(error).lower()
    return any(
        key in text
        for key in ("cuda", "cublas", "cudnn", "out of memory", "libcu", "device", "gpu", "nvrtc")
    )


class Engine:
    """Holds one loaded model, and falls back to the next choice when the GPU does not work."""

    def __init__(self, args):
        self.args = args
        self.model = None
        self.choice = None
        self.queue = self.plan()
        self.prompt = build_prompt(args.vocabulary or [])
        self.load_next()

    # What to try, in order. Each choice is (model, device, compute_type).
    def plan(self):
        a = self.args
        gpus = 0
        if a.device in ("auto", "cuda"):
            preload_nvidia_libs()
            try:
                import ctranslate2

                gpus = ctranslate2.get_cuda_device_count()
            except Exception as error:  # a broken install must not stop the CPU path
                note(f"could not ask for GPUs ({error})")
        explicit = a.compute_type not in ("", "default")
        cpu_model = a.cpu_model
        queue = []
        if a.model == "auto":
            if gpus:
                queue.append((GPU_MODEL, "cuda", a.compute_type if explicit else "float16"))
            if a.device != "cuda":
                queue.append((cpu_model, "cpu", "int8"))
        else:
            if gpus:
                queue.append((a.model, "cuda", a.compute_type if explicit else "float16"))
            if a.device != "cuda":
                queue.append((a.model, "cpu", "int8" if not explicit or gpus else a.compute_type))
        if a.device == "cuda" and not gpus:
            note("--device cuda was asked for but no working NVIDIA GPU was found")
        return queue

    def load_next(self):
        from faster_whisper import WhisperModel

        while self.queue:
            model, device, compute_type = self.queue.pop(0)
            started = time.time()
            try:
                note(f"loading {model} on {device} ({compute_type})")
                kwargs = {"device": device, "compute_type": compute_type}
                if device == "cpu":
                    kwargs["cpu_threads"] = min(os.cpu_count() or 4, 16)
                self.model = WhisperModel(model, **kwargs)
                self.choice = (model, device, compute_type)
                if device == "cuda":
                    self.probe()
                note(f"using {model} on {device} ({compute_type}); ready in {time.time() - started:.1f} s")
                return
            except Exception as error:  # noqa: BLE001 - every failure moves on to the next choice
                self.model = None
                note(f"{model} on {device} failed: {error}")
        raise RuntimeError("no speech model could be loaded")

    def probe(self):
        """Run one second of noise through the encoder: a missing cuBLAS only fails here."""
        import numpy as np

        rng = np.random.default_rng(1)
        noise = (rng.standard_normal(SAMPLE_RATE) * 0.05).astype(np.float32)
        segments, _ = self.model.transcribe(
            noise, language="en", beam_size=1, vad_filter=False, without_timestamps=True,
            condition_on_previous_text=False, max_new_tokens=4,
        )
        list(segments)

    def transcribe(self, audio):
        """Words and text of one decoded audio array. Retries on the next choice on a GPU failure."""
        while True:
            try:
                return self.run(audio)
            except Exception as error:  # noqa: BLE001
                if self.choice and self.choice[1] == "cuda" and self.queue and is_gpu_failure(error):
                    note(f"the GPU failed while transcribing ({error}); continuing on the CPU")
                    self.load_next()
                    continue
                raise

    def run(self, audio):
        a = self.args
        language = None if a.language in ("", "auto") else a.language
        segments, _info = self.model.transcribe(
            audio,
            language=language,
            task="transcribe",
            beam_size=a.beam_size,
            best_of=5,
            patience=1.0,
            temperature=TEMPERATURES,
            compression_ratio_threshold=2.4,
            log_prob_threshold=-1.0,
            no_speech_threshold=0.6,
            # One chunk is one stretch of one person talking; the previous sentence is not needed
            # to read the next, and carrying it over is what makes the decoder repeat itself.
            condition_on_previous_text=False,
            initial_prompt=self.prompt or None,
            word_timestamps=True,
            # Drop a segment that bridges a long silence: a typical hallucination.
            hallucination_silence_threshold=1.5,
            vad_filter=True,
            vad_parameters={
                "threshold": 0.5,
                "min_speech_duration_ms": 120,
                "min_silence_duration_ms": 600,
                "speech_pad_ms": 300,
            },
        )
        words, texts = [], []
        for segment in segments:
            if keep_segment(segment):
                texts.append(segment.text.strip())
                for w in segment.words or []:
                    text = w.word.strip()
                    if text:
                        words.append({"word": text, "start": round(w.start, 3), "end": round(w.end, 3)})
        return {"words": words, "text": " ".join(texts).strip()}


def keep_segment(segment) -> bool:
    """Reject a segment the model itself says is probably not speech."""
    if segment.no_speech_prob is not None and segment.avg_logprob is not None:
        if segment.no_speech_prob > 0.7 and segment.avg_logprob < -0.8:
            return False
    if getattr(segment, "compression_ratio", 0) and segment.compression_ratio > 2.8:
        return False
    return True


# --------------------------------------------------------------------------- command line


def answer(engine: Engine, path: str) -> dict:
    try:
        audio = decode_with_ffmpeg(path)
    except (OSError, subprocess.CalledProcessError) as error:
        return {"error": f"ffmpeg could not read {path}: {error}", "code": 4}
    return engine.transcribe(audio)


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--audio", action="append", default=[], help="audio file (wav, ogg, flac ...); may be repeated")
    parser.add_argument("--serve", action="store_true", help="read JSON requests from stdin, one per line")
    parser.add_argument("--model", default="auto", help="auto, small, medium, large-v3 ... or a path")
    parser.add_argument("--cpu-model", default="small", help="the model auto uses without a GPU (small, medium ...)")
    parser.add_argument("--language", default="en", help="language code, or 'auto'")
    parser.add_argument("--device", default="auto", help="auto, cpu or cuda")
    parser.add_argument("--compute-type", default="default", help="float16, int8 ... (default: float16 on a GPU, int8 on a CPU)")
    parser.add_argument("--beam-size", type=int, default=5)
    parser.add_argument(
        "--vocabulary", action="append", default=[],
        help="a name or term to spell right (repeatable): speaker names, the session title, jargon",
    )
    args = parser.parse_args()
    if not args.serve and not args.audio:
        parser.error("give --audio FILE (once or more) or --serve")

    try:
        import faster_whisper  # noqa: F401
    except ImportError:
        print("faster-whisper is not installed. Run: pip install faster-whisper", file=sys.stderr)
        return 3
    try:
        engine = Engine(args)
    except RuntimeError as error:
        print(f"whisper_local: {error}", file=sys.stderr)
        return 5
    if engine.prompt:
        note(f"prompt: {engine.prompt}")
    model, device, compute_type = engine.choice

    if args.serve:
        emit({"ready": True, "model": model, "device": device, "compute_type": compute_type})
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            request = {}
            try:
                request = json.loads(line)
                result = answer(engine, request["audio"])
            except Exception as error:  # noqa: BLE001 - one bad request must not end the run
                result = {"error": str(error)}
            if "id" in request:
                result = {"id": request["id"], **result}
            emit(result)
        return 0

    if len(args.audio) == 1:
        result = answer(engine, args.audio[0])
        if "error" in result:
            print(result["error"], file=sys.stderr)
            return result.get("code", 1)
        emit(result)
        return 0
    status = 0
    for i, path in enumerate(args.audio):
        result = answer(engine, path)
        emit({"index": i, "audio": path, **result})
        if "error" in result:
            status = result.get("code", 1)
    return status


if __name__ == "__main__":
    sys.exit(main())
