/** Minimal JSON Schema 2020-12 validator for the keywords Rigleaf's published schemas use.
 * Any other keyword throws at compile time so a schema cannot silently rely on unsupported semantics. */
type SchemaObject = { readonly [keyword: string]: unknown };
type Schema = boolean | SchemaObject;

const DRAFT = 'https://json-schema.org/draft/2020-12/schema';
const flags = (words: string): Readonly<Record<string, true>> => Object.fromEntries(words.split(' ').map(word => [word, true]));
const ANNOTATIONS = flags('$schema $id $comment title description');
const ASSERTIONS = flags('$defs $ref type const enum properties required additionalProperties propertyNames items prefixItems minItems maxItems uniqueItems minimum maximum exclusiveMinimum minLength maxLength pattern oneOf anyOf');
const TYPES = flags('null boolean object array number integer string');

function isObject(value: unknown): value is SchemaObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => equal(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
  }
  return false;
}
function count(value: unknown, at: string, keyword: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${at}: ${keyword} must be a nonnegative integer`);
  return value;
}

/** Validates the schema document itself, then returns a validator producing `path: message` errors. */
export function compileSchema(root: unknown): (instance: unknown) => string[] {
  if (!isObject(root)) throw new Error('Root schema must be an object');
  if (root.$schema !== DRAFT) throw new Error(`Root $schema must be ${DRAFT}`);
  const defs = isObject(root.$defs) ? root.$defs : {};
  const patterns = new Map<string, RegExp>();
  const walk = (schema: unknown, at: string): void => {
    if (typeof schema === 'boolean') return;
    if (!isObject(schema)) throw new Error(`${at}: schema must be an object or boolean`);
    for (const key of Object.keys(schema)) {
      if (!Object.hasOwn(ANNOTATIONS, key) && !Object.hasOwn(ASSERTIONS, key)) throw new Error(`${at}: unsupported keyword ${key}`);
    }
    if ((schema.$schema !== undefined || schema.$id !== undefined) && schema !== root) throw new Error(`${at}: $schema/$id are only supported at the root`);
    for (const key of ['title', 'description', '$comment', '$id'] as const) {
      if (schema[key] !== undefined && typeof schema[key] !== 'string') throw new Error(`${at}: ${key} must be a string`);
    }
    if (schema.$defs !== undefined) {
      if (schema !== root || !isObject(schema.$defs)) throw new Error(`${at}: $defs is only supported as a root object`);
      for (const [name, sub] of Object.entries(schema.$defs)) walk(sub, `${at}/$defs/${name}`);
    }
    if (schema.$ref !== undefined) {
      const ref = schema.$ref;
      if (typeof ref !== 'string' || !ref.startsWith('#/$defs/') || !Object.hasOwn(defs, ref.slice(8))) throw new Error(`${at}: unresolvable $ref ${String(ref)}`);
    }
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.length || !types.every(type => typeof type === 'string' && Object.hasOwn(TYPES, type))) throw new Error(`${at}: invalid type`);
    }
    if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) throw new Error(`${at}: enum must be a nonempty array`);
    if (schema.required !== undefined && (!Array.isArray(schema.required) || !schema.required.every(key => typeof key === 'string'))) throw new Error(`${at}: required must list strings`);
    if (schema.properties !== undefined) {
      if (!isObject(schema.properties)) throw new Error(`${at}: properties must be an object`);
      for (const [name, sub] of Object.entries(schema.properties)) walk(sub, `${at}/properties/${name}`);
    }
    for (const key of ['additionalProperties', 'propertyNames', 'items'] as const) if (schema[key] !== undefined) walk(schema[key], `${at}/${key}`);
    for (const key of ['prefixItems', 'oneOf', 'anyOf'] as const) {
      const list = schema[key];
      if (list === undefined) continue;
      if (!Array.isArray(list) || !list.length) throw new Error(`${at}: ${key} must be a nonempty array`);
      list.forEach((sub, i) => walk(sub, `${at}/${key}/${i}`));
    }
    for (const key of ['minItems', 'maxItems', 'minLength', 'maxLength'] as const) if (schema[key] !== undefined) count(schema[key], at, key);
    for (const key of ['minimum', 'maximum', 'exclusiveMinimum'] as const) {
      if (schema[key] !== undefined && (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))) throw new Error(`${at}: ${key} must be a finite number`);
    }
    if (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== 'boolean') throw new Error(`${at}: uniqueItems must be a boolean`);
    if (schema.pattern !== undefined) {
      if (typeof schema.pattern !== 'string') throw new Error(`${at}: pattern must be a string`);
      patterns.set(schema.pattern, new RegExp(schema.pattern, 'u'));
    }
  };
  walk(root, '#');

  const check = (schema: Schema, value: unknown, path: string, errors: string[]): void => {
    if (schema === true) return;
    if (schema === false) { errors.push(`${path}: no value is allowed`); return; }
    if (typeof schema.$ref === 'string') check(defs[schema.$ref.slice(8)] as Schema, value, path, errors);
    const type = jsonType(value);
    if (schema.type !== undefined) {
      const types = (Array.isArray(schema.type) ? schema.type : [schema.type]) as string[];
      const ok = types.some(t => t === type || (t === 'integer' && type === 'number' && Number.isInteger(value)) || (t === 'number' && type === 'number'));
      if (!ok) { errors.push(`${path}: expected ${types.join(' or ')}, got ${type}`); return; }
    }
    if (Object.hasOwn(schema, 'const') && !equal(schema.const, value)) errors.push(`${path}: expected ${JSON.stringify(schema.const)}`);
    if (Array.isArray(schema.enum) && !schema.enum.some(item => equal(item, value))) errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}`);
    if (typeof value === 'number') {
      if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: must be ≥ ${schema.minimum}`);
      if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path}: must be ≤ ${schema.maximum}`);
      if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) errors.push(`${path}: must be > ${schema.exclusiveMinimum}`);
    }
    if (typeof value === 'string') {
      const length = [...value].length;
      if (typeof schema.minLength === 'number' && length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength}`);
      if (typeof schema.maxLength === 'number' && length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength}`);
      if (typeof schema.pattern === 'string' && !patterns.get(schema.pattern)!.test(value)) errors.push(`${path}: does not match ${schema.pattern}`);
    }
    if (Array.isArray(value)) {
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${path}: fewer than ${schema.minItems} items`);
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${path}: more than ${schema.maxItems} items`);
      const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems as Schema[] : [];
      value.forEach((item, i) => {
        const sub = i < prefix.length ? prefix[i] : schema.items as Schema | undefined;
        if (sub !== undefined) check(sub, item, `${path}[${i}]`, errors);
      });
      if (schema.uniqueItems === true) {
        for (let i = 1; i < value.length; i++) {
          if (value.slice(0, i).some(prior => equal(prior, value[i]))) errors.push(`${path}[${i}]: duplicate item`);
        }
      }
    }
    if (isObject(value)) {
      const properties = isObject(schema.properties) ? schema.properties : {};
      if (Array.isArray(schema.required)) {
        for (const key of schema.required as string[]) if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: missing required property`);
      }
      for (const [key, item] of Object.entries(value)) {
        if (schema.propertyNames !== undefined) check(schema.propertyNames as Schema, key, `${path}.${key} (name)`, errors);
        if (Object.hasOwn(properties, key)) check(properties[key] as Schema, item, `${path}.${key}`, errors);
        else if (schema.additionalProperties !== undefined) {
          if (schema.additionalProperties === false) errors.push(`${path}.${key}: unknown property`);
          else check(schema.additionalProperties as Schema, item, `${path}.${key}`, errors);
        }
      }
    }
    const branches = (list: unknown): string[][] => (list as Schema[]).map(sub => {
      const found: string[] = [];
      check(sub, value, path, found);
      return found;
    });
    if (Array.isArray(schema.anyOf)) {
      const results = branches(schema.anyOf);
      if (!results.some(found => !found.length)) errors.push(`${path}: matches no anyOf branch`, ...closest(results));
    }
    if (Array.isArray(schema.oneOf)) {
      const results = branches(schema.oneOf), matched = results.filter(found => !found.length).length;
      if (matched === 0) errors.push(`${path}: matches no oneOf branch`, ...closest(results));
      else if (matched > 1) errors.push(`${path}: matches ${matched} oneOf branches; exactly one is required`);
    }
  };
  return instance => {
    const errors: string[] = [];
    check(root, instance, '$', errors);
    return errors;
  };
}
/** The branch with the fewest errors best explains a failed oneOf/anyOf. */
function closest(results: readonly string[][]): string[] {
  return results.reduce((best, found) => found.length < best.length ? found : best);
}
