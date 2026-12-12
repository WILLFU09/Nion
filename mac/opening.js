const intro = document.getElementById('intro');
const ink = new Image();
ink.id = 'ink';
ink.alt = '';
intro.replaceChildren(ink);
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const state = document.body.classList;
let opening = '', displayed = 0;
function skip(reason) {
  if (opening) return;
  opening = reason;
  state.remove('cinematic', 'playing', 'signed');
  intro.hidden = true;
}
async function play() {
  if (reduced.matches) return skip('reduced-motion');
  reduced.addEventListener('change', () => { if (reduced.matches) skip('reduced-motion'); });
  state.add('cinematic');
  intro.hidden = false;
  intro.onclick = () => skip('click');
  document.addEventListener('keydown', e => { if (e.key === 'Escape') skip('escape'); });
  const frames = film.times.map((_, i) => {
    const image = new Image();
    image.src = `ink-${i}.jpg`;
    return image;
  });
  await frames[0].decode();
  let start, last = -1;
  function step(now) {
    if (opening) return;
    start ??= now;
    const elapsed = now - start;
    let i = last;
    while (i + 1 < frames.length && film.times[i + 1] <= elapsed) ++i;
    if (i > last && frames[i].complete && frames[i].naturalWidth) {
      ink.src = frames[i].src;
      state.add('playing');
      last = i;
      ++displayed;
    }
    if (elapsed >= 1200) state.add('signed');
    if (elapsed >= film.duration && last === frames.length - 1) {
      ink.decode().then(() => {
        if (opening) return;
        state.add('settled');
        intro.disabled = true;
        opening = 'ended';
      }).catch(() => skip('decode-error'));
    } else if (elapsed > 4000) skip('timeout');
    else requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}
play().catch(() => skip('load-error'));
