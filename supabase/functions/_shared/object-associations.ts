/**
 * Closed vocabularies and pure validation for `brand_kit_object_associations`.
 *
 * Any object in a brand kit can be associated with any other object in the
 * SAME brand kit under a labelled relationship. The three vocabularies below
 * are closed: anything outside them is rejected with a suggested_fix listing
 * the valid values, the same treatment the persona demographic fields get.
 *
 * ⚠️ Mirrored on the frontend at
 * `src/features/brand-kit/associations/vocabulary.ts`. That copy exists
 * because this file is Deno edge-function source and cannot be imported into
 * the browser bundle. Change one, change the other — `vocabulary.test.ts`
 * asserts the two agree on every value.
 *
 * Note on `competitor_product`: target ids resolve to
 * `brand_kit_competitor_products`, one row per product or service a tracked
 * competitor offers (each row carries its competitor_id).
 */

export const OBJECT_TYPES = [
  "product",
  "persona",
  "company_icp",
  "competitor_product",
  "customer",
  "partner",
] as const;

export type ObjectType = typeof OBJECT_TYPES[number];

export const RELATIONSHIP_TYPES = [
  "targets_persona",
  "targets_company_icp",
  "compared_to_competitor",
  "includes_service",
  "includes_offering",
  "represented_by_customer",
  "fits_icp",
  "partners_with",
] as const;

export type RelationshipType = typeof RELATIONSHIP_TYPES[number];

/** Which table an object type's id lives in, and the column holding its label. */
export const OBJECT_TYPE_TABLES: Record<ObjectType, { table: string; labelColumn: string }> = {
  partner: { table: "brand_kit_partners", labelColumn: "name" },
  product: { table: "brand_kit_products", labelColumn: "name" },
  persona: { table: "brand_kit_target_audience", labelColumn: "persona_name" },
  company_icp: { table: "brand_kit_company_profiles", labelColumn: "name" },
  competitor_product: { table: "brand_kit_competitor_products", labelColumn: "name" },
  // Existing customers share the company-profiles table with ICPs (profile_kind = customer).
  customer: { table: "brand_kit_company_profiles", labelColumn: "name" },
};

/**
 * Which relationships are meaningful for a given target type. A caller may omit
 * relationship_type entirely, in which case the first entry is the default —
 * so the vocabulary stays the single source of both "what is allowed" and
 * "what you get if you say nothing".
 */
export const RELATIONSHIPS_BY_TARGET_TYPE: Record<ObjectType, readonly RelationshipType[]> = {
  // A product (e.g. a subscription tier) can include service rows.
  product: ["includes_service", "includes_offering"],
  persona: ["targets_persona"],
  company_icp: ["targets_company_icp", "fits_icp"],
  competitor_product: ["compared_to_competitor"],
  customer: ["represented_by_customer"],
  partner: ["partners_with"],
};

export function isObjectType(value: unknown): value is ObjectType {
  return typeof value === "string" && (OBJECT_TYPES as readonly string[]).includes(value);
}

export function isRelationshipType(value: unknown): value is RelationshipType {
  return typeof value === "string" && (RELATIONSHIP_TYPES as readonly string[]).includes(value);
}

/** The relationship used when a caller supplies a target_type but no label. */
export function defaultRelationshipFor(targetType: ObjectType): RelationshipType | null {
  return RELATIONSHIPS_BY_TARGET_TYPE[targetType][0] ?? null;
}

export interface AssociationRef {
  target_type: ObjectType;
  target_id: string;
  relationship_type: RelationshipType;
}

