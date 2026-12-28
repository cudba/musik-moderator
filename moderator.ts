import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { cleanTitleOf, isMadeWithAi, knownAiLabels, getLatestRelease, getReleaseYear, getSongInfo, isRecord, mainArtistOf, textOf, type Song, type SongInfo } from './music-info.ts';

const execFileAsync = promisify(execFile);

const config = {
  playerUrl: process.env.PLAYER_URL ?? 'http://127.0.0.1:26538',
  panelPort: Number(process.env.PANEL_PORT ?? 26541),
  llmModel: process.env.LLM_MODEL ?? 'gemma4:12b',
  pythonPath: join(homedir(), '.local/share/uv/tools/mlx-audio/bin/python'), // From: uv tool install 'mlx-audio[tts]'
};

const settingsPath = join(import.meta.dirname, 'settings.json');
const volumeBackupPath = join(import.meta.dirname, 'volume-backup.json');
const toldTopicsPath = join(import.meta.dirname, 'told-topics.json');

// Each voice is a short recording in voices/.
const hosts = [
  { id: 'man-2-british', name: 'Oliver', edgeVoice: 'en-GB-RyanNeural', character: 'You are Oliver, a British man around forty hosting a music show on the radio: relaxed, understated, quietly enthusiastic about music.' },
  { id: 'woman-2-british', name: 'Isla', edgeVoice: 'en-GB-SoniaNeural', character: 'You are Isla, a British woman in her thirties hosting a music show on the radio: friendly, witty in a subtle way, down to earth.' },
  { id: 'man-1-american', name: 'Wes', edgeVoice: 'en-US-BrianMultilingualNeural', character: 'You are Wes, an American man in his mid thirties hosting an indie music show on the radio: laid back, warm, plain spoken.' },
  { id: 'woman-3-warm', name: 'Claire', edgeVoice: 'en-US-EmmaMultilingualNeural', character: 'You are Claire, a woman around forty hosting a music show on public radio: calm, warm, knowledgeable without showing off.' },
];
type Host = (typeof hosts)[number];

// Test mode moderates at every song change and is never saved
let isTestMode = process.argv.includes('--test');

// Changed in the panel and saved in settings.json
const settings = { isEnabled: true, minSongs: 2, maxSongs: 4, secondsUntilSongCounts: 45, yearPercent: 25, storyPercent: 20, introPercent: 35, skipAiSongs: false, musicVolume: 0, voicePercent: 100, hostId: hosts[0].id }; // musicVolume 0: not set yet

function applySettings(changes: unknown): void {
  if (!isRecord(changes)) return;
  const clamp = (value: unknown, minimum: number, maximum: number, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, Math.round(value))) : fallback;
  if (typeof changes.isEnabled === 'boolean') settings.isEnabled = changes.isEnabled;
  if (typeof changes.skipAiSongs === 'boolean') settings.skipAiSongs = changes.skipAiSongs;
  const hostId = textOf(changes.hostId);
  if (hosts.some((host) => host.id === hostId)) settings.hostId = hostId;
  settings.minSongs = clamp(changes.minSongs, 1, 10, settings.minSongs);
  settings.maxSongs = Math.max(settings.minSongs, clamp(changes.maxSongs, 1, 10, settings.maxSongs));
  // Songs skipped before this don't count as played
  settings.secondsUntilSongCounts = clamp(changes.secondsUntilSongCounts, 5, 300, settings.secondsUntilSongCounts);
  settings.introPercent = clamp(changes.introPercent, 0, 100, settings.introPercent);
  settings.storyPercent = clamp(changes.storyPercent, 0, 100, settings.storyPercent);
  settings.voicePercent = clamp(changes.voicePercent, 30, 200, settings.voicePercent);
  settings.musicVolume = clamp(changes.musicVolume, 0, 100, settings.musicVolume);
  settings.yearPercent = clamp(changes.yearPercent, 0, 100, settings.yearPercent);
}

const log = (message: string): void => console.log(`[${new Date().toLocaleTimeString('de-CH')}] ${message}`);

// With the browser extension the position is exact, and fading never touches the volume the user has set
const isExtension = process.env.PLAYER_TOKEN !== undefined;
let accessToken = process.env.PLAYER_TOKEN ?? '';

