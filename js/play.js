// 玩法：猜精灵、连播、并排对比、合影相机、桌面宠物
/* ---------- 玩法：猜精灵、大招连播、进化 / 皮肤连播、动作并排对比、合影相机、桌面宠物。
   除了桌面宠物，都在单独一层盖住整个页面的弹层里，画在一张 1280×720 的画布上：精灵先画到 WebGL 画布，再整张贴过来，文字直接画。所以连播能原样录成视频 ---------- */
const RW = 1280, RH = 720, rg = $('reel').getContext('2d'), mk = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const myPets = () => [...library.values()].filter(x => x.kind === 'pet');
const rtext = (t, x, y, size, { weight = 600, color = '#fff', align = 'left', max = 0 } = {}) => { do rg.font = `${weight} ${size}px ${FONT}`; while (max && rg.measureText(t).width > max && (size -= 2) > 14); rg.fillStyle = color; rg.textAlign = align; rg.fillText(t, x, y); };
function reelBg(type, light = 0) {   // 深色底 + 属性色的光晕；light：猜精灵时把中间提亮，黑剪影才看得见
  const cols = (DATA.types[type] || []).slice(1).map(k => TYPE_COLOR[k]).filter(Boolean), c1 = light ? '#6f8fd8' : cols[0] || '#5b8cff', c2 = light ? '#4a63b0' : cols[1] || c1;
  rg.fillStyle = '#070a17'; rg.fillRect(0, 0, RW, RH);
  for (const [x, y, r, c, a] of [[RW * .5, RH * .54, 560, c1, light ? 'd0' : '5a'], [RW * .88, RH * .08, 400, c2, '33']]) { const g = rg.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, c + a); g.addColorStop(1, c + '00'); rg.fillStyle = g; rg.fillRect(0, 0, RW, RH); }
}
// 借舞台的 WebGL 画布画一帧：先把画布改成 w×h，按包围盒留边居中画好（不指定 box 时全屏技能照游戏镜头铺满），返回这张画布，由调用方贴到别处。
// 画布大小自己定，不看舞台此刻多大、显没显示（手机上舞台可能正藏在另一个页签后面）；舞台下次自己画的时候会把大小改回去
function glFrame(p, si, fi, w, h, { box, fit = .84, sil = 0, flash = 0 } = {}) {
  const cv = $('gl'), [cx, cy, u] = box ? [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2, fit / Math.max((box[2] - box[0]) / w, (box[3] - box[1]) / h)] : p.fit(si, w, h, fit), s = 2 * u;
  cv.width = w; cv.height = h; gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clearStencil(0); gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  p.paint(si, fi, [cx, cy, s / w, s / h], flash, 1, sil);
  return cv;
}
const reelPet = (p, si, fi, opt, [x, y, w, h] = [0, 0, RW, RH]) => rg.drawImage(glFrame(p, si, fi, w, h, opt), x, y, w, h);
function closeShow() {
  const s = state.show; if (!s) return;
  s.close ? s.close() : s.rec?.stop();   // 连播有自己的收尾（延迟建的录制器、LRU 引脚）；其余玩法直接停
  state.show = null; $('show').hidden = true; $('showui').replaceChildren();
  if (state.mode === 'view') state.player ? render() : glBegin();
}
function openShow(show, title, hint = '') { closeShow(); state.show = show; $('showtitle').textContent = title; $('showtitle').nextElementSibling.textContent = [hint, 'Esc 退出'].filter(Boolean).join(' · '); $('show').hidden = false; $('showui').replaceChildren(); rg.fillStyle = '#070a17'; rg.fillRect(0, 0, RW, RH); return show; }
$('showx').onclick = closeShow; addEventListener('keydown', e => { if (e.key === 'Escape') closeShow(); });

