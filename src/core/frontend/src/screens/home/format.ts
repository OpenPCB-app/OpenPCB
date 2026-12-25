export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** Full date + time, for the detail panel's "Modified" row. */
export function formatTimestamp(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diffMs / 60000);
  const hours = Math.floor(diffMs / 3600000);
  const days = Math.floor(diffMs / 86400000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return formatDate(iso);
}

export const MAX_DESIGN_NAME = 120;

/** "Board copy", then "Board copy 2", and so on: a name that no design has yet. */
export function copyName(name: string, taken: readonly string[]): string {
  const used = new Set(taken);
  for (let count = 1; ; count += 1) {
    const suffix = count === 1 ? " copy" : ` copy ${count}`;
    const candidate = name.slice(0, MAX_DESIGN_NAME - suffix.length) + suffix;
    if (!used.has(candidate)) return candidate;
  }
}
