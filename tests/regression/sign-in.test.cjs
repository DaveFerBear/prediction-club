'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { signInHref, signInReturnPath } = require('@/lib/sign-in');

test('sign-in keeps the selected club tab and nested market query through a redirect', () => {
  for (const path of [
    '/',
    '/profile',
    '/clubs/team-canada?tab=members',
    '/clubs/team-canada?tab=predictions#latest',
    '/clubs/team-canada/predict?marketId=7&outcome=Yes&marketTitle=A%2FB+%26+C%3F',
  ]) {
    const link = new URL(signInHref(path), 'https://example.org');
    assert.equal(link.pathname, '/sign-in');
    assert.deepEqual([...link.searchParams], [['next', path]]);
    assert.equal(signInReturnPath(link.searchParams.get('next')), path);
  }
});

test('unsafe or ambiguous sign-in destinations fall back to the dashboard', () => {
  for (const path of [
    undefined,
    null,
    [],
    ['/clubs', '/profile'],
    'markets',
    '',
    '/sign-in?next=/profile',
    'https://elsewhere.invalid',
    '//elsewhere.invalid',
    '/\\elsewhere.invalid',
    '/%5Celsewhere.invalid',
    '/%2Felsewhere.invalid',
    '/%252Felsewhere.invalid',
    '/\n/elsewhere.invalid',
    '/%09/elsewhere.invalid',
    '/..//elsewhere.invalid',
    '/clubs/%2e%2e//elsewhere.invalid',
    'javascript:void(0)',
  ]) {
    assert.equal(signInReturnPath(path), '/dashboard');
  }
});
