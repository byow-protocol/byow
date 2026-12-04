// esbuild inlines .html files as strings (check/build.mjs).
declare module "*.html" {
  const html: string;
  export default html;
}
