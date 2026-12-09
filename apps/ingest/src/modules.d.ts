// Wrangler and the Cloudflare Vite plugin import .wasm as a compiled module and .bin as bytes.
declare module '*.wasm' {
  const module: WebAssembly.Module;
  export default module;
}
declare module '*.bin' {
  const data: ArrayBuffer;
  export default data;
}
