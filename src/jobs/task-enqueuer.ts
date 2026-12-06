import type { Logger } from '../logger.js';

// Enqueueing Cloud Tasks (BE-19). The queue `booking-jobs` (INFRA-7) forces
// the target host and attaches an OIDC token for the invoker service account
// to every task, so a task only chooses its path, body and when it runs.
//
// Two implementations, picked by taskEnqueuerKind() (src/config/env.ts) the
// way PUSH_SENDER picks the push sender:
//   cloud-tasks: createCloudTasksEnqueuer(), the real queue.
//   memory:      memoryTaskEnqueuer(), keeps tasks in a list and logs them
//                (tests and local runs; the sweep still expires bookings).

/** One HTTP task for a /internal/jobs endpoint. */
export interface JobTask {
  /**
   * Dedupe id, unique per logical task: Cloud Tasks refuses a second task
   * with the same name (we treat that as success). [A-Za-z0-9_-], ≤ 500 chars.
   */
  id: string;
  /** Path under the service, e.g. `/internal/jobs/expire-booking`. */
  path: string;
  /** JSON body. */
  body: unknown;
  /** Earliest time the task runs. */
  scheduleTime: Date;
}

export interface TaskEnqueuer {
  /**
   * Enqueue a task. Resolves once the queue has it (or already had one with
   * this id). Rejects on any other failure: callers decide whether that matters.
   */
  enqueue(task: JobTask): Promise<void>;
}

export const TASK_ID = /^[A-Za-z0-9_-]{1,500}$/;

function assertTaskId(id: string) {
  if (!TASK_ID.test(id)) throw new Error(`Invalid task id: ${id}`);
}

/** In-memory enqueuer: records tasks (deduped by id) and logs them. */
export interface MemoryTaskEnqueuer extends TaskEnqueuer {
  readonly tasks: JobTask[];
  /** Make the next enqueue() reject with this error (tests). */
  failNext(error?: Error): void;
}

export function memoryTaskEnqueuer(logger?: Logger): MemoryTaskEnqueuer {
  const tasks: JobTask[] = [];
  let failure: Error | undefined;
  return {
    tasks,
    failNext(error = new Error('enqueue failed (test)')) {
      failure = error;
    },
    async enqueue(task) {
      assertTaskId(task.id);
      if (failure) {
        const err = failure;
        failure = undefined;
        throw err;
      }
      if (tasks.some((t) => t.id === task.id)) return;
      tasks.push(task);
      logger?.info(
        { taskId: task.id, path: task.path, scheduleTime: task.scheduleTime },
        'task enqueued (memory enqueuer: it will not run; the sweep covers it)',
      );
    },
  };
}

export interface CloudTasksEnqueuerOptions {
  /** Full queue name: projects/<p>/locations/<l>/queues/<q> (JOBS_QUEUE). */
  queue: string;
  /**
   * Base URL of the service (JOBS_OIDC_AUDIENCE). The queue overrides the
   * host anyway; the task still needs an absolute URL.
   */
  baseUrl: string;
  /** Per-call deadline, so a slow API can't hold up a booking request. */
  timeoutMs?: number;
}

/** gRPC ALREADY_EXISTS: a task with this name was created (or ran) recently. */
const ALREADY_EXISTS = 6;

/**
 * The real queue, through @google-cloud/tasks. The client is loaded and
 * created on first use, so processes that never enqueue don't pay for it.
 * Credentials: the Cloud Run runtime service account (roles/cloudtasks.enqueuer
 * on the queue, serviceAccountUser on the invoker SA).
 */
export function createCloudTasksEnqueuer({
  queue,
  baseUrl,
  timeoutMs = 5_000,
}: CloudTasksEnqueuerOptions): TaskEnqueuer {
  type Client = import('@google-cloud/tasks').CloudTasksClient;
  let client: Promise<Client> | undefined;
  const getClient = () =>
    (client ??= import('@google-cloud/tasks').then(({ CloudTasksClient }) => {
      return new CloudTasksClient();
    }));
  const base = baseUrl.replace(/\/+$/, '');

  return {
    async enqueue(task) {
      assertTaskId(task.id);
      const ms = task.scheduleTime.getTime();
      try {
        await (
          await getClient()
        ).createTask(
          {
            parent: queue,
            task: {
              name: `${queue}/tasks/${task.id}`,
              scheduleTime: { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 },
              httpRequest: {
                httpMethod: 'POST',
                url: `${base}${task.path}`,
                headers: { 'Content-Type': 'application/json' },
                body: Buffer.from(JSON.stringify(task.body)).toString('base64'),
              },
            },
          },
          { timeout: timeoutMs },
        );
      } catch (err) {
        if ((err as { code?: unknown }).code === ALREADY_EXISTS) return;
        throw err;
      }
    },
  };
}
