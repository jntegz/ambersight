// Which GitHub repository to suggest for a Worker in Settings › npm Packages, and whether a saved
// mapping disagrees with the repository Cloudflare builds the Worker from.
//
// A Worker's name does not say where its code lives: a Worker "shop-web" can be built from a
// monorepo while a repository "shop", or even "shop-web", holds something else. So the repository
// Cloudflare reports (Workers Builds) is the suggestion whenever there is one, and a match on the
// name is only ever offered as a guess.
// SPDX-License-Identifier: AGPL-3.0-only

import type { PackageRepo } from '../../../src/shared/config';
import type { BuildSource, RepoLayout } from '../../../src/shared/types';

const repoName = (r: string) => (r.split('/')[1] ?? '').toLowerCase();
const normSlug = (s: string) => s.toLowerCase().replace(/[-_.]+/g, '');
/** "api-production" is the Worker of a repository "api". */
const baseWorker = (s: string) => s.toLowerCase().replace(/-(?:prod|production|staging|stage|dev|test|preview|workers?)$/, '');

/**
 * A repository named as the Worker is, or '' when none is. The name has to match in full, apart
 * from punctuation and an environment suffix: a repository whose name is only part of the Worker's
 * name ("shop" for "shop-web") is a different project more often than not, and is not offered.
 */
export function guessRepoByName(worker: string, repos: string[]): string {
  const w = worker.toLowerCase();
  const base = baseWorker(w);
  return (
    repos.find((r) => repoName(r) === w)
    ?? repos.find((r) => normSlug(repoName(r)) === normSlug(w))
    ?? repos.find((r) => repoName(r) === base)
    ?? repos.find((r) => normSlug(repoName(r)) === normSlug(base))
    ?? ''
  );
}

/**
 * The name GITHUB_TOKEN can probably read a repository under. Cloudflare keeps the owner's name from
 * when the Worker was connected, so after an owner is renamed it reports one that only redirects. The
 * one readable repository of the same name is then taken for it; with none, or several, nothing changes.
 * It is a guess: `repos` is not always every repository there is, and two owners can each have one of
 * that name. Whoever uses it says what Cloudflare reported.
 */
export function readableName(repo: string, repos: string[]): string {
  if (!repo || repos.some((r) => r.toLowerCase() === repo.toLowerCase())) return repo;
  const same = repos.filter((r) => repoName(r) === repoName(repo));
  return same.length === 1 ? same[0] : repo;
}

export type Suggestion =
  /** The repository Cloudflare builds the Worker from. */
  | { from: 'cloudflare'; repo: string; rootDir: string }
  /** One of the same name, for a repository Cloudflare reports as `reported`, which cannot be read. To be checked by a person. */
  | { from: 'renamed'; repo: string; rootDir: string; reported: string }
  /** A repository with the Worker's name. To be checked by a person. */
  | { from: 'name'; repo: string };

/**
 * `source` is what Cloudflare reports for the Worker, if anything. A Worker Cloudflare builds from
 * another provider gets no suggestion: a GitHub repository of the same name is not its source.
 */
export function suggestFor(worker: string, source: BuildSource | undefined, repos: string[]): Suggestion | null {
  if (source) {
    if (source.provider !== 'github' || !source.repo) return null;
    const repo = readableName(source.repo, repos);
    return repo === source.repo ? { from: 'cloudflare', repo, rootDir: source.rootDir } : { from: 'renamed', repo, rootDir: source.rootDir, reported: source.repo };
  }
  const repo = guessRepoByName(worker, repos);
  return repo ? { from: 'name', repo } : null;
}

export interface MappingProblem {
  /** `repo`: mapped to another repository. `folder`: the right repository, but not the build's folder. */
  kind: 'repo' | 'folder';
  /** `reported` is Cloudflare's name for the repository, when `repo` is another one of the same name (see readableName). */
  source: BuildSource & { reported?: string };
}

/**
 * How a saved mapping differs from the repository Cloudflare builds the Worker from, or null. Changes
 * nothing. `repos` is what GITHUB_TOKEN can read, to recognise a repository whose owner was renamed.
 */
export function mappingProblem(saved: PackageRepo, reported: BuildSource | undefined, repos: string[] = []): MappingProblem | null {
  if (!reported || reported.provider !== 'github' || !reported.repo) return null;
  const mapped = saved.repo.trim().toLowerCase();
  // Cloudflare's own name is right, also when the list of readable repositories leaves it out.
  const repo = mapped === reported.repo.toLowerCase() ? reported.repo : readableName(reported.repo, repos);
  const source = { ...reported, repo, ...(repo === reported.repo ? {} : { reported: reported.repo }) };
  if (mapped !== repo.toLowerCase()) return { kind: 'repo', source };
  if (!source.rootDir) return null;
  // The build folder is either the lockfile's folder, a workspace of it, or the two joined.
  const reads = [saved.dir, saved.workspace, [saved.dir, saved.workspace].filter(Boolean).join('/')];
  return reads.includes(source.rootDir) ? null : { kind: 'folder', source };
}

/**
 * Whether nothing ties a saved mapping to its Worker: Cloudflare reports no repository for it (it is
 * deployed with Wrangler or another CI), the repository does not have its name, and nobody set a
 * folder. Older versions saved such pairs from part of a name. It can still be right, so it is a hint.
 */
export function mappingUnconfirmed(worker: string, saved: PackageRepo, source: BuildSource | undefined): boolean {
  const repo = saved.repo.trim();
  return !source && Boolean(repo) && !saved.dir && !saved.workspace && !guessRepoByName(worker, [repo]);
}

/**
 * The mapping for a Worker built from `source`, given where GitHub shows the lockfile. Without a
 * lockfile found it is the repository alone, for the person to complete. A branch set on the
 * earlier mapping is kept only while the repository stays the same.
 */
export function mappingFrom(source: { repo: string; rootDir: string }, layout: RepoLayout | null, earlier?: PackageRepo): PackageRepo {
  const out: PackageRepo = { repo: source.repo };
  if (layout?.found) {
    if (layout.lockfile && layout.lockfile !== 'npm') out.lockfile = layout.lockfile;
    if (layout.dir) out.dir = layout.dir;
    if (layout.workspace) out.workspace = layout.workspace;
  }
  if (earlier?.ref && earlier.repo.trim().toLowerCase() === source.repo.toLowerCase()) out.ref = earlier.ref;
  return out;
}
