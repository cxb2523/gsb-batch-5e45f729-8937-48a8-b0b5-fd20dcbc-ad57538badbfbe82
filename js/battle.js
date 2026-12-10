// 对战、能力值、属性克制表，以及预览 / 对战 / 图鉴之间的切换
/* ---------- 对战：我方在左朝右，对方在右镜像；技能命中特效落在 x≈6 处。平时用 render.js 里的游戏镜头 CAM 取景；有一方放全屏技能时，镜头滑到刚好铺满它的背景图，放完再滑回来 ---------- */
const D = CAM.x * 2;
// 属性克制：技能属性对防守方属性的倍率。双属性防守方：都克制 ×4，有一项无效取 (a+b)/4，其余取平均
function effect(moveType, petType) {
  const atk = DATA.types[moveType]?.slice(1), def = DATA.types[petType]?.slice(1);
  if (!atk?.length || !def?.length) return 1;
  const one = a => { const m = def.map(d => DATA.rel[a]?.[d] ?? 1); return m.length < 2 ? m[0] : m[0] === 2 && m[1] === 2 ? 4 : m.includes(0) ? (m[0] + m[1]) / 4 : (m[0] + m[1]) / 2; };
  return atk.reduce((s, a) => s + one(a), 0) / atk.length;
}
// 给一只精灵配技能：有专属动画的技能、第五技能，再加上它最后学会的几个技能，凑满对战栏的 8 格（第五技能的按钮占两格）；
// 配置表里查不到的精灵，退回到按动作序列生成
function buildSkills(p, id) {
  const info = petInfo(id), seqs = p.seqs, out = [];
  const add = (m, seq, hidden) => { if (m && seq >= 0 && !out.some(x => x.id === m.id)) out.push({ ...m, seq, hidden, left: m.pp || 5 }); };
  const hid = info?.hidden || [];
  for (const n of seqs) if (n.startsWith('moves_')) add(moveInfo(n.slice(6)), seqs.indexOf(n), hid.includes(+n.slice(6)));   // 专属动画
  for (const mid of hid) { const m = moveInfo(mid); if (m) add(m, moveSeq(seqs, m), true); }                                  // 第五技能
  for (const mid of (info?.moves || []).slice().reverse()) { if (out.reduce((n, x) => n + (x.hidden ? 2 : 1), 0) >= 8) break; const m = moveInfo(mid); if (m) add(m, moveSeq(seqs, m), false); }
  if (!out.length) seqs.forEach((n, k) => {
    if (/^(standby|hited|appear)/.test(n)) return;
    const cat = n.startsWith('attack') ? 0 : n.startsWith('cp') ? 2 : 1;
    add({ id: n, name: { attack: '物攻', sa: '特攻', cp: '属性' }[n] || seqName(n), cat, power: [70, 90, 0][cat], pp: 10, type: 0, fx: [], args: [] }, k, false);
  });
  return out;
}
/* ---------- 能力值：性格 + 学习力 + 个体，按 100 级算。每只精灵的配置（皮肤跟原精灵共用）存在 localStorage，对战也按它算 ---------- */
const STATK = Object.keys(GSTAT).slice(1), EV_MAX = 255, EV_SUM = 510, IV_MAX = 31, NATURES = DATA.natures || [];
let builds = {}; try { builds = JSON.parse(localStorage.getItem('seer-build')) || {}; } catch (e) {}
const buildOf = id => builds[petKey(id)], newBuild = () => ({ n: Math.max(0, NATURES.findIndex(x => !x[1])), iv: IV_MAX, ev: STATK.map(() => 0) });
// 体力 = 种族值 × 2 + 个体 + 学习力 ÷ 4 + 110；其余 = (种族值 × 2 + 个体 + 学习力 ÷ 4 + 5) × 性格倍率（1.1 / 0.9）。
// 没配过的沿用原来的算法：每项都按满个体、学习力 252、性格不增不减；查不到数据的精灵按种族值 100 算
function calcStats(id, b = buildOf(id)) {
  const f = petInfo(id) || {}, n = NATURES[b?.n] || [];
  return Object.fromEntries(STATK.map((k, i) => { const v = (f[k] || 100) * 2 + (b ? b.iv + (b.ev[i] >> 2) : 94); return [k, i ? Math.floor((v + 5) * (10 + (n[1] === i) - (n[2] === i)) / 10) : v + 110]; }));
}
let buildPet = null, buildDirty = false;
const natureText = ([name, up, down]) => name + (up ? `（${GSTAT[STATK[up]]}↑ ${GSTAT[STATK[down]]}↓）` : '（不增不减）');
NATURES.forEach((n, i) => $('bnature').add(new Option(natureText(n), i)));
$('brows').innerHTML = STATK.map(k => `<label><span>${GSTAT[k]}</span><i title="种族值"></i><input type="range" min="0" max="${EV_MAX}"><input type="number" min="0" max="${EV_MAX}" title="学习力"><b></b></label>`).join('');
function drawBuild(skip) {   // skip：正在输入的那个框不回填，免得打字时被改
  const id = buildPet.id, saved = buildOf(id), b = saved || newBuild(), f = petInfo(id), st = calcStats(id, b), n = NATURES[b.n] || [];
  $('bnature').value = b.n; if (skip !== $('biv')) $('biv').value = b.iv;
  [...$('brows').children].forEach((row, i) => { const [, base, range, num, out] = row.children; base.textContent = f[STATK[i]]; range.value = b.ev[i]; if (skip !== num) num.value = b.ev[i]; out.textContent = st[STATK[i]]; out.className = n[1] === i ? 'up' : n[2] === i ? 'down' : ''; });
  $('bleft').textContent = EV_SUM - b.ev.reduce((a, v) => a + v, 0); $('bnote').textContent = saved ? '' : '　还没配置，对战里按每项学习力 252 算'; $('breset').hidden = !saved;
}
function editBuild(fn, skip) { const k = petKey(buildPet.id), b = builds[k] || newBuild(); fn(b); builds[k] = b; buildDirty = true; try { localStorage.setItem('seer-build', JSON.stringify(builds)); } catch (e) {} drawBuild(skip); }
const clampInt = (v, max) => Math.min(max, Math.max(0, Math.round(+v) || 0));
$('bnature').onchange = e => editBuild(b => b.n = +e.target.value);
$('biv').oninput = e => editBuild(b => b.iv = clampInt(e.target.value, IV_MAX), e.target);
$('brows').oninput = e => { const i = [...$('brows').children].indexOf(e.target.closest('label')); editBuild(b => { const rest = EV_SUM - b.ev.reduce((a, v, j) => a + (j === i ? 0 : v), 0); b.ev[i] = clampInt(e.target.value, Math.min(EV_MAX, rest)); }, e.target.type === 'number' ? e.target : null); };
$('brows').onchange = $('biv').onchange = () => drawBuild();   // 输入完再把超出范围的数字改回来
$('breset').onclick = () => { delete builds[petKey(buildPet.id)]; buildDirty = true; try { localStorage.setItem('seer-build', JSON.stringify(builds)); } catch (e) {} drawBuild(); };
function openBuild() {
  const x = state.mode === 'battle' ? battle.sides[battle.active]?.item : state.cur;
  if (x?.kind !== 'pet' || !petInfo(x.id)) return toast('先选一只精灵（要有种族值数据），再配性格和学习力');
  buildPet = x; buildDirty = false;
  $('bname').textContent = [petName(x.id) || x.id, sexMark(x.id), '· 能力值'].filter(Boolean).join(' '); drawBuild(); $('build').hidden = false;
}
function closeBuild() {   // 对战里正在场上的那只改过配置，就让它重新上场（等于重开一局）
  if ($('build').hidden) return; $('build').hidden = true;
  if (buildDirty) syncView();   // 资料卡上有能力值
  if (buildDirty && state.mode === 'battle') battle.sides.forEach((sd, i) => sd.item && petKey(sd.item.id) == petKey(buildPet.id) && battle.assign(sd.item, i));
}
$('buildbtn').onclick = openBuild; $('buildx').onclick = closeBuild; $('build').onclick = e => e.target === $('build') && closeBuild();
addEventListener('keydown', e => { if (e.key === 'Escape') closeBuild(); });
$('buildbtn').hidden = !NATURES.length;

