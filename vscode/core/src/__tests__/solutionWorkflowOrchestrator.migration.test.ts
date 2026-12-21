import { Module } from "node:module";
import expect from "expect";
import * as pathlib from "path";
import * as winston from "winston";
import { buildLabelSelector, type EnhancedIncident } from "@editor-extensions/shared";

import type { ExtensionState } from "../extensionState";
import type { SolutionWorkflowOrchestrator as OrchestratorType } from "../solutionWorkflowOrchestrator";

// The orchestrator imports ./commands, which pulls in the whole extension
// (data loading, webview commands, glob). None of it runs in this test, so
// stub that import during load; everything between the profile and the
// workflow input stays real.
const UI_STUBS: Record<string, unknown> = {
  "./commands": {
    executeExtensionCommand: () => Promise.resolve(),
    executeDeferredWorkflowDisposal: () => {},
  },
};

let SolutionWorkflowOrchestrator: typeof OrchestratorType;
const realRequire = (Module.prototype as any).require;

// The incidents carry the name of the profile that produced them, and the
// workflow input's migration labels must come from that profile's label
// selector (falling back to the active profile), never from its display
// name. The display name reaching the prompt is exactly the bug this
// guards: "migrating code from New Profile".

interface CapturedInput {
  migrationSources?: string[];
  migrationTargets?: string[];
  [key: string]: unknown;
}

// Built the way ProfileEditorForm builds it from the user's choices.
function profile(id: string, name: string, sources: string[], targets: string[]): any {
  return { id, name, labelSelector: buildLabelSelector(sources, targets) };
}

function incident(activeProfileName: string): EnhancedIncident {
  return {
    uri: pathlib.join("/tmp", "A.java"),
    lineNumber: 1,
    message: "Replace javax.ejb with CDI",
    violationId: "ejb-01",
    ruleset_name: "quarkus/springboot",
    violation_name: "ejb-01",
    violation_category: "mandatory",
    activeProfileName,
  } as EnhancedIncident;
}

async function runInput(
  profiles: any[],
  activeProfileId: string,
  incidentsProfileName: string | undefined,
): Promise<CapturedInput> {
  const data: any = {
    profiles,
    activeProfileId,
    isWaitingForUserInteraction: false,
    isFetchingSolution: false,
    configErrors: [],
    chatMessages: [],
  };
  const state = {
    data,
    mutateSolutionWorkflow: (recipe: (draft: any) => void) => recipe(data),
    mutateChatMessages: (recipe: (draft: any) => void) => recipe(data),
  } as unknown as ExtensionState;

  const logger = winston.createLogger({
    transports: [new winston.transports.Console({ silent: true })],
  });
  const orchestrator = new SolutionWorkflowOrchestrator(state, logger, [
    incident(incidentsProfileName ?? ""),
  ]);

  const captured: CapturedInput = {};
  (orchestrator as any).workflow = {
    run: async (input: any) => {
      Object.assign(captured, input);
    },
  };
  (orchestrator as any).queueManager = { getQueueLength: () => 0 };
  await (orchestrator as any).executeWorkflow();
  return captured;
}

describe("Get Solution workflow input carries the profile's migration", () => {
  before(async () => {
    (Module.prototype as any).require = function (id: string, ...args: any[]) {
      return id in UI_STUBS ? UI_STUBS[id] : realRequire.apply(this, [id, ...args]);
    };
    ({ SolutionWorkflowOrchestrator } = await import("../solutionWorkflowOrchestrator"));
    (Module.prototype as any).require = realRequire;
  });

  // A decoy is the active profile in every case, so a run that reads the
  // wrong profile fails too, not just one that phrases it wrong.
  const decoy = () => profile("decoy-id", "Decoy", ["decoy-source"], ["decoy-target"]);

  const cases = [
    { shape: "sources and targets", sources: ["eap7"], targets: ["eap8", "quarkus"] },
    { shape: "targets only", sources: [], targets: ["cloud-readiness", "quarkus"] },
    { shape: "sources only", sources: ["java-ee"], targets: [] },
  ];

  for (const { shape, sources, targets } of cases) {
    it(`derives the migration from the incidents' profile: ${shape}`, async () => {
      const chosen = profile("chosen-id", "My Migration Profile", sources, targets);
      const input = await runInput([decoy(), chosen], "decoy-id", chosen.name);

      expect(input.migrationSources).toEqual(sources);
      expect(input.migrationTargets).toEqual(targets);
      // The display name must not stand in for a direction anywhere.
      expect(input).not.toHaveProperty("migrationHint");
      expect(input.migrationSources).not.toContain(chosen.name);
      expect(input.migrationTargets).not.toContain(chosen.name);
    });
  }

  it("falls back to the active profile when the incidents' profile is unknown", async () => {
    const active = profile("active-id", "Active Profile", ["java-ee"], ["quarkus"]);
    const input = await runInput([decoy(), active], "active-id", "Some Other Profile");

    expect(input.migrationSources).toEqual(["java-ee"]);
    expect(input.migrationTargets).toEqual(["quarkus"]);
  });

  it("a profile without labels gives no migration direction, not its name", async () => {
    const bare = profile("bare-id", "New Profile", [], []);
    const input = await runInput([bare], "bare-id", "New Profile");

    expect(input.migrationSources).toEqual([]);
    expect(input.migrationTargets).toEqual([]);
    expect(input).not.toHaveProperty("migrationHint");
    expect(input.migrationSources).not.toContain("New Profile");
    expect(input.migrationTargets).not.toContain("New Profile");
  });
});
