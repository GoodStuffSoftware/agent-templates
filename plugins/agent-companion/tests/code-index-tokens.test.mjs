// Code index tokenizer (ADR 0011): identifier split, token bags, regex -> required tokens.

import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import {
  splitIdentifier, identifierTokens, extractIdentifiers, tokenBag, tokenString, symbolFtsText,
  queryTokens, ftsMatchQuery, regexRequiredTokens,
} from '../scripts/lib/code-index/tokens.mjs';

test('splitIdentifier handles camel, Pascal, snake, kebab, digits, acronyms', () => {
  assert.deepEqual(splitIdentifier('getUserName'), ['get', 'user', 'name']);
  assert.deepEqual(splitIdentifier('get_user_name'), ['get', 'user', 'name']);
  assert.deepEqual(splitIdentifier('GetUserName'), ['get', 'user', 'name']);
  assert.deepEqual(splitIdentifier('get-user-name'), ['get', 'user', 'name']);
  assert.deepEqual(splitIdentifier('HTTPServer'), ['http', 'server']);
  assert.deepEqual(splitIdentifier('parseV2Header'), ['parse', 'v', '2', 'header']);
  assert.deepEqual(splitIdentifier('MAX_SIZE'), ['max', 'size']);
  assert.deepEqual(splitIdentifier('___'), []);
});

test('identifierTokens: whole form (separators removed) plus parts, deduped', () => {
  assert.deepEqual(identifierTokens('getUserName'), ['getusername', 'get', 'user', 'name']);
  assert.deepEqual(identifierTokens('get_user_name'), ['getusername', 'get', 'user', 'name']);
  assert.deepEqual(identifierTokens('user'), ['user']);
  assert.deepEqual(identifierTokens('HTTPServer'), ['httpserver', 'http', 'server']);
});

test('tokenBag dedupes across a text and ignores punctuation', () => {
  const bag = tokenBag('function getUser(id) { return get_user(id) + user-name; }');
  assert.ok(bag.includes('getuser') && bag.includes('get') && bag.includes('user') && bag.includes('username'));
  assert.equal(bag.length, new Set(bag).size);
  assert.equal(tokenString('fooBar'), 'foobar foo bar');
  assert.deepEqual(extractIdentifiers('a.b(c)'), ['a', 'b', 'c']);
});

test('symbolFtsText keeps whole then parts; queryTokens/ftsMatchQuery agree', () => {
  assert.equal(symbolFtsText('getUserName'), 'getusername get user name');
  assert.deepEqual(queryTokens('get_user_name'), ['getusername']);
  assert.equal(ftsMatchQuery('getUserName'), '"getusername" OR "get user name"');
  assert.equal(ftsMatchQuery('user'), '"user"');
  assert.equal(ftsMatchQuery('!!'), '');
});

test('regexRequiredTokens: bounded literals', () => {
  assert.deepEqual(regexRequiredTokens('\\bgetUserName\\b'), { mode: 'all', tokens: ['getusername'], exact: true });
  assert.deepEqual(regexRequiredTokens('getUserName', { word: true }), { mode: 'all', tokens: ['getusername'], exact: true });
  assert.deepEqual(regexRequiredTokens('foo\\.bar', { word: true }), { mode: 'all', tokens: ['foo', 'bar'], exact: true });
  assert.equal(regexRequiredTokens('^import'), null); // right edge unbounded: a prefix match
});

test('regexRequiredTokens: unbounded edges are dropped, never required', () => {
  // substring grep: "foo" may match inside "foobar", so the edge token is not required
  assert.equal(regexRequiredTokens('getUser'), null);
  const r = regexRequiredTokens('getUser\\.name\\b');
  assert.deepEqual(r, { mode: 'all', tokens: ['name'], exact: false });
  const mid = regexRequiredTokens('a\\.b\\.c');
  assert.deepEqual(mid, { mode: 'all', tokens: ['b'], exact: false });
});

test('regexRequiredTokens: alternation of identifiers', () => {
  const r = regexRequiredTokens('\\bfoo\\b|\\bbar_baz\\b');
  assert.deepEqual(r, { mode: 'any', tokens: ['foo', 'barbaz'], exact: true });
  assert.equal(regexRequiredTokens('foo|(bar)'), null);
  assert.equal(regexRequiredTokens('foo|bar'), null); // unbounded branches give no required token
});

test('regexRequiredTokens: fixed strings and rejects', () => {
  assert.deepEqual(regexRequiredTokens('a.b', { fixed: true, word: true }), { mode: 'all', tokens: ['a', 'b'], exact: true });
  assert.equal(regexRequiredTokens('foo.*bar'), null);
  assert.equal(regexRequiredTokens('\\bfoo\\w+'), null);
  assert.equal(regexRequiredTokens('[a-z]+'), null);
  assert.equal(regexRequiredTokens(''), null);
  assert.equal(regexRequiredTokens('x'.repeat(300)), null);
});
