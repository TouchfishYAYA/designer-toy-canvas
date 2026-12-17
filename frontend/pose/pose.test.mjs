import { createServer } from "vite";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as T from "three";

// GLTFExporter needs FileReader for the binary buffer even without textures.
globalThis.FileReader = class {
  async readAsArrayBuffer(blob) {
    this.result = await blob.arrayBuffer();
    this.onloadend?.();
  }
};
const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false }, appType: "custom" });
after(() => vite.close());
const load = name => vite.ssrLoadModule("/pose/" + name + ".ts");
const { mannequin } = await load("mannequin");
const { loadPoseModel, exportPosedGLB } = await load("src/three/imagePose/model");
const { world, capturePose, applyPose } = await load("src/three/imagePose/rig");
const { applyParameters, fitPose } = await load("src/three/imagePose/solver");
const { mirror, reach } = await load("pose-tools");
const { observation } = await load("editor");
const rigFile = await mannequin();
test("Blender FBX round trip keeps the mannequin upright and exports an editable GLB",
  { skip: !process.env.POSE_TEST_FBX }, async () => {
    const data = await readFile(process.env.POSE_TEST_FBX);
    const model = await loadPoseModel(new Blob([data]));
    const { head, pelvis, leftToe, leftAnkle, leftWrist } = model.rig.map;
    assert.ok(world(head).y - world(pelvis).y > .25);
    assert.ok(world(leftToe).z > world(leftAnkle).z);
    applyParameters(model.rig, {});
    const wrist = world(leftWrist);
    const reloaded = await loadPoseModel(exportPosedGLB(model));
    assert.ok(world(reloaded.rig.map.leftWrist).distanceTo(wrist) < 1e-5);
  });
test("IK keeps both segments rigid; mirroring twice and GLB reimport preserve the pose", async () => {
  const model = await loadPoseModel(rigFile);
  const r = model.rig;
  const { leftShoulder: a, leftElbow: b, leftWrist: c } = r.map;
  const lengths = () => [world(a).distanceTo(world(b)), world(b).distanceTo(world(c))];
  const rest = lengths();
  const end = world(a).add(new T.Vector3(.1, -.16, .08));
  reach(r, "leftWrist", ["leftElbow", "leftShoulder"], end);
  assert.ok(world(c).distanceTo(end) < .003);
  assert.ok(lengths().every((v, i) => Math.abs(v - rest[i]) < 1e-6));
  const wrist = world(c);
  mirror(r);
  assert.ok(world(r.map.rightWrist).distanceTo(wrist.clone().setX(-wrist.x)) < 1e-5);
  mirror(r);
  assert.ok(world(c).distanceTo(wrist) < 1e-5);
  const result = await loadPoseModel(exportPosedGLB(model));
  assert.ok(world(result.rig.map.leftWrist).distanceTo(wrist) < 1e-5);
  assert.throws(() => applyPose(r, { ...capturePose(r), rigHash: "other" }));
});
test("both fitting profiles map 12 anatomical points, with weak landmarks rejected", async () => {
  const {rig} = await loadPoseModel(rigFile);
  applyParameters(rig, {});
  const points = {};
  for (const [side, sign] of [["Left",1],["Right",-1]]) {
    for (const [name,x,y] of [["Arm",.15,.25],["ForeArm",.21,.4],["Hand",.28,.48],["UpLeg",.075,.5],["Leg",.08,.69],["Foot",.09,.9]]) {
      points[side+name] = [.5+sign*x,y];
    }
  }
  const obs = observation({width:512,height:512,points},"test");
  for (const profile of ["human","cartoon"]) {
    const result = fitPose(rig, obs, {profile});
    assert.ok(result.metrics.rmsePx < 50);
    assert.ok(world(rig.map.leftWrist).x > world(rig.map.rightWrist).x);
    applyPose(rig, result.pose);
  }
  for (const p of Object.values(obs.landmarks)) p.confidence = .1;
  assert.throws(() => fitPose(rig, obs), /可用关节点不足/);
});

const { connectEdge, pendingBranch, upstreamIds, poseConnections, poseLayout } = await vite.ssrLoadModule("/src/workflowGraph.ts");
const { inputSlots } = await vite.ssrLoadModule("/src/workflowNodes.ts");
test("pose template fills all named inputs and shares one appearance and one front view", () => {
  const nodes = Object.fromEntries(poseLayout.map(([id,kind]) => [id, { id, kind }]));
  const edges = [];
  for (const [a,b,slot] of poseConnections) connectEdge(edges, nodes[a], nodes[b], slot);
  for (const node of Object.values(nodes)) for (const slot of inputSlots(node.kind)) {
    assert.equal(edges.filter(e => e.target === node.id && e.slot === slot.key).length, 1);
  }
  assert.equal(upstreamIds(edges, "preview").size, 9);
  assert.equal(upstreamIds(edges, "studio").has("appearance"), false);
  assert.equal(edges.filter(e => e.source === "front").length, 2);
  assert.throws(() => connectEdge(edges,nodes.action,nodes.fit,"rig"));
  assert.throws(() => connectEdge(edges,nodes.back,nodes.front,"pose"), /循环/);
  assert.throws(() => connectEdge(edges,nodes.front,nodes.model,"back"), /不同/);
  assert.throws(() => connectEdge(edges,nodes.action,nodes.front), /输入端口/);
  connectEdge(edges,nodes.action,nodes.front,"appearance");
  assert.equal(edges.find(e => e.target === "front" && e.slot === "pose").source,"studio");
  assert.equal(edges.length,poseConnections.length);
});
test("branch preflight checks both sides before generation and skips cached view inputs", () => {
  const nodes = poseLayout.map(([id,kind]) => ({ id, kind }));
  const edges = poseConnections.map(([source,target,slot]) => ({ source,target,slot }));
  const branch = (cached = []) => pendingBranch(nodes, edges, "preview", id => cached.includes(id)).map(n => n.id);
  assert.equal(branch().length, 9);
  assert.deepEqual(branch(["front","back"]), ["preview","model"]);
  edges.splice(edges.findIndex(e => e.target === "back" && e.slot === "appearance"), 1);
  assert.throws(() => branch(["front"]), /生成后视图.*外观图/);
  assert.deepEqual(branch(["model"]), ["preview"]);
});
test("older unnamed edges stay connected and cannot form a cycle", () => {
  const edges = [{source:"a",target:"b"}];
  const node = id => ({ id, kind:"imageMask" });
  assert.throws(() => connectEdge(edges,node("b"),node("a")), /循环/);
  connectEdge(edges,node("c"),node("b"));
  assert.equal(edges.length,1);
  assert.equal(edges[0].source,"c");
});
