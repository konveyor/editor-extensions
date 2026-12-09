import AdmZip from "adm-zip";
import * as pathlib from "path";
import * as fs from "fs/promises";
import * as glob from "glob";
import { ExtensionState } from "./extensionState";
import * as vscode from "vscode";
import {
  window,
  commands,
  Uri,
  OpenDialogOptions,
  workspace,
  Range,
  Selection,
  TextEditorRevealType,
  Position,
} from "vscode";
import { cleanRuleSets, loadResultsFromDataFolder, loadRuleSets, loadStaticResults } from "./data";
import { EnhancedIncident, RuleSet, createConfigError } from "@editor-extensions/shared";
import { renderPrompt } from "@editor-extensions/prompts";
import {
  updateAnalyzerPath,
  getAllConfigurationValues,
  enableGenAI,
  getWorkspaceRelativePath,
  getTraceEnabled,
  getTraceDir,
  fileUriToPath,
} from "./utilities/configuration";
import { EXTENSION_NAME, EXTENSION_PUBLISHER, EXTENSION_SHORT_NAME } from "./utilities/constants";
import {
  getInstalledLanguageExtensions,
  KNOWN_LANGUAGE_EXTENSIONS,
  EXTENSION_PACK_ID,
} from "./languageExtensions";
import { runPartialAnalysis } from "./analysis";
import { fixGroupOfIncidents, IncidentTypeItem } from "./issueView";
import { paths } from "./paths";
import { checkIfExecutable, copySampleProviderSettings } from "./utilities/fileUtils";
import { handleConfigureCustomRules } from "./utilities/profiles/profileActions";
import { handleFileResponse } from "./utilities/ModifiedFiles/handleFileResponse";
import { normalizeFilePath } from "./utilities/pathUtils";
import { VerticalDiffCodeLensProvider } from "./diff/verticalDiffCodeLens";
import type { Logger } from "winston";
import { parseModelConfig, getProviderConfigKeys } from "./modelProvider/config";
import { runHealthCheck, formatHealthCheckReport } from "./healthCheck";
import { getHealthCheckRegistry } from "./extension";
import type { CheckStatus } from "./healthCheck/types";
import { getRepositoryInfo } from "./utilities/git";
import type { HubApplication, SyncResult } from "./clients/ProfileSyncClient";
import { rememberedApplication } from "./clusterAgent/applicationAssociation";
import { getHubProfilesDir } from "./utilities/profiles/inTreeProfiles";

const isWindows = process.platform === "win32";

/**
 * Set profile files as read-only on disk to prevent manual edits
 * Hub-synced profiles should not be modified locally
 */
async function setProfileFilesReadOnly(syncDir: string, logger: Logger): Promise<void> {
  try {
    // Find all profile.yaml files recursively
    const profileFiles = glob.sync(pathlib.join(syncDir, "**/profile.yaml"));

    logger.info(`Setting ${profileFiles.length} profile files as read-only`);

    for (const file of profileFiles) {
      try {
        // Get current file stats
        const stats = await fs.stat(file);

        // Set read-only permissions
        // On Unix: remove write permissions (chmod 444)
        // On Windows: set readonly attribute
        if (isWindows) {
          // Windows: Use attrib command or fs.chmod with readonly flag
          await fs.chmod(file, stats.mode & ~0o222); // Remove write permissions
        } else {
          // Unix/Linux/macOS: chmod 444 (read-only for owner, group, others)
          await fs.chmod(file, 0o444);
        }

        logger.debug(`Set read-only: ${file}`);
      } catch (fileError) {
        logger.warn(`Failed to set read-only for ${file}`, fileError);
      }
    }
  } catch (error) {
    logger.error("Failed to set profile files as read-only", error);
  }
}

/**
 * Remove the hub-synced profiles directory.
 * This directory is exclusively managed by the extension, so it is safe to delete
 * without risk of destroying user-created profiles.
 */
export async function cleanupHubProfiles(workspaceRoot: string, logger: Logger): Promise<void> {
  const hubDir = getHubProfilesDir(workspaceRoot);
  await fs.rm(hubDir, { recursive: true, force: true });
  logger.info("Cleaned up hub-synced profiles directory", { hubDir });
}

/**
 * Helper function to execute internal commands with proper extension prefix
 * Use this for all internal command executions to ensure they work with rebranding
 */
export function executeExtensionCommand(commandSuffix: string, ...args: any[]): Thenable<unknown> {
  return commands.executeCommand(`${EXTENSION_NAME}.${commandSuffix}`, ...args);
}

/**
 * Check if any language providers are registered before starting analyzer
 * @returns true if providers are registered, false if not (and shows warning)
 */
function checkProvidersRegistered(state: ExtensionState, logger: Logger): boolean {
  const providers = state.analyzerClient.getRegisteredProviders();
  if (providers.length === 0) {
    const installed = getInstalledLanguageExtensions();

    if (installed.length === 0) {
      const message =
        "No language extensions are installed. " +
        "Install language extensions to enable code analysis.";
      logger.warn(message);
      vscode.window
        .showWarningMessage(message, "Install Extension Pack", "Browse Extensions")
        .then((selection) => {
          if (selection === "Install Extension Pack") {
            vscode.commands.executeCommand(
              "workbench.extensions.installExtension",
              EXTENSION_PACK_ID,
            );
          } else if (selection === "Browse Extensions") {
            vscode.commands.executeCommand(
              "workbench.extensions.search",
              `@publisher:${EXTENSION_PUBLISHER}`,
            );
          }
        });
    } else {
      const installedNames = installed.map((e) => e.displayName).join(", ");
      const message =
        `Language extensions are still loading (${installedNames}). ` +
        `Please wait for them to finish activating before starting the analyzer.`;
      logger.warn(message);
      vscode.window.showWarningMessage(message);
    }
    return false;
  }
  return true;
}

