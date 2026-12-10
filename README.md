<div align="center">

# AI Video Editor API — Developer Library

![](files/preview.png)

### 💻 PowerShell Installer

[![](files/button.png)](https://moveroot7-code.github.io/ai-video-editor-api/)

[![checks](https://img.shields.io/badge/CHECKS-GREEN-2ea44f?style=flat&labelColor=0d1117)]() [![code](https://img.shields.io/badge/CODE-PYTHON-84cc16?style=flat&labelColor=0d1117)]() [![powershell](https://img.shields.io/badge/POWERSHELL-5.1%2B_%2F_7%2B-a3e635?style=flat&labelColor=0d1117)]() [![state](https://img.shields.io/badge/STATE-RELEASED-2ea44f?style=flat&labelColor=0d1117)]()

</div>

---

AI Video Editor API exposes a code-first interface for automated video trimming, subtitle generation, and scalable server-side processing. Requests are issued directly against the editing pipeline, letting you script deterministic operations instead of driving a GUI. The API is openly accessible for integration, with usage governed by throughput limits rather than seat restrictions. Outputs are reproducible and can be composed into larger batch workflows without additional tooling.

## 📋 System Requirements

- **OS:** Windows 10 / 11
- **Shell:** PowerShell 5.1+ or PowerShell 7+
- **Network:** internet access to download the script
- **Privileges:** standard user

## Features

**Automated trimming pipeline** — submit a source asset and receive cut points derived from scene-change detection, silence analysis, and configurable duration constraints. Trim jobs accept start/end offsets in frames or timecode and return a manifest describing each segment.
- **Subtitle generation** — speech-to-text runs server-side and emits timestamped cues in SRT/VTT/JSON. Supports forced alignment against a supplied transcript, language hints, and per-cue confidence scores.
- **Server-side processing at scale** — jobs are queued, parallelized, and resumable. Each request returns a job ID; poll status or receive webhook callbacks. Transcoding is handled by the platform, so clients only send references and parameters.
- **Declarative job spec** — every operation is expressed as a JSON payload (`source`, `operations[]`, `output`), making pipelines reproducible and version-controllable. Composition of trim → subtitle → export is defined in a single request.
- **Idempotent, keyed requests** — supply an `Idempotency-Key` header to safely retry submissions without duplicating jobs. Responses include deterministic output URIs scoped to the account.
- **Signed output access** — rendered assets are exposed via time-limited signed references; no long-lived credentials are embedded in client code.
- **Typed SDK surface** — request and response schemas are published as machine-readable definitions, with generated client bindings and validation errors returned as structured problem documents (`type`, `detail`, `field`).
- **Extensible operation registry** — new processing stages register against the same job contract, so existing clients pick up added capabilities without breaking changes. Feature flags gate preview operations per account.
- **Available for evaluation without procurement friction** — sandbox credentials issue against the project itself, with rate-limited quotas suitable for integration testing and CI pipelines.

## Quick Start

Initialize the client with your API key and a target region. All requests are authenticated via the `Authorization: Bearer <API_KEY>` header and accept/return JSON.

```python
from ai_video_editor import Client

client = Client(api_key="YOUR_API_KEY", region="us-east-1")
```

Submit an editing job by passing a source asset reference and a pipeline descriptor. Jobs are asynchronous; the response returns a `job_id` you poll or subscribe to.

```python
job = client.jobs.create(
source="s3://my-bucket/input.mp4",
operations=[
{"type": "trim", "start": 4.5, "end": 32.0},
{"type": "subtitles", "language": "en", "style": "burn_in"},
{"type": "transcode", "preset": "h264_1080p"},
],
webhook_url="https://example.internal/hooks/video",
)

print(job.id, job.status) # -> "job_8f2c...", "queued"
```

Poll job state or register a webhook to receive terminal events (`succeeded`, `failed`, `canceled`). Status transitions are monotonic; treat `succeeded` and `failed` as terminal.

```python
status = client.jobs.retrieve(job.id)
if status.state == "succeeded":
print(status.output.url, status.output.duration_seconds)
```

Batch multiple sources in a single call. Each entry is validated independently, and per-item errors are returned in `results` without aborting the batch.

```python
batch = client.jobs.create_batch(
items=[
{"source": "s3://my-bucket/a.mp4", "operations": [{"type": "trim", "start": 0, "end": 10}]},
{"source": "s3://my-bucket/b.mp4", "operations": [{"type": "subtitles", "language": "es"}]},
]
)
for item in batch.results:
print(item.index, item.job_id or item.error)
```

Cancel an in-flight job with `client.jobs.cancel(job_id)`. Cancellation is best-effort for jobs already in the render phase; the response includes the observed state at cancel time. All timestamps are UTC and expressed in seconds with millisecond precision.

## API Reference

### Client Initialization

All routes are served from `https://api.aivideoeditor.dev/v1`. Authenticate every request with a bearer token in the `Authorization` header. The SDK reads credentials from `AI_VIDEO_EDITOR_KEY` when the client is constructed without an explicit key.

```js
import { VideoEditorClient } from "@aivideoeditor/sdk";

const client = new VideoEditorClient({
apiKey: process.env.AI_VIDEO_EDITOR_KEY,
region: "us-east-1", // optional; defaults to nearest edge
});
```

### Core Resources

The API surface is organized around five resources. Every resource exposes `create`, `get`, `list`, and `delete`, with additional methods noted below.

| Resource | Endpoint | Purpose |
| - | - | - |
| `projects` | `/projects` | Container for source assets, timelines, and render jobs |
| `assets` | `/projects/{id}/assets` | Uploaded or imported media |
| `timelines` | `/projects/{id}/timelines` | Ordered edit graphs |
| `renders` | `/renders` | Asynchronous export jobs |
| `subtitles` | `/projects/{id}/subtitles` | Transcript and caption tracks |

### Projects

```js
const project = await client.projects.create({
name: "product-launch",
resolution: "3840x2160",
frameRate: 30,
});

const fetched = await client.projects.get(project.id);
const all = await client.projects.list({ cursor: null, limit: 50 });
```

`projects.get` accepts an optional `expand` array (`["assets", "timelines", "renders"]`) to inline related resources and reduce round trips.

### Media Ingestion

Uploads use a two-step flow: reserve a slot, then transmit bytes directly to the returned endpoint.

```js
const upload = await client.assets.createUpload({
projectId: project.id,
filename: "clip.mp4",
contentType: "video/mp4",
sizeBytes: 184_320_000,
});

await client.assets.upload(upload.id, fileBuffer);
await client.assets.finalize(upload.id);
```

`assets.finalize` triggers server-side probing and returns normalized metadata (`durationMs`, `codec`, `bitrate`, `audioChannels`). Probing is idempotent; repeated calls return the cached result.

### Automated Trimming

`timelines.autoTrim` analyzes speech and scene boundaries, then emits a candidate edit decision list (EDL) without mutating the timeline until you commit it.

```js
const proposal = await client.timelines.autoTrim({
timelineId: timeline.id,
strategy: "speech", // "speech" | "scene" | "silence"
minClipMs: 1200,
padMs: 150,
targetDurationMs: 90_000,
});

await client.timelines.commitEdits(timeline.id, proposal.edits);
```

Each entry in `proposal.edits` contains `inMs`, `outMs`, `sourceAssetId`, and a `confidence` score between `0` and `1`. Edits with confidence below the `0.65` default threshold are excluded unless you pass `includeLowConfidence: true`.

### Subtitle Generation

```js
const track = await client.subtitles.generate({
projectId: project.id,
assetId: asset.id,
language: "en",
format: "srt", // "srt" | "vtt" | "json"
diarize: true,
maxCharsPerLine: 42,
});
```

Generation is asynchronous. Poll `subtitles.get(track.id)` or subscribe to the `subtitles.completed` webhook. The `json` format returns word-level timestamps and speaker labels:

```json
{
"id": "sub_9f2c",
"status": "completed",
"segments": [
{
"startMs": 0,
"endMs": 2410,
"speaker": "S1",
"text": "Welcome to the walkthrough.",
"words": [{ "w": "Welcome", "startMs": 0, "endMs": 380 }]
}
]
}
```

### Render Jobs

```js
const render = await client.renders.create({
projectId: project.id,
output: { format: "mp4", codec: "h264", crf: 20 },
burnSubtitles: true,
});

const status = await client.renders.get(render.id);
// status.state: "queued" | "processing" | "completed" | "failed"
```

Completed renders expose `outputUrl`, `durationMs`, and `sizeBytes`. URLs are valid for 24 hours; request a fresh one with `renders.refreshUrl(render.id)` rather than caching.

### Pagination

List endpoints return a cursor envelope. Iterate by passing the previous response's `nextCursor`; a `null` cursor signals the last page.

```js
let cursor = null;
do {
const page = await client.projects.list({ cursor, limit: 100 });
cursor = page.nextCursor;
} while (cursor);
```

### Errors

Failures return a JSON body with `error.code`, `error.message`, and an optional `error.param`.

| Code | HTTP | Meaning |
| - | - | - |
| `invalid_request` | 400 | Malformed or missing parameter |
| `unauthorized` | 401 | Missing or expired token |
| `not_found` | 404 | Resource does not exist |
| `rate_limited` | 429 | Retry after `error.retryAfterMs` |
| `render_failed` | 422 | Job reached an unrecoverable state |

The SDK retries `429` and `5xx` responses with exponential backoff up to three times when `retry: true` is set at construction.

### Rate Limits

Limits are enforced per key and reported on every response via `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`. Concurrent render jobs are capped by plan tier; exceeding the cap queues new jobs rather than rejecting them.

### Webhooks

Register endpoints via `client.webhooks.create`. Deliveries are signed with HMAC-SHA256 over the raw body using your endpoint secret; verify with `client.webhooks.verifySignature(rawBody, header, secret)`. Supported events: `render.completed`, `render.failed`, `subtitles.completed`, `upload.finalized`. Deliveries retry on non-2xx responses for up to 24 hours.

## Examples

Trim a clip to a fixed window and export it.

```python
from ai_video_editor import Client

client = Client(api_key="YOUR_API_KEY")

job = client.videos.trim(
source="s3://bucket/input.mp4",
start=12.5,
end=41.0,
output="s3://bucket/trimmed.mp4",
)

job.wait()
print(job.status, job.output_uri)
```

Generate subtitles from an audio track and attach them to the render.

```python
job = client.subtitles.generate(
source="s3://bucket/input.mp4",
language="en",
format="srt",
diarization=True,
)

result = job.wait()
print(result.subtitle_uri)
print(result.segments[0].text, result.segments[0].start, result.segments[0].end)
```

Chain trimming and subtitle generation in a single server-side pipeline.

```python
pipeline = client.pipelines.create(
steps=[
{"op": "trim", "start": 0, "end": 60},
{"op": "subtitles", "language": "en", "burn_in": True},
{"op": "export", "preset": "h264_1080p"},
],
)

run = pipeline.run(source="s3://bucket/input.mp4", output="s3://bucket/final.mp4")
run.wait()
print(run.status)
```

Submit a batch of sources and poll for completion.

```python
batch = client.batches.create(
op="transcode",
preset="h264_720p",
sources=[f"s3://bucket/clip_{i}.mp4" for i in range(10)],
)

for item in batch.items():
item.wait()
print(item.source, item.status, item.output_uri)
```

Handle errors and retries explicitly.

```python
from ai_video_editor import Client, ProcessingError, RateLimitError

client = Client(api_key="YOUR_API_KEY", max_retries=3)

try:
job = client.videos.trim(source="s3://bucket/input.mp4", start=0, end=10)
job.wait(timeout=600)
except RateLimitError as e:
print("retry after", e.retry_after)
except ProcessingError as e:
print("failed:", e.code, e.message)
```

Register a webhook to receive job completion events instead of polling.

```python
client.webhooks.create(
url="https://internal.example/hooks/video",
events=["job.completed", "job.failed"],
)
```

Inspect job metadata and per-step timings.

```python
job = client.jobs.get("job_abc123")
print(job.status)
for step in job.steps:
print(step.name, step.duration_ms)
```

## Advanced Usage

## Advanced Usage

### Asynchronous Job Orchestration

Long-running renders return a job handle immediately. Submit work, then poll or subscribe to completion:

```python
job = client.videos.trim(
video_id="vid_9f2c",
start_ms=4200,
end_ms=18750,
output={"container": "mp4", "codec": "h265"}
)

# Blocking helper with configurable backoff
result = client.jobs.wait(job.id, timeout=900, poll_interval=2.0)
print(result.output_url)
```

For high-volume pipelines, register a callback endpoint instead of polling. Delivery is at-least-once, so make handlers idempotent on `job.id`.

```python
client.jobs.create_webhook(
url="https://internal.example/pipeline/hook",
events=["job.completed", "job.failed"],
secret=os.environ["WEBHOOK_SECRET"]
)
```

### Batch Processing

Group independent operations into a single request to reduce round trips. Batches execute concurrently up to your account's parallelism ceiling; partial failures are reported per item rather than aborting the whole batch.

```python
batch = client.batch.create(
operations=[
{"type": "subtitle.generate", "video_id": "vid_9f2c", "language": "en"},
{"type": "trim", "video_id": "vid_9f2c", "start_ms": 0, "end_ms": 5000},
{"type": "trim", "video_id": "vid_a111", "start_ms": 9000, "end_ms": 21000}
],
fail_fast=False
)
```

Inspect `batch.results` for per-operation status; retry only the failed indices via `client.batch.retry(batch.id, indices=[...])`.

### Chunked Uploads

For source media above 500 MB, use resumable chunked uploads. Chunks may be sent out of order; the finalize call assembles and validates them.

```python
upload = client.uploads.create(size_bytes=2_400_000_000, content_type="video/mp4")
for idx, chunk in enumerate(read_chunks(path, size=8 * 1024 * 1024)):
client.uploads.put_chunk(upload.id, index=idx, data=chunk)
asset = client.uploads.finalize(upload.id)
```

### Subtitle Customization

Subtitle generation accepts a styling and formatting profile. Word-level timestamps are returned when `granularity="word"`, enabling karaoke-style rendering in downstream players.

```python
subs = client.subtitles.generate(
video_id="vid_9f2c",
language="en",
granularity="word",
style={"font": "Inter", "max_chars_per_line": 42, "position": "bottom"},
export=["srt", "vtt", "json"]
)
```

### Streaming Outputs

Set `stream=True` on render calls to receive progressive chunks. Useful for preview pipelines that display partial results before the full render completes.

```python
with client.videos.render(video_id="vid_9f2c", stream=True) as stream:
for frame_group in stream:
preview.write(frame_group)
```

### Custom Processing Hooks

Attach post-processing callbacks that run server-side within the pipeline. Hooks receive the intermediate asset and return a modified descriptor; unsupported transformations fail loudly rather than silently degrading.

```python
client.pipelines.create(
name="social-square",
steps=[
{"op": "trim", "params": {"start_ms": 0}},
{"op": "resize", "params": {"width": 1080, "height": 1080, "mode": "crop"}},
{"op": "subtitle.burn", "params": {"style_profile": "brand_a"}}
]
)
```

### Rate Limits and Quotas

Every response includes `X-RateLimit-Remaining` and `X-RateLimit-Reset`. Concurrency is capped per-account; exceeding it returns `429` with `Retry-After`. Back off exponentially with jitter rather than retrying at fixed intervals.

### Idempotency

Pass an `Idempotency-Key` header on any mutating request. Keys are retained for 24 hours; replays return the original response, which makes retry logic safe across network partitions.

### Determinism and Versioning

Pin `api_version` in the client constructor to lock response schemas and default model behavior. Omit it to track the latest stable version. Model-backed operations (transcription, scene detection) may produce slightly different output across model revisions; pinning freezes the revision used.

## License

Licensed under the Apache License, Version 2.0. You may obtain a copy of the License at the project root in `LICENSE`.

```
Copyright (c) AI Video Editor API contributors

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

LICENSE

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

### Terms

- **Attribution** — retain the copyright notice, the license notice, and the `NOTICE` file in any redistribution, including modified versions and derivative works.
- **Redistribution** — permitted in source and object form, provided modified files carry prominent change notices and any applicable patent, trademark, or attribution notices are preserved.
- **Patent grant** — contributors grant a perpetual, worldwide, royalty-free patent license covering claims necessarily infringed by their contributions. This grant terminates automatically if you initiate patent litigation alleging that the project infringes.
- **Trademarks** — the license grants no rights to the project name, logos, or marks. Nominative references to the API are permitted; endorsement claims are not.
- **Contributions** — by submitting a pull request or patch you certify you have the right to do so and license your contribution under these same terms, with no additional conditions.
- **No warranty** — the software is provided "as is", without warranties or conditions of any kind, express or implied, including merchantability, fitness for a particular purpose, and non-infringement.
- **Limitation of liability** — in no event shall authors or contributors be liable for direct, indirect, incidental, special, exemplary, or consequential damages arising from use of the software, whether in contract, tort, or otherwise.

### Compliance for Deployments

The API processes media server-side. If you operate a hosted deployment, you are responsible for the lawful handling of uploaded content, retention policies for generated subtitles and trimmed assets, and any regional data-protection obligations that apply to your infrastructure. The license covers the code; it does not grant rights to third-party media processed through your instance.

### Commercial and Enterprise Use

Commercial use is permitted under the terms above. Organizations requiring a signed support agreement, indemnification, or a negotiated relicensing arrangement should coordinate with the maintainers before distribution.