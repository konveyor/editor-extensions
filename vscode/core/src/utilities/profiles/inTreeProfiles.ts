import * as path from "path";
import * as fs from "fs/promises";
import * as yaml from "js-yaml";
import { AnalysisProfile } from "@editor-extensions/shared";

const PROFILES_DIR = ".konveyor/profiles";
const HUB_PROFILES_DIR = ".konveyor/hub-profiles";

interface ProfileYamlMetadata {
  name: string;
  id: string;
  source?: "local" | "hub" | "bundled";
  version?: string;
  readonly?: boolean;
  syncedAt?: string;
}

interface ProfileYamlSpec {
  labelSelector: string;
  customRules?: string[];
  useDefaultRules?: boolean;
}

interface ProfileYaml {
  metadata: ProfileYamlMetadata;
  spec: ProfileYamlSpec;
}

/**
 * Discovers all profile.yaml files in a given profiles directory.
 * Each subdirectory is expected to contain a profile.yaml file.
 */
async function discoverProfilesInDirectory(profilesPath: string): Promise<AnalysisProfile[]> {
  try {
    const stat = await fs.stat(profilesPath);
    if (!stat.isDirectory()) {
      return [];
    }
  } catch {
    // Directory doesn't exist
    return [];
  }

  try {
    const entries = await fs.readdir(profilesPath, { withFileTypes: true });
    const profiles: AnalysisProfile[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const profileDir = path.join(profilesPath, entry.name);
      const profileYamlPath = path.join(profileDir, "profile.yaml");

      try {
        const profileContent = await fs.readFile(profileYamlPath, "utf-8");
        const profile = parseProfileYaml(profileContent, profileDir);
        if (profile) {
          // Check for .hub-metadata.json to mark Hub-synced profiles as read-only
          const hubMetadataPath = path.join(profileDir, ".hub-metadata.json");
          try {
            await fs.access(hubMetadataPath);
            // Hub-managed profile - force read-only and set source
            profile.readOnly = true;
            profile.source = "hub";
          } catch {
            // No hub metadata, profile is local (readOnly already set from YAML)
          }
          profiles.push(profile);
        }
      } catch (error) {
        console.warn(`Failed to load profile from ${profileYamlPath}:`, error);
        // Continue to next profile
      }
    }

    return profiles;
  } catch (error) {
    console.error(`Failed to read profiles directory ${profilesPath}:`, error);
    return [];
  }
}

/**
 * Discovers all profile.yaml files in .konveyor/profiles/ directory (user-managed)
 */
export async function discoverInTreeProfiles(workspaceRoot: string): Promise<AnalysisProfile[]> {
  return discoverProfilesInDirectory(path.join(workspaceRoot, PROFILES_DIR));
}

/**
 * Discovers hub-synced profiles from .konveyor/hub-profiles/ directory.
 * This directory is exclusively managed by the extension for hub-synced profiles.
 */
export async function discoverHubSyncedProfiles(workspaceRoot: string): Promise<AnalysisProfile[]> {
  return discoverProfilesInDirectory(path.join(workspaceRoot, HUB_PROFILES_DIR));
}

/**
 * Profiles found in several workspace folders, each id kept once: the first
 * folder that has it wins, in workspace folder order. A multi-root workspace
 * can hold two checkouts of the same repository, with the same profiles.
 */
function keepFirstById(profiles: AnalysisProfile[]): AnalysisProfile[] {
  const seen = new Set<string>();
  return profiles.filter((profile) => {
    if (seen.has(profile.id)) {
      console.warn(
        `Profile id "${profile.id}" is defined in more than one workspace folder; using the first`,
      );
      return false;
    }
    seen.add(profile.id);
    return true;
  });
}

/**
 * In-tree profiles of every workspace folder (.konveyor/profiles/), in folder
 * order. Before multi-root support only the first folder was read.
 */
export async function discoverInTreeProfilesInRoots(
  workspaceRoots: string[],
): Promise<AnalysisProfile[]> {
  const perRoot = await Promise.all(workspaceRoots.map((root) => discoverInTreeProfiles(root)));
  return keepFirstById(perRoot.flat());
}

/**
 * Hub-synced profiles of every workspace folder (.konveyor/hub-profiles/), in
 * folder order.
 */
export async function discoverHubSyncedProfilesInRoots(
  workspaceRoots: string[],
): Promise<AnalysisProfile[]> {
  const perRoot = await Promise.all(workspaceRoots.map((root) => discoverHubSyncedProfiles(root)));
  return keepFirstById(perRoot.flat());
}

/**
 * Returns the absolute path to the hub-synced profiles directory.
 */
export function getHubProfilesDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, HUB_PROFILES_DIR);
}

/**
 * Parses YAML content and transforms to AnalysisProfile interface
 */
function parseProfileYaml(yamlContent: string, profileDir: string): AnalysisProfile | null {
  try {
    const parsed = yaml.load(yamlContent) as ProfileYaml;

    // Check if YAML is null or not an object
    if (!parsed || typeof parsed !== "object") {
      console.warn("Profile YAML is empty or invalid");
      return null;
    }

    // Validate required fields
    if (!parsed.metadata || !parsed.spec) {
      console.warn("Profile YAML missing required metadata or spec sections");
      return null;
    }

    if (!parsed.metadata.id || !parsed.metadata.name) {
      console.warn("Profile YAML missing required metadata.id or metadata.name");
      return null;
    }

    if (parsed.spec.labelSelector === undefined) {
      console.warn("Profile YAML missing required spec.labelSelector");
      return null;
    }

    // Resolve custom rules paths
    const customRules = parsed.spec.customRules
      ? resolveCustomRulePaths(parsed.spec.customRules, profileDir)
      : [];

    // Transform to AnalysisProfile interface
    const profile: AnalysisProfile = {
      id: String(parsed.metadata.id),
      name: parsed.metadata.name,
      labelSelector: parsed.spec.labelSelector,
      customRules,
      useDefaultRules: parsed.spec.useDefaultRules ?? true,
      readOnly: parsed.metadata.readonly ?? false,
      source: parsed.metadata.source ?? "local",
      version: parsed.metadata.version,
      syncedAt: parsed.metadata.syncedAt,
    };

    return profile;
  } catch (error) {
    console.error("Failed to parse profile YAML:", error);
    return null;
  }
}

/**
 * Resolves relative customRules paths to absolute paths
 */
function resolveCustomRulePaths(customRules: string[], profileDir: string): string[] {
  return customRules.map((rulePath) => {
    // If path is already absolute, return as-is
    if (path.isAbsolute(rulePath)) {
      return rulePath;
    }
    // Resolve relative to profile directory
    return path.resolve(profileDir, rulePath);
  });
}
