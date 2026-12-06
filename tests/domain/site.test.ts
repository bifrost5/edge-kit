import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateSiteSpec,
  deriveSiteNames,
  siteContainerName,
} from '../../src/domain/site.ts';

test('validateSiteSpec returns no errors for owner acme, name docs, dist ./dist', () => {
  assert.deepEqual(
    validateSiteSpec({ owner: 'acme', name: 'docs', dist: './dist' }),
    []
  );
});

test('validateSiteSpec names owner when empty and name when Bad_Name', () => {
  const emptyOwner = validateSiteSpec({ owner: '', name: 'docs', dist: './dist' });
  assert.equal(emptyOwner.some((e) => e.includes('owner')), true, emptyOwner.join('; '));

  const badName = validateSiteSpec({ owner: 'acme', name: 'Bad_Name', dist: './dist' });
  assert.equal(badName.some((e) => e.includes('name')), true, badName.join('; '));
});

test('container-name helper is stable for the same owner and name', () => {
  const a = siteContainerName('acme', 'docs');
  const b = siteContainerName('acme', 'docs');
  assert.equal(a, b);
  assert.equal(a, deriveSiteNames('acme', 'docs').containerName);
  assert.equal(typeof a, 'string');
  assert.ok(a.length > 0);
});

test('deriveSiteNames returns containerName and defaultHost', () => {
  const names = deriveSiteNames('acme', 'docs');
  assert.equal(names.containerName, 'acme--docs');
  assert.equal(names.defaultHost, 'acme-docs');
});

test('validateSiteSpec rejects missing dist', () => {
  const errors = validateSiteSpec({ owner: 'acme', name: 'docs', dist: '' });
  assert.equal(errors.some((e) => e.includes('dist')), true, errors.join('; '));
});
