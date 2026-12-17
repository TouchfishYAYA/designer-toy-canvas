import * as THREE from 'three';

export const MILLIMETERS = { mm: 1, cm: 10, m: 1000 };
const AXES = [
  { name: 'X', color: '#9a382c', direction: new THREE.Vector3(1,0,0), tick: new THREE.Vector3(0,0,1) },
  { name: 'Y', color: '#2c593d', direction: new THREE.Vector3(0,1,0), tick: new THREE.Vector3(1,0,0) },
  { name: 'Z', color: '#355587', direction: new THREE.Vector3(0,0,1), tick: new THREE.Vector3(1,0,0) },
];
export const displaySize = (mm, unit) => Number((mm/MILLIMETERS[unit]).toPrecision(5)).toString();

function label(text, color, size) {
  const canvas=document.createElement('canvas');
  canvas.height=60;
  const ctx=canvas.getContext('2d');
  ctx.font='bold 28px system-ui';
  canvas.width=Math.ceil(ctx.measureText(text).width)+28;
  ctx.fillStyle='#fcfcf9';ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.font='bold 28px system-ui';ctx.textBaseline='middle';ctx.fillStyle=color;ctx.fillText(text,14,30);
  const texture=new THREE.CanvasTexture(canvas);
  texture.colorSpace=THREE.SRGBColorSpace;
  const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,depthTest:false,depthWrite:false,toneMapped:false}));
  sprite.scale.set(size*canvas.width/canvas.height,size,1);
  sprite.renderOrder=6;
  return sprite;
}

export function updateRuler(group, bounds, unit) {
  for(const object of [...group.children]){
    group.remove(object);
    object.geometry?.dispose();
    object.material.map?.dispose();
    object.material.dispose();
  }
  const lengths=bounds.getSize(new THREE.Vector3());
  const diagonal=lengths.length();
  const gap=diagonal*0.045;
  group.add(new THREE.Box3Helper(bounds.clone(),0x829187));
  for(const [index,{name,color,direction,tick}] of AXES.entries()){
    const length=lengths.getComponent(index);
    const start=bounds.min.clone().addScalar(-gap);
    start.setComponent(index,bounds.min.getComponent(index));
    const points=[start,start.clone().addScaledVector(direction,length)];
    // Adapt the tick spacing to the measured length while keeping the endpoints marked.
    const magnitude=10**Math.floor(Math.log10(length/6));
    const interval=[1,2,5,10].map(x=>x*magnitude).find(step=>length/step<=10);
    const offsets=[0,length];
    if(interval>0)for(let offset=interval;offset<length-interval*0.05;offset+=interval)offsets.push(offset);
    for(const offset of offsets){
      const position=start.clone().addScaledVector(direction,offset);
      points.push(position.clone().addScaledVector(tick,-gap*0.2),position.clone().addScaledVector(tick,gap*0.2));
    }
    const line=new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(points),
      new THREE.LineBasicMaterial({color,depthTest:false,depthWrite:false}));
    line.renderOrder=5;
    const tag=label(`${name} ${displaySize(length,unit)} ${unit}`,color,diagonal*0.044);
    tag.position.copy(start).addScaledVector(direction,length*0.5).addScaledVector(tick,-gap*0.9);
    group.add(line,tag);
  }
}
