import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import Fastify from 'fastify';
import { createDb } from '../src/db.js';
import {
  scanLibrary,
  createMediaScanner,
  type FfmpegOps,
} from '../src/modules/media/scanner.js';
import { createMediaDirectoryWatcher } from '../src/modules/media/watcher.js';
import { mediaRoutes } from '../src/modules/media/routes.js';
import type { ScanResult } from '../src/modules/media/scanner.js';

function tmpDir(prefix = 'media-accept-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSource(dir: string, name: string, body = 'source-video-bytes'): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

const validVideoProbe = {
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
    { index: 1, codec_type: 'audio', codec_name: 'aac' },
  ],
};

interface CountingOpsOptions {
  delayMs?: number;
  // 产物内容以 BROKEN 开头时，probe 判定为无效（模拟损坏的转封装 / 转码产物）
  rejectBrokenContent?: boolean;
  withSubtitleStream?: boolean;
  extractSub?: FfmpegOps['extractSub'];
}

function countingOps(opts: CountingOpsOptions = {}): FfmpegOps & {
  calls: { probe: number; remux: number; transcode: number; extractSub: number };
  maxRemuxActive: number;
  maxTranscodeActive: number;
} {
  const delayMs = opts.delayMs ?? 5;
  const calls = { probe: 0, remux: 0, transcode: 0, extractSub: 0 };
  let remuxActive = 0;
  let transcodeActive = 0;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const ops: FfmpegOps & {
    calls: typeof calls;
    maxRemuxActive: number;
    maxTranscodeActive: number;
  } = {
    calls,
    maxRemuxActive: 0,
    maxTranscodeActive: 0,
    probe: async (file) => {
      calls.probe += 1;
      if (opts.rejectBrokenContent) {
        const content = fs.readFileSync(file, 'utf8');
        if (content.startsWith('BROKEN')) {
          throw new Error(`invalid artifact: ${file}`);
        }
      }
      return opts.withSubtitleStream
        ? {
            streams: [
              ...validVideoProbe.streams,
              { index: 2, codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'jpn' } },
            ],
          }
        : validVideoProbe;
    },
    remux: async (_input, output) => {
      calls.remux += 1;
      remuxActive += 1;
      ops.maxRemuxActive = Math.max(ops.maxRemuxActive, remuxActive);
      await wait(delayMs);
      fs.writeFileSync(output, 'mp4-remux-ok');
      remuxActive -= 1;
    },
    transcode: async (_input, output) => {
      calls.transcode += 1;
      transcodeActive += 1;
      ops.maxTranscodeActive = Math.max(ops.maxTranscodeActive, transcodeActive);
      await wait(delayMs);
      fs.writeFileSync(output, 'mp4-transcode-ok');
      transcodeActive -= 1;
    },
    extractSub: opts.extractSub ?? (async (_i, _s, output) => {
      calls.extractSub += 1;
      fs.writeFileSync(output, '[Script Info]\n');
    }),
  };
  return ops;
}

function mediaCount(db: ReturnType<typeof createDb>): number {
  return (db.prepare('SELECT COUNT(*) c FROM media').get() as { c: number }).c;
}

function tempLeftovers(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
}

