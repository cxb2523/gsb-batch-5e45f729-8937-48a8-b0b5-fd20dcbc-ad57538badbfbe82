import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../../db.js';
import { parseFilename } from './filename.js';
import { createMediaProcessor, type FileOutcome } from './processing.js';
import {
  decidePlayability, buildRemuxArgs, buildTranscodeArgs, buildExtractSubArgs, pickSubtitleStream,
  probeFile, runFfmpeg, type ProbeResult,
} from './ffmpeg.js';

export interface FfmpegOps {
  probe(file: string): Promise<ProbeResult>;
  remux(input: string, output: string): Promise<void>;
  transcode(input: string, output: string): Promise<void>;
  extractSub(input: string, streamIndex: number, output: string): Promise<void>;
}

export const realOps: FfmpegOps = {
  probe: probeFile,
  remux: (i, o) => runFfmpeg(buildRemuxArgs(i, o)),
  transcode: (i, o) => runFfmpeg(buildTranscodeArgs(i, o)),
  extractSub: (i, s, o) => runFfmpeg(buildExtractSubArgs(i, s, o)),
};

const VIDEO_EXT = new Set(['.mkv', '.mp4']);
const SUB_EXT = new Set(['.srt', '.ass']);
// 播放副本临时文件名标记：Show - 01.play.tmp-<pid>-<seq>.mp4
const TEMP_MARKER = '.tmp-';

async function assertPlayableVideo(file: string, ops: FfmpegOps): Promise<void> {
  const probe = await ops.probe(file);
  if (!probe.streams.some((stream) => stream.codec_type === 'video')) {
    throw new Error('Playback copy has no video stream');
  }
}

export interface ScanResult {
  importedIds: number[];
  failedFiles: string[];
  // 仍在写入或已消失、本次跳过的文件；不记失败，下一轮可重新判断
  unstableFiles?: string[];
}

let tempSeq = 0;

function tempPathFor(finalPath: string): string {
  tempSeq += 1;
  const ext = path.extname(finalPath);
  const stem = finalPath.slice(0, -ext.length);
  return `${stem}${TEMP_MARKER}${process.pid}-${tempSeq}${ext}`;
}

// 清理同一目标的遗留临时输出（上次进程崩溃 / 被杀留下的半成品），
// 避免同一源文件长期占用多份临时输出。
function cleanupStaleTemps(finalPath: string): void {
  const dir = path.dirname(finalPath);
  const ext = path.extname(finalPath);
  const prefix = `${path.basename(finalPath).slice(0, -ext.length)}${TEMP_MARKER}`;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith(prefix) && name.endsWith(ext)) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch { /* 删不掉就留给下一轮，绝不拿它当成品 */ }
    }
  }
}

export interface PlayableBuild {
  playablePath: string;
  status: 'remuxed' | 'transcoded';
}

// 播放副本的生成与校验作为一个整体（暂存 → 校验 → 原子提交 → 提交后复验）：
//  - 编码器永远先写独立临时文件，ffprobe 确认含视频轨后才 rename 到最终路径；
//  - remux 失败 / 校验不过时删除该临时文件，另起临时文件回退转码，不覆盖半成品；
//  - 提交后再复验一次最终路径：若提交物仍不可读（例如校验替身按最终路径判定失败），
//    删掉不合格的最终文件再走回退；两条路径都失败时抛错，临时文件由 finally 清掉，
//    最终路径不会留下被数据库指向的损坏副本。
//  - 调用方只在“已有副本复验失败 / 尚无记录”时才进入本函数；已有可用副本会在
//    handleFile 的复验闸口直接返回，因此绝不可能把好副本覆盖成损坏状态。
export async function buildPlayableCopy(
  source: string,
  finalPath: string,
  ops: FfmpegOps,
): Promise<PlayableBuild> {
  cleanupStaleTemps(finalPath);
  let status: 'remuxed' | 'transcoded' = 'remuxed';
  let tempFile = tempPathFor(finalPath);
  let committed = false;
  try {
    try {
      await ops.remux(source, tempFile);
      await assertPlayableVideo(tempFile, ops);
      fs.renameSync(tempFile, finalPath);
      committed = true;
      tempFile = '';
      await assertPlayableVideo(finalPath, ops);
    } catch {
      // remux 生成 / 暂存校验 / 提交后复验任一环节失败：清理本次产物并回退转码
      if (tempFile) fs.rmSync(tempFile, { force: true });
      if (committed) {
        // 已把不合格的 remux 提交到最终路径：移除它，避免损坏文件残留在成品位置
        fs.rmSync(finalPath, { force: true });
        committed = false;
      }
      tempFile = tempPathFor(finalPath);
      status = 'transcoded';
      try {
        await ops.transcode(source, tempFile);
        await assertPlayableVideo(tempFile, ops);
        fs.renameSync(tempFile, finalPath);
        tempFile = '';
        await assertPlayableVideo(finalPath, ops);
      } catch (fallbackError) {
        // 回退转码的产物同样不合格：清掉临时文件与可能已提交的坏成品后再抛出，
        // 由 handleFile 把记录置为 transcode_needed（旧行）或不写记录（新文件）
        if (tempFile) fs.rmSync(tempFile, { force: true });
        fs.rmSync(finalPath, { force: true });
        throw fallbackError;
      }
    }
    return { playablePath: finalPath, status };
  } finally {
    if (tempFile) fs.rmSync(tempFile, { force: true });
  }
}

