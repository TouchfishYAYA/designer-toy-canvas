import * as T from "three";
import {mergeGeometries} from "three/addons/utils/BufferGeometryUtils.js";
import {TransformControls,TransformControlsGizmo} from "three/addons/controls/TransformControls.js";
type G=T.BufferGeometry;
export const styles=[
  {name:"软糖串珠",tag:"圆润 · 大抓点",move:"捏住轴端的大糖珠，沿该轴移动。",rotate:"沿着一串圆珠拖动；珠子之间也可以抓取。",colors:[0xff889e,0x6ee1bf,0xa8a3ff]},
  {name:"漫画星芒",tag:"剪影 · 强方向",move:"箭头是一颗四角星，细腰和尖端指向运动方向。",rotate:"跟着弧线末端的星芒转动，弧线本身也可拖。",colors:[0xff7870,0xffca59,0x70d9ff]},
  {name:"像素积木",tag:"方块 · 分段",move:"沿着阶梯形的方箭头推拉角色。",rotate:"沿块状圆弧连续旋转。方块是视觉分段，不会吸附角度。",colors:[0xff9767,0xa4ec69,0x74b7ff]},
  {name:"精密刻度",tag:"细线 · 低遮挡",move:"细杆配横向刻线和空心端帽，便于观察手柄下方的模型。",rotate:"长短刻线标出转动方向，实际角度可看下方读数。",colors:[0xff9b95,0x85deb5,0x9fcfff]},
  {name:"飘带箭头",tag:"宽带 · 连续曲线",move:"拖中心圆点可在当前视图自由移动，拖彩色箭头可沿单轴移动。",rotate:"每条轴是一段带箭头的弯曲宽带，顺着宽带拖动即可。",colors:[0xff88c4,0x69e3d1,0xffc870]}
];
const v=(x=0,y=0,z=0)=>new T.Vector3(x,y,z), up=v(0,1,0);
const orient=(g:G,d:T.Vector3)=>g.applyQuaternion(new T.Quaternion().setFromUnitVectors(up,d));
const ball=(r:number,p:T.Vector3)=>new T.SphereGeometry(r,16,10).translate(p.x,p.y,p.z);
const rod=(a:T.Vector3,b:T.Vector3,r:number)=>{const d=b.clone().sub(a),mid=a.clone().lerp(b,.5);return orient(new T.CylinderGeometry(r,r,d.length(),12),d.normalize()).translate(mid.x,mid.y,mid.z)};
function joined(parts:G[]){
  const flat=parts.map(g=>{const f=g.index?g.toNonIndexed():g;for(const k of Object.keys(f.attributes))if(k!=="position"&&k!=="normal")f.deleteAttribute(k);return f});
  const out=mergeGeometries(flat)!; for(const g of new Set([...parts,...flat]))g.dispose();return out;
}
function plate(points:number[][],thick:number){
  const s=new T.Shape(points.map(([x,y])=>new T.Vector2(x,y)));s.closePath();
  return new T.ExtrudeGeometry(s,{depth:thick,bevelEnabled:false}).translate(0,0,-thick/2);
}
function shift(g:G,p:T.Vector3){return g.translate(p.x,p.y,p.z)}
function star(r:number){return plate(Array.from({length:8},(_,i)=>{const a=i*Math.PI/4,k=i%2?r*.29:r;return [k*Math.cos(a),k*Math.sin(a)]}),.035)}
function axisShape(i:number){
  const p=(y:number)=>v(0,y,0),parts:G[]=[];
  if(i===0) parts.push(rod(p(.04),p(.55),.024),ball(.092,p(.56)),ball(.046,p(.37)));
  if(i===1) parts.push(rod(p(.045),p(.52),.019),shift(star(.133),p(.51)),shift(star(.133).rotateY(Math.PI/2),p(.51)));
  if(i===2) {for(const [w,y,h] of [[.045,.24,.38],[.20,.45,.068],[.135,.515,.064],[.068,.576,.06]])parts.push(new T.BoxGeometry(w,h,w).translate(0,y,0))}
  if(i===3) {parts.push(rod(p(.04),p(.59),.012),new T.TorusGeometry(.059,.014,8,24).rotateX(Math.PI/2).translate(0,.56,0));for(let k=1;k<=5;k++)parts.push(rod(v(-.035,k*.08,0),v(.035,k*.08,0),.008))}
  if(i===4){const poly=[[-.040,.115],[0,.155],[.040,.115],[.040,.43],[.112,.40],[0,.64],[-.112,.40],[-.040,.43]];parts.push(plate(poly,.045),plate(poly,.045).rotateY(Math.PI/2))}
  return joined(parts);
}
// Canonical XY semicircle, then match the half-ring orientation used by Three.
function ringShape(i:number,picker=false){
  const parts:G[]=[],r=.50;
  const at=(a:number,radius=r)=>v(Math.cos(a)*radius,Math.sin(a)*radius,0);
  const arc=(a:number,b:number,t:number)=>new T.TorusGeometry(r,t,10,56,b-a).rotateZ(a);
  if(picker)return arc(-.04,Math.PI+.04,.085);
  if(i===0){parts.push(arc(0,Math.PI,.012));for(let j=0;j<=10;j++)parts.push(ball(j%5===0?.050:.033,at(j*Math.PI/10)))}
  if(i===1){parts.push(arc(.08,Math.PI-.08,.023),shift(star(.09),at(.06)),shift(star(.068),at(Math.PI-.08)))}
  if(i===2){for(let j=0;j<14;j++){const a=(j+.5)*Math.PI/14;parts.push(shift(new T.BoxGeometry(.062,.091,.064).rotateZ(a),at(a)))}}
  if(i===3){parts.push(arc(0,Math.PI,.012));for(let k=0;k<=20;k++){const a=k*Math.PI/20;parts.push(rod(at(a,.5),at(a,k%5===0?.575:.532),.0065))}}
  if(i===4){const points:number[][]=[];const xy=(a:number,d:number)=>[Math.cos(a)*d,Math.sin(a)*d];
    for(let j=0;j<=32;j++)points.push(xy(.15+j*2.5/32,.532));
    points.push(xy(2.63,.588),xy(3.12,.50),xy(2.63,.416));
    for(let j=32;j>=0;j--)points.push(xy(.15+j*2.5/32,.468));
    parts.push(plate(points,.034))}
  return joined(parts);
}
export function dress(c:TransformControls,i:number){
  const colors=styles[i].colors;c.setColors(colors[0],colors[1],colors[2],0xffedaa);
  const g=c.getHelper().children.find(x=>x instanceof TransformControlsGizmo)!;
  for(const mode of ["translate","rotate"] as const){
    for(const [group,isPicker] of [[g.gizmo[mode],false],[g.picker[mode],true]] as const){
      const used=new Set<string>();
      for(const mesh of [...group.children] as T.Mesh[]){
        const a=mesh.name;
        if(i===4 && mode==="translate" && a==="XYZ"){
          mesh.geometry.dispose();
          mesh.geometry=new T.SphereGeometry(isPicker ? .115 : .089,24,16);
          if(isPicker){
            // Within the center target, even a foreshortened axis must yield to free drag.
            const raycast=mesh.raycast;
            mesh.raycast=function(ray,hits){
              const start=hits.length;raycast.call(this,ray,hits);
              for(let k=start;k<hits.length;k++) hits[k].distance=0;
            };
          }else{
            const mat=(mesh.material as T.MeshBasicMaterial).clone();
            mat.color.setHex(0xfff2c9);mat.opacity=1;mat.transparent=true;
            mesh.material=mat;
          }
          continue;
        }
        if(!["X","Y","Z"].includes(a)||used.has(a)){group.remove(mesh);mesh.geometry.dispose();continue}
        used.add(a);const old=mesh.geometry;
        if(!isPicker && i===4 && mode==="translate")mesh.renderOrder=9999;
        if(mode==="translate"){
          const geom=isPicker?new T.CylinderGeometry(.11,.064,.62,12).translate(0,.34,0):axisShape(i);
          mesh.geometry=orient(geom,a==="X"?v(1,0,0):a==="Y"?up:v(0,0,1));
        }else{
          const geom=ringShape(i,isPicker).rotateY(Math.PI/2).rotateX(Math.PI/2);
          if(a==="Y")geom.rotateZ(-Math.PI/2);
          if(a==="Z")geom.rotateY(Math.PI/2);
          mesh.geometry=geom;
        }
        old.dispose();
      }
    }
  }
}
