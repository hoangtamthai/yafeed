type EnvErrors = Record<string, string[]>;

const errors: EnvErrors = {};

const addError = (errorMap: EnvErrors, key: string, message: string) => {
  (errorMap[key] ??= []).push(message);
};

const flushErrors = (errorMap: EnvErrors) => {
  if (Object.keys(errorMap).length > 0) {
    console.error("Invalid .env", errorMap);
    process.exit(1);
  }
};

const emptyToUndefined = (val: unknown): unknown =>
  typeof val === "string" && val.trim() === "" ? undefined : val;

const booleanEnv = (
  key: string,
  defaultValue: boolean,
  errorMap: EnvErrors = errors,
): boolean => {
  const val = process.env[key];
  if (val === undefined) return defaultValue;

  const normalized = val.trim().toLowerCase();
  if (
    normalized === "" ||
    normalized === "false" ||
    normalized === "0" ||
    normalized === "no" ||
    normalized === "off"
  ) {
    return false;
  }
  if (
    normalized === "true" ||
    normalized === "1" ||
    normalized === "yes" ||
    normalized === "on"
  ) {
    return true;
  }

  addError(errorMap, key, `Invalid boolean "${val}"`);
  return defaultValue;
};

const parseFiniteNumber = (
  key: string,
  raw: unknown,
  min: number | undefined,
  max: number | undefined,
  errorMap: EnvErrors,
): number | null => {
  const str = typeof raw === "string" ? raw.trim() : String(raw);
  const num = Number(str);

  if (!Number.isFinite(num)) {
    addError(errorMap, key, `Invalid number "${str}"`);
    return null;
  }
  if (min !== undefined && num < min) {
    addError(errorMap, key, `Must be >= ${min}`);
    return null;
  }
  if (max !== undefined && num > max) {
    addError(errorMap, key, `Must be <= ${max}`);
    return null;
  }

  return num;
};

const numberEnv = (
  key: string,
  defaultValue: number,
  min?: number,
  max?: number,
  errorMap: EnvErrors = errors,
): number => {
  const raw = emptyToUndefined(process.env[key]);
  if (raw === undefined) return defaultValue;

  return parseFiniteNumber(key, raw, min, max, errorMap) ?? defaultValue;
};

const optionalNumberEnv = (
  key: string,
  min?: number,
  max?: number,
  errorMap: EnvErrors = errors,
): number | null => {
  const raw = emptyToUndefined(process.env[key]);
  if (raw === undefined) return null;

  return parseFiniteNumber(key, raw, min, max, errorMap);
};

const nonEmptyStringEnv = (key: string, defaultValue: string): string => {
  const raw = emptyToUndefined(process.env[key]);
  if (raw === undefined) return defaultValue;

  return typeof raw === "string" ? raw.trim() : String(raw);
};

const optionalStringEnv = (key: string): string | null => {
  const raw = emptyToUndefined(process.env[key]);
  if (raw === undefined) return null;

  return typeof raw === "string" ? raw.trim() : String(raw);
};

const enumEnv = <T extends string>(
  key: string,
  values: readonly T[],
  defaultValue: T,
  errorMap: EnvErrors = errors,
): T => {
  const raw = emptyToUndefined(process.env[key]);
  if (raw === undefined) return defaultValue;

  const str = typeof raw === "string" ? raw.trim() : String(raw);
  if ((values as readonly string[]).includes(str)) {
    return str as T;
  }

  addError(
    errorMap,
    key,
    `Invalid value "${str}" (expected one of: ${values.join(", ")})`,
  );
  return defaultValue;
};

export const readSourceEnv = <T extends string>(
  name: string,
  targets: readonly T[],
  defaultInterval: number,
  defaultTarget: T = targets[0],
): { readonly target: T; readonly interval: number } => {
  const prefix = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const sourceErrors: EnvErrors = {};
  const target = enumEnv(`${prefix}_TARGET`, targets, defaultTarget, sourceErrors);
  const interval = numberEnv(`${prefix}_INTERVAL`, defaultInterval, 0, undefined, sourceErrors);
  flushErrors(sourceErrors);

  return { target, interval };
};

const parsed = {
  // Server configuration
  HOST: nonEmptyStringEnv("HOST", "127.0.0.1"),
  PORT: numberEnv("PORT", 8787, 1, 65535),
  DB_PATH: optionalStringEnv("DB_PATH"),
  NO_AUTO_REFRESH: booleanEnv("NO_AUTO_REFRESH", false),

  // Browser automation (optional; required for live fetching)
  SQ_BIN: nonEmptyStringEnv("SQ_BIN", "sq"),
  SQ_PORT: optionalNumberEnv("SQ_PORT", 1, 65535),
  SQ_IDENTITY: optionalStringEnv("SQ_IDENTITY"),
  ARDIA_BIN: optionalStringEnv("ARDIA_BIN"),
  NO_OPEN_EXTENSION: booleanEnv("NO_OPEN_EXTENSION", false),

  // Sources
  X_TARGET: enumEnv(
    "X_TARGET",
    ["auto", "ardia", "headless", "extension"] as const,
    "auto",
  ),
  X_INTERVAL: numberEnv("X_INTERVAL", 20, 0),
  THREADS_TARGET: enumEnv(
    "THREADS_TARGET",
    ["auto", "headless", "extension"] as const,
    "auto",
  ),
  THREADS_INTERVAL: numberEnv("THREADS_INTERVAL", 60, 0),
} as const;

// Validate process.env
flushErrors(errors);

export const ENV = parsed;
