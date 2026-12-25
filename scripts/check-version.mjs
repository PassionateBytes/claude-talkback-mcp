// Fails when the plugin manifest and package.json disagree on the version. Plugin
// users only get an update when the manifest's version changes.
import { readFileSync } from "node:fs";

const version = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8")).version;
const pkg = version("package.json");
const plugin = version(".claude-plugin/plugin.json");
if (pkg !== plugin) {
  console.error(`Version mismatch: package.json is ${pkg}, .claude-plugin/plugin.json is ${plugin}.`);
  process.exit(1);
}
