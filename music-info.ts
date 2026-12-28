import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type Song = {
  videoId: string; title: string; artist: string; album: string; isPaused: boolean; mediaType: string;
  imageUrl: string; durationSeconds: number; elapsedSeconds: number;
};
export type Article = { title: string; source: string; url: string; imageUrl: string; sections: { heading: string; text: string }[] };
export type Fact = { label: string; value: string };
export type SongInfo = {
  songArticle: Article | null;
  artistArticle: Article | null;
  albumArticle: Article | null;
  songFacts: Fact[];
  artistFacts: Fact[];
  artistImageUrl: string;
  topSongs: string[];
  albums: { title: string; year: string; imageUrl: string }[];
  relatedArtists: string[];
  links: { label: string; url: string }[];
  comments: Comments | null;
  isComplete: boolean; // false while only the fast sources are in
};
export type Comments = { videoTitle: string; url: string; count: string; entries: { author: string; time: string; likes: string; text: string }[] };

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
export const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const numberOf = (value: unknown): number => (typeof value === 'number' ? value : 0);
const recordOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const recordsOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : []);
export const normalize = (text: string): string =>
  text.toLowerCase().normalize('NFKD').replace(/[^\p{Letter}\p{Number}]/gu, '');

export const mainArtistOf = (song: Pick<Song, 'artist'>): string => song.artist.split(/,| & | feat\.? | x /i)[0].trim();
// Drops additions like "(2017 Remaster)", "[Official Video]" or "- Remastered 2011"
export const cleanTitleOf = (song: Pick<Song, 'title'>): string =>
  song.title.replace(/\s*[([].*$/, '').replace(/\s+-\s+.*(remaster|version|live|edit|mix).*$/i, '').trim() || song.title;

async function fetchJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'music-moderator/1.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return response.json();
    // MusicBrainz is often overloaded and answers with 503
    const waitSeconds = Number(response.headers.get('retry-after')) || 2;
    // Don't hold everything up for long waits: the source is left out and tried again the next time the song plays
    if (![429, 503].includes(response.status) || attempt >= 3 || waitSeconds > 5) throw new Error(`${new URL(url).hostname}: ${response.status}`);
    await sleep(waitSeconds * 1000);
  }
}

// Wikipedia limits requests strictly, so they run one after the other and stop for a while after a refusal
let wikipediaQueue: Promise<unknown> = Promise.resolve();
let wikipediaPausedUntil = 0;
function fetchWikipedia(url: string): Promise<unknown> {
  const request = wikipediaQueue.then(async () => {
    if (Date.now() < wikipediaPausedUntil) throw new Error('Wikipedia macht Pause');
    const response = await fetch(url, { headers: { 'User-Agent': 'music-moderator/1.0' }, signal: AbortSignal.timeout(10_000) });
    if (response.status === 429) {
      wikipediaPausedUntil = Date.now() + Math.max(Number(response.headers.get('retry-after')) || 0, 15 * 60) * 1000;
    }
    if (!response.ok) throw new Error(`Wikipedia: ${response.status}`);
    return response.json();
  });
  wikipediaQueue = request.catch(() => {}).then(() => sleep(1000));
  return request;
}

// The YouTube responses are deeply nested, so collect all values of a key wherever they are
const findAll = (value: unknown, key: string): unknown[] => {
  if (Array.isArray(value)) return value.flatMap((entry) => findAll(entry, key));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([entryKey, entry]) => [...(entryKey === key ? [entry] : []), ...findAll(entry, key)]);
};
const runsText = (value: unknown): string => recordsOf(recordOf(value).runs).map((run) => textOf(run.text)).join('');

async function requestYouTube(endpoint: string, body: object): Promise<unknown> {
  const response = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://www.youtube.com' },
    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20261201.01.00', hl: 'en', gl: 'CH' } }, ...body }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`YouTube: ${response.status}`);
  return response.json();
}

