'use strict';
// The only file that talks to Catalyst.
const { randomInt } = require('node:crypto');
const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');
const { AppError } = require('./errors');

const AUTHORS = 'Authors';
const BOOKS = 'Books';
const AUTHOR_COLUMNS = 'ROWID, name, sort_no';
const BOOK_COLUMNS = 'ROWID, author_id, title, published_year, sort_no';
const QUERY_ROWS = 300; // A ZCQL query returns this many rows at most by default.
const IDS_PER_QUERY = 100;
const CALLS_AT_ONCE = 4; // Data Store can refuse calls when too many run together.

// Call this in every request: the SDK reads headers that Catalyst adds to the request.
async function openStore(req) {
  // Admin scope, because callers use our access key and have no Catalyst sign-in.
  const app = await zcAuth.init(req, { scope: 'admin' });
  // Always pass the app to the service class, so calls run with the scope you chose.
  const datastore = new Datastore(app);
  const inTurn = limitCalls(CALLS_AT_ONCE);

  // Each row is wrapped in the table name.
  const query = async (table, zcql) => (await inTurn(() => datastore.executeZCQLQuery(zcql))).map((row) => row[table]);

  const list = (table, columns, { limit, after }) =>
    query(table, `SELECT ${columns} FROM ${table}${after ? ` WHERE sort_no < ${number(after)}` : ''} ORDER BY sort_no DESC LIMIT 1,${number(limit)}`);

  const byIds = (table, columns, ids) =>
    query(table, `SELECT ${columns} FROM ${table} WHERE ROWID IN (${ids.map(number).join(',')}) LIMIT 1,${QUERY_ROWS}`);

  // The unique column request_key makes a repeated request safe. Two requests with one key can arrive
  // together: the insert decides, not a SELECT before it.
  async function insertOnce(table, columns, requestKey, values, toRow) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const row = await inTurn(() => datastore.table(table).insertRow({ ...values, request_key: requestKey, sort_no: newSortNo() }));
        return { row: toRow(row), replayed: false };
      } catch (err) {
        if (err?.code !== 'DUPLICATE_VALUE') throw err;
      }
      // Either this key was used before, or sort_no was taken by chance. The table tells which.
      const [earlier] = await query(table, `SELECT ${columns}, request_key FROM ${table} WHERE request_key = '${key(requestKey)}' LIMIT 1,1`);
      if (!earlier) continue;
      const same = Object.entries(values).every(([column, value]) => String(earlier[column] ?? '') === String(value ?? ''));
      if (!same) throw new AppError('REQUEST_KEY_REUSED', 'This requestKey was used before with other values');
      return { row: toRow(earlier), replayed: true };
    }
    throw new AppError('BUSY', 'Too many requests. Try again shortly');
  }

  const store = {
    listAuthors: async (page) => (await list(AUTHORS, AUTHOR_COLUMNS, page)).map(toAuthor),
    listBooks: async (page) => (await list(BOOKS, BOOK_COLUMNS, page)).map(toBook),
    authorsByIds: async (ids) => (await byIds(AUTHORS, AUTHOR_COLUMNS, ids)).map(toAuthor),
    booksByIds: async (ids) => (await byIds(BOOKS, BOOK_COLUMNS, ids)).map(toBook),
    addAuthor: (requestKey, { name }) => insertOnce(AUTHORS, AUTHOR_COLUMNS, requestKey, { name }, toAuthor),
    addBook: (requestKey, { authorId, title, publishedYear }) =>
      insertOnce(BOOKS, BOOK_COLUMNS, requestKey, { author_id: authorId, title, published_year: publishedYear }, toBook),

    // The newest books of many authors: a Map from author ID to at most "limit" books.
    // Usually this is one query. ZCQL cannot say "10 per author", so an author with very many books can
    // fill a whole answer. Then the authors that were not reached yet are asked for again, without the finished ones.
    async booksByAuthors(authorIds, { limit, after }) {
      const books = new Map(authorIds.map((id) => [id, []]));
      const open = [...books.keys()];
      while (open.length) {
        const ids = open.splice(0, IDS_PER_QUERY);
        const size = ids.length === 1 ? limit : QUERY_ROWS;
        const rows = (await query(BOOKS, `SELECT ${BOOK_COLUMNS} FROM ${BOOKS} WHERE author_id IN (${ids.map((id) => `'${number(id)}'`).join(',')})`
          + `${after ? ` AND sort_no < ${number(after)}` : ''} ORDER BY author_id ASC, sort_no DESC LIMIT 1,${size}`)).map(toBook);
        const groups = Map.groupBy(rows, (book) => book.authorId);
        for (const [id, group] of groups) books.set(id, group.slice(0, limit));
        if (rows.length < size) continue; // Nothing was left out.
        // The answer is full. Rows come sorted by author, so only the last author in it can be incomplete.
        const last = rows.at(-1).authorId;
        open.unshift(...ids.filter((id) => (id === last ? groups.get(id).length < limit : !groups.has(id))));
      }
      return books;
    },
  };
  return withBusy(store);
}

// ZCQL has no bound parameters. Only digits, and keys that input.js has checked, get into a query.
function number(value) {
  if (!/^\d+$/.test(value)) throw new Error('Expected digits');
  return value;
}
function key(value) {
  if (!/^[a-z0-9-]+$/.test(value)) throw new Error('Expected a request key');
  return value;
}

// Sorts by time and is unique. A ROWID is no replacement: its order is not the order of creation.
const newSortNo = () => Date.now() * 1000 + randomInt(1000);

// Numbers come back as text.
const toAuthor = (row) => ({ id: row.ROWID, name: row.name, sortNo: String(row.sort_no) });
const toBook = (row) => ({
  id: row.ROWID,
  authorId: String(row.author_id),
  title: row.title,
  publishedYear: row.published_year === null || row.published_year === undefined || row.published_year === '' ? null : Number(row.published_year),
  sortNo: String(row.sort_no),
});

// Data Store refused a call because too many ran at once. The caller can try again.
const withBusy = (store) => Object.fromEntries(Object.entries(store).map(([name, run]) => [name, async (...args) => {
  try {
    return await run(...args);
  } catch (err) {
    throw err?.statusCode === 429 ? new AppError('BUSY', 'Too many requests. Try again shortly') : err;
  }
}]));

// Runs at most "max" calls together. The others wait.
function limitCalls(max) {
  const waiting = [];
  let running = 0;
  return async (call) => {
    if (running >= max) await new Promise((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await call();
    } finally {
      const next = waiting.shift();
      if (next) next(); else running--;
    }
  };
}

module.exports = { openStore };
