import { createConfigError, type ConfigError } from "@editor-extensions/shared";
import type { SyncResult } from "../clients/ProfileSyncClient";
import type { RepositoryInfo } from "../utilities/git";

/** A workspace folder to sync Hub profiles for. */
export interface ProfileSyncFolder {
  /** The folder as a `file://` URI, as `getRepositoryInfo` accepts it. */
  uri: string;
  /** The folder's file system path, where its Hub profiles directory lives. */
  fsPath: string;
  /** The workspace folder's name, shown when its sync fails. */
  name?: string;
}

/** The sync of one folder that belongs to a git repository with a remote. */
export interface FolderProfileSync {
  folder: ProfileSyncFolder;
  syncDir: string;
  result: SyncResult;
}

/** A folder whose sync failed, with the reason. */
export interface FolderProfileSyncError {
  folder: ProfileSyncFolder;
  message: string;
  /** True when the sync threw, false when it returned an unsuccessful result. */
  thrown: boolean;
}

export interface WorkspaceProfileSyncResult {
  /** One entry per folder that belongs to a git repository with a remote. */
  synced: FolderProfileSync[];
  /** Folders that are not in a git repository or whose repository has no remote. */
  skipped: ProfileSyncFolder[];
  errors: FolderProfileSyncError[];
  profilesFound: number;
  profilesSynced: number;
}

export interface WorkspaceProfileSyncDeps {
  getRepositoryInfo(folderUri: string): Promise<RepositoryInfo | null>;
  syncProfiles(repoInfo: RepositoryInfo, syncDir: string): Promise<SyncResult>;
  getHubProfilesDir(folderPath: string): string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Syncs Hub profiles for every workspace folder, each against its own git repository and into
 * its own Hub profiles directory, so that in a multi-root workspace the Hub application is
 * matched per folder instead of only for the first one. Folders run one after another, and a
 * folder that fails does not stop the others.
 */
export async function syncWorkspaceProfiles(
  folders: ProfileSyncFolder[],
  deps: WorkspaceProfileSyncDeps,
): Promise<WorkspaceProfileSyncResult> {
  const summary: WorkspaceProfileSyncResult = {
    synced: [],
    skipped: [],
    errors: [],
    profilesFound: 0,
    profilesSynced: 0,
  };

  for (const folder of folders) {
    try {
      const repoInfo = await deps.getRepositoryInfo(folder.uri);
      if (!repoInfo) {
        summary.skipped.push(folder);
        continue;
      }

      const syncDir = deps.getHubProfilesDir(folder.fsPath);
      const result = await deps.syncProfiles(repoInfo, syncDir);
      summary.synced.push({ folder, syncDir, result });
      summary.profilesFound += result.profilesFound;
      summary.profilesSynced += result.profilesSynced;
      if (!result.success) {
        summary.errors.push({
          folder,
          message: result.error ?? "Profile sync failed",
          thrown: false,
        });
      }
    } catch (error) {
      summary.errors.push({ folder, message: errorMessage(error), thrown: true });
    }
  }

  return summary;
}

function folderName(folder: ProfileSyncFolder): string {
  return folder.name || folder.fsPath.split(/[\\/]/).filter(Boolean).pop() || folder.fsPath;
}

/**
 * The Hub profile configuration error to show for a workspace sync, if any. A folder whose
 * sync failed is reported by name even when other folders synced, because its profiles are
 * missing from the totals and the sync would otherwise look successful.
 */
export function getProfileSyncConfigError(
  sync: WorkspaceProfileSyncResult,
): ConfigError | undefined {
  if (sync.errors.length > 0) {
    // Folders that reached Hub: every synced folder plus those whose sync threw.
    const attempted = sync.synced.length + sync.errors.filter((e) => e.thrown).length;
    return createConfigError.hubProfileSyncFoldersFailed(
      sync.errors.map(({ folder, message }) => ({ name: folderName(folder), error: message })),
      attempted,
    );
  }
  if (sync.profilesFound === 0) {
    // Either no application or the application has no profiles
    return createConfigError.noHubProfiles();
  }
  if (sync.profilesFound > sync.profilesSynced) {
    return createConfigError.hubProfileSyncFailed(
      sync.profilesFound - sync.profilesSynced,
      sync.profilesFound,
    );
  }
  return undefined;
}
