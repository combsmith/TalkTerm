import BetterSqlite3 from 'better-sqlite3';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  PREFERENCE_THRESHOLD_ESTABLISH,
  shouldEstablishPreference,
} from '../../shared/types/domain/preference';
import { initializeDatabase, type Database } from './database-initializer';
import { MemoryIndexStore } from './memory-index-store';
import { PreferenceTracker } from './preference-tracker';

function createTestDb(): BetterSqlite3.Database {
  const db = new BetterSqlite3(':memory:');
  db.pragma('foreign_keys = ON');
  initializeDatabase(db);
  return db;
}

function insertSession(
  db: Database,
  id: string,
  workspacePath = '/ws/alpha',
  avatarPersonaId = 'mary',
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO sessions (id, sdk_session_id, workspace_path, status, avatar_persona_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, null, workspacePath, 'active', avatarPersonaId, now, now);
}

describe('PreferenceTracker', () => {
  let db: BetterSqlite3.Database;
  let tracker: PreferenceTracker;
  let memoryStore: MemoryIndexStore;

  beforeEach(() => {
    db = createTestDb();
    tracker = new PreferenceTracker(db);
    memoryStore = new MemoryIndexStore(db);
  });

  afterEach(() => {
    db.close();
  });

  it('creates preference_state table idempotently on construction', () => {
    expect(() => new PreferenceTracker(db)).not.toThrow();
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'preference_state'")
      .get() as { name: string } | undefined;
    expect(row?.name).toBe('preference_state');
  });

  it('establishes a preference only on the 3rd consecutive identical choice', () => {
    const first = tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'brainstorm_technique',
      value: 'guided',
    });
    expect(first).toEqual({ established: null, shifted: false });
    expect(tracker.getPreference('mary', '/ws/alpha', 'brainstorm_technique')).toBeNull();
    expect(tracker.listPreferences('mary', '/ws/alpha')).toEqual([]);

    const second = tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'brainstorm_technique',
      value: 'guided',
    });
    expect(second).toEqual({ established: null, shifted: false });
    expect(tracker.getPreference('mary', '/ws/alpha', 'brainstorm_technique')).toBeNull();
    expect(tracker.listPreferences('mary', '/ws/alpha')).toEqual([]);

    const third = tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'brainstorm_technique',
      value: 'guided',
    });
    expect(third).toEqual({ established: 'guided', shifted: false });
    expect(tracker.getPreference('mary', '/ws/alpha', 'brainstorm_technique')).toBe('guided');

    const prefs = tracker.listPreferences('mary', '/ws/alpha');
    expect(prefs).toHaveLength(1);
    expect(prefs[0]).toMatchObject({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'brainstorm_technique',
      value: 'guided',
      consecutiveCount: PREFERENCE_THRESHOLD_ESTABLISH,
    });
    expect(shouldEstablishPreference(prefs[0]?.consecutiveCount ?? 0)).toBe(true);
    expect(Number.isNaN(Date.parse(prefs[0]?.updatedAt ?? ''))).toBe(false);
  });

  it('resets the establishment streak when interrupted by a different value', () => {
    const base = { agentType: 'mary', workspacePath: '/ws/alpha', key: 'technique' };
    tracker.recordChoice({ ...base, value: 'guided' });
    tracker.recordChoice({ ...base, value: 'guided' });
    expect(tracker.recordChoice({ ...base, value: 'mind-map' })).toEqual({
      established: null,
      shifted: false,
    });
    expect(tracker.recordChoice({ ...base, value: 'guided' })).toEqual({
      established: null,
      shifted: false,
    });
    expect(tracker.recordChoice({ ...base, value: 'guided' })).toEqual({
      established: null,
      shifted: false,
    });
    expect(tracker.recordChoice({ ...base, value: 'guided' })).toEqual({
      established: 'guided',
      shifted: false,
    });
  });

  it('shifts an established preference after 2 consecutive identical different choices', () => {
    const base = { agentType: 'mary', workspacePath: '/ws/alpha', key: 'output_destination' };
    tracker.recordChoice({ ...base, value: 'local' });
    tracker.recordChoice({ ...base, value: 'local' });
    tracker.recordChoice({ ...base, value: 'local' });

    const firstDifferent = tracker.recordChoice({ ...base, value: 'ado' });
    expect(firstDifferent).toEqual({ established: 'local', shifted: false });
    expect(tracker.getPreference('mary', '/ws/alpha', 'output_destination')).toBe('local');

    const secondDifferent = tracker.recordChoice({ ...base, value: 'ado' });
    expect(secondDifferent).toEqual({ established: 'ado', shifted: true });
    expect(tracker.getPreference('mary', '/ws/alpha', 'output_destination')).toBe('ado');
  });

  it('resets pending shift candidate when choosing the established value again', () => {
    insertSession(db, 'sess-1');
    const base = {
      sessionId: 'sess-1',
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'output_destination',
    };
    tracker.recordChoice({ ...base, value: 'local' });
    tracker.recordChoice({ ...base, value: 'local' });
    tracker.recordChoice({ ...base, value: 'local' });

    // One override starts candidate count at 1
    expect(tracker.recordChoice({ ...base, value: 'ado' })).toEqual({
      established: 'local',
      shifted: false,
    });
    // Returning to established value clears pending candidate
    expect(tracker.recordChoice({ ...base, value: 'local' })).toEqual({
      established: 'local',
      shifted: false,
    });
    const stateRow = db
      .prepare(
        `SELECT candidate_value, candidate_count FROM preference_state
         WHERE agent_type = ? AND workspace_path = ? AND pref_key = ?`,
      )
      .get('mary', '/ws/alpha', 'output_destination') as {
      candidate_value: string | null;
      candidate_count: number;
    };
    expect(stateRow).toEqual({ candidate_value: null, candidate_count: 0 });

    // Another single override still does not shift
    expect(tracker.recordChoice({ ...base, value: 'ado' })).toEqual({
      established: 'local',
      shifted: false,
    });
    // No duplicate memory_index entry when re-selecting the established value
    expect(memoryStore.findByType('preference')).toHaveLength(1);
  });

  it('resets shift streak when consecutive different choices do not match each other', () => {
    const base = { agentType: 'mary', workspacePath: '/ws/alpha', key: 'output_destination' };
    tracker.recordChoice({ ...base, value: 'local' });
    tracker.recordChoice({ ...base, value: 'local' });
    tracker.recordChoice({ ...base, value: 'local' });

    expect(tracker.recordChoice({ ...base, value: 'ado' })).toEqual({
      established: 'local',
      shifted: false,
    });
    expect(tracker.recordChoice({ ...base, value: 'github' })).toEqual({
      established: 'local',
      shifted: false,
    });
    expect(tracker.recordChoice({ ...base, value: 'github' })).toEqual({
      established: 'github',
      shifted: true,
    });
  });

  it('scopes preferences strictly by agentType, workspacePath, and key', () => {
    tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'technique',
      value: 'guided',
    });
    tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'technique',
      value: 'guided',
    });
    tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'technique',
      value: 'guided',
    });
    tracker.recordChoice({
      agentType: 'winston',
      workspacePath: '/ws/alpha',
      key: 'technique',
      value: 'first-principles',
    });
    tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/beta',
      key: 'technique',
      value: 'freeform',
    });
    tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'destination',
      value: 'github',
    });

    expect(tracker.getPreference('mary', '/ws/alpha', 'technique')).toBe('guided');
    expect(tracker.getPreference('winston', '/ws/alpha', 'technique')).toBeNull();
    expect(tracker.getPreference('mary', '/ws/beta', 'technique')).toBeNull();
    expect(tracker.getPreference('mary', '/ws/alpha', 'destination')).toBeNull();
    expect(tracker.listPreferences('winston', '/ws/alpha')).toEqual([]);
    expect(tracker.listPreferences('mary', '/ws/beta')).toEqual([]);
  });

  it('returns established preferences sorted by key and excludes unestablished candidates', () => {
    for (let i = 0; i < 3; i += 1) {
      tracker.recordChoice({
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'z_key',
        value: 'z-val',
      });
      tracker.recordChoice({
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'a_key',
        value: 'a-val',
      });
    }
    tracker.recordChoice({
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'm_pending',
      value: 'm-val',
    });

    const prefs = tracker.listPreferences('mary', '/ws/alpha');
    expect(prefs.map((p) => p.key)).toEqual(['a_key', 'z_key']);
    expect(prefs.map((p) => p.value)).toEqual(['a-val', 'z-val']);
  });

  it('records newly established and shifted preferences in memory_index when sessionId exists', () => {
    insertSession(db, 'sess-1');
    const base = {
      sessionId: 'sess-1',
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'brainstorm_technique',
    };

    tracker.recordChoice({ ...base, value: 'guided' });
    tracker.recordChoice({ ...base, value: 'guided' });
    expect(memoryStore.findByType('preference')).toHaveLength(0);

    tracker.recordChoice({ ...base, value: 'guided' });
    const afterEstablish = memoryStore.findRecent(20);
    expect(afterEstablish).toHaveLength(1);
    expect(afterEstablish[0]).toMatchObject({
      sessionId: 'sess-1',
      memoryType: 'preference',
      key: 'brainstorm_technique',
      value: 'guided',
    });

    tracker.recordChoice({ ...base, value: 'scamper' });
    expect(memoryStore.findByType('preference')).toHaveLength(1);

    tracker.recordChoice({ ...base, value: 'scamper' });
    const afterShift = memoryStore.findByType('preference');
    expect(afterShift).toHaveLength(2);
    expect(afterShift.map((e) => e.value)).toContain('scamper');
  });

  it('skips memory_index write when sessionId is omitted or empty', () => {
    const memoryInserts: string[] = [];
    const spyingDb: Database = {
      exec: (sql: string) => {
        db.exec(sql);
      },
      prepare: (sql: string) => {
        if (sql.includes('INSERT INTO memory_index')) {
          memoryInserts.push(sql);
        }
        return db.prepare(sql);
      },
      close: () => {
        db.close();
      },
    };
    const spyingTracker = new PreferenceTracker(spyingDb);

    for (let i = 0; i < 3; i += 1) {
      spyingTracker.recordChoice({
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'omitted_key',
        value: 'val-1',
      });
      spyingTracker.recordChoice({
        sessionId: '',
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'empty_key',
        value: 'val-2',
      });
    }

    expect(spyingTracker.getPreference('mary', '/ws/alpha', 'omitted_key')).toBe('val-1');
    expect(spyingTracker.getPreference('mary', '/ws/alpha', 'empty_key')).toBe('val-2');
    expect(memoryInserts).toEqual([]);
    expect(memoryStore.findByType('preference')).toEqual([]);
  });

  it('handles missing sessionId gracefully when PRAGMA foreign_keys is ON', () => {
    for (let i = 0; i < 3; i += 1) {
      const result = tracker.recordChoice({
        sessionId: 'non-existent-session',
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'technique',
        value: 'guided',
      });
      if (i === 2) {
        expect(result).toEqual({ established: 'guided', shifted: false });
      }
    }

    expect(tracker.getPreference('mary', '/ws/alpha', 'technique')).toBe('guided');
    expect(memoryStore.findByType('preference')).toEqual([]);
  });

  it('re-throws non-foreign-key errors when recording to memory_index', () => {
    const failingDb: Database = {
      exec: (sql: string) => {
        db.exec(sql);
      },
      prepare: (sql: string) => {
        if (sql.includes('INSERT INTO memory_index')) {
          return {
            run: () => {
              throw new Error('disk full');
            },
            get: () => undefined,
            all: () => [],
          };
        }
        return db.prepare(sql);
      },
      close: () => {
        db.close();
      },
    };
    const failingTracker = new PreferenceTracker(failingDb);
    const base = {
      sessionId: 'sess-1',
      agentType: 'mary',
      workspacePath: '/ws/alpha',
      key: 'technique',
      value: 'guided',
    };
    failingTracker.recordChoice(base);
    failingTracker.recordChoice(base);
    expect(() => failingTracker.recordChoice(base)).toThrow('disk full');
  });

  it('resets preferences and preference memories for a single workspace without affecting others or non-preference memories', () => {
    insertSession(db, 'sess-alpha-mary', '/ws/alpha', 'mary');
    insertSession(db, 'sess-beta-mary', '/ws/beta', 'mary');
    memoryStore.save({
      sessionId: 'sess-alpha-mary',
      memoryType: 'decision',
      key: 'architecture',
      value: 'clean',
      createdAt: new Date().toISOString(),
    });
    for (let i = 0; i < 3; i += 1) {
      tracker.recordChoice({
        sessionId: 'sess-alpha-mary',
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'technique',
        value: 'guided',
      });
      tracker.recordChoice({
        agentType: 'winston',
        workspacePath: '/ws/alpha',
        key: 'destination',
        value: 'local',
      });
      tracker.recordChoice({
        sessionId: 'sess-beta-mary',
        agentType: 'mary',
        workspacePath: '/ws/beta',
        key: 'technique',
        value: 'freeform',
      });
    }

    expect(tracker.resetPreferences('/ws/alpha')).toBe(2);
    expect(tracker.getPreference('mary', '/ws/alpha', 'technique')).toBeNull();
    expect(tracker.getPreference('winston', '/ws/alpha', 'destination')).toBeNull();
    expect(tracker.getPreference('mary', '/ws/beta', 'technique')).toBe('freeform');
    expect(memoryStore.findByType('preference')).toEqual([
      expect.objectContaining({ sessionId: 'sess-beta-mary', value: 'freeform' }),
    ]);
    expect(memoryStore.findByType('decision')).toHaveLength(1);
    expect(tracker.resetPreferences('/ws/missing')).toBe(0);
  });

  it('resets preferences scoped by workspacePath and agentType without affecting other personas or non-preference memories', () => {
    insertSession(db, 'sess-alpha-mary', '/ws/alpha', 'mary');
    insertSession(db, 'sess-alpha-winston', '/ws/alpha', 'winston');
    insertSession(db, 'sess-beta-mary', '/ws/beta', 'mary');
    memoryStore.save({
      sessionId: 'sess-alpha-mary',
      memoryType: 'decision',
      key: 'scope',
      value: 'mvp',
      createdAt: new Date().toISOString(),
    });
    for (let i = 0; i < 3; i += 1) {
      tracker.recordChoice({
        sessionId: 'sess-alpha-mary',
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'technique',
        value: 'guided',
      });
      tracker.recordChoice({
        sessionId: 'sess-alpha-winston',
        agentType: 'winston',
        workspacePath: '/ws/alpha',
        key: 'destination',
        value: 'local',
      });
      tracker.recordChoice({
        sessionId: 'sess-beta-mary',
        agentType: 'mary',
        workspacePath: '/ws/beta',
        key: 'technique',
        value: 'freeform',
      });
    }

    expect(tracker.resetPreferences('/ws/alpha', 'mary')).toBe(1);
    expect(tracker.getPreference('mary', '/ws/alpha', 'technique')).toBeNull();
    expect(tracker.getPreference('winston', '/ws/alpha', 'destination')).toBe('local');
    expect(tracker.getPreference('mary', '/ws/beta', 'technique')).toBe('freeform');
    expect(
      memoryStore
        .findByType('preference')
        .map((entry) => entry.sessionId)
        .sort(),
    ).toEqual(['sess-alpha-winston', 'sess-beta-mary']);
    expect(memoryStore.findByType('decision')).toHaveLength(1);
  });

  it('resets preferences scoped by agentType across all workspaces when workspacePath is omitted', () => {
    insertSession(db, 'sess-alpha-mary', '/ws/alpha', 'mary');
    insertSession(db, 'sess-beta-mary', '/ws/beta', 'mary');
    insertSession(db, 'sess-alpha-winston', '/ws/alpha', 'winston');
    memoryStore.save({
      sessionId: 'sess-alpha-mary',
      memoryType: 'vocabulary',
      key: 'term',
      value: 'epic',
      createdAt: new Date().toISOString(),
    });
    for (let i = 0; i < 3; i += 1) {
      tracker.recordChoice({
        sessionId: 'sess-alpha-mary',
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'technique',
        value: 'guided',
      });
      tracker.recordChoice({
        sessionId: 'sess-beta-mary',
        agentType: 'mary',
        workspacePath: '/ws/beta',
        key: 'technique',
        value: 'mind-map',
      });
      tracker.recordChoice({
        sessionId: 'sess-alpha-winston',
        agentType: 'winston',
        workspacePath: '/ws/alpha',
        key: 'destination',
        value: 'github',
      });
    }

    expect(tracker.resetPreferences(undefined, 'mary')).toBe(2);
    expect(tracker.getPreference('mary', '/ws/alpha', 'technique')).toBeNull();
    expect(tracker.getPreference('mary', '/ws/beta', 'technique')).toBeNull();
    expect(tracker.getPreference('winston', '/ws/alpha', 'destination')).toBe('github');
    expect(memoryStore.findByType('preference')).toEqual([
      expect.objectContaining({ sessionId: 'sess-alpha-winston', value: 'github' }),
    ]);
    expect(memoryStore.findByType('vocabulary')).toHaveLength(1);
  });

  it('rolls back preference_state deletion if memory_index cleanup fails during resetPreferences', () => {
    insertSession(db, 'sess-alpha-mary', '/ws/alpha', 'mary');
    const execCalls: string[] = [];
    const txFailingDb: Database = {
      exec: (sql: string) => {
        execCalls.push(sql);
        db.exec(sql);
      },
      prepare: (sql: string) => {
        if (sql.includes('DELETE FROM memory_index')) {
          return {
            run: () => {
              throw new Error('memory delete failed');
            },
            get: () => undefined,
            all: () => [],
          };
        }
        return db.prepare(sql);
      },
      close: () => {
        db.close();
      },
    };
    const txTracker = new PreferenceTracker(txFailingDb);
    for (let i = 0; i < 3; i += 1) {
      txTracker.recordChoice({
        sessionId: 'sess-alpha-mary',
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'technique',
        value: 'guided',
      });
    }

    expect(() => txTracker.resetPreferences('/ws/alpha', 'mary')).toThrow('memory delete failed');
    expect(execCalls).toContain('BEGIN');
    expect(execCalls).toContain('ROLLBACK');
    expect(execCalls).not.toContain('COMMIT');
    expect(txTracker.getPreference('mary', '/ws/alpha', 'technique')).toBe('guided');
  });

  it('resets all preferences and removes only preference entries from memory_index', () => {
    insertSession(db, 'sess-1', '/ws/alpha');
    memoryStore.save({
      sessionId: 'sess-1',
      memoryType: 'decision',
      key: 'architecture',
      value: 'clean',
      createdAt: new Date().toISOString(),
    });
    memoryStore.save({
      sessionId: 'sess-1',
      memoryType: 'vocabulary',
      key: 'term',
      value: 'sprint',
      createdAt: new Date().toISOString(),
    });
    for (let i = 0; i < 3; i += 1) {
      tracker.recordChoice({
        sessionId: 'sess-1',
        agentType: 'mary',
        workspacePath: '/ws/alpha',
        key: 'technique',
        value: 'guided',
      });
      tracker.recordChoice({
        agentType: 'mary',
        workspacePath: '/ws/beta',
        key: 'destination',
        value: 'github',
      });
    }

    expect(tracker.resetPreferences()).toBe(2);
    expect(tracker.listPreferences('mary', '/ws/alpha')).toEqual([]);
    expect(tracker.listPreferences('mary', '/ws/beta')).toEqual([]);
    expect(memoryStore.findByType('preference')).toEqual([]);
    expect(memoryStore.findByType('decision')).toHaveLength(1);
    expect(memoryStore.findByType('vocabulary')).toHaveLength(1);
  });

  it('persists state across separate PreferenceTracker instances sharing a database', () => {
    const base = { agentType: 'mary', workspacePath: '/ws/alpha', key: 'technique' };
    tracker.recordChoice({ ...base, value: 'guided' });
    tracker.recordChoice({ ...base, value: 'guided' });

    const secondInstance = new PreferenceTracker(db);
    expect(secondInstance.recordChoice({ ...base, value: 'guided' })).toEqual({
      established: 'guided',
      shifted: false,
    });
    expect(tracker.getPreference('mary', '/ws/alpha', 'technique')).toBe('guided');
  });
});
