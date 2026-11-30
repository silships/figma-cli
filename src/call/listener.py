"""Always-on mic listener for call mode.

Reads the Mac's mic (sounddevice), cuts speech into utterances at pauses and
transcribes each one locally with mlx_whisper. Prints one JSON line per
utterance on stdout. The model stays loaded so each utterance is fast.

Usage: python listener.py [mic index or part of its name; empty = system default]
Env:   CALL_WHISPER_MODEL, CALL_LANG (default "en"), CALL_AUDIO_FILE (a 16 kHz
       mono WAV played in real time instead of the mic, for tests)
"""
import json
import os
import queue
import sys
import threading
import time
import types
import wave

import numpy as np

# Word timestamps are not used: skip mlx_whisper.timing and with it numba and
# scipy (about 250 MB the voice setup does not install).
_timing = types.ModuleType("mlx_whisper.timing")
_timing.add_word_timestamps = None
sys.modules["mlx_whisper.timing"] = _timing
import mlx_whisper  # noqa: E402

RATE = 16000
FRAME = RATE // 20            # 50 ms
SILENCE_FRAMES = 20           # 1.0 s pause ends an utterance (the classifier joins split sentences)
MIN_SPEECH_FRAMES = 6         # ignore blips shorter than 0.3 s
MAX_FRAMES = 30 * 20          # cut at 30 s
MODEL = os.environ.get("CALL_WHISPER_MODEL", "mlx-community/whisper-small-mlx-8bit")
LANG = os.environ.get("CALL_LANG", "en") or None


def emit(**kw):
    sys.stdout.write(json.dumps(kw, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    # Warm up the model so the first command is not slow.
    mlx_whisper.transcribe(np.zeros(RATE, dtype=np.float32), path_or_hf_repo=MODEL)

    device = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else None
    frames = queue.Queue()
    audio_file = os.environ.get("CALL_AUDIO_FILE")

    if audio_file:
        # Play a recording in real time instead of the mic (tests).
        def player():
            with wave.open(audio_file, "rb") as w:
                if w.getframerate() != RATE or w.getnchannels() != 1:
                    emit(type="error", message="test audio must be 16 kHz mono WAV")
                    frames.put(None)
                    return
                while True:
                    chunk = w.readframes(FRAME)
                    if len(chunk) < FRAME * 2:
                        frames.put(None)
                        return
                    frames.put(np.frombuffer(chunk, dtype=np.int16).astype(np.float32) / 32768.0)
                    time.sleep(FRAME / RATE)
        threading.Thread(target=player, daemon=True).start()
        mic_name = audio_file
    else:
        import sounddevice as sd
        if device is not None and device.isdigit():
            device = int(device)
        try:
            mic_name = sd.query_devices(device, "input")["name"]
        except Exception:
            emit(type="error", message=f"No microphone found ({device or 'default'}).")
            return

        def callback(data, n, t, status):
            frames.put(data[:, 0].copy())

        stream = sd.InputStream(samplerate=RATE, channels=1, dtype="float32",
                                blocksize=FRAME, device=device, callback=callback)
        stream.start()

    # Calibrate the noise floor on the first second.
    noise = []
    while len(noise) < 20:
        f = frames.get()
        if f is None:
            emit(type="error", message="mic stream ended")
            return
        noise.append(float(np.sqrt(np.mean(f ** 2))))
    # Quietest frames = the noise floor. The median broke when someone was
    # already talking at start: the threshold landed above normal speech and
    # nothing was ever heard. Capped so speech always gets through.
    if not audio_file and max(noise) == 0.0:
        # macOS hands out pure silence when the terminal may not use the mic.
        emit(type="error", message="mic-blocked")
    threshold = min(max(float(np.percentile(noise, 10)) * 3.0, 0.008), 0.03)
    emit(type="ready", threshold=round(threshold, 4), mic=mic_name)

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
                    # When the speech ended (wall clock), for end-to-end timing.
                    ended = t0 - silence * FRAME / RATE
                    emit(type="utterance", text=text, ended_at=int(ended * 1000),
                         seconds=round(len(audio) / RATE, 1),
                         transcribe_ms=int((time.time() - t0) * 1000))
            buf, speaking, silence, speech = [], False, 0, 0


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
