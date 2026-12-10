# 设计说明：B站音量均衡器

## 1. 问题

同一个系统音量下，不同 B 站视频的听感响度差异很大。原因通常不是"音量条"不同，而是 UP 主在混音/导出时把整体电平做在了不同水平：

- 有的视频 integrated loudness 只有 `-26 LUFS`，听起来很小；
- 有的视频到了 `-9 LUFS`，听起来很吵；
- 还有的峰值已经削波，但整体 RMS 并不高。

用户想要的是"**换视频时不用再动音量**"，而不是"把每个声音都压到一样响"。这两件事必须区分：

- **整体增益（loudness normalization）**：保留视频内部的动态，只把整体电平搬过去。
- **动态压缩（compression）**：把大声压小、小声抬高，会改变爆炸、音乐、停顿的对比。

本项目的核心选择：**只做整体增益 + 安全限幅**。

---

## 2. 目标

- 在桌面版 Chrome / Edge / Firefox 上覆盖 B 站网页播放器。
- 对每个视频测一个稳定的 integrated loudness。
- 把不同视频拉向同一个目标（默认 `-16 LUFS`），允许用户选 `-20 / -18 / -16 / -14`。
- 不破坏 B 站原有控件：播放/暂停、进度条、音量条、全屏、弹幕都不受影响。
- 首次使用成本尽可能低：装扩展、点一下页面、开始看。

非目标：

- 不做系统级全局均衡（需要虚拟声卡/驱动）。
- 不修改 B 站服务器上的任何内容。
- 不做音质增强、EQ、降噪、空间音频。
- 不覆盖 DRM 番剧。

---

## 3. 为什么是浏览器扩展

| 方案 | 覆盖范围 | 安装成本 | 延迟/同步 | 结论 |
|---|---|---|---|---|
| 浏览器扩展 + Web Audio | B 站网页 | 低，加载文件夹即可 | 无额外延迟 | **选它** |
| 系统级 WASAPI loopback + 虚拟声卡 | 所有应用 | 高，要装驱动 | 20–50 ms，可能影响 A/V 同步 | 以后再说 |
| 修改 B 站播放器脚本 | B 站网页 | 中，易被页面更新破坏 | 无 | 不如扩展稳 |
| Android AudioPlaybackCapture | 部分 App | 中，受系统限制 | 有 | 不覆盖桌面 |

扩展可以直接拿到 `<video>` 元素，用 `createMediaElementSource` 把音频接进 Web Audio 图，既不需要驱动，也不需要改 B 站代码。

---

## 4. 音频图

```
                        ┌────────────────────────────────────────────┐
<video> ── MediaElementSource ── GainNode ── DynamicsCompressor ── destination
                        │
                        └── AudioWorklet ── K-weighting ── 400 ms 块 ── 门限 ── LUFS
                                  │
                                  └── GainNode(0) ── destination
```

- **主路径**：`source → gain → limiter → destination`，这是用户听到的声音。
- **测量支路**：`source → worklet → silentGain(0) → destination`。`silentGain` 的作用只是让 worklet 节点处于"被音频线程拉取"的图中；它的输出为 0，不会产生第二路声音。
- 测量在增益之前，所以测量值不受自己施加的增益影响。
- `AudioWorklet` 在音频线程计算，不占主线程；即使页面滚动、弹幕很多，测量也不会抖动。

### 为什么不用 AnalyserNode 做主方案

`AnalyserNode` 只能拿到当前 FFT 窗口的时域数据，没有标准的 400 ms 块、绝对/相对门限；在主线程轮询还会受定时器抖动影响。`AudioWorklet` 可以逐样本处理，块边界精确，适合做 BS.1770。

保留 `AnalyserNode` 作为兜底：如果 `audioWorklet.addModule()` 被浏览器/扩展资源策略拦截，就退化为 RMS 近似测量。

### 跨浏览器加载 Worklet

Worklet 模块的取源规则和普通脚本不同：它由音频线程按模块脚本抓取，CORS/principal 检查更严。三种浏览器的差异主要在扩展资源上：

| 路径 | Chromium | Firefox |
|---|---|---|
| `addModule(chrome-extension://…)` / `moz-extension://…` | 可用 | 可用（扩展资源在 `web_accessible_resources` 中） |
| `fetch(扩展 URL)` 后转 Blob | 可用 | 可用（内容脚本带扩展权限，fetch 不受页面 CORS 限制） |
| 兼容模式（`AnalyserNode`） | 兜底 | 兜底 |

实现按"直接加载 → Blob → 兼容模式"顺序退让，并把实际走通的路径记在 `state.workletMode`（`direct` / `blob`）里，方便排查。

