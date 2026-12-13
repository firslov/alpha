import type { ProjectWorkerBackend } from '../integrations.js';

/** Revalidation uses the live host list. Re-enabling must not revive work
 * prepared in an earlier availability cycle. Legacy registries with no key
 * still have to keep the exact registered descriptor. */
export function bindProjectWorkerBackend(backends: readonly ProjectWorkerBackend[], backend: ProjectWorkerBackend): () => void {
  const { id, kind, availabilityKey } = backend;
  const validate = () => {
    const current = backends.find(entry => entry.id === id && entry.kind === kind);
    if (current !== backend || current.taskProfile !== 'inline-review' || current.availabilityKey !== availabilityKey) {
      throw new Error('Project worker backend unavailable or its availability changed. Check Plugins on the desktop and submit a new request.');
    }
  };
  validate();
  return validate;
}