async function callPlayer(method: 'GET' | 'POST', path: string, body?: object): Promise<unknown> {
  const response = await fetch(`${config.playerUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Pear Desktop: ${method} ${path} -> ${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function getCurrentSong(): Promise<Song | null> {
  const payload = await callPlayer('GET', '/api/v1/song');
  if (!isRecord(payload) || !textOf(payload.videoId)) return null;
  return {
    videoId: textOf(payload.videoId),
    title: textOf(payload.title),
    artist: textOf(payload.artist),
    album: textOf(payload.album),
    isPaused: payload.isPaused === true,
    mediaType: textOf(payload.mediaType),
    imageUrl: textOf(payload.imageSrc),
    durationSeconds: Number(payload.songDuration) || 0,
    elapsedSeconds: Number(payload.elapsedSeconds) || 0,
  };
}

const recentlyUsed = new Map<string, number[]>();

// Random choice that avoids the recently used options of the same kind. The order of the options must stay the same.
function pickPhrase(kind: string, options: string[]): string {
  const recentIndexes = recentlyUsed.get(kind) ?? [];
  const freshIndexes = options.map((_, index) => index).filter((index) => !recentIndexes.includes(index));
  const chosenIndex = freshIndexes[Math.floor(Math.random() * freshIndexes.length)];
  recentlyUsed.set(kind, [chosenIndex, ...recentIndexes].slice(0, Math.floor(options.length * 0.7)));
  return options[chosenIndex];
}

const joinNames = (names: string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

type NamedSong = Pick<Song, 'videoId' | 'title' | 'artist'>;

// Punctuation at the end of a title would break up the sentence
const titleOf = (song: NamedSong): string => cleanTitleOf(song).replace(/[.!?…]+$/, '');

// Simple sentences without the LLM, used when it isn't available or makes a mistake
let introducedHostId = ''; // The host whose name was already mentioned

// One sentence per song, going back in time, so it stays clear which artist belongs to which song
function earlierSentences(songs: Song[]): string[] {
  return songs.slice(0, -1).reverse().map((song, index, earlierSongs) => {
    const name = `${titleOf(song)} by ${song.artist}`;
    if (index === 0) {
      return pickPhrase('earlier', [
        `Before that, you heard ${name}`,
        `Earlier on, you had ${name}`,
        `Right before it came ${name}`,
        `A little earlier, it was ${name}`,
        `And before that one, we had ${name}`,
      ]);
    }
    if (index === earlierSongs.length - 1) {
      return pickPhrase('earliest', [
        `And this round started with ${name}`,
        `And it all began with ${name}`,
        `And the first one was ${name}`,
        `And we got going with ${name}`,
      ]);
    }
    return pickPhrase('further-back', [`Then, going further back, ${name}`, `And one before that, ${name}`, `Ahead of that, it was ${name}`]);
  });
}

function writeSimpleModeration(songs: Song[], upcomingSong: NamedSong | null, isLastStillPlaying: boolean, year: number, datedIndex: number): string {
  const nameOf = (song: NamedSong): string => `${titleOf(song)} by ${song.artist}`;
  const names = songs.map((song, index) => nameOf(song) + (index === datedIndex && year > 0 ? ` from ${year}` : ''));
  const last = names[names.length - 1];
  const earlier = joinNames(names.slice(0, -1).reverse()); // Going back in time

  let played: string;
  if (isLastStillPlaying) {
    played = pickPhrase('playing', [`This is ${last}`, `You're listening to ${last}`, `What you're hearing is ${last}`])
      + (earlier ? pickPhrase('before', [`, and before that it was ${earlier}`, `, right after ${earlier}`]) : '');
  } else if (songs.length === 1) {
    played = pickPhrase('single', [`That was ${last}`, `You just heard ${last}`, `So, that was ${last}`]);
  } else {
    // The song that just ended comes first, otherwise it sounds like the first one named was the last one played
    const latest = pickPhrase('several', [`That was ${last}`, `You just heard ${last}`, `So, that was ${last}`, `That last one was ${last}`]);
    played = [latest, ...earlierSentences(songs)].join('. ');
  }
  const aiSong = findAiSong(songs);
  if (aiSong) played += `. ${titleOf(aiSong)} was made with AI, by the way`;
  if (!upcomingSong) return `${played}.`;
  const upcoming = nameOf(upcomingSong);
  return `${played}. ${pickPhrase('upcoming', [`Up next, ${upcoming}.`, `Now, here's ${upcoming}.`, `Coming up, ${upcoming}.`, `And now, ${upcoming}.`])}`;
}

async function askTextModel(systemPrompt: string, userPrompt: string): Promise<string> {
  const response = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    body: JSON.stringify({
      model: config.llmModel,
      stream: false,
      think: false,
      keep_alive: '10s',
      options: { temperature: 0.7 },
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Ollama: ${response.status} ${await response.text()}`);
  const payload: unknown = await response.json();
  const answer = isRecord(payload) && isRecord(payload.message) ? textOf(payload.message.content) : '';
  return answer.replace(/[*_#"„“”»«]/g, '').replace(/--+/g, '-')
    .replace(/\b(1),([5-9]\d\d)\b|\b(2),(0\d\d)\b/g, '$1$2$3$4') // Years like 1,997 would be read as a number
    .replace(/\s+/g, ' ').trim();
}

// Articles about a song start with whose song it is. If that is someone else, this is a cover, and the model mixes them up
// unless it is told.
function coverHint(song: NamedSong, info: SongInfo | null): string {
  const firstSentence = info?.songArticle?.sections[0]?.text.split(/\.\s/)[0] ?? '';
  const artist = mainArtistOf(song);
  if (!firstSentence || firstSentence.toLowerCase().includes(artist.toLowerCase())) return '';
  return `Important: ${artist} did not write this song, this is a cover version. The notes about the song are about the original by other people. Say that it is a cover and whose song it originally is, and never credit ${artist} with writing it.\n`;
}

// One sentence that leads into the next song without naming it yet. Empty if there is nothing to say.
async function writeIntro(upcomingSong: NamedSong, host: Host): Promise<string> {
  const song: Song = { ...upcomingSong, album: '', isPaused: false, mediaType: '', imageUrl: '', durationSeconds: 0, elapsedSeconds: 0 };
  // Slow sources shouldn't delay the moderation
  const info = await Promise.race([getSongInfo(song), sleep(12_000, null)]);
  const textFrom = (article: SongInfo['songArticle'] | undefined, length: number): string =>
    (article?.sections ?? []).slice(0, 3).map((section) => section.text).join('\n').slice(0, length);
  const songText = textFrom(info?.songArticle, 1500);
  const artistText = textFrom(info?.artistArticle, 1200);
  if (songText.length + artistText.length < 80) return '';

  const opening = pickPhrase('intro', ['This next one ...', 'The next song ...', 'Now something from ...', 'We move on to ...', 'What comes now ...', 'Next is a song ...']);
  const introPrompt = `Write exactly one sentence of at most 25 words that leads into the next song on the radio. Begin with: ${opening}
Pick one concrete, interesting detail from the notes, for example where the artist comes from or how the song came about.
Use only the notes and stick exactly to them.
${coverHint(upcomingSong, info)}Do not mention the title of the song or the name of the artist, they are announced right after your sentence.

The next song: ${titleOf(upcomingSong)} by ${upcomingSong.artist}

Notes:
${[songText ? `The song:\n${songText}` : '', artistText ? `The artist:\n${artistText}` : ''].filter(Boolean).join('\n\n')}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const intro = await askTextModel(`${host.character} You are live on air and talk to one single listener.
Write only the spoken text, in English: relaxed and natural, the way people really talk.
No hype, no questions, no judgement. No quotation marks, emojis, stage directions or formatting.`, introPrompt);
    // Short titles can also be ordinary words
    const namesSong = [titleOf(upcomingSong), mainArtistOf(upcomingSong)].some((name) => name.length > 6 && intro.toLowerCase().includes(name.toLowerCase()));
    if (intro.length >= 30 && intro.length <= 220 && /^[A-Z].*[.!]$/.test(intro) && !namesSong) return intro;
    log(`Einleitung verworfen: ${intro}`);
  }
  return '';
}

async function writeModeration(
  songs: Song[], upcomingSong: NamedSong | null, isLastStillPlaying: boolean, host: Host, forceStory = false,
): Promise<string> {
  // Now and then a longer story about one of the songs, otherwise sometimes the year of one of the songs
  let storySource = '';
  let storyTopic = '';
  let coverNote = '';
  const song = songs[songs.length - 1];
  const toldTopicsJson: unknown = JSON.parse(await readFile(toldTopicsPath, 'utf8').catch(() => '[]'));
  const toldTopics = Array.isArray(toldTopicsJson) ? toldTopicsJson.filter((entry) => typeof entry === 'string') : [];
  if (forceStory || Math.random() * 100 < settings.storyPercent) {
    // Always about the song that just ended, and only once per artist
    const artist = mainArtistOf(song);
    if (!toldTopics.includes(artist)) {
      // Slow sources shouldn't delay the moderation
      const [info, latestRelease] = await Promise.all([
        Promise.race([getSongInfo(song), sleep(12_000, null)]),
        Promise.race([getLatestRelease(song).catch(() => ''), sleep(8000, '')]),
      ]);
      const songText = (info?.songArticle?.sections ?? []).slice(0, 5).map((section) => section.text).join('\n').slice(0, 3500);
      const artistText = (info?.artistArticle?.sections ?? []).map((section) => section.text).join('\n').slice(0, 3000);
      const albumText = (info?.albumArticle?.sections ?? []).map((section) => section.text).join('\n').slice(0, 1200);
      if (songText.length + artistText.length + albumText.length >= 150) {
        storySource = [
          songText ? `The song ${titleOf(song)}:\n${songText}` : '',
          artistText ? `The artist ${artist}:\n${artistText}` : '',
          albumText ? `The album ${info?.albumArticle?.title}:\n${albumText}` : '',
          latestRelease,
        ].filter(Boolean).join('\n\n');
        storyTopic = artist;
        coverNote = coverHint(song, info);
      }
    }
  }

  if (storySource) {
    // The facts always follow directly after their song. With up to two songs it comes first and the other one after the
    // story. With more songs they come in the order they played, otherwise a long list would follow after the story.
    const nameOf = (song: NamedSong): string => `${titleOf(song)} by ${song.artist}`;
    const latest = nameOf(songs[songs.length - 1]);
    const played = songs.length <= 2 || isLastStillPlaying
      ? [isLastStillPlaying ? `This is ${latest}.` : pickPhrase('single', [`That was ${latest}.`, `You just heard ${latest}.`, `So, that was ${latest}.`])]
      : [
          pickPhrase('story-first', [`First up was ${nameOf(songs[0])}.`, `We started with ${nameOf(songs[0])}.`, `It began with ${nameOf(songs[0])}.`]),
          ...songs.slice(1, -1).map((song) => pickPhrase('story-middle', [`Then came ${nameOf(song)}.`, `After that, you heard ${nameOf(song)}.`, `Next was ${nameOf(song)}.`])),
          pickPhrase('story-latest', [`And that just now was ${latest}.`, `And the one that just ended was ${latest}.`, `And you just heard ${latest}.`]),
        ];
    const songBefore = songs.length === 2 && !isLastStillPlaying ? nameOf(songs[0]) : '';
    const latestTitle = titleOf(songs[songs.length - 1]);
    const afterStory = songBefore
      ? pickPhrase('story-before', [`Before ${latestTitle}, you heard ${songBefore}.`, `Right before ${latestTitle}, it was ${songBefore}.`, `Ahead of ${latestTitle}, we had ${songBefore}.`])
      : '';
    const introduction = introducedHostId !== host.id ? `I'm ${host.name}. ` : '';
    // The names are written by code, because the model misspells them in longer texts
    const storyPrompt = `You just said: "${played[played.length - 1]}"
Continue with facts about this song or its artist. Your first sentence already is a fact, without any introduction or announcement that you are going to tell something.
Tell three or four interesting facts that belong together, in about five complete sentences, 75 to 85 words in total. Facts and little stories, not praise, and no list of dates and numbers.
${coverNote}${/ release, /.test(storySource) ? 'Also work in the release at the end of the notes, only by saying that it came out or is coming, and when. It may be a reissue or archive release, so do not call it new music.\n' : ''}Use only these notes, stick exactly to them, and leave out what is unclear.
Do not repeat which songs were played, and do not announce another song. Say "this song", "she", "he" or "the band" instead of repeating the title.

Notes:
${storySource}`;
    const upcoming = upcomingSong
      ? pickPhrase('upcoming', [`Up next, ${nameOf(upcomingSong)}.`, `Now, here's ${nameOf(upcomingSong)}.`, `Coming up, ${nameOf(upcomingSong)}.`, `And now, ${nameOf(upcomingSong)}.`])
      : '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const story = await askTextModel(`${host.character} You are live on air and talk to one single listener.
Write only the spoken text, in English: relaxed and natural, the way people really talk.
No hype, no filler, no greeting, no questions, no judgement. Make nothing up.
No quotation marks, emojis, stage directions or formatting.`, storyPrompt);
        const announcesNext = upcomingSong !== null && titleOf(upcomingSong).length > 8 && story.toLowerCase().includes(titleOf(upcomingSong).toLowerCase());
        if (story.length < 200 || story.length > 700 || !/^[A-Z]/.test(story) || announcesNext) {
          log(`Geschichte verworfen: ${story}`);
          continue;
        }
        await writeFile(toldTopicsPath, JSON.stringify([...toldTopics, storyTopic].slice(-300), null, 2));
        const aiRemark = findAiSong([song]) ? 'This song was made with AI, by the way.' : '';
        return [`${introduction}${played.join(' ')}`, story, aiRemark, afterStory, upcoming].filter(Boolean).join(' ');
      } catch (error) {
        log(`Keine Geschichte: ${String(error)}`);
        break;
      }
    }
  }

  // Sometimes the next song gets a short introduction, and is only named after it
  const intro = upcomingSong && Math.random() * 100 < settings.introPercent
    ? await writeIntro(upcomingSong, host).catch((error: unknown) => {
        log(`Keine Einleitung: ${String(error)}`);
        return '';
      })
    : '';
  if (upcomingSong && intro) {
    const played = await writeAnnouncement(songs, null, isLastStillPlaying, host);
    const name = `${titleOf(upcomingSong)} by ${upcomingSong.artist}`;
    return `${played} ${intro} ${pickPhrase('after-intro', [`Here's ${name}.`, `This is ${name}.`, `Here comes ${name}.`, `It's ${name}.`])}`;
  }
  return writeAnnouncement(songs, upcomingSong, isLastStillPlaying, host);
}

// The most recent song that YouTube labels as made with AI
const findAiSong = (songs: Song[]): Song | undefined => [...songs].reverse().find((song) => knownAiLabels.get(song.videoId) === true);

// What played and what comes next, without background
async function writeAnnouncement(songs: Song[], upcomingSong: NamedSong | null, isLastStillPlaying: boolean, host: Host): Promise<string> {
  const aiSong = findAiSong(songs);
  const datedIndex = Math.random() * 100 < settings.yearPercent ? Math.floor(Math.random() * songs.length) : -1;
  // MusicBrainz is often slow, so don't let the year delay the moderation
  const year = datedIndex >= 0 ? await Promise.race([getReleaseYear(songs[datedIndex]), sleep(4000, 0)]) : 0;

  const systemPrompt = `${host.character} You are live on air and talk to one single listener.
Write only the spoken text, in English: relaxed, brief and natural, the way people really talk, in short sentences, one per song. Say only what is asked for below and nothing else: no comments about the songs or the mood, no welcome, no words about the show.
Mention all given songs with title and artist, spelled exactly as given.
No hype, no filler, no greeting, no questions, no judgement. Make nothing up.
No quotation marks, emojis, stage directions or formatting.`;
  const nameLine = (song: NamedSong): string => `${titleOf(song)} by ${song.artist}`;
  // Without a given wording the model says nearly the same every time
  const latestName = nameLine(songs[songs.length - 1]);
  const wordings = [
    isLastStillPlaying ? '' : pickPhrase('wording-latest', [
      `That was ${latestName}`,
      `You just heard ${latestName}`,
      `${latestName}, just now`,
      `That last one was ${latestName}`,
      `We're coming out of ${latestName}`,
      `And that was ${latestName}`,
      `The one that just faded out was ${latestName}`,
    ]),
    ...(isLastStillPlaying ? [] : earlierSentences(songs)),
    upcomingSong ? pickPhrase('wording-upcoming', [
      'Up next, ...',
      'Now, here is ...',
      "Let's go on with ...",
      'Coming up, ...',
      'And now, ...',
      'We carry on with ...',
      'Next one is ...',
      '... is up now',
    ]) : '',
  ].filter(Boolean);
  const wordingHint = wordings.length > 0
    ? `Use these wordings this time, each as its own sentence, adapted so that it sounds natural:\n${wordings.map((wording) => `- ${wording}`).join('\n')}`
    : '';
  const userPrompt = [
    introducedHostId !== host.id ? 'Mention your own name once in passing, in a few words.' : '',
    isLastStillPlaying
      ? `Playing right now: ${nameLine(songs[songs.length - 1])}${songs.length > 1 ? `\nBefore that:\n${songs.slice(0, -1).map(nameLine).join('\n')}` : ''}`
      : `Just ended: ${nameLine(songs[songs.length - 1])}${songs.length > 1
        ? `\nBefore that, going back in time:\n${songs.slice(0, -1).reverse().map(nameLine).join('\n')}\n\nStart with the song that just ended. It was the last one, so never call it the first. Then go back in time, with one short sentence of its own for every song. Never put two songs into the same sentence.`
        : ''}`,
    year > 0 ? `Mention in passing that ${titleOf(songs[datedIndex])} is from ${year}.` : '',
    upcomingSong ? `At the end, in its own sentence, announce the next song. It has not played yet: ${nameLine(upcomingSong)}` : 'Do not announce another song.',
    aiSong ? `Mention briefly and neutrally, right after naming it, that ${titleOf(aiSong)} was made with AI.` : '',
    wordingHint,
  ].filter(Boolean).join('\n\n');

  const allSongs = upcomingSong ? [...songs, upcomingSong] : songs;
  const namesLength = allSongs.map(nameLine).join('').length;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await askTextModel(systemPrompt, userPrompt);

      // The model sometimes misspells names, e.g. "The Crane W-ives", and the voice would read that aloud
      const comparable = (value: string): string =>
        value.toLowerCase().normalize('NFKC').replace(/[‘’´`]/g, "'").replace(/[*_#"„“”»«]/g, '').replace(/\s+/g, ' ').trim();
      const hasAllNames = allSongs.every((song) =>
        comparable(text).includes(comparable(titleOf(song))) && comparable(text).includes(comparable(mainArtistOf(song))));
      // The song that just ended has to be named first
      const positionOf = (song: NamedSong): number => comparable(text).indexOf(comparable(titleOf(song)));
      const isOrderClear = songs.slice(0, -1).every((song) => positionOf(songs[songs.length - 1]) <= positionOf(song));
      const isAiMentioned = !aiSong || /\bAI\b/.test(text);
      if (!hasAllNames || !isOrderClear || !isAiMentioned || text.length > namesLength + 100 + 45 * songs.length) {
        log(`Text verworfen: ${text}`);
        continue;
      }
      return text;
    } catch (error) {
      log(`LLM nicht verfügbar, nehme einfache Sätze: ${String(error)}`);
      break;
    }
  }
  return writeSimpleModeration(songs, upcomingSong, isLastStillPlaying, year, datedIndex);
}

async function findMacVoice(): Promise<string> {
  const { stdout } = await execFileAsync('say', ['-v', '?']);
  const englishVoices = stdout.split('\n').flatMap((line) => line.match(/^(.+?)\s+en_(?:US|GB)\s/)?.[1] ?? []);
  return englishVoices.find((voice) => /premium/i.test(voice)) ?? englishVoices.find((voice) => /enhanced/i.test(voice)) ?? 'Samantha';
}

// Microsoft's neural voices from the Edge browser: free, but online and unofficial
async function requestEdgeSpeech(text: string, voice: string): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    const edgeClient = new MsEdgeTTS();
    try {
      const audio = await Promise.race([
        (async () => {
          await edgeClient.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
          // The text ends up in an XML request
          const { audioStream } = edgeClient.toStream(text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
          const chunks: Buffer[] = [];
          for await (const chunk of audioStream) chunks.push(Buffer.from(chunk));
          return Buffer.concat(chunks);
        })(),
        sleep(10_000, null, { ref: false }),
      ]);
      if (!audio || audio.length === 0) throw new Error('keine Audiodaten erhalten');
      return audio;
    } catch (error) {
      if (attempt >= 2) throw error; // The service sometimes drops the connection
    } finally {
      edgeClient.close();
    }
  }
}

// Returns the path of the audio file
async function renderSpeech(text: string, host: Host): Promise<string> {
  const basePath = join(tmpdir(), `musik-moderator-${process.pid}`);
  // The text and voice models together don't fit into memory next to other apps, and swapping makes the music stutter
  await fetch('http://127.0.0.1:11434/api/generate', {
    method: 'POST',
    body: JSON.stringify({ model: config.llmModel, keep_alive: 0 }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
  for (let attempt = 0; attempt < 20; attempt++) {
    const loadedModels: unknown = await fetch('http://127.0.0.1:11434/api/ps').then((response) => response.json()).catch(() => null);
    const isLoaded = isRecord(loadedModels) && Array.isArray(loadedModels.models)
      && loadedModels.models.some((model) => isRecord(model) && model.name === config.llmModel);
    if (!isLoaded) break;
    await sleep(250);
  }
  try {
    const speakCall = execFileAsync(
      '/usr/sbin/taskpolicy', // Lower priority than the music player
      ['-c', 'utility', config.pythonPath, join(import.meta.dirname, 'speak.py'), join(import.meta.dirname, `voices/${host.id}.wav`), `${basePath}.wav`],
      { env: { ...process.env, HF_HUB_OFFLINE: '1' }, timeout: 120_000 },
    );
    speakCall.child.stdin?.end(text);
    await speakCall;
    return `${basePath}.wav`;
  } catch (error) {
    log(`Lokale Stimme nicht verfügbar, nehme Edge: ${String(error).slice(-300)}`);
  }
  try {
    await writeFile(`${basePath}.mp3`, await requestEdgeSpeech(text, host.edgeVoice));
    return `${basePath}.mp3`;
  } catch (error) {
    log(`Edge-Stimme nicht verfügbar, nehme ${macVoice}: ${String(error)}`);
  }
  await writeFile(`${basePath}.txt`, text);
  await execFileAsync('say', ['-v', macVoice, '-r', '170', '-f', `${basePath}.txt`, '-o', `${basePath}.aiff`]);
  return `${basePath}.aiff`;
}

applySettings(JSON.parse(await readFile(settingsPath, 'utf8').catch(() => '{}')));
const macVoice = await findMacVoice();

// Chosen on the start screen
if (process.env.HOST_ID) {
  applySettings({ hostId: process.env.HOST_ID });
  await writeFile(settingsPath, JSON.stringify(settings, null, 2));
}
const chosenHost = (): Host => hosts.find((host) => host.id === settings.hostId) ?? hosts[0];
log(`LLM: ${config.llmModel}, es moderiert: ${chosenHost().name}`);

if (process.argv.includes('--demo')) {
  const demoDefaults = { album: '', isPaused: false, mediaType: '', imageUrl: '', durationSeconds: 0, elapsedSeconds: 0 };
  const demoSongs = [
    { ...demoDefaults, videoId: '1', title: 'Heroes (2017 Remaster)', artist: 'David Bowie' },
    { ...demoDefaults, videoId: '2', title: 'Ne me quitte pas', artist: 'Jacques Brel' },
    { ...demoDefaults, videoId: '3', title: 'Bohemian Rhapsody', artist: 'Queen' },
  ];
  const moderation = await writeModeration(
    demoSongs.slice(0, 2), demoSongs[2], false, chosenHost(), process.argv.includes('--story'));
  log(moderation);
  await execFileAsync('afplay', [await renderSpeech(moderation, chosenHost())]);
  process.exit(0);
}

const pickBreakLength = (): number =>
  isTestMode ? 1 : settings.minSongs + Math.floor(Math.random() * (settings.maxSongs - settings.minSongs + 1));

let currentSong: Song | null = null;
let currentInfo: SongInfo | null = null;
let listenedSeconds = 0;
let currentSongCounted = false;
let playedSongs: Song[] = [];
let songsUntilBreak = pickBreakLength();
let preparedForSongCount = 0; // Prepared speech is only valid for exactly this many played songs
let preparedModeration = '';
let preparedAudioPath = '';
let preparedUpcomingId = '';
let preparedHost = chosenHost();
let isPreparing = false;
let isSpeaking = false;
let isPlayerReachable = false;
let stopSpeech: (() => void) | null = null;
let lastPollTime = Date.now();

// Usually Pear reports the position every second. Sometimes it doesn't and only sends the running time across several songs
// when playback starts or stops. Then the position is counted here and only corrected with the reported changes.
const songClock = { position: 0, updatedAt: Date.now(), startedAt: Date.now(), reported: 0, reportedAtStart: 0, reportedChangeAt: 0, ticks: 0 };
const isPositionReported = (): boolean => isExtension || songClock.ticks >= 3;
// The new song is noticed up to two seconds late, so without reports the old one ends that much earlier than the clock says
const secondsBeforeEnd = (): number => (isExtension ? 0.8 : isPositionReported() ? 1.3 : 2.5);
function restartSongClock(reported: number): void {
  Object.assign(songClock, { position: 0, updatedAt: Date.now(), startedAt: Date.now(), reported, reportedAtStart: reported });
}
function updateSongClock(song: Song): number {
  if (isExtension) {
    songClock.position = song.elapsedSeconds;
    return song.durationSeconds - song.elapsedSeconds;
  }
  const now = Date.now();
  if (!song.isPaused) songClock.position += Math.min((now - songClock.updatedAt) / 1000, 2);
  songClock.updatedAt = now;
  if (song.elapsedSeconds !== songClock.reported) {
    const secondsSinceChange = (now - songClock.reportedChangeAt) / 1000;
    const isTick = song.elapsedSeconds - songClock.reported === 1 && secondsSinceChange < 2.5 && song.elapsedSeconds <= song.durationSeconds + 1;
    if (isTick) songClock.ticks++;
    if (isPositionReported() && song.elapsedSeconds <= song.durationSeconds + 1) {
      songClock.position = song.elapsedSeconds;
    } else {
      const reportedPosition = song.elapsedSeconds - songClock.reportedAtStart;
      const isPlausible = now - songClock.startedAt > 5000 && reportedPosition >= 0 && reportedPosition <= song.durationSeconds;
      if (!isPlausible) songClock.reportedAtStart = song.elapsedSeconds - Math.round(songClock.position);
      // Whole seconds are too coarse for small corrections, this is for jumps within the song
      else if (Math.abs(reportedPosition - songClock.position) > 2) songClock.position = reportedPosition;
    }
    songClock.reported = song.elapsedSeconds;
    songClock.reportedChangeAt = now;
  } else if (!song.isPaused && now - songClock.reportedChangeAt > 5000) {
    songClock.ticks = 0; // The reports have stopped
  }
  return song.durationSeconds - songClock.position;
}
let hasCheckedQueue = false;
let hasPreloadedNextSong = false;
const songHistory: { time: number; title: string; artist: string; imageUrl: string }[] = [];
const moderationHistory: { time: number; text: string; host: string }[] = [];

// Prepares the whole announcement as one sentence, which sounds more fluent than separate clips
async function prepareModeration(songs: Song[], upcomingSong: NamedSong | null, isLastStillPlaying = false): Promise<void> {
  const host = chosenHost();
  const moderation = await writeModeration(songs, upcomingSong, isLastStillPlaying, host);
  preparedAudioPath = await renderSpeech(moderation, host);
  preparedModeration = moderation;
  preparedHost = host;
  preparedUpcomingId = upcomingSong?.videoId ?? '';
  log(`${host.name} bereit: ${preparedModeration}`);
}

// The next song in the queue that will really play
async function getNextSong(): Promise<NamedSong | null> {
  let upcomingSongs: NamedSong[] = [];
  if (isExtension) {
    const payload = await callPlayer('GET', '/api/v1/queue/upcoming').catch(() => null);
    upcomingSongs = (Array.isArray(payload) ? payload : []).filter(isRecord)
      .map((entry) => ({ videoId: textOf(entry.videoId), title: textOf(entry.title), artist: textOf(entry.artist) }));
  } else {
    const payload = await callPlayer('GET', '/api/v1/queue/next').catch(() => null);
    if (isRecord(payload) && isRecord(payload.shortBylineText) && Array.isArray(payload.shortBylineText.runs)) {
      const artist = payload.shortBylineText.runs.map((run) => (isRecord(run) ? textOf(run.text) : '')).join('');
      upcomingSongs = [{ videoId: textOf(payload.videoId), title: textOf(payload.title), artist }];
    }
  }
  for (const song of upcomingSongs) {
    if (!song.videoId || !song.title || !song.artist) return null;
    const isAi = await isMadeWithAi(song.videoId).catch(() => false);
    if (!isAi || !settings.skipAiSongs) return song;
  }
  return null;
}

let skippedInARow = 0;
let lastSkip = { videoId: '', time: 0 };
// Returns true if the song was skipped because YouTube labels it as made with AI
async function skipIfMadeWithAi(song: Song): Promise<boolean> {
  if (!settings.skipAiSongs || knownAiLabels.get(song.videoId) !== true) {
    skippedInARow = 0;
    return false;
  }
  // The player may still report the old song for a moment, that must not skip the next one too
  if (lastSkip.videoId === song.videoId && Date.now() - lastSkip.time < 4000) return true;
  // A playlist can consist only of such songs
  if (skippedInARow >= 10) return false;
  skippedInARow++;
  lastSkip = { videoId: song.videoId, time: Date.now() };
  log(`Übersprungen, mit KI gemacht: ${song.artist} – ${song.title}`);
  await callPlayer('POST', '/api/v1/next');
  return true;
}

// Pear is controlled with the position of its volume slider (0-100) but reports the resulting loudness, e.g. 60 is reported
// as 29. Writing a reported value back would make the music quieter every time.
const loudnessOf = (slider: number): number => ((16 ** (slider / 100) - 1) / 15) * 100;
const sliderOf = (loudness: number): number => Math.round((Math.log(1 + (15 * loudness) / 100) / Math.log(16)) * 100);

type Volume = { slider: number; loudness: number }; // loudness 0: Pear doesn't report it
let volumeToRestore: Volume | null = null; // Set while the music is turned down
let reportedLoudness = 0;

const setSlider = (slider: number): Promise<unknown> => isExtension
  ? callPlayer('POST', '/api/v1/duck', { factor: loudnessOf(slider) / 100 }) // Share of the user's volume, 100 is all of it
  : callPlayer('POST', '/api/v1/volume', { volume: slider });

async function readLoudness(): Promise<number> {
  const volumeState = await callPlayer('GET', '/api/v1/volume').catch(() => null);
  return isRecord(volumeState) && typeof volumeState.state === 'number' ? volumeState.state : 0;
}

// Returns false if the user changed the volume in the meantime
async function fadeSlider(from: number, to: number, seconds: number): Promise<boolean> {
  const steps = Math.max(1, Math.round(seconds * (isExtension ? 30 : 10)));
  const start = Date.now();
  let lastSlider = from;
  for (let step = 1; step <= steps; step++) {
    const loudness = isExtension ? 0 : await readLoudness();
    if (loudness > 0 && step > 1 && Math.abs(loudness - loudnessOf(lastSlider)) > 10) return false;
    const slider = from + (to - from) * (step / steps);
    lastSlider = isExtension ? slider : Math.round(slider);
    await setSlider(lastSlider);
    await sleep(Math.max(0, start + (seconds * 1000 * step) / steps - Date.now()));
  }
  return true;
}

// Makes sure exactly the old volume is back, and then forgets it
async function restoreVolume(volume: Volume): Promise<void> {
  let slider = volume.slider;
  await setSlider(slider);
  for (let attempt = 0; volume.loudness > 0 && attempt < 6; attempt++) {
    await sleep(120);
    const difference = volume.loudness - (await readLoudness());
    if (difference === 0) break;
    slider = Math.min(100, Math.max(0, slider + Math.sign(difference)));
    await setSlider(slider);
  }
  await forgetVolume();
}

async function forgetVolume(): Promise<void> {
  volumeToRestore = null;
  await rm(volumeBackupPath, { force: true });
}

let preloadedVideoId = ''; // The upcoming song whose info was already requested

function showNewSong(song: Song): void {
  currentSong = song;
  currentInfo = null;
  listenedSeconds = 0;
  currentSongCounted = false;
  hasCheckedQueue = false;
  hasPreloadedNextSong = false;
  restartSongClock(song.elapsedSeconds);
  log(`♪ ${song.artist} – ${song.title}`);
  songHistory.unshift({ time: Date.now(), title: song.title, artist: song.artist, imageUrl: song.imageUrl });
  songHistory.splice(100);
  // Usually known already from checking the queue
  isMadeWithAi(song.videoId).then(async () => {
    if (currentSong?.videoId === song.videoId && !isSpeaking) await skipIfMadeWithAi(song);
  }).catch((error: unknown) => log(`KI-Hinweis nicht verfügbar: ${String(error)}`));
  // Songs that are skipped right away don't need any info
  void sleep(song.videoId === preloadedVideoId ? 0 : 1500).then(async () => {
    if (currentSong?.videoId !== song.videoId) return;
    const showInfo = (info: SongInfo): void => {
      if (currentSong?.videoId === song.videoId) currentInfo = info;
    };
    showInfo(await getSongInfo(song, showInfo));
  });
}

// Speaks like a radio host: over the end of the old song and into the beginning of the next one.
// before-next: the old song is about to end. restart: the new song has already started. resume: in the middle of a song.
async function speakPreparedModeration(mode: 'before-next' | 'restart' | 'resume'): Promise<void> {
  const oldVideoId = currentSong?.videoId;
  isSpeaking = true;
  let isMusicBack = false;
  try {
    const loudness = await readLoudness();
    const normalSlider = isExtension ? 100 : loudness > 0 ? sliderOf(loudness) : settings.musicVolume;
    const canFade = normalSlider > 0; // Otherwise the volume is unknown and stays untouched
    const quietSlider = Math.max(1, Math.round(normalSlider * 0.35));
    let isVolumeOurs = true;
    if (canFade) {
      volumeToRestore = { slider: normalSlider, loudness: isExtension ? 0 : loudness };
      if (!isExtension) await writeFile(volumeBackupPath, JSON.stringify(volumeToRestore));
    }

    const pauseMusic = async (): Promise<void> => {
      // A pause sent while a new track is still loading can get lost, so repeat until it sticks
      for (let attempt = 0; attempt < 6; attempt++) {
        await callPlayer('POST', '/api/v1/pause');
        await sleep(250);
        if ((await getCurrentSong())?.isPaused) return;
      }
    };
    if (canFade) isVolumeOurs = await fadeSlider(normalSlider, quietSlider, mode === 'restart' ? 0.4 : 2.5);
    // Without fading the host doesn't talk over the music
    if (mode === 'restart' || !canFade) await pauseMusic();

    introducedHostId = preparedHost.id;
    moderationHistory.unshift({ time: Date.now(), text: preparedModeration, host: preparedHost.name });
    moderationHistory.splice(50);
    const { stdout: audioInfo } = await execFileAsync('afinfo', [preparedAudioPath]);
    const speechSeconds = Number(audioInfo.match(/duration: ([\d.]+)/)?.[1] ?? 0);
    const speechStart = Date.now();
    let isSpeechOver = false;
    // Pear turns the music down inside the app, the voice has to follow. Factor 4 keeps it clearly above the music.
    const musicLevel = loudness > 0 ? loudness / 100 : settings.musicVolume > 0 ? loudnessOf(settings.musicVolume) / 100 : 0.15;
    const voiceLevel = Math.min(1, Math.max(0.05, musicLevel * 4 * (settings.voicePercent / 100)));
    const playback = execFileAsync('afplay', ['-v', voiceLevel.toFixed(3), preparedAudioPath]);
    stopSpeech = () => {
      isSpeechOver = true;
      playback.child.kill();
    };
    const speechDone = playback.catch((error: unknown) => {
      if (!isSpeechOver) log(`Wiedergabe fehlgeschlagen: ${String(error)}`);
    }).finally(() => {
      isSpeechOver = true;
    });

    if (mode !== 'resume') {
      let hasOldSongEnded = mode === 'restart' || !canFade;
      let hasNextSongLoaded = mode === 'restart';
      // The next song starts underneath the last words
      while (!isSpeechOver && (Date.now() - speechStart) / 1000 < speechSeconds - (canFade ? 2.5 : 0)) {
        await sleep(100);
        if (hasOldSongEnded) continue;
        const song = await getCurrentSong();
        if (!song) continue;
        hasNextSongLoaded = song.videoId !== oldVideoId;
        const remainingSeconds = updateSongClock(song);
        if (hasNextSongLoaded || remainingSeconds < secondsBeforeEnd()) {
          hasOldSongEnded = true;
          await pauseMusic();
          hasNextSongLoaded = (await getCurrentSong())?.videoId !== oldVideoId;
        }
      }
      if (!hasNextSongLoaded) hasNextSongLoaded = (await getCurrentSong())?.videoId !== oldVideoId;
      if (!canFade) await speechDone;
      if (hasNextSongLoaded) await callPlayer('POST', '/api/v1/seek-to', { seconds: 0 });
      else await callPlayer('POST', '/api/v1/next');
      await sleep(400); // The player usually starts by itself, play is only a safeguard
      await callPlayer('POST', '/api/v1/play');
      isMusicBack = true;
      // Show the next song as soon as it plays, not only when the host is done
      let skippedVideoId = '';
      for (let attempt = 0; attempt < 15; attempt++) {
        const newSong = await getCurrentSong();
        if (newSong && newSong.videoId !== oldVideoId && newSong.videoId !== skippedVideoId) {
          if (await skipIfMadeWithAi(newSong)) {
            skippedVideoId = newSong.videoId;
            attempt = 0;
            continue;
          }
          showNewSong(newSong);
          break;
        }
        if (mode === 'restart') {
          restartSongClock(newSong?.elapsedSeconds ?? 0); // Already shown
          break;
        }
        await sleep(150);
      }
    } else if (!canFade) {
      await speechDone;
    }
    // Full volume only once the host is done
    await speechDone;
    if (canFade) {
      const loudnessAfterSpeech = isExtension ? 0 : await readLoudness();
      if (loudnessAfterSpeech > 0 && Math.abs(loudnessAfterSpeech - loudnessOf(quietSlider)) > 3) isVolumeOurs = false;
      // If the user changed the volume while the host was talking, that stays
      if (isVolumeOurs && volumeToRestore) isVolumeOurs = await fadeSlider(quietSlider, volumeToRestore.slider, 5);
      if (isVolumeOurs && volumeToRestore) await restoreVolume(volumeToRestore);
    }
    await forgetVolume();
  } finally {
    stopSpeech = null;
    playedSongs = [];
    preparedForSongCount = 0;
    songsUntilBreak = pickBreakLength();
    // Only needed if something above failed
    if (volumeToRestore !== null) {
      await restoreVolume(volumeToRestore).catch(() => {});
    }
    if (!isMusicBack) await callPlayer('POST', '/api/v1/play').catch(() => {});
    isSpeaking = false;
  }
}

async function moderateNow(): Promise<void> {
  const song = currentSong;
  if (!song || isPreparing || isSpeaking) return;
  isPreparing = true;
  preparedForSongCount = 0;
  try {
    const earlierSongs = playedSongs.filter((playedSong) => playedSong.videoId !== song.videoId).slice(-4);
    await prepareModeration([...earlierSongs, song], null, true);
    if (currentSong?.videoId !== song.videoId) {
      log('Song hat gewechselt, Moderation verworfen');
      return;
    }
    currentSongCounted = true; // Already announced
    await speakPreparedModeration('resume');
  } finally {
    isPreparing = false;
  }
}

const panelOrigins = [`http://127.0.0.1:${config.panelPort}`, `http://localhost:${config.panelPort}`];
const panelServer = createServer(async (request, response) => {
  const sendJson = (payload: unknown): void => {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(payload));
  };
  try {
    // Keeps other websites open in the browser from reading or controlling the player
    const isOwnHost = panelOrigins.includes(`http://${request.headers.host}`);
    if (!isOwnHost || (request.method === 'POST' && !panelOrigins.includes(request.headers.origin ?? ''))) {
      response.writeHead(403).end();
      return;
    }

    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; img-src https:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      });
      response.end(await readFile(join(import.meta.dirname, 'panel.html')));
    } else if (request.method === 'GET' && request.url === '/state') {
      sendJson({
        song: currentSong && { ...currentSong, elapsedSeconds: songClock.position }, isAiSong: currentSong !== null && knownAiLabels.get(currentSong.videoId) === true, infoStage: currentInfo === null ? 0 : currentInfo.isComplete ? 2 : 1, settings: { ...settings, musicVolume: volumeToRestore?.slider ?? (reportedLoudness > 0 ? sliderOf(reportedLoudness) : settings.musicVolume) }, isTestMode, songHistory, moderationHistory, isPlayerReachable, isPreparing, isSpeaking,
        songsUntilBreak: Math.max(0, songsUntilBreak - playedSongs.length),
      });
    } else if (request.method === 'GET' && request.url === '/info') {
      sendJson(currentInfo);
    } else if (request.method === 'POST' && request.url === '/action') {
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 10_000) throw new Error('Anfrage zu gross');
      }
      const action: unknown = JSON.parse(body);
      const actionType = isRecord(action) ? textOf(action.type) : '';
      if (actionType === 'moderate-now') {
        moderateNow().catch((error: unknown) => log(`Moderation fehlgeschlagen: ${String(error)}`));
      } else if (actionType === 'stop-speech') {
        stopSpeech?.();
      } else if (['next', 'previous', 'toggle-play'].includes(actionType)) {
        if (!isSpeaking) await callPlayer('POST', `/api/v1/${actionType}`);
      } else if (actionType === 'test-mode' && isRecord(action)) {
        isTestMode = action.isEnabled === true;
        songsUntilBreak = pickBreakLength();
      } else if (actionType === 'settings' && isRecord(action)) {
        applySettings(action.settings);
        if (isRecord(action.settings) && typeof action.settings.musicVolume === 'number') {
          // While the host is talking, only the level to return to changes
          if (volumeToRestore !== null) volumeToRestore = { slider: settings.musicVolume, loudness: 0 };
          else await setSlider(settings.musicVolume);
        }
        if (preparedForSongCount === 0) songsUntilBreak = pickBreakLength();
        await writeFile(settingsPath, JSON.stringify(settings, null, 2));
      }
      sendJson({ ok: true });
    } else {
      response.writeHead(404).end();
    }
  } catch (error) {
    log(`Panel: ${String(error)}`);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});
