// 解析 YooAsset 资源清单（1.5.x 二进制格式），输出「包名 ↔ 文件 hash」列表
// 用法：node tools/manifest.js <清单.bytes> [输出.tsv 或 输出.js]
//   输出 .tsv：完整列表；输出 .js：给播放器下载入口用的「精灵 ID → hash」对照表（仓库根目录的 hashes.js，由 GitHub Actions 定时生成）。
//   输出的 .js 已经存在时会和它对照，把这一版多出来的精灵记进 news（最近 8 次更新，新的在前），播放器的「最近更新」用
const fs = require('fs');
const [src, out] = process.argv.slice(2);
if (require.main === module && !src) { console.error('用法：node tools/manifest.js <清单.bytes> [输出.tsv]'); process.exit(1); }

function parse(b) {
  let p = 0;
  const u8 = () => b[p++], u16 = () => (p += 2, b.readUInt16LE(p - 2)), u32 = () => (p += 4, b.readUInt32LE(p - 4)), i32 = () => (p += 4, b.readInt32LE(p - 4));
  const i64 = () => (p += 8, Number(b.readBigInt64LE(p - 8))), str = () => { const n = u16(); p += n; return b.toString('utf8', p - n, p); };
  const list = fn => Array.from({ length: u16() }, fn);
  if (u32() !== 0x594f4f) throw new Error('不是 YooAsset 清单');
  const m = { fileVersion: str(), addressable: !!u8(), locationToLower: !!u8(), includeGUID: !!u8(), nameStyle: i32(), name: str(), version: str() };
  m.assets = Array.from({ length: i32() }, () => ({ address: m.addressable ? str() : '', path: str(), guid: m.includeGUID ? str() : '', bundle: i32(), depends: list(i32) }));
  m.bundles = Array.from({ length: i32() }, () => ({ name: str(), unityCRC: u32(), hash: str(), crc: str(), size: i64(), raw: !!u8(), loadMethod: u8(), refs: list(i32) }));   // refs：引用了本包的其他包
  if (p !== b.length) throw new Error(`清单格式不符：解析到 ${p}，文件长 ${b.length}`);
  return m;
}

if (require.main !== module) return void (module.exports = { parse });
const m = parse(fs.readFileSync(src));
const mb = n => (n / 1048576).toFixed(1) + ' MB';
console.log(`${m.name}  版本 ${m.version}  格式 ${m.fileVersion}`);
console.log(`资源 ${m.assets.length} 个，资源包 ${m.bundles.length} 个，合计 ${mb(m.bundles.reduce((a, x) => a + x.size, 0))}`);
if (out && out.endsWith('.js')) {
  // 播放器下载入口用的对照表：精灵 ID → [文件 hash, 大小]。即仓库根目录的 hashes.js
  const pets = Object.fromEntries(m.bundles.filter(b => /^ppets_\d+$/.test(b.name)).map(b => [b.name.slice(6), [b.hash, b.size]]));
  let news = [];
  try {
    const old = JSON.parse(fs.readFileSync(out, 'utf8').replace(/^[^{]*/, '').replace(/;\s*$/, '')), ids = Object.keys(pets).filter(id => !old.pets[id]).map(Number);
    news = old.news || [];
    if (old.version !== m.version && ids.length && ids.length < 500) news = [{ version: m.version, ids }, ...news].slice(0, 8);   // 一次多出几百只多半是清单格式变了，不记
  } catch (e) {}
  fs.writeFileSync(out, `window.SEER_HASH = ${JSON.stringify({ name: m.name, version: m.version, pets, news })};\n`);
  console.log('已写入', out, '共', Object.keys(pets).length, '只', news[0]?.version === m.version ? `，这一版新增 ${news[0].ids.length} 只` : '');
} else if (out) {
  const by = {}; for (const a of m.assets) (by[a.bundle] ??= []).push(a.path);
  fs.writeFileSync(out, 'bundle\thash\tsize\tassets\n' + m.bundles.map((x, i) => [x.name, x.hash, x.size, (by[i] || []).join(',')].join('\t')).join('\n') + '\n');
  console.log('已写入', out);
}
