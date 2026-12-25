# Test results

Measured on 25 December 2026 in the Development environment of a Catalyst project in the India data center, with a `node24` function, CLI 1.27.2, `graphql` 17.1.0, `graphql-http` 1.23.3, `dataloader` 2.2.3, `@zcatalyst/auth` 1.0.1 and `@zcatalyst/datastore` 1.0.0. The tables were made as in the README. Other tests ran in the project at the same time.

Two functions were deployed: this one without changes, and a test function. The test function filled and emptied the tables, and ran the same code with a counter around the Data Store calls. The times include the network between the caller and the data center.

## Database queries

| Request | Data Store queries | Result |
|---|---|---|
| 20 authors, 10 books each, and the author of each book | 3 | Everything right. They gave 20, 200 and 20 rows |
| 9 authors with 3, 700, 0, 5, 298, 299, 1, 0 and 150 books, the newest 4 of each | 5 | Everything right, `hasNextPage` too |
| All 700 books of one author, 50 per page | | 14 pages, each book once, newest first |

## What Data Store does with these queries

| Query | Result |
|---|---|
| `WHERE author_id IN (9 IDs) AND sort_no < N ORDER BY author_id ASC, sort_no DESC LIMIT 1,300`, with 1,456 matching rows | 300 rows in the right order: 3 of the first author, then the newest 297 of the second |
| `WHERE ROWID IN (...)` with 100, 150 and 300 IDs | All rows came back, in 61, 69 and 145 ms |
| `LIMIT 1,301` | Refused by default: `ZCQL CANNOT HAVE MORE THAN 300 ROWS in LIMIT` |
| No `LIMIT` | 300 rows, and nothing that says there are more |
| `sort_no` with 16 digits in a unique BigInt column | Stored exactly, and `<` and `DESC` work by number |

## Writes

| Check | Result |
|---|---|
| 20 equal `addBook` calls at once | 1 created, 14 replayed, all with one ID. Catalyst refused the other 5 with 429 before the function ran |
| The same 20 calls two more times | 15 replayed and 5 refused each time. The table had one row at the end |
| The same key in upper case | Replayed |
| The same key with another name, another year, or without the year | `REQUEST_KEY_REUSED` |
| A book without a year, sent again without a year or with `null` | Replayed, `publishedYear` is `null` |
| Quotes, SQL, HTML, line breaks, emoji, a NUL character, 200 Japanese characters | The same text came back |

## Times

| Request | Time |
|---|---|
| First request after a deploy, two deploys | 1,000 and 1,004 ms |
| `{ __typename }`, 30 requests | median 63 ms, slowest 171 ms |
| 20 authors with 10 books each, 30 requests | median 129 ms, slowest 207 ms |
| The same query 12 times at once | 12 answers with status 200 and no error, slowest 525 ms |

## Limits of this example, keys and errors

| Request | Answer |
|---|---|
| 11 levels, cost of 2,805 (also with `first` in a variable), 50 aliases of a list, 21 mutations, more than 1,000 words and signs | Refused with the reason, no data |
| Body of 17 KB and of 5 MB | 413 |
| `__schema`, `__type`, a wrong field name | Refused, without a hint at other names |
| Two queries in one body | 400 |
| `GET`, `PUT`, `DELETE`, `HEAD` | 405 |
| `OPTIONS` | 400 from Catalyst, before the function ran |
| No key, wrong key | 401 |
| `Authorization: Bearer` | 401 from Catalyst, before the function ran |
| SQL in an ID, a cursor and a `requestKey` | `BAD_USER_INPUT` |
| A Data Store call that fails with a secret in the error (test function) | "Something went wrong". The log had the path, code, status and message, not the other fields of the error |

The address works with and without a slash at the end, and with `/graphql`. The log lines that were read had no access key and no query. The log can lag behind, and only its newest lines were read.

## Bugs that this found

- **Wrong variables gave `INTERNAL`.** A missing or unknown field in `$input` was answered with "Something went wrong", and was treated as a failure to log, together with the values that were sent. Now the caller sees what is wrong, and nothing is logged.
- **The word `null` as a title gave `INTERNAL`.** Data Store reads it as an empty value. Now the API refuses it with a clear message.
- **Half of an emoji broke the repeat.** Data Store returned another character, so the same request sent again got `REQUEST_KEY_REUSED`. Now the text is repaired before it is stored.

Each of them has a test now, and all three were checked again on Catalyst.