panelServer.on('error', (error) => {
  log(`Panel konnte nicht starten (läuft der Moderator schon?): ${error.message}`);
  process.exit(1);
});
panelServer.listen(config.panelPort, '127.0.0.1', async () => {
  log(`Panel: ${panelOrigins[0]}`);
  if (process.env.NO_PANEL) return;
  await execFileAsync('open', ['-a', 'Zen', panelOrigins[0]])
    .catch(() => execFileAsync('open', [panelOrigins[0]])) // Default browser
    .catch(() => {});
});

log('Verbinde mit Pear Desktop (beim ersten Mal dort "Erlauben" klicken)');
while (!accessToken) {
  try {
    const response = await fetch(`${config.playerUrl}/auth/musik-moderator`, { method: 'POST' });
    if (response.status === 403) {
      log('Zugriff in Pear Desktop abgelehnt');
      process.exit(1);
    }
    const payload: unknown = await response.json();
    accessToken = isRecord(payload) ? textOf(payload.accessToken) : '';
  } catch {
    // Pear Desktop is not running yet
  }
  if (!accessToken) await sleep(3000);
}
log('Verbunden');

// The last run was cut off in the middle of a fade
const volumeBackup: unknown = JSON.parse(await readFile(volumeBackupPath, 'utf8').catch(() => 'null'));
if (!isExtension && isRecord(volumeBackup) && typeof volumeBackup.slider === 'number' && typeof volumeBackup.loudness === 'number') {
  await restoreVolume({ slider: volumeBackup.slider, loudness: volumeBackup.loudness });
}
if (isExtension) log('Musik kommt aus dem Browser');
else log((await readLoudness()) > 0 ? 'Pear meldet die Lautstärke' : 'Pear meldet die Lautstärke nicht, es gilt der Regler im Panel');

