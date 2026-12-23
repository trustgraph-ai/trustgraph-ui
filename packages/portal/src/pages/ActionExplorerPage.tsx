import { useCallback, useEffect, useState, useRef } from "react";
import { useSocket } from "@trustgraph/react-provider";
import { useSessionStore } from "@trustgraph/react-state";
import { SectionLabel, useTheme } from "@trustgraph/trustkit";

interface PortSpec {
  "artifact-type": string | string[];
  optional?: boolean;
}

interface ActionDescriptor {
  action: string;
  inputs: Record<string, PortSpec>;
  outputs: Record<string, PortSpec>;
}

interface ArtifactEntry {
  "artifact-type": string;
  artifact: Record<string, unknown>;
}

type RunState = "idle" | "running" | "done" | "error";

function artifactTypeLabel(t: string | string[]): string {
  return Array.isArray(t) ? t.join(" | ") : t;
}

function defaultInputValue(artifactType: string | string[]): string {
  const t = Array.isArray(artifactType) ? artifactType[0] : artifactType;
  if (t === "TextBlobArtifact") return "";
  return "{}";
}

function buildArtifact(
  resolvedType: string,
  raw: string,
): { "artifact-type": string; artifact: Record<string, unknown> } {
  if (resolvedType === "TextBlobArtifact") {
    return { "artifact-type": resolvedType, artifact: { text: raw } };
  }
  return { "artifact-type": resolvedType, artifact: JSON.parse(raw) };
}

