import * as fs from "fs";
import * as pathlib from "path";
import expect from "expect";
import AdmZip from "adm-zip";
import {
  buildLabelSelector,
  formatMigrationDirection,
  parseMigrationLabels,
} from "@editor-extensions/shared";

import { deserializeLLMMessages, hashFilteredAndSorted } from "../utils";

// The offline e2e tests replay tests/data/llm_cache.zip in demo mode. A cache
// hit returns before the model and the tracer are reached, so the run itself
// records nothing about the prompts it sent. What the run does prove is that
// each prompt hashed to an entry in this zip. These checks cover the rest:
// that every entry is keyed by the hash of its own input, and that the
// recorded prompts carry the migration hint the e2e profile should produce.
// Together they catch a prompt regression that a re-recorded cache would
// otherwise bake in.

const REPO_ROOT = pathlib.resolve(__dirname, "../../../../..");
const CACHE_ZIP = pathlib.join(REPO_ROOT, "tests/data/llm_cache.zip");
const TEST_REPOS = pathlib.join(REPO_ROOT, "tests/e2e/fixtures/test-repos.json");

// Entries outside the Get Solution workflow: the provider healthcheck and the
// searchFqdn tool cache. They are keyed differently and carry no hint.
const NON_WORKFLOW_DIRS = new Set(["healthcheck", "searchFqdn"]);

interface CacheEntry {
  path: string;
  input: string;
}

function readInputs(): CacheEntry[] {
  return new AdmZip(CACHE_ZIP)
    .getEntries()
    .filter((e) => !e.isDirectory && e.entryName.endsWith("/input.json"))
    .map((e) => ({ path: e.entryName, input: e.getData().toString("utf-8") }));
}

function isWorkflowEntry(entryPath: string): boolean {
  return !entryPath.split("/").some((part) => NON_WORKFLOW_DIRS.has(part));
}

function promptText(input: string): string {
  return deserializeLLMMessages(input)
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

describe("offline e2e LLM cache (tests/data/llm_cache.zip)", () => {
  const entries = readInputs();
  const workflowEntries = entries.filter((e) => isWorkflowEntry(e.path));
  const coolstore = JSON.parse(fs.readFileSync(TEST_REPOS, "utf-8")).coolstore;

  it("has workflow entries to check", () => {
    expect(workflowEntries.length).toBeGreaterThan(0);
  });

  it("holds nothing but cache entries", () => {
    const stray = new AdmZip(CACHE_ZIP)
      .getEntries()
      .filter((e) => !e.isDirectory && !/\/(input|output)(\.json)?$/.test(e.entryName))
      .map((e) => e.entryName);
    expect(stray).toEqual([]);
  });

  it("keys every LLM entry by the hash of its own input", () => {
    const mismatched = entries
      .filter((e) => !e.path.startsWith("searchFqdn/"))
      .filter((e) => {
        const dir = pathlib.posix.basename(pathlib.posix.dirname(e.path));
        return hashFilteredAndSorted(deserializeLLMMessages(e.input)) !== dir;
      })
      .map((e) => e.path);
    expect(mismatched).toEqual([]);
  });

  it("records the migration direction the coolstore profile produces", () => {
    const labels = parseMigrationLabels(buildLabelSelector(coolstore.sources, coolstore.targets));
    const direction = formatMigrationDirection(labels);
    expect(direction).not.toEqual("");
    const missing = workflowEntries.filter((e) => !promptText(e.input).includes(direction));
    expect(missing.map((e) => e.path)).toEqual([]);
  });

  // The regression this guards: a targets-only profile once recorded prompts
  // saying "migrating code from quarkus", and the replay kept passing.
  it("never tells the model it is migrating from a target", () => {
    const backwards = workflowEntries.flatMap((e) => {
      const text = promptText(e.input);
      return coolstore.targets
        .filter((t: string) => new RegExp(`\\bfrom ${t}\\b`).test(text))
        .map((t: string) => `${e.path}: "from ${t}"`);
    });
    expect(backwards).toEqual([]);
  });

  it("never puts the e2e profile name into a prompt", () => {
    expect(coolstore.profileName).toBeTruthy();
    const leaked = workflowEntries.filter((e) =>
      promptText(e.input).includes(coolstore.profileName),
    );
    expect(leaked.map((e) => e.path)).toEqual([]);
  });
});
