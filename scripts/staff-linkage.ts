export type StaffLinkRow = {
  id: string;
  mongo_id: string | null;
  full_name: string;
};

const ignoredReferenceTokens = new Set([
  'admin', 'assistant', 'assit', 'dr', 'doctor', 'md', 'medic', 'mr', 'mrs', 'ms',
  'nurse', 'nrs', 'staff', 'the', 'prof', 'professor', 'midwife',
]);

function normalized(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function referenceTokens(value: string): string[] {
  return normalized(value).split(/\s+/).filter(token => token.length >= 4 && !ignoredReferenceTokens.has(token) && !/^[a-f0-9]{24}$/.test(token));
}

/** Resolve source staff IDs and unambiguous name aliases without guessing. */
export function buildStaffResolver<T extends StaffLinkRow>(rows: T[]): (reference: unknown) => T | undefined {
  const byMongoId = new Map<string, T>();
  const byFullName = new Map<string, T | null>();
  const byToken = new Map<string, Set<T>>();

  for (const row of rows) {
    const mongoId = row.mongo_id?.trim().toLowerCase();
    if (mongoId) byMongoId.set(mongoId, row);

    const fullName = normalized(row.full_name);
    if (fullName) {
      if (byFullName.has(fullName) && byFullName.get(fullName) !== row) byFullName.set(fullName, null);
      else byFullName.set(fullName, row);
    }

    for (const token of referenceTokens(row.full_name)) {
      const matches = byToken.get(token) ?? new Set<T>();
      matches.add(row);
      byToken.set(token, matches);
    }
  }

  return (value: unknown): T | undefined => {
    if (value == null) return undefined;
    const reference = String(value).trim();
    if (!reference) return undefined;
    const lower = reference.toLowerCase();
    const idMatch = byMongoId.get(lower);
    if (idMatch) return idMatch;
    const exactName = byFullName.get(normalized(reference));
    if (exactName) return exactName;

    const tokens = [...new Set(referenceTokens(reference))];
    if (!tokens.length) return undefined;
    const tokenMatches = tokens.map(token => byToken.get(token)).filter((set): set is Set<T> => Boolean(set));
    if (!tokenMatches.length) return undefined;
    let candidates = new Set(tokenMatches[0]);
    for (const matches of tokenMatches.slice(1)) candidates = new Set([...candidates].filter(candidate => matches.has(candidate)));
    return candidates.size === 1 ? candidates.values().next().value : undefined;
  };
}
