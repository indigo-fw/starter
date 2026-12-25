import { Fragment, type ReactNode } from 'react';

/**
 * Sentences with a link, a bold value or another element inside them.
 * Translate the whole sentence with named slots and put the elements in
 * afterwards, so each language can place them where its word order needs:
 *
 *   withElements(
 *     __('I agree to the {terms} and {privacy}', slots('terms', 'privacy')),
 *     {
 *       terms: <Link href="/terms">{__('Terms of Service')}</Link>,
 *       privacy: <Link href="/privacy-policy">{__('Privacy Policy')}</Link>,
 *     }
 *   )
 *
 * Never build such a sentence from fragments ("I agree to the" + link +
 * "and" + link): the fragments cannot be translated into a grammatical
 * sentence in most languages.
 */

/**
 * Translation values that hand each named slot back as itself, so the
 * translated text still says "{terms}" where the element belongs. Spread
 * other values next to it: { ...slots('email'), count }.
 */
export function slots(...names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, `{${name}}`]));
}

/**
 * Split a translated sentence at its "{slot}" markers and put the matching
 * element there. Text between slots stays text (React escapes it); a marker
 * without a matching element stays visible as written, so a typo shows up
 * instead of silently dropping words.
 */
export function withElements(
  text: string,
  elements: Record<string, ReactNode>
): ReactNode[] {
  return text
    .split(/(\{\w+\})/)
    .filter((part) => part !== '')
    .map((part, index) => {
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      const node =
        name !== undefined && Object.hasOwn(elements, name)
          ? elements[name]
          : part;
      return <Fragment key={index}>{node}</Fragment>;
    });
}
