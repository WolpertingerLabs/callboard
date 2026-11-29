import { useCallback, useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { getProtectedRoots, rebaselineProtectedRoots } from "../../api";
import type { ProtectedRootStatus } from "../../api";
import { errorMessage } from "../../utils/errorMessage";

/**
 * Callboard's protected folders (data dirs, drawlatch dirs), shown only when
 * one has moved: sessions whose protection depends on those paths are refused
 * until the folder is back, or until the operator, having checked the layout,
 * re-records them here. A logged-in session only (the route refuses API keys);
 * no agent tool can do this.
 */
export default function ProtectedFoldersPanel() {
  const [roots, setRoots] = useState<ProtectedRootStatus[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    getProtectedRoots()
      .then(setRoots)
      .catch((e) => setError(errorMessage(e, "Failed to read protected folders")));
  }, []);
  useEffect(load, [load]);

  const moved = (roots ?? []).filter((r) => r.state === "moved");
  if (moved.length === 0 && !error) return null;

  const rebaseline = async () => {
    setBusy(true);
    setError(null);
    try {
      setRoots(await rebaselineProtectedRoots());
    } catch (e) {
      setError(errorMessage(e, "Failed to re-record protected folders"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="alert"
      style={{ border: "1px solid var(--warning)", borderRadius: 8, padding: "10px 12px", marginBottom: 16, fontSize: 13, display: "flex", gap: 8 }}
    >
      <AlertTriangle size={14} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} />
      <div style={{ flex: 1 }}>
        <div style={{ color: "var(--warning)", fontWeight: 500 }}>Protected folders have moved</div>
        {moved.map((r) => (
          <div key={r.path} style={{ color: "var(--text-muted)", marginTop: 4 }}>
            {r.detail ?? r.path}
          </div>
        ))}
        <div style={{ color: "var(--text-muted)", marginTop: 6 }}>
          Claude Code and pi sessions, and confined Codex sessions, won&apos;t start until the folder is back. If you moved it yourself and the layout is right,
          re-record it.
        </div>
        {error && <div style={{ color: "var(--error)", marginTop: 6 }}>{error}</div>}
        <button
          onClick={rebaseline}
          disabled={busy}
          style={{
            marginTop: 8,
            padding: "4px 10px",
            borderRadius: 6,
            border: "1px solid var(--border)",
            background: "var(--surface)",
            color: "var(--text)",
            cursor: busy ? "default" : "pointer",
          }}
        >
          {busy ? "Re-recording…" : "Re-record protected folders"}
        </button>
      </div>
    </div>
  );
}