// The page of a video is needed for the comments and for the AI label
const cachedVideoPages = new Map<string, Promise<unknown>>();
function getVideoPage(videoId: string): Promise<unknown> {
  const cached = cachedVideoPages.get(videoId);
  if (cached) return cached;
  const page = requestYouTube('next', { videoId });
  cachedVideoPages.set(videoId, page);
  page.catch(() => cachedVideoPages.delete(videoId));
  for (const oldVideoId of [...cachedVideoPages.keys()].slice(0, -20)) cachedVideoPages.delete(oldVideoId);
  return page;
}

// YouTube labels songs as made with AI, based on what labels declare and its own detection. It misses some.
export const knownAiLabels = new Map<string, boolean>();
export async function isMadeWithAi(videoId: string): Promise<boolean> {
  const known = knownAiLabels.get(videoId);
  if (known !== undefined) return known;
  const page = await getVideoPage(videoId);
  // Only the label of the video itself, the page also lists other videos
  const mainInfo = recordOf(findAll(page, 'videoPrimaryInfoRenderer')[0]);
  const hasLabel = findAll(mainInfo.badges, 'metadataBadgeRenderer').some((badge) => textOf(recordOf(badge).label) === 'AI');
  knownAiLabels.set(videoId, hasLabel);
  return hasLabel;
}

// Comments from the regular YouTube, unofficial like the website's own requests. The audio versions on YouTube Music
// often have comments turned off, then other videos of the same song are used.
async function loadComments(videoId: string, title: string, artist: string): Promise<Comments | null> {
  const commentsOf = async (id: string, videoTitle: string): Promise<Comments | null> => {
    const page = await getVideoPage(id);
    const section = findAll(page, 'itemSectionRenderer').map(recordOf).find((entry) => entry.sectionIdentifier === 'comment-item-section');
    const continuation = textOf(findAll(section, 'token')[0]);
    if (!continuation) return null; // Comments are turned off
    const result = await requestYouTube('next', { continuation });
    const entries = findAll(result, 'commentEntityPayload').map(recordOf).map((payload) => ({
      author: textOf(recordOf(payload.author).displayName),
      time: textOf(recordOf(payload.properties).publishedTime),
      likes: textOf(recordOf(payload.toolbar).likeCountNotliked).trim(),
      text: textOf(recordOf(recordOf(payload.properties).content).content).trim(),
    })).filter((entry) => entry.text !== '');
    if (entries.length === 0) return null;
    return {
      videoTitle, url: `https://www.youtube.com/watch?v=${id}`, entries: entries.slice(0, 12),
      count: runsText(recordOf(findAll(result, 'commentsHeaderRenderer')[0]).countText),
    };
  };

  const ownComments = await commentsOf(videoId, title);
  if (ownComments && ownComments.entries.length >= 5) return ownComments;
  const search = await requestYouTube('search', { query: `${artist} ${title}` });
  const isOtherVersion = (videoTitle: string): boolean => /\b(cover|karaoke|reaction|tutorial|lesson|instrumental|remix)\b/i.test(videoTitle);
  const otherVideos = findAll(search, 'videoRenderer').map(recordOf)
    .map((video) => ({ id: textOf(video.videoId), title: runsText(video.title), channel: runsText(video.ownerText) }))
    .filter((video) => video.id !== videoId && !video.channel.endsWith('- Topic')
      && (!isOtherVersion(video.title) || isOtherVersion(title)) && normalize(video.title).includes(normalize(title))
      && normalize(video.title + video.channel).includes(normalize(artist)))
    .slice(0, 2);
  const candidates = [ownComments, ...(await Promise.all(otherVideos.map((video) => commentsOf(video.id, video.title))))];
  return candidates.filter((candidate) => candidate !== null).sort((first, second) => second.entries.length - first.entries.length)[0] ?? null;
}

