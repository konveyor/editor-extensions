import path from "path-browserify";
import { Incident } from "@editor-extensions/shared";

export function getIncidentFile(incident: Incident): string {
  return path.basename(incident.uri.replace(/\\/g, "/"));
}

/**
 * `fullPath` without the `root` prefix, matched case-insensitively (a Windows
 * drive letter can be `C:` on one side and `c:` on the other) but returned
 * in the file's own casing: lower-casing the whole path for the comparison
 * used to lower-case what is shown too (#514). `undefined` when `fullPath` is not
 * under `root`.
 */
function stripRootPrefix(fullPath: string, root: string): string | undefined {
  if (fullPath.slice(0, root.length).toLocaleLowerCase() !== root.toLocaleLowerCase()) {
    return undefined;
  }
  return fullPath.slice(root.length);
}

// The assumption baked into this function is that both incident.uri and workspaceRoot have
// a `file://` prefix. This function simply returns the dirname relative to the workspace root.
export function getIncidentRelativeDir(incident: Incident, workspaceRoot: string): string {
  const normalizedRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/$/, "");
  const dir = path.dirname(incident.uri.replace(/\\/g, "/"));

  if (dir.toLocaleLowerCase() === normalizedRoot.toLocaleLowerCase()) {
    return "";
  }
  return stripRootPrefix(dir, normalizedRoot + "/") ?? dir;
}

export function getIncidentRelativePath(incident: Incident, workspaceRoot: string): string {
  const normalizedRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/$/, "");
  const normalizedIncidentPath = incident.uri.replace(/\\/g, "/");

  // Match the root only at a directory boundary: a bare prefix would let root
  // `file:///work/app` strip the front of `file:///work/app-tests/Main.java`
  // and show `-tests/Main.java`.
  const relative = stripRootPrefix(normalizedIncidentPath, normalizedRoot + "/");
  return relative === undefined ? normalizedIncidentPath : "/" + relative;
}
