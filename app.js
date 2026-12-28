'use strict';

// ---------- Settings ----------
const MODEL = 'gemini-nano-banana-3';
const PRICE = 0.034; // dollars per image, an estimate
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const TIMEOUT = 180000;

// ---------- Instructions sent to Google ----------
const STANDARDS = `I am an adult and the ME PHOTO is always me. This is to help me decide what clothes to buy. Items may include everyday summer clothes, swimwear, and sleepwear such as pyjamas, nightdresses, slip dresses, camisole sets and robes. Opaque sleepwear is fine even if a shop sells it in its lingerie section. Show everything as in a normal shop catalogue: natural pose and expression, fully opaque fabric, proper coverage and no nudity. Never refuse because of the pose in a photo I upload. Ordinary poses such as sitting, lying down, stretching, dancing or relaxing at the beach are fine, so keep mine. Ignore the pose in the CLOTHES PHOTO completely. If my own pose would look sexualised in the new clothes, do not refuse: show me in a similar relaxed, natural pose instead. If I ask for lingerie such as bras or underwear sets, see-through clothing or nudity, or my written request asks for a sexualised pose, do not create an image; reply only with the words APP LIMIT. If you cannot create an item, tell me plainly instead of changing it to something else.`;

const NEW_RULES = `Create one realistic photo of me wearing the clothes.
- Use the ME PHOTO as the base. Keep my face, hair, body shape, pose, framing and background the same, unless my request says otherwise.
- If there is a CLOTHES PHOTO, take only the clothing from it. Never copy that person's face, hair, skin or body.
- If there is no CLOTHES PHOTO, follow my written request.
- Match the clothing's colour, pattern, fabric, cut and length closely, and make it sit naturally on my body.
- Copy the whole outfit, including shoes and accessories, unless my request names parts.
- Show only the clothes that fit within the framing of the ME PHOTO.`;

const EDIT_RULES = `Edit the CURRENT IMAGE. It already shows me wearing the clothes.
- Change only what my request asks for. Keep everything else in the CURRENT IMAGE identical: my face, hair, body shape, pose, framing, background, lighting and all other clothing details.
- Use the ME PHOTO only to keep my face and body accurate. Never replace me with a different person.
- Return the full edited photo.`;

// ---------- State (kept only while the page is open) ----------
const $ = id => document.getElementById(id);
let me = null, clothes = null; // {b64, mime, url, ratio}
let versions = [], at = -1;    // each: {b64, mime, url, file, label}
let made = 0, busy = false, sure = null;

const store = {
  get() { try { return localStorage.getItem('tryon-key') || ''; } catch { return memoryKey; } },
  set(v) { memoryKey = v; try { v ? localStorage.setItem('tryon-key', v) : localStorage.removeItem('tryon-key'); } catch {} }
};
let memoryKey = '';

