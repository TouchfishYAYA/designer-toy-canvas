import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../geometry.js';
import Module from '../vendor/manifold/manifold.js';
import { explosionOffsets } from '../explode.js';
import { closeSmallHoles } from '../repair.js';
import { BoxGeometry } from '../vendor/three/build/three.module.js';

const wasm=await Module();wasm.setup();
const close=(a,b,tol=1e-5)=>assert.ok(Math.abs(a-b)<tol*Math.max(1,Math.abs(b)),`${a} != ${b}`);
function manifold(part){const mesh=new wasm.Mesh({numProp:3,vertProperties:part.positions,triVerts:part.indices});mesh.merge();return new wasm.Manifold(mesh);}
function validate(state){
  for(const p of state.parts){const m=manifold(p);assert.equal(m.status(),'NoError');assert.ok(m.volume()>0);close(m.volume(),p.volume);m.delete();}
}

test('repair closes a small quad opening across duplicated GLB vertices', async () => {
  const body = new BoxGeometry(50, 50, 50);
  const detail = new BoxGeometry(1, 1, 1).translate(26, 0, 0);
  const bodyPositions = body.getAttribute('position');
  const positions = new Float32Array([...bodyPositions.array, ...detail.getAttribute('position').array]);
  const indices = new Uint32Array([...body.index.array, ...detail.index.array.slice(6).map(index => index + bodyPositions.count)]);
  const engine = await createEngine();
  try {
    assert.throws(() => engine.load({ positions, indices, name: 'Open mesh' }));
    const repaired = closeSmallHoles({ positions, indices });
    assert.equal(repaired.indices.length, indices.length + 6);
    const model = engine.load({ ...repaired, name: 'Closed mesh' });
    close(model.parts[0].volume, 125001);
    validate(engine.cut({ id: 1, normal: [1, 0, 0], offset: 0 }));
    assert.equal(closeSmallHoles({ positions: bodyPositions.array, indices: body.index.array.slice(6) }), undefined);
  } finally {
    engine.dispose();
    body.dispose();
    detail.dispose();
  }
});
test('uniform scale changes the assembly dimensions and preserves existing joints and undo',async()=>{
  const engine=await createEngine();
  try{
    engine.reset();
    engine.cut({id:1,normal:[0,1,0],offset:10});
    const original=engine.key({width:8,depth:8,height:8});
    const scaled=engine.scale({factor:1.5});
    validate(scaled);
    const extent=(state,axis)=>Math.max(...state.parts.map(p=>p.bounds.max[axis]))-Math.min(...state.parts.map(p=>p.bounds.min[axis]));
    close(extent(original,1),80);
    close(extent(scaled,1),120);
    close(extent(scaled,0),37.5);
    close(extent(scaled,2),37.5);
    scaled.parts.forEach((part,index)=>close(part.volume,original.parts[index].volume*1.5**3));
    scaled.pair.center.forEach((value,index)=>close(value,original.pair.center[index]*1.5));
    assert.equal(scaled.pair.keys,1);
    assert.throws(()=>engine.scale({factor:0}));
    assert.deepEqual(engine.state(),scaled);
    const restored=engine.undo();
    validate(restored);
    assert.deepEqual(restored.pair,original.pair);
    for(const axis of [0,1,2])close(extent(restored,axis),extent(original,axis));
    restored.parts.forEach((part,index)=>close(part.volume,original.parts[index].volume));
  }finally{engine.dispose();}
});
test('default cylinder has expected dimensions and volume',async()=>{
  const e=await createEngine();try{const s=e.reset();validate(s);assert.deepEqual(s.parts[0].bounds,{min:[-12.5,-40,-12.5],max:[12.5,40,12.5]});close(s.parts[0].volume,Math.PI*12.5**2*80,0.001);}finally{e.dispose();}
});
test('horizontal and oblique splits conserve volume and produce closed parts',async()=>{
  const e=await createEngine();try{
    for(const normal of [[0,1,0],[1,2,0.5],[1,0,0]]){
      const before=e.reset().parts[0].volume,s=e.cut({id:1,normal,offset:0});validate(s);assert.equal(s.parts.length,2);close(s.parts.reduce((n,p)=>n+p.volume,0),before);assert.ok(s.pair.span>0);
    }
  }finally{e.dispose();}
});

