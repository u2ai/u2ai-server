/**
 * @file src/config/merge.js
 * @module config/merge
 * @purpose Deep merge of configuration sources and the record test every normalizer needs.
 * @depends config-merge
 * @exports isRecord, deepMerge, getPath, setPath
 * @ai.tags config, merge
 * @ai.hint pure
 */

// One canonical implementation lives in the shared package: it also keeps lossless
// numbers through the merge instead of turning them into plain records.
export { isRecord, deepMerge, getPath, setPath } from '@u2ai/shared/config-merge';
