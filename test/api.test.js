'use strict';
// Calls the function over HTTP, with the real Catalyst SDK, the real graphql package and a fake Data Store.
const { after, before, beforeEach, mock, test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const { getIntrospectionQuery } = require('../functions/graphql_api/node_modules/graphql');
const { auditServer } = require('../functions/graphql_api/node_modules/graphql-http');
const { catalystHeaders, startFake } = require('./fake-datastore');

const KEY = 'test-key-0123456789-0123456789-01';
const uuid = () => crypto.randomUUID();
let fake;
let server;
let url;
let log;

before(async () => {
  fake = await startFake(); // First, because the SDK reads the address when it loads.
  const handler = require('../functions/graphql_api');
  server = http.createServer((req, res) => handler(Object.assign(req, { headers: { ...req.headers, ...catalystHeaders } }), res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => { fake.stop(); server.closeAllConnections(); server.close(); });
beforeEach(() => {
  process.env.GRAPHQL_ACCESS_KEY = KEY;
  delete process.env.GRAPHQL_INTROSPECTION;
  fake.clear();
  mock.restoreAll();
  log = [];
  mock.method(console, 'error', (...parts) => { log.push(parts.join(' ')); });
});

async function send(body, { method = 'POST', headers = { 'x-api-key': KEY }, path = '/' } = {}) {
  const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'object' ? JSON.stringify(body) : body });
  return { status: res.status, ...JSON.parse(await res.text()) };
}
const gql = (query, variables) => send({ query, variables });
const codes = (answer) => answer.errors?.map((err) => err.extensions?.code);

// Rows that exist already. The higher the number, the newer the row.
let sortNo;
function fill(authors, booksEach) {
  sortNo = 1_000_000;
  return Array.from({ length: authors }, (_, a) => {
    const author = fake.insert('Authors', { name: `Author ${a}`, request_key: uuid(), sort_no: sortNo++ });
    const count = Array.isArray(booksEach) ? booksEach[a] : booksEach;
    for (let b = 0; b < count; b++) fake.insert('Books', { author_id: author.ROWID, title: `Book ${a}-${b}`, published_year: 2000, request_key: uuid(), sort_no: sortNo++ });
    return author;
  });
}
const ADD_AUTHOR = 'mutation ($input: AddAuthorInput!) { addAuthor(input: $input) { replayed author { id name } } }';
const ADD_BOOK = 'mutation ($input: AddBookInput!) { addBook(input: $input) { replayed book { id title publishedYear author { id name } } } }';

test('adds an author and a book, and reads both back', async () => {
  const { data: { addAuthor } } = await gql(ADD_AUTHOR, { input: { requestKey: uuid(), name: " Flann O'Brien " } });
  assert.deepEqual([addAuthor.replayed, addAuthor.author.name], [false, "Flann O'Brien"]);
  const authorId = addAuthor.author.id;
  const { data: { addBook } } = await gql(ADD_BOOK, { input: { requestKey: uuid(), authorId, title: 'The Third Policeman', publishedYear: 1967 } });
  assert.deepEqual(addBook, { replayed: false, book: { id: addBook.book.id, title: 'The Third Policeman', publishedYear: 1967, author: { id: authorId, name: "Flann O'Brien" } } });
  await gql(ADD_BOOK, { input: { requestKey: uuid(), authorId, title: 'No year' } });
  const { data } = await gql('query ($a: ID!, $b: ID!) { author(id: $a) { books { nodes { title publishedYear } } } book(id: $b) { title } none: book(id: 1) { title } }', { a: authorId, b: addBook.book.id });
  assert.deepEqual(data, {
    author: { books: { nodes: [{ title: 'No year', publishedYear: null }, { title: 'The Third Policeman', publishedYear: 1967 }] } }, // Newest first.
    book: { title: 'The Third Policeman' }, none: null,
  });
});

test('no N+1: 20 authors with 10 books each and their authors take 3 queries', async () => {
  fill(20, 12);
  const { data } = await gql('{ authors(first: 20) { nodes { name books(first: 10) { nodes { title author { name } } pageInfo { hasNextPage } } } } }');
  assert.equal(data.authors.nodes.length, 20);
  for (const { name, books } of data.authors.nodes) {
    assert.equal(books.nodes.length, 10);
    assert.ok(books.nodes.every((book) => book.author.name === name && book.title.startsWith(`Book ${name.split(' ')[1]}-`)));
    assert.equal(books.pageInfo.hasNextPage, true);
  }
  // The authors, their books, and the authors of the books in one IN query.
  assert.equal(fake.queries.length, 3);
});

test('books of many authors stay complete when a query is full at 300 rows', async () => {
  fill(8, [3, 700, 0, 5, 298, 299, 1, 0]);
  const { data } = await gql('{ authors { nodes { name books(first: 4) { nodes { title } pageInfo { hasNextPage } } } } }');
  const seen = Object.fromEntries(data.authors.nodes.map(({ name, books }) => [name, [books.nodes.map((b) => b.title), books.pageInfo.hasNextPage]]));
  const newest = (a, count) => Array.from({ length: Math.min(count, 4) }, (_, i) => `Book ${a}-${count - 1 - i}`);
  [3, 700, 0, 5, 298, 299, 1, 0].forEach((count, a) => assert.deepEqual(seen[`Author ${a}`], [newest(a, count), count > 4], `Author ${a}`));
  assert.ok(fake.queries.length <= 6, fake.queries.length);
  // Row 300 is the second book of the third author: that author is in the answer, but not complete.
  fake.clear();
  fill(4, 149);
  const again = await gql('{ authors { nodes { books(first: 4) { nodes { id } } } } }');
  assert.deepEqual(again.data.authors.nodes.map((author) => author.books.nodes.length), [4, 4, 4, 4]);
});

test('pages show every row once, also when rows are added in between', async () => {
  const [author] = fill(1, 7);
  const query = 'query ($id: ID!, $after: String) { author(id: $id) { books(first: 3, after: $after) { edges { cursor node { title } } pageInfo { hasNextPage endCursor } } } }';
  const seen = [];
  let after = null;
  for (let more = true; more;) {
    const { data: { author: { books } } } = await gql(query, { id: author.ROWID, after });
    seen.push(...books.edges.map((edge) => edge.node.title));
    assert.equal(books.pageInfo.endCursor, books.edges.at(-1).cursor);
    ({ hasNextPage: more, endCursor: after } = books.pageInfo);
    fake.insert('Books', { author_id: author.ROWID, title: 'New', request_key: uuid(), sort_no: sortNo++ });
  }
  assert.deepEqual(seen, [6, 5, 4, 3, 2, 1, 0].map((n) => `Book 0-${n}`));
  const top = await gql('{ books(first: 50) { nodes { title } pageInfo { hasNextPage } } }');
  assert.deepEqual([top.data.books.nodes.length, top.data.books.pageInfo.hasNextPage], [10, false]);
  assert.deepEqual((await gql('{ authors(after: "djE6MQ") { nodes { id } edges { cursor } pageInfo { hasNextPage endCursor } } }')).data.authors,
    { nodes: [], edges: [], pageInfo: { hasNextPage: false, endCursor: null } });
});

test('the same requestKey writes once, also when 20 requests arrive together', async () => {
  const [author] = fill(1, 0);
  const requestKey = uuid();
  const input = { requestKey, authorId: author.ROWID, title: 'Once', publishedYear: 2001 };
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => gql(ADD_BOOK, { input: { ...input, requestKey: i % 2 ? requestKey : requestKey.toUpperCase() } })));
  assert.equal(fake.Books.length, 1);
  assert.equal(new Set(answers.map((a) => a.data.addBook.book.id)).size, 1);
  assert.equal(answers.filter((a) => !a.data.addBook.replayed).length, 1);
  // The same key for something else is an error, not a wrong answer.
  for (const change of [{ title: 'Other' }, { publishedYear: 2002 }, { publishedYear: undefined }]) {
    assert.deepEqual(codes(await gql(ADD_BOOK, { input: { ...input, ...change } })), ['REQUEST_KEY_REUSED']);
  }
  assert.equal(fake.Books.length, 1);
});

