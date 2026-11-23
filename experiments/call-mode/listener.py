"""Always-on mic listener for call mode.

Reads the mic through ffmpeg, cuts speech into utterances at pauses and
transcribes each one locally with mlx_whisper. Prints one JSON line per
utterance on stdout. The model stays loaded so each utterance is fast.

Usage: python listener.py <avfoundation-audio-index>
Env:   CALL_WHISPER_MODEL, CALL_LANG (e.g. "de"; empty = auto)
"""
import json
import os
import queue
import subprocess
import sys
import threading
import time

import numpy as np
import mlx_whisper

RATE = 16000
FRAME = RATE // 20            # 50 ms
SILENCE_FRAMES = 20           # 1.0 s pause ends an utterance (the classifier joins split sentences)
MIN_SPEECH_FRAMES = 6         # ignore blips shorter than 0.3 s
MAX_FRAMES = 30 * 20          # cut at 30 s
MODEL = os.environ.get("CALL_WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")
LANG = os.environ.get("CALL_LANG") or None


def emit(**kw):
    sys.stdout.write(json.dumps(kw, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    device = sys.argv[1] if len(sys.argv) > 1 else "0"
    ff = subprocess.Popen(
        ["ffmpeg", "-loglevel", "error", "-f", "avfoundation", "-i", f":{device}",
         "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"],
        stdout=subprocess.PIPE,
    )

    # Reader thread keeps draining the pipe while whisper is busy.
    frames = queue.Queue()

    def reader():
        nbytes = FRAME * 2
        while True:
            chunk = ff.stdout.read(nbytes)
            if not chunk or len(chunk) < nbytes:
                frames.put(None)
                return
            frames.put(np.frombuffer(chunk, dtype=np.int16).astype(np.float32) / 32768.0)

    threading.Thread(target=reader, daemon=True).start()

    # Warm up the model so the first command is not slow.
    mlx_whisper.transcribe(np.zeros(RATE, dtype=np.float32), path_or_hf_repo=MODEL)

    # Calibrate the noise floor on the first second.
    noise = []
    while len(noise) < 20:
        f = frames.get()
        if f is None:
            emit(type="error", message="mic stream ended")
            return
        noise.append(float(np.sqrt(np.mean(f ** 2))))
    threshold = max(np.median(noise) * 3.0, 0.008)
    emit(type="ready", threshold=round(threshold, 4))

    buf, speaking, silence, speech = [], False, 0, 0
    while True:
        f = frames.get()
        if f is None:
            emit(type="error", message="mic stream ended")
            return
        loud = float(np.sqrt(np.mean(f ** 2))) > threshold
        if loud:
            speaking = True
            silence = 0
            speech += 1
            buf.append(f)
        elif speaking:
            buf.append(f)
            silence += 1
        if speaking and (silence >= SILENCE_FRAMES or len(buf) >= MAX_FRAMES):
            if speech >= MIN_SPEECH_FRAMES:
                audio = np.concatenate(buf)
                t0 = time.time()
                out = mlx_whisper.transcribe(
                    audio, path_or_hf_repo=MODEL, language=LANG,
                    initial_prompt="Figma, shadcn, Tailwind, variables, tokens, auto layout, component, frame, rectangle, navbar", condition_on_previous_text=False,
                )
                text = (out.get("text") or "").strip()
                if text:
                    emit(type="utterance", text=text,
                         seconds=round(len(audio) / RATE, 1),
                         transcribe_ms=int((time.time() - t0) * 1000))
            buf, speaking, silence, speech = [], False, 0, 0


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
