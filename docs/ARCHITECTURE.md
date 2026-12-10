# 架构与实现说明

面向开发者与维护者的技术文档。用户安装与日常使用请看 [README.md](../README.md)，测试方法与实测记录请看 [TESTING.md](../TESTING.md)。

## 1. 整体架构与进程分工

扩展基于 Chrome Manifest V3 构建，核心媒体处理全部在 **Offscreen Document** 中完成，与工具栏面板（Popup）和后台脚本（Service Worker）解耦：

```mermaid
flowchart LR
    Popup["控制面板 (control.html)"] -->|指令 / 状态查询| SW["Service Worker (service-worker.js)"]
    SW -->|创建文档 & 一次性流 ID| Offscreen["Offscreen Document (offscreen.js)"]
    Tab["源直播标签页"] -->|tabCapture 音视频流| Offscreen

    subgraph AudioPath["纯音频模式"]
        Offscreen --> AudioGraph["Web Audio: DelayNode → GainNode"]
        AudioGraph --> Speaker["系统音频输出"]
    end

    subgraph AVPath["音画模式"]
        Offscreen --> Encoder["裁剪 + WebCodecs 编码 + fMP4 封装"]
        Encoder -->|同源 BroadcastChannel| Viewer["延迟播放页 (viewer.html)"]
        Viewer --> MSE["MediaSource / SourceBuffer"]
        MSE --> AVOut["延迟画面与声音"]
    end
```

### 各模块职责

| 运行环境 | 主要文件 | 职责 |
| --- | --- | --- |
| **控制面板** | `control.*`, `error-display.*`, `release-update.js` | 用户交互入口、显示运行状态/统计/错误码、检查 GitHub 更新；关闭后不影响采集 |
| **Service Worker** | `service-worker.js` | 协调会话生命周期、获取一次性 `tabCapture` 流 ID、管理 Offscreen 与播放页、注入定位/点选脚本；**不接触媒体数据，也不靠心跳保活** |
| **Offscreen Document** | `offscreen.js`, `audio-engine.js`, `audio-graph.js`, `av-engine.js`, `av-encoder.js`, `aac-priming.js`, `fragmented-mp4.js` | 消费 `getUserMedia` 采集流，运行纯音频延迟图或音画裁剪/编码/封装管线 |
| **扩展独立页** | `viewer.*`, `av-playback.js`, `crop.*` | 音画模式的延迟播放页（MSE 播放与缓冲控制）和手动框选页 |
| **源页面隔离环境** | `player-locator.js`, `element-picker.js` | 在 `activeTab` 授权下临时注入：只读观测播放器边界，或渲染临时组件点选高亮层 |

### 关键 MV3 约束与设计取舍

- **Offscreen 类型使用 `USER_MEDIA`**：不使用 `AUDIO_PLAYBACK`。后者在无音频输出 30 秒后会被 Chrome 自动回收，无法满足初始 30～150 秒静音缓冲场景。
- **一次性流 ID 现用现取**：仅在 Offscreen 创建完成后调用 `chrome.tabCapture.getMediaStreamId({ targetTabId })`，不缓存、不重用、不设置 `consumerTabId`（这是 Chrome 116+ 在 Offscreen 中消费流 ID 的要求）。
- **兼容 Chrome 116**：通过 `chrome.runtime.getContexts()` 检查 Offscreen 文档是否存在，不依赖较新版本才加入的 `offscreen.hasDocument()`。
- **状态以 Offscreen 为准**：Service Worker 随时可能休眠重启；重启后直接向现有 Offscreen 查询真实会话状态，而不是凭本地缓存重建采集。
- **原生 Popup**：清单配置了 `action.default_popup`，不注册 `action.onClicked`（两者在 Chrome 中互斥），也不弹窗创建独立控制窗口。

---

## 2. 纯音频链路

对应文件：`audio-engine.js`、`audio-graph.js`。

```text
MediaStreamAudioSourceNode → DelayNode (max = 150s) → GainNode → AudioContext.destination
```

