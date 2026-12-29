// Shared data-only site identity, not an interpreter. Cross-check Lean Target.sites.
import { canonical, pointer } from '../compiler/data.ts';
import type { Definition } from '../contract.ts';
import type { LeanDefinition } from '../lean/contract.ts';
import { fingerprint } from '../fingerprint.ts';

export const REQUESTS = 'reprise-request-ids/1';
export type Site = { state: string; worker: string; src: string; field: string };

export async function requestProgram(d: Definition | LeanDefinition) {
  const sites: Site[] = [];
  for (const { id: state, invoke } of d.graph.nodes) {
    if (!invoke) continue;
    const { id: worker, src } = invoke;
    const { request } = d.bindings.workers[src];
    for (const field of Object.keys(request).sort()) {
      if (request[field] === 'id') sites.push({ state, worker, src, field });
    }
  }
  const { id, version, profile, fingerprint: pinned } = d;
  const semantics = REQUESTS;
  const identity = { machine: { id, version }, profile, fingerprint: pinned, semantics,
    artifactDigest: await fingerprint(canonical(d)), propertiesDigest: await fingerprint(canonical({ semantics, sites })) };
  return { identity, sites };
}

export function readPath(d: Definition | LeanDefinition, site: Pick<Site, 'state' | 'field'>) {
  return pointer(`${d.sourceMap[site.state]}/invoke/input`, site.field);
}