function findExternalSub(dir: string, videoBase: string): string | null {
  const entries = fs.readdirSync(dir);
  for (const e of entries) {
    const ext = path.extname(e).toLowerCase();
    if (!SUB_EXT.has(ext)) continue;
    // "Show - 02.ja.srt" は "Show - 02" にマッチ
    const subBase = e.slice(0, -ext.length).replace(/\.(ja|jpn|jp)$/i, '');
    if (subBase === videoBase) return path.join(dir, e);
  }
  return null;
}

export function listSourceVideos(mediaDir: string): string[] {
  const files: string[] = [];
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (
        entry.isFile()
        && VIDEO_EXT.has(path.extname(entry.name).toLowerCase())
        && !entry.name.toLowerCase().endsWith('.play.mp4')
        && !entry.name.includes(TEMP_MARKER)
      ) {
        files.push(full);
      }
    }
  };

  fs.mkdirSync(mediaDir, { recursive: true });
  visit(mediaDir);
  return files;
}

// 既存の media 行を最新の parseFilename で解析し直し、変わった行だけ series/episode を更新する。
// 解析器を改善したとき、再スキャンで古いゴミ作品名（jimaku 検索が失敗する原因）を直すため。
export function reparseExistingMedia(db: Db): number {
  const rows = db.prepare('SELECT id, file_path, series, episode FROM media').all() as
    { id: number; file_path: string; series: string; episode: number | null }[];
  const update = db.prepare('UPDATE media SET series=?, episode=? WHERE id=?');
  let changed = 0;
  const apply = db.transaction(() => {
    for (const row of rows) {
      const { series, episode } = parseFilename(path.basename(row.file_path));
      if (series !== row.series || episode !== row.episode) {
        update.run(series, episode, row.id);
        changed++;
      }
    }
  });
  apply();
  return changed;
}

// 进程级共享的在飞任务表：无论调用方是共享 scanner（路由 + watcher）还是旧的
// scanFiles / scanLibrary 函数式入口，同一绝对路径的并发触发都合并为同一个任务。
const sharedFileJobs = new Map<string, Promise<FileOutcome>>();

export interface MediaScannerOptions {
  db: Db;
  mediaDir: string;
  ops?: FfmpegOps;
  platform?: NodeJS.Platform;
  // 同时允许运行的文件处理 / 外部进程任务上限
  concurrency?: number;
  // 处理前的二次 stat 稳定窗口；0 关闭（watcher 已有 15 秒窗口，函数式旧入口保持 0）
  stableWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  stat?: (file: string) => Promise<fs.Stats>;
}

export interface MediaScanner {
  scanFiles(filePaths: string[]): Promise<ScanResult>;
  scanLibrary(): Promise<ScanResult>;
}

