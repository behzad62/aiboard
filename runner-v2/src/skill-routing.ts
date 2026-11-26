import { skillSourcePrecedence, type SkillMetadata } from "./skill-catalog.js";

export function rankSkillsForTask(
  metadata: readonly SkillMetadata[],
  objective: string,
  requiredCapabilities: readonly string[],
  limit: number
): SkillMetadata[] {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Skill selection limit must be positive.");
  }
  const objectiveTerms = new Set(meaningfulSkillTerms(objective));
  const capabilities = requiredCapabilities.map((capability) => ({
    key: skillKey(capability),
    terms: new Set(skillTerms(capability)),
    descriptionTerms: new Set(
      skillTerms(capability).filter(
        (term) => !GENERIC_CAPABILITY_TERMS.has(term)
      )
    ),
  }));
  const deduplicated = new Map<string, SkillMetadata>();
  for (const skill of metadata) {
    const key = skillKey(skill.name || skill.id.split("/").at(-1) || skill.id);
    const current = deduplicated.get(key);
    if (!current || compareSkillSource(skill, current) < 0) {
      deduplicated.set(key, skill);
    }
  }
  return [...deduplicated.values()]
    .map((skill) => {
      const nameKey = skillKey(skill.name);
      const idKey = skillKey(skill.id.split("/").at(-1) ?? skill.id);
      const nameTerms = new Set(skillTerms(`${skill.name} ${idKey}`));
      const primaryNameTerms = [...new Set(meaningfulSkillTerms(skill.name || idKey))];
      const specificNameTerms = primaryNameTerms.filter(
        (term) => !GENERIC_OBJECTIVE_NAME_TERMS.has(term)
      );
      const descriptionTerms = new Set(skillTerms(skill.description));
      const distinctiveDescriptionTerms = new Set(
        meaningfulSkillTerms(skill.description).filter(
          (term) => !GENERIC_OBJECTIVE_NAME_TERMS.has(term)
        )
      );
      const exactCapabilityIndex = capabilities.findIndex(
        (capability) => capability.key === nameKey || capability.key === idKey
      );
      const capabilityNameOverlap = capabilities.reduce(
        (total, capability) => total + intersectionSize(nameTerms, capability.terms),
        0
      );
      const capabilityDescriptionOverlap = capabilities.reduce(
        (total, capability) =>
          total + intersectionSize(descriptionTerms, capability.descriptionTerms),
        0
      );
      const specificNameOverlap = intersectionSize(new Set(specificNameTerms), objectiveTerms);
      const allPrimaryNameMatched =
        primaryNameTerms.length >= 2 &&
        primaryNameTerms.every((term) => objectiveTerms.has(term));
      const objectiveNameOverlap = specificNameTerms.length > 0
        ? specificNameOverlap
        : allPrimaryNameMatched
          ? primaryNameTerms.length
          : 0;
      const objectiveDescriptionOverlap = intersectionSize(
        distinctiveDescriptionTerms,
        objectiveTerms
      );
      return {
        skill,
        exactCapabilityIndex,
        capabilityNameOverlap,
        capabilityDescriptionOverlap,
        objectiveNameOverlap,
        objectiveDescriptionOverlap,
        hasUnmatchedSpecificName: specificNameTerms.length > 0 && specificNameOverlap === 0,
      };
    })
    .filter((item) =>
      item.exactCapabilityIndex >= 0 ||
      item.capabilityNameOverlap > 0 ||
      item.capabilityDescriptionOverlap > 0 ||
      item.objectiveNameOverlap > 0 ||
      item.objectiveDescriptionOverlap >= (item.hasUnmatchedSpecificName ? 3 : 2)
    )
    .sort((left, right) => {
      const leftExact = left.exactCapabilityIndex >= 0;
      const rightExact = right.exactCapabilityIndex >= 0;
      return Number(rightExact) - Number(leftExact) ||
        (leftExact && rightExact
          ? left.exactCapabilityIndex - right.exactCapabilityIndex
          : 0) ||
        right.capabilityNameOverlap - left.capabilityNameOverlap ||
        right.capabilityDescriptionOverlap - left.capabilityDescriptionOverlap ||
        right.objectiveNameOverlap - left.objectiveNameOverlap ||
        right.objectiveDescriptionOverlap - left.objectiveDescriptionOverlap ||
        compareSkillSource(left.skill, right.skill) ||
        left.skill.id.localeCompare(right.skill.id);
    })
    .slice(0, limit)
    .map((item) => item.skill);
}

function skillTerms(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

const GENERIC_SKILL_TERMS = new Set([
  "a", "an", "and", "build", "create", "current", "for", "in", "of",
  "on", "project", "task", "the", "to", "use", "uses", "using", "with",
  "work",
]);

const GENERIC_CAPABILITY_TERMS = new Set([
  ...GENERIC_SKILL_TERMS,
  "code", "general", "image", "purpose", "reasoning", "text", "tool",
  "tools", "vision",
]);

// Generic engineering vocabulary that appears in almost every repository objective; matching a
// single generic suffix like "config", "tools", or "agents" in a compound skill name (e.g.
// `agentmemory-config`) or description otherwise pulls unrelated skills into every prompt.
const GENERIC_OBJECTIVE_NAME_TERMS = new Set([
  ...GENERIC_CAPABILITY_TERMS,
  "agent", "agents", "api", "app", "architecture", "cli", "command", "commands",
  "commit", "commits", "config", "configuration", "context", "doc", "docs", "documentation",
  "env", "environment", "file", "files", "git", "guide", "history", "hook", "hooks",
  "http", "json", "mcp", "mode", "model", "models", "plan", "port", "ports", "repo",
  "repository", "rest", "run", "runner", "runs", "server", "session", "sessions",
  "settings", "skill", "skills", "state", "status", "storage", "store", "web",
  "worker", "workers", "write",
]);

// Function words: long skill descriptions shared "this", "it", "may", "are"... with any objective,
// so the two-term description match fired for unrelated skills (tunnel run).
const STOP_TERMS = new Set([
  "about", "after", "all", "also", "any", "are", "as", "at", "be", "before", "but", "by",
  "can", "cannot", "do", "does", "each", "every", "first", "from", "has", "have", "how", "if",
  "into", "is", "it", "its", "may", "more", "must", "no", "not", "one", "only", "or", "other",
  "own", "should", "so", "some", "such", "than", "that", "their", "them", "then", "there",
  "these", "they", "this", "those", "through", "via", "was", "were", "what", "when", "where",
  "whether", "which", "while", "who", "whose", "will", "without", "would", "you", "your",
]);

function meaningfulSkillTerms(value: string): string[] {
  return skillTerms(value).filter((term) =>
    term.length > 1 && !GENERIC_SKILL_TERMS.has(term) && !STOP_TERMS.has(term));
}

function skillKey(value: string): string {
  return skillTerms(value).join("-");
}

function intersectionSize(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  let total = 0;
  for (const value of left) if (right.has(value)) total += 1;
  return total;
}

function compareSkillSource(left: SkillMetadata, right: SkillMetadata): number {
  return skillSourcePrecedence(left) - skillSourcePrecedence(right) ||
    left.id.localeCompare(right.id);
}
