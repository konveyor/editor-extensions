import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import yaml from "js-yaml";
import { renderPrompt } from "../src/registry.js";
import type { PromptId } from "../src/templates.js";

// Every prompt that names the migration has to point the model the right way.
// A targets-only profile once rendered "migrating code from quarkus", which
// tells the model the opposite of what the user asked for, and every other
// check passed because the fixtures always had both a source and a target.
//
// This renders each template that takes the migration labels for every label
// shape a profile can have, and fails on any sentence that puts a target after
// "from" or a source after "to".

const renderAny = renderPrompt as (id: PromptId, context: Record<string, unknown>) => string;

const SOURCE = "legacy-source-label";
const TARGET = "modern-target-label";

const SHAPES = [
  { shape: "sources and targets", migrationSources: [SOURCE], migrationTargets: [TARGET] },
  { shape: "targets only", migrationSources: [], migrationTargets: [TARGET] },
  { shape: "sources only", migrationSources: [SOURCE], migrationTargets: [] },
  { shape: "no labels", migrationSources: [], migrationTargets: [] },
];

const manifest = yaml.load(readFileSync(resolve(process.cwd(), "manifest.yaml"), "utf8")) as {
  templates: Array<{ id: PromptId; variables?: string[] }>;
};

const directional = manifest.templates.filter(
  (t) => t.variables?.includes("migrationSources") && t.variables?.includes("migrationTargets"),
);

// Placeholder values for the variables that do not carry the migration.
function contextFor(variables: string[], shape: (typeof SHAPES)[number]): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  for (const v of variables) {
    context[v] = ["inputIncidents", "hints"].includes(v) ? [] : `<${v}>`;
  }
  context.programmingLanguage = "Java";
  context.migrationSources = shape.migrationSources;
  context.migrationTargets = shape.migrationTargets;
  return context;
}

// The text around each occurrence of `label`, for the failure message.
function contexts(rendered: string, label: string): string[] {
  const out: string[] = [];
  let i = rendered.indexOf(label);
  while (i !== -1) {
    out.push(rendered.slice(Math.max(0, i - 60), i + label.length + 20).replace(/\s+/g, " "));
    i = rendered.indexOf(label, i + 1);
  }
  return out;
}

describe("migration direction in rendered prompts", () => {
  it("covers the templates that name the migration", () => {
    expect(directional.length).toBeGreaterThan(0);
  });

  describe.each(directional.map((t) => [t.id, t] as const))("%s", (_id, template) => {
    it.each(SHAPES.map((s) => [s.shape, s] as const))("%s", (_shape, shape) => {
      const rendered = renderAny(template.id, contextFor(template.variables ?? [], shape));

      // Every label the profile has must reach the prompt...
      if (shape.migrationTargets.length > 0) {
        expect(contexts(rendered, TARGET).length).toBeGreaterThan(0);
      }
      if (shape.migrationSources.length > 0) {
        expect(contexts(rendered, SOURCE).length).toBeGreaterThan(0);
      }

      // ...and only ever on its own side of the migration.
      const wrongWay = [
        ...contexts(rendered, TARGET).filter((c) => !c.includes(`to ${TARGET}`)),
        ...contexts(rendered, SOURCE).filter((c) => !c.includes(`from ${SOURCE}`)),
      ];
      expect(wrongWay).toEqual([]);

      // With no labels the sentence must still read: no dangling preposition.
      expect(rendered).not.toMatch(/\b(from|to)\s*[.,]/);
      expect(rendered).not.toMatch(/\b(from|to)\s*$/);
    });
  });
});
