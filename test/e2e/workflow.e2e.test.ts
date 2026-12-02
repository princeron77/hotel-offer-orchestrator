/**
 * The real workflow on the real Temporal server (Docker Compose), with fake activities, so each
 * failure mode can be forced: parallel calls, retries, one supplier down, both down, cache down.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApplicationFailure, WorkflowFailedError } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Runtime, Worker } from '@temporalio/worker';
import { SupplierHotel, SupplierName } from '../../src/domain/hotel';
import type { HotelActivities } from '../../src/temporal/activities';
import { CacheOffersInput, FailureType, FetchSupplierInput, HotelOffersResult, WORKFLOW_TYPE } from '../../src/temporal/shared';
import type { hotelOffersWorkflow } from '../../src/temporal/workflows';
import { silentTemporalLogger } from '../helpers';

Runtime.install({ logger: silentTemporalLogger });

const hotel = (name: string, price: number, commissionPct = 10): SupplierHotel => ({
  hotelId: name,
  name,
  price,
  city: 'delhi',
  commissionPct,
});
const INVENTORY: Record<SupplierName, SupplierHotel[]> = {
  'Supplier A': [hotel('Holtin', 6000, 10), hotel('Radison', 5900, 13)],
  'Supplier B': [hotel('Holtin', 5340, 20), hotel('Radison', 6100, 11)],
};

type Behaviour = 'ok' | 'down' | 'rejected' | 'flaky';

/** Fake activities whose behaviour each test sets, recording every call. */
class Fakes {
  behaviour: Record<SupplierName, Behaviour> = { 'Supplier A': 'ok', 'Supplier B': 'ok' };
  cacheWorks = true;
  attempts: Record<SupplierName, number> = { 'Supplier A': 0, 'Supplier B': 0 };
  inFlight = 0;
  maxInFlight = 0;
  cached: CacheOffersInput[] = [];

  reset(): void {
    this.behaviour = { 'Supplier A': 'ok', 'Supplier B': 'ok' };
    this.cacheWorks = true;
    this.attempts = { 'Supplier A': 0, 'Supplier B': 0 };
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.cached = [];
  }

  activities(): HotelActivities {
    return {
      fetchSupplierHotels: async ({ supplier }: FetchSupplierInput) => {
        this.attempts[supplier] += 1;
        this.inFlight += 1;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        try {
          await sleep(150); // long enough that sequential calls could never overlap
          const behaviour = this.behaviour[supplier];
          if (behaviour === 'down') throw ApplicationFailure.retryable(`${supplier} answered 503`, FailureType.SupplierUnavailable);
          if (behaviour === 'rejected') throw ApplicationFailure.nonRetryable(`${supplier} answered 400`, FailureType.SupplierRejected);
          if (behaviour === 'flaky' && this.attempts[supplier] === 1) throw new Error('connection reset');
          return INVENTORY[supplier];
        } finally {
          this.inFlight -= 1;
        }
      },
      cacheOffers: async (input: CacheOffersInput) => {
        if (!this.cacheWorks) throw ApplicationFailure.nonRetryable('Redis is down');
        this.cached.push(input);
      },
    };
  }
}

describe('hotelOffersWorkflow (real Temporal server)', () => {
  let env: TestWorkflowEnvironment;
  let worker: Worker;
  let running: Promise<void>;
  const fakes = new Fakes();
  const taskQueue = `e2e-${randomUUID()}`;

  before(async () => {
    env = await TestWorkflowEnvironment.createFromExistingServer({
      address: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
    });
    worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath: require.resolve('../../src/temporal/workflows'),
      activities: fakes.activities(),
    });
    running = worker.run();
  });
  after(async () => {
    worker.shutdown();
    await running;
    await env.teardown();
  });

  async function run(): Promise<HotelOffersResult> {
    return env.client.workflow.execute<typeof hotelOffersWorkflow>(WORKFLOW_TYPE, {
      taskQueue,
      workflowId: `e2e-${randomUUID()}`,
      args: [{ city: 'delhi' }],
      workflowExecutionTimeout: '20s',
    });
  }

  it('calls both suppliers in parallel and keeps the cheaper offer per hotel', async () => {
    fakes.reset();
    const result = await run();
    assert.equal(fakes.maxInFlight, 2, 'both supplier calls should be in flight at the same time');
    assert.deepEqual(result.offers, [
      { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
      { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
    ]);
    assert.deepEqual(result.failedSuppliers, []);
    assert.equal(result.cached, true);
    assert.deepEqual(fakes.cached[0]?.offers, result.offers);
  });

  it('retries a flaky supplier and succeeds', async () => {
    fakes.reset();
    fakes.behaviour['Supplier A'] = 'flaky';
    const result = await run();
    assert.equal(fakes.attempts['Supplier A'], 2);
    assert.deepEqual(result.failedSuppliers, []);
    assert.equal(result.offers.length, 2);
  });

  it('with one supplier down: 3 attempts, then the other supplier\'s hotels', async () => {
    fakes.reset();
    fakes.behaviour['Supplier B'] = 'down';
    const result = await run();
    assert.equal(fakes.attempts['Supplier B'], 3);
    assert.deepEqual(result.failedSuppliers, ['Supplier B']);
    assert.ok(result.offers.every((o) => o.supplier === 'Supplier A'));
    assert.deepEqual(fakes.cached[0]?.failedSuppliers, ['Supplier B']);
  });

  it('does not retry a supplier that rejected the request', async () => {
    fakes.reset();
    fakes.behaviour['Supplier A'] = 'rejected';
    const result = await run();
    assert.equal(fakes.attempts['Supplier A'], 1);
    assert.deepEqual(result.failedSuppliers, ['Supplier A']);
  });

  it('fails with AllSuppliersUnavailable when both suppliers are down', async () => {
    fakes.reset();
    fakes.behaviour['Supplier A'] = 'down';
    fakes.behaviour['Supplier B'] = 'down';
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof WorkflowFailedError);
      assert.ok(error.cause instanceof ApplicationFailure);
      assert.equal(error.cause.type, FailureType.AllSuppliersUnavailable);
      return true;
    });
    assert.equal(fakes.cached.length, 0, 'nothing is cached when there is nothing to return');
  });

  it('still returns the offers when caching fails', async () => {
    fakes.reset();
    fakes.cacheWorks = false;
    const result = await run();
    assert.equal(result.cached, false);
    assert.equal(result.offers.length, 2);
  });
});
