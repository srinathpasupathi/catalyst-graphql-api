# GraphQL API on Catalyst by Zoho

A GraphQL API over two related database tables on [Catalyst by Zoho](https://catalyst.zoho.com/): one Advanced I/O function, Data Store, and the `graphql` package. It reads nested lists without N+1 queries, limits what one query may cost, and can repeat a write safely.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

```graphql
{
  authors(first: 20) {
    nodes { name books(first: 10) { nodes { title author { name } } } }
  }
}
```

One query per list and per author would make 1 + 20 + 200 = 221 database queries. Here it is three.

```text
client
  |  POST, x-api-key
  v
functions/graphql_api      Advanced I/O function, Node.js 24
  index.js                 access key, body size, HTTP answer
  limits.js                depth and cost of a query, checked before anything is read
  schema.js                types, resolvers, batching with DataLoader
  input.js                 lengths, ranges, cursors
  errors.js                what a caller may see
  store.js                 the only file that calls Catalyst
  v
Authors 1 --- n Books      two tables in Data Store
```

| Package | Version | Job |
|---|---|---|
| [`graphql`](https://www.npmjs.com/package/graphql) | 17.1.0 | Parses, checks and runs queries |
| [`graphql-http`](https://www.npmjs.com/package/graphql-http) | 1.23.3 | The [GraphQL over HTTP](https://graphql.github.io/graphql-over-http/draft/) protocol |
| [`dataloader`](https://www.npmjs.com/package/dataloader) | 2.2.3 | Collects IDs, so that one query answers many resolvers |

## Status

- **Run live on 25 December 2026** in the Development environment of a Catalyst project in the India data center: the deploy, both tables, 20 authors with 10 books each in 3 database queries, one author with 700 books, 20 equal writes at the same moment, the limits, the keys and the log. Numbers are in [RESULTS.md](RESULTS.md).
- **Tested locally** with 19 automated tests on Node.js 24. They call the function over HTTP, with the real `@zcatalyst` and `graphql` packages and a small fake of the Data Store API. They also drop the answer to an insert and make Data Store refuse calls.
- **GraphQL over HTTP:** the mandatory checks of the audit that comes with `graphql-http` pass, locally. For that test, introspection is on, because one check needs it.
- **Not tested:** the Production environment, tables with much more than 1,500 rows, and a live Data Store that is busy.

## Try the tests

You need Node.js 22 or later. No Catalyst account is needed for this part.

```bash
git clone https://github.com/srinathpasupathi/catalyst-graphql-api.git
cd catalyst-graphql-api
npm run setup
npm test
```

## Deploy it

The quickest way is to open the folder in a coding agent and paste the prompt from [PROMPT.md](PROMPT.md). To do it yourself, you need a Catalyst project and the CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

1. **Create the tables.** In the console, open **CloudScale > Data Store**.

   `Authors`:

   | Column | Type | Mandatory | Unique |
   |---|---|---|---|
   | `name` | Var Char, 255 | yes | no |
   | `request_key` | Var Char, 64 | yes | **yes** |
   | `sort_no` | BigInt | yes | **yes** |

   `Books`:

   | Column | Type | Mandatory | Unique |
   |---|---|---|---|
   | `author_id` | Var Char, 20 | yes | no |
   | `title` | Var Char, 255 | yes | no |
   | `published_year` | Int | no | no |
   | `request_key` | Var Char, 64 | yes | **yes** |
   | `sort_no` | BigInt | yes | **yes** |

   Set **Is Unique** now. It [cannot be changed later](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/).

2. **Close both tables for app users.** Open [Scopes & Permissions](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/scopes-and-permissions/) and clear every permission of **App User**. Only the function should reach them.

3. **Set the key.** Put a long random value into `GRAPHQL_ACCESS_KEY`, for example from `openssl rand -hex 32`. It needs at least 32 characters. Git ignores this copy.

   ```bash
   cp functions/graphql_api/catalyst-config.example.json functions/graphql_api/catalyst-config.json
   ```

4. **Install, link and deploy.** The packages are uploaded with the function, so install them first. The deploy prints the address of the function, which is `YOUR_FUNCTION_URL` below. The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

   ```bash
   npm run setup
   catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
   catalyst deploy --only functions:graphql_api
   ```

## Use it

```bash
URL=YOUR_FUNCTION_URL
KEY=YOUR_ACCESS_KEY

curl "$URL" -H "x-api-key: $KEY" -H 'content-type: application/json' -d '{
  "query": "mutation ($input: AddAuthorInput!) { addAuthor(input: $input) { replayed author { id } } }",
  "variables": { "input": { "requestKey": "0b8f3c1e-52f1-4c39-9d5e-6a2f0f5a7c11", "name": "Ursula K. Le Guin" } }
}'
# {"data":{"addAuthor":{"replayed":false,"author":{"id":"..."}}}}
# Send the same thing again: the same id, and "replayed":true

curl "$URL" -H "x-api-key: $KEY" -H 'content-type: application/json' \
  -d '{"query":"{ books(first: 5) { nodes { title author { name } } pageInfo { hasNextPage endCursor } } }"}'
```

The schema is at the top of [`schema.js`](functions/graphql_api/schema.js):

- **Queries:** `authors`, `author`, `books`, `book`, and `books` inside an author.
- **Mutations:** `addAuthor`, `addBook`.
- **Lists** have `nodes`, `edges` and `pageInfo`, take `first` (1 to 50) and `after`, and come newest first.

## How it works

### No N+1 queries

A resolver never calls the database for one row. It gives an ID to a loader. The loader waits until all resolvers of that level have asked, and then sends one query: `WHERE ROWID IN (...)`, with up to 100 IDs.

A list inside a list is harder, because ZCQL cannot say "10 books per author". The query sorts by author and then by age:

```sql
SELECT ... FROM Books WHERE author_id IN ('1','2','3') ORDER BY author_id ASC, sort_no DESC LIMIT 1,300
```

If 300 rows come back, some may be missing. Every author before the last one in the answer is complete. The others are asked for again, without the finished ones. So authors with a few books share one query, and an author with hundreds of books costs about one more.

The loaders live for one request only, because they remember rows.

### Pages that do not shift

Each row gets a `sort_no` when it is written: the time in microseconds, with a random end, in a unique column. The cursor holds the `sort_no` of the last row, and the next page asks for `sort_no < cursor`. A row that is added while somebody reads does not move the later pages. A `ROWID` would not work here, because its order is not the order of creation.

### Limits for one query

All of these are limits of this example, in `limits.js`, `input.js` and `index.js`. They are checked before the first database call.

| Limit | Value | Stops |
|---|---|---|
| Body | 16 KB | Large uploads |
| Words and signs in the query | 1000 | Queries that are slow to parse |
| Depth | 10 | `author { books { nodes { author { ...` |
| `first` | 50 | Large pages |
| Cost | 1000 | Large lists inside large lists |

The cost is close to the number of objects in the answer. An object costs 1. A list costs 5, plus `first` times one item with everything in it. A mutation costs 50. The query at the top costs 525:

```text
books   5 + 10 x (1 book + 1 author)   =  25
authors 5 + 20 x (1 author + 25)       = 525
```

Aliases count each time, and so do fragments. A request also makes at most 4 Data Store calls at once.

### Writes that can be repeated

Data Store has no transactions, and a client cannot know if a request that broke off was done. So every mutation needs a `requestKey`, a new random value for each new thing. It goes into a unique column with the row itself.

- **First time:** the row is written.
- **Same key, same values:** you get the first row back, with `replayed: true`. Nothing is written.
- **Same key, other values:** the error `REQUEST_KEY_REUSED`.

The insert decides, not a `SELECT` before it. So it also holds when two equal requests arrive together.

### Errors

| `extensions.code` | Meaning |
|---|---|
| `BAD_USER_INPUT` | A value is wrong. The message names it |
| `NOT_FOUND` | `addBook` with an author that does not exist |
| `REQUEST_KEY_REUSED` | See above |
| `QUERY_TOO_DEEP`, `QUERY_TOO_COSTLY` | See above |
| `BUSY` | Data Store refused a call because too many ran at once. Try again. If nothing else worked, the status is 429 |
| `INTERNAL` | Something failed. The caller sees only "Something went wrong", the function log has the reason |

A mistake in the query or in the type of a variable has no code. The message says what is wrong.

As usual in GraphQL, most errors come with status 200, so look at `errors`. Other statuses: 400 for a body that is no GraphQL request, 401 for a wrong key, 404 for another path, 405 for anything but `POST`, 413 for a large body, 415 for a body that is not sent as JSON. With many requests at once, Catalyst can also answer 429 itself, before the function runs. That answer has no `errors`, so check the status before you read the body. Repeat the request with the same `requestKey`.

### Introspection is off

The deployed function does not describe its schema, and it does not say "Did you mean ...", which would give names away one by one. For a tool such as GraphiQL, set `GRAPHQL_INTROSPECTION` to `on` in `catalyst-config.json` of a development project. This hides names, it does not protect data. The access key does that.

## Make it yours

1. Change the types and resolvers in `schema.js`, the checks of the input in `input.js`, and the tables and columns in `store.js`.
2. Keep the names `...Connection` and `...Edge` for lists. The cost rule knows lists by them.
3. Give each new table `request_key` and `sort_no`, both unique.
4. Load rows by ID through a loader in `createContext`, never directly.

## Things that can catch you out

- **`graphql` must be there once.** Two copies refuse each other's schema, with errors such as "Expected ... to be a GraphQL schema". Check with `npm ls graphql`.
- **A plain object that is thrown can leak.** GraphQL puts it into the error message, and SDK errors are often plain objects. `formatError` hides them.
- **`Authorization: Bearer` does not reach the function.** Catalyst answered it with 401 itself (measured on 25 December 2026 in the Development environment). So the key goes into `x-api-key`.
- **ZCQL returns 300 rows at most by default**, and leaves out the rest without an error.
- **ZCQL `=` ignores upper and lower case, a unique column does not.** So `requestKey` is stored in lower case.
- **The word `null` is no value.** Data Store refused the text `null` in a mandatory column with `MANDATORY_MISSING`. `Null` and `NULL` were stored. So this API refuses `null` as a name or title, with a clear message.
- **`author_id` is text.** A `ROWID` has too many digits for a JavaScript number.
- **The tables do not enforce the relation.** The function checks the author before it adds a book, and it has no mutation that deletes an author. If you add one, decide what happens to the books.
- **`replayed: true` can come back for a first request.** The SDK sends a request again after a broken connection, and then meets its own row.
- **Old SDK versions on Node 20.** `@zcatalyst/*` 1.x needs Node.js 22 or later. On Node 20, a plain `npm install @zcatalyst/auth` quietly installs 0.0.4. The same install gives `graphql` 16 instead of 17. Keep the versions pinned.
- **A deploy replaces the environment variables** with the ones in `catalyst-config.json`.

## When not to use this

- **Your users sign in.** One shared key cannot tell them apart. Use [Catalyst Authentication](https://docs.catalyst.zoho.com/en/cloud-scale/help/authentication/introduction/) and `scope: 'user'`, and check in each resolver what the user may see.
- **A web page calls the API directly.** Everybody could read the key in the browser. Keep it on a server.
- **You need subscriptions.** This function answers one request at a time.
- **You have one client with a few fixed screens.** A REST API is less code: [catalyst-crud-quickstart](https://github.com/srinathpasupathi/catalyst-crud-quickstart).

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-api-keys](https://github.com/srinathpasupathi/catalyst-api-keys): add API keys and rate limits to an API
- [catalyst-audit-log](https://github.com/srinathpasupathi/catalyst-audit-log): record who did what, and notice later changes
- [catalyst-background-jobs](https://github.com/srinathpasupathi/catalyst-background-jobs): start long work from an API and ask for its progress
- [catalyst-calendar-feed](https://github.com/srinathpasupathi/catalyst-calendar-feed): publish events that people subscribe to in their calendar

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

MIT
