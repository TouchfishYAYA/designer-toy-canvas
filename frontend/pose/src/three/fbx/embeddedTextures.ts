/** Recover extensionless embedded images that Three's FBXLoader cannot identify.
 * Only binary FBX Video nodes are inspected; external paths are never opened. */
export function extensionlessEmbeddedTextures(data: ArrayBuffer): Map<string, Blob> {
  const textures = new Map<string, Blob>();
  const bytes = new Uint8Array(data);
  const decoder = new TextDecoder();
  if (decoder.decode(bytes.subarray(0, 18)) !== 'Kaydara FBX Binary') return textures;
  const view = new DataView(data);
  const wide = view.getUint32(23, true) >= 7500;
  const width = wide ? 8 : 4;
  const header = wide ? 25 : 13;
  const number = (offset: number) => {
    const n = wide ? Number(view.getBigUint64(offset, true)) : view.getUint32(offset, true);
    if (!Number.isSafeInteger(n)) throw new Error('FBX 节点数值超出范围');
    return n;
  };
  type Node = { name: string; start: number; end: number; children: number; count: number };
  const nodeAt = (offset: number): Node | undefined => {
    if (offset + header > bytes.length) throw new Error('FBX 节点损坏');
    const end = number(offset);
    if (!end) return undefined;
    const count = number(offset + width);
    const propertyLength = number(offset + width * 2);
    const nameLength = bytes[offset + width * 3];
    const start = offset + header + nameLength;
    const children = start + propertyLength;
    if (end > bytes.length || start > children || children > end || end <= offset)
      throw new Error('FBX 节点损坏');
    return { name: decoder.decode(bytes.subarray(offset + header, start)), start, end, children, count };
  };
  const children = (start: number, end: number, visit: (node: Node) => void) => {
    for (let offset = start; offset + header <= end;) {
      const node = nodeAt(offset);
      if (!node) break;
      if (node.end > end) throw new Error('FBX 节点损坏');
      visit(node);
      offset = node.end;
    }
  };
  const property = (node: Node, kind: string) => {
    if (node.count !== 1 || node.start + 5 > node.children || bytes[node.start] !== kind.charCodeAt(0))
      return undefined;
    const length = view.getUint32(node.start + 1, true);
    const start = node.start + 5;
    if (start + length > node.children) throw new Error('FBX 贴图数据损坏');
    return bytes.subarray(start, start + length);
  };
  children(27, bytes.length, root => {
    if (root.name !== 'Objects') return;
    children(root.children, root.end, object => {
      if (object.name !== 'Video') return;
      let relative = '',
        filename = '',
        content: Uint8Array | undefined;
      children(object.children, object.end, field => {
        if (field.name === 'RelativeFilename' || field.name === 'Filename') {
          const value = property(field, 'S');
          if (value) {
            if (field.name === 'RelativeFilename') relative = decoder.decode(value);
            else filename = decoder.decode(value);
          }
        } else if (field.name === 'Content') content = property(field, 'R');
      });
      const path = relative || filename;
      const name = path.replaceAll('\\', '/').split('/').at(-1) ?? '';
      if (!name || /\.[^./]+$/.test(name) || !content?.length) return;
      const type =
        content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff
          ? 'image/jpeg'
          : content[0] === 0x89 &&
              content[1] === 0x50 &&
              content[2] === 0x4e &&
              content[3] === 0x47 &&
              content[4] === 0x0d &&
              content[5] === 0x0a &&
              content[6] === 0x1a &&
              content[7] === 0x0a
            ? 'image/png'
            : content[0] === 0x42 && content[1] === 0x4d
              ? 'image/bmp'
              : decoder.decode(content.subarray(0, 4)) === 'RIFF' &&
                  decoder.decode(content.subarray(8, 12)) === 'WEBP'
                ? 'image/webp'
                : undefined;
      if (type) textures.set(name.toLowerCase(), new Blob([content.slice()], { type }));
    });
  });
  return textures;
}
