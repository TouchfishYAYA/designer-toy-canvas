import Module from 'manifold-3d';
import wasmURL from 'manifold-3d/manifold.wasm?url';
import { Workspace } from './geometry.js';

const ready = Module({ locateFile: () => wasmURL }).then(module => { module.setup(); return new Workspace(module); });
self.onmessage = async ({ data: { request, action, args = [] } }) => {
  try {
    const workspace = await ready;
    if (!['demo', 'load', 'cut', 'makeKey', 'undo', 'reset'].includes(action)) throw new Error('未知操作。');
    const result = workspace[action](...args);
    const transfers = result.parts.flatMap(p => [p.positions.buffer, p.indices.buffer]);
    self.postMessage({ request, result }, transfers);
  } catch (error) {
    self.postMessage({ request, error: error.message || '计算失败，请检查模型。' });
  }
};
