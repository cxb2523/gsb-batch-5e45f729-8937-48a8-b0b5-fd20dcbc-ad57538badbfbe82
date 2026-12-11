import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMediaProcessor, type FileOutcome } from '../src/modules/media/processing.js';

function tmpFile(name = 'Show - 01.mkv', body = 'video'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-processor-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

function imported(file: string, mediaId = 1): FileOutcome {
  return { kind: 'imported', file, mediaId };
}

describe('createMediaProcessor', () => {
  it('coalesces concurrent triggers for the same file into one handler run and shares the result', async () => {
    const file = tmpFile();
    let active = 0;
    let maxActive = 0;
    const handler = vi.fn(async (candidate: string): Promise<FileOutcome> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return imported(candidate);
    });
    const processor = createMediaProcessor({ handler, stableWaitMs: 0 });

    const [a, b, c] = await Promise.all([
      processor.process(file),
      processor.process(file),
      processor.process(file),
    ]);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(maxActive).toBe(1);
    expect(a).toEqual(imported(file));
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('re-judges the file with a new handler run after the in-flight job settles', async () => {
    const file = tmpFile();
    const order: string[] = [];
    let runs = 0;
    const handler = vi.fn(async (candidate: string): Promise<FileOutcome> => {
      runs += 1;
      order.push(`start-${runs}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push(`end-${runs}`);
      return { kind: 'imported', file: candidate, mediaId: runs };
    });
    const processor = createMediaProcessor({ handler, stableWaitMs: 0 });

    const first = processor.process(file);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = processor.process(file); // 进行中 → 复用同一个 Promise
    expect(await second).toBe(await first);
    expect(handler).toHaveBeenCalledTimes(1);

    const third = await processor.process(file); // 已结束 → 重新判断并再跑一次
    expect(third.kind).toBe('imported');
    if (third.kind === 'imported') expect(third.mediaId).toBe(2);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });

  it('limits concurrent handler jobs for many distinct files', async () => {
    const files = Array.from({ length: 7 }, (_, i) => tmpFile(`Show - ${String(i + 1).padStart(2, '0')}.mkv`));
    let active = 0;
    let maxActive = 0;
    const handler = vi.fn(async (candidate: string): Promise<FileOutcome> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return imported(candidate);
    });
    const processor = createMediaProcessor({ handler, concurrency: 2, stableWaitMs: 0 });

    const results = await Promise.all(files.map((file) => processor.process(file)));

    expect(maxActive).toBeLessThanOrEqual(2);
    expect(handler).toHaveBeenCalledTimes(7);
    expect(results.every((r) => r.kind === 'imported')).toBe(true);
  });

  it('waits for size and mtime stability before processing a growing file', async () => {
    const file = tmpFile('Show - 02.mkv', 'a');
    const handler = vi.fn(async (candidate: string): Promise<FileOutcome> => imported(candidate));
    const sleeps: number[] = [];
    let growing = true;
    let call = 0;
    const processor = createMediaProcessor({
      handler,
      stableWaitMs: 50,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
      stat: async (candidate) => {
        call += 1;
        if (growing) return { isFile: () => true, size: call, mtimeMs: call } as fs.Stats;
        return { isFile: () => true, size: 42, mtimeMs: 100 } as fs.Stats;
      },
    });

    const outcome = await processor.process(file);
    expect(outcome).toEqual({ kind: 'unstable', file: path.resolve(file) });
    expect(handler).not.toHaveBeenCalled();
    expect(sleeps).toContain(50);

    growing = false;
    const retried = await processor.process(file);
    expect(retried).toEqual(imported(path.resolve(file)));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('treats a file that disappears while waiting as unstable without invoking the handler', async () => {
    const file = tmpFile('Show - 03.mkv');
    const handler = vi.fn(async (candidate: string): Promise<FileOutcome> => imported(candidate));
    const processor = createMediaProcessor({
      handler,
      stableWaitMs: 10,
      sleep: () => Promise.resolve(),
      stat: async () => { throw new Error('ENOENT'); },
    });

    expect(await processor.process(file)).toEqual({ kind: 'unstable', file: path.resolve(file) });
    expect(handler).not.toHaveBeenCalled();
  });

  it('coalesces through a shared in-flight registry across processor instances', async () => {
    const file = tmpFile();
    const jobs = new Map<string, Promise<FileOutcome>>();
    let handlerCalls = 0;
    const make = () => createMediaProcessor({
      jobs,
      stableWaitMs: 0,
      handler: vi.fn(async (candidate: string): Promise<FileOutcome> => {
        handlerCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return imported(candidate, 7);
      }),
    });
    const a = make();
    const b = make();

    const [ra, rb] = await Promise.all([a.process(file), b.process(file)]);
    expect(handlerCalls).toBe(1);
    expect(ra).toEqual(imported(path.resolve(file), 7));
    expect(rb).toBe(ra);
  });

  it('isolates processors that do not share a registry', async () => {
    const file = tmpFile();
    const handlerA = vi.fn(async (candidate: string): Promise<FileOutcome> => imported(candidate, 1));
    const handlerB = vi.fn(async (candidate: string): Promise<FileOutcome> => imported(candidate, 2));
    const a = createMediaProcessor({ handler: handlerA, concurrency: 1, stableWaitMs: 0 });
    const b = createMediaProcessor({ handler: handlerB, concurrency: 1, stableWaitMs: 0 });

    await Promise.all([a.process(file), b.process(file)]);
    expect(handlerA).toHaveBeenCalledTimes(1);
    expect(handlerB).toHaveBeenCalledTimes(1);
  });
});
