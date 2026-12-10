// 基础：页面状态和小工具，两种播放器 —— 精灵（WebGL）和装扮（DragonBones，Canvas2D）
const $ = id => document.getElementById(id);
// 手机上精灵库和播放各占一屏，用底部页签切换；桌面上两栏并排，这个类不起作用
const mobile = matchMedia('(max-width:720px)');
function setTab(t) { document.body.classList.toggle('tab-list', t === 'list'); document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.t === t)); }
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => setTab(b.dataset.t));
setTab('list');

const state = { hue:0, bg:'', guide:false, mode:'view', view:'anim', player:null, seq:0, frame:0, playing:true, speed:1, acc:0, mirror:false, zoom:1, pan:[0, 0] };
try { const v = localStorage.getItem('seer-view'); if (['anim', 'poster', 'card', 'compare'].includes(v)) state.view = v; } catch (e) {}   // 记住上次用的视图

/* ---------- 精灵：Unity SWF 烘焙网格，WebGL + stencil 遮罩 ---------- */
const gl = $('gl').getContext('webgl', { stencil:true, premultipliedAlpha:false, alpha:true, preserveDrawingBuffer:true });
const prog = (() => {
  const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, `attribute vec2 p; attribute vec2 uv; attribute vec4 mul; attribute vec4 add;
    uniform vec4 view; varying vec2 vUv; varying vec4 vMul; varying vec4 vAdd;
    void main(){ gl_Position = vec4((p - view.xy) * view.zw, 0., 1.); vUv = uv; vMul = mul; vAdd = add; }`));
  // 片元：取贴图乘上色调；hue = (cos, sin) 让颜色绕灰轴转一个角度（换色）；再加上叠加色和闪白；sil 把整只涂成剪影
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, `precision mediump float; uniform sampler2D tex; uniform float clip; uniform float flash; uniform float alpha; uniform float sil; uniform vec2 hue;
    varying vec2 vUv; varying vec4 vMul; varying vec4 vAdd;
    void main(){ vec4 c = texture2D(tex, vUv) * vMul; if (clip > .5 && c.a < .05) discard; vec3 k = vec3(.57735); c.rgb = c.rgb * hue.x + cross(k, c.rgb) * hue.y + k * dot(k, c.rgb) * (1. - hue.x); c.rgb += (vAdd.rgb + flash) * c.a; c.rgb = mix(c.rgb, vec3(.02, .03, .06), sil); c.a *= alpha; gl_FragColor = c; }`));
  gl.linkProgram(p); gl.useProgram(p); return p;
})();
const buf = gl.createBuffer(), ATTR = [['p',2],['uv',2],['mul',4],['add',4]];
gl.bindBuffer(gl.ARRAY_BUFFER, buf);
{ let off = 0; for (const [n, k] of ATTR) { const l = gl.getAttribLocation(prog, n); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, k, gl.FLOAT, false, 48, off); off += k * 4; } }
const U = n => gl.getUniformLocation(prog, n);

