export type WorkingModelFormat = 'glb' | 'fbx' | 'gltf';
export function detectModelFormat(data: ArrayBuffer | Uint8Array): WorkingModelFormat | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const header = new TextDecoder().decode(bytes.subarray(0, 8192));
  if (header.startsWith('glTF')) return 'glb';
  if (header.startsWith('Kaydara FBX Binary  \0') || /FBXHeaderExtension\s*:\s*\{/.test(header)) return 'fbx';
  if (header.trimStart().startsWith('{')) {
    try {
      if (JSON.parse(new TextDecoder().decode(bytes)).asset?.version === '2.0') return 'gltf';
    } catch {
      /* not a valid glTF document */
    }
  }
  return null;
}

export function archivedModelFormat(data: Uint8Array, url: string, fallback: string) {
  const detected = detectModelFormat(data);
  if (detected) return detected;
  const header = data.subarray(0, 4);
  if (header[0] === 0x50 && header[1] === 0x4b && header[2] === 3 && header[3] === 4)
    return /\.usdz(?:\?|$)/i.test(url) ? 'usdz' : 'zip';
  const extension = new URL(url).pathname.split('.').pop()?.toLowerCase();
  return extension && /^[a-z0-9]{2,5}$/.test(extension) ? extension : fallback;
}

export function primaryModelUrl(output: Record<string, unknown>) {
  const candidates = [
    output.fbx_model,
    output.fbx_url,
    output.pbr_model,
    output.model_url,
    output.model,
    ...(Array.isArray(output.model_urls) ? output.model_urls : []),
    output.base_model,
  ].filter((value): value is string => typeof value === 'string' && /^https?:\/\//i.test(value));
  return candidates.find(url => /\.fbx(?:\?|$)/i.test(url)) ?? candidates[0];
}
