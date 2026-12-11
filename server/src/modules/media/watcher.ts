import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../../db.js';
import { listSourceVideos, scanFiles, type ScanResult } from './scanner.js';

interface FileSample {
  size: number;
  mtimeMs: number;
  stableSince: number;
}

export function createMediaDirectoryWatcher(opts: {
  db: Db;
  mediaDir: string;
  stableMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  scan?: (filePaths: string[]) => Promise<ScanResult>;
  onImported?: (mediaIds: number[]) => Promise<void> | void;
  watchFactory?: typeof fs.watch;
  log?: { error(error: unknown): void };
}) {
  const {
    db,
    mediaDir,
    stableMs = 15_000,
    pollIntervalMs = 30_000,
    now = Date.now,
    scan = (filePaths) => scanFiles(db, mediaDir, filePaths),
    onImported,
    watchFactory = fs.watch,
    log,
  } = opts;
  const samples = new Map<string, FileSample>();
  let directoryWatcher: fs.FSWatcher | null = null;
  let interval: NodeJS.Timeout | null = null;
  let debounce: NodeJS.Timeout | null = null;
  let reconciling = false;
  let reconcileAgain = false;
  let stopped = false;

  function sourceFiles(): string[] {
    return listSourceVideos(mediaDir);
  }

  async function reconcileOnce(): Promise<void> {
    const existing = new Set(
      (db.prepare('SELECT file_path FROM media').all() as { file_path: string }[]).map((row) => path.resolve(row.file_path)),
    );
    const seen = new Set<string>();
    const ready: string[] = [];
    const time = now();

    for (const candidate of sourceFiles()) {
      const file = path.resolve(candidate);
      seen.add(file);
      if (existing.has(file)) {
        samples.delete(file);
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        samples.delete(file);
        continue;
      }
      if (!stat.isFile() || stat.size <= 0) {
        samples.delete(file);
        continue;
      }

      const previous = samples.get(file);
      if (!previous || previous.size !== stat.size || previous.mtimeMs !== stat.mtimeMs) {
        samples.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, stableSince: time });
      } else if (time - previous.stableSince >= stableMs) {
        ready.push(file);
      }
    }

    for (const file of samples.keys()) {
      if (!seen.has(file)) samples.delete(file);
    }

    if (ready.length === 0 || stopped) return;
    let result: ScanResult;
    try {
      result = await scan(ready);
    } catch {
      // 扫描整体抛错：保留样本并重置稳定窗口，下一轮对账重试
      for (const file of ready) {
        const sample = samples.get(file);
        if (sample) sample.stableSince = time;
      }
      log?.error('media directory scan failed');
      return;
    }

    // 扫描在飞期间 watcher 被 stop：不再触发 onImported，也不再改样本状态
    if (stopped) return;

    if (result.importedIds.length > 0) await onImported?.(result.importedIds);
    const failed = new Set(result.failedFiles.map((file) => path.resolve(file)));
    const unstable = new Set((result.unstableFiles ?? []).map((file) => path.resolve(file)));
    for (const file of ready) {
      if (failed.has(file) || unstable.has(file)) {
        // 失败或仍在写入：保留样本并重置稳定窗口，等下一轮重新计时 / 重试
        const sample = samples.get(file);
        if (sample) sample.stableSince = time;
        else samples.set(file, { size: 0, mtimeMs: 0, stableSince: time });
      } else {
        samples.delete(file);
      }
    }
  }

  async function reconcileNow(): Promise<void> {
    if (stopped) return;
    if (reconciling) {
      reconcileAgain = true;
      return;
    }
    reconciling = true;
    try {
      do {
        reconcileAgain = false;
        try {
          await reconcileOnce();
        } catch {
          log?.error('media directory reconciliation failed');
        }
        // 等待期间若已 stop，立即退出，不再发起任何新的扫描轮次
      } while (reconcileAgain && !stopped);
    } finally {
      reconciling = false;
    }
  }

  function scheduleReconcile(): void {
    if (stopped) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      void reconcileNow();
    }, 250);
  }

  async function start(): Promise<void> {
    if (stopped || directoryWatcher) return;
    fs.mkdirSync(mediaDir, { recursive: true });
    // 首轮对账可能等待扫描；若期间 stop()，下面不得再创建 watcher / 定时器
    await reconcileNow();
    if (stopped) return;

    const reportWatcherFailure = () => {
      log?.error('media directory watcher failed; periodic reconciliation remains active');
      try {
        directoryWatcher?.close();
      } catch { /* 已关闭或底层不可用 */ }
      directoryWatcher = null;
    };
    try {
      directoryWatcher = watchFactory(mediaDir, scheduleReconcile);
      directoryWatcher.on('error', reportWatcherFailure);
    } catch {
      reportWatcherFailure();
    }

    if (stopped) {
      directoryWatcher?.close();
      directoryWatcher = null;
      return;
    }
    interval = setInterval(() => { void reconcileNow(); }, pollIntervalMs);
  }

  function stop(): void {
    stopped = true;
    if (directoryWatcher) {
      try {
        directoryWatcher.close();
      } catch { /* 关闭失败不影响定时器清理 */ }
    }
    directoryWatcher = null;
    if (interval) clearInterval(interval);
    interval = null;
    if (debounce) clearTimeout(debounce);
    debounce = null;
    // 若恰好有一次 reconcile 在飞，reconcileNow 的循环与 reconcileOnce 的
    // stopped 检查会保证它结束后不再启动新扫描；这里不强行中断已在运行的任务。
  }

  return { start, reconcileNow, stop };
}
