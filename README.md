# Musik-Moderator

Radio hosts for YouTube Music. Every few songs, a host talks over the end of a song, tells you what you just heard and what comes next, and sometimes a short story about the song or the artist. The music fades down and up like on the radio.

The texts and voices are generated on your own Mac. No account or API key is needed.

![The radio view inside YouTube Music, with info about the song on the left, the artist on the right, and the host selection and on air switch at the top](images/radio-view.png)

- Four hosts to choose from: Oliver, Isla, Wes and Claire
- A radio view inside YouTube Music with info about the song and artist, albums, similar artists and comments
- A label for songs that YouTube marks as made with AI, and an option to skip them
- An optional [Mac widget](#mac-widget-optional) with what is playing, a like button and an on air switch
- Settings for how often the hosts talk, how loud they are, and how often they tell a longer story

This is a personal project, built for one setup. It works for me, but expect rough edges.

## Requirements

- A Mac with Apple silicon. Developed on an M4 with 24 GB of memory. The voice model alone needs about 8 GB while it prepares an announcement.
- About 11 GB of disk space for the models
- [Node](https://nodejs.org) 22.18 or newer, [uv](https://docs.astral.sh/uv/) and [Ollama](https://ollama.com)
- [Zen](https://zen-browser.app), or another Firefox-based browser (see step 5)

## Installation

1. Get the code:

   ```bash
   git clone https://github.com/cudba/musik-moderator.git
   cd musik-moderator
   npm install
   ```

2. Get the text model. Ollama has to be running:

   ```bash
   ollama pull gemma4:12b
   ```

3. Get the voice model:

   ```bash
   uv tool install --python 3.12 'mlx-audio[tts]'
   npm run download-voice-model
   ```

4. Install the background service. It starts when you log in and only serves the radio view until you start the radio:

   ```bash
   npm run install-service
   ```

5. Install the browser extension:

   ```bash
   npm run pack-extension
   ```

   The extension is not signed by Mozilla.

   - **Zen:** set `xpinstall.signatures.required` to `false` in `about:config`. Then open `about:addons`, choose *Install Add-on From File…* from the gear menu, and select `radio-hosts.xpi`. The setting applies to all extensions, so only install ones you trust.
   - **Firefox:** the regular version only accepts signed extensions. You can load it until the next restart: open `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on…*, and select `firefox-extension/manifest.json`.

6. Open [music.youtube.com](https://music.youtube.com), play something, click the radio button in the player bar, choose a host and start the radio.

To hear a sample without the browser, run `npm run demo`.

### Mac widget (optional)

![The Mac widget as a slim bar, as a portrait card with a large cover, and with the background info opened](images/widget.png)

<sub>The optional Mac widget, in its different layouts. Song text in the picture: Wikipedia, CC BY-SA.</sub>

A small floating window that shows what is playing, with buttons for like, pause, next and on air. The info button opens the background info about the song and artist. It needs the browser extension and Apple's command line tools (`xcode-select --install`).

```bash
npm run build-widget
open "$HOME/Applications/Radio Widget.app"
```

`Ctrl+Option+L` likes the current song and `Ctrl+Option+R` shows or hides the widget, in every app. The icon in the menu bar has more options, such as a portrait layout, hiding the cover or opening it at login.

### Uninstall

```bash
./install-service.sh uninstall
```

Then remove the extension, the widget, the folder, and the models if you don't need them for anything else.

## How it works

| File | What it does |
|---|---|
| `launcher.ts` | Background service on `http://127.0.0.1:26540`. Serves the radio view, starts and stops the moderator, connects the extension. |
| `moderator.ts` | Follows the music, prepares announcements ahead of time, fades the music. |
| `music-info.ts` | Collects info about songs and artists. |
| `speak.py` | Speaks a text with one of the voices in `voices/`, using [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) through [mlx-audio](https://github.com/Blaizzy/mlx-audio). |
| `panel.html` | The radio view. |
| `mac-widget/` | The floating widget for the Mac. |
| `firefox-extension/` | Reads and controls the player on music.youtube.com and adds the radio button. |

The voices are synthetic. They were created with Qwen3-TTS from written descriptions, not from recordings of real people.

Without the extension, the radio plays through the [Pear Desktop](https://github.com/pear-devs/pear-desktop) app instead. Its API server plugin has to be enabled, with the hostname `127.0.0.1` and port `26538`.

### After changing something

| Changed | Then |
|---|---|
| `panel.html` | reload the page |
| `moderator.ts`, `music-info.ts`, `speak.py` | Stop and Start in the radio view |
| `launcher.ts` | `npm run restart-service` |
| `mac-widget/` | quit the widget, `npm run build-widget`, open it again |
| `firefox-extension/` | raise the version in `manifest.json`, `npm run pack-extension`, install it again |

The log is in `~/Library/Logs/Radio.log`.

## Privacy

- The service only listens on your own computer and rejects requests from other websites.
- To find info, the titles and artists of your songs are sent to Deezer, MusicBrainz, TheAudioDB, Wikipedia and YouTube.
- If the local voice fails, the text of the announcement is sent to Microsoft's online voices as a fallback.

## Good to know

- Not affiliated with YouTube, Google or any of the other services.
- Biographies and comments come from the same unofficial interfaces the YouTube websites use, and the fallback voices from an unofficial Microsoft interface. They can change or stop at any time, and using them may be against the terms of those services. Decide for yourself whether that is fine for you.
- The stories are written by a small language model based on the collected info. It can get facts wrong.

## License

[MIT](LICENSE) for the code. The models have their own licenses.
