import { types } from 'pg';

/**
 * node-postgres returns BIGINT (int8) as a string, because it can exceed
 * Number.MAX_SAFE_INTEGER. Our BIGINT columns are serial ids and counts that
 * stay far below 2^53, so read them as numbers everywhere.
 */
types.setTypeParser(types.builtins.INT8, (value) => Number(value));