test('head cut isolates the picked neck and leaves the pet whole across the same plane', async () => {
  const { Manifold } = wasm;
  const engine = await createEngine();
  const body = Manifold.cube([10, 20, 10], true);
  const pet = body.translate([14, 0, 0]);
  const scene = Manifold.union([body, pet]);
  try {
    const mesh = scene.getMesh();
    const input = engine.load({ positions: mesh.vertProperties, indices: mesh.triVerts, name: 'Character and pet' });
    const pick = { point: [-7, 5, 5], direction: [0, 0, -1] };
    const plane = { id: 1, normal: [0, 1, 0], offset: 0, pick, headMode: true };
    assert.throws(() => engine.cutLocal({ ...plane, limits: [{ normal: [1, 0, 0], offset: -13 }, { normal: [-1, 0, 0], offset: 8 }] }), /超出划线/);
    assert.deepEqual(engine.state(), input);
    const limits = [{ normal: [1, 0, 0], offset: -13 }, { normal: [-1, 0, 0], offset: 1 }];
    const cut = engine.cutLocal({ ...plane, limits });
    validate(cut);
    const head = cut.parts.find(p => p.name === '头部');
    const rest = cut.parts.find(p => p.name === '身体及其余模型');
    assert.equal(cut.parts.length, 2);
    close(head.volume, 1000);
    close(rest.volume, 3000);
    close(cut.pair.area, 100);
    const restSolid = manifold(rest);
    const solids = restSolid.decompose();
    try {
      assert.deepEqual(solids.map(solid => Math.round(solid.volume())).sort((a,b)=>a-b), [1000,2000]);
    } finally {
      solids.forEach(solid => solid.delete());
      restSolid.delete();
    }
    const keyed = engine.key({ width: 3, depth: 3, height: 2 });
    assert.equal(keyed.pair.keys, 1);
    validate(keyed);
    engine.undo();
    assert.deepEqual(engine.undo(), input);
  } finally {
    engine.dispose();
    scene.delete();
    pet.delete();
    body.delete();
  }
});
test('key adds male volume, removes female volume, remains disjoint and watertight',async()=>{
  const e=await createEngine();try{
    e.reset();const split=e.cut({id:1,normal:[0,1,0],offset:0}),s=e.key({clearance:0.25});validate(s);
    assert.ok(s.parts[0].volume>split.parts[0].volume);assert.ok(s.parts[1].volume<split.parts[1].volume);
    // Touching cut faces can survive as zero-volume sheets after a mesh
    // round-trip. Test physical interference, rather than triangle count.
    const [a,b]=s.parts.map(manifold),overlap=a.intersect(b);close(overlap.volume(),0);overlap.delete();a.delete();b.delete();
    assert.equal(s.pair.keys,1);
    const undo=e.undo();assert.equal(undo.pair.keys,0);undo.parts.forEach((p,i)=>close(p.volume,split.parts[i].volume));
    assert.equal(e.undo().parts.length,1);
  }finally{e.dispose();}
});
test('flipped key, multiple keys, rejected overlap and bad cut preserve state',async()=>{
  const e=await createEngine();try{
    e.reset();const initial=e.state();assert.throws(()=>e.cut({id:1,normal:[0,1,0],offset:1000}));assert.deepEqual(e.state(),initial);
    const split=e.cut({id:1,normal:[0,1,0],offset:0});
    let s=e.key({width:8,depth:8,height:8,x:-6,flip:true});assert.ok(s.parts[1].volume>split.parts[1].volume);
    s=e.key({width:8,depth:8,height:8,x:6,flip:true});validate(s);assert.equal(s.pair.keys,2);
    assert.throws(()=>e.key({width:8,depth:8,height:8,x:6,flip:true}));assert.equal(e.state().pair.keys,2);
    assert.throws(()=>e.key({width:100,depth:100,height:100}));assert.deepEqual(e.state(),s);
  }finally{e.dispose();}
});
test('continue cutting a keyed piece and undo restores the prior pair',async()=>{
  const e=await createEngine();try{
    e.reset();e.cut({id:1,normal:[0,1,0],offset:0});const keyed=e.key({});
    const part=keyed.parts[0],s=e.cut({id:part.id,normal:[1,0,0],offset:0});validate(s);assert.equal(s.parts.length,3);
    const restored=e.undo();validate(restored);assert.deepEqual(restored.pair,keyed.pair);restored.parts.forEach((p,i)=>close(p.volume,keyed.parts[i].volume));
  }finally{e.dispose();}
});
test('cut and add a Key at each of three seams, preserving earlier joints',async()=>{
  const engine=await createEngine();
  const baseline=await createEngine();
  const normal=[0,1,0];
  const planes=[0,-20,20];
  try{
    engine.reset();
    baseline.reset();
    for(const [index,offset] of planes.entries()){
      for(const current of [engine,baseline]){
        const part=current.state().parts.find(p=>p.bounds.min[1]<offset&&p.bounds.max[1]>offset);
        assert.ok(part,`cut ${index+1} has a target`);
        const cut=current.cut({id:part.id,normal,offset});
        if(current===engine){
          const joined=current.key({width:8,depth:8,height:8,clearance:0.25});
          const volume=(state,id)=>state.parts.find(p=>p.id===id).volume;
          assert.equal(joined.pair.keys,1);
          assert.ok(volume(joined,cut.pair.negative)>volume(cut,cut.pair.negative));
          assert.ok(volume(joined,cut.pair.positive)<volume(cut,cut.pair.positive));
          validate(joined);
        }
      }
    }
    const finished=engine.state(), plain=baseline.state();
    assert.equal(finished.parts.length,4);
    const partsByHeight=state=>[...state.parts].sort((a,b)=>a.bounds.min[1]-b.bounds.min[1]);
    const keyed=partsByHeight(finished).map(manifold), unkeyed=partsByHeight(plain).map(manifold);
    try{
      for(const [index,offset] of [...planes].sort((a,b)=>a-b).entries()){
        const band=wasm.Manifold.cube([40,10,40],true).translate([0,offset,0]);
        const crossSections=[keyed[index],keyed[index+1],unkeyed[index],unkeyed[index+1]].map(solid=>solid.intersect(band));
        const interference=crossSections[0].intersect(crossSections[1]);
        try{
          assert.ok(crossSections[0].volume()>crossSections[2].volume()+1,`seam at ${offset} retains its peg`);
          assert.ok(crossSections[1].volume()<crossSections[3].volume()-1,`seam at ${offset} retains its socket`);
          close(interference.volume(),0);
        }finally{
          interference.delete();
          crossSections.forEach(solid=>solid.delete());
          band.delete();
        }
      }
    }finally{[...keyed,...unkeyed].forEach(solid=>solid.delete());}
  }finally{engine.dispose();baseline.dispose();}
});

