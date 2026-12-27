# Speaks an English text with the voice of one of the hosts. Runs as its own process so the memory is free again afterwards.
# Usage: speak.py <reference audio> <output file>, text on stdin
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
# Same loudness for every host: speech level of -17 dB, but never above the maximum
speech_level = np.sqrt(np.mean(audio[np.abs(audio) > 0.01] ** 2))
audio = audio * min(0.14 / speech_level, 0.95 / np.abs(audio).max())

with wave.open(output_path, "wb") as output:
    output.setnchannels(1)
    output.setsampwidth(2)
    output.setframerate(results[0].sample_rate)
    output.writeframes((np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes())
