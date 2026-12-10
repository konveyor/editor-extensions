import path from "path-browserify";
import type { WorkspaceFolderRef } from "@editor-extensions/shared";

/**
 * A workspace folder: its `file://` URI, or the URI together with the folder's name in
 * the workspace. Without a name, the last segment of the folder's path is used.
 */
export type WorkspaceRoot = string | WorkspaceFolderRef;

/**
 * Normalizes a workspace root or file location to a forward-slash path without a
 * trailing slash. Accepts both `file://` URIs and plain file system paths.
 */
export function normalizeWorkspacePath(value: string): string {
  let normalized = (value || "").replace(/\\/g, "/");
  const isUri = normalized.startsWith("file:");
  if (normalized.startsWith("file:///")) {
    normalized = normalized.slice("file://".length);
  } else if (isUri) {
    normalized = normalized.slice("file:".length);
  }
  if (isUri) {
    try {
      normalized = decodeURIComponent(normalized); // "My%20Project" → "My Project"
    } catch {
      // leave a malformed escape as-is
    }
  }
  // "file:///C:/repo" becomes "/C:/repo"; drop the slash so it matches "C:/repo".
  if (/^\/[a-zA-Z]:\//.test(normalized)) {
    normalized = normalized.slice(1);
  }
  return normalized.replace(/\/$/, "");
}

// Windows drive paths are case-insensitive; POSIX paths are compared as-is.
function toComparable(value: string): string {
  return /^[a-zA-Z]:\//.test(value) ? value.toLowerCase() : value;
}

/**
 * Returns `filePath` relative to the workspace folder that contains it. When there is
 * more than one workspace folder, the folder's workspace name is prepended, as
 * `vscode.workspace.asRelativePath` does, so folders with the same directory name
 * (e.g. `/work/customer-a/app` and `/work/customer-b/app`) can still be told apart.
 * The longest matching root wins, so nested folders resolve to the innermost one.
 *
 * @returns the display path, or `undefined` if the file is not inside any workspace folder
 */
export function getWorkspaceRelativePath(
  filePath: string,
  workspaceRoots: WorkspaceRoot[],
): string | undefined {
  const normalizedPath = normalizeWorkspacePath(filePath);
  const comparablePath = toComparable(normalizedPath);
  const roots = workspaceRoots
    .map((root) => {
      const rootPath = normalizeWorkspacePath(typeof root === "string" ? root : root.uri);
      const name = (typeof root === "string" ? "" : root.name) || path.basename(rootPath);
      return { rootPath, name };
    })
    .filter((root) => root.rootPath);

  let match: { rootPath: string; name: string } | undefined;
  for (const root of roots) {
    if (
      comparablePath.startsWith(toComparable(root.rootPath) + "/") &&
      (!match || root.rootPath.length > match.rootPath.length)
    ) {
      match = root;
    }
  }
  if (!match) {
    return undefined;
  }

  const relativePath = normalizedPath.slice(match.rootPath.length + 1);
  return roots.length > 1 ? `${match.name}/${relativePath}` : relativePath;
}