export function ActionExplorerPage() {
  const { theme, sz } = useTheme();
  const socket = useSocket();
  const flowId = useSessionStore((s) => s.flowId);

  const [actions, setActions] = useState<ActionDescriptor[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ActionDescriptor | null>(null);
  const [inputValues, setInputValues] = useState<Record<string, string>>({});
  const [typeOverrides, setTypeOverrides] = useState<Record<string, string>>({});
  const [runState, setRunState] = useState<RunState>("idle");
  const [runError, setRunError] = useState<string | null>(null);
  const [outputArtifacts, setOutputArtifacts] = useState<
    { port: string; entry: ArtifactEntry }[]
  >([]);
  const [explainEvents, setExplainEvents] = useState<ArtifactEntry[]>([]);
  const runIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const receiver = (message: unknown): boolean => {
      if (cancelled) return true;
      const msg = message as {
        response?: { artifacts?: { actions?: ActionDescriptor[] }; error?: { message?: string } };
        complete?: boolean;
        error?: unknown;
      };

      if (msg.error) {
        const errStr = typeof msg.error === "string"
          ? msg.error
          : (msg.error as { message?: string })?.message || "Unknown error";
        setError(errStr);
        setLoading(false);
        return true;
      }

      const resp = msg.response;
      if (resp?.error) {
        setError(resp.error.message || "Unknown error");
        setLoading(false);
        return true;
      }

      const arts = resp?.artifacts;
      if (arts?.actions) {
        setActions(arts.actions);
        setLoading(false);
      }

      return !!msg.complete;
    };

    socket.makeRequestMulti(
      "action",
      {
        "run-id": "",
        "step-id": "",
        capability: "",
        operation: "describe",
      },
      receiver,
      30000,
      3,
      flowId || "default",
    );

    return () => { cancelled = true; };
  }, [socket, flowId]);

  const handleSelect = useCallback((action: ActionDescriptor) => {
    setSelected(action);
    setRunState("idle");
    setRunError(null);
    setOutputArtifacts([]);
    setExplainEvents([]);
    const defaults: Record<string, string> = {};
    const types: Record<string, string> = {};
    for (const [port, spec] of Object.entries(action.inputs)) {
      const t = spec["artifact-type"];
      const first = Array.isArray(t) ? t[0] : t;
      types[port] = first;
      defaults[port] = defaultInputValue(first);
    }
    setInputValues(defaults);
    setTypeOverrides(types);
  }, []);

  const handleInputChange = useCallback((port: string, value: string) => {
    setInputValues((prev) => ({ ...prev, [port]: value }));
  }, []);

  const handleExecute = useCallback(() => {
    if (!selected) return;

    const thisRun = ++runIdRef.current;
    setRunState("running");
    setRunError(null);
    setOutputArtifacts([]);
    setExplainEvents([]);

    const params: Record<string, { "artifact-type": string; artifact: Record<string, unknown> }> = {};
    try {
      for (const [port, spec] of Object.entries(selected.inputs)) {
        const raw = inputValues[port] ?? "";
        if (!raw && !spec.optional) {
          setRunError(`Input "${port}" is required`);
          setRunState("error");
          return;
        }
        if (raw) {
          const resolvedType = typeOverrides[port]
            ?? (Array.isArray(spec["artifact-type"]) ? spec["artifact-type"][0] : spec["artifact-type"]);
          params[port] = buildArtifact(resolvedType, raw);
        }
      }
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e));
      setRunState("error");
      return;
    }

    const receiver = (message: unknown): boolean => {
      if (thisRun !== runIdRef.current) return true;

      const msg = message as {
        response?: {
          artifacts?: Record<string, ArtifactEntry>;
          error?: { message?: string; type?: string };
        };
        complete?: boolean;
        error?: unknown;
      };

      if (msg.error) {
        const errStr = typeof msg.error === "string"
          ? msg.error
          : (msg.error as { message?: string })?.message || "Unknown error";
        setRunError(errStr);
        setRunState("error");
        return true;
      }

      const resp = msg.response;
      if (resp?.error) {
        setRunError(resp.error.message || resp.error.type || "Action failed");
        setRunState("error");
        return true;
      }

      const artifacts = resp?.artifacts;
      if (artifacts) {
        for (const [port, entry] of Object.entries(artifacts)) {
          if (entry["artifact-type"] === "ExecutionProgressArtifact") continue;
          if (entry["artifact-type"] === "ExplainArtifact") {
            setExplainEvents((prev) => [...prev, entry]);
            continue;
          }
          const streamable =
            entry["artifact-type"] === "ReportArtifact" ||
            entry["artifact-type"] === "TextBlobArtifact";
          if (streamable) {
            setOutputArtifacts((prev) => {
              const idx = prev.findIndex(
                (o) => o.port === port && o.entry["artifact-type"] === entry["artifact-type"],
              );
              if (idx >= 0) {
                const existing = prev[idx];
                const textKey = entry["artifact-type"] === "ReportArtifact" ? "narrative" : "text";
                const merged = {
                  ...existing,
                  entry: {
                    ...existing.entry,
                    artifact: {
                      ...existing.entry.artifact,
                      [textKey]:
                        String(existing.entry.artifact[textKey] ?? "") +
                        String(entry.artifact[textKey] ?? ""),
                    },
                  },
                };
                const next = [...prev];
                next[idx] = merged;
                return next;
              }
              return [...prev, { port, entry }];
            });
          } else {
            setOutputArtifacts((prev) => [...prev, { port, entry }]);
          }
        }
      }

      if (msg.complete) {
        setRunState("done");
        return true;
      }
      return false;
    };

    socket.makeRequestMulti(
      "action",
      {
        "run-id": `run-ui-${crypto.randomUUID().slice(0, 8)}`,
        "step-id": "step-1",
        capability: selected.action,
        params,
      },
      receiver,
      120000,
      1,
      flowId || "default",
    );
  }, [socket, flowId, selected, inputValues, typeOverrides]);

  if (loading) {
    return (
      <div style={{ padding: sz(28), color: theme.text.muted }}>
        Loading actions...
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ padding: sz(28), color: theme.semantic.error }}>
        Error loading actions: {error}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", height: "var(--page-height)", overflow: "hidden" }}>
      {/* Action list */}
      <div style={{
        width: sz(240),
        minWidth: sz(200),
        borderRight: `1px solid ${theme.border.default}`,
        overflowY: "auto",
        background: theme.surface.base,
      }}>
        <div style={{
          padding: `${sz(10)}px ${sz(16)}px`,
          borderBottom: `1px solid ${theme.border.default}`,
        }}>
          <SectionLabel>ACTIONS ({actions.length})</SectionLabel>
        </div>
        {actions.map((a) => (
          <div
            key={a.action}
            onClick={() => handleSelect(a)}
            style={{
              padding: `${sz(8)}px ${sz(16)}px`,
              cursor: "pointer",
              background: selected?.action === a.action ? theme.surface.overlay : "transparent",
              borderBottom: `1px solid ${theme.border.subtle}`,
              fontSize: sz(12),
              fontFamily: theme.font.mono,
              color: selected?.action === a.action ? theme.text.primary : theme.text.secondary,
            }}
          >
            {a.action}
          </div>
        ))}
      </div>

      {/* Detail / execution panel */}
      <div style={{ flex: 1, overflowY: "auto", padding: sz(20) }}>
        {!selected ? (
          <div style={{ color: theme.text.muted, fontSize: sz(13) }}>
            Select an action to explore its inputs and outputs.
          </div>
        ) : (
          <>
            <h2 style={{
              margin: 0,
              fontSize: sz(16),
              fontFamily: theme.font.mono,
              color: theme.text.primary,
            }}>
              {selected.action}
            </h2>

            {/* Port summary */}
            <div style={{
              display: "flex",
              gap: sz(32),
              marginTop: sz(12),
              fontSize: sz(11),
              color: theme.text.muted,
            }}>
              <div>
                <strong>Inputs:</strong>{" "}
                {Object.entries(selected.inputs).map(([p, s]) => (
                  <span key={p} style={{ marginRight: sz(8) }}>
                    {p}
                    <span style={{ color: theme.text.subtle }}>
                      :{artifactTypeLabel(s["artifact-type"])}
                    </span>
                    {s.optional && <span style={{ fontStyle: "italic" }}> (opt)</span>}
                  </span>
                ))}
                {Object.keys(selected.inputs).length === 0 && "none"}
              </div>
              <div>
                <strong>Outputs:</strong>{" "}
                {Object.entries(selected.outputs).map(([p, s]) => (
                  <span key={p} style={{ marginRight: sz(8) }}>
                    {p}
                    <span style={{ color: theme.text.subtle }}>
                      :{artifactTypeLabel(s["artifact-type"])}
                    </span>
                  </span>
                ))}
                {Object.keys(selected.outputs).length === 0 && "none"}
              </div>
            </div>

            {/* Input form */}
            {Object.keys(selected.inputs).length > 0 && (
              <div style={{ marginTop: sz(16) }}>
                <SectionLabel>INPUTS</SectionLabel>
                {Object.entries(selected.inputs).map(([port, spec]) => {
                  const types = Array.isArray(spec["artifact-type"])
                    ? spec["artifact-type"]
                    : [spec["artifact-type"]];
                  const chosenType = typeOverrides[port] ?? types[0];
                  const isText = chosenType === "TextBlobArtifact";
                  const hasMultipleTypes = types.length > 1;
                  return (
                    <div key={port} style={{ marginTop: sz(8) }}>
                      <label style={{
                        display: "block",
                        fontSize: sz(11),
                        color: theme.text.secondary,
                        marginBottom: sz(2),
                        fontFamily: theme.font.mono,
                      }}>
                        {port}
                        {!hasMultipleTypes && (
                          <span style={{ color: theme.text.subtle, marginLeft: sz(6) }}>
                            {types[0]}
                          </span>
                        )}
                        {spec.optional && (
                          <span style={{ fontStyle: "italic", color: theme.text.muted }}>
                            {" "}optional
                          </span>
                        )}
                      </label>
                      {hasMultipleTypes && (
                        <select
                          value={chosenType}
                          onChange={(e) => {
                            setTypeOverrides((prev) => ({ ...prev, [port]: e.target.value }));
                            setInputValues((prev) => ({
                              ...prev,
                              [port]: defaultInputValue(e.target.value),
                            }));
                          }}
                          style={{
                            marginBottom: sz(4),
                            padding: `${sz(4)}px ${sz(6)}px`,
                            fontSize: sz(11),
                            fontFamily: theme.font.mono,
                            background: theme.surface.elevated,
                            border: `1px solid ${theme.border.medium}`,
                            borderRadius: sz(4),
                            color: theme.text.secondary,
                          }}
                        >
                          {types.map((t) => (
                            <option key={t} value={t}>{t}</option>
                          ))}
                        </select>
                      )}
                      {isText ? (
                        <input
                          type="text"
                          value={inputValues[port] ?? ""}
                          onChange={(e) => handleInputChange(port, e.target.value)}
                          placeholder={`Enter text for ${port}`}
                          style={{
                            width: "100%",
                            padding: `${sz(6)}px ${sz(8)}px`,
                            fontSize: sz(12),
                            fontFamily: theme.font.mono,
                            background: theme.surface.elevated,
                            border: `1px solid ${theme.border.medium}`,
                            borderRadius: sz(4),
                            color: theme.text.primary,
                            boxSizing: "border-box",
                          }}
                        />
                      ) : (
                        <textarea
                          value={inputValues[port] ?? ""}
                          onChange={(e) => handleInputChange(port, e.target.value)}
                          placeholder={`JSON artifact for ${port}`}
                          rows={4}
                          style={{
                            width: "100%",
                            padding: `${sz(6)}px ${sz(8)}px`,
                            fontSize: sz(12),
                            fontFamily: theme.font.mono,
                            background: theme.surface.elevated,
                            border: `1px solid ${theme.border.medium}`,
                            borderRadius: sz(4),
                            color: theme.text.primary,
                            resize: "vertical",
                            boxSizing: "border-box",
                          }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Execute button */}
            <div style={{ marginTop: sz(16) }}>
              <button
                onClick={handleExecute}
                disabled={runState === "running"}
                style={{
                  padding: `${sz(6)}px ${sz(16)}px`,
                  fontSize: sz(12),
                  fontFamily: theme.font.mono,
                  background: runState === "running" ? theme.surface.overlay : theme.palette.blue,
                  color: runState === "running" ? theme.text.muted : "#fff",
                  border: "none",
                  borderRadius: sz(4),
                  cursor: runState === "running" ? "wait" : "pointer",
                }}
              >
                {runState === "running" ? "Running..." : "Execute"}
              </button>
            </div>

            {/* Error */}
            {runError && (
              <div style={{
                marginTop: sz(12),
                padding: `${sz(8)}px ${sz(12)}px`,
                background: `${theme.semantic.error}18`,
                border: `1px solid ${theme.semantic.error}`,
                borderRadius: sz(4),
                fontSize: sz(12),
                color: theme.semantic.error,
                fontFamily: theme.font.mono,
              }}>
                {runError}
              </div>
            )}

            {/* Output artifacts */}
            {outputArtifacts.length > 0 && (
              <div style={{ marginTop: sz(20) }}>
                <SectionLabel>OUTPUTS</SectionLabel>
                {outputArtifacts.map((oa, i) => (
                  <ArtifactRenderer
                    key={`${oa.port}-${i}`}
                    port={oa.port}
                    entry={oa.entry}
                    theme={theme}
                    sz={sz}
                  />
                ))}
              </div>
            )}

            {/* Explain events */}
            {explainEvents.length > 0 && (
              <div style={{ marginTop: sz(20) }}>
                <SectionLabel>EXPLAINABILITY ({explainEvents.length} events)</SectionLabel>
                <pre style={{
                  background: theme.surface.overlay,
                  border: `1px solid ${theme.border.default}`,
                  borderRadius: sz(4),
                  padding: sz(12),
                  fontSize: sz(11),
                  color: theme.text.secondary,
                  fontFamily: theme.font.mono,
                  overflow: "auto",
                  maxHeight: sz(300),
                }}>
                  {JSON.stringify(explainEvents.map((e) => e.artifact), null, 2)}
                </pre>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function ArtifactRenderer({
  port,
  entry,
  theme,
  sz,
}: {
  port: string;
  entry: ArtifactEntry;
  theme: ReturnType<typeof useTheme>["theme"];
  sz: ReturnType<typeof useTheme>["sz"];
}) {
  const atype = entry["artifact-type"];
  const artifact = entry.artifact;

  return (
    <div style={{ marginTop: sz(12) }}>
      <div style={{
        fontSize: sz(11),
        color: theme.text.muted,
        fontFamily: theme.font.mono,
        marginBottom: sz(4),
      }}>
        {port} <span style={{ color: theme.text.subtle }}>({atype})</span>
      </div>

      {atype === "TabularArtifact" ? (
        <TabularView artifact={artifact} theme={theme} sz={sz} />
      ) : atype === "TextBlobArtifact" ? (
        <div style={{
          background: theme.surface.overlay,
          border: `1px solid ${theme.border.default}`,
          borderRadius: sz(4),
          padding: sz(12),
          fontSize: sz(12),
          color: theme.text.primary,
          fontFamily: theme.font.mono,
          whiteSpace: "pre-wrap",
        }}>
          {String(artifact.text ?? "")}
        </div>
      ) : atype === "QuerySpecArtifact" ? (
        <pre style={{
          background: theme.surface.overlay,
          border: `1px solid ${theme.border.default}`,
          borderRadius: sz(4),
          padding: sz(12),
          fontSize: sz(11),
          color: theme.text.secondary,
          fontFamily: theme.font.mono,
          overflow: "auto",
          maxHeight: sz(400),
        }}>
          {JSON.stringify(artifact, null, 2)}
        </pre>
      ) : atype === "ReportArtifact" ? (
        <div style={{
          background: theme.surface.overlay,
          border: `1px solid ${theme.border.default}`,
          borderRadius: sz(4),
          padding: sz(12),
          fontSize: sz(12),
          color: theme.text.primary,
          whiteSpace: "pre-wrap",
        }}>
          {String(artifact.narrative ?? "")}
        </div>
      ) : (
        <pre style={{
          background: theme.surface.overlay,
          border: `1px solid ${theme.border.default}`,
          borderRadius: sz(4),
          padding: sz(12),
          fontSize: sz(11),
          color: theme.text.secondary,
          fontFamily: theme.font.mono,
          overflow: "auto",
          maxHeight: sz(400),
        }}>
          {JSON.stringify(artifact, null, 2)}
        </pre>
      )}
    </div>
  );
}

function TabularView({
  artifact,
  theme,
  sz,
}: {
  artifact: Record<string, unknown>;
  theme: ReturnType<typeof useTheme>["theme"];
  sz: ReturnType<typeof useTheme>["sz"];
}) {
  const columns = (artifact.columns as { name: string }[]) ?? [];
  const rows = (artifact.rows as Record<string, unknown>[]) ?? [];
  const colNames = columns.map((c) => c.name ?? "?");

  if (colNames.length === 0) {
    return <div style={{ color: theme.text.muted, fontSize: sz(12) }}>(empty table)</div>;
  }

  return (
    <div style={{ overflow: "auto" }}>
      <table style={{
        borderCollapse: "collapse",
        fontSize: sz(11),
        fontFamily: theme.font.mono,
        width: "100%",
      }}>
        <thead>
          <tr>
            {colNames.map((c) => (
              <th
                key={c}
                style={{
                  textAlign: "left",
                  padding: `${sz(4)}px ${sz(8)}px`,
                  borderBottom: `2px solid ${theme.border.default}`,
                  color: theme.text.secondary,
                  fontWeight: 600,
                  whiteSpace: "nowrap",
                }}
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri}>
              {colNames.map((c) => (
                <td
                  key={c}
                  style={{
                    padding: `${sz(3)}px ${sz(8)}px`,
                    borderBottom: `1px solid ${theme.border.subtle}`,
                    color: theme.text.primary,
                    whiteSpace: "nowrap",
                  }}
                >
                  {String(row[c] ?? "")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{
        fontSize: sz(11),
        color: theme.text.muted,
        marginTop: sz(4),
      }}>
        {rows.length} row{rows.length !== 1 ? "s" : ""}
      </div>
    </div>
  );
}
