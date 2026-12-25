/**
 * Centralized RBAC — capability-based access control.
 *
 * Policy.for(role).can('section.content')  — capability check
 * Policy.for(role).canAccessAdmin()        — any admin section
 * isSuperAdmin(role)                       — superadmin identity
 */

export const Role = {
  USER: 'user',
  EDITOR: 'editor',
  BILLING_MANAGER: 'billing_manager',
  SUPPORT: 'support',
  MODERATOR: 'moderator',
  ADMIN: 'admin',
  SUPERADMIN: 'superadmin',
} as const;
export type UserRole = (typeof Role)[keyof typeof Role];
export const ROLES = Object.values(Role) as [UserRole, ...UserRole[]];

/**
 * Parts of the settings section that a limited role can hold alone. Whoever has the whole
 * section has every part of it.
 */
const SETTINGS_PARTS = [
  'support',
  'conversations',
  'audit',
  'moderation',
  'characters',
  'gallery',
] as const;

export type AdminSection =
  | 'dashboard'
  | 'content'
  | 'media'
  | 'structure'
  | 'users'
  | 'settings'
  | 'billing'
  | 'organizations'
  | (typeof SETTINGS_PARTS)[number];

export type Capability = `section.${AdminSection}` | 'privilege.manage_roles';

const ALL_SECTIONS: AdminSection[] = [
  'dashboard',
  'content',
  'media',
  'structure',
  'users',
  'settings',
  'billing',
  'organizations',
  ...SETTINGS_PARTS,
];

const ROLE_CAPABILITIES: Record<
  UserRole,
  Partial<Record<Capability, boolean>>
> = {
  [Role.USER]: {},
  [Role.EDITOR]: {
    'section.dashboard': true,
    'section.content': true,
    'section.media': true,
    'section.structure': true,
  },
  [Role.BILLING_MANAGER]: {
    'section.dashboard': true,
    'section.billing': true,
  },
  // Answers tickets, reads the conversation behind a question and closes audit entries.
  // Accounts, restrictions and media stay out of reach.
  [Role.SUPPORT]: {
    'section.dashboard': true,
    'section.support': true,
    'section.conversations': true,
    'section.audit': true,
  },
  [Role.MODERATOR]: {
    'section.dashboard': true,
    'section.users': true,
    'section.support': true,
    'section.conversations': true,
    'section.audit': true,
    'section.moderation': true,
    'section.characters': true,
    'section.gallery': true,
  },
  [Role.ADMIN]: {
    'section.dashboard': true,
    'section.content': true,
    'section.media': true,
    'section.structure': true,
    'section.users': true,
    'section.settings': true,
    'section.billing': true,
    'section.organizations': true,
    'privilege.manage_roles': true,
  },
  [Role.SUPERADMIN]: {
    // All capabilities return true via can() shortcut
  },
};

export class Policy {
  constructor(
    private role: string,
    private userId?: string
  ) {}

  static for(role: string | undefined | null, userId?: string): Policy {
    const normalized = role && role in ROLE_CAPABILITIES ? role : Role.USER;
    return new Policy(normalized, userId);
  }

  private get caps(): Partial<Record<Capability, boolean>> {
    return ROLE_CAPABILITIES[this.role as UserRole];
  }

  can(capability: Capability): boolean {
    if (this.role === Role.SUPERADMIN) return true;
    if (this.caps[capability] === true) return true;
    return (
      SETTINGS_PARTS.some((part) => capability === `section.${part}`) &&
      this.caps['section.settings'] === true
    );
  }

  canAccessAdmin(): boolean {
    if (this.role === Role.SUPERADMIN) return true;
    return (
      this.role !== Role.USER &&
      Object.keys(this.caps).some((k) => k.startsWith('section.'))
    );
  }

  getSections(): AdminSection[] {
    if (this.role === Role.SUPERADMIN) return ALL_SECTIONS;
    return ALL_SECTIONS.filter((s) => this.can(`section.${s}`));
  }
}

export function isSuperAdmin(userRole: string | undefined | null): boolean {
  return (userRole ?? Role.USER) === Role.SUPERADMIN;
}
