import { configRegister, parseReviewConfig, type ReviewConfig } from '../../src/config.js';
import { runLimits, withRunLimits } from '../../src/limits.js';

/** A v1 config document setting each `limits.<group>.<name>` field given. */
export function settingsDocument(settings: Readonly<Record<string, number>>, extra: object = {}) {
  const limits: Record<string, Record<string, number>> = {};
  for (const [field, value] of Object.entries(settings)) {
    const [, group, name] = field.split('.');
    (limits[group] ??= {})[name] = value;
  }
  return { version: 1, ...extra, limits };
}

/**
 * Runs `work` as a review would after reading a config with these settings: the config is parsed,
 * and the run evaluates the register built from it (SPEC-limit-register section 5, L12, #384).
 */
export function atSettings<T>(
  settings: Readonly<Record<string, number>>,
  work: (config: ReviewConfig) => T,
  extra: object = {},
): T {
  const parsed = parseReviewConfig(JSON.stringify(settingsDocument(settings, extra)));
  if (!parsed.ok) throw new Error(`invalid settings: ${JSON.stringify(parsed.error)}`);
  const { definitions } = runLimits();
  const register = configRegister(parsed.config, definitions);
  return withRunLimits({ definitions, register }, () => work(parsed.config));
}

/** A change large enough that every scaled research share reaches its ceiling. */
export const LARGE_CHANGE = Object.freeze({
  direct: 128,
  transitive: 128,
  added: 128,
  removed: 128,
  eligible: Object.freeze({
    malware: 128,
    publishTimes: 128,
    registry: 128,
    metadata: 128,
    upstream: 128,
  }),
});