test('second local cut fits its key off center when the seam has a hollow core', async () => {
  const { Manifold } = wasm;
  const engine = await createEngine();
  const outer = Manifold.cube([20,60,20], true);
  const hole = Manifold.cube([10,35,10], true).translate([0,-17.5,0]);
  const model = outer.subtract(hole);
  try {
    const mesh = model.getMesh();
    engine.load({ positions: mesh.vertProperties, indices: mesh.triVerts, name: 'Thin-walled part' });
    const limits = [{ normal: [1,0,0], offset: -11 }, { normal: [-1,0,0], offset: -11 }];
    const first = engine.cutLocal({ id: 1, normal: [0,1,0], offset: 15, limits,
      pick: { point: [0,24,10], direction: [0,0,-1] } });
    assert.ok(first.pair.suggested);
    const keyed = engine.key(first.pair.suggested);
    const firstPeg = keyed.parts.find(part => part.id === first.pair.positive);
    const second = engine.cutLocal({ id: first.pair.negative, normal: [0,1,0], offset: -15, limits,
      pick: { point: [0,-24,10], direction: [0,0,-1] } });
    assert.equal(second.pair.keys, 0);
    assert.throws(() => engine.key({ width: 3, depth: 3, height: 3 }), /超出实体/);
    assert.ok(second.pair.suggested);
    assert.ok(Math.hypot(second.pair.suggested.x, second.pair.suggested.y) > 5);
    const finished = engine.key(second.pair.suggested);
    assert.equal(finished.pair.keys, 1);
    assert.deepEqual(finished.parts.find(part => part.id === firstPeg.id).positions, firstPeg.positions);
    const before = id => second.parts.find(part => part.id === id).volume;
    const after = id => finished.parts.find(part => part.id === id).volume;
    assert.ok(after(second.pair.negative) > before(second.pair.negative));
    assert.ok(after(second.pair.positive) < before(second.pair.positive));
    validate(finished);
  } finally {
    engine.dispose();
    model.delete();
    hole.delete();
    outer.delete();
  }
});
test('triangle-soup import welds, preserves scale and rejects open meshes',async()=>{
  const e=await createEngine();try{
    const original=e.reset().parts[0],positions=new Float32Array(original.indices.length*3);
    original.indices.forEach((i,j)=>positions.set(original.positions.subarray(i*3,i*3+3),j*3));
    const indices=Uint32Array.from({length:original.indices.length},(_,i)=>i);
    const s=e.load({positions,indices,name:'STL import'});validate(s);close(s.parts[0].volume,original.volume);
    assert.throws(()=>e.load({positions:new Float32Array([0,0,0,1,0,0,0,1,0]),indices:new Uint32Array([0,1,2]),name:'Open triangle'}));
    assert.deepEqual(e.state(),s);
  }finally{e.dispose();}
});