const s3tc = gl.getExtension('WEBGL_compressed_texture_s3tc');
// 游戏的镜头：出招方站在原点、对手在 x = 6，画面中心在两者正中、比精灵的身体略高（精灵落在画面中间偏下）。平时按这块范围取景；
// 画面太窄或太扁时退一步，保住两只精灵所在的 safe 范围不被裁掉。maxW / maxH：全屏技能的背景图再大，镜头也不拉到比这更远
const CAM = { x: 3, y: .3, w: 14, h: 6.5, safeW: 10, safeH: 6, maxW: 18, maxH: 9.5 };
const camScale = (W, H) => Math.min(Math.max(W / CAM.w, H / CAM.h), W / CAM.safeW, H / CAM.safeH);   // 素材里的一个单位在画面上占多少像素
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
// 全屏技能的取景：画面整个落在背景图 [x0, y0, x1, y1] 里面，刚好铺满 —— 缩放取能盖住画面的最小倍数，
// 长宽比对不上时多出来的那一边裁掉；裁哪一段，尽量靠近平时的镜头中心，精灵的位置就不怎么变
function coverFit([x0, y0, x1, y1], W, H) {
  const u = Math.max(W / (x1 - x0), H / (y1 - y0)), w = W / u / 2, h = H / u / 2;
  return [clamp(CAM.x, x0 + w, x1 - w), clamp(CAM.y, y0 + h, y1 - h), u];
}
function glBegin() {
  $('gl').style.display = ''; $('c2d').style.display = 'none';
  const cv = $('gl'), W = cv.width = cv.clientWidth * devicePixelRatio, H = cv.height = cv.clientHeight * devicePixelRatio;
  gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 0); gl.clearStencil(0); gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  return [W, H];
}
function petPlayer(d) {
  const tex = gl.createTexture(), t = d.tex, w = t.m_Width, h = t.m_Height, fmt = t.m_TextureFormat;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);   // Unity 纹理首行即 v=0，与 WebGL 一致
  if (s3tc && (fmt === 10 || fmt === 12))
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, fmt === 12 ? s3tc.COMPRESSED_RGBA_S3TC_DXT5_EXT : s3tc.COMPRESSED_RGB_S3TC_DXT1_EXT, w, h, 0, t['image data']);
  else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, Unity.decodeTexture(t));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const hi = v => (v >>> 16) / 65535, lo = v => (v & 0xffff) / 65535;
  // 解包一帧为顶点数组（每四边形 6 个顶点 × 12 float）
  const build = f => {
    const n = f.v.length / 4, out = new Float32Array(n * 72);
    for (let i = 0; i < n; i++) {
      const P = f.v.slice(i * 4, i * 4 + 4).map(p => [p.x, p.y]);
      const [uv0, uv1, m0, m1, a0, a1] = [f.uv[i * 2], f.uv[i * 2 + 1], f.mc[i * 2], f.mc[i * 2 + 1], f.ac[i * 2], f.ac[i * 2 + 1]];
      const u0 = hi(uv0), v0 = lo(uv0), u1 = hi(uv1), v1 = lo(uv1);
      // SWF 位图按行从上到下写入纹理（未翻转），故位图左上角对应 (umin, vmin)
      const T = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
      const M = [(m0 >>> 16) / 512, (m0 & 0xffff) / 512, (m1 >>> 16) / 512, (m1 & 0xffff) / 512];
      const A = [(a0 >>> 16) / 512, (a0 & 0xffff) / 512, (a1 >>> 16) / 512, (a1 & 0xffff) / 512];
      [0, 1, 2, 0, 2, 3].forEach((k, j) => out.set([...P[k], ...T[k], ...M, ...A], (i * 6 + j) * 12));
    }
    return out;
  };
  // 每个动作单独算包围盒（技能特效范围远大于待机）
  const boxes = d.seqs.map(s => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const f of s.frames) for (const { x, y } of f.v) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    return [x0, y0, x1, y1]; });
  // 全屏技能：有一块图在好几帧里盖住了镜头的中间部分（横跨双方站位），它就是这个技能的全屏背景。
  // 记下背景图的范围（逐帧取盖住中间的最大那块，四条边各取偏紧的四分位，背景有点晃动也大多盖得住），取景时照着它铺满
  const core = [CAM.x - 5, CAM.y - 2.5, CAM.x + 5, CAM.y + 2.5], lim = [CAM.x - CAM.maxW / 2, CAM.y - CAM.maxH / 2, CAM.x + CAM.maxW / 2, CAM.y + CAM.maxH / 2];
  const cams = d.seqs.map(s => {
    const hits = [];
    for (const f of s.frames) { let best = null;
      for (let i = 0; i < f.v.length; i += 4) { const q = f.v.slice(i, i + 4), xs = q.map(p => p.x), ys = q.map(p => p.y), b = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        if (b[0] <= core[0] && b[1] <= core[1] && b[2] >= core[2] && b[3] >= core[3] && (!best || (b[2] - b[0]) * (b[3] - b[1]) > (best[2] - best[0]) * (best[3] - best[1]))) best = b; }
      if (best) hits.push(best); }
    if (hits.length < 4) return null;
    const edge = (k, q) => hits.map(b => b[k]).sort((a, b) => a - b)[Math.min(hits.length - 1, hits.length * q | 0)];
    return [Math.max(edge(0, .75), lim[0]), Math.max(edge(1, .75), lim[1]), Math.min(edge(2, .25), lim[2]), Math.min(edge(3, .25), lim[3])];
  });
  const cache = new Map();
  return {
    fps: d.fps, seqs: d.seqs.map(s => s.name), len: i => d.seqs[i].frames.length,
    label: (si, fi) => d.seqs[si].frames[fi].l.join(' '),
    labels: (si, fi) => d.seqs[si].frames[fi].l,
    box: i => boxes[i], cam: i => cams[i],   // cam：全屏技能的背景图范围，不是全屏技能就是 null
    // 取景：[中心 x, 中心 y, 一个单位占多少像素]。全屏技能照它的背景图刚好铺满；其余把整段动作的包围盒留点边放进画面（pad 是占画面的比例）
    fit(si, W, H, pad = .9) { const [x0, y0, x1, y1] = boxes[si]; return cams[si] ? coverFit(cams[si], W, H) : [(x0 + x1) / 2, (y0 + y1) / 2, pad / Math.max((x1 - x0) / W, (y1 - y0) / H)]; },
    frameBox(si, fi) { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const { x, y } of d.seqs[si].frames[fi].v) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } return [x0, y0, x1, y1]; },
    dispose() { gl.deleteTexture(tex); cache.clear(); },
    draw(si, fi) {
      const [W, H] = glBegin(), [cx, cy, u] = this.fit(si, W, H), s = 2 * u * state.zoom;
      if (state.bg[0] === '#') { gl.clearColor(...[1, 3, 5].map(k => parseInt(state.bg.slice(k, k + 2), 16) / 255), 1); gl.clear(gl.COLOR_BUFFER_BIT); }   // 纯色背景画进画布，导出时带着
      const sx = (state.mirror ? -s : s) / W, sy = s / H, [px, py] = state.pan;   // 平移量是屏幕像素，折算进视图中心
      this.paint(si, fi, [cx - 2 * px / W / sx, cy + 2 * py / H / sy, sx, sy], 0, 1, 0, state.hue);
    },
    // view = [中心x, 中心y, x缩放, y缩放]；x 缩放为负即水平镜像。sil = 1 时整只涂成近黑的剪影（猜精灵用）；hue 是色相转多少度（换色用）
    paint(si, fi, view, flash = 0, alpha = 1, sil = 0, hue = 0) {
      const f = d.seqs[si].frames[fi], key = si + ':' + fi;
      if (!cache.has(key)) cache.set(key, build(f));
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.bufferData(gl.ARRAY_BUFFER, cache.get(key), gl.STREAM_DRAW);
      gl.uniform4f(U('view'), ...view); gl.uniform1f(U('flash'), flash); gl.uniform1f(U('alpha'), alpha); gl.uniform1f(U('sil'), sil); gl.uniform2f(U('hue'), Math.cos(hue * Math.PI / 180), Math.sin(hue * Math.PI / 180));
      gl.clear(gl.STENCIL_BUFFER_BIT);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND); gl.enable(gl.STENCIL_TEST);
      let start = 0;
      for (const [k, n] of f.g) {
        const mask = k === 'i' || k === 'd', ref = k.startsWith('m') ? +k[1] : 0;
        gl.colorMask(!mask, !mask, !mask, !mask);
        gl.uniform1f(U('clip'), mask ? 1 : 0);
        gl.stencilFunc(ref ? gl.EQUAL : gl.ALWAYS, ref, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, k === 'i' ? gl.INCR : k === 'd' ? gl.DECR : gl.KEEP);
        gl.blendFuncSeparate(gl.SRC_ALPHA, k.endsWith('a') ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, start * 6, n * 6);
        start += n;
      }
      gl.colorMask(true, true, true, true);
    }
  };
}