test('a repeated request matches, whatever the text is', async () => {
  for (const [name, stored = name] of [["'); DROP TABLE Authors; -- \" \\ <b>"], ['\u{1F600} \u65E5\u672C'], ['a\n\tb'], ['Null'], ['half \ud83d', 'half \ufffd']]) {
    const input = { requestKey: uuid(), name };
    const answers = [await gql(ADD_AUTHOR, { input }), await gql(ADD_AUTHOR, { input })];
    assert.deepEqual(answers.map(({ data: { addAuthor: { replayed, author } } }) => [replayed, author.name]), [[false, stored], [true, stored]]);
  }
});

test('an insert whose answer got lost is not written twice', async () => {
  fake.dropAnswer = true;
  const { data } = await gql(ADD_AUTHOR, { input: { requestKey: uuid(), name: 'Ada' } });
  assert.equal(data.addAuthor.author.name, 'Ada');
  assert.equal(fake.Authors.length, 1);
});

test('two rows with the same sort number: the second one gets another', async () => {
  const nodeCrypto = require('node:crypto');
  mock.method(Date, 'now', () => 1_800_000_000_000);
  const numbers = [5, 5, 6];
  mock.method(nodeCrypto, 'randomInt', () => numbers.shift());
  // store.js took randomInt when it loaded, so load a fresh copy that sees the mock.
  const path = require.resolve('../functions/graphql_api/store');
  const kept = require.cache[path];
  delete require.cache[path];
  const { openStore } = require(path);
  require.cache[path] = kept;
  const store = await openStore({ headers: catalystHeaders });
  await store.addAuthor(uuid(), { name: 'A' });
  assert.equal((await store.addAuthor(uuid(), { name: 'B' })).replayed, false);
  assert.deepEqual(fake.Authors.map((a) => a.sort_no), ['1800000000000005', '1800000000000006']);
});

