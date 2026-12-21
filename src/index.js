/**
 * @file src/index.js
 * @module index
 * @purpose Barrel re-export: everything the CLI and the public API use.
 * @ai.hint keep
 */

export { main, EXIT } from './cli.js';
export { mainTui } from './tui/cli.js';
export { parseArgv } from './cli/parser.js';
export { HELP, COMMAND_NAMES } from './help.js';
export { COLORS, paint } from './cli/colors.js';
export { createPlainRenderer, createRenderer, detectMode, eventLine } from './cli/renderer.js';
export { checkNodeVersion, REQUIRED_NODE } from './cli/compatibility.js';
export { runDoctor, formatDoctor, CHECK_STATES } from './cli/doctor.js';

export * from './config.js';
export {
    parseFrontmatter,
    skillsDirectory,
    skillDirectories,
    discoverSkills,
    buildSkillInstructions,
    readSkill,
    loadRolePacks,
    skillsForRole,
} from './agent/skills.js';
export {
    GUIDANCE_SKILL,
    GUIDANCE_SOURCE,
    builtinSkillsDir,
    guidanceSkillDir,
    guidesDir,
    guideIndex,
    guidanceCategories,
    searchGuides,
    readGuide,
    runGuidanceCli,
    guidanceSearchText,
    guidanceRetrieveText,
    guidanceCatalogText,
    guidanceFromCli,
} from './agent/guidance.js';
export {
    WEB_RULE_KINDS,
    WEB_RULES,
    WEB_BRIEF,
    webRuleKinds,
    webRulesText,
    isWebProject,
    webWorkNote,
} from './agent/web.js';
export {
    markupClasses,
    markupIds,
    anchorIds,
    styleClasses,
    styleIds,
    scriptClasses,
    scriptIds,
    styleReferences,
    resolveStyleRef,
    validateStyleRefs,
    checkMarkupStyles,
    checkWiring,
    checkAssets,
    checkTokens,
    webCheckText,
    checkWebProject,
} from './agent/web-check.js';
export {
    SCAFFOLD_VERSIONS,
    FRAMEWORKS,
    detectPackageManager,
    manifestMissingPackages,
    ensureScaffold,
    ensureStyleCompiler,
    applySetup,
    installDependencies,
    setupReadiness,
    webSetupText,
} from './agent/web-setup.js';

export {
    buildResponsesBody,
    parseResponse,
    extractToolCalls,
    imagePart,
    textPart,
    functionTool,
    parseJsonText,
    createStreamReducer,
    outputText,
    refusalText,
    normalizeUsage,
} from '@u2ai/shared/openai-responses';
export {
    createClient,
    resolveBackends,
} from '@u2ai/shared/openai-client';
export {
    ApiError,
    isAbortError,
    normalizeBaseURL,
    normalizeHeaders,
    retryDelayMs,
    apiErrorFrom,
    readBody,
} from '@u2ai/shared/openai-http';
export { createTransport } from '@u2ai/shared/openai-fetch';
export { parseSSE } from '@u2ai/shared/openai-sse';
export {
    fallbackChain,
    fallbackModels,
    fallbackWorthy,
    modelRefusal,
    withModelFallback,
} from '@u2ai/shared/openai-fallback';
export {
    DECISIONS_PATH,
    buildDecisionBody,
    parseDecisionAnswer,
    validateDecisionQuestions,
} from '@u2ai/shared/openai-decisions';
export {
    BATCH_ENDPOINT,
    BATCH_WINDOW,
    buildBatchJsonl,
    parseBatchResults,
    batchEndpointFor,
    submitBatch,
    fetchBatch,
    runBatch,
} from './openai/batch.js';
export {
    MODEL_PROFILES,
    getModelProfile,
    snapEffort,
    contextBytes,
    maxOutputFor,
} from '@u2ai/shared/model';
export {
    FAMILY_PREFIX,
    GROUP_PREFIX,
    familyName,
    groupName,
    familyModels,
    groupMembers,
    resolveModelRef,
    familyLadder,
    groupLadder,
} from '@u2ai/shared/model-refs';

