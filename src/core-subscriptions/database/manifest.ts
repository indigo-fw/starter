import type { ModuleDatabaseMigration } from '@/core/lib/module/module-config';

export const MODULE_DATABASE_MIGRATIONS = [
  {
    id: '0001_finite_access_fences',
    sha256: '6ba972cc91d81c2856b357658a0937eef5e6fc61c7a72d880ccd288cf75b737c',
    bytes: 6562,
  },
  {
    id: '0002_existing_billing_guards',
    sha256: 'c6d7b6ea797b9bb139bfb11f1340fdbee7f693c4f7c8daa7661bda406ecc41f2',
    bytes: 4504,
  },
  {
    id: '0003_checkout_payment_links',
    sha256: '423e66955ce19d6876766acae2f74914a288d58f401f8211e7430711fd8640b6',
    bytes: 1761,
  },
  {
    id: '0004_checkout_payment_amounts',
    sha256: 'c6cabf1e417970add0f7e054acbc2ac9133f5b264a85a0fa7e4d43907689fdaa',
    bytes: 460,
  },
  {
    id: '0005_membership_decisions',
    bytes: 1304,
    sha256: '8ea2d7fb957cf367c23ff6915cca8b12ef395eec9ca0b008da9f3c17a776e47c',
  },
  {
    id: '0006_local_renewal_attempts',
    bytes: 775,
    sha256: 'f3dcd8c03b3e4974afeb94a28d6530cd4920f23489816e97a5040a79eddbc88b',
  },
  {
    id: '0007_pack_observations',
    bytes: 513,
    sha256: 'e47ccb3acdb35574d850b3861f46b57ea2ba36dccef86716c75290b5adf2783f',
  },
  {
    id: '0008_cancellation_feedback',
    bytes: 546,
    sha256: '42807b6e38ea994c422023b8627b9156490821ef3b9c6a9475c16afaf437a142',
  },
  {
    id: '0009_opening_terms',
    sha256: 'f3527b29cec7aa29cec751097a477bf95ca81f3341a0f53a6883532c663302f6',
    bytes: 1500,
  },
] as const satisfies readonly ModuleDatabaseMigration[];
