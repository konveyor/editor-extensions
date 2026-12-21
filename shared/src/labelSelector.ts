// Only id/name/labelSelector are read here; the structural type accepts both
// AnalysisProfile and its DeepImmutable form from the extension state.
const KONVEYOR_IO = "konveyor.io";

/**
 * Returns the (optional) namespace of a label, e.g. "konveyor.io" for
 * "konveyor.io/source=java-ee". Mirrors Go's Label.Namespace().
 */
function labelNamespace(label: string): string {
  const parts = label.split("/");
  return parts.length > 1 ? parts[0] : "";
}

/**
 * Returns the name of a label, e.g. "source" for "konveyor.io/source=java-ee".
 * Mirrors Go's Label.Name(): everything after the last "/", up to the "=".
 */
function labelName(label: string): string {
  const slash = label.lastIndexOf("/");
  const base = slash === -1 ? label : label.slice(slash + 1);
  return base.split("=")[0];
}

/** Joins operands, parenthesizing only when there is more than one. */
function join(operator: string, operands: string[]): string {
  const packed = operands.filter((s) => s.length > 0);
  switch (packed.length) {
    case 0:
      return "";
    case 1:
      return packed[0];
    default:
      return `(${packed.join(operator)})`;
  }
}

/** Joins operands and negates the result. */
function notjoin(operator: string, operands: string[]): string {
  const packed = operands.filter((s) => s.length > 0);
  switch (packed.length) {
    case 0:
      return "";
    case 1:
      return `!${packed[0]}`;
    default:
      return `!(${packed.join(operator)})`;
  }
}

/**
 * De-duplicates and sorts.
 *
 * The Hub builds a bundle's `rules.labels.included` by ranging over a Go map
 * (ApBundle.expandIncluded), so the order it arrives in changes from one request
 * to the next. Sorting keeps the selector we derive stable, which matters
 * because it gets written into the workspace at
 * .konveyor/hub-profiles/<id>/profile.yaml on every sync. Order carries no
 * meaning in a selector, `(a||b)` and `(b||a)` match the same rules.
 */
const normalize = (list: string[]): string[] => [...new Set(list)].sort();

/**
 * Builds a label selector from a Hub analysis profile's included/excluded labels.
 *
 * This is a faithful port of RuleSelector.String() in tackle2-addon-analyzer
 * (cmd/rules.go). Source and target labels are NOT simply OR-ed together: they
 * are partitioned and AND-ed, because the pair encodes a migration path
 * ("from these sources, to these targets"). OR-ing them instead pulls in rules
 * for unrelated destinations.
 *
 * The Hub flattens target labels into `rules.labels.included` when it builds a
 * profile bundle (ApBundle.expandIncluded), so the source/target split has to be
 * recovered here from the label names.
 *
 *   (other...) || ((sources...) && (targets...)) && !(excluded...)
 *
 * Keep this in sync with the Hub: if the two disagree, an analysis run in the
 * IDE reports a different set of issues than the same profile run on the Hub.
 */
export function buildLabelSelectorFromLabels(included: string[], excluded: string[] = []): string {
  const other: string[] = [];
  const sources: string[] = [];
  const targets: string[] = [];

  for (const label of normalize(included)) {
    if (labelNamespace(label) !== KONVEYOR_IO) {
      other.push(label);
      continue;
    }
    switch (labelName(label)) {
      case "source":
        sources.push(label);
        break;
      case "target":
        targets.push(label);
        break;
      default:
        other.push(label);
    }
  }

  const ands = [join("||", sources), join("||", targets)];

  let selector = join("||", other);
  selector = join("||", [selector, join("&&", ands)]);
  selector = join("&&", [selector, notjoin("||", normalize(excluded))]);

  return selector;
}

/**
 * Builds a label selector string from arrays of source and target technologies
 * @param sources Array of source technology identifiers
 * @param targets Array of target technology identifiers
 * @returns Label selector string following the format: (targets) && (sources) || (discovery)
 */
export function buildLabelSelector(sources: string[], targets: string[]): string {
  const sourcesPart = sources.map((s) => `konveyor.io/source=${s}`).join(" || ");
  const targetsPart = targets.map((t) => `konveyor.io/target=${t}`).join(" || ");

  // If neither is selected, fall back to "discovery"
  if (!sourcesPart && !targetsPart) {
    return "(discovery)";
  }

  // If only targets are selected, return targets OR discovery
  if (targetsPart && !sourcesPart) {
    return `(${targetsPart}) || (discovery)`;
  }

  // If only sources are selected, return sources OR discovery
  if (sourcesPart && !targetsPart) {
    return `(${sourcesPart}) || (discovery)`;
  }

  // If both are selected, AND sources with targets, then OR with discovery
  return `(${targetsPart}) && (${sourcesPart}) || (discovery)`;
}

/**
 * The migration a profile asks for, as the source and target labels in its
 * selector. Templates phrase the direction from these, so a profile with only
 * targets reads "to quarkus" and never "from quarkus".
 */
export interface MigrationLabels {
  sources: string[];
  targets: string[];
}

/**
 * Recovers the positive source and target labels from a profile's label
 * selector, e.g. sources ["eap7"] and targets ["eap82", "openjdk21+"] for
 * "(konveyor.io/target=eap82 || konveyor.io/target=openjdk21+) &&
 *  (konveyor.io/source=eap7) || (discovery)".
 */
export function parseMigrationLabels(labelSelector: string | undefined): MigrationLabels {
  const labels: MigrationLabels = { sources: [], targets: [] };
  if (!labelSelector) {
    return labels;
  }

  // Excluded labels must not leak into the prompt as a migration direction, so
  // drop negated operands first. The selector dialect never nests parentheses
  // (join() only wraps flat operands), so cutting at the first ")" is enough.
  const positive = labelSelector.replace(/!\([^)]*\)/g, " ").replace(/![^\s)&|]+/g, " ");

  const labelPattern = /konveyor\.io\/(source|target)=([^\s)&|]+)/g;
  let match: RegExpExecArray | null;
  while ((match = labelPattern.exec(positive)) !== null) {
    const list = match[1] === "source" ? labels.sources : labels.targets;
    if (!list.includes(match[2])) {
      list.push(match[2]);
    }
  }
  return labels;
}

/**
 * The direction as prose, for the places that are not governed templates (the
 * goose prompt, logs): "from eap7 to eap8", "to quarkus", "from java-ee", or ""
 * when the profile carries no source or target labels.
 */
export function formatMigrationDirection({ sources, targets }: MigrationLabels): string {
  const parts: string[] = [];
  if (sources.length > 0) {
    parts.push(`from ${sources.join(", ")}`);
  }
  if (targets.length > 0) {
    parts.push(`to ${targets.join(", ")}`);
  }
  return parts.join(" ");
}

/**
 * Resolves the migration for a Get Solution run.
 *
 * The incidents carry the name of the profile that produced them, so prefer
 * that profile over the currently active one in case it changed since the
 * analysis ran. The profile name itself never stands in for a direction: a
 * profile without source or target labels gives an empty migration.
 */
export function resolveMigrationLabels(
  profileName: string | undefined,
  profiles:
    | readonly { readonly id: string; readonly name: string; readonly labelSelector: string }[]
    | undefined,
  activeProfileId: string | null | undefined,
): MigrationLabels {
  const profile =
    profiles?.find((p) => p.name === profileName) ??
    profiles?.find((p) => p.id === activeProfileId);
  return parseMigrationLabels(profile?.labelSelector);
}
