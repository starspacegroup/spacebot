#!/usr/bin/env python3
"""Local speech-to-text for the SpaceBot recorder agent, using faster-whisper.

Install once:   pip install faster-whisper
Run by the agent as:   python3 whisper_local.py --audio chunk.wav --model small --language en
Prints one JSON object on stdout:   {"words": [{"word", "start", "end"}], "text": "..."}
Times are seconds from the start of the audio file. Errors go to stderr; exit code 3 means
faster-whisper is not installed.
"""
import argparse
import json
import sys


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audio", required=True, help="audio file (wav, ogg, mp3 ...)")
    parser.add_argument("--model", default="small", help="small, medium, large-v3 ... or a path")
    parser.add_argument("--language", default="en", help="language code, or 'auto'")
    parser.add_argument("--device", default="auto", help="auto, cpu or cuda")
    parser.add_argument("--compute-type", default="default", help="float16, int8 ... (default: library choice)")
    args = parser.parse_args()

    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print("faster-whisper is not installed. Run: pip install faster-whisper", file=sys.stderr)
        return 3

    model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type)
    language = None if args.language in ("", "auto") else args.language
    # vad_filter skips the long silences that are normal on a one-speaker track.
    segments, _info = model.transcribe(
        args.audio, language=language, word_timestamps=True, vad_filter=True
    )
    words = []
    texts = []
    for segment in segments:
        texts.append(segment.text.strip())
        for w in segment.words or []:
            text = w.word.strip()
            if text:
                words.append({"word": text, "start": round(w.start, 3), "end": round(w.end, 3)})
    json.dump({"words": words, "text": " ".join(texts).strip()}, sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
