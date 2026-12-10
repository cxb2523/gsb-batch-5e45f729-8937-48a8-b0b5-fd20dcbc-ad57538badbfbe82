// 背景音乐和提示音，全部实时合成
/* ---------- 背景音乐：WebAudio 实时合成的原创循环，两套编曲，各 16 小节；拖入音频文件可替换。
   预览：96 拍，Am F C G | Am F Dm E。前 4 小节只有铺底、低音和旋律，之后依次加入分解和弦、鼓、高音点缀
   对战：150 拍。A 段 Am F G Am | Am F G E，四拍底鼓 + 军鼓 + 十六分低音 + 切分和弦 + 方波主旋律；
         B 段 F G Am Am | F G E E，鼓减半、琶音铺开、旋律拉长，最后一小节军鼓滚奏接回 A 段 ---------- */
const music = {
  ctx: null, out: null, echo: null, on: false, step: 0, t: 0, timer: 0, el: null, mode: '',
  // 一个音。send：送进回声的量；pan：左右；det：叠一个失谐的让声音变厚；atk：起音时间
  note(n, t, dur, type, vol, cutoff, { send = 0, pan = 0, det = 0, atk = .012 } = {}) {
    const c = this.ctx, g = c.createGain(), f = c.createBiquadFilter(); f.frequency.value = cutoff;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(det ? vol * .62 : vol, t + atk); g.gain.exponentialRampToValueAtTime(.001, t + dur);
    for (const d of det ? [-det, det] : [0]) { const o = c.createOscillator(); o.type = type; o.frequency.value = 440 * 2 ** ((n - 69) / 12); o.detune.value = d; o.connect(f); o.start(t); o.stop(t + dur + .03); }
    f.connect(g); let tail = g;
    if (pan) { const p = c.createStereoPanner(); p.pan.value = pan; g.connect(p); tail = p; }
    tail.connect(this.out);
    if (send) { const sg = c.createGain(); sg.gain.value = send; tail.connect(sg); sg.connect(this.echo); }
  },
  kick(t, vol = .5) {
    const c = this.ctx, o = c.createOscillator(), g = c.createGain();
    o.frequency.setValueAtTime(150, t); o.frequency.exponentialRampToValueAtTime(42, t + .12);
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.001, t + .2);
    o.connect(g).connect(this.out); o.start(t); o.stop(t + .22);
  },
  // 噪声类打击乐：type / freq 决定音色，dur 决定长短
  hit(t, vol, type, freq, dur, pan = 0, q = .7) {
    const c = this.ctx, b = c.createBufferSource(), g = c.createGain(), f = c.createBiquadFilter();
    b.buffer = this.noise; f.type = type; f.frequency.value = freq; f.Q.value = q;
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.001, t + dur);
    b.connect(f).connect(g); let tail = g;
    if (pan) { const p = c.createStereoPanner(); p.pan.value = pan; g.connect(p); tail = p; }
    tail.connect(this.out); b.start(t); b.stop(t + dur + .02);
  },
  hat(t, vol = .07, open = false) { this.hit(t, vol, 'highpass', 7000, open ? .22 : .05, .15); },
  snare(t, vol = .32) { this.hit(t, vol, 'bandpass', 1900, .14); },
  clap(t, vol = .14) { this.hit(t, vol, 'bandpass', 1300, .09, -.1, 1.2); this.hit(t + .012, vol * .7, 'bandpass', 1500, .08, .1, 1.2); },
  crash(t, vol = .11) { this.hit(t, vol, 'highpass', 5200, 1.1); },

  // 预览
  calm: {
    chords: [[57, 60, 64], [53, 57, 60], [55, 60, 64], [55, 59, 62], [57, 60, 64], [53, 57, 60], [57, 62, 65], [56, 59, 64]],
    roots: [45, 41, 48, 43, 45, 41, 50, 40],
    lead: [{ 0: 76, 6: 74, 8: 72, 12: 69 }, { 0: 72, 6: 74, 8: 76, 12: 72 }, { 0: 79, 6: 76, 8: 72, 12: 67 }, { 0: 74, 6: 71, 8: 67, 12: 71 },
           { 0: 76, 4: 81, 8: 84, 12: 81 }, { 0: 77, 6: 76, 8: 72, 12: 69 }, { 0: 74, 4: 77, 8: 81, 12: 77 }, { 0: 76, 4: 80, 8: 83, 14: 80 }],
  },
  playCalm(bar, s, t, spb) {
    const k = bar % 8, ch = this.calm.chords[k], root = this.calm.roots[k], m = this.calm.lead[k][s], B = bar >= 8;
    if (s === 0) { ch.forEach(n => this.note(n, t, spb * 16, 'sawtooth', .034, 850, { det: 7, atk: .25 })); if (bar === 8) this.crash(t, .06); }   // 铺底和弦，慢慢起来
    const bn = s % 8 === 0 ? root : s % 8 === 6 ? root + 7 : s === 12 ? root + 12 : 0;                                                           // 低音：根音、五度、高八度来回走
    if (bn) this.note(bn - 12, t, spb * (s % 8 ? 1.6 : 3.2), 'triangle', .22, 520);
    if (bar >= 2 && s % 2 === 0) this.note(ch[[0, 1, 2, 1][(s >> 1) % 4]] + 12, t, spb * 1.5, 'square', .03, 1500, { pan: s % 4 ? .35 : -.35 });  // 分解和弦，左右交替
    if (m) { this.note(m, t, spb * 5, 'triangle', .11, 2600, { send: .3 }); if (B) this.note(m + 12, t, spb * 3, 'sine', .03, 4000, { send: .4 }); }   // 主旋律；后半段叠一层高八度
    if (bar >= 4) {                                                                                                                                // 轻一点的鼓
      if (s === 0 || s === 10 || (B && s === 7)) this.kick(t, .3);
      if (s === 4 || s === 12) this.clap(t, B ? .13 : .09);
      if (s % 2 === 0) this.hat(t, s % 4 ? .03 : .018); else if (B && s % 4 === 3) this.hat(t, .012);
    }
    if (B && s % 4 === 2) this.note(ch[(s >> 2) % 3] + 24, t, spb * 1.2, 'sine', .028, 5000, { pan: s % 8 === 2 ? .5 : -.5, send: .45 });       // 后半段的高音点缀
    if (k === 7 && s >= 12) this.clap(t, .05 + (s - 12) * .025);                                                                                  // 句尾带一下
  },

  // 对战
  fight: {
    rootsA: [45, 41, 43, 45, 45, 41, 43, 40], rootsB: [41, 43, 45, 45, 41, 43, 40, 40], third: { 45: 3, 41: 4, 43: 4, 40: 4 },   // 各和弦的三度：小三度 3，大三度 4
    riffA: (() => {
      const a = { 0: 76, 3: 76, 6: 81, 8: 79, 10: 76, 12: 74, 14: 76 }, f = { 0: 72, 3: 72, 6: 77, 8: 76, 10: 72, 12: 69, 14: 72 },
        g = { 0: 74, 3: 74, 6: 79, 8: 83, 10: 81, 12: 79, 14: 74 }, hold = { 0: 76, 4: 81, 8: 88, 12: 81 }, e = { 0: 76, 2: 80, 4: 83, 6: 88, 8: 86, 10: 83, 12: 80, 14: 83 };
      return [a, f, g, hold, a, f, g, e];
    })(),
    riffB: [{ 0: 81, 8: 84, 12: 81 }, { 0: 83, 8: 86, 12: 83 }, { 0: 84, 6: 88, 8: 84, 12: 81 }, { 0: 88, 8: 84, 12: 81, 14: 79 },
            { 0: 81, 4: 84, 8: 89, 12: 84 }, { 0: 83, 4: 86, 8: 91, 12: 86 }, { 0: 88, 4: 86, 8: 83, 12: 80 }, { 0: 76, 2: 80, 4: 83, 6: 88, 8: 92, 10: 88, 12: 86, 14: 83 }],
  },
  playFight(bar, s, t, spb) {
    const F = this.fight, k = bar % 8, B = bar >= 8, root = (B ? F.rootsB : F.rootsA)[k], m = (B ? F.riffB : F.riffA)[k][s];
    if (s === 0 && k === 0) this.crash(t, .12);                                                       // 每段开头一声镲
    if (!B) {
      if (s % 4 === 0) this.kick(t);
      if (s % 8 === 4) this.snare(t);
      this.hat(t, s % 2 ? .025 : .06, s % 4 === 2 && k % 2 === 1);                                    // 隔一小节在反拍上开镲
      this.note(root + (s % 4 === 2 ? 12 : 0), t, spb * .9, 'sawtooth', .17, 650);                    // 十六分低音
      if ([0, 3, 6, 10, 12].includes(s)) [12, 19, 24].forEach(d => this.note(root + d, t, spb * 2, 'sawtooth', .045, 2200, { det: 6 }));   // 切分强力和弦
      if (m) { this.note(m, t, spb * 2.4, 'square', .06, 3200, { send: .22 }); this.note(m - 12, t, spb * 2.4, 'triangle', .07, 2000); }   // 主旋律
      if (k === 3 && s >= 14) this.snare(t, .2);                                                      // 四小节一个小过门
      if (k === 7 && s >= 12) this.snare(t);                                                          // 句尾滚奏
      return;
    }
    // B 段：鼓减半，低音走八分，琶音铺开，旋律拉长
    if (s === 0 || s === 6 || s === 10) this.kick(t);
    if (s === 8) this.snare(t);
    if (s % 2 === 0) this.hat(t, s % 4 === 2 ? .05 : .03, s % 4 === 2);
    if (s % 2 === 0) this.note(root + (s % 8 === 4 ? 12 : 0), t, spb * 1.8, 'sawtooth', .18, 600);
    const tones = [12, 12 + F.third[root], 19, 24, 19, 12 + F.third[root]];
    this.note(root + tones[s % 6] + 12, t, spb * 1.1, 'square', .03, 2600, { pan: s % 2 ? .45 : -.45, send: .25 });   // 十六分琶音，左右交替
    if (s === 0) [12, 12 + F.third[root], 19].forEach(d => this.note(root + d, t, spb * 16, 'sawtooth', .04, 1400, { det: 8, atk: .08 }));  // 长和弦垫底
    if (m) { this.note(m, t, spb * 6, 'square', .055, 3400, { send: .35 }); this.note(m - 12, t, spb * 6, 'triangle', .065, 2200); }
    if (k === 7 && s >= 8) this.snare(t, .14 + (s - 8) * .025);                                       // 越来越响的滚奏，接回 A 段
  },
  tick() {   // 提前 0.15 秒把接下来的十六分音符排进时间线
    const fight = state.mode === 'battle', mode = fight ? 'fight' : 'calm', spb = 60 / (fight ? 150 : 96) / 4;
    if (this.mode !== mode) { this.mode = mode; this.step = 0; this.echo.delayTime.setTargetAtTime(spb * 3, this.ctx.currentTime, .05); }   // 换曲子从头开始；回声跟着速度走（附点八分）
    for (; this.t < this.ctx.currentTime + .15; this.t += spb, this.step++) {
      const bar = (this.step >> 4) % 16, s = this.step % 16;
      fight ? this.playFight(bar, s, this.t, spb) : this.playCalm(bar, s, this.t, spb);
    }
  },
  init() {   // 音乐和音效共用一个 AudioContext。总线：out → 压缩器 → 输出；echo 是带反馈的回声，送进去的声音会多绕几圈
    if (!this.ctx) {
      const c = this.ctx = new AudioContext(), comp = c.createDynamicsCompressor(); comp.threshold.value = -16; comp.ratio.value = 4; comp.connect(c.destination);
      this.out = c.createGain(); this.out.gain.value = .5; this.out.connect(comp);
      const fb = c.createGain(), lp = c.createBiquadFilter(); fb.gain.value = .34; lp.frequency.value = 2600;
      this.echo = c.createDelay(1); this.echo.delayTime.value = .3; this.echo.connect(lp); lp.connect(fb); fb.connect(this.echo); lp.connect(this.out);
      this.noise = c.createBuffer(1, c.sampleRate * 1.2, c.sampleRate);
      this.noise.getChannelData(0).forEach((_, i, a) => a[i] = Math.random() * 2 - 1);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  },
  toggle(v = !this.on) {
    this.on = v; $('bgm').classList.toggle('on', v); clearInterval(this.timer);
    if (this.el) return void (v ? this.el.play().catch(() => this.toggle(false)) : this.el.pause());
    if (!v) return;
    this.t = this.init().currentTime + .05; this.timer = setInterval(() => this.tick(), 50);
  },
  useFile(file, play = true) {   // 用音频文件替换合成音乐；play 为假时只换不播（恢复已保存的资源时，浏览器不允许自动出声）
    this.toggle(false); this.el?.pause();
    this.el = Object.assign(new Audio(URL.createObjectURL(file)), { loop: true, volume: .5 });
    if (play) this.toggle(true);
    $('bgm').title = `背景音乐：${file.name}`;
  },
};
$('bgm').onclick = () => music.toggle();
// 默认背景音乐：本地有游戏的对战音乐就用它（文件不随仓库分发），没有则用上面的合成音乐
// 只在本地打开时才去取，线上没有这个文件，取了也是 404
if (location.protocol === 'file:' || /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(location.hostname)) {
  const a = Object.assign(new Audio('downloads/audio/FightBg_Sound.m4a'), { loop: true, volume: .5, preload: 'auto' });
  a.addEventListener('canplay', () => {
    if (music.el) return;   // 用户已经拖入了自己的音频
    const was = music.on; music.toggle(false); music.el = a; $('bgm').title = '背景音乐：FightBg_Sound';
    if (was) music.toggle(true);
  }, { once: true });
}

/* ---------- 技能音效：全部实时合成。只有属性技能和击败有提示音，命中不出声 ---------- */
const sfx = {
  on: true,
  tone(type, f0, f1, dur, vol, t) {   // 滑音
    const c = music.ctx, o = c.createOscillator(), g = c.createGain();
    o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.001, t + dur);
    o.connect(g).connect(music.out); o.start(t); o.stop(t + dur + .02);
  },
  play(kind) {
    if (!this.on) return;
    const t = music.init().currentTime;
    if (kind === 'heal') [660, 880, 1320].forEach((f, i) => this.tone('sine', f, f * 1.01, .22, .3, t + i * .08));   // 属性：上行琶音
    else if (kind === 'ko') [520, 390, 260].forEach((f, i) => this.tone('triangle', f, f * .7, .3, .4, t + i * .16));     // 击败：下行
  },
};
$('sfx').onchange = e => sfx.on = e.target.checked;
