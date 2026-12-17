// Geometry lives independently of Three.js so the same kernel can run in a
// browser worker and in regression tests. All distances use model units.
import Module from './vendor/manifold/manifold.js';
import { explosionOffsets, replaceCutLeaf } from './explode.js';

const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const diagonal = ({ min, max }) => Math.hypot(...sub(max, min));
const cross = (a, b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const norm = a => { const l = Math.hypot(...a); if (l < 1e-12) throw Error('切割平面无效'); return a.map(v => v/l); };
export function frame(normal) {
  const n = norm(normal);
  const u = norm(cross(Math.abs(n[1]) < 0.9 ? [0,1,0] : [1,0,0], n));
  return { n, u, v: cross(n, u) };
}

export async function createEngine() {
  const wasm = await Module();
  wasm.setup();
  const { Manifold, Mesh } = wasm;
  let parts = [], pair = null, history = [], nextId = 1, cutTree = null;
  const release = xs => xs.forEach(p => p.solid.delete());
  function packed(solid) {
    const m = solid.getMesh();
    return { numProp: m.numProp, vertProperties: m.vertProperties.slice(), triVerts: m.triVerts.slice(),
      mergeFromVert: m.mergeFromVert.slice(), mergeToVert: m.mergeToVert.slice() };
  }
  function check(solid) {
    if (solid.status() !== 'NoError' || solid.isEmpty() || solid.volume() <= 1e-9)
      throw Error('模型必须是封闭、朝向一致的实体。请先修复破面、重叠面或法线，再导入。');
    return solid;
  }
  function snapshot() {
    return { parts: parts.map(p => ({ id: p.id, name: p.name, mesh: packed(p.solid) })), pair: structuredClone(pair), nextId, cutTree: structuredClone(cutTree) };
  }
  function remember() { history.push(snapshot()); if (history.length > 12) history.shift(); }
  function state() {
    const offsets = explosionOffsets(cutTree);
    return { parts: parts.map(p => {
      const m = packed(p.solid), positions = new Float32Array(m.vertProperties.length / m.numProp * 3);
      for (let i = 0; i < positions.length / 3; i++) positions.set(m.vertProperties.subarray(i*m.numProp, i*m.numProp+3), i*3);
      return { id: p.id, name: p.name, positions, indices: m.triVerts, volume: p.solid.volume(), bounds: p.solid.boundingBox(), explodeOffset: offsets.get(p.id) };
    }), pair: structuredClone(pair), canUndo: history.length > 0 };
  }
  function capInfo(solid, n, offset, limits = []) {
    const mesh = solid.getMesh(), p = mesh.vertProperties, ids = mesh.triVerts, stride = mesh.numProp;
    const eps = Math.max(diagonal(solid.boundingBox())*1e-5,1e-6);
    let total = 0, center = [0,0,0]; const points = [], samples = [];
    const seam = new Map();
    const root = key => {
      let parent = seam.get(key);
      while (parent !== seam.get(parent)) parent = seam.get(parent);
      seam.set(key, parent);
      return parent;
    };
    for (let t=0; t<ids.length; t+=3) {
      const tri = [0,1,2].map(k => Array.from(p.subarray(ids[t+k]*stride, ids[t+k]*stride+3)));
      if (!tri.every(v => Math.abs(dot(v,n)-offset) < eps)) continue;
      const area = Math.hypot(...cross(sub(tri[1],tri[0]),sub(tri[2],tri[0]))) / 2;
      if (limits.length && area > Number.EPSILON) {
        if (limits.some(({ normal, offset }) => tri.some(v => dot(normal, v) < offset - eps)))
          throw Error('切缝超出划线范围。请调整角度，让线两端越过要分离的接缝。');
        const keys = tri.map(v => v.join(','));
        for (const key of keys) if (!seam.has(key)) seam.set(key, key);
        const first = root(keys[0]);
        for (const key of keys.slice(1)) seam.set(root(key), first);
      }
      total += area;
      if (area > Number.EPSILON) {
        samples.push({ point: tri[0].map((value,i) => (value + tri[1][i] + tri[2][i]) / 3), area });
      }
      center = center.map((v,i) => v + (tri[0][i]+tri[1][i]+tri[2][i])*area/3);
      points.push(...tri);
    }
    if (!total) throw Error('没有找到有效切面，请换一个位置切割。');
    if (new Set([...seam.keys()].map(root)).size > 1)
      throw Error('划线遇到多处接缝。请换一个视角，让划线只跨过目标接缝。');
    center = center.map(v => v/total);
    const { u,v } = frame(n);
    const widths = [u,v].map(axis => {
      let lo=Infinity, hi=-Infinity;
      for (const p of points) { const d=dot(sub(p,center),axis); lo=Math.min(lo,d); hi=Math.max(hi,d); }
      return hi-lo;
    });
    samples.sort((a,b) => b.area - a.area);
    return { center, normal:n, u, v, span: Math.min(...widths), area:total, samples: samples.slice(0, 24) };
  }
  function reset() {
    const original = Manifold.cylinder(80,12.5,12.5,128,true);
    const solid = original.rotate([-90,0,0]); original.delete();
    release(parts); history=[]; pair=null; nextId=2; cutTree=1;
    parts=[{ id:1, name:'圆柱', solid }];
    return state();
  }
  function load({ positions, indices, name }) {
    if (!positions.length || positions.length % 3 || indices.length % 3 || !positions.every(Number.isFinite))
      throw Error('模型顶点数据无效。');
    if (indices.length > 1800000) throw Error('Demo 最多支持 60 万个三角面，请先简化模型。');
    const mesh = new Mesh({ numProp:3, vertProperties:new Float32Array(positions), triVerts:new Uint32Array(indices) });
    mesh.merge();
    let solid;
    try { solid = new Manifold(mesh); check(solid); }
    catch (error) { solid?.delete(); throw Error('无法导入：请使用封闭实体模型（STL / OBJ / GLB），并检查法线与破面。'); }
    const box = solid.boundingBox(), center=box.min.map((x,i)=>(x+box.max[i])/2);
    const moved = solid.translate(center.map(v=>-v)); solid.delete();
    release(parts); history=[]; nextId=2; pair=null; cutTree=1;
    parts=[{id:1,name,solid:moved}];
    return state();
  }
  function cut({ id, normal, offset, pick, limits, headMode }) {
    const part=parts.find(p=>p.id===id);
    if (!part) throw Error('请先选择要切割的部件。');
    const len=Math.hypot(...normal), n=norm(normal); offset/=len;
    if (!Number.isFinite(offset)) throw Error('切割平面无效。');
    const results=part.solid.splitByPlane(n,offset);
    const temporary = new Set(results);
    try {
      if (results.some(s=>s.isEmpty() || s.volume() < part.solid.volume()*1e-6))
        throw Error('划线没有穿过所选模型，请从模型一侧拖到另一侧。');
      let [upper, lower] = results;
      let detachedSide, cap;
      if (pick) {
        const eps = Math.max(diagonal(part.solid.boundingBox()) * 1e-5, 1e-7);
        const signedDistance = dot(n, pick.point) - offset;
        if (Math.abs(signedDistance) <= eps) throw Error('请点击远离切线的目标表面。');
        detachedSide = signedDistance > 0 ? 0 : 1;
        const components = results[detachedSide].decompose();
        components.forEach(solid => temporary.add(solid));
        const start = pick.point.map((v, i) => v - eps * pick.direction[i]);
        const end = pick.point.map((v, i) => v + eps * pick.direction[i]);
        const hits = components.filter(solid => solid.rayCast(start, end).length > 0);
        if (hits.length !== 1) throw Error('无法确认要分离的区域，请点击清晰的模型表面。');
        const detached = hits[0];
        cap = capInfo(detached, n, offset, limits);
        // Start from the original solid so all geometry outside the chosen region stays intact.
        const remainder = part.solid.subtract(detached);
        temporary.add(remainder);
        if (detachedSide === 0) [upper, lower] = [detached, remainder];
        else [upper, lower] = [remainder, detached];
      } else {
        cap = capInfo(upper, n, offset);
      }
      check(upper); check(lower);
      const { samples, ...seam } = cap;
      const suggested = suggestKey(seam, samples, lower, upper);
      remember();
      const positive={id:nextId++,name:headMode ? (detachedSide === 0 ? '头部' : '身体及其余模型') : part.name+' · B',solid:upper};
      const negative={id:nextId++,name:headMode ? (detachedSide === 1 ? '头部' : '身体及其余模型') : part.name+' · A',solid:lower};
      cutTree=replaceCutLeaf(cutTree,part.id,{normal:n,negative:negative.id,positive:positive.id});
      parts.splice(parts.indexOf(part),1,negative,positive); part.solid.delete();
      temporary.delete(upper); temporary.delete(lower);
      pair={negative:negative.id,positive:positive.id,...seam,suggested,keys:0};
      if (pick) pair.detached = detachedSide === 0 ? positive.id : negative.id;
      return state();
    } finally { temporary.forEach(solid => solid.delete()); }
  }
  function keyProfile(seam, { width, depth, height, x, y, flip }, gap) {
      const n=seam.normal.map(value=>value*(flip?-1:1)), {u,v}=seam;
      const c=seam.center.map((p,i)=>p+u[i]*x+v[i]*y);
      const pts=[];
      for (const sign of [-1,1]) {
        // Same tapered profile as the Blender add-on: broad base, narrower top.
        const w=width*(sign<0?1:0.6)/2+gap, d=depth*(sign<0?1:0.6)/2+gap;
        for (const sx of [-1,1]) for (const sy of [-1,1])
          pts.push(c.map((p,i)=>p+u[i]*sx*w+v[i]*sy*d+n[i]*sign*(height/2+gap)));
      }
      return Manifold.hull(pts);
  }
  function fitsKey(peg, socket, male, female) {
    const intersections = [];
    const overlap = (shape, solid) => {
      const piece = shape.intersect(solid);
      intersections.push(piece);
      return piece.volume();
    };
    try {
      const intoMale = overlap(peg, male), intoFemale = overlap(peg, female);
      return Math.min(intoMale, intoFemale) >= peg.volume()*0.1 &&
        intoMale+intoFemale >= peg.volume()*0.995 &&
        overlap(socket, male)+overlap(socket, female) >= socket.volume()*0.995;
    } finally { intersections.forEach(piece => piece.delete()); }
  }
  function suggestKey(seam, samples, negative, positive) {
    // A section's centroid can be outside a concave face or inside a hole.
    const centers = [seam.center];
    for (const { point } of samples) {
      if (centers.every(center => Math.hypot(...sub(point, center)) > seam.span * 0.09)) centers.push(point);
      if (centers.length >= 7) break;
    }
    for (const size of [1, 0.65, 0.4, 0.25]) {
      for (const center of centers) {
        const position = sub(center, seam.center);
        const options = {
          width: seam.span*0.28*size, depth: seam.span*0.24*size, height: seam.span*0.24*size,
          clearance: seam.span*0.005*size, x: dot(position,seam.u), y: dot(position,seam.v), flip: false,
        };
        const peg = keyProfile(seam, options, 0);
        const socket = keyProfile(seam, options, options.clearance);
        try {
          if (fitsKey(peg, socket, negative, positive)) return options;
        } finally { peg.delete(); socket.delete(); }
      }
    }
    return null;
  }
  function key({ width=14, depth=12, height=12, clearance=0.25, x=0, y=0, flip=false }) {
    if (!pair) throw Error('请先切割模型，再添加燕尾榫。');
    if (![width,depth,height,clearance,x,y].every(Number.isFinite) || Math.min(width,depth,height)<=0 || clearance<0)
      throw Error('榫头尺寸必须为正数，间隙不能为负数。');
    const negative=parts.find(p=>p.id===pair.negative), positive=parts.find(p=>p.id===pair.positive);
    const male=flip?positive:negative, female=flip?negative:positive;
    const options={width,depth,height,clearance,x,y,flip};
    const temps=[]; const hold=s=>(temps.push(s),s);
    let newMale,newFemale;
    try {
      const peg=hold(keyProfile(pair,options,0)), socket=hold(keyProfile(pair,options,clearance));
      if (!fitsKey(peg,socket,male.solid,female.solid))
        throw Error('燕尾榫超出实体或与已有榫槽重叠。请减小尺寸，或调整切面内的 X / Y 位置。');
      newMale=male.solid.add(peg); newFemale=female.solid.subtract(socket);
      check(newMale); check(newFemale);
      if (newMale.volume() <= male.solid.volume() || newFemale.volume() >= female.solid.volume())
        throw Error('榫槽没有产生有效几何变化，请调整尺寸或位置。');
      remember(); male.solid.delete(); female.solid.delete();
      male.solid=newMale; female.solid=newFemale; pair.keys++;
      return state();
    } catch(error) { newMale?.delete(); newFemale?.delete(); throw error; }
    finally { temps.forEach(s=>s.delete()); }
  }
  function scale({ factor }) {
    if (!parts.length || !Number.isFinite(factor) || factor <= 0) throw Error('请输入有效的正数尺寸。');
    const scaled=[];
    try {
      for(const part of parts){
        const solid=part.solid.scale([factor,factor,factor]);
        scaled.push({...part,solid});
        check(solid);
      }
      remember();
    } catch(error) { release(scaled); throw error; }
    release(parts);
    parts=scaled;
    if(pair) {
      const suggested=pair.suggested && Object.fromEntries(Object.entries(pair.suggested)
        .map(([name,value])=>[name,typeof value==='number'?value*factor:value]));
      pair={...pair,center:pair.center.map(x=>x*factor),span:pair.span*factor,area:pair.area*factor*factor,suggested};
    }
    return state();
  }
  function undo() {
    if (!history.length) throw Error('没有可撤销的操作。');
    const prev=history.pop(); release(parts);
    parts=prev.parts.map(p=>({id:p.id,name:p.name,solid:new Manifold(new Mesh(p.mesh))}));
    pair=prev.pair; nextId=prev.nextId; cutTree=prev.cutTree;
    return state();
  }
  function cutLocal(payload) {
    if (!payload.pick || payload.limits?.length !== 2) throw Error('请先划线，再点击要分离的区域。');
    return cut(payload);
  }
  return { reset,load,cut:({id,normal,offset})=>cut({id,normal,offset}),cutLocal,key,scale,undo,state, dispose(){release(parts);parts=[];history=[];} };
}
