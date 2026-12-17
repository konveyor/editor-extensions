import * as fs from "fs";
import { Module } from "node:module";
import * as os from "os";
import * as pathlib from "path";
import expect from "expect";
import * as winston from "winston";
import { AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { IterableReadableStream } from "@langchain/core/utils/stream";
import { InMemoryCacheWithRevisions, type KaiModelProvider } from "@editor-extensions/agentic";
import { buildLabelSelector, type EnhancedIncident } from "@editor-extensions/shared";

import type { ExtensionState } from "../../../extensionState";
import type { AgentOrchestrator as AgentOrchestratorType } from "../agentOrchestrator";

// The orchestrator's UI side (commands, webview broadcast, file review) pulls in
// the whole extension, which the unit-test vscode mock cannot load. Stub those
// imports only; everything between the profile and the model stays real.
const UI_STUBS: Record<string, unknown> = {
  "../../commands": { executeExtensionCommand: () => Promise.resolve() },
  "./fileChangeRouter": { routeFileChange: () => Promise.resolve() },
  "./init": {
    suspendBroadcastHandlers: () => {},
    resumeBroadcastHandlers: () => {},
    pendingPermissions: new Map(),
  },
  "./toolPermissionHandler": { handlePermissionRequest: () => Promise.resolve() },
};

let AgentOrchestrator: typeof AgentOrchestratorType;
const realRequire = (Module.prototype as any).require;

// What the user picks in the profile editor has to be what the model is told.
// This drives a real Get Solution run (orchestrator, direct LLM client,
// workflow, templates) against a model provider that records every prompt it
// is sent, and checks the migration in those prompts against the profile.

const KAI_RESPONSE =
  "## Reasoning\nUse CDI.\n\n## Updated File\n\n```java\npublic class A {}\n```\n\n" +
  "## Additional Information\n\nNone.";

/** Records every prompt and answers each with a well-formed kai response. */
class RecordingModelProvider implements KaiModelProvider {
  readonly prompts: BaseMessage[][] = [];

  async invoke(input: any): Promise<AIMessage> {
    this.prompts.push(input as BaseMessage[]);
    return new AIMessage(KAI_RESPONSE);
  }

  async stream(input: any): Promise<IterableReadableStream<any>> {
    this.prompts.push(input as BaseMessage[]);
    return IterableReadableStream.fromAsyncGenerator(
      (async function* () {
        yield new AIMessageChunk(KAI_RESPONSE);
      })(),
    );
  }

  bindTools(): KaiModelProvider {
    return this;
  }

  toolCallsSupported(): boolean {
    return false;
  }

  toolCallsSupportedInStreaming(): boolean {
    return false;
  }
}

function text(messages: BaseMessage[]): string {
  return messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

interface Profile {
  id: string;
  name: string;
  labelSelector: string;
}

// Built the way ProfileEditorForm builds it from the user's choices.
function profile(id: string, name: string, sources: string[], targets: string[]): Profile {
  return { id, name, labelSelector: buildLabelSelector(sources, targets) };
}

async function runGetSolution(
  workspaceRoot: string,
  profiles: Profile[],
  activeProfileId: string,
  incidentsProfileName: string,
): Promise<RecordingModelProvider> {
  const provider = new RecordingModelProvider();
  let data: any = {
    workspaceRoot,
    profiles,
    activeProfileId,
    featureState: { agentMode: false },
    isFetchingSolution: false,
    chatMessages: [],
  };
  const state = {
    get data() {
      return data;
    },
    mutate: (recipe: (draft: any) => void) => {
      const draft = { ...data };
      recipe(draft);
      data = draft;
    },
    modelProvider: provider,
    kaiFsCache: new InMemoryCacheWithRevisions<string, string>(true),
    featureClients: new Map(),
    modifiedFiles: new Map(),
    hubConnectionManager: { getSolutionServerClient: () => undefined },
  } as unknown as ExtensionState;

  const incidents: EnhancedIncident[] = [
    {
      uri: pathlib.join(workspaceRoot, "A.java"),
      lineNumber: 1,
      message: "Replace javax.ejb with CDI",
      violationId: "ejb-01",
      ruleset_name: "quarkus/springboot",
      violation_name: "ejb-01",
      violation_category: "mandatory",
      activeProfileName: incidentsProfileName,
    } as EnhancedIncident,
  ];

  const logger = winston.createLogger({
    transports: [new winston.transports.Console({ silent: true })],
  });
  const orchestrator = new AgentOrchestrator(state, logger, incidents);
  // The workflow ends by waiting on the user; once the fix prompt has been
  // sent there is nothing left to observe.
  const run = orchestrator.run();
  const deadline = Date.now() + 10_000;
  while (provider.prompts.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await orchestrator.stop();
  await run;
  return provider;
}

describe("Get Solution prompts carry the profile's migration", () => {
  let workspaceRoot: string;

  before(async () => {
    (Module.prototype as any).require = function (id: string, ...args: any[]) {
      return id in UI_STUBS ? UI_STUBS[id] : realRequire.apply(this, [id, ...args]);
    };
    ({ AgentOrchestrator } = await import("../agentOrchestrator"));
    (Module.prototype as any).require = realRequire;
  });

  beforeEach(async () => {
    workspaceRoot = await fs.promises.mkdtemp(pathlib.join(os.tmpdir(), "migration-prompt-"));
    await fs.promises.writeFile(
      pathlib.join(workspaceRoot, "A.java"),
      "import javax.ejb.Stateless;\n@Stateless public class A {}\n",
    );
  });

  afterEach(async () => {
    await fs.promises.rm(workspaceRoot, { recursive: true, force: true });
  });

  // A decoy is the active profile in every case, so a run that reads the
  // wrong profile is caught as well as one that phrases it wrong.
  const decoy = profile("decoy", "Decoy", ["decoy-source"], ["decoy-target"]);

  const cases = [
    { shape: "sources and targets", sources: ["eap7"], targets: ["eap8", "quarkus"] },
    { shape: "targets only", sources: [], targets: ["cloud-readiness", "quarkus"] },
    { shape: "sources only", sources: ["java-ee"], targets: [] },
  ];

  for (const { shape, sources, targets } of cases) {
    it(`tells the model the user's migration: ${shape}`, async () => {
      const chosen = profile("chosen", "My Migration Profile", sources, targets);
      const provider = await runGetSolution(workspaceRoot, [decoy, chosen], decoy.id, chosen.name);

      expect(provider.prompts.length).toBeGreaterThan(0);
      for (const prompt of provider.prompts) {
        const sent = text(prompt);
        if (sources.length > 0) {
          expect(sent).toContain(`from ${sources.join(", ")}`);
        }
        if (targets.length > 0) {
          expect(sent).toContain(`to ${targets.join(", ")}`);
        }
        for (const t of targets) {
          expect(sent).not.toContain(`from ${t}`);
        }
        for (const s of sources) {
          expect(sent).not.toContain(`to ${s}`);
        }
        expect(sent).not.toContain("decoy-");
        expect(sent).not.toContain(chosen.name);
      }
    });
  }
});