test('queries that are too deep, too costly or too long are refused before anything is read', async () => {
  fill(2, 2);
  const deep = (n) => (n ? `author { books(first: 1) { nodes { ${deep(n - 1)} } } }` : 'id');
  const refused = {
    QUERY_TOO_DEEP: [
      `{ book(id: 1) { ${deep(3)} } }`,
      `{ book(id: 1) { ...F } } fragment F on Book { ${deep(3)} }`,
      `query A { book(id: 1) { id } } query B { book(id: 1) { ${deep(3)} } }`,
    ],
    QUERY_TOO_COSTLY: [
      '{ authors(first: 50) { nodes { books(first: 50) { nodes { id } } } } }',
      '{ authors(first: 2000) { nodes { id } } }',
      '{ authors(first: 50) { edges { node { ... on Author { ...F } } } } } fragment F on Author { books(first: 50) { nodes { id } } }',
      `{ ${Array.from({ length: 50 }, (_, i) => `a${i}: authors { nodes { id } }`).join(' ')} }`,
      `mutation { ${Array.from({ length: 21 }, (_, i) => `a${i}: addAuthor(input: { requestKey: "k", name: "n" }) { replayed }`).join(' ')} }`,
    ],
  };
  for (const [code, queries] of Object.entries(refused)) {
    for (const query of queries) {
      const answer = await gql(query);
      assert.ok(codes(answer)?.includes(code), `${query.slice(0, 80)} ${JSON.stringify(answer).slice(0, 200)}`);
      assert.equal(answer.data, undefined);
    }
  }
  // The number can also come from a variable, or from the default of a variable.
  const nested = (declare) => `query (${declare}) { authors(first: $n) { nodes { books(first: 50) { nodes { id } } } } }`;
  assert.ok(codes(await gql(nested('$n: Int!'), { n: 50 })).includes('QUERY_TOO_COSTLY'));
  assert.ok(codes(await gql(nested('$n: Int! = 50'))).includes('QUERY_TOO_COSTLY'));
  assert.equal((await gql(nested('$n: Int! = 50'), { n: 1 })).errors, undefined);
  // 5 + 38 x (1 author + a list of 5 + 10 x (1 book + 1 author)) is 993, and 39 authors make 1019.
  const example = (n) => `{ authors(first: ${n}) { nodes { name books(first: 10) { nodes { title author { name } } } } } }`;
  assert.equal((await gql(example(38))).errors, undefined);
  assert.match((await gql(example(39))).errors[0].message, /costs 1019\. The limit is 1000/);
  fake.queries = [];

  assert.match((await gql(`{ ${'__typename '.repeat(1001)} }`)).errors[0].message, /more than 1000/);
  assert.match((await gql('{ book(id: 1) { ...A } } fragment A on Book { ...B } fragment B on Book { ...A }')).errors[0].message, /Cannot spread fragment/);
  // Each fragment uses the next one twice: 2 to the power of 60 fields, if somebody counted them one by one.
  const bomb = Array.from({ length: 60 }, (_, i) => `fragment F${i} on Book { author { id } ${i < 59 ? `...F${i + 1} ...F${i + 1}` : 'id'} }`).join(' ');
  const started = Date.now();
  assert.ok((await gql(`{ book(id: 1) { ...F0 } } ${bomb}`)).errors);
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(fake.queries, []);
});

