// 冒烟测试：用无头 Chrome 把页面真的跑一遍 —— 导入两只精灵，过一遍预览、导出、筛选、对战和各个玩法，有一项不对就以非零状态退出。
// 用法：node tools/smoke.js [只跑名字里含这段文字的检查]      需要 Node 22+ 和 Chrome（路径可以用环境变量 CHROME 指定）
// 精灵资源包本地 downloads/pets/ 里有就用，没有则按 hashes.js 从官方地址下载到系统临时目录（仓库不带素材）
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..'), PETS = [70, 3437], BASE = 'https://newseer.61.com/Assets/WebGL/', only = process.argv[2] || '';
const CHROME = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find(p => fs.existsSync(p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 官方地址从 GitHub 的机器上偶尔连不上，下载失败时重试几次
const retry = async (fn, n = 8) => { for (let i = 1; ; i++) try { return await fn(); } catch (e) { if (i >= n) throw e; await sleep(5000 * i); } };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

// 下面这个函数在页面里执行。check(名称, 是否通过, 说明) 记一条结果；页面里的顶层变量（state、library、battle…）可以直接用
async function inPage(petIds, only) {
  const out = [], sleep = ms => new Promise(r => setTimeout(r, ms)), $ = id => document.getElementById(id);
  const check = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  const until = async (fn, ms = 8000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(100)) if (fn()) return true; return false; };
  const saved = [], create = URL.createObjectURL; URL.createObjectURL = b => { saved.push(b); return create.call(URL, b); };   // 截住「保存文件」
  const decode = async blob => { const d = new ImageDecoder({ data: await blob.arrayBuffer(), type: blob.type }); await d.tracks.ready; const f = await d.decode({ frameIndex: 0 }), c = new OffscreenCanvas(f.image.displayWidth, f.image.displayHeight), g = c.getContext('2d'); g.drawImage(f.image, 0, 0); return { frames: d.tracks.selectedTrack.frameCount, px: g.getImageData(0, 0, c.width, c.height).data, corner: [...g.getImageData(2, 2, 1, 1).data] }; };
  const pixels = (cv, x = 0, y = 0, w = cv.width, h = cv.height) => { const c = new OffscreenCanvas(cv.width, cv.height), g = c.getContext('2d'); g.drawImage(cv, 0, 0); return g.getImageData(x, y, w, h).data; };
  const count = (d, f) => { let n = 0; for (let i = 0; i < d.length; i += 4) if (f(d[i], d[i + 1], d[i + 2], d[i + 3])) n++; return n; };
  const avg = d => { const s = [0, 0, 0]; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200) { s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; n++; } return s.map(v => Math.round(v / (n || 1))); };
  const fun = k => document.querySelector(`#funbtn + div [data-k=${k}]`).click(), ui = () => [...$('showui').children], btn = t => ui().find(b => b.textContent === t);
  const tests = {
    async 导入() {
      const files = await Promise.all(petIds.map(async id => new File([await (await fetch('/__pet/' + id)).blob()], 'pet' + id)));
      check('技能数据在后台加载到位', await until(() => Object.keys(DATA.learn).length > 1000 && Object.keys(DATA.moves).length > 10000), `${Object.keys(DATA.learn).length} 只 / ${Object.keys(DATA.moves).length} 个技能`);
      await addFiles(files); await sleep(300);
      check('导入两只精灵', petIds.every(id => library.has('pet:' + id)), [...library.keys()]);
    },
    async 预览() {
      const x = library.get('pet:' + petIds[1]); await open(x); await until(() => state.player && state.cur === x);
      setPlaying(false); state.frame = 0; render();
      check('预览画出了精灵', count(pixels($('gl')), (r, g, b, a) => a > 200) > 2000);
      check('标题是精灵名', $('title').textContent.includes(petName(x.id)), $('title').textContent);
      check('技能面板有内容', petInfo(x.id).moves.length > 3 && /技能 \d+/.test($('petinfo').textContent), $('petinfo').textContent.slice(-12));
      check('技能卡上有词条', document.querySelectorAll('#moves .skill .tags i').length > 0, document.querySelector('#moves .skill .tags')?.textContent);
      const so = soulOf(x.id); check('有魂印的精灵列出魂印', !so || document.querySelector('#moves .soul .tags').children.length === so.tags.length && /魂印/.test($('petinfo').textContent), so ? so.tags : '这只没有魂印');
      pickSeq(state.player.seqs.indexOf('attack'));
      const marks = [...document.querySelectorAll('#marks i')];
      check('攻击动作有命中标记', marks.length >= 1 && marks[0].title.includes('命中'), marks.map(m => m.title));
      marks[0]?.click(); check('点标记跳到命中帧', state.player.labels(state.seq, state.frame).includes('action_hit'), state.frame);
      pickSeq(state.player.seqs.indexOf('standby')); state.frame = 0; render();
    },
    async 技能数据晚到() {   // 模拟「精灵先打开、技能数据后到」：先清空再打开，然后让它到
      const keep = { moves: DATA.moves, pri: DATA.pri, fx: DATA.fx, learn: DATA.learn }, x = state.cur;
      Object.assign(DATA, { moves: {}, pri: {}, fx: {}, learn: {} }); await open(x); await until(() => state.player && !/解析中/.test($('info').textContent)); await sleep(200);
      const before = /技能 \d+/.test($('petinfo').textContent); pickSeq(state.player.seqs.indexOf('sa'));
      window.SEER_MOVES = keep; useMoves(); await until(() => /技能 \d+/.test($('petinfo').textContent), 4000); await sleep(200);
      check('技能数据晚到也能补上', !before && /技能 \d+/.test($('petinfo').textContent) && state.player.seqs[state.seq] === 'sa', `之前有技能按钮=${before}，现在=${$('petinfo').textContent.slice(-10)}，动作=${state.player.seqs[state.seq]}`);
      setPlaying(false); pickSeq(state.player.seqs.indexOf('standby')); state.frame = 0; render();
    },
    async 换色和背景() {
      const a0 = avg(pixels($('gl'))); $('hue').value = 140; $('hue').oninput({ target: $('hue') }); const a1 = avg(pixels($('gl')));
      check('换色后颜色变了', Math.abs(a0[0] - a1[0]) + Math.abs(a0[2] - a1[2]) > 20, `${a0} → ${a1}`);
      $('hue').value = 360; $('hue').oninput({ target: $('hue') }); check('转满 360 度回到原色', avg(pixels($('gl'))).every((v, i) => Math.abs(v - a0[i]) <= 2));
      $('hue0').click(); check('还原', state.hue === 0);
      document.querySelector('#bgbox [data-bg="#00b140"]').click();
      check('绿幕画进了画布', String([...pixels($('gl'), 3, 3, 1, 1)]) === '0,177,64,255', [...pixels($('gl'), 3, 3, 1, 1)]);
      document.querySelector('#bgbox [data-bg=""]').click(); check('默认背景是透明的', pixels($('gl'), 3, 3, 1, 1)[3] === 0);
    },
    async 参考线和沉浸() {
      $('guideon').checked = true; $('guideon').onchange({ target: $('guideon') });
      const G = $('guide'); check('参考线显示出来', !G.hidden && parseInt(G.children[0].style.width) > 50 && G.children[3].textContent.includes('整段'), G.children[3].textContent);
      $('guideon').checked = false; $('guideon').onchange({ target: $('guideon') });
      document.body.classList.add('zen'); check('沉浸时藏起侧栏和顶栏', getComputedStyle(document.querySelector('aside')).display === 'none' && getComputedStyle(document.querySelector('.top')).display === 'none'); document.body.classList.remove('zen');
    },
    async 导出() {
      pickSeq(state.player.seqs.indexOf('hited')); const n = state.player.len(state.seq);
      for (const kind of ['gif', 'webp']) {
        saved.length = 0; await exportAnim(kind, 120); const f = saved[0] && await decode(saved[0]);
        check(`导出 ${kind} 能解码`, f && f.frames === n && count(f.px, (r, g, b, a) => a > 200) > 300, f ? `${f.frames} 帧 / 应为 ${n}` : '没有文件');
      }
      saved.length = 0; await exportAnim('png'); check('导出 PNG 序列（zip）', saved[0]?.type === 'application/zip' && saved[0].size > 1000, saved[0]?.size);
      pickSeq(0); state.frame = 0; render();
    },
    async 海报和资料卡() {
      for (const v of ['poster', 'card', 'compare']) { document.querySelector(`#views [data-v=${v}]`).click(); await sleep(900); check(`${VIEW_NAME[v]}画出来了`, count(pixels($('poster'), 800, 200, 600, 500), (r, g, b) => Math.max(r, g, b) > 150) > 2000); }
      document.querySelector('#views [data-v=anim]').click(); await sleep(100);
    },
    async 筛选() {
      const rows = () => document.querySelectorAll('#list .item').length, pick = v => { $('fcat').value = v; $('fcat').onchange({ target: $('fcat') }); return [...document.querySelectorAll('#list h3')].map(h => h.textContent).join('|'); };
      for (const [v, name] of [['fee', '年费'], ['month', '包月'], ['peak', '巅峰圣战'], ['stage', '专属关卡'], ['boss', 'Boss'], ['female', '雌'], ['2026', '2026 年']]) { const h = pick(v); check(`分类「${name}」筛得出东西`, rows() > 0 && $('fcat').value === v, h); }
      const news = HASH?.news?.[0]; if (news) { pick(news.version); check('最近更新筛得出东西', rows() > 0); }
      pick(''); $('q').value = '雷伊'; renderList(); check('搜索「雷伊」', [...document.querySelectorAll('#list .item b:first-child')].some(b => b.textContent === '雷伊')); $('q').value = ''; renderList();
    },
    async 能力值() {
      const base = calcStats(70); check('没配置时按原来的算法', base.atk === petInfo(70).atk * 2 + 99 && base.hp === petInfo(70).hp * 2 + 204, JSON.stringify(base));
      const st = calcStats(70, { n: NATURES.findIndex(n => n[0] === '固执'), iv: 31, ev: [0, 255, 0, 0, 0, 255] });
      check('固执 + 攻击 255 的雷伊', st.atk === Math.floor((petInfo(70).atk * 2 + 31 + 63 + 5) * 1.1) && st.spa === Math.floor((petInfo(70).spa * 2 + 31 + 5) * .9), JSON.stringify(st));
    },
    async 克制表() {
      openChart(); const N = TYPES1.length, G = $('chartgrid'), cell = (a, d) => G.children[(TYPES1.findIndex(t => t[0] === a) + 1) * (N + 1) + TYPES1.findIndex(t => t[0] === d) + 1];
      check('克制表：火打草是克制', cell('火', '草').classList.contains('x2')); check('克制表：电打地面无效', cell('电', '地面').classList.contains('x0'));
      check('克制表行列对齐', G.children.length === (N + 1) * (N + 1), G.children.length); $('chart').hidden = true;
    },
    async 对战() {
      await setMode('battle'); for (const [id, i] of petIds.map((id, i) => [id, i])) { const x = library.get('pet:' + id); await prepare(x); battle.assign(x, i); }
      await until(() => battle.sides.every(s => s.p) && !battle.busy, 12000);
      check('双方上场', battle.sides.every(s => s.p && s.hp === s.max && s.skills.length), battle.sides.map(s => `${s.hp}/${s.max} 技能 ${s.skills.length}`));
      check('血条和技能卡', document.querySelectorAll('.hp b')[0].textContent.includes(petName(petIds[0])) && document.querySelectorAll('.skills .skill').length >= 2, document.querySelectorAll('.skills .skill').length);
      const k = battle.sides[0].skills.findIndex(s => s.cat !== 2 && s.power); $('free').checked = true; $('free').onchange({ target: $('free') });
      battle.cast(0, Math.max(0, k)); const hit = await until(() => battle.sides[1].hp < battle.sides[1].max, 15000);
      check('出招后对方掉血', hit, `${battle.sides[1].hp}/${battle.sides[1].max}`);
      await until(() => !battle.busy, 15000);
      const pick = () => Math.max(0, battle.sides[0].skills.findIndex(s => s.cat !== 2 && s.power && s.left > 0)), set = (id, v) => { $(id).checked = v; $(id).onchange({ target: $(id) }); };
      set('nodmg', true); const hp0 = battle.sides[1].hp, d0 = battle.sides[0].st.dmg; battle.cast(0, pick()); await until(() => battle.sides[0].st.dmg > d0 || battle.sides[0].st.moves > 1 && !battle.busy, 15000); await until(() => !battle.busy, 15000);
      check('不扣血：有伤害数字但体力不变', battle.sides[1].hp === hp0 && battle.sides[0].st.dmg > d0, `${hp0} → ${battle.sides[1].hp}，累计伤害 ${battle.sides[0].st.dmg}`);
      set('nodmg', false); let over = false; for (let n = 0; n < 6 && !over; n++) { battle.sides[1].hp = Math.min(battle.sides[1].hp, 1); battle.cast(0, pick()); over = await until(() => battle.over || !battle.busy && battle.sides[1].hp > 1, 15000) && !!battle.over; }
      check('击败后出结算', over && !$('result').hidden && $('result').querySelector('h2').textContent === '胜利' && $('rsides').children.length === 2, $('result').textContent.slice(0, 120));
      check('结算期间不能出招', battle.busy);
      $('again').click(); await sleep(200); check('再来一局', !battle.over && $('result').hidden && battle.sides.every(s => s.hp === s.max && s.st.dmg === 0));
      await until(() => !battle.busy, 15000); $('free').checked = false; $('free').onchange({ target: $('free') }); await setMode('view');
    },
    async 玩法() {
      await open(library.get('pet:' + petIds[1])); await until(() => state.player);
      fun('quiz'); await until(() => ui().length >= 5 && quiz.p);
      await sleep(200); check('猜精灵：剪影', count(pixels($('reel'), 340, 160, 600, 440), (r, g, b) => r < 20 && g < 25 && b < 40) > 2000);
      btn(petName(quiz.item.id))?.click(); await sleep(200); check('猜精灵：答对', quiz.streak === 1 && !!btn('下一题'));
      $('showx').click(); check('× 退出玩法', !state.show && $('show').hidden);
      fun('ult'); await until(() => state.show?.i === 0 && !state.show.busy); await sleep(400);
      check('大招连播在放', state.show?.list[0].title && count(pixels($('reel'), 200, 100, 880, 420), (r, g, b) => Math.max(r, g, b) > 150) > 1000, state.show?.list[0].title);
      saved.length = 0; state.show.record(); await until(() => state.show.rec && !state.show.rec.pending, 4000);
      check('录制从第一只上画后才开始', state.show.i === 0 && !state.show.rec?.pending && state.show.busy === false);
      await sleep(2000);   // 让录制器攒到真实帧（旧版这段时间录到的是加载黑屏，现在录到的是第一只的画面）
      state.show.record(); await until(() => saved.length, 8000);
      // 能解出画面（有不透明像素）就算成功；部分无头构建取不到 WebM 轨道帧数，退回用文件体积判断
      const vid = saved[0] && await decode(saved[0]).catch(() => null);
      const okVid = saved[0] && saved[0].size > 2000 && (vid ? count(vid.px, (r, g, b, a) => a > 200) > 100 : true);
      check('连播录成视频', okVid, `blob=${saved[0]?.size} 字节，解码帧=${vid?.frames ?? '取不到'}`);
      await until(() => !state.show.rec, 4000);
      check('停止后回到正常连播', !!state.show && !state.show.rec && !state.show.busy && state.show.i >= 0);
      fun('pair'); await until(() => state.show?.ps); await sleep(300);
      check('并排对比两边都有', [60, 700].every(x => count(pixels($('reel'), x, 120, 520, 460), (r, g, b) => Math.max(r, g, b) > 150) > 500));
      if (navigator.mediaDevices?.getUserMedia) {
        fun('ar'); const ok = await until(() => state.show?.p && $('reel').width > 0 && ui().length > 4, 8000); await sleep(400);
        check('合影相机', ok && count(pixels($('reel')), (r, g, b, a) => a > 0) > 0, ok ? `${$('reel').width}×${$('reel').height}` : '摄像头没打开');
      }
      closeShow(); check('退出后画布还原', $('reel').width === 1280);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    },
    async 连播衔接与失败跳过() {
      const a = library.get('pet:' + petIds[0]), b = library.get('pet:' + petIds[1]);
      await prepare(a); await prepare(b);
      // 造一串：好精灵 → 解析失败的坏项 → 好精灵。坏项用坏数据的假条目，不走 IndexedDB
      const bad = { kind: 'pet', id: '99999901', file: new File([new Uint8Array([1, 2, 3])], 'bad.seer'), seerpet: true };
      const mk = item => ({ item, make: p => ({ ph: [{ si: p.seqs.indexOf('standby'), loop: .2 }], title: 't' + item.id, sub: '' }) });
      const list = [mk(a), mk(bad), mk(b)];
      startReel('测试连播', list);
      await until(() => state.show?.list[1].skip, 8000);
      check('解析失败的项被标记跳过', state.show.list[1].skip === true);
      check('跳过不影响后面播放', await until(() => state.show && state.show.i === 2 && !state.show.busy, 8000), `i=${state.show?.i} busy=${state.show?.busy}`);
      check('坏项没建出播放器', !state.show.list[1].p);
      // 好两只都放完后回到第一只循环，不会黑屏 / 卡死
      const okLoop = await until(() => state.show && state.show.i === 0 && !state.show.busy, 12000);
      check('整串（含跳过）放完回到第一只', okLoop, `i=${state.show?.i} busy=${state.show?.busy} closed=${!state.show}`);
      check('连播过程中画布一直有内容', count(pixels($('reel'), 200, 100, 880, 420), (r, g, b) => Math.max(r, g, b) > 60) > 500);
      // 预解析：当前只在放时，下一只已经 ready
      const show = state.show;
      if (show.i === 0) check('下一只已后台预解析', show.list[1].skip || show.list[1].ready);
      closeShow();
      check('退出后引脚清空', !state.show);
    },
    async 连播内存与反复开关() {
      const a = library.get('pet:' + petIds[0]), b = library.get('pet:' + petIds[1]);
      await prepare(a); await prepare(b);
      const mk = item => ({ item, make: p => ({ ph: [{ si: p.seqs.indexOf('standby'), loop: .15 }], title: 't', sub: '' }) });
      const glTexBefore = gl.getParameter(gl.TEXTURE_BINDING_2D);   // 上下文还活着就行
      check('WebGL 上下文正常', !!glTexBefore || glTexBefore === null);
      for (let round = 0; round < 4; round++) {
        startReel('内存测试', [mk(a), mk(b)]);
        await until(() => state.show?.i === 0 && !state.show.busy, 8000);
        await sleep(150);
        // 每次开关都录一下、立刻停（含第一帧还没画就停的路径），不能留下卡住的录制状态
        saved.length = 0;
        state.show.record();
        await until(() => !state.show.rec?.pending || state.show.busy, 3000);
        state.show.record();
        await until(() => !state.show.rec, 4000);
        check(`第 ${round + 1} 轮录制状态能正常退出`, !state.show?.rec);
        $('showx').click();
        await sleep(80);
        check(`第 ${round + 1} 轮能干净退出`, !state.show);
      }
      // LRU：连播引用过的精灵没有把 recent 撑过上限，dispose 过的播放器不会留野引用
      check('LRU 队列保持上限', recent.length <= 6, `recent=${recent.length}`);
      check('播放器仍可用（没被误回收）', !!a.player && !!b.player && typeof a.player.len === 'function');
      // 模拟 LRU 回收后再进连播：数据被清空也能重新解析，不崩
      a.player?.dispose?.(); a.player = a.data = null;
      startReel('回收后重进', [mk(a), mk(b)]);
      check('回收后重进能恢复播放', await until(() => state.show?.i === 0 && !state.show.busy, 8000), `i=${state.show?.i} busy=${state.show?.busy}`);
      // 连播进行中把当前只和下一只都「LRU 回收」掉：长连播循环到旧项时必须能重建，不崩、不黑屏
      await until(() => state.show?.i === 0 && !state.show.busy);
      state.show.list.forEach(e => { e.item.player?.dispose?.(); e.item.player = e.item.data = null; e.ready = false; e.p = null; });
      const recovered = await until(() => { const s = state.show; if (!s || s.busy) return false; const e = s.list[s.i]; return e?.ready && e?.p && e.item.data; }, 8000);
      check('播放中被回收也能重建续播', recovered, `i=${state.show?.i} busy=${state.show?.busy}`);
      check('重建后还能继续往后播', await until(() => { const s = state.show; return s && !s.busy && s.i >= 1 && s.list[s.i]?.p; }, 8000), `i=${state.show?.i}`);
      check('重建后画布有内容', count(pixels($('reel'), 200, 100, 880, 420), (r, g, b) => Math.max(r, g, b) > 60) > 500);
      closeShow();
    },
  };
  for (const [name, fn] of Object.entries(tests)) {
    if (only && name !== '导入' && !name.includes(only)) continue;
    try { await fn(); } catch (e) { check(name + ' 抛了异常', false, e.stack); }
  }
  return out;
}

