import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
  files: string[];
};
const lock = JSON.parse(readFileSync(new URL("../npm-shrinkwrap.json", import.meta.url), "utf8")) as {
  packages: Record<string, { version: string }>;
};

describe("what users install", () => {
  const deps = { ...pkg.dependencies, ...pkg.optionalDependencies };

  it("pins every runtime dependency to the exact version that was tested", () => {
    for (const [name, version] of Object.entries(deps)) expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("ships the lockfile, and it agrees with the pins", () => {
    expect(pkg.files).toContain("npm-shrinkwrap.json");
    for (const [name, version] of Object.entries(deps)) expect(lock.packages[`node_modules/${name}`]?.version, name).toBe(version);
  });
});
