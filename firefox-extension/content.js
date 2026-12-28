// Reads and controls the player on music.youtube.com. wrappedJSObject gives access to the page's own objects.
const connection = browser.runtime.connect();
const getVideos = () => [...document.querySelectorAll('video')];
const getVideo = () => getVideos().find((video) => !video.paused) ?? getVideos()[0];
const getPlayer = () => document.querySelector('#movie_player')?.wrappedJSObject;

// While a host talks, the video plays at a fraction of the volume the user has set. The user's volume itself never changes.
let duckFactor = 1;
let isRadioRunning = false;
let userVolume = null;
const appliedVolumes = new WeakMap(); // What was last set on each video element. The page can create new ones for new songs.
const isSame = (first, second) => Math.abs(first - second) < 0.0001;

function applyVolume() {
  for (const video of getVideos()) {
    const appliedVolume = appliedVolumes.get(video);
    // Anything other than what was set here comes from the user or the page. A new element may start with the lowered volume.
    const isLoweredCopy = appliedVolume === undefined && userVolume !== null && duckFactor < 1 && isSame(video.volume, userVolume * duckFactor);
    if (!isLoweredCopy && (appliedVolume === undefined || !isSame(video.volume, appliedVolume))) userVolume = video.volume;
    const volume = userVolume * duckFactor;
    appliedVolumes.set(video, volume);
    if (!isSame(video.volume, volume)) video.volume = volume;
  }
}

function handleVolumeChange(event) {
  if (!(event.target instanceof HTMLVideoElement) || isSame(event.target.volume, appliedVolumes.get(event.target) ?? -1)) return;
  applyVolume();
  report();
}

// LIKE, DISLIKE or INDIFFERENT
const getLikeRenderer = () => document.querySelector('ytmusic-player-bar #like-button-renderer') ?? document.querySelector('#like-button-renderer');
const readLikeStatus = () => getLikeRenderer()?.getAttribute('like-status') ?? '';

function toggleLike() {
  const renderer = getLikeRenderer();
  if (!renderer) return;
  const statusBefore = readLikeStatus();
  renderer.querySelector('#button-shape-like button, .like button, button.like, .like')?.click();
  setTimeout(() => {
    // In case the page has a different button by now, use the same function as the page itself
    if (readLikeStatus() === statusBefore) renderer.wrappedJSObject.updateLikeStatus?.(statusBefore === 'LIKE' ? 'INDIFFERENT' : 'LIKE');
    setTimeout(report, 300);
  }, 700);
}

function readSong() {
  const player = getPlayer();
  const data = player?.getVideoData?.();
  if (!data?.video_id) return null;
  const metadata = window.wrappedJSObject.navigator.mediaSession?.metadata;
  const isMetadataCurrent = metadata?.title === data.title;
  const artwork = isMetadataCurrent ? metadata.artwork : null;
  const musicVideoType = player.getPlayerResponse?.()?.videoDetails?.musicVideoType ?? '';
  return {
    videoId: String(data.video_id),
    title: String(data.title ?? ''),
    artist: String((isMetadataCurrent && metadata.artist) || data.author || '').replace(/ - Topic$/, ''),
    album: String((isMetadataCurrent && metadata.album) || ''),
    imageUrl: String(artwork?.[artwork.length - 1]?.src ?? `https://i.ytimg.com/vi/${data.video_id}/hqdefault.jpg`),
    mediaType: String(musicVideoType),
    likeStatus: readLikeStatus(),
    isPaused: getVideo()?.paused ?? true,
    durationSeconds: Number(player.getDuration?.()) || 0,
    elapsedSeconds: Number(player.getCurrentTime?.()) || 0,
  };
}

let lastReportTime = 0;
function report() {
  lastReportTime = Date.now();
  connection.postMessage({ type: 'state', song: readSong(), volume: userVolume ?? getVideo()?.volume ?? 0 });
}

// The next songs in the queue
function readUpcomingSongs() {
  const items = Array.from(document.querySelector('#queue')?.wrappedJSObject.queue?.getItems?.() ?? []);
  const rendererOf = (item) => item?.playlistPanelVideoRenderer
    ?? item?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
  const renderers = items.map(rendererOf);
  const currentIndex = renderers.findIndex((renderer) => renderer?.selected);
  if (currentIndex < 0) return [];
  const textOf = (value) => Array.from(value?.runs ?? [], (run) => String(run.text)).join('');
  return renderers.slice(currentIndex + 1, currentIndex + 9).filter(Boolean)
    .map((renderer) => ({ videoId: String(renderer.videoId), title: textOf(renderer.title), artist: textOf(renderer.shortBylineText) }));
}

const commands = {
  play: () => getPlayer()?.playVideo(),
  pause: () => getPlayer()?.pauseVideo(),
  'toggle-play': () => (getVideo()?.paused ? getPlayer()?.playVideo() : getPlayer()?.pauseVideo()),
  next: () => document.querySelector('.next-button.ytmusic-player-bar')?.click(),
  previous: () => document.querySelector('.previous-button.ytmusic-player-bar')?.click(),
  'seek-to': (seconds) => getPlayer()?.seekTo(seconds),
  'toggle-like': toggleLike,
  duck: (factor) => {
    const wasOnAir = duckFactor < 1;
    duckFactor = factor;
    applyVolume();
    if (wasOnAir !== factor < 1) showRadioStatus({ isRunning: isRadioRunning, isOnAir: factor < 1 });
  },
};

connection.onMessage.addListener((message) => {
  if (message.type === 'radio') {
    isRadioRunning = message.isRunning;
    showRadioStatus({ isRunning: isRadioRunning, isOnAir: duckFactor < 1 });
  } else if (message.type === 'report') {
    report();
  } else if (message.type === 'get-upcoming') {
    let songs = [];
    try {
      songs = readUpcomingSongs();
    } catch (error) {
      console.warn('Radio hosts: could not read the queue', error);
    }
    connection.postMessage({ type: 'upcoming', id: message.id, songs });
  } else if (message.type === 'command') {
    commands[message.name]?.(message.value);
    if (message.name !== 'duck') report();
  }
});

// Media events don't bubble, but can be caught on the way down. This also works when the page replaces the video element.
document.addEventListener('volumechange', handleVolumeChange, true);
// New songs can reset the volume without a volumechange event that arrives here
for (const name of ['loadstart', 'loadedmetadata', 'canplay', 'play', 'playing', 'timeupdate']) {
  document.addEventListener(name, () => {
    if (duckFactor < 1) applyVolume();
  }, true);
}
for (const name of ['play', 'playing', 'pause', 'seeked', 'loadedmetadata', 'durationchange']) document.addEventListener(name, report, true);
document.addEventListener('timeupdate', () => {
  if (Date.now() - lastReportTime > 200) report();
}, true);
report();
