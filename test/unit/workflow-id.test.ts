import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { workflowIdFor } from '../../src/temporal/shared';

describe('workflowIdFor', () => {
  it('is the same for the same city, so concurrent searches share one run', () => {
    assert.equal(workflowIdFor('delhi'), workflowIdFor('delhi'));
  });

  it('never maps two different cities to one id', () => {
    const cities = ['new delhi', 'new-delhi', 'newdelhi', 'new.delhi', "new'delhi"];
    assert.equal(new Set(cities.map(workflowIdFor)).size, cities.length);
  });
});
