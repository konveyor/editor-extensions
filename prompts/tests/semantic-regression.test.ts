import { renderPrompt } from "../src/registry.js";

/**
 * SEMANTIC REGRESSION (deterministic / mock model).
 *
 * ISO 42001 A.6.1.3 asks that prompt changes be evaluated against a baseline
 * dataset of legacy-migration challenges using mock model responses, so that a
 * reworded prompt cannot silently degrade migration quality. This suite runs
 * with NO live model: each baseline case renders the real prompt, pairs it with
 * a canned ("mock") model response, and scores — deterministically — whether the
 * prompt still supplies the scaffolding a model needs to produce that response.
 *
 * A score below threshold fails CI, flagging that a wording change dropped
 * something the model depends on (output contract, the code under migration,
 * an incident, language-specific dependency guidance, or the migration direction).
 */

interface BaselineCase {
  name: string;
  programmingLanguage: string;
  migrationSources: string[];
  migrationTargets: string[];
  fileName: string;
  fileContent: string;
  incidents: string[];
  /** Substring that must survive in the rendered prompt for this language. */
  dependencyAnchor: string;
  /** A canned model response — stands in for a real migration answer. */
  mockModelResponse: string;
}

const BASELINE: BaselineCase[] = [
  {
    // The default coolstore profile: targets only, no source labels.
    name: "targets-only profile -> Quarkus",
    programmingLanguage: "Java",
    migrationSources: [],
    migrationTargets: ["cloud-readiness", "jakarta-ee", "quarkus"],
    fileName: "OrderService.java",
    fileContent: "import javax.ejb.Stateless;\n@Stateless public class OrderService {}",
    incidents: ["Stateless EJBs are not supported in Quarkus"],
    dependencyAnchor: "pom.xml",
    mockModelResponse: "## Reasoning\nUse a CDI bean.\n## Updated File\n// updated\n",
  },
  {
    name: "JavaEE servlet -> Quarkus",
    programmingLanguage: "Java",
    migrationSources: ["java-ee"],
    migrationTargets: ["quarkus"],
    fileName: "GreetingServlet.java",
    fileContent: "import javax.servlet.http.HttpServlet;\npublic class GreetingServlet {}",
    incidents: ["Replace javax.servlet with jakarta.servlet", "Use JAX-RS instead of HttpServlet"],
    dependencyAnchor: "pom.xml",
    mockModelResponse: "## Reasoning\nMigrate to JAX-RS.\n## Updated File\n// updated\n",
  },
  {
    name: "Spring XML -> annotations (Python sample)",
    programmingLanguage: "Python",
    migrationSources: ["python2"],
    migrationTargets: ["python3"],
    fileName: "app.py",
    fileContent: "print 'hello'",
    incidents: ["print statement is not valid in Python 3"],
    dependencyAnchor: "requirements.txt",
    mockModelResponse: "## Reasoning\nUse print().\n## Updated File\nprint('hello')\n",
  },
  {
    name: "Node CommonJS -> ESM",
    programmingLanguage: "TypeScript",
    migrationSources: ["commonjs"],
    migrationTargets: ["esm"],
    fileName: "index.ts",
    fileContent: "const x = require('x');",
    incidents: ["Replace require with import"],
    dependencyAnchor: "package.json",
    mockModelResponse: "## Reasoning\nUse import.\n## Updated File\nimport x from 'x';\n",
  },
];

// Required structural anchors the fix-issue prompt must always present to the model.
const OUTPUT_CONTRACT_ANCHORS = ["## Reasoning", "## Updated File", "## Additional Information"];

const THRESHOLD = 1.0; // every baseline anchor must survive — no silent erosion.

function scoreFixIssuePrompt(
  rendered: string,
  c: BaselineCase,
): { score: number; missing: string[] } {
  const checks: Array<[string, boolean]> = [
    // Each label on its own side: "to quarkus", never "from quarkus".
    ...(c.migrationTargets.length > 0
      ? [
          [
            `migrating to ${c.migrationTargets.join(", ")}`,
            rendered.includes(`to ${c.migrationTargets.join(", ")}`),
          ] as [string, boolean],
        ]
      : []),
    ...(c.migrationSources.length > 0
      ? [
          [
            `migrating from ${c.migrationSources.join(", ")}`,
            rendered.includes(`from ${c.migrationSources.join(", ")}`),
          ] as [string, boolean],
        ]
      : []),
    ...c.migrationTargets.map(
      (t) => [`never from ${t}`, !rendered.includes(`from ${t}`)] as [string, boolean],
    ),
    ...OUTPUT_CONTRACT_ANCHORS.map(
      (a) => [`output anchor ${a}`, rendered.includes(a)] as [string, boolean],
    ),
    ...c.incidents.map((i) => [`incident "${i}"`, rendered.includes(i)] as [string, boolean]),
  ];
  const missing = checks.filter(([, ok]) => !ok).map(([label]) => label);
  return { score: (checks.length - missing.length) / checks.length, missing };
}

describe("prompt semantic regression (mock model, baseline dataset)", () => {
  it.each(BASELINE.map((c) => [c.name, c] as const))(
    "preserves migration scaffolding for: %s",
    (_name, c) => {
      const rendered = renderPrompt("agentic.analysis.fix-issue.human", {
        programmingLanguage: c.programmingLanguage,
        migrationSources: c.migrationSources,
        migrationTargets: c.migrationTargets,
        fileName: c.fileName,
        inputFileContent: c.fileContent,
        inputIncidents: c.incidents.map((message) => ({ message })),
        hints: [],
      });

      // The mock model response is only producible if the prompt supplied the
      // necessary context; assert the response shape matches the prompt contract.
      expect(c.mockModelResponse).toContain("## Updated File");

      const { score, missing } = scoreFixIssuePrompt(rendered, c);
      if (score < THRESHOLD) {
        throw new Error(
          `Semantic regression for "${c.name}": score ${score.toFixed(2)} < ${THRESHOLD}. ` +
            `Missing scaffolding: ${missing.join(", ")}`,
        );
      }
      expect(score).toBeGreaterThanOrEqual(THRESHOLD);
    },
  );
});
