/** Coerce MCP args for hosts that send numbers as strings (e.g. some LM Studio paths). */

export function asBoolean(value: unknown, field: string): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  throw new Error(`Invalid ${field}: must be a boolean`);
}

export function asPositiveInt(value: unknown, field: string): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const n = Number.parseInt(value, 10);
    if (n >= 1) {
      return n;
    }
  }
  throw new Error(`Invalid ${field}: must be a positive integer`);
}

export function optionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return asPositiveInt(value, field);
}

export function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  throw new Error("Invalid string field");
}

export function optionalStringArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("tags must be an array of strings");
  }
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error("tags must be an array of strings");
    }
  }
  return value;
}
