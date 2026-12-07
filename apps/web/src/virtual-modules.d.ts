declare module "virtual:oss-list" {
  /** npm packages that ship in the web bundle (generated at build time by vite-plugin-notices.ts). */
  const list: readonly { name: string; version: string; license: string }[];
  export default list;
}
