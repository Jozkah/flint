// Tool input-schema normalisation for the chat transport. Moved out of
// `custom-chat-transport.ts` unchanged; the transport re-exports the two
// public functions.

const SCHEMA_PRIMITIVE_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'null',
  'array',
  'object',
])

/** What hand-written schemas call them, mostly after Python's. */
const TYPES_BY_ANOTHER_NAME: Record<string, string> = {
  str: 'string',
  int: 'integer',
  float: 'number',
  bool: 'boolean',
  list: 'array',
  dict: 'object',
}

/** The JSON Schema type `name` stands for, or undefined when it is none. */
function typeCalled(name: unknown): string | undefined {
  const lower = typeof name === 'string' ? name.toLowerCase() : ''
  const type = TYPES_BY_ANOTHER_NAME[lower] ?? lower
  return SCHEMA_PRIMITIVE_TYPES.has(type) ? type : undefined
}

const BOUNDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const unique = <T,>(list: T[]): T[] => [...new Set(list)]

/** The references of a schema, while it is gone through. */
/**
 * Enough for what people write, and an end for a schema that leads round and
 * round: how many parts are gone through for the arguments of one tool, and how
 * deep inside each other references are followed.
 */
const MOST_PARTS = 1000
const DEEPEST = 64

type References = {
  /** Where they lead from. */
  root: ToolInputSchema
  /** The name in `$defs` of what each leads to that was somewhere else. */
  names: Map<string, string>
  /** What went there. */
  moved: Record<string, unknown>
  /** How many schemas it is inside of. */
  depth: number
}

/** `ref` without the escapes of an address. */
function unescaped(ref: string): string {
  try {
    return decodeURIComponent(ref)
  } catch {
    return ref
  }
}

