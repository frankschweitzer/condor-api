import { z } from 'zod';

/** `{id}` path parameter: a UUID. Shared by routes and the OpenAPI spec (BE-25). */
export const idParams = z.object({ id: z.uuid() });
