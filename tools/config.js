// 从赛尔号配置包里提取精灵（含进化关系）、皮肤、技能（含先制等级）、技能效果、魂印、属性、克制关系和精灵分类，生成播放器内置的数据文件 data.js 和 data-moves.js
// 用法：node tools/config.js <pgame_configs_bytes 资源包> <输出目录> [配置版本号，写进 data.js 开头，定时任务靠它判断要不要更新]
//
// 配置表是游戏自定义的二进制格式，没有字段说明。小表（属性、克制）按结构完整解析；
// 大表（精灵、技能）字段太多，这里靠每条记录里相对位置固定的几段来定位，提取结果会和表头的记录总数核对：
//   monsters：[u32 攻击][u32][u32][u32 防御][名称][u32×3][u8 标志][可选：第五技能列表][u32][u32 性别][u32 体力][u32 ID]
//             [u8 标志][2 字节][u32 数量][技能 ID, 等级, 0, 0]×N [可选列表] … [u32 特攻][u32 特防][u8][u32 速度][u32][u32][u32 属性]
//   moves   ：[u32 命中][u32][u32][u32 类别][u32][2 字节][u32 ID][u32 PP][8 字节][名称][u32 威力][u32][可选列表×2][u32][u32 属性]
//   pet_skin：[u32 皮肤 ID][u32][u32 原精灵 ID][名称]，皮肤的对战动画包编号是 1400000 + 皮肤 ID
const fs = require('fs'), path = require('path');
const U = require('../unity.js');
const [src, out, version] = process.argv.slice(2);
if (!src || !out) { console.error('用法：node tools/config.js <pgame_configs_bytes> <输出目录>'); process.exit(1); }

const utf8 = new TextDecoder('utf-8', { fatal: true });
const u32 = (b, p) => p >= 0 && p + 4 <= b.length ? b.readUInt32LE(p) : 0xffffffff;
// 在 p 处读一个 [u16 长度][UTF-8] 字符串；不是合法的可见文本就返回 null
function strAt(b, p, max = 90) {
  if (p + 2 > b.length) return null;
  const n = b.readUInt16LE(p);
  if (n < 1 || n > max || p + 2 + n > b.length) return null;
  let s; try { s = utf8.decode(b.subarray(p + 2, p + 2 + n)); } catch (e) { return null; }
  return /^[^\x00-\x1f�]+$/.test(s) ? s : null;
}
// 顺序读取器，用于结构已知的小表
const reader = b => { let p = 0; const r = {
  u8: () => b[p++], u32: () => (p += 4, b.readUInt32LE(p - 4)), f32: () => (p += 4, b.readFloatLE(p - 4)),
  str: () => { const n = b.readUInt16LE(p); p += 2 + n; return b.toString('utf8', p - n, p); }, skip: n => (p += n, r) }; return r; };

// 可选列表：[u8 标志]，为 1 时后面是 [2 字节][u32 数量][每项 size 字节]
function optList(b, p, size, read) {
  if (b[p] !== 1) return { end: p + 1, items: [] };
  const n = u32(b, p + 3); if (n > 400) return null;
  return { end: p + 7 + n * size, items: Array.from({ length: n }, (_, i) => read(p + 7 + i * size)) };
}

