import { ApplicationFailure, Client, TimeoutFailure, WorkflowFailedError } from '@temporalio/client';
import { HttpError } from '../api/errors';
import type { hotelOffersWorkflow } from '../temporal/workflows';
import { FailureType, HotelOffersResult, WORKFLOW_TYPE, workflowIdFor } from '../temporal/shared';

/** What the API needs from the orchestration layer. Tests swap in a fake. */
export interface HotelSearch {
  search(city: string): Promise<HotelOffersResult>;
}

export interface TemporalSearchOptions {
  taskQueue: string;
  timeoutMs: number;
}

/** Runs the hotel-offers workflow and maps its failures to HTTP errors. */
export class TemporalHotelSearch implements HotelSearch {
  constructor(
    private readonly client: Client,
    private readonly options: TemporalSearchOptions,
  ) {}

  async search(city: string): Promise<HotelOffersResult> {
    let handle;
    try {
      handle = await this.client.workflow.start<typeof hotelOffersWorkflow>(WORKFLOW_TYPE, {
        taskQueue: this.options.taskQueue,
        workflowId: workflowIdFor(city),
        args: [{ city }],
        // why: a search for a city already in flight joins that run (request coalescing).
        workflowIdConflictPolicy: 'USE_EXISTING',
        // why: bounds the whole search, including the case where no worker is running.
        workflowExecutionTimeout: this.options.timeoutMs,
      });
    } catch (error) {
      throw new HttpError(503, 'ORCHESTRATOR_UNAVAILABLE', `Could not start the search: ${(error as Error).message}`);
    }

    try {
      return await handle.result();
    } catch (error) {
      if (error instanceof WorkflowFailedError) {
        if (error.cause instanceof ApplicationFailure && error.cause.type === FailureType.AllSuppliersUnavailable) {
          throw new HttpError(503, 'SUPPLIERS_UNAVAILABLE', 'No hotel supplier is available right now, try again shortly');
        }
        if (error.cause instanceof TimeoutFailure) {
          throw new HttpError(504, 'SEARCH_TIMEOUT', `The search did not finish within ${this.options.timeoutMs} ms`);
        }
      }
      throw new HttpError(502, 'SEARCH_FAILED', `The search failed: ${(error as Error).message}`);
    }
  }
}
