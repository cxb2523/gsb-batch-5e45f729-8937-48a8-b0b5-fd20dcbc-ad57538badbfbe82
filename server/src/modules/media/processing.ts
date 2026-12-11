import fs from 'node:fs';
import path from 'node:path';

// 单个源文件一次处理的结果。
// imported  : 已新增或刷新一条 media 记录（mediaId 为该行 id）
// failed    : 探测 / 转封装 / 转码失败；文件保留，后续触发可重试
// unstable  : 文件仍在写入（大小或 mtime 变化）或已消失，本次不处理、不记失败
// unchanged : 文件已入库且无需动作（direct、有效副本复验通过等）
export type FileOutcome =
  | { kind: 'imported'; file: string; mediaId: number }
  | { kind: 'failed'; file: string }
  | { kind: 'unstable'; file: string }
  | { kind: 'unchanged'; file: string };

export interface MediaProcessorOptions {
  // 真正的单文件处理逻辑（probe / 转封装 / 转码 / 入库），由 scanner 注入
  handler: (file: string) => Promise<FileOutcome>;
  // 同时允许运行的处理任务上限（每个任务最多顺序持有一个外部 ffmpeg/ffprobe 子进程）
  concurrency?: number;
  // 两次 stat 之间的等待；窗口内大小或 mtime 变化则判定文件仍在写入。0 表示关闭闸门
  stableWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  stat?: (file: string) => Promise<fs.Stats>;
  // 可选的在飞任务表：多个 processor 共享时，同一源文件的并发触发只会执行一次 handler
  jobs?: Map<string, Promise<FileOutcome>>;
}

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_STABLE_WAIT_MS = 1_000;

export function createMediaProcessor(opts: MediaProcessorOptions) {
  const {
    handler,
    concurrency = DEFAULT_CONCURRENCY,
    stableWaitMs = DEFAULT_STABLE_WAIT_MS,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    stat = fs.promises.stat,
    jobs = new Map<string, Promise<FileOutcome>>(),
  } = opts;

  const maxConcurrent = Math.max(1, Math.floor(concurrency));
  let active = 0;
  const waiters: Array<() => void> = [];

  // 有界并发信号量：一批新文件不会无上限地同时启动外部转码进程。
  function acquire(): Promise<void> {
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(() => {
        active += 1;
        resolve();
      });
    });
  }

  function release(): void {
    active -= 1;
    const next = waiters.shift();
    if (next) next();
  }

  // 稳定性闸门：大小和修改时间在 stableWaitMs 内保持不变才放行。
  // watcher 自身已有 15 秒窗口，这里是手动扫描 / 直接调用 scanner 时的兜底，
  // 也防拷贝恰好在扫描期间仍在继续。
  async function isStable(file: string): Promise<boolean> {
    let first: fs.Stats;
    try {
      first = await stat(file);
    } catch {
      return false;
    }
    if (!first.isFile() || first.size <= 0) return false;
    if (stableWaitMs > 0) {
      await sleep(stableWaitMs);
      let second: fs.Stats;
      try {
        second = await stat(file);
      } catch {
        return false;
      }
      if (second.size !== first.size || second.mtimeMs !== first.mtimeMs) return false;
    }
    return true;
  }

  function process(filePath: string): Promise<FileOutcome> {
    const key = path.resolve(filePath);
    // 同一文件已有在飞任务：后到的触发直接复用同一个 Promise（同一个结果），
    // 绝不会并发执行第二次转封装 / 转码、另起一份输出。
    const running = jobs.get(key);
    if (running) return running;

    const job = (async (): Promise<FileOutcome> => {
      try {
        if (stableWaitMs > 0 && !(await isStable(key))) {
          return { kind: 'unstable', file: key };
        }
        await acquire();
        try {
          return await handler(key);
        } catch {
          // handler 自身应吞掉已知失败；这里兜底，保证异常不会变成悬空 Promise
          return { kind: 'failed', file: key };
        } finally {
          release();
        }
      } finally {
        // 结束后移除：之后到达的触发会重新判断（复验已有副本 / 重试失败文件），
        // 而不是永远复用旧结果。运行期间该键一直指向本 job，这里删除是安全的。
        jobs.delete(key);
      }
    })();

    jobs.set(key, job);
    return job;
  }

  return { process };
}

export type MediaProcessor = ReturnType<typeof createMediaProcessor>;
