/* 纯前端 Unity AssetBundle 解析：UnityFS 容器 + LZ4 + SerializedFile 类型树 + DXT 贴图解码 */
(function (root) {
  const dec = new TextDecoder();

  // Unity 内置公共字符串表（类型树里偏移最高位为 1 时引用这里）
  const COMMON = (() => {
    const m = {}; let o = 0;
    for (const s of ('AABB|AnimationClip|AnimationCurve|AnimationState|Array|Base|BitField|bitset|bool|char|ColorRGBA|Component|data|deque|double|dynamic_array|FastPropertyName|first|float|Font|GameObject|Generic Mono|GradientNEW|GUID|GUIStyle|int|list|long long|map|Matrix4x4f|MdFour|MonoBehaviour|MonoScript|m_ByteSize|m_Curve|m_EditorClassIdentifier|m_EditorHideFlags|m_Enabled|m_ExtensionPtr|m_GameObject|m_Index|m_IsArray|m_IsStatic|m_MetaFlag|m_Name|m_ObjectHideFlags|m_PrefabInternal|m_PrefabParentObject|m_Script|m_StaticEditorFlags|m_Type|m_Version|Object|pair|PPtr<Component>|PPtr<GameObject>|PPtr<Material>|PPtr<MonoBehaviour>|PPtr<MonoScript>|PPtr<Object>|PPtr<Prefab>|PPtr<Sprite>|PPtr<TextAsset>|PPtr<Texture>|PPtr<Texture2D>|PPtr<Transform>|Prefab|Quaternionf|Rectf|RectInt|RectOffset|second|set|short|size|SInt16|SInt32|SInt64|SInt8|staticvector|string|TextAsset|TextMesh|Texture|Texture2D|Transform|TypelessData|UInt16|UInt32|UInt64|UInt8|unsigned int|unsigned long long|unsigned short|vector|Vector2f|Vector3f|Vector4f|m_ScriptingClassIdentifier|Gradient|Type*|int2_storage|int3_storage|BoundsInt|m_CorrespondingSourceObject|m_PrefabInstance|m_PrefabAsset|FileSize|Hash128|RenderingLayerMask|fixed_array|EntityId|LoadableObjectId|LoadableSceneId').split('|')) { m[o] = s; o += s.length + 1; }
    return m;
  })();

  class Reader {
    constructor(u8, le = false) { this.u8 = u8; this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); this.p = 0; this.le = le; }
    u8_() { return this.u8[this.p++]; }
    i8() { return this.dv.getInt8(this.p++); }
    bool() { return this.u8[this.p++] !== 0; }
    u16() { const v = this.dv.getUint16(this.p, this.le); this.p += 2; return v; }
    i16() { const v = this.dv.getInt16(this.p, this.le); this.p += 2; return v; }
    u32() { const v = this.dv.getUint32(this.p, this.le); this.p += 4; return v; }
    i32() { const v = this.dv.getInt32(this.p, this.le); this.p += 4; return v; }
    i64() { const v = this.dv.getBigInt64(this.p, this.le); this.p += 8; return v; }
    u64() { const v = this.dv.getBigUint64(this.p, this.le); this.p += 8; return v; }
    f32() { const v = this.dv.getFloat32(this.p, this.le); this.p += 4; return v; }
    f64() { const v = this.dv.getFloat64(this.p, this.le); this.p += 8; return v; }
    bytes(n) { const v = this.u8.subarray(this.p, this.p + n); this.p += n; return v; }
    cstr() { let e = this.p; while (this.u8[e]) e++; const s = dec.decode(this.u8.subarray(this.p, e)); this.p = e + 1; return s; }
    align(n) { this.p = Math.ceil(this.p / n) * n; }
  }

  function lz4(src, size) {
    const dst = new Uint8Array(size); let s = 0, d = 0;
    const more = n => { let b; do { b = src[s++]; n += b; } while (b === 255); return n; };
    while (s < src.length) {
      const tok = src[s++];
      let lit = tok >> 4; if (lit === 15) lit = more(lit);
      dst.set(src.subarray(s, s + lit), d); s += lit; d += lit;
      if (s >= src.length) break;
      const off = src[s] | src[s + 1] << 8; s += 2;
      let len = tok & 15; if (len === 15) len = more(len); len += 4;
      if (off >= len) { dst.copyWithin(d, d - off, d - off + len); d += len; }
      else for (const end = d + len; d < end; d++) dst[d] = dst[d - off];
    }
    return dst;
  }
  const decompress = (src, size, type) => {
    if (type === 0) return src;
    if (type === 2 || type === 3) return lz4(src, size);
    throw new Error(`不支持的压缩方式 ${type}（LZMA）`);
  };

  // UnityFS 容器 → [{path, data}]
  function readBundle(u8) {
    const r = new Reader(u8);
    if (r.cstr() !== 'UnityFS') throw new Error('不是 UnityFS 资源包');
    const ver = r.u32(); r.cstr(); r.cstr();
    r.i64(); const csize = r.u32(), usize = r.u32(), flags = r.u32();
    if (ver >= 7) r.align(16);
    const atEnd = flags & 0x80;
    const info = new Reader(decompress(atEnd ? u8.subarray(u8.length - csize) : r.bytes(csize), usize, flags & 0x3f));
    if (!atEnd && flags & 0x200) r.align(16);
    info.p = 16;
    const blocks = Array.from({ length: info.i32() }, () => ({ u: info.u32(), c: info.u32(), f: info.u16() }));
    const nodes = Array.from({ length: info.i32() }, () => ({ off: Number(info.i64()), size: Number(info.i64()), flags: info.u32(), path: info.cstr() }));
    const data = new Uint8Array(blocks.reduce((a, b) => a + b.u, 0));
    let d = 0;
    for (const b of blocks) { data.set(decompress(r.bytes(b.c), b.u, b.f & 0x3f), d); d += b.u; }
    return nodes.map(n => ({ path: n.path, data: data.subarray(n.off, n.off + n.size) }));
  }

  // SerializedFile：类型表 + 对象表
  function readSerialized(u8) {
    const r = new Reader(u8);
    let ver, dataOffset;
    r.u32(); r.u32(); ver = r.u32(); dataOffset = r.u32();
    let le = true;
    if (ver >= 9) { le = r.u8_() === 0; r.p += 3; }
    if (ver >= 22) { r.u32(); r.i64(); dataOffset = Number(r.i64()); r.i64(); }
    if (ver < 17) throw new Error(`SerializedFile 版本 ${ver} 太旧，暂不支持`);
    r.le = le;
    r.cstr(); r.i32();
    const typeTree = r.bool();
    const readType = ref => {
      const t = { classID: r.i32() };
      r.bool(); const sti = r.i16();
      if ((ref && sti >= 0) || t.classID === 114) r.p += 16;
      r.p += 16;
      if (typeTree) {
        const n = r.i32(), sbs = r.i32(), sz = ver >= 19 ? 32 : 24;
        const nr = new Reader(u8, le); nr.p = r.p; r.p += n * sz;
        const sb = r.bytes(sbs);
        const sr = new Reader(sb);
        const str = o => { if (o & 0x80000000) return COMMON[o & 0x7fffffff] ?? String(o & 0x7fffffff); sr.p = o; return sr.cstr(); };
        t.nodes = Array.from({ length: n }, () => {
          nr.u16(); const level = nr.u8_(); nr.u8_();
          const v = { level, type: str(nr.u32()), name: str(nr.u32()), children: [] };
          nr.i32(); nr.i32(); v.meta = nr.i32(); if (ver >= 19) nr.p += 8;
          return v;
        });
        const stack = [];
        for (const nd of t.nodes) { if (nd.level) stack[nd.level - 1].children.push(nd); stack[nd.level] = nd; }
        if (ver >= 21) { if (ref) { r.cstr(); r.cstr(); r.cstr(); } else { const c = r.i32(); r.p += c * 4; } }
      }
      return t;
    };
    const types = Array.from({ length: r.i32() }, () => readType(false));
    const objects = new Map();
    for (let i = 0, n = r.i32(); i < n; i++) {
      r.align(4);
      const pathID = r.i64().toString(), start = ver >= 22 ? Number(r.i64()) : r.u32(), size = r.u32(), type = types[r.i32()];
      objects.set(pathID, { pathID, classID: type.classID, type, start: dataOffset + start, size });
    }
    const read = (obj, raw = false) => {
      if (!obj.type.nodes) throw new Error('资源包没有内嵌类型树，无法解析');
      const rr = new Reader(u8, le); rr.p = obj.start;
      rawStrings = raw;
      try { return readValue(rr, obj.type.nodes[0]); } finally { rawStrings = false; }
    };
    // 只顺序读到某个顶层字段为止（避免为了取名字解析整个大对象）
    // buf：只含这个对象开头一段数据的缓冲区（peek 用），不传则从整个文件里读
    const readField = (obj, name, buf) => {
      const rr = new Reader(buf || u8, le); rr.p = buf ? 0 : obj.start;
      for (const c of obj.type.nodes[0].children) { const v = readValue(rr, c); if (c.name === name) return v; }
    };
    const fieldNames = obj => new Set((obj.type.nodes || []).filter(n => n.level === 1).map(n => n.name));
    return { objects, read, readField, fieldNames };
  }

  let rawStrings = false;   // 为真时字符串字段返回原始字节（TextAsset 里存二进制时用）
  function readValue(r, n) {
    let v;
    switch (n.type) {
      case 'SInt8': v = r.i8(); break;
      case 'UInt8': case 'char': v = r.u8_(); break;
      case 'bool': v = r.bool(); break;
      case 'SInt16': case 'short': v = r.i16(); break;
      case 'UInt16': case 'unsigned short': v = r.u16(); break;
      case 'SInt32': case 'int': case 'Type*': v = r.i32(); break;
      case 'UInt32': case 'unsigned int': v = r.u32(); break;
      case 'SInt64': case 'long long': v = r.i64().toString(); break;
      case 'UInt64': case 'unsigned long long': case 'FileSize': v = r.u64().toString(); break;
      case 'float': v = r.f32(); break;
      case 'double': v = r.f64(); break;
      case 'string': v = r.bytes(r.i32()); if (!rawStrings) v = dec.decode(v); r.align(4); break;
      case 'TypelessData': v = r.bytes(r.i32()); break;
      case 'map': {
        const arr = n.children[0], pair = arr.children[1];
        v = Array.from({ length: r.i32() }, () => [readValue(r, pair.children[0]), readValue(r, pair.children[1])]);
        if (arr.meta & 0x4000) r.align(4);
        break;
      }
      default: {
        const arr = n.type === 'Array' ? n : n.children[0]?.type === 'Array' ? n.children[0] : null;
        if (arr) {
          const el = arr.children[1], len = r.i32();
          if (el.type === 'UInt8' || el.type === 'char') v = r.bytes(len);
          else { v = new Array(len); for (let i = 0; i < len; i++) v[i] = readValue(r, el); }
          if (arr.meta & 0x4000) r.align(4);
        } else {
          v = {};
          for (const c of n.children) v[c.name] = readValue(r, c);
        }
      }
    }
    if (n.meta & 0x4000) r.align(4);
    return v;
  }

  // 贴图 → RGBA（行序与 Unity 一致：第一行是图片底边）
  function decodeTexture(tex) {
    const { m_Width: w, m_Height: h, m_TextureFormat: fmt } = tex, src = tex['image data'];
    const out = new Uint8Array(w * h * 4);
    if (fmt === 4) out.set(src.subarray(0, out.length));                                         // RGBA32
    else if (fmt === 5) for (let i = 0; i < w * h; i++) out.set([src[i * 4 + 1], src[i * 4 + 2], src[i * 4 + 3], src[i * 4]], i * 4); // ARGB32
    else if (fmt === 3) for (let i = 0; i < w * h; i++) out.set([src[i * 3], src[i * 3 + 1], src[i * 3 + 2], 255], i * 4);           // RGB24
    else if (fmt === 10 || fmt === 12) dxt(src, w, h, fmt === 12, out);
    else throw new Error(`暂不支持的贴图格式 ${fmt}`);
    return out;
  }

  function dxt(src, w, h, hasAlpha, out) {
    const bs = hasAlpha ? 16 : 8, col = new Uint8Array(16), al = new Uint8Array(8);
    const rgb = (c, o) => { col[o] = (c >> 11 & 31) * 255 / 31; col[o + 1] = (c >> 5 & 63) * 255 / 63; col[o + 2] = (c & 31) * 255 / 31; col[o + 3] = 255; };
    let p = 0;
    for (let by = 0; by < h; by += 4) for (let bx = 0; bx < w; bx += 4, p += bs) {
      let lo = 0, hi = 0, cp = p;
      if (hasAlpha) {
        const a0 = al[0] = src[p], a1 = al[1] = src[p + 1];
        for (let i = 2; i < 8; i++) al[i] = a0 > a1 ? ((8 - i) * a0 + (i - 1) * a1) / 7 : i < 6 ? ((6 - i) * a0 + (i - 1) * a1) / 5 : i === 6 ? 0 : 255;
        lo = src[p + 2] | src[p + 3] << 8 | src[p + 4] << 16; hi = src[p + 5] | src[p + 6] << 8 | src[p + 7] << 16; cp = p + 8;
      }
      const c0 = src[cp] | src[cp + 1] << 8, c1 = src[cp + 2] | src[cp + 3] << 8;
      rgb(c0, 0); rgb(c1, 4);
      for (let k = 0; k < 3; k++) {
        if (c0 > c1 || hasAlpha) { col[8 + k] = (2 * col[k] + col[4 + k]) / 3; col[12 + k] = (col[k] + 2 * col[4 + k]) / 3; }
        else { col[8 + k] = (col[k] + col[4 + k]) / 2; col[12 + k] = 0; }
      }
      col[11] = 255; col[15] = c0 > c1 || hasAlpha ? 255 : 0;
      const bits = (src[cp + 4] | src[cp + 5] << 8 | src[cp + 6] << 16 | src[cp + 7] << 24) >>> 0;
      for (let i = 0; i < 16; i++) {
        const x = bx + (i & 3), y = by + (i >> 2);
        if (x >= w || y >= h) continue;
        const o = (y * w + x) * 4, ci = (bits >>> (i * 2) & 3) * 4;
        out[o] = col[ci]; out[o + 1] = col[ci + 1]; out[o + 2] = col[ci + 2];
        out[o + 3] = hasAlpha ? al[i < 8 ? lo >> (i * 3) & 7 : hi >> ((i - 8) * 3) & 7] : col[ci + 3];
      }
    }
  }

  // 共享材质包里的 PathID → 渲染方式（由各帧材质出现顺序推断）
  const MAT = {
    '-8829651964785685189': 'n',   // 普通
    '-8568644747829339649': 'a',   // 叠加
    '7822116813309631363': 'i',    // stencil +1（遮罩开始）
    '-6851080937741916819': 'd',   // stencil -1（遮罩结束）
    '5153968912407617786': 'm1',   // 一级遮罩内 · 普通
    '3268775101824798928': 'm1a',  // 一级遮罩内 · 叠加
    '3865382328993057323': 'm2',   // 二级遮罩内
  };

  // 资源包 → 可播放条目
  function load(u8) {
    const items = [], nodes = readBundle(u8);
    for (const node of nodes) {
      if (node.path.endsWith('.resS') || node.path.endsWith('.resource')) continue;
      let sf; try { sf = readSerialized(node.data); } catch (e) { continue; }
      const get = ptr => sf.read(sf.objects.get(ptr.m_PathID));
      for (const obj of sf.objects.values()) {
        if (obj.classID === 83) {                                     // AudioClip：音频数据在同包的 .resource 里
          const v = sf.read(obj), r = v.m_Resource, res = nodes.find(n => n.path === r.m_Source.split('/').pop());
          const data = res && res.data.subarray(+r.m_Offset, +r.m_Offset + +r.m_Size), tag = data ? String.fromCharCode(...data.subarray(0, 12)) : '';
          const mime = tag.slice(4, 8) === 'ftyp' ? 'audio/mp4' : tag.startsWith('OggS') ? 'audio/ogg' : tag.startsWith('RIFF') ? 'audio/wav' : tag.startsWith('ID3') || data?.[0] === 0xff ? 'audio/mpeg' : '';
          if (!mime) throw new Error(`音频 ${v.m_Name} 是浏览器不能直接播放的格式`);
          items.push({ kind: 'audio', id: v.m_Name, data, mime });
          continue;
        }
        if (obj.classID !== 114) continue;
        const f = sf.fieldNames(obj);
        if (f.has('Sequences')) {                                     // SWF 烘焙精灵
          items.push({ kind: 'pet', id: sf.readField(obj, 'm_Name').split('.')[0], load() {
            const t = sf.read(obj), tex = get(get(t.Sprite).m_RD.texture);
            return {
              fps: t.FrameRate, tex,
              seqs: t.Sequences.map(s => ({ name: s.Name, frames: s.Frames.map(fr => {
                const md = fr.MeshData, g = [];
                md.SubMeshes.forEach((sm, i) => {
                  const k = MAT[fr.Materials[i].m_PathID] || 'n', q = sm.IndexCount / 6;
                  if (g.length && g[g.length - 1][0] === k) g[g.length - 1][1] += q; else g.push([k, q]);
                });
                return { g, v: md.Vertices, uv: md.UVs, mc: md.MulColors, ac: md.AddColors, l: fr.Labels };
              }) })),
            };
          } });
        } else if (f.has('dragonBonesJSON')) {                        // DragonBones 装扮
          const t = sf.read(obj), at = t.textureAtlas[0];
          items.push({ kind: 'cloth', id: t.dataName, load() {
            return { skeleton: JSON.parse(get(t.dragonBonesJSON).m_Script), atlas: JSON.parse(get(at.textureAtlasJSON).m_Script), tex: get(at.texture) };
          } });
        }
      }
    }
    return items;
  }

  // 快速识别：只读文件头、块表，以及对象表和目标对象开头所在的那几个数据块，不把整个文件读进内存，也不解压整个包。
  // blob 是 File 或 Blob。返回 [{ kind, id }]；遇到这里处理不了的情况返回 null，调用方再走完整解析
  async function peek(blob) {
    const bytes = async (a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer());
    let head = await bytes(0, 16384), r = new Reader(head);
    if (r.cstr() !== 'UnityFS') throw new Error('不是 UnityFS 资源包');
    const ver = r.u32(); r.cstr(); r.cstr();
    r.i64(); const csize = r.u32(), usize = r.u32(), flags = r.u32();
    if (ver >= 7) r.align(16);
    if (flags & 0x80) return null;                                     // 块表在文件末尾的旧布局
    const at = r.p;
    if (at + csize > head.length) head = await bytes(0, at + csize);
    const info = new Reader(decompress(head.subarray(at, at + csize), usize, flags & 0x3f));
    info.p = 16;
    const blocks = Array.from({ length: info.i32() }, () => ({ u: info.u32(), c: info.u32(), f: info.u16() }));
    const nodes = Array.from({ length: info.i32() }, () => ({ off: Number(info.i64()), size: Number(info.i64()), flags: info.u32(), path: info.cstr() }));
    let co = at + csize, uo = 0; if (flags & 0x200) co = Math.ceil(co / 16) * 16;
    for (const b of blocks) { b.co = co; b.uo = uo; co += b.c; uo += b.u; }
    const read = async (off, len) => {                                  // 按解压后的偏移取数据，只解压覆盖到的块
      const out = new Uint8Array(len);
      for (const b of blocks) {
        if (b.uo + b.u <= off || b.uo >= off + len) continue;
        b.data ||= decompress(await bytes(b.co, b.co + b.c), b.u, b.f & 0x3f);
        const from = Math.max(off, b.uo), to = Math.min(off + len, b.uo + b.u);
        out.set(b.data.subarray(from - b.uo, to - b.uo), from - off);
      }
      return out;
    };
    const items = [];
    for (const node of nodes) {
      if (/\.(resS|resource)$/.test(node.path)) continue;
      const h = await read(node.off, 48), hv = new DataView(h.buffer);
      if (hv.getUint32(8) < 22) return null;
      const meta = Number(hv.getBigInt64(32));                          // 对象数据的起始位置，它之前是类型表和对象表
      if (meta > node.size) return null;
      const sf = readSerialized(await read(node.off, meta));
      for (const obj of sf.objects.values()) {
        if (obj.classID === 83) { items.push({ kind: 'audio' }); continue; }
        if (obj.classID !== 114) continue;
        const f = sf.fieldNames(obj), pet = f.has('Sequences');
        if (!pet && !f.has('dragonBonesJSON')) continue;
        const name = sf.readField(obj, pet ? 'm_Name' : 'dataName', await read(node.off + obj.start, Math.min(obj.size, 2048)));
        items.push({ kind: pet ? 'pet' : 'cloth', id: pet ? name.split('.')[0] : name });
      }
    }
    return items;
  }

  const api = { load, peek, readBundle, readSerialized, decodeTexture, lz4 };
  if (typeof module !== 'undefined') module.exports = api; else root.Unity = api;
})(this);
