import { ProviderModels } from '../base/ProviderModels';
import type { ModelInfo } from '../base/types';

/** Fallback window when the id is absent or not in the catalog (retired ids included). */
export const DEFAULT_CLAUDE_CONTEXT_LIMIT = 200_000;

/**
 * First catalog entry. `autodev models` reports `list()[0]` as the family default.
 * Exact id — no date suffix.
 */
export const DEFAULT_CLAUDE_MODEL = 'claude-fable-5-2';

const CLAUDE_MODELS: ModelInfo[] = [
  { id: DEFAULT_CLAUDE_MODEL, label: 'Fable 5.2', contextLimit: 1_000_000 },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', contextLimit: 1_000_000 },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', contextLimit: 1_000_000 },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', contextLimit: 1_000_000 },
  { id: 'claude-opus-5', label: 'Opus 5', contextLimit: 1_000_000 },
  { id: 'claude-opus-4-8', label: 'Opus 4.8', contextLimit: 1_000_000 },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', contextLimit: 1_000_000 },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', contextLimit: 200_000 },
  { id: 'opus', label: 'Opus', contextLimit: 200_000 },
  { id: 'sonnet', label: 'Sonnet', contextLimit: 200_000 },
  { id: 'haiku', label: 'Haiku', contextLimit: 200_000 },
];

export class ClaudeProviderModels extends ProviderModels {
  readonly family = 'claude';
  list(): ModelInfo[] { return CLAUDE_MODELS.slice(); }
  override defaultContextLimit(): number { return DEFAULT_CLAUDE_CONTEXT_LIMIT; }
}
