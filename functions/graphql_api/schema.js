'use strict';
// The schema, and one plain object per type whose methods are the resolvers.
const DataLoader = require('dataloader');
const { buildSchema } = require('graphql');
const { AppError } = require('./errors');
const { readId, readPage, readRequestKey, readText, readYear, toCursor } = require('./input');

const schema = buildSchema(`
  type Query {
    "Newest first."
    authors(first: Int! = 20, after: String): AuthorConnection!
    author(id: ID!): Author
    "Newest first."
    books(first: Int! = 20, after: String): BookConnection!
    book(id: ID!): Book
  }

  type Mutation {
    addAuthor(input: AddAuthorInput!): AddAuthorPayload
    addBook(input: AddBookInput!): AddBookPayload
  }

  type Author {
    id: ID!
    name: String!
    "Newest first."
    books(first: Int! = 10, after: String): BookConnection!
  }

  type Book {
    id: ID!
    title: String!
    publishedYear: Int
    author: Author!
  }

  type AuthorConnection { nodes: [Author!]! edges: [AuthorEdge!]! pageInfo: PageInfo! }
  type AuthorEdge { cursor: String! node: Author! }
  type BookConnection { nodes: [Book!]! edges: [BookEdge!]! pageInfo: PageInfo! }
  type BookEdge { cursor: String! node: Book! }
  type PageInfo { hasNextPage: Boolean! endCursor: String }

  input AddAuthorInput {
    "A new random value, such as a UUID, for each author. Send the same one again when you repeat a request."
    requestKey: String!
    name: String!
  }
  input AddBookInput {
    "A new random value, such as a UUID, for each book. Send the same one again when you repeat a request."
    requestKey: String!
    authorId: ID!
    title: String!
    publishedYear: Int
  }
  "replayed is true if this requestKey was used before. Then nothing new was written."
  type AddAuthorPayload { author: Author! replayed: Boolean! }
  type AddBookPayload { book: Book! replayed: Boolean! }
`);

// One set of loaders per request. A loader collects all the IDs that resolvers ask for at the same
// moment and reads them with one query. Never share it between requests: it also remembers rows.
function createContext(store) {
  return {
    store,
    author: new DataLoader(inOrder((ids) => store.authorsByIds(ids)), { maxBatchSize: 100 }),
    book: new DataLoader(inOrder((ids) => store.booksByIds(ids)), { maxBatchSize: 100 }),
    booksOf: new DataLoader(loadBooksOf(store), { cacheKeyFn: ({ authorId, first, after }) => `${authorId}/${first}/${after}` }),
  };
}

// A loader needs one answer per ID, in the order of the IDs. The database promises neither.
const inOrder = (read) => async (ids) => {
  const found = new Map((await read(ids)).map((row) => [row.id, row]));
  return ids.map((id) => found.get(id) ?? null);
};

// Lists with the same "first" and "after" share a query.
const loadBooksOf = (store) => async (keys) => {
  const groups = Map.groupBy(keys, ({ first, after }) => `${first}/${after}`);
  const answers = new Map();
  for (const group of groups.values()) {
    const { first, after } = group[0];
    const books = await store.booksByAuthors(group.map((key) => key.authorId), { limit: first + 1, after });
    for (const key of group) answers.set(key, books.get(key.authorId));
  }
  return keys.map((key) => answers.get(key));
};

const rootValue = {
  async authors(args, { store }) {
    const page = readPage(args);
    return toConnection(await store.listAuthors({ limit: page.first + 1, after: page.after }), page.first, toAuthor);
  },
  async books(args, { store }) {
    const page = readPage(args);
    return toConnection(await store.listBooks({ limit: page.first + 1, after: page.after }), page.first, toBook);
  },
  async author({ id }, context) {
    const row = await context.author.load(readId(id));
    return row && toAuthor(row);
  },
  async book({ id }, context) {
    const row = await context.book.load(readId(id));
    return row && toBook(row);
  },
  async addAuthor({ input }, { store }) {
    const { row, replayed } = await store.addAuthor(readRequestKey(input.requestKey), { name: readText(input.name, 'name', 200) });
    return { author: toAuthor(row), replayed };
  },
  async addBook({ input }, context) {
    const requestKey = readRequestKey(input.requestKey);
    const values = { authorId: readId(input.authorId, 'authorId'), title: readText(input.title, 'title', 200), publishedYear: readYear(input.publishedYear) };
    if (!await context.author.load(values.authorId)) throw new AppError('NOT_FOUND', 'No such author');
    const { row, replayed } = await context.store.addBook(requestKey, values);
    return { book: toBook(row), replayed };
  },
};

const toAuthor = (row) => ({
  id: row.id,
  name: row.name,
  async books(args, context) {
    const { first, after } = readPage(args);
    return toConnection(await context.booksOf.load({ authorId: row.id, first, after }), first, toBook);
  },
});

const toBook = (row) => ({
  id: row.id,
  title: row.title,
  publishedYear: row.publishedYear,
  async author(args, context) {
    const author = await context.author.load(row.authorId);
    if (!author) throw new Error(`Book ${row.id} has no author`);
    return toAuthor(author);
  },
});

// The store reads one row more than asked for. That row only tells whether there is a next page.
function toConnection(rows, first, toNode) {
  const page = rows.slice(0, first);
  const nodes = page.map(toNode);
  return {
    nodes,
    edges: page.map((row, i) => ({ cursor: toCursor(row.sortNo), node: nodes[i] })),
    pageInfo: { hasNextPage: rows.length > first, endCursor: page.length ? toCursor(page.at(-1).sortNo) : null },
  };
}

module.exports = { createContext, rootValue, schema };