- **天然抑制原声**：Chrome 原生 `tabCapture` 在采集期间会自动静音源标签页的直接输出，因此扩展无需修改网页 DOM 的 `muted` / `volume`，只需要输出延迟后的单路音频。
- **防启动漏音**：在连接 `source` 之前就先设好初始 `delayTime`，避免启动瞬间漏出一截实时原声。
- **不变调延迟调节**：调节只在完全静音窗口内移动读头，避免旧式渐变导致的升降调：
  - **增加延迟**（如 30s → 35s）：先用 20 ms 淡出至静音，随后让 `delayTime` 以斜率 1 线性增长 5 秒（相当于把读头停在原地等待新缓冲积累），结束后淡入恢复。面板同步显示倒计时。
  - **减少延迟**（如 35s → 30s）：淡出至静音后直接把 `delayTime` 跳到目标值，跳过中间约 5 秒缓冲，总过渡约 70 ms，以正常语速继续播放。
- **固定内存占用**：音频缓冲完全由浏览器原生 `DelayNode` 环形缓冲区管理，没有 JS 样本队列，内存不随观看时长增长。立体声 float32 在 48 kHz 下每 60 秒约占 22 MiB（最大 150 秒约 55 MiB，另含浏览器额外开销）。
- **异常恢复与清理**：
  - 收到 `AudioContext` 的 `suspended` / `interrupted` 时，尝试自动 `resume`（每次事件最多 3 次，单次超时 2 秒），失败则安全停止。
  - 停止时先立即将 `GainNode` 归零并断开连接（避免残留延迟尾音），再停止全部 `MediaStreamTrack`、关闭 `AudioContext` 并销毁 Offscreen。

---

## 3. 音画链路

对应文件：`av-engine.js`、`av-encoder.js`、`aac-priming.js`、`fragmented-mp4.js`、`av-playback.js`、`video-options.js`。

### 3.1 采集、裁剪与编码

1. Offscreen 通过 `tabCapture` 同时获取音频轨与视频轨，并用 `MediaStreamTrackProcessor` 读取原始帧。
2. **裁剪与缩放**：视频处理器按当前定位坐标（`cropPixels`）对每帧创建裁剪视图，再由 WebCodecs `VideoEncoder` 编码并缩放到固定输出尺寸（整个标签页模式使用完整帧）。
3. **编解码格式**：视频采用 H.264 Baseline（`avc1.420028` / 1080p60 为 Level 4.2 `avc1.42002a`），音频采用 128 kbps AAC-LC（`mp4a.40.2`）。
4. **音频采样率处理**：44.1 kHz / 48 kHz 的单声道或立体声直接送入 `AudioEncoder`；其他采样率或声道布局先通过 Web Audio 规范化为 48 kHz 立体声。

### 3.2 音画同步与时钟校准

- **音频采样作为主时钟**：每个 AAC 包精确推进 1024 个采样（`CaptureClock`）。音频输入块不断更新“采集经过时间”与“实际采样时间”的偏差，视频时间戳和播放页的直播时钟都跟随这一偏差修正，避免设备时钟轻微漂移导致长时间观看后音画失步。
- **AAC 前置采样校准（`aac-priming.js`）**：启动时在内存中对一个已知位置的脉冲执行一次编码 + 解码，实测当前设备 AAC 链路的前置编码延迟，并将相同偏移施加到视频时间轴。

### 3.3 fMP4 封装与传输

- 封装器（`fragmented-mp4.js`）先发送包含音视频双轨描述的初始化段（init segment），随后按 **125 ms** 阈值在视频帧边界切分媒体段（`moof` + `mdat`）。
- 每轨 `tfdt` 使用 64 位解码时间，支持数小时连续播放不溢出；`trun` 数据偏移以当前片 `moof` 为基准。
- 分片通过扩展同源的 `BroadcastChannel`（`live-audio-sync-av-<sessionId>`）直接发往播放页，由 `MediaSource` / `SourceBuffer` 追加到同一时间轴，**不经过 Service Worker 中转**。

### 3.4 画质档位、Retina 采样与缩放

