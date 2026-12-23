import { useCallback, useMemo, useState, useRef } from "react";
import { useSocket } from "@trustgraph/react-provider";
import { useSessionStore } from "@trustgraph/react-state";
import { SectionLabel, useTheme } from "@trustgraph/trustkit";

const TG = "https://trustgraph.ai/ns/";
const PROV = "http://www.w3.org/ns/prov#";

interface ArtifactEntry {
  "artifact-type": string;
  artifact: Record<string, unknown>;
}

interface StepArtifacts {
  [port: string]: ArtifactEntry;
}

interface PlanStep {
  stepId: string;
  action: string;
  order: string;
  dependsOn: string[];
}

type StepStatusValue = "pending" | "started" | "running" | "complete" | "failed";

interface StepState {
  status: StepStatusValue;
  detail?: string;
}

type RunState = "idle" | "running" | "done" | "error";

function explainVal(node: Record<string, unknown>, predicate: string): string {
  const vals = node[predicate] as unknown[] | undefined;
  if (!vals || vals.length === 0) return "";
  const v = vals[0];
  if (typeof v === "object" && v !== null) {
    const d = v as Record<string, string>;
    return d["@value"] ?? d["@id"] ?? "";
  }
  return String(v);
}

export function OrchestratorPage() {
  const { theme, sz } = useTheme();
  const socket = useSocket();
  const flowId = useSessionStore((s) => s.flowId);

  const [goal, setGoal] = useState("");
  const [runState, setRunState] = useState<RunState>("idle");
  const [runError, setRunError] = useState<string | null>(null);
  const [runId, setRunId] = useState("");
  const [planSteps, setPlanSteps] = useState<PlanStep[]>([]);
  const [stepStates, setStepStates] = useState<Record<string, StepState>>({});
  const [stepArtifacts, setStepArtifacts] = useState<
    Record<string, StepArtifacts>
  >({});
  const [execUris, setExecUris] = useState<Record<string, string>>({});
  const [explainDetail, setExplainDetail] = useState<Record<string, unknown>[]>([]);
  const [selectedStep, setSelectedStep] = useState<string | null>(null);
  const runIdRef = useRef(0);

  const handleExecute = useCallback(() => {
    if (!goal.trim()) return;

    const thisRun = ++runIdRef.current;
    setRunState("running");
    setRunError(null);
    setRunId("");
    setPlanSteps([]);
    setStepStates({});
    setStepArtifacts({});
    setExecUris({});
    setExplainDetail([]);
    setSelectedStep(null);

    const receiver = (message: unknown): boolean => {
      if (thisRun !== runIdRef.current) return true;

      const msg = message as {
        response?: Record<string, unknown>;
        complete?: boolean;
        error?: unknown;
      };

      if (msg.error) {
        const errStr = typeof msg.error === "string"
          ? msg.error
          : (msg.error as Record<string, string>)?.message || "Unknown error";
        setRunError(errStr);
        setRunState("error");
        return true;
      }

      const resp = msg.response;
      if (!resp) {
        if (msg.complete) { setRunState("done"); return true; }
        return false;
      }

      if (resp.error) {
        const e = resp.error as Record<string, string>;
        setRunError(e.message || e.type || "Orchestrator failed");
        setRunState("error");
        return true;
      }

      if (resp["run-id"]) setRunId(String(resp["run-id"]));

      const explain = resp.explain as Record<string, unknown>[] | undefined;
      if (explain?.length) {
        const byId: Record<string, Record<string, unknown>> = {};
        for (const node of explain) {
          const id = node["@id"] as string;
          if (id) byId[id] = node;
        }

        for (const node of Object.values(byId)) {
          const types = (node["@type"] as string[]) || [];

          if (types.includes(TG + "ExecutionPlan")) {
            const stepRefs = (node[TG + "planStep"] as { "@id": string }[]) || [];
            const steps: PlanStep[] = [];
            for (const ref of stepRefs) {
              const stepNode = byId[ref["@id"]];
              if (stepNode) {
                const depRefs = (stepNode[TG + "dependsOn"] as { "@id": string }[]) || [];
                const deps: string[] = [];
                for (const dep of depRefs) {
                  const depNode = byId[dep["@id"]];
                  if (depNode) deps.push(explainVal(depNode, TG + "stepId"));
                }
                steps.push({
                  stepId: explainVal(stepNode, TG + "stepId"),
                  action: explainVal(stepNode, TG + "action"),
                  order: explainVal(stepNode, TG + "stepOrder"),
                  dependsOn: deps,
                });
              }
            }
            steps.sort((a, b) => a.order.localeCompare(b.order));
            setPlanSteps(steps);
          }

          const derivedFrom = (node[PROV + "wasDerivedFrom"] as { "@id": string }[]) || [];
          const isLinkedToExec = derivedFrom.some((d) =>
            (d["@id"] ?? "").startsWith("urn:tg:exec:"),
          );
          if (isLinkedToExec && !types.includes(TG + "StepExecution")) {
            setExplainDetail((prev) => [...prev, node]);
          }

          if (types.includes(TG + "StepExecution")) {
            const stepId = explainVal(node, TG + "stepId");
            const status = explainVal(node, TG + "status") as StepStatusValue;
            const duration = explainVal(node, TG + "durationMs");
            const error = explainVal(node, TG + "error");
            const processed = explainVal(node, TG + "processed");
            const total = explainVal(node, TG + "total");
            const execUri = node["@id"] as string;

            if (execUri && status === "started") {
              setExecUris((prev) => ({ ...prev, [stepId]: execUri }));
            }

            let detail = "";
            if (status === "complete" && duration) detail = `${parseInt(duration)}ms`;
            if (status === "running" && processed) {
              detail = total ? `${processed}/${total}` : `${processed} processed`;
            }
            if (status === "failed" && error) detail = error;

            setStepStates((prev) => ({ ...prev, [stepId]: { status, detail } }));
          }
        }
      }

      const detail = resp["explain-detail"] as Record<string, unknown>[];
      if (detail?.length) {
        setExplainDetail((prev) => [...prev, ...detail]);
      }

      const stepId = resp["step-id"] as string;
      const artifacts = resp.artifacts as Record<string, ArtifactEntry> | undefined;
      if (stepId && artifacts) {
        setStepArtifacts((prev) => {
          const existing = { ...(prev[stepId] ?? {}) };
          for (const [port, entry] of Object.entries(artifacts)) {
            if (entry["artifact-type"] === "ExecutionProgressArtifact") continue;

            const streamable =
              entry["artifact-type"] === "ReportArtifact" ||
              entry["artifact-type"] === "TextBlobArtifact";

            if (streamable && existing[port]) {
              const textKey = entry["artifact-type"] === "ReportArtifact" ? "narrative" : "text";
              existing[port] = {
                ...existing[port],
                artifact: {
                  ...existing[port].artifact,
                  [textKey]:
                    String(existing[port].artifact[textKey] ?? "") +
                    String(entry.artifact[textKey] ?? ""),
                },
              };
            } else {
              existing[port] = entry;
            }
          }
          return { ...prev, [stepId]: existing };
        });
      }

      if (msg.complete) {
        setRunState("done");
        return true;
      }
      return false;
    };

    socket.makeRequestMulti(
      "orchestrator",
      { goal: goal.trim() },
      receiver,
      300000,
      1,
      flowId || "default",
    );
  }, [socket, flowId, goal]);

  const statusColor = (status: string) => {
    switch (status) {
      case "started": return theme.semantic.info;
      case "running": return theme.semantic.thinking;
      case "complete": return theme.semantic.success;
      case "failed": return theme.semantic.error;
      default: return theme.text.subtle;
    }
  };

  const selectedStepDetail = useMemo(() => {
    if (!selectedStep) return [];
    const uri = execUris[selectedStep];
    if (!uri) return [];
    return explainDetail.filter((node) => {
      const derived = node[PROV + "wasDerivedFrom"] as { "@id": string }[] | undefined;
      return derived?.some((d) => d["@id"] === uri);
    });
  }, [selectedStep, execUris, explainDetail]);

  return (
    <div style={{ height: "var(--page-height)", overflowY: "auto", padding: sz(20) }}>
      {/* Goal input */}
      <SectionLabel>GOAL</SectionLabel>
      <div style={{ display: "flex", gap: sz(8), marginTop: sz(8) }}>
        <input
          type="text"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && runState !== "running") handleExecute(); }}
          placeholder="Describe what you want to accomplish..."
          style={{
            flex: 1,
            padding: `${sz(8)}px ${sz(12)}px`,
            fontSize: sz(13),
            fontFamily: theme.font.mono,
            background: theme.surface.elevated,
            border: `1px solid ${theme.border.medium}`,
            borderRadius: sz(4),
            color: theme.text.primary,
          }}
        />
        <button
          onClick={handleExecute}
          disabled={runState === "running" || !goal.trim()}
          style={{
            padding: `${sz(8)}px ${sz(20)}px`,
            fontSize: sz(12),
            fontFamily: theme.font.mono,
            background: runState === "running" ? theme.surface.overlay : theme.palette.blue,
            color: runState === "running" ? theme.text.muted : "#000",
            border: "none",
            borderRadius: sz(4),
            cursor: runState === "running" ? "wait" : "pointer",
            fontWeight: 600,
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

      {/* Run info */}
      {runId && (
        <div style={{
          marginTop: sz(12),
          fontSize: sz(11),
          color: theme.text.muted,
          fontFamily: theme.font.mono,
        }}>
          Run: {runId}
        </div>
      )}

      {/* Plan DAG */}
      {planSteps.length > 0 && (
        <div style={{ marginTop: sz(16) }}>
          <SectionLabel>PLAN</SectionLabel>
          <PlanDag
            steps={planSteps}
            stepStates={stepStates}
            selectedStep={selectedStep}
            onSelectStep={setSelectedStep}
            statusColor={statusColor}
            theme={theme}
            sz={sz}
          />
          {/* Step detail panel */}
          {selectedStep && (
            <div style={{
              marginTop: sz(8),
              padding: sz(12),
              background: theme.surface.elevated,
              border: `1px solid ${theme.border.medium}`,
              borderRadius: sz(4),
            }}>
              <div style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: sz(8),
              }}>
                <span style={{
                  fontSize: sz(12),
                  fontFamily: theme.font.mono,
                  color: theme.text.primary,
                  fontWeight: 600,
                }}>
                  {selectedStep}
                  {planSteps.find((s) => s.stepId === selectedStep)?.action && (
                    <span style={{ color: theme.text.subtle, fontWeight: 400 }}>
                      {" "}({planSteps.find((s) => s.stepId === selectedStep)!.action})
                    </span>
                  )}
                </span>
                <span
                  onClick={() => setSelectedStep(null)}
                  style={{
                    fontSize: sz(11),
                    color: theme.text.muted,
                    cursor: "pointer",
                    fontFamily: theme.font.mono,
                  }}
                >
                  close
                </span>
              </div>
              {/* Status */}
              {stepStates[selectedStep] && (
                <div style={{
                  fontSize: sz(11),
                  fontFamily: theme.font.mono,
                  color: statusColor(stepStates[selectedStep].status),
                  marginBottom: sz(8),
                }}>
                  {stepStates[selectedStep].status}
                  {stepStates[selectedStep].detail && (
                    <span style={{ color: theme.text.muted }}>
                      {" "}— {stepStates[selectedStep].detail}
                    </span>
                  )}
                </div>
              )}
              {/* Explain detail */}
              {selectedStepDetail.length > 0 ? (
                <div>
                  {selectedStepDetail.map((node, i) => (
                    <DetailNode key={i} node={node} theme={theme} sz={sz} />
                  ))}
                </div>
              ) : (
                <div style={{
                  fontSize: sz(11),
                  color: theme.text.muted,
                  fontFamily: theme.font.mono,
                }}>
                  No detail available for this step.
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Step artifacts */}
      {Object.entries(stepArtifacts).some(([, ports]) => Object.keys(ports).length > 0) && (
        <div style={{ marginTop: sz(20) }}>
          <SectionLabel>OUTPUTS</SectionLabel>
          {Object.entries(stepArtifacts)
            .filter(([, ports]) => Object.keys(ports).length > 0)
            .map(([stepId, ports]) => (
            <div key={stepId} style={{ marginTop: sz(12) }}>
              <div style={{
                fontSize: sz(11),
                fontFamily: theme.font.mono,
                color: theme.text.muted,
                fontWeight: 600,
                marginBottom: sz(4),
              }}>
                {stepId}
                {planSteps.find((s) => s.stepId === stepId)?.action && (
                  <span style={{ color: theme.text.subtle, fontWeight: 400 }}>
                    {" "}({planSteps.find((s) => s.stepId === stepId)!.action})
                  </span>
                )}
              </div>
              {Object.entries(ports).map(([port, entry]) => (
                <ArtifactRenderer
                  key={port}
                  port={port}
                  entry={entry}
                  theme={theme}
                  sz={sz}
                />
              ))}
            </div>
          ))}
        </div>
      )}

    </div>
  );
}

function PlanDag({
  steps,
  stepStates,
  selectedStep,
  onSelectStep,
  statusColor,
  theme,
  sz,
}: {
  steps: PlanStep[];
  stepStates: Record<string, StepState>;
  selectedStep: string | null;
  onSelectStep: (id: string | null) => void;
  statusColor: (s: string) => string;
  theme: ReturnType<typeof useTheme>["theme"];
  sz: ReturnType<typeof useTheme>["sz"];
}) {
  const nodeW = sz(120);
  const nodeH = sz(36);
  const gapX = sz(40);
  const gapY = sz(16);
  const padX = sz(16);
  const padY = sz(12);

  const ranks: Map<string, number> = new Map();

  for (const step of steps) {
    if (step.dependsOn.length === 0) {
      ranks.set(step.stepId, 0);
    } else {
      let maxRank = 0;
      for (const dep of step.dependsOn) {
        maxRank = Math.max(maxRank, (ranks.get(dep) ?? 0) + 1);
      }
      ranks.set(step.stepId, maxRank);
    }
  }

  // Group steps by rank for vertical stacking
  const byRank: Map<number, PlanStep[]> = new Map();
  for (const step of steps) {
    const r = ranks.get(step.stepId) ?? 0;
    if (!byRank.has(r)) byRank.set(r, []);
    byRank.get(r)!.push(step);
  }

  const maxRank = Math.max(0, ...Array.from(ranks.values()));
  const maxPerRank = Math.max(1, ...Array.from(byRank.values()).map((s) => s.length));

  const svgW = padX * 2 + (maxRank + 1) * nodeW + maxRank * gapX;
  const svgH = padY * 2 + maxPerRank * nodeH + (maxPerRank - 1) * gapY;

  // Position each step
  const positions: Map<string, { x: number; y: number }> = new Map();
  for (const [rank, rankSteps] of byRank) {
    const totalH = rankSteps.length * nodeH + (rankSteps.length - 1) * gapY;
    const startY = (svgH - totalH) / 2;
    rankSteps.forEach((step, i) => {
      positions.set(step.stepId, {
        x: padX + rank * (nodeW + gapX),
        y: startY + i * (nodeH + gapY),
      });
    });
  }

  return (
    <svg
      width={svgW}
      height={svgH}
      style={{ display: "block", marginTop: sz(6) }}
    >
      {/* Edges */}
      {steps.flatMap((step) =>
        step.dependsOn.map((dep) => {
          const from = positions.get(dep);
          const to = positions.get(step.stepId);
          if (!from || !to) return null;
          const x1 = from.x + nodeW;
          const y1 = from.y + nodeH / 2;
          const x2 = to.x;
          const y2 = to.y + nodeH / 2;
          const mx = (x1 + x2) / 2;
          return (
            <g key={`${dep}-${step.stepId}`}>
              <path
                d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                stroke={theme.border.medium}
                strokeWidth={1.5}
                fill="none"
              />
              {/* Arrowhead */}
              <polygon
                points={`${x2},${y2} ${x2 - 6},${y2 - 3} ${x2 - 6},${y2 + 3}`}
                fill={theme.border.medium}
              />
            </g>
          );
        }),
      )}
      {/* Nodes */}
      {steps.map((step) => {
        const pos = positions.get(step.stepId);
        if (!pos) return null;
        const state = stepStates[step.stepId];
        const color = state ? statusColor(state.status) : theme.text.subtle;
        const isSelected = selectedStep === step.stepId;
        return (
          <g
            key={step.stepId}
            onClick={() => onSelectStep(isSelected ? null : step.stepId)}
            style={{ cursor: "pointer" }}
          >
            <rect
              x={pos.x}
              y={pos.y}
              width={nodeW}
              height={nodeH}
              rx={sz(4)}
              fill={isSelected ? `${color}20` : theme.surface.elevated}
              stroke={color}
              strokeWidth={isSelected ? 2 : 1}
            />
            <text
              x={pos.x + nodeW / 2}
              y={pos.y + nodeH / 2 - sz(4)}
              textAnchor="middle"
              dominantBaseline="middle"
              fill={theme.text.primary}
              fontSize={sz(10)}
              fontFamily={theme.font.mono}
              fontWeight={600}
            >
              {step.action}
            </text>
            <text
              x={pos.x + nodeW / 2}
              y={pos.y + nodeH / 2 + sz(7)}
              textAnchor="middle"
              dominantBaseline="middle"
              fill={color}
              fontSize={sz(8)}
              fontFamily={theme.font.mono}
            >
              {state ? `${state.status}${state.detail ? ` (${state.detail})` : ""}` : "pending"}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function DetailNode({
  node,
  theme,
  sz,
}: {
  node: Record<string, unknown>;
  theme: ReturnType<typeof useTheme>["theme"];
  sz: ReturnType<typeof useTheme>["sz"];
}) {
  const types = (node["@type"] as string[]) || [];
  const typeName = types
    .filter((t) => t.startsWith(TG) && t !== "http://www.w3.org/ns/prov#Entity")
    .map((t) => t.replace(TG, ""))[0] ?? "Detail";

  const duration = explainVal(node, TG + "durationMs");
  const label = explainVal(node, "http://www.w3.org/2000/01/rdf-schema#label");

  // Collect interesting properties (skip @id, @type, prov, label, duration)
  const skip = new Set([
    "@id", "@type",
    PROV + "wasDerivedFrom",
    "http://www.w3.org/2000/01/rdf-schema#label",
    TG + "durationMs",
  ]);

  const props: { key: string; value: string }[] = [];
  for (const [k] of Object.entries(node)) {
    if (skip.has(k)) continue;
    const val = explainVal(node, k);
    if (val) {
      const shortKey = k.startsWith(TG) ? k.replace(TG, "") : k;
      props.push({ key: shortKey, value: val });
    }
  }

  return (
    <div style={{
      marginBottom: sz(8),
      padding: `${sz(6)}px ${sz(10)}px`,
      background: theme.surface.card,
      border: `1px solid ${theme.border.subtle}`,
      borderRadius: sz(4),
    }}>
      <div style={{
        display: "flex",
        justifyContent: "space-between",
        fontSize: sz(11),
        fontFamily: theme.font.mono,
        marginBottom: props.length > 0 ? sz(4) : 0,
      }}>
        <span style={{ color: theme.palette.cyan, fontWeight: 600 }}>
          {label || typeName}
        </span>
        {duration && (
          <span style={{ color: theme.text.muted }}>{parseInt(duration)}ms</span>
        )}
      </div>
      {props.map((p) => (
        <div key={p.key} style={{
          fontSize: sz(10),
          fontFamily: theme.font.mono,
          color: theme.text.secondary,
          padding: `${sz(1)}px 0`,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}>
          <span style={{ color: theme.text.muted }}>{p.key}: </span>
          {p.value}
        </div>
      ))}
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
    <div style={{ marginTop: sz(8) }}>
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
          background: theme.surface.elevated,
          border: `1px solid ${theme.border.medium}`,
          borderRadius: sz(4),
          padding: sz(12),
          fontSize: sz(12),
          color: theme.text.primary,
          fontFamily: theme.font.mono,
          whiteSpace: "pre-wrap",
        }}>
          {String(artifact.text ?? "")}
        </div>
      ) : atype === "ReportArtifact" ? (
        <div style={{
          background: theme.surface.elevated,
          border: `1px solid ${theme.border.medium}`,
          borderRadius: sz(4),
          padding: sz(12),
          fontSize: sz(12),
          color: theme.text.primary,
          whiteSpace: "pre-wrap",
        }}>
          {String(artifact.narrative ?? "")}
        </div>
      ) : atype === "GeoJsonArtifact" ? (
        <GeoJsonView artifact={artifact} theme={theme} sz={sz} />
      ) : (
        <pre style={{
          background: theme.surface.elevated,
          border: `1px solid ${theme.border.medium}`,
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
      <div style={{ fontSize: sz(11), color: theme.text.muted, marginTop: sz(4) }}>
        {rows.length} row{rows.length !== 1 ? "s" : ""}
      </div>
    </div>
  );
}

function GeoJsonView({
  artifact,
  theme,
  sz,
}: {
  artifact: Record<string, unknown>;
  theme: ReturnType<typeof useTheme>["theme"];
  sz: ReturnType<typeof useTheme>["sz"];
}) {
  const features = (artifact.features as Record<string, unknown>[]) ?? [];
  if (features.length === 0) {
    return (
      <pre style={{
        background: theme.surface.elevated,
        border: `1px solid ${theme.border.medium}`,
        borderRadius: sz(4),
        padding: sz(12),
        fontSize: sz(11),
        color: theme.text.secondary,
        fontFamily: theme.font.mono,
        overflow: "auto",
      }}>
        {JSON.stringify(artifact, null, 2)}
      </pre>
    );
  }

  return (
    <div style={{
      background: theme.surface.elevated,
      border: `1px solid ${theme.border.medium}`,
      borderRadius: sz(4),
      padding: sz(12),
    }}>
      {features.map((feat, i) => {
        const props = (feat.properties as Record<string, unknown>) ?? {};
        const geom = (feat.geometry as Record<string, unknown>) ?? {};
        const geomType = String(geom.type ?? "?");
        const label = String(
          props.label ?? props.sitedesc ?? props.notation ?? "unnamed",
        );
        return (
          <div key={i} style={{
            fontSize: sz(11),
            fontFamily: theme.font.mono,
            color: theme.text.secondary,
            padding: `${sz(2)}px 0`,
          }}>
            <span style={{ color: theme.text.primary }}>{label}</span>{" "}
            <span style={{ color: theme.text.subtle }}>({geomType})</span>
          </div>
        );
      })}
      <div style={{ fontSize: sz(11), color: theme.text.muted, marginTop: sz(4) }}>
        {features.length} feature{features.length !== 1 ? "s" : ""}
      </div>
    </div>
  );
}
