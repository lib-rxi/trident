import {
  buildClientSchema,
  getIntrospectionQuery,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  type GraphQLField,
  type GraphQLInputType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type IntrospectionQuery,
} from 'graphql';

export type OpKind = 'query' | 'mutation' | 'subscription';

export const introspectionBody = () =>
  JSON.stringify({ query: getIntrospectionQuery({ descriptions: true, inputValueDeprecation: true }) });

export function schemaFromResponse(body: string): GraphQLSchema {
  const parsed = JSON.parse(body);
  if (!parsed?.data?.__schema) {
    const msg = parsed?.errors?.[0]?.message;
    throw new Error(msg ? `Server refused introspection: ${msg}` : 'Response has no data.__schema');
  }
  return buildClientSchema(parsed.data as IntrospectionQuery);
}

export function rootFields(schema: GraphQLSchema, kind: OpKind): GraphQLField<unknown, unknown>[] {
  const t = kind === 'query' ? schema.getQueryType() : kind === 'mutation' ? schema.getMutationType() : schema.getSubscriptionType();
  return t ? Object.values(t.getFields()) : [];
}

function selection(type: GraphQLOutputType, depth: number, ind: string): string {
  const t = getNamedType(type);
  if (isScalarType(t) || isEnumType(t)) return '';
  if (depth <= 0) return ` {\n${ind}  __typename\n${ind}}`;
  if (isUnionType(t)) {
    const parts = t.getTypes().map((o) => `${ind}  ... on ${o.name}${selection(o, depth - 1, ind + '  ')}`);
    return ` {\n${ind}  __typename\n${parts.join('\n')}\n${ind}}`;
  }
  if (!isObjectType(t) && !isInterfaceType(t)) return '';
  const lines: string[] = [];
  for (const f of Object.values(t.getFields())) {
    if (f.args.some((a) => isNonNullType(a.type))) continue; // needs args we can't guess
    const nt = getNamedType(f.type);
    if (isScalarType(nt) || isEnumType(nt)) lines.push(`${ind}  ${f.name}`);
    else if (depth - 1 > 0) lines.push(`${ind}  ${f.name}${selection(f.type, depth - 1, ind + '  ')}`);
  }
  if (!lines.length) lines.push(`${ind}  __typename`);
  return ` {\n${lines.join('\n')}\n${ind}}`;
}

function sample(type: GraphQLInputType, d = 0): unknown {
  if (isNonNullType(type)) return sample(type.ofType, d);
  if (isListType(type)) return [sample(type.ofType, d)];
  if (isEnumType(type)) return type.getValues()[0]?.name ?? null;
  if (isInputObjectType(type)) {
    if (d > 3) return null;
    return Object.fromEntries(Object.values(type.getFields()).map((f) => [f.name, sample(f.type, d + 1)]));
  }
  switch (type.name) {
    case 'Int':
    case 'Float':
      return 0;
    case 'Boolean':
      return false;
    default:
      return '';
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Builds a ready-to-send operation for one root field, with a variables skeleton. */
export function generateOperation(schema: GraphQLSchema, kind: OpKind, fieldName: string, depth = 2) {
  const field = rootFields(schema, kind).find((f) => f.name === fieldName);
  if (!field) throw new Error(`No ${kind} field ${fieldName}`);
  const defs = field.args.map((a) => `$${a.name}: ${a.type.toString()}`);
  const args = field.args.map((a) => `${a.name}: $${a.name}`);
  const opName = cap(fieldName);
  const query =
    `${kind} ${opName}${defs.length ? `(${defs.join(', ')})` : ''} {\n` +
    `  ${fieldName}${args.length ? `(${args.join(', ')})` : ''}${selection(field.type, depth, '  ')}\n}\n`;
  const variables = JSON.stringify(Object.fromEntries(field.args.map((a) => [a.name, sample(a.type)])), null, 2);
  return { query, variables, operationName: opName };
}
