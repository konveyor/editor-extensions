import winston from "winston";

export interface BoundedLogOptions {
  /** Objects nested deeper than this are replaced by a placeholder. */
  maxDepth: number;
  /** Strings longer than this are cut and annotated with the dropped length. */
  maxStringLength: number;
  /** Arrays, sets and maps keep this many entries. */
  maxEntries: number;
  /** Objects keep this many own enumerable keys. */
  maxKeys: number;
  /** Hard cap on the number of values visited for a single log record. */
  maxNodes: number;
}

export const DEFAULT_BOUNDED_LOG_OPTIONS: BoundedLogOptions = {
  maxDepth: 5,
  maxStringLength: 16 * 1024,
  maxEntries: 50,
  maxKeys: 100,
  maxNodes: 2000,
};

/**
 * Returns a JSON friendly copy of `value` whose size is bounded by `options`.
 *
 * Loggers serialize whatever they are handed. Passing a tree node, a store or
 * a response object can drag in a whole analysis result, and JSON.stringify
 * then either throws "Invalid string length" or returns a record that is
 * hundreds of megabytes long. Cycles and BigInt values throw as well.
 */
export function boundLogValue(
  value: unknown,
  options: BoundedLogOptions = DEFAULT_BOUNDED_LOG_OPTIONS,
): unknown {
  return createBounder(options).bound(value);
}

/**
 * Returns a function that bounds values like boundLogValue, with one maxNodes
 * budget shared by every call. boundedLogFormat uses one per log record, so
 * the budget covers the whole record and not each of its fields.
 */
function createBounder(options: BoundedLogOptions): {
  bound: (value: unknown) => unknown;
  spent: () => boolean;
} {
  const ancestors = new Set<object>();
  let nodes = 0;
  const spent = () => nodes >= options.maxNodes;

  const visit = (current: unknown, depth: number): unknown => {
    nodes += 1;
    if (nodes > options.maxNodes) {
      return "[Truncated]";
    }

    switch (typeof current) {
      case "string":
        return current.length > options.maxStringLength
          ? `${current.slice(0, options.maxStringLength)}... [${current.length - options.maxStringLength} more characters]`
          : current;
      case "bigint":
        return current.toString();
      case "function":
        return `[Function ${current.name || "anonymous"}]`;
      case "symbol":
        return current.toString();
      case "object":
        break;
      default:
        return current;
    }

    if (current === null) {
      return null;
    }
    const obj = current as object;
    if (ancestors.has(obj)) {
      return "[Circular]";
    }
    if (depth >= options.maxDepth) {
      return Array.isArray(obj) ? `[Array(${obj.length})]` : "[Object]";
    }

    ancestors.add(obj);
    try {
      if (obj instanceof Date) {
        return Number.isNaN(obj.getTime()) ? "Invalid Date" : obj.toISOString();
      }
      if (obj instanceof Error) {
        return {
          name: obj.name,
          message: visit(obj.message, depth + 1),
          stack: visit(obj.stack, depth + 1),
        };
      }
      if (Array.isArray(obj)) {
        return boundEntries(obj, depth);
      }
      if (obj instanceof Set) {
        return boundIterable(obj.values(), obj.size, depth);
      }
      if (obj instanceof Map) {
        return boundIterable(obj.entries(), obj.size, depth);
      }

      try {
        const toJSON = (obj as { toJSON?: unknown }).toJSON;
        if (typeof toJSON === "function") {
          return visit(toJSON.call(obj), depth + 1);
        }
      } catch {
        return "[Unserializable]";
      }

      const out: Record<string, unknown> = {};
      const keys = Object.keys(obj);
      for (const key of keys.slice(0, options.maxKeys)) {
        if (spent()) {
          out[key] = "[Truncated]";
          break;
        }
        try {
          out[key] = visit((obj as Record<string, unknown>)[key], depth + 1);
        } catch {
          out[key] = "[Unreadable]";
        }
      }
      if (keys.length > options.maxKeys) {
        out["..."] = `${keys.length - options.maxKeys} more keys`;
      }
      return out;
    } finally {
      ancestors.delete(obj);
    }
  };

  const boundEntries = (entries: unknown[], depth: number): unknown[] =>
    boundIterable(entries.values(), entries.length, depth);

  // Visits at most maxEntries values of the iterator, so a large Map or Set is
  // never copied as a whole.
  const boundIterable = (values: Iterator<unknown>, size: number, depth: number): unknown[] => {
    const out: unknown[] = [];
    for (
      let next = values.next();
      !next.done && out.length < options.maxEntries;
      next = values.next()
    ) {
      if (spent()) {
        out.push("[Truncated]");
        break;
      }
      out.push(visit(next.value, depth + 1));
    }
    if (size > options.maxEntries) {
      out.push(`... ${size - options.maxEntries} more items`);
    }
    return out;
  };

  return { bound: (value: unknown) => visit(value, 0), spent };
}

/** Fields that stay in a record after its node budget is spent, next to level. */
const KEPT_FIELDS = ["message", "timestamp"];

/**
 * A winston format that bounds every field of a log record, so that one
 * careless `logger.info("...", { bigObject })` cannot stall the extension host
 * or fill the log file. Place it before `winston.format.json()`.
 */
export const boundedLogFormat = winston.format((info, opts): winston.Logform.TransformableInfo => {
  const options = { ...DEFAULT_BOUNDED_LOG_OPTIONS, ...(opts as Partial<BoundedLogOptions>) };
  // One budget for the whole record, so many fields cannot add up past maxNodes.
  const { bound, spent } = createBounder(options);
  // The message and the timestamp are bounded first so they still get a real
  // value when the other fields use up the budget.
  for (const key of KEPT_FIELDS) {
    if (key in info) {
      info[key] = bound(info[key]);
    }
  }
  let dropped = 0;
  for (const key of Object.keys(info)) {
    if (key === "level" || KEPT_FIELDS.includes(key)) {
      continue;
    }
    if (spent()) {
      delete info[key];
      dropped += 1;
      continue;
    }
    info[key] = bound(info[key]);
  }
  if (dropped > 0) {
    info["..."] = `[Truncated: ${dropped} more fields dropped]`;
  }
  return info;
});