function monsters(b, typeIds) {
  const total = u32(b, 2), rows = [], seen = new Set();
  for (let p = 6 + 16; p < b.length - 31; p++) {
    const name = strAt(b, p, 60); if (!name) continue;
    const e = p + 2 + b.readUInt16LE(p), flag = b[e + 12];
    if (flag > 1 || u32(b, p - 4) > 100000 || u32(b, p - 16) > 100000) continue;
    let q = e + 13, extra = [];                        // 部分精灵这里多一段第五技能列表
    if (flag) { const n = u32(b, q + 2); if (n > 200) continue; extra = Array.from({ length: n }, (_, i) => u32(b, q + 6 + i * 16)); q += 6 + 16 * n + 1; }
    const hp = u32(b, q + 8), id = u32(b, q + 12);
    if (id < 1 || hp > 100000 || seen.has(id)) continue;
    const row = { id, name, hp, atk: u32(b, p - 16), def: u32(b, p - 4), extra, sex: u32(b, q + 4) };   // 性别：0 无，1 雄，2 雌
    const evo = u32(b, e + 4), evoLv = u32(b, e + 8);   // 名称后面紧跟着：进化成谁、几级进化（不进化的是 0）
    if (evo > 0 && evo < 100000 && evo !== id && evoLv <= 200) Object.assign(row, { evo, evoLv });
    const learn = optList(b, q + 16, 16, o => [u32(b, o), u32(b, o + 4)]);   // [技能 ID, 学会等级]
    if (learn) {
      row.moves = learn.items;
      let t = learn.end + 1;                           // 后面还有一段可选列表：[u8 标志][u32 数量][20 字节×N]
      if (b[learn.end] === 1) { const n = u32(b, learn.end + 1); t = n > 400 ? -1 : learn.end + 5 + 20 * n; }
      const type = t < 0 ? 0 : u32(b, t + 31);
      if (typeIds.has(type) && u32(b, t + 10) < 100000) Object.assign(row, { spa: u32(b, t + 10), spd: u32(b, t + 14), spe: u32(b, t + 19), type });
    }
    seen.add(id); rows.push(row); p = q + 15;
  }
  return { total, rows };
}

function skins(b) {
  const total = u32(b, 2), rows = [], seen = new Set();
  for (let p = 6 + 12; p < b.length - 2; p++) {
    const name = strAt(b, p, 80); if (!name) continue;
    const id = u32(b, p - 12), pet = u32(b, p - 4);
    if (id < 1 || id > 100000 || pet < 1 || pet > 100000 || seen.has(id)) continue;
    seen.add(id); rows.push({ id: 1400000 + id, name, pet }); p += 2 + b.readUInt16LE(p);
  }
  return { total, rows };
}

// 技能效果表：… [u32 参数个数][补充说明][u32 ID][触发条件][说明模板][u32][分类标签] …，模板里的 {0} {1}… 用技能自带的参数替换
function skillEffects(b) {
  const total = u32(b, 1), rows = [], seen = new Set(), cjk = /[一-鿿]/;
  for (let p = 5; p < b.length - 14; p++) {
    const argc = u32(b, p); if (argc > 30) continue;
    const al = b.readUInt16LE(p + 4), alt = al ? strAt(b, p + 4, 900) : '';   // 部分效果在 ID 前还有一段补充说明
    if (alt === null) continue;
    const o = p + 6 + al, id = u32(b, o);
    if (id < 1 || id > 100000 || seen.has(id)) continue;
    const cl = b.readUInt16LE(o + 4), cond = cl ? strAt(b, o + 4, 300) : '';
    if (cond === null) continue;
    const q = o + 6 + cl, desc = strAt(b, q, 900);
    if (!desc || !cjk.test(desc)) continue;
    const e = q + 2 + b.readUInt16LE(q), tag = b.readUInt16LE(e + 4) ? strAt(b, e + 4, 40) : '';
    if (tag === null) continue;
    seen.add(id); rows.push({ id, argc, desc, tag, cond }); p = e + 5 + Buffer.byteLength(tag);
  }
  return { total, rows };
}
// 异常状态说明表：… [说明][u32×3][名称] …
function statusDes(b) {
  const total = u32(b, 2), rows = [], cjk = /[一-鿿]/;
  for (let p = 6; p < b.length - 16; p++) {
    const desc = strAt(b, p, 900); if (!desc || desc.length < 6 || !cjk.test(desc)) continue;
    const e = p + 2 + b.readUInt16LE(p), name = strAt(b, e + 12, 40);
    if (!name) continue;
    rows.push({ name, desc }); p = e + 13 + Buffer.byteLength(name);
  }
  return { total, rows };
}

