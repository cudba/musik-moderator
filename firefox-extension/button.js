// Adds the radio button to the player bar and opens the radio view between the top bar and the player bar.
const svgNamespace = 'http://www.w3.org/2000/svg';
const button = document.createElement('button');
button.id = 'radio-hosts-button';
button.type = 'button';
button.title = 'Radio';
button.setAttribute('aria-label', 'Radio');
button.setAttribute('aria-expanded', 'false');
const icon = document.createElementNS(svgNamespace, 'svg');
icon.setAttribute('viewBox', '0 0 24 24');
const iconPath = document.createElementNS(svgNamespace, 'path');
iconPath.setAttribute('fill-rule', 'evenodd');
iconPath.setAttribute('d', 'M6.6 2.3 20 7h.2A1.8 1.8 0 0 1 22 8.800v10.400A1.800 1.800 0 0 1 20.200 21H3.800A1.800 1.800 0 0 1 2 19.200V8.800A1.800 1.800 0 0 1 3.800 7h10.200L6 4.200zM8.500 10a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm0 2.400a1.600 1.600 0 1 1 0 3.200 1.600 1.600 0 0 1 0-3.200zM17.500 9.800a1.600 1.600 0 1 0 0 3.200 1.600 1.600 0 0 0 0-3.200zm0 5a1.600 1.600 0 1 0 0 3.200 1.600 1.600 0 0 0 0-3.200z');
icon.append(iconPath);
button.append(icon);

let view = null; // Created when it is opened for the first time

function placeView() {
  if (!view || view.hidden) return;
  const topBar = document.querySelector('ytmusic-nav-bar')?.getBoundingClientRect();
  const playerBar = document.querySelector('ytmusic-player-bar')?.getBoundingClientRect();
  const top = Math.max(0, topBar?.bottom ?? 64);
  const bottom = playerBar && playerBar.top < innerHeight && playerBar.height > 0 ? playerBar.top : innerHeight;
  view.style.top = `${top}px`;
  view.style.height = `${bottom - top}px`;
}

function setViewOpen(isOpen) {
  if (isOpen && !view) {
    view = document.createElement('iframe');
    view.id = 'radio-hosts-view';
    view.title = 'Radio';
    view.src = browser.runtime.getURL('view.html');
    document.body.append(view);
  }
  if (view) view.hidden = !isOpen;
  button.classList.toggle('open', isOpen);
  document.documentElement.classList.toggle('radio-hosts-open', isOpen);
  button.setAttribute('aria-expanded', String(isOpen));
  placeView();
  if (isOpen) view.focus();
  else button.focus();
}
const isViewOpen = () => view !== null && !view.hidden;

button.addEventListener('click', (event) => {
  event.stopPropagation(); // A click on the player bar would open the player page
  setViewOpen(!isViewOpen());
});
addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !isViewOpen()) return;
  event.stopPropagation();
  setViewOpen(false);
}, true);
addEventListener('message', (event) => {
  if (event.origin === new URL(browser.runtime.getURL('')).origin && event.data?.type === 'radio-hosts-close') setViewOpen(false);
});
addEventListener('resize', placeView);
// Search and the logo in the top bar lead to other pages behind the view
document.addEventListener('click', (event) => {
  if (isViewOpen() && event.target instanceof Element && event.target.closest('ytmusic-nav-bar')) setViewOpen(false);
}, true);

// The page builds its player bar late and sometimes again
function placeButton() {
  const controls = document.querySelector('ytmusic-player-bar .right-controls-buttons');
  const isFloating = !controls;
  const parent = controls ?? document.body;
  if (button.parentElement !== parent) parent.append(button);
  button.classList.toggle('floating', isFloating);
  placeView();
}
placeButton();
setInterval(placeButton, 1000);

// Called by content.js
function showRadioStatus({ isRunning, isOnAir }) {
  button.classList.toggle('running', isRunning);
  button.classList.toggle('on-air', isOnAir);
  button.title = isOnAir ? 'Radio: a host is on air' : isRunning ? 'Radio is running' : 'Radio';
}
