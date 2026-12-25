# The prompt

Paste this into your coding agent, in an empty folder:

```text
Set up this GraphQL API in my Catalyst by Zoho project:
https://github.com/srinathpasupathi/catalyst-graphql-api

1. Clone the repo. Read AGENTS.md and README.md before you change anything.
2. Check that Node.js is version 22 or later. Run "npm run setup" and "npm test". Stop if a test fails.
3. Ask me whether I want authors and books as they are, or my own two tables. For my own, change schema.js, store.js, input.js and the tests together, keep request_key and sort_no unique in both tables, and run the tests again.
4. Check that the Catalyst CLI is installed and that I am logged in ("catalyst whoami"). If not, tell me what to run. Do not ask me for a password.
5. Show me my Catalyst projects ("catalyst project:list") and ask which one to use. Do not pick one yourself.
6. Walk me through the two tables in the console: every column with its type, Mandatory and Is Unique, and no permissions for App User. Create them for me only if you have a tool for it, and show me the columns first.
7. Copy catalyst-config.example.json to catalyst-config.json in the same folder. Tell me to run "openssl rand -hex 32" in my own terminal and to put the value into GRAPHQL_ACCESS_KEY myself. Leave introspection off.
8. Run "catalyst init" for the project I chose. Keep the catalyst.json from the repo.
9. Show me what will be deployed and wait for my yes. Then run "catalyst deploy --only functions:graphql_api".
10. Give me curl commands that add an author, send the same request again (must give the same id and "replayed": true), add two books, read the author with the books, read one book per page with "after", and ask for { __schema { types { name } } } (must be refused). Use $KEY for the key, so it is not in the chat. If something gives the code INTERNAL, look at the function log with me: INVALID_ID or a query error there can mean that a table is missing or has another name.
```
