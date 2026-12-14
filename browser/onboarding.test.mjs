import test from 'node:test';
import assert from 'node:assert/strict';
import {parseConnectLink, browserSupportError} from './app.mjs';

test('the desktop app link connects only to this computer, with its key', () => {
  const key = 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk';
  assert.deepEqual(parseConnectLink(`#connect=http%3A%2F%2F127.0.0.1%3A8765%2Flink&key=${key}`),
    {endpoint: 'http://127.0.0.1:8765/link', token: key, bring: false});
  assert.equal(parseConnectLink(`#connect=http%3A%2F%2F127.0.0.1%3A8765%2Flink&key=${key}&bring=1`).bring, true);
  for (const hash of ['', '#/setup', `#connect=https%3A%2F%2Fevil.example%2Flink&key=${key}`,
    `#connect=http%3A%2F%2F10.0.0.2%3A8765%2Flink&key=${key}`, '#connect=http%3A%2F%2F127.0.0.1%3A8765%2Flink&key=short',
    `#connect=http%3A%2F%2Fuser%3Apw%40127.0.0.1%3A8765&key=${key}`, `#connect=not-a-url&key=${key}`]) {
    assert.equal(parseConnectLink(hash), null, hash);
  }
});

test('unsupported devices receive an actionable fallback without claiming shortcut compatibility', () => {
  for (const environment of [{}, {WebAssembly:{Suspending(){}, promising(){}}}, {navigator:{locks:{}}}]) {
    assert.match(browserSupportError(environment), /current desktop Chrome/);
    assert.match(browserSupportError(environment), /shortcut does not add/);
  }
  assert.equal(browserSupportError({WebAssembly:{Suspending(){},promising(){}},navigator:{locks:{}}}), null);
});

