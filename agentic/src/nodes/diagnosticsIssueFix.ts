import { Logger } from "winston";
import {
  type AIMessageChunk,
  AIMessage,
  type BaseMessage,
  SystemMessage,
  HumanMessage,
  RemoveMessage,
} from "@langchain/core/messages";
import { type DynamicStructuredTool } from "@langchain/core/tools";
import { renderPrompt } from "@editor-extensions/prompts";

import { getCacheKey, toPosixRelative } from "../utils";
import {
  type KaiModelProvider,
  type KaiUserInteractionMessage,
  KaiWorkflowMessageType,
  type PendingUserInteraction,
} from "../types";
import { BaseNode } from "./base";
import {
  type AgentName,
  type DiagnosticsPlannerInputState,
  type DiagnosticsPlannerOutputState,
  type DiagnosticsOrchestratorState,
  type GeneralIssueFixInputState,
  type GeneralIssueFixOutputState,
} from "../schemas/diagnosticsIssueFix";

type PlannerResponseParserState = "name" | "instructions";

export class DiagnosticsIssueFix extends BaseNode {
  private readonly diagnosticsPromises: Map<string, PendingUserInteraction>;

  static readonly SubAgents: { [key in AgentName]?: string } = {
    generalFix: "Fixes general issues, use when no other specialized agent is available",
    javaDependency: "Adds, removes or updates dependencies in a pom.xml file",
  } as const;

  constructor(
    modelProvider: KaiModelProvider,
    fsTools: DynamicStructuredTool[],
    dependencyTools: DynamicStructuredTool[],
    private readonly workspaceDir: string,
    logger: Logger,
  ) {
    super("DiagnosticsIssueFix", modelProvider, [...fsTools, ...dependencyTools], logger);
    this.diagnosticsPromises = new Map<string, PendingUserInteraction>();

    this.planFixes = this.planFixes.bind(this);
    this.fixGeneralIssues = this.fixGeneralIssues.bind(this);
    this.parsePlannerResponse = this.parsePlannerResponse.bind(this);
    this.fixJavaDependencyIssues = this.fixJavaDependencyIssues.bind(this);
    this.resolveDiagnosticsPromise = this.resolveDiagnosticsPromise.bind(this);
    this.orchestratePlanAndExecution = this.orchestratePlanAndExecution.bind(this);
  }

  // resolves diagnostics promises with tasks or otherwise based on user response
  async resolveDiagnosticsPromise(response: KaiUserInteractionMessage): Promise<void> {
    this.logger.debug("resolveDiagnosticsPromise called", {
      responseId: response.id,
      hasPromise: this.diagnosticsPromises.has(response.id),
      yesNo: response.data.response?.yesNo,
      hasTasks: !!response.data.response?.tasks,
    });

    const promise = this.diagnosticsPromises.get(response.id);
    if (!promise) {
      this.logger.warn("No pending promise found for diagnostics response", {
        responseId: response.id,
      });
      return;
    }
    const { data } = response;
    if (!data.response || (!data.response.choice && data.response.yesNo === undefined)) {
      this.logger.error("Invalid response from user - rejecting promise", {
        responseId: response.id,
      });
      promise.reject(Error(`Invalid response from user`));
    }
    this.logger.info("Resolving diagnostics promise", {
      responseId: response.id,
      yesNo: data.response?.yesNo,
    });
    promise.resolve(response);
  }

  /**
   * Stops all pending diagnostics promises. Called when the workflow is stopped.
   */
  stop(): void {
    this.logger.info("Stopping diagnostics node - rejecting all pending promises");
    for (const [id, promise] of this.diagnosticsPromises.entries()) {
      this.logger.debug(`Rejecting pending diagnostics promise: ${id}`);
      promise.reject(new Error("Workflow stopped by user"));
    }
    this.diagnosticsPromises.clear();
  }

