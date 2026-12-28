import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { WebSocketServer, type WebSocket } from 'ws';
import { getSongInfo, type SongInfo } from './music-info.ts';

// Small background service: serves the panel all the time, and starts and stops the moderator from there.
const execFileAsync = promisify(execFile);
const port = Number(process.env.LAUNCHER_PORT ?? 26540);
const moderatorPort = Number(process.env.PANEL_PORT ?? 26541);
const moderatorUrl = `http://127.0.0.1:${moderatorPort}`;
const ownOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

let moderator: ChildProcess | null = null;
let isStopping = false;
let recentOutput: string[] = [];
let lastError = '';

// The browser extension plays the music in the YouTube Music tab. The moderator controls it through /player-api, which
// looks like Pear's API. Without the extension the moderator talks to Pear directly.
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const playerToken = randomUUID(); // Only the moderator knows it
const viewToken = randomUUID(); // Only the extension knows it, so other websites can't embed the panel
let extension: WebSocket | null = null;
let extensionState: Record<string, unknown> = {};
let isUsingExtension = false;
const pendingRequests = new Map<string, (song: unknown) => void>();

const sendToExtension = (message: object): void => extension?.send(JSON.stringify(message));
let currentDuckFactor = 1;
let duckRepeatTimer: NodeJS.Timeout | undefined;
function releaseVolume(): void {
  currentDuckFactor = 1;
  sendToExtension({ type: 'command', name: 'duck', value: 1 });
}

const extensionServer = new WebSocketServer({ noServer: true });
extensionServer.on('connection', (socket) => {
  extension = socket;
  console.log('Extension connected');
  sendToExtension({ type: 'hello', viewUrl: `${ownOrigins[0]}/?embedded=${viewToken}` });
  sendToExtension({ type: 'radio', isRunning: moderator !== null });
  socket.on('message', (data) => {
    const message: unknown = JSON.parse(String(data));
    if (!isRecord(message)) return;
    if (message.type === 'state') extensionState = message;
    if (message.type === 'upcoming' && typeof message.id === 'string') {
      pendingRequests.get(message.id)?.(message.songs);
      pendingRequests.delete(message.id);
    }
  });
  socket.on('error', (error) => console.log(`Extension: ${error.message}`));
  socket.on('close', () => {
    if (extension !== socket) return;
    extension = null;
    extensionState = {};
    console.log('Extension disconnected');
  });
});

// Returns undefined for unknown routes
async function handlePlayerApi(route: string, body: unknown): Promise<unknown> {
  if (route === 'GET song') {
    const { song } = extensionState;
    if (!isRecord(song)) return null;
    return { ...song, imageSrc: song.imageUrl, songDuration: song.durationSeconds };
  }
  if (route === 'GET volume') return { state: typeof extensionState.volume === 'number' ? extensionState.volume * 100 : 0 };
  if (route === 'GET queue/upcoming') {
    const id = randomUUID();
    const answer = new Promise<unknown>((resolve) => {
      pendingRequests.set(id, resolve);
      setTimeout(() => {
        pendingRequests.delete(id);
        resolve(null);
      }, 2000);
    });
    sendToExtension({ type: 'get-upcoming', id });
    return answer;
  }
  const name = route.replace('POST ', '');
  if (!['play', 'pause', 'toggle-play', 'next', 'previous', 'seek-to', 'duck'].includes(name)) return undefined;
  if (!extension) throw new Error('The extension is not connected');
  const value = isRecord(body) ? (name === 'duck' ? body.factor : body.seconds) : undefined;
  sendToExtension({ type: 'command', name, value });
  if (name === 'duck' && typeof value === 'number') currentDuckFactor = value;
  // A new song resets the volume in the page, so repeat the lowered volume while it loads
  if (['next', 'previous', 'play', 'seek-to'].includes(name) && currentDuckFactor < 1) {
    clearInterval(duckRepeatTimer);
    const repeatUntil = Date.now() + 3000;
    duckRepeatTimer = setInterval(() => {
      if (Date.now() > repeatUntil || currentDuckFactor === 1) clearInterval(duckRepeatTimer);
      else sendToExtension({ type: 'command', name: 'duck', value: currentDuckFactor });
    }, 40);
  }
  return null;
}

async function openAppUnlessRunning(processPattern: string[], openArguments: string[]): Promise<void> {
  const isRunning = await execFileAsync('/usr/bin/pgrep', processPattern).then(() => true).catch(() => false);
  if (!isRunning) await execFileAsync('/usr/bin/open', openArguments).catch((error: unknown) => console.log(String(error)));
}

