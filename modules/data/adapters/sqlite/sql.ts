import type { SQLQueryBindings } from 'bun:sqlite';
import type {
  FieldMeta,
  NormalizedModelDefinition,
  ResolvedQuery,
  WhereClause,
  WhereCondition,
} from '../../internal/ports.js';
import { encodeValue } from './codec.js';

interface CompiledSql {
  readonly sql: string;
  readonly params: readonly SQLQueryBindings[];
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}
function conditionSql(
  column: string,
  meta: FieldMeta,
  condition: WhereCondition,
  params: SQLQueryBindings[],
): string {
  if (condition.op === 'is_null') return `${column} IS NULL`;
  if (condition.op === 'eq') {
    params.push(encodeValue(meta, condition.value));
    return `${column} = ?`;
  }
  if (condition.op === 'in') {
    const values = condition.values;
    if (values.length === 0) return '0 = 1';
    const nonNull = values.filter((value) => value !== null);
    const clauses: string[] = [];
    if (nonNull.length > 0) {
      params.push(...nonNull.map((value) => encodeValue(meta, value)));
      clauses.push(`${column} IN (${nonNull.map(() => '?').join(', ')})`);
    }
    if (values.length !== nonNull.length) clauses.push(`${column} IS NULL`);
    return `(${clauses.join(' OR ')})`;
  }
  if (condition.op === 'has') {
    params.push(condition.value);
    return `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ?)`;
  }
  const escaped = condition.value
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_');
  params.push(`${escaped}%`);
  return `${column} LIKE ? ESCAPE '\\'`;
}
function compileWhere(definition: NormalizedModelDefinition, where: WhereClause = []): CompiledSql {
  const params: SQLQueryBindings[] = [];
  const clauses = where.map((condition) => {
    const meta = definition.fields[condition.field];
    if (!meta) throw new TypeError(`unknown resolved query field "${condition.field}"`);
    return conditionSql(quoteIdentifier(condition.field), meta, condition, params);
  });
  return { sql: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}
function compileFind(definition: NormalizedModelDefinition, query: ResolvedQuery): CompiledSql {
  const where = compileWhere(definition, query.where);
  const order = query.orderBy
    ? query.orderBy.map(({ field: name, direction }) => {
        if (!definition.fields[name]) throw new TypeError(`unknown resolved query field "${name}"`);
        if (direction !== 'asc' && direction !== 'desc')
          throw new TypeError('order direction must be asc or desc');
        return `${quoteIdentifier(name)} ${direction.toUpperCase()}`;
      })
    : [];
  const params = [...where.params];
  let suffix = order.length ? ` ORDER BY ${order.join(', ')}` : '';
  if (query.limit !== undefined) {
    if (!Number.isInteger(query.limit) || query.limit < 0)
      throw new TypeError('limit must be a non-negative integer');
    suffix += ' LIMIT ?';
    params.push(query.limit);
  }
  if (query.offset !== undefined) {
    if (!Number.isInteger(query.offset) || query.offset < 0)
      throw new TypeError('offset must be a non-negative integer');
    if (query.limit === undefined) suffix += ' LIMIT -1';
    suffix += ' OFFSET ?';
    params.push(query.offset);
  }
  return { sql: where.sql + suffix, params };
}

export { compileFind, compileWhere, quoteIdentifier };