test('wrong values are refused before anything is read or written', async () => {
  const good = { requestKey: uuid(), name: 'Ada' };
  for (const change of [{ requestKey: 'short' }, { requestKey: "x' OR request_key != '" }, { name: ' ' }, { name: 'null' }, { name: 'x'.repeat(201) }]) {
    assert.deepEqual(codes(await gql(ADD_AUTHOR, { input: { ...good, ...change } })), ['BAD_USER_INPUT'], JSON.stringify(change));
  }
  for (const change of [{ authorId: '1) OR (1=1' }, { authorId: '9223372036854775808' }, { title: '' }, { publishedYear: 0 }]) {
    assert.deepEqual(codes(await gql(ADD_BOOK, { input: { requestKey: uuid(), authorId: '1', title: 'T', ...change } })), ['BAD_USER_INPUT'], JSON.stringify(change));
  }
  for (const query of ['{ authors(first: 0) { nodes { id } } }', '{ authors(first: 51) { nodes { id } } }', '{ books(first: -1) { nodes { id } } }',
    '{ books(after: "x") { nodes { id } } }', '{ book(id: "abc") { id } }']) assert.deepEqual(codes(await gql(query)), ['BAD_USER_INPUT'], query);
  // A mistake in the variables is the caller's: say what is wrong, and keep the values out of the log.
  for (const [input, message] of [[{ ...good, admin: true }, /unknown field "admin"/], [{ name: 'Ada' }, /requestKey/], [undefined, /non-null/]]) {
    const { data, errors } = await gql(ADD_AUTHOR, { input });
    assert.equal(data, undefined);
    assert.match(errors[0].message, message);
  }
  assert.match((await gql('query ($n: Int = 5) { authors(first: $n) { nodes { id } } }', { n: null })).errors[0].message, /not to be null/);
  assert.deepEqual(log, []);
  assert.deepEqual([fake.queries, fake.Authors, fake.Books], [[], [], []]);
  assert.deepEqual(codes(await gql(ADD_BOOK, { input: { requestKey: uuid(), authorId: '1', title: 'T' } })), ['NOT_FOUND']);
});

