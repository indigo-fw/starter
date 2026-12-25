export type ImportValue = string | number | boolean | null;
export type ImportRow = Record<string, ImportValue>;

function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value))
    throw new TypeError('Invalid import SQL identifier');
  return `"${value}"`;
}

/** Builds a bounded parameterized insert. Conflict handling is explicit and insert-only. */
export function buildImportInsert(
  table: string,
  rows: ImportRow[],
  conflictColumn: string,
  jsonColumns: string[] = [],
  timestampColumns: string[] = []
): { query: string; values: ImportValue[] } {
  if (!rows.length || rows.length > 1000)
    throw new TypeError('Import batch requires 1 to 1000 rows');
  const columns = Object.keys(rows[0] ?? {});
  if (
    !columns.length ||
    columns.length * rows.length > 65000 ||
    !columns.includes(conflictColumn)
  )
    throw new TypeError('Invalid import column set or parameter count');
  if (jsonColumns.some((column) => !columns.includes(column)))
    throw new TypeError('Unknown JSON column');
  if (
    timestampColumns.some(
      (column) => !columns.includes(column) || jsonColumns.includes(column)
    )
  )
    throw new TypeError('Invalid timestamp columns');
  const values: ImportValue[] = [];
  const groups = rows.map((row) => {
    if (
      Object.keys(row).length !== columns.length ||
      columns.some((column) => !Object.hasOwn(row, column))
    )
      throw new TypeError('Inconsistent import row columns');
    return (
      '(' +
      columns
        .map((column) => {
          values.push(row[column]);
          if (jsonColumns.includes(column)) {
            const value = row[column];
            if (value !== null) {
              if (typeof value !== 'string')
                throw new TypeError('JSON input must be serialized text');
              JSON.parse(value);
            }
            // Infer a text parameter so drivers do not JSON-encode serialized input twice.
            return `$${values.length}::text::jsonb`;
          }
          if (timestampColumns.includes(column)) {
            const value = row[column];
            if (
              value !== null &&
              (typeof value !== 'string' ||
                !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value))
            )
              throw new TypeError('Expected a timezone-free source timestamp');
            return `$${values.length}::text::timestamp`;
          }
          return `$${values.length}`;
        })
        .join(',') +
      ')'
    );
  });
  return {
    query: `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(',')}) VALUES ${groups.join(',')} ON CONFLICT (${identifier(conflictColumn)}) DO NOTHING`,
    values,
  };
}
