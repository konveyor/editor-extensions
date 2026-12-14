import expect from "expect";
import type { SyncResult } from "../../clients/ProfileSyncClient";
import type { RepositoryInfo } from "../../utilities/git";
import {
  getProfileSyncConfigError,
  syncWorkspaceProfiles,
  type ProfileSyncFolder,
} from "../workspaceProfileSync";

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

  describe("getProfileSyncConfigError", () => {
    it("reports a folder whose sync threw even when another folder synced", async () => {
      const sync = await syncWorkspaceProfiles(
        [
          { ...folder("api"), name: "api" },
          { ...folder("web"), name: "web" },
        ],
        {
          getRepositoryInfo: async (uri) => {
            if (uri.endsWith("/web")) {
              throw new Error("git: not a repository");
            }
            return repo("api");
          },
          getHubProfilesDir: hubDir,
          syncProfiles: async () => ok(2),
        },
      );

      // The totals alone look fully successful: the failed folder adds no profile counts.
      expect(sync.profilesFound).toBe(2);
      expect(sync.profilesSynced).toBe(2);
      expect(getProfileSyncConfigError(sync)).toEqual({
        type: "hub-profile-sync-failed",
        message: "Failed to sync Hub profiles for 1 of 2 workspace folders",
        error: "web: git: not a repository",
      });
    });

    it("names a folder by its path when it has no workspace folder name", async () => {
      const sync = await syncWorkspaceProfiles([folder("api")], {
        getRepositoryInfo: async () => repo("api"),
        getHubProfilesDir: hubDir,
        syncProfiles: async () => {
          throw new Error("Multiple applications match this repository");
        },
      });

      expect(getProfileSyncConfigError(sync)?.error).toBe(
        "api: Multiple applications match this repository",
      );
    });

    it("keeps the existing errors when every folder synced", async () => {
      const deps = (result: SyncResult) => ({
        getRepositoryInfo: async () => repo("api"),
        getHubProfilesDir: hubDir,
        syncProfiles: async () => result,
      });

      const none = await syncWorkspaceProfiles([folder("api")], deps(ok(0)));
      expect(getProfileSyncConfigError(none)?.type).toBe("no-hub-profiles");

      const partial = await syncWorkspaceProfiles([folder("api")], deps(ok(3, 2)));
      expect(getProfileSyncConfigError(partial)?.message).toBe(
        "Failed to sync 1 of 3 profiles from Hub",
      );

      const all = await syncWorkspaceProfiles([folder("api")], deps(ok(3)));
      expect(getProfileSyncConfigError(all)).toBeUndefined();
    });
  });
});
