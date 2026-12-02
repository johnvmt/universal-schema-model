import { GraphQLScalarType, Kind } from "graphql";

// A list of text, for a text[] column. Read as the list it is, and written as one: a list of
// strings, or a lone string for a list of one, so `{_contains: "help"}` and `{_contains: ["help"]}`
// ask the same thing.

const toList = (value) => {
    const list = Array.isArray(value) ? value : [value];

    for(const entry of list)
        if(typeof entry !== "string")
            throw new TypeError(`StringList holds text, not ${JSON.stringify(entry)}`);

    return list;
};

export default new GraphQLScalarType({
    name: "StringList",
    description: "A list of text",
    serialize: (value) => value === null || value === undefined ? value : toList(value),
    parseValue: (value) => toList(value),
    parseLiteral: (ast) => {
        if(ast.kind === Kind.STRING)
            return [ast.value];

        if(ast.kind === Kind.LIST)
            return ast.values.map(entry => {
                if(entry.kind !== Kind.STRING)
                    throw new TypeError("StringList holds text");

                return entry.value;
            });

        throw new TypeError("StringList is a list of text");
    }
});
