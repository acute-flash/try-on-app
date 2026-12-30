'use strict';

// ---------- Settings ----------
const MODEL = 'gemini-nano-banana-3';
const PRICE = 0.034; // dollars per image, an estimate
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const TIMEOUT = 180000;

// ---------- Instructions sent to Google ----------
const STANDARDS = `I am an adult and the ME PHOTO is always me. This is to help me decide what clothes to buy. Items may include everyday summer clothes, swimwear, and sleepwear such as pyjamas, nightdresses, slip dresses, camisole sets and robes. Opaque sleepwear is fine even if a shop sells it in its lingerie section. Show everything as in a normal shop catalogue: natural pose and expression, fully opaque fabric, proper coverage and no nudity. Never refuse because of the pose in a photo I upload. Ordinary poses such as sitting, lying down, stretching, dancing or relaxing at the beach are fine, so keep mine. Ignore the pose in the CLOTHES PHOTO completely. If my own pose would look sexualised in the new clothes, do not refuse: show me in a similar relaxed, natural pose instead. For lingerie or underwear on its own, see-through clothing or nudity, create no image and reply only with APP LIMIT. If you cannot create an item, tell me plainly instead of changing it to something else.`;

const NEW_RULES = `Create one realistic photo of me wearing the clothes.
- Use the ME PHOTO as the base. Keep my face, hair, body shape, pose, framing and background the same, unless my request says otherwise.
- If there is a CLOTHES PHOTO, take only the clothing from it. Never copy that person's face, hair, skin or body.
- If there is no CLOTHES PHOTO, follow my written request.
- Match the clothing's colour, pattern, fabric, cut and length closely, and make it sit naturally on my body.
- Copy the whole outfit, including shoes and accessories, unless my request names parts.
- Show only the clothes that fit within the framing of the ME PHOTO.`;

const EDIT_RULES = `Create one realistic photo of me in the outfit I am wearing now, with only the change my request asks for.
- Use the ME PHOTO as the base. Take my face, hair, skin, body shape, pose, framing, background and lighting from it and keep them exactly the same. Never replace me with a different person.
- The CURRENT OUTFIT picture shows what I am wearing now. Copy every piece of clothing, shoes and accessories from it exactly: colour, pattern, fabric, cut, length and how it is worn. Do not copy the face, body or background from it, because they may have drifted.
- Then make the change my request asks for, and change nothing else.
- If one of my requests changes my pose, hair, framing or background, follow that request for that part instead of the ME PHOTO.`;

const EXTRA_RULES = `- My request is about the CLOTHES PHOTO. Take only the item or items my request names from it, matching the colour, pattern, fabric, cut and length closely. Never copy that person's face, hair, skin, body, pose or background.
- The new item replaces whatever I am wearing in the same place. Keep every other item I am wearing in the CURRENT OUTFIT picture exactly as it is.`;

// ---------- State (kept only while the page is open) ----------
const $ = id => document.getElementById(id);
let me = null, clothes = null, extra = null; // {b64, mime, url, ratio}; extra is the photo added to a tweak
let versions = [], at = -1;    // each: {url, thumb, file, source, label, from}; at is the one showing, or -1 for the original photo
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

