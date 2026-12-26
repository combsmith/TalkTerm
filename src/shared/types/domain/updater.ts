export type UpdateStatusState =
  | 'idle'
  | 'disabled'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloaded'
  | 'error';

export interface UpdateStatus {
  readonly state: UpdateStatusState;
  readonly currentVersion: string;
  readonly releaseVersion?: string;
  readonly message: string;
}
