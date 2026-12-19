import expect from "expect";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import {
  discoverInTreeProfiles,
  discoverHubSyncedProfiles,
  discoverInTreeProfilesInRoots,
  discoverHubSyncedProfilesInRoots,
  getHubProfilesDir,
} from "../inTreeProfiles";

describe("discoverInTreeProfiles", () => {
  let tempDir: string;
  let profilesDir: string;

  beforeEach(async () => {
    // Create a temporary directory for testing
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "konveyor-test-"));
    profilesDir = path.join(tempDir, ".konveyor", "profiles");
  });

  afterEach(async () => {
    // Clean up temporary directory
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("should return empty array when .konveyor/profiles directory does not exist", async () => {
    const result = await discoverInTreeProfiles(tempDir);
    expect(result).toEqual([]);
  });

  it("should return empty array when .konveyor/profiles is empty", async () => {
    await fs.mkdir(profilesDir, { recursive: true });
    const result = await discoverInTreeProfiles(tempDir);
    expect(result).toEqual([]);
  });

  it("should discover and parse valid profile YAML files", async () => {
    const profileDir = path.join(profilesDir, "test-profile");
    await fs.mkdir(profileDir, { recursive: true });

    const profileYaml = `metadata:
  name: "Test Profile"
  id: "test-profile"
  source: "local"
  version: "1.0.0"
  readonly: false

spec:
  labelSelector: "konveyor.io/target=quarkus"
  customRules:
    - "./rulesets/custom-rules.yaml"
  useDefaultRules: true
`;

    await fs.writeFile(path.join(profileDir, "profile.yaml"), profileYaml);

    const result = await discoverInTreeProfiles(tempDir);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("test-profile");
    expect(result[0].name).toBe("Test Profile");
    expect(result[0].labelSelector).toBe("konveyor.io/target=quarkus");
    expect(result[0].useDefaultRules).toBe(true);
    expect(result[0].readOnly).toBe(false);
    expect(result[0].source).toBe("local");
    expect(result[0].version).toBe("1.0.0");

    // Verify custom rules paths are resolved to absolute
    expect(path.isAbsolute(result[0].customRules[0])).toBe(true);
    expect(result[0].customRules[0]).toContain("custom-rules.yaml");
  });

  it("should handle malformed YAML gracefully", async () => {
    const profileDir = path.join(profilesDir, "bad-profile");
    await fs.mkdir(profileDir, { recursive: true });

    const badYaml = "invalid: yaml: content:";
    await fs.writeFile(path.join(profileDir, "profile.yaml"), badYaml);

    const result = await discoverInTreeProfiles(tempDir);
    expect(result).toEqual([]);
  });

  it("should skip profiles with missing required fields", async () => {
    const profileDir = path.join(profilesDir, "incomplete-profile");
    await fs.mkdir(profileDir, { recursive: true });

    const incompleteYaml = `metadata:
  name: "Incomplete Profile"
  # Missing id field

spec:
  labelSelector: "konveyor.io/target=quarkus"
`;

    await fs.writeFile(path.join(profileDir, "profile.yaml"), incompleteYaml);

    const result = await discoverInTreeProfiles(tempDir);
    expect(result).toEqual([]);
  });

  it("should discover multiple profiles", async () => {
    // Create first profile
    const profile1Dir = path.join(profilesDir, "profile-1");
    await fs.mkdir(profile1Dir, { recursive: true });
    const profile1Yaml = `metadata:
  name: "Profile 1"
  id: "profile-1"
  source: "local"

spec:
  labelSelector: "konveyor.io/target=quarkus"
  useDefaultRules: true
`;
    await fs.writeFile(path.join(profile1Dir, "profile.yaml"), profile1Yaml);

    // Create second profile
    const profile2Dir = path.join(profilesDir, "profile-2");
    await fs.mkdir(profile2Dir, { recursive: true });
    const profile2Yaml = `metadata:
  name: "Profile 2"
  id: "profile-2"
  source: "local"

spec:
  labelSelector: "konveyor.io/target=eap8"
  customRules:
    - "./custom.yaml"
  useDefaultRules: false
`;
    await fs.writeFile(path.join(profile2Dir, "profile.yaml"), profile2Yaml);

    const result = await discoverInTreeProfiles(tempDir);

    expect(result).toHaveLength(2);
    const profileIds = result.map((p) => p.id).sort();
    expect(profileIds).toEqual(["profile-1", "profile-2"]);
  });

  it("should default useDefaultRules to true if not specified", async () => {
    const profileDir = path.join(profilesDir, "default-profile");
    await fs.mkdir(profileDir, { recursive: true });

    const profileYaml = `metadata:
  name: "Default Rules Profile"
  id: "default-profile"
  source: "local"

spec:
  labelSelector: "konveyor.io/target=quarkus"
`;

    await fs.writeFile(path.join(profileDir, "profile.yaml"), profileYaml);

    const result = await discoverInTreeProfiles(tempDir);

    expect(result[0].useDefaultRules).toBe(true);
  });

  it("should default readonly to false if not specified", async () => {
    const profileDir = path.join(profilesDir, "test-profile");
    await fs.mkdir(profileDir, { recursive: true });

    const profileYaml = `metadata:
  name: "Test Profile"
  id: "test-profile"
  source: "local"

spec:
  labelSelector: "konveyor.io/target=quarkus"
`;

    await fs.writeFile(path.join(profileDir, "profile.yaml"), profileYaml);

    const result = await discoverInTreeProfiles(tempDir);

    expect(result[0].readOnly).toBe(false);
  });

  it("should skip non-directory entries", async () => {
    await fs.mkdir(profilesDir, { recursive: true });

    // Create a valid profile directory
    const profileDir = path.join(profilesDir, "valid-profile");
    await fs.mkdir(profileDir);
    const profileYaml = `metadata:
  name: "Valid Profile"
  id: "valid-profile"
  source: "local"

spec:
  labelSelector: "konveyor.io/target=quarkus"
`;
    await fs.writeFile(path.join(profileDir, "profile.yaml"), profileYaml);

    // Create a file (not directory) in profiles dir - should be ignored
    await fs.writeFile(path.join(profilesDir, "not-a-profile.txt"), "some content");

    const result = await discoverInTreeProfiles(tempDir);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("valid-profile");
  });

  it("should handle empty customRules array", async () => {
    const profileDir = path.join(profilesDir, "no-custom-rules");
    await fs.mkdir(profileDir, { recursive: true });

    const profileYaml = `metadata:
  name: "No Custom Rules"
  id: "no-custom-rules"
  source: "local"

spec:
  labelSelector: "konveyor.io/target=quarkus"
  customRules: []
  useDefaultRules: true
`;

    await fs.writeFile(path.join(profileDir, "profile.yaml"), profileYaml);

    const result = await discoverInTreeProfiles(tempDir);

    expect(result[0].customRules).toEqual([]);
  });
});

