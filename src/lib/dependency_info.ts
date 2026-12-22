/**
 * What the About dialog shows about one npm package. The list is made at
 * build time by vite-plugin-dependencies.ts as `virtual:dependencies`.
 */
export interface DependencyInfo {
  /** Package name, such as `svelte`. */
  name: string;
  /** Installed version. */
  version: string;
  /** SPDX license expression from package.json. */
  license: string;
  /** The project's web site, or its repository when it has none. */
  homepage: string;
  /** Browsable URL of the source repository, or "". */
  repository: string;
  /** The package's license file; only set for packages in the bundle. */
  licenseText?: string;
}
