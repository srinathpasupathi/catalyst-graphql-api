'use strict';
// Checks every value that comes from outside. Knows nothing about Catalyst.
// GraphQL has checked the types by now, but not the lengths and ranges.
const { badInput } = require('./errors');

const MAX_FIRST = 50;

const isRowId = (value) => /^\d{1,19}$/.test(value) && BigInt(value) <= 9223372036854775807n;

function readId(value, name = 'id') {
  if (!isRowId(value)) throw badInput(`${name} is not a valid ID`);
  return value;
}

function readText(value, name, max) {
  const text = value.trim().toWellFormed(); // Half of an emoji would come back changed, and a repeated request would not match.
  // Data Store reads this one word as "no value", in lower case only.
  if (text === 'null') throw badInput(`${name} cannot be the word null in lower case`);
  if (!text || text.length > max) throw badInput(`${name} must have 1 to ${max} characters`);
  return text;
}

function readYear(value) {
  if (value === undefined || value === null) return null;
  if (value < 1 || value > 9999) throw badInput('publishedYear must be from 1 to 9999');
  return value;
}

// Lower case only: a unique column treats "A" and "a" as different, but = in ZCQL does not.
function readRequestKey(value) {
  if (!/^[A-Za-z0-9-]{16,64}$/.test(value)) throw badInput('requestKey must have 16 to 64 letters, digits or hyphens, for example a UUID');
  return value.toLowerCase();
}

function readPage({ first, after }) {
  if (!Number.isInteger(first) || first < 1 || first > MAX_FIRST) throw badInput(`first must be from 1 to ${MAX_FIRST}`);
  return { first, after: after === undefined || after === null ? null : readCursor(after) };
}

// A cursor is the sort number of the last row, wrapped so that nobody builds one by hand.
const toCursor = (sortNo) => Buffer.from(`v1:${sortNo}`).toString('base64url');
function readCursor(cursor) {
  const [, sortNo] = /^v1:(\d{1,16})$/.exec(Buffer.from(cursor, 'base64url').toString()) || [];
  if (!sortNo) throw badInput('after is not a cursor from this API');
  return sortNo;
}

module.exports = { MAX_FIRST, readId, readPage, readRequestKey, readText, readYear, toCursor };
