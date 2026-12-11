import test from 'node:test';import assert from 'node:assert/strict';import childProcess from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';import {PassThrough} from 'node:stream';import {EventEmitter} from 'node:events';
import {mkdtemp,mkdir,rm,readFile,writeFile,readdir,stat,copyFile} from 'node:fs/promises';import fsPromises from 'node:fs/promises';
import {tmpdir} from 'node:os';import path from 'node:path';
import {CacheManager} from '../src/main/cache-manager';import {MediaCache} from '../src/main/media';

const ids=['7695386527160863769','7695386527160863770'];
const series=(id:string)=>({id,title:'迁移作品'+id,cover:'',description:'',total:2,episodes:[{id:id+'01',order:1},{id:id+'02',order:2}]});

async function managerFixture(t:any){
 const dir=await mkdtemp(path.join(tmpdir(),'manju-migrate-'));
 // A real MediaCache over fake media keeps the manager/media mutual exclusion realistic.
 const spawnMock=t.mock.method(childProcess,'spawn',(_exe:string,args:readonly string[])=>{
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});
  queueMicrotask(async()=>{await writeFile(args.at(-1)!,Buffer.from('prepared-video'));child.stdout.write('out_time_us=1000000\n');child.emit('close',0)});return child;
 });
 const fetchMock=t.mock.method(globalThis,'fetch',async()=>new Response(Buffer.from('source')));
 syncBuiltinESMExports();
 const media=new MediaCache(path.join(dir,'media-cache'),'fake-ffmpeg',async id=>({episodeId:id,duration:1,definition:'540p',codec:'h264',encrypted:false,url:`https://example.com/${id}`,size:6}),{freeBytes:async()=>5*1024**3});
 await media.init();
 const manager=new CacheManager(dir,media);await manager.init();
 t.after(async()=>{spawnMock.mock.restore();fetchMock.mock.restore();syncBuiltinESMExports();await media.close();await rm(dir,{recursive:true,force:true})});
 return {dir,media,manager,target:()=>path.join(dir,'HongguoManjuCache')};
}

const settings=(f:any)=>readFile(path.join(f.dir,'cache-settings.json'),'utf8');

test('迁移进行中，新播放准备、缓存删除和再次迁移被明确拒绝，完成后立即恢复',async t=>{
 const f=await managerFixture(t);const target=f.target();
 await f.manager.add(series(ids[0]));
 // Hold the migration between cancellation and commit by making the target temporarily unreadable? Instead
 // start the migration and immediately issue the competing operations while it is still pending.
 const migration=f.manager.migrate(target);
 await assert.rejects(f.media.prepare(ids[1]),{code:'CACHE_MOVING'});
 await assert.rejects(f.manager.action(ids[0],'delete'),{code:'CACHE_BUSY'});
 await assert.rejects(f.manager.action(ids[0],'pause'),{code:'CACHE_BUSY'});
 await assert.rejects(f.manager.migrate(path.join(f.dir,'second','HongguoManjuCache')),{code:'CACHE_BUSY'});
 await assert.rejects(f.manager.setConcurrency(2),{code:'CACHE_BUSY'});
 const during=await f.manager.snapshot();assert.equal(during.migrating,true);
 await migration;
 assert.equal((await f.manager.snapshot()).migrating,false);
 const prepared=await f.media.prepare(ids[1]);assert.equal(prepared.episodeId,ids[1]);
 assert.equal(JSON.parse(await settings(f)).directory,target);
 // A completed migration must leave cached media readable from the new directory and the old copy intact.
 const response=await f.media.response(prepared.url,null);assert.equal(response.status,200);
 assert.ok((await readdir(path.join(f.dir,'media-cache'))).some(name=>name.endsWith('.mp4')));
 // A later write lands only in the new directory; the old directory gains no files after the switch.
 const oldBefore=new Set(await readdir(path.join(f.dir,'media-cache')));
 await f.media.prepare(ids[0]);
 const oldAfter=new Set(await readdir(path.join(f.dir,'media-cache')));
 assert.deepEqual(oldAfter,oldBefore);
});

test('迁移提交失败时设置不指向新目录，失败后操作立即恢复，目标不留下半成品',async t=>{
 const f=await managerFixture(t);await f.manager.add(series(ids[0]));
 await f.media.prepare(ids[0]);
 const before=JSON.parse(await settings(f));
 // Make the settings write fail so commit() throws after the copies finished.
 await mkdir(path.join(f.dir,'cache-settings.json.tmp'));
 const target=f.target();
 await assert.rejects(f.manager.migrate(target),(error:any)=>error instanceof Error&&['CACHE_MOVE','CACHE_SETTINGS'].includes((error as any).code));
 assert.deepEqual(JSON.parse(await settings(f)),before);
 assert.equal(f.media.location,path.join(f.dir,'media-cache'));
 // Copies from the aborted attempt are gone and the old files are untouched.
 assert.deepEqual(await readdir(target),[]);
 assert.ok((await readdir(path.join(f.dir,'media-cache'))).some(name=>name.endsWith('.mp4')));
 await rm(path.join(f.dir,'cache-settings.json.tmp'),{recursive:true});
 const playback=await f.media.prepare(ids[0]);assert.equal(playback.episodeId,ids[0]);
 assert.equal((await f.manager.action(ids[0],'pause')).migrating,false);
});

