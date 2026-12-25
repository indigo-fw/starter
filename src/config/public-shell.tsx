import type {
  PublicShell,
  PublicShellRequest,
} from '@/components/public/public-shell';

/**
 * Project parts of the frame around the public pages: header, footer, consent provider and
 * extras. See the type for what each one does. It runs once for every page request.
 */
export async function publicShell(
  _request: PublicShellRequest
): Promise<PublicShell> {
  return {};
}
