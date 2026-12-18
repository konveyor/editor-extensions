import * as vscode from "vscode";
import { v4 as uuidv4 } from "uuid";
import {
  EnhancedIncident,
  Scope,
  ChatMessageType,
  AgentContentBlockType,
  getProgrammingLanguageFromUri,
  ToolMessageValue,
  resolveMigrationLabels,
  formatMigrationDirection,
  type MigrationLabels,
} from "@editor-extensions/shared";
import type { ExtensionState } from "../../extensionState";
import type { AcpClient } from "../../client/acpClient";
import type {
  AgentBackendClient,
  ToolCallData,
  StreamingResourceData,
  PermissionRequestData,
} from "../../client/agentBackendClient";
import type { DirectLLMClient } from "../../client/directLLMClient";
import { getToolFilePath, type AgentFileTracker } from "./fileTracker";
import { executeExtensionCommand } from "../../commands";
import { routeFileChange } from "./fileChangeRouter";
import { buildMigrationPrompt } from "./promptBuilder";
import { suspendBroadcastHandlers, resumeBroadcastHandlers, pendingPermissions } from "./init";
import { handlePermissionRequest } from "./toolPermissionHandler";
import type { Logger } from "winston";

let activeOrchestrator: AgentOrchestrator | undefined;

/** The Get Solution run in progress, if any (STOP_WORKFLOW stops it). */
export function getActiveOrchestrator(): AgentOrchestrator | undefined {
  return activeOrchestrator;
}

function setActiveOrchestrator(run: AgentOrchestrator | undefined): void {
  activeOrchestrator = run;
}

/**
 * Self-contained orchestrator for the "Get Solution" lifecycle.
 *
 * Works with AcpClient (agent binaries over ACP) and DirectLLMClient
 * (direct LLM call via KaiInteractiveWorkflow). Both emit the same
 * event interface, so a single code path handles streaming, tool
 * calls, and file changes.
 */
export class AgentOrchestrator {
  private lastTextMessageId: string | null = null;
  private fileChangesRouted = 0;
  private client: AgentBackendClient | undefined;
  private stopped = false;
  private finished: Promise<void> = Promise.resolve();

  constructor(
    private readonly state: ExtensionState,
    private readonly logger: Logger,
    private readonly incidents: EnhancedIncident[],
  ) {}

  /**
   * Stop this run: cancel the agent's prompt (or the direct LLM workflow),
   * answer its pending permission requests, and resolve once run() has
   * unwound and reset the solution state. Changes the agent already wrote
   * to disk are still routed to review by the post-scan.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.logger.info("AgentOrchestrator: stop requested");
    try {
      await this.client?.interruptSends();
    } catch (err) {
      this.logger.warn("AgentOrchestrator: interrupt during stop failed", { error: err });
    }
    await this.finished;
  }

  async run(): Promise<void> {
    if (this.state.data.isFetchingSolution) {
      vscode.window.showWarningMessage("Solution already being fetched");
      return;
    }

    const profileName = this.incidents[0]?.activeProfileName;
    if (!profileName) {
      vscode.window.showErrorMessage("No profile name found in incidents");
      return;
    }

    let markFinished!: () => void;
    this.finished = new Promise<void>((resolve) => (markFinished = resolve));
    setActiveOrchestrator(this);
    try {
      await this.runInner(profileName);
    } finally {
      if (activeOrchestrator === this) {
        setActiveOrchestrator(undefined);
      }
      markFinished();
    }
  }

  private async runInner(profileName: string): Promise<void> {
    const agentMode = this.state.data.featureState?.agentMode === true;
    const migration = this.getMigrationLabels();

    // Claim the run before anything awaits, so no new freeform message can
    // start (AGENT_SEND_MESSAGE is refused while isFetchingSolution is set).
    this.state.mutate((draft) => {
      draft.isFetchingSolution = true;
      draft.solutionState = "started";
    });

    // Quiesce free chat before resetting the transcript and the tracker: the
    // freeform turn is cancelled (queued sends dropped) and its last file
    // scan/routing finishes while the free-chat listeners still own it, so
    // none of it lands in the migration transcript or the migration's
    // baselines.
    const freeformClient = agentMode ? this.getAcpClient() : undefined;
    if (freeformClient) {
      await freeformClient.interruptSends();
      const tracker = this.state.featureClients.get("agentFileTracker") as
        | AgentFileTracker
        | undefined;
      await tracker?.whenIdle();
    }

    this.initializeState();
    executeExtensionCommand("openChat");

    this.logger.info("AgentOrchestrator: starting", {
      incidentsCount: this.incidents.length,
      profileName,
      migration: formatMigrationDirection(migration),
      agentMode,
    });

    let client: AgentBackendClient | undefined;
    let disposeClient = false;

    if (agentMode) {
      client = this.getAcpClient();
    }

    if (!client) {
      client = await this.createDirectLLMClient(migration);
      disposeClient = true;
    }

    if (!client) {
      this.cleanup();
      return;
    }

    this.client = client;
    await this.runClientPath(client, migration, disposeClient);
  }

  /**
   * The migration the incidents' profile asks for, as its source and target labels.
   */
  private getMigrationLabels(): MigrationLabels {
    return resolveMigrationLabels(
      this.incidents[0]?.activeProfileName,
      this.state.data.profiles,
      this.state.data.activeProfileId,
    );
  }

