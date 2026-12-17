import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { MILLIMETERS, displaySize, updateRuler } from './dimensions.js';
import { closeSmallHoles } from './repair.js';

const $=id=>document.getElementById(id);
const query=new URLSearchParams(location.search);
const upstreamProject=query.get('project');
const embedded=document.documentElement.classList.contains('workflow-embed');
if(embedded){
  const tools=$('orbit').closest('section');
  tools.parentElement.prepend(tools,$('key-controls').closest('section'));
}
const viewport=$('viewport'), canvas=$('scene');
const renderer=new THREE.WebGLRenderer({canvas,antialias:true,alpha:true});
renderer.setPixelRatio(Math.min(devicePixelRatio,2));
renderer.outputColorSpace=THREE.SRGBColorSpace;
renderer.toneMapping=THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure=0.95;
const scene=new THREE.Scene();
const camera=new THREE.PerspectiveCamera(36,1,0.01,10000);
camera.position.set(135,100,155);
const controls=new OrbitControls(camera,canvas);
controls.enableDamping=true; controls.dampingFactor=0.09;
const hemi=new THREE.HemisphereLight(0xffffff,0x899d78,1.8); scene.add(hemi);
const keyLight=new THREE.DirectionalLight(0xfff8e8,2.8);keyLight.position.set(-70,120,100);scene.add(keyLight);
const rimLight=new THREE.DirectionalLight(0xdbf0ff,1.7);rimLight.position.set(90,30,-80);scene.add(rimLight);
const fillLight=new THREE.DirectionalLight(0xffffff,0.4);fillLight.position.set(0,-50,50);scene.add(fillLight);
const meshes=new Map(); const geometryGroup=new THREE.Group(),previewGroup=new THREE.Group();
scene.add(geometryGroup,previewGroup);
const rulerGroup=new THREE.Group();
scene.add(rulerGroup);
let grid,ground;
const colors=[0xb5c690,0xd5ae83,0x91b7b1,0xb3a5ca,0xd4c47e,0x90abc5];
let state=null,selected=null,mode='orbit',busy=true,diagonal=100,modelCenter=new THREE.Vector3(),modelBounds=new THREE.Box3();
let requestId=0, pending=new Map(),toastTimer,gesture=null,modelName='圆柱';
let localStroke=null;
const worker=new Worker(new URL('./worker.js?v=seam-keys',import.meta.url),{type:'module'});
worker.onmessage=({data})=>{
  const callbacks=pending.get(data.requestId);if(!callbacks)return;
  pending.delete(data.requestId);
  if(data.error)callbacks.reject(Error(data.error));else callbacks.resolve(data.state);
};
worker.onerror=event=>{
  for(const p of pending.values())p.reject(Error(event.message||'几何内核加载失败，请刷新页面重试。'));
  pending.clear();
};
function request(type,payload={}) {
  return new Promise((resolve,reject)=>{
    const id=++requestId;pending.set(id,{resolve,reject});worker.postMessage({requestId:id,type,payload});
  });
}
function toast(message,error=false){
  clearTimeout(toastTimer);$('toast').textContent=message;$('toast').className='show'+(error?' error':'');
  toastTimer=setTimeout(()=>$('toast').className='',error?6500:3500);
}
function setBusy(value,text='正在计算实体几何…') {
  busy=value;$('busy').hidden=!value;$('busy-text').textContent=text;
  $('status').textContent=value?text:'就绪'; controls.enabled=!value&&mode==='orbit';
  for(const id of ['import','reset','cut','orbit','export'])$(id).disabled=value;
  $('head-cut').disabled=$('cut').disabled=$('export').disabled=value||!state?.parts.length;
  $('undo').disabled=value||!state?.canUndo;
  $('key-controls').disabled=value||!state?.pair;
  $('seam-add-key').disabled=value||!state?.pair;
  $('size-controls').disabled=value||!state?.parts.length;
}
async function operation(type,payload,message,options={}) {
  if(busy)return false;
  cancelGesture();
  setBusy(true,message);
  try {
    const result=await request(type,payload);
    if(options.selected!==undefined)selected=options.selected;
    applyState(result,options.fit);
    if(options.after)options.after(result);
    return true;
  } catch(error) {
    if(type==='key') {
      $('key-help').textContent=error.message;
      $('seam-status').textContent='燕尾榫未生成，请调整左侧参数';
    }
    toast(error.message,true);return false;
  }
  finally {setBusy(false);}
}
function makeGeometry(part) {
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(part.positions,3));
  geometry.setIndex(new THREE.BufferAttribute(part.indices,1));
  geometry.computeVertexNormals();geometry.computeBoundingSphere();
  return geometry;
}
function clearObject(group) {
  for(const child of [...group.children]){
    child.traverse(o=>{o.geometry?.dispose();if(o.material){for(const m of Array.isArray(o.material)?o.material:[o.material])m.dispose();}});
    group.remove(child);
  }
}
function applyState(result,fit=false) {
  const oldPair=state?.pair;state=result;
  clearObject(geometryGroup);meshes.clear();
  if(!state.parts.some(p=>p.id===selected))selected=state.parts[0]?.id;
  modelBounds.makeEmpty();
  state.parts.forEach((part,i)=>{
    const geometry=makeGeometry(part);
    const material=new THREE.MeshStandardMaterial({color:colors[i%colors.length],roughness:0.48,metalness:0.08,flatShading:true});
    const mesh=new THREE.Mesh(geometry,material);mesh.userData.id=part.id;
    const edges=new THREE.LineSegments(new THREE.EdgesGeometry(geometry,28),new THREE.LineBasicMaterial({color:0x3f573a,transparent:true,opacity:0.17}));
    mesh.add(edges);geometryGroup.add(mesh);meshes.set(part.id,mesh);
    modelBounds.expandByPoint(new THREE.Vector3(...part.bounds.min));modelBounds.expandByPoint(new THREE.Vector3(...part.bounds.max));
  });
  modelBounds.getCenter(modelCenter);diagonal=modelBounds.getSize(new THREE.Vector3()).length();
  if(grid){scene.remove(grid);grid.geometry.dispose();grid.material.dispose();}
  const gridSize=diagonal*3;
  grid=new THREE.GridHelper(gridSize,40,embedded?0x718976:0xc4cfb7,embedded?0x53685a:0xd7dfca);
  grid.material.transparent=true;grid.material.opacity=0.45;
  grid.position.set(modelCenter.x,modelBounds.min.y-diagonal*0.035,modelCenter.z);scene.add(grid);
  if(ground){scene.remove(ground);ground.geometry.dispose();ground.material.dispose();}
  // Soft contact shadow, without an external texture or remote asset.
  const shadowCanvas=document.createElement('canvas');shadowCanvas.width=128;shadowCanvas.height=128;
  const ctx=shadowCanvas.getContext('2d'),gradient=ctx.createRadialGradient(64,64,3,64,64,64);
  gradient.addColorStop(0,'rgba(48,65,34,0.20)');gradient.addColorStop(1,'rgba(48,65,34,0)');ctx.fillStyle=gradient;ctx.fillRect(0,0,128,128);
  const shadowTexture=new THREE.CanvasTexture(shadowCanvas);
  if(window.__shadowTexture)window.__shadowTexture.dispose();window.__shadowTexture=shadowTexture;
  ground=new THREE.Mesh(new THREE.PlaneGeometry(diagonal*1.8,diagonal*1.8),new THREE.MeshBasicMaterial({map:shadowTexture,transparent:true,depthWrite:false}));
  ground.rotation.x=-Math.PI/2;ground.position.copy(grid.position);ground.position.y+=diagonal*0.001;scene.add(ground);
  if(state.pair&&(!oldPair||oldPair.positive!==state.pair.positive||oldPair.negative!==state.pair.negative)){
    const {span,suggested,keys}=state.pair;
    const defaults=suggested??{width:span*0.28,depth:span*0.24,height:span*0.24,clearance:span*0.005,x:0,y:0,flip:false};
    for(const id of ['width','depth','height','clearance'])$(id).value=String(defaults[id]);
    $('offset-x').value=String(defaults.x);$('offset-y').value=String(defaults.y);$('flip').checked=defaults.flip;
    $('preview').checked=keys===0;
    $('explode').value='35';
  }else if(oldPair&&state.pair&&state.pair.span!==oldPair.span){
    const ratio=state.pair.span/oldPair.span;
    for(const id of ['width','depth','height','offset-x','offset-y','clearance'])$(id).value=nice(Number($(id).value)*ratio);
  }
  if(state.pair?.keys===0&&oldPair?.keys>0)$('preview').checked=true;
  if(!state.pair)$('explode').value='0';
  $('part-count').textContent=String(state.parts.length).padStart(2,'0');
  $('stats').textContent=`${state.parts.length} 个部件 · ${state.parts.reduce((sum,p)=>sum+p.indices.length/3,0).toLocaleString()} 三角面`;
  $('seam-actions').hidden=!state.pair;
  if(state.pair){
    const {negative,positive,keys,suggested}=state.pair;
    const names=[negative,positive].map(id=>state.parts.find(part=>part.id===id).name);
    $('seam-status').textContent=keys?`当前切面已有 ${keys} 个燕尾榫`:'新切面 · 尚未生成燕尾榫';
    $('key-help').textContent=`${names.join(' ↔ ')}。 ${keys
      ? `已生成 ${keys} 个燕尾榫。可调整偏移后继续添加。`
      : suggested ? '已适配当前切面。点击添加后才会生成实体榫槽。' : '未找到可自动适配的位置，请手动减小尺寸或调整偏移。'}`;
  }else{
    $('key-help').textContent='切割后启用，在最近一次切面的两侧生成榫槽。';
  }
  renderParts();syncDimensions();updateExplode();
  if(fit)fitView();
}
const nice=n=>Number(n.toPrecision(4));
function syncDimensions(){
  if(!state?.parts.length)return;
  const unit=$('size-unit').value, axis='xyz'.indexOf($('size-axis').value);
  const size=modelBounds.getSize(new THREE.Vector3()).toArray();
  $('size-bounds').textContent=size.map((value,index)=>`${'XYZ'[index]} ${displaySize(value,unit)}`).join(' × ')+` ${unit}`;
  $('size-target').value=displaySize(size[axis],unit);
  $('size-unit-label').textContent=unit;
  updateRuler(rulerGroup,modelBounds,unit);
}
function renderParts() {
  $('parts').replaceChildren();
  state.parts.forEach((part,i)=>{
    const button=document.createElement('button');button.className=part.id===selected?'active':'';
    const swatch=document.createElement('span');swatch.className='swatch';swatch.style.background='#'+colors[i%colors.length].toString(16);
    const label=document.createElement('span');label.className='part-name';label.textContent=part.name;button.title=part.name;
    button.append(swatch,label);
    if(part.id===selected){const tag=document.createElement('small');tag.textContent='选中';button.append(tag);}
    button.onclick=()=>{if(!busy){cancelGesture();selected=part.id;renderParts();}};
    $('parts').append(button);
    const material=meshes.get(part.id).material;
    material.emissive.setHex(part.id===selected?0x52652c:0);material.emissiveIntensity=0.055;
  });
}
function fitView(direction) {
  if(!state)return;
  cancelGesture();
  const dir=direction||camera.position.clone().sub(controls.target).normalize();
  geometryGroup.updateMatrixWorld(true);
  const visibleBounds=new THREE.Box3().setFromObject(geometryGroup);
  const visibleCenter=visibleBounds.getCenter(new THREE.Vector3());
  const visibleDiagonal=visibleBounds.getSize(new THREE.Vector3()).length();
  controls.target.copy(visibleCenter);
  const vertical=THREE.MathUtils.degToRad(camera.fov),horizontal=2*Math.atan(Math.tan(vertical/2)*camera.aspect);
  const distance=visibleDiagonal*0.65/Math.tan(Math.min(vertical,horizontal)/2);
  camera.position.copy(visibleCenter).addScaledVector(dir,distance);
  camera.near=Math.max(diagonal/10000,1e-5);camera.far=distance+diagonal*100;
  camera.updateProjectionMatrix();controls.minDistance=diagonal*0.08;controls.maxDistance=diagonal*20;controls.update();
}
function updateExplode() {
  if(!state)return;
  cancelGesture();
  const amount=Number($('explode').value)/100;$('explode-value').textContent=Math.round(amount*100)+'%';
  rulerGroup.visible=$('show-ruler').checked&&amount===0;
  for(const part of state.parts){
    meshes.get(part.id).position.fromArray(part.explodeOffset).multiplyScalar(diagonal*amount*0.32);
  }
  const bottom=Math.min(...state.parts.map(p=>p.bounds.min[1]+meshes.get(p.id).position.y));
  grid.position.y=bottom-diagonal*0.035;
  ground.position.y=grid.position.y+diagonal*0.001;
  updatePreview();
}
function keyOptions(){return {width:Number($('width').value),depth:Number($('depth').value),height:Number($('height').value),clearance:Number($('clearance').value),x:Number($('offset-x').value),y:Number($('offset-y').value),flip:$('flip').checked};}
function previewGeometry(options,gap=0) {
  const {width,depth,height}=options;const vertices=[];
  for(const sign of [-1,1]){
    const w=width*(sign<0?1:0.6)/2+gap,d=depth*(sign<0?1:0.6)/2+gap;
    vertices.push(-w,-d,sign*(height/2+gap),w,-d,sign*(height/2+gap),w,d,sign*(height/2+gap),-w,d,sign*(height/2+gap));
  }
  const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
  g.setIndex([0,2,1,0,3,2,4,5,6,4,6,7,0,1,5,0,5,4,1,2,6,1,6,5,2,3,7,2,7,6,3,0,4,3,4,7]);g.computeVertexNormals();return g;
}
function updatePreview(){
  clearObject(previewGroup);
  if(!state?.pair||!$('preview').checked)return;
  const options=keyOptions();if(!Object.values(options).every(v=>typeof v==='boolean'||Number.isFinite(v))||Math.min(options.width,options.height,options.depth)<=0)return;
  const pair=state.pair,normal=new THREE.Vector3(...pair.normal).multiplyScalar(options.flip?-1:1);
  const u=new THREE.Vector3(...pair.u),v=new THREE.Vector3(...pair.v);
  // Flipping the normal also reverses one local axis to keep a proper rotation.
  const basis=new THREE.Matrix4().makeBasis(u,v.clone().multiplyScalar(options.flip?-1:1),normal);
  const center=new THREE.Vector3(...pair.center).addScaledVector(u,options.x).addScaledVector(v,options.y);
  const ids=options.flip?[pair.positive,pair.negative]:[pair.negative,pair.positive];
  ids.forEach((id,i)=>{
    const g=previewGeometry(options,i?options.clearance:0);
    const mesh=new THREE.Mesh(g,new THREE.MeshBasicMaterial({color:i?0xd09158:0x577d31,transparent:true,opacity:0.12,depthWrite:false,side:THREE.DoubleSide}));
    mesh.quaternion.setFromRotationMatrix(basis);mesh.position.copy(center).add(meshes.get(id).position);
    const line=new THREE.LineSegments(new THREE.EdgesGeometry(g),new THREE.LineBasicMaterial({color:i?0xbe793f:0x517b28,transparent:true,opacity:0.9,depthTest:false}));
    mesh.add(line);previewGroup.add(mesh);
  });
}
function setMode(next){
  if(busy||next!=='orbit'&&!state?.parts.length)return;
  mode=next;
  cancelGesture();
  controls.enabled=mode==='orbit';
  $('orbit').classList.toggle('active',mode==='orbit');$('cut').classList.toggle('active',mode==='cut');
  $('head-cut').setAttribute('aria-pressed',String(mode==='head'));
}
function updateCutPrompt(){
  const orbit=mode==='orbit';
  canvas.style.cursor=orbit?'grab':localStroke?'pointer':'crosshair';
  $('mode-badge').className='mode-badge'+(orbit?'':' cutting');
  const target=mode==='head'?'头部':'要分离的区域';
  $('mode-badge').innerHTML='<span class="dot"></span>'+ (orbit?'浏览模式':localStroke?`点击${target}`:mode==='head'?'沿脖子划线':'沿目标接缝划线');
  $('mode-help').textContent=orbit?'拖动旋转，滚轮缩放。点击模型选择部件。':localStroke
    ?`点击切线一侧的${target}。可重画切线，或按 Esc 取消。`
    :mode==='head'?'沿脖子划线，让两端越过脖子边缘，再点击头部。':'拖动鼠标跨过目标接缝，再点击要分离的一侧。';
}
function point(event){const r=canvas.getBoundingClientRect();return new THREE.Vector2(event.clientX-r.left,event.clientY-r.top);}
function ndc(p){return new THREE.Vector2(p.x/canvas.clientWidth*2-1,1-p.y/canvas.clientHeight*2);}
const raycaster=new THREE.Raycaster();
function hitAt(p){scene.updateMatrixWorld(true);raycaster.setFromCamera(ndc(p),camera);return raycaster.intersectObjects([...meshes.values()],false)[0];}
function strokePlane(start,end){
  const part=state.parts.find(p=>p.id===selected),mesh=meshes.get(selected);
  const center=new THREE.Vector3(...part.bounds.min).add(new THREE.Vector3(...part.bounds.max)).multiplyScalar(0.5).add(mesh.position);
  const forward=camera.getWorldDirection(new THREE.Vector3());
  const plane=new THREE.Plane().setFromNormalAndCoplanarPoint(forward,center);
  const project=p=>{raycaster.setFromCamera(ndc(p),camera);return raycaster.ray.intersectPlane(plane,new THREE.Vector3());};
  const a=project(start),b=project(end);
  if(!a||!b)throw Error('无法确定切割平面，请调整视角。');
  const normal=b.clone().sub(a).cross(camera.position.clone().sub(a)).normalize();
  // The model's exploded translation affects only the view, never stored geometry.
  return {normal:normal.toArray(),offset:normal.dot(a.sub(mesh.position))};
}
canvas.addEventListener('pointerdown',event=>{
  if(busy||event.button!==0)return;
  gesture={start:point(event),id:event.pointerId};
  if(mode!=='orbit'){
    const hit=hitAt(gesture.start);if(hit&&!localStroke){selected=hit.object.userData.id;renderParts();}
    canvas.setPointerCapture(event.pointerId);
    if(!localStroke)drawStroke(gesture.start,gesture.start);
  }
});
function drawStroke(a,b){
  $('stroke-overlay').style.display='block';
  for(const [attr,value] of Object.entries({x1:a.x,y1:a.y,x2:b.x,y2:b.y}))$('stroke').setAttribute(attr,value);
  $('stroke-start').setAttribute('cx',a.x);$('stroke-start').setAttribute('cy',a.y);
}
canvas.addEventListener('pointermove',event=>{
  if(!gesture||mode==='orbit')return;
  const end=point(event);
  if(!localStroke||gesture.start.distanceTo(end)>=12)drawStroke(gesture.start,end);
});
canvas.addEventListener('pointerup',async event=>{
  if(!gesture||gesture.id!==event.pointerId)return;
  const start=gesture.start,end=point(event);gesture=null;$('stroke-overlay').style.display='none';
  if(canvas.hasPointerCapture(event.pointerId))canvas.releasePointerCapture(event.pointerId);
  if(busy)return;
  if(mode==='orbit'){
    if(start.distanceTo(end)<5){const hit=hitAt(end);if(hit){selected=hit.object.userData.id;renderParts();}}
    return;
  }
  if(start.distanceTo(end)<12){
    if(localStroke){
      drawStroke(localStroke.start,localStroke.end);
      const hit=hitAt(end);
      if(hit?.object.userData.id!==localStroke.id){toast('请点击刚才划线的部件上的目标表面。',true);return;}
      const {id,plane,limits}=localStroke;
      const pick={point:hit.point.clone().sub(hit.object.position).toArray(),direction:raycaster.ray.direction.toArray()};
      const headMode=mode==='head';
      if(await operation('cutLocal',{id,...plane,limits,pick,headMode},'正在分离选中区域并封闭切面…',{
        after:({pair})=>{selected=pair.detached;renderParts();},
      }))toast(headMode?'头部已分离，可以在脖子切面添加燕尾榫。':'局部切割完成，可以在切面添加燕尾榫。');
    }else toast('请拖动划线，从模型的一侧划到另一侧。');
    return;
  }
  cancelGesture();
  try {
    const plane=strokePlane(start,end);
    // Require the finite stroke to touch the selected piece; a distant line
    // should not cut merely because its infinite plane crosses the model.
    let touches=false;
    for(let i=0;i<=48;i++){
      raycaster.setFromCamera(ndc(start.clone().lerp(end,i/48)),camera);
      if(raycaster.intersectObject(meshes.get(selected),false).length){touches=true;break;}
    }
    if(!touches){toast('划线需要经过所选模型。',true);return;}
    const axis=end.clone().sub(start).normalize();
    const across=new THREE.Vector2(-axis.y,axis.x).multiplyScalar(24);
    const limits=[strokePlane(start,start.clone().add(across)),strokePlane(end,end.clone().sub(across))];
    raycaster.setFromCamera(ndc(start.clone().lerp(end,0.5)),camera);
    const direction=raycaster.ray.direction;
    for(const limit of limits){
      if(direction.dot(new THREE.Vector3(...limit.normal))<0){limit.normal=limit.normal.map(value=>-value);limit.offset=-limit.offset;}
    }
    localStroke={id:selected,plane,limits,start,end};
    drawStroke(start,end);
    updateCutPrompt();
  }catch(error){toast(error.message,true);}
});
function cancelGesture(){gesture=null;localStroke=null;$('stroke-overlay').style.display='none';updateCutPrompt();}
canvas.addEventListener('pointercancel',cancelGesture);
canvas.addEventListener('lostpointercapture',()=>{if(gesture)cancelGesture();});
window.addEventListener('pointerup',()=>{if(mode==='orbit')gesture=null;});
$('orbit').onclick=()=>setMode('orbit');$('cut').onclick=()=>setMode('cut');
$('head-cut').onclick=()=>setMode('head');
$('add-key').onclick=async()=>{
  if(await operation('key',keyOptions(),'正在生成实体榫头与插槽…')){
    $('preview').checked=false;updatePreview();toast('燕尾榫已生成。拖动拆分预览可查看榫头和插槽。');
  }
};
$('seam-add-key').onclick=()=>$('add-key').click();
$('undo').onclick=()=>operation('undo',{},'正在恢复上一步…');
$('reset').onclick=async()=>{
  if(upstreamProject){
    try { await loadUpstream(); }
    catch(error){$('status').textContent=error.message;toast(error.message,true);}
    return;
  }
  if(await operation('reset',{},'正在重置圆柱…',{fit:true,selected:1})){
    modelName='圆柱';$('model-name').textContent='默认圆柱 · Ø 25 × 80';$('scene-title').textContent='Cylinder study';$('preview').checked=true;
  }
};
$('fit').onclick=()=>fitView();$('iso').onclick=()=>fitView(new THREE.Vector3(135,100,155).normalize());$('front').onclick=()=>fitView(new THREE.Vector3(0,0,1));$('top').onclick=()=>fitView(new THREE.Vector3(0,1,0.0001).normalize());
$('explode').oninput=updateExplode;
$('size-unit').onchange=syncDimensions;
$('size-axis').onchange=syncDimensions;
$('show-ruler').onchange=()=>{
  if($('show-ruler').checked)$('explode').value='0';
  updateExplode();
};
$('size-form').onsubmit=async event=>{
  event.preventDefault();
  const axis='xyz'.indexOf($('size-axis').value);
  const target=$('size-target').valueAsNumber*MILLIMETERS[$('size-unit').value];
  const factor=target/modelBounds.getSize(new THREE.Vector3()).getComponent(axis);
  if(!Number.isFinite(factor)||factor<=0){toast('请输入大于零的目标尺寸。',true);return;}
  if(Math.abs(factor-1)<1e-6)return;
  if(await operation('scale',{factor},'正在调整实体尺寸…',{fit:true}))toast('尺寸已应用，STL 会按毫米导出。');
};
$('export-dimensions').onclick=()=>{
  $('show-ruler').checked=true;
  $('explode').value='0';
  updateExplode();
  fitView();
  renderer.setClearColor(0xf2f5ed,1);
  renderer.render(scene,camera);
  canvas.toBlob(blob=>{
    if(!blob){toast('尺寸图生成失败。',true);return;}
    const url=URL.createObjectURL(blob),link=document.createElement('a');
    link.href=url;link.download=`${modelName}_dimensions.png`;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  },'image/png');
  renderer.setClearColor(0x000000,0);
};
for(const id of ['width','depth','height','offset-x','offset-y','clearance','flip','preview'])$(id).addEventListener('input',updatePreview);
window.addEventListener('keydown',event=>{
  if(event.target.matches('input,textarea,select')||busy)return;
  if(event.key==='Escape'){cancelGesture();setMode('orbit');}
  if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='z'){event.preventDefault();if(state?.canUndo)$('undo').click();return;}
  if(event.metaKey||event.ctrlKey||event.altKey)return;
  if(event.key.toLowerCase()==='c')setMode('cut');
  if(event.key.toLowerCase()==='h')setMode('head');
  if(event.key.toLowerCase()==='v')setMode('orbit');
  if(event.key.toLowerCase()==='f')fitView();
  if(event.key.toLowerCase()==='k'&&state?.pair)$('add-key').click();
});

