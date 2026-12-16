'use strict';
// Each assertion describes the desired behavior. These should fail before their corresponding fixes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { request, ctx } = require('./fixtures.cjs');
const routes = [
  ['', require('@/app/api/clubs/[slug]/route')],
  ['/balance', require('@/app/api/clubs/[slug]/balance/route')],
  ['/predictions', require('@/app/api/clubs/[slug]/predictions/route')],
];

for (const [suffix, route] of routes) {
  for (const user of [null, 'visitor']) {
    test(
      (user || 'anonymous') + ' cannot read a private club ' + (suffix || '/details'),
      async () => {
        const read = (who) => route.GET(request(who, 'GET', undefined, suffix), ctx);
        assert.equal((await read('member')).status, 200, 'An active member should retain access');
        const res = await read(user);
        assert.ok(
          [401, 403, 404].includes(res.status),
          'Private response status was ' + res.status
        );
        const body = await res.text();
        assert.ok(!body.includes('private-round'), 'Denial still leaks a prediction');
      }
    );
  }
}
