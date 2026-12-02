import { OPERATORS, OPERATORS_BY_TYPE, SCALAR_TYPES } from "usm-core";

// Maps the engine's scalar kinds to GraphQL scalar type names. Timestamp/JSON/StringList
// are custom scalars the caller must supply resolvers for (see the builder's
// `scalars` option); the rest are GraphQL built-ins. A field can go by another
// name (its descriptor's `scalar`), which is then a custom scalar too.
export const GRAPHQL_SCALAR = Object.freeze({
    [SCALAR_TYPES.ID]:        "ID",
    [SCALAR_TYPES.String]:    "String",
    [SCALAR_TYPES.Int]:       "Int",
    [SCALAR_TYPES.Float]:     "Float",
    [SCALAR_TYPES.Boolean]:   "Boolean",
    [SCALAR_TYPES.Timestamp]: "ISO8601Timestamp",
    [SCALAR_TYPES.JSON]:      "JSON",
    [SCALAR_TYPES.StringList]: "StringList"
});

const BUILT_IN_SCALARS = new Set(["ID", "String", "Int", "Float", "Boolean"]);

export const isBuiltInScalarName = (scalarName) => BUILT_IN_SCALARS.has(scalarName);

export const isCustomScalar = (scalarType) => !BUILT_IN_SCALARS.has(GRAPHQL_SCALAR[scalarType]);

// e.g. String_comparison_exp, ISO8601Timestamp_comparison_exp, numeric_comparison_exp
export const comparisonExpName = (scalarType, scalarName = GRAPHQL_SCALAR[scalarType]) =>
    `${scalarName}_comparison_exp`;

// Argument type an operator expects: list for _in/_nin, Boolean for _is_null,
// otherwise the field's own scalar (which, for a StringList, is itself a list).
const argTypeForOperator = (op, gqlScalar) => {
    const { kind } = OPERATORS[op];
    if (kind === "in" || kind === "nin")
        return `[${gqlScalar}!]`;
    if (kind === "null")
        return "Boolean";
    return gqlScalar;
};

// SDL for one <Scalar>_comparison_exp input, exposing only the operators legal
// for that scalar kind (from OPERATORS_BY_TYPE), typed as the name it goes by.
export const comparisonExpSDL = (scalarType, scalarName = GRAPHQL_SCALAR[scalarType]) => {
    const fields = OPERATORS_BY_TYPE[scalarType]
        .map(op => `    ${op}: ${argTypeForOperator(op, scalarName)}`)
        .join("\n");
    return `input ${comparisonExpName(scalarType, scalarName)} {\n${fields}\n}`;
};
