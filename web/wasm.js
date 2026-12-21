// Classic worker so the pinned UMD runtime can use importScripts.
let backend;
self.onmessage=async ({data})=>{
  try {
    if (data.config) {
      const {session,runtimeFiles}=await import('./engine.mjs');
      importScripts(data.config.dir+runtimeFiles[0]);
      backend=await session(self.ort,data.config,'wasm');
      self.postMessage({threads:backend.threads});
    } else {
      const result=await backend.run(data.inputs);
      self.postMessage(result,[result.y.buffer]);
    }
  } catch (error) { self.postMessage({error:String(error)}); }
};