// 猜精灵：随机一只已导入的，待机动画涂成剪影；选项是它和三只编号相近的精灵的名字
const QUIZ_BEST = 'seer-quiz-best';
const quiz = {
  item: null, p: null, si: 0, frame: 0, acc: 0, done: false, ok: false, hint: false, streak: 0, best: +localStorage.getItem(QUIZ_BEST) || 0,
  async next() {
    const pets = myPets().filter(x => petName(x.id)), pool = pets.filter(x => x !== this.item), item = (pool.length ? pool : pets)[Math.random() * (pool.length || pets.length) | 0];
    $('showui').replaceChildren();
    try { await prepare(item); } catch (e) { toast(`${item.id} 解析失败：${e.message}`); return closeShow(); }
    if (state.show !== this) return;
    const p = ensurePlayer(item), name = petName(item.id), near = Object.keys(DATA.pets).filter(id => Math.abs(id - petKey(item.id)) < 400), names = new Set([name]);
    for (let g = 0; names.size < 4 && g < 300; g++) names.add(DATA.pets[near[Math.random() * near.length | 0]][0]);
    Object.assign(this, { item, pins: [item], p, si: Math.max(0, p.seqs.indexOf('standby')), frame: 0, acc: 0, done: false, hint: false });
    $('showui').replaceChildren(...[...names].sort(() => Math.random() - .5).map(n => mk('button', { textContent: n, onclick: e => this.answer(e.target, n === name, name) })), mk('button', { textContent: '提示', title: '看看它的属性', onclick: e => { this.hint = true; e.target.disabled = true; } }));
  },
  answer(btn, ok, name) {
    this.done = true; this.ok = ok; this.streak = ok ? this.streak + 1 : 0;
    if (this.streak > this.best) { this.best = this.streak; try { localStorage.setItem(QUIZ_BEST, this.best); } catch (e) {} }
    for (const b of $('showui').children) { b.disabled = true; if (b.textContent === name) b.className = 'ok'; else if (b === btn) b.className = 'no'; }
    $('showui').append(mk('button', { className: 'pri', textContent: '下一题', onclick: () => this.next() }));
  },
  step(dt) {
    const p = this.p; if (!p) return;
    this.acc += dt * p.fps; if (this.acc >= 1) { this.frame = (this.frame + Math.floor(this.acc)) % p.len(this.si); this.acc %= 1; }
    const type = petInfo(this.item.id)?.type;
    reelBg(type, this.done ? 0 : 1); reelPet(p, this.si, this.frame, { sil: this.done ? 0 : 1 });
    rtext(this.done ? petName(this.item.id) : '猜猜这是谁？', RW / 2, 84, 52, { weight: 800, align: 'center', max: RW - 360 });
    if (this.done) rtext(this.ok ? '答对了' : '答错了', RW / 2, 128, 28, { align: 'center', color: this.ok ? '#7dffb4' : '#ff9a8a' });
    else if (this.hint) rtext('属性：' + (typeName(type) || '未知'), RW / 2, 128, 28, { align: 'center', color: '#cfe0ff' });
    rtext(`连对 ${this.streak}　最高 ${this.best}`, 40, 56, 24, { weight: 500, color: 'rgba(255,255,255,.75)' });
  },
};

