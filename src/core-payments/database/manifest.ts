import { PURCHASE_ATTRIBUTION_CANDIDATE } from './purchase-attribution-candidate';

import type { ModuleDatabaseMigration } from '@/core/lib/module/module-config';

export const MODULE_DATABASE_MIGRATIONS = [
  ...PURCHASE_ATTRIBUTION_CANDIDATE,
  {
    id: '0002_checkout_analytics_origins',
    sha256: 'e4d4c0fa0537cc665575fbec8db945bee78ffb9005c97784ae50619068632f8c',
    bytes: 1436,
  },
  {
    id: '0003_purchase_delivery',
    sha256: '88f38157f16916fe8272c8adda69411c343c76e85e7a0e590b3419b64d833cd5',
    bytes: 1214,
  },
  {
    id: '0004_purchase_refund_review',
    sha256: '0e42daf47dca49dbd1d3d9e0c8d7b14d3b023b3f2e1405364009b748ae0242db',
    bytes: 384,
  },
  {
    id: '0005_payment_reviews',
    sha256: '07ad43251bef730cef102dfa01cf010a9d6f007b3de891d0b33cf0959efde0c1',
    bytes: 1518,
  },
  {
    id: '0006_payment_event_routes',
    sha256: '43243840d46cf961705bd9db74361cc7eb97a955f0492063fc9c2fa225bb2b89',
    bytes: 583,
  },
  {
    id: '0007_personal_billing_profiles',
    sha256: 'a9ba555f97d60d6a39c840a0e5931afdcf0d535be0a667d522051dfb8758435e',
    bytes: 2129,
  },
  {
    id: '0008_stored_cards',
    sha256: '3dab5b535d246fd282e4b4f779b2125884239455cbc8a3e3d678918c18054640',
    bytes: 913,
  },
] as const satisfies readonly ModuleDatabaseMigration[];
