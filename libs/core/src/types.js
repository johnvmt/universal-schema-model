// Scalar kinds understood by the search engine. Field descriptors reference
// these; they drive which operators are legal and how incoming values coerce.
export const SCALAR_TYPES = Object.freeze({
    ID: "ID",
    String: "String",
    Int: "Int",
    Float: "Float",
    Boolean: "Boolean",
    Timestamp: "Timestamp",
    JSON: "JSON",
    // A list of text, stored as a text[] column. Filtered by what it holds (_contains,
    // _overlaps) rather than by equality, which is what a list of labels is asked.
    StringList: "StringList"
});

// operator -> how an adapter's where-compiler applies it.
//   kind "compare" uses `sql` (e.g. knex .where(col, sql, value))
//   kind "in"/"nin" use set membership
//   kind "null" toggles IS NULL / IS NOT NULL
//   kind "list" compares a list column (StringList) to a list, with `sql` as the operator
export const OPERATORS = Object.freeze({
    _eq:      { kind: "compare", sql: "=" },
    _neq:     { kind: "compare", sql: "<>" },
    _gt:      { kind: "compare", sql: ">" },
    _gte:     { kind: "compare", sql: ">=" },
    _lt:      { kind: "compare", sql: "<" },
    _lte:     { kind: "compare", sql: "<=" },
    _like:    { kind: "compare", sql: "like" },
    _ilike:   { kind: "compare", sql: "ilike" },
    _nlike:   { kind: "compare", sql: "not like" },
    _nilike:  { kind: "compare", sql: "not ilike" },
    _similar: { kind: "compare", sql: "similar to" },
    _nsimilar: { kind: "compare", sql: "not similar to" },
    _regex:   { kind: "compare", sql: "~" },
    _iregex:  { kind: "compare", sql: "~*" },
    _nregex:  { kind: "compare", sql: "!~" },
    _niregex: { kind: "compare", sql: "!~*" },
    _in:      { kind: "in" },
    _nin:     { kind: "nin" },
    _is_null: { kind: "null" },
    // list columns: has all of, is all within, has any of
    _contains:     { kind: "list", sql: "@>" },
    _contained_in: { kind: "list", sql: "<@" },
    _overlaps:     { kind: "list", sql: "&&" }
});

// Which operators each scalar kind exposes. Consumed by adapters for validation
// and by API layers to emit comparison inputs (e.g. *_comparison_exp).
const COMPARABLE = ["_eq", "_neq", "_gt", "_gte", "_lt", "_lte", "_in", "_nin", "_is_null"];
const TEXTUAL = [
    ...COMPARABLE,
    "_like", "_ilike", "_nlike", "_nilike",
    "_similar", "_nsimilar", "_regex", "_iregex", "_nregex", "_niregex"
];

export const OPERATORS_BY_TYPE = Object.freeze({
    // Identifiers are matched, not ordered — except that structured keys ("2026-
    // 11-03-senate-ga") are routinely filtered by prefix, so the pattern operators
    // are worth keeping.
    ID:        ["_eq", "_neq", "_in", "_nin", "_is_null", "_like", "_ilike"],
    String:    TEXTUAL,
    Int:       COMPARABLE,
    Float:     COMPARABLE,
    Boolean:   ["_eq", "_neq", "_is_null"],
    Timestamp: COMPARABLE,
    JSON:      ["_eq", "_neq", "_is_null"],
    // _eq and _neq are the whole list, in order, as a text[] compares
    StringList: ["_eq", "_neq", "_contains", "_contained_in", "_overlaps", "_is_null"]
});

const coerceScalar = (type, value) => {
    if (value === null || value === undefined)
        return value;

    switch (type) {
        case SCALAR_TYPES.Int:     return parseInt(value, 10);
        case SCALAR_TYPES.Float:   return parseFloat(value);
        case SCALAR_TYPES.Boolean: return typeof value === "boolean" ? value : value === "true";
        case SCALAR_TYPES.StringList:
            // a lone word is a list of one; each entry is text
            return (Array.isArray(value) ? value : [value]).map(entry => String(entry));
        default:                   return value; // ID / String / Timestamp / JSON pass through
    }
};

// Coerce an incoming value for a field type. Arrays (for _in / _nin) map element-wise.
// A StringList's value is itself a list, so it is coerced whole.
export const coerce = (type, value) => {
    return Array.isArray(value) && type !== SCALAR_TYPES.StringList
        ? value.map(entry => coerceScalar(type, entry))
        : coerceScalar(type, value);
};
