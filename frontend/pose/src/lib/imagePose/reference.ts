import { hashBytes } from './schema';
export type Crop = { left: number; top: number; right: number; bottom: number };
export const FULL_CROP: Crop = { left: 0, top: 0, right: 0, bottom: 0 };
/** Shared by the interactive preview and the actual image sent for observation. */
export function drawReferenceCrop(
  ctx: CanvasRenderingContext2D,
  image: CanvasImageSource,
  imageWidth: number,
  imageHeight: number,
  crop: Crop,
) {
  const size = ctx.canvas.width;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  const x = imageWidth * crop.left,
    y = imageHeight * crop.top;
  const w = imageWidth * (1 - crop.left - crop.right),
    h = imageHeight * (1 - crop.top - crop.bottom);
  const ratio = Math.min(size / w, size / h),
    width = w * ratio,
    height = h * ratio;
  ctx.drawImage(image, x, y, w, h, (size - width) / 2, (size - height) / 2, width, height);
}
export async function prepareReference(file: Blob, crop: Crop = FULL_CROP) {
  if (
    !file.size ||
    file.size > 10 * 1024 * 1024 ||
    !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
  )
    throw new Error('请选择小于 10 MB 的 PNG、JPEG 或 WebP 图片');
  if (
    Object.values(crop).some(x => !Number.isFinite(x) || x < 0 || x > 1) ||
    crop.left + crop.right >= 0.95 ||
    crop.top + crop.bottom >= 0.95
  )
    throw new Error('裁剪区域过小');
  const image = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    if (image.width * image.height > 36_000_000) throw new Error('图片超过 3600 万像素');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 512;
    drawReferenceCrop(canvas.getContext('2d')!, image, image.width, image.height, crop);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(b => (b ? resolve(b) : reject(new Error('图片准备失败'))), 'image/png'),
    );
    return { blob, hash: await hashBytes(await blob.arrayBuffer()) };
  } finally {
    image.close();
  }
}