export function createMediaScanner(opts: MediaScannerOptions): MediaScanner {
  const {
    db,
    mediaDir,
    ops = realOps,
    platform = process.platform,
    concurrency,
    stableWaitMs = 0,
    sleep,
    stat,
  } = opts;
  const root = path.resolve(mediaDir);

  // 字幕失败是隔离的：抽取失败只清理半成品字幕文件并跳过字幕登记，
  // 不影响该集 media 记录与播放副本，该集仍可正常播放。
  async function attachSubtitles(
    mediaId: number,
    full: string,
    file: string,
    ext: string,
    probe: ProbeResult,
  ): Promise<void> {
    const videoBase = file.slice(0, -ext.length);
    const external = findExternalSub(path.dirname(full), videoBase);
    if (external) {
      const fmt = path.extname(external).slice(1).toLowerCase();
      db.prepare(`INSERT INTO subtitle_file (media_id, file_path, format) VALUES (?,?,?)`).run(mediaId, external, fmt);
      return;
    }
    const stream = pickSubtitleStream(probe);
    if (!stream) return;
    const fmt = stream.codec === 'subrip' || stream.codec === 'srt' ? 'srt' : 'ass';
    const out = full.replace(/\.[^.]+$/, '') + `.extracted.${fmt}`;
    try {
      await ops.extractSub(full, stream.index, out);
      db.prepare(`INSERT INTO subtitle_file (media_id, file_path, format) VALUES (?,?,?)`).run(mediaId, out, fmt);
    } catch {
      try {
        fs.rmSync(out, { force: true });
      } catch { /* 清理失败也不阻断入库 */ }
    }
  }

  // 单个源文件的完整处理；同一时刻针对该文件只有一个调用（由 processor + 共享 jobs 保证）。
  async function handleFile(rawFile: string): Promise<FileOutcome> {
    const full = path.resolve(rawFile);
    const relative = path.relative(root, full);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return { kind: 'unchanged', file: full };
    }
    const file = path.basename(full);
    if (!VIDEO_EXT.has(path.extname(file).toLowerCase()) || file.endsWith('.play.mp4')) {
      return { kind: 'unchanged', file: full };
    }

    const existing = db.prepare('SELECT id, codec_status, playable_path FROM media WHERE file_path=?').get(full) as
      { id: number; codec_status: string; playable_path: string | null } | undefined;
    if (existing && existing.codec_status !== 'transcode_needed') {
      if (existing.codec_status !== 'remuxed' && existing.codec_status !== 'transcoded') {
        return { kind: 'unchanged', file: full };
      }
      try {
        if (!existing.playable_path) throw new Error('Playback copy is missing');
        await assertPlayableVideo(existing.playable_path, ops);
        // 已有可用副本且复验通过：不启动任何 ffmpeg 任务，不触碰副本文件
        return { kind: 'unchanged', file: full };
      } catch { /* 无效副本会在下面经临时文件 + 校验后重建 */ }
    }

    const ext = path.extname(file).toLowerCase();
    const { series, episode } = parseFilename(file);

    let probe: ProbeResult;
    try {
      probe = await ops.probe(full);
    } catch {
      // 探测失败不留记录（新文件）或保留原 transcode_needed 行（旧行），后续触发可重试
      return { kind: 'failed', file: full };
    }

    const playability = decidePlayability(probe, ext, platform);
    let playablePath: string | null = null;
    let status: string = playability === 'direct' ? 'direct' : playability;

    if (playability === 'direct') {
      playablePath = full;
    } else if (playability === 'remux') {
      const finalPath = full.replace(/\.[^.]+$/, '') + '.play.mp4';
      try {
        const built = await buildPlayableCopy(full, finalPath, ops);
        playablePath = built.playablePath;
        status = built.status;
      } catch {
        // 两条生成路径都失败或替换失败：不留下半成品，也不把任何路径写成可用副本
        playablePath = null;
        status = 'transcode_needed';
        if (existing) {
          db.prepare('UPDATE media SET playable_path=NULL, codec_status=? WHERE id=?')
            .run(status, existing.id);
        }
        return { kind: 'failed', file: full };
      }
    }

    if (existing) {
      if (status === 'transcode_needed') {
        db.prepare('UPDATE media SET playable_path=NULL, codec_status=? WHERE id=?')
          .run(status, existing.id);
        return { kind: 'unchanged', file: full };
      }
      db.prepare('UPDATE media SET playable_path=?, codec_status=? WHERE id=?')
        .run(playablePath, status, existing.id);
      return { kind: 'imported', file: full, mediaId: existing.id };
    }

    const info = db.prepare(`INSERT INTO media (series, episode, file_path, playable_path, codec_status) VALUES (?,?,?,?,?)`)
      .run(series, episode, full, playablePath, status);
    const mediaId = Number(info.lastInsertRowid);

    await attachSubtitles(mediaId, full, file, ext, probe);

    // 包括 Windows 上 HEVC 等主动判为不兼容的源：记录保留为 transcode_needed，
    // 列表里恰好一条；播放器路由因 playable_path 为空返回 404，等待后续转码兜底 / 换源。
    return { kind: 'imported', file: full, mediaId };
  }

  const processor = createMediaProcessor({
    handler: handleFile,
    concurrency,
    stableWaitMs,
    sleep,
    stat,
    jobs: sharedFileJobs,
  });

  async function scanFiles(filePaths: string[]): Promise<ScanResult> {
    reparseExistingMedia(db);
    const outcomes = await Promise.all(filePaths.map((candidate) => processor.process(candidate)));
    const importedIds: number[] = [];
    const failedFiles: string[] = [];
    const unstableFiles: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.kind === 'imported') importedIds.push(outcome.mediaId);
      else if (outcome.kind === 'failed') failedFiles.push(outcome.file);
      else if (outcome.kind === 'unstable') unstableFiles.push(outcome.file);
    }
    return { importedIds, failedFiles, unstableFiles };
  }

  return {
    scanFiles,
    scanLibrary: () => scanFiles(listSourceVideos(mediaDir)),
  };
}

// ---- 兼容旧签名的函数式入口（既有测试与外部调用方使用）----
// 每次调用构造独立 scanner，但共享模块级在飞表与临时命名空间，
// 因此连续 / 并发调用 scanLibrary 对同一源文件也只会执行一次处理。

export async function scanFiles(
  db: Db,
  mediaDir: string,
  filePaths: string[],
  ops: FfmpegOps = realOps,
  platform: NodeJS.Platform = process.platform,
): Promise<ScanResult> {
  return createMediaScanner({ db, mediaDir, ops, platform, stableWaitMs: 0 }).scanFiles(filePaths);
}

export async function scanLibrary(
  db: Db,
  mediaDir: string,
  ops: FfmpegOps = realOps,
  platform: NodeJS.Platform = process.platform,
): Promise<ScanResult> {
  return createMediaScanner({ db, mediaDir, ops, platform, stableWaitMs: 0 }).scanLibrary();
}
