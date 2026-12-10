// 把 Unity 资源包拆成一个个文件：node tools/unpack.js <资源包目录> <输出目录>
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const U = require('../unity.js');
const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error('用法：node tools/unpack.js <资源包目录> <输出目录>'); process.exit(1); }

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]), b = Buffer.alloc(8 + body.length);
  b.writeUInt32BE(data.length, 0); body.copy(b, 4); b.writeUInt32BE(zlib.crc32(body), 4 + body.length);
  return b;
};
function png(tex) {   // Unity 贴图首行在底部，这里翻成自上而下
  const w = tex.m_Width, h = tex.m_Height, rgba = U.decodeTexture(tex), raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) raw.set(rgba.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * (w * 4 + 1) + 1);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
const safe = s => String(s).replace(/[^\w一-鿿.-]/g, '_').slice(0, 60);
const json = v => JSON.stringify(v, (k, x) => x instanceof Uint8Array ? `<${x.length} 字节>` : x, 1);

for (const fn of fs.readdirSync(src).sort()) {
  const file = path.join(src, fn);
  if (!fs.statSync(file).isFile()) continue;
  let nodes; try { nodes = U.readBundle(new Uint8Array(fs.readFileSync(file))); } catch (e) { continue; }
  const dir = path.join(out, fn); fs.mkdirSync(dir, { recursive: true });
  const rows = [];
  for (const node of nodes) {
    let sf; try { sf = U.readSerialized(node.data); } catch (e) { fs.writeFileSync(path.join(dir, safe(node.path)), node.data); continue; }
    for (const o of sf.objects.values()) {
      const type = o.type.nodes[0].type, v = sf.read(o), name = safe(v.m_Name || o.pathID);
      let f = `${type}_${name}`, data;
      if (type === 'Texture2D') { f += '.png'; data = png(v); }
      else if (type === 'TextAsset') { f += String(v.m_Script).trimStart()[0] === '{' ? '.json' : '.txt'; data = Buffer.from(v.m_Script); }
      else { f += '.json'; data = json(v); }
      while (fs.existsSync(path.join(dir, f))) f = f.replace(/(\.\w+)$/, `_${o.pathID}$1`);
      fs.writeFileSync(path.join(dir, f), data);
      rows.push(`${f}\t${(Buffer.byteLength(data) / 1024).toFixed(1)} KB`);
    }
  }
  fs.writeFileSync(path.join(dir, '_目录.txt'), rows.sort().join('\n') + '\n');
  console.log(fn, rows.length, '个对象');
}
