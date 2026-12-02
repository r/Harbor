import { icon } from './icons';
import { CHROME_BUILTIN_MODEL_ID } from './sidebar-builtin-model';

export type ModelAvailability = 'available' | 'downloadable' | 'downloading';

export type ConfiguredModel = {
  name: string;
  model_id: string;
  is_default: boolean;
  automatic?: boolean;
  /** Chrome's on-device model only: whether it's ready to use, needs a download, or is downloading now. */
  availability?: ModelAvailability;
};

/**
 * Actions for a saved model, a model discovered automatically by the
 * bridge, or Chrome's on-device model (`chrome-ai:built-in`). That one is
 * always built in — never a Remove action — and while it isn't available
 * yet, it gets a Download action (or a progress note while downloading)
 * instead of Test/Set default/Remove: there's nothing to test or make
 * default until it's on disk.
 */
export function configuredModelActions(model: ConfiguredModel): string {
  if (model.availability === 'downloadable') {
    return `<button class="btn btn-secondary btn-sm download-model-btn" data-name="${model.name}" data-model="${model.model_id}">${icon('download')} Download</button>`;
  }
  if (model.availability === 'downloading') {
    return `<span class="form-hint" data-model="${model.model_id}">Downloading…</span>`;
  }
  const builtIn = model.automatic || model.model_id === CHROME_BUILTIN_MODEL_ID;
  return `
    <button class="btn btn-ghost btn-sm test-model-btn" data-model="${model.model_id}" title="Test connection">${icon('zap')}</button>
    ${!model.automatic && !model.is_default ? `<button class="btn btn-ghost btn-sm set-default-model-btn" data-name="${model.name}" title="Set as default">${icon('star')}</button>` : ''}
    ${!builtIn ? `<button class="btn btn-ghost btn-sm remove-model-btn" data-name="${model.name}" title="Remove">${icon('x')}</button>` : ''}
  `;
}

/** Discovered models that the user can save as an explicit selection. */
export function modelsAvailableToAdd<T extends { id: string }>(models: T[], configured: ConfiguredModel[]): T[] {
  const configuredIds = new Set(configured.filter(model => !model.automatic).map(model => model.model_id));
  return models.filter(model => !configuredIds.has(model.id));
}
