/**
 * 切换隔离端到端测试（Chromium / Edge，CDP）。
 *
 * 验证用户反馈里的核心问题：
 *   1. 切换视频后读数立刻清零、测量世代（epoch/session）推进，旧消息被丢弃；
 *   2. 历史缓存只作初值，新测量攒够块数后必须接管（usingCache 清空）；
 *   3. 快速连续切换不产生世代回退、读数抖动或增益来回跳；
 *   4. 直播上下文不读缓存，切房间后读数清零重测；
 *   5. 用户调小 B 站音量时，冻结的参考响度与增益方向保持不变；
 *   6. 缓存写存储被节流合并，不会每次切换都整块重写。
 *
 * 运行：node test/e2e/run-switch.mjs
 */

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const PORT = Number(process.env.BVB_E2E_PORT || 8821);
const DEBUG_PORT = Number(process.env.BVB_DEBUG_PORT || 9351);
const EDGE = process.env.EDGE_PATH
  || [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].find((candidate) => existsSync(candidate));

if (!existsSync(EDGE)) {
  console.error(`找不到浏览器：${EDGE}`);
  process.exit(2);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webm': 'video/webm',
};

function startServer() {
  const server = createServer((req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const relative = urlPath === '/' ? '/test/e2e/switch-harness.html' : urlPath;
      const file = normalize(join(ROOT, relative));
      if (!file.startsWith(ROOT)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const stat = statSync(file);
      res.writeHead(200, {
        'Content-Type': MIME[extname(file)] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Accept-Ranges': 'bytes',
      });
      res.end(readFileSync(file));
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  return new Promise((resolvePromise) => {
    server.listen(PORT, '127.0.0.1', () => resolvePromise(server));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  throw lastError || new Error(`timeout waiting for ${url}`);
}

async function run() {
  const server = await startServer();
  const profile = join(HERE, '.edge-switch-profile');
  rmSync(profile, { recursive: true, force: true });

  const browser = spawn(EDGE, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-crash-reporter',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=1000,700',
    `http://127.0.0.1:${PORT}/test/e2e/switch-harness.html`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  browser.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  const cleanup = async () => {
    try { browser.kill(); } catch {}
    await sleep(400);
    try { server.close(); } catch {}
    rmSync(profile, { recursive: true, force: true });
  };

  const failures = [];
  const check = (cond, label, extra) => {
    if (cond) {
      console.log(`  ✔ ${label}`);
    } else {
      failures.push(`${label}${extra ? `（${extra}）` : ''}`);
      console.error(`  ✘ ${label}${extra ? `（${extra}）` : ''}`);
    }
  };

  try {
    const targets = await waitForJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`, 15000);
    const page = targets.find((target) => target.type === 'page');
    if (!page) throw new Error('没有找到页面调试目标');

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolvePromise, rejectPromise) => {
      ws.addEventListener('open', resolvePromise, { once: true });
      ws.addEventListener('error', rejectPromise, { once: true });
    });

    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    const send = (method, params = {}) => new Promise((resolvePromise, rejectPromise) => {
      const id = ++nextId;
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error((result.exceptionDetails.text || 'evaluate failed')
          + ' ' + JSON.stringify(result.exceptionDetails.exception || {}));
      }
      return result.result ? result.result.value : undefined;
    };
    const debug = async () => evaluate('window.__bvbDebug()');
    // 与扩展面板一致的参考响度：优先 integrated，回退 shortTerm，再按测量音量补偿。
    const referenceLufs = (d) => {
      if (!d || !d.meterData) return null;
      const raw = Number.isFinite(d.meterData.integrated)
        ? d.meterData.integrated
        : d.meterData.shortTerm;
      if (!Number.isFinite(raw)) return null;
      const vol = Number.isFinite(d.measureVolume) && d.measureVolume > 0 ? d.measureVolume : 1;
      return raw - 20 * Math.log10(vol);
    };
    // 用全新 video 元素换流：新元素总是从测试片段开头播放，避免反复换 src
    // 把固定时长的片段耗尽后只剩数字静音。
    const switchStream = () => evaluate('window.__bvbHarness.replaceVideo()');
    const waitUntil = async (predicate, tries, interval) => {
      let d = await debug();
      for (let i = 0; i < tries && !predicate(d); i += 1) {
        await sleep(interval);
        d = await debug();
      }
      return d;
    };

    await send('Runtime.enable');
    await sleep(2000);

    // ---- 阶段 1：首个视频测量建立 ------------------------------------------
    console.log('\n[1] 首个视频测量建立');
    const first = await debug();
    check(first && first.ctxState === 'running', 'AudioContext 运行');
    check(first && first.source === true, '已接管首个视频音频');

    const settled = await waitUntil(
      (d) => Boolean(d.meterData && d.meterData.blocks >= 25), 40, 250,
    );
    check(settled.meterData && settled.meterData.blocks >= 25,
      '首个视频累计到测量块', settled.meterData && `blocks=${settled.meterData.blocks}`);
    const firstEpoch = settled.meterEpoch;
    const firstSession = settled.sessionId;
    check(firstEpoch >= 1 && firstSession >= 1, '初始测量世代已建立',
      `epoch=${firstEpoch}, session=${firstSession}`);

    // ---- 阶段 2：同元素换流，读数清零、世代推进 ------------------------------
    console.log('\n[2] 同一 video 元素换流（SPA 切 P）');
    await evaluate('window.__bvbHarness.switchSrc()');
    const rightAfterSwitch = await waitUntil(
      (d) => d.sessionId !== firstSession, 10, 150,
    );
    check(rightAfterSwitch.sessionId === firstSession + 1,
      '切换后 session 自增', `before=${firstSession}, after=${rightAfterSwitch.sessionId}`);
    check(rightAfterSwitch.meterEpoch === firstEpoch + 1,
      '切换后 epoch 自增', `before=${firstEpoch}, after=${rightAfterSwitch.meterEpoch}`);
    check(rightAfterSwitch.meterData === null,
      '切换瞬间读数清零，不沿用上一个视频的 LUFS');
    check(rightAfterSwitch.meterRebuilding === false, '非音量调节场景不进入冻结态');

    const newMeasuring = await waitUntil(
      (d) => Boolean(d.meterData && d.meterData.blocks >= 5), 16, 250,
    );
    check(newMeasuring.meterData && newMeasuring.meterData.epoch === newMeasuring.meterEpoch,
      '新测量只接受当前世代的消息');
    check(newMeasuring.meterData.blocks >= 5,
      '新视频自己的测量开始累积', `blocks=${newMeasuring.meterData && newMeasuring.meterData.blocks}`);

    // ---- 阶段 3：快速连续换流，世代单调不回退、读数不抖动 ----------------------
    console.log('\n[3] 快速连续换流（300 ms 内两次，换新元素）');
    const beforeRapid = await debug();
    await switchStream();
    await sleep(300);
    await switchStream();
    await sleep(700);
    const afterRapid = await debug();
    // 两次切换在 500ms tick 内可能被合并，具体增量取决于事件/tick 的竞态；
    // 核心要求是单调推进、绝不回退，且旧世代消息不污染读数。
    check(afterRapid.sessionId > beforeRapid.sessionId,
      '快速切换 session 单调推进、无回退',
      `${beforeRapid.sessionId} -> ${afterRapid.sessionId}`);
    check(afterRapid.meterEpoch > beforeRapid.meterEpoch,
      '快速切换 epoch 单调推进、无回退',
      `${beforeRapid.meterEpoch} -> ${afterRapid.meterEpoch}`);
    check(afterRapid.meterData === null || afterRapid.meterData.epoch === afterRapid.meterEpoch,
      '滞留的旧世代消息没有污染读数');

    const stableFinal = await waitUntil(
      (d) => Boolean(d.meterData && d.meterData.blocks >= 25
        && d.meterData.epoch === d.meterEpoch), 24, 250,
    );
    check(stableFinal.meterData && stableFinal.meterData.epoch === stableFinal.meterEpoch
      && stableFinal.meterData.blocks >= 25,
      '快速切换后最终会话仍能稳定测量',
      stableFinal.meterData
        ? `epoch=${stableFinal.meterData.epoch}/${stableFinal.meterEpoch}, blocks=${stableFinal.meterData.blocks}`
        : 'no meter data');

    // ---- 阶段 4：用户调小音量，参考响度与增益方向冻结（尽早跑，需要真实音频） ----
    console.log('\n[4] 手动调小 B 站音量');
    const beforeVolume = await waitUntil((d) => Number.isFinite(referenceLufs(d)), 12, 250);
    check(beforeVolume.meterData && beforeVolume.meterData.blocks >= 25,
      '音量测试前测量已稳定',
      beforeVolume.meterData && `blocks=${beforeVolume.meterData.blocks}`);
    const refBefore = referenceLufs(beforeVolume);
    const gainBefore = beforeVolume.appliedDb;
    check(Number.isFinite(refBefore), '调音量前存在有限参考响度', `ref=${refBefore}`);

    await evaluate(`(() => {
      const v = document.getElementById('video');
      v.volume = 0.5;
      return true;
    })()`);
    // 冻结态在 volumechange 时立即置位，250ms 后才进入重测；快速轮询抓住冻结窗口。
    const duringVolume = await waitUntil((d) => d.meterRebuilding, 8, 60);
    check(duringVolume.meterRebuilding === true, '调音量后进入重测冻结态');
    check(Number.isFinite(duringVolume.frozenLufs)
      && Math.abs(duringVolume.frozenLufs - refBefore) < 0.2,
      '冻结的参考响度保持调音量前的值',
      `frozen=${duringVolume.frozenLufs}, before=${refBefore}`);
    check(Math.abs(duringVolume.appliedDb - gainBefore) < 0.05,
      '冻结期间增益方向/数值不变', `${gainBefore} -> ${duringVolume.appliedDb}`);

    // 解冻后再等到出现有限的新测量参考值（解冻发生在 12 块，shortTerm 随即有效）。
    const afterVolume = await waitUntil(
      (d) => !d.meterRebuilding && Number.isFinite(referenceLufs(d)), 20, 250,
    );
    const refAfter = referenceLufs(afterVolume);
    check(afterVolume.meterRebuilding === false, '新测量建立后自动解冻');
    check(Number.isFinite(refAfter) && Math.abs(refAfter - refBefore) < 1.5,
      '解冻后音量补偿的参考响度与调音量前一致（约 -6dB 测量被补偿回来）',
      `before=${refBefore}, after=${refAfter}`);
    check(Math.abs(afterVolume.appliedDb - gainBefore) < 1.5,
      '解冻后增益方向不变、幅度基本一致', `${gainBefore} -> ${afterVolume.appliedDb}`);
    await evaluate('document.getElementById("video").volume = 1; true');

    // ---- 阶段 5：历史缓存只作初值，新测量及时接管 -----------------------------
    console.log('\n[5] 缓存初值被新测量接管');
    // 预置一条很响的 UP 主历史（-10 LUFS），测试视频实际更轻，新测量必须接管。
    await evaluate(`window.__bvbHarness.seedCache({
      "u:990001": { "lufs": -10, "ts": ${Date.now()}, "title": "seed", "up": "seed-up" }
    })`);
    const reloaded = await evaluate('window.__bvbReloadCacheForTest()');
    check(reloaded === 1, '测试缓存已载入扩展内存', `entries=${reloaded}`);
    await evaluate(`window.__bvbHarness.changePath('/video/BVswitch00001')`);
    await evaluate(`window.__BVB_CONTEXT_OVERRIDE__ = { bv: 'BVswitch00001', mid: '990001' }`);
    await sleep(700);
    const cachePending = await debug();
    check(cachePending.pendingCache && Math.abs(cachePending.pendingCache.lufs - -10) < 0.01,
      '新上下文命中 UP 主历史并挂起为初值（未立刻加到旧音频图）',
      cachePending.pendingCache ? `lufs=${cachePending.pendingCache.lufs}` : 'no pending cache');

    // 换新元素触发 loadstart → 新流会话，缓存应在新流开始后才套用。
    const sessionAtApply = cachePending.sessionId;
    await switchStream();
    const cacheApplied = await waitUntil((d) => d.sessionId !== sessionAtApply, 10, 150);
    check(cacheApplied.usingCache === 'up'
      && cacheApplied.cachedLufs != null
      && Math.abs(cacheApplied.cachedLufs - -10) < 0.01,
      '新音频流开始后才套用 UP 主历史初值',
      `usingCache=${cacheApplied.usingCache}, cachedLufs=${cacheApplied.cachedLufs}`);

    // 本次测量达到 integrated 稳定块数（60），或长时间无有效信号触发历史释放（100），
    // 两条路径都应清掉历史初值标记，读数只归属当前视频。
    const takenOver = await waitUntil(
      (d) => d.usingCache === '' && d.meterData
        && (d.meterData.blocks >= 60 || d.meterData.blocks >= 100), 48, 250,
    );
    check(takenOver.meterData && (takenOver.meterData.blocks >= 60 || takenOver.meterData.blocks >= 100),
      '接管测量达到稳定块数或历史超时释放阈值',
      takenOver.meterData && `blocks=${takenOver.meterData.blocks}`);
    check(takenOver.usingCache === '',
      '新测量建立后历史初值标记被清除，读数归属当前视频');
    check(takenOver.meterData.epoch === takenOver.meterEpoch,
      '接管读数来自当前测量世代');
    await evaluate('window.__BVB_CONTEXT_OVERRIDE__ = null');

    // ---- 阶段 6：直播上下文不读缓存、切房间清零重测 ---------------------------
    console.log('\n[6] 直播：不读历史，切房间清零');
    await evaluate(`window.__bvbHarness.changePath('/live/880001')`);
    await sleep(800);
    const liveCtx = await debug();
    check(liveCtx.live === true, '识别为直播上下文');
    check(liveCtx.usingCache === '' && liveCtx.cachedLufs == null
      && liveCtx.pendingCache === null,
      '直播不读取任何房间历史缓存');

    // 真实场景里进入直播间会加载新的播放流；这里换新元素触发 loadstart。
    const liveSession0 = liveCtx.sessionId;
    await switchStream();
    const liveRoom1 = await waitUntil((d) => d.sessionId !== liveSession0, 10, 150);
    check(liveRoom1.live === true, '换流后仍是直播上下文');
    check(liveRoom1.meterData === null, '进入直播读数清零');
    check(liveRoom1.usingCache === '' && liveRoom1.cachedLufs == null,
      '直播流不套用历史电平');

    const liveMeasuring = await waitUntil(
      (d) => Boolean(d.live && d.meterData && d.meterData.epoch === d.meterEpoch), 20, 250,
    );
    check(liveMeasuring.live === true && liveMeasuring.meterData
      && liveMeasuring.meterData.epoch === liveMeasuring.meterEpoch,
      '直播期间持续校准（有当前世代的测量）');

    await evaluate(`window.__bvbHarness.changePath('/live/880002')`);
    await sleep(800);
    const liveRoom2 = await debug();
    // 切房间 = 上下文切换（onNewContext +1），播放器随后加载新流再 +1；
    // 无论合并与否，都应单调推进。新房间无缓存、读数只属于新世代。
    check(liveRoom2.live === true && liveRoom2.sessionId > liveRoom1.sessionId,
      '切换房间 session 推进',
      `${liveRoom1.sessionId} -> ${liveRoom2.sessionId}`);
    check(liveRoom2.usingCache === '' && liveRoom2.cachedLufs == null,
      '新房间不套用上一场直播电平');
    // 若新流的 loadstart 已到，读数必须已清零；即使 tick 合并使测量刚起步，
    // 残留消息也必须来自当前世代（旧房间消息被 epoch 隔离）。
    check(liveRoom2.meterData === null
      || liveRoom2.meterData.epoch === liveRoom2.meterEpoch,
      '切房间后读数清零或仅含新世代测量');

    // ---- 阶段 7：缓存写存储被节流（对是否还有音频不敏感） ---------------------
    console.log('\n[7] 缓存写入节流');
    const writes = await evaluate('window.__bvbHarness.storageWrites()');
    check(Array.isArray(writes), '记录到 storage 写入');
    // 整段测试约 60s、经历多轮切换；节流间隔 10s，写入次数应被显著限制。
    check(writes.length <= 10,
      '整块重写次数被节流限制（非每次切换都写）', `writes=${writes.length}`);
    if (writes.length >= 2) {
      const gaps = writes.slice(1).map((w, i) => w.at - writes[i].at);
      check(gaps.every((gap) => gap >= 9000),
        '相邻两次缓存写入间隔不小于节流周期', `minGap=${Math.min(...gaps).toFixed(0)}ms`);
    }

    ws.close();
  } finally {
    await cleanup();
  }

  if (failures.length) {
    console.error('\n切换隔离 E2E 失败：');
    for (const failure of failures) console.error(' - ' + failure);
    if (stderr.trim()) console.error('\n浏览器 stderr 尾部：\n' + stderr.slice(-3000));
    process.exitCode = 1;
  } else {
    console.log('\n切换隔离 E2E 全部通过。');
  }
}

run().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
});