describe('A1: duplicate triggers produce one record and one playable copy', () => {
  it('coalesces two concurrent functional scanLibrary calls', async () => {
    const dir = tmpDir();
    const file = writeSource(dir, 'Show - 01.mkv');
    const db = createDb(':memory:');
    const ops = countingOps({ delayMs: 25 });

    const [first, second] = await Promise.all([
      scanLibrary(db, dir, ops),
      scanLibrary(db, dir, ops),
    ]);

    expect(ops.calls.remux).toBe(1);
    expect(mediaCount(db)).toBe(1);
    const row: any = db.prepare('SELECT * FROM media').get();
    expect(row.file_path).toBe(path.resolve(file));
    expect(row.codec_status).toBe('remuxed');
    expect(fs.existsSync(row.playable_path)).toBe(true);
    expect((await ops.probe(row.playable_path)).streams.some((s) => s.codec_type === 'video')).toBe(true);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.play.mp4'))).toHaveLength(1);
    expect(tempLeftovers(dir)).toHaveLength(0);
    expect(first.importedIds).toEqual([row.id]);
    expect(second.importedIds).toEqual([row.id]);
  });

  it('coalesces concurrent POST /api/media/scan requests on the shared scanner', async () => {
    const dir = tmpDir();
    writeSource(dir, 'Show - 21.mkv');
    const db = createDb(':memory:');
    const ops = countingOps({ delayMs: 30 });
    const scanner = createMediaScanner({ db, mediaDir: dir, ops, stableWaitMs: 0 });
    const app = Fastify();
    await app.register(mediaRoutes, { db, mediaDir: dir, scanner });

    const [r1, r2] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/media/scan' }),
      app.inject({ method: 'POST', url: '/api/media/scan' }),
    ]);

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(ops.calls.remux).toBe(1);
    expect(mediaCount(db)).toBe(1);
    expect(tempLeftovers(dir)).toHaveLength(0);
    await app.close();
  });

  it('coalesces concurrent scans through a route-created default scanner too', async () => {
    const dir = tmpDir();
    writeSource(dir, 'Show - 22.mkv');
    const db = createDb(':memory:');
    const ops = countingOps({ delayMs: 15 });
    const app = Fastify();
    await app.register(mediaRoutes, { db, mediaDir: dir, ops });

    const [r1, r2] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/media/scan' }),
      app.inject({ method: 'POST', url: '/api/media/scan' }),
    ]);

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(ops.calls.remux).toBe(1);
    expect(mediaCount(db)).toBe(1);
    await app.close();
  });
});

describe('A2: a still-copying file is not imported until size and mtime settle', () => {
  it('watchers wait through growth and only import once after the stable window', async () => {
    const dir = tmpDir();
    const file = writeSource(dir, 'Show - 02.mkv', 'a');
    const db = createDb(':memory:');
    const ops = countingOps();
    const scanner = createMediaScanner({ db, mediaDir: dir, ops, stableWaitMs: 0 });
    let now = 0;
    const watcher = createMediaDirectoryWatcher({
      db,
      mediaDir: dir,
      stableMs: 15_000,
      now: () => now,
      scan: (paths) => scanner.scanFiles(paths),
    });

    await watcher.reconcileNow(); // 首次只采样
    now = 10_000;
    fs.appendFileSync(file, 'b'.repeat(100)); // 仍在拷贝：大小变化，窗口重置
    await watcher.reconcileNow();
    expect(mediaCount(db)).toBe(0);

    now = 24_999;
    await watcher.reconcileNow(); // 距上次变化 14.999s
    expect(mediaCount(db)).toBe(0);
    expect(ops.calls.remux).toBe(0);

    now = 25_000;
    await watcher.reconcileNow(); // 稳定满 15s
    expect(mediaCount(db)).toBe(1);
    expect(ops.calls.remux).toBe(1);
    const row: any = db.prepare('SELECT * FROM media').get();
    expect(fs.existsSync(row.playable_path)).toBe(true);
    expect(tempLeftovers(dir)).toHaveLength(0);
    watcher.stop();
  });
});