| 档位 | 目标分辨率 / 帧率 | 视频目标码率 | H.264 Level |
| --- | --- | ---: | --- |
| `720p30`（默认） | 1280 × 720 / 30fps | 4 Mbps | 4.0 (`28`) |
| `720p60` | 1280 × 720 / 60fps | 6 Mbps | 4.0 (`28`) |
| `1080p30` | 1920 × 1080 / 30fps | 8 Mbps | 4.0 (`28`) |
| `1080p60` | 1920 × 1080 / 60fps | 10 Mbps | 4.2 (`2a`) |

- **Retina 原生像素保留**：裁剪前按选区在视口中的比例与 `devicePixelRatio` 计算整个标签页的采样尺寸（上限 3840 × 2160），避免把整页先压到 720p/1080p 再裁导致小播放器模糊。
- **不虚假放大**：小尺寸选区保持原宽高比和实际像素（允许 YUV 对齐带来的极小误差），不会强行放大冒充 1080p。
- **无缝切换画质**：运行中切换档位时，新编码器从关键帧开始，输出新的初始化段和后续分片并继续追加到原播放时间轴，已有缓冲无缝衔接。若格式变化随非关键帧到达（如采集尺寸先一步变化），封装器丢弃该增量块并强制下一帧编码为关键帧，而不是让整个会话报错中断。
- **播放帧率统计**：面板显示的帧率根据 `video` 播放帧计数每约 3 秒计算一次（扣除丢帧），反映的是短时实际渲染帧率而非设定上限。

### 3.5 缓冲管理、有界队列与配额回收

- **常规清理**：播放缓冲以「当前延迟 + 6 秒」为保留目标，媒体时间每前进约 1 秒触发一次清理，保留当前播放位置前至少 3 秒的历史数据。
- **有界待处理队列**：编码待发送队列与播放待追加队列按本次会话最高档位的 **2 倍视频目标码率 × 12 秒** 计算预算（待发送 8～32 MiB，待追加 16～32 MiB），防止编码积压或消费停滞导致内存无限增长。
- **Chrome 媒体配额处理**：遇到 `QuotaExceededError` 时，主动回收已播放历史（仅保留当前位置前 1.5 秒）并用原分片重试；若无历史可回收仍失败，则安全停止并提示降低画质或缩短延迟。
- **低延迟定位**：设定延迟 ≤ 0.5 秒时，定位余量线性收紧（最低 40 ms），恢复播放余量收紧至 50 ms；0 秒设置仍会存在采集、编码、封装与输出设备带来的固有延迟。
- **播放位置双向校正**：播放位置落后目标延迟超过 1.5 秒时单次有界跳转追齐；因采集/编码短暂停顿（如切换画质）导致位置贴近直播、实际延迟小于目标超过 1 秒时，暂停输出并按倒计时重新蓄满目标延迟，保证读数与听到的声音始终一致。
- **静音继承**：启动时如果源标签页处于 Chrome 标签页/网站静音状态，新建的音画播放页会继承静音，避免绕过用户的浏览器静音设置。

---

## 4. 纯音频与音画对齐无缝切换

从 v1.7.0 起，纯音频模式支持临时切到音画播放页看画面对表，调准后再切回纯音频：

1. **进入对齐页**：Offscreen 启动音画采集与编码，同时在后台创建一个**静音的 `DelayGraph`** 并行预热纯音频缓冲。预热图在 `AudioContext` 尚未进入 running 时也会接线保留，由会话定时器持续尝试 `resume`，避免晚启动的上下文被丢弃后整段缓冲重来。
2. **切回纯音频**：
   - Service Worker 先将播放页静音并关闭；
   - Offscreen 停掉编码器与轨道读取器，把现有采集流和已经预热好的 `DelayGraph` 移交给 `AudioEngine` 淡入接管；若预热上下文无法启动，则释放它并回退到新建输出上下文，保证切回后一定有声音（缓冲从实时重新积累）；
   - 视频轨仅设为 `enabled = false` 并随会话保留（如果直接 `stop()` 视频轨，Chrome 会终止整个 `tabCapture` 会话）；
   - 最终用户点击「停止延迟」时，再统一释放音频轨与视频轨。

---

## 5. 采集范围与只读定位边界

