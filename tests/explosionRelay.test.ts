import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {ExplosionSystem} from '../src/render/explosionSystem';
import {CombatEffects} from '../src/render/effects';

const camera=()=>{const c=new THREE.PerspectiveCamera();c.position.set(0,1.6,2);return c;};
const v=(x=0,y=0,z=0)=>new THREE.Vector3(x,y,z);
const light=(burst:THREE.Object3D)=>burst.getObjectByName('blast-light') as THREE.PointLight;
const sprites=(burst:THREE.Object3D,name:string)=>burst.children.filter(o=>o.name===name) as THREE.Sprite[];
function resources(root:THREE.Object3D){
 const result=new Set<THREE.EventDispatcher<any>>();
 root.traverse(o=>{
  if(o instanceof THREE.InstancedMesh)result.add(o);
  if(o instanceof THREE.Mesh&&!(o instanceof THREE.Sprite))result.add(o.geometry);
  if(o instanceof THREE.Mesh||o instanceof THREE.Sprite){
   for(const m of Array.isArray(o.material)?o.material:[o.material]){
    result.add(m);if((m as THREE.SpriteMaterial).map)result.add((m as THREE.SpriteMaterial).map!);
   }
  }
 });return result;
}
/** 记录阶段接力挤掉的每一次爆炸的年龄/阶段（evict 是内部策略入口，运行时可包一层）。 */
function spyEvictions(fx:ExplosionSystem){
 const events:{age:number;phase:string;kind:string}[]=[];
 const original=(fx as any).evict.bind(fx);
 (fx as any).evict=(b:any)=>{events.push({age:b.age,phase:b.age>=fx.options.duration?'residue':'impact',kind:b.bomb?'bomb':'grenade'});return original(b);};
 return events;
}

test('A1 阶段接力：强冲击中的最早爆炸不被挤掉，只有最早进入残烟的那次被接替',()=>{
 const fx=new ExplosionSystem(),c=camera(),evictions=spyEvictions(fx);
 fx.spawn(v(0,0,0));                 // G1 最早
 fx.update(.5,c);                     // G1 仍在强冲击（age .5 < duration 1）
 assert.equal(fx.diagnostics().residue,0);
 assert.equal(fx.diagnostics().impact,1);
 fx.spawn(v(5,0,0));                  // G2 占满第二个槽
 fx.spawn(v(10,0,0));                 // G3 无残烟可挤 -> 等待
 fx.spawn(v(15,0,0));                 // G4 继续等待
 let d=fx.diagnostics();
 assert.equal(d.active,2);assert.equal(d.pending,2);assert.equal(d.impact,2);
 assert.deepEqual(d.bursts.map(b=>b.x),[0,5]);
 fx.update(.4,c);                     // G1=.9 仍在冲击；本帧不发生接力
 assert.equal(evictions.length,0);
 assert.deepEqual(fx.diagnostics().bursts.map(b=>b.x),[0,5]);
 fx.update(.1,c);                     // G1 到达 age=1 进入残烟 -> FIFO 接入 G3 并挤掉 G1
 d=fx.diagnostics();
 assert.equal(d.pending,1);
 assert.deepEqual(d.bursts.map(b=>b.x),[5,10]);
 assert.equal(evictions.length,1);
 assert.equal(evictions[0].phase,'residue');
 assert.ok(evictions[0].age>=fx.options.duration-1e-12);
 assert.equal(evictions[0].kind,'grenade');
 fx.update(.6,c);                     // G2 进入残烟 -> 接替为 G4
 d=fx.diagnostics();
 assert.equal(d.pending,0);
 assert.deepEqual(d.bursts.map(b=>b.x),[10,15]);
 assert.equal(evictions.length,2);
 assert.ok(evictions[1].phase==='residue'&&evictions[1].age>=fx.options.duration-1e-12);
 fx.dispose();
});

test('A1b 槽满且已有残烟时，新爆炸当场复用最早残烟槽，而不是等待',()=>{
 const fx=new ExplosionSystem(),c=camera();
 fx.spawn(v(0));fx.update(1,c);       // G1 恰好走到残烟边界
 fx.spawn(v(5));                      // G2 入第二槽
 const evictions=spyEvictions(fx);
 fx.spawn(v(10));                     // 当场挤掉最早的残烟 G1
 assert.deepEqual(fx.diagnostics().bursts.map(b=>b.x),[5,10]);
 assert.equal(evictions.length,1);
 assert.equal(evictions[0].phase,'residue');
 assert.ok(evictions[0].age>=fx.options.duration-1e-12);
 fx.dispose();
});