const newStat = () => ({ dmg: 0, max: 0, maxName: '', moves: 0, crit: 0, heal: 0 });   // 一方这一局的数据，结算时用
const mkSide = () => ({ st: newStat(), item: null, p: null, seq: 0, frame: 0, acc: 0, hp: 0, max: 0, flash: 0, alpha: 1, info: null, skills: [], cur: null, stage: [0, 0, 0, 0, 0, 0], miss: false, status: null, buffs: newBuffs() });
/* 对战里结算的技能效果（按出现次数挑的最常见的几种，其余只显示说明）：
   4 / 5：一定概率改变自己 / 对手某项能力的等级；585：直接改变自己六项能力的等级；3：解除自己的能力下降；33：消除对手的能力提升；
   1：造成伤害的一半回复给自己；2：对手体力不到一半时威力翻倍。
   能力等级 −6 ~ +6，对应的倍率是 (2 + n) / 2 或 2 / (2 − n)，顺序同 STAT：攻击、防御、特攻、特防、速度、命中 */
const SIM = new Set([1, 2, 3, 4, 5, 33, 585, 10, 11, 12, 14, 15, 16, 20, 22, 47, 48, 57, 58, 191, 843]), STAT_S = ['攻击', '防御', '特攻', '特防', '速度', '命中'];
/* 异常状态和回合类效果（第二批）：
   10 / 11 / 12 / 14 / 15 / 16：一定概率让对手麻痹、中毒、烧伤、冻伤、害怕、睡眠；22 / 20：让对手 / 自己疲惫若干回合
   麻痹、害怕、睡眠、疲惫是控制类，这回合不能行动（睡眠被打到会醒）；中毒、烧伤、冻伤每到对手行动时掉最大体力的 1/8，烧伤还让攻击威力减半
   游戏的说明里没有写持续几回合，这里统一按控制类 2 回合、其余 3 回合算；同一时间只带一种异常
   843：之后 N 回合自己的技能先制 +M；48 / 191：N 回合内免疫异常（191 还会反弹给对方）；47：N 回合内免疫能力下降；58：之后 N 回合必定暴击；57：N 回合内每回合回复最大体力的 1/M */
