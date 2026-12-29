/**
 * Standard Schema v1 types (`https://standardschema.dev`) — validator-agnostic contract shared
 * across Server Actions, API handlers, and desktop extensions.
 *
 * @module
 */

/** The Standard Schema v1 surface (https://standardschema.dev) — validator-agnostic. */
export interface StandardSchemaV1<Output = unknown> {
  /** The Standard Schema properties: version, vendor, and the `validate` function. */
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardResult<Output> | Promise<StandardResult<Output>>;
    /** The spec's optional inference slot: what the schema accepts and what it produces. */
    readonly types?: { readonly input: unknown; readonly output: Output };
  };
}

/** A Standard Schema validation result: a parsed `value`, or a list of `issues`. */
export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardIssue> };

/** One Standard Schema issue: a message and an optional path to the offending field. */
export interface StandardIssue {
  /** The human-readable validation message. */
  readonly message: string;
  /** The path to the offending field (its first segment keys `fieldErrors`). */
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}
