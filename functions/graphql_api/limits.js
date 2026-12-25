'use strict';
// Validation rules: they refuse a query before anything is read from the database.
const { getNamedType, isCompositeType, isLeafType, GraphQLError, Kind } = require('graphql');

const MAX_TOKENS = 1000; // Words and signs in the query text.
const MAX_DEPTH = 10; // Fields inside fields.
const MAX_COST = 1000; // Roughly the number of objects in the answer.
const LIST_COST = 5; // A list costs this much on top, because it needs a query of its own.
const MUTATION_COST = 50; // So at most 20 writes in one request.

const tooMuch = (code, message, nodes) => new GraphQLError(message, { nodes, extensions: { code } });

function depthRule(context) {
  return eachOperation(context, (operation) => {
    const depth = walk(context, (field, parent, inside) => 1 + inside)(operation, Math.max);
    if (depth > MAX_DEPTH) context.reportError(tooMuch('QUERY_TOO_DEEP', `The query is ${depth} levels deep. The limit is ${MAX_DEPTH}`, operation));
  });
}

const costRule = (variables) => (context) => eachOperation(context, (operation) => {
  const schema = context.getSchema();
  const cost = walk(context, (field, parent, inside) => {
    const definition = parent?.getFields?.()[field.name.value];
    if (!definition) return 0; // Another rule reports the unknown field.
    if (parent === schema.getMutationType()) return MUTATION_COST + inside;
    const type = getNamedType(definition.type);
    if (isLeafType(type)) return 0;
    if (type.name.endsWith('Connection')) return LIST_COST + readFirst(field, definition, operation, variables) * (1 + inside);
    // nodes, edges, node and pageInfo belong to the list, which has counted them already.
    if (/(Connection|Edge)$/.test(parent.name)) return inside;
    return 1 + inside;
  })(operation, (a, b) => a + b);
  if (cost > MAX_COST) {
    context.reportError(tooMuch('QUERY_TOO_COSTLY', `The query costs ${cost}. The limit is ${MAX_COST}. Ask for fewer items or fewer nested lists`, operation));
  }
});

// Goes through a selection once. Each fragment is counted once and remembered, so fragments
// that use each other many times cannot make this slow.
function walk(context, visitField) {
  const fragments = new Map();
  return function start(operation, combine) {
    const root = context.getSchema().getRootType(operation.operation);
    const into = (selectionSet, parent) => (selectionSet?.selections ?? []).reduce((total, node) => combine(total, value(node, parent)), 0);
    function value(node, parent) {
      if (node.kind === Kind.INLINE_FRAGMENT) return into(node.selectionSet, typeOf(node.typeCondition) ?? parent);
      if (node.kind === Kind.FRAGMENT_SPREAD) {
        const name = node.name.value;
        if (!fragments.has(name)) {
          fragments.set(name, 0); // A fragment inside itself ends here. Another rule reports it.
          const fragment = context.getFragment(name);
          if (fragment) fragments.set(name, into(fragment.selectionSet, typeOf(fragment.typeCondition)));
        }
        return fragments.get(name);
      }
      if (node.name.value.startsWith('__')) return 0; // __typename is free, and introspection has rules of its own.
      const definition = parent?.getFields?.()[node.name.value];
      return visitField(node, parent, into(node.selectionSet, definition && getNamedType(definition.type)));
    }
    const typeOf = (condition) => {
      const type = condition && context.getSchema().getType(condition.name.value);
      return isCompositeType(type) ? type : undefined;
    };
    return into(operation.selectionSet, root);
  };
}

const eachOperation = (context, check) => ({ OperationDefinition: (operation) => { check(operation); } });

// The number in "first": written in the query, in a variable, or the default. The resolver checks its range.
function readFirst(field, definition, operation, variables) {
  const fallback = Number(definition.args.find((arg) => arg.name === 'first').default.literal.value);
  const node = field.arguments?.find((arg) => arg.name.value === 'first')?.value;
  if (!node) return fallback;
  if (node.kind === Kind.INT) return Math.max(Number(node.value), 0);
  if (node.kind !== Kind.VARIABLE) return 0;
  const name = node.name.value;
  const sent = variables?.[name];
  if (typeof sent === 'number') return Math.max(sent, 0);
  const own = operation.variableDefinitions?.find((v) => v.variable.name.value === name)?.defaultValue;
  return own?.kind === Kind.INT ? Math.max(Number(own.value), 0) : fallback;
}

module.exports = { MAX_COST, MAX_DEPTH, MAX_TOKENS, costRule, depthRule };