describe('A3: playable copy generation and validation are one transaction', () => {
  it('leaves no invalid artifact or record after total failure, then recovers on retry', async () => {
    const dir = tmpDir();
    const file = writeSource(dir, 'Show - 07.mkv');
    const playable = path.join(dir, 'Show - 07.play.mp4');
    const db = createDb(':memory:');

    // 第一次：remux 与回退 transcode 的产物都是损坏内容，校验均失败
    const brokenOps = countingOps({
      rejectBrokenContent: true,
    });
    brokenOps.remux = async (_i, out) => {
      brokenOps.calls.remux += 1;
      fs.writeFileSync(out, 'BROKEN-REMUX');
    };
    brokenOps.transcode = async (_i, out) => {
      brokenOps.calls.transcode += 1;
      fs.writeFileSync(out, 'BROKEN-TRANSCODE');
    };

    const first = await scanLibrary(db, dir, brokenOps);
    expect(first.failedFiles).toEqual([path.resolve(file)]);
    expect(first.importedIds).toEqual([]);
    expect(mediaCount(db)).toBe(0);
    expect(fs.existsSync(playable)).toBe(false);
    expect(tempLeftovers(dir)).toHaveLength(0);

    // 恢复正常后再次触发：同一源文件入库一条、副本可用
    const goodOps = countingOps();
    const second = await scanLibrary(db, dir, goodOps);
    expect(second.failedFiles).toEqual([]);
    expect(second.importedIds).toHaveLength(1);
    expect(mediaCount(db)).toBe(1);
    const row: any = db.prepare('SELECT * FROM media').get();
    expect(row.codec_status).toBe('remuxed');
    expect(row.playable_path).toBe(path.resolve(playable));
    expect(fs.existsSync(playable)).toBe(true);
    expect((await goodOps.probe(playable)).streams.some((s) => s.codec_type === 'video')).toBe(true);
    expect(tempLeftovers(dir)).toHaveLength(0);
  });

  it('never rebuilds or clobbers an existing valid playable copy', async () => {
    const dir = tmpDir();
    const source = writeSource(dir, 'Show - 08.mkv');
    const playable = path.join(dir, 'Show - 08.play.mp4');
    fs.writeFileSync(playable, 'GOOD-COPY');
    const db = createDb(':memory:');
    const id = Number(db.prepare(`
      INSERT INTO media (series, episode, file_path, playable_path, codec_status)
      VALUES ('Show', 8, ?, ?, 'remuxed')
    `).run(source, playable).lastInsertRowid);

    const ops = countingOps({ rejectBrokenContent: true });
    // 校验既有副本时按内容判定为有效（GOOD-COPY 不以 BROKEN 开头）
    const result = await scanLibrary(db, dir, ops);

    expect(result.importedIds).toEqual([]);
    expect(ops.calls.remux).toBe(0);
    expect(ops.calls.transcode).toBe(0);
    expect(fs.readFileSync(playable, 'utf8')).toBe('GOOD-COPY');
    const row: any = db.prepare('SELECT * FROM media WHERE id=?').get(id);
    expect(row.codec_status).toBe('remuxed');
    expect(row.playable_path).toBe(playable);
  });

  it('repairs a corrupt existing copy and returns the row to a playable state', async () => {
    const dir = tmpDir();
    const source = writeSource(dir, 'Show - 09.mkv');
    const playable = path.join(dir, 'Show - 09.play.mp4');
    fs.writeFileSync(playable, 'CORRUPT');
    const db = createDb(':memory:');
    const id = Number(db.prepare(`
      INSERT INTO media (series, episode, file_path, playable_path, codec_status)
      VALUES ('Show', 9, ?, ?, 'remuxed')
    `).run(source, playable).lastInsertRowid);

    const ops = countingOps({
      rejectBrokenContent: true,
    });
    // 既有最终副本内容为 CORRUPT（不以 BROKEN 开头），需要让 probe 对它单独失败
    const originalProbe = ops.probe.bind(ops);
    ops.probe = async (file) => {
      if (path.resolve(file) === path.resolve(playable) && fs.readFileSync(file, 'utf8') === 'CORRUPT') {
        throw new Error('corrupt existing copy');
      }
      return originalProbe(file);
    };

    const result = await scanLibrary(db, dir, ops);
    expect(result.importedIds).toEqual([id]);
    expect(fs.readFileSync(playable, 'utf8')).toBe('mp4-remux-ok');
    const row: any = db.prepare('SELECT * FROM media WHERE id=?').get(id);
    expect(row.codec_status).toBe('remuxed');
    expect(tempLeftovers(dir)).toHaveLength(0);
  });

  it('sweeps stale temp outputs left by a crashed earlier run and ignores them as sources', async () => {
    const dir = tmpDir();
    writeSource(dir, 'Show - 18.mkv');
    const staleTemp = path.join(dir, 'Show - 18.play.tmp-99999-1.mp4');
    fs.writeFileSync(staleTemp, 'half-written-temp');
    const db = createDb(':memory:');
    const ops = countingOps();

    const result = await scanLibrary(db, dir, ops);

    expect(result.importedIds).toHaveLength(1);
    expect(fs.existsSync(staleTemp)).toBe(false);
    expect(ops.calls.remux).toBe(1); // 只处理真正的 mkv，不把 temp 当源
    const row: any = db.prepare('SELECT * FROM media').get();
    expect(row.file_path).toBe(path.join(dir, 'Show - 18.mkv'));
    expect(fs.existsSync(row.playable_path)).toBe(true);
    expect(tempLeftovers(dir)).toHaveLength(0);
  });
});

