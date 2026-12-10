/**
 * B站音量均衡器 - 内容脚本
 *
 * 思路：
 *   1. 只接管 B 站网页播放器的主 <video>；
 *   2. 用 AudioWorklet 按 EBU R128 实时测量视频本身的响度；
 *   3. 用一个 GainNode 把整体响度拉向目标值，后面接一个限幅器保护峰值；
 *   4. 把测量结果按视频 / UP 主缓存在本机，下次打开直接校准。
 *
 * 不做动态压缩（那会改变视频的动态范围），只做整体增益 + 安全限幅。
 */

(() => {
  'use strict';

  if (window.__BVB_LOADED__) return;
  window.__BVB_LOADED__ = true;

  const IS_TEST = Boolean(window.__BVB_TEST__);
  const LOG_PREFIX = '[B站音量均衡]';

  /**
   * 扩展 API 适配：
   *   - Firefox 内容脚本里 `browser.*` 是 promise 风格，`chrome.*` 只有回调风格；
   *   - Chrome / Edge 只有 `chrome.*`（回调最稳，MV3 的 storage 也支持 promise）；
   *   - 页面里直接注入 content.js（端到端测试）时两个都不存在，退化为 localStorage。
   */
  function detectExtApi() {
    try {
      if (typeof browser !== 'undefined' && browser && browser.runtime && browser.runtime.id) {
        return { api: browser, promises: true, name: 'firefox' };
      }
    } catch {
      // 跨域/权限异常时继续尝试 chrome
    }
    try {
      if (typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.id) {
        return { api: chrome, promises: false, name: 'chromium' };
      }
    } catch {
      // 两端都不可用，按普通页面处理
    }
    return null;
  }

  const extApi = detectExtApi();
  const DEFAULT_TARGET_LUFS = -16;
  const TARGET_PRESETS = [-20, -18, -16, -14];
  const MIN_TARGET_LUFS = -40;
  const MAX_TARGET_LUFS = 0;
  const MIN_PANEL_OPACITY = 0.3;
  const DOCK_PEEK = 16;
  const DOCK_GAP = 8;
  const MAX_GAIN_DB = 15;
  const MIN_GAIN_DB = -24;
  const CACHE_MAX_ENTRIES = 800;
  const CACHE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
  // 缓存写存储的最小间隔：长时间观看时合并更新，避免整块反复重写。
  const CACHE_FLUSH_INTERVAL_MS = 10000;
  // 音量调节后等多久再重建测量（等音量条稳定）。
  const VOLUME_SETTLE_MS = 250;
  // 新测量累计多少个块（约 1.6 秒）后解除读数/自适应冻结：
  // 此时已经有可靠的 short-term/recent 值，且全部来自新音量下的块。
  const REBUILD_READY_BLOCKS = 12;
  // 历史初值在长时间（约 10 秒）仍无有效 integrated 时强制释放，避免面板卡在历史读数。
  const CACHE_HOLD_MAX_BLOCKS = 100;

  const state = {
    ctx: null,
    video: null,
    attachedVideo: null,
    source: null,
    gain: null,
    limiter: null,
    meter: null,
    meterPort: null,
    silentNode: null,
    fallbackTimer: null,
    fallbackBuffer: null,
    fallbackBlocks: 0,
    fallbackLufs: null,
    meterData: null,
    appliedDb: 0,
    targetLufs: DEFAULT_TARGET_LUFS,
    targetMode: 'preset',
    customTargetLufs: DEFAULT_TARGET_LUFS,
    enabled: true,
    key: null,
    contextInfo: null,
    cache: {},
    lastCacheBlocks: 0,
    lastCacheWriteAt: 0,
    cacheDirty: false,
    cacheFlushTimer: null,
    // 每切换一次视频/直播间自增；异步 attach 用它识别自己是否已经过期。
    sessionId: 0,
    // 测量世代：每次 reset worklet 自增；worklet 回报带同样的 epoch，
    // 旧会话滞留的消息会被 handleMeter 丢弃，读数绝不沿用上一个视频。
    meterEpoch: 0,
    // 新上下文的缓存先挂起，等新视频的音频图真正接管后再套用，
    // 避免把新视频的增益错加到还在发声的旧视频上。
    pendingCache: null,
    // 当前测量会话已经处理过的媒体源；loadstart / tick 用它判断是否换了流。
    handledSrc: '',
    // 音量调节期间冻结读数与增益：保留旧音量下的参考响度，
    // 等新音量下的测量重新建立后再解冻。
    meterRebuilding: false,
    frozenLufs: null,
    measureVolume: 1,
    status: 'idle',
    statusDetail: '',
    unsupportedReason: '',
    cachedLufs: null,
    usingCache: '',
    lastAdaptAt: 0,
    forceNeutralUntil: 0,
    volumeChanging: false,
    volumeTimer: null,
    sourceCache: new WeakMap(),
    fallbackMode: false,
    workletMode: '',
    panel: null,
    els: null,
    tickTimer: null,
    currentSrc: '',
    attaching: false,
    gestureBusy: false,
    lastUI: {},
    panelOpacity: 1,
    panelCollapsed: false,
    autoMinimized: false,
    autoMinimizeDone: false,
    autoMinimizeTimer: null,
    fullscreenExpanded: false,
    isFullscreen: false,
    preFullscreen: null,
    dockSide: null,
    dockHidden: false,
    dockTimer: null,
    panelPos: { x: null, y: null },
    drag: null,
    suppressMiniClick: false,
    suppressMiniTimer: null,
    saveTimer: null,
    resizeTimer: null,
  };

  // ---------------------------------------------------------------------------
  // 存储
  // ---------------------------------------------------------------------------

  function storageArea() {
    if (IS_TEST || !extApi) return null;
    return (extApi.api.storage && extApi.api.storage.local) || null;
  }

  function areaGet(area, keys) {
    if (extApi.promises) return area.get(keys);
    return new Promise((resolve) => {
      area.get(keys, (value) => {
        void (extApi.api.runtime && extApi.api.runtime.lastError);
        resolve(value || {});
      });
    });
  }

  function areaSet(area, items) {
    if (extApi.promises) return area.set(items);
    return new Promise((resolve) => {
      area.set(items, () => {
        void (extApi.api.runtime && extApi.api.runtime.lastError);
        resolve();
      });
    });
  }

  const storage = {
    async get(key, fallback) {
      const area = storageArea();
      if (area) {
        try {
          const result = await areaGet(area, [key]);
          return Object.prototype.hasOwnProperty.call(result, key) ? result[key] : fallback;
        } catch (error) {
          console.warn(LOG_PREFIX, '读取设置失败', error);
        }
      }
      try {
        const raw = localStorage.getItem(`bvb:${key}`);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },

    async set(key, value) {
      const area = storageArea();
      if (area) {
        try {
          await areaSet(area, { [key]: value });
          return;
        } catch (error) {
          console.warn(LOG_PREFIX, '保存设置失败', error);
        }
      }
      try {
        localStorage.setItem(`bvb:${key}`, JSON.stringify(value));
      } catch {
        // 本地存储不可用时不影响播放
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 面板
  // ---------------------------------------------------------------------------

  const PANEL_CSS = `
    :host {
      all: initial;
      position: fixed;
      right: 18px;
      bottom: 78px;
      z-index: 2147483647;
      pointer-events: auto;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
      color: #f4f5f7;
    }
    *, *::before, *::after { box-sizing: border-box; }
    .panel {
      width: 302px;
      overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.11);
      border-radius: 16px;
      background:
        radial-gradient(130% 120% at 100% 0%, rgba(251, 114, 153, 0.16), transparent 55%),
        linear-gradient(160deg, rgba(31, 33, 41, 0.97), rgba(15, 16, 21, 0.97));
      box-shadow: 0 14px 42px rgba(0, 0, 0, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      backdrop-filter: blur(18px) saturate(1.1);
      transition: opacity 180ms ease, transform 180ms ease;
      user-select: none;
    }
    .panel[data-disabled="true"] { opacity: 0.76; }
    .head {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 13px 14px 9px;
    }
    .logo {
      width: 34px;
      height: 34px;
      flex: 0 0 auto;
      display: grid;
      place-items: center;
      border-radius: 11px;
      background: linear-gradient(135deg, #fb7299, #ff9fb7);
      box-shadow: 0 5px 16px rgba(251, 114, 153, 0.3);
    }
    .logo svg { width: 19px; height: 19px; display: block; }
    .titles { min-width: 0; flex: 1; }
    .title {
      font-size: 13px;
      line-height: 1.2;
      font-weight: 650;
      letter-spacing: 0.02em;
    }
    .status {
      margin-top: 3px;
      max-width: 205px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: #9ba1af;
      font-size: 10.5px;
      line-height: 1.2;
    }
    .status[data-tone="active"] { color: #8fe0b7; }
    .status[data-tone="warn"] { color: #f4c56a; }
    .status[data-tone="error"] { color: #ff9d9d; }
    .switch {
      position: relative;
      width: 39px;
      height: 23px;
      flex: 0 0 auto;
      margin-left: 2px;
      padding: 0;
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 999px;
      background: #3a3f4b;
      cursor: pointer;
      outline: none;
      transition: background 160ms ease, border-color 160ms ease;
    }
    .switch::after {
      content: "";
      position: absolute;
      top: 3px;
      left: 3px;
      width: 15px;
      height: 15px;
      border-radius: 50%;
      background: #fff;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
      transition: transform 160ms cubic-bezier(0.2, 0.9, 0.3, 1.2);
    }
    .switch[aria-checked="true"] {
      background: #fb7299;
      border-color: #fb7299;
    }
    .switch[aria-checked="true"]::after { transform: translateX(16px); }
    .switch:focus-visible { box-shadow: 0 0 0 2px rgba(251, 114, 153, 0.5); }
    .meter { padding: 1px 14px 0; }
    .bar {
      position: relative;
      height: 5px;
      overflow: hidden;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.075);
    }
    .fill {
      width: 0%;
      height: 100%;
      border-radius: inherit;
      background: linear-gradient(90deg, #62d3a4 0%, #f5c451 56%, #fb7299 100%);
      transition: width 120ms linear;
    }
    .target {
      position: absolute;
      top: -2px;
      left: 60%;
      width: 2px;
      height: 9px;
      border-radius: 2px;
      background: rgba(255, 255, 255, 0.9);
      box-shadow: 0 0 5px rgba(255, 255, 255, 0.5);
      transition: left 160ms ease;
    }
    .readout {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-top: 7px;
      font-variant-numeric: tabular-nums;
    }
    .lufs {
      font-size: 15px;
      font-weight: 650;
      letter-spacing: 0.01em;
    }
    .lufs .unit { font-size: 9.5px; font-weight: 500; color: #8d93a1; margin-left: 3px; }
    .gain { font-size: 10.5px; color: #9ba1af; white-space: nowrap; }
    .controls {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 10px 14px 11px;
    }
    .controls label { color: #8d93a1; font-size: 10.5px; }
    select {
      appearance: none;
      padding: 4px 21px 4px 7px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 7px;
      outline: none;
      background-color: #242833;
      background-image: linear-gradient(45deg, transparent 50%, #9ba1af 50%), linear-gradient(135deg, #9ba1af 50%, transparent 50%);
      background-position: calc(100% - 10px) 50%, calc(100% - 7px) 50%;
      background-size: 3px 3px, 3px 3px;
      background-repeat: no-repeat;
      color: #e9ebef;
      font: inherit;
      font-size: 10.5px;
      cursor: pointer;
    }
    select:focus-visible { border-color: rgba(251, 114, 153, 0.65); }
    .reset {
      margin-left: auto;
      padding: 4px 8px;
      border: 1px solid rgba(251, 114, 153, 0.24);
      border-radius: 7px;
      background: rgba(251, 114, 153, 0.1);
      color: #ff9db6;
      font: inherit;
      font-size: 10.5px;
      cursor: pointer;
      transition: background 140ms ease;
    }
    .reset:hover { background: rgba(251, 114, 153, 0.18); }
    .reset:active { transform: translateY(1px); }
    .foot {
      padding: 0 14px 11px;
      color: #737987;
      font-size: 9.8px;
      line-height: 1.45;
    }
    @media (max-width: 560px) {
      :host { right: 10px; bottom: 64px; }
      .panel { width: 274px; }
      .status { max-width: 178px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .panel, .switch, .switch::after, .fill, .target { transition: none; }
    }

    /* ---- 可拖动 / 可收起 / 全屏贴边 ---- */
    :host {
      display: block;
      left: 0;
      top: 0;
      right: auto;
      bottom: auto;
      transition: left 180ms ease, top 180ms ease, opacity 160ms ease;
      will-change: left, top, opacity;
    }
    :host(.dragging) { transition: none; }
    :host([data-collapsed="true"]) .panel { display: none; }
    :host([data-collapsed="true"]) .mini { display: grid; }
    .panel { width: 312px; }
    .head {
      cursor: grab;
      touch-action: none;
    }
    .head:active { cursor: grabbing; }
    .status { max-width: 168px; }
    .icon-btn {
      width: 24px;
      height: 24px;
      flex: 0 0 auto;
      display: grid;
      place-items: center;
      padding: 0;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: #9ba1af;
      cursor: pointer;
      outline: none;
    }
    .icon-btn:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
    .icon-btn:focus-visible { box-shadow: 0 0 0 2px rgba(251, 114, 153, 0.5); }
    .icon-btn svg { width: 15px; height: 15px; display: block; }
    [hidden] { display: none !important; }

    .controls { flex-wrap: wrap; }
    .target-custom {
      width: 52px;
      padding: 4px 5px;
      border: 1px solid rgba(251, 114, 153, 0.4);
      border-radius: 7px;
      outline: none;
      background: #242833;
      color: #e9ebef;
      font: inherit;
      font-size: 10.5px;
      font-variant-numeric: tabular-nums;
      text-align: center;
    }
    .target-custom:focus { border-color: rgba(251, 114, 153, 0.85); }
    .target-unit { color: #8d93a1; font-size: 9px; margin-left: -2px; }

    .opacity-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 0 14px 9px;
      color: #8d93a1;
      font-size: 9.8px;
    }
    .opacity-row label { white-space: nowrap; }
    .opacity-row input[type="range"] {
      flex: 1;
      min-width: 0;
      height: 4px;
      margin: 0;
      appearance: none;
      -webkit-appearance: none;
      border-radius: 999px;
      outline: none;
      background: rgba(255, 255, 255, 0.14);
      cursor: pointer;
    }
    .opacity-row input[type="range"]::-webkit-slider-thumb {
      width: 12px;
      height: 12px;
      appearance: none;
      -webkit-appearance: none;
      border: 0;
      border-radius: 50%;
      background: #fb7299;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
    }
    .opacity-row input[type="range"]::-moz-range-thumb {
      width: 12px;
      height: 12px;
      border: 0;
      border-radius: 50%;
      background: #fb7299;
    }
    .opacity-value {
      width: 30px;
      text-align: right;
      color: #9ba1af;
      font-variant-numeric: tabular-nums;
    }

    .mini {
      display: none;
      position: relative;
      width: 46px;
      height: 46px;
      place-items: center;
      padding: 0;
      border: 1px solid rgba(255, 255, 255, 0.18);
      border-radius: 15px;
      background:
        radial-gradient(120% 120% at 100% 0%, rgba(251, 114, 153, 0.28), transparent 58%),
        linear-gradient(145deg, #2b2d37, #14151b);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      cursor: grab;
      touch-action: none;
      outline: none;
    }
    .mini:active { cursor: grabbing; }
    .mini:focus-visible { box-shadow: 0 0 0 2px rgba(251, 114, 153, 0.55); }
    .mini-logo {
      width: 30px;
      height: 30px;
      display: grid;
      place-items: center;
      border-radius: 10px;
      background: linear-gradient(135deg, #fb7299, #ff9fb7);
      box-shadow: 0 4px 12px rgba(251, 114, 153, 0.28);
    }
    .mini-logo svg { width: 17px; height: 17px; display: block; }
    .mini-dot {
      position: absolute;
      right: 3px;
      bottom: 3px;
      width: 9px;
      height: 9px;
      border: 2px solid #16171d;
      border-radius: 50%;
      background: #8fe0b7;
    }
    .mini[data-tone="warn"] .mini-dot { background: #f4c56a; }
    .mini[data-tone="error"] .mini-dot { background: #ff9d9d; }
    .mini[data-tone="muted"] .mini-dot { background: #737987; }
    :host([data-docked="true"]) .mini {
      border-color: rgba(251, 114, 153, 0.45);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(251, 114, 153, 0.12);
    }
    @media (max-width: 560px) {
      .panel { width: 286px; }
      .status { max-width: 140px; }
    }
    @media (prefers-reduced-motion: reduce) {
      :host { transition: none; }
    }
  `;

  const PANEL_HTML = `
    <div class="panel" data-disabled="false">
      <div class="head">
        <div class="logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none">
            <path d="M4 14V10" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M8.5 17V7" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M13 15.5V8.5" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M17.5 19V5" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M22 13V11" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          </svg>
        </div>
        <div class="titles">
          <div class="title">B站音量均衡</div>
          <div class="status" id="bvb-status" data-tone="muted">正在寻找播放器</div>
        </div>
        <button class="icon-btn" id="bvb-collapse" type="button" title="收起面板" aria-label="收起面板">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M6 14.5 12 8.5l6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button class="switch" id="bvb-toggle" type="button" role="switch" aria-checked="true" aria-label="启用音量均衡"></button>
      </div>
      <div class="meter">
        <div class="bar">
          <div class="fill" id="bvb-fill"></div>
          <div class="target" id="bvb-target-mark"></div>
        </div>
        <div class="readout">
          <span class="lufs" id="bvb-lufs"><span id="bvb-lufs-value">--</span><span class="unit">LUFS</span></span>
          <span class="gain" id="bvb-gain">0.0 dB</span>
        </div>
      </div>
      <div class="controls">
        <label for="bvb-target">目标</label>
        <select id="bvb-target" aria-label="目标响度">
          <option value="-20">夜间 -20</option>
          <option value="-18">偏轻 -18</option>
          <option value="-16">标准 -16</option>
          <option value="-14">偏响 -14</option>
          <option value="custom">手动</option>
        </select>
        <input class="target-custom" id="bvb-target-custom" type="number" min="-40" max="0" step="0.5" inputmode="decimal" aria-label="手动目标响度 LUFS" hidden>
        <span class="target-unit" id="bvb-target-unit" hidden>LUFS</span>
        <button class="reset" id="bvb-reset" type="button">重新测量</button>
      </div>
      <div class="opacity-row">
        <label for="bvb-opacity">透明度</label>
        <input id="bvb-opacity" type="range" min="30" max="100" step="5" value="100" aria-label="面板透明度">
        <span class="opacity-value" id="bvb-opacity-value">100%</span>
      </div>
      <div class="foot" id="bvb-foot">自动把不同视频拉齐到同一响度，不改动 B 站原音量。</div>
    </div>
    <button class="mini" id="bvb-mini" type="button" data-tone="muted" title="展开音量均衡面板" aria-label="展开音量均衡面板">
      <span class="mini-logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none">
          <path d="M4 14V10" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M8.5 17V7" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M13 15.5V8.5" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M17.5 19V5" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M22 13V11" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
        </svg>
      </span>
      <span class="mini-dot" aria-hidden="true"></span>
    </button>
  `;

  function ensurePanel() {
    if (state.panel) return;
    const host = document.createElement('div');
    host.id = 'bvb-panel-host';
    const shadow = host.attachShadow({ mode: 'open' });
    // 用 DOMParser 而不是 shadow.innerHTML：AMO 的自动校验会把 innerHTML 赋值
    // 标成 "Unsafe assignment to innerHTML"，触发人工审核时的额外解释成本。
    // style 单独创建：DOMParser 可能把 <style> 放进 head，导致 shadow 根里没有样式。
    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    shadow.appendChild(style);
    const parsed = new DOMParser().parseFromString(PANEL_HTML, 'text/html');
    shadow.append(...Array.from(parsed.body.childNodes));
    (document.body || document.documentElement).appendChild(host);

    const $ = (id) => shadow.getElementById(id);
    state.panel = host;
    state.els = {
      shadow,
      panel: shadow.querySelector('.panel'),
      head: shadow.querySelector('.head'),
      mini: $('bvb-mini'),
      status: $('bvb-status'),
      toggle: $('bvb-toggle'),
      collapse: $('bvb-collapse'),
      fill: $('bvb-fill'),
      targetMark: $('bvb-target-mark'),
      lufs: $('bvb-lufs'),
      lufsValue: $('bvb-lufs-value'),
      gain: $('bvb-gain'),
      target: $('bvb-target'),
      targetCustom: $('bvb-target-custom'),
      targetUnit: $('bvb-target-unit'),
      reset: $('bvb-reset'),
      opacity: $('bvb-opacity'),
      opacityValue: $('bvb-opacity-value'),
      foot: $('bvb-foot'),
    };

    state.panelPos = defaultPosition();
    setPosition(state.panelPos.x, state.panelPos.y);
    host.style.opacity = '0';

    state.els.toggle.addEventListener('click', async () => {
      state.enabled = !state.enabled;
      state.els.toggle.setAttribute('aria-checked', String(state.enabled));
      state.els.panel.dataset.disabled = String(!state.enabled);
      if (!state.enabled) {
        applyGain(0, false);
      } else {
        reapplyBestGain();
      }
      updateUI(true);
      await saveSettings();
    });

    state.els.collapse.addEventListener('click', () => {
      setCollapsed(true);
    });

    state.els.mini.addEventListener('click', () => {
      if (state.suppressMiniClick) {
        state.suppressMiniClick = false;
        if (state.suppressMiniTimer) {
          clearTimeout(state.suppressMiniTimer);
          state.suppressMiniTimer = null;
        }
        return;
      }
      setCollapsed(false);
    });

    state.els.target.addEventListener('change', () => {
      if (state.els.target.value === 'custom') {
        state.targetMode = 'custom';
        state.targetLufs = clampTarget(state.customTargetLufs);
        refreshTargetUI();
        reapplyBestGain();
        updateUI(true);
        saveSettingsSoon();
        requestAnimationFrame(() => {
          state.els.targetCustom.focus();
          state.els.targetCustom.select();
        });
        return;
      }

      const value = Number(state.els.target.value);
      if (TARGET_PRESETS.includes(value)) {
        state.targetMode = 'preset';
        state.targetLufs = value;
        refreshTargetUI();
        reapplyBestGain();
        updateUI(true);
        saveSettingsSoon();
      }
    });

    const onCustomTarget = () => {
      const raw = state.els.targetCustom.value.trim();
      if (!raw) return;
      const value = Number(raw);
      if (!Number.isFinite(value)) return;
      state.targetMode = 'custom';
      state.customTargetLufs = clampTarget(value);
      state.targetLufs = state.customTargetLufs;
      reapplyBestGain();
      updateUI(true);
      saveSettingsSoon();
    };
    state.els.targetCustom.addEventListener('input', onCustomTarget);
    state.els.targetCustom.addEventListener('change', () => {
      onCustomTarget();
      state.els.targetCustom.value = state.targetLufs.toFixed(1);
    });

    state.els.opacity.addEventListener('input', () => {
      const value = Number(state.els.opacity.value);
      if (!Number.isFinite(value)) return;
      state.panelOpacity = Math.max(MIN_PANEL_OPACITY, Math.min(1, value / 100));
      state.els.opacityValue.textContent = `${Math.round(state.panelOpacity * 100)}%`;
      applyHostOpacity();
      saveSettingsSoon();
    });

    state.els.reset.addEventListener('click', () => {
      if (state.volumeTimer) {
        clearTimeout(state.volumeTimer);
        state.volumeTimer = null;
      }
      state.volumeChanging = false;
      state.meterRebuilding = false;
      state.frozenLufs = null;
      resetMeter(true);
      clearTimeout(ensurePanel.resetTimer);
      ensurePanel.resetTimer = setTimeout(() => {
        state.forceNeutralUntil = 0;
        reapplyBestGain();
      }, 1500);
      state.forceNeutralUntil = performance.now() + 1500;
      applyGain(0, false);
      state.usingCache = '';
      state.cachedLufs = null;
      state.pendingCache = null;
      state.lastCacheBlocks = 0;
      updateUI(true);
    });

    setupDrag(state.els.head, false);
    setupDrag(state.els.mini, true);

    state.els.mini.dataset.tone = 'muted';
    host.addEventListener('pointerdown', notePanelInteraction, true);
    state.els.panel.addEventListener('input', notePanelInteraction);
    state.els.panel.addEventListener('keydown', notePanelInteraction);
    host.addEventListener('pointerenter', () => {
      clearDockTimer();
      if (state.isFullscreen && effectiveCollapsed() && state.dockHidden) {
        setDockHidden(false);
      }
    });
    host.addEventListener('pointerleave', () => {
      if (state.isFullscreen && effectiveCollapsed() && state.dockSide) {
        scheduleDockHide(900);
      }
    });
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setStatus(text, tone = 'muted') {
    if (!state.els) return;
    setText(state.els.status, text);
    if (state.els.status.dataset.tone !== tone) state.els.status.dataset.tone = tone;
  }

  function gainFor(lufs) {
    return Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, state.targetLufs - lufs));
  }

  function clampTarget(value) {
    const clamped = Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, value));
    return Math.round(clamped * 10) / 10;
  }

  function refreshTargetUI() {
    if (!state.els) return;
    const custom = state.targetMode === 'custom';
    const selectValue = custom ? 'custom' : String(state.targetLufs);
    if (state.els.target.value !== selectValue) state.els.target.value = selectValue;
    state.els.targetCustom.hidden = !custom;
    state.els.targetUnit.hidden = !custom;
    if (custom && document.activeElement !== state.els.targetCustom) {
      state.els.targetCustom.value = state.targetLufs.toFixed(1);
    }
    if (state.els.opacity.value !== String(Math.round(state.panelOpacity * 100))) {
      state.els.opacity.value = String(Math.round(state.panelOpacity * 100));
    }
    state.els.opacityValue.textContent = `${Math.round(state.panelOpacity * 100)}%`;
    state.els.targetMark.style.left = `${lufsToPercent(state.targetLufs)}%`;
  }

  /**
   * MediaElementAudioSourceNode 的输出会带上 <video>.volume。
   * 测量值除以"测量期间生效的音量"，才能得到视频本身的响度；这样用户调小
   * B 站音量时，我们不会反过来把它补回去。
   *
   * 注意必须用测量块对应的音量（state.measureVolume），而不是当前
   * video.volume：用户刚拖动音量条后的短暂窗口里，worklet 里的块还是
   * 旧音量下测的，用新音量去补偿会让参考响度凭空跳 6 dB。
   */
  function volumeCompensatedLufs(lufs, volume = state.measureVolume) {
    if (!Number.isFinite(lufs)) return lufs;
    if (!Number.isFinite(volume) || volume <= 0) return lufs;
    return lufs - 20 * Math.log10(volume);
  }

  /**
   * 面板当前应显示的参考响度。
   * 音量调节后的重测窗口内显示冻结值（旧音量下已经补偿好的结果），
   * 保证"用户手动调小 B 站音量时，参考响度与增益方向保持不变"。
   */
  function displayedReferenceLufs(meter = state.meterData) {
    if (state.meterRebuilding && Number.isFinite(state.frozenLufs)) {
      return state.frozenLufs;
    }
    if (meter && Number.isFinite(meter.integrated)) {
      return volumeCompensatedLufs(meter.integrated);
    }
    if (meter && Number.isFinite(meter.shortTerm)) {
      return volumeCompensatedLufs(meter.shortTerm);
    }
    return null;
  }

  function formatDb(db) {
    const value = Math.abs(db) < 0.05 ? 0 : db;
    if (value === 0) return '0.0 dB';
    return `${value > 0 ? '+' : '−'}${Math.abs(value).toFixed(1)} dB`;
  }

  function lufsToPercent(lufs) {
    return Math.max(0, Math.min(100, ((lufs + 40) / 40) * 100));
  }

  function updateUI(force = false) {
    if (!state.els) return;
    const m = state.meterData;
    const video = state.video;
    const blocks = m && Number.isFinite(m.blocks) ? m.blocks : 0;
    const measured = displayedReferenceLufs(m);

    const lufsText = measured == null ? '--' : measured.toFixed(1);
    const lufsKey = `${lufsText}`;
    if (force || state.lastUI.lufs !== lufsKey) {
      state.els.lufsValue.textContent = lufsText;
      state.lastUI.lufs = lufsKey;
    }

    const gainText = state.enabled ? formatDb(state.appliedDb) : '已关闭';
    if (force || state.lastUI.gain !== gainText) {
      setText(state.els.gain, gainText);
      state.lastUI.gain = gainText;
    }

    const fill = measured == null ? 0 : lufsToPercent(measured);
    state.els.fill.style.width = `${fill.toFixed(1)}%`;

    let status = '';
    let tone = 'muted';
    if (!state.enabled) {
      status = '均衡已关闭';
    } else if (!state.ctx) {
      status = '点击页面空白处启用';
      tone = 'warn';
    } else if (!video) {
      status = '等待视频播放';
    } else if (video.muted || video.volume === 0) {
      status = '视频已静音';
      tone = 'warn';
    } else if (state.unsupportedReason && !state.fallbackMode) {
      status = state.unsupportedReason;
      tone = 'error';
    } else if (state.meterRebuilding) {
      status = '音量已调整 · 重新测量中…';
      tone = 'warn';
    } else if (blocks >= 25 && measured != null) {
      status = `已均衡 · 参考 ${measured.toFixed(1)} LUFS`;
      tone = 'active';
    } else if (blocks > 0) {
      status = `测量中 · ${(0.4 + blocks * 0.1).toFixed(1)} 秒`;
      tone = 'warn';
    } else {
      status = '准备测量…';
    }
    setStatus(status, tone);
    state.els.mini.dataset.tone = tone;
    refreshTargetUI();

    let foot = '自动把不同视频拉齐到同一响度，不改动 B 站原音量。';
    if (!state.enabled) {
      foot = '开关关闭时不会改动声音；测量结果仍会保留。';
    } else if (state.contextInfo && state.contextInfo.live) {
      foot = '直播流会持续校准，不缓存房间响度。';
    } else if (state.usingCache === 'up') {
      foot = '已按这位 UP 主的历史响度校准，播放几秒后会再精调。';
    } else if (state.usingCache === 'video') {
      foot = '已应用这个视频上次的测量结果。';
    } else if (state.fallbackMode) {
      foot = '当前使用兼容测量模式，精度略低于标准模式。';
    } else if (blocks >= 25) {
      foot = '测量只在本机进行，不会上传任何数据。';
    }
    if (state.els.foot.textContent !== foot) state.els.foot.textContent = foot;
    syncAutoMinimize();
  }

  // ---------------------------------------------------------------------------
  // 面板位置 / 收起 / 全屏贴边
  // ---------------------------------------------------------------------------

  function effectiveCollapsed() {
    if (state.isFullscreen) return !state.fullscreenExpanded;
    return state.panelCollapsed || state.autoMinimized;
  }

  function isBalancedReady() {
    if (!state.enabled || state.isFullscreen) return false;
    if (!state.ctx || state.ctx.state !== 'running' || !state.video) return false;
    if (state.video.muted || state.video.volume <= 0) return false;
    if (state.unsupportedReason && !state.fallbackMode) return false;
    const meter = state.meterData;
    if (!meter || !Number.isFinite(meter.blocks) || meter.blocks < 25) return false;
    const measured = Number.isFinite(meter.integrated) ? meter.integrated : meter.shortTerm;
    return Number.isFinite(measured) && meter.peak > 1e-5;
  }

  function clearAutoMinimizeTimer() {
    if (state.autoMinimizeTimer) {
      clearTimeout(state.autoMinimizeTimer);
      state.autoMinimizeTimer = null;
    }
  }

  function syncAutoMinimize() {
    if (state.autoMinimizeDone) {
      clearAutoMinimizeTimer();
      return;
    }
    if (!isBalancedReady() || effectiveCollapsed()) {
      clearAutoMinimizeTimer();
      return;
    }
    if (!state.autoMinimizeTimer) {
      state.autoMinimizeTimer = setTimeout(fireAutoMinimize, 5000);
    }
  }

  function fireAutoMinimize() {
    state.autoMinimizeTimer = null;
    if (state.autoMinimizeDone || !isBalancedReady() || effectiveCollapsed()) return;

    const focused = state.els && state.els.shadow ? state.els.shadow.activeElement : null;
    const focusedInside = focused && focused !== state.els.panel;
    if (state.drag || (state.panel && state.panel.matches(':hover')) || focusedInside) {
      state.autoMinimizeTimer = setTimeout(fireAutoMinimize, 2000);
      return;
    }

    state.autoMinimizeDone = true;
    state.autoMinimized = true;
    applyPanelState();
    requestAnimationFrame(() => {
      if (!state.isFullscreen) setPosition(state.panelPos.x, state.panelPos.y);
      refreshTargetUI();
    });
  }

  function notePanelInteraction() {
    if (state.autoMinimizeDone) return;
    clearAutoMinimizeTimer();
    syncAutoMinimize();
  }

  function resetAutoMinimize() {
    clearAutoMinimizeTimer();
    state.autoMinimized = false;
    state.autoMinimizeDone = false;
  }

  function hostSize() {
    if (!state.panel) return { width: 312, height: 190 };
    const rect = state.panel.getBoundingClientRect();
    return {
      width: rect.width || 312,
      height: rect.height || 190,
    };
  }

  function clampPosition(x, y) {
    const { width, height } = hostSize();
    const maxX = Math.max(4, window.innerWidth - width - 4);
    const maxY = Math.max(4, window.innerHeight - height - 4);
    return {
      x: Math.min(Math.max(4, Number.isFinite(x) ? x : maxX), maxX),
      y: Math.min(Math.max(4, Number.isFinite(y) ? y : maxY), maxY),
    };
  }

  function defaultPosition() {
    const { width, height } = hostSize();
    return {
      x: Math.max(4, window.innerWidth - width - 18),
      y: Math.max(4, window.innerHeight - height - 78),
    };
  }

  function setPosition(x, y) {
    if (!state.panel) return;
    const pos = clampPosition(x, y);
    state.panelPos = pos;
    state.panel.style.left = `${Math.round(pos.x)}px`;
    state.panel.style.top = `${Math.round(pos.y)}px`;
  }

  function dockX(side, hidden) {
    const { width } = hostSize();
    if (side === 'left') {
      return hidden ? -(width - DOCK_PEEK) : DOCK_GAP;
    }
    return hidden ? window.innerWidth - DOCK_PEEK : window.innerWidth - width - DOCK_GAP;
  }

  function applyHostOpacity() {
    if (!state.panel) return;
    const factor = state.dockHidden && state.isFullscreen && effectiveCollapsed() ? 0.55 : 1;
    state.panel.style.opacity = String(Math.max(0.08, state.panelOpacity * factor));
  }

  function clearDockTimer() {
    if (state.dockTimer) {
      clearTimeout(state.dockTimer);
      state.dockTimer = null;
    }
  }

  function scheduleDockHide(delay = 1600) {
    clearDockTimer();
    if (!state.isFullscreen || !effectiveCollapsed() || !state.dockSide) return;
    state.dockTimer = setTimeout(() => {
      state.dockTimer = null;
      if (state.isFullscreen && effectiveCollapsed() && state.dockSide) setDockHidden(true);
    }, delay);
  }

  function setDockHidden(hidden) {
    if (!state.panel) return;
    if (!state.dockSide || !state.isFullscreen || !effectiveCollapsed()) {
      state.dockHidden = false;
      applyHostOpacity();
      return;
    }
    state.dockHidden = Boolean(hidden);
    state.panel.dataset.docked = 'true';
    state.panel.dataset.dockHidden = String(state.dockHidden);
    const { height } = hostSize();
    const y = Math.max(4, Math.min(state.panelPos.y, window.innerHeight - height - 4));
    state.panelPos.y = y;
    state.panel.style.left = `${Math.round(dockX(state.dockSide, state.dockHidden))}px`;
    state.panel.style.top = `${Math.round(y)}px`;
    applyHostOpacity();
  }

  function applyPanelState() {
    if (!state.panel) return;
    state.panel.dataset.collapsed = String(effectiveCollapsed());
    state.panel.dataset.fullscreen = String(state.isFullscreen);

    if (state.isFullscreen && state.dockSide && effectiveCollapsed()) {
      state.panel.dataset.docked = 'true';
      setDockHidden(state.dockHidden);
      return;
    }

    delete state.panel.dataset.docked;
    delete state.panel.dataset.dockHidden;
    state.dockHidden = false;
    if (!Number.isFinite(state.panelPos.x) || !Number.isFinite(state.panelPos.y)) {
      state.panelPos = defaultPosition();
    }
    setPosition(state.panelPos.x, state.panelPos.y);
    applyHostOpacity();
  }

  function clampPanelPosition() {
    if (!state.panel || (state.isFullscreen && state.dockSide)) return;
    setPosition(state.panelPos.x, state.panelPos.y);
  }

  function dockToNearestSide() {
    if (!state.isFullscreen || !effectiveCollapsed()) return;
    const { width } = hostSize();
    state.dockSide = state.panelPos.x + width / 2 < window.innerWidth / 2 ? 'left' : 'right';
    state.dockHidden = false;
    applyPanelState();
    scheduleDockHide(1600);
  }

  function setCollapsed(collapsed) {
    if (state.isFullscreen) {
      state.fullscreenExpanded = !collapsed;
    } else {
      state.autoMinimizeDone = true;
      state.autoMinimized = false;
      clearAutoMinimizeTimer();
      state.panelCollapsed = collapsed;
    }
    state.dockHidden = false;
    applyPanelState();
    requestAnimationFrame(() => {
      if (!state.isFullscreen) {
        setPosition(state.panelPos.x, state.panelPos.y);
      } else if (!effectiveCollapsed()) {
        const { width } = hostSize();
        const x = state.dockSide === 'left' ? DOCK_GAP : window.innerWidth - width - DOCK_GAP;
        setPosition(x, state.panelPos.y);
      } else if (!state.dockSide) {
        dockToNearestSide();
      } else {
        scheduleDockHide(1500);
      }
      refreshTargetUI();
    });
    saveSettingsSoon();
  }

  function setupDrag(handle, allowButton) {
    if (!handle) return;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (!allowButton && event.target.closest('button, select, input, label, a')) return;
      beginDrag(event, handle);
    });
  }

  function beginDrag(event, handle) {
    if (!state.panel) return;
    const rect = state.panel.getBoundingClientRect();
    state.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      moved: false,
    };
    state.dockHidden = false;
    applyHostOpacity();
    try { handle.setPointerCapture(event.pointerId); } catch {}
    state.panel.classList.add('dragging');
    document.addEventListener('pointermove', onDragMove, true);
    document.addEventListener('pointerup', endDrag, true);
    document.addEventListener('pointercancel', endDrag, true);
  }

  function onDragMove(event) {
    if (!state.drag || event.pointerId !== state.drag.pointerId) return;
    const dx = event.clientX - state.drag.startX;
    const dy = event.clientY - state.drag.startY;
    if (!state.drag.moved && Math.hypot(dx, dy) < 4) return;
    state.drag.moved = true;
    if (state.dockSide) {
      state.dockSide = null;
      delete state.panel.dataset.docked;
      delete state.panel.dataset.dockHidden;
      state.dockHidden = false;
      applyHostOpacity();
    }
    setPosition(state.drag.left + dx, state.drag.top + dy);
    event.preventDefault();
  }

  function endDrag(event) {
    if (!state.drag || (event && event.pointerId !== state.drag.pointerId)) return;
    const moved = state.drag.moved;
    state.drag = null;
    state.panel.classList.remove('dragging');
    document.removeEventListener('pointermove', onDragMove, true);
    document.removeEventListener('pointerup', endDrag, true);
    document.removeEventListener('pointercancel', endDrag, true);
    if (!moved) return;
    state.suppressMiniClick = true;
    if (state.suppressMiniTimer) clearTimeout(state.suppressMiniTimer);
    state.suppressMiniTimer = setTimeout(() => {
      state.suppressMiniClick = false;
      state.suppressMiniTimer = null;
    }, 400);
    saveSettingsSoon();
    if (state.isFullscreen && effectiveCollapsed()) {
      dockToNearestSide();
    } else {
      setPosition(state.panelPos.x, state.panelPos.y);
    }
  }

  function placePanel() {
    if (!state.panel) return;
    const fs = document.fullscreenElement;

    // 直播播放器可能位于同源 iframe 内。iframe 全屏时，顶层文档的
    // fullscreenElement 是 iframe 本身，把面板 append 到 iframe 元素上不会渲染；
    // 同源时直接把面板 adopt 到 iframe 文档里，退出全屏后再移回顶层。
    if (fs && fs.tagName === 'IFRAME') {
      try {
        const frameDocument = fs.contentDocument;
        if (frameDocument && frameDocument.body) {
          if (state.panel.ownerDocument !== frameDocument) {
            frameDocument.body.appendChild(frameDocument.adoptNode(state.panel));
          } else if (state.panel.parentElement !== frameDocument.body) {
            frameDocument.body.appendChild(state.panel);
          }
          return;
        }
      } catch {
        // 跨域 iframe 只能在顶层保留面板
      }
    }

    const parent = fs && fs.tagName !== 'VIDEO' ? fs : (document.body || document.documentElement);
    if (state.panel.ownerDocument !== document) {
      try {
        document.body.appendChild(document.adoptNode(state.panel));
      } catch {
        // iframe 文档已经销毁时保持现状，下一次 tick 会再尝试
      }
    } else if (state.panel.parentElement !== parent) {
      parent.appendChild(state.panel);
    }
  }

  function isWebFullscreen() {
    const selector = '.bpx-player-container[data-screen="full"], .bpx-player-container[data-screen="web"], ' +
      '.bilibili-player-video-wrap[data-screen="full"], .bilibili-player-video-wrap[data-screen="web"], ' +
      '#bilibili-player[data-screen="full"]';
    if (document.querySelector(selector)) return true;
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try {
        const frameDocument = frame.contentDocument;
        if (frameDocument && (frameDocument.fullscreenElement || frameDocument.querySelector(selector))) {
          return true;
        }
      } catch {
        // 跨域 iframe 跳过
      }
    }
    return false;
  }

  function detectFullscreen() {
    return Boolean(document.fullscreenElement) || isWebFullscreen();
  }

  function handleFullscreenChange(next = detectFullscreen()) {
    if (next === state.isFullscreen) {
      if (next) placePanel();
      return;
    }
    if (next) {
      state.preFullscreen = {
        collapsed: state.panelCollapsed,
        x: state.panelPos.x,
        y: state.panelPos.y,
      };
      state.isFullscreen = true;
      state.fullscreenExpanded = false;
      state.dockHidden = false;
      clearAutoMinimizeTimer();
      placePanel();
      const { width } = hostSize();
      state.dockSide = state.panelPos.x + width / 2 < window.innerWidth / 2 ? 'left' : 'right';
      applyPanelState();
      requestAnimationFrame(() => {
        const { height } = hostSize();
        state.panelPos.y = Math.min(Math.max(12, state.panelPos.y), Math.max(12, window.innerHeight - height - 12));
        setDockHidden(false);
        scheduleDockHide(1800);
      });
    } else {
      clearDockTimer();
      state.isFullscreen = false;
      state.fullscreenExpanded = false;
      state.dockSide = null;
      state.dockHidden = false;
      if (state.preFullscreen) {
        state.panelCollapsed = state.preFullscreen.collapsed;
        if (Number.isFinite(state.preFullscreen.x) && Number.isFinite(state.preFullscreen.y)) {
          state.panelPos = { x: state.preFullscreen.x, y: state.preFullscreen.y };
        }
      }
      state.preFullscreen = null;
      placePanel();
      applyPanelState();
      requestAnimationFrame(clampPanelPosition);
    }
  }

  // ---------------------------------------------------------------------------
  // 设置与缓存
  // ---------------------------------------------------------------------------

  async function loadSettings() {
    const saved = await storage.get('settings', {});
    if (saved && typeof saved === 'object') {
      state.enabled = saved.enabled !== false;

      const savedTarget = Number(saved.targetLufs);
      if (Number.isFinite(savedTarget)) state.targetLufs = clampTarget(savedTarget);

      const savedCustom = Number(saved.customTargetLufs);
      if (Number.isFinite(savedCustom)) {
        state.customTargetLufs = clampTarget(savedCustom);
      } else {
        state.customTargetLufs = state.targetLufs;
      }

      state.targetMode = saved.targetMode === 'custom' || !TARGET_PRESETS.includes(state.targetLufs)
        ? 'custom'
        : 'preset';
      if (state.targetMode === 'custom') state.targetLufs = state.customTargetLufs;

      const opacity = Number(saved.opacity);
      if (Number.isFinite(opacity)) {
        state.panelOpacity = Math.max(MIN_PANEL_OPACITY, Math.min(1, opacity));
      }

      state.panelCollapsed = saved.collapsed === true;

      const pos = saved.panelPos;
      if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        state.panelPos = { x: pos.x, y: pos.y };
      }
    }

    const cache = await storage.get('loudnessCache', {});
    if (cache && typeof cache === 'object') {
      const now = Date.now();
      const entries = Object.entries(cache).filter(([, value]) => {
        return value && Number.isFinite(value.lufs) && Number.isFinite(value.ts) && now - value.ts < CACHE_MAX_AGE_MS;
      });
      entries.sort((a, b) => b[1].ts - a[1].ts);
      state.cache = Object.fromEntries(entries.slice(0, CACHE_MAX_ENTRIES));
    }
    if (state.els) {
      state.els.toggle.setAttribute('aria-checked', String(state.enabled));
      state.els.panel.dataset.disabled = String(!state.enabled);
      applyPanelState();
      refreshTargetUI();
    }
  }

  async function saveSettings() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    await storage.set('settings', {
      enabled: state.enabled,
      targetLufs: state.targetLufs,
      targetMode: state.targetMode,
      customTargetLufs: state.customTargetLufs,
      opacity: state.panelOpacity,
      collapsed: state.panelCollapsed,
      panelPos: {
        x: Number.isFinite(state.panelPos.x) ? Math.round(state.panelPos.x) : null,
        y: Number.isFinite(state.panelPos.y) ? Math.round(state.panelPos.y) : null,
      },
    });
  }

  function saveSettingsSoon() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      saveSettings().catch(() => {});
    }, 350);
  }

  function cacheKeyList(info = state.contextInfo) {
    if (!info || info.live) return [];
    const keys = [];
    if (info.bv) keys.push(`v:${info.bv}`);
    if (info.mid) keys.push(`u:${info.mid}`);
    return keys;
  }

  function lookupCache(info = state.contextInfo) {
    const now = Date.now();
    for (const key of cacheKeyList(info)) {
      const entry = state.cache[key];
      if (entry && Number.isFinite(entry.lufs) && now - entry.ts < CACHE_MAX_AGE_MS) {
        return { ...entry, key };
      }
    }
    return null;
  }

  function pruneCache() {
    const now = Date.now();
    // 运行期也按年龄淘汰：长时间使用后过期条目不继续占着本地缓存。
    const alive = Object.entries(state.cache).filter(([, value]) => {
      return value && Number.isFinite(value.ts) && now - value.ts < CACHE_MAX_AGE_MS;
    });
    alive.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
    state.cache = Object.fromEntries(alive.slice(0, CACHE_MAX_ENTRIES));
  }

  /**
   * 只更新内存缓存并打脏标，真正写 storage 由 scheduleCacheFlush 节流合并。
   * 这样快速连续切换视频、或长时间连续观看时，不会每次都整块重写。
   */
  function writeCache(lufs) {
    const info = state.contextInfo;
    if (!info || info.live || !Number.isFinite(lufs)) return;
    const now = Date.now();
    const value = {
      lufs: Math.round(lufs * 10) / 10,
      ts: now,
      title: (info.title || '').slice(0, 120),
      up: (info.upName || '').slice(0, 60),
    };
    const keys = cacheKeyList(info);
    if (!keys.length) return;
    for (const key of keys) state.cache[key] = value;
    pruneCache();
    state.cacheDirty = true;
    state.lastCacheWriteAt = now;
    scheduleCacheFlush();
  }

  function scheduleCacheFlush() {
    if (state.cacheFlushTimer || !state.cacheDirty) return;
    state.cacheFlushTimer = setTimeout(() => {
      state.cacheFlushTimer = null;
      flushCacheNow();
    }, CACHE_FLUSH_INTERVAL_MS);
  }

  async function flushCacheNow() {
    if (state.cacheFlushTimer) {
      clearTimeout(state.cacheFlushTimer);
      state.cacheFlushTimer = null;
    }
    if (!state.cacheDirty) return;
    // 存的是当前内存快照的引用；storage 失败时保留脏标，下次再试。
    state.cacheDirty = false;
    try {
      await storage.set('loudnessCache', state.cache);
    } catch (error) {
      console.warn(LOG_PREFIX, '响度缓存写入失败，稍后重试', error);
      state.cacheDirty = true;
    }
  }

  function flushCacheSoon(lufs) {
    if (!Number.isFinite(lufs)) return;
    const now = Date.now();
    // 同一条目至少间隔一个节流周期才更新内存值；最终落盘仍由定时器合并。
    if (now - state.lastCacheWriteAt < CACHE_FLUSH_INTERVAL_MS) return;
    writeCache(lufs);
  }

  // ---------------------------------------------------------------------------
  // 播放器与页面上下文
  // ---------------------------------------------------------------------------

  function getLiveRoomId() {
    if (location.hostname === 'live.bilibili.com') {
      const match = location.pathname.match(/^\/(?:blanc\/)?(\d+)/i);
      if (match) return match[1];
    }
    if (location.pathname.startsWith('/blackboard/live/') || location.pathname.startsWith('/live/')) {
      const pathMatch = location.pathname.match(/\/(\d+)(?:\/|$)/);
      if (pathMatch) return pathMatch[1];
      const queryMatch = location.search.match(/[?&](?:room_id|roomId)=(\d+)/i);
      if (queryMatch) return queryMatch[1];
    }
    return '';
  }

  function readContext() {
    const match = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i)
      || location.search.match(/[?&]bvid=(BV[0-9A-Za-z]+)/i);
    const bv = match ? match[1] : '';
    const roomId = getLiveRoomId();
    const live = Boolean(roomId);
    let mid = '';
    let upName = '';
    const upLink = document.querySelector(
      live
        ? '#head-info-vm .up-name, .room-owner-username, .up-name, a[href*="space.bilibili.com"]'
        : '.up-name, .up-info-container .up-name, .up-detail .up-name, a.up-name'
    ) || document.querySelector('a[href*="space.bilibili.com"]');
    if (upLink) {
      const anchor = upLink.closest('a') || upLink;
      const href = anchor.getAttribute('href') || anchor.href || '';
      const midMatch = href.match(/space\.bilibili\.com\/(\d+)/);
      if (midMatch) mid = midMatch[1];
      upName = (upLink.textContent || '').trim();
    }

    const titleEl = document.querySelector(
      live
        ? 'h1.live-room-title, .room-title, #live-title, h1[title]'
        : 'h1.video-title, .video-title, h1[title]'
    );
    const title = titleEl
      ? (titleEl.getAttribute('title') || titleEl.textContent || '').trim()
      : (document.title || '').replace(/[_\-|]\s*(哔哩哔哩直播|哔哩哔哩).*$/, '').trim();

    let key;
    if (live) key = `l:${roomId}`;
    else if (bv) key = `v:${bv}`;
    else key = `p:${location.pathname}${location.search}`;

    const info = {
      key,
      bv,
      mid,
      upName,
      title,
      live,
      roomId,
    };

    // 测试钩子：端到端页面没有 B 站 DOM，用它注入 mid/bv 等字段，
    // 验证"UP 主历史命中 → 初值 → 新测量接管"的完整链路。
    if (IS_TEST && window.__BVB_CONTEXT_OVERRIDE__) {
      Object.assign(info, window.__BVB_CONTEXT_OVERRIDE__);
    }
    return info;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const view = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
    const style = view.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return true;
  }

  function collectVideosFromDocument(doc, depth = 0, videos = []) {
    videos.push(...Array.from(doc.querySelectorAll('video')));
    if (depth >= 2) return videos;
    for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
      try {
        const frameDocument = frame.contentDocument;
        if (frameDocument) collectVideosFromDocument(frameDocument, depth + 1, videos);
      } catch {
        // 跨域 iframe 跳过
      }
    }
    return videos;
  }

  function collectVideos() {
    // B 站直播的播放器可能放在同源的 blanc iframe（甚至嵌套 iframe）里，
    // 顶层脚本仍然可以直接拿到 video 元素并接入 Web Audio。
    return collectVideosFromDocument(document);
  }

  function bindFrameGestures(doc = document, depth = 0) {
    for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
      let frameDocument;
      try {
        frameDocument = frame.contentDocument;
      } catch {
        continue;
      }
      if (!frameDocument) continue;
      if (frame.__bvbGestureBound !== frameDocument) {
        frame.__bvbGestureBound = frameDocument;
        frameDocument.addEventListener('pointerdown', onGesture, true);
        frameDocument.addEventListener('keydown', onGesture, true);
        frameDocument.addEventListener('touchstart', onGesture, true);
      }
      if (depth < 2) bindFrameGestures(frameDocument, depth + 1);
    }
  }

  function findMainVideo() {
    const videos = collectVideos();
    let best = null;
    let bestScore = -Infinity;

    for (const video of videos) {
      if (!isVisible(video)) continue;
      const rect = video.getBoundingClientRect();
      if (rect.width < 160 || rect.height < 90) continue;

      let score = rect.width * rect.height;
      if (!video.paused && !video.ended) score += 100000000;
      if (!video.muted && video.volume > 0) score += 50000000;
      if (video.closest('#bilibili-player, .bpx-player-container, .bilibili-player-video, .bpx-player-video-area, #live-player, .live-player, .live-player-mount, #player-wrap, .web-player')) {
        score += 200000000;
      }
      if (score > bestScore) {
        bestScore = score;
        best = video;
      }
    }
    return best;
  }

  function bindVideo(video) {
    if (!video || video.__bvbBound) return;
    video.__bvbBound = true;
    video.addEventListener('play', () => {
      ensureContext().then((ok) => {
        if (ok) attach(video);
      }).catch(() => {});
      updateUI();
    });
    video.addEventListener('seeking', () => {
      // 同一视频内拖动进度：清测量历史，但不更换会话（仍是这个视频的测量）。
      resetMeter(true);
      state.lastCacheBlocks = 0;
      updateUI(true);
    });
    // loadstart 是"这个元素开始加载一条新媒体流"最可靠的信号，
    // 比 500ms 轮询 currentSrc 更及时，也不会被 loadedmetadata 抢先覆盖状态。
    // SPA 切 P / 切视频（同一 <video> 换 src）走这里。
    video.addEventListener('loadstart', () => {
      if (video.currentSrc && video.currentSrc !== state.handledSrc) {
        beginStreamSession(video, video.currentSrc);
      }
    });
    video.addEventListener('volumechange', () => {
      // 音量条会改变 source 的输出电平，而 worklet 里已有的块仍是旧音量下测的。
      // 处理方式：
      //   1. 立刻冻结旧音量下已补偿好的参考响度与当前增益，面板读数和增益方向都不动；
      //   2. 等音量条稳定（250 ms 无新变化）后，以新音量开启一个全新测量世代；
      //   3. 新测量攒够 REBUILD_READY_BLOCKS 个块后解冻。
      // 这样用户调小 B 站音量时，参考响度不会凭空跳变，增益也不会被反向补回去。
      const wasRebuilding = state.meterRebuilding;
      if (!wasRebuilding) {
        const meter = state.meterData;
        const raw = meter
          ? (Number.isFinite(meter.integrated) ? meter.integrated
            : (Number.isFinite(meter.shortTerm) ? meter.shortTerm : null))
          : null;
        // 用"测量期间生效的音量"补偿，而不是变化后的当前音量。
        state.frozenLufs = Number.isFinite(raw)
          ? volumeCompensatedLufs(raw, state.measureVolume)
          : null;
      }
      state.volumeChanging = true;
      state.meterRebuilding = true;
      if (state.volumeTimer) clearTimeout(state.volumeTimer);
      state.volumeTimer = setTimeout(() => {
        state.volumeTimer = null;
        state.volumeChanging = false;
        // 新音量下重新测量：新世代让旧块的滞留消息全部失效。
        state.measureVolume = Number.isFinite(video.volume) ? video.volume : 1;
        resetMeter(true, { bumpEpoch: true });
        updateUI(true);
      }, VOLUME_SETTLE_MS);
      updateUI(true);
    });
  }

  /**
   * 开始一个新的媒体流测量会话（同一 video 元素换 src）。
   * 测量归属、世代、面板计时全部归零重来；历史缓存只作初值，且等音频图就绪后才套用。
   */
  function beginStreamSession(video, src) {
    state.handledSrc = src;
    state.sessionId += 1;
    state.usingCache = '';
    state.cachedLufs = null;
    state.pendingCache = null;
    state.lastCacheBlocks = 0;
    state.meterRebuilding = false;
    state.frozenLufs = null;
    state.measureVolume = Number.isFinite(video.volume) ? video.volume : 1;
    if (state.volumeTimer) {
      clearTimeout(state.volumeTimer);
      state.volumeTimer = null;
    }
    state.volumeChanging = false;
    resetMeter(true, { bumpEpoch: true });
    // 面板收起/展开与自动收起计时随新流重新开始。
    resetAutoMinimize();
    applyPanelState();

    // 直播上下文 cacheKeyList 恒为空，查不到缓存，读数自然清零重测。
    const cached = lookupCache();
    if (cached && state.enabled && state.gain) {
      state.pendingCache = cached;
      state.cachedLufs = cached.lufs;
      state.usingCache = cached.key.startsWith('u:') ? 'up' : 'video';
      // 此刻音频图仍连着这个元素，但旧流已经结束、新流刚开始，
      // 对同一张图立即套用历史初值不会再误加到"上一个视频"。
      applyGain(gainFor(cached.lufs), true);
    } else if (state.enabled && state.gain) {
      applyGain(0, true);
    }
    updateUI(true);
  }

  // ---------------------------------------------------------------------------
  // 音频图
  // ---------------------------------------------------------------------------

  function getWorkletUrl() {
    if (window.__BVB_WORKLET_URL__) return window.__BVB_WORKLET_URL__;
    const runtime = extApi && extApi.api.runtime;
    if (runtime && runtime.getURL) {
      // Chromium 得到 chrome-extension://…，Firefox 得到 moz-extension://…
      return runtime.getURL('src/loudness-worklet.js');
    }
    return new URL('loudness-worklet.js', location.href).href;
  }

  async function fetchWorkletCode(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`读取 worklet 失败：HTTP ${response.status}`);
    return response.text();
  }

  /**
   * 加载 AudioWorklet 模块。
   *
   * Chromium 可以直接把扩展 URL 交给 addModule；Firefox 对 worklet 模块的取源
   * 和 blob 的 principal 更严格，所以按顺序退让：
   *   1. 扩展 URL（chrome-extension:// / moz-extension://）；
   *   2. 先用扩展权限 fetch 源码，再转成 Blob URL 加载。
   * 两条路径都失败时，调用方会退到 AnalyserNode 兼容测量。
   */
  async function loadWorklet(ctx) {
    if (ctx.__bvbWorkletLoaded) return state.workletMode || 'direct';
    const url = getWorkletUrl();
    const failures = [];

    try {
      await ctx.audioWorklet.addModule(url);
      ctx.__bvbWorkletLoaded = true;
      state.workletMode = 'direct';
      return 'direct';
    } catch (error) {
      failures.push(`直接加载：${(error && error.message) || error}`);
      console.warn(LOG_PREFIX, 'AudioWorklet 直接加载失败，改用 Blob URL', error);
    }

    try {
      const code = await fetchWorkletCode(url);
      const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      try {
        await ctx.audioWorklet.addModule(blobUrl);
      } finally {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
      }
      ctx.__bvbWorkletLoaded = true;
      state.workletMode = 'blob';
      return 'blob';
    } catch (error) {
      failures.push(`Blob 加载：${(error && error.message) || error}`);
      console.warn(LOG_PREFIX, 'AudioWorklet Blob 加载也失败', error);
    }

    throw new Error(failures.join('；'));
  }

  async function ensureContext() {
    if (state.ctx) {
      if (state.ctx.state === 'suspended') {
        try {
          await state.ctx.resume();
        } catch {
          // 浏览器仍要求用户手势
        }
      }
      return state.ctx.state === 'running';
    }

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      state.unsupportedReason = '浏览器不支持 Web Audio';
      updateUI(true);
      return false;
    }

    try {
      state.ctx = new AudioContextClass({ latencyHint: 'interactive' });
      if (state.ctx.state === 'suspended') {
        try {
          await state.ctx.resume();
        } catch {
          // 等待用户手势
        }
      }
    } catch (error) {
      console.warn(LOG_PREFIX, '创建 AudioContext 失败', error);
      state.unsupportedReason = '无法启动音频处理';
      updateUI(true);
      return false;
    }

    return state.ctx.state === 'running';
  }

  function getSource(video) {
    if (state.sourceCache.has(video)) return state.sourceCache.get(video);
    const source = state.ctx.createMediaElementSource(video);
    state.sourceCache.set(video, source);
    return source;
  }

  function detachAudio() {
    if (state.volumeTimer) {
      clearTimeout(state.volumeTimer);
      state.volumeTimer = null;
    }
    state.volumeChanging = false;
    if (state.fallbackTimer) {
      clearInterval(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    if (state.meterPort) {
      try { state.meterPort.onmessage = null; } catch {}
      state.meterPort = null;
    }
    if (state.meter) {
      try { state.meter.disconnect(); } catch {}
      state.meter = null;
    }
    if (state.silentNode) {
      try { state.silentNode.disconnect(); } catch {}
      state.silentNode = null;
    }
    if (state.gain) {
      try { state.gain.disconnect(); } catch {}
      state.gain = null;
    }
    if (state.limiter) {
      try { state.limiter.disconnect(); } catch {}
      state.limiter = null;
    }
    if (state.source) {
      try { state.source.disconnect(); } catch {}
      state.source = null;
    }
    state.attachedVideo = null;
    state.meterData = null;
    state.fallbackBuffer = null;
    state.fallbackBlocks = 0;
    state.fallbackLufs = null;
    state.meterRebuilding = false;
    state.frozenLufs = null;
  }

  function createLimiter() {
    const limiter = state.ctx.createDynamicsCompressor();
    limiter.threshold.value = -2.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.25;
    return limiter;
  }

  function setupAnalyserMeter(source) {
    const analyser = state.ctx.createAnalyser();
    analyser.fftSize = 8192;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);

    const silent = state.ctx.createGain();
    silent.gain.value = 0;
    analyser.connect(silent);
    silent.connect(state.ctx.destination);

    state.meter = analyser;
    state.silentNode = silent;
    const buffer = new Float32Array(analyser.fftSize);
    state.fallbackBuffer = buffer;
    state.fallbackBlocks = 0;
    state.fallbackLufs = null;
    state.fallbackMode = true;
    state.unsupportedReason = '';

    state.fallbackTimer = setInterval(() => {
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      let peak = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const sample = buffer[i];
        sum += sample * sample;
        const abs = sample < 0 ? -sample : sample;
        if (abs > peak) peak = abs;
      }
      const rms = Math.sqrt(sum / buffer.length);
      if (rms > 1e-6) {
        const instant = -0.691 + 20 * Math.log10(rms);
        state.fallbackLufs = state.fallbackLufs == null ? instant : state.fallbackLufs * 0.82 + instant * 0.18;
      }
      state.fallbackBlocks += 1;
      if (state.fallbackLufs != null) {
        handleMeter({
          type: 'loudness',
          integrated: state.fallbackLufs,
          shortTerm: state.fallbackLufs,
          recent: state.fallbackLufs,
          blocks: state.fallbackBlocks,
          peak,
          fallback: true,
          epoch: state.meterEpoch,
        });
      }
    }, 100);
    return true;
  }

  async function setupMeter(source) {
    try {
      await loadWorklet(state.ctx);
      const node = new AudioWorkletNode(state.ctx, 'bvb-loudness', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
      node.port.onmessage = (event) => handleMeter(event.data);
      source.connect(node);

      const silent = state.ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(state.ctx.destination);

      state.meter = node;
      state.meterPort = node.port;
      state.unsupportedReason = '';
      // 新建的 worklet 实例 epoch 从 0 开始；把它对齐到当前测量世代，
      // 这样切换前滞留的旧节点消息（即使晚到）也会因 epoch 不符被丢弃。
      try { node.port.postMessage({ type: 'reset', epoch: state.meterEpoch }); } catch {}
      return true;
    } catch (error) {
      console.warn(LOG_PREFIX, 'AudioWorklet 不可用，改用兼容模式', error);
      try {
        return setupAnalyserMeter(source);
      } catch (fallbackError) {
        console.warn(LOG_PREFIX, '兼容测量也失败', fallbackError);
        state.unsupportedReason = '无法测量此视频的音频';
        return false;
      }
    }
  }

  async function attach(video) {
    if (!video || state.attaching) return;
    if (!state.ctx || state.ctx.state !== 'running') {
      state.video = video;
      return;
    }
    if (state.source && state.gain && state.attachedVideo === video) return;

    // 记录本次接管所属的会话；每个 await 之后都核对，快速连续换视频时，
    // 过期会话的异步结果一律丢弃，测量与增益调整不会互相打断。
    const session = state.sessionId;
    state.attaching = true;
    try {
      detachAudio();
      if (session !== state.sessionId) return;
      state.video = video;
      state.unsupportedReason = '';
      state.fallbackMode = false;
      state.currentSrc = video.currentSrc;
      state.handledSrc = video.currentSrc;
      state.measureVolume = Number.isFinite(video.volume) ? video.volume : 1;
      state.meterRebuilding = false;
      state.frozenLufs = null;

      let source;
      try {
        source = getSource(video);
      } catch (error) {
        console.warn(LOG_PREFIX, '无法接管视频音频', error);
        state.unsupportedReason = '无法接管此视频的音频';
        state.attachedVideo = video;
        updateUI(true);
        return;
      }

      state.source = source;
      state.gain = state.ctx.createGain();
      state.gain.gain.value = 1;
      state.limiter = createLimiter();

      source.connect(state.gain);
      state.gain.connect(state.limiter);
      state.limiter.connect(state.ctx.destination);
      state.attachedVideo = video;

      const meterOk = await setupMeter(source);
      // await 期间可能已经切到下一个视频：这张图会被下一次 attach 拆除，
      // 本次不再写任何增益或读数。
      if (session !== state.sessionId) return;
      if (!meterOk) {
        // 至少让声音按原样播放
        state.unsupportedReason = '无法测量此视频的音频';
        applyGain(0, true);
        updateUI(true);
        return;
      }

      state.lastCacheBlocks = 0;
      // 历史值只作初值，而且必须等新视频自己的音频图和测量器就绪后才套用；
      // 之后新测量攒够块数会立即接管（见 maybeAdapt 的 blocks 门控）。
      const cached = state.pendingCache || lookupCache();
      state.pendingCache = null;
      if (cached) {
        state.cachedLufs = cached.lufs;
        state.usingCache = cached.key.startsWith('u:') ? 'up' : 'video';
        if (state.enabled) applyGain(gainFor(cached.lufs), true);
      } else {
        state.usingCache = '';
        state.cachedLufs = null;
        if (state.enabled) applyGain(0, true);
      }
      state.status = 'measuring';
      updateUI(true);
    } finally {
      state.attaching = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 测量结果与增益控制
  // ---------------------------------------------------------------------------

  function handleMeter(message) {
    if (!message || message.type !== 'loudness') return;
    if (!Number.isFinite(message.blocks)) return;
    // 世代隔离：切换视频 / 重测后，旧测量器滞留的消息直接丢弃，
    // 读数只归属当前视频。兼容模式（AnalyserNode）没有独立实例，
    // 由主线程在发送时盖上当前 epoch，天然一致。
    if (Number.isFinite(message.epoch) && message.epoch !== state.meterEpoch) return;
    state.meterData = message;

    if (state.meterRebuilding && message.blocks >= REBUILD_READY_BLOCKS) {
      // 新音量下的测量已经重新建立，解除冻结，读数与自适应交还给新测量。
      state.meterRebuilding = false;
      state.frozenLufs = null;
    }

    if (message.blocks >= 25 && Number.isFinite(message.integrated)) {
      state.lastStableLufs = message.integrated;
    }

    maybeAdapt(message);
    if (!state.meterRebuilding
      && message.blocks >= 60 && message.blocks - state.lastCacheBlocks >= 60) {
      if (Number.isFinite(message.integrated) && message.peak > 1e-4) {
        state.lastCacheBlocks = message.blocks;
        flushCacheSoon(volumeCompensatedLufs(message.integrated));
      }
    }
    updateUI();
  }

  function maybeAdapt(message) {
    if (!state.enabled || !state.gain) return;
    if (state.volumeChanging || state.meterRebuilding) return;
    const now = performance.now();
    if (now < state.forceNeutralUntil) return;
    if (now - state.lastAdaptAt < 400) return;

    // 历史初值的释放必须独立于"有没有有效信号"：哪怕新视频长时间静音
    // （peak 门限会让后面的增益逻辑提前返回），到点也要清掉历史标记，
    // 否则面板会无限期停在上一个视频/UP 主的历史读数上。
    if (state.usingCache) {
      if (message.blocks < 60 && message.blocks < CACHE_HOLD_MAX_BLOCKS) return;
      state.usingCache = '';
    }

    let reference = null;
    if (message.blocks >= 60 && Number.isFinite(message.integrated)) {
      reference = message.integrated;
    } else if (message.blocks >= 25) {
      reference = Number.isFinite(message.recent)
        ? message.recent
        : (Number.isFinite(message.shortTerm) ? message.shortTerm : null);
    }
    if (reference == null || !Number.isFinite(reference)) return;
    if (message.peak <= 1e-5) return;

    // 用测量期间生效的音量补偿，避免用户调节音量后参考响度跳变。
    reference = volumeCompensatedLufs(reference);
    if (!Number.isFinite(reference)) return;

    const desired = gainFor(reference);
    if (Math.abs(desired - state.appliedDb) < 1.0) return;

    state.lastAdaptAt = now;
    applyGain(desired, false);
  }

  function applyGain(db, immediate) {
    if (!state.gain || !state.ctx) return;
    const clamped = Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, db));
    const linear = Math.pow(10, clamped / 20);
    const now = state.ctx.currentTime;
    const param = state.gain.gain;

    try {
      if (immediate) {
        param.cancelScheduledValues(now);
        param.setValueAtTime(linear, now);
      } else if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(now);
        param.setTargetAtTime(linear, now, 0.22);
      } else {
        param.cancelScheduledValues(now);
        param.setTargetAtTime(linear, now, 0.22);
      }
    } catch {
      param.value = linear;
    }
    state.appliedDb = clamped;
  }

  function reapplyBestGain() {
    if (!state.enabled) {
      applyGain(0, false);
      return;
    }
    if (state.meterData && Number.isFinite(state.meterData.integrated) && state.meterData.blocks >= 25) {
      applyGain(gainFor(volumeCompensatedLufs(state.meterData.integrated)), false);
      return;
    }
    if (state.cachedLufs != null) {
      applyGain(gainFor(state.cachedLufs), false);
    }
  }

  /**
   * 重置测量器。
   * @param {boolean} sendToWorklet 是否向 worklet 发送 reset
   * @param {object} [opts]
   * @param {boolean} [opts.bumpEpoch] 是否开启新测量世代。发送 reset 时默认
   *        开启：主线程与 worklet 同步自增，旧世代滞留消息全部被丢弃。
   *        仅清主线程状态（sendToWorklet=false）时不涉及世代，无需 bump。
   */
  function resetMeter(sendToWorklet, opts = {}) {
    const bumpEpoch = opts.bumpEpoch !== undefined ? opts.bumpEpoch : sendToWorklet;
    if (bumpEpoch) state.meterEpoch += 1;
    state.meterData = null;
    state.lastStableLufs = null;
    state.lastCacheBlocks = 0;
    if (state.fallbackTimer) {
      state.fallbackBlocks = 0;
      state.fallbackLufs = null;
    }
    if (sendToWorklet && state.meterPort) {
      try { state.meterPort.postMessage({ type: 'reset', epoch: state.meterEpoch }); } catch {}
    }
  }

  // ---------------------------------------------------------------------------
  // 导航与生命周期
  // ---------------------------------------------------------------------------

  async function onNewContext(info) {
    state.contextInfo = info;
    state.key = info.key;
    // 新视频 / 新直播间：开启新会话与新测量世代，上一个视频的一切
    // 异步结果（attach、worklet 回报、定时器）一律作废，旧值不污染新视频。
    state.sessionId += 1;
    state.usingCache = '';
    state.cachedLufs = null;
    state.pendingCache = null;
    state.handledSrc = '';
    state.lastCacheBlocks = 0;
    state.meterRebuilding = false;
    state.frozenLufs = null;
    if (state.volumeTimer) {
      clearTimeout(state.volumeTimer);
      state.volumeTimer = null;
    }
    state.volumeChanging = false;
    resetMeter(true, { bumpEpoch: true });
    // 面板收起/展开计时随新视频重新开始，不沿用上一个视频的自动收起结果。
    resetAutoMinimize();
    applyPanelState();

    // 直播流 lookupCache 恒为 null：既不写也不读上一场直播的电平。
    // 缓存只作为初值挂起，等新视频自己的音频图接管后才套用，
    // 绝不在旧视频还在发声时把新视频的增益错加到它上面。
    const cached = lookupCache(info);
    if (cached) state.pendingCache = cached;
    updateUI(true);
  }

  async function tick() {
    ensurePanel();
    bindFrameGestures();
    const fullscreen = detectFullscreen();
    if (fullscreen !== state.isFullscreen) handleFullscreenChange(fullscreen);

    const info = readContext();
    if (info.key !== state.key) {
      await onNewContext(info);
    } else if (info.mid || info.upName) {
      state.contextInfo = info;
    }

    const video = findMainVideo();
    if (!video) {
      if (state.video) {
        // 不主动拆掉音频图：findMainVideo 可能只是播放器重排时短暂找不到。
        // 拆除 MediaElementSource 会让正在播放的视频直接静音。
        state.video = null;
        state.currentSrc = '';
        resetMeter(false);
        updateUI(true);
      }
      updateUI();
      return;
    }

    bindVideo(video);
    if (video !== state.video) {
      // 换了 video 元素（跨视频 / 播放器重排）：新元素的测量归属从零开始。
      // loadstart 会在它加载自己的流时再开一个流会话，这里先把会话与计时复位。
      state.video = video;
      state.currentSrc = video.currentSrc;
      state.handledSrc = '';
      state.sessionId += 1;
      state.pendingCache = null;
      state.usingCache = '';
      state.cachedLufs = null;
      state.lastCacheBlocks = 0;
      state.meterRebuilding = false;
      state.frozenLufs = null;
      state.measureVolume = Number.isFinite(video.volume) ? video.volume : 1;
      resetMeter(true, { bumpEpoch: true });
      // 面板收起/展开与自动收起计时随新视频重新开始，不沿用上一个视频。
      resetAutoMinimize();
      applyPanelState();
    }
    if (state.ctx && state.ctx.state === 'running' && state.attachedVideo !== video) {
      await attach(video);
    } else if (video.currentSrc && video.currentSrc !== state.handledSrc) {
      // 兜底：loadstart 因故没触发（例如监听器绑定晚于流开始）时，
      // 轮询仍能识别换流并开启新会话，逻辑与事件路径完全一致。
      beginStreamSession(video, video.currentSrc);
    }
    updateUI();
  }

  async function onGesture() {
    if (state.gestureBusy) return;
    state.gestureBusy = true;
    try {
      const ok = await ensureContext();
      if (ok) {
        if (state.video && state.attachedVideo !== state.video) {
          await attach(state.video);
        }
      }
      updateUI(true);
    } finally {
      state.gestureBusy = false;
    }
  }

  function installGestureHandlers() {
    document.addEventListener('pointerdown', onGesture, true);
    document.addEventListener('keydown', onGesture, true);
    document.addEventListener('touchstart', onGesture, true);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.ctx && state.ctx.state === 'suspended') {
        state.ctx.resume().catch(() => {});
      }
    });
    document.addEventListener('fullscreenchange', () => handleFullscreenChange());
    document.addEventListener('webkitfullscreenchange', () => handleFullscreenChange());
    window.addEventListener('resize', () => {
      if (state.resizeTimer) clearTimeout(state.resizeTimer);
      state.resizeTimer = setTimeout(() => {
        state.resizeTimer = null;
        if (state.isFullscreen && state.dockSide) {
          setDockHidden(state.dockHidden);
        } else {
          clampPanelPosition();
        }
      }, 120);
    });
    window.addEventListener('pagehide', () => {
      if (state.saveTimer) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      saveSettings().catch(() => {});
      // 离开页面前把节流合并后的缓存脏数据补写一次；没有变更就不写。
      if (state.cacheDirty) flushCacheNow().catch(() => {});
    });
  }

  async function boot() {
    ensurePanel();
    await loadSettings();
    applyPanelState();
    installGestureHandlers();
    updateUI(true);
    state.tickTimer = setInterval(() => {
      tick().catch((error) => console.warn(LOG_PREFIX, 'tick 失败', error));
    }, 500);
    tick().catch(() => {});
  }

  if (IS_TEST) {
    window.__bvbDebug = () => ({
      ctxState: state.ctx ? state.ctx.state : null,
      video: state.video ? state.video.currentSrc : null,
      source: Boolean(state.source),
      appliedDb: state.appliedDb,
      targetLufs: state.targetLufs,
      enabled: state.enabled,
      meterData: state.meterData,
      usingCache: state.usingCache,
      cachedLufs: state.cachedLufs,
      pendingCache: state.pendingCache ? { lufs: state.pendingCache.lufs, key: state.pendingCache.key } : null,
      sessionId: state.sessionId,
      meterEpoch: state.meterEpoch,
      meterRebuilding: state.meterRebuilding,
      frozenLufs: state.frozenLufs,
      measureVolume: state.measureVolume,
      stateKey: state.key,
      stateCurrentSrc: state.currentSrc,
      attachedVideo: state.attachedVideo ? state.attachedVideo.currentSrc : null,
      attaching: state.attaching,
      contextKey: state.contextInfo ? state.contextInfo.key : null,
      cacheDirty: state.cacheDirty,
      cacheSize: Object.keys(state.cache).length,
      statusText: state.els ? state.els.status.textContent : '',
      footText: state.els ? state.els.foot.textContent : '',
      workletMode: state.workletMode,
      fallbackMode: state.fallbackMode,
      extApi: extApi ? extApi.name : 'page',
      unsupportedReason: state.unsupportedReason,
      live: Boolean(state.contextInfo && state.contextInfo.live),
      panel: state.els
        ? {
          collapsed: state.panel.dataset.collapsed,
          fullscreen: state.panel.dataset.fullscreen,
          docked: state.panel.dataset.docked || '',
          dockHidden: state.panel.dataset.dockHidden || '',
          opacity: state.panel.style.opacity,
          left: state.panel.style.left,
          top: state.panel.style.top,
          miniDisplay: getComputedStyle(state.els.mini).display,
          targetMode: state.targetMode,
          targetLufs: state.targetLufs,
          autoMinimized: state.autoMinimized,
          autoMinimizeDone: state.autoMinimizeDone,
        }
        : null,
    });
    window.__bvbForceAttach = () => {
      if (state.video) return attach(state.video);
      return null;
    };
    // 测试钩子：从 localStorage 重新载入缓存（扩展在启动时已缓存到内存，
    // 测试中途写入 localStorage 后用它刷新），用于验证缓存初值与接管链路。
    window.__bvbReloadCacheForTest = async () => {
      const cache = await storage.get('loudnessCache', {});
      if (cache && typeof cache === 'object') state.cache = cache;
      return Object.keys(state.cache).length;
    };
  }

  boot().catch((error) => console.warn(LOG_PREFIX, '启动失败', error));
})();
