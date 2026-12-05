import fs from "node:fs";
import path from "node:path";

// The single path guard used by every tool that touches the filesystem.

export class ToolInputError extends Error {}

/** Normalise a model-supplied relative path to forward-slash form ("src/a.ts"). */
export function normaliseRelPath(relPath: string): string {
  // Strip only a leading "./" — never the dot of a dotfile like ".env".
  return path.posix.normalize(relPath.replace(/\\/g, "/")).replace(/^(\.\/)+/, "") || ".";
}

/**
 * Resolve a model-supplied relative path to an absolute path that is guaranteed
 * to stay inside the workspace, including after resolving symlinks.
 */
export function resolveInsideWorkspace(workspaceRoot: string, relPath: string): string {
  if (relPath.includes("\0")) throw new ToolInputError("Path contains a NUL byte.");
  if (path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath) || relPath.startsWith("/") || relPath.startsWith("\\")) {
    throw new ToolInputError(`Absolute paths are not allowed: ${relPath}`);
  }
  const root = fs.realpathSync(workspaceRoot);
  const target = path.resolve(root, relPath);
  assertWithin(root, target, relPath);
  // Resolve symlinks on the deepest existing ancestor so a link can't point outside.
  let existing = target;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  assertWithin(root, fs.realpathSync(existing), relPath);
  // A dangling symlink at the target itself would also be followed on write.
  try {
    if (fs.lstatSync(target).isSymbolicLink()) {
      const linkTarget = path.resolve(path.dirname(target), fs.readlinkSync(target));
      assertWithin(root, linkTarget, relPath);
    }
  } catch (err) {
    if (err instanceof ToolInputError) throw err;
  }
  return target;
}

function assertWithin(root: string, candidate: string, original: string): void {
  const rel = path.relative(root, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ToolInputError(`Path escapes the workspace: ${original}`);
  }
}
