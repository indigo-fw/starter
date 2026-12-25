import { TRPCError } from '@trpc/server';
import { z } from 'zod';

function refused(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Selected PostgreSQL COPY data is malformed or exceeds its reviewed bounds',
  });
}
/** Decode PostgreSQL text COPY only. It never evaluates SQL or substitutes invalid UTF-8. */
export function decodePostgresCopyField(value: string): string | null {
  if (!value.isWellFormed()) refused();
  if (value === '\\N') return null;
  if (!value.includes('\\')) return value;
  const chunks: Buffer[] = [];
  let start = 0;
  for (let at = 0; at < value.length; at++) {
    if (value[at] !== '\\') continue;
    chunks.push(Buffer.from(value.slice(start, at), 'utf8'));
    at++;
    if (at >= value.length) refused();
    const code = value[at],
      simple: Record<string, string> = {
        b: '\b',
        f: '\f',
        n: '\n',
        r: '\r',
        t: '\t',
        v: '\v',
        '\\': '\\',
      };
    if (code && Object.hasOwn(simple, code))
      chunks.push(Buffer.from(simple[code]));
    else if (code && /[0-7]/.test(code)) {
      const oct = value.slice(at).match(/^[0-7]{1,3}/)?.[0];
      if (!oct) refused();
      const byte = parseInt(oct, 8);
      if (byte > 255) refused();
      chunks.push(Buffer.from([byte]));
      at += oct.length - 1;
    } else if (code === 'x') {
      const hex = value.slice(at + 1).match(/^[a-fA-F0-9]{1,2}/)?.[0];
      if (!hex) refused();
      chunks.push(Buffer.from([parseInt(hex, 16)]));
      at += hex.length;
    } else refused();
    start = at + 1;
  }
  chunks.push(Buffer.from(value.slice(start), 'utf8'));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.concat(chunks)
    );
  } catch {
    refused();
  }
}
export type PostgresCopyRow = Readonly<Record<string, string | null>>;
function retainedCopyRow(row: PostgresCopyRow): PostgresCopyRow {
  // Retained substrings must not keep the omitted SQL chunk's backing storage.
  return Object.freeze(
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        value === null ? null : Buffer.from(value, 'utf8').toString('utf8'),
      ])
    )
  );
}
const identifier = /^[a-z_][a-z0-9_]*$/;
const limitsSchema = z
  .object({
    tables: z
      .array(
        z
          .string()
          .max(127)
          .regex(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/)
      )
      .min(1)
      .max(32),
    maximumSqlBytes: z
      .number()
      .int()
      .positive()
      .max(16 * 1024 * 1024 * 1024),
    maximumRowBytes: z
      .number()
      .int()
      .positive()
      .max(2 * 1024 * 1024),
    maximumRowsPerTable: z.number().int().positive().max(10000000),
    maximumSelectedRows: z.number().int().positive().max(1000000),
    maximumSelectedBytes: z
      .number()
      .int()
      .positive()
      .max(512 * 1024 * 1024),
  })
  .strict();
