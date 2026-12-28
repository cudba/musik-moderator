// Passes messages between the YouTube Music tab and the local service.
const serviceUrl = 'ws://127.0.0.1:26540/player';
const tabs = new Set();
let activeTab = null; // The tab that played last
let socket = null;
let viewUrl = null; // Address of the panel, only while the service is there
let isRadioRunning = false;

const send = (message) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

async function showTab() {
  const tab = activeTab?.sender.tab;
  if (!tab) {
    browser.tabs.create({ url: 'https://music.youtube.com/' });
    return;
  }
  await browser.tabs.update(tab.id, { active: true });
  await browser.windows.update(tab.windowId, { focused: true });
}

function connect() {
  socket = new WebSocket(serviceUrl);
  socket.onopen = () => {
    for (const tab of tabs) tab.postMessage({ type: 'report' });
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === 'hello') {
      viewUrl = message.viewUrl;
    } else if (message.type === 'radio') {
      isRadioRunning = message.isRunning;
      for (const tab of tabs) tab.postMessage(message);
    } else if (message.type === 'open-tab') {
      if (tabs.size === 0) browser.tabs.create({ url: 'https://music.youtube.com/' });
    } else if (message.type === 'show-tab') {
      showTab();
    } else {
      activeTab?.postMessage(message);
    }
  };
  socket.onclose = () => {
    viewUrl = null;
    isRadioRunning = false;
    for (const tab of tabs) {
      // Never leave the music quiet when the service is gone
      tab.postMessage({ type: 'command', name: 'duck', value: 1 });
      tab.postMessage({ type: 'radio', isRunning: false });
    }
    setTimeout(connect, 3000);
  };
}
connect();

browser.runtime.onMessage.addListener((message) => {
  if (message.type === 'get-view-url') return Promise.resolve(viewUrl);
});

browser.runtime.onConnect.addListener((tab) => {
  tabs.add(tab);
  activeTab ??= tab;
  tab.postMessage({ type: 'radio', isRunning: isRadioRunning });
  tab.onMessage.addListener((message) => {
    if (message.type === 'state' && message.song && !message.song.isPaused) activeTab = tab;
    if (tab === activeTab) send(message);
  });
  tab.onDisconnect.addListener(() => {
    tabs.delete(tab);
    if (tab !== activeTab) return;
    activeTab = [...tabs][0] ?? null;
    if (activeTab) activeTab.postMessage({ type: 'report' });
    else send({ type: 'state', song: null, volume: 0 });
  });
});
