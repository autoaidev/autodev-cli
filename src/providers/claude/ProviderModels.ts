import { ProviderModels } from '../base/ProviderModels';
import type { ModelInfo } from '../base/types';

/** Fallback window when the id is absent or not in the catalog (retired ids included). */
export const DEFAULT_CLAUDE_CONTEXT_LIMIT = 200_000;

/**
 * Family default reported by `autodev models` (it replaces the previous
 * default, `claude-opus-4-8`). Exact id — no date suffix.
 */
export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

/** Window of the current family. The `opus`/`sonnet`/`haiku` aliases resolve to it. */
const CURRENT_CONTEXT_LIMIT = 1_000_000;

const CLAUDE_MODELS: ModelInfo[] = [
  { id: 'claude-fable-5-2', label: 'Fable 5.2', contextLimit: 1_000_000 },
  { id: DEFAULT_CLAUDE_MODEL, label: 'Opus 5.5', contextLimit: 1_000_000 },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', contextLimit: 1_000_000 },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', contextLimit: 1_000_000 },
  { id: 'claude-opus-5', label: 'Opus 5', contextLimit: 1_000_000 },
  { id: 'claude-opus-4-8', label: 'Opus 4.8', contextLimit: 1_000_000 },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', contextLimit: 1_000_000 },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', contextLimit: 200_000 },
  // The claude CLI maps these aliases to the latest model of each family.
  { id: 'opus', label: 'Opus', contextLimit: CURRENT_CONTEXT_LIMIT },
  { id: 'sonnet', label: 'Sonnet', contextLimit: CURRENT_CONTEXT_LIMIT },
  { id: 'haiku', label: 'Haiku', contextLimit: CURRENT_CONTEXT_LIMIT },
];

export class ClaudeProviderModels extends ProviderModels {
  readonly family = 'claude';
  list(): ModelInfo[] { return CLAUDE_MODELS.slice(); }
  override defaultContextLimit(): number { return DEFAULT_CLAUDE_CONTEXT_LIMIT; }
  override defaultModelId(models: ModelInfo[] = this.list()): string {
    return models.some(m => m.id === DEFAULT_CLAUDE_MODEL) ? DEFAULT_CLAUDE_MODEL : super.defaultModelId(models);
  }
}
