import { describe, it, expect } from 'vitest';
import {
  MVP_PERSONAS,
  getPersonaById,
  getPersonaGreeting,
  type AvatarPersona,
} from './avatar-persona';

describe('MVP_PERSONAS', () => {
  it('contains exactly three MVP personas (Mary, John, Winston)', () => {
    expect(MVP_PERSONAS).toHaveLength(3);
    expect(MVP_PERSONAS.map((p) => p.id)).toEqual(['mary', 'john', 'winston']);
  });

  it('defines the expected metadata for each persona', () => {
    const expected: readonly AvatarPersona[] = [
      {
        id: 'mary',
        name: 'Mary',
        roleTitle: 'BMAD Analyst',
        description:
          'Your friendly AI project partner — sharp, warm, and always ready to brainstorm.',
        riveAssetPath: 'assets/avatars/mary.riv',
        ttsVoiceName: 'Google UK English Female',
        accentColor: '#EB8C00',
        bmadAgentRelativePaths: [
          '_bmad/bmm/agents/analyst.md',
          '_bmad/bmm/1-analysis/bmad-agent-analyst/SKILL.md',
        ],
      },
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
    ];

    expect(MVP_PERSONAS).toEqual(expected);
  });

  it('ensures every persona has unique id, name, riveAssetPath, ttsVoiceName, and accentColor', () => {
    const count = MVP_PERSONAS.length;
    expect(new Set(MVP_PERSONAS.map((p) => p.id)).size).toBe(count);
    expect(new Set(MVP_PERSONAS.map((p) => p.name)).size).toBe(count);
    expect(new Set(MVP_PERSONAS.map((p) => p.riveAssetPath)).size).toBe(count);
    expect(new Set(MVP_PERSONAS.map((p) => p.ttsVoiceName)).size).toBe(count);
    expect(new Set(MVP_PERSONAS.map((p) => p.accentColor)).size).toBe(count);
  });

  it('uses valid hex accent colors and non-empty BMAD agent relative paths', () => {
    for (const persona of MVP_PERSONAS) {
      expect(persona.accentColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(persona.bmadAgentRelativePaths.length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('getPersonaById', () => {
  it('returns the matching persona for each valid id', () => {
    expect(getPersonaById('mary').name).toBe('Mary');
    expect(getPersonaById('john').name).toBe('John');
    expect(getPersonaById('winston').name).toBe('Winston');
  });

  it('falls back to Mary when id is unknown, null, undefined, or empty', () => {
    expect(getPersonaById('unknown-id').id).toBe('mary');
    expect(getPersonaById(null).id).toBe('mary');
    expect(getPersonaById(undefined).id).toBe('mary');
    expect(getPersonaById('').id).toBe('mary');
  });
});

describe('getPersonaGreeting', () => {
  it('formats a role-aware greeting for the given persona and user name', () => {
    const mary = getPersonaById('mary');
    const john = getPersonaById('john');
    const winston = getPersonaById('winston');

    expect(getPersonaGreeting(mary, 'Don')).toBe(
      "Hey Don! I'm Mary, your BMAD Analyst. What are you working on today?",
    );
    expect(getPersonaGreeting(john, 'Rachel')).toBe(
      "Hey Rachel! I'm John, your BMAD Product Manager. What are you working on today?",
    );
    expect(getPersonaGreeting(winston, 'Alex')).toBe(
      "Hey Alex! I'm Winston, your BMAD Architect. What are you working on today?",
    );
  });
});
