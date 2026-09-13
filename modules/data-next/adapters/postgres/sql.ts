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
  readonly params: readonly unknown[];
}
function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}
function condition(
  column: string,
  field: FieldMeta,
  value: WhereCondition,
  params: unknown[],
): string {
  if (value.op === 'is_null') return `${column} IS NULL`;
  if (value.op === 'eq') {
    params.push(encodeValue(field, value.value));
    return `${column} = $${params.length}`;
  }
  if (value.op === 'in') {
    if (!value.values.length) return 'FALSE';
    const parts = value.values.map((item) => {
      if (item === null) return `${column} IS NULL`;
      params.push(encodeValue(field, item));
      return `${column} = $${params.length}`;
    });
    return `(${parts.join(' OR ')})`;
  }
  if (value.op === 'has') {
    params.push(value.value);
    return `${column} @> ARRAY[$${params.length}]::text[]`;
  }
  const escaped = value.value
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_');
  params.push(`${escaped}%`);
  return `${column} ILIKE $${params.length} ESCAPE '\\'`;
}
function compileWhere(definition: NormalizedModelDefinition, where: WhereClause = []): CompiledSql {
  const params: unknown[] = [];
  const clauses = where.map((item) => {
    const field = definition.fields[item.field];
    if (!field) throw new TypeError(`unknown resolved query field "${item.field}"`);
    return condition(quoteIdentifier(item.field), field, item, params);
  });
  return { sql: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}
function compileFind(definition: NormalizedModelDefinition, query: ResolvedQuery): CompiledSql {
  const compiled = compileWhere(definition, query.where);
  const params = [...compiled.params];
  const order = query.orderBy
    ?.map(
      ({ field, direction }) =>
        `${quoteIdentifier(field)} ${direction.toUpperCase()} NULLS ${direction === 'asc' ? 'FIRST' : 'LAST'}`,
    )
    .join(', ');
  let sql = compiled.sql + (order ? ` ORDER BY ${order}` : '');
  if (query.limit !== undefined) {
    params.push(query.limit);
    sql += ` LIMIT $${params.length}`;
  }
  if (query.offset !== undefined) {
    params.push(query.offset);
    sql += ` OFFSET $${params.length}`;
  }
  return { sql, params };
}

export { compileFind, compileWhere, quoteIdentifier };