export {
    PROTOCOL_VERSION,
    MAX_FRAME_BYTES,
    MAX_COMPLETION_CONTEXT_BYTES,
    MAX_COMPLETION_FRAME_BYTES,
    TOOL_REQUEST_TIMEOUT_MS,
    COMPLETION_WINDOWS,
    COMMANDS,
    APPROVE_MODES,
    DECISIONS,
    START_FIELDS,
    REJECTED_START_FIELDS,
    FRAME_TYPES,
    EVENT_TYPES,
    PROCESSABLE_TOOLS,
    END_STATUSES,
    ROLES,
    completionWindowLines,
} from './shared/protocol.js';
export {
    sanitizeValue,
    encodeFrame,
    errorFrame,
    readyFrame,
    runStartedFrame,
    runEndedFrame,
    runEventFrame,
    completionFrame,
    buildCompletionFrame,
} from './shared/encoder.js';
export {
    decodeFrame,
    validateFrame,
    validateStart,
    validateComplete,
    validateClaim,
    validateToolResult,
} from './shared/decoder.js';

export {
    WS_GUID,
    CLOSE,
    WsConnection,
    acceptKey,
    encodeWsFrame,
    listenWebSocket,
} from './server/ws.js';
export { HTTP_ROUTES, checkToken, requestToken, readJsonBody, createHttpHandler } from './server/http.js';
export { SERVE_FILE_MODE, pidAlive, readServeRecord, writeServeRecord, startServe } from './server/serve.js';
export { createHub, attachConnection, attachCompletionSocket } from './server/u2ai.js';
export { createServerAgent, AGENT_COMMANDS, AGENT_INSTRUCTIONS } from './server/agent.js';
export {
    RUN_STATE_FILE,
    changesRel,
    publishServer,
    writeRunState,
    signRun,
} from './server/publish.js';
export {
    HOUSE_DIR,
    HOUSE_TMP,
    HOUSE_ASSETS,
    HOUSE_LOGS,
    HOUSE_WORK,
    MANIFEST_FILE,
    MANIFEST_VERSION,
    HOUSE_SYSTEMS,
    houseDir,
    workRel,
    workDir,
    runStateDir,
    assetsDir,
    logsDir,
    manifestPath,
    toProjectPath,
    readManifest,
    writeManifest,
    publish,
    findGenerated,
    writeFileAtomic,
} from '@u2ai/shared/house';
export {
    MCP_PROTOCOL_VERSION,
    MCP_SUPPORTED_PROTOCOLS,
    MCP_ERROR,
    MCP_RESOURCES,
    MCP_PROMPTS,
    mcpToolList,
    mcpClientToolList,
    createMcpServer,
    createMcpHttpHandler,
    startHttpServer,
    newMcpToken,
    errorResponse,
} from './server/mcp.js';
export { startStdioServer } from './server/stdio.js';

// --- the Agent Client Protocol -----------------------------------------------------------------
export {
    ACP_PROTOCOL_VERSION,
    ACP_SUPPORTED_VERSIONS,
    ACP_ERROR,
    ACP_METHODS,
    ACP_SESSION_UPDATES,
    ACP_TOOL_KINDS,
    ACP_STOP_REASONS,
    ACP_PERMISSION_KINDS,
    ACP_MODE_KINDS,
    acpKindOf,
    acpStopReasonOf,
    acpPermissionKind,
    acpText,
    acpContentBlock,
    acpToolCallContent,
} from '@u2ai/shared/acp-protocol';
export { startAcpStdio } from '@u2ai/shared/acp-stdio';
export { createAcpServer } from '@u2ai/shared/acp-server';
export { createProfile, isProfile, checkProfile, PROFILE_FIELDS } from '@u2ai/shared/acp-profile';
export { createSessionStore, acpSessionId, acpSessionState } from '@u2ai/shared/acp-session';
export { runAcpTurn, acpPromptText, acpMessageId } from '@u2ai/shared/acp-turn';
export {
    acpPermissionRequest,
    acpPermissionOutcome,
    createPermissionMemory,
    acpRememberKey,
} from '@u2ai/shared/acp-permissions';
export { acpPathToRelative, acpRelativeToAbsolute, acpPathInRoot } from '@u2ai/shared/acp-paths';
export { acpTerminalLevel, createTerminalBridge } from '@u2ai/shared/acp-terminal';
export { acpToolDefinition, acpToolCatalog, acpCallTool } from '@u2ai/shared/acp-tools';
export {
    acpMcpEntries,
    acpMcpToolName,
    acpProxyFromConnections,
    acpSafeServerName,
} from '@u2ai/shared/acp-proxy';
export {
    ACP_SESSION_STATE_FILE,
    ACP_HISTORY_FILE,
    acpSessionStateFile,
    acpHistoryFile,
    createAcpHouse,
} from '@u2ai/shared/acp-house';