// 效果说明表（effectInfo）：… [带图标标记的说明][u32][u32 效果 ID][纯文本说明] …  比 skill_effect 收录得全，说明文字以它为准
function effectInfo(b) {
  const total = u32(b, 2), map = {};
  for (let p = 6; p < b.length - 12; p++) {
    if (!strAt(b, p, 1500)) continue;
    const e = p + 2 + b.readUInt16LE(p), id = u32(b, e + 4), plain = strAt(b, e + 8, 1500);
    if (u32(b, e) > 10 || id < 1 || id > 100000 || !plain || map[id]) continue;
    map[id] = plain; p = e + 9 + Buffer.byteLength(plain);
  }
  return { total, map };
}
// 魂印表（petEffectIcon）：[带排版标记的说明][u32][u32 效果 ID][u32 序号][u32 第几档][u32 精灵 ID]，同一只精灵有几档的取最高一档
function soulMarks(b) {
  const r = reader(b).skip(1), out = {};
  for (let i = 0, n = r.u32(); i < n; i++) { const desc = r.str().replace(/<[^>]+>|\r/g, '').trim(); r.skip(12); const lv = r.u32(), pet = r.u32(); if (!(out[pet]?.lv > lv)) out[pet] = { lv, desc }; }
  return out;
}
// 词条表（effectag）：[u32 ID][名称]
function effectTags(b) { const r = reader(b).skip(1); return Array.from({ length: r.u32() }, () => ({ id: r.u32(), name: r.str() })); }
// 隐藏技能表：[u32 技能 ID][精灵名][技能名][u32 精灵 ID]
function hideMoves(b) {
  const r = reader(b).skip(2);
  return Array.from({ length: r.u32() }, () => { const move = r.u32(); r.str(); r.str(); return { pet: r.u32(), move }; });
}
// 特殊隐藏技能表：… [解锁条件][u32][u32 精灵 ID][u32 技能 ID][技能名] …
function spHideMoves(b) {
  const total = u32(b, 2), rows = [];
  for (let p = 6 + 8; p < b.length - 8; p++) {
    const name = strAt(b, p, 60); if (!name) continue;
    const pet = u32(b, p - 8), move = u32(b, p - 4);
    if (pet < 1 || pet > 100000 || move < 10001 || move > 200000) continue;
    rows.push({ pet, move }); p += 2 + b.readUInt16LE(p);
  }
  return { total, rows };
}