另外两处 Firefox 差异也做了适配：

- **存储 API**：Firefox 的 `browser.*` 是 promise 风格，`chrome.*` 只有回调风格；Chromium 只有 `chrome.*`。`content.js` 启动时探测一次，之后统一走 `areaGet` / `areaSet`，取不到扩展 API（例如页面内注入的测试页）时退回 `localStorage`。
- **清单**：Firefox 需要 `browser_specific_settings.gecko.id` 才能签名，且从 2025-11 起上传 AMO 必须声明 `data_collection_permissions`（本项目为 `required: ["none"]`）。这些键 Chrome 会忽略，所以发布包按浏览器各生成一份。

---

## 5. 响度测量

按 ITU-R BS.1770-4 / EBU R128：

1. **K-weighting**：两级双二阶滤波器
   - high shelf：`fc = 1681.974450955533 Hz`，`G = 3.999843853973347 dB`，`Q = 0.7071752369554196`
   - high-pass：`fc = 38.13547087602444 Hz`，`Q = 0.5003270373238773`
   - 系数由模拟原型在任意采样率下双线性变换得到；48 kHz 时与标准表一致。

2. **400 ms 块，100 ms hop**
   每个块的能量是各声道 K-weighted 样本平方和除以块长。立体声两个声道能量相加，所以双声道同幅值比单声道高约 `3 LU`。

3. **块响度**
   `L_j = -0.691 + 10 log10(E_j)`

4. **绝对门限**
   丢弃 `L_j <= -70 LUFS` 的块（数字静音、极低底噪）。

5. **相对门限**
   先求绝对门限后块的平均能量，得到 `L_abs`；丢弃 `L_j <= L_abs - 10 LU` 的块。

6. **Integrated loudness**
   对剩余块的能量取平均，再转回 LUFS。

实现位于 `src/loudness-worklet.js`，单元测试在 `test/loudness.test.mjs`。

### 校准验证

对 1 kHz 立体声正弦，两个声道同幅值 `A`：

- 总能量 `E = A²`
- K-weighting 在 1 kHz 的响应约 `+0.698 dB`
- `-0.691` 偏置正好抵消，因此 `A = 0.1`（-20 dBFS）≈ `-20 LUFS`

测试结果：

| 输入 | 期望 | 实测 |
|---|---|---|
| 1 kHz 立体声，幅度 0.1 | ≈ -20.0 LUFS | -19.99 LUFS |
| 1 kHz 立体声，幅度 0.01 | ≈ -40.0 LUFS | -40.00 LUFS |
| 单声道 vs 双声道同幅值 | 低 3.01 LU | 3.01 LU |
| 3 s 声音 + 5 s 静音 | ≈ -20.0 LUFS | -20.00 LUFS |
| 全静音 | 无有效值 | null |
| reset 后重新测 -40 dBFS | ≈ -40.0 LUFS | -40.00 LUFS |

### 端到端验证

`test/e2e/` 里有一个真实的浏览器测试：前 10 秒是 `-41.7 LUFS` 的正弦，后 20 秒是 `-11.8 LUFS` 的正弦。无头 Edge 加载页面后，`content.js` 接管 `<video>`、加载 AudioWorklet、测量并施加增益。

实测（目标 `-16 LUFS`，采样率 `44.1 kHz`）：

| 时间点 | 视频响度 | 施加增益 |
|---|---|---|
| 安静段约 8 s | -41.7 LUFS | +15.0 dB（达到提升上限） |
| 大声段约 17 s | -11.9 LUFS | -4.1 dB |
| 大声段把 B 站音量调到 50% | 原始 -11.7 LUFS | -4.1 dB（不变） |

音量这一项很关键：`MediaElementAudioSourceNode` 的输出会随 `<video>.volume` 变化，测量值也会跟着变。如果直接拿新音量去补偿旧的 integrated 历史，会算出错误增益。实现上在 `volumechange` 后先暂停自适应，250 ms 稳定后清空测量历史，让新音量下的 integrated 重新建立；这样增益保持不变，用户调音量仍然是"调音量"，不会被扩展反着补回去。

这验证了几件关键的事：`createMediaElementSource` 能接管视频、扩展资源能加载进 AudioWorklet、44.1 kHz 下系数正确、增益方向正确。

Firefox 用另一套测试（`test/e2e/run-firefox.mjs`）：`web-ext` 把仓库文件临时安装成扩展（manifest 的 matches 换成 `http://127.0.0.1/`），无头 Firefox 160 打开测试页，内容脚本由浏览器真正注入，页面再把面板读数回传。实测目标 `-16 LUFS`、采样率 `48 kHz`：