const AILMENT = { 10: '麻痹', 11: '中毒', 12: '烧伤', 14: '冻伤', 15: '害怕', 16: '睡眠' }, CTL = new Set(['麻痹', '害怕', '睡眠', '疲惫']), DOT = new Set(['中毒', '烧伤', '冻伤']);
const newBuffs = () => ({ pri: 0, priLv: 0, immune: 0, reflect: false, noDown: 0, crit: 0, regen: 0, regenDiv: 8 });   // 各项是剩余回合数
const resetSide = x => Object.assign(x, { stage: [0, 0, 0, 0, 0, 0], miss: false, status: null, buffs: newBuffs() });
const stageMul = n => n >= 0 ? (2 + n) / 2 : 2 / (2 - n);
const parseFx = m => { let i = 0; return (m.fx || []).map(id => { const n = DATA.fx[id]?.[0] || 0, args = (m.args || []).slice(i, i + n); i += n; return { id, args }; }); };
const battle = {
  sides: [mkSide(), mkSide()], cam: null, active: 0, turn: 1, attacker: -1, auto: false, next: 0, wait: 0, ko: false, free: false, queue: [], pending: 0, skipT: 0, skipSide: 0,
  get ready() { return this.sides.every(s => s.p); },
  get busy() { return !this.ready || !!this.over || this.attacker >= 0 || this.queue.length > 0 || this.pending > 0 || this.skipT > 0; },
  fresh() { this.over = null; this.sides.forEach(s => s.st = newStat()); $('result').hidden = true; },   // 新的一局：清掉上一局的结算和数据
  idx: (s, name) => Math.max(0, s.p.seqs.indexOf(name)),
  // 上场：有 appear 动作就播，没有则从白色剪影淡入；体力和 PP 回满
  enter(s) {
    const a = s.p.seqs.indexOf('appear');
    s.skills.forEach(k => k.left = k.pp || 5);
    resetSide(s); Object.assign(s, { frame: 0, acc: 0, hp: s.max, alpha: 0, seq: a >= 0 ? a : this.idx(s, 'standby'), flash: a >= 0 ? 0 : 1.6 });
  },
  assign(item, i = this.active) {
    if (item.kind !== 'pet') return void ($('info').textContent = '对战模式只能选择精灵');
    if (this.attacker >= 0) return;
    const s = this.sides[i], o = this.sides[1 - i];
    try { Object.assign(s, { item, p: ensurePlayer(item) }); item.thumb ||= makeThumb(item); }   // 调用方已 prepare
    catch (e) { return void ($('info').textContent = `${item.id} 解析失败：${e.message}`); }
    const st = calcStats(item.id);   // 100 级能力值，配过性格和学习力的按配置算
    s.info = { ...st, type: petInfo(item.id)?.type || 0 };
    s.max = st.hp; s.skills = buildSkills(s.p, item.id);
    this.enter(s); o.hp = o.max; resetSide(o); this.turn = 1; this.ko = false; this.queue = []; this.pending = 0; this.fresh();   // 换人即重开一局
    if (!o.p) this.active = 1 - i;
    $('info').textContent = ''; this.ui(); renderList(); writeLink();
  },
  // 点了第 i 方的第 k 个技能。回合制下另一方随机选一个，先比先制等级，再比速度；「自由出招」时点哪个放哪个
  cast(i, k) {
    const s = this.sides[i], sk = s.skills[k];
    if (this.busy || !sk || sk.left <= 0) return;
    if (this.free) return this.act(i, k);
    const o = this.sides[1 - i], opts = o.skills.map((_, n) => n).filter(n => o.skills[n].left > 0), spd = j => this.sides[j].info.spe * stageMul(this.sides[j].stage[4]);
    const prio = ([j, n]) => (this.sides[j].skills[n].pri || 0) + (this.sides[j].buffs.pri > 0 ? this.sides[j].buffs.priLv : 0);
    const mine = [i, k], theirs = opts.length ? [1 - i, opts[Math.random() * opts.length | 0]] : null;
    const first = !theirs || (prio(mine) !== prio(theirs) ? prio(mine) > prio(theirs) : spd(i) !== spd(1 - i) ? spd(i) > spd(1 - i) : Math.random() < .5);
    this.queue = !theirs ? [mine] : first ? [mine, theirs] : [theirs, mine];
    this.advance();
  },
  advance() { const a = this.queue.shift(); if (a) this.act(a[0], a[1]); },
  act(i, k) {
    const s = this.sides[i], o = this.sides[1 - i], sk = s.skills[k];
    if (o.status && DOT.has(o.status.name)) {   // 对手身上的持续伤害，在我方行动开始时结算
      const n = Math.min(o.hp, Math.round(o.max / 8)); if (!this.demo) o.hp -= n; s.st.dmg += n; this.float(1 - i, `${o.status.name} -${n}`);
      if (!o.hp) { this.ko = true; sfx.play('ko'); return this.idle(i); }
    }
    if (s.status && CTL.has(s.status.name)) { this.float(i, `${s.status.name}，无法行动`); return this.idle(i); }   // 控制类异常：这回合动不了
    if (s.buffs.regen > 0) { const n = Math.min(s.max - s.hp, Math.round(s.max / s.buffs.regenDiv)); if (n > 0) { s.hp += n; this.float(i, `+${n}`, true); } }
    sk.left--; s.st.moves++; s.cur = sk; Object.assign(s, { seq: sk.seq, frame: 0, acc: 0 }); this.attacker = i;
    s.miss = sk.cat !== 2 && sk.acc > 0 && sk.acc < 100 && Math.random() * 100 >= sk.acc * stageMul(s.stage[5]);   // 命中率在出手时就定下来
    this.banner(i, sk.name); this.ui();
  },
  idle(i) { this.skipSide = i; this.skipT = .9; this.ui(); },   // 这回合没有出招动画：停一下再往下走
  finish(i) {   // 第 i 方的行动结束：自己的异常和各种持续效果过掉一回合，再决定接下来轮到谁
    const s = this.sides[i];
    this.attacker = -1; this.wait = .5;
    if (s.status && --s.status.turns <= 0) { this.float(i, `${s.status.name}解除`, true); s.status = null; }
    for (const k of ['pri', 'immune', 'noDown', 'crit', 'regen']) if (s.buffs[k] > 0) s.buffs[k]--;
    if (this.ko) { this.ko = false; this.queue = []; this.end(this.sides.findIndex(x => x.p && !x.hp)); }   // 有一方倒下：出结算，等「再来一局」
    else if (this.queue.length) this.pending = .45;   // 这一回合另一方还没出手，稍等一下接着来
    else { this.turn++; this.next = 1 - i; }          // 双方都出过手（或自由出招）：回合 +1
    if (!s.skills.some(k => k.left > 0)) s.skills.forEach(k => k.left = k.pp || 5);   // PP 全部用完就回满
    this.ui();
  },
  // 出招方 i 的动画走到 action_hit 帧：先算伤害，再结算附加效果
  hit(i) {
    const a = this.sides[i], sk = a.cur, self = sk.cat === 2, t = this.sides[1 - i], fx = parseFx(sk);
    if (a.miss) { a.miss = false; this.float(1 - i, '未命中'); return this.ui(); }
    const notes = [[], []]; let eff = 1, known = false;   // notes：每一方头上要依次飘的字
    if (!self) {
      eff = effect(sk.type, t.info.type);
      const crit = a.buffs.crit > 0 || Math.random() < 1 / 16, stab = sk.type && sk.type === a.info.type ? 1.5 : 1;
      const A = (sk.cat ? a.info.spa : a.info.atk) * stageMul(a.stage[sk.cat ? 2 : 0]), Df = (sk.cat ? t.info.spd : t.info.def) * stageMul(t.stage[sk.cat ? 3 : 1]);
      const power = (sk.power || 60) * (fx.some(f => f.id === 2) && t.hp < t.max / 2 ? 2 : 1) * (a.status?.name === '烧伤' ? .5 : 1);
      const n = eff ? Math.max(1, Math.round((42 * power * A / Df / 50 + 2) * stab * eff * (crit ? 1.5 : 1) * (.85 + Math.random() * .15))) : 0;
      if (!this.demo) t.hp = Math.max(0, t.hp - n);   // 「不扣血」时只飘数字
      Object.assign(a.st, { dmg: a.st.dmg + n, crit: a.st.crit + (crit && n ? 1 : 0) }, n > a.st.max ? { max: n, maxName: sk.name } : null);
      if (n) {
        const h = t.p.seqs.indexOf('hited');
        if (h >= 0) Object.assign(t, { seq: h, frame: 0, acc: 0 });
        t.flash = 1; this.shake(sk.cat ? 13 : 7);   // 受击闪白 + 震屏
        if (!t.hp) this.ko = true;
        else if (t.status?.name === '睡眠') { t.status = null; notes[1 - i].push(['睡眠解除', true]); }   // 被打醒
        if (fx.some(f => f.id === 1)) { const back = Math.min(a.max - a.hp, Math.round(n / 2)); if (back > 0) { a.hp += back; a.st.heal += back; setTimeout(() => this.float(i, `+${back}`, true), 260); } }
      }
      if (!t.hp) sfx.play('ko');
      this.float(1 - i, !t.hp ? '击败！' : !eff ? '无效' : (crit ? '暴击 ' : '') + (eff > 1 ? '克制 ' : eff < 1 ? '微弱 ' : '') + `-${n}`);
    }
    // 附加效果。属性免疫（打出「无效」）时，针对对手的效果也不生效
    const roll = pct => Math.random() * 100 < pct;
    const bump = (j, st, lv) => {
      const sd = this.sides[j], was = sd.stage[st];
      if (lv < 0 && sd.buffs.noDown > 0) return void notes[j].push(['免疫弱化', true]);
      sd.stage[st] = Math.max(-6, Math.min(6, was + lv)); if (sd.stage[st] !== was) notes[j].push([`${STAT_S[st]} ${lv > 0 ? '+' : ''}${lv}`, lv > 0]);
    };
    const afflict = (j, name, turns) => {   // 给第 j 方上异常：免疫的挡掉，带反弹的还给出招方；已经有异常的不叠加
      const sd = this.sides[j], me = this.sides[i];
      if (sd.buffs.immune > 0) { notes[j].push(['免疫异常', true]); if (sd.buffs.reflect && j !== i && !me.status && !(me.buffs.immune > 0)) { me.status = { name, turns }; notes[i].push([`${name}（被反弹）`, false]); } return; }
      if (sd.status || !sd.hp) return;
      sd.status = { name, turns }; notes[j].push([name, false]);
    };
    for (const f of fx) {
      if (!SIM.has(f.id)) continue;
      known = true; const g = f.args;
      if (f.id === 4 || f.id === 5) { const j = f.id === 4 ? i : 1 - i; if (g[0] >= 0 && g[0] < 6 && g[2] && (j === i || eff) && roll(g[1])) bump(j, g[0], g[2]); }
      else if (f.id === 585) g.forEach((lv, st) => { if (lv && st < 6) bump(i, st, lv); });
      else if (f.id === 3 && a.stage.some(v => v < 0)) { a.stage = a.stage.map(v => Math.max(0, v)); notes[i].push(['解除弱化', true]); }
      else if (f.id === 33 && eff && t.stage.some(v => v > 0)) { t.stage = t.stage.map(v => Math.min(0, v)); notes[1 - i].push(['强化被消除', false]); }
      else if (AILMENT[f.id]) { if (eff && roll(g[0])) afflict(1 - i, AILMENT[f.id], CTL.has(AILMENT[f.id]) ? 2 : 3); }
      else if (f.id === 22) { if (eff && roll(g[0])) afflict(1 - i, '疲惫', g[1] || 1); }
      else if (f.id === 20) { if (roll(g[0])) afflict(i, '疲惫', g[1] || 1); }
      // 下面几种是「之后 N 回合」的持续效果。每方行动结束时回合数减一，施放的这一回合也算一次，所以多记一回合
      else if (f.id === 843) { a.buffs.pri = g[0] + 1; a.buffs.priLv = g[1] || 1; notes[i].push([`先制 +${a.buffs.priLv}`, true]); }
      else if (f.id === 48 || f.id === 191) { a.buffs.immune = g[0] + 1; a.buffs.reflect = f.id === 191; notes[i].push([f.id === 191 ? '免疫并反弹异常' : '免疫异常', true]); }
      else if (f.id === 47) { a.buffs.noDown = g[0] + 1; notes[i].push(['免疫弱化', true]); }
      else if (f.id === 58) { a.buffs.crit = g[0] + 1; notes[i].push(['必定暴击', true]); }
      else if (f.id === 57) { a.buffs.regen = g[0] + 1; a.buffs.regenDiv = g[1] || 8; notes[i].push(['持续回复', true]); }
    }
    if (self) {   // 属性技能：有认识的效果就按效果来，否则沿用老办法回一点体力
      if (!known) { const n = Math.min(a.max - a.hp, Math.round(a.max * (.12 + Math.random() * .1))); a.hp += n; this.float(i, `+${n}`, true); }
      sfx.play('heal');
    }
    notes.forEach((ns, j) => ns.forEach(([tx, good], n) => setTimeout(() => this.float(j, tx, good), 320 + 300 * n)));   // 一条一条飘，不叠在一起
    this.ui();
  },
  shake(px) {
    const r = () => (Math.random() * 2 - 1) * px;
    $('gl').animate([...Array.from({ length: 6 }, () => ({ transform: `translate(${r()}px,${r()}px)` })), { transform: 'none' }], { duration: 320 });
  },
  float(i, text, heal) {
    const st = $('stage'), [cx, cy, k] = this.view(st.clientWidth, st.clientHeight), e = document.createElement('div');
    e.className = heal ? 'dmg heal' : 'dmg'; e.textContent = text;
    e.style.left = st.clientWidth / 2 + ((i ? D : 0) - cx) * k + 'px'; e.style.top = st.clientHeight / 2 - (1.8 - cy) * k + 'px';
    e.onanimationend = () => e.remove(); st.appendChild(e);
  },
  banner(i, text) {   // 喊招横幅
    const e = document.createElement('div'); e.className = i ? 'banner r' : 'banner'; e.innerHTML = '<small></small><b></b>';
    e.firstChild.textContent = (i ? '对方 ' : '我方 ') + label(this.sides[i].item); e.lastChild.textContent = text;
    e.onanimationend = () => e.remove(); $('stage').appendChild(e);
  },
  step(dt) {
    if (!this.sides.some(s => s.p)) return;
    this.sides.forEach((s, i) => {
      if (!s.p) return;
      s.flash = Math.max(0, s.flash - dt * 4);
      s.alpha = Math.min(1, s.alpha + dt * 3);   // 上场淡入
      for (s.acc += dt * s.p.fps; s.acc >= 1; s.acc--) {
        if (++s.frame < s.p.len(s.seq)) { if (i === this.attacker && s.p.labels(s.seq, s.frame).includes('action_hit')) this.hit(i); continue; }
        s.seq = this.idx(s, 'standby'); s.frame = 0;   // 任何动作播完都回到待机
        if (i !== this.attacker) continue;
        this.finish(i);
      }
    });
    if (this.skipT > 0 && (this.skipT -= dt) <= 0) { this.skipT = 0; this.finish(this.skipSide); }
    if (this.pending > 0 && this.attacker < 0 && (this.pending -= dt) <= 0) { this.pending = 0; this.advance(); }
    if (this.auto && this.ready && !this.busy && (this.wait -= dt) <= 0) {
      const sk = this.sides[this.next].skills, opts = sk.map((_, k) => k).filter(k => sk[k].left > 0);
      if (opts.length) this.cast(this.next, opts[Math.random() * opts.length | 0]);
    }
    this.draw(dt);
  },
  // 镜头：[中心 x, 中心 y, 一个单位占多少像素]，坐标按我方的朝向算（对方的要左右对调）。this.cam 存的是 [中心 x, 中心 y, 画面有几个单位高]，画面大小变了也不用重算
  view(W, H) { const [cx, cy, vh] = this.cam || [CAM.x, CAM.y, H / camScale(W, H)]; return [cx, cy, H / vh]; },
  // 每帧让镜头朝目标滑过去一点：出招方的动作是全屏技能就对准它的背景图，否则回到平时的位置
  track(W, H, dt) {
    const a = this.sides[this.attacker], f = a?.p.cam(a.seq) ? a.p.fit(a.seq, W, H) : [CAM.x, CAM.y, camScale(W, H)];
    const to = [this.attacker === 1 ? D - f[0] : f[0], f[1], H / f[2]], k = Math.min(1, dt * 9);
    this.cam = this.cam ? this.cam.map((v, i) => v + (to[i] - v) * k) : to;
  },
  draw(dt = 0) {
    const [W, H] = glBegin(); this.track(W, H, dt);
    const [cx, cy, u] = this.view(W, H), k = 2 * u;
    for (const i of this.attacker === 0 ? [1, 0] : [0, 1]) {   // 出招方画在上层
      const s = this.sides[i];
      if (s.p && s.alpha > 0) s.p.paint(s.seq, s.frame, [i ? D - cx : cx, cy, (i ? -k : k) / W, k / H], s.flash * .9, s.alpha);
    }
  },
  ui() {
    if (!window.SEER_TEXT && this.sides.some(s => s.p)) loadText().then(ok => ok && state.mode === 'battle' && this.ui());   // 技能浮层和魂印要用说明文字，取到后重画
    document.querySelectorAll('.hp').forEach((el, i) => {
      const s = this.sides[i], ava = el.querySelector('.ava'), src = s.item?.thumb;
      el.classList.toggle('sel', i === this.active); el.classList.toggle('low', s.p && s.hp <= s.max * .3);
      if (src && src.length > 100) { if (ava.getAttribute('src') !== src) ava.src = src; } else ava.removeAttribute('src');
      const nm = el.querySelector('b'); nm.textContent = s.item ? petName(s.item.id) || s.item.id : i ? '对方' : '我方';
      if (s.p && s.info.type) nm.appendChild(Object.assign(document.createElement('em'), { textContent: typeName(s.info.type) }));
      el.querySelector('s').style.width = (s.p ? s.hp / s.max * 100 : 0) + '%';
      let stg = el.querySelector('.stg'); if (!stg) el.querySelector('div').appendChild(stg = Object.assign(document.createElement('p'), { className: 'stg' }));   // 能力等级
      stg.innerHTML = ''; s.stage.forEach((v, k) => { if (v) stg.appendChild(Object.assign(document.createElement('span'), { className: v > 0 ? '' : 'down', textContent: `${STAT_S[k]}${v > 0 ? '+' : ''}${v}` })); });
      const chip = (cls, tx) => stg.appendChild(Object.assign(document.createElement('span'), { className: cls, textContent: tx })), B = s.buffs;   // 异常和持续效果，后面的数字是剩余回合
      const soul = s.item && soulOf(s.item.id); if (soul) chip('soul', '魂印').title = [soul.tags.join(' · '), soul.text, '（对战里没有模拟魂印）'].filter(Boolean).join('\n');
      if (s.status) chip('down', `${s.status.name} ${s.status.turns}`);
      [[B.pri, `先制+${B.priLv}`], [B.immune, B.reflect ? '免疫反弹' : '免疫异常'], [B.noDown, '免疫弱化'], [B.crit, '必暴'], [B.regen, '回复']].forEach(([n, name]) => n > 0 && chip('', `${name} ${n}`));
      el.querySelector('small').textContent = s.p ? `${s.hp} / ${s.max}` : '点这里选精灵';
    });
    // 中间：回合数，上面两边是各自的属性打对方的倍率（双属性取高的那个）
    const [effL, , effR, turnEl] = $('turn').children; turnEl.textContent = `第 ${this.turn} 回合`;
    [effL, effR].forEach((el, i) => {
      const a = this.sides[i], d = this.sides[1 - i], keys = a.p && d.p && d.info.type ? (DATA.types[a.info.type] || []).slice(1) : [];
      el.textContent = ''; el.className = ''; if (!keys.length) return;
      const m = Math.max(...keys.map(k => effect(TID[k], d.info.type)));
      el.className = m > 1 ? 'up' : m < 1 ? 'down' : ''; el.append(m > 1 ? '克制' : !m ? '无效' : m < 1 ? '微弱' : '普通', Object.assign(document.createElement('em'), { textContent: m.toFixed(m % 1 ? 2 : 1).replace(/(\.\d)0$/, '$1') }));
    });
    clearTimeout(tipTimer); $('tip').hidden = true;
    document.querySelectorAll('.side').forEach((box, i) => {
      const s = this.sides[i], el = box.querySelector('.skills');
      document.querySelectorAll('.bhead h4 b')[i].textContent = s.item ? petName(s.item.id) || s.item.id : '';
      box.querySelector('p')?.remove(); el.innerHTML = ''; el.hidden = !s.skills.length;
      if (!s.skills.length) box.appendChild(Object.assign(document.createElement('p'), { textContent: '点上方的血条，再从左侧列表选一只精灵' }));
      el.classList.toggle('has5', s.skills.some(k => k.hidden));
      const node = (tag, props) => Object.assign(document.createElement(tag), props), row = (name, v) => { const r = node('span'); r.append(node('em', { textContent: name }), String(v)); return r; };
      s.skills.forEach((sk, k) => {   // 沿用 skillCard 的悬停说明，内容换成对战用的排法
        const b = skillCard(sk);
        b.replaceChildren(node('b', { textContent: sk.name }), node('i', { className: 'orb', textContent: (typeName(sk.type) || CAT[sk.cat] || '')[0] || '' }), row('次数', `${sk.left}/${sk.pp || 5}`), row(CAT[sk.cat], sk.cat === 2 ? '—' : sk.power || '—'));
        b.disabled = this.busy || sk.left <= 0; b.classList.toggle('out', sk.left <= 0); b.classList.toggle('big', !!sk.hidden); b.onclick = () => this.cast(i, k); el.appendChild(b);
      });
    });
  },
  // 结算：l 是倒下的一方。自动对战开着就停几秒自己开下一局
  end(l) {
    const w = 1 - l, name = s => petName(s.item.id) || String(s.item.id), R = $('result'), node = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
    this.over = { winner: w, turns: this.turn };
    R.className = w ? 'lose' : ''; R.querySelector('h2').textContent = w ? '战败' : '胜利';
    R.querySelector('p').textContent = `${name(this.sides[w])} 击败了 ${name(this.sides[l])} · 第 ${this.turn} 回合`;
    $('rsides').replaceChildren(...this.sides.map((s, i) => {
      const rows = [['造成伤害', s.st.dmg], ['最高一击', s.st.max ? `${s.st.maxName} ${s.st.max}` : '—'], ['出招', s.st.moves + ' 次'], ['暴击', s.st.crit + ' 次'], ['回复', s.st.heal], ['剩余体力', `${s.hp} / ${s.max}`]];
      const img = node('img', { alt: '' }); if (s.item.thumb?.length > 100) img.src = s.item.thumb;
      return node('section', { className: i === w ? 'win' : '' }, node('h5', {}, img, node('span', { textContent: name(s) }), node('u', { textContent: (i ? '对方 · ' : '我方 · ') + (i === w ? '胜' : '负') })), node('dl', {}, ...rows.flatMap(([k, v]) => [node('dt', { textContent: k }), node('dd', { textContent: v, title: v })])));
    }));
    R.hidden = false; this.ui();
    if (this.auto) setTimeout(() => this.over && this.auto && this.rematch(), 3500);
  },
  rematch() {   // 重新开始：双方回满重新上场
    if (this.attacker >= 0) return;
    this.fresh();
    this.sides.forEach(s => s.p && this.enter(s)); this.turn = 1; this.ko = false; this.next = 0; this.wait = .6; this.queue = []; this.pending = 0; this.skipT = 0; this.ui();
  },
};
document.querySelectorAll('.hp').forEach((el, i) => el.onclick = () => { battle.active = i; battle.ui(); renderList(); if (mobile.matches) setTab('list'); });   // 手机上点血条直接去精灵库挑
// 手机上对战栏一次只显示一方的技能
const showSide = i => { document.querySelectorAll('.bhead h4').forEach((h, k) => h.classList.toggle('cur', k === i)); document.querySelectorAll('.side').forEach((x, k) => x.classList.toggle('cur', k === i)); };
document.querySelectorAll('.bhead h4').forEach((h, i) => h.onclick = () => showSide(i)); showSide(0);
$('auto').onchange = e => { battle.auto = e.target.checked; battle.wait = 0; };
$('rematch').onclick = $('again').onclick = () => battle.rematch();
$('resultx').onclick = () => $('result').hidden = true;   // 收起结算看战场；之后点「重新开始」再开一局
$('nodmg').onchange = e => battle.demo = e.target.checked;
/* 属性克制表 */
const TYPES1 = Object.values(DATA.types).filter(v => v.length === 2);   // 单属性：[中文名, 英文名]
const mulKeys = (a, defs) => { const m = defs.map(d => DATA.rel[a]?.[d] ?? 1); return m.length < 2 ? m[0] : m[0] === 2 && m[1] === 2 ? 4 : m.includes(0) ? (m[0] + m[1]) / 4 : (m[0] + m[1]) / 2; };   // 和 effect() 同一套双属性算法
function chartCalc() {
  const defs = [$('cdef1').value, $('cdef2').value].filter(Boolean), out = $('calcout'), groups = {}; out.innerHTML = '';
  if (!defs.length) return;
  for (const [cn, k] of TYPES1) { const m = mulKeys(k, [...new Set(defs)]); if (m !== 1) (groups[m] ??= []).push([cn, k]); }
  for (const m of Object.keys(groups).map(Number).sort((x, y) => y - x)) { const d = document.createElement('div'); d.appendChild(Object.assign(document.createElement('b'), { textContent: '×' + m, className: m > 1 ? '' : m ? 'lo' : 'no' })); for (const [cn, k] of groups[m]) { const sp = Object.assign(document.createElement('span'), { textContent: cn }); sp.style.setProperty('--c', TYPE_COLOR[k] || '#5b6a8a'); d.appendChild(sp); } out.appendChild(d); }
  if (!out.children.length) out.textContent = '所有属性打它都是 1 倍';
}
function openChart() {
  const G = $('chartgrid');
  if (!G.children.length) {   // 第一次打开才把表画出来
    const N = TYPES1.length, WORD = m => m > 1 ? '克制' : !m ? '无效' : m < 1 ? '微弱' : '普通';
    // 表头：一个属性色的圆点加名字；点一下把它填进上面的「防守方」
    const tag = ([cn, k], cls) => { const d = Object.assign(document.createElement('div'), { className: 'h ' + cls, title: `看「${cn}」挨打是几倍`, onclick: () => { $('cdef1').value = k; $('cdef2').value = ''; chartCalc(); } }), i = document.createElement('i'); i.style.setProperty('--c', TYPE_COLOR[k] || '#5b6a8a'); d.append(i, Object.assign(document.createElement('span'), { textContent: cn })); return d; };
    G.style.gridTemplateColumns = `auto repeat(${N}, 23px)`; G.appendChild(Object.assign(document.createElement('div'), { className: 'h col corner' }));
    for (const t of TYPES1) G.appendChild(tag(t, 'col'));
    TYPES1.forEach((a, r) => { G.appendChild(tag(a, '')); TYPES1.forEach((d, c) => { const m = DATA.rel[a[1]]?.[d[1]] ?? 1, e = document.createElement('div'); e.className = (m > 1 ? 'x2' : m === 0 ? 'x0' : m < 1 ? 'xh' : '') + (r === c ? ' me' : ''); e._rc = [r, c, m]; G.appendChild(e); }); });
    // 鼠标所在的行、列提亮，说明栏写出这一格的意思
    const cell = (r, c) => G.children[(r + 1) * (N + 1) + c + 1], mark = (rc, on) => { if (!rc) return; const [r, c] = rc; for (let i = -1; i < N; i++) { cell(r, i).classList.toggle('hl', on); cell(i, c).classList.toggle('hl', on); } cell(r, c).classList.toggle('at', on); };
    let cur = null;
    G.onpointerover = e => { const rc = e.target._rc; if (rc === cur) return; mark(cur, false); mark(cur = rc || null, true); $('chartread').textContent = rc ? `${TYPES1[rc[0]][0]} 打 ${TYPES1[rc[1]][0]}　${WORD(rc[2])} ×${rc[2]}` : ''; };
    G.onpointerleave = () => { mark(cur, false); cur = null; $('chartread').textContent = ''; };
    for (const sel of [$('cdef1'), $('cdef2')]) { sel.add(new Option(sel.id === 'cdef1' ? '选一个属性' : '（单属性）', '')); for (const [cn, k] of TYPES1) sel.add(new Option(cn, k)); sel.onchange = chartCalc; }
  }
  const mine = state.cur?.kind === 'pet' ? (DATA.types[petInfo(state.cur.id)?.type] || []).slice(1) : [];   // 默认算当前这只精灵
  $('cdef1').value = mine[0] || ''; $('cdef2').value = mine[1] || ''; chartCalc(); $('chart').hidden = false;
}
$('chartbtn').onclick = openChart; $('chartx').onclick = () => $('chart').hidden = true;
$('chart').onclick = e => { if (e.target === $('chart')) $('chart').hidden = true; };
addEventListener('keydown', e => { if (e.key === 'Escape') $('chart').hidden = true; });
$('free').onchange = e => battle.free = e.target.checked;
async function setMode(m) {
  state.mode = m; document.body.classList.toggle('battle', m === 'battle');
  document.querySelectorAll('.mode button').forEach(b => b.classList.toggle('on', b.dataset.m === m));
  $('info').textContent = '';
  if (m === 'battle') {
    $('title').textContent = '对战模式';
    if (!battle.sides.some(s => s.p)) {   // 首次进入：当前精灵上左边，右边随机来一只
      const pets = [...library.values()].filter(x => x.kind === 'pet'), a = state.cur?.kind === 'pet' ? state.cur : pets[0], rest = pets.filter(x => x !== a);
      const b = rest[Math.random() * rest.length | 0];
      try { for (const x of [a, b]) if (x) await prepare(x); } catch (e) { $('info').textContent = `解析失败：${e.message}`; }
      if (a?.data) battle.assign(a, 0);
      if (b?.data) battle.assign(b, 1);
    }
    battle.ui();
  } else {
    glBegin(); $('title').textContent = '未选择动画'; render();
    if (!state.player) { const x = battle.sides.find(s => s.item)?.item; if (x) open(x); }   // 刷新后直接进的对战，回预览时接着看我方那只
  }
  renderList(); writeLink(); syncView();
}
document.querySelectorAll('.mode button').forEach(b => b.onclick = () => { if (b.dataset.m === 'gallery') return showGallery(true); showGallery(false); setMode(b.dataset.m); });
