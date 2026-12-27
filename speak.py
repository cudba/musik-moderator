# Speaks an English text with the voice of one of the hosts. Runs as its own process so the memory is free again afterwards.
# Usage: speak.py <reference audio> <output file>, text on stdin
import re
import sys
import wave

import mlx.core as mx
import numpy as np
from mlx_audio.tts.utils import load_model

MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit"
# What is said in every recording in voices/. The model copies the voice, the speaking style and the pronunciation of names.
REFERENCE_TEXT = "So, that was Run Away by Sarah Jarosz, and before that you heard Teardrop by Massive Attack. Coming up next, a little trip to France, with La vie en rose by Édith Piaf."

reference_audio, output_path = sys.argv[1:3]
text = sys.stdin.read().strip()

# Without a limit MLX keeps several GB of already used memory, which makes the music stutter
mx.set_cache_limit(256 * 1024 * 1024)
model = load_model(MODEL)
results = list(model.generate(text=text, ref_audio=reference_audio, ref_text=REFERENCE_TEXT, lang_code="English"))
audio = np.concatenate([np.array(result.audio, dtype=np.float32).reshape(-1) for result in results])
# Longer pauses between sentences. The voice hurries from one song to the next, but it speaks in one go, so its own pauses
# are stretched instead of joining separate recordings.
SENTENCE_PAUSE = 0.55
window = int(0.01 * results[0].sample_rate)
levels = np.sqrt(np.mean(audio[: len(audio) // window * window].reshape(-1, window) ** 2, axis=1))
is_quiet = levels < 0.06 * np.percentile(levels, 95)
sentence_count = len([part for part in re.split(r"[.!?]+\s+", text) if part.strip()])
pauses = []
start = None
for index, quiet in enumerate([*is_quiet, False]):
    if quiet and start is None:
        start = index
    elif not quiet and start is not None:
        if start > 0 and index < len(is_quiet):
            pauses.append((index - start, start, index))
        start = None
# The longest pauses are the ones between the sentences
sentence_pauses = sorted(sorted(pauses, reverse=True)[: sentence_count - 1], key=lambda pause: pause[1])
pieces = []
position = 0
for length, start, end in sentence_pauses:
    middle = (start + end) // 2 * window
    missing = SENTENCE_PAUSE - length * 0.01
    if length < 8 or missing <= 0:
        continue
    pieces.extend([audio[position:middle], np.zeros(int(missing * results[0].sample_rate), dtype=np.float32)])
    position = middle
audio = np.concatenate([*pieces, audio[position:]])
print(f"{sentence_count} sentences, pauses before: {[round(length * 0.01, 2) for length, _, _ in sentence_pauses]}")

# Same loudness for every host: speech level of -17 dB, but never above the maximum
speech_level = np.sqrt(np.mean(audio[np.abs(audio) > 0.01] ** 2))
audio = audio * min(0.14 / speech_level, 0.95 / np.abs(audio).max())

with wave.open(output_path, "wb") as output:
    output.setnchannels(1)
    output.setsampwidth(2)
    output.setframerate(results[0].sample_rate)
    output.writeframes((np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes())