function collectGeometry(root){
  const positions=[],indices=[];root.updateMatrixWorld(true);
  root.traverse(object=>{
    if(!object.isMesh)return;
    if(object.isSkinnedMesh||object.isInstancedMesh)throw Error('请先把骨骼或实例模型烘焙为普通静态网格再导入。');
    const geometry=object.geometry,attribute=geometry.getAttribute('position');if(!attribute)return;
    if(geometry.morphAttributes.position?.length)throw Error('请先把变形目标烘焙为普通静态网格再导入。');
    const base=positions.length/3,p=new THREE.Vector3();
    for(let i=0;i<attribute.count;i++){p.fromBufferAttribute(attribute,i).applyMatrix4(object.matrixWorld);positions.push(p.x,p.y,p.z);}
    const count=geometry.index?.count||attribute.count,reverse=object.matrixWorld.determinant()<0;
    for(let i=0;i<count;i+=3){const tri=[0,1,2].map(j=>base+(geometry.index?geometry.index.getX(i+j):i+j));if(reverse)[tri[1],tri[2]]=[tri[2],tri[1]];indices.push(...tri);}
  });
  return {positions:new Float32Array(positions),indices:new Uint32Array(indices)};
}
async function openFile(file,{reportError=false}={}){
  if(!file||busy)return;
  cancelGesture();
  setBusy(true,'正在读取本地模型…');let root;
  try{
    if(file.size>80*1024*1024)throw Error('文件超过 80 MB，请先简化模型。');
    const extension=file.name.split('.').pop().toLowerCase();
    if(!['stl','obj','glb'].includes(extension))throw Error('请选择 STL、OBJ 或 GLB 文件。');
    if(extension==='stl')root=new THREE.Mesh(new STLLoader().parse(await file.arrayBuffer()));
    if(extension==='obj')root=new OBJLoader().parse(await file.text());
    if(extension==='glb'){
      const manager=new THREE.LoadingManager();
      manager.setURLModifier(url=>{if(!url.startsWith('blob:')&&!url.startsWith('data:'))throw Error('GLB 必须内嵌全部资源；不加载外部文件。');return url;});
      root=(await new GLTFLoader(manager).parseAsync(await file.arrayBuffer(),'')).scene;
    }
    const data=collectGeometry(root);
    if(data.indices.length/3>600000)throw Error('最多支持 60 万个三角面，请先简化模型。');
    const name=file.name.replace(/\.[^.]+$/,'');
    let result, repaired=false;
    try { result=await request('load',{...data,name}); }
    catch(error){
      const closed=reportError&&closeSmallHoles(data);
      if(!closed)throw error;
      result=await request('load',{...closed,name});
      repaired=true;
    }
    modelName=file.name.replace(/\.[^.]+$/,'');selected=1;applyState(result,true);
    $('model-name').textContent=file.name;$('scene-title').textContent=modelName;$('preview').checked=true;
    toast(repaired?'已封闭模型上的小孔，可直接划线切割。':'模型已导入，可直接划线切割。');
    return true;
  }catch(error){if(reportError)throw error;toast(error.message,true);return false;}
  finally{root?.traverse(o=>{o.geometry?.dispose();if(o.material)for(const m of Array.isArray(o.material)?o.material:[o.material]){for(const value of Object.values(m))if(value?.isTexture)value.dispose();m.dispose();}});setBusy(false);$('file').value='';}
}
$('import').onclick=()=>$('file').click();$('file').onchange=()=>openFile($('file').files[0]);
let dragDepth=0;
viewport.addEventListener('dragenter',event=>{event.preventDefault();dragDepth++;$('drop-hint').classList.add('show');});
viewport.addEventListener('dragover',event=>event.preventDefault());
viewport.addEventListener('dragleave',()=>{if(--dragDepth<=0)$('drop-hint').classList.remove('show');});
viewport.addEventListener('drop',event=>{event.preventDefault();dragDepth=0;$('drop-hint').classList.remove('show');openFile(event.dataTransfer.files[0]);});
$('export').onclick=()=>{
  if(busy)return;
  const mesh=meshes.get(selected);if(!mesh)return;
  const copy=new THREE.Mesh(mesh.geometry,new THREE.MeshBasicMaterial());copy.updateMatrixWorld(true);
  const data=new STLExporter().parse(copy,{binary:true});copy.material.dispose();
  const blob=new Blob([data],{type:'application/octet-stream'}),url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download=`${modelName.replace(/[^\p{L}\p{N}_-]/gu,'_')}_part-${selected}.stl`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  toast('已导出选中部件，保留装配坐标，不包含预览位移。');
};
const resize=()=>{
  const width=viewport.clientWidth,height=viewport.clientHeight;
  if(!width||!height)return;
  cancelGesture();
  renderer.setSize(width,height,false);camera.aspect=width/height;camera.updateProjectionMatrix();
};
new ResizeObserver(resize).observe(viewport);resize();
renderer.setAnimationLoop(()=>{controls.update();renderer.render(scene,camera);});
async function loadUpstream(){
  if(!/^[a-f0-9]{32}$/i.test(upstreamProject))throw Error('上游项目 ID 无效');
  setBusy(true,'正在读取上游模型…');
  try{
    const response=await fetch(`../api/projects/${upstreamProject}/model`);
    if(!response.ok)throw Error(`无法读取上游模型（HTTP ${response.status}）`);
    const file=new File([await response.blob()],`${upstreamProject.slice(0,8)}.glb`);
    setBusy(false);
    await openFile(file,{reportError:true});
    $('model-name').textContent=`上游模型 · ${file.name}`;
    if(embedded)setMode('cut');
  }finally{setBusy(false);}
}
try{
  if(upstreamProject){
    $('reset').textContent='重新载入上游';
    $('model-name').textContent='等待上游模型';
    $('scene-title').textContent='上游模型';
    $('part-count').textContent='00';
    await loadUpstream();
  }else{
    applyState(await request('reset'),true);setBusy(false);
    setMode('orbit');
  }
  if(parent!==window)parent.postMessage({type:'dovetail-ready'},location.origin);
}
catch(error){
  setBusy(false);$('status').textContent=error.message;toast(error.message,true);
  if(parent!==window)parent.postMessage({type:'dovetail-ready',error:error.message},location.origin);
}