export interface VocabularyProblem {
  field: string;
  message: string;
  suggested_fix: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate one `add` / `remove` entry against the vocabularies and normalize
 * it. Purely lexical: existence and brand-kit scoping are database questions
 * and are checked by the caller.
 *
 * `relationship_type` is optional on both add and remove; omitting it takes the
 * default for that target_type, so `{ target_type, target_id }` alone is a
 * complete entry.
 */
export function normalizeAssociationRef(
  raw: unknown,
  field: string,
): { ok: true; value: AssociationRef } | { ok: false; problem: VocabularyProblem } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      problem: {
        field,
        message: `${field} must be an object.`,
        suggested_fix: 'Pass { "target_type": "persona", "target_id": "<uuid>" }.',
      },
    };
  }
  const entry = raw as Record<string, unknown>;

  if (!isObjectType(entry.target_type)) {
    return {
      ok: false,
      problem: {
        field: `${field}.target_type`,
        message: `Unknown target_type ${JSON.stringify(entry.target_type ?? null)}.`,
        suggested_fix: `Use one of: ${OBJECT_TYPES.join(", ")}.`,
      },
    };
  }
  const targetType = entry.target_type;

  if (typeof entry.target_id !== "string" || !UUID_RE.test(entry.target_id.trim())) {
    return {
      ok: false,
      problem: {
        field: `${field}.target_id`,
        message: `target_id must be a UUID.`,
        suggested_fix: `Read the ids with ${readToolFor(targetType)}.`,
      },
    };
  }
  const targetId = entry.target_id.trim().toLowerCase();

  const allowed = RELATIONSHIPS_BY_TARGET_TYPE[targetType];
  if (allowed.length === 0) {
    return {
      ok: false,
      problem: {
        field: `${field}.target_type`,
        message: `target_type '${targetType}' has no relationship defined for it yet.`,
        suggested_fix: `Use one of: ${OBJECT_TYPES.filter((t) => RELATIONSHIPS_BY_TARGET_TYPE[t].length > 0).join(", ")}.`,
      },
    };
  }

  if (entry.relationship_type === undefined || entry.relationship_type === null) {
    return { ok: true, value: { target_type: targetType, target_id: targetId, relationship_type: allowed[0] } };
  }

  if (!isRelationshipType(entry.relationship_type)) {
    return {
      ok: false,
      problem: {
        field: `${field}.relationship_type`,
        message: `Unknown relationship_type ${JSON.stringify(entry.relationship_type)}.`,
        suggested_fix: `Use one of: ${RELATIONSHIP_TYPES.join(", ")}.`,
      },
    };
  }

  if (!allowed.includes(entry.relationship_type)) {
    return {
      ok: false,
      problem: {
        field: `${field}.relationship_type`,
        message: `relationship_type '${entry.relationship_type}' is not valid when target_type is '${targetType}'.`,
        suggested_fix: `For target_type '${targetType}' use: ${allowed.join(", ")}. Or omit relationship_type and it defaults to '${allowed[0]}'.`,
      },
    };
  }

  return {
    ok: true,
    value: { target_type: targetType, target_id: targetId, relationship_type: entry.relationship_type },
  };
}

/** The read tool that lists ids for a given object type, named in error recovery. */
export function readToolFor(targetType: ObjectType): string {
  switch (targetType) {
    case "partner": return "get_brand_kit_partners";
    case "product":
      return "get_brand_kit_products";
    case "persona":
      return "get_brand_kit_audience";
    case "company_icp":
      return "get_brand_kit_company_icps";
    case "competitor_product":
      return "get_brand_kit_competitors";
    case "customer":
      return "get_brand_kit_customers";
  }
}

/** Stable key for one link, used to diff a requested set against the stored one. */
export function associationKey(ref: { target_type: string; target_id: string; relationship_type: string }): string {
  return `${ref.target_type}:${ref.target_id}:${ref.relationship_type}`;
}

export interface ExistingAssociation {
  id: string;
  target_type: string;
  target_id: string;
  relationship_type: string;
}

