import { createEngine } from './geometry.js?v=seam-keys';
const ready=createEngine();
self.onmessage=async ({data})=>{
  try {
    const engine=await ready;
    if (!['reset','load','cutLocal','key','scale','undo'].includes(data.type)) throw Error('未知操作');
    const state=engine[data.type](data.payload || {});
    self.postMessage({requestId:data.requestId,state});
  } catch(error) { self.postMessage({requestId:data.requestId,error:error.message || String(error)}); }
};
