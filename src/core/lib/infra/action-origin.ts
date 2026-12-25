/**
 * Who carried out the current action on behalf of the signed-in user. The MCP server sets it, so
 * `logAudit` can tell an agent from the person without a change in the calling code.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type ActionOrigin = {
  agent: 'api-key' | 'oauth';
  /** Id of the API key or of the OAuth client. Never the credential itself. */
  credentialId: string;
};

// One storage per process: the route bundle and the custom server load their own copies.
const KEY = Symbol.for('indigo.action.origin');
type Holder = { [KEY]?: AsyncLocalStorage<ActionOrigin> };
const storage = ((globalThis as unknown as Holder)[KEY] ??=
  new AsyncLocalStorage<ActionOrigin>());

export function withActionOrigin<T>(
  origin: ActionOrigin | undefined,
  run: () => T
): T {
  return origin ? storage.run(origin, run) : run();
}

export function actionOrigin(): ActionOrigin | undefined {
  return storage.getStore();
}
