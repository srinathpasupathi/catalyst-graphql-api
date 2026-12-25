'use strict';
const { GraphQLError } = require('graphql');

// An error that the caller may see. Everything else is hidden by formatError.
class AppError extends GraphQLError {
  constructor(code, message) {
    super(message, { extensions: { code } });
  }
}
const badInput = (message) => new AppError('BAD_USER_INPUT', message);

// Three kinds of errors arrive here: ours, the ones that GraphQL finds in the query or its variables,
// and failures inside a resolver. Only the last kind can hold internal details. It always has a path.
// A variable that is null where an argument must have a value has a path too, but no resolver ran yet.
const isSafe = (err) => !(err instanceof GraphQLError) || !err.originalError || !err.path || err.originalError instanceof AppError
  || (err.originalError instanceof GraphQLError && err.message.startsWith('Argument "'));

function formatError(err) {
  if (!(err instanceof GraphQLError)) return { message: err.message }; // For example "Missing query".
  return isSafe(err) ? err.toJSON() : { message: 'Something went wrong', path: err.path, extensions: { code: 'INTERNAL' } };
}

// SDK errors are often plain objects. GraphQL wraps those, and puts the whole object into its own message.
// So log chosen fields of what was thrown, never the wrapper.
function describe(err) {
  const thrown = err?.originalError?.thrownValue ?? err?.originalError ?? err;
  return { code: thrown?.code, status: thrown?.statusCode, message: thrown?.message };
}

module.exports = { AppError, badInput, describe, formatError, isSafe };