test('被中断的迁移在重试时可识别并清理自己的目标目录，用户文件不会被删除',async t=>{
 const f=await managerFixture(t);
 const media=f.media;const playback=await media.prepare(ids[0]);
 const source=media.location,target=f.target();
 const key=(await readdir(source)).find(name=>name.endsWith('.mp4'))!.replace('.mp4','');
 // Simulate a crash mid-copy: manifest present with the intended files plus a partial copy.
 await mkdir(target,{recursive:true});
 await writeFile(path.join(target,'.migration-manifest.json'),JSON.stringify({version:1,files:[key+'.mp4',key+'.json']}));
 await copyFile(path.join(source,key+'.mp4'),path.join(target,key+'.mp4'));
 await media.relocate(target,async()=>{});
 assert.equal(media.location,target);assert.equal((await media.response(playback.url,null)).status,200);
 assert.deepEqual(await readdir(target).then(names=>names.filter(name=>!name.endsWith('.mp4')&&!name.endsWith('.json'))),[]);
 // A folder with unrelated files is refused even when a manifest is present.
 const foreign=path.join(f.dir,'foreign','HongguoManjuCache');await mkdir(foreign,{recursive:true});
 await writeFile(path.join(foreign,'notes.txt'),'mine');
 await writeFile(path.join(foreign,'.migration-manifest.json'),JSON.stringify({version:1,files:['a.mp4']}));
 await assert.rejects(media.relocate(foreign,async()=>{}),{code:'CACHE_PATH'});
 assert.equal(await readFile(path.join(foreign,'notes.txt'),'utf8'),'mine');
});

test('迁移途中取消完整保留旧目录断点，新目录无半成品，重启后缓存列表与文件一致',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'manju-migrate-cancel-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const source=path.join(dir,'old'),target=path.join(dir,'HongguoManjuCache');
 // One completed entry plus one resumable partial checkpoint in the source.
 const key='c'.repeat(32),partial='d'.repeat(32)+'.partial';
 await mkdir(source,{recursive:true});
 await writeFile(path.join(source,key+'.mp4'),Buffer.alloc(64*1024,1));
 await writeFile(path.join(source,key+'.json'),JSON.stringify({key,episodeId:ids[0],duration:1,definition:'540p',touched:Date.now(),policy:'highest-resolution-crf20-v1'}));
 await writeFile(path.join(source,partial+'.mp4'),Buffer.alloc(32*1024,2));
 await writeFile(path.join(source,partial+'.json'),JSON.stringify({version:1,size:900000,fingerprint:'f',bytes:32*1024,etag:'"e"'}));
 const media=new MediaCache(source,'unused',async id=>({episodeId:id,duration:1,definition:'540p',codec:'h264',encrypted:false,url:'https://example.com/'+id,size:6}));
 await media.init();
 const originalCopy=fsPromises.copyFile;let started!:()=>void,release!:()=>void;const begun=new Promise<void>(resolve=>{started=resolve});const hold=new Promise<void>(resolve=>{release=resolve});
 const copyMock=t.mock.method(fsPromises,'copyFile',async(...args:any[])=>{started();await hold;return (originalCopy as any)(...args)});
 syncBuiltinESMExports();
 try{
  const migration=media.relocate(target,async()=>{});
  await begun;
  // Cancelling while the first copy is still in flight must abort, not commit.
  await media.close();
  release();
  await assert.rejects(migration,{code:'CANCELLED'});
 }finally{copyMock.mock.restore();syncBuiltinESMExports()}
 // Source keeps both the completed file and the resumable partial checkpoint.
 assert.ok((await readdir(source)).includes(key+'.mp4'));
 assert.ok((await readdir(source)).includes(partial+'.mp4'));
 assert.ok((await readdir(source)).includes(partial+'.json'));
 // The target carries no half-written files or manifest from the aborted run.
 assert.deepEqual(await readdir(target),[]);
 // A fresh start reads the same directory and lists exactly what is on disk.
 const reopened=new MediaCache(source,'unused',async id=>({episodeId:id,duration:1,definition:'540p',codec:'h264',encrypted:false,url:'https://example.com/'+id,size:6}));
 await reopened.init();
 assert.equal(reopened.usedBytes,64*1024+32*1024);
 // Completed entries and resumable checkpoints (both .partial.mp4 and .partial.json) survive.
 assert.equal((await readdir(source)).filter(name=>name===key+'.mp4'||name===key+'.json').length,2);
 assert.equal((await readdir(source)).filter(name=>name===partial+'.mp4'||name===partial+'.json').length,2);
 await reopened.close();
});

test('迁移复制与校验全程流式读取单个文件，不把整份缓存读入内存',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'manju-migrate-stream-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const source=path.join(dir,'old');
 // Seed one cache entry before init so it is registered as a real cached file.
 const key='b'.repeat(32),bytes=Buffer.alloc(4*1024*1024,7);
 await mkdir(source,{recursive:true});
 await writeFile(path.join(source,key+'.mp4'),bytes);
 await writeFile(path.join(source,key+'.json'),JSON.stringify({key,episodeId:ids[0],duration:1,definition:'540p',touched:Date.now(),policy:'highest-resolution-crf20-v1'}));
 const media=new MediaCache(source,'unused',async id=>({episodeId:id,duration:1,definition:'540p',codec:'h264',encrypted:false,url:'https://example.com/'+id,size:6}));
 await media.init();
 assert.equal(media.usedBytes,bytes.length);
 // Only whole-file reads are forbidden; the streaming helper uses createReadStream.
 const originalReadFile=fsPromises.readFile;
 const readMock=t.mock.method(fsPromises,'readFile',async(file:any,...rest:any[])=>{
  if(String(file).endsWith('.mp4'))throw Error('whole-file read is not allowed');
  return (originalReadFile as any)(file,...rest);
 });
 syncBuiltinESMExports();
 try{
  const target=path.join(dir,'moved');
  await media.relocate(target,async()=>{});
  assert.equal(media.location,target);
  assert.equal((await stat(path.join(target,key+'.mp4'))).size,bytes.length);
 }finally{readMock.mock.restore();syncBuiltinESMExports()}
});
