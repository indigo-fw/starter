export type OrderedJson =
  | null
  | boolean
  | number
  | string
  | OrderedJson[]
  | { [key: string]: OrderedJson };

function plain(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}
/** Preserves JSON values and array order; only object property order follows a witness. Not proof of provenance. */
export function jsonOrderWitness(
  value: unknown,
  witness: unknown
): OrderedJson {
  function checked(
    input: unknown,
    order: OrderedJson | undefined
  ): OrderedJson {
    let nodes = 0,
      bytes = 0;
    function visit(
      current: unknown,
      template: OrderedJson | undefined,
      depth: number
    ): OrderedJson {
      if (++nodes > 100000 || depth > 64)
        throw new TypeError('JSON order witness exceeds structural bounds');
      if (current === null || typeof current === 'boolean') return current;
      if (typeof current === 'number') {
        if (!Number.isFinite(current))
          throw new TypeError('JSON number must be finite');
        return current;
      }
      if (typeof current === 'string') {
        bytes += Buffer.byteLength(current);
        if (bytes > 4 * 1024 * 1024)
          throw new TypeError('JSON order witness exceeds byte bound');
        return current;
      }
      if (Array.isArray(current)) {
        if (current.length > 100000)
          throw new TypeError('JSON array exceeds structural bound');
        const result: OrderedJson[] = [];
        for (let index = 0; index < current.length; index++) {
          const entry = Object.getOwnPropertyDescriptor(current, String(index));
          if (!entry || !('value' in entry))
            throw new TypeError('JSON requires array data properties');
          result.push(
            visit(
              entry.value,
              Array.isArray(template) ? template[index] : undefined,
              depth + 1
            )
          );
        }
        return result;
      }
      if (!plain(current))
        throw new TypeError('JSON requires plain records and values');
      const own = Object.getOwnPropertyDescriptors(current),
        keys = Object.keys(own),
        ordered = plain(template)
          ? Object.keys(template).filter((key) => Object.hasOwn(own, key))
          : [];
      if (keys.length > 10000)
        throw new TypeError('JSON record exceeds structural bound');
      const known = new Set(ordered);
      ordered.push(...keys.filter((key) => !known.has(key)));
      const entries: [string, OrderedJson][] = [];
      for (const key of ordered) {
        const descriptor = own[key];
        if (!descriptor || !('value' in descriptor) || !descriptor.enumerable)
          throw new TypeError('JSON requires enumerable data properties');
        bytes += Buffer.byteLength(key);
        if (bytes > 4 * 1024 * 1024)
          throw new TypeError('JSON order witness exceeds byte bound');
        entries.push([
          key,
          visit(
            descriptor.value,
            plain(template) ? template[key] : undefined,
            depth + 1
          ),
        ]);
      }
      return Object.fromEntries(entries);
    }
    const result = visit(input, order, 0);
    if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024)
      throw new TypeError('JSON order witness exceeds byte bound');
    return result;
  }
  const template = checked(witness, undefined);
  return checked(value, template);
}