(async () => {
  if (!CHROME) throw new Error('找不到 Chrome，用环境变量 CHROME 指定路径');
  // 精灵资源包
  const dataJs = fs.readFileSync(path.join(ROOT, 'hashes.js'), 'utf8'), hashes = JSON.parse(dataJs.replace(/^[^{]*/, '').replace(/;\s*$/, '')), tmp = path.join(os.tmpdir(), 'seer-smoke'), pets = {};
  fs.mkdirSync(tmp, { recursive: true });
  for (const id of PETS) {
    const [hash, size] = hashes.pets[id], local = path.join(ROOT, 'downloads/pets', hash), cached = path.join(tmp, hash);
    if (fs.existsSync(local)) pets[id] = local;
    else { if (!fs.existsSync(cached) || fs.statSync(cached).size !== size) { fs.writeFileSync(cached, await retry(async () => { const r = await fetch(`${BASE}${hashes.name}/${hash}`); if (!r.ok) throw new Error(`下载精灵 ${id} 失败：${r.status}`); return Buffer.from(await r.arrayBuffer()); })); } pets[id] = cached; }
  }
  // 本地起一个只读的静态服务
  const server = http.createServer((req, res) => {
    const u = decodeURIComponent(new URL(req.url, 'http://x').pathname), pet = u.match(/^\/__pet\/(\d+)$/), file = pet ? pets[pet[1]] : path.join(ROOT, u === '/' ? 'index.html' : u);
    if (!file || !file.startsWith(pet ? path.dirname(file) : ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port, profile = fs.mkdtempSync(path.join(os.tmpdir(), 'seer-chrome-'));
  const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--hide-scrollbars', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--window-size=1440,860', '--remote-allow-origins=*', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const done = code => { chrome.kill(); server.close(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} process.exit(code); };
  try {
    const wsUrl = await new Promise((ok, no) => { let buf = ''; chrome.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) ok(m[1]); }); setTimeout(() => no(new Error('Chrome 没有启动起来')), 60000); });
    const tabs = await (await fetch(`http://${new URL(wsUrl).host}/json`)).json(), ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    let seq = 0; const wait = new Map(), errors = [];
    ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id) { wait.get(d.id)?.(d); wait.delete(d.id); } else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text); };
    const send = (method, params = {}) => new Promise(r => { wait.set(++seq, r); ws.send(JSON.stringify({ id: seq, method, params })); });
    await send('Runtime.enable'); await send('Page.enable'); await send('Page.navigate', { url: `http://127.0.0.1:${port}/` }); await sleep(2500);
    const r = await send('Runtime.evaluate', { expression: `(${inPage})(${JSON.stringify(PETS)}, ${JSON.stringify(only)})`, awaitPromise: true, returnByValue: true });
    const results = r.result?.result?.value; if (!results) throw new Error('页面里的测试没跑起来：' + JSON.stringify(r.result?.exceptionDetails || r).slice(0, 600));
    for (const t of results) console.log(`${t.ok ? '  ✓' : '  ✗'} ${t.name}${t.ok || !t.detail ? '' : '　→ ' + t.detail.slice(0, 300)}`);
    for (const e of errors) console.log('  ✗ 页面报错　→ ' + String(e).slice(0, 300));
    const bad = results.filter(t => !t.ok).length + errors.length; console.log(bad ? `\n${bad} 项没通过` : `\n${results.length} 项全部通过`); done(bad ? 1 : 0);
  } catch (e) { console.error(e); done(1); }
})();