test('introspection is off, and errors do not give the names away', async () => {
  for (const query of [getIntrospectionQuery(), '{ __schema { types { name } } }', '{ __type(name: "Book") { name } }']) {
    const answer = await gql(query);
    assert.match(answer.errors[0].message, /introspection/i);
    assert.equal(answer.data, undefined);
  }
  assert.doesNotMatch(JSON.stringify(await gql('{ book(id: 1) { titl } }')), /Did you mean|title"/);
  assert.doesNotMatch(JSON.stringify(await gql(ADD_AUTHOR, { input: { requestKey: uuid(), nam: 'x' } })), /Did you mean/);
  assert.equal((await gql('{ __typename }')).data.__typename, 'Query');
  for (const value of ['true', '1', 'ON']) {
    process.env.GRAPHQL_INTROSPECTION = value;
    assert.ok((await gql('{ __schema { types { name } } }')).errors, value);
  }
  process.env.GRAPHQL_INTROSPECTION = 'on';
  assert.ok((await gql(getIntrospectionQuery())).data.__schema.types.length > 10);
});

test('failures in Data Store show nothing internal, and the log has chosen fields only', async () => {
  fake.refuse = Object.assign(new Error('secret detail in Authors'), { status: 500, code: 'INTERNAL_SERVER_ERROR' });
  const answer = await gql('{ authors { nodes { id } } books { nodes { id } } }');
  assert.deepEqual(codes(answer), ['INTERNAL']);
  assert.doesNotMatch(JSON.stringify(answer), /secret|Data ?Store|SELECT|\.js/);
  assert.equal(log.length, 1);
  assert.deepEqual(JSON.parse(log[0].slice('graphql_api failed '.length)), { path: 'authors', code: 'INTERNAL_SERVER_ERROR', status: 500, message: 'secret detail in Authors' });
});

test('one broken row does not hide the rest, and is logged once', async () => {
  fake.insert('Books', { author_id: '77', title: 'Orphan', request_key: uuid(), sort_no: 1 });
  const answer = await gql('{ book(id: "9007199254740993") { id } authors { nodes { id } } books { nodes { title author { name } } } }');
  assert.deepEqual(codes(answer), ['INTERNAL']);
  assert.match(log.join(), /has no author/);
});

test('when Data Store is busy the answer is a 429 with the code BUSY', async () => {
  fake.refuse = Object.assign(new Error('Concurrency limit reached'), { status: 429, code: 'TOO_MANY_REQUESTS' });
  for (const answer of [await gql('{ authors { nodes { id } } }'), await gql(ADD_AUTHOR, { input: { requestKey: uuid(), name: 'Ada' } })]) {
    assert.deepEqual([answer.status, codes(answer)], [429, ['BUSY']]);
  }
  assert.deepEqual(log, []);
});

test('one request makes at most 4 Data Store calls together', async () => {
  fill(1, 1);
  const { data } = await gql(`{ ${Array.from({ length: 30 }, (_, i) => `a${i}: authors(first: 1) { nodes { id } }`).join(' ')} }`);
  assert.equal(Object.keys(data).length, 30);
  assert.equal(fake.mostAtOnce, 4);
});

test('without the right key nothing works', async () => {
  for (const headers of [{}, { 'x-api-key': 'wrong' }, { 'x-api-key': `${KEY}x` }]) assert.equal((await send({ query: '{ __typename }' }, { headers })).status, 401);
  for (const key of [undefined, 'replace-me']) {
    if (key) process.env.GRAPHQL_ACCESS_KEY = key; else delete process.env.GRAPHQL_ACCESS_KEY;
    assert.equal((await send({ query: '{ __typename }' }, { headers: { 'x-api-key': String(key) } })).status, 500);
  }
});

test('wrong HTTP requests', async () => {
  assert.equal((await send(undefined, { method: 'GET', path: '/?query={__typename}' })).status, 405);
  assert.equal((await send({ query: '{ __typename }' }, { path: '/other' })).status, 404);
  assert.equal((await send({ query: '{ __typename }' }, { path: '/graphql' })).status, 200);
  assert.equal((await send({ query: `{ __typename } #${'x'.repeat(17000)}` })).status, 413);
  for (const body of ['not json', '[]', '{}', '{"query":5}', '{"query":"{ __typename }","variables":[]}']) assert.equal((await send(body)).status, 400, body);
  assert.match((await gql('{ broken')).errors[0].message, /Syntax Error/);
});

test('passes the mandatory checks of the GraphQL over HTTP audit', async () => {
  process.env.GRAPHQL_INTROSPECTION = 'on'; // One of the checks asks for __type.
  const results = await auditServer({ url: `${url}/`, fetchFn: (address, init = {}) => fetch(address, { ...init, headers: { ...init.headers, 'x-api-key': KEY } }) });
  const failed = results.filter((r) => r.status !== 'ok').map((r) => `${r.status} ${r.id} ${r.name}: ${r.reason}`);
  assert.ok(results.length > 40);
  assert.deepEqual(failed.filter((line) => line.startsWith('error')), []);
});

test('every Catalyst service class gets the app', () => {
  const source = readFileSync(require.resolve('../functions/graphql_api/store'), 'utf8');
  assert.deepEqual(source.match(/new Datastore\(.*?\)/g), ['new Datastore(app)']);
});
