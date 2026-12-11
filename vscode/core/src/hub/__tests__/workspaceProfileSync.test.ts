import expect from "expect";
import type { SyncResult } from "../../clients/ProfileSyncClient";
import type { RepositoryInfo } from "../../utilities/git";
import { syncWorkspaceProfiles, type ProfileSyncFolder } from "../workspaceProfileSync";

const folder = (name: string): ProfileSyncFolder => ({
  uri: `file:///work/${name}`,
  fsPath: `/work/${name}`,
});

const repo = (name: string): RepositoryInfo => ({
  repositoryRoot: `/work/${name}`,
  currentBranch: "main",
  remoteUrl: `github.com/example/${name}`,
  workspaceRelativePath: "",
});

const ok = (found: number, synced = found): SyncResult => ({
  success: true,
  profilesFound: found,
  profilesSynced: synced,
});

describe("syncWorkspaceProfiles", () => {
  const hubDir = (folderPath: string) => `${folderPath}/.konveyor/hub-profiles`;

  it("syncs every folder against its own repository into its own Hub profiles directory", async () => {
    const calls: Array<{ remoteUrl: string; syncDir: string }> = [];

    const result = await syncWorkspaceProfiles([folder("api"), folder("web")], {
      getRepositoryInfo: async (uri) => repo(uri.split("/").pop()!),
      getHubProfilesDir: hubDir,
      syncProfiles: async (repoInfo, syncDir) => {
        calls.push({ remoteUrl: repoInfo.remoteUrl, syncDir });
        return ok(2);
      },
    });

    expect(calls).toEqual([
      { remoteUrl: "github.com/example/api", syncDir: "/work/api/.konveyor/hub-profiles" },
      { remoteUrl: "github.com/example/web", syncDir: "/work/web/.konveyor/hub-profiles" },
    ]);
    expect(result.synced.map((s) => s.folder.fsPath)).toEqual(["/work/api", "/work/web"]);
    expect(result.profilesFound).toBe(4);
    expect(result.profilesSynced).toBe(4);
    expect(result.errors).toEqual([]);
  });

  it("skips folders that are not in a git repository with a remote", async () => {
    const result = await syncWorkspaceProfiles([folder("notes"), folder("api")], {
      getRepositoryInfo: async (uri) => (uri.endsWith("/api") ? repo("api") : null),
      getHubProfilesDir: hubDir,
      syncProfiles: async () => ok(1),
    });

    expect(result.skipped.map((f) => f.fsPath)).toEqual(["/work/notes"]);
    expect(result.synced.map((s) => s.folder.fsPath)).toEqual(["/work/api"]);
    expect(result.profilesSynced).toBe(1);
  });

  it("keeps syncing the other folders when one folder fails", async () => {
    const result = await syncWorkspaceProfiles([folder("api"), folder("web"), folder("batch")], {
      getRepositoryInfo: async (uri) => repo(uri.split("/").pop()!),
      getHubProfilesDir: hubDir,
      syncProfiles: async (repoInfo) => {
        if (repoInfo.remoteUrl.endsWith("/api")) {
          throw new Error("Multiple applications match this repository");
        }
        if (repoInfo.remoteUrl.endsWith("/web")) {
          return { success: false, profilesFound: 2, profilesSynced: 0, error: "Hub unavailable" };
        }
        return ok(3, 2);
      },
    });

    expect(result.errors).toEqual([
      {
        folder: folder("api"),
        message: "Multiple applications match this repository",
        thrown: true,
      },
      { folder: folder("web"), message: "Hub unavailable", thrown: false },
    ]);
    expect(result.synced.map((s) => s.folder.fsPath)).toEqual(["/work/web", "/work/batch"]);
    expect(result.profilesFound).toBe(5);
    expect(result.profilesSynced).toBe(2);
  });
});