// Biography and album description from YouTube Music itself. Unofficial, the same requests the website makes.
async function loadYouTubeMusic(videoId: string): Promise<{ artist: Article | null; album: Article | null }> {
  const request = async (endpoint: string, body: object): Promise<unknown> => {
    const response = await fetch(`https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://music.youtube.com' },
      body: JSON.stringify({ context: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20261201.01.00', hl: 'en', gl: 'CH' } }, ...body }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`YouTube Music: ${response.status}`);
    return response.json();
  };
  const queue = await request('next', { videoId });
  const queueEntry = findAll(queue, 'playlistPanelVideoRenderer').map(recordOf).find((entry) => entry.videoId === videoId);
  const pageIds = findAll(queueEntry?.longBylineText, 'browseId').map(textOf);
  const loadPage = async (pageId: string | undefined, headerKey: string): Promise<Article | null> => {
    if (!pageId) return null;
    const page = await request('browse', { browseId: pageId });
    const header = recordOf(findAll(page, headerKey)[0]);
    const description = runsText(recordOf(findAll(page, 'musicDescriptionShelfRenderer')[0]).description);
    const [text, attribution] = description.split(/\n+\s*(?:Source|From):?\s+(?=Wikipedia)/);
    if (text.trim().length < 40) return null;
    const thumbnails = recordsOf(findAll(header, 'thumbnails')[0]);
    return {
      title: runsText(header.title),
      source: attribution ? `YouTube Music, from ${attribution}` : 'YouTube Music',
      url: `https://music.youtube.com/browse/${pageId}`,
      imageUrl: textOf(thumbnails[thumbnails.length - 1]?.url),
      sections: [{ heading: 'Overview', text: text.trim() }],
    };
  };
  const [artist, album] = await Promise.all([
    loadPage(pageIds.find((pageId) => pageId.startsWith('UC')), 'musicImmersiveHeaderRenderer'),
    loadPage(pageIds.find((pageId) => pageId.startsWith('MPRE')), 'musicResponsiveHeaderRenderer'),
  ]);
  return { artist, album };
}

// Only returns an article whose title matches exactly, so unrelated articles never show up.
async function findArticle(name: string, searchQuery: string, mustMention: string): Promise<Article | null> {
  if (!normalize(name)) return null;
  for (const language of ['en', 'de']) {
    const apiUrl = `https://${language}.wikipedia.org/w/api.php?format=json&formatversion=2&action=query&`;
    const search = recordOf(await fetchWikipedia(apiUrl + new URLSearchParams({
      generator: 'search', gsrsearch: searchQuery, gsrlimit: '6',
      prop: 'extracts|pageprops', ppprop: 'disambiguation', exintro: '1', explaintext: '1', exlimit: 'max',
    })));
    const match = recordsOf(recordOf(search.query).pages)
      .sort((first, second) => numberOf(first.index) - numberOf(second.index))
      .find((page) => {
        const intro = textOf(page.extract);
        return !page.pageprops
          && normalize(textOf(page.title).replace(/\s*\(.*\)$/, '')) === normalize(name)
          && /band\b|musik|music|sänger|singer|rapper|song|lied\b|single|album|\bDJ\b|komponist|duo\b/i.test(intro.slice(0, 600))
          && normalize(intro).includes(normalize(mustMention));
      });
    if (!match) continue;

    const details = recordOf(await fetchWikipedia(apiUrl + new URLSearchParams({
      pageids: String(match.pageid), prop: 'extracts|pageimages|info', inprop: 'url',
      explaintext: '1', exsectionformat: 'wiki', piprop: 'thumbnail', pithumbsize: '640',
    })));
    const page = recordsOf(recordOf(details.query).pages)[0];
    if (!page) continue;

    // The extract looks like "Intro\n== Heading ==\nText\n=== Subheading ===\nText"
    const parts = textOf(page.extract).split(/^={2,}\s*(.+?)\s*={2,}\s*$/m);
    const sections = [{ heading: 'Overview', text: parts[0].trim() }];
    for (let index = 1; index < parts.length; index += 2) {
      sections.push({ heading: parts[index], text: (parts[index + 1] ?? '').trim() });
    }
    const uninteresting = /einzelnachweis|weblink|literatur|quellen|siehe auch|anmerkung|diskogra|discogra|titelliste|track listing|references|external links|see also|notes|further reading|personnel|chart|alben$|^singles$|auszeichnungen für|certification|filmogra/i;
    return {
      title: textOf(page.title),
      source: language === 'de' ? 'German Wikipedia (CC BY-SA)' : 'Wikipedia (CC BY-SA)',
      url: textOf(page.fullurl),
      imageUrl: textOf(recordOf(page.thumbnail).source),
      sections: sections.filter((section) => section.text.length > 80 && !uninteresting.test(section.heading)).slice(0, 25),
    };
  }
  return null;
}

