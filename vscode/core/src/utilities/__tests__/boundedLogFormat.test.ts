import expect from "expect";
import { Writable } from "stream";
import winston from "winston";

import {
  boundedLogFormat,
  boundLogValue,
  DEFAULT_BOUNDED_LOG_OPTIONS,
  type BoundedLogOptions,
} from "../boundedLogFormat";

/**
 * Regression tests for the "Invalid string length" error that
 * `konveyor-core.openAnalysisDetails` threw when it logged a whole tree item.
 * The item held the issues model, so the logger tried to serialize every
 * incident of the analysis in a single record.
 */

const small: BoundedLogOptions = {
  maxDepth: 3,
  maxStringLength: 10,
  maxEntries: 3,
  maxKeys: 3,
  maxNodes: 1000,
};

function captureLogger(options?: Partial<BoundedLogOptions>, timestamp = false) {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk).trimEnd());
      callback();
    },
  });
  const logger = winston.createLogger({
    format: winston.format.combine(
      ...(timestamp ? [winston.format.timestamp()] : []),
      winston.format.errors({ stack: true }),
      boundedLogFormat(options),
      winston.format.json(),
    ),
    transports: [new winston.transports.Stream({ stream })],
  });
  return { logger, lines };
}

/** Mimics IncidentTypeItem: a node that points back at a model holding every node. */
function buildIssuesModel(fileCount: number, referencesPerFile: number) {
  const model: { files: unknown[] } = { files: [] };
  for (let i = 0; i < fileCount; i++) {
    const file = {
      uri: `file:///workspace/node_modules/pkg-${i}/index.js`,
      model,
      references: Array.from({ length: referencesPerFile }, (_, n) => ({
        incident: { lineNumber: n, message: "x".repeat(200) },
      })),
    };
    model.files.push(file);
  }
  return { msg: "Replace deprecated API", files: model.files, model };
}

describe("boundLogValue", () => {
  it("passes primitives through unchanged", () => {
    expect(boundLogValue(42, small)).toBe(42);
    expect(boundLogValue(true, small)).toBe(true);
    expect(boundLogValue(null, small)).toBeNull();
    expect(boundLogValue(undefined, small)).toBeUndefined();
    expect(boundLogValue("short", small)).toBe("short");
  });

  it("cuts long strings and says how much was dropped", () => {
    expect(boundLogValue("a".repeat(25), small)).toBe(`${"a".repeat(10)}... [15 more characters]`);
  });

  it("keeps the first entries of a long array and counts the rest", () => {
    expect(boundLogValue([1, 2, 3, 4, 5], small)).toEqual([1, 2, 3, "... 2 more items"]);
  });

  it("keeps the first keys of a wide object and counts the rest", () => {
    expect(boundLogValue({ a: 1, b: 2, c: 3, d: 4, e: 5 }, small)).toEqual({
      a: 1,
      b: 2,
      c: 3,
      "...": "2 more keys",
    });
  });

  it("replaces objects below the depth limit with a placeholder", () => {
    const value = { l1: { l2: { l3: { l4: "deep" } }, arr: [[[1]]] } };
    expect(boundLogValue(value, small)).toEqual({
      l1: { l2: { l3: "[Object]" }, arr: ["[Array(1)]"] },
    });
  });

  it("marks cycles instead of recursing", () => {
    const a: Record<string, unknown> = { name: "a" };
    a.self = a;
    a.list = [a];
    expect(boundLogValue(a, small)).toEqual({
      name: "a",
      self: "[Circular]",
      list: ["[Circular]"],
    });
  });

  it("does not call a shared, non cyclic object circular", () => {
    const shared = { n: 1 };
    expect(boundLogValue({ x: shared, y: shared }, small)).toEqual({ x: { n: 1 }, y: { n: 1 } });
  });

  it("serializes BigInt, which JSON.stringify rejects", () => {
    expect(boundLogValue({ size: BigInt("9007199254740993") }, small)).toEqual({
      size: "9007199254740993",
    });
  });

  it("keeps the useful parts of an Error", () => {
    const err = new TypeError("boom");
    const out = boundLogValue({ err }, DEFAULT_BOUNDED_LOG_OPTIONS) as {
      err: { name: string; message: string; stack: string };
    };
    expect(out.err.name).toBe("TypeError");
    expect(out.err.message).toBe("boom");
    expect(out.err.stack).toContain("boom");
  });

  it("honours toJSON and survives one that throws", () => {
    const uriLike = { toJSON: () => ({ scheme: "file", path: "/a" }) };
    const broken = {
      toJSON: () => {
        throw new Error("nope");
      },
    };
    expect(boundLogValue({ uriLike, broken }, small)).toEqual({
      uriLike: { scheme: "file", path: "/a" },
      broken: "[Unserializable]",
    });
  });

  it("survives a getter that throws", () => {
    const value = {
      ok: 1,
      get bad(): number {
        throw new Error("nope");
      },
    };
    expect(boundLogValue(value, small)).toEqual({ ok: 1, bad: "[Unreadable]" });
  });

  it("renders maps, sets, dates and functions", () => {
    const out = boundLogValue(
      {
        m: new Map([["k", 1]]),
        s: new Set([1, 2]),
        d: new Date("2026-01-02T03:04:05.000Z"),
        f: function named() {},
      },
      { ...small, maxKeys: 10 },
    );
    expect(out).toEqual({
      m: [["k", 1]],
      s: [1, 2],
      d: "2026-01-02T03:04:05.000Z",
      f: "[Function named]",
    });
  });

  it("stops visiting once the node budget is spent", () => {
    const wide = Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => 1));
    const out = JSON.stringify(
      boundLogValue(wide, { ...small, maxEntries: 10, maxDepth: 5, maxNodes: 15 }),
    );
    expect(out).toContain("[Truncated]");
  });

  it("reads only the kept entries of a large map or set", () => {
    let read = 0;
    const counted = function* <T>(values: Iterable<T>) {
      for (const v of values) {
        read += 1;
        yield v;
      }
    };
    const map = new Map(Array.from({ length: 100000 }, (_, i) => [i, i] as [number, number]));
    const set = new Set(Array.from({ length: 100000 }, (_, i) => i));
    const mapEntries = map.entries.bind(map);
    const setValues = set.values.bind(set);
    map.entries = () => counted(mapEntries()) as MapIterator<[number, number]>;
    set.values = () => counted(setValues()) as SetIterator<number>;

    expect(boundLogValue({ map, set }, small)).toEqual({
      map: [[0, 0], [1, 1], [2, 2], "... 99997 more items"],
      set: [0, 1, 2, "... 99997 more items"],
    });
    expect(read).toBeLessThanOrEqual(2 * (small.maxEntries + 1));
  });
});