describe('A4: watcher stop releases all scheduling and rejects later callbacks', () => {
  it('clears timers, closes the watcher and ignores late events after stop', async () => {
    vi.useFakeTimers();
    try {
      const dir = tmpDir();
      writeSource(dir, 'Show - 10.mp4');
      const db = createDb(':memory:');
      const scan = vi.fn(async (paths: string[]): Promise<ScanResult> => {
        for (const filePath of paths) {
          db.prepare(`INSERT INTO media (series, file_path, playable_path, codec_status) VALUES ('Show', ?, ?, 'direct')`)
            .run(filePath, filePath);
        }
        return { importedIds: paths.map((_, i) => i + 1), failedFiles: [], unstableFiles: [] };
      });
      const fsWatcher = Object.assign(new EventEmitter(), { close: vi.fn() });
      let watchCallback: ((event: string, name?: string) => void) | undefined;
      let currentNow = 0;
      const watcher = createMediaDirectoryWatcher({
        db,
        mediaDir: dir,
        stableMs: 15_000,
        now: () => currentNow,
        scan,
        watchFactory: vi.fn((_dir, cb) => { watchCallback = cb; return fsWatcher as unknown as fs.FSWatcher; }),
      });

      await watcher.start();
      expect(scan).not.toHaveBeenCalled();
      currentNow = 15_000;
      await watcher.reconcileNow();
      expect(scan).toHaveBeenCalledTimes(1);

      watcher.stop();
      expect(fsWatcher.close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      // 停止后到达的 watch 回调 / 轮询 / 手动对账都不得再启动扫描
      watchCallback?.('change', 'Show - 10.mp4');
      fsWatcher.emit('change', 'rename', 'Show - 10.mp4');
      await vi.advanceTimersByTimeAsync(120_000);
      await watcher.reconcileNow();
      expect(scan).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start another reconciliation round when stop races an in-flight scan', async () => {
    const dir = tmpDir();
    writeSource(dir, 'Show - 11.mp4');
    const db = createDb(':memory:');
    let resolveScan: (r: ScanResult) => void = () => {};
    const scan = vi.fn(() => new Promise<ScanResult>((resolve) => { resolveScan = resolve; }));
    let now = 0;
    const watcher = createMediaDirectoryWatcher({ db, mediaDir: dir, stableMs: 15_000, now: () => now, scan });

    await watcher.reconcileNow(); // 首轮采样
    now = 15_000;
    const inFlight = watcher.reconcileNow();
    expect(scan).toHaveBeenCalledTimes(1);

    watcher.stop();
    resolveScan({ importedIds: [], failedFiles: [], unstableFiles: [] });
    await inFlight;
    await watcher.reconcileNow();

    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('does not create a watcher or interval when stop runs during initial startup reconciliation', async () => {
    const dir = tmpDir();
    writeSource(dir, 'Show - 12.mp4');
    const db = createDb(':memory:');
    const fsWatcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    const watchFactory = vi.fn(() => fsWatcher as unknown as fs.FSWatcher);
    const watcher = createMediaDirectoryWatcher({
      db,
      mediaDir: dir,
      now: () => 0,
      scan: vi.fn(async () => ({ importedIds: [], failedFiles: [], unstableFiles: [] })),
      watchFactory,
    });

    const startPromise = watcher.start();
    watcher.stop();
    await startPromise;

    // stop 抢在首轮启动对账期间：start 的停止守卫必须跳过 watchFactory 与定时器创建
    expect(watchFactory).not.toHaveBeenCalled();
    expect(fsWatcher.close).not.toHaveBeenCalled();
  });
});

describe('A5: batch processing caps external job concurrency', () => {
  it('keeps simultaneous remux jobs at or below the configured limit for a batch', async () => {
    const dir = tmpDir();
    const files = Array.from({ length: 8 }, (_, i) => writeSource(dir, `Show - ${String(i + 1).padStart(2, '0')}.mkv`));
    const db = createDb(':memory:');
    const ops = countingOps({ delayMs: 20 });
    const scanner = createMediaScanner({ db, mediaDir: dir, ops, concurrency: 2, stableWaitMs: 0 });

    const result = await scanner.scanFiles(files);

    expect(result.failedFiles).toEqual([]);
    expect(result.importedIds).toHaveLength(8);
    expect(mediaCount(db)).toBe(8);
    expect(ops.maxRemuxActive).toBeLessThanOrEqual(2);
    expect(ops.calls.remux).toBe(8);
    for (const row of db.prepare('SELECT playable_path FROM media').all() as { playable_path: string }[]) {
      expect(fs.existsSync(row.playable_path)).toBe(true);
    }
    expect(tempLeftovers(dir)).toHaveLength(0);
  });

  it('uses a bounded default concurrency through the functional scanLibrary entry', async () => {
    const dir = tmpDir();
    for (let i = 0; i < 6; i += 1) writeSource(dir, `Batch - ${String(i + 1).padStart(2, '0')}.mkv`);
    const db = createDb(':memory:');
    const ops = countingOps({ delayMs: 15 });

    const result = await scanLibrary(db, dir, ops);

    expect(result.importedIds).toHaveLength(6);
    expect(ops.maxRemuxActive).toBeLessThanOrEqual(2);
    expect(mediaCount(db)).toBe(6);
  });
});

describe('A6: subtitle extraction failure does not block ingestion or playback', () => {
  it('imports the episode with a valid playable copy and no subtitle row or partial file', async () => {
    const dir = tmpDir();
    const file = writeSource(dir, 'Show - 13.mkv');
    const partialSub = path.join(dir, 'Show - 13.extracted.ass');
    const db = createDb(':memory:');
    const ops = countingOps({
      withSubtitleStream: true,
      extractSub: vi.fn(async (_i, _s, out) => {
        fs.writeFileSync(out, 'half-written subtitle');
        throw new Error('subtitle extraction failed');
      }),
    });

    const result = await scanLibrary(db, dir, ops);

    expect(result.failedFiles).toEqual([]);
    expect(result.importedIds).toHaveLength(1);
    expect(mediaCount(db)).toBe(1);
    const row: any = db.prepare('SELECT * FROM media').get();
    expect(row.codec_status).toBe('remuxed');
    expect(fs.existsSync(row.playable_path)).toBe(true);
    expect((await ops.probe(row.playable_path)).streams.some((s) => s.codec_type === 'video')).toBe(true);
    expect(db.prepare('SELECT COUNT(*) c FROM subtitle_file').get()).toEqual({ c: 0 });
    expect(fs.existsSync(partialSub)).toBe(false);
    expect(tempLeftovers(dir)).toHaveLength(0);
  });
});

describe('watcher + shared scanner integration', () => {
  it('produces exactly one record and copy, and a later concurrent reconcile+scan adds nothing', async () => {
    const dir = tmpDir();
    const source = writeSource(dir, 'Show - 30.mkv');
    const db = createDb(':memory:');
    const ops = countingOps({ delayMs: 10 });
    const scanner = createMediaScanner({ db, mediaDir: dir, ops, stableWaitMs: 0 });
    let now = 0;
    const watcher = createMediaDirectoryWatcher({
      db,
      mediaDir: dir,
      stableMs: 15_000,
      now: () => now,
      scan: (paths) => scanner.scanFiles(paths),
    });

    await watcher.reconcileNow();
    now = 15_000;
    await watcher.reconcileNow();

    expect(mediaCount(db)).toBe(1);
    const row: any = db.prepare('SELECT * FROM media').get();
    expect(row.file_path).toBe(path.resolve(source));
    expect(row.codec_status).toBe('remuxed');
    expect(fs.existsSync(row.playable_path)).toBe(true);
    expect(tempLeftovers(dir)).toHaveLength(0);

    now = 30_000;
    await Promise.all([watcher.reconcileNow(), scanner.scanLibrary()]);

    expect(mediaCount(db)).toBe(1);
    expect(ops.calls.remux).toBe(1);
    expect(tempLeftovers(dir)).toHaveLength(0);
    watcher.stop();
  });
});
