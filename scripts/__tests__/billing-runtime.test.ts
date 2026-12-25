// @vitest-environment node
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it.each(['subscriptions', 'payments', 'mode', 'plans'])(
  'shares %s startup configuration across distinct server bundle instances',
  (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'indigo-billing-runtime-'));
    function file(path: string, body: string) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    const paths: Record<string, string> = {
      subscriptions: 'src/core-subscriptions/deps.ts',
      payments: 'src/core-payments/deps.ts',
      mode: 'src/core-subscriptions/lib/billing-config.ts',
      plans: 'src/core-subscriptions/lib/feature-gate.ts',
    };
    try {
      const path = paths[kind];
      if (!path) throw new Error('Unknown fixture');
      const source = readFileSync(resolve(path), 'utf8');
      file('first.ts', source);
      file('second.ts', source);
      if (kind === 'subscriptions') {
        const emailDeps = 'src/core/lib/email/deps.ts';
        file(emailDeps, readFileSync(resolve(emailDeps), 'utf8'));
        file(
          'lib/billing-email.ts',
          "export async function billingNoticeCurrent(org, template, revision, vars) { return org === 'owned' && template === 'renewal' && revision === 'current' && vars.id === '1'; }"
        );
      }
      if (kind === 'mode')
        file(
          'checkout-offers.ts',
          readFileSync(
            resolve('src/core-subscriptions/lib/checkout-offers.ts'),
            'utf8'
          )
        );
      file(
        'subscription-access.ts',
        'export async function getEntitlementSubscription(){return null;}'
      );
      file(
        'src/core/lib/module/gated-features.ts',
        'export function isGatedFeature(){return true;}'
      );
      file(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
      );
      symlinkSync(
        resolve('node_modules'),
        join(root, 'node_modules'),
        'junction'
      );
      const cases: Record<string, string> = {
        subscriptions: `
          import { ownerNoticeCurrent } from '@/core/lib/email/deps';
          const current = revision => ownerNoticeCurrent('owned', 'renewal', revision, {id:'1'});
          assert.throws(()=>b.getSubscriptionsDeps());
          assert.equal(await current('current'), false);
          const value={getPlans:()=>[]};
          a.setSubscriptionsDeps(value);
          assert.equal(b.getSubscriptionsDeps(),value);
          assert.equal(await current('current'), true);
          b.setSubscriptionsDeps(value);
          assert.equal(a.getSubscriptionsDeps(),value);
          assert.equal(await current('stale'), false);
          assert.equal(await current('current'), true);
        `,
        payments: `assert.throws(()=>b.getPaymentsDeps()); const value={resolveOrgId:async()=> 'synthetic'}; a.setPaymentsDeps(value); assert.equal(b.getPaymentsDeps(),value); b.setPaymentsDeps(value); assert.equal(a.getPaymentsDeps(),value);`,
        mode: `assert.equal(b.getBillingConfig().mode,'subscription'); const value={mode:'tokens',tokenPacks:[{id:'synthetic', name:'Example',priceCents:100,tokens:10}]}; a.setBillingConfig(value); assert.equal(b.getBillingConfig(),value); assert.equal(b.getTokenPack('synthetic'),value.tokenPacks[0]); value.tokenPacks.push({...value.tokenPacks[0],priceCents:200}); assert.equal(a.getTokenPack('synthetic'),undefined); assert.equal(b.getTokenPack('synthetic'),undefined); b.clearBillingConfig(); assert.equal(a.getBillingConfig().mode,'subscription'); assert.equal(a.getTokenPack('synthetic'),undefined);`,
        plans: `await assert.rejects(()=>b.getPlanFeatures('synthetic')); const features={'chat.gifts':false}; a.setPlanResolver({getPlan:()=>undefined,getFreePlan:()=>({features})}); assert.equal(await b.getPlanFeatures('synthetic'),features); await assert.rejects(()=>b.requireFeature('synthetic','chat.gifts'),{code:'FORBIDDEN'});`,
      };
      file(
        'verify.ts',
        `import assert from 'node:assert/strict'; import * as a from './first'; import * as b from './second'; ${cases[kind]} console.log('verified');`
      );
      const result = spawnSync('bun', ['--no-install', 'run', 'verify.ts'], {
        cwd: root,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('verified');
    } finally {
      const target = resolve(root);
      if (
        dirname(target) !== resolve(tmpdir()) ||
        !basename(target).startsWith('indigo-billing-runtime-')
      )
        throw new Error('Unexpected billing fixture cleanup path');
      rmSync(target, { recursive: true, force: true });
    }
  },
  10000
);
