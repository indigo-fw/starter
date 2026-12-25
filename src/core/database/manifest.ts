import type { ModuleDatabaseMigration } from '@/core/lib/module/module-config';

export const MODULE_DATABASE_MIGRATIONS = [
  {
    id: '0001_invariants',
    sha256: '067db37f1e64064098bae339ed9a592e031999c8be0cc0abf701f48a440929d3',
    bytes: 127866,
  },
  {
    id: '0002_user_lifecycle',
    sha256: '555d303c59dfe5179878dbecc414035ed892ac08b193ba91774f2bcf4b7cf68e',
    bytes: 1841,
  },
  {
    id: '0003_social_subjects',
    sha256: '81c36b4f26b0dedc7b62a59ca8aa37e6f7b0d0bdf262f386b0c2fd30a7973950',
    bytes: 610,
  },
  {
    id: '0004_account_revocations',
    sha256: 'b0cec83c13c189c1a9543ba531dd63dff7c8ec006da51ec1c79481967adb45ec',
    bytes: 2735,
  },
  {
    id: '0005_age_rechecks',
    sha256: '0a66f45d11d7a90f5bc28e020ef7933c1e6649f3a9628b012b0c43586ed05110',
    bytes: 510,
  },
] as const satisfies readonly ModuleDatabaseMigration[];