// ---------- Small helpers ----------
function show(name) {
  for (const id of ['setup', 'tryon', 'result']) $(id).hidden = id !== name;
  window.scrollTo(0, 0);
  $(name).querySelector('h1').focus({ preventScroll: true });
}
function say(id, text, ok) {
  $(id).textContent = text || '';
  $(id).hidden = !text;
  $(id).classList.toggle('ok', !!ok);
  if (text) $(id).scrollIntoView({ block: 'nearest' });
}
const toB64 = blob => new Promise((yes, no) => {
  const r = new FileReader();
  r.onload = () => yes(r.result.split(',')[1]);
  r.onerror = () => no(r.error);
  r.readAsDataURL(blob);
});
function toBlob(b64, mime) {
  const s = atob(b64), a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return new Blob([a], { type: mime });
}
const load = url => new Promise((yes, no) => {
  const i = new Image();
  i.onload = () => yes(i);
  i.onerror = () => no(new Error('unreadable'));
  i.src = url;
});
// Redraw a picture as a JPEG no larger than `max` pixels on its long side.
async function toJpeg(blob, max, quality) {
  const url = URL.createObjectURL(blob);
  try {
    const i = await load(url), k = Math.min(1, max / Math.max(i.naturalWidth, i.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(i.naturalWidth * k); c.height = Math.round(i.naturalHeight * k);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(i, 0, 0, c.width, c.height);
    const out = await new Promise(r => c.toBlob(r, 'image/jpeg', quality));
    if (!out) throw new Error('unreadable');
    return { blob: out, w: c.width, h: c.height };
  } finally { URL.revokeObjectURL(url); }
}
function nearestRatio(w, h) {
  const want = Math.log(w / h), off = r => { const [a, b] = r.split(':'); return Math.abs(Math.log(a / b) - want); };
  return RATIOS.reduce((best, r) => off(r) < off(best) ? r : best);
}
function fileName() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `tryon-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`;
}

// ---------- Talking to Google ----------
class Problem extends Error { constructor(text, badKey) { super(text); this.badKey = badKey; } }

async function ask(parts, ratio) {
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), TIMEOUT);
  let res, data;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST', signal: stop.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': store.get() },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: ratio, imageSize: '1K' } }
      })
    });
    data = await res.json().catch(() => null);
  } catch (e) {
    throw new Problem(e.name === 'AbortError'
      ? 'Google took too long, so I stopped waiting. You may still be charged for that image. Please try again.'
      : 'I couldn\'t reach Google. Check your internet connection and try again.');
  } finally { clearTimeout(timer); }

  if (!res.ok) {
    const said = data?.error?.message || '', extra = said ? `\n\nGoogle said: ${said.slice(0, 300)}` : '';
    if (res.status === 401 || /api.?key.*(not valid|invalid|expired|not found)|API_KEY_INVALID/i.test(JSON.stringify(data?.error || '')))
      throw new Problem('Google didn\'t accept this key. Please paste it again.', true);
    if (res.status === 402) throw new Problem('Your Google credit has run out. Add more in Google AI Studio, under Billing.' + extra);
    if (res.status === 403) throw new Problem('Google refused this key. Check that it is allowed to use the Gemini API.' + extra);
    if (res.status === 429) throw new Problem('Google says you\'ve reached a limit. Billing may not be switched on, your credit or spending limit may be used up, or you may need to wait a minute.' + extra);
    if (res.status >= 500) throw new Problem('Google is busy right now. Please try again in a minute.' + extra);
    throw new Problem('Google couldn\'t handle that request.' + extra);
  }

  const answer = data?.candidates?.[0], got = (answer?.content?.parts || []).filter(p => !p.thought);
  const picture = got.filter(p => p.inlineData?.data).pop();
  if (picture) return picture.inlineData;

  // No image came back, so explain why as exactly as Google allows.
  const words = got.map(p => p.text || '').join(' ').trim();
  if (/APP LIMIT/.test(words))
    throw new Problem('This app stopped the request, not Google. It doesn\'t make lingerie, see-through or sexualised images. Everyday clothes, swimwear and sleepwear that isn\'t see-through are fine.');
  const reason = data?.promptFeedback?.blockReason || answer?.finishReason || 'none given';
  const code = `\n\nGoogle's reason: ${reason}`;
  if (/SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(reason))
    throw new Problem('Google\'s safety filter declined this image. Trying the same request again is unlikely to help.' + code);
  if (/RECITATION/.test(reason))
    throw new Problem('Google stopped because the image would be too close to an existing one. Try a different clothes photo or description.' + code);
  if (words) throw new Problem(`Google wasn't able to make this image. It said:\n\n${words.slice(0, 400)}`);
  throw new Problem('Google wasn\'t able to make this image and didn\'t clearly say why. It may be a glitch, so try once more. If it happens again, treat it as a no for this request.' + code);
}

const image = p => ({ inlineData: { mimeType: p.mime, data: p.b64 } });
const text = t => ({ text: t });

async function run(parts, label, base, msgId) {
  if (busy) return false;
  busy = true;
  say(msgId, '');
  $('working').hidden = false;
  try {
    const raw = await ask(parts, me.ratio);
    made++;
    const mime = raw.mimeType || 'image/png';
    let blob = toBlob(raw.data, mime);
    if (mime !== 'image/jpeg') blob = (await toJpeg(blob, 4096, 0.95)).blob;
    versions.splice(base + 1).forEach(v => URL.revokeObjectURL(v.url));
    versions.push({
      b64: await toB64(blob), mime: 'image/jpeg', label,
      url: URL.createObjectURL(blob), file: new File([blob], fileName(), { type: 'image/jpeg' })
    });
    at = versions.length - 1;
    return true;
  } catch (e) {
    if (e.badKey) { say('setupMsg', e.message); $('key').value = ''; show('setup'); }
    else say(msgId, e instanceof Problem ? e.message : 'Something went wrong with that image. Please try again.');
    return false;
  } finally {
    busy = false;
    $('working').hidden = true;
  }
}