process.on('exit', () => {
  for (const extension of ['wav', 'mp3', 'txt', 'aiff']) rmSync(join(tmpdir(), `musik-moderator-${process.pid}.${extension}`), { force: true });
});
process.on('SIGINT', async () => {
  stopSpeech?.();
  // Don't leave the music paused or quiet when stopped mid-moderation
  if (volumeToRestore !== null) await restoreVolume(volumeToRestore).catch(() => {});
  if (isSpeaking) await callPlayer('POST', '/api/v1/play').catch(() => {});
  process.exit(0);
});

// Keeps the progress in the panel moving while a host is talking
setInterval(async () => {
  if (!isSpeaking) return;
  const song = await getCurrentSong().catch(() => null);
  if (!song || song.videoId !== currentSong?.videoId) return;
  currentSong = song;
  updateSongClock(song);
}, 500);

while (true) {
  // Look more often shortly before the end, so the pause comes at the right moment
  const isNearEnd = currentSong !== null && preparedForSongCount > 0 && currentSong.durationSeconds - songClock.position < 14;
  await sleep(isNearEnd ? 100 : 400);
  const now = Date.now();
  const secondsSincePoll = Math.min((now - lastPollTime) / 1000, 2);
  lastPollTime = now;

  if (isSpeaking) continue;

  try {
    const song = await getCurrentSong();
    isPlayerReachable = true;
    if (!isNearEnd) reportedLoudness = await readLoudness();
    if (!song || isSpeaking) continue;

    if (song.videoId !== currentSong?.videoId) {
      if (await skipIfMadeWithAi(song)) {
        await sleep(500);
        continue;
      }
      // When skipping quickly in test mode, wait for the moderation instead of moving it to the next song
      while (isTestMode && isPreparing) await sleep(200);
      const breakIsReady = settings.isEnabled && playedSongs.length > 0 && preparedForSongCount === playedSongs.length;
      showNewSong(song);
      if (breakIsReady) {
        // Someone skipped or changed the queue, so the announced song is wrong
        if (preparedUpcomingId !== song.videoId) {
          isPreparing = true;
          await prepareModeration(playedSongs, song).finally(() => {
            isPreparing = false;
          });
        }
        await speakPreparedModeration('restart');
      }
      continue;
    }

    const remainingSeconds = updateSongClock(song);
    currentSong = song;
    if (!song.isPaused) listenedSeconds += secondsSincePoll;

    // Load the info for the next song ahead of time, so it is there when the song starts
    if (song.durationSeconds > 0 && remainingSeconds < 40 && !hasPreloadedNextSong) {
      hasPreloadedNextSong = true;
      void getNextSong().then((nextSong) => {
        if (!nextSong) return;
        preloadedVideoId = nextSong.videoId;
        return getSongInfo({ ...song, ...nextSong, album: '', imageUrl: '' });
      }).catch((error: unknown) => log(`Vorausladen fehlgeschlagen: ${String(error)}`));
    }

    if (settings.isEnabled && !song.isPaused && !isPreparing && song.durationSeconds > 0
      && playedSongs.length > 0 && preparedForSongCount === playedSongs.length) {
      if (remainingSeconds < 40 && !hasCheckedQueue) {
        // The queue or the chosen host may have changed since the moderation was prepared
        hasCheckedQueue = true;
        const nextSong = await getNextSong();
        if (nextSong && (nextSong.videoId !== preparedUpcomingId || preparedHost !== chosenHost())) {
          isPreparing = true;
          void prepareModeration([...playedSongs], nextSong)
            .catch((error: unknown) => log(`Moderation fehlgeschlagen: ${String(error)}`))
            .finally(() => {
              isPreparing = false;
            });
        }
      } else if (remainingSeconds < secondsBeforeEnd() + (reportedLoudness > 0 || settings.musicVolume > 0 ? 7 : 0) && preparedUpcomingId) {
        await speakPreparedModeration('before-next');
        continue;
      }
    }
    if (currentSongCounted || (!isTestMode && listenedSeconds < settings.secondsUntilSongCounts) || /podcast/i.test(song.mediaType)) continue;
    currentSongCounted = true;
    if (!settings.isEnabled) {
      playedSongs = [];
      continue;
    }
    playedSongs.push(song);

    // Prepare in the background while the last song is still playing. If that fails or takes too long, the next song tries again.
    if (playedSongs.length >= songsUntilBreak && !isPreparing) {
      isPreparing = true;
      const songsForBreak = [...playedSongs];
      void (async () => {
        try {
          await prepareModeration(songsForBreak, await getNextSong());
          preparedForSongCount = songsForBreak.length;
        } catch (error) {
          log(`Moderation fehlgeschlagen: ${String(error)}`);
        } finally {
          isPreparing = false;
        }
      })();
    }
  } catch (error) {
    isPlayerReachable = false;
    log(`Player nicht erreichbar: ${String(error)}`);
    await sleep(5000);
  }
}
