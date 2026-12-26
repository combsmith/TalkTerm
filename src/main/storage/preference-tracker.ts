import {
  PREFERENCE_THRESHOLD_ESTABLISH,
  shouldEstablishPreference,
  shouldShiftPreference,
  type Preference,
} from '../../shared/types/domain/preference';
import type { Database } from './database-initializer';
import { MemoryIndexStore } from './memory-index-store';

const PREFERENCE_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS preference_state (
  agent_type TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  pref_key TEXT NOT NULL,
  established_value TEXT,
  candidate_value TEXT,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_type, workspace_path, pref_key)
);
`;

export interface RecordChoiceParams {
  readonly sessionId?: string;
  readonly agentType: string;
  readonly workspacePath: string;
  readonly key: string;
  readonly value: string;
}

export interface RecordChoiceResult {
  readonly established: string | null;
  readonly shifted: boolean;
}

interface PreferenceStateRow {
  agent_type: string;
  workspace_path: string;
  pref_key: string;
  established_value: string | null;
  candidate_value: string | null;
  candidate_count: number;
  updated_at: string;
}

interface EstablishedPreferenceRow extends PreferenceStateRow {
  established_value: string;
}

/**
 * Tracks repeated user choices in SQLite and surfaces established preferences.
 *
 * Expects `initializeDatabase(db)` to have created `sessions` and `memory_index`
 * when recording choices with a `sessionId` or resetting preferences.
 * If `PRAGMA foreign_keys` is ON and `sessionId` does not exist in `sessions`,
 * the `memory_index` mirror write is skipped gracefully while `preference_state`
 * is still persisted.
 */
export class PreferenceTracker {
  private readonly memoryStore: MemoryIndexStore;

  constructor(private readonly db: Database) {
    this.db.exec(PREFERENCE_STATE_SCHEMA);
    this.memoryStore = new MemoryIndexStore(db);
  }

  recordChoice(params: RecordChoiceParams): RecordChoiceResult {
    const { sessionId, agentType, workspacePath, key, value } = params;
    const now = new Date().toISOString();
    const existing = this.findState(agentType, workspacePath, key);

    if (existing !== undefined && existing.established_value !== null) {
      if (existing.established_value === value) {
        this.upsertState(agentType, workspacePath, key, existing.established_value, null, 0, now);
        return { established: existing.established_value, shifted: false };
      }
      const nextCount = existing.candidate_value === value ? existing.candidate_count + 1 : 1;
      if (shouldShiftPreference(nextCount)) {
        this.upsertState(agentType, workspacePath, key, value, null, 0, now);
        this.recordMemory(sessionId, key, value, now);
        return { established: value, shifted: true };
      }
      this.upsertState(
        agentType,
        workspacePath,
        key,
        existing.established_value,
        value,
        nextCount,
        now,
      );
      return { established: existing.established_value, shifted: false };
    }

    const nextCount =
      existing !== undefined && existing.candidate_value === value
        ? existing.candidate_count + 1
        : 1;
    if (shouldEstablishPreference(nextCount)) {
      this.upsertState(agentType, workspacePath, key, value, null, 0, now);
      this.recordMemory(sessionId, key, value, now);
      return { established: value, shifted: false };
    }
    this.upsertState(agentType, workspacePath, key, null, value, nextCount, now);
    return { established: null, shifted: false };
  }

  getPreference(agentType: string, workspacePath: string, key: string): string | null {
    const row = this.findState(agentType, workspacePath, key);
    return row?.established_value ?? null;
  }

  listPreferences(agentType: string, workspacePath: string): Preference[] {
    const stmt = this.db.prepare(
      `SELECT agent_type, workspace_path, pref_key, established_value, candidate_value, candidate_count, updated_at
       FROM preference_state
       WHERE agent_type = ? AND workspace_path = ? AND established_value IS NOT NULL
       ORDER BY pref_key ASC`,
    );
    const rows = stmt.all(agentType, workspacePath) as EstablishedPreferenceRow[];
    return rows.map(mapRowToPreference);
  }

  resetPreferences(workspacePath?: string, agentType?: string): number {
    return this.runInTransaction(() => {
      if (workspacePath !== undefined && agentType !== undefined) {
        const deleted = this.db
          .prepare('DELETE FROM preference_state WHERE workspace_path = ? AND agent_type = ?')
          .run(workspacePath, agentType).changes;
        this.db
          .prepare(
            `DELETE FROM memory_index
             WHERE memory_type = 'preference'
               AND session_id IN (
                 SELECT id FROM sessions WHERE workspace_path = ? AND avatar_persona_id = ?
               )`,
          )
          .run(workspacePath, agentType);
        return deleted;
      }
      if (workspacePath !== undefined) {
        const deleted = this.db
          .prepare('DELETE FROM preference_state WHERE workspace_path = ?')
          .run(workspacePath).changes;
        this.db
          .prepare(
            `DELETE FROM memory_index
             WHERE memory_type = 'preference'
               AND session_id IN (SELECT id FROM sessions WHERE workspace_path = ?)`,
          )
          .run(workspacePath);
        return deleted;
      }
      if (agentType !== undefined) {
        const deleted = this.db
          .prepare('DELETE FROM preference_state WHERE agent_type = ?')
          .run(agentType).changes;
        this.db
          .prepare(
            `DELETE FROM memory_index
             WHERE memory_type = 'preference'
               AND session_id IN (SELECT id FROM sessions WHERE avatar_persona_id = ?)`,
          )
          .run(agentType);
        return deleted;
      }
      const deleted = this.db.prepare('DELETE FROM preference_state').run().changes;
      this.db.prepare("DELETE FROM memory_index WHERE memory_type = 'preference'").run();
      return deleted;
    });
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error: unknown) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private findState(
    agentType: string,
    workspacePath: string,
    key: string,
  ): PreferenceStateRow | undefined {
    const stmt = this.db.prepare(
      `SELECT agent_type, workspace_path, pref_key, established_value, candidate_value, candidate_count, updated_at
       FROM preference_state
       WHERE agent_type = ? AND workspace_path = ? AND pref_key = ?`,
    );
    return stmt.get(agentType, workspacePath, key) as PreferenceStateRow | undefined;
  }

  private upsertState(
    agentType: string,
    workspacePath: string,
    key: string,
    establishedValue: string | null,
    candidateValue: string | null,
    candidateCount: number,
    updatedAt: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO preference_state
           (agent_type, workspace_path, pref_key, established_value, candidate_value, candidate_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_type, workspace_path, pref_key) DO UPDATE SET
           established_value = excluded.established_value,
           candidate_value = excluded.candidate_value,
           candidate_count = excluded.candidate_count,
           updated_at = excluded.updated_at`,
      )
      .run(
        agentType,
        workspacePath,
        key,
        establishedValue,
        candidateValue,
        candidateCount,
        updatedAt,
      );
  }

  private recordMemory(
    sessionId: string | undefined,
    key: string,
    value: string,
    now: string,
  ): void {
    if (sessionId === undefined || sessionId === '') {
      return;
    }
    try {
      this.memoryStore.save({
        sessionId,
        memoryType: 'preference',
        key,
        value,
        createdAt: now,
      });
    } catch (error: unknown) {
      if (!isForeignKeyError(error)) {
        throw error;
      }
    }
  }
}

function isForeignKeyError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('FOREIGN KEY constraint failed');
}

function mapRowToPreference(row: EstablishedPreferenceRow): Preference {
  return {
    agentType: row.agent_type,
    workspacePath: row.workspace_path,
    key: row.pref_key,
    value: row.established_value,
    consecutiveCount: PREFERENCE_THRESHOLD_ESTABLISH,
    updatedAt: row.updated_at,
  };
}