  // node responsible for orchestrating planning work and calling nodes - we either get diagnostics issues
  // or additional information from previous analysis nodes, if none are present, we wait for diagnostics
  // issues to be submitted by the ide
  async orchestratePlanAndExecution(
    state: typeof DiagnosticsOrchestratorState.State,
  ): Promise<typeof DiagnosticsOrchestratorState.State> {
    this.logger.debug("orchestratePlanAndExecution called", {
      hasCurrentAgent: !!state.currentAgent,
      currentAgent: state.currentAgent,
      hasDiagnosticsTasks: !!state.inputDiagnosticsTasks?.length,
      hasAdditionalInfo: !!state.inputSummarizedAdditionalInfo,
      hasNominatedAgents: !!state.plannerOutputNominatedAgents?.length,
      enableDiagnosticsFixes: state.enableDiagnosticsFixes,
    });

    const nextState: typeof DiagnosticsOrchestratorState.State = { ...state, shouldEnd: false };
    // if there is already an agent we sent work to, process their outputs and reset state
    if (state.currentAgent) {
      switch (state.currentAgent as AgentName) {
        case "generalFix":
        case "javaDependency":
          nextState.inputInstructionsForGeneralFix = undefined;
          nextState.messages = state.messages.map((m) => new RemoveMessage({ id: m.id! }));
          break;
      }
      nextState.currentAgent = undefined;
      nextState.currentTask = undefined;
    }
    // when there is nothing to work on, wait for diagnostics information
    if (
      (!state.inputDiagnosticsTasks || !state.inputDiagnosticsTasks.length) &&
      !state.inputSummarizedAdditionalInfo &&
      (!state.plannerOutputNominatedAgents || !state.plannerOutputNominatedAgents.length)
    ) {
      nextState.shouldEnd = true;
      // if diagnostic fixes is disabled, end here
      if (!state.enableDiagnosticsFixes) {
        this.logger.info("Diagnostic fixes disabled - ending workflow", { shouldEnd: true });
        return nextState;
      }
      const id = `req-tasks-${Date.now()}`;
      this.logger.info("Waiting for tasks from IDE", { requestId: id });

      // ide is expected to resolve this promise when new diagnostics info is available
      const ideDiagnosticsPromise = new Promise<KaiUserInteractionMessage>((resolve, reject) => {
        this.diagnosticsPromises.set(id, {
          resolve,
          reject,
        });
      });
      // this message indicates the IDE that we are waiting
      this.emitWorkflowMessage({
        id,
        type: KaiWorkflowMessageType.UserInteraction,
        data: {
          type: "tasks",
          systemMessage: {},
        },
      });

      this.logger.debug("UserInteraction message emitted, awaiting promise", { requestId: id });

      try {
        const response = await ideDiagnosticsPromise;
        this.logger.info("Tasks promise resolved", {
          requestId: id,
          yesNo: response.data.response?.yesNo,
          hasTasks: !!response.data.response?.tasks,
          taskCount: response.data.response?.tasks?.length ?? 0,
        });

        if (response.data.response?.tasks && response.data.response.yesNo) {
          nextState.shouldEnd = false;
          // group tasks by uris
          const newTasks: { uri: string; tasks: string[] }[] =
            response.data.response.tasks
              ?.reduce(
                (acc, val) => {
                  const existing = acc.find((entry) => entry.uri === val.uri);
                  if (existing) {
                    existing.tasks.push(val.task);
                  } else {
                    acc.push({ uri: val.uri, tasks: [val.task] });
                  }
                  return acc;
                },
                [] as Array<{ uri: string; tasks: string[] }>,
              )
              .map((group) => ({
                ...group,
                tasks: group.tasks.sort(),
              }))
              .sort((a, b) => a.uri.localeCompare(b.uri)) ?? [];
          this.logger.info("Received new tasks", { taskCount: newTasks.length });
          if (!newTasks || newTasks.length < 1) {
            nextState.shouldEnd = true;
          }
          nextState.inputDiagnosticsTasks = newTasks;
        } else {
          this.logger.info("User declined tasks or no tasks provided - ending workflow", {
            requestId: id,
            shouldEnd: nextState.shouldEnd,
          });
        }
      } catch (e) {
        this.logger.error(`Failed to wait for user response - ${e}`, { requestId: id });
      } finally {
        this.diagnosticsPromises.delete(id);
      }
      return nextState;
    }
    // if there are any tasks left that planner already gave us, finish that work first
    if (state.plannerOutputNominatedAgents && state.plannerOutputNominatedAgents.length) {
      const nextSelection = state.plannerOutputNominatedAgents.pop();
      this.logger.debug("Working on planner task", nextSelection);
      if (nextSelection) {
        const { name, instructions } = nextSelection;
        switch (name as AgentName) {
          case "generalFix":
          case "javaDependency":
            nextState.inputInstructionsForGeneralFix = instructions;
            nextState.inputUrisForGeneralFix =
              state.currentTask && state.currentTask.uri
                ? [toPosixRelative(this.workspaceDir, state.currentTask.uri)]
                : undefined;
            nextState.currentAgent = name;
            break;
          default:
            nextState.currentAgent = undefined;
            break;
        }
      }
      nextState.plannerOutputNominatedAgents = state.plannerOutputNominatedAgents || undefined;
      this.logger.debug("orchestratePlanAndExecution returning (planner has agents)", {
        shouldEnd: nextState.shouldEnd,
      });
      return nextState;
    }
    // if we are here, there are tasks that need to be planned
    // if its additional information, it will be handled first
    if (state.inputSummarizedAdditionalInfo) {
      nextState.currentTask = {
        uri: "",
        tasks: [state.inputSummarizedAdditionalInfo],
      };
      nextState.plannerInputTasks = nextState.currentTask;
      nextState.inputSummarizedAdditionalInfo = undefined;
    } else if (state.inputDiagnosticsTasks) {
      // pick the next task from the list
      nextState.currentTask = state.inputDiagnosticsTasks.pop();
      nextState.plannerInputTasks = nextState.currentTask;
      nextState.inputDiagnosticsTasks = state.inputDiagnosticsTasks;
    }
    this.logger.debug("orchestratePlanAndExecution returning (final)", {
      shouldEnd: nextState.shouldEnd,
      hasCurrentTask: !!nextState.currentTask,
      remainingDiagnosticsTasks: nextState.inputDiagnosticsTasks?.length ?? 0,
    });
    return nextState;
  }

