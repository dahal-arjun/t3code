// The Forge reasoning effort, shared by the adapter (session config option) and
// the driver (provider snapshot). Each gateway model lists the efforts it
// accepts and may name a default; the adapter sends only a listed one.

/** Session config option id, and the T3 model option id the composer picks. */
export const REASONING_EFFORT_OPTION_ID = "reasoningEffort";

/**
 * Offered only when the model has no admin-set default: the request omits the
 * effort and the upstream model's own default applies.
 */
export const PROVIDER_DEFAULT_EFFORT = "default";

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  [PROVIDER_DEFAULT_EFFORT]: "Default",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export function reasoningEffortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort;
}

export interface ReasoningEffortChoices {
  /** Values to offer, in the gateway's order; empty when the model has no effort control. */
  readonly values: ReadonlyArray<string>;
  /** The value that applies when the user picks none. */
  readonly defaultValue: string;
}

/** The picker choices for a model's listed efforts and its admin default (if any). */
export function reasoningEffortChoices(
  efforts: ReadonlyArray<string> | null | undefined,
  defaultEffort: string | null | undefined,
): ReasoningEffortChoices {
  const listed = efforts ?? [];
  if (listed.length === 0) return { values: [], defaultValue: PROVIDER_DEFAULT_EFFORT };
  if (defaultEffort && listed.includes(defaultEffort)) {
    return { values: listed, defaultValue: defaultEffort };
  }
  return { values: [PROVIDER_DEFAULT_EFFORT, ...listed], defaultValue: PROVIDER_DEFAULT_EFFORT };
}