export {
    NOISY_DIRS,
    isProtectedFileName,
    isForbiddenDirName,
    toPosix,
    isInside,
    resolveInside,
} from './agent/access.js';
export { createAccess, ACCESS_LIMITS, EXEC_LIMITS } from '@u2ai/shared/access';
export { createPathAccess, DEFAULT_MESSAGES } from '@u2ai/shared/access-paths';
export { createNativeBackend, createNativeFileSystem, createNativeExecutor } from '@u2ai/shared/access-native';
export { createMemoryBackend, createMemoryFileSystem, createMemoryExecutor } from '@u2ai/shared/access-memory';

// --- the shared memory, the protocol, the worker and the ramdisk of the house -------------
export {
    SHARED_MAGIC,
    SHARED_VERSION,
    SHARED_REGIONS,
    FLAG_CANCEL,
    sharedAvailable,
    createSharedBlock,
    readSharedBlock,
} from '@u2ai/shared/shared';
export {
    PROTOCOL_VERSION as HOUSE_PROTOCOL_VERSION,
    SPEC_VERSION as HOUSE_SPEC_VERSION,
    FRAME as HOUSE_FRAME,
    createFrame as createHouseFrame,
    isFrame as isHouseFrame,
    bytesFrame,
    base64Frame,
    bytesOfFrame,
    bytesOf,
    base64Bytes,
    base64Of,
} from '@u2ai/shared/protocol';
export {
    channelOf,
    startWorker,
    runWorker,
    workerMain,
    spawnWorker,
    runWorkerCycle,
    workerEntry,
} from '@u2ai/shared/worker';
export {
    RAMDISK_LIMITS,
    createRamdisk,
    createRamdiskFileSystem,
    createSharedByteCache,
    allocateMemory,
} from '@u2ai/shared/ramdisk';
export {
    CODE_MODE_VERSION,
    CODE_MODE_LIMITS,
    CodeModeError,
    createCodeModeSpec,
    normalizeCodeMode,
    runCodeMode,
    runCodeModeWorker,
    codeModeMain,
    startCodeModeWorker,
    codeModeEntry,
} from '@u2ai/shared/code-mode';
export {
    CODE_MODE_TOOL,
    codeModeToolSpec,
    codeModeInstruction,
    createCodeModeRunner,
    codeModeBudgetFor,
} from '@u2ai/shared/agent-code-mode';
export {
    SERVER_WORKER_ENTRY,
    runServerWorker,
    spawnServerWorker,
    createServerWorker,
} from './agent/worker-runner.js';
export {
    SERVER_WORKER_TOOLS,
    normalizeServerSpec,
    serverSpecTexts,
    runServerCycle,
} from './agent/worker.js';
export {
    ROLE_SUBAGENTS,
    ROLE_SUBAGENT_NAMES,
    roleSubagentToolNames,
    roleSubagentNote,
    createRoleSubagentSpawner,
} from './agent/role-subagent.js';
export { formatBytes, formatDuration, truncateText } from './shared/format.js';
export {
    listFiles,
    readTextFile,
    searchFiles,
    writeTextFile,
    replaceInFile,
    deleteFile,
    makeDirectory,
    copyPath,
    isBinaryFile,
} from './tools/filesystem.js';
export {
    TOOL_SPECS,
    TOOL_NAMES,
    TOOL_CATEGORIES,
    TOOL_RISKS,
    TOOL_ALIASES,
    toolDefinitions,
    describeTool,
    toolCategory,
    toolRisk,
    toolsByCategory,
    toolAllowed,
    resolveToolName,
    needsApproval,
    executeToolRequest,
    executeTool,
} from './tools/tools.js';
export {
    SHELLS,
    MAX_COMMAND_TIMEOUT_MS,
    childEnvironment,
    scriptLaunch,
    runCommand,
    runProgram,
} from './tools/terminal.js';
export { assessCommandRisk, rewriteCommandText, guardCommandInput } from './tools/command-risk.js';
export { createToolCache } from './tools/cache.js';
export { fetchUrl, FETCH_LIMIT } from './tools/fetch.js';
export { picturePreview, PREVIEW_LIMIT } from './tools/preview.js';
export { searchSkillPacks, installSkillPack, readTarGz } from './tools/skills-install.js';
export { STORES, readStore, writeStore } from './tools/donor.js';
export { transferBetween, transferFile } from './tools/transfer.js';
export { createRunLog } from './server/runlog.js';
export {
    remoteHosts,
    remoteTarget,
    remoteRoot,
    openRemote,
    openTunnel,
    closeTunnel,
    listTunnels,
    openMount,
    closeMount,
    listMounts,
    closeRemote,
} from './agent/remote.js';
export {
    sshHosts,
    sshRun,
    sshReadFile,
    sshListFiles,
    sshSearchFiles,
    sshWriteFile,
    sshReplaceInFile,
    sshDeleteFile,
    sshMakeDirectory,
    sshCopyPath,
    sshTransfer,
    sshTunnel,
    sshMount,
} from './tools/remote.js';
export { PM2_ACTIONS, commandPm2 } from './cli/pm2.js';
export { FILE_COMMANDS_SCHEMA, CommandBatchError, executeFileCommands } from './tools/file-commands.js';
export {
    INDEX_HTML_INLINE_BYTES,
    parseJsonc,
    extractHtmlEntries,
    resolveSpecifier,
    mergeTaskDraft,
    formatWorkspace,
    scanWorkspace,
} from './tools/context.js';
export { suggestPaths, suggestCommands, suggest } from './tools/suggest.js';
export {
    chromiumCandidates,
    egoCandidates,
    findEgo,
    findChromium,
    resolveEngine,
    chromeArgs,
    startStaticServer,
    entryPage,
    screenshotPage,
} from './tools/browser.js';
export { collectPageDiagnostics, diagnosticsText } from './tools/cdp.js';
export {
    AGENT_FILE_NAMES,
    parseMention,
    collectMentions,
    discoverAgents,
    collectRoleContext,
    formatRoleContext,
} from './agent/context.js';
export {
    CLIENT_PROTOCOL_VERSIONS,
    McpError,
    createMcpClient,
    toolText,
} from './client/mcp.js';
export { startNodeServer } from './client/stdio.js';
export { createFetchTransport } from './client/fetch.js';
export { createHttpTransport, mcpUrl } from './client/http.js';
export {
    normalizeServer,
    proxyToolName,
    splitProxyToolName,
    proxyToolDefinition,
    connectServer,
    connectServers,
    createToolProxy,
    normalizeService,
    startServiceProcess,
    connectBus,
    connectService,
    listServices,
    httpUrlOf,
} from './client/proxy.js';

