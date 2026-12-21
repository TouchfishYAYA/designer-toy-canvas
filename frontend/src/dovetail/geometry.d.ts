import type { DovetailCut } from "../api";
export interface KeyParams { scale: number; height: number; taper: number; gap: number; x: number; y: number; flip: boolean }
export const DEFAULT_KEY: KeyParams;
export const KEY_TRIANGLES: number[];
export function keySpec(cut: Pick<DovetailCut, "center" | "radius" | "n" | "u" | "v">, params: KeyParams): {
  width: number; depth: number; height: number; taper: number; gap: number; matrix: number[]; flip: boolean;
};
export function keyVertices(spec: ReturnType<typeof keySpec>, enlarge?: number): number[];