| 时间点 | 视频响度 | 施加增益 |
|---|---|---|
| 安静段约 8 s | -41.7 LUFS | +15.0 dB（达到提升上限） |
| 大声段约 22 s | -11.8 LUFS | -4.0 dB |

面板状态、存储读写、`moz-extension://` 资源加载都正常，没有退到 `AnalyserNode` 兼容模式。两条浏览器路径都走通了，说明清单、内容脚本、Web Audio 图在 Gecko 上不需要单独的实现分支。

另外用加载了扩展的 Edge 157 打开了真实 B 站视频 `BV1GJ411x7h7`：面板在 12 秒内出现，读取到 `-13.3 LUFS`，施加 `-2.4 dB`，页面控制台没有报错。这说明线上 B 站播放器的 `#bilibili-player`、MSE `blob:` 视频源和扩展资源加载路径都能正常工作。B 站播放器 DOM 仍可能随改版变化，所以 `findMainVideo` 保留多个选择器和尺寸兜底。

---

## 6. 增益策略

### 6.1 目标

`target = -16 LUFS`（可调）。

`desiredGainDb = clamp(target - measuredLufs, -24, +15)`

- 提升上限 `+15 dB`：避免把底噪、房间声、录音瑕疵放大到刺耳。
- 衰减上限 `-24 dB`：已经非常响的视频也不会被压到听不见。
- 目标范围 `-20 … -14`：夜间到偏响。

### 6.2 何时开始校正

- 前 2.5 秒只测量，不动增益；避免用太短的样本误判。
- 2.5 秒后，用最近 3 秒的 gated 值做第一次校正。
- 6 秒后，用 integrated loudness 做更稳的校正。
- 有缓存时，进入视频立即套用历史值；6 秒后再用本次测量修正。

### 6.3 平滑与死区

- `GainNode.gain.setTargetAtTime(linear, now, 0.22)`：约 220 ms 时间常数，听感上是渐变而不是跳变。
- `|desired - applied| < 1.0 dB` 时不处理，避免 integrated 的微小抖动导致增益来回动。
- 两次修正之间至少间隔 400 ms。

### 6.4 限幅

`DynamicsCompressorNode`：

- threshold `-2.5 dB`
- knee `0`
- ratio `20:1`
- attack `2 ms`
- release `250 ms`

它不是 true-peak limiter，但足以防止大多数数字削波。后续可以换成带 look-ahead 的 AudioWorklet 限幅器。

### 6.5 与 B 站音量条的关系

`MediaElementAudioSourceNode` 的输出包含 `<video>.volume` 的影响。如果直接测量，用户把 B 站音量调到 50%，测量值会低 6 dB，扩展就会把增益加回去，等于"音量条失灵"。

所以测量值先做音量补偿：

`videoLufs = measuredLufs - 20 log10(measureVolume)`

其中 `measureVolume` 是**测量块对应的音量**，而不是当前 `video.volume`。再用 `target - videoLufs` 算增益。这样：

- 用户调小 B 站音量 → 输出仍然按用户意愿变小；
- 扩展只负责把"视频本身的制作电平"拉齐。

0.3.2 起，`volumechange` 的处理改为"冻结—重测—解冻"：

1. 调节瞬间冻结旧音量下已补偿好的参考响度（`frozenLufs`）与当前增益，面板读数和增益方向都不动；
2. 等音量条稳定 250 ms（连续调节会持续推迟）后，用新音量开启一个全新测量世代（worklet reset + epoch 自增），旧音量下的块全部失效；
3. 新测量攒够 12 个块（约 1.6 秒，已有可靠 short-term）后解冻，读数与自适应交还给新测量。

这避免了旧实现里"用新音量补偿旧块"导致的参考响度在调节瞬间凭空跳 6 dB 的问题。

---

## 7. 缓存

`chrome.storage.local` 保存一个 `loudnessCache` 对象：

```json
{
  "v:BV1xx411c7mD": { "lufs": -13.8, "ts": 1730000000000, "title": "...", "up": "..." },
  "u:123456":       { "lufs": -14.2, "ts": 1730000000000, "title": "...", "up": "..." }
}
```

- `v:` 按视频精确命中。
- `u:` 按 UP 主命中，用于第一次打开该 UP 主的新视频时先给一个近似值。
- 最多 800 条，超过按时间淘汰；180 天过期（启动载入与运行期都会淘汰）。
- 只在 integrated 稳定（≥ 6 秒）且峰值非静音时写入，避免把静音/加载中误存。
- **写入节流（0.3.2）**：测量结果先更新内存缓存并打脏标，落盘由定时器合并，最小间隔 10 秒；快速连续切换或长时间观看都不会每次整块重写 `storage`。`pagehide` 仅在存在脏数据时补写一次，存储失败会保留脏标等下一轮重试。
- 直播上下文（`cacheKeyList` 对 live 返回空）既不读也不写，避免上一场直播的电平污染下一场。

