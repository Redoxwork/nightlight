# Demo video sources (not part of Nightlight itself)

Renderer and assets for the Nightlight demo video.

- `render.py`: draws each scene with cairo and encodes one mp4 per scene (`python3 render.py s1 s2 ...`, or `python3 render.py still s6 8 out.png`)
- `vo/`: voiceover script, per-scene clips (Kokoro am_michael) and timings
- `music.py`: original ambient track and sound effects, timed to the scenes
- `config.json`: real-night values to fill in (machine handoff times, morning report screenshot)
- `assets/`: screenshots, real run logs and Tirion session lines used on screen

Paths inside the scripts assume the folder lives at /home/claude/video.
