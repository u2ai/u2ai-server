/**
 * @file src/access/paths.js
 * @module access/paths
 * @purpose The door to the rules of the paths: the model names a path, the access decides
 *          whether it may be touched.
 *
 *   The rules themselves live in the shared package of the house: they are the rules of the
 *   whole access layer, and every package of the house obeys the same ones — a path may not
 *   leave the root, the secrets are not accessible, the read-only directories are read-only.
 *
 *   A copy of them here would be a copy that nobody keeps in step with the original, and the
 *   copy is where the house gets its quiet divergences. So this module is only the name the
 *   server has always known.
 *
 * @depends @u2ai/shared/access-paths
 * @usedBy access/index, access/fs, access/exec, agent/access
 * @exports PROTECTED_FILES, FORBIDDEN_DIRS, READ_ONLY_DIRS, NOISY_DIRS, DEFAULT_MESSAGES,
 *          isProtectedFileName, isForbiddenDirName, isReadOnlyDirName, toPosix, isInside,
 *          resolveInside, createPathAccess
 * @ai.tags paths, sandbox, access
 * @ai.hint keep
 */

export * from '@u2ai/shared/access-paths';