// 把玩法画布录成视频：画面取画布，开着背景音乐时声音取音乐的总线（没开就只录画面：带一条没有声音的音轨，有的浏览器会一直等它）
function reelRecorder(name, done) {
  const dest = music.on ? music.init().createMediaStreamDestination() : null, type = ['video/webm', 'video/mp4'].find(t => MediaRecorder.isTypeSupported(t)), chunks = [];
  let stream, failed = false;
  if (dest) music.out.connect(dest);
  const cleanup = () => { dest && music.out.disconnect(dest); try { stream?.getTracks().forEach(t => t.stop()); } catch (e) {} };
  try {
    stream = new MediaStream([...$('reel').captureStream(30).getVideoTracks(), ...(dest ? dest.stream.getAudioTracks() : [])]);
    const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 8e6 });
    rec.ondataavailable = ev => ev.data.size && chunks.push(ev.data);
    rec.onerror = () => { failed = true; };
    rec.onstop = () => { cleanup(); if (!failed && chunks.length) { try { save(new Blob(chunks, { type }), `${name}.${type.includes('mp4') ? 'mp4' : 'webm'}`); } catch (e) {} } done(); };
    rec.start(250);   // 定时交数据，录得很短时也不会一个数据块都拿不到
    return { rec, stop: () => { try { if (rec.state !== 'inactive') { rec.requestData?.(); rec.stop(); } } catch (e) { try { rec.stop(); } catch (e2) {} } } };
  } catch (e) {   // 浏览器不支持或拒绝录制：把接线还原，交回调用方处理，不留半开的连接
    cleanup(); throw e;
  }
}
// 连播：一串精灵挨个放。每一项由 make(p) 给出要放的几段动作（loop 是循环播放的秒数，不写就放一遍）和字幕；换下一只时白光一闪
// 衔接靠「预解析」：放当前这只时就在后台把下一只解析好，切换时没有等待；解析失败的项当场标记跳过、自动接下一只，绝不会把整串卡死。
// 录制从第一只真正上画之后才开始，录到最后一只放完自动停，停后画面回到正常连播。
function startReel(title, list) {
  const valid = i => i >= 0 && i < list.length && !list[i].skip;
  const nextValid = i => { for (let k = i + 1; k < list.length; k++) if (!list[k].skip) return k; return -1; };
  const show = openShow({
    title, list, i: -1, phase: 0, frame: 0, acc: 0, t: 0, flash: 0, rec: null,
    busy: false, closed: false, loading: null, pins: [], gen: 0,
    // 正在被连播占用的项：当前只、下一只（预解析中也保护）、刚过去的一只。交给 library 的 LRU，保证它们不会被回收
    syncPins() {
      const items = [];
      if (this.loading && !items.includes(this.loading.item)) items.push(this.loading.item);
      if (valid(this.i)) items.push(list[this.i].item);
      const pv = nextValid(this.i); if (pv >= 0) items.push(list[pv].item);
      if (valid(this.i - 1)) items.push(list[this.i - 1].item);
      this.pins = items;
    },
    // 解析并构建一个项；失败（资源损坏 / 没有能放的动作）就标记跳过。prefetch 为真表示后台预解析，失败不弹提示。
    // ready 过的项也可能在长连播循环里被 LRU 回收掉 data / player，这里要能重新解析、重新建播放器
    async load(i, prefetch = false) {
      const e = list[i]; if (!e || e.skip || e.loading) return;
      if (e.ready && e.p && e.item.data) return;
      e.loading = true; this.syncPins();
      try {
        await prepare(e.item);
        if (this.closed || state.show !== this) return;
        const p = ensurePlayer(e.item);   // 中途可能被回收过：prepare 已重新解析，这里一定建得出来
        const made = e.make(p);
        made.ph = made.ph.filter(x => x.si >= 0);
        if (!made.ph.length) throw new Error('没有能放的动作');
        Object.assign(e, made, { p, ready: true });
      } catch (err) {
        e.skip = true; e.err = err;
        if (!prefetch && state.show === this) toast(`「${e.title || petName(e.item.id) || e.item.id}」解析失败，已跳过：${err.message}`);
      } finally {
        e.loading = false;
        if (!this.closed && state.show === this) { this.syncPins(); this.prefetch(); }
      }
    },
    // 后台解析下一只，让切换时零等待
    prefetch() {
      const k = nextValid(this.i);
      if (k < 0 || list[k].ready || list[k].loading) return;
      this.loading = list[k]; this.syncPins();
      this.load(k, true).then(() => { if (!this.closed && state.show === this && this.loading === list[k]) { this.loading = null; this.syncPins(); } });
    },
    // 切到第 i 项：先等它（可能正在预解析）就绪，失败就顺着往后找。
    // 自然播完最后一只时 step 传进来的是越界的 length（wrapped），这时录着就停录、没录就回第一只循环；手动 go(0) 是从头重播，不走这里
    async enter(i, gen) {
      if (this.closed || gen !== this.gen) return;
      const wrapped = i >= list.length;
      if (wrapped && this.rec) { this.stopRec(); return; }   // 一整串录完：停录，onstop 里回到正常连播
      i = ((i % list.length) + list.length) % list.length;
      this.busy = true;
      let guard = 0;
      while (!this.closed && gen === this.gen && guard++ <= list.length) {
        const e = list[i];
        this.loading = e.ready || e.loading ? this.loading : e;
        this.syncPins();
        await this.load(i, false);
        if (this.closed || gen !== this.gen) return;
        if (e.ready) {
          const old = this.i;
          Object.assign(this, { i, phase: 0, frame: 0, acc: 0, t: 0, flash: 1, busy: false, loading: null });
          this.syncPins();
          if (old >= 0 && valid(old - 2)) { const p = list[old - 2].p; if (p && p !== e.p) { p.dispose?.(); list[old - 2].p = null; } }   // 早两只的播放器主动释放，数据留给 LRU
          this.prefetch();
          return;
        }
        i = (i + 1) % list.length;
      }
      if (!this.closed && gen === this.gen) { this.busy = false; toast('这些精灵都没有能放的动作'); closeShow(); }
    },
    go(i) { this.gen++; this.enter(i, this.gen); },
    step(dt) {
      if (this.closed) return;
      const e = list[this.i];
      if (!e || this.busy || !e.ready || !e.p || !e.item.data) {   // 当前只在播放中被 LRU 回收：现场重建，期间画加载提示不留黑屏
        if (e && !this.busy && !e.skip && !e.loading && (!e.ready || !e.p || !e.item.data)) this.load(this.i, false);
        this.drawLoading(); this.pumpRec(); return;
      }
      const ph = e.ph[this.phase], n = e.p.len(ph.si);
      this.acc += dt * e.p.fps; this.t += dt; this.flash = Math.max(0, this.flash - dt * 2.4);
      if (this.acc >= 1) {
        this.frame += Math.floor(this.acc); this.acc %= 1;
        if (this.frame >= n) {
          if (ph.loop && this.t < ph.loop) this.frame %= n;
          else if (this.phase + 1 < e.ph.length) { this.phase++; this.frame = 0; this.t = 0; }
          else { this.frame = n - 1; this.enter(this.i + 1, this.gen); }
        }
      }
      this.drawFrame(e);
      this.pumpRec();
    },
    // 每帧都让录制器跟一下：第一只真正上画（忙完、有就绪项）后才建录制器，保证视频开头没有黑屏 / 加载画面
    pumpRec() { if (this.rec?.pending && !this.busy && valid(this.i) && list[this.i].ready) this.beginRec(); },
    drawLoading() {   // 首只还没好、或切换等待中：深色底 + 提示，绝不留黑屏；上一只还在时 step 不会走到这里
      rg.fillStyle = '#070a17'; rg.fillRect(0, 0, RW, RH);
      const t = performance.now() / 600, x = RW / 2, y = RH / 2 - 10;
      rg.strokeStyle = 'rgba(255,255,255,.28)'; rg.lineWidth = 6; rg.beginPath(); rg.arc(x, y, 34, 0, Math.PI * 2); rg.stroke();
      rg.strokeStyle = '#8fb4ff'; rg.beginPath(); rg.arc(x, y, 34, t % (Math.PI * 2), t % (Math.PI * 2) + Math.PI * .7); rg.stroke();
      rtext('准备下一只…', x, y + 84, 26, { weight: 500, color: 'rgba(255,255,255,.8)', align: 'center' });
      rtext(title, 40, 56, 24, { weight: 500, color: 'rgba(255,255,255,.75)' });
      rtext('seer-player · 非官方同人工具', RW - 40, RH - 30, 18, { weight: 400, color: 'rgba(255,255,255,.4)', align: 'right' });
    },
    drawFrame(e) {
      const cur = e.ph[this.phase];
      reelBg(petInfo(e.item.id)?.type); reelPet(e.p, cur.si, Math.min(this.frame, e.p.len(cur.si) - 1), { flash: this.flash * .7 });
      if (this.flash > 0) { rg.fillStyle = `rgba(255,255,255,${this.flash * .8})`; rg.fillRect(0, 0, RW, RH); }
      const band = rg.createLinearGradient(0, 0, 760, 0); band.addColorStop(0, 'rgba(6,9,22,.85)'); band.addColorStop(1, 'rgba(6,9,22,0)'); rg.fillStyle = band; rg.fillRect(0, RH - 190, 760, 150);
      rtext(e.sub || '', 56, RH - 142, 26, { weight: 500, color: 'rgba(255,255,255,.75)', max: 640 }); rtext(e.title || '', 56, RH - 78, 60, { weight: 800, max: 660 });
      rtext(title, 40, 56, 24, { weight: 500, color: 'rgba(255,255,255,.75)' }); rtext(`${this.i + 1} / ${list.length}`, RW - 96, 56, 24, { weight: 500, color: 'rgba(255,255,255,.75)', align: 'right' });
      rtext('seer-player · 非官方同人工具', RW - 40, RH - 30, 18, { weight: 400, color: 'rgba(255,255,255,.4)', align: 'right' });
    },
    record() {   // 从头放一遍并录下来：等第一只真正上画才建录制器，保证视频从第一只完整开始；停止后回到正常连播
      if (this.rec) return this.stopRec();
      this.rec = { pending: true };   // 占位：UI 立刻进入录制状态；真正的 MediaRecorder 在第一帧画出时才建
      this.ui(); this.go(0);
    },
    // 第一只上画后建录制器（录制器一开始就会抓画布流，建早了会把加载画面录进去）
    beginRec() {
      try {
        const handle = reelRecorder(`seer-${title}`, () => { if (this.closed) return; this.rec = null; this.ui(); });
        this.rec = Object.assign(handle, { stopping: false });
      } catch (e) { this.rec = null; this.ui(); toast('录不了视频：' + e.message); }
    },
    stopRec() {
      const r = this.rec; if (!r) return;
      if (r.pending) { this.rec = null; this.ui(); return; }   // 第一帧还没画就停了：什么都没录，直接回到连播
      if (!r.stopping) { r.stopping = true; r.stop(); }
    },
    close() { this.closed = true; this.gen++; this.stopRec(); this.pins = []; },   // LRU 不再受连播保护；rec 走 onstop 自行收尾
    ui() { $('showui').replaceChildren(mk('button', { className: this.rec ? 'no' : 'pri', textContent: this.rec ? '停止并保存' : '录成视频', title: '从第一只开始放一遍，录成一个视频文件；开着背景音乐的话会一起录进去', onclick: () => this.record() }), mk('button', { textContent: '从头播放', onclick: () => this.go(0) })); },
  }, title);
  show.syncPins(); show.ui(); show.enter(0, show.gen);
}
// 左侧当前筛出来的已导入精灵，按编号挨个放：出场，再放第五技能（没有就放威力最高的）
function ultReel() {
  const hit = matcher($('q').value.trim()), pets = myPets().filter(x => hit(x.id) && (!filt.type || typeHas(x.id, filt.type)) && (!filt.cat || catHas(x.id, filt.cat)) && (!filt.fav || favs.has(keyOf(x))));
  if (!pets.length) return toast('左侧没有筛出已导入的精灵。先导入几只，或者清空搜索和筛选');
  startReel('大招连播', pets.sort((a, b) => petKey(a.id) - petKey(b.id) || a.id - b.id).slice(0, 30).map(item => ({ item, make: p => {
    const sk = buildSkills(p, item.id), u = sk.find(x => x.hidden) || sk.slice().sort((a, b) => b.power - a.power)[0];
    return { ph: [{ si: p.seqs.indexOf('appear') }, { si: u ? u.seq : p.seqs.indexOf('sa') }], title: u?.name || petName(item.id) || item.id, sub: u ? petName(item.id) || item.id : '' };
  } })));
}
const curPet = () => { const x = state.mode === 'battle' ? battle.sides[battle.active]?.item : state.cur; return x?.kind === 'pet' ? x : null; };
// 当前精灵的进化线和皮肤里已导入的那些：出场，再待机一会儿
function evoReel() {
  const x = curPet(); if (!x) return toast('先在预览里选一只精灵');
  const base = String(petKey(x.id)), chain = evoChain(base), ids = [...chain, ...(SKINS_OF[base] || [])], items = ids.map(id => library.get('pet:' + id)).filter(Boolean);
  if (items.length < 2) return toast(`「${petName(base) || base}」的进化线和皮肤里，已导入的不到两只。预览时顶上列着它的进化和皮肤，点一下可以去下载`);
  startReel(`${petName(base) || base} · 进化与皮肤`, items.map(item => ({ item, make: p => {
    const k = chain.indexOf(String(item.id));
    return { ph: [{ si: p.seqs.indexOf('appear') }, { si: p.seqs.indexOf('standby'), loop: 1.8 }], title: petName(item.id) || item.id, sub: k > 0 ? `进化 · Lv.${DATA.evo[chain[k - 1]][1]}` : k === 0 ? chain.length > 1 ? '初始形态' : '原版' : '皮肤' };
  } })));
}
// 动作并排对比：当前精灵和另一只（对比视图里选过的那只，没有就取最近看过的），同一个动作从第 0 帧一起放；短的那只停在最后一帧等长的放完
async function pairShow() {
  const a = curPet(), others = myPets().filter(x => x !== a), b = a && ([state.cmp, ...viewed.map(k => library.get(k))].find(x => x && others.includes(x)) || others[0]);
  if (!a || !b) return toast('要有两只已导入的精灵：先在预览里选一只，另一只取「对比」视图里选过的，或者最近看过的');
  const show = openShow({ pins: [a, b], name: '', frame: 0, acc: 0, playing: true,
    max() { return Math.max(...this.ps.map(p => p.len(p.seqs.indexOf(this.name)))); },
    step(dt) {
      if (!this.ps) return;
      const n = this.max(); if (this.playing) { this.acc += dt * this.ps[0].fps; if (this.acc >= 1) { this.frame = (this.frame + Math.floor(this.acc)) % n; this.acc %= 1; } }
      rg.fillStyle = '#070a17'; rg.fillRect(0, 0, RW, RH);
      [a, b].forEach((x, i) => {
        const p = this.ps[i], si = p.seqs.indexOf(this.name), len = p.len(si), ox = i * RW / 2, col = TYPE_COLOR[(DATA.types[petInfo(x.id)?.type] || [])[1]] || '#5b8cff';
        const g = rg.createRadialGradient(ox + RW / 4, RH * .52, 0, ox + RW / 4, RH * .52, 420); g.addColorStop(0, col + '55'); g.addColorStop(1, col + '00'); rg.fillStyle = g; rg.fillRect(ox, 0, RW / 2, RH);
        reelPet(p, si, Math.min(this.frame, len - 1), {}, [ox, 90, RW / 2, RH - 170]);
        rtext(petName(x.id) || x.id, ox + RW / 4, 64, 36, { weight: 800, align: 'center', max: RW / 2 - 60 });
        rtext(`${Math.min(this.frame, len - 1) + 1} / ${len} 帧` + (this.frame >= len ? '（已放完）' : ''), ox + RW / 4, RH - 44, 22, { weight: 500, align: 'center', color: this.frame >= len ? '#ffb86b' : 'rgba(255,255,255,.75)' });
      });
      rg.fillStyle = 'rgba(255,255,255,.14)'; rg.fillRect(RW / 2 - 1, 30, 2, RH - 60);
    },
    ui() {
      const jump = d => { this.playing = false; this.frame = (this.frame + d + this.max()) % this.max(); this.ui(); };
      $('showui').replaceChildren(...this.names.map(n => mk('button', { className: n === this.name ? 'pri' : '', textContent: SEQ[n] || n, onclick: () => { Object.assign(this, { name: n, frame: 0, acc: 0 }); this.ui(); } })),
        mk('button', { textContent: '‹ 上一帧', onclick: () => jump(-1) }), mk('button', { textContent: this.playing ? '暂停' : '播放', onclick: () => { this.playing = !this.playing; this.ui(); } }), mk('button', { textContent: '下一帧 ›', onclick: () => jump(1) }));
    },
  }, '动作并排对比');
  try { for (const x of [a, b]) await prepare(x); } catch (e) { toast(`解析失败：${e.message}`); return closeShow(); }
  if (state.show !== show) return;
  show.ps = [a, b].map(ensurePlayer); show.names = Object.keys(SEQ).filter(n => show.ps.every(p => p.seqs.includes(n)));
  if (!show.names.length) { toast('这两只精灵没有同名的动作'); return closeShow(); }
  show.name = show.names[0]; show.ui();
}
// 合影相机：摄像头画面做背景，当前精灵叠在上面。拖动换位置，双指或滚轮缩放，可以拍照、录视频。
// 没有做空间定位，精灵是跟着屏幕走的；画布的尺寸跟摄像头画面一致（手机竖着拿就是竖的）
async function arShow() {
  const x = curPet(); if (!x) return toast('先在预览里选一只精灵');
  if (!navigator.mediaDevices?.getUserMedia) return toast('这个浏览器拿不到摄像头（要用 https 打开，或者在本机打开）');
  const cvs = $('reel'), video = document.createElement('video'); video.muted = true; video.playsInline = true;
  const show = openShow({ pins: [x], rec: null, front: false, flip: false, name: 'standby', frame: 0, acc: 0, cx: .5, cy: .6, size: .6,
    async cam() {   // 开（或切换）摄像头
      this.stream?.getTracks().forEach(t => t.stop());
      this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: this.front ? 'user' : 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      if (state.show !== this) return this.close();
      video.srcObject = this.stream; await video.play();
    },
    close() { this.stream?.getTracks().forEach(t => t.stop()); cvs.width = RW; cvs.height = RH; cvs.onpointerdown = cvs.onpointermove = cvs.onpointerup = cvs.onpointercancel = cvs.onwheel = null; },
    step(dt) {
      const p = this.p, W = video.videoWidth, H = video.videoHeight; if (!p || !W) return;
      if (cvs.width !== W || cvs.height !== H) { cvs.width = W; cvs.height = H; }
      const si = p.seqs.indexOf(this.name), n = p.len(si);
      this.acc += dt * p.fps; if (this.acc >= 1) { this.frame += Math.floor(this.acc); this.acc %= 1; if (this.frame >= n) { this.frame %= n; if (this.name !== 'standby') { this.name = 'standby'; this.frame = 0; this.ui(); } } }
      rg.save(); if (this.front) { rg.translate(W, 0); rg.scale(-1, 1); } rg.drawImage(video, 0, 0, W, H); rg.restore();   // 前置摄像头按镜子的方向显示
      // 待机动作的包围盒按 size 铺在 (cx, cy) 处；据此反推整张画面对应的范围，技能特效超出精灵本身也画得全
      const [x0, y0, x1, y1] = this.box, u = Math.max(x1 - x0, y1 - y0) / (this.size * Math.min(W, H)), px = this.flip ? W - this.cx * W : this.cx * W, left = (x0 + x1) / 2 - px * u, top = (y0 + y1) / 2 + this.cy * H * u;
      const src = glFrame(p, si, Math.min(this.frame, n - 1), W, H, { box: [left, top - H * u, left + W * u, top], fit: 1 });
      rg.save(); if (this.flip) { rg.translate(W, 0); rg.scale(-1, 1); } rg.drawImage(src, 0, 0, W, H); rg.restore();
    },
    ui() {
      const acts = Object.keys(SEQ).filter(n => n !== 'standby' && this.p?.seqs.includes(n));
      $('showui').replaceChildren(
        mk('button', { className: 'pri', textContent: '拍照', onclick: () => cvs.toBlob(b => save(b, `seer-ar-${x.id}.png`)) }),
        mk('button', { className: this.rec ? 'no' : '', textContent: this.rec ? '停止并保存' : '录视频', onclick: () => { if (this.rec) return this.rec.stop(); this.rec = reelRecorder(`seer-ar-${x.id}`, () => { this.rec = null; this.ui(); }); this.ui(); } }),
        ...acts.map(n => mk('button', { textContent: SEQ[n], title: '放一遍这个动作', onclick: () => Object.assign(this, { name: n, frame: 0, acc: 0 }) })),
        mk('button', { textContent: '翻转', onclick: () => this.flip = !this.flip }),
        mk('button', { textContent: this.front ? '后置摄像头' : '前置摄像头', onclick: async () => { this.front = !this.front; this.ui(); try { await this.cam(); } catch (e) { toast('切换摄像头失败：' + e.message); } } }));
    },
  }, '合影相机', '拖动精灵换位置，双指捏合或滚轮缩放');
  try { await show.cam(); await prepare(x); } catch (e) { toast(e.name === 'NotAllowedError' ? '没有拿到摄像头权限。在地址栏左边的网站设置里允许摄像头，再试一次' : `打不开摄像头：${e.message}`); return state.show === show && closeShow(); }
  if (state.show !== show) return;
  show.p = ensurePlayer(x); show.box = show.p.box(Math.max(0, show.p.seqs.indexOf('standby'))); if (!show.p.seqs.includes('standby')) show.name = show.p.seqs[0];
  show.ui();
  // 手势：一根手指拖动，两根手指缩放。屏幕坐标先换算成画布里的比例（画布是等比缩在舞台里的）
  const pts = new Map(), at = e => { const r = cvs.getBoundingClientRect(), k = Math.min(r.width / cvs.width, r.height / cvs.height); return [(e.clientX - r.left - (r.width - cvs.width * k) / 2) / (cvs.width * k), (e.clientY - r.top - (r.height - cvs.height * k) / 2) / (cvs.height * k)]; };
  const zoom = f => show.size = Math.min(3, Math.max(.12, show.size * f)), gap = () => { const [a, b] = [...pts.values()]; return Math.hypot(a[0] - b[0], a[1] - b[1]); };
  cvs.onpointerdown = e => { cvs.setPointerCapture(e.pointerId); pts.set(e.pointerId, at(e)); };
  cvs.onpointermove = e => {
    if (!pts.has(e.pointerId)) return;
    const was = pts.get(e.pointerId), now = at(e), d0 = pts.size === 2 ? gap() : 0; pts.set(e.pointerId, now);
    if (pts.size === 1) { show.cx = Math.min(1, Math.max(0, show.cx + now[0] - was[0])); show.cy = Math.min(1.2, Math.max(0, show.cy + now[1] - was[1])); }
    else if (d0 > 0) zoom(gap() / d0);
  };
  cvs.onpointerup = cvs.onpointercancel = e => pts.delete(e.pointerId);
  cvs.onwheel = e => { e.preventDefault(); zoom(e.deltaY < 0 ? 1.08 : 1 / 1.08); };
}
// 桌面宠物：把当前精灵放进一个置顶的画中画窗口里待机，点它一下换个动作（受击或出场）。只有 Chrome / Edge 有这种窗口。
// 每一帧第一次用到时才借舞台的 WebGL 画布画出来、存成小图，之后直接贴；一开始就全画好要卡上好几秒。
// 窗口有自己的刷新节奏，主页面切到后台也照常动
let deskItem = null;   // 窗口开着时不让缓存回收这只
async function deskPet() {
  const x = curPet(); if (!x) return toast('先在预览里选一只精灵');
  if (!window.documentPictureInPicture) return toast('桌面宠物要用 Chrome 或 Edge（116 以上）的画中画窗口，这个浏览器没有');
  const win = await documentPictureInPicture.requestWindow({ width: 260, height: 290 }), S = 320;   // 要在点击后马上开窗口，晚了浏览器不让
  try { await prepare(x); } catch (e) { win.close(); return toast(`解析失败：${e.message}`); }
  const p = ensurePlayer(x), names = ['standby', 'hited', 'appear'].filter(n => p.seqs.includes(n));
  if (!names.length) { win.close(); return toast('这只精灵没有待机动作'); }
  const box = p.box(p.seqs.indexOf(names[0])), cache = new Map();
  const frameOf = (name, fi) => {
    const key = name + ':' + fi; if (cache.has(key)) return cache.get(key);
    const c = Object.assign(document.createElement('canvas'), { width: S, height: S }); c.getContext('2d').drawImage(glFrame(p, p.seqs.indexOf(name), fi, S, S, { box, fit: .9 }), 0, 0);
    if (!state.show && state.mode === 'view') state.player ? render() : glBegin();   // 借用了舞台画布，画完还原（对战和玩法每帧都会自己重画）
    cache.set(key, c); return c;
  };
  const cols = (DATA.types[petInfo(x.id)?.type] || []).slice(1).map(k => TYPE_COLOR[k]).filter(Boolean), d = win.document;
  d.title = petName(x.id) || String(x.id);
  d.body.style.cssText = `margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;overflow:hidden;cursor:pointer;user-select:none;color:#fff;font:600 13px ${FONT};background:radial-gradient(circle at 50% 46%, ${cols[0] || '#5b8cff'}66, #070a17 72%)`;
  const cv = d.body.appendChild(Object.assign(d.createElement('canvas'), { width: S, height: S, title: '点一下换个动作' })), g = cv.getContext('2d'); cv.style.cssText = 'width:min(100vw,calc(100vh - 26px));aspect-ratio:1';
  d.body.appendChild(Object.assign(d.createElement('div'), { textContent: d.title })).style.cssText = 'height:26px;opacity:.8';
  let name = names[0], frame = 0, acc = 1, last = performance.now();
  deskItem = x; win.addEventListener('pagehide', () => { if (deskItem === x) deskItem = null; });
  d.body.onclick = () => { const rest = names.slice(1); if (rest.length) { name = rest[Math.random() * rest.length | 0]; frame = 0; acc = 1; } };
  win.requestAnimationFrame(function loop(now) {
    if (win.closed || x.player !== p) return;   // 窗口关了，或者这只被移除了
    const len = n => p.len(p.seqs.indexOf(n));
    if (acc >= 1) { if (frame >= len(name)) { name = names[0]; frame %= len(name); } g.clearRect(0, 0, S, S); g.drawImage(frameOf(name, frame), 0, 0); frame += Math.floor(acc); acc %= 1; }
    acc += Math.min(.1, (now - last) / 1000) * p.fps; last = now;
    win.requestAnimationFrame(loop);
  });
}
$('funbtn').nextElementSibling.onclick = e => {
  const k = e.target.closest('button')?.dataset.k;
  if (k === 'ult') ultReel(); else if (k === 'evo') evoReel(); else if (k === 'pair') pairShow(); else if (k === 'ar') arShow(); else if (k === 'desk') deskPet();
  else if (k === 'quiz') { if (!myPets().some(x => petName(x.id))) return toast('先导入几只精灵，才有得猜'); Object.assign(openShow(quiz, '猜精灵'), { streak: 0, item: null, p: null }).next(); }
};