  // node responsible for determining which nodes to delegate work to
  // knows about changes made so far, outputs instructions for the node
  async planFixes(
    state: typeof DiagnosticsPlannerInputState.State,
  ): Promise<typeof DiagnosticsPlannerOutputState.State> {
    if (
      !state.plannerInputTasks ||
      !state.plannerInputTasks.tasks ||
      !state.plannerInputTasks.tasks.length
    ) {
      return {
        plannerOutputNominatedAgents: [],
        iterationCount: state.iterationCount,
      };
    }

    const sys_message = new SystemMessage(
      renderPrompt("agentic.diagnostics.plan-fixes.system", {
        programmingLanguage: state.programmingLanguage,
        migrationSources: state.migrationSources,
        migrationTargets: state.migrationTargets,
      }),
    );

    const human_message = new HumanMessage(
      renderPrompt("agentic.diagnostics.plan-fixes.human", {
        agents: state.plannerInputAgents,
        subAgents: DiagnosticsIssueFix.SubAgents,
        plannerInputTasksUri: state.plannerInputTasks.uri,
        tasks: state.plannerInputTasks.tasks,
        background: state.plannerInputBackground,
      }),
    );

    const response = await this.streamOrInvoke(
      [sys_message, human_message],
      {
        enableTools: false,
        emitResponseChunks: false,
      },
      {
        cacheKey: getCacheKey(state),
      },
    );

    if (!response) {
      this.logger.warn(
        "PlanFixes: LLM returned no response. This may indicate a model provider configuration issue.",
      );
      return {
        plannerOutputNominatedAgents: [],
        iterationCount: state.iterationCount,
      };
    }

    return {
      plannerOutputNominatedAgents: this.parsePlannerResponse(response),
      iterationCount: state.iterationCount + 1,
    };
  }