test('A2 混投手雷与炸弹：各自残烟/光照按自己的寿命独立推进，互不截断',()=>{
 const fx=new ExplosionSystem(),c=camera();
 fx.spawn(v(0,0,0),false,'bomb');     // 炸弹寿命 5.6s
 fx.spawn(v(4,0,0),false,'grenade');  // 手雷寿命 2.8s
 fx.update(3,c);                      // 手雷已自然结束，炸弹仍在残烟
 let d=fx.diagnostics();
 assert.equal(d.active,1);assert.equal(d.bombs,1);assert.equal(d.residue,1);assert.equal(d.lights,0);
 assert.equal(fx.root.children.length,1);
 const bombRoot=fx.root.children[0];
 assert.equal(light(bombRoot).intensity,0);
 const smoke=sprites(bombRoot,'blast-smoke');
 assert.equal(smoke.length,8);
 const first=smoke[0];
 assert.ok(smoke.some(s=>s.visible));
 const opacityAt3=first.material.opacity;
 assert.ok(opacityAt3>0&&opacityAt3<=.72);
 fx.update(2,c);                      // 炸弹 age=5，残烟继续淡出
 assert.equal(fx.diagnostics().active,1);
 assert.ok(first.material.opacity<opacityAt3,'bomb smoke keeps fading on its own clock');
 assert.ok(first.material.opacity>0);
 fx.update(1,c);                      // age=6 超过炸弹 5.6s 寿命 -> 独立结束
 assert.equal(fx.diagnostics().active,0);
 assert.equal(fx.root.children.length,0);
 fx.dispose();
});

test('A2b 混投时两类光照窗口按各自类型结束：手雷 .2s 关灯，炸弹 .3s 仍亮',()=>{
 const fx=new ExplosionSystem(),c=camera();
 fx.spawn(v(0,0,0),false,'bomb');
 fx.spawn(v(6,0,0),false,'grenade');
 fx.update(.21,c);
 const [bombRoot,grenadeRoot]=fx.root.children;
 assert.ok(light(bombRoot).intensity>0,'bomb light outlives the grenade light window');
 assert.equal(light(grenadeRoot).intensity,0);
 fx.dispose();
});

test('A3 连续快速投掷数十次：活动爆炸/灯光/粒子/队列始终不超过配置上限',()=>{
 for(const capacity of [2,1]){
  const fx=new ExplosionSystem({maxConcurrent:capacity}),c=camera();
  for(let i=0;i<48;i++){
   fx.spawn(v(i*.7,0,i%5),i%2===0,i%3===0?'grenade':'bomb');
   fx.update(1/60,c);
   const d=fx.diagnostics();
   assert.ok(d.active<=capacity,`active ${d.active}>${capacity}`);
   assert.ok(d.lights<=capacity);
   assert.ok(d.particles<=capacity*38);
   assert.ok(d.pending<=16);
   fx.root.traverse(o=>{
    assert.ok([...o.position.toArray(),...o.scale.toArray(),...o.quaternion.toArray()].every(Number.isFinite));
    if(o instanceof THREE.Sprite)assert.ok(o.material.opacity>=0&&o.material.opacity<=1);
   });
  }
  // 推进到队列与活动爆炸全部清空（等待超时会丢弃旧请求，接力/到期会回收槽位）。
  for(let i=0;i<3600&&(fx.diagnostics().active>0||fx.diagnostics().pending>0);i++)fx.update(1/60,c);
  const d=fx.diagnostics();
  assert.equal(d.active,0);assert.equal(d.pending,0);assert.equal(d.lights,0);
  assert.equal(fx.root.children.length,0);
  fx.dispose();
 }
});

test('A4 多爆炸叠加的镜头震动任意时刻不超过配置上限，残烟阶段严格为零',()=>{
 const fx=new ExplosionSystem({shakeStrength:.14}),c=camera(),out=new THREE.Vector3();
 c.position.set(0,1.6,2);
 fx.spawn(v(0,0,0),false,'bomb');
 fx.spawn(v(.3,0,.3),false,'bomb');
 let maxLength=0,seenShake=false;
 for(let i=0;i<120;i++){
  fx.update(1/60,c);
  const length=fx.getShakeOffset(c,out).length();
  maxLength=Math.max(maxLength,length);
  if(i<30)seenShake=seenShake||length>0;
  assert.ok(length<=fx.options.shakeStrength+1e-12);
 }
 assert.ok(seenShake,'early impact frames produce shake');
 assert.ok(maxLength>0&&maxLength<=.14+1e-12);
 const d=fx.diagnostics();
 assert.equal(d.active,2);assert.equal(d.residue,2,'after 2s both bombs are in residue');
 assert.equal(fx.getShakeOffset(c,out).length(),0,'residue phase produces no shake');
 const silent=new ExplosionSystem({shakeStrength:0});
 silent.spawn(v(0));silent.update(.04,c);
 assert.equal(silent.getShakeOffset(c,new THREE.Vector3()).length(),0);
 silent.dispose();fx.dispose();
});