// Free the memory used by pictures that are no longer needed.
function drop(...things) {
  for (const t of things) if (t) { URL.revokeObjectURL(t.url); if (t.thumb && t.thumb !== t.url) URL.revokeObjectURL(t.thumb); }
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
    throw new Problem('This app stopped the request, not Google. It doesn\'t make images of lingerie or underwear on its own, see-through clothing or nudity. Everyday clothes, swimwear and sleepwear that isn\'t see-through are fine.');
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
    const source = toBlob(raw.data, mime); // untouched, so that tweaks do not lose quality
    let blob = source;
    if (mime !== 'image/jpeg') blob = (await toJpeg(blob, 4096, 0.95)).blob;
    const small = (await toJpeg(blob, 200, 0.8)).blob; // also proves that the picture can be opened
    versions.push({
      label, source, from: base, url: URL.createObjectURL(blob), thumb: URL.createObjectURL(small),
      file: new File([blob], fileName(), { type: 'image/jpeg' })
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
  $('holdName').textContent = { me: 'Paste your photo here', clothes: 'Paste the clothes photo here', extra: 'Paste the new clothes photo here' }[kind];
  $(kind === 'extra' ? 'extraRow' : 'pair').after($('holdBox'));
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
  say(msgFor(kind), '');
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
const msgFor = kind => kind === 'extra' ? 'resultMsg' : 'tryMsg';
async function usePhoto(f, kind) {
  forget();
  const started = session;
  say(msgFor(kind), '');
  $('holdBox').hidden = true;
  try {
    const j = await toJpeg(f, kind === 'me' ? 2048 : 1536, 0.92);
    const p = { b64: await toB64(j.blob), mime: 'image/jpeg', url: URL.createObjectURL(j.blob), ratio: nearestRatio(j.w, j.h) };
    if (kind === 'me') p.thumb = URL.createObjectURL((await toJpeg(j.blob, 200, 0.8)).blob);
    if (started !== session) return drop(p); // cleared while the photo was loading
    if (kind === 'me') { drop(me); me = p; }
    else if (kind === 'clothes') { drop(clothes); clothes = p; }
    else { drop(extra); extra = p; }
    drawPhotos();
  } catch { say(msgFor(kind), 'I couldn\'t open that photo. Please try another one.'); }
}
function drawPhotos() {
  for (const [name, p] of [['me', me], ['clothes', clothes], ['extra', extra]]) {
    $(name + 'Pic').hidden = !p; $(name + 'Hint').hidden = !!p;
    if (p) $(name + 'Pic').src = p.url; else $(name + 'Pic').removeAttribute('src');
  }
  $('meChange').hidden = !me; $('clothesRemove').hidden = !clothes;
  $('extraRemove').hidden = !extra; $('extraNote').hidden = !!extra;
}
$('meFile').onchange = e => choose(e.target, 'me');
$('clothesFile').onchange = e => choose(e.target, 'clothes');
$('extraFile').onchange = e => choose(e.target, 'extra');
for (const kind of ['me', 'clothes', 'extra']) {
  $(kind + 'Paste').onclick = () => paste(kind);
}
$('clothesRemove').onclick = () => { drop(clothes); clothes = null; drawPhotos(); };
$('extraRemove').onclick = () => { drop(extra); extra = null; drawPhotos(); };

$('generate').onclick = async () => {
  const want = $('say').value.trim();
  if (!me) return say('tryMsg', 'Please add a photo of yourself first.');
  if (!clothes && !want) return say('tryMsg', 'Add a clothes photo, or describe what you want to wear.');
  const parts = [text('ME PHOTO:'), image(me)];
  if (clothes) parts.push(text('CLOTHES PHOTO:'), image(clothes));
  parts.push(text(`${NEW_RULES}\n\n${STANDARDS}\n\nMy request: ${want || 'the whole outfit'}`));
  if (await run(parts, want.replace(/\s+/g, ' ') || 'whole outfit', -1, 'tryMsg')) { drawResult(); show('result'); setTweak(''); }
};

// ---------- Result screen ----------
function drawResult() {
  const v = versions[at]; // nothing when the original photo is showing
  $('resultPic').src = v ? v.url : me.url;
  $('resultPic').alt = v ? 'You wearing the clothes' : 'Your original photo';
  $('share').disabled = !v;
  const branched = i => i > 0 && versions[i].from !== i - 1;
  const origin = x => x.from < 0 ? 'You' : x.from + 1;
  $('version').textContent = v ? `Version ${at + 1}${branched(at) ? ` (from ${origin(v)})` : ''}: ${v.label}` : 'Your original photo';
  $('cost').textContent = `${made} image${made === 1 ? '' : 's'}, about $${(made * PRICE).toFixed(2)}`;
  const button = (i, thumb, name, spoken) => {
    const b = document.createElement('button'), pic = new Image();
    b.type = 'button'; pic.alt = ''; pic.src = thumb;
    b.append(pic, name);
    b.setAttribute('aria-label', spoken);
    if (i === at) b.setAttribute('aria-current', 'true');
    b.onclick = () => { at = i; say('resultMsg', ''); drawResult(); };
    return b;
  };
  $('thumbs').replaceChildren(button(-1, me.thumb, 'You', 'Your original photo'), ...versions.map((x, i) => {
    const tag = branched(i) ? ` · from ${origin(x)}` : '';
    return button(i, x.thumb, `${i + 1}${tag}`, `Version ${i + 1}${tag}: ${x.label}`);
  }));
  keepInView();
}
// Slide the row, never the page, so that the current thumbnail shows.
function keepInView() {
  const row = $('thumbs'), b = row.children[at + 1];
  if (!b) return;
  const left = b.offsetLeft - row.offsetLeft, right = left + b.offsetWidth;
  if (left < thumbsAt) thumbsAt = left - 10;
  else if (right > thumbsAt + row.clientWidth) thumbsAt = right - row.clientWidth + 10;
  row.scrollLeft = thumbsAt;
}
let thumbsAt = 0;
$('thumbs').onscroll = () => { thumbsAt = $('thumbs').scrollLeft; };
$('update').onclick = async () => {
  const want = $('tweak').value.trim();
  if (!want) return say('resultMsg', extra ? 'Type what to take from the photo first, such as "add the top".' : 'Type what you\'d like to change first.');
  $('tweak').blur();
  const base = at, parts = [text('ME PHOTO:'), image(me)];
  if (base >= 0) parts.push(text('CURRENT OUTFIT:'), image({ mime: versions[base].source.type, b64: await toB64(versions[base].source) }));
  if (extra) parts.push(text('CLOTHES PHOTO:'), image(extra));
  // From the original photo there is nothing to edit yet, so it is a fresh try-on.
  const rules = base < 0 ? NEW_RULES : `${EDIT_RULES}${extra ? `\n${EXTRA_RULES}` : ''}`;
  // What led to this version, so that an earlier change of pose or background is not lost.
  const earlier = [];
  for (let i = base; i >= 0; i = versions[i].from) earlier.unshift(versions[i].label);
  const history = earlier.length ? `My earlier requests, oldest first. Their clothes already show in the CURRENT OUTFIT picture, so use this list only for pose, hair, framing and background:\n${earlier.map(x => `- ${x}`).join('\n')}\n\n` : '';
  parts.push(text(`${rules}\n\n${STANDARDS}\n\n${history}My request: ${want}`));
  if (await run(parts, want.replace(/\s+/g, ' '), base, 'resultMsg')) {
    setTweak(''); drop(extra); extra = null; drawPhotos(); $('holdBox').hidden = true;
    drawResult(); window.scrollTo(0, 0);
    if (versions.length === 15) say('resultMsg', 'You have 15 versions. Share your favourites, in case the app reloads.', true);
  }
};
// Return starts a new line; only the Update button sends. The box grows as you type.
function setTweak(value) { $('tweak').value = value; growTweak(); }
function growTweak() {
  const t = $('tweak');
  t.style.height = 'auto';
  if (t.scrollHeight) t.style.height = `${t.scrollHeight + 3}px`; // 3 = top and bottom border
}
$('tweak').oninput = growTweak;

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
  big.src = $('resultPic').src;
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
  drop(bin.me, bin.clothes, bin.extra, ...bin.versions);
  bin = null;
  $('undoBar').hidden = true;
}
function calmStartOver() { clearTimeout(sure); sure = null; $('startOver').textContent = 'Start over'; }
function clearAll() {
  if (busy) return;
  const old = { me, clothes, extra, versions, at, made, say: $('say').value, tweak: $('tweak').value, screen: $('result').hidden ? 'tryon' : 'result' };
  session++;
  calmStartOver();
  me = clothes = extra = null; versions = []; at = -1; made = 0;
  $('say').value = $('tweak').value = '';
  say('tryMsg', ''); say('resultMsg', '');
  $('holdBox').hidden = true;
  $('resultPic').removeAttribute('src'); $('bigPic').removeAttribute('src'); $('thumbs').replaceChildren(); thumbsAt = 0;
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
  ({ me, clothes, extra, versions, at, made } = old);
  $('say').value = old.say;
  drawPhotos();
  show(old.screen);
  if (versions.length) drawResult();
  setTweak(old.tweak);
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
  drop(extra, ...versions); extra = null; drawPhotos(); $('holdBox').hidden = true; thumbsAt = 0;
  versions = []; at = -1; made = 0;
  say('resultMsg', ''); show('tryon');
};

show(store.get() ? 'tryon' : 'setup');
