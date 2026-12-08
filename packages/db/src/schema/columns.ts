import { customType } from 'drizzle-orm/pg-core';

/** Column types Drizzle does not ship. */

/** Raw bytes: encrypted fields, signed manifests and signatures. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

/** A multirange of integers, written in PostgreSQL's text form, e.g. `{[29610000,29610060)}`. */
export const int4multirange = customType<{ data: string; driverData: string }>({
  dataType: () => 'int4multirange',
});
