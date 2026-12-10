// 主循环、快捷键、播放条上的小开关（翻转、换色、背景、参考线、全屏），最后注册离线缓存
let last = performance.now();
requestAnimationFrame(function tick(now) {
  const p = state.player;
  if (state.show) state.show.step(Math.min(.1, (now - last) / 1000));   // 玩法盖着舞台
  else if (state.gallery) {}   // 图鉴盖着舞台，动画和对战都先停着
  else if (state.mode === 'battle') battle.step(Math.min(.1, (now - last) / 1000));
  else if (p && state.playing && !document.body.classList.contains('v-alt')) {   // 海报、资料卡盖住了动画，不用白跑
    state.acc += (now - last) / 1000 * p.fps * state.speed;
    if (state.acc >= 1) { state.frame = (state.frame + Math.floor(state.acc)) % p.len(state.seq); state.acc %= 1; render(); }
  }
  last = now; requestAnimationFrame(tick);
});
const ICON = { play: '<svg viewBox="0 0 16 16"><path d="M4.5 2.5v11l9-5.5z"/></svg>', pause: '<svg viewBox="0 0 16 16"><path d="M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z"/></svg>' };
const setPlaying = v => { state.playing = v; $('play').innerHTML = v ? ICON.pause : ICON.play; };
const syncEmpty = () => document.querySelector('.transport').inert = !state.player;   // 还没有动画时播放条不可用
// 上下键：在左侧已导入的动画之间切换
function stepItem(d) {
  const L = $('list'); let els = [...L.querySelectorAll('.item')].filter(e => e._item), i = els.findIndex(e => e._item === state.cur);
  if (d > 0 && i === els.length - 1 && listMore) { listMore(); els = [...L.querySelectorAll('.item')].filter(e => e._item); }
  const e = els[i < 0 ? 0 : i + d]; if (!e) return;
  link = null; open(e._item); e.scrollIntoView({ block: 'nearest' });
}
setPlaying(true);
$('play').onclick = () => setPlaying(!state.playing);
addEventListener('keydown', e => {
  if (state.show || state.gallery || state.mode === 'battle' || e.target.matches?.('input,select,textarea')) return;
  if (e.code === 'ArrowUp' || e.code === 'ArrowDown') { e.preventDefault(); return stepItem(e.code === 'ArrowDown' ? 1 : -1); }
  const p = state.player; if (!p) return;
  if (e.code === 'Space') { e.preventDefault(); setPlaying(!state.playing); }
  else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
    e.preventDefault(); setPlaying(false);
    const n = p.len(state.seq); state.frame = (state.frame + (e.code === 'ArrowRight' ? 1 : n - 1)) % n; render();
  }
  else if (e.key === '+' || e.key === '=') setZoom(state.zoom * 1.25);
  else if (e.key === '-') setZoom(state.zoom / 1.25);
  else if (e.key === '0') resetZoom();
});
$('frame').oninput = e => { state.frame = +e.target.value; render(); };
$('speed').onclick = e => { const all = [.25, .5, 1, 2]; state.speed = all[(all.indexOf(state.speed) + 1) % all.length]; e.currentTarget.textContent = state.speed + '×'; };
const stepFrame = d => { const p = state.player; if (!p) return; setPlaying(false); const n = p.len(state.seq); state.frame = (state.frame + d + n) % n; render(); };
$('prev').onclick = () => stepFrame(-1); $('next').onclick = () => stepFrame(1);
$('mirror').onchange = e => { state.mirror = e.target.checked; render(); };
// 换色：只作用于预览（连带海报、资料卡和导出），换一只精灵就还原
const setHue = v => { state.hue = v; $('hue').value = v; $('huebtn').classList.toggle('on', !!v); render(); };
$('huebox').onclick = e => e.stopPropagation();   // 拖滑块时别把菜单收起来
$('hue').oninput = e => setHue(+e.target.value); $('hue').onchange = () => syncView(); $('hue0').onclick = () => { setHue(0); syncView(); };
// 背景：默认、棋盘，或者一个纯色（绿幕、白色、自选）。纯色会画进画布里，所以导出的视频和动图也带这个底色；记在 localStorage
const BG_KEY = 'seer-bg';
function setBg(v) {
  state.bg = v; const st = $('stage'), solid = v[0] === '#';
  st.classList.toggle('checker', v === 'checker'); st.classList.toggle('solid', solid); st.style.background = solid ? v : '';
  $('bgbtn').classList.toggle('on', !!v); if (solid) $('bgcolor').value = v;
  try { localStorage.setItem(BG_KEY, v); } catch (e) {}
  if (state.mode === 'view') render();
}
$('bgbox').onclick = e => { const v = e.target.dataset?.bg; if (v != null) setBg(v); else e.stopPropagation(); };   // 点颜色选择器时别把菜单收起来
$('bgcolor').oninput = e => setBg(e.target.value);
try { const v = localStorage.getItem(BG_KEY) || ''; if (v === 'checker' || /^#[0-9a-f]{6}$/i.test(v)) setBg(v); } catch (e) {}
$('guideon').onchange = e => { state.guide = e.target.checked; drawGuide(); };
// 全屏沉浸：藏起侧栏和顶栏，能进浏览器全屏就一起进；退出浏览器全屏时一并还原
function setZen(v) {
  document.body.classList.toggle('zen', v); $('zen').classList.toggle('on', v);
  if (v) document.documentElement.requestFullscreen?.().catch(() => {}); else if (document.fullscreenElement) document.exitFullscreen();
  setTimeout(() => state.mode === 'view' && render(), 60);   // 舞台大小变了，重画一遍
}
$('zen').onclick = () => setZen(!document.body.classList.contains('zen'));
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && document.body.classList.contains('zen')) setZen(false); });
addEventListener('keydown', e => { if (e.target.matches?.('input,select,textarea') || state.show) return; if (e.key === 'f' || e.key === 'F') setZen(!document.body.classList.contains('zen')); else if (e.key === 'Escape' && document.body.classList.contains('zen')) setZen(false); });
addEventListener('resize', () => state.mode === 'view' && render());
// 侧栏宽度：拖右边缘调整，记在 localStorage 里；双击还原
{ const grip = $('grip'), set = w => { document.body.style.setProperty('--side', Math.max(240, Math.min(560, Math.min(innerWidth - 360, w))) + 'px'); dispatchEvent(new Event('resize')); };
  try { const w = +localStorage.getItem('seer-side'); if (w) set(w); } catch (e) {}
  grip.addEventListener('pointerdown', e => { e.preventDefault(); grip.setPointerCapture(e.pointerId); document.body.classList.add('sizing'); });
  grip.addEventListener('pointermove', e => { if (document.body.classList.contains('sizing')) set(e.clientX); });
  const done = () => { if (!document.body.classList.contains('sizing')) return; document.body.classList.remove('sizing'); try { localStorage.setItem('seer-side', parseFloat(document.body.style.getPropertyValue('--side'))); } catch (e) {} };
  grip.addEventListener('pointerup', done); grip.addEventListener('pointercancel', done);
  grip.ondblclick = () => { document.body.style.removeProperty('--side'); try { localStorage.removeItem('seer-side'); } catch (e) {} dispatchEvent(new Event('resize')); };
}
// 可安装：注册离线脚本（只在 https 或本机地址下可用，直接双击打开文件时跳过）；浏览器允许安装时，在「导入」菜单里露出入口
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
{ let ask = null;
  addEventListener('beforeinstallprompt', e => { e.preventDefault(); ask = e; $('install').hidden = false; });
  addEventListener('appinstalled', () => { ask = null; $('install').hidden = true; });
  $('install').onclick = () => { ask?.prompt(); ask = null; $('install').hidden = true; };
}
syncEmpty(); renderList();   // 还没导入任何资源时也要把「可下载」的入口画出来
followLink();
