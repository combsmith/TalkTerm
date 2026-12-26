export interface AvatarPersona {
  readonly id: string;
  readonly name: string;
  readonly roleTitle: string;
  readonly description: string;
  readonly riveAssetPath: string;
  readonly ttsVoiceName: string;
  readonly accentColor: string;
  readonly bmadAgentRelativePaths: readonly string[];
}

const DEFAULT_PERSONA: AvatarPersona = {
  id: 'mary',
  name: 'Mary',
  roleTitle: 'BMAD Analyst',
  description: 'Your friendly AI project partner — sharp, warm, and always ready to brainstorm.',
  riveAssetPath: 'assets/avatars/mary.riv',
  ttsVoiceName: 'Google UK English Female',
  accentColor: '#EB8C00',
  bmadAgentRelativePaths: [
    '_bmad/bmm/agents/analyst.md',
    '_bmad/bmm/1-analysis/bmad-agent-analyst/SKILL.md',
  ],
};

export const MVP_PERSONAS: readonly AvatarPersona[] = [
  DEFAULT_PERSONA,
  {
    id: 'john',
    name: 'John',
    roleTitle: 'BMAD Product Manager',
    description:
      'Strategic and user-focused — turns rough ideas into clear requirements and crisp roadmaps.',
    riveAssetPath: 'assets/avatars/john.riv',
    ttsVoiceName: 'Samantha',
    accentColor: '#1565C0',
    bmadAgentRelativePaths: [
      '_bmad/bmm/agents/pm.md',
      '_bmad/bmm/2-plan-workflows/bmad-agent-pm/SKILL.md',
    ],
  },
  {
    id: 'winston',
    name: 'Winston',
    roleTitle: 'BMAD Architect',
    description:
      'Calm, pragmatic systems thinker — designs clean boundaries and resilient technical foundations.',
    riveAssetPath: 'assets/avatars/winston.riv',
    ttsVoiceName: 'Karen',
    accentColor: '#2E7D32',
    bmadAgentRelativePaths: [
      '_bmad/bmm/agents/architect.md',
      '_bmad/bmm/3-solutioning/bmad-agent-architect/SKILL.md',
    ],
  },
] as const;

export function getPersonaById(id: string | null | undefined): AvatarPersona {
  return MVP_PERSONAS.find((persona) => persona.id === id) ?? DEFAULT_PERSONA;
}

export function getPersonaGreeting(persona: AvatarPersona, userName: string): string {
  return `Hey ${userName}! I'm ${persona.name}, your ${persona.roleTitle}. What are you working on today?`;
}
