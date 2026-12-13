import { isWhenItem } from '@/lib/when';

/** The ranges a declaration can resolve to: a conditional one holds its value and its otherwise value (`TYPESCRIPT_VERSION`). */
export function rangesOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return isWhenItem(value) ? [...rangesOf(value.value), ...rangesOf(value.otherwise)] : [];
}