test('all four parallel-cut parts separate; undo, key and reset retain correct layout',async()=>{
  const e=await createEngine();try{
    e.reset();const split=e.cut({id:1,normal:[0,1,0],offset:0});
    const three=e.cut({id:split.pair.negative,normal:[0,1,0],offset:-20});
    const four=e.cut({id:split.pair.positive,normal:[0,-1,0],offset:-20});
    assert.equal(four.parts.length,4);
    const ordered=[...four.parts].sort((a,b)=>a.bounds.min[1]-b.bounds.min[1]);
    for(let i=1;i<ordered.length;i++){
      // Every neighbouring layer, including older cuts, must open a gap.
      assert.ok(ordered[i].explodeOffset[1]-ordered[i-1].explodeOffset[1]>=2-1e-9);
      const previousTop=ordered[i-1].bounds.max[1]+ordered[i-1].explodeOffset[1]*10;
      const nextBottom=ordered[i].bounds.min[1]+ordered[i].explodeOffset[1]*10;
      assert.ok(nextBottom-previousTop>=20-1e-9);
    }
    const keyed=e.key({width:6,depth:6,height:6});
    assert.deepEqual(keyed.parts.map(p=>p.explodeOffset),four.parts.map(p=>p.explodeOffset));
    e.undo();const restored=e.undo();validate(restored);
    assert.deepEqual(restored.pair,three.pair);
    assert.deepEqual(restored.parts.map(p=>[p.id,p.explodeOffset]),three.parts.map(p=>[p.id,p.explodeOffset]));
    restored.parts.forEach((p,i)=>close(p.volume,three.parts[i].volume));
    assert.deepEqual(e.reset().parts[0].explodeOffset,[0,0,0]);
  }finally{e.dispose();}
});

test('mixed-direction descendants remain separated at every ancestor cut',()=>{
  const n=[Math.SQRT1_2,Math.SQRT1_2,0];
  const tree={normal:[0,1,0],negative:{normal:n,negative:1,positive:2},positive:{normal:[0,-1,0],negative:3,positive:4}};
  const offsets=explosionOffsets(tree);
  const verify=node=>{
    if(typeof node==='number')return [node];
    const negative=verify(node.negative),positive=verify(node.positive);
    const project=id=>offsets.get(id).reduce((sum,x,i)=>sum+x*node.normal[i],0);
    assert.ok(Math.min(...positive.map(project))-Math.max(...negative.map(project))>=2-1e-9);
    return [...negative,...positive];
  };
  verify(tree);
});
