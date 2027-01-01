import fs from 'node:fs';
import path from 'node:path';
import type { SessionRepository } from '../../shared/types/ports/session-repository';

/** Canonical workspace path; falls back to an absolute path when it cannot be resolved on disk. */
export function tryRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * IDs of the given sessions whose saved workspace is the same directory as `workspacePath`.
 * Sessions store the path as the user spelled it, so an exact string lookup can miss them.
 */
export function findSessionsBoundToWorkspace(
  sessionRepo: Pick<SessionRepository, 'findById'>,
  sessionIds: readonly string[],
  workspacePath: string,
): string[] {
  const target = tryRealpath(workspacePath);
  return sessionIds.filter((id) => {
    const session = sessionRepo.findById(id);
    return session !== null && tryRealpath(session.workspacePath) === target;
  });
}
