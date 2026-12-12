// @ts-check
// A small JSON-schema subset, for data that comes from outside: an LLM's plan, an assistant's
// task result, an MCP call's arguments. Only what those need: types, required and unknown keys,
// enums, lengths, ranges and patterns. Every problem is reported, each with where it is
// ("tasks[2].needs[0] must be a string"), so a retry or a person can fix all of them at once.
//
// Nothing in here may import 'vscode'.

/**
 * @typedef {Object} Schema
 * @property {'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object'} type
 * @property {string} [description]
 * @property {readonly string[]} [enum]
 * @property {number} [minLength]
 * @property {number} [maxLength]
 * @property {string} [pattern]          a RegExp source the whole string must match
 * @property {number} [minimum]
 * @property {number} [maximum]
 * @property {Schema} [items]            for arrays
 * @property {number} [minItems]
 * @property {number} [maxItems]
 * @property {Record<string, Schema>} [properties]   for objects
 * @property {string[]} [required]
 * @property {boolean} [additionalProperties]        false (the default here): unknown keys are errors
 */

const MAX_ERRORS = 20;

const kindOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : typeof v === 'string' ? 'a string' : typeof v === 'number' ? 'a number' : typeof v === 'boolean' ? 'true or false' : typeof v);
const want = { string: 'a string', integer: 'a whole number', number: 'a number', boolean: 'true or false', array: 'a list', object: 'an object' };

/**
 * Every way `value` breaks `schema`, as readable sentences (at most 20).
 * @param {Schema} schema
 * @param {any} value
 * @param {string} [where]   the name to report, e.g. "tasks[0]"
 * @returns {string[]}
 */
function check(schema, value, where = 'value') {
  /** @type {string[]} */
  const errors = [];
  walk(schema, value, where, errors);
  return errors.slice(0, MAX_ERRORS);
}

/** @param {Schema} s @param {any} v @param {string} at @param {string[]} errors */
function walk(s, v, at, errors) {
  if (errors.length >= MAX_ERRORS) return;
  const fail = (/** @type {string} */ msg) => errors.push(`${at} ${msg}`);
  const typeOk =
    s.type === 'integer' ? Number.isInteger(v) : s.type === 'number' ? typeof v === 'number' && Number.isFinite(v) : s.type === 'array' ? Array.isArray(v) : s.type === 'object' ? !!v && typeof v === 'object' && !Array.isArray(v) : typeof v === s.type;
  if (!typeOk) return fail(`must be ${want[s.type]}, not ${kindOf(v)}.`);
  if (s.type === 'string') {
    if (s.minLength !== undefined && v.trim().length < s.minLength) fail(s.minLength === 1 ? 'is empty.' : `is shorter than ${s.minLength} characters.`);
    if (s.maxLength !== undefined && v.length > s.maxLength) fail(`is longer than ${s.maxLength} characters.`);
    if (s.pattern && !new RegExp(`^(?:${s.pattern})$`).test(v)) fail(`("${v.slice(0, 40)}") isn't in the expected form${s.description ? ` (${s.description})` : ''}.`);
    if (s.enum && !s.enum.includes(v)) fail(`must be one of ${s.enum.map((e) => `"${e}"`).join(', ')}, not "${v.slice(0, 40)}".`);
  }
  if (s.type === 'integer' || s.type === 'number') {
    if (s.minimum !== undefined && v < s.minimum) fail(`must be at least ${s.minimum}.`);
    if (s.maximum !== undefined && v > s.maximum) fail(`must be at most ${s.maximum}.`);
  }
  if (s.type === 'array') {
    if (s.minItems !== undefined && v.length < s.minItems) fail(s.minItems === 1 ? 'is empty.' : `needs at least ${s.minItems} items.`);
    if (s.maxItems !== undefined && v.length > s.maxItems) fail(`has more than ${s.maxItems} items.`);
    if (s.items) v.slice(0, 500).forEach((item, i) => walk(/** @type {Schema} */ (s.items), item, `${at}[${i}]`, errors));
  }
  if (s.type === 'object') {
    const props = s.properties || {};
    for (const key of s.required || []) if (v[key] === undefined) fail(`is missing "${key}".`);
    if (s.additionalProperties !== true) for (const key of Object.keys(v)) if (!Object.prototype.hasOwnProperty.call(props, key)) fail(`has an unknown field "${key}".`);
    for (const [key, sub] of Object.entries(props)) if (v[key] !== undefined) walk(sub, v[key], `${at}.${key}`, errors);
  }
}

module.exports = { check, MAX_ERRORS };