/* ---------- 装扮：DragonBones 5.5，Canvas2D ---------- */
function texCanvas(t) {
  const w = t.m_Width, h = t.m_Height, raw = Unity.decodeTexture(t), img = new ImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').putImageData(img, 0, 0);
  return c;
}
function clothPlayer(d) {
  const img = texCanvas(d.tex);
  const arm = d.skeleton.armature[0], fps = d.skeleton.frameRate || 24;
  const tex = Object.fromEntries(d.atlas.SubTexture.map(t => [t.name, t]));
  const bones = Object.fromEntries(arm.bone.map(b => [b.name, b]));
  const skin = Object.fromEntries((arm.skin[0]?.slot || []).map(s => [s.name, s.display]));
  const mat = (t = {}) => { const sx = t.scX ?? 1, sy = t.scY ?? 1, kx = (t.skX || 0) * Math.PI / 180, ky = (t.skY || 0) * Math.PI / 180;
    return new DOMMatrix([Math.cos(ky) * sx, Math.sin(ky) * sx, -Math.sin(kx) * sy, Math.cos(kx) * sy, t.x || 0, t.y || 0]); };
  const step = (frames, t) => { let acc = 0; for (const f of frames || []) { if (t < acc + (f.duration ?? 1)) return f; acc += f.duration ?? 1; } return frames?.at(-1); };
  // 计算某动画第 t 帧的所有绘制项
  const pose = (ai, t) => {
    const an = arm.animation[ai], bt = Object.fromEntries((an.bone || []).map(b => [b.name, b])), st = Object.fromEntries((an.slot || []).map(s => [s.name, s]));
    const world = {};
    const boneM = n => world[n] ||= (() => {
      const b = bones[n], tr = step(bt[n]?.translateFrame, t) || {}, sc = step(bt[n]?.scaleFrame, t) || {}, rt = step(bt[n]?.rotateFrame, t) || {};
      const base = b.transform || {};
      const m = mat({ x: (base.x || 0) + (tr.x || 0), y: (base.y || 0) + (tr.y || 0), scX: (base.scX ?? 1) * (sc.x ?? 1), scY: (base.scY ?? 1) * (sc.y ?? 1),
                      skX: (base.skX || 0) + (rt.rotate || 0), skY: (base.skY || 0) + (rt.rotate || 0) });
      return b.parent ? boneM(b.parent).multiply(m) : m;
    })();
    return arm.slot.flatMap(s => {
      const di = step(st[s.name]?.displayFrame, t)?.value ?? s.displayIndex ?? 0, disp = skin[s.name]?.[di];
      if (di < 0 || !disp || !tex[disp.name]) return [];
      return [{ m: boneM(s.parent).multiply(mat(disp.transform)), t: tex[disp.name] }];
    });
  };
  const len = ai => Math.max(1, arm.animation[ai].duration || 1);
  // 全部动画全部帧的包围盒
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  arm.animation.forEach((_, ai) => { for (let t = 0; t < len(ai); t++) for (const { m, t: tx } of pose(ai, t)) {
    const fw = tx.frameWidth || tx.width, fh = tx.frameHeight || tx.height;
    for (const [x, y] of [[-fw / 2, -fh / 2], [fw / 2, -fh / 2], [fw / 2, fh / 2], [-fw / 2, fh / 2]]) { const p = m.transformPoint({ x, y }); x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); } } });
  return {
    fps, seqs: arm.animation.map(a => a.name), len, label: () => '',
    draw(ai, t, cv) {   // 不传 cv 时画到舞台，传入则画到指定画布（缩略图用）
      const z = cv ? 1 : state.zoom, [px, py] = cv ? [0, 0] : state.pan;
      if (!cv) { $('gl').style.display = 'none'; $('c2d').style.display = ''; cv = $('c2d'); cv.width = cv.clientWidth * devicePixelRatio; cv.height = cv.clientHeight * devicePixelRatio; }
      const W = cv.width, H = cv.height, ctx = cv.getContext('2d');
      const s = 0.8 * Math.min(W / (x1 - x0), H / (y1 - y0)) * z;
      // 游戏只画了朝右的素材，朝左（left*）由引擎水平镜像
      const flip = arm.animation[ai].name.startsWith('left') !== state.mirror;
      const view = new DOMMatrix().translate(W / 2 + px, H / 2 + py).scale(flip ? -s : s, s).translate(-(x0 + x1) / 2, -(y0 + y1) / 2);
      ctx.clearRect(0, 0, W, H); ctx.imageSmoothingEnabled = s < 4;
      for (const { m, t: tx } of pose(ai, t)) {
        ctx.setTransform(view.multiply(m));
        const fw = tx.frameWidth || tx.width, fh = tx.frameHeight || tx.height;
        ctx.drawImage(img, tx.x, tx.y, tx.width, tx.height, -fw / 2 - (tx.frameX || 0), -fh / 2 - (tx.frameY || 0), tx.width, tx.height);
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    }
  };
}