缓存只存在本机，不上传。

### 7.1 历史初值如何被新测量接管（0.3.2）

历史值只允许当"初值"，绝不长期代表新视频：

1. 命中缓存时先挂起（`state.pendingCache`），**不立即动增益**——此时旧视频可能还在发声；
2. 等新视频自己的音频图与测量器就绪（`attach` 完成，或同元素换流的 `loadstart`）后才套用；
3. 本次测量攒够 60 个块（约 6 秒，integrated 稳定）后，无论增益是否需要变化都清除 `usingCache` 标记，读数归属当前视频；
4. 若长时间（100 个块，约 10 秒）没有有效 integrated（静音/加载失败），也强制释放历史标记，面板不会无限期停在旧读数上。

这条释放逻辑独立于"峰值门限"：数字静音时增益适配会提前返回，但历史标记的清退不能被它挡住。

---

## 8. 失败模式与兜底

| 情况 | 行为 |
|---|---|
| `AudioContext` 被自动播放策略挂起 | 等待用户点击；面板提示"点击页面空白处启用" |
| `AudioWorklet` 加载失败 | 退化到 `AnalyserNode` RMS 近似测量，面板提示"兼容测量模式" |
| `createMediaElementSource` 抛错 | 保持 B 站原生音频不动，面板提示"无法接管此视频的音频" |
| 视频被静音 | 不施加增益，面板提示"视频已静音" |
| 找不到主视频（播放器重排） | 不拆音频图，避免把正在播放的视频弄静音 |
| 番剧 / DRM | 不匹配 `/bangumi/play/`，避免接入后静音 |
| 视频切换 / SPA 导航 | 新会话 + 新测量世代，旧消息丢弃、读数清零；见第 13 节 |
| 同元素换流（切 P） | `loadstart` 事件触发 `beginStreamSession`，500 ms 轮询按 `handledSrc` 兜底 |

---

## 9. 备选方案与取舍

### 9.1 系统级全局均衡

用 WASAPI loopback 捕获系统输出，分析后把增益后的音频送到虚拟声卡。优点是覆盖所有应用；缺点是要装虚拟声卡驱动，增加 20–50 ms 延迟，可能造成音画不同步，而且用户要在系统里切换默认播放设备。对"只在 B 站网页看视频"的场景，收益不值这个复杂度。

### 9.2 实时动态压缩

用 `DynamicsCompressor` 直接压，实现最简单，但会改变动态范围：爆炸变轻、对话变响、音乐失去起伏。它解决的是"响度战争"，不是"换视频音量不一致"。本项目刻意不用。

### 9.3 修改 B 站播放器

可以通过油猴脚本注入页面上下文，直接改播放器逻辑。但 B 站播放器更新频繁，维护成本高；扩展的 `content script` 只依赖 `<video>` 和 `#bilibili-player` 这类稳定接口，抗更新能力更好。

### 9.4 预先分析完整音轨

理想做法是把整个音轨解码，算完整 integrated loudness，再一次性施加固定增益。但 B 站音频是 DASH 分片，完整解码需要额外拉流、解复用（mp4box/WebCodecs），复杂度和请求量都高。实时测量 + 缓存已经能覆盖绝大多数场景。

---

## 10. 0.3.0：面板交互与直播

### 10.1 面板

- 面板用 `position: fixed` + `left/top` 定位，拖动时直接更新坐标；位置写入 `settings.panelPos`。
- 收起状态只保留 46×46 的小图标；展开/收起会重建 host 尺寸并重新 clamp 到视口内。
- 透明度由 `state.panelOpacity` 控制，作用在 host 上，因此面板和图标一起变淡。
- 全屏时强制收起，并根据面板中心选择左/右贴边；隐藏时只留 16 px 可点击区域，`pointerenter` 滑出，`pointerleave` 后延时隐藏。
- 退出全屏恢复 `preFullscreen` 保存的展开状态和坐标。

### 10.2 直播

B 站直播的播放器经常在 `live.bilibili.com/blanc/<room>` 的同源 iframe 里。顶层 content script：

