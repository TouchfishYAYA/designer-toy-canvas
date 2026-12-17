// Draw in the detector's image space, before the 3D solver changes the pose.
export type Detection = {
  detector: "human17" | "cartoon22";
  count: number;
  width: number;
  height: number;
  points: Record<string, [number, number]>;
  joint_confidence?: Record<string, number>;
};
const styles = ["#5ae4dd", "#ffb36e", "#f3f6f7"];
const chains = [
  {
    color: 2,
    paths: [
      ["Hips", "Spine", "Spine1", "Spine2", "Neck", "Head"],
      ["LeftArm", "RightArm"],
      ["LeftUpLeg", "RightUpLeg"],
    ],
  },
  ...["Left", "Right"].map((side, color) => ({
    color,
    paths: [
      ["Spine2", side + "Shoulder", side + "Arm"],
      [side + "Arm", side + "ForeArm", side + "Hand"],
      [side + "Arm", side + "UpLeg"],
      ["Hips", side + "UpLeg", side + "Leg", side + "Foot", side + "ToeBase"],
    ],
  })),
];
export async function drawDetection(
  input: Blob,
  report: Detection,
): Promise<Blob> {
  const image = await createImageBitmap(input);
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext("2d")!;
  try {
    if (image.width !== report.width || image.height !== report.height)
      throw Error("识别结果与照片尺寸不匹配");
    ctx.drawImage(image, 0, 0);
  } finally {
    image.close();
  }
  const points = new Map<string, [number, number]>();
  for (const [name, [x, y]] of Object.entries(report.points)) {
    if (
      (report.joint_confidence?.[name] ?? 1) <= 0.2 ||
      !(x >= 0 && x <= 1 && y >= 0 && y <= 1) ||
      (x === 0 && y === 0)
    )
      continue;
    points.set(name, [x * canvas.width, y * canvas.height]);
  }
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const { color, paths } of chains)
    for (const chain of paths)
      for (let i = 1; i < chain.length; i++) {
        const a = points.get(chain[i - 1]),
          b = points.get(chain[i]);
        if (!a || !b) continue;
        ctx.beginPath();
        ctx.moveTo(...a);
        ctx.lineTo(...b);
        ctx.strokeStyle = "#17252b";
        ctx.lineWidth = 5;
        ctx.stroke();
        ctx.strokeStyle = styles[color];
        ctx.lineWidth = 2.8;
        ctx.stroke();
      }
  for (const [name, [x, y]] of points) {
    ctx.beginPath();
    ctx.arc(x, y, 3.8, 0, 2 * Math.PI);
    ctx.fillStyle =
      styles[name.startsWith("Left") ? 0 : name.startsWith("Right") ? 1 : 2];
    ctx.fill();
    ctx.strokeStyle = "#17252b";
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(Error("无法生成识别预览"))),
      "image/png",
    ),
  );
}