  // node responsible for addressing general issues when planner cannot find a more specific node
  async fixGeneralIssues(
    state: typeof GeneralIssueFixInputState.State,
  ): Promise<typeof GeneralIssueFixOutputState.State> {
    const sys_message = new SystemMessage(
      renderPrompt("agentic.diagnostics.fix-general.system", {
        programmingLanguage: state.programmingLanguage,
        migrationSources: state.migrationSources,
        migrationTargets: state.migrationTargets,
      }),
    );

    const chat: BaseMessage[] = state.messages ?? [];

    if (chat.length === 0) {
      chat.push(sys_message);
      chat.push(
        new HumanMessage(
          renderPrompt("agentic.diagnostics.fix-general.human", {
            inputInstructionsForGeneralFix: state.inputInstructionsForGeneralFix,
            inputUrisForGeneralFix: state.inputUrisForGeneralFix,
          }),
        ),
      );
    }

    const response = await this.streamOrInvoke(
      chat,
      {
        toolsSelectors: [".*File.*"],
      },
      {
        cacheKey: getCacheKey(state),
      },
    );

    if (!response) {
      this.logger.warn(
        "FixGeneralIssues: LLM returned no response. This may indicate a model provider configuration issue.",
      );
      return {
        messages: [new AIMessage(`DONE`)],
        outputModifiedFilesFromGeneralFix: [],
        iterationCount: state.iterationCount,
      };
    }

    return {
      messages: [response],
      outputModifiedFilesFromGeneralFix: [],
      iterationCount: state.iterationCount + 1,
    };
  }

  // this is intentionally not generalized for all dependencies, only for pom.xml files
  // TODO (pgaikwad) - generalize this when we move to other languages
  // TODO (pgaikwad) - add gradle support
  async fixJavaDependencyIssues(
    state: typeof GeneralIssueFixInputState.State,
  ): Promise<typeof GeneralIssueFixOutputState.State> {
    const sys_message = new SystemMessage(
      renderPrompt("agentic.diagnostics.fix-java-deps.system", {
        migrationSources: state.migrationSources,
        migrationTargets: state.migrationTargets,
      }),
    );

    const human_message = new HumanMessage(
      renderPrompt("agentic.diagnostics.fix-java-deps.human", {
        inputInstructionsForGeneralFix: state.inputInstructionsForGeneralFix,
        inputUrisForGeneralFix: state.inputUrisForGeneralFix,
      }),
    );

    const chat: BaseMessage[] = state.messages ?? [];

    if (chat.length === 0) {
      chat.push(sys_message);
      chat.push(human_message);
    }

    const response = await this.streamOrInvoke(
      chat,
      {},
      {
        cacheKey: getCacheKey(state),
      },
    );

    if (!response) {
      this.logger.warn(
        "FixJavaDependencyIssues: LLM returned no response. This may indicate a model provider configuration issue.",
      );
      return {
        messages: [new AIMessage(`DONE`)],
        outputModifiedFilesFromGeneralFix: [],
        iterationCount: state.iterationCount,
      };
    }

    return {
      messages: [response],
      outputModifiedFilesFromGeneralFix: [],
      iterationCount: state.iterationCount + 1,
    };
  }

  private parsePlannerResponse(
    response: AIMessageChunk | AIMessage,
  ): Array<{ [key in PlannerResponseParserState]: string }> {
    const allAgents: Array<{ [key in PlannerResponseParserState]: string }> = [];
    const content: string = typeof response.content === "string" ? response.content : "";

    if (content) {
      let parserState: PlannerResponseParserState | undefined = undefined;

      const matcherFunc = (line: string): PlannerResponseParserState | undefined => {
        return line.match(/^(\*|#)* *(?:N|n)ame/)
          ? "name"
          : line.match(/^(\*|#)* *(?:I|i)nstructions/)
            ? "instructions"
            : undefined;
      };

      let buffer: string[] = [];
      for (const rawLine of content.split("\n")) {
        const line = rawLine.trim();
        const nextState = matcherFunc(line);
        if (nextState) {
          if (parserState && buffer.length > 0) {
            switch (parserState) {
              case "name": {
                allAgents.push({
                  name: buffer.join("\n").trim(),
                  instructions: "",
                });
                break;
              }
              case "instructions": {
                if (allAgents.length > 0) {
                  allAgents[allAgents.length - 1].instructions = buffer.join("\n").trim();
                }
                break;
              }
            }
          }
          buffer = [];
          parserState = nextState;
        } else {
          buffer.push(line);
        }
      }
      if (parserState === "instructions" && buffer.length) {
        if (allAgents.length > 0) {
          allAgents[allAgents.length - 1].instructions = buffer.join("\n").trim();
        }
      }
    }

    return allAgents;
  }
}
