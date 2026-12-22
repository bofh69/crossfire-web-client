import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import type { DependencyInfo } from "./src/lib/dependency_info.ts";

const VIRTUAL_ID = "virtual:dependencies";
const RESOLVED_ID = "\0" + VIRTUAL_ID;

/**
 * Packages from devDependencies whose code ends up in the built client.
 * Svelte compiles the components into code that imports its runtime.
 */
const BUNDLED_DEV_DEPENDENCIES = ["svelte"];

interface PackageJson {
  name: string;
  version: string;
  license?: string;
  homepage?: string;
  repository?: string | { url?: string; directory?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readJson(file: string): PackageJson {
  return JSON.parse(readFileSync(file, "utf8")) as PackageJson;
}

/** Turns the forms npm allows in "repository" into a browsable URL. */
function repositoryUrl(repository: PackageJson["repository"]): string {
  const raw = typeof repository === "string" ? repository : repository?.url;
  if (!raw) return "";
  let url = raw
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^github:/, "")
    .replace(/\.git$/, "");
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
  const directory =
    typeof repository === "object" ? repository.directory : undefined;
  if (directory && url.startsWith("https://github.com/")) {
    url += `/tree/HEAD/${directory}`;
  }
  return url;
}

function readLicenseText(dir: string): string | undefined {
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)/i.test(f));
  return file ? readFileSync(path.join(dir, file), "utf8").trim() : undefined;
}

function describe(
  root: string,
  name: string,
  withText: boolean,
): DependencyInfo {
  const dir = path.join(root, "node_modules", name);
  const pkg = readJson(path.join(dir, "package.json"));
  const repository = repositoryUrl(pkg.repository);
  return {
    name,
    version: pkg.version,
    license: pkg.license ?? "",
    homepage: pkg.homepage?.replace(/#readme$/, "") ?? repository,
    repository,
    ...(withText ? { licenseText: readLicenseText(dir) } : {}),
  };
}

/**
 * Provides `virtual:dependencies`, which lists the npm packages the client
 * is built with: `bundled` are shipped in the client and carry their
 * license texts, `buildTools` are only used to build and test it.
 */
export function dependencies(): Plugin {
  let root = process.cwd();
  return {
    name: "crossfire-dependencies",
    configResolved(config) {
      root = config.root;
    },
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    load(id) {
      if (id !== RESOLVED_ID) return undefined;
      const pkg = readJson(path.join(root, "package.json"));
      const devNames = Object.keys(pkg.devDependencies ?? {});
      const bundledNames = [
        ...Object.keys(pkg.dependencies ?? {}),
        ...devNames.filter((n) => BUNDLED_DEV_DEPENDENCIES.includes(n)),
      ].sort();
      const buildNames = devNames
        .filter((n) => !BUNDLED_DEV_DEPENDENCIES.includes(n))
        .sort();
      const bundled = bundledNames.map((n) => describe(root, n, true));
      const buildTools = buildNames.map((n) => describe(root, n, false));
      return (
        `export const bundled = ${JSON.stringify(bundled)};\n` +
        `export const buildTools = ${JSON.stringify(buildTools)};\n`
      );
    },
  };
}
