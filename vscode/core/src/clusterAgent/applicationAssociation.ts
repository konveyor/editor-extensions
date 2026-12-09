/**
 * Which Hub application a run branch belongs to.
 *
 * The Hub matches a workspace to an application by repository URL, then by
 * branch. A repository registered as one application per branch (say `main`
 * and `release`) stops matching once you check out a run's migration branch:
 * no application names that branch, so the match is ambiguous. When the
 * extension checks out a run's branch it remembers the application the run
 * came from, and later lookups on that branch (profile sync, the cluster
 * commands) use it. Pure apart from the store, so it is unit tested.
 */
import type { HubApplication } from "../clients/ProfileSyncClient";
import type { RepositoryInfo } from "../utilities/git";

/** The subset of vscode.Memento this needs (the workspace state). */
export interface AssociationStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

/** The subset of ProfileSyncClient this needs. */
export interface ApplicationLookup {
  getApplication(applicationId: number): Promise<HubApplication | null>;
  findApplicationForWorkspace(repoInfo: RepositoryInfo): Promise<HubApplication | null>;
}

type RepoKey = Pick<RepositoryInfo, "remoteUrl" | "workspaceRelativePath">;

export const ASSOCIATION_STATE_KEY = "clusterAgent.applicationByBranch";

export function associationKey(repo: RepoKey, branch: string): string {
  return JSON.stringify([repo.remoteUrl, repo.workspaceRelativePath, branch]);
}

function entries(store: AssociationStore): Record<string, number> {
  return store.get<Record<string, number>>(ASSOCIATION_STATE_KEY) ?? {};
}

export function rememberedApplicationId(
  store: AssociationStore,
  repo: RepoKey,
  branch: string,
): number | undefined {
  return entries(store)[associationKey(repo, branch)];
}

export async function rememberApplication(
  store: AssociationStore,
  repo: RepoKey,
  branch: string,
  applicationId: number,
): Promise<void> {
  await store.update(ASSOCIATION_STATE_KEY, {
    ...entries(store),
    [associationKey(repo, branch)]: applicationId,
  });
}

export async function forgetApplication(
  store: AssociationStore,
  repo: RepoKey,
  branch: string,
): Promise<void> {
  const next = { ...entries(store) };
  delete next[associationKey(repo, branch)];
  await store.update(ASSOCIATION_STATE_KEY, next);
}

/**
 * The application remembered for the workspace's current branch, if there is
 * one and the Hub still has it. A remembered application the Hub no longer
 * has is forgotten.
 */
export async function rememberedApplication(
  store: AssociationStore,
  lookup: ApplicationLookup,
  repoInfo: RepositoryInfo,
): Promise<HubApplication | undefined> {
  const id = rememberedApplicationId(store, repoInfo, repoInfo.currentBranch);
  if (id === undefined) {
    return undefined;
  }
  const application = await lookup.getApplication(id);
  if (!application) {
    await forgetApplication(store, repoInfo, repoInfo.currentBranch);
    return undefined;
  }
  return application;
}

/** The remembered application for this branch, else the Hub's own match. */
export async function resolveWorkspaceApplication(
  store: AssociationStore,
  lookup: ApplicationLookup,
  repoInfo: RepositoryInfo,
): Promise<HubApplication | null> {
  return (
    (await rememberedApplication(store, lookup, repoInfo)) ??
    (await lookup.findApplicationForWorkspace(repoInfo))
  );
}