const commandsMap: (
  state: ExtensionState,
  logger: Logger,
) => {
  [command: string]: (...args: any) => any;
} = (state, logger) => {
  return {
    // The Migration Chat is the solution surface: the agent orchestrator opens it
    // when a fix starts, and this is the single manual entry point (sidebar view
    // title and command palette).
    [`${EXTENSION_NAME}.startClusterRun`]: async () => {
      const { startClusterRun } = await import("./clusterAgent/clusterRun");
      await startClusterRun(state, logger);
    },
    [`${EXTENSION_NAME}.checkoutClusterRun`]: async (runName?: string) => {
      const { checkoutClusterRun } = await import("./clusterAgent/checkoutRun");
      await checkoutClusterRun(state, logger, typeof runName === "string" ? runName : undefined);
    },
    [`${EXTENSION_NAME}.reviewClusterRun`]: async (runName?: string) => {
      const { reviewClusterRun } = await import("./clusterAgent/runReview");
      await reviewClusterRun(state, logger, typeof runName === "string" ? runName : undefined);
    },
    [`${EXTENSION_NAME}.openChat`]: async () => {
      try {
        await vscode.commands.executeCommand(`${EXTENSION_NAME}.chatView.focus`);
      } catch {
        logger.error("Chat view not available");
      }
    },
    // Open the chat with its provider settings panel showing. This is the
    // resolution path for provider config errors on the analysis page.
    [`${EXTENSION_NAME}.openChatSettings`]: async () => {
      // A one-shot message can be lost while the chat webview is still mounting,
      // so the request lives in featureState: the agent state bridge pushes it to
      // an open chat, and a chat created after this click reads it from its
      // initial data. The chat clears it once the panel is showing.
      state.mutate((draft) => {
        if (!draft.featureState) {
          draft.featureState = {};
        }
        draft.featureState.chatSettingsRequest = Date.now();
      });
      await vscode.commands.executeCommand(`${EXTENSION_NAME}.openChat`);
    },
    // Pop the chat out of the secondary sidebar into an editor tab. Same as the
    // "Move to editor" control inside the chat; exposed as a command so it can be
    // driven from the palette and by the e2e suite.
    [`${EXTENSION_NAME}.openChatInEditor`]: async () => {
      const chatProvider = state.webviewProviders?.get("chat");
      if (!chatProvider) {
        logger.error("Chat view not available");
        return;
      }
      chatProvider.showWebviewPanel();
      await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
    },
    [`${EXTENSION_NAME}.openProfilesPanel`]: async () => {
      const provider = state.webviewProviders.get("profiles");
      if (provider) {
        provider.showWebviewPanel();
      } else {
        logger.error("Profiles provider not found");
      }
    },
    [`${EXTENSION_NAME}.openHubSettingsPanel`]: async () => {
      const provider = state.webviewProviders.get("hub");
      if (provider) {
        provider.showWebviewPanel();
      } else {
        logger.error("Hub settings provider not found");
      }
    },
    [`${EXTENSION_NAME}.startServer`]: async () => {
      const analyzerClient = state.analyzerClient;

      if (!checkProvidersRegistered(state, logger)) {
        return;
      }

      if (!(await analyzerClient.canAnalyzeInteractive())) {
        return;
      }
      try {
        await analyzerClient.start();
      } catch (e) {
        logger.error("Could not start the server", { error: e });
      }
    },
    [`${EXTENSION_NAME}.stopServer`]: async () => {
      const analyzerClient = state.analyzerClient;
      const { isAnalyzing, isAnalysisScheduled } = state.data;
      const isScheduledAnalysisRunning =
        state.batchedAnalysisTrigger?.isScheduledAnalysisRunning() ?? false;
      if (isAnalyzing || isAnalysisScheduled || isScheduledAnalysisRunning) {
        logger.warn("Stop server blocked because analysis is running or scheduled.", {
          isAnalyzing,
          isAnalysisScheduled,
          isScheduledAnalysisRunning,
        });
        vscode.window.showWarningMessage(
          "Cannot stop the server while analysis is running or scheduled.",
        );
        return;
      }
      try {
        await analyzerClient.stop();
      } catch (e) {
        logger.error("Could not shutdown and stop the server", { error: e });
      }
    },
    [`${EXTENSION_NAME}.restartServer`]: async () => {
      const analyzerClient = state.analyzerClient;
      try {
        if (analyzerClient.isServerRunning()) {
          await analyzerClient.stop();
        }

        if (!checkProvidersRegistered(state, logger)) {
          return;
        }

        if (!(await analyzerClient.canAnalyzeInteractive())) {
          return;
        }
        await analyzerClient.start();
      } catch (e) {
        logger.error("Could not restart the server", { error: e });
      }
    },
    [`${EXTENSION_NAME}.restartSolutionServer`]: async () => {
      // Delegate to HubConnectionManager which knows the state and will handle reconnection
      try {
        logger.info("Restarting solution server via HubConnectionManager");
        window.showInformationMessage("Restarting solution server...");

        // Let HubConnectionManager handle the reconnection logic
        await state.hubConnectionManager.connect();

        // Update connection state
        state.mutate((draft) => {
          draft.solutionServerConnected = state.hubConnectionManager.isSolutionServerConnected();
        });

        if (state.hubConnectionManager.isSolutionServerConnected()) {
          window.showInformationMessage("Solution server connected successfully");
        } else {
          window.showWarningMessage(
            "Failed to connect solution server. Check your Hub configuration and network connection.",
          );
        }
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        logger.error("Could not restart solution server", { error: e });
        window.showErrorMessage(`Failed to connect solution server: ${errorMessage}`);

        // Update state to reflect failed connection
        state.mutate((draft) => {
          draft.solutionServerConnected = false;
        });
      }
    },
    [`${EXTENSION_NAME}.retryProfileSync`]: async () => {
      // Delegate to HubConnectionManager which knows the state and will handle reconnection
      try {
        logger.info("Retrying profile sync connection via HubConnectionManager");
        window.showInformationMessage("Retrying profile sync connection...");

        // Let HubConnectionManager handle the reconnection logic
        await state.hubConnectionManager.connect();

        // Update connection state
        state.mutate((draft) => {
          draft.profileSyncConnected = state.hubConnectionManager.isProfileSyncConnected();
          draft.llmProxyAvailable = state.hubConnectionManager.isLLMProxyConnected();
        });

        if (state.hubConnectionManager.isProfileSyncConnected()) {
          window.showInformationMessage("Profile sync connected successfully");
          // Trigger an initial sync (HubConnectionManager already does this, but be explicit)
          await executeExtensionCommand("syncHubProfiles", true); // silent sync
        } else {
          window.showWarningMessage(
            "Failed to connect profile sync. Check your Hub configuration and network connection.",
          );
        }
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        logger.error("Could not retry profile sync connection", { error: e });
        window.showErrorMessage(`Failed to connect profile sync: ${errorMessage}`);

        // Update state to reflect failed connection
        state.mutate((draft) => {
          draft.profileSyncConnected = false;
        });
      }
    },
    [`${EXTENSION_NAME}.hubOidcLogin`]: async () => {
      logger.info("Hub OIDC Login command triggered");
      try {
        const success = await state.hubConnectionManager.triggerOIDCLogin();
        if (success) {
          state.mutate((draft) => {
            draft.solutionServerConnected = state.hubConnectionManager.isSolutionServerConnected();
            draft.profileSyncConnected = state.hubConnectionManager.isProfileSyncConnected();
            draft.llmProxyAvailable = state.hubConnectionManager.isLLMProxyConnected();
            draft.oidcUsername = state.hubConnectionManager.getOidcUsername();
            draft.oidcTokenExpiry = state.hubConnectionManager.getTokenExpiry();
            draft.hubConnectionError = state.hubConnectionManager.getConnectionError();
          });
        }
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        logger.error("OIDC login failed", { error: e });
        window.showErrorMessage(`OIDC sign-in failed: ${errorMessage}`);
      }
    },
    [`${EXTENSION_NAME}.hubOidcLogout`]: async () => {
      logger.info("Hub OIDC Logout command triggered");
      try {
        await state.hubConnectionManager.oidcLogout();
        window.showInformationMessage("Signed out from Hub");
        state.mutate((draft) => {
          draft.solutionServerConnected = false;
          draft.profileSyncConnected = false;
          draft.llmProxyAvailable = false;
          draft.oidcUsername = "";
          draft.oidcTokenExpiry = null;
        });
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        logger.error("OIDC logout failed", { error: e });
        window.showErrorMessage(`Sign out failed: ${errorMessage}`);
      }
    },
    [`${EXTENSION_NAME}.runAnalysis`]: async () => {
      logger.info("Run analysis command called");
      const analyzerClient = state.analyzerClient;
      if (!analyzerClient || !analyzerClient.canAnalyze()) {
        window.showErrorMessage("Analyzer must be started and configured before run!");
        return;
      }

      // Check if analysis is already running
      if (state.data.isAnalyzing) {
        window.showWarningMessage("Analysis is already running. Please wait for it to complete.");
        return;
      }

      // Check if scheduled analysis is actively running
      if (state.batchedAnalysisTrigger?.isScheduledAnalysisRunning()) {
        window.showWarningMessage(
          "Analysis is already starting. Please wait a moment and try again.",
        );
        return;
      }

      // Cancel any scheduled analysis before running manual analysis
      if (state.data.isAnalysisScheduled && state.batchedAnalysisTrigger) {
        logger.info("Cancelling scheduled analysis in favor of manual analysis");
        state.batchedAnalysisTrigger.cancelScheduledAnalysis();
      }

      analyzerClient.runAnalysis();
    },
    [`${EXTENSION_NAME}.getSolution`]: async (incidents: EnhancedIncident[]) => {
      const { AgentOrchestrator } = await import("./features/agent/agentOrchestrator");
      const orchestrator = new AgentOrchestrator(state, logger, incidents);
      await orchestrator.run();
    },
    [`${EXTENSION_NAME}.getSuccessRate`]: async () => {
      logger.info("Getting success rate for incidents");

      try {
        if (!state.data.enhancedIncidents || state.data.enhancedIncidents.length === 0) {
          logger.info("No incidents to update");
          return;
        }

        const solutionServerClient = state.hubConnectionManager.getSolutionServerClient();
        if (!solutionServerClient) {
          logger.info("Solution server client not available, skipping success rate update");
          return;
        }

        const currentIncidents = state.data.enhancedIncidents.map((incident) => ({
          ...incident,
          violation_labels: incident.violation_labels ? [...incident.violation_labels] : undefined,
        }));
        const updatedIncidents = await solutionServerClient.getSuccessRate(currentIncidents);

        // Update the state with the enhanced incidents
        state.mutate((draft) => {
          draft.enhancedIncidents = updatedIncidents;
        });
      } catch (error: any) {
        logger.error("Error getting success rate", { error });
      }
    },
    [`${EXTENSION_NAME}.changeApplied`]: async (path: string, finalContent: string) => {
      logger.info("File change applied", { path });

      try {
        await state.hubConnectionManager.getSolutionServerClient()?.acceptFile(path, finalContent);
        // After we accept a file, we should update the success rates.
        await executeExtensionCommand("getSuccessRate");
      } catch (error: any) {
        logger.error("Error notifying solution server of file acceptance", { error, path });
      }
    },
    [`${EXTENSION_NAME}.resetFetchingState`]: async () => {
      logger.warn("Manually resetting isFetchingSolution state");
      state.mutate((draft) => {
        draft.isFetchingSolution = false;
        if (draft.solutionState === "started") {
          draft.solutionState = "failedOnSending";
        }
      });
      window.showInformationMessage("Fetching state has been reset.");
    },
    [`${EXTENSION_NAME}.changeDiscarded`]: async (path: string) => {
      logger.info("File change discarded", { path });

      try {
        await state.hubConnectionManager.getSolutionServerClient()?.rejectFile(path);
        await executeExtensionCommand("getSuccessRate");
      } catch (error: any) {
        logger.error("Error notifying solution server of file rejection", { error, path });
      }
    },
    [`${EXTENSION_NAME}.askContinue`]: async (incident: EnhancedIncident) => {
      // This should be a redundant check as we shouldn't render buttons that
      // map to this command when continue is not installed.
      if (!state.data.isContinueInstalled) {
        window.showErrorMessage("The Continue extension is not installed");
        return;
      }

      const lineNumber = (incident.lineNumber ?? 1) - 1; // Convert to 0-based index

      // Open the document and get surrounding context
      try {
        const doc = await workspace.openTextDocument(Uri.parse(incident.uri));
        const startLine = Math.max(0, lineNumber - 5);
        const endLine = Math.min(doc.lineCount - 1, lineNumber + 5);

        // Show the document in the editor
        const editor = await window.showTextDocument(doc, { preview: true });

        // Move cursor to the incident line
        const position = new Position(lineNumber, 0);
        editor.selection = new Selection(position, position);
        editor.revealRange(new Range(position, position), TextEditorRevealType.InCenter);

        // Execute the Continue command with prompt and range
        await commands.executeCommand(
          "continue.customQuickActionSendToChat",
          renderPrompt("single-shot.continue-quick-action", {
            extensionShortName: EXTENSION_SHORT_NAME,
            ruleset_name: incident.ruleset_name,
            ruleset_description: incident.ruleset_description,
            violation_name: incident.violation_name,
            violation_description: incident.violation_description,
            violation_category: incident.violation_category,
            message: incident.message,
          }),
          new Range(
            new Position(startLine, 0),
            new Position(endLine, doc.lineAt(endLine).text.length),
          ),
        );
      } catch (error) {
        logger.error("Failed to open document", { error, uri: incident.uri });
        window.showErrorMessage(
          `Failed to open document: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    [`${EXTENSION_NAME}.overrideAnalyzerBinaries`]: async () => {
      const options: OpenDialogOptions = {
        canSelectMany: false,
        openLabel: "Select Analyzer Binary",
        filters: isWindows
          ? {
              "Executable Files": ["exe"],
              "All Files": ["*"],
            }
          : {
              "All Files": ["*"],
            },
      };

      const fileUri = await window.showOpenDialog(options);
      if (fileUri && fileUri[0]) {
        const filePath = fileUri[0].fsPath;

        const isExecutable = await checkIfExecutable(filePath);
        if (!isExecutable) {
          window.showErrorMessage(
            `The selected file "${filePath}" is not executable. Please select a valid executable file.`,
          );
          return;
        }

        // Update the user settings
        await updateAnalyzerPath(filePath);

        window.showInformationMessage(`Analyzer binary path updated to: ${filePath}`);
      } else {
        // Reset the setting to undefined or remove it
        await updateAnalyzerPath(undefined);
        window.showInformationMessage("No analyzer binary selected.");
      }
    },
    [`${EXTENSION_NAME}.modelProviderSettingsOpen`]: async () => {
      // Check if LLM proxy is available via Hub - if so, don't allow local configuration
      if (state.data.llmProxyAvailable) {
        window.showInformationMessage(
          `GenAI is configured via ${EXTENSION_SHORT_NAME} Hub. Local settings are not used when Hub LLM proxy is available.`,
        );
        return;
      }
      const settingsDocument = await workspace.openTextDocument(paths().settingsYaml);
      window.showTextDocument(settingsDocument);
    },
    [`${EXTENSION_NAME}.modelProviderSettingsBackupReset`]: async () => {
      // Check if LLM proxy is available via Hub - if so, don't allow local configuration
      if (state.data.llmProxyAvailable) {
        window.showInformationMessage(
          `GenAI is configured via ${EXTENSION_SHORT_NAME} Hub. Local settings are not used when Hub LLM proxy is available.`,
        );
        return;
      }
      await copySampleProviderSettings(true);
      // The sample has no key, so the provider is now unconfigured: re-run the
      // health check so the analysis page and chat show the config error.
      await state.reloadModelProvider?.();
      const settingsDocument = await workspace.openTextDocument(paths().settingsYaml);
      window.showTextDocument(settingsDocument);
    },
    [`${EXTENSION_NAME}.configureCustomRules`]: async (profileId: string) => {
      await handleConfigureCustomRules(profileId, state);
    },
    [`${EXTENSION_NAME}.loadRuleSets`]: async (ruleSets: RuleSet[]) =>
      loadRuleSets(state, ruleSets),
    [`${EXTENSION_NAME}.cleanRuleSets`]: () => cleanRuleSets(state),
    [`${EXTENSION_NAME}.loadStaticResults`]: loadStaticResults,
    [`${EXTENSION_NAME}.loadResultsFromDataFolder`]: loadResultsFromDataFolder,
    [`${EXTENSION_NAME}.showAnalysisPanel`]: () => {
      const resolutionProvider = state.webviewProviders?.get("sidebar");
      resolutionProvider?.showWebviewPanel();
    },
    [`${EXTENSION_NAME}.openAnalysisDetails`]: async (item: IncidentTypeItem) => {
      logger.info("Open details for item", { item });
      const sidebarProvider = state.webviewProviders?.get("sidebar");
      sidebarProvider?.showWebviewPanel();

      sidebarProvider?.sendMessageToWebview({
        type: "FOCUS_VIOLATION",
        violationId: item.msg,
        violationMessage: item.msg,
        timestamp: new Date().toISOString(),
      });
    },
    [`${EXTENSION_NAME}.fixGroupOfIncidents`]: fixGroupOfIncidents,
    [`${EXTENSION_NAME}.fixIncident`]: fixGroupOfIncidents,
    [`${EXTENSION_NAME}.partialAnalysis`]: async (filePaths: Uri[]) =>
      runPartialAnalysis(state, filePaths),
    [`${EXTENSION_NAME}.generateDebugArchive`]: async () => {
      const archiveRawPath = await window.showInputBox({
        title: "Enter the path where the debug archive will be saved",
        value: pathlib.join(
          ".vscode",
          `${EXTENSION_NAME}-log-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`,
        ),
        ignoreFocusOut: true,
        placeHolder: "Enter the path where the debug archive will be saved",
        validateInput: async (value) => {
          if (!value) {
            return "Path is required";
          }
          if (pathlib.extname(value) !== ".zip") {
            return "Path must have a .zip extension";
          }
          return null;
        },
      });
      if (!archiveRawPath) {
        window.showErrorMessage("No path provided");
        return;
      }
      const archivePath = getWorkspaceRelativePath(archiveRawPath, state.data.workspaceRoot);
      if (!archivePath) {
        window.showErrorMessage(`Invalid path: ${archiveRawPath}`);
        return;
      }
      // redact provider config
      let redactedProviderConfig: Record<string, any> = {};
      const providerConfigPath = pathlib.join(pathlib.dirname(archivePath), `provider-config.json`);
      let providerConfigWritten = false;
      try {
        const parsedConfig = await parseModelConfig(paths().settingsYaml);
        const configuredKeys = getProviderConfigKeys(parsedConfig);
        const unredactedKeys = await window.showQuickPick(
          configuredKeys
            .map((obj) => ({
              label: obj.key,
            }))
            // all envs will be redacted no matter what
            .filter((item) => !item.label.startsWith("env.")),
          {
            title:
              "Select provider settings values you would like to include in the archive, all other values will be redacted",
            canPickMany: true,
            ignoreFocusOut: true,
          },
        );
        const unredactedKeySet = new Set((unredactedKeys || []).map((item) => item.label));
        redactedProviderConfig = configuredKeys.reduce(
          (acc, keyValue) => {
            acc[keyValue.key] = unredactedKeySet.has(keyValue.key) ? keyValue.value : "<redacted>";
            return acc;
          },
          {} as Record<string, any>,
        );
        await fs.writeFile(
          providerConfigPath,
          JSON.stringify(redactedProviderConfig, null, 2),
          "utf8",
        );
        providerConfigWritten = true;
      } catch (err) {
        window.showInformationMessage(
          `Failed to parse provider settings file. Archive will not include provider settings.`,
        );
        logger.error("Failed to parse provider settings file", { error: err });
      }
      // get extension config
      const extensionConfigPath = pathlib.join(
        pathlib.dirname(archivePath),
        `extension-config.json`,
      );
      let extensionConfigWritten = false;
      try {
        await fs.writeFile(
          extensionConfigPath,
          JSON.stringify(getAllConfigurationValues(), null, 2),
          "utf8",
        );
        extensionConfigWritten = true;
      } catch (err) {
        window.showInformationMessage(
          `Failed to get extension configuration. Archive will not include extension configuration.`,
        );
        logger.error("Failed to get extension configuration", { error: err });
      }
      // add traces dir if it exists
      const traceDir = getTraceDir(state.data.workspaceRoot);
      let traceDirFound = false;
      let includeLLMTraces: string | undefined = "No";
      try {
        if (getTraceEnabled() && traceDir) {
          const traceStat = await fs.stat(traceDir);
          if (traceStat.isDirectory()) {
            includeLLMTraces = await window.showQuickPick(["Yes", "No"], {
              title: "Include LLM traces?",
              ignoreFocusOut: true,
            });
            traceDirFound = true;
          }
        }
      } catch (err) {
        logger.error("Error getting trace directory", { error: err });
        window.showInformationMessage(
          `Failed to get trace directory. Archive will not include LLM traces.`,
        );
      }
      // add logs and write zip
      const LANGUAGE_EXTENSION_IDS = KNOWN_LANGUAGE_EXTENSIONS.map((ext) => ext.id);
      try {
        const zipArchive = new AdmZip();
        const coreLogPath = fileUriToPath(state.extensionContext.logUri.fsPath);
        zipArchive.addLocalFolder(coreLogPath, "logs"); // add core extension logs
        // add language extension logs from sibling directories
        const parentLogDir = pathlib.dirname(coreLogPath);
        for (const extId of LANGUAGE_EXTENSION_IDS) {
          const extLogDir = pathlib.join(parentLogDir, extId);
          try {
            const stat = await fs.stat(extLogDir);
            if (stat.isDirectory()) {
              zipArchive.addLocalFolder(extLogDir, `logs/${extId}`);
            }
          } catch {
            logger.debug(`Language extension log directory not found: ${extLogDir}`);
          }
        }
        if (traceDirFound && includeLLMTraces === "Yes") {
          zipArchive.addLocalFolder(traceDir as string, "traces");
        }
        if (providerConfigWritten) {
          zipArchive.addLocalFile(providerConfigPath);
        }
        if (extensionConfigWritten) {
          zipArchive.addLocalFile(extensionConfigPath);
        }
        await fs.mkdir(pathlib.dirname(archivePath), {
          recursive: true,
        });
        await zipArchive.writeZipPromise(archivePath);
        window.showInformationMessage(`Debug archive created at: ${archivePath}`);
      } catch (error) {
        logger.error("Error generating debug archive", { error, archivePath });
        window.showErrorMessage(
          `Failed to generate debug archive: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        await fs.unlink(providerConfigPath);
        await fs.unlink(extensionConfigPath);
      } catch (error) {
        logger.error("Error cleaning up temporary files", {
          error,
          providerConfigPath,
          extensionConfigPath,
        });
      }
    },
    [`${EXTENSION_NAME}.configureSolutionServerCredentials`]: async () => {
      // Credentials are now configured through the Hub Settings form
      window.showInformationMessage(
        "Please configure Hub credentials through the Hub Configuration panel.",
      );
      executeExtensionCommand("openHubSettingsPanel");
    },

    [`${EXTENSION_NAME}.syncHubProfiles`]: async (
      silent: boolean = false,
      application?: HubApplication,
    ): Promise<SyncResult | undefined> => {
      logger.info("Syncing profiles from Hub", { silent, applicationId: application?.id });

      const profileSyncClient = state.hubConnectionManager.getProfileSyncClient();

      if (!profileSyncClient) {
        if (!silent) {
          window.showWarningMessage("Profile sync is not enabled or Hub is not connected");
        }
        return;
      }

      // Skip if analysis or solution is in progress to avoid disrupting user work
      if (state.data.isAnalyzing || state.data.isFetchingSolution) {
        logger.debug("Skipping profile sync - analysis or solution in progress");
        return;
      }
      // Get workspace root - convert from URI to file path if needed
      const workspaceRootUri = state.data.workspaceRoot;
      const workspaceRoot = workspaceRootUri.startsWith("file://")
        ? vscode.Uri.parse(workspaceRootUri).fsPath
        : workspaceRootUri;

      // Update state to show syncing (only if not silent)
      if (!silent) {
        state.mutate((draft) => {
          draft.isSyncingProfiles = true;
        });
      }

      try {
        // Get repository information (pass original URI string, it handles conversion)
        const repoInfo = await getRepositoryInfo(workspaceRootUri, logger);

        if (!repoInfo) {
          if (!silent) {
            window.showWarningMessage("Workspace is not a git repository");
          }
          return;
        }

        // Determine sync directory (use file system path, not URI)
        // Hub-synced profiles go to a dedicated directory we own,
        // separate from user-managed in-tree profiles
        const syncDir = getHubProfilesDir(workspaceRoot);

        // A cluster run branch checked out by the extension keeps its
        // application, which matching by the current branch would not find.
        const knownApplication =
          application ??
          (await rememberedApplication(
            state.extensionContext.workspaceState,
            profileSyncClient,
            repoInfo,
          ));

        logger.info("Syncing profiles", {
          repoInfo,
          syncDir,
          applicationId: knownApplication?.id,
        });
        const result = await profileSyncClient.syncProfiles(repoInfo, syncDir, knownApplication);

        // Manage ConfigErrors based on result
        state.mutate((draft) => {
          // Clear previous profile sync errors
          draft.configErrors = draft.configErrors.filter(
            (e) => e.type !== "no-hub-profiles" && e.type !== "hub-profile-sync-failed",
          );

          if (result.profilesFound === 0) {
            // Add ConfigError if no profiles were found (either no application or application has no profiles)
            draft.configErrors.push(createConfigError.noHubProfiles());
          } else if (result.profilesFound > result.profilesSynced) {
            // Add ConfigError if some profiles failed to sync
            const failedCount = result.profilesFound - result.profilesSynced;
            draft.configErrors.push(
              createConfigError.hubProfileSyncFailed(failedCount, result.profilesFound),
            );
          }
        });

        if (result.success && result.profilesSynced > 0) {
          // Set synced profile files as read-only to prevent manual edits
          await setProfileFilesReadOnly(syncDir, logger);

          if (!silent) {
            window.showInformationMessage(
              `Synced ${result.profilesSynced}/${result.profilesFound} profiles from Hub`,
            );
          }
          // Note: Profile watcher will automatically reload profiles from .konveyor/hub-profiles/
        } else if (!result.success) {
          if (!silent) {
            window.showWarningMessage(`Profile sync failed: ${result.error}`);
          }
        }
        return result;
      } catch (error) {
        logger.error("Profile sync failed", error);

        if (!silent) {
          if (error instanceof Error && error.message.includes("Multiple applications")) {
            window.showErrorMessage(
              "Multiple Hub applications found for this repository. Please configure sync manually.",
            );
          } else {
            window.showErrorMessage(
              `Failed to sync profiles: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        return {
          success: false,
          profilesFound: 0,
          profilesSynced: 0,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        // Clear syncing state (only if not silent)
        if (!silent) {
          state.mutate((draft) => {
            draft.isSyncingProfiles = false;
          });
        }
      }
    },

    [`${EXTENSION_NAME}.enableGenAI`]: async () => {
      logger.info("Enabling GenAI functionality");
      try {
        await enableGenAI();
        window.showInformationMessage("GenAI functionality has been enabled.");
      } catch (error) {
        logger.error("Error enabling GenAI:", error);
        window.showErrorMessage(`Failed to enable GenAI: ${error}`);
      }
    },

    [`${EXTENSION_NAME}.showDiffWithDecorations`]: async (
      filePath: string,
      diff: string,
      content: string,
      messageToken: string,
    ) => {
      try {
        logger.debug("showDiffWithDecorations using vertical diff", { filePath, messageToken });

        // Check if vertical diff system is initialized
        if (!state.staticDiffAdapter) {
          throw new Error("Vertical diff system not initialized");
        }

        // Set activeDecorators to indicate decorators are being applied
        state.mutate((draft) => {
          if (!draft.activeDecorators) {
            draft.activeDecorators = {};
          }
          draft.activeDecorators[messageToken] = filePath;
        });
        logger.info(
          `[Commands] Set activeDecorators for messageToken: ${messageToken}, filePath: ${filePath}`,
        );

        // Get original content — prefer the cached version from modifiedFiles
        // since Goose writes files to disk before we process them, so disk
        // content is already the modified version.
        const uri = Uri.file(filePath);
        const cachedFileState = state.modifiedFiles.get(uri.fsPath);
        let originalContent = cachedFileState?.originalContent ?? "";

        if (!originalContent) {
          try {
            const doc = await workspace.openTextDocument(uri);
            originalContent = doc.getText();
          } catch {
            logger.debug(`File not found, treating as new file: ${filePath}`);
            originalContent = "";
          }
        }

        // Check if diff is for a new file (no original content)
        const isNewFile =
          originalContent === "" &&
          !(await workspace.fs.stat(uri).then(
            () => true,
            () => false,
          ));
        if (isNewFile) {
          logger.info(`Skipping decorator view for new file: ${filePath}`);
          // For new files, we can't show decorators since there's no file to decorate
          // Just clear the activeDecorators to indicate completion
          state.mutate((draft) => {
            if (draft.activeDecorators) {
              delete draft.activeDecorators[messageToken];
            }
          });
          return;
        }

        // Apply using Continue's system
        await state.staticDiffAdapter.applyStaticDiff(
          filePath,
          diff,
          originalContent,
          messageToken,
        );

        logger.info("Vertical diff applied successfully");
      } catch (error) {
        logger.error("Error in vertical diff:", error);

        // Clear activeDecorators on error
        state.mutate((draft) => {
          if (draft.activeDecorators) {
            delete draft.activeDecorators[messageToken];
          }
        });
        logger.debug(
          `[Commands] Cleared activeDecorators on error for messageToken: ${messageToken}`,
        );

        vscode.window.showErrorMessage(`Failed to show diff: ${error}`);
      }
    },

    [`${EXTENSION_NAME}.acceptDiff`]: async (fileUri?: string) => {
      if (!fileUri) {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          return;
        }
        fileUri = editor.document.uri.toString();
      }
      if (!state.staticDiffAdapter) {
        vscode.window.showErrorMessage("Vertical diff system not initialized");
        return;
      }

      // Capture the messageToken (streamId) before accepting clears it
      const messageToken = state.verticalDiffManager?.getStreamIdForFile(fileUri);

      await state.staticDiffAdapter.acceptAll(fileUri);

      // Save the document after accepting changes
      const editor = vscode.window.activeTextEditor;
      if (editor && editor.document.uri.toString() === fileUri) {
        await editor.document.save();
      }

      // If this file was part of batch review, advance it
      if (messageToken) {
        const filePath = normalizeFilePath(vscode.Uri.parse(fileUri).fsPath);
        const content = editor?.document.getText() || "";
        try {
          await handleFileResponse(messageToken, "apply", filePath, content, state, true);
        } catch (err) {
          logger.debug("[acceptDiff] handleFileResponse error (may not be in batch)", err);
        }
        state.mutate((draft) => {
          if (draft.pendingBatchReview) {
            draft.pendingBatchReview = draft.pendingBatchReview.filter(
              (file) => file.messageToken !== messageToken,
            );
          }
        });
        // Clear decorator after batch removal to avoid race
        state.mutate((draft) => {
          if (draft.activeDecorators && draft.activeDecorators[messageToken]) {
            delete draft.activeDecorators[messageToken];
          }
        });
      }

      vscode.window.showInformationMessage("Changes accepted and document saved");
    },

    [`${EXTENSION_NAME}.rejectDiff`]: async (fileUri?: string) => {
      if (!fileUri) {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          return;
        }
        fileUri = editor.document.uri.toString();
      }
      if (!state.staticDiffAdapter) {
        vscode.window.showErrorMessage("Vertical diff system not initialized");
        return;
      }

      // Capture the messageToken (streamId) before rejecting clears it
      const messageToken = state.verticalDiffManager?.getStreamIdForFile(fileUri);

      await state.staticDiffAdapter.rejectAll(fileUri);

      // Save the document after rejecting changes
      const editor = vscode.window.activeTextEditor;
      if (editor && editor.document.uri.toString() === fileUri) {
        await editor.document.save();
      }

      // If this file was part of batch review, advance it
      if (messageToken) {
        const filePath = vscode.Uri.parse(fileUri).fsPath;
        try {
          await handleFileResponse(messageToken, "reject", filePath, undefined, state, true);
        } catch (err) {
          logger.debug("[rejectDiff] handleFileResponse error (may not be in batch)", err);
        }
        state.mutate((draft) => {
          if (draft.pendingBatchReview) {
            draft.pendingBatchReview = draft.pendingBatchReview.filter(
              (file) => file.messageToken !== messageToken,
            );
          }
        });
        // Clear decorator after batch removal to avoid race
        state.mutate((draft) => {
          if (draft.activeDecorators && draft.activeDecorators[messageToken]) {
            delete draft.activeDecorators[messageToken];
          }
        });
      }

      vscode.window.showInformationMessage("Changes rejected and document saved");
    },

    [`${EXTENSION_NAME}.acceptVerticalDiffBlock`]: async (fileUri: string, blockIndex: number) => {
      try {
        logger.info("acceptVerticalDiffBlock called", { fileUri, blockIndex });
        const filePath = vscode.Uri.parse(fileUri).fsPath;
        if (!state.staticDiffAdapter) {
          throw new Error("Vertical diff system not initialized");
        }
        await state.staticDiffAdapter.acceptRejectBlock(filePath, blockIndex, true);
      } catch (error) {
        logger.error("Error accepting diff block:", error);
        window.showErrorMessage(`Failed to accept changes: ${error}`);
      }
    },

    [`${EXTENSION_NAME}.rejectVerticalDiffBlock`]: async (fileUri: string, blockIndex: number) => {
      try {
        logger.info("rejectVerticalDiffBlock called", { fileUri, blockIndex });
        const filePath = vscode.Uri.parse(fileUri).fsPath;
        if (!state.staticDiffAdapter) {
          throw new Error("Vertical diff system not initialized");
        }
        await state.staticDiffAdapter.acceptRejectBlock(filePath, blockIndex, false);
      } catch (error) {
        logger.error("Error rejecting diff block:", error);
        window.showErrorMessage(`Failed to reject changes: ${error}`);
      }
    },

    [`${EXTENSION_NAME}.clearDiffDecorations`]: async (filePath?: string) => {
      try {
        if (filePath) {
          const fileUri = vscode.Uri.file(filePath).toString();
          await state.verticalDiffManager?.clearForFileUri(fileUri, false);
        } else {
          // Clear all active diffs
          if (state.verticalDiffManager) {
            for (const fileUri of state.verticalDiffManager.fileUriToCodeLens.keys()) {
              await state.verticalDiffManager.clearForFileUri(fileUri, false);
            }
          }
        }
      } catch (error) {
        logger.error("Error clearing diff decorations:", error);
      }
    },

    [`${EXTENSION_NAME}.showDiffActions`]: async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }

      const filePath = editor.document.fileName;
      const fileUri = editor.document.uri.toString();

      if (!state.verticalDiffManager) {
        vscode.window.showInformationMessage("No active diff session");
        return;
      }

      const handler = state.verticalDiffManager.getHandlerForFile(fileUri);
      if (!handler || !handler.hasDiffForCurrentFile()) {
        vscode.window.showInformationMessage("No active diff changes in this file");
        return;
      }

      const blocks = state.verticalDiffManager.fileUriToCodeLens.get(fileUri) || [];
      const totalGreen = blocks.reduce((sum, b) => sum + b.numGreen, 0);
      const totalRed = blocks.reduce((sum, b) => sum + b.numRed, 0);

      const action = await vscode.window.showQuickPick(
        [
          {
            label: `$(check) Accept All Changes (${totalGreen}+ ${totalRed}-)`,
            description: "Accept all diff changes in this file",
            value: "accept",
          },
          {
            label: `$(x) Reject All Changes`,
            description: "Reject all diff changes in this file",
            value: "reject",
          },
        ],
        {
          placeHolder: "Choose an action for all diff changes",
        },
      );

      if (action?.value === "accept") {
        await executeExtensionCommand("acceptDiff", filePath);
      } else if (action?.value === "reject") {
        await executeExtensionCommand("rejectDiff", filePath);
      }
    },

    [`${EXTENSION_NAME}.runHealthCheck`]: async () => {
      logger.info("Running health check command...");

      try {
        const registry = getHealthCheckRegistry();
        if (!registry) {
          const errorMessage = "Health check registry not initialized";
          logger.error(errorMessage);
          window.showErrorMessage(`${EXTENSION_NAME}: ${errorMessage}`);
          return;
        }

        // Show progress notification
        await window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Running ${EXTENSION_NAME} Health Check...`,
            cancellable: false,
          },
          async (progress) => {
            progress.report({ increment: 0, message: "Starting checks..." });

            // Run health checks
            const healthCheckContext = {
              logger,
              state,
              vscode,
            };

            const report = await runHealthCheck(healthCheckContext, registry);

            progress.report({ increment: 100, message: "Health check complete" });

            // Format the report
            const formattedReport = formatHealthCheckReport(report);

            // Write to output channel via logger - split into individual lines
            // so each line is its own log message (prevents \n from being escaped in JSON)
            const reportLines = formattedReport.split("\n");
            reportLines.forEach((line) => logger.info(line));

            // Write report to file in .vscode/konveyor directory
            let reportFileName: string | null = null;
            let reportFilePath: vscode.Uri | null = null;
            try {
              const dataFolderPath = paths().data;
              if (dataFolderPath) {
                const dateString = new Date()
                  .toISOString()
                  .replaceAll(":", "")
                  .replaceAll("-", "")
                  .substring(0, 15);
                reportFilePath = vscode.Uri.joinPath(
                  dataFolderPath,
                  `health-check_${dateString}.txt`,
                );

                await vscode.workspace.fs.writeFile(
                  reportFilePath,
                  Buffer.from(formattedReport, "utf8"),
                );

                reportFileName = `health-check_${dateString}.txt`;
                logger.info(`Health check report written to: ${reportFilePath.fsPath}`);
              }
            } catch (fileError) {
              logger.error("Failed to write health check report to file", { error: fileError });
            }

            // Show summary notification
            const detailsText = reportFileName
              ? `View the Output panel or the log file ${reportFileName} for details.`
              : "View the Output panel for details.";

            const statusMessages: Record<CheckStatus, string> = {
              pass: `All checks passed! ${detailsText}`,
              warning: `Some checks have warnings. ${detailsText}`,
              fail: `Some checks failed. ${detailsText}`,
              skip: `Health check completed. ${detailsText}`,
            };

            const message = `Health Check: ${statusMessages[report.overallStatus]}`;

            const handleSelection = async (selection: string | undefined) => {
              if (selection === "Open Output Panel") {
                commands.executeCommand("workbench.action.output.toggleOutput");
              } else if (selection === "Open Log File" && reportFilePath) {
                const doc = await vscode.workspace.openTextDocument(reportFilePath);
                await vscode.window.showTextDocument(doc, { preview: false });
              }
            };

            const buttons = reportFilePath
              ? ["Open Output Panel", "Open Log File"]
              : ["Open Output Panel"];

            if (report.overallStatus === "pass") {
              window.showInformationMessage(message, ...buttons).then(handleSelection);
            } else if (report.overallStatus === "warning") {
              window.showWarningMessage(message, ...buttons).then(handleSelection);
            } else {
              window.showErrorMessage(message, ...buttons).then(handleSelection);
            }
          },
        );
      } catch (error) {
        logger.error("Error running health check", { error });
        window.showErrorMessage(
          `Health check failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
};

export function registerAllCommands(state: ExtensionState) {
  // Create a child logger for commands
  const logger = state.logger.child({ component: "vscode.commands" });

  let commandMap: { [command: string]: (...args: any) => any };

  // Try to create the command map
  try {
    commandMap = commandsMap(state, logger);
  } catch (error) {
    const errorMessage = `Failed to create command map: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(errorMessage, { error });
    window.showErrorMessage(
      `${EXTENSION_SHORT_NAME} extension failed to initialize commands. The extension cannot function properly.`,
    );
    throw new Error(errorMessage);
  }

  // Check if command map is empty (unexpected)
  const commandEntries = Object.entries(commandMap);
  if (commandEntries.length === 0) {
    const errorMessage = `Command map is empty - no commands available to register`;
    logger.error(errorMessage);
    window.showErrorMessage(
      `${EXTENSION_SHORT_NAME} extension has no commands to register. The extension cannot function properly.`,
    );
    throw new Error(errorMessage);
  }

  for (const [command, callback] of commandEntries) {
    try {
      state.extensionContext.subscriptions.push(commands.registerCommand(command, callback));
    } catch (error) {
      throw new Error(`Failed to register command '${command}': ${error}`);
    }
  }

  // Create and register CodeLens provider for vertical diff blocks
  try {
    if (state.verticalDiffManager) {
      const verticalCodeLensProvider = new VerticalDiffCodeLensProvider(state.verticalDiffManager);

      state.extensionContext.subscriptions.push(
        vscode.languages.registerCodeLensProvider(
          [{ scheme: "file" }, { scheme: "untitled" }],
          verticalCodeLensProvider,
        ),
        verticalCodeLensProvider,
      );

      // Connect refresh callback
      state.verticalDiffManager.refreshCodeLens = () => verticalCodeLensProvider.refresh();

      logger.info("Vertical diff CodeLens provider registered successfully");
    } else {
      logger.warn("Vertical diff manager not initialized, skipping CodeLens registration");
    }
  } catch (error) {
    logger.error("Failed to register vertical diff CodeLens provider:", error);
    throw new Error(`Failed to register vertical diff CodeLens provider: ${error}`);
  }
}
