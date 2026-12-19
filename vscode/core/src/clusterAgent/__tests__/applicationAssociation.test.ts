import expect from "expect";
import type { HubApplication } from "../../clients/ProfileSyncClient";
import type { RepositoryInfo } from "../../utilities/git";
import {
  ASSOCIATION_STATE_KEY,
  rememberApplication,
  rememberedApplicationId,
  resolveWorkspaceApplication,
  type ApplicationLookup,
  type AssociationStore,
} from "../applicationAssociation";

function memoryStore(): AssociationStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: <T>(key: string) => data.get(key) as T | undefined,
    update: async (key: string, value: unknown) => {
      data.set(key, value);
    },
  };
}

const repo = (branch: string): RepositoryInfo => ({
  repositoryRoot: "/work/app",
  currentBranch: branch,
  remoteUrl: "github.com/org/app",
  workspaceRelativePath: "",
});

const main: HubApplication = { id: 1, name: "app-main" };
const release: HubApplication = { id: 2, name: "app-release" };

function lookup(apps: HubApplication[], match: () => HubApplication | null): ApplicationLookup {
  return {
    getApplication: async (id) => apps.find((a) => a.id === id) ?? null,
    findApplicationForWorkspace: async () => match(),
  };
}

const ambiguous = () => {
  throw new Error("Multiple Hub applications found with no path specified");
};

describe("application association", () => {
  it("resolves the remembered application on a run branch the Hub cannot match", async () => {
    const store = memoryStore();
    await rememberApplication(store, repo("konveyor/run-1"), "konveyor/run-1", release.id);

    const app = await resolveWorkspaceApplication(
      store,
      lookup([main, release], ambiguous),
      repo("konveyor/run-1"),
    );
    expect(app).toEqual(release);
  });

  it("uses the Hub's own match on branches without an association", async () => {
    const store = memoryStore();
    await rememberApplication(store, repo("konveyor/run-1"), "konveyor/run-1", release.id);

    const app = await resolveWorkspaceApplication(
      store,
      lookup([main, release], () => main),
      repo("main"),
    );
    expect(app).toEqual(main);
  });

  it("keys associations by repository, path and branch", async () => {
    const store = memoryStore();
    await rememberApplication(store, repo("b"), "b", 7);
    expect(rememberedApplicationId(store, repo("b"), "b")).toBe(7);
    expect(
      rememberedApplicationId(store, { ...repo("b"), workspaceRelativePath: "svc" }, "b"),
    ).toBe(undefined);
    expect(rememberedApplicationId(store, { ...repo("b"), remoteUrl: "github.com/o/x" }, "b")).toBe(
      undefined,
    );
  });

  it("forgets an application the Hub no longer has and falls back to matching", async () => {
    const store = memoryStore();
    await rememberApplication(store, repo("konveyor/run-1"), "konveyor/run-1", 99);

    const app = await resolveWorkspaceApplication(
      store,
      lookup([main], () => main),
      repo("konveyor/run-1"),
    );
    expect(app).toEqual(main);
    expect(store.data.get(ASSOCIATION_STATE_KEY)).toEqual({});
  });
});