对应文件：`player-locator.js`、`element-picker.js`、`crop.js`。

### 四种采集模式

| 模式 | 实现方式 | 失效/重选条件 |
| --- | --- | --- |
| **自动识别播放器** | 优先匹配站点主容器内的可见 `<video>`：B 站 `#live-player`、央视频 `.live-main-l-player`、企鹅体育 `#live-room-player`、腾讯体育 `#live-box #liveIframe`（同源文档映射坐标）；其他站点取最大可见 `<video>`。央视频/企鹅/腾讯会按 CSS `object-fit` 与 `object-position` 精算真实画面边界，剔除黑边/留白 | 播放器离开视口、被移除，或位于跨域 iframe 内 |
| **点选网页组件** | 在顶层文档注入临时高亮层，支持 `↑` / `↓` 切换父子元素，点击后在扩展隔离环境保存元素引用；采集中定期读取其可见矩形 | 组件移出视口、被移除、页面刷新 |
| **手动框选** | 截取当前标签页静态图暂存到 `chrome.storage.session`，在 `crop.html` 拖选矩形保存后立即删除截图；选区仅绑定当前标签页和 URL | 源网页滚动或窗口尺寸变化 |
| **整个标签页** | 直接捕获完整视口，不裁剪 | — |

### 只读与隐私约束（由 `npm run check` 自动校验）

- `player-locator.js` 严格只读：禁止写 `src` / `srcObject` / `currentTime` / `volume` / `muted` / `innerHTML` / `style`，禁止调用 `play` / `pause` / `load` / `fetch`。
- 全项目禁止引入 `webRequest` / `declarativeNetRequest`、`createMediaElementSource`、`playbackRate`、`crossOrigin` 及 `host_permissions` / `content_scripts`。
- **源播放器兼容性**：播放器临时卡顿、静音或切线路时，扩展保持同一个采集流不断开；没有“无声即判定失败”的逻辑（解说停顿属于正常现象），只有 `track.ended` 或 Chrome 主动结束采集才会终止会话。

### 错误码规范

运行时错误统一使用 `[模块前缀-三位数字]` 格式（例如 `[CORE-001]`、`[ENC-002]`、`[PLAY-003]`、`[LOC-006]`），第一行作为面板摘要，后续行折叠在「错误详情」中。`scripts/check.js` 会在检查时验证全项目错误码全局唯一，确保用户截图反馈能直接定位到具体代码位置。

---

## 6. 已知限制与参考资料

### 运行边界

- **采集范围限制**：仅支持 Chrome/Edge 普通网页标签页；DRM 受保护内容、浏览器内部页面（`chrome://` 等）受浏览器安全策略限制无法采集。
- **系统状态变化**：系统休眠、锁屏、Chrome 内存回收（标签页丢弃）、扩展重载会中断采集，需手动重新启动。
- **输出设备变化**：默认输出切换交给 Chrome/Web Audio 处理，触发 `devicechange` 时面板会给出提示；蓝牙耳机通常会带来约 300 ms 左右的额外设备延迟。
- **跨导航行为**：`tabCapture` 通常可跨同页刷新保留，但跨源导航后 `activeTab` 授权可能失效，再次启动需在新页面点击插件图标。

### 官方参考规范

- [Chrome `tabCapture` API](https://developer.chrome.com/docs/extensions/reference/api/tabCapture)
- [Chrome `offscreen` API](https://developer.chrome.com/docs/extensions/reference/api/offscreen) & [Screen/Audio Capture 架构示例](https://developer.chrome.com/docs/extensions/how-to/web-platform/screen-capture)
- [Chrome `action` API](https://developer.chrome.com/docs/extensions/reference/api/action)
- [Web Audio API 规范](https://www.w3.org/TR/webaudio/) & [MDN `createDelay`](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/createDelay)
- [WebCodecs 规范](https://www.w3.org/TR/webcodecs/)
- [MDN `MediaSource`](https://developer.mozilla.org/en-US/docs/Web/API/MediaSource) & [ISO BMFF Byte Stream Format](https://www.w3.org/TR/mse-byte-stream-format-isobmff/)