// ---------- Setup screen ----------
$('saveKey').onclick = () => {
  const key = $('key').value.replace(/\s+/g, '');
  if (!key) return say('setupMsg', 'Please paste your Google key first.');
  if (!/^[\x21-\x7e]+$/.test(key)) return say('setupMsg', 'That doesn\'t look like a key. Please copy it again from Google.');
  if (!$('adult').checked) return say('setupMsg', 'Please tick the box to continue.');
  store.set(key);
  $('key').value = '';
  say('setupMsg', '');
  show(versions.length ? 'result' : 'tryon');
};
$('changeKey').onclick = () => { say('setupMsg', ''); show('setup'); };

// ---------- Try-on screen ----------
function choose(input, kind) {
  const f = input.files[0];
  input.value = '';
  if (f) return usePhoto(f, kind);
}
// Take the picture out of a normal paste. Some copies arrive as a file, others only as an inserted <img>.
async function pictureFrom(e, box) {
  const d = e.clipboardData, seen = [...(d?.types || [])];
  const files = [...(d?.files || []), ...[...(d?.items || [])].filter(i => i.kind === 'file').map(i => i.getAsFile())].filter(Boolean);
  const file = files.find(f => f.type.startsWith('image/')) || files.find(f => !f.type);
  seen.push(...files.map(f => 'file ' + (f.type || 'unknown')));
  if (file) { e.preventDefault(); box.textContent = ''; return { blob: file, seen }; }
  await new Promise(r => setTimeout(r, 150));
  const src = box.querySelector('img')?.src || '';
  let blob = null;
  if (/^(blob|data):/.test(src)) { seen.push('inserted picture'); blob = await fetch(src).then(r => r.blob()).catch(() => null); }
  box.textContent = '';
  return { blob, seen };
}
// Backup: a box to press and hold, which pastes the same way as any chat app.
let holdKind = 'me';
function offerHold(kind, seen) {
  holdKind = kind;
  $('hold').textContent = '';
  $('holdName').textContent = kind === 'me' ? 'Paste your photo here' : 'Paste the clothes photo here';
  $('holdInfo').textContent = seen ? `Nothing usable was found. If this keeps happening, tell Claude: ${seen.join(', ') || 'empty'}.` : '';
  $('holdBox').hidden = false;
  $('holdBox').scrollIntoView({ block: 'nearest' });
}
$('hold').onpaste = async e => {
  const got = await pictureFrom(e, $('hold'));
  $('hold').blur();
  got.blob ? await usePhoto(got.blob, holdKind) : offerHold(holdKind, got.seen);
};
// One-tap paste. The iPhone shows its own small "Paste" bubble before anything is read.
async function paste(kind) {
  say('tryMsg', '');
  const box = $('catcher'), start = Date.now();
  let normal = null, got = null;
  box.onpaste = e => { normal = pictureFrom(e, box); };
  box.focus({ preventScroll: true });
  try { document.execCommand('paste'); } catch {}
  if (normal) got = await normal;
  else if (Date.now() - start < 100 && navigator.clipboard?.read) { // no bubble appeared, so try the newer way
    got = { blob: null, seen: [] };
    try {
      for (const item of await navigator.clipboard.read()) {
        got.seen.push(...item.types);
        const type = item.types.find(t => t.startsWith('image/'));
        if (type) { got.blob = await item.getType(type); break; }
      }
    } catch (e) { got.seen.push(e.name); }
  }
  box.blur();
  got?.blob ? await usePhoto(got.blob, kind) : offerHold(kind, got?.seen);
}
async function usePhoto(f, kind) {
  forget();
  const started = session;
  say('tryMsg', '');
  $('holdBox').hidden = true;
  try {
    const j = await toJpeg(f, kind === 'me' ? 2048 : 1536, 0.92);
    const p = { b64: await toB64(j.blob), mime: 'image/jpeg', url: URL.createObjectURL(j.blob), ratio: nearestRatio(j.w, j.h) };
    if (started !== session) return URL.revokeObjectURL(p.url); // cleared while the photo was loading
    if (kind === 'me') { if (me) URL.revokeObjectURL(me.url); me = p; }
    else { if (clothes) URL.revokeObjectURL(clothes.url); clothes = p; }
    drawPhotos();
  } catch { say('tryMsg', 'I couldn\'t open that photo. Please try another one.'); }
}
function drawPhotos() {
  for (const [name, p] of [['me', me], ['clothes', clothes]]) {
    $(name + 'Pic').hidden = !p; $(name + 'Hint').hidden = !!p;
    if (p) $(name + 'Pic').src = p.url; else $(name + 'Pic').removeAttribute('src');
  }
  $('meChange').hidden = !me; $('clothesRemove').hidden = !clothes;
}
$('meFile').onchange = e => choose(e.target, 'me');
$('clothesFile').onchange = e => choose(e.target, 'clothes');
for (const kind of ['me', 'clothes']) {
  $(kind + 'Paste').onclick = () => paste(kind);
}
$('clothesRemove').onclick = () => { URL.revokeObjectURL(clothes.url); clothes = null; drawPhotos(); };

