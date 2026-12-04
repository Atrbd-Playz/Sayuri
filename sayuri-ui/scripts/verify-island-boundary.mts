import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");
const sourceRoot = path.join(projectRoot, "src");
const entry = path.join(sourceRoot, "island", "main.tsx");
const blocked = [
  path.join(sourceRoot, "pages") + path.sep,
  path.join(sourceRoot, "features", "settings") + path.sep,
  path.join(sourceRoot, "App.css"),
];
const extensions = [".ts", ".tsx", ".js", ".jsx", ".css"];
const imports = /(?:import|export)\s+(type\s+)?(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;
const visited = new Set<string>();

async function visit(file: string) {
  const resolved = path.resolve(file);
  if (visited.has(resolved)) return;
  visited.add(resolved);

  if (blocked.some((path) => resolved === path || resolved.startsWith(path))) {
    throw new Error(`Island dependency crosses the dashboard boundary: ${path.relative(projectRoot, resolved)}`);
  }

  let source: string;
  try {
    source = await readFile(resolved, "utf8");
  } catch {
    throw new Error(`Island dependency does not exist: ${path.relative(projectRoot, resolved)}`);
  }

  for (const match of source.matchAll(imports)) {
    if (match[1]) continue;
    const specifier = match[2] ?? match[3];
    if (!specifier.startsWith(".")) continue;
    const base = path.resolve(path.dirname(resolved), specifier);
    const candidates = [base, ...extensions.map((extension) => base + extension)];
    let dependency: string | undefined;
    for (const candidate of candidates) {
      try {
        await access(candidate);
        dependency = candidate;
        break;
      } catch {
        continue;
      }
    }
    if (!dependency) {
      throw new Error(`Could not resolve island import "${specifier}" from ${path.relative(projectRoot, resolved)}`);
    }
    await visit(dependency);
  }
}

await visit(entry);
console.log(`Island dependency boundary verified (${visited.size} local modules).`);
