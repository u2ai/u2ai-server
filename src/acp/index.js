/**
 * @file src/acp/index.js
 * @module acp/index
 * @purpose The public surface of the Agent Client Protocol of the package.
 *
 *   Other packages of the house build their ACP agent on this: they take the protocol
 *   from here and give it their own **profile** — the name of their system, the
 *   catalogue of their tools, the executor of a call and the answer of a turn.
 *
 *   ```js
 *   import { createAcpServer, createSessionStore, startAcpStdio } from '@u2ai/server/acp';
 *
 *   const profile = createProfile({
 *       name: 'my-system',
 *       tools: async () => [{ name: 'do_it', description: '...', parameters: {} }],
 *       call: async (call) => ({ ok: true, output: 'done' }),
 *       ask: async () => ({ text: 'the answer' }),
 *   });
 *
 *   const server = createAcpServer({ profile, sessions: createSessionStore() });
 *   server.setTransport((message) => process.stdout.write(`${JSON.stringify(message)}\n`));
 *   startAcpStdio({ server });
 *   ```
 *
 * @depends acp/protocol, acp/stdio, acp/server, acp/profile, acp/session, acp/turn,
 *          acp/permissions, acp/paths, acp/terminal, acp/tools, acp/proxy
 * @usedBy package exports
 * @exports the whole surface of the protocol
 * @ai.hint keep
 */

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
} from './protocol.js';
export { startAcpStdio } from './stdio.js';
export { createAcpServer } from './server.js';
export { createProfile, isProfile, checkProfile, PROFILE_FIELDS } from './profile.js';
export { createSessionStore, acpSessionId, acpSessionState } from './session.js';
export { runAcpTurn, acpPromptText, acpMessageId } from './turn.js';
export {
    acpPermissionRequest,
    acpPermissionOutcome,
    createPermissionMemory,
    acpRememberKey,
} from './permissions.js';
export { acpPathToRelative, acpRelativeToAbsolute, acpPathInRoot } from './paths.js';
export { acpTerminalLevel, createTerminalBridge } from './terminal.js';
export { acpToolDefinition, acpToolCatalog, acpCallTool } from './tools.js';
export {
    acpMcpEntries,
    acpMcpToolName,
    acpProxyFromConnections,
    acpSafeServerName,
} from './proxy.js';
export {
    ACP_SESSION_STATE_FILE,
    ACP_HISTORY_FILE,
    acpSessionStateFile,
    acpHistoryFile,
    createAcpHouse,
} from './house.js';
export { createServerProfile, SERVER_MODES } from './profile-server.js';
