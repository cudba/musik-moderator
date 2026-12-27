# Musik-Moderator

Radio hosts for YouTube Music. They announce what played and what comes next, sometimes with a story about the song or artist.

- `launcher.ts`: background service on http://127.0.0.1:26540. Serves the panel, starts and stops the moderator, connects the extension.
- `moderator.ts`: follows the music, prepares announcements and fades the music.
- `music-info.ts`: song, artist and comments from YouTube Music, YouTube, Deezer, MusicBrainz, TheAudioDB and Wikipedia.
- `speak.py`: speaks a text with one of the voices in `voices/` (Qwen3-TTS).
- `panel.html`: the radio view, inside YouTube Music or in its own tab.
- `firefox-extension/`: plays through music.youtube.com and adds the radio button. Without it, the Pear Desktop app is used.

## Setup

1. Ollama with `ollama pull gemma4:12b`
2. `uv tool install --python 3.12 'mlx-audio[tts]'`, then download the voice model once:
   `~/.local/share/uv/tools/mlx-audio/bin/python -c "from huggingface_hub import snapshot_download; snapshot_download('mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit')"`
3. `npm install`
4. `npm run install-service` (again after moving this folder; remove with `./install-service.sh uninstall`)
5. `npm run pack-extension`. In Zen, set `xpinstall.signatures.required` to `false` in `about:config` and install `radio-hosts.xpi` from `about:addons`.

## After changes

- `panel.html`: reload the page
- `moderator.ts`, `music-info.ts`, `speak.py`: Stop and Start in the radio view
- `launcher.ts`: `npm run restart-service`
- `firefox-extension/`: raise the version in `manifest.json`, `npm run pack-extension`, install it again

Log: `~/Library/Logs/Radio.log`

The recordings in `voices/` define the hosts and can't be recreated exactly.