  private getAcpClient(): AcpClient | undefined {
    const agentClient = this.state.featureClients.get("agentClient") as AcpClient | undefined;
    if (!agentClient || agentClient.getState() !== "running") {
      this.logger.info(
        "AgentOrchestrator: agent client not available, will fall back to direct LLM",
      );
      return undefined;
    }
    return agentClient;
  }

  private async createDirectLLMClient(
    migration: MigrationLabels,
  ): Promise<DirectLLMClient | undefined> {
    try {
      const [
        { parseModelConfig, getModelProviderFromConfig },
        { paths },
        { KaiInteractiveWorkflow, FileBasedResponseCache },
        { getConfigKaiDemoMode, getCacheDir, getTraceEnabled, getTraceDir },
        { DirectLLMClient },
      ] = await Promise.all([
        import("../../modelProvider"),
        import("../../paths"),
        import("@editor-extensions/agentic"),
        import("../../utilities/configuration"),
        import("../../client/directLLMClient"),
      ]);

      const workspaceRoot = this.state.data.workspaceRoot;

      // Prefer the provider the extension already validated: it carries the
      // demo-mode response cache and may be the Hub LLM proxy, neither of which
      // a provider rebuilt from provider-settings.yaml alone would have.
      let modelProvider = this.state.modelProvider;
      if (!modelProvider) {
        const parsedConfig = await parseModelConfig(paths().settingsYaml);
        modelProvider = await getModelProviderFromConfig(
          parsedConfig,
          this.logger,
          getConfigKaiDemoMode() ? getCacheDir(workspaceRoot) : undefined,
          getTraceEnabled() ? getTraceDir(workspaceRoot) : undefined,
        );
      }

      const workflow = new KaiInteractiveWorkflow(this.logger);
      await workflow.init({
        modelProvider,
        workspaceDir: workspaceRoot,
        fsCache: this.state.kaiFsCache,
        solutionServerClient: this.state.hubConnectionManager.getSolutionServerClient(),
        toolCache: new FileBasedResponseCache(
          getConfigKaiDemoMode(),
          (args) =>
            typeof args === "string" ? args : JSON.stringify(args, Object.keys(args).sort()),
          (args) => (typeof args === "string" ? args : JSON.parse(args)),
          getCacheDir(workspaceRoot),
          this.logger,
        ),
      });

      const programmingLanguage =
        this.incidents.length > 0 ? getProgrammingLanguageFromUri(this.incidents[0].uri) : "Java";

      return new DirectLLMClient({
        workflow,
        workflowInput: {
          incidents: this.incidents,
          migrationSources: migration.sources,
          migrationTargets: migration.targets,
          programmingLanguage,
          enableAgentMode: false,
        },
        logger: this.logger,
        routeFileChange: (filePath, content, originalContent) =>
          routeFileChange(this.state, filePath, content, originalContent, true),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error("AgentOrchestrator: failed to create direct LLM client", { error: msg });
      // Re-run the health check so the analysis page and chat show the config
      // error (with its "Configure Provider" action) instead of only this toast.
      await this.state.reloadModelProvider?.();
      const short = msg.length > 200 ? `${msg.slice(0, 200)}...` : msg;
      vscode.window
        .showErrorMessage(`Failed to initialize LLM: ${short}`, "Configure Provider")
        .then((selection) => {
          if (selection === "Configure Provider") {
            void executeExtensionCommand("openChatSettings");
          }
        });
      return undefined;
    }
  }

  /**
   * Unified execution path for both AcpClient and DirectLLMClient.
   * Both emit the same events; AcpClient additionally emits
   * permissionRequest which DirectLLMClient never fires.
   */
  private async runClientPath(
    client: AgentBackendClient,
    migration: MigrationLabels,
    disposeClient: boolean,
  ): Promise<void> {
    const fileTracker = this.state.featureClients.get("agentFileTracker") as
      | AgentFileTracker
      | undefined;

    // Get Solution can start while a freeform reply is still streaming, with
    // more messages queued behind it. Interrupt all of that first, while the
    // free-chat broadcast handlers still own it: the active prompt is
    // cancelled and settled, and queued sends are dropped so none of them can
    // start on the new session created below and land in the migration
    // transcript. (Freeform cancellation is blocked while isFetchingSolution
    // is set, so the user could not do this themselves.)
    this.logger.info("AgentOrchestrator: interrupting freeform sends before takeover");
    await client.interruptSends();

    suspendBroadcastHandlers();

    const onChunk = (
      _msgId: string,
      content: string,
      contentType: AgentContentBlockType,
      resourceData?: StreamingResourceData,
    ): void => {
      this.handleStreamingChunk(content, contentType, resourceData);
    };

    // Some agents (OpenCode) send an empty `tool_call` and only name the
    // target file on `tool_call_update`, so both feed the tracker.
    const cacheToolTarget = (data: ToolCallData): void => {
      if (fileTracker && (data.arguments || data.locations)) {
        const workspaceRoot = this.state.data.workspaceRoot;
        fileTracker.cacheFileBeforeWrite(
          data.name,
          data.arguments ?? {},
          workspaceRoot,
          data.locations,
          { afterWrite: data.status === "succeeded" },
        );
      }
    };

    const onToolCall = (_msgId: string, data: ToolCallData): void => {
      this.handleToolCall(data);
      cacheToolTarget(data);
    };

    const onToolCallUpdate = (_msgId: string, data: ToolCallData): void => {
      this.handleToolCallUpdate(data);
      cacheToolTarget(data);
      if (fileTracker && data.status === "succeeded") {
        fileTracker.trackRouting(
          fileTracker
            .resolvePendingFileChanges()
            .then(async (changes) => {
              for (const change of changes) {
                await routeFileChange(
                  this.state,
                  change.path,
                  change.content,
                  change.originalContent,
                );
                this.fileChangesRouted++;
                this.logger.info("AgentOrchestrator: file change routed", {
                  path: change.path,
                });
              }
              if (changes.length > 0 && data.callId) {
                this.markToolAsFileChangeRouted(data.callId);
              }
            })
            .catch((err) => {
              this.logger.error("AgentOrchestrator: failed to resolve pending file changes", {
                error: err,
              });
            }),
        );
      }
    };

    const onComplete = (_msgId: string, _stopReason: string): void => {
      this.logger.info("AgentOrchestrator: streaming complete", { stopReason: _stopReason });
    };

    const onPermission = (data: PermissionRequestData): void => {
      this.handlePermissionRequest(client as AcpClient, data);
    };

    client.on("streamingChunk", onChunk);
    client.on("toolCall", onToolCall);
    client.on("toolCallUpdate", onToolCallUpdate);
    client.on("streamingComplete", onComplete);
    client.on("permissionRequest", onPermission);

    try {
      if (fileTracker) {
        // Never clear under an in-flight scan or routing (it would break the
        // scan lock and let a stale baseline read land after the clear).
        await fileTracker.whenIdle();
        fileTracker.clear();
      }

      const programmingLanguage =
        this.incidents.length > 0 ? getProgrammingLanguageFromUri(this.incidents[0].uri) : "Java";

      const workspaceRoot = this.state.data.workspaceRoot;

      const [sessionId, fileContentCache] = await Promise.all([
        client.createSession(),
        fileTracker && this.incidents.length > 0
          ? fileTracker.cacheIncidentFiles(this.incidents, workspaceRoot)
          : Promise.resolve(undefined),
      ]);

      this.logger.info("AgentOrchestrator: created new session for getSolution", { sessionId });
      this.state.mutate((draft) => {
        if (draft.solutionScope) {
          draft.solutionScope.agentSessionId = sessionId;
        }
      });

      const prompt = await buildMigrationPrompt(
        {
          incidents: this.incidents,
          migrationSources: migration.sources,
          migrationTargets: migration.targets,
          programmingLanguage,
          enableAgentMode: true,
        },
        workspaceRoot,
        fileContentCache,
      );

      // Stopped while the session and prompt were being prepared. Nothing is
      // awaited between this check and sendMessage, which dispatches
      // synchronously on an idle client, so a later stop() cancels it.
      if (this.stopped) {
        this.logger.info("AgentOrchestrator: stopped before the migration prompt was sent");
        return;
      }
      const requestId = uuidv4();
      await client.sendMessage(prompt, requestId);

      if (fileTracker) {
        const missedChanges = await fileTracker.scanForMissedChanges();
        for (const change of missedChanges) {
          await routeFileChange(this.state, change.path, change.content, change.originalContent);
          this.fileChangesRouted++;
        }
        if (missedChanges.length > 0) {
          this.logger.info(`AgentOrchestrator: routed ${missedChanges.length} post-scan file(s)`);
        }
      }
    } catch (err) {
      if (this.stopped) {
        // DirectLLMClient's workflow.stop() rejects the run; not an error.
        this.logger.info("AgentOrchestrator: run ended by stop", {
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        this.handleError(err);
      }
    } finally {
      client.removeListener("streamingChunk", onChunk);
      client.removeListener("toolCall", onToolCall);
      client.removeListener("toolCallUpdate", onToolCallUpdate);
      client.removeListener("streamingComplete", onComplete);
      client.removeListener("permissionRequest", onPermission);
      resumeBroadcastHandlers();
      this.cleanup();
      if (disposeClient) {
        client.dispose();
      }
    }
  }

  private initializeState(): void {
    const scope: Scope = { incidents: this.incidents };

    const clientId = uuidv4();
    this.state.hubConnectionManager.getSolutionServerClient()?.setClientId(clientId);
    this.logger.debug("Client ID set", { clientId });

    this.state.modifiedFiles.clear();

    this.state.mutate((draft) => {
      draft.isFetchingSolution = true;
      draft.solutionState = "started";
      draft.solutionScope = scope;
      draft.pendingBatchReview = [];
    });

    this.state.mutate((draft) => {
      draft.chatMessages = [];
    });

    this.state.mutate((draft) => {
      draft.activeDecorators = {};
    });
  }

  private handleStreamingChunk(
    content: string,
    contentType: AgentContentBlockType,
    resourceData?: StreamingResourceData,
  ): void {
    let text: string | undefined;

    switch (contentType) {
      case "text":
        text = content;
        break;
      case "thinking":
        text = content ? `> ${content}\n` : undefined;
        break;
      case "resource_link":
        if (resourceData?.uri) {
          text = `[Resource: ${resourceData.name || resourceData.uri}](${resourceData.uri})\n`;
        }
        break;
      case "resource":
        text = resourceData?.text;
        break;
      default:
        this.logger.warn("AgentOrchestrator: unhandled content type", { contentType });
        break;
    }

    if (!text) {
      return;
    }

    if (!this.lastTextMessageId) {
      this.lastTextMessageId = uuidv4();
      this.state.mutate((draft) => {
        draft.chatMessages.push({
          kind: ChatMessageType.String,
          messageToken: this.lastTextMessageId!,
          timestamp: new Date().toISOString(),
          value: { message: text! },
        });
      });
    } else {
      const tokenId = this.lastTextMessageId;
      this.state.mutate((draft) => {
        for (let i = draft.chatMessages.length - 1; i >= 0; i--) {
          const msg = draft.chatMessages[i];
          if (msg.messageToken === tokenId && msg.kind === ChatMessageType.String) {
            msg.value.message += text;
            msg.timestamp = new Date().toISOString();
            break;
          }
        }
      });
    }
  }

  private extractToolContext(args?: Record<string, unknown>): {
    filePath?: string;
    detail?: string;
  } {
    if (!args) {
      return {};
    }

    const filePath = getToolFilePath(args);

    const rawCommand = args.command ?? args.cmd;
    const command = typeof rawCommand === "string" ? rawCommand : undefined;

    const rawQuery = args.query ?? args.search ?? args.pattern ?? args.regex;
    const query = typeof rawQuery === "string" ? rawQuery : undefined;

    const parts: string[] = [];
    if (filePath) {
      const basename = filePath.split("/").pop() || filePath;
      parts.push(basename);
    }
    if (command) {
      parts.push(command);
    }
    if (query) {
      const truncated = query.length > 60 ? `${query.substring(0, 57)}...` : query;
      parts.push(truncated);
    }

    return { filePath, detail: parts.length > 0 ? parts.join(" ") : undefined };
  }

  private handleToolCall(data: ToolCallData): void {
    const callId = data.callId ?? uuidv4();
    const toolName = data.name || "unnamed tool";
    const { filePath, detail } = this.extractToolContext(data.arguments);

    this.state.mutate((draft) => {
      draft.chatMessages.push({
        kind: ChatMessageType.Tool,
        messageToken: callId,
        timestamp: new Date().toISOString(),
        value: {
          toolName,
          toolStatus: data.status,
          toolResult: data.result,
          filePath,
          detail,
        } as ToolMessageValue,
      });
    });

    this.lastTextMessageId = null;
  }

  private markToolAsFileChangeRouted(callId: string): void {
    this.state.mutate((draft) => {
      for (let i = draft.chatMessages.length - 1; i >= 0; i--) {
        const msg = draft.chatMessages[i];
        if (msg.messageToken === callId && msg.kind === ChatMessageType.Tool) {
          (msg.value as ToolMessageValue).isFileChangeRouted = true;
          return;
        }
      }
    });
  }

  private handleToolCallUpdate(data: ToolCallData): void {
    const callId = data.callId;
    if (!callId) {
      return;
    }

    const toolName = data.name || "unnamed tool";
    // The initial tool_call may have had no arguments (OpenCode); fill the
    // file context in from the first update that names it.
    const { filePath, detail } = this.extractToolContext(data.arguments);

    this.state.mutate((draft) => {
      for (let i = draft.chatMessages.length - 1; i >= 0; i--) {
        const msg = draft.chatMessages[i];
        if (msg.messageToken === callId && msg.kind === ChatMessageType.Tool) {
          const prev = msg.value as ToolMessageValue;
          msg.value = {
            toolName: prev.toolName || toolName,
            toolStatus: data.status,
            toolResult: data.result,
            filePath: prev.filePath ?? filePath,
            detail: prev.detail ?? detail,
          } as ToolMessageValue;
          msg.timestamp = new Date().toISOString();
          return;
        }
      }
      draft.chatMessages.push({
        kind: ChatMessageType.Tool,
        messageToken: callId,
        timestamp: new Date().toISOString(),
        value: {
          toolName,
          toolStatus: data.status,
          toolResult: data.result,
          filePath,
          detail,
        } as ToolMessageValue,
      });
    });
  }

  private async handlePermissionRequest(
    agentClient: AcpClient,
    data: PermissionRequestData,
  ): Promise<void> {
    if (data.toolCallId && data.rawInput) {
      const { filePath, detail } = this.extractToolContext(
        data.rawInput as Record<string, unknown>,
      );
      if (filePath || detail) {
        this.state.mutate((draft) => {
          for (let i = draft.chatMessages.length - 1; i >= 0; i--) {
            const msg = draft.chatMessages[i];
            if (msg.messageToken === data.toolCallId && msg.kind === ChatMessageType.Tool) {
              const prev = msg.value as ToolMessageValue;
              if (!prev.filePath) {
                prev.filePath = filePath;
              }
              if (!prev.detail) {
                prev.detail = detail;
              }
              break;
            }
          }
        });
      }
    }

    this.lastTextMessageId = null;

    const fileTracker = this.state.featureClients.get("agentFileTracker") as
      | AgentFileTracker
      | undefined;

    await handlePermissionRequest({
      agentClient,
      data,
      workspaceRoot: this.state.data.workspaceRoot,
      fileTracker,
      mutate: (recipe) => this.state.mutate(recipe),
      pendingPermissions,
    });
  }

  private handleError(err: unknown): void {
    const errorMessage = err instanceof Error ? err.message : String(err);
    this.logger.error("AgentOrchestrator: error during workflow", { errorMessage });

    this.state.mutate((draft) => {
      draft.chatMessages.push({
        messageToken: `error-${Date.now()}`,
        kind: ChatMessageType.String,
        value: { message: `Error: ${errorMessage}` },
        timestamp: new Date().toISOString(),
      });
    });
  }

  private cleanup(): void {
    const pendingCount = this.state.data.pendingBatchReview?.length ?? 0;

    if (pendingCount > 0) {
      this.logger.info("AgentOrchestrator: cleanup — batch review active", {
        pendingFiles: pendingCount,
        fileChangesRouted: this.fileChangesRouted,
      });
    } else {
      this.logger.info("AgentOrchestrator: cleanup complete", {
        fileChangesRouted: this.fileChangesRouted,
      });
    }

    // Finalize any tool messages still marked "running". After a stop they
    // did not finish, so they must not read as succeeded.
    const unfinishedStatus = this.stopped ? "failed" : "succeeded";
    this.state.mutate((draft) => {
      for (const msg of draft.chatMessages) {
        if (msg.kind === ChatMessageType.Tool) {
          const val = msg.value as ToolMessageValue;
          if (val.toolStatus === "running") {
            val.toolStatus = unfinishedStatus;
          }
        }
      }
    });

    this.state.mutate((draft) => {
      draft.isFetchingSolution = false;
      draft.solutionState = this.stopped ? "none" : "received";
    });

    this.state.mutate((draft) => {
      draft.isAnalyzing = false;
      draft.isAnalysisScheduled = false;
    });
  }
}