// 图鉴表：前面是一段推荐列表，后面每只精灵一条 [跳转目标][名称][说明][u32 ID]，连续排到表尾。
// 靠「名称和精灵表对得上」找到第一条，之后顺序往下读
function petbook(b, nameOf) {
  const str = p => { if (p + 2 > b.length) return null; const e = p + 2 + b.readUInt16LE(p); try { return e > b.length ? null : [utf8.decode(b.subarray(p + 2, e)), e]; } catch (err) { return null; } };
  const rec = p => { const j = str(p), n = j && str(j[1]), d = n && str(n[1]), id = d ? u32(b, d[1]) : 0; return id > 0 && id < 1e6 ? { jump: j[0], name: n[0], desc: d[0], id, end: d[1] + 4 } : null; };
  const ok = r => r && r.name && nameOf[r.id] === r.name;
  for (let p = 7; p < b.length; p++) {
    let r = rec(p); if (!ok(r) || !ok(rec(r.end))) continue;
    const rows = []; for (; r; r = rec(r.end)) rows.push(r);
    return rows;
  }
  return [];
}
// 性格表：[说明][说明][u32 序号][f32 倍率×5：特攻、特防、攻击、防御、速度][名称]，倍率是 1.1 / 0.9 / 1。
// 输出 [名称, 提升的能力, 降低的能力]，能力用 1–5 表示攻击、防御、特攻、特防、速度，0 是不增不减
function natures(b) {
  const r = reader(b).skip(2), ORDER = [3, 4, 1, 2, 5];
  return Array.from({ length: r.u32() }, () => { r.str(); r.str(); r.u32(); const m = ORDER.map(k => [k, r.f32()]), pick = f => (m.find(x => f(x[1])) || [0])[0]; return [r.str(), pick(v => v > 1.05), pick(v => v < .95)]; });
}
// boss 表：[u32 序号][u32 等级][技能列表][u32 精灵 ID][备注]
function bossInfo(b) {
  const r = reader(b).skip(1);
  return Array.from({ length: r.u32() }, () => { r.u32(); r.u32(); r.str(); const pet = r.u32(); r.str(); return pet; });
}
// 英灵殿：… [u8 1][u32 12][精灵 ID 字符串×12][u32][u32 年份] …，每年 12 只包月精灵，按月份排
function templeHeroes(b) {
  const out = {};
  for (let p = 5; p < b.length - 5; p++) {
    if (b[p] !== 1 || u32(b, p + 1) !== 12) continue;
    const ids = []; let q = p + 5;
    for (let s; ids.length < 12 && (s = strAt(b, q, 6)) && /^\d+$/.test(s); q += 2 + s.length) ids.push(+s);
    const y = u32(b, q + 4);
    if (ids.length === 12 && y > 2000 && y < 2100) { out[y] = ids; p = q; }
  }
  return out;
}
// VIP 月度精灵表：… [u32 12][u32 年份][u8 1][u32 12][道具 ID×12][u32 序号][u32 这一年 12 月的包月精灵] …
function yearEnds(b) {
  const out = {};
  for (let p = 6; p + 69 <= b.length; p++) { const y = u32(b, p + 4); if (u32(b, p) === 12 && y > 2000 && y < 2100 && b[p + 8] === 1 && u32(b, p + 9) === 12) out[y] = u32(b, p + 65); }
  return out;
}

const CATEGORY = { 1: 'phys', 2: 'spec', 4: 'stat' };
function moves(b, typeIds) {
  const total = u32(b, 3), rows = [], seen = new Set();
  for (let p = 7 + 26; p < b.length - 6; p++) {
    const name = strAt(b, p); if (!name) continue;
    const id = u32(b, p - 16), pp = u32(b, p - 12), cat = CATEGORY[u32(b, p - 26)], e = p + 2 + b.readUInt16LE(p);
    if (id < 10001 || pp > 200 || !cat || seen.has(id)) continue;
    const row = { id, name, cat, power: u32(b, e), pp, acc: u32(b, p - 38) };
    const pri = b.readInt32LE(e + 4); if (pri && Math.abs(pri) <= 10) row.pri = pri;   // 威力后面是先制等级
    // 两段可选列表 [u8 标志][u32 数量][i32×N]：技能效果 ID、效果参数（所有效果的参数依次排在一起）
    const list = q => b[q] !== 1 ? { end: q + 1, items: [] } : u32(b, q + 1) > 400 ? null : { end: q + 5 + 4 * u32(b, q + 1), items: Array.from({ length: u32(b, q + 1) }, (_, i) => b.readInt32LE(q + 5 + i * 4)) };
    const fx = list(e + 8), args = fx && list(fx.end), l2 = args ? args.end : -1;
    if (args) { row.fx = fx.items; row.args = args.items; }
    if (l2 > 0 && typeIds.has(u32(b, l2 + 4))) row.type = u32(b, l2 + 4);
    seen.add(id); rows.push(row); p = e + 3;
  }
  return { total, rows };
}

// 属性表：[属性组合][中文名][u8][u32 数量][英文名×N][u32 ID][u32 是否双属性]
function skillTypes(b) {
  const r = reader(b).skip(2);
  return Array.from({ length: r.u32() }, () => { r.str(); const cn = r.str(); r.u8(); const en = Array.from({ length: r.u32() }, r.str), id = r.u32(); r.u32(); return { id, cn, en }; });
}
// 克制表：每行 [u8][u32 数量][倍率 f32, 防守方属性]×N [攻击方属性]
function relation(b) {
  const r = reader(b).skip(2), rel = {};
  for (let i = 0, n = r.u32(); i < n; i++) { r.u8(); const row = Array.from({ length: r.u32() }, () => [r.f32(), r.str()]); rel[r.str()] = Object.fromEntries(row.map(([m, d]) => [d, m])); }
  return rel;
}

