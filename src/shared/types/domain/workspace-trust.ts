export type AgentConfigKind =
  | 'claude-settings-hooks'
  | 'claude-instructions'
  | 'claude-rules'
  | 'claude-skills'
  | 'claude-agents'
  | 'claude-commands'
  | 'mcp-config'
  | 'agents-instructions';

export interface UntrustedConfigFinding {
  readonly filePath: string;
  readonly relativePath: string;
  readonly kind: AgentConfigKind;
  readonly sha256: string;
  readonly plainSummary: string;
  readonly executesCommands: boolean;
}

export type WorkspaceTrustDecision = 'ignore' | 'trust';

export type SettingSource = 'user' | 'project' | 'local';

export interface WorkspaceTrustAssessment {
  readonly workspacePath: string;
  readonly requiresPrompt: boolean;
  readonly decision: WorkspaceTrustDecision;
  readonly settingSources: readonly SettingSource[];
  readonly snapshotSha256: string;
  readonly findings: readonly UntrustedConfigFinding[];
}

export function summarizeFindingsForUser(findings: readonly UntrustedConfigFinding[]): string {
  if (findings.length === 0) {
    return '';
  }

  const fileCountText = findings.length === 1 ? 'a file' : `${String(findings.length)} files`;
  const base = `This folder contains ${fileCountText} with instructions written for AI assistants.`;

  if (findings.some((finding) => finding.executesCommands)) {
    return `${base} Some of these instructions could run programs or commands on your computer. Only trust this folder if you recognize and trust where it came from.`;
  }

  return `${base} Only trust this folder if you recognize and trust where it came from.`;
}
