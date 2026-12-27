// Frame between YouTube Music and the panel of the local service. YouTube Music can't look inside.
const radio = document.getElementById('radio');
const message = document.getElementById('message');
let shownUrl = '';

async function update() {
  const url = await browser.runtime.sendMessage({ type: 'get-view-url' });
  message.hidden = Boolean(url);
  radio.hidden = !url;
  if (url && url !== shownUrl) radio.src = url;
  shownUrl = url ?? '';
}
update();
setInterval(update, 2000);

const close = () => parent.postMessage({ type: 'radio-hosts-close' }, 'https://music.youtube.com');
// Escape pressed inside the panel
addEventListener('message', (event) => {
  if (event.source === radio.contentWindow && event.data?.type === 'close') close();
});
addEventListener('keydown', (event) => {
  if (event.key === 'Escape') close();
});