const sf = U.readSerialized(U.readBundle(new Uint8Array(fs.readFileSync(src)))[0].data), tables = {};
for (const o of sf.objects.values()) {
  if (o.type.nodes[0].type !== 'TextAsset') continue;
  const name = sf.readField(o, 'm_Name');
  if (['monsters', 'moves', 'pet_skin', 'skillTypes', 'typesRelation', 'skill_effect', 'effectDes', 'effectInfo', 'hide_moves', 'sp_hide_moves', 'petbook', 'bossInfo', 'templeHeroes', 'vip_month_monster', 'nature', 'petEffectIcon', 'effectag'].includes(name)) tables[name] = Buffer.from(sf.read(o, true).m_Script);
}
const types = skillTypes(tables.skillTypes), typeIds = new Set(types.map(t => t.id)), rel = relation(tables.typesRelation);
const m = monsters(tables.monsters, typeIds), s = moves(tables.moves, typeIds), k = skins(tables.pet_skin);
const fxTable = skillEffects(tables.skill_effect), status = statusDes(tables.effectDes), info = effectInfo(tables.effectInfo);
const hidden = hideMoves(tables.hide_moves), spHidden = spHideMoves(tables.sp_hide_moves);
// 每只精灵的隐藏技能（两张表合并去重）
const hideOf = {}; for (const h of [...hidden, ...spHidden.rows]) if (!(hideOf[h.pet] ??= []).includes(h.move)) hideOf[h.pet].push(h.move);
// 效果的参数个数：skill_effect 里有就用它，没有则按说明模板里出现的最大占位符推算
const fxArgc = Object.fromEntries(fxTable.rows.map(r => [r.id, r.argc])), fxTag = Object.fromEntries(fxTable.rows.map(r => [r.id, r.tag]));
const fxText = { ...Object.fromEntries(fxTable.rows.map(r => [r.id, r.desc])), ...info.map };
for (const id in fxText) fxArgc[id] ??= Math.max(-1, ...[...fxText[id].matchAll(/\{(\d+)\}/g)].map(x => +x[1])) + 1;
// 魂印的词条：配置表里魂印只有一段说明，没有挂词条，这里按说明里的关键字归到词条表的名目下（PVE、辅助、干扰这几个归不出来）。
// 控制类的异常状态从异常说明表里挑：说明写着「无法行动 / 攻击 / 出手」的
const STAT_RE = '(攻击|特攻|防御|特防|速度|命中|属性|双攻|双防)(等级)?', CLAUSE = '[^，；。\\n]*', CTL_NAMES = status.rows.filter(x => /无法(行动|攻击|出手)/.test(x.desc) && x.name.length < 5).map(x => x.name);
const SOUL_TAG = {
  强攻: /伤害(额外)?(提升|增加|翻倍)|威力(提升|增加|翻倍)|致命一击/, 护盾: /护盾/, 减伤: /伤害(额外)?(减少|降低)/, 恢复: new RegExp(`恢复|吸取${CLAUSE}体力`),
  免伤: new RegExp(`免疫${CLAUSE}伤害|抵挡`), 免疫异常: new RegExp(`免疫${CLAUSE}异常`), 消回合: new RegExp(`消除${CLAUSE}回合类?效果`), 先制: /先制\+|必定先手/,
  控制: new RegExp(`(对手|对方)${CLAUSE}(${CTL_NAMES.join('|')})`), 强化: new RegExp(STAT_RE + '\\+\\d|自身提升\\d+点'), 弱化: new RegExp(STAT_RE + '-\\d'), 封属: new RegExp(`属性技能${CLAUSE}(无效|无法)|无法使用属性技能`),
  额外伤害: /固定伤害|百分比伤害|真实伤害/, 减pp: /PP值?(归零|-\d|减少)/i, 护罩: /护罩/, 闪避: /闪避/, 体力上限: /体力上限/,
};
const soul = soulMarks(tables.petEffectIcon), tagList = effectTags(tables.effectag);
const soulTags = Object.fromEntries(Object.entries(soul).map(([pet, x]) => [pet, tagList.filter(t => SOUL_TAG[t.name]?.test(x.desc)).map(t => t.id)]));
// 精灵分类。配置表里没有现成的分类字段，从这几处拼出来：
//   fee / month / peak：图鉴说明开头写着「2026年年费精灵」「2026年包月精灵」「2022年1月巅峰圣战精灵」；英灵殿另有 2015–2019 每年的包月名单。
//                巅峰圣战只有 2020–2023 年写得全，更早的零星几只，之后的说明里不再写。
//                说明里没写年份的按编号推：编号按上线先后递增，不超过某年 12 月包月精灵的就算那一年
//                （写着「十二月」的会排在当年 12 月包月精灵后面一点，往前挪十来个编号再推）
//   stage：图鉴的跳转目标是专属关卡面板（153201）的，也就是有自己获取关卡的精灵，每周主打的基本都在里面
//   boss ：boss 表里出现过的精灵
// 前四类把同一条进化线上的形态一起算上
const book = petbook(tables.petbook, Object.fromEntries(m.rows.map(r => [r.id, r.name]))), temple = templeHeroes(tables.templeHeroes);
const ends = { ...Object.fromEntries(Object.entries(temple).map(([y, ids]) => [y, ids[11]])), ...yearEnds(tables.vip_month_monster) }, years = Object.keys(ends).map(Number).sort((a, b) => a - b);
const yearOf = id => years.find(y => ends[y] >= id) ?? years.at(-1) + 1;
const RULES = { fee: /20\d\d年年费/, month: /包月(专属)?精灵/, peak: /巅峰圣战(月度)?精灵/ }, STAGE_PANEL = '153201';
const cat = { fee: {}, month: {}, peak: {}, stage: {} };
for (const r of book) {
  for (const k in RULES) if (RULES[k].test(r.desc)) cat[k][r.id] = +(r.desc.match(/(20\d\d)年/)?.[1] ?? yearOf(/十二月/.test(r.desc) ? r.id - 12 : r.id));
  if (r.jump.split('/')[0] === STAGE_PANEL) cat.stage[r.id] = 0;
}
for (const [y, ids] of Object.entries(temple)) for (const id of ids) cat.month[id] = +y;
const evoNext = Object.fromEntries(m.rows.filter(r => r.evo).map(r => [r.id, r.evo])), evoPrev = {};
for (const a in evoNext) (evoPrev[evoNext[a]] ??= []).push(+a);
const family = (id, out = new Set()) => { if (!out.has(id)) { out.add(id); if (evoNext[id]) family(evoNext[id], out); (evoPrev[id] || []).forEach(x => family(x, out)); } return out; };
for (const k in cat) for (const [id, y] of Object.entries(cat[k])) for (const f of family(+id)) cat[k][f] ??= y;
const bosses = [...new Set(bossInfo(tables.bossInfo))].sort((a, b) => a - b), nature = natures(tables.nature);
const SEX = { male: 1, female: 2 }, sexIds = v => m.rows.filter(r => r.sex === v).map(r => r.id);
const pct = (rows, f) => (rows.filter(f).length / rows.length * 100).toFixed(1) + '%';
console.log(`属性 ${types.length} 种，克制表 ${Object.keys(rel).length} 行`);
console.log(`精灵：提取 ${m.rows.length} / 表内 ${m.total}，其中有属性和六项种族值的 ${pct(m.rows, r => r.type)}，有技能列表的 ${pct(m.rows, r => r.moves?.length)}`);
console.log(`技能：提取 ${s.rows.length} / 表内 ${s.total}，其中有属性的 ${pct(s.rows, r => r.type)}`);
console.log(`皮肤：提取 ${k.rows.length} / 表内 ${k.total}`);
console.log(`技能效果：说明 ${Object.keys(info.map).length} / 表内 ${info.total}，参数定义 ${fxTable.rows.length}；带效果的技能 ${pct(s.rows, r => r.fx?.length)}，其中效果都能查到说明的 ${pct(s.rows.filter(r => r.fx?.length), r => r.fx.every(e => fxText[e]))}`);
console.log(`异常状态说明 ${status.rows.length} / 表内 ${status.total}；隐藏技能 ${hidden.length} 条，特殊隐藏技能 ${spHidden.rows.length} / 表内 ${spHidden.total}，涉及精灵 ${Object.keys(hideOf).length} 只`);

