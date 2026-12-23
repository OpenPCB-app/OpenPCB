import { useEffect, useState, type ReactElement } from "react";

/** Shown when the library holds nothing at all, with the reason if there is one. */
export function EmptyLibrary({
  backendURL,
  moduleId,
}: {
  backendURL: string | null | undefined;
  moduleId: string;
}): ReactElement {
  const [reason, setReason] = useState<string | null>(null);
  useEffect(() => {
    if (!backendURL) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(
          `${backendURL}/api/modules/${moduleId}/core-library/status`,
          { signal: controller.signal },
        );
        if (!response.ok) return;
        const body = (await response.json()) as {
          data?: { status?: { error?: string | null } };
        };
        setReason(body.data?.status?.error ?? null);
      } catch {
        // The text below stands on its own.
      }
    })();
    return () => controller.abort();
  }, [backendURL, moduleId]);

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1 px-4 text-center">
      <p className="text-xs text-text-secondary">Your library is empty.</p>
      {reason ? (
        <p className="max-w-sm text-2xs text-text-tertiary">{reason}</p>
      ) : null}
      <p className="text-2xs text-text-tertiary">
        Draw a component or import a KiCad symbol to get started.
      </p>
    </div>
  );
}
