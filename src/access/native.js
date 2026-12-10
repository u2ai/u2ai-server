/**
 * @file src/access/native.js
 * @module access/native
 * @purpose The door to the default backend of the access: the disk and the processes of Node.js.
 *
 *   The backend itself lives in the shared package of the house: it is the same backend for
 *   every package, and a copy of it here would be a copy that nobody keeps in step with the
 *   original. So this module is only the name the server has always known.
 *
 * @depends @u2ai/shared/access-native
 * @usedBy access/index
 * @exports createNativeFileSystem, createNativeExecutor, createNativeBackend
 * @ai.tags filesystem, exec, access
 * @ai.hint keep
 */

export {
    createNativeFileSystem,
    createNativeExecutor,
    createNativeBackend,
} from '@u2ai/shared/access-native';
