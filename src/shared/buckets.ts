// An R2 bucket in a jurisdiction (EU, US, FedRAMP) is another bucket than one of the same name
// outside it. Cloudflare's analytics call it "eu_name", and so does Ambersight in every stored ID:
// a bucket name holds no underscore. Only the jurisdictions below are taken for one.
// SPDX-License-Identifier: AGPL-3.0-only

const JURISDICTION_LABEL: Record<string, string> = { eu: 'EU', us: 'US', fedramp: 'FedRAMP', 'fedramp-high': 'FedRAMP High' };
export const isJurisdiction = (j: string): boolean => Object.hasOwn(JURISDICTION_LABEL, j);
export const jurisdictionLabel = (j: string): string => JURISDICTION_LABEL[j] ?? j;

/** The ID of a bucket: its name, with the jurisdiction in front when it has one. */
export const bucketId = (name: string, jurisdiction?: string | null): string => (jurisdiction && jurisdiction !== 'default' ? `${jurisdiction}_${name}` : name);

/** The name and jurisdiction in a bucket's ID. */
export function bucketOf(id: string): { name: string; jurisdiction: string | null } {
  const at = id.indexOf('_');
  const jurisdiction = at > 0 ? id.slice(0, at) : '';
  return isJurisdiction(jurisdiction) ? { name: id.slice(at + 1), jurisdiction } : { name: id, jurisdiction: null };
}

/** What people read: "media", or "media (EU)". */
export function bucketLabel(id: string): string {
  const { name, jurisdiction } = bucketOf(id);
  return jurisdiction ? `${name} (${jurisdictionLabel(jurisdiction)})` : name;
}

/** What people read for any stored resource: a bucket with its jurisdiction, the rest by name. */
export const resourceLabel = (r: { kind: string; id: string; name: string | null }): string => (r.kind === 'r2' ? bucketLabel(r.id) : (r.name ?? r.id));
