import {
  localPreviewBuildHeapMiB,
  localPreviewMode,
  localPreviewOrigins,
  localPreviewUnconfirmedDescendants,
  readLocalProductionBuild,
  withLocalApplicationPreview,
} from '../indigo/local-application-preview';
import { localPreviewServerRole } from '../indigo/local-application-preview';
// @vitest-environment node
import {
  localPreviewAdminUrl,
  localPreviewArtifacts,
  previewCompilerRoot,
} from '../indigo/local-application-preview';
import { dirname, join, parse, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('local application preview boundaries', () => {
  it('checks descendant disappearance when taskkill reports a child already exited', () => {
    const descendant = (pid: number, reason: string) =>
      'ERROR: The process with PID ' +
      pid +
      ' (child process of PID 123) could not be terminated.\r\nReason: ' +
      reason +
      '.';
    const exited = descendant(456, 'There is no running instance of the task');
    const unsupported = descendant(
      789,
      'The operation attempted is not supported'
    );
    expect(
      localPreviewUnconfirmedDescendants(exited + '\r\n' + unsupported)
    ).toEqual([456, 789]);
    expect(
      localPreviewUnconfirmedDescendants(
        exited + '\r\nERROR: Access is denied.'
      )
    ).toBeNull();
    expect(localPreviewUnconfirmedDescendants('')).toBeNull();
  });

  it('accepts only plain loopback postgres administration targets', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]'])
      expect(
        localPreviewAdminUrl('postgres://postgres@' + host + ':5432/postgres')
          .pathname
      ).toBe('/postgres');
    expect(localPreviewAdminUrl(undefined).hostname).toBe('127.0.0.1');
  });
  it.each([
    'postgres://postgres@remote.example.invalid/postgres',
    'postgres://postgres@localhost/customer_data',
    'postgres://postgres@127.0.0.1.evil.invalid/postgres',
    'postgres://postgres@0.0.0.0/postgres',
    'https://localhost/postgres',
    'postgres://localhost/postgres?host=remote.example.invalid',
    'postgres://localhost/postgres?database=customer_data',
    'postgres://localhost/postgres#other',
  ])(
    'refuses redirected, remote and application database target %s',
    (input) => {
      expect(() => localPreviewAdminUrl(input)).toThrow(
        'loopback postgres admin'
      );
    }
  );
  it('refuses relative and escaped artifact paths before writing or using Git', () => {
    // A copied checkout may itself live below an ignored .agent-tmp ancestor.
    const filesystemRoot = parse(process.cwd()).root;
    for (const path of [
      '.agent-tmp/relative',
      filesystemRoot,
      resolve(filesystemRoot, '.agent-tmp', '..', 'outside'),
    ])
      expect(() => localPreviewArtifacts(path)).toThrow(
        'absolute .agent-tmp path'
      );
  });
  it('finds the smallest compiler root containing the app and actual dependency folder', () => {
    const base = resolve(process.cwd());
    const dependencies = join(base, 'dependency-source', 'node_modules');
    expect(
      previewCompilerRoot(join(base, 'owned-preview', 'app'), dependencies)
    ).toBe(base);
    expect(
      previewCompilerRoot(
        join(base, 'dependency-source', 'preview'),
        dependencies
      )
    ).toBe(dirname(dependencies));
  });
  it('refuses dependency resolution across filesystem volumes on Windows', () => {
    if (process.platform === 'win32')
      expect(() =>
        previewCompilerRoot('C:\\preview\\app', 'D:\\source\\node_modules')
      ).toThrow('share a filesystem volume');
  });
});

it('defaults to API-only preview and permits owned workers only through an explicit supported role', () => {
  expect(localPreviewServerRole(undefined)).toBe('api');
  expect(localPreviewServerRole('api')).toBe('api');
  expect(localPreviewServerRole('all')).toBe('all');
  for (const value of ['worker', '', null, true, {}, 'production'])
    expect(() => localPreviewServerRole(value)).toThrow(
      'role must be api or all'
    );
});

it('requires an explicit supported production preview mode', () => {
  expect(localPreviewMode(undefined)).toBe('development');
  expect(localPreviewMode('development')).toBe('development');
  expect(localPreviewMode('production')).toBe('production');
  for (const value of ['build', '', null, true, {}])
    expect(() => localPreviewMode(value)).toThrow(
      'mode must be development or production'
    );
});
it('refuses to call an unbuilt checkout a production build', () => {
  expect(() =>
    readLocalProductionBuild(
      resolve(process.cwd(), 'missing-native-production-build')
    )
  ).toThrow();
});

it('accepts only bounded production compiler heaps', () => {
  expect(localPreviewBuildHeapMiB(undefined, 'development')).toBeUndefined();
  for (const value of [4096, 6144, 8192])
    expect(localPreviewBuildHeapMiB(value, 'production')).toBe(value);
  for (const value of ['6144', 6144.5, 4095, 8193, NaN, Infinity])
    expect(() => localPreviewBuildHeapMiB(value, 'production')).toThrow(
      'Preview build heap'
    );
  expect(() => localPreviewBuildHeapMiB(6144, 'development')).toThrow(
    'Preview build heap'
  );
});

it('refuses malformed fixture setup before reading source or allocating resources', async () => {
  for (const prepareDatabase of [null, true, 'script', {}]) {
    await expect(
      withLocalApplicationPreview(
        {
          root: 'missing-source',
          artifacts: 'missing-artifacts',
          prepareDatabase: prepareDatabase as unknown as NonNullable<
            Parameters<typeof withLocalApplicationPreview>[0]['prepareDatabase']
          >,
        },
        async () => null
      )
    ).rejects.toThrow('database preparation must be a function');
  }
});

it('keeps actual HTTP and WebSocket listener hosts identical for browser session cookies', () => {
  const origins = localPreviewOrigins(43111, 43112),
    http = new URL(origins.baseUrl),
    websocket = new URL(origins.websocketUrl);
  expect(http.hostname).toBe('localhost');
  expect(websocket.hostname).toBe(http.hostname);
  expect(http.port).toBe('43111');
  expect(websocket.port).toBe('43112');
  expect(websocket.pathname).toBe('/ws');
  expect(Object.isFrozen(origins)).toBe(true);
});
it('refuses invalid or overlapping preview listeners before allocating a browser fixture', () => {
  for (const pair of [
    [0, 4000],
    [4000, 4000],
    [4000, 65536],
    [-1, 4000],
    [4000, 1.5],
    [NaN, 4000],
  ])
    expect(() => localPreviewOrigins(pair[0] ?? 0, pair[1] ?? 0)).toThrow(
      'distinct valid ports'
    );
});