describe("boundedLogFormat", () => {
  it("keeps ordinary records intact", () => {
    const { logger, lines } = captureLogger();
    logger.info("Registering provider: java", { name: "java", capabilities: ["a", "b"] });
    expect(JSON.parse(lines[0])).toEqual({
      level: "info",
      message: "Registering provider: java",
      name: "java",
      capabilities: ["a", "b"],
    });
  });

  it("keeps a logged Error's message and stack", () => {
    const { logger, lines } = captureLogger();
    logger.error("analysis failed", new Error("provider crashed"));
    const record = JSON.parse(lines[0]);
    expect(record.message).toContain("provider crashed");
    expect(record.stack).toContain("provider crashed");
  });

  it("bounds a record built from a tree item that points at the whole model", () => {
    const item = buildIssuesModel(20000, 5);
    const { logger, lines } = captureLogger();
    logger.info("Open details for item", { item });
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBeLessThan(100000);
    const record = JSON.parse(lines[0]);
    expect(record.message).toBe("Open details for item");
    expect(record.item.msg).toBe("Replace deprecated API");
  });

  it("logs a very large message string without throwing", () => {
    const { logger, lines } = captureLogger({ maxStringLength: 100 });
    logger.info("y".repeat(5000));
    expect(JSON.parse(lines[0]).message).toContain("more characters");
  });

  it("shares one node budget across all fields of a record", () => {
    const { logger, lines } = captureLogger({
      ...small,
      maxEntries: 10,
      maxKeys: 20,
      maxNodes: 30,
    });
    const field = () => Array.from({ length: 10 }, () => 1);
    const meta: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) {
      meta[`f${i}`] = field();
    }
    logger.info("many fields", meta);
    const record = JSON.parse(lines[0]);
    const kept = Object.keys(meta)
      .flatMap((key) => (Array.isArray(record[key]) ? record[key] : [record[key]]))
      .filter((v: unknown) => v === 1).length;
    expect(kept).toBeLessThan(30);
    expect(lines[0]).toContain("[Truncated]");
  });

  it("drops the fields left after the budget is spent and writes one marker", () => {
    const { logger, lines } = captureLogger({ maxNodes: 50 });
    const meta: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i++) {
      meta[`field${i}`] = i;
    }
    logger.info("huge record", meta);
    const record = JSON.parse(lines[0]);
    expect(record.level).toBe("info");
    expect(record.message).toBe("huge record");
    expect(Object.keys(record).length).toBeLessThan(100);
    expect(record["..."]).toMatch(/more fields dropped/);
    expect(lines[0].match(/more fields dropped/g)).toHaveLength(1);
  });

  it("keeps the timestamp of a record whose budget is spent", () => {
    // Same format order as the extension logger: the timestamp is added first
    // and ends up as the last key of the record.
    const { logger, lines } = captureLogger({ maxNodes: 50 }, true);
    const meta: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i++) {
      meta[`field${i}`] = i;
    }
    logger.info("huge record", meta);
    const record = JSON.parse(lines[0]);
    expect(record.message).toBe("huge record");
    expect(Number.isNaN(Date.parse(record.timestamp))).toBe(false);
    // The message and the timestamp use two nodes, 48 fields use the rest.
    expect(record.field47).toBe(47);
    expect(record.field48).toBeUndefined();
    expect(record["..."]).toBe("[Truncated: 4952 more fields dropped]");
  });

  it("does not throw when a top level value has a throwing toJSON getter", () => {
    const { logger, lines } = captureLogger();
    const hostile = {
      get toJSON(): never {
        throw new Error("boom");
      },
    };
    logger.info("hostile", { hostile, after: "still here" });
    const record = JSON.parse(lines[0]);
    expect(record.hostile).toBe("[Unserializable]");
    expect(record.after).toBe("still here");
  });

  it("does not touch the level", () => {
    const { logger, lines } = captureLogger({ maxStringLength: 2 });
    logger.warn("hello");
    expect(JSON.parse(lines[0]).level).toBe("warn");
  });
});