console.log(`魂印 ${Object.keys(soul).length} 只，其中归出词条的 ${pct(Object.values(soulTags), t => t.length)}；词条 ${tagList.length} 种，控制类异常 ${CTL_NAMES.length} 种`);
console.log(`图鉴 ${book.length} 条；分类：年费 ${Object.keys(cat.fee).length}，包月 ${Object.keys(cat.month).length}，巅峰圣战 ${Object.keys(cat.peak).length}，专属关卡 ${Object.keys(cat.stage).length}，Boss ${bosses.length}，雄 ${sexIds(SEX.male).length}，雌 ${sexIds(SEX.female).length}；年份 ${years[0]}–${years.at(-1)}；性格 ${nature.length} 种`);
// 配置表格式变了的话，上面靠位置猜的解析会大面积落空：这时宁可失败，也不要写出一份残缺的数据（定时任务会直接提交结果）
if (m.rows.length < m.total * .98 || s.rows.length < s.total * .98 || k.rows.length < k.total * .98 || book.length < 4000 || nature.length < 20 || Object.keys(soul).length < 800 || tagList.length < 10) { console.error('提取到的数据明显不全，配置表格式可能变了，没有写入'); process.exit(1); }

fs.mkdirSync(out, { recursive: true });
const tname = Object.fromEntries(types.map(t => [t.id, t.cn]));
const tsv = (rows, cols) => cols.join('\t') + '\n' + rows.map(r => cols.map(c => r[c] ?? '').join('\t')).join('\n') + '\n';
fs.writeFileSync(path.join(out, 'monsters.tsv'), tsv(m.rows.map(r => ({ ...r, type: tname[r.type], moves: r.moves?.map(x => x[0]).join(',') })), ['id', 'name', 'type', 'hp', 'atk', 'def', 'spa', 'spd', 'spe', 'moves']));
fs.writeFileSync(path.join(out, 'moves.tsv'), tsv(s.rows.map(r => ({ ...r, type: tname[r.type] })), ['id', 'name', 'cat', 'type', 'power', 'pp', 'acc']));
fs.writeFileSync(path.join(out, 'skins.tsv'), tsv(k.rows, ['id', 'name', 'pet']));

