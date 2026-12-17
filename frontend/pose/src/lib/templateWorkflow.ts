export function inspectSelfContainedGLB(data: ArrayBuffer, maxBytes = 150 * 1024 * 1024) {
  if (data.byteLength < 20) throw new Error('GLB 文件头不完整，请重新导出模型。');
  if (data.byteLength > maxBytes)
    throw new Error(`请使用小于 ${Math.round(maxBytes / 1024 / 1024)} MB 的自包含 GLB 文件。`);
  const view = new DataView(data);
  if (
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== data.byteLength ||
    view.getUint32(16, true) !== 0x4e4f534a
  )
    throw new Error('文件不是有效的 GLB 2.0。');
  const length = view.getUint32(12, true);
  if (length > data.byteLength - 20) throw new Error('GLB 文件不完整。');
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, length)));
  for (const resource of [...(json.buffers ?? []), ...(json.images ?? [])]) {
    if (resource.uri && !resource.uri.startsWith('data:'))
      throw new Error('GLB 引用了外部文件，请先将贴图和缓冲区打包进 GLB。');
  }
  return json;
}