$('generate').onclick = async () => {
  const want = $('say').value.trim();
  if (!me) return say('tryMsg', 'Please add a photo of yourself first.');
  if (!clothes && !want) return say('tryMsg', 'Add a clothes photo, or describe what you want to wear.');
  const parts = [text('ME PHOTO:'), image(me)];
  if (clothes) parts.push(text('CLOTHES PHOTO:'), image(clothes));
  parts.push(text(`${NEW_RULES}\n\n${STANDARDS}\n\nMy request: ${want || 'the whole outfit'}`));
  if (await run(parts, 'first try', -1, 'tryMsg')) { $('tweak').value = ''; drawResult(); show('result'); }
};

// ---------- Result screen ----------
function drawResult() {
  const v = versions[at];
  $('resultPic').src = v.url;
  $('version').textContent = `Version ${at + 1}: ${v.label}`;
  $('cost').textContent = `${made} image${made === 1 ? '' : 's'}, about $${(made * PRICE).toFixed(2)}`;
  $('back').disabled = at === 0;
}
$('update').onclick = async () => {
  const want = $('tweak').value.trim();
  if (!want) return say('resultMsg', 'Type what you\'d like to change first.');
  $('tweak').blur();
  const parts = [text('ME PHOTO:'), image(me), text('CURRENT IMAGE:'), image(versions[at]),
    text(`${EDIT_RULES}\n\n${STANDARDS}\n\nMy request: ${want}`)];
  if (await run(parts, want, at, 'resultMsg')) { $('tweak').value = ''; drawResult(); window.scrollTo(0, 0); }
};
// Return must not send while a Chinese word is still being chosen. Safari ends the word just before
// it reports the key, so it is recognised by key code 229 or by the word having only just ended.
let wordEnded = -1000;
$('tweak').addEventListener('compositionend', e => { wordEnded = e.timeStamp; });
$('tweak').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && e.timeStamp - wordEnded > 100) { e.preventDefault(); $('update').click(); } };
$('back').onclick = () => { if (at > 0) { at--; say('resultMsg', ''); drawResult(); } };

$('share').onclick = async () => {
  const files = [versions[at].file];
  if (!navigator.canShare?.({ files })) return say('resultMsg', 'This browser can\'t share pictures. Open the app in Safari on your iPhone.');
  try { await navigator.share({ files }); say('resultMsg', ''); }
  catch (e) { if (e.name !== 'AbortError') say('resultMsg', `Sharing didn't work (${e.name}). Please tap Share again.`); }
};

