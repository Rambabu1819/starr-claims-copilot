import test from 'node:test';
import assert from 'node:assert/strict';
import { CoreClient } from '../src/core/soap.js';

test('a bare core host gets /core appended; an explicit path is kept', () => {
  assert.equal(new CoreClient({ url: 'https://core.example.com' }).url, 'https://core.example.com/core');
  assert.equal(new CoreClient({ url: 'https://core.example.com/' }).url, 'https://core.example.com/core');
  assert.equal(new CoreClient({ url: 'https://core.example.com/core' }).url, 'https://core.example.com/core');
  assert.equal(new CoreClient({ url: 'http://127.0.0.1:9999/custom' }).url, 'http://127.0.0.1:9999/custom');
});
