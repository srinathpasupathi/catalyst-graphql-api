'use strict';
// A small in-memory stand-in for the Data Store REST API, so the tests run the real
// @zcatalyst packages. It copies the behaviour that store.js relies on. It is not proof
// of how the real service behaves.
const http = require('node:http');

const COLUMNS = {
  Authors: ['name', 'request_key', 'sort_no'],
  Books: ['author_id', 'title', 'published_year', 'request_key', 'sort_no'],
};
const UNIQUE = ['request_key', 'sort_no'];
const fail = (status, code) => Object.assign(new Error(code), { status, code });

async function startFake() {
  const fake = { queries: [], refuse: null, sameSortNo: 0, running: 0, mostAtOnce: 0 };
  let nextId = 9007199254740993n; // Longer than a JavaScript number can hold exactly.
  fake.clear = () => Object.assign(fake, { Authors: [], Books: [], queries: [], refuse: null, dropAnswer: false, mostAtOnce: 0 });
  fake.clear();

  fake.insert = (table, values) => {
    for (const [column, value] of Object.entries(values)) {
      if (!COLUMNS[table].includes(column)) throw fail(400, 'INVALID_INPUT');
      if (value === 'null') throw fail(403, 'MANDATORY_MISSING'); // The word is read as "no value".
      if (UNIQUE.includes(column) && fake[table].some((r) => r[column] === String(value))) throw fail(409, 'DUPLICATE_VALUE');
    }
    // Numbers become text. The new ROWID says nothing about the order of creation.
    const row = { ROWID: String(nextId), ...Object.fromEntries(COLUMNS[table].map((c) => [c, values[c] == null ? null : String(values[c])])) };
    nextId += nextId % 2n ? 1001n : -999n;
    fake[table].push(row);
    return { ...row };
  };

  function query(zcql) {
    fake.queries.push(zcql);
    const [, columns, table, where, order, start, count] =
      /^SELECT (.+?) FROM (Authors|Books)(?: WHERE (.+?))?(?: ORDER BY (.+?))? LIMIT (\d+),(\d+)$/.exec(zcql) || [];
    if (!columns || Number(count) > 300) throw fail(400, 'ZCQL QUERY ERROR');
    const tests = (where?.split(' AND ') ?? []).map((condition) => {
      let m;
      if ((m = /^sort_no < (\d+)$/.exec(condition))) return (r) => BigInt(r.sort_no) < BigInt(m[1]);
      if ((m = /^ROWID IN \(([\d,]+)\)$/.exec(condition))) return (r) => m[1].split(',').includes(r.ROWID);
      if ((m = /^author_id IN \(('\d+'(?:,'\d+')*)\)$/.exec(condition))) return (r) => m[1].split(',').includes(`'${r.author_id}'`);
      // = ignores upper and lower case.
      if ((m = /^request_key = '([^']*)'$/.exec(condition))) return (r) => r.request_key.toLowerCase() === m[1].toLowerCase();
      throw fail(400, 'ZCQL QUERY ERROR');
    });
    const sorts = (order?.split(', ') ?? []).map((part) => {
      const [column, direction] = part.split(' ');
      const value = (r) => (column === 'sort_no' ? BigInt(r[column]) : r[column]);
      return (a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0) * (direction === 'DESC' ? -1 : 1);
    });
    const skip = Math.max(Number(start) - 1, 0); // 0 and 1 both mean the first row.
    return fake[table].filter((row) => tests.every((ok) => ok(row)))
      .sort((a, b) => sorts.reduce((result, sort) => result || sort(a, b), 0))
      .slice(skip, skip + Number(count))
      .map((row) => ({ [table]: Object.fromEntries(columns.split(', ').map((c) => [c, row[c]])) }));
  }

  const server = http.createServer(async (req, res) => {
    fake.mostAtOnce = Math.max(fake.mostAtOnce, ++fake.running);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const path = new URL(req.url, 'http://local').pathname.replace(/^\/baas\/v1\/project\/\w+/, '');
    let status = 200;
    let data;
    try {
      if (req.headers.authorization !== 'Zoho-oauthtoken admin') throw fail(401, 'NO_ACCESS');
      if (fake.refuse) throw fake.refuse;
      const table = /^\/table\/(Authors|Books)\/row$/.exec(path)?.[1];
      if (path === '/query') data = query(body.query);
      else if (table && req.method === 'POST') data = body.map((values) => fake.insert(table, values));
      else throw fail(400, 'BAD_REQUEST');
    } catch (err) {
      if (!err.status) throw err;
      status = err.status;
      data = { error_code: err.code, message: err.message };
    }
    await new Promise((resolve) => setTimeout(resolve, 2)); // So that calls overlap.
    fake.running--;
    // The row is written, but the caller never hears about it.
    if (fake.dropAnswer && status === 200 && path !== '/query') { fake.dropAnswer = false; return req.socket.destroy(); }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: status === 200 ? 'success' : 'failure', data }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.X_ZOHO_CATALYST_CONSOLE_URL = `http://127.0.0.1:${server.address().port}`;
  fake.stop = () => { server.closeAllConnections(); server.close(); };
  return fake;
}

// What Catalyst adds to a request before the function sees it. The caller is not signed in.
const catalystHeaders = {
  'x-zc-projectid': '1',
  'x-zc-project-key': '1',
  'x-zc-environment': 'Development',
  'x-zc-project-domain': 'example.test',
  'x-zc-admin-cred-type': 'token',
  'x-zc-admin-cred-token': 'admin',
};

module.exports = { startFake, catalystHeaders };
