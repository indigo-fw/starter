// Engine config — interface for option definitions (settings registry)

export interface OptionDefinition {
  key: string;
  label: string;
  description?: string;
  group: string;
  type: 'text' | 'url' | 'number' | 'boolean' | 'textarea' | 'json';
  defaultValue: string | number | boolean;
  /** Allowed range of a number. The settings form refuses anything outside. */
  min?: number;
  max?: number;
  /** Placeholder text shown when field is empty (e.g. code-level fallback from site.ts) */
  placeholder?: string;
}