test('A5 被挤掉或自然结束的爆炸交还资源：数十次连投后资源集合不变且可完整复用/释放一次',()=>{
 const fx=new ExplosionSystem(),c=camera();
 fx.spawn(v(0,0,0));fx.spawn(v(2,0,0));
 const owned=resources(fx.root);
 const disposed=new Map<THREE.EventDispatcher<any>,number>();
 for(const r of owned){disposed.set(r,0);r.addEventListener('dispose',()=>disposed.set(r,disposed.get(r)!+1));}
 for(let i=0;i<60;i++){
  fx.spawn(v(i%7,0,i%5),i%2===0,i%4===0?'bomb':'grenade');
  fx.update(.2,c);
 }
 for(let i=0;i<2400&&(fx.diagnostics().active>0||fx.diagnostics().pending>0);i++)fx.update(1/60,c);
 assert.equal(fx.diagnostics().active,0);assert.equal(fx.diagnostics().pending,0);
 assert.equal(fx.root.children.length,0);
 assert.ok([...disposed.values()].every(n=>n===0),'relay/expiry never disposes pooled GPU resources');
 fx.spawn(v(9,0,9));fx.spawn(v(9,1,9));
 assert.deepEqual(resources(fx.root),owned,'same pooled resources are reused after the storm');
 fx.reset();
 fx.dispose();fx.dispose();
 assert.ok([...disposed.values()].every(n=>n===1),'every owned resource is released exactly once');
});

test('A6 非法坐标与已销毁请求被忽略且不影响已有计时；reset 清空活动爆炸、灯光与等待队列',()=>{
 const fx=new ExplosionSystem(),c=camera();
 fx.spawn(v(1,0,1));
 fx.update(.1,c);
 assert.equal(fx.diagnostics().active,1);
 assert.ok(Math.abs(fx.diagnostics().bursts[0].age-.1)<1e-9);
 fx.spawn(v(Number.NaN,0,0));
 fx.spawn(v(1,Number.NaN,0));
 fx.spawn(v(1,0,Number.POSITIVE_INFINITY));
 assert.equal(fx.diagnostics().active,1);assert.equal(fx.diagnostics().pending,0);
 assert.ok(Math.abs(fx.diagnostics().bursts[0].age-.1)<1e-9,'invalid requests do not perturb existing clocks');
 fx.update(.1,c);
 assert.ok(Math.abs(fx.diagnostics().bursts[0].age-.2)<1e-9);
 // 制造一个等待队列后 reset，队列也必须清空。
 fx.spawn(v(0));fx.update(.5,c);fx.spawn(v(5));fx.spawn(v(10));
 assert.ok(fx.diagnostics().pending>=1);
 fx.reset();
 const d=fx.diagnostics();
 assert.equal(d.active,0);assert.equal(d.lights,0);assert.equal(d.pending,0);
 assert.equal(fx.root.children.length,0);
 for(const slot of (fx as any).pool)assert.equal(slot.light.intensity,0);
 fx.dispose();
 fx.spawn(v(1,2,3));
 assert.equal(fx.root.children.length,0);
 assert.equal(fx.diagnostics().active,0);assert.equal(fx.diagnostics().pooled,0);
});

test('集成：CombatEffects 转发爆炸事件到阶段接力系统，reset 后无残留爆炸或灯光',()=>{
 const gradient={addColorStop(){}};
 const ctx=new Proxy({createRadialGradient:()=>gradient},{get:(o:any,k)=>o[k]??(()=>{})});
 (globalThis as any).document={createElement:()=>({width:0,height:0,getContext:()=>ctx})};
 const effects=new CombatEffects(),camera=new THREE.PerspectiveCamera();
 effects.emit({type:'explosion',x:0,y:0,z:0});
 effects.emit({type:'bombExplode',x:3,y:0,z:3});
 let d=effects.diagnostics();
 assert.equal(d.explosions,2);
 assert.equal(d.blast.active,2);assert.equal(d.blast.particles,76);assert.equal(d.blast.lights,2);
 effects.update(.5,[],camera,390);
 d=effects.diagnostics();
 assert.equal(d.blast.active,2,'grenade and bomb keep independent clocks at 0.5s');
 effects.emit({type:'explosion',x:9,y:0,z:9});
 assert.equal(effects.diagnostics().blast.active,2,'third blast waits for a relay slot instead of force-overwriting');
 effects.reset();
 d=effects.diagnostics();
 assert.equal(d.blast.active,0);assert.equal(d.blast.lights,0);assert.equal(d.blast.pending,0);
 assert.equal((d.blast as any).bursts.length,0);
 assert.equal(effects.root.children.find(o=>o.name==='layered-explosions')!.children.length,0);
});