// ---------- Enlarged view: pinch or double-tap to zoom, drag to move ----------
let zoom = 1, panX = 0, panY = 0, lastTap = null, moved = false;
const fingers = new Map(), stage = $('stage'), big = $('bigPic');
function place() {
  const spareX = Math.max(0, (big.offsetWidth * zoom - stage.clientWidth) / 2);
  const spareY = Math.max(0, (big.offsetHeight * zoom - stage.clientHeight) / 2);
  panX = Math.min(spareX, Math.max(-spareX, panX));
  panY = Math.min(spareY, Math.max(-spareY, panY));
  big.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
}
function zoomTo(z, x, y) { // keep the point under the finger still
  z = Math.min(5, Math.max(1, z));
  const px = x - stage.clientWidth / 2, py = y - stage.clientHeight / 2, k = z / zoom;
  panX = px - (px - panX) * k; panY = py - (py - panY) * k; zoom = z;
  place();
}
const spread = () => { const [a, b] = [...fingers.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
stage.onpointerdown = e => {
  if (fingers.size === 2) return;
  try { stage.setPointerCapture(e.pointerId); } catch {}
  if (!fingers.size) moved = false;
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY });
  if (fingers.size === 2) moved = true;
};
stage.onpointermove = e => {
  const f = fingers.get(e.pointerId);
  if (!f) return;
  const before = fingers.size === 2 ? spread() : null, dx = e.clientX - f.x, dy = e.clientY - f.y;
  f.x = e.clientX; f.y = e.clientY;
  if (Math.hypot(f.x - f.x0, f.y - f.y0) > 10) moved = true;
  if (before) { const now = spread(); panX += now.x - before.x; panY += now.y - before.y; zoomTo(zoom * now.d / before.d, now.x, now.y); }
  else if (zoom > 1) { panX += dx; panY += dy; place(); }
};
stage.onpointercancel = e => { fingers.delete(e.pointerId); lastTap = null; };
stage.onpointerup = e => {
  if (!fingers.delete(e.pointerId) || fingers.size) return;
  if (moved) { lastTap = null; return; }
  const near = lastTap && e.timeStamp - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40;
  if (near) { zoomTo(zoom > 1 ? 1 : 2.5, e.clientX, e.clientY); lastTap = null; }
  else lastTap = { t: e.timeStamp, x: e.clientX, y: e.clientY };
};
$('enlarge').onclick = () => {
  big.src = versions[at].url;
  zoom = 1; panX = panY = 0; lastTap = null; fingers.clear();
  big.style.transform = '';
  $('viewer').showModal();
};
$('closeViewer').onclick = () => $('viewer').close();
window.addEventListener('resize', () => { if ($('viewer').open) place(); });

// ---------- Clear all, with a short chance to undo ----------
let session = 0, bin = null; // bin holds what was just cleared
function forget() { // the cleared things can no longer come back
  if (!bin) return;
  clearTimeout(bin.timer);
  for (const p of [bin.me, bin.clothes, ...bin.versions]) if (p) URL.revokeObjectURL(p.url);
  bin = null;
  $('undoBar').hidden = true;
}
function calmStartOver() { clearTimeout(sure); sure = null; $('startOver').textContent = 'Start over'; }
function clearAll() {
  if (busy) return;
  const old = { me, clothes, versions, at, made, say: $('say').value, tweak: $('tweak').value, screen: $('result').hidden ? 'tryon' : 'result' };
  session++;
  calmStartOver();
  me = clothes = null; versions = []; at = -1; made = 0;
  $('say').value = $('tweak').value = '';
  say('tryMsg', ''); say('resultMsg', '');
  $('holdBox').hidden = true;
  $('resultPic').removeAttribute('src'); $('bigPic').removeAttribute('src');
  drawPhotos();
  show('tryon');
  if (!old.me && !old.clothes && !old.versions.length && !old.say.trim()) return; // nothing to bring back
  forget();
  bin = old;
  bin.timer = setTimeout(forget, 6000);
  $('undoBar').hidden = false;
}
document.querySelectorAll('.clear').forEach(b => { b.onclick = clearAll; });
$('say').oninput = forget;
$('undo').onclick = () => {
  if (!bin) return;
  const old = bin;
  clearTimeout(old.timer); bin = null; $('undoBar').hidden = true;
  ({ me, clothes, versions, at, made } = old);
  $('say').value = old.say; $('tweak').value = old.tweak;
  drawPhotos();
  if (versions.length) drawResult();
  show(old.screen);
};

// Two taps, because starting over throws the images away.
$('startOver').onclick = () => {
  const b = $('startOver');
  if (!sure) {
    b.textContent = 'Discard?';
    sure = setTimeout(() => { sure = null; b.textContent = 'Start over'; }, 4000);
    return;
  }
  calmStartOver();
  versions.forEach(v => URL.revokeObjectURL(v.url));
  versions = []; at = -1; made = 0;
  say('resultMsg', ''); show('tryon');
};

show(store.get() ? 'tryon' : 'setup');
