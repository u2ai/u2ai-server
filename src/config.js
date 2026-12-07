/**
 * @file src/config.js
 * @module config
 * @purpose Public face of the configuration system implemented in src/config/*.js.
 * @depends config/index, config/constants, config/defaults, config/env, config/merge, config/parser, config/paths, config/validate
 * @exports loadConfig, ensureConfigFile, redactConfig, applyOverrides, defaults, cloneDefaults, defaultConfigText, ENUMS, KiB, MiB, ENV_PREFIX, fromEnv, envConfigPath, deepMerge, isRecord, getPath, setPath, readConfigFile, writeConfigFile, readMcpFile, writeMcpFile, registerService, removeService, registerMcpServer, removeMcpServer, expandPlaceholders, mergeSources, defaultHome, homeConfigFile, homeMcpFile, homeSkillsDir, homeLogsDir, serveFile, homeTmpDir, homeRunDir, homeLayout, resolveConfigPath, ensureHomeDir, validateConfig
 * @ai.tags config
 * @ai.hint keep
 */

export {
  loadConfig,
  ensureConfigFile,
  redactConfig,
  applyOverrides,
} from './config/index.js';

export { defaults, cloneDefaults, defaultConfigText } from './config/defaults.js';
export { ENUMS, KiB, MiB, ENV_PREFIX, BUILTIN_ROLE_NAMES } from './config/constants.js';
export { fromEnv, envConfigPath } from './config/env.js';
export { deepMerge, isRecord, getPath, setPath } from '@u2ai/shared/config-merge';
export {
  readConfigFile,
  writeConfigFile,
  readMcpFile,
  writeMcpFile,
  registerService,
  removeService,
  registerMcpServer,
  removeMcpServer,
  expandPlaceholders,
  mergeSources,
} from './config/parser.js';
export {
  defaultHome,
  homeConfigFile,
  homeMcpFile,
  homeSkillsDir,
  homeLogsDir,
  serveFile,
  homeTmpDir,
  homeRunDir,
  homeLayout,
  resolveConfigPath,
  ensureHomeDir,
} from './config/paths.js';
export { validateConfig } from './config/validate.js';
