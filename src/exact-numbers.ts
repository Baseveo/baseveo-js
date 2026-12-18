/**
 * The guard on numbers sent where the schema wants an exact number. The services send `numeric`
 * and `bigint` values as strings holding every digit, and `baseveo gen types` types them as
 * strings. A JavaScript integer beyond 2^53 has already lost digits when the code holds it, so a
 * typed call refuses it there instead of sending a value other than the one written.
 * @module
 */
import { z } from 'zod';

import { BaseveoError } from './http.js';

/**
 * The schema of the field `name` in a row or arguments schema: the field of an object, or the
 * fields of the objects of a union, such as the versions of an overloaded function. Undefined
 * when the schema does not describe the field, as for an untyped call.
 */
export function fieldSchema(schema: z.core.$ZodType, name: string): z.core.$ZodType | undefined {
  if (schema instanceof z.ZodObject) {
    const shape: Record<string, z.core.$ZodType | undefined> = schema.shape;
    return shape[name];
  }
  if (schema instanceof z.ZodUnion) {
    const fields = schema.options
      .map((option) => fieldSchema(option, name))
      .filter((field) => field !== undefined);
    if (fields.length <= 1) {
      return fields[0];
    }
    return z.union(fields);
  }
  return undefined;
}

/**
 * Refuses `value`, sent to the field `name`, when it holds an integer beyond 2^53 and the
 * field's schema takes it only as a string: the integer was rounded before the call. A field
 * that takes numbers, such as a `double precision` or `jsonb` one, receives it as it is.
 */
export function unsafeIntegerError(
  field: z.core.$ZodType,
  name: string,
  value: unknown,
): BaseveoError | undefined {
  const unsafe = firstUnsafeInteger(value);
  if (unsafe === undefined || z.safeParse(field, value).success) {
    return undefined;
  }
  if (!z.safeParse(field, numbersAsStrings(value)).success) {
    // The value is wrong for another reason, which the service reports.
    return undefined;
  }
  return new BaseveoError(
    0,
    'unsafe_integer',
    `"${name}" takes a string, and ${String(unsafe)} is beyond 2^53, where a JavaScript number ` +
      'no longer holds every integer: it may already be rounded. Pass the value as a string.',
  );
}

/**
 * Checks every field of `values`, an object or an array of objects, against `schema`, and
 * returns the error of the first unsafe integer.
 */
export function unsafeIntegerInFields(
  schema: z.core.$ZodType,
  values: unknown,
): BaseveoError | undefined {
  for (const entry of Array.isArray(values) ? (values as unknown[]) : [values]) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    for (const [name, value] of Object.entries(entry)) {
      const field = fieldSchema(schema, name);
      const error = field === undefined ? undefined : unsafeIntegerError(field, name, value);
      if (error !== undefined) {
        return error;
      }
    }
  }
  return undefined;
}

/** The first integer of value, or of its arrays, that a JavaScript number may have rounded. */
function firstUnsafeInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && !Number.isSafeInteger(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    for (const element of value as unknown[]) {
      const unsafe = firstUnsafeInteger(element);
      if (unsafe !== undefined) {
        return unsafe;
      }
    }
  }
  return undefined;
}

/** value with its numbers, and those of its arrays, written as strings. */
function numbersAsStrings(value: unknown): unknown {
  if (typeof value === 'number') {
    return String(value);
  }
  return Array.isArray(value) ? (value as unknown[]).map(numbersAsStrings) : value;
}