describe("discoverHubSyncedProfiles", () => {
  let tempDir: string;
  let hubProfilesDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "konveyor-test-"));
    hubProfilesDir = path.join(tempDir, ".konveyor", "hub-profiles");
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("should return empty array when .konveyor/hub-profiles directory does not exist", async () => {
    const result = await discoverHubSyncedProfiles(tempDir);
    expect(result).toEqual([]);
  });

  it("should discover hub-synced profiles from .konveyor/hub-profiles/", async () => {
    const profileDir = path.join(hubProfilesDir, "42");
    await fs.mkdir(profileDir, { recursive: true });

    const profileYaml = `metadata:
  name: "Hub Profile"
  id: "42"
  source: "hub"
  readonly: true
  syncedAt: "2025-01-01T00:00:00.000Z"

spec:
  labelSelector: "konveyor.io/target=eap8"
  useDefaultRules: true
`;
    await fs.writeFile(path.join(profileDir, "profile.yaml"), profileYaml);

    // Add hub metadata to mark as hub-managed
    await fs.writeFile(
      path.join(profileDir, ".hub-metadata.json"),
      JSON.stringify({
        hubProfileId: 42,
        applicationId: 1,
        syncedAt: "2025-01-01T00:00:00.000Z",
        isHubManaged: true,
      }),
    );

    const result = await discoverHubSyncedProfiles(tempDir);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("42");
    expect(result[0].name).toBe("Hub Profile");
    expect(result[0].source).toBe("hub");
    expect(result[0].readOnly).toBe(true);
  });

  it("should not find hub profiles in .konveyor/profiles/ (user directory)", async () => {
    // Put a profile in the user directory, NOT the hub directory
    const userProfilesDir = path.join(tempDir, ".konveyor", "profiles", "user-profile");
    await fs.mkdir(userProfilesDir, { recursive: true });

    const profileYaml = `metadata:
  name: "User Profile"
  id: "user-profile"
  source: "local"

spec:
  labelSelector: "konveyor.io/target=quarkus"
`;
    await fs.writeFile(path.join(userProfilesDir, "profile.yaml"), profileYaml);

    const result = await discoverHubSyncedProfiles(tempDir);
    expect(result).toEqual([]);
  });
});

