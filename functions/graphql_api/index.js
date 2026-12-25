'use strict';
// HTTP: access key, body, limits, answers. graphql-http does the GraphQL over HTTP protocol.
const { createHash, timingSafeEqual } = require('node:crypto');
const { execute, NoSchemaIntrospectionCustomRule, parse, validate } = require('graphql');
const { createHandler } = require('graphql-http');
const { describe, formatError, isSafe } = require('./errors');
const { costRule, depthRule, MAX_TOKENS } = require('./limits');
const { createContext, rootValue, schema } = require('./schema');
const { openStore } = require('./store');

const MAX_BODY_BYTES = 16 * 1024;
// Off unless you turn it on. Only the exact word "on" does that.
const introspection = () => process.env.GRAPHQL_INTROSPECTION === 'on';

const graphql = createHandler({
  schema,
  rootValue,
  parse: (text) => parse(text, { maxLexicalTokens: MAX_TOKENS }),
  validationRules: (req, args, rules) => [
    depthRule, costRule(args.variableValues), ...rules, ...(introspection() ? [] : [NoSchemaIntrospectionCustomRule]),
  ],
  // Without hideSuggestions, "Did you mean ..." in an error tells the names that introspection hides.
  validate: (schemaToUse, document, rules) => validate(schemaToUse, document, rules, { maxErrors: 5, hideSuggestions: !introspection() }),
  execute: (args) => execute({ ...args, hideSuggestions: !introspection() }),
  // Opening the store reads nothing yet. The checks above come before the first query.
  context: async (req) => createContext(await openStore(req.raw)),
  onOperation(req, args, { data, errors = [] }) {
    // Many fields can fail with one and the same error. Log it once.
    const hidden = new Map(errors.filter((err) => !isSafe(err)).map((err) => [err.originalError.thrownValue ?? err.originalError, err]));
    for (const err of hidden.values()) console.error('graphql_api failed', JSON.stringify({ path: err.path?.join('.'), ...describe(err) }));
    // Nothing worked, because Data Store was busy: answer 429, so that clients and proxies know it too.
    const nothing = !data || Object.values(data).every((value) => value === null);
    if (nothing && errors.some((err) => err.extensions?.code === 'BUSY')) req.context.status = 429;
  },
  formatError,
});

module.exports = async (req, res) => {
  try {
    if (!hasKey(req)) return refuse(res, 401, 'UNAUTHORIZED', 'Send a valid x-api-key header');
    if (!['/', '/graphql'].includes(req.url.split('?')[0])) return refuse(res, 404, 'NO_ROUTE', 'Send queries to the address of the function');
    // POST only. With GET, the query would be in the address, and addresses end up in logs.
    if (req.method !== 'POST') return refuse(res, 405, 'POST_ONLY', 'Send queries with POST', { Allow: 'POST' });
    const text = await readBody(req);
    if (text === null) return refuse(res, 413, 'TOO_LARGE', 'The body can have 16 KB at most');

    const context = { status: null };
    const [body, init] = await graphql({ method: req.method, url: req.url, headers: req.headers, body: text, raw: req, context });
    res.writeHead(context.status ?? init.status, { 'Cache-Control': 'no-store', ...init.headers });
    res.end(body);
  } catch (err) {
    console.error('graphql_api failed', JSON.stringify(describe(err)));
    refuse(res, 500, 'INTERNAL', 'Something went wrong');
  }
};

function hasKey(req) {
  const digest = (value) => createHash('sha256').update(String(value)).digest();
  const expected = process.env.GRAPHQL_ACCESS_KEY;
  // Without a real key the API stays closed.
  if (!expected || expected.length < 32) throw new Error('Set GRAPHQL_ACCESS_KEY to at least 32 characters');
  return timingSafeEqual(digest(req.headers['x-api-key']), digest(expected));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString('utf8');
}

function refuse(res, status, code, message, headers) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify({ errors: [{ message, extensions: { code } }] }));
}
