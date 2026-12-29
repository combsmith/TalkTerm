import { describe, expect, it } from 'vitest';
import {
  ROLE_CONTENT_VARIANTS,
  ROLE_SELECT_OPTIONS,
  type UserRoleId,
  extractUserRole,
  selectTutorialVariant,
} from './tutorial-variants';

const EXPECTED_ROLE_IDS: readonly UserRoleId[] = [
  'business-analyst',
  'product-manager',
  'designer',
  'software-engineer',
  'operations',
  'default',
];

const SELECTABLE_ROLE_IDS: readonly Exclude<UserRoleId, 'default'>[] = [
  'business-analyst',
  'product-manager',
  'designer',
  'software-engineer',
  'operations',
];

describe('ROLE_CONTENT_VARIANTS', () => {
  it('defines complete, shippable copy for all five roles plus default', () => {
    expect(Object.keys(ROLE_CONTENT_VARIANTS).sort()).toEqual([...EXPECTED_ROLE_IDS].sort());

    for (const roleId of EXPECTED_ROLE_IDS) {
      const variant = ROLE_CONTENT_VARIANTS[roleId];
      expect(variant.roleId).toBe(roleId);
      expect(variant.displayRole.trim().length).toBeGreaterThan(0);
      expect(variant.voicePromptExample.trim().length).toBeGreaterThan(0);
      expect(variant.actionCardTopic.trim().length).toBeGreaterThan(0);
      expect(variant.brainstormPrompt.trim().length).toBeGreaterThan(0);
      expect(variant.artifactTitle.trim().length).toBeGreaterThan(0);

      expect(variant.actionCards).toHaveLength(3);
      expect(variant.actionCards.map((card) => card.label)).toEqual(['A', 'B', 'C']);
      for (const card of variant.actionCards) {
        expect(card.title.trim().length).toBeGreaterThan(0);
        expect(card.description.trim().length).toBeGreaterThan(0);
      }

      expect(variant.defaultThreeItemArtifact).toHaveLength(3);
      for (const item of variant.defaultThreeItemArtifact) {
        expect(item.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('provides distinct role-tailored examples and artifact titles for each role', () => {
    const voicePrompts = new Set(
      EXPECTED_ROLE_IDS.map((id) => ROLE_CONTENT_VARIANTS[id].voicePromptExample),
    );
    const artifactTitles = new Set(
      EXPECTED_ROLE_IDS.map((id) => ROLE_CONTENT_VARIANTS[id].artifactTitle),
    );
    expect(voicePrompts.size).toBe(EXPECTED_ROLE_IDS.length);
    expect(artifactTitles.size).toBe(EXPECTED_ROLE_IDS.length);
  });
});

describe('ROLE_SELECT_OPTIONS', () => {
  it('exposes the five selectable roles excluding default with matching display labels', () => {
    expect(ROLE_SELECT_OPTIONS).toHaveLength(5);
    expect(ROLE_SELECT_OPTIONS.map((option) => option.value)).toEqual(SELECTABLE_ROLE_IDS);
    for (const option of ROLE_SELECT_OPTIONS) {
      expect(option.label).toBe(ROLE_CONTENT_VARIANTS[option.value].displayRole);
    }
  });
});

describe('extractUserRole', () => {
  it('extracts and trims a non-empty role string from a profile object', () => {
    expect(extractUserRole({ name: 'Alex', role: '  Product Manager  ' })).toBe('Product Manager');
    expect(extractUserRole({ role: 'software-engineer' })).toBe('software-engineer');
  });

  it('returns null for missing, blank, non-string, or invalid profile values', () => {
    expect(extractUserRole(null)).toBeNull();
    expect(extractUserRole(undefined)).toBeNull();
    expect(extractUserRole('product-manager')).toBeNull();
    expect(extractUserRole(42)).toBeNull();
    expect(extractUserRole({})).toBeNull();
    expect(extractUserRole({ role: null })).toBeNull();
    expect(extractUserRole({ role: undefined })).toBeNull();
    expect(extractUserRole({ role: 123 })).toBeNull();
    expect(extractUserRole({ role: '' })).toBeNull();
    expect(extractUserRole({ role: '   ' })).toBeNull();
  });
});

describe('selectTutorialVariant', () => {
  it('matches every exact UserRoleId', () => {
    for (const roleId of EXPECTED_ROLE_IDS) {
      expect(selectTutorialVariant(roleId)).toBe(ROLE_CONTENT_VARIANTS[roleId]);
    }
  });

  it('normalizes case, surrounding whitespace, repeated spaces, underscores, and hyphens', () => {
    expect(selectTutorialVariant('  Business Analyst  ')).toBe(
      ROLE_CONTENT_VARIANTS['business-analyst'],
    );
    expect(selectTutorialVariant('BUSINESS   ANALYST')).toBe(
      ROLE_CONTENT_VARIANTS['business-analyst'],
    );
    expect(selectTutorialVariant('product_manager')).toBe(ROLE_CONTENT_VARIANTS['product-manager']);
    expect(selectTutorialVariant('Product__Manager')).toBe(
      ROLE_CONTENT_VARIANTS['product-manager'],
    );
    expect(selectTutorialVariant('  software--engineer ')).toBe(
      ROLE_CONTENT_VARIANTS['software-engineer'],
    );
    expect(selectTutorialVariant('Software_Engineer')).toBe(
      ROLE_CONTENT_VARIANTS['software-engineer'],
    );
    expect(selectTutorialVariant('DESIGNER')).toBe(ROLE_CONTENT_VARIANTS.designer);
    expect(selectTutorialVariant('Operations')).toBe(ROLE_CONTENT_VARIANTS.operations);
  });

  it('matches friendly display label for default variant', () => {
    expect(selectTutorialVariant(ROLE_CONTENT_VARIANTS.default.displayRole)).toBe(
      ROLE_CONTENT_VARIANTS.default,
    );
  });

  it('falls back to default variant for blank, null, undefined, unknown, and prototype keys', () => {
    expect(selectTutorialVariant(null)).toBe(ROLE_CONTENT_VARIANTS.default);
    expect(selectTutorialVariant(undefined)).toBe(ROLE_CONTENT_VARIANTS.default);
    expect(selectTutorialVariant('')).toBe(ROLE_CONTENT_VARIANTS.default);
    expect(selectTutorialVariant('   ')).toBe(ROLE_CONTENT_VARIANTS.default);
    expect(selectTutorialVariant('astronaut')).toBe(ROLE_CONTENT_VARIANTS.default);
    expect(selectTutorialVariant('__proto__')).toBe(ROLE_CONTENT_VARIANTS.default);
    expect(selectTutorialVariant('constructor')).toBe(ROLE_CONTENT_VARIANTS.default);
    expect(selectTutorialVariant('toString')).toBe(ROLE_CONTENT_VARIANTS.default);
  });
});