export type PostgresCopyLimits = z.infer<typeof limitsSchema>;
/** Bounded streaming selection. Missing, duplicate and unrequested tables always refuse, including empty tables. */
export class PostgresCopySelection {
  private readonly limits: PostgresCopyLimits;
  private readonly seen = new Set<string>();
  private readonly rows = new Map<string, PostgresCopyRow[]>();
  private readonly counts = new Map<string, number>();
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private buffer = '';
  private bytes = 0;
  private selectedBytes = 0;
  private selectedRows = 0;
  private active: { table: string; columns: string[] } | null = null;
  private failed = false;
  private finished = false;
  constructor(
    limits: PostgresCopyLimits,
    private readonly select: (table: string, row: PostgresCopyRow) => boolean
  ) {
    this.limits = limitsSchema.parse(limits);
    if (new Set(limits.tables).size !== limits.tables.length) refused();
    for (const table of limits.tables) {
      this.rows.set(table, []);
      this.counts.set(table, 0);
    }
  }
  private reject(): never {
    this.failed = true;
    refused();
  }
  push(chunk: Uint8Array) {
    if (this.failed || this.finished) this.reject();
    try {
      this.bytes += chunk.byteLength;
      if (this.bytes > this.limits.maximumSqlBytes) this.reject();
      this.buffer += this.decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        this.line(line.endsWith('\r') ? line.slice(0, -1) : line);
      }
      if (Buffer.byteLength(this.buffer) > this.limits.maximumRowBytes)
        this.reject();
    } catch {
      return this.reject();
    }
  }
  private line(line: string) {
    if (Buffer.byteLength(line) > this.limits.maximumRowBytes) this.reject();
    if (this.active) {
      if (line === '\\.') {
        this.active = null;
        return;
      }
      const fields = line.split('\t');
      if (fields.length !== this.active.columns.length) this.reject();
      const count = (this.counts.get(this.active.table) ?? 0) + 1;
      if (count > this.limits.maximumRowsPerTable) this.reject();
      this.counts.set(this.active.table, count);
      const row = Object.freeze(
        Object.fromEntries(
          this.active.columns.map((column, index) => {
            const value = fields[index];
            if (value === undefined) this.reject();
            return [column, decodePostgresCopyField(value)];
          })
        )
      );
      const keep = this.select(this.active.table, row);
      if (typeof keep !== 'boolean') this.reject();
      if (keep) {
        this.selectedBytes += Buffer.byteLength(JSON.stringify(row));
        this.selectedRows++;
        if (
          this.selectedBytes > this.limits.maximumSelectedBytes ||
          this.selectedRows > this.limits.maximumSelectedRows
        )
          this.reject();
        const selected = this.rows.get(this.active.table);
        if (!selected) this.reject();
        selected.push(retainedCopyRow(row));
      }
      return;
    }
    if (!line.startsWith('COPY ')) return;
    const match =
      /^COPY ("[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*)\.("[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*) \((.+)\) FROM stdin;$/.exec(
        line
      );
    if (!match?.[1] || !match[2] || !match[3]) this.reject();
    const table =
        match[1].replaceAll('"', '') + '.' + match[2].replaceAll('"', ''),
      columns = match[3].split(', ').map((column) => {
        if (!/^("[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*)$/.test(column))
          this.reject();
        return column.replaceAll('"', '');
      });
    if (
      !this.rows.has(table) ||
      this.seen.has(table) ||
      columns.length > 256 ||
      new Set(columns).size !== columns.length ||
      columns.some((column) => !identifier.test(column))
    )
      this.reject();
    this.seen.add(table);
    this.active = { table, columns };
  }
  finish() {
    if (this.failed || this.finished) this.reject();
    try {
      this.buffer += this.decoder.decode();
      if (this.buffer) this.line(this.buffer);
      this.buffer = '';
      if (this.active || this.seen.size !== this.limits.tables.length)
        this.reject();
      this.finished = true;
      return Object.freeze({
        tables: Object.freeze(
          Object.fromEntries(
            [...this.rows].map(([table, rows]) => [table, Object.freeze(rows)])
          )
        ),
        counts: Object.freeze(Object.fromEntries(this.counts)),
        selectedRows: this.selectedRows,
        selectedBytes: this.selectedBytes,
        sqlBytes: this.bytes,
      });
    } catch {
      return this.reject();
    }
  }
}

interface CopyGroup {
  rows: Map<string, PostgresCopyRow[]>;
  selectedRows: number;
  selectedBytes: number;
}

/** One COPY parse, multiple complete selections. Limits count every group membership, including shared rows. */
export class PostgresCopyGroups {
  private readonly parser: PostgresCopySelection;
  private readonly groups = new Map<string, CopyGroup>();
  private selectedRows = 0;
  private selectedBytes = 0;
  private failed = false;
  private finished = false;

  constructor(
    limits: PostgresCopyLimits,
    groups: readonly string[],
    select: (table: string, row: PostgresCopyRow) => readonly string[]
  ) {
    const checked = limitsSchema.parse(limits);
    const keys = z
      .array(
        z
          .string()
          .min(1)
          .max(128)
          .regex(/^[A-Za-z0-9][A-Za-z0-9:._-]*$/)
      )
      .min(1)
      .max(64)
      .parse(groups);
    if (new Set(keys).size !== keys.length || typeof select !== 'function')
      refused();
    for (const key of keys)
      this.groups.set(key, {
        rows: new Map(checked.tables.map((table) => [table, []])),
        selectedRows: 0,
        selectedBytes: 0,
      });
    this.parser = new PostgresCopySelection(checked, (table, row) => {
      const targets = select(table, row);
      if (
        !Array.isArray(targets) ||
        targets.length > this.groups.size ||
        new Set(targets).size !== targets.length
      )
        this.reject();
      const bytes = targets.length ? Buffer.byteLength(JSON.stringify(row)) : 0;
      let retained: PostgresCopyRow | undefined;
      for (const target of targets) {
        const group = this.groups.get(target);
        if (!group) this.reject();
        this.selectedRows++;
        this.selectedBytes += bytes;
        if (
          this.selectedRows > checked.maximumSelectedRows ||
          this.selectedBytes > checked.maximumSelectedBytes
        )
          this.reject();
        const rows = group.rows.get(table);
        if (!rows) this.reject();
        retained ??= retainedCopyRow(row);
        rows.push(retained);
        group.selectedRows++;
        group.selectedBytes += bytes;
      }
      return false;
    });
  }

  private reject(): never {
    this.failed = true;
    this.groups.clear();
    refused();
  }

  push(chunk: Uint8Array) {
    if (this.failed || this.finished) this.reject();
    try {
      this.parser.push(chunk);
    } catch {
      this.reject();
    }
  }

  finish() {
    if (this.failed || this.finished) this.reject();
    try {
      const parsed = this.parser.finish();
      this.finished = true;
      return Object.freeze({
        groups: Object.freeze(
          Object.fromEntries(
            [...this.groups].map(([key, group]) => [
              key,
              Object.freeze({
                tables: Object.freeze(
                  Object.fromEntries(
                    [...group.rows].map(([table, rows]) => [
                      table,
                      Object.freeze(rows),
                    ])
                  )
                ),
                selectedRows: group.selectedRows,
                selectedBytes: group.selectedBytes,
              }),
            ])
          )
        ),
        counts: parsed.counts,
        sqlBytes: parsed.sqlBytes,
        selectedRows: this.selectedRows,
        selectedBytes: this.selectedBytes,
      });
    } catch {
      return this.reject();
    }
  }
}
