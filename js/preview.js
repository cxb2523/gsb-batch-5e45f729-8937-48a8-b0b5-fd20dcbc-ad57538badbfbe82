// 预览：切动作、画一帧、进度条标记和参考线、缩放平移、导出
function pickSeq(i) {
  const p = state.player; state.seq = i; state.frame = 0; state.acc = 0;
  $('seqs').innerHTML = '';
  p.seqs.forEach((n, k) => { const b = document.createElement('button'); b.textContent = seqName(n); b.title = n; b.className = k === i ? 'on' : ''; b.onclick = () => pickSeq(k); $('seqs').appendChild(b); });
  $('seqs').querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  $('frame').max = p.len(i) - 1; drawMarks(); render(); writeLink();
}
// 进度条上的标记：这段动作里带标签的帧（命中帧；结束帧如果不在最后一帧也标出来）
const MARK = { action_hit: '命中', action_end: '结束' };
function drawMarks() {
  const p = state.player, n = p?.len(state.seq) || 0, box = $('marks'); box.innerHTML = '';
  if (!p?.labels || n < 2) return;
  for (let fi = 0; fi < n; fi++) for (const l of p.labels(state.seq, fi)) {
    if (l === 'action_end' && fi === n - 1) continue;
    const m = Object.assign(document.createElement('i'), { className: l === 'action_hit' ? '' : 'end', title: `${MARK[l] || l} · 第 ${fi + 1} 帧（点击跳到这里）` });
    m.style.left = fi / (n - 1) * 100 + '%'; m.onclick = () => { setPlaying(false); state.frame = fi; render(); }; box.appendChild(m);
  }
}
// 参考线：按预览的画法把素材里的坐标换算到屏幕上。虚线是整段动作的范围，实线是这一帧的范围，十字是素材的原点
function drawGuide() {
  const p = state.player, G = $('guide'), on = state.guide && state.mode === 'view' && !!p?.frameBox && !document.body.classList.contains('v-alt');
  G.hidden = !on; if (!on) return;
  const cv = $('gl'), W = cv.width, H = cv.height, r = devicePixelRatio, [x0, y0, x1, y1] = p.box(state.seq), [cx, cy, u] = p.fit(state.seq, W, H), s = u * state.zoom, [px, py] = state.pan, dir = state.mirror ? -1 : 1;
  const X = x => (W / 2 + px + (x - cx) * dir * s) / r, Y = y => (H / 2 + py - (y - cy) * s) / r, fb = p.frameBox(state.seq, state.frame), [seqEl, frmEl, org, txt] = G.children;
  const place = (el, [a, b, c, d]) => Object.assign(el.style, { left: Math.min(X(a), X(c)) + 'px', top: Math.min(Y(b), Y(d)) + 'px', width: Math.abs(X(c) - X(a)) + 'px', height: Math.abs(Y(d) - Y(b)) + 'px' });
  place(seqEl, [x0, y0, x1, y1]); frmEl.hidden = fb[0] > fb[2]; if (!frmEl.hidden) place(frmEl, fb);
  org.style.left = X(0) + 'px'; org.style.top = Y(0) + 'px';
  const size = ([a, b, c, d]) => `${(c - a).toFixed(2)} × ${(d - b).toFixed(2)}`, scr = ([a, b, c, d]) => `${Math.round(Math.abs(c - a) * s / r)} × ${Math.round(Math.abs(d - b) * s / r)} px`;
  txt.innerHTML = `<em>整段</em> ${size([x0, y0, x1, y1])}　屏幕上 ${scr([x0, y0, x1, y1])}\n<em>本帧</em> ${frmEl.hidden ? '空' : size(fb) + '　屏幕上 ' + scr(fb)}\n<em>原点</em> 距整段左下角 ${(-x0).toFixed(2)}, ${(-y0).toFixed(2)}`;
}
function render() {
  const p = state.player; if (!p) return;
  p.draw(state.seq, state.frame);
  $('frame').value = state.frame; $('frame').style.setProperty('--p', (p.len(state.seq) > 1 ? state.frame / (p.len(state.seq) - 1) * 100 : 0) + '%');
  if (!state.gallery) $('title').textContent = state.title;
  $('count').textContent = `${state.frame + 1} / ${p.len(state.seq)}`;
  $('info').textContent = p.label(state.seq, state.frame);
  drawGuide();
}
/* ---------- 预览缩放：滚轮以鼠标位置为中心缩放，拖动平移，双击还原 ---------- */
function setZoom(z, cx = 0, cy = 0) {   // cx, cy：缩放中心相对舞台中心的偏移（设备像素）
  z = Math.min(20, Math.max(.2, z)); const k = z / state.zoom;
  state.pan = [cx - (cx - state.pan[0]) * k, cy - (cy - state.pan[1]) * k]; state.zoom = z;
  $('zoomv').textContent = Math.round(z * 100) + '%'; render();
}
const resetZoom = () => { state.pan = [0, 0]; state.zoom = 1; setZoom(1); };
{
  const st = $('stage'), ok = e => state.mode === 'view' && state.view === 'anim' && state.player && !e.target.closest('#zoom, #views'); let drag = null;
  st.addEventListener('wheel', e => {
    if (!ok(e) || e.target.closest('#moves')) return; e.preventDefault();   // 技能面板上的滚轮留给它自己滚动
    const r = st.getBoundingClientRect(), d = devicePixelRatio;
    setZoom(state.zoom * Math.exp(-e.deltaY * .0015), (e.clientX - r.left - r.width / 2) * d, (e.clientY - r.top - r.height / 2) * d);
  }, { passive: false });
  // 单指（或鼠标）拖动平移，双指捏合缩放
  const pts = new Map(); let pinch = 0;
  st.addEventListener('pointerdown', e => { if (!ok(e) || e.target.closest('#moves, #petinfo, #hint')) return; pts.set(e.pointerId, [e.clientX, e.clientY]); pinch = 0; st.setPointerCapture(e.pointerId); st.classList.add('grab'); });
  st.addEventListener('pointermove', e => {
    const p = pts.get(e.pointerId); if (!p) return;
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 1) { state.pan[0] += (e.clientX - p[0]) * devicePixelRatio; state.pan[1] += (e.clientY - p[1]) * devicePixelRatio; render(); }
    else if (pts.size === 2) {
      const [a, b] = [...pts.values()], dist = Math.hypot(a[0] - b[0], a[1] - b[1]), r = st.getBoundingClientRect(), d = devicePixelRatio;
      if (pinch) setZoom(state.zoom * dist / pinch, ((a[0] + b[0]) / 2 - r.left - r.width / 2) * d, ((a[1] + b[1]) / 2 - r.top - r.height / 2) * d);
      pinch = dist;
    }
  });
  const up = e => { pts.delete(e.pointerId); pinch = 0; if (!pts.size) st.classList.remove('grab'); };
  st.addEventListener('pointerup', up); st.addEventListener('pointercancel', up);
  st.addEventListener('dblclick', e => ok(e) && resetZoom());
}
$('moves').querySelector('header button').onclick = () => { $('moves').hidden = true; state.movesOpen = false; };
$('zin').onclick = () => setZoom(state.zoom * 1.25);
$('zout').onclick = () => setZoom(state.zoom / 1.25);
$('zoomv').onclick = resetZoom;

