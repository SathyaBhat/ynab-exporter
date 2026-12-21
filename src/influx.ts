import log from 'loglevel';

/** Minimal InfluxDB 3 line-protocol writer (POST /api/v3/write_lp). */

type FieldValue = number | string | boolean;

export interface Point {
  measurement: string;
  tags: Record<string, string>;
  fields: Record<string, FieldValue | undefined>;
  time: number; // epoch seconds
}

const escapeKey = (s: string) => s.replace(/[,= \\]/g, m => `\\${m}`);
const escapeMeasurement = (s: string) => s.replace(/[, \\]/g, m => `\\${m}`);
const escapeString = (s: string) => `"${s.replace(/["\\]/g, m => `\\${m}`)}"`;

function formatField(value: FieldValue): string {
  if (typeof value === 'string') return escapeString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (!Number.isFinite(value)) throw new Error(`Non-finite field value ${value}`);
  return String(value); // floats; integers are written as floats so a column's type never changes
}

export function toLine(p: Point): string {
  const tags = Object.entries(p.tags)
    .filter(([, v]) => v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `,${escapeKey(k)}=${escapeKey(v)}`)
    .join('');
  const fields = Object.entries(p.fields)
    .filter((e): e is [string, FieldValue] => e[1] !== undefined)
    .map(([k, v]) => `${escapeKey(k)}=${formatField(v)}`)
    .join(',');
  return `${escapeMeasurement(p.measurement)}${tags} ${fields} ${p.time}`;
}

export class InfluxWriter {
  constructor(private host: string, private token: string, private database: string, private batchSize = 5000) {}

  async write(points: Point[]): Promise<void> {
    for (let i = 0; i < points.length; i += this.batchSize) {
      const body = points.slice(i, i + this.batchSize).map(toLine).join('\n');
      const url = `${this.host}/api/v3/write_lp?db=${encodeURIComponent(this.database)}&precision=second`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'text/plain; charset=utf-8' },
        body,
      });
      if (!res.ok) {
        throw new Error(`InfluxDB write failed: HTTP ${res.status} ${(await res.text()).slice(0, 500)}`);
      }
    }
    log.debug(`Wrote ${points.length} points to InfluxDB`);
  }
}