export {
    ROLE_NAMES,
    ROLE_PROMPTS,
    ROLE_TOOLS,
    resolveRoleSettings,
    roleToolNames,
    createRoleAsk,
    runRole,
    runAgent,
} from './roles/index.js';
export { ANALYZER_SCHEMA, analyzerPrompt, shapeAnalysis, analyzeTask } from './roles/analyzer.js';
export { DIRECTOR_SCHEMA, directorPrompt, shapePlan, planWork } from './roles/director.js';
export { EXECUTOR_SCHEMA, executorPrompt, shapeStepReport, executePlan } from './roles/executor.js';
export {
    TOOLER_SCHEMA,
    toolerPrompt,
    parseToolArguments,
    chooseTool,
    callTool,
    runTooler,
    allowedToolNames,
} from './roles/tooler.js';
export { SUGGESTER_SCHEMA, suggesterPrompt, shapeSuggestion, suggestAnswer } from './roles/suggester.js';
export { CALLABLE_INSTRUCTIONS, callablePrompt, runCallable } from './agent/callable.js';
export {
    COMPLETION_INSTRUCTIONS,
    MAX_LINE_BYTES,
    AutocompleteError,
    buildCompletionContext,
    completionPrompt,
    stripCompletion,
    stripModelTokens,
    stripDoubledClosers,
    stripLeadingEchoOfSuffix,
    acceptInsertion,
    fitInsertion,
    completeAtCursor,
} from './agent/autocomplete.js';