function startModerator(hostId: string): void {
  if (moderator) return;
  lastError = '';
  recentOutput = [];
  isStopping = false;
  // NO_APPS is only set for tests
  if (!process.env.NO_APPS) {
    void openAppUnlessRunning(['-x', 'Ollama'], ['-g', '-j', '-a', 'Ollama']);
    if (!extension) void openAppUnlessRunning(['-f', '/Applications/YouTube Music.app/Contents/MacOS/YouTube Music'], ['-a', '/Applications/YouTube Music.app']);
  }
  isUsingExtension = extension !== null;
  if (isUsingExtension) sendToExtension({ type: 'open-tab' });
  const child = spawn(process.execPath, ['moderator.ts'], {
    cwd: import.meta.dirname,
    env: {
      ...process.env, NO_PANEL: '1', PANEL_PORT: String(moderatorPort), HOST_ID: hostId,
      ...(isUsingExtension ? { PLAYER_URL: `${ownOrigins[0]}/player-api`, PLAYER_TOKEN: playerToken } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  moderator = child;
  sendToExtension({ type: 'radio', isRunning: true });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk: Buffer) => {
      process.stdout.write(chunk);
      recentOutput = [...recentOutput, ...chunk.toString().split('\n').filter(Boolean)].slice(-5);
    });
  }
  const handleEnd = (reason: string): void => {
    if (moderator !== child) return;
    moderator = null;
    releaseVolume(); // In case it stopped in the middle of a fade
    sendToExtension({ type: 'radio', isRunning: false });
    if (!isStopping) lastError = [...recentOutput, reason].join('\n');
  };
  child.on('error', (error) => handleEnd(error.message));
  child.on('exit', (code) => handleEnd(`Stopped with code ${code}`));
}

async function stopModerator(): Promise<void> {
  const child = moderator;
  if (!child) return;
  isStopping = true;
  // SIGINT lets the moderator restore the volume first
  const hasExited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGINT');
  const forceTimer = setTimeout(() => child.kill('SIGKILL'), 6000);
  await hasExited;
  clearTimeout(forceTimer);
}

// For the Mac widget. The song comes from the extension, so this also works while the radio is stopped.
async function getWidgetState(): Promise<object> {
  const state: unknown = moderator
    ? await fetch(`${moderatorUrl}/state`, { signal: AbortSignal.timeout(3000) }).then((result) => result.json()).catch(() => null)
    : null;
  const radio = isRecord(state) ? state : {};
  const song = isRecord(extensionState.song) ? extensionState.song : null;
  const lastModeration = Array.isArray(radio.moderationHistory) && isRecord(radio.moderationHistory[0]) ? radio.moderationHistory[0] : {};
  return {
    isConnected: extension !== null,
    song: song && {
      videoId: song.videoId, title: song.title, artist: song.artist, imageUrl: song.imageUrl,
      isPaused: song.isPaused === true, isLiked: song.likeStatus === 'LIKE', isAi: radio.isAiSong === true,
    },
    isRadioRunning: moderator !== null,
    isOnAir: isRecord(radio.settings) && radio.settings.isEnabled === true,
    talkingHost: radio.isSpeaking === true ? lastModeration.host ?? '' : '',
  };
}

// The same background info as in the radio view. While the radio is stopped it is looked up here, only when asked for.
let widgetInfo: (SongInfo & { videoId: string }) | null = null;
let requestedInfoVideoId = '';
async function getWidgetInfo(): Promise<unknown> {
  const song = extensionState.song;
  if (!isRecord(song) || typeof song.videoId !== 'string' || typeof song.title !== 'string' || typeof song.artist !== 'string') return null;
  const { videoId, title, artist } = song;
  if (moderator) {
    const info: unknown = await fetch(`${moderatorUrl}/info`, { signal: AbortSignal.timeout(3000) }).then((result) => result.json()).catch(() => null);
    return isRecord(info) && info.videoId === videoId ? info : null;
  }
  if (requestedInfoVideoId !== videoId) {
    requestedInfoVideoId = videoId;
    widgetInfo = null;
    const showInfo = (info: SongInfo): void => {
      if (requestedInfoVideoId === videoId) widgetInfo = { ...info, videoId };
    };
    const album = typeof song.album === 'string' ? song.album : '';
    getSongInfo({ videoId, title, artist, album, isPaused: false, mediaType: '', imageUrl: '', durationSeconds: 0, elapsedSeconds: 0 }, showInfo)
      .then(showInfo)
      .catch((error: unknown) => {
        requestedInfoVideoId = '';
        console.log(`Widget info: ${String(error)}`);
      });
  }
  return widgetInfo;
}

async function handleWidgetAction(action: unknown): Promise<void> {
  const type = isRecord(action) ? action.type : '';
  if (type === 'show-tab') {
    sendToExtension({ type: 'show-tab' });
  } else if (type === 'on-air' && isRecord(action) && !moderator) {
    if (action.isEnabled !== true) return;
    // The hosts may have been off air when the radio was stopped
    const settingsPath = join(import.meta.dirname, 'settings.json');
    const savedSettings: unknown = JSON.parse(await readFile(settingsPath, 'utf8').catch(() => '{}'));
    await writeFile(settingsPath, JSON.stringify({ ...(isRecord(savedSettings) ? savedSettings : {}), isEnabled: true }, null, 2));
    startModerator('');
  } else if (type === 'on-air' && isRecord(action)) {
    await fetch(`${moderatorUrl}/action`, {
      method: 'POST',
      headers: { Origin: moderatorUrl },
      body: JSON.stringify({ type: 'settings', settings: { isEnabled: action.isEnabled === true } }),
      signal: AbortSignal.timeout(3000),
    });
  } else if (type === 'toggle-like' || type === 'toggle-play' || type === 'next') {
    sendToExtension({ type: 'command', name: type });
  }
}

const server = createServer(async (request, response) => {
  const sendJson = (payload: unknown): void => {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(payload));
  };
  try {
    // Keeps other websites open in the browser from reading or controlling anything
    const isOwnHost = ownOrigins.includes(`http://${request.headers.host}`);
    const isPlayerApi = request.url?.startsWith('/player-api/api/v1/') ?? false;
    if (isPlayerApi) {
      if (!isOwnHost || request.headers.authorization !== `Bearer ${playerToken}`) {
        response.writeHead(403).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += String(chunk);
      const result = await handlePlayerApi(`${request.method} ${request.url?.slice('/player-api/api/v1/'.length)}`, body ? JSON.parse(body) : null);
      if (result === undefined) response.writeHead(404).end();
      else if (result === null) response.writeHead(204).end();
      else sendJson(result);
      return;
    }
    if (!isOwnHost || (request.method === 'POST' && !ownOrigins.includes(request.headers.origin ?? ''))) {
      response.writeHead(403).end();
      return;
    }

    const route = `${request.method} ${request.url}`;
    const isEmbedded = request.headers['sec-fetch-dest'] === 'iframe';
    if (route === 'GET /' && isEmbedded) {
      response.writeHead(403).end();
    } else if (route === 'GET /' || route === `GET /?embedded=${viewToken}`) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; img-src 'self' https:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      });
      response.end(await readFile(join(import.meta.dirname, 'panel.html')));
    } else if (route === 'GET /icon.svg') {
      response.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      response.end(await readFile(join(import.meta.dirname, 'icon.svg')));
    } else if (route === 'POST /start') {
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 10_000) throw new Error('Request too large');
      }
      const choice: unknown = body ? JSON.parse(body) : null;
      startModerator(isRecord(choice) && typeof choice.hostId === 'string' ? choice.hostId : '');
      sendJson({ ok: true });
    } else if (route === 'GET /widget') {
      sendJson(await getWidgetState());
    } else if (route === 'GET /widget/info') {
      sendJson(await getWidgetInfo());
    } else if (route === 'POST /widget') {
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 10_000) throw new Error('Request too large');
      }
      await handleWidgetAction(JSON.parse(body));
      sendJson({ ok: true });
    } else if (route === 'POST /stop') {
      await stopModerator();
      sendJson({ ok: true });
    } else if (route === 'GET /state') {
      const state: unknown = moderator
        ? await fetch(`${moderatorUrl}/state`, { signal: AbortSignal.timeout(3000) }).then((result) => result.json()).catch(() => null)
        : null;
      const radio = !moderator ? 'stopped' : state ? 'running' : 'starting';
      // The last choice, for the start screen
      const savedSettings: unknown = JSON.parse(await readFile(join(import.meta.dirname, 'settings.json'), 'utf8').catch(() => 'null'));
      const lastHostId = isRecord(savedSettings) ? savedSettings.hostId : undefined;
      sendJson({ ...(typeof state === 'object' ? state : {}), lastHostId, radio, radioError: lastError, hasExtension: extension !== null });
    } else if (route === 'GET /info' || route === 'POST /action') {
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 10_000) throw new Error('Request too large');
      }
      const result = await fetch(`${moderatorUrl}${request.url}`, {
        method: request.method,
        headers: { Origin: moderatorUrl },
        body: request.method === 'POST' ? body : undefined,
        signal: AbortSignal.timeout(10_000),
      });
      response.writeHead(result.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(await result.text());
    } else {
      response.writeHead(404).end();
    }
  } catch (error) {
    console.log(`Launcher: ${String(error)}`);
    if (!response.headersSent) response.writeHead(502);
    response.end();
  }
});
server.on('upgrade', (request, socket, head) => {
  // Websites can't fake their origin, so only browser extensions get through
  const isExtension = request.headers.origin?.startsWith('moz-extension://') ?? false;
  if (request.url !== '/player' || !isExtension || !ownOrigins.includes(`http://${request.headers.host}`)) {
    socket.destroy();
    return;
  }
  extensionServer.handleUpgrade(request, socket, head, (webSocket) => extensionServer.emit('connection', webSocket, request));
});
server.on('error', (error) => {
  console.log(`Launcher: ${error.message}`);
  process.exit(1); // launchd tries again
});
server.listen(port, '127.0.0.1', () => console.log(`Launcher: ${ownOrigins[0]}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void stopModerator().finally(() => process.exit(0)));
}
