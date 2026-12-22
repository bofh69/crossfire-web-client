declare module "*.css";
declare module "@fontsource/*" {}
declare module "@fontsource-variable/*" {}
declare module "virtual:dependencies" {
  import type { DependencyInfo } from "./lib/dependency_info";
  /** Packages shipped in the client, with their license texts. */
  export const bundled: DependencyInfo[];
  /** Packages only used to build and test the client. */
  export const buildTools: DependencyInfo[];
}