// 播放器内置数据，分两个文件（都放到仓库根目录）。用数组而不是对象存每条记录，体积小一半。
// data.js 是列表、筛选、种族值要用的，页面一打开就加载：
//   pets ：ID → [名称, 属性, 体力, 攻击, 防御, 特攻, 特防, 速度]
//   skins：动画包编号 → [皮肤名, 原精灵 ID]
//   evo  ：精灵 ID → [进化成的精灵 ID, 进化等级]（只收会进化的）
//   cat  ：精灵分类。fee 年费、month 包月、peak 巅峰圣战：精灵 ID → 年份；stage 有专属关卡的、boss 当过 Boss 的、male 雄性、female 雌性：精灵 ID 列表
//   natures：性格，[名称, 提升的能力, 降低的能力]，能力 1–5 是攻击、防御、特攻、特防、速度，0 是不增不减
//   types：属性 ID → [中文名, 英文名…]；rel：攻击方英文名 → { 防守方英文名: 倍率 }，倍率为 1 的省略
// data-moves.js 是技能相关的，占了总量的八成多，页面画出来以后才在后台加载：
//   moves：ID → [名称, 类别(0 物理 1 特殊 2 属性), 威力, PP, 属性, 命中, 效果 ID 列表, 效果参数列表]（没有效果的技能省略后两项）
//   pri  ：技能 ID → 先制等级（只收不为 0 的）
//   fx   ：效果 ID → [参数个数, 分类标签]。效果的说明文字单独放在 text.js 里，页面要用时才加载
//   learn：精灵 ID → [可学技能 ID（按学会等级从低到高，第五技能在最后）, 隐藏技能 ID（没有则省略）]
//   soul ：有魂印的精灵 ID → 魂印的词条 ID 列表（按说明的关键字归纳的；说明文字同样在 text.js）；tags：词条 ID → 名称
const data = {
  pets: Object.fromEntries(m.rows.map(r => [r.id, [r.name, r.type || 0, r.hp, r.atk, r.def, r.spa ?? r.atk, r.spd ?? r.def, r.spe ?? 0]])),
  skins: Object.fromEntries(k.rows.map(r => [r.id, [r.name, r.pet]])),
  evo: Object.fromEntries(m.rows.filter(r => r.evo).map(r => [r.id, [r.evo, r.evoLv]])),
  cat: { fee: cat.fee, month: cat.month, peak: cat.peak, stage: Object.keys(cat.stage).map(Number), boss: bosses, male: sexIds(SEX.male), female: sexIds(SEX.female) },
  natures: nature,
  types: Object.fromEntries(types.map(t => [t.id, [t.cn, ...t.en]])),
  rel: Object.fromEntries(Object.entries(rel).map(([a, row]) => [a, Object.fromEntries(Object.entries(row).filter(([, v]) => v !== 1))])),
};
const more = {
  moves: Object.fromEntries(s.rows.map(r => [r.id, [r.name, ['phys', 'spec', 'stat'].indexOf(r.cat), r.power, r.pp, r.type || 0, r.acc, ...(r.fx?.length ? [r.fx, r.args] : [])]])),
  pri: Object.fromEntries(s.rows.filter(r => r.pri).map(r => [r.id, r.pri])),
  fx: Object.fromEntries(Object.keys(fxArgc).map(id => [id, [fxArgc[id], fxTag[id] || '']])),
  learn: Object.fromEntries(m.rows.filter(r => r.moves?.length || r.extra.length || hideOf[r.id]).map(r => [r.id, [[...(r.moves || []).sort((a, b) => a[1] - b[1]).map(x => x[0]), ...r.extra], ...(hideOf[r.id] ? [hideOf[r.id]] : [])]])),
  soul: soulTags, tags: Object.fromEntries(tagList.map(t => [t.id, t.name])),
};
const head = `// 由 tools/config.js 从游戏配置表生成${version ? `（版本 ${version}）` : ''}，请勿手改\n`;
fs.writeFileSync(path.join(out, 'data.js'), `${head}window.SEER_DATA = ${JSON.stringify(data)};\n`);
fs.writeFileSync(path.join(out, 'data-moves.js'), `${head}window.SEER_MOVES = ${JSON.stringify(more)};\n`);
// text.js：技能效果的说明模板、异常状态说明和魂印说明。打开技能面板或进入对战时才加载
const text = { fx: fxText, status: Object.fromEntries(status.rows.map(x => [x.name, x.desc])), soul: Object.fromEntries(Object.entries(soul).map(([pet, x]) => [pet, x.desc])) };
fs.writeFileSync(path.join(out, 'text.js'), `${head}window.SEER_TEXT = ${JSON.stringify(text)};\n`);
console.log(`已写入 ${out}，data-moves.js 收录技能 ${Object.keys(more.moves).length} 个`);
