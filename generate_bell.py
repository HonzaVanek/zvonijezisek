"""Create an original short, handbell-like sound with no external assets."""
import math
import random
import struct
import wave
from pathlib import Path

rate = 44100
rng = random.Random(2412)
duration = 3.25
samples = [0.0] * int(duration * rate)
# Three irregularly spaced bright bell strikes with natural decay and modal partials.
for start, fundamental, level in [(0.04, 1128, 1.0), (0.50, 1190, .86), (.98, 1128, .91)]:
    modes = [(1.0, 1.0, .46), (1.51, .28, .34), (2.12, .24, .24),
             (2.62, .16, .19), (3.03, .13, .12), (4.17, .08, .08)]
    phases = [rng.random() * math.tau for _ in modes]
    for i in range(int(start * rate), len(samples)):
        t = i / rate - start
        if t < 0:
            continue
        envelope = min(1.0, t / .004)
        value = sum(a * math.exp(-t / decay) * math.sin(math.tau * fundamental * ratio * t + phase)
                    for (ratio, a, decay), phase in zip(modes, phases))
        value += .035 * rng.uniform(-1, 1) * math.exp(-t / .011)
        samples[i] += level * envelope * value
peak = max(abs(v) for v in samples)
path = Path(__file__).with_name("public") / "zvonecek.wav"
with wave.open(str(path), "wb") as out:
    out.setnchannels(1)
    out.setsampwidth(2)
    out.setframerate(rate)
    out.writeframes(b"".join(struct.pack("<h", int(v / peak * 24500)) for v in samples))
