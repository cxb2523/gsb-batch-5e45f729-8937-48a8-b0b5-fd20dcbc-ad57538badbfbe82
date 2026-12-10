// 预览的其他视图：海报、资料卡、对比
/* ---------- 预览的其他视图：海报（名称 + 外观）和资料卡（外观 + 种族值 + 技能，配过性格和学习力的还有能力值）。
   都画在一张 1080×1440 的画布上，所以能原样保存成图片 ---------- */
const PW = 1600, PH = 900, FONT = '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
// 横版构图：精灵放大压在右侧并出血，左侧是斜切的名称色带；背景是按属性取色的星云、星点和光带。
// 海报只放名称，资料卡在左侧再排上种族值和技能
const TID = Object.fromEntries(Object.entries(DATA.types).filter(([, v]) => v.length === 2).map(([id, v]) => [v[1], id]));   // 单属性的名字 → 属性编号
function drawPoster(view, x, art, other) {
  const c = $('poster'), g = c.getContext('2d'); c.width = PW; c.height = PH;
  const pet = x.kind === 'pet', info = pet && petInfo(x.id), sk = pet && DATA.skins[x.id], name = pet && petName(x.id) || String(x.id), card = view === 'card';
  const tkeys = (DATA.types[info?.type] || []).slice(1), tnames = (typeName(info?.type) || '').split(' ').filter(Boolean), cols = tkeys.map(k => TYPE_COLOR[k]).filter(Boolean);
  const c1 = cols[0] || '#5b8cff', c2 = cols[1] || c1;
  let seed = (+x.id || 7) * 2654435761 >>> 0; const rnd = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };   // 同一只精灵每次画出来一样
  const text = (t, px, y, { size = 32, weight = 500, color = '#fff', align = 'left', max = 0, italic = false, space = 0 } = {}) => {   // max：超宽时缩小字号
    do g.font = `${italic ? 'italic ' : ''}${weight} ${size}px ${FONT}`; while (max && g.measureText(t).width > max && (size -= 2) > 12);
    g.letterSpacing = space + 'px'; g.fillStyle = color; g.textAlign = align; g.fillText(t, px, y); const w = g.measureText(t).width; g.letterSpacing = '0px'; return w;
  };
  const pill = (t, px, y, color, h = 44, size = 24, stroke = '') => { g.font = `600 ${size}px ${FONT}`; const w = g.measureText(t).width + h * .9; g.beginPath(); g.roundRect(px, y, w, h, h / 2); if (stroke) { g.strokeStyle = stroke; g.lineWidth = 2; g.stroke(); } else { g.fillStyle = color; g.fill(); } g.fillStyle = '#fff'; g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillText(t, px + h * .45, y + h / 2 + 1); g.textBaseline = 'alphabetic'; return w; };
  const types = (px, y, h, size) => { tnames.forEach((t, i) => px += pill(t, px, y, TYPE_COLOR[tkeys[i]] || '#5b6a8a', h, size) + 10); return px; };
  const blob = (bx, by, r, col, a) => { const rg = g.createRadialGradient(bx, by, 0, bx, by, r); rg.addColorStop(0, col + a); rg.addColorStop(1, col + '00'); g.fillStyle = rg; g.fillRect(0, 0, PW, PH); };
  if (view === 'compare') {   // 对比：左右各一只，中间逐项比种族值，下面是属性互相克制的倍率
    const b = other?.x, bi = b && petInfo(b.id), bkeys = (DATA.types[bi?.type] || []).slice(1), bnames = (typeName(bi?.type) || '').split(' ').filter(Boolean), d1 = TYPE_COLOR[bkeys[0]] || '#ef5a52', bname = b ? petName(b.id) || String(b.id) : '';
    g.fillStyle = '#070a17'; g.fillRect(0, 0, PW, PH); blob(330, 440, 640, c1, '5c'); if (b) blob(1270, 440, 640, d1, '5c');
    g.save(); g.globalCompositeOperation = 'lighter'; for (let i = 0; i < 150; i++) { const sx = rnd() * PW, sy = rnd() * PH, r = .5 + rnd() * rnd() * 2.4; g.globalAlpha = .15 + rnd() * .6; g.fillStyle = '#fff'; g.beginPath(); g.arc(sx, sy, r, 0, 7); g.fill(); } g.restore(); g.globalAlpha = 1;
    g.drawImage(art, 20, 170, 620, 620);
    if (b) { g.save(); g.translate(1580, 170); g.scale(-1, 1); g.drawImage(other.art, 0, 0, 620, 620); g.restore(); }   // 右边那只翻过来，面对面
    const top = g.createLinearGradient(0, 0, 0, 190); top.addColorStop(0, '#070a17e6'); top.addColorStop(1, '#070a1700'); g.fillStyle = top; g.fillRect(0, 0, PW, 190);
    g.shadowColor = 'rgba(0,0,0,.6)'; g.shadowBlur = 14;
    text(name, 64, 100, { size: 54, weight: 800, max: 600 }); if (b) text(bname, PW - 64, 100, { size: 54, weight: 800, max: 600, align: 'right' });
    g.shadowBlur = 0; g.shadowColor = 'transparent';
    types(64, 122, 40, 22);
    if (b) { let px = PW - 64; g.font = `600 22px ${FONT}`; for (let i = bnames.length - 1; i >= 0; i--) { const w = g.measureText(bnames[i]).width + 36; pill(bnames[i], px - w, 122, TYPE_COLOR[bkeys[i]] || '#5b6a8a', 40, 22); px -= w + 10; } }
    text('VS', PW / 2, 112, { size: 60, weight: 900, italic: true, align: 'center', color: 'rgba(255,255,255,.9)' });
    g.fillStyle = 'rgba(6,9,22,.74)'; g.beginPath(); g.roundRect(540, 176, 520, 640, 26); g.fill(); g.strokeStyle = 'rgba(255,255,255,.12)'; g.lineWidth = 2; g.stroke();
    if (!b) { text('再导入一只精灵，', PW / 2, 470, { size: 26, align: 'center', color: 'rgba(255,255,255,.65)' }); text('或在左侧列表点一只作为对比对象', PW / 2, 510, { size: 26, align: 'center', color: 'rgba(255,255,255,.65)' }); return; }
    [['体力', 'hp'], ['攻击', 'atk'], ['防御', 'def'], ['特攻', 'spa'], ['特防', 'spd'], ['速度', 'spe'], ['总和', 'total']].forEach(([k, key], i) => {
      const va = statOf(x.id, key), vb = statOf(b.id, key), y = 250 + i * 62 + (key === 'total' ? 12 : 0), ref = key === 'total' ? 800 : 180, hi = 'rgba(255,255,255,1)', lo = 'rgba(255,255,255,.5)';
      if (key === 'total') { g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(580, y - 42, 440, 2); }
      text(k, PW / 2, y, { size: 24, align: 'center', color: 'rgba(255,255,255,.62)' });
      text(va < 0 ? '—' : String(va), 748, y + 2, { size: 30, weight: va >= vb ? 800 : 500, align: 'right', color: va >= vb ? hi : lo });
      text(vb < 0 ? '—' : String(vb), 852, y + 2, { size: 30, weight: vb >= va ? 800 : 500, color: vb >= va ? hi : lo });
      const wa = Math.max(0, Math.min(1, va / ref)) * 92, wb = Math.max(0, Math.min(1, vb / ref)) * 92;
      g.fillStyle = 'rgba(255,255,255,.1)'; g.beginPath(); g.roundRect(580, y - 18, 92, 12, 6); g.roundRect(928, y - 18, 92, 12, 6); g.fill();
      g.globalAlpha = va >= vb ? 1 : .55; g.fillStyle = c1; g.beginPath(); g.roundRect(672 - wa, y - 18, wa, 12, 6); g.fill();
      g.globalAlpha = vb >= va ? 1 : .55; g.fillStyle = d1; g.beginPath(); g.roundRect(928, y - 18, wb, 12, 6); g.fill(); g.globalAlpha = 1;
    });
    // 属性克制：各自的属性打对方是几倍
    const mul = (keys, names, target) => keys.length && target ? names.map((n, i) => `${n} ×${effect(TID[keys[i]], target)}`).join('　') : '没有属性数据';
    g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(580, 706, 440, 2);
    text('属性克制', PW / 2, 742, { size: 22, align: 'center', color: 'rgba(255,255,255,.62)' });
    text('左打右　' + mul(tkeys, tnames, bi?.type), PW / 2, 774, { size: 22, align: 'center', max: 460 });
    text('右打左　' + mul(bkeys, bnames, info?.type), PW / 2, 804, { size: 22, align: 'center', max: 460 });
    text('seer-player · 非官方同人工具', PW - 64, PH - 40, { size: 20, color: 'rgba(255,255,255,.4)', align: 'right', space: 1 });
    return;
  }
  const ax = card ? 1140 : 1070, ay = 455, as = card ? 900 : 1000;   // 精灵的中心和边长

  // 背景：深色底 + 属性色星云 + 星点 + 斜向光带 + 精灵身后的光环
  const base = g.createLinearGradient(0, 0, PW, PH); base.addColorStop(0, '#060916'); base.addColorStop(.6, '#0b1024'); base.addColorStop(1, '#141033'); g.fillStyle = base; g.fillRect(0, 0, PW, PH);
  blob(ax + 20, ay - 10, 640, c1, '66'); blob(ax + 360, 90, 460, c2, '4d'); blob(ax - 300, 800, 480, c2, '33'); blob(220, 880, 460, c1, '1f');
  const vig = g.createRadialGradient(ax, ay, 420, ax, ay, 1150); vig.addColorStop(0, '#04061000'); vig.addColorStop(1, '#040610cc'); g.fillStyle = vig; g.fillRect(0, 0, PW, PH);   // 四周压暗，光集中在精灵身后
  g.save(); g.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 6; i++) {   // 斜向光带
    const lx = 520 + rnd() * 1200, w = 6 + rnd() * 46, lg = g.createLinearGradient(lx, 0, lx - 330, PH); lg.addColorStop(0, '#ffffff00'); lg.addColorStop(.5, (i % 2 ? c1 : c2) + '1a'); lg.addColorStop(1, '#ffffff00');
    g.fillStyle = lg; g.beginPath(); g.moveTo(lx, 0); g.lineTo(lx + w, 0); g.lineTo(lx + w - 330, PH); g.lineTo(lx - 330, PH); g.fill();
  }
  for (let i = 0; i < 190; i++) { const sx = rnd() * PW, sy = rnd() * PH, r = .5 + rnd() * rnd() * 2.6; g.globalAlpha = .15 + rnd() * .7; g.fillStyle = rnd() < .3 ? c1 : '#fff'; g.beginPath(); g.arc(sx, sy, r, 0, 7); g.fill(); }
  g.restore(); g.globalAlpha = 1;
  g.lineWidth = 2; [[360, .1, []], [455, .07, [4, 14]], [560, .05, []]].forEach(([r, a, dash]) => { g.setLineDash(dash); g.strokeStyle = `rgba(255,255,255,${a})`; g.beginPath(); g.arc(ax, ay, r, 0, 7); g.stroke(); }); g.setLineDash([]);
  g.lineWidth = 5; g.strokeStyle = c1 + '99'; g.beginPath(); g.arc(ax, ay, 455, -1.2, -.55); g.stroke(); g.strokeStyle = c2 + '99'; g.beginPath(); g.arc(ax, ay, 455, 2, 2.5); g.stroke();
  // 精灵：身后垫一层放大的淡影，再画本体
  g.save(); g.globalAlpha = .06; g.globalCompositeOperation = 'lighter'; g.drawImage(art, ax - as * .8 - 90, ay - as * .8 + 20, as * 1.6, as * 1.6); g.restore();
  g.drawImage(art, ax - as / 2, ay - as / 2, as, as);
  // 左侧压暗，文字才看得清
  const shade = g.createLinearGradient(0, 0, card ? 900 : 780, 0); shade.addColorStop(0, '#060916f2'); shade.addColorStop(.62, '#060916b3'); shade.addColorStop(1, '#06091600'); g.fillStyle = shade; g.fillRect(0, 0, PW, PH);

  const L = 96, kind = sk ? '皮肤' : pet ? '精灵' : '装扮', sub = sk ? `原精灵 · ${DATA.pets[sk[1]]?.[0] || sk[1]}` : '';
  const tag = y => { let px = L; px += pill(kind, px, y, '', 40, 22, 'rgba(255,255,255,.55)') + 16; text('No.' + x.id, px, y + 29, { size: 26, color: 'rgba(255,255,255,.6)', space: 2 }); };
  if (!card) {
    text(String(x.id), 40, 430, { size: 330, weight: 900, italic: true, color: 'rgba(255,255,255,.045)', max: 760 });   // 大号编号做底纹
    tag(404);
    // 名称色带：从左边缘伸出来、右端斜切并淡出
    const by = 492, bh = 150, band = g.createLinearGradient(0, 0, 900, 0); band.addColorStop(0, c1 + 'f2'); band.addColorStop(.55, c2 + 'a6'); band.addColorStop(1, c2 + '00');
    g.fillStyle = band; g.beginPath(); g.moveTo(0, by); g.lineTo(900, by); g.lineTo(840, by + bh); g.lineTo(0, by + bh); g.fill();
    const hi = g.createLinearGradient(0, 0, 760, 0); hi.addColorStop(0, '#ffffffcc'); hi.addColorStop(1, '#ffffff00'); g.fillStyle = hi; g.fillRect(0, by, 760, 3);
    g.fillStyle = 'rgba(0,0,0,.22)'; g.fillRect(0, by + bh - 34, 760, 34);
    g.shadowColor = 'rgba(0,0,0,.55)'; g.shadowBlur = 18; g.shadowOffsetY = 4; text(name, L, by + 92, { size: 88, weight: 800, max: 700, space: 2 }); g.shadowBlur = g.shadowOffsetY = 0; g.shadowColor = 'transparent';
    text(sub || (info ? `种族值总和 ${info.hp + info.atk + info.def + info.spa + info.spd + info.spe}` : ''), L, by + bh - 9, { size: 22, color: 'rgba(255,255,255,.82)', space: 1 });
    types(L, by + bh + 26, 46, 25);
  } else {
    tag(70);
    g.shadowColor = 'rgba(0,0,0,.55)'; g.shadowBlur = 16; text(name, L, 196, { size: 76, weight: 800, max: 640, space: 1 }); g.shadowBlur = 0; g.shadowColor = 'transparent';
    const bar = g.createLinearGradient(L, 0, L + 220, 0); bar.addColorStop(0, c1); bar.addColorStop(1, c2 + '00'); g.fillStyle = bar; g.fillRect(L, 218, 220, 5);
    let px = types(L, 244, 44, 24); if (pet) for (const t of petMarks(x.id)) px += pill(t, px, 244, '', 44, 23, 'rgba(255,255,255,.4)') + 10;   // 属性后面接性别和分类
    if (sub && px < L + 500) text(sub, px + 8, 274, { size: 24, color: 'rgba(255,255,255,.7)', max: L + 636 - px - 8 });
    const panel = (y, h, title, right = '') => { g.fillStyle = 'rgba(8,12,26,.62)'; g.beginPath(); g.roundRect(L - 24, y, 660, h, 22); g.fill(); g.strokeStyle = 'rgba(255,255,255,.12)'; g.lineWidth = 2; g.stroke(); g.fillStyle = c1; g.fillRect(L, y + 30, 5, 24); text(title, L + 18, y + 52, { size: 26, weight: 700 }); if (right) text(right, L + 612, y + 52, { size: 24, weight: 600, color: 'rgba(255,255,255,.75)', align: 'right' }); };
    // 种族值：两列三行
    const stats = info ? [['体力', info.hp], ['攻击', info.atk], ['防御', info.def], ['特攻', info.spa], ['特防', info.spd], ['速度', info.spe]] : [];
    // 配过性格和学习力的：条形图缩短，右边写算出来的能力值（受性格影响的两项变色），下面一行小字是这项的学习力
    const build = info && buildOf(x.id), bst = build && calcStats(x.id), nat = build && NATURES[build.n] || [];
    panel(318, 250, build ? '种族值 · 能力值' : '种族值', build ? `${nat[0] || ''}　个体 ${build.iv}` : info ? '总和 ' + stats.reduce((a, v) => a + v[1], 0) : '');
    if (!info) text('没有这只精灵的数据', L + 306, 470, { size: 26, color: 'rgba(255,255,255,.5)', align: 'center' });
    stats.forEach(([k, v], i) => {
      const sx = L + (i % 2) * 316, y = 426 + (i >> 1) * 50, bw = build ? 70 : 150;
      if (build) { text(String(bst[STATK[i]]), sx + 292, y, { size: 27, weight: 800, align: 'right', color: nat[1] === i ? '#ff9a78' : nat[2] === i ? '#7dbcff' : '#fff' }); if (build.ev[i]) text('学习力 ' + build.ev[i], sx + 292, y + 19, { size: 15, align: 'right', color: 'rgba(255,255,255,.55)' }); }
      text(k, sx, y, { size: 25, color: 'rgba(255,255,255,.72)' }); text(String(v), sx + 116, y, { size: 27, weight: 700, align: 'right' });
      g.fillStyle = 'rgba(255,255,255,.13)'; g.beginPath(); g.roundRect(sx + 132, y - 19, bw, 13, 7); g.fill();
      const bg = g.createLinearGradient(sx + 132, 0, sx + 132 + bw, 0); bg.addColorStop(0, c1); bg.addColorStop(1, c2); g.fillStyle = bg; g.beginPath(); g.roundRect(sx + 132, y - 19, Math.max(13, Math.min(1, v / 180) * bw), 13, 7); g.fill();
    });
    // 技能：第五技能在前，再接最后学会的几个，排不下就不排了
    const ms = info ? [...new Set([...info.hidden, ...(info.moves || []).slice().reverse()])].map(id => { const m = moveInfo(id); return m && { name: m.name, fifth: info.hidden.includes(id) }; }).filter(Boolean) : [];
    panel(590, 250, '技能', ms.length ? ms.length + ' 个' : '');
    let tx = L, y = 666;
    for (const m of ms) {
      g.font = `600 23px ${FONT}`; const w = g.measureText(m.name).width + 38;
      if (tx + w > L + 612) { tx = L; y += 54; if (y > 790) break; }
      pill(m.name, tx, y, m.fifth ? '#b8860b' : 'rgba(255,255,255,.14)', 42, 23); tx += w + 9;
    }
    if (!ms.length) text('没有技能数据', L + 306, 740, { size: 26, color: 'rgba(255,255,255,.5)', align: 'center' });
  }
  text('seer-player · 非官方同人工具', PW - 64, PH - 54, { size: 20, color: 'rgba(255,255,255,.4)', align: 'right', space: 1 });
}
// 按当前视图刷新舞台：动画视图什么都不用画；海报和资料卡要先取一张大图
const VIEW_NAME = { poster: '海报', card: '资料卡', compare: '对比' };
async function syncView() {
  const x = state.cur, alt = state.mode === 'view' && state.view !== 'anim' && !!state.player && !!x;
  document.body.classList.toggle('v-alt', alt);
  document.querySelectorAll('#views button').forEach(b => b.classList.toggle('on', b.dataset.v === state.view));
  if (!alt) return;
  try {
    await prepare(x);
    if (state.art?.item !== x || state.art.hue !== state.hue) state.art = { item: x, hue: state.hue, img: snap(x, x.data, 1280, true, state.hue) };   // 大图只留当前这一只的；换了色要重取
    let other = null;
    if (state.view === 'compare') {   // 对比对象：用户点过的那只，没有就取最近看过的另一只
      let b = state.cmp; if (!b || b === x || library.get(keyOf(b)) !== b) b = viewed.map(k => library.get(k)).find(y => y && y !== x && y.kind === 'pet') || [...library.values()].find(y => y !== x && y.kind === 'pet');
      state.cmp = b || null;
      if (b) { await prepare(b); if (state.art2?.item !== b) state.art2 = { item: b, img: snap(b, b.data, 1024, true) }; other = { x: b, art: state.art2.img }; }
    }
    if (state.cur !== x || state.view === 'anim') return;
    drawPoster(state.view, x, state.art.img, other);
    $('pswap').hidden = !(state.view === 'compare' && state.cmp);
    document.querySelector('.pbar span').textContent = state.view === 'compare' ? '对比 · 在左侧列表点一只精灵，换右边的对比对象' : `${VIEW_NAME[state.view]} · ${PW} × ${PH}`;
  } catch (e) { $('info').textContent = `生成失败：${e.message}`; }
}
document.querySelectorAll('#views button').forEach(b => b.onclick = () => { state.view = b.dataset.v; try { localStorage.setItem('seer-view', state.view); } catch (e) {} syncView(); });
$('psave').onclick = () => { const x = state.cur; if (x) $('poster').toBlob(b => save(b, `${(x.kind === 'pet' && petName(x.id) || x.kind).replace(/[\\/:*?"<>|]/g, '')}_${x.id}_${VIEW_NAME[state.view]}.png`)); };
$('pswap').onclick = () => { const a = state.cur, b = state.cmp; if (a && b) { state.cmp = a; open(b); } };