export interface AssociationDiff {
  /** Links that do not exist yet and will be inserted. */
  to_add: AssociationRef[];
  /** Requested adds that are already present — reported, not re-inserted. */
  already_present: AssociationRef[];
  /** Stored rows matched by a `remove` entry. */
  to_remove: ExistingAssociation[];
  /** Requested removes that matched nothing — reported, not an error. */
  not_present: AssociationRef[];
}

/**
 * Diff a requested add/remove against the association set a product already
 * has. add/remove are deltas, never a full-array replace: a client that fetches
 * state, edits one link and writes back cannot clobber a concurrent change to
 * the rest of the set.
 *
 * A `remove` entry whose relationship_type was defaulted still matches only
 * that relationship; removing every relationship for a pair means listing them.
 */
export function diffAssociations(
  existing: ExistingAssociation[],
  add: AssociationRef[],
  remove: AssociationRef[],
): AssociationDiff {
  const byKey = new Map(existing.map((row) => [associationKey(row), row]));

  const toAdd: AssociationRef[] = [];
  const alreadyPresent: AssociationRef[] = [];
  const seenAdds = new Set<string>();
  for (const ref of add) {
    const key = associationKey(ref);
    if (byKey.has(key)) {
      alreadyPresent.push(ref);
      continue;
    }
    // A duplicate inside one request is not an error, but it must not produce
    // two inserts that then trip the unique index.
    if (seenAdds.has(key)) continue;
    seenAdds.add(key);
    toAdd.push(ref);
  }

  const toRemove: ExistingAssociation[] = [];
  const notPresent: AssociationRef[] = [];
  const seenRemovals = new Set<string>();
  for (const ref of remove) {
    const key = associationKey(ref);
    const row = byKey.get(key);
    if (!row) {
      notPresent.push(ref);
      continue;
    }
    if (seenRemovals.has(key)) continue;
    seenRemovals.add(key);
    toRemove.push(row);
  }

  return { to_add: toAdd, already_present: alreadyPresent, to_remove: toRemove, not_present: notPresent };
}

/**
 * The diff rendered for a response body: what a dry run says it will do, and
 * what a commit says it did. `already_present` is absent here because the
 * caller turns a non-empty one into a validation error before reaching this.
 */
export function summarizeAssociationDiff(diff: AssociationDiff) {
  return {
    added: diff.to_add.map(({ target_type, target_id, relationship_type }) => ({
      target_type,
      target_id,
      relationship_type,
    })),
    removed: diff.to_remove.map(({ target_type, target_id, relationship_type }) => ({
      target_type,
      target_id,
      relationship_type,
    })),
    /** Requested removals that matched no stored link. Reported, not an error. */
    not_present: diff.not_present.map(({ target_type, target_id, relationship_type }) => ({
      target_type,
      target_id,
      relationship_type,
    })),
  };
}

/** One association as it appears in a read response: no ids of its own. */
export interface AssociationReadEntry {
  target_type: string;
  target_id: string;
  relationship_type: string;
}

interface SourcedAssociationRow extends AssociationReadEntry {
  source_id: string;
}

/**
 * Attach an `associations` array to each object in a read response.
 *
 * Every read path that used to return the flat `target_company_icp_id` /
 * `target_persona_ids` columns goes through here, so the shape cannot drift
 * between `get_brand_kit_products` and the `get_brand_kit` aggregate. One query
 * for the whole brand kit is grouped in memory rather than one per row.
 */
export function attachAssociations<T extends { id: string }>(
  rows: T[] | null | undefined,
  links: SourcedAssociationRow[] | null | undefined,
): Array<T & { associations: AssociationReadEntry[] }> {
  const bySource = new Map<string, AssociationReadEntry[]>();
  for (const link of links ?? []) {
    const list = bySource.get(link.source_id) ?? [];
    list.push({
      target_type: link.target_type,
      target_id: link.target_id,
      relationship_type: link.relationship_type,
    });
    bySource.set(link.source_id, list);
  }
  return (rows ?? []).map((row) => ({ ...row, associations: bySource.get(row.id) ?? [] }));
}