/** What a `#/…` reference stands for. */
function referredTo(ref: unknown, root: ToolInputSchema): unknown {
  if (ref === '#') return root
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined
  return unescaped(ref)
    .slice(2)
    .split('/')
    .map((step) => step.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce<unknown>(
      (at, step) =>
        at && typeof at === 'object' ? (at as Record<string, unknown>)[step] : undefined,
      root
    )
}

/**
 * `ref` as every reader follows it: to one of the `$defs`, where what it leads
 * to is put when it is anywhere else. Undefined for one that leads nowhere.
 */
function plainReference(ref: unknown, references: References): string | undefined {
  const { root, names, moved } = references
  const target = referredTo(ref, root)
  if (typeof ref !== 'string' || target === undefined) return undefined
  // Not every reader takes an escape out of a name.
  if (/^#\/(\$defs|definitions)\/[\w.-]+$/.test(ref)) return ref
  if (!isRecord(target)) return undefined
  let name = names.get(ref)
  if (name === undefined) {
    if (references.depth > DEEPEST) return undefined
    name = unescaped(ref).replace(/[^A-Za-z0-9]+/g, ' ').trim().replace(/ /g, '_') || 'root'
    while (name in moved || (isRecord(root.$defs) && name in root.$defs)) name += '_'
    names.set(ref, name)
    moved[name] = {}
    moved[name] = normalizeToolInputSchemaValue(target, references)
  }
  return `#/$defs/${name}`
}

/** The types a value is of, the widest last. */
function typesOf(value: unknown): string[] {
  if (value === null) return ['null']
  if (typeof value === 'number') return Number.isInteger(value) ? ['integer', 'number'] : ['number']
  return typeof value === 'object' ? [] : [typeof value]
}

/**
 * The values an argument may have (`enum`, or `const` for the only one): those
 * its type allows, and one list for each type where there are several.
 */
function mendChoice(node: Record<string, unknown>): void {
  if (!('enum' in node) && !('const' in node)) return
  const listed = 'const' in node ? [node.const] : Array.isArray(node.enum) ? node.enum : []
  const allowed = 'type' in node ? [node.type].flat() : undefined
  const values = unique(listed).filter((value) =>
    typesOf(value).some((type) => !allowed || allowed.includes(type))
  )
  delete node.const
  delete node.enum
  const ways = unique(values.map((value) => typesOf(value).at(-1))).map((type) => {
    const some = values.filter((value) => typesOf(value).at(-1) === type)
    if (type === 'null') return { type }
    return { type: some.every(Number.isInteger) ? 'integer' : type, enum: some }
  })
  const [first, ...more] = ways.filter(({ type }) => type !== 'null')
  if (more.length > 0) {
    if ('anyOf' in node) return
    delete node.type
    node.anyOf = ways
  } else if (first) {
    node.type ??= ways.length > 1 ? [first.type, 'null'] : first.type
    node.enum = values
  } else if (ways.length > 0) {
    node.type = 'null'
  }
}

/**
 * What only one reader or the other minds, and then refuses every request over:
 * a type there is none of, values it does not have, a reference it does not
 * follow, a bound past what an integer holds, properties written as a list, a
 * choice of nothing, an array that does not say what is in it or says so place
 * by place.
 */
function mendNode(node: Record<string, unknown>, references: References): void {
  if ('$ref' in node) {
    const ref = plainReference(node.$ref, references)
    if (ref) node.$ref = ref
    else delete node.$ref
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (listed(node[key]).length === 0) delete node[key]
  }
  if ('oneOf' in node && !('anyOf' in node)) {
    node.anyOf = node.oneOf
    delete node.oneOf
  }
  if (Array.isArray(node.allOf) && node.allOf.length === 1) {
    const [only] = node.allOf
    if (isRecord(only) && !Object.keys(only).some((key) => key in node && key !== 'description')) {
      delete node.allOf
      Object.assign(node, { ...only, ...node })
    }
  }
  if ('type' in node) {
    const { type } = node
    const types = unique([type].flat().map(typeCalled)).filter((one) => one !== undefined)
    if (types.length === 0) delete node.type
    else node.type = Array.isArray(type) ? types : types[0]
  }
  mendChoice(node)
  for (const bound of BOUNDS) {
    const value = node[bound]
    // `!(…)`: a bound that is no number at all goes as well.
    if (!(typeof value === 'number' && Math.abs(value) <= Number.MAX_SAFE_INTEGER)) {
      delete node[bound]
    }
  }
  if ('properties' in node ? !isRecord(node.properties) : node.type === 'object') {
    node.properties = {}
  }
  if ('required' in node) {
    const { properties, required } = node
    if (!Array.isArray(required)) delete node.required
    else if (isRecord(properties)) {
      node.required = unique(required).filter((name) => typeof name === 'string' && name in properties)
    }
  }
  if (typeof node.additionalProperties !== 'boolean' && !isRecord(node.additionalProperties)) {
    delete node.additionalProperties
  }
  if (Array.isArray(node.items)) {
    const each = [...new Map(node.items.map((one) => [JSON.stringify(one), one])).values()]
    node.items = each.length > 1 ? { anyOf: each } : (each[0] ?? {})
  } else if ([node.type].flat().includes('array') && !isRecord(node.items)) {
    node.items = {}
  }
}

const SCHEMA_NODE_MAP_KEYS = new Set(['properties', 'patternProperties', 'definitions', '$defs'])
const SCHEMA_NODE_LIST_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems'])

/**
 * Coerce a schema-node slot into a valid sub-schema. Some tool generators
 * emit shorthand like `{ "properties": { "foo": "string" } }` instead of
 * `{ "properties": { "foo": { "type": "string" } } }`. llama.cpp's
 * json-schema-to-grammar rejects the former with
 * `Unrecognized schema: "string"`. We expand the shorthand here so the
 * grammar generator sees a well-formed schema. Others put the description
 * there, or `true` for anything at all, which not every reader takes.
 */
function coerceSchemaNode(value: unknown, references: References): unknown {
  if (isRecord(value)) return normalizeToolInputSchemaValue(value, references)
  const type = typeCalled(value)
  return type || typeof value === 'string'
    ? normalizeToolInputSchemaValue(type ? { type } : { description: value }, references)
    : {}
}

function normalizeToolInputSchemaValue(value: unknown, references: References): unknown {
  const inside = (part: unknown) => normalizeToolInputSchemaValue(part, references)
  const asSchema = (part: unknown) => coerceSchemaNode(part, references)
  if (Array.isArray(value)) {
    return value.map(inside)
  }

  if (!value || typeof value !== 'object') {
    return value
  }

  references.depth++
  // Generators write `null` for what nobody said; only these two can mean it.
  const said = Object.entries(value).filter(
    ([key, part]) => part !== null || key === 'default' || key === 'const'
  )
  const normalized: Record<string, unknown> = Object.fromEntries(
    said.map(([key, childValue]) => {
      // Schema-node containers: their direct children are sub-schemas, so a
      // bare-string primitive type name should expand to `{ type: <name> }`.
      if (
        SCHEMA_NODE_MAP_KEYS.has(key) &&
        childValue &&
        typeof childValue === 'object' &&
        !Array.isArray(childValue)
      ) {
        return [
          key,
          Object.fromEntries(
            Object.entries(childValue as Record<string, unknown>).map(
              ([propKey, propVal]) => [propKey, asSchema(propVal)]
            )
          ),
        ]
      }
      if (SCHEMA_NODE_LIST_KEYS.has(key) && Array.isArray(childValue)) {
        return [key, childValue.map(asSchema)]
      }
      if (key === 'items') {
        if (Array.isArray(childValue)) return [key, childValue.map(asSchema)]
        return [key, asSchema(childValue)]
      }
      // Literal data, not sub-schemas: leave untouched.
      if (SCHEMA_LITERAL_KEYS.has(key)) return [key, childValue]
      return [key, inside(childValue)]
    })
  )

  mendNode(normalized, references)
  references.depth--

  const hasDescription = Object.prototype.hasOwnProperty.call(normalized, 'description')
  const hasType = Object.prototype.hasOwnProperty.call(normalized, 'type')
  const hasNestedSchemaKeywords =
    Object.prototype.hasOwnProperty.call(normalized, 'properties') ||
    Object.prototype.hasOwnProperty.call(normalized, 'items') ||
    Object.prototype.hasOwnProperty.call(normalized, 'anyOf') ||
    Object.prototype.hasOwnProperty.call(normalized, 'oneOf') ||
    Object.prototype.hasOwnProperty.call(normalized, 'allOf') ||
    Object.prototype.hasOwnProperty.call(normalized, '$ref')

  if (hasDescription && !hasType && !hasNestedSchemaKeywords) {
    normalized.type = 'string'
  }

  // Bounded repetition (`char{0,10000}`, 100-item arrays) explodes llama.cpp's
  // grammar compiler; the model keeps `type` and `description`.
  for (const keyword of LLAMACPP_BOUNDED_KEYWORDS) delete normalized[keyword]

  // llama.cpp's json-schema-to-grammar emits PCRE `\d` for these formats,
  // which GBNF rejects; the failed grammar silently disables tool-call JSON.
  if (
    typeof normalized.format === 'string' &&
    LLAMACPP_BROKEN_STRING_FORMATS.has(normalized.format as string)
  ) {
    delete normalized.format
  }

  // `pattern` is the same PCRE-to-GBNF trap as `format`: any pattern that
  // uses `\d`, `\w`, or `\s` (extremely common in date/time/uuid regexes)
  // fails GBNF compilation. The model still has `type` and `description`.
  if (
    typeof normalized.pattern === 'string' &&
    PCRE_SHORTHAND.test(normalized.pattern as string)
  ) {
    delete normalized.pattern
  }

  return normalized
}

const LLAMACPP_BROKEN_STRING_FORMATS = new Set(['date', 'time', 'date-time'])
const LLAMACPP_BOUNDED_KEYWORDS = [
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
  'minContains',
  'maxContains',
]
const SCHEMA_LITERAL_KEYS = new Set(['examples', 'example', 'default', 'enum', 'const'])
const PCRE_SHORTHAND = /\\[dDwWsS]/

type ToolInputSchema = Record<string, unknown>

/** The two ways an argument may be described where one of several schemas applies. */
function eitherWay(one: unknown, other: unknown): unknown {
  if (JSON.stringify(one) === JSON.stringify(other)) return one
  // One that was put together here before.
  const several = isRecord(one) && Array.isArray(one.anyOf) && Object.keys(one).length === 1
  const ways = several ? (one.anyOf as unknown[]) : [one]
  return ways.some((way) => JSON.stringify(way) === JSON.stringify(other))
    ? one
    : { anyOf: [...ways, other] }
}

type Arguments = { properties: Record<string, unknown>; required: string[] }

/** The arguments of a schema, with those behind its references and choices. */
function argumentsOf(
  schema: unknown,
  root: ToolInputSchema,
  budget = { parts: MOST_PARTS },
  depth = 0
): Arguments {
  const found: Arguments = { properties: {}, required: [] }
  // Deep enough for what people write, and an end for one that names itself.
  if (!isRecord(schema) || depth > 8 || budget.parts-- <= 0) return found
  const need = (names: string[]) => {
    found.required = [...new Set([...found.required, ...names])]
  }
  const add = ({ properties }: Arguments) => {
    for (const [name, how] of Object.entries(properties)) {
      found.properties[name] =
        name in found.properties ? eitherWay(found.properties[name], how) : how
    }
  }
  const inside = (part: unknown) => argumentsOf(part, root, budget, depth + 1)

  if (isRecord(schema.properties)) add({ properties: schema.properties, required: [] })
  if (Array.isArray(schema.required)) need(schema.required as string[])
  for (const part of [referredTo(schema.$ref, root), ...listed(schema.allOf)].map(inside)) {
    add(part)
    need(part.required)
  }
  for (const choice of [schema.anyOf, schema.oneOf]) {
    const parts = listed(choice).map(inside)
    parts.forEach(add)
    // What only one of them needs has to stay optional.
    need((parts[0]?.required ?? []).filter((name) => parts.every((p) => p.required.includes(name))))
  }
  return found
}

const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** What OpenAI and Claude take in the outermost schema of no tool. */
const NOT_OUTERMOST = ['$ref', 'anyOf', 'oneOf', 'allOf', 'not', 'enum', 'const']

/**
 * The input schema of a tool in the form every service takes: the outermost one
 * a plain object with its arguments, and nothing in it that a reader trips over.
 *
 * Keep this behavior aligned with `normalize_openai_tool_parameters_schema` in
 * Rust; both are held to `toolSchema.fixtures.json`.
 */
export function normalizeToolInputSchema(
  schema: ToolInputSchema | undefined
): ToolInputSchema {
  const own = isRecord(schema) ? schema : {}
  const { properties, required } = argumentsOf(own, own)
  const plain: ToolInputSchema = Object.fromEntries(
    Object.entries(own).filter(([key]) => !NOT_OUTERMOST.includes(key))
  )
  plain.type = 'object'
  plain.properties = properties
  if (required.length > 0) plain.required = required
  const references: References = { root: own, names: new Map(), moved: {}, depth: 0 }
  const normal = normalizeToolInputSchemaValue(plain, references) as ToolInputSchema
  return references.names.size > 0
    ? { ...normal, $defs: { ...(normal.$defs as object), ...references.moved } }
    : normal
}

/** Provider tool names must be non-empty strings; reject malformed discovery data. */
export function isValidToolName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0
}
