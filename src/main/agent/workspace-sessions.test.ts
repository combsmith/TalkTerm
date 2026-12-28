import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Session } from '../../shared/types/domain/session';
import { findSessionsBoundToWorkspace, tryRealpath } from './workspace-sessions';

describe('findSessionsBoundToWorkspace', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-ws-sessions-')));
    fs.mkdirSync(path.join(root, 'ws', 'nested'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('matches every spelling of the workspace but not nested, other or missing sessions', () => {
    const ws = path.join(root, 'ws');
    const paths: Record<string, string> = {
      exact: ws,
      trailing: `${ws}${path.sep}`,
      dotted: `${ws}${path.sep}nested${path.sep}..`,
      nested: path.join(ws, 'nested'),
      other: root,
    };
    const repo = {
      findById: (id: string): Session | null => {
        const workspacePath = paths[id];
        return workspacePath === undefined
          ? null
          : {
              id,
              sdkSessionId: 'sdk',
              workspacePath,
              status: 'paused',
              avatarPersonaId: 'mary',
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            };
      },
    };

    expect(findSessionsBoundToWorkspace(repo, [...Object.keys(paths), 'gone'], ws)).toEqual([
      'exact',
      'trailing',
      'dotted',
    ]);
  });

  it('falls back to an absolute path when the directory no longer exists', () => {
    const gone = path.join(root, 'gone');
    expect(tryRealpath(`${gone}${path.sep}x${path.sep}..`)).toBe(gone);
  });
});
