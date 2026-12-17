import { acceptsInput, definitions, inputSlots, type NodeKind } from "./workflowNodes";

export type Edge = { source: string; target: string; slot?: string };
export const slotOf = (edge: Edge) => edge.slot ?? "input";

export function upstreamIds(edges: Edge[], id: string): Set<string> {
  const result = new Set<string>(), todo = [id];
  while (todo.length) {
    const current = todo.pop()!;
    if (result.has(current)) continue;
    result.add(current);
    for (const edge of edges) if (edge.target === current) todo.push(edge.source);
  }
  return result;
}

type Endpoint = { id: string; kind: NodeKind };

// Inspect every unresolved input before running either side of a paid branch.
// Cached nodes can also be restored results with no original sources attached.
export function pendingBranch<T extends Endpoint>(nodes: T[], edges: Edge[], target: string, cached: (id: string) => boolean) {
  const pending = new Map<string, T>();
  function visit(id: string) {
    if (pending.has(id) || (id !== target && cached(id))) return;
    const node = nodes.find(n => n.id === id);
    if (!node) throw Error("上游节点已删除");
    pending.set(id, node);
    const def = definitions[node.kind];
    for (const slot of inputSlots(node.kind)) {
      const edge = edges.find(e => e.target === id && slotOf(e) === slot.key);
      if (edge) visit(edge.source);
      else if (!def.optionalInput) throw Error(def.title + " · 请连接" + slot.label);
    }
  }
  visit(target);
  return [...pending.values()];
}

export function connectEdge(edges: Edge[], source: Endpoint, target: Endpoint, slot?: string): boolean {
  const port = definitions[source.kind].output;
  const candidates = inputSlots(target.kind).filter(s => acceptsInput(target.kind, port, s.key));
  if (!slot && candidates.length === 1) slot = candidates[0].key;
  if (!slot || !candidates.some(s => s.key === slot)) throw Error("请选择匹配的输入端口");
  if (upstreamIds(edges, source.id).has(target.id)) throw Error("连线会形成循环");
  const index = edges.findIndex(edge => edge.target === target.id && slotOf(edge) === slot);
  if (edges[index]?.source === source.id) return false;
  if (edges.some(e => e.source === source.id && e.target === target.id)) throw Error("两个输入需要不同的来源");
  const edge = { source: source.id, target: target.id, slot };
  if (index >= 0) edges[index] = edge;
  else edges.push(edge);
  return true;
}

// Positions are relative to a vacant rectangle on the user's existing canvas.
export const poseLayout: [string, NodeKind, number, number, string?][] = [
  ["action", "photo", 0, 0, "动作图"], ["rig", "rig", 0, 165],
  ["fit", "pose", 258, 62], ["studio", "poseStudio", 516, 62],
  ["appearance", "photo", 516, 254, "外观图"],
  ["front", "front", 774, 110], ["back", "back", 1032, 244],
  ["model", "multiview", 1290, 110], ["preview", "previewBase", 1548, 110],
];
export const poseConnections: [string, string, string?][] = [
  ["action", "fit", "action"], ["rig", "fit", "rig"], ["fit", "studio"],
  ["studio", "front", "pose"], ["appearance", "front", "appearance"],
  ["front", "back", "front"], ["appearance", "back", "appearance"],
  ["front", "model", "front"], ["back", "model", "back"], ["model", "preview"],
];
