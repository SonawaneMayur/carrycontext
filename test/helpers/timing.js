// @ts-check
// Time limits for the performance tests. Each limit is the target on a developer machine. CI runs
// the suite under coverage on shared runners, several times slower, so there every limit gets the
// same fixed margin: a real slowdown (ten times or more) still fails everywhere.
const SLACK = process.env.CI ? 6 : 1;

/** A time limit in this environment: the target, times the CI margin. @param {number} target */
const within = (target) => target * SLACK;

module.exports = { SLACK, within };
