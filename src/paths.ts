import * as path from 'node:path';

/**
 * Resolves a configured path against the workspace root.
 *
 * Settings are written by hand in `settings.json`, where a relative path reads far better than
 * an absolute one, and the workspace is what "relative" can sensibly mean there.
 */
export function resolveAgainst(root: string | undefined, configured: string): string {
  if (!configured || path.isAbsolute(configured) || !root) {
    return configured;
  }
  return path.join(root, configured);
}

/**
 * The executable name the sidecar matches game windows against.
 *
 * A full path is what the user actually knows (the game may sit anywhere), but the sidecar
 * compares process names, so only the last segment is passed on. Windows separators are used
 * explicitly: the setting names a Windows executable regardless of where the extension runs.
 */
export function clientExeName(clientPath: string, clientExe: string): string {
  const trimmed = clientPath.trim();
  if (!trimmed) {
    return clientExe;
  }
  const name = path.win32.basename(trimmed);
  return name || clientExe;
}
