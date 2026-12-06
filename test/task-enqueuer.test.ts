import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, taskEnqueuerKind } from '../src/config/env.js';
import { createCloudTasksEnqueuer, memoryTaskEnqueuer } from '../src/jobs/task-enqueuer.js';

const createTask = vi.fn();
vi.mock('@google-cloud/tasks', () => ({
  CloudTasksClient: class {
    createTask = createTask;
  },
}));

const QUEUE = 'projects/condor-dev-0fa3/locations/us-central1/queues/booking-jobs';
const BASE = 'https://condor-api-1.us-central1.run.app';
const task = {
  id: 'expire-booking-abc-1796521228000',
  path: '/internal/jobs/expire-booking',
  body: { bookingId: 'abc', expiresAt: '2026-12-06T10:20:28.123Z' },
  scheduleTime: new Date('2026-12-06T10:20:28.123Z'),
};

beforeEach(() => {
  createTask.mockReset();
});

describe('createCloudTasksEnqueuer', () => {
  it('creates a named HTTP task: path, JSON body, schedule time (host/OIDC come from the queue)', async () => {
    createTask.mockResolvedValue([{}]);
    await createCloudTasksEnqueuer({ queue: QUEUE, baseUrl: `${BASE}/` }).enqueue(task);
    expect(createTask).toHaveBeenCalledTimes(1);
    const [req, opts] = createTask.mock.calls[0]!;
    expect(req).toEqual({
      parent: QUEUE,
      task: {
        name: `${QUEUE}/tasks/${task.id}`,
        scheduleTime: {
          seconds: Math.floor(task.scheduleTime.getTime() / 1000),
          nanos: 123_000_000,
        },
        httpRequest: {
          httpMethod: 'POST',
          url: `${BASE}/internal/jobs/expire-booking`,
          headers: { 'Content-Type': 'application/json' },
          body: Buffer.from(JSON.stringify(task.body)).toString('base64'),
        },
      },
    });
    expect(req.task.httpRequest.oidcToken).toBeUndefined();
    expect(opts).toEqual({ timeout: 5000 });
  });

  it('treats ALREADY_EXISTS (same task name) as success', async () => {
    createTask.mockImplementation(async () => {
      throw Object.assign(new Error('6 ALREADY_EXISTS'), { code: 6 });
    });
    await expect(
      createCloudTasksEnqueuer({ queue: QUEUE, baseUrl: BASE }).enqueue(task),
    ).resolves.toBeUndefined();
  });

  it('rejects on other errors', async () => {
    createTask.mockImplementation(async () => {
      throw Object.assign(new Error('7 PERMISSION_DENIED'), { code: 7 });
    });
    await expect(
      createCloudTasksEnqueuer({ queue: QUEUE, baseUrl: BASE }).enqueue(task),
    ).rejects.toThrow(/PERMISSION_DENIED/);
  });

  it('refuses an invalid task id', async () => {
    await expect(
      createCloudTasksEnqueuer({ queue: QUEUE, baseUrl: BASE }).enqueue({ ...task, id: 'a/b' }),
    ).rejects.toThrow(/Invalid task id/);
    expect(createTask).not.toHaveBeenCalled();
  });
});

describe('memoryTaskEnqueuer', () => {
  it('records tasks once per id and can fail on demand', async () => {
    const e = memoryTaskEnqueuer();
    await e.enqueue(task);
    await e.enqueue(task);
    expect(e.tasks).toEqual([task]);
    e.failNext(new Error('down'));
    await expect(e.enqueue({ ...task, id: 'other' })).rejects.toThrow('down');
    await e.enqueue({ ...task, id: 'other' });
    expect(e.tasks).toHaveLength(2);
  });
});

describe('JOBS_ENQUEUER', () => {
  const jobs = {
    NODE_ENV: 'test',
    JOBS_OIDC_AUDIENCE: BASE,
    JOBS_INVOKER_EMAIL: 'condor-jobs-invoker@p.iam.gserviceaccount.com',
  };

  it('defaults to memory without JOBS_QUEUE and cloud-tasks with it', () => {
    expect(taskEnqueuerKind(loadEnv({ NODE_ENV: 'test' }))).toBe('memory');
    expect(taskEnqueuerKind(loadEnv({ ...jobs, JOBS_QUEUE: QUEUE }))).toBe('cloud-tasks');
  });

  it('can be forced either way', () => {
    expect(taskEnqueuerKind(loadEnv({ ...jobs, JOBS_QUEUE: QUEUE, JOBS_ENQUEUER: 'memory' }))).toBe(
      'memory',
    );
    expect(() => loadEnv({ NODE_ENV: 'test', JOBS_ENQUEUER: 'cloud-tasks' })).toThrow(
      /needs JOBS_QUEUE and JOBS_OIDC_AUDIENCE/,
    );
    expect(() => loadEnv({ NODE_ENV: 'test', JOBS_QUEUE: QUEUE })).toThrow(
      /needs JOBS_QUEUE and JOBS_OIDC_AUDIENCE/,
    );
    expect(() => loadEnv({ NODE_ENV: 'test', JOBS_ENQUEUER: 'pubsub' })).toThrow(/JOBS_ENQUEUER/);
  });
});