describe("getHubProfilesDir", () => {
  it("should return the correct hub profiles directory path", () => {
    const result = getHubProfilesDir("/workspace");
    expect(result).toBe(path.join("/workspace", ".konveyor", "hub-profiles"));
  });
});

describe("multi-root profile discovery", () => {
  let tempDir: string;
  let rootA: string;
  let rootB: string;

  const writeProfile = async (root: string, dir: string, id: string, name: string) => {
    const profileDir = path.join(root, ".konveyor", dir, id);
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, "profile.yaml"),
      `metadata:
  name: "${name}"
  id: "${id}"

spec:
  labelSelector: "konveyor.io/target=quarkus"
`,
    );
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "konveyor-multiroot-"));
    rootA = path.join(tempDir, "service-a");
    rootB = path.join(tempDir, "service-b");
    await fs.mkdir(rootA, { recursive: true });
    await fs.mkdir(rootB, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("should return no profiles for no workspace folders", async () => {
    expect(await discoverInTreeProfilesInRoots([])).toEqual([]);
    expect(await discoverHubSyncedProfilesInRoots([])).toEqual([]);
  });

  it("should discover in-tree profiles from every folder, in folder order", async () => {
    await writeProfile(rootA, "profiles", "profile-a", "Profile A");
    await writeProfile(rootB, "profiles", "profile-b", "Profile B");

    const result = await discoverInTreeProfilesInRoots([rootA, rootB]);

    expect(result.map((p) => p.id)).toEqual(["profile-a", "profile-b"]);
  });

  it("should find profiles in a folder other than the first", async () => {
    await writeProfile(rootB, "profiles", "only-in-b", "Only in B");

    const result = await discoverInTreeProfilesInRoots([rootA, rootB]);

    expect(result.map((p) => p.id)).toEqual(["only-in-b"]);
  });

  it("should keep a profile id defined in two folders once, from the first folder", async () => {
    await writeProfile(rootA, "profiles", "shared", "Shared from A");
    await writeProfile(rootB, "profiles", "shared", "Shared from B");

    const result = await discoverInTreeProfilesInRoots([rootA, rootB]);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("Shared from A");
  });

  it("should discover hub-synced profiles from every folder", async () => {
    await writeProfile(rootA, "hub-profiles", "hub-a", "Hub A");
    await writeProfile(rootB, "hub-profiles", "hub-b", "Hub B");

    const result = await discoverHubSyncedProfilesInRoots([rootA, rootB]);

    expect(result.map((p) => p.id)).toEqual(["hub-a", "hub-b"]);
  });

  it("should not mix in-tree and hub-synced profiles", async () => {
    await writeProfile(rootA, "profiles", "local-a", "Local A");
    await writeProfile(rootB, "hub-profiles", "hub-b", "Hub B");

    expect((await discoverInTreeProfilesInRoots([rootA, rootB])).map((p) => p.id)).toEqual([
      "local-a",
    ]);
    expect((await discoverHubSyncedProfilesInRoots([rootA, rootB])).map((p) => p.id)).toEqual([
      "hub-b",
    ]);
  });
});