/* ---------- 导出当前动作：WebM 视频 / GIF / 透明 WebP 动图 / PNG 序列（zip 只存储不压缩，PNG 本身已压缩） ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const save = (blob, name) => { const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
const crcT = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = u8 => { let c = ~0; for (const b of u8) c = crcT[(c ^ b) & 255] ^ (c >>> 8); return ~c >>> 0; };
function zip(files) {
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  for (const { name, data } of files) {
    const n = enc.encode(name), h = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46)), crc = crc32(data);
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, n.length, true);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, n.length, true); c.setUint32(42, off, true);
    parts.push(h, n, data); central.push(c, n); off += 30 + n.length + data.length;
  }
  const size = central.reduce((a, b) => a + b.byteLength, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, size, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...central, e], { type: 'application/zip' });
}
// GIF：每帧自己一张 256 色调色板（0 号是透明；其余取这一帧里出现最多的 255 种 15 位颜色，别的归到最接近的那种），LZW 压缩，循环播放
function lzw(idx, min = 8) {
  const clear = 1 << min, eoi = clear + 1, out = [], dict = new Map(); let size = min + 1, next = eoi + 1, cur = 0, bits = 0, pre = idx[0];
  const emit = c => { cur |= c << bits; bits += size; while (bits >= 8) { out.push(cur & 255); cur >>>= 8; bits -= 8; } };
  emit(clear);
  for (let i = 1; i < idx.length; i++) {
    const c = idx[i], k = pre << 8 | c, hit = dict.get(k);
    if (hit !== undefined) { pre = hit; continue; }
    emit(pre); pre = c;
    if (next < 4096) { dict.set(k, next++); if (next > 1 << size && size < 12) size++; } else { emit(clear); dict.clear(); size = min + 1; next = eoi + 1; }
  }
  emit(pre); emit(eoi); if (bits) out.push(cur & 255);
  return out;
}
function gifEncode(frames, S, fps) {
  const out = [], w16 = v => out.push(v & 255, v >> 8), txt = t => out.push(...new TextEncoder().encode(t)), delay = Math.max(2, Math.round(100 / fps));
  txt('GIF89a'); w16(S); w16(S); out.push(0, 0, 0, 0x21, 0xff, 11); txt('NETSCAPE2.0'); out.push(3, 1, 0, 0, 0);
  for (const d of frames) {
    const n = S * S, hist = new Uint32Array(32768), key = new Uint16Array(n), NONE = 0xffff;
    for (let i = 0; i < n; i++) { if (d[i * 4 + 3] < 128) { key[i] = NONE; continue; } hist[key[i] = d[i * 4] >> 3 << 10 | d[i * 4 + 1] >> 3 << 5 | d[i * 4 + 2] >> 3]++; }
    const used = []; for (let k = 0; k < 32768; k++) if (hist[k]) used.push(k);
    used.sort((a, b) => hist[b] - hist[a]);
    const pal = used.slice(0, 255), map = new Uint8Array(32768), ch = k => [k >> 10, k >> 5 & 31, k & 31];
    pal.forEach((k, i) => map[k] = i + 1);
    for (const k of used.slice(255)) { const [r, g, b] = ch(k); let best = 0, bd = 1e9; for (let i = 0; i < 255; i++) { const [pr, pg, pb] = ch(pal[i]), dd = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2; if (dd < bd) { bd = dd; best = i; } } map[k] = best + 1; }
    const idx = new Uint8Array(n); for (let i = 0; i < n; i++) idx[i] = key[i] === NONE ? 0 : map[key[i]];
    out.push(0x21, 0xf9, 4, 9); w16(delay); out.push(0, 0, 0x2c); w16(0); w16(0); w16(S); w16(S); out.push(0x87, 0, 0, 0);   // 9：画下一帧前清回透明，0 号颜色透明
    for (let i = 0; i < 255; i++) out.push(...(i < pal.length ? ch(pal[i]).map(v => v << 3 | v >> 2) : [0, 0, 0]));
    out.push(8); const data = lzw(idx);
    for (let i = 0; i < data.length; i += 255) { const part = data.slice(i, i + 255); out.push(part.length, ...part); }
    out.push(0);
  }
  out.push(0x3b);
  return new Blob([new Uint8Array(out)], { type: 'image/gif' });
}
// 透明 WebP 动图：浏览器只会编码单张 WebP，这里把每帧的图像数据（ALPH + VP8，或 VP8L）取出来，装进带动画标记的容器
function webpAnim(stills, S, fps) {
  const chunk = (tag, body) => { const u = new Uint8Array(8 + body.length + (body.length & 1)), v = new DataView(u.buffer); u.set(new TextEncoder().encode(tag)); v.setUint32(4, body.length, true); u.set(body, 8); return u; };
  const u24 = v => [v & 255, v >> 8 & 255, v >> 16 & 255], join = list => { const u = new Uint8Array(list.reduce((a, x) => a + x.length, 0)); let o = 0; for (const x of list) { u.set(x, o); o += x.length; } return u; };
  const parts = [chunk('VP8X', new Uint8Array([0x12, 0, 0, 0, ...u24(S - 1), ...u24(S - 1)])), chunk('ANIM', new Uint8Array(6))];   // 0x12：有动画、有透明
  for (const u of stills) {
    const v = new DataView(u.buffer), keep = [];
    for (let o = 12; o + 8 <= u.length;) { const tag = String.fromCharCode(...u.subarray(o, o + 4)), len = v.getUint32(o + 4, true), end = o + 8 + len + (len & 1); if (['ALPH', 'VP8 ', 'VP8L'].includes(tag)) keep.push(u.subarray(o, end)); o = end; }
    parts.push(chunk('ANMF', join([new Uint8Array([0, 0, 0, 0, 0, 0, ...u24(S - 1), ...u24(S - 1), ...u24(Math.round(1000 / fps)), 3]), ...keep])));   // 3：不和上一帧混合，播完清掉
  }
  const body = join(parts), head = new Uint8Array(12), hv = new DataView(head.buffer);
  head.set(new TextEncoder().encode('RIFF')); hv.setUint32(4, body.length + 4, true); head.set(new TextEncoder().encode('WEBP'), 8);
  return new Blob([head, body], { type: 'image/webp' });
}
async function exportAnim(kind, S = 480) {
  const p = state.player; if (!p || state.mode !== 'view') return;
  const was = state.playing, n = p.len(state.seq), name = `${state.cur.id}_${p.seqs[state.seq]}`, pad = i => String(i).padStart(3, '0');
  setPlaying(false); state.frame = 0; render();
  const cv = $('gl').style.display === 'none' ? $('c2d') : $('gl');
  try {
    if (kind === 'webm') {   // 逐帧推进并手动送帧，按动画帧率实时录一遍
      const stream = cv.captureStream(0), track = stream.getVideoTracks()[0], chunks = [];
      const rec = new MediaRecorder(stream, { mimeType: 'video/webm', videoBitsPerSecond: 8e6 }), done = new Promise(r => rec.onstop = r);
      rec.ondataavailable = e => chunks.push(e.data); rec.start();
      for (let i = 0; i < n; i++) { state.frame = i; render(); track.requestFrame(); $('info').textContent = `录制中 ${i + 1} / ${n}`; await sleep(1000 / p.fps); }
      rec.stop(); await done; save(new Blob(chunks, { type: 'video/webm' }), name + '.webm');
    } else if (kind === 'gif' || kind === 'webp') {   // 取画面正中的方形区域，缩到 S×S
      const c = Object.assign(document.createElement('canvas'), { width: S, height: S }), g = c.getContext('2d', { willReadFrequently: true }), frames = [];
      for (let i = 0; i < n; i++) {
        state.frame = i; render(); $('info').textContent = `导出中 ${i + 1} / ${n}`;
        const m = Math.min(cv.width, cv.height); g.clearRect(0, 0, S, S); g.drawImage(cv, (cv.width - m) / 2, (cv.height - m) / 2, m, m, 0, 0, S, S);
        if (kind === 'gif') frames.push(g.getImageData(0, 0, S, S).data);
        else { const b = await new Promise(r => c.toBlob(r, 'image/webp', .9)); if (b.type !== 'image/webp') throw new Error('这个浏览器不能编码 WebP，换 Chrome 试试，或者导出 GIF'); frames.push(new Uint8Array(await b.arrayBuffer())); }
        if (i % 8 === 7) await sleep(0);   // 让进度显示出来
      }
      $('info').textContent = '正在生成文件…'; await sleep(0);
      save(kind === 'gif' ? gifEncode(frames, S, p.fps) : webpAnim(frames, S, p.fps), `${name}.${kind}`); $('info').textContent = '';
    } else {
      const files = [];
      for (let i = 0; i < n; i++) {
        state.frame = i; render(); $('info').textContent = `导出中 ${i + 1} / ${n}`;
        files.push({ name: `${name}_${pad(i)}.png`, data: new Uint8Array(await (await new Promise(r => cv.toBlob(r))).arrayBuffer()) });
      }
      save(zip(files), name + '.zip');
    }
  } catch (e) { alert('导出失败：' + e.message); }
  setPlaying(was);
}
// 弹出菜单（导入、导出）：点按钮开合，点别处或按 Esc 收起
const closeMenus = () => document.querySelectorAll('.menu > div').forEach(b => b.hidden = true);
document.querySelectorAll('.menu').forEach(m => { const [btn, box] = m.children; btn.addEventListener('click', e => { e.stopPropagation(); const was = box.hidden; closeMenus(); box.hidden = !was; }); });
addEventListener('click', closeMenus);
addEventListener('keydown', e => { if (e.key === 'Escape') closeMenus(); });
$('export').nextElementSibling.onclick = async e => {
  const k = e.target.dataset.k; if (!k) return;
  if (k === 'data') downloadItem(state.cur);
  else if (k === 'link') { writeLink(); try { await navigator.clipboard.writeText(location.href); $('info').textContent = '链接已复制，对方本地有这只精灵时打开即可定位'; } catch (err) { $('info').textContent = '复制失败，请直接复制地址栏'; } }
  else exportAnim(k, +e.target.dataset.s || undefined);
};