1. 遍历顶层 `<video>` 和同源 iframe 的 `document.querySelectorAll('video')`；
2. 用 `ownerDocument.defaultView.getComputedStyle` 判断可见性；
3. 对 iframe 内的 `<video>` 调 `createMediaElementSource`，实际验证可行；
4. 给 iframe 文档绑定 `pointerdown`，让用户在播放器里点击也能 resume AudioContext；
5. 如果 iframe 进入原生全屏，顶层 `fullscreenElement` 是 `<iframe>`，把面板 `adoptNode` 到 iframe 文档里，退出后再移回。

直播不写房间响度缓存：同一房间上一场和下一场的电平可能完全不同，缓存反而会造成误判。

### 10.3 手动目标

`targetLufs` 依旧是数值，`targetMode` 区分 preset/custom。手动输入 clamp 到 `-40 … 0 LUFS`，按 0.1 LU 取整；设置与预设一起持久化。增益、限幅、缓存逻辑完全复用。

---

## 11. 0.3.1：自动最小化

`isBalancedReady()` 在以下条件同时满足时为真：

- 扩展开启、AudioContext 运行、找到主视频；
- 视频未静音且音量大于 0；
- 没有不可恢复的接管错误；
- 已经收到至少 25 个 400 ms 块，并拿到有限的 integrated/short-term 值；
- 峰值不是数字静音。

一旦为真，`syncAutoMinimize()` 安排一个 5 秒定时器。定时器触发时：

- 如果用户正在悬停、拖动或把焦点放在面板输入框里，延后 2 秒再试；
- 否则设置 `autoMinimized=true`，通过 `effectiveCollapsed()` 让面板显示成小图标；
- 不修改 `panelCollapsed`，也不写入设置，因此这是临时状态，不会覆盖“用户手动收起”的偏好。

用户手动展开或收起时，`autoMinimizeDone=true`，本次视频不再自动收起。切换视频、URL 或同元素换流（`beginStreamSession`）时 `resetAutoMinimize()` 清空 `autoMinimized` 和 `autoMinimizeDone`，面板重新展开并等待下一轮，自动收起计时绝不沿用上一个视频。

---

## 12. 切换隔离：会话与测量世代（0.3.2）

连续切换视频/直播时，读数必须只归属当前媒体流。实现用两层标识把"旧流的残留"挡在外面。

### 12.1 会话 `sessionId`

- URL/上下文变化（`onNewContext`）、换到不同 `<video>` 元素、同一元素换流（`loadstart`）都会让 `sessionId` 自增。
- 异步 `attach(video)` 在入口记录所属会话，每个 `await`（加载 worklet、建节点）之后核对；过期会话不再写任何增益或读数，它建出的音频图由下一次 `attach` 拆除。
- 这样快速连续换视频时，多个 in-flight 的接管互不覆盖，测量与增益调整不会互相打断。

### 12.2 测量世代 `meterEpoch`

- 主线程每次 reset worklet 都自增 `meterEpoch`，并通过 `postMessage({type:'reset', epoch})` 传给 worklet；worklet 每条 `loudness` 回报原样带回 `epoch`。
- `handleMeter` 丢弃 `epoch !== state.meterEpoch` 的消息。切换瞬间旧测量器已在音频线程里排队的回报因此失效，面板读数立刻清零而不是继续显示上一个视频的 LUFS。
- worklet 的 `reset(epoch)` 同时清空 K-weighting 双二阶滤波器状态，避免旧流振铃污染新流开头的块。
- 兼容模式（`AnalyserNode`）没有独立节点实例，由主线程在发送时盖上当前 epoch，天然一致。

### 12.3 事件优先、轮询兜底

换流识别以媒体元素的 `loadstart` 事件为准（及时、不依赖轮询周期），500 ms 的 `tick` 用 `handledSrc` 标记做兜底，防止监听器绑定晚于流开始。两条路径都汇入同一个 `beginStreamSession`，不会重复触发。

### 12.4 直播

直播上下文的 `cacheKeyList` 恒为空，因此：不读上一场直播的电平、不写房间缓存。切房间开新会话、新世代，读数清零重测；流不结束就持续校准，不设 integrated 接管后的"锁定"。

---

## 13. 后续路线

1. **真峰值限幅 Worklet**：look-ahead 5 ms，ceiling `-1 dBTP`，替代 `DynamicsCompressor`。
2. **按 UP 主先验**：用历史中位数作为初始值，缩短首次校正时间。
3. **系统级版本**：Rust + WASAPI + 虚拟声卡，覆盖 B 站 App 和本地播放器。
4. **上架 AMO 与 Chrome Web Store**：签名后 Firefox 用户不再需要临时加载。
5. **可视化**：显示 3 秒响度曲线，让用户看到"这个视频确实比别的轻 8 dB"。
