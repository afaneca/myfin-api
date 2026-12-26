const SENSITIVE_KEY = /password|otp|sessionkey|token/i;
const MASK = '***';
// "key": "value" pairs in JSON text, such as a stringified request body
const SENSITIVE_JSON_PAIR =
  /("[^"]*(?:password|otp|sessionkey|token)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;

const maskSensitiveText = (text: string) => text.replace(SENSITIVE_JSON_PAIR, `$1"${MASK}"`);

/**
 * Returns a copy of the value with passwords, codes and session keys replaced by ***.
 */
const maskSensitiveValues = (value: unknown, seen = new WeakSet<object>()): unknown => {
  if (typeof value === 'string') return maskSensitiveText(value);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) return value.map((item) => maskSensitiveValues(item, seen));

  const masked: Record<string, unknown> =
    value instanceof Error
      ? Object.create(Object.getPrototypeOf(value), {
          message: { value: maskSensitiveText(value.message), writable: true },
          stack: { value: value.stack && maskSensitiveText(value.stack), writable: true },
        })
      : {};
  // Validation errors name the field in `key` and hold what was sent in `value`
  const record = value as Record<string, unknown>;
  const holdsSensitiveValue = typeof record.key === 'string' && SENSITIVE_KEY.test(record.key);

  for (const [key, item] of Object.entries(record)) {
    masked[key] =
      SENSITIVE_KEY.test(key) || (holdsSensitiveValue && key === 'value')
        ? MASK
        : maskSensitiveValues(item, seen);
  }
  return masked;
};

const logsAreEnabled = () => process.env.LOGGING === 'true';

const addLog = (logMessage: unknown, forceDisplay = false) => {
  if (logsAreEnabled() || forceDisplay) {
    // eslint-disable-next-line no-console
    console.log(maskSensitiveValues(logMessage));
  }
};

const addStringifiedLog = (logMessage: unknown, forceDisplay = false) => {
  if (logsAreEnabled() || forceDisplay) {
    addLog(JSON.stringify(maskSensitiveValues(logMessage)), forceDisplay);
  }
};

// eslint-disable-next-line import/prefer-default-export
export default { addLog, addStringifiedLog, maskSensitiveValues };
