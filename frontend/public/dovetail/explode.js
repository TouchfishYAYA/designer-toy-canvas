// Lay out the complete cut tree from the leaves up. Re-separate each parent
// after its children have moved, so repeated parallel cuts cannot cancel an
// earlier offset or push descendants back into a neighbouring branch.
export function explosionOffsets(tree) {
  if (tree === null) return new Map();
  if (typeof tree === 'number') return new Map([[tree, [0, 0, 0]]]);
  const negative = explosionOffsets(tree.negative);
  const positive = explosionOffsets(tree.positive);
  const dot = p => p.reduce((sum, x, i) => sum + x * tree.normal[i], 0);
  let negativeMax = -Infinity, positiveMin = Infinity;
  for (const offset of negative.values()) negativeMax = Math.max(negativeMax, dot(offset));
  for (const offset of positive.values()) positiveMin = Math.min(positiveMin, dot(offset));
  for (const [group, shift] of [[negative, -1 - negativeMax], [positive, 1 - positiveMin]]) {
    for (const [id, offset] of group) group.set(id, offset.map((x, i) => x + tree.normal[i] * shift));
  }
  return new Map([...negative, ...positive]);
}

export function replaceCutLeaf(tree, id, replacement) {
  if (typeof tree === 'number') return tree === id ? replacement : tree;
  return { ...tree,
    negative: replaceCutLeaf(tree.negative, id, replacement),
    positive: replaceCutLeaf(tree.positive, id, replacement) };
}