async function loadDeezer(title: string, artist: string) {
  const apiUrl = 'https://api.deezer.com';
  const artistSearch = recordOf(await fetchJson(`${apiUrl}/search/artist?${new URLSearchParams({ q: artist, limit: '10' })}`));
  const artistMatch = recordsOf(artistSearch.data)
    .filter((entry) => normalize(textOf(entry.name)) === normalize(artist))
    .sort((first, second) => numberOf(second.nb_fan) - numberOf(first.nb_fan))[0];
  if (!artistMatch) return null;

  const [trackSearch, topSongs, albums, related] = await Promise.all([
    fetchJson(`${apiUrl}/search?${new URLSearchParams({ q: `${artist} ${title}`, limit: '25' })}`).then(recordOf),
    fetchJson(`${apiUrl}/artist/${artistMatch.id}/top?limit=10`).then(recordOf),
    fetchJson(`${apiUrl}/artist/${artistMatch.id}/albums?limit=100`).then(recordOf),
    fetchJson(`${apiUrl}/artist/${artistMatch.id}/related?limit=8`).then(recordOf),
  ]);
  const uniqueBy = <Entry>(entries: Entry[], keyOf: (entry: Entry) => string): Entry[] =>
    entries.filter((entry, index) => entries.findIndex((other) => keyOf(other) === keyOf(entry)) === index);
  const withoutAdditions = (name: string): string => name.replace(/\s*[([].*$/, '');

  const trackMatch = recordsOf(trackSearch.data).find((track) =>
    recordOf(track.artist).id === artistMatch.id && normalize(withoutAdditions(textOf(track.title))) === normalize(title));
  const track = trackMatch ? recordOf(await fetchJson(`${apiUrl}/track/${trackMatch.id}`)) : {};
  const album = trackMatch ? recordOf(await fetchJson(`${apiUrl}/album/${recordOf(trackMatch.album).id}`)) : {};
  const guests = recordsOf(track.contributors).map((person) => textOf(person.name)).filter((name) => normalize(name) !== normalize(artist));
  const beatsPerMinute = Math.round(numberOf(track.bpm));
  return {
    facts: [
      { label: 'Album', value: textOf(album.title) },
      { label: 'Released', value: textOf(album.release_date).slice(0, 4) },
      { label: 'With', value: guests.join(', ') },
      { label: 'Genre', value: recordsOf(recordOf(album.genres).data).map((genre) => textOf(genre.name)).join(', ') },
      { label: 'Label', value: textOf(album.label) },
      { label: 'Tempo', value: beatsPerMinute > 0 ? `${beatsPerMinute} BPM` : '' },
    ],
    imageUrl: textOf(artistMatch.picture_xl),
    topSongs: uniqueBy(recordsOf(topSongs.data).map((song) => withoutAdditions(textOf(song.title))), normalize).slice(0, 5),
    albums: uniqueBy(
      recordsOf(albums.data)
        .filter((entry) => entry.record_type === 'album')
        .sort((first, second) => textOf(first.release_date).localeCompare(textOf(second.release_date)))
        .map((entry) => ({ title: withoutAdditions(textOf(entry.title)), year: textOf(entry.release_date).slice(0, 4), imageUrl: textOf(entry.cover_medium) })),
      (entry) => normalize(entry.title),
    ).reverse().slice(0, 8),
    relatedArtists: recordsOf(related.data).map((relatedArtist) => textOf(relatedArtist.name)),
  };
}

async function loadAudioDb(artist: string): Promise<Article | null> {
  // 123 is the public key for everyone
  const search = recordOf(await fetchJson(`https://www.theaudiodb.com/api/v1/json/123/search.php?${new URLSearchParams({ s: artist })}`));
  const match = recordsOf(search.artists).find((entry) => normalize(textOf(entry.strArtist)) === normalize(artist));
  if (!match) return null;
  const text = textOf(match.strBiographyEN) || textOf(match.strBiography) || textOf(match.strBiographyDE);
  if (text.length < 40) return null;
  return {
    title: artist, source: 'TheAudioDB', url: `https://www.theaudiodb.com/artist/${textOf(match.idArtist)}`,
    imageUrl: textOf(match.strArtistThumb), sections: [{ heading: 'Overview', text: text.trim() }],
  };
}

// Biographies stay in memory, so further songs by the same artist don't cause new requests
const cachedBiographies = new Map<string, Promise<Article | null>>();
function loadBiography(artist: string, youTubeArticle: Article | null): Promise<Article | null> {
  const cached = cachedBiographies.get(artist);
  if (cached) return cached;
  const lengthOf = (article: Article | null): number => (article?.sections ?? []).reduce((sum, section) => sum + section.text.length, 0);
  const loading = (async () => {
    const audioDbArticle = await loadAudioDb(artist).catch(() => null);
    // Wikipedia only if the others have little to say
    const wikipediaArticle = Math.max(lengthOf(youTubeArticle), lengthOf(audioDbArticle)) < 500
      ? await findArticle(artist, `${artist} band music`, '')
      : null;
    return [youTubeArticle, audioDbArticle, wikipediaArticle].sort((first, second) => lengthOf(second) - lengthOf(first))[0];
  })();
  cachedBiographies.set(artist, loading);
  loading.catch(() => cachedBiographies.delete(artist));
  return loading;
}

// MusicBrainz allows one request per second, so requests run one after the other
let musicBrainzQueue: Promise<unknown> = Promise.resolve();
function fetchMusicBrainz(path: string): Promise<unknown> {
  const request = musicBrainzQueue.then(() => fetchJson(`https://musicbrainz.org/ws/2/${path}`));
  musicBrainzQueue = request.catch(() => {}).then(() => sleep(1100));
  return request;
}

const cachedYears = new Map<string, number>();

// Year of the earliest known release, so remasters and compilations don't count. 0 if unknown.
export async function getReleaseYear(song: Song): Promise<number> {
  const artist = mainArtistOf(song);
  const title = cleanTitleOf(song);
  const cacheKey = `${artist}|${title}`;
  const cachedYear = cachedYears.get(cacheKey);
  if (cachedYear !== undefined) return cachedYear;
  try {
    const query = `recording:"${title.replaceAll('"', '')}" AND artist:"${artist.replaceAll('"', '')}"`;
    let year = 0;
    // One search returns at most 100 recordings, so keep looking for older ones until there are none
    for (let attempt = 0; attempt < 4; attempt++) {
      const olderOnly = year > 0 ? ` AND firstreleasedate:[1900 TO ${year - 1}]` : '';
      const search = recordOf(await fetchMusicBrainz(`recording?${new URLSearchParams({ query: query + olderOnly, limit: '100', fmt: 'json' })}`));
      const years = recordsOf(search.recordings)
        .filter((recording) => normalize(textOf(recording.title)) === normalize(title))
        .map((recording) => Number(textOf(recording['first-release-date']).slice(0, 4)))
        .filter((foundYear) => foundYear > 1900 && (year === 0 || foundYear < year));
      if (years.length === 0) break;
      year = Math.min(...years);
    }
    cachedYears.set(cacheKey, year);
    return year;
  } catch (error) {
    console.log(`Erscheinungsjahr nicht verfügbar: ${String(error)}`);
    return 0;
  }
}

// Newest or already announced release of the artist, if it is from the last twelve months
export async function getLatestRelease(song: Song): Promise<string> {
  const artist = mainArtistOf(song);
  const search = recordOf(await fetchJson(`https://api.deezer.com/search?${new URLSearchParams({ q: `artist:"${artist}" track:"${cleanTitleOf(song)}"`, limit: '5' })}`));
  const match = recordsOf(search.data).map((track) => recordOf(track.artist)).find((entry) => normalize(textOf(entry.name)) === normalize(artist));
  if (!match) return '';
  const albums = recordOf(await fetchJson(`https://api.deezer.com/artist/${match.id}/albums?limit=300`));
  const newest = recordsOf(albums.data)
    .filter((album) => /^\d{4}-\d{2}-\d{2}$/.test(textOf(album.release_date)))
    .sort((first, second) => textOf(second.release_date).localeCompare(textOf(first.release_date)))[0];
  if (!newest) return '';
  const releaseDate = new Date(textOf(newest.release_date));
  if (Date.now() - releaseDate.getTime() > 365 * 24 * 60 * 60 * 1000) return '';
  const month = releaseDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const isUpcoming = releaseDate.getTime() > Date.now();
  return `${isUpcoming ? 'Upcoming release, not out yet' : 'Newest release, already out'}: ${textOf(newest.record_type) || 'release'} "${textOf(newest.title)}" by ${artist}, ${month}`;
}

async function loadCredits(title: string, artist: string): Promise<Fact[]> {
  const query = `recording:"${title.replaceAll('"', '')}" AND artist:"${artist.replaceAll('"', '')}"`;
  const search = recordOf(await fetchMusicBrainz(`recording?${new URLSearchParams({ query, limit: '50', fmt: 'json' })}`));
  // The oldest studio recording. Live versions and remixes have other places and producers.
  const match = recordsOf(search.recordings)
    .filter((recording) => normalize(textOf(recording.title)) === normalize(title)
      && !/live|remix|demo|session|instrumental/i.test(textOf(recording.disambiguation)) && textOf(recording['first-release-date']) !== '')
    .sort((first, second) => textOf(first['first-release-date']).localeCompare(textOf(second['first-release-date'])))[0];
  if (!match) return [];
  const recording = recordOf(await fetchMusicBrainz(`recording/${textOf(match.id)}?inc=artist-rels+place-rels+work-rels+work-level-rels&fmt=json`));
  const relations = recordsOf(recording.relations);
  const workRelations = relations.flatMap((relation) => recordsOf(recordOf(relation.work).relations));
  const peopleWith = (entries: Record<string, unknown>[], types: string[]): string =>
    [...new Set(entries.filter((entry) => types.includes(textOf(entry.type))).map((entry) => textOf(recordOf(entry.artist).name)))].filter(Boolean).join(', ');
  return [
    { label: 'Written by', value: peopleWith(workRelations, ['writer', 'composer', 'lyricist']) },
    { label: 'Produced by', value: peopleWith(relations, ['producer']) },
    { label: 'Recorded at', value: [...new Set(relations.filter((relation) => relation.type === 'recorded at').map((relation) => textOf(recordOf(relation.place).name)))].join(', ') },
  ];
}

async function loadMusicBrainz(artist: string) {
  const search = recordOf(await fetchMusicBrainz(`artist?${new URLSearchParams({ query: `artist:"${artist.replaceAll('"', '')}"`, limit: '5', fmt: 'json' })}`));
  const match = recordsOf(search.artists).find((entry) => numberOf(entry.score) >= 90 && normalize(textOf(entry.name)) === normalize(artist));
  if (!match) return null;
  const details = recordOf(await fetchMusicBrainz(`artist/${textOf(match.id)}?inc=url-rels+artist-rels+genres&fmt=json`));

  const relations = recordsOf(details.relations);
  const isGroup = textOf(details.type) === 'Group';
  const lifeSpan = recordOf(details['life-span']);
  const membersWhere = (hasLeft: boolean): string[] => [...new Set(relations
    .filter((relation) => relation.type === 'member of band' && relation.direction === 'backward' && (relation.ended === true) === hasLeft)
    .map((relation) => textOf(recordOf(relation.artist).name)))];
  const currentMembers = membersWhere(false);
  // Someone who left and came back is listed as both
  const formerMembers = membersWhere(true).filter((member) => !currentMembers.includes(member));
  const countryCode = textOf(details.country);
  const country = /^[A-Z]{2}$/.test(countryCode) && !countryCode.startsWith('X')
    ? new Intl.DisplayNames('en', { type: 'region' }).of(countryCode) ?? ''
    : textOf(recordOf(details.area).name);
  const linkLabels: Record<string, string> = { 'official homepage': 'Website', bandcamp: 'Bandcamp', discogs: 'Discogs', setlistfm: 'Setlist.fm', songkick: 'Concerts' };
  return {
    facts: [
      { label: 'From', value: [...new Set([textOf(recordOf(details['begin-area']).name), country])].filter(Boolean).join(', ') },
      { label: isGroup ? 'Formed' : 'Born', value: textOf(lifeSpan.begin).slice(0, 4) },
      { label: isGroup ? 'Disbanded' : 'Died', value: textOf(lifeSpan.end).slice(0, 4) },
      { label: 'Members', value: isGroup ? currentMembers.join(', ') : '' },
      { label: 'Former members', value: isGroup ? formerMembers.join(', ') : '' },
      { label: 'Style', value: recordsOf(details.genres).sort((first, second) => numberOf(second.count) - numberOf(first.count)).slice(0, 4).map((genre) => textOf(genre.name)).join(', ') },
    ],
    links: relations.flatMap((relation) => {
      const url = textOf(recordOf(relation.url).resource);
      const label = linkLabels[textOf(relation.type)];
      return label && url.startsWith('https://') && !url.includes('web.archive.org') && relation.ended !== true ? [{ label, url }] : [];
    }).filter((link, index, all) => all.findIndex((other) => other.label === link.label) === index),
  };
}

const cachedInfos = new Map<string, Promise<SongInfo>>();

// Complete infos are kept on disk, so every song is only looked up once
const infoCachePath = join(import.meta.dirname, 'song-info-cache-3.json');
const isSongInfo = (value: unknown): value is SongInfo =>
  isRecord(value) && 'songArticle' in value && Array.isArray(value.albums) && 'comments' in value && Array.isArray(value.songFacts) && Array.isArray(value.links);
const savedInfos = new Map<string, SongInfo>();
const savedInfosJson: unknown = JSON.parse(await readFile(infoCachePath, 'utf8').catch(() => '[]'));
for (const entry of recordsOf(savedInfosJson)) {
  if (isSongInfo(entry.info)) savedInfos.set(textOf(entry.key), entry.info);
}

// onFastPart gets a first version from the quick sources, unless everything is already known
export function getSongInfo(song: Song, onFastPart?: (info: SongInfo) => void): Promise<SongInfo> {
  const artist = mainArtistOf(song);
  const title = cleanTitleOf(song);
  const cacheKey = `${artist}|${title}`;
  const cached = cachedInfos.get(cacheKey);
  if (cached) return cached;
  const saved = savedInfos.get(cacheKey);
  if (saved) return Promise.resolve(saved);

  const loading = (async (): Promise<SongInfo> => {
    let hasFailed = false;
    // Every source is optional: whatever fails is simply missing
    const optional = async <Result>(request: Promise<Result | null>): Promise<Result | null> => {
      try {
        return await request;
      } catch (error) {
        hasFailed = true;
        console.log(`Quelle nicht verfügbar: ${String(error)}`);
        return null;
      }
    };
    const fastRequests = Promise.all([optional(loadDeezer(title, artist)), optional(loadYouTubeMusic(song.videoId))]);
    const slowRequests = Promise.all([
      optional(findArticle(title, `${title} ${artist} Song`, artist)),
      optional(loadComments(song.videoId, title, artist)),
    ]);
    // MusicBrainz can take very long. What isn't there in time is only saved for the next time the song plays.
    const musicBrainzRequests = Promise.all([getReleaseYear(song), optional(loadMusicBrainz(artist)), optional(loadCredits(title, artist))]);
    const musicBrainzLimit = sleep(6000, null);
    const [deezer, youTubeMusic] = await fastRequests;
    const hasValue = (fact: Fact): boolean => fact.value !== '';
    const fastPart: SongInfo = {
      songArticle: null,
      artistArticle: youTubeMusic?.artist ?? null,
      albumArticle: youTubeMusic?.album ?? null,
      songFacts: (deezer?.facts ?? [{ label: 'Album', value: '' }, { label: 'Released', value: '' }])
        .map((fact) => (fact.label === 'Album' && song.album ? { ...fact, value: song.album } : fact))
        .filter(hasValue),
      artistFacts: [],
      artistImageUrl: youTubeMusic?.artist?.imageUrl || deezer?.imageUrl || '',
      topSongs: deezer?.topSongs ?? [],
      albums: deezer?.albums ?? [],
      relatedArtists: deezer?.relatedArtists ?? [],
      links: [],
      comments: null,
      isComplete: false,
    };
    onFastPart?.(fastPart);

    const [[songArticle, comments], artistArticle, musicBrainzInTime] = await Promise.all([
      slowRequests,
      optional(loadBiography(artist, youTubeMusic?.artist ?? null)),
      Promise.race([musicBrainzRequests, musicBrainzLimit]),
    ]);
    const buildInfo = (musicBrainzPart: Awaited<typeof musicBrainzRequests> | null): SongInfo => {
      const [releaseYear, musicBrainz, credits] = musicBrainzPart ?? [0, null, null];
      return {
        ...fastPart,
        songArticle,
        artistArticle: artistArticle ?? fastPart.artistArticle,
        songFacts: [
          ...fastPart.songFacts.filter((fact) => fact.label !== 'Released' || releaseYear === 0),
          ...(releaseYear > 0 ? [{ label: 'Released', value: String(releaseYear) }] : []),
          ...(credits ?? []),
        ].filter(hasValue),
        artistFacts: (musicBrainz?.facts ?? []).filter(hasValue),
        artistImageUrl: fastPart.artistImageUrl || artistArticle?.imageUrl || '',
        links: musicBrainz?.links ?? [],
        comments,
        isComplete: true,
      };
    };

    void musicBrainzRequests.then(async (musicBrainzPart) => {
      if (hasFailed) {
        // Keep what is there for now, and try again if the song plays later
        setTimeout(() => cachedInfos.delete(cacheKey), 10 * 60_000).unref();
        return;
      }
      savedInfos.set(cacheKey, buildInfo(musicBrainzPart));
      // The launcher and the moderator use the same file, so keep what the other one has added
      const currentJson: unknown = JSON.parse(await readFile(infoCachePath, 'utf8').catch(() => '[]'));
      for (const entry of recordsOf(currentJson)) {
        if (isSongInfo(entry.info) && !savedInfos.has(textOf(entry.key))) savedInfos.set(textOf(entry.key), entry.info);
      }
      cachedInfos.delete(cacheKey);
      const entries = [...savedInfos].slice(-1000).map(([key, savedInfo]) => ({ key, info: savedInfo }));
      await writeFile(infoCachePath, JSON.stringify(entries));
    }).catch((error: unknown) => console.log(`Infos nicht gespeichert: ${String(error)}`));
    return buildInfo(musicBrainzInTime);
  })();
  cachedInfos.set(cacheKey, loading);
  return loading;
}
