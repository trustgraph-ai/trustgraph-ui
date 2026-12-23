import { useCallback, useMemo, useState, useRef } from "react";
import { useSocket } from "@trustgraph/react-provider";
import { useSessionStore } from "@trustgraph/react-state";
import { SectionLabel, useTheme } from "@trustgraph/trustkit";

const TG = "https://trustgraph.ai/ns/";
const PROV = "http://www.w3.org/ns/prov#";
const EXEC_POL = "https://trustgraph.ai/ontology/exec-pol/";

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
  params?: Record<string, unknown>;
}

interface RawStep {
  "step-id": string;
  capability: string;
  action?: string;
  "depends-on": string[];
  inputs: Record<string, unknown>;
  outputs?: Record<string, string>;
  "output-transforms"?: Record<string, unknown>;
  "input-transforms"?: Record<string, unknown>;
}

type OrchestratorMode = "plan-execute" | "plan-only" | "execute-workflow";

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

  const [mode, setMode] = useState<OrchestratorMode>("plan-execute");
  const [goal, setGoal] = useState("");
  const [runState, setRunState] = useState<RunState>("idle");
  const [rawPlan, setRawPlan] = useState<Record<string, unknown> | null>(null);
  const [editSteps, setEditSteps] = useState<RawStep[]>([]);
  const [workflowName, setWorkflowName] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [workflows, setWorkflows] = useState<string[]>([]);
  const [selectedWorkflow, setSelectedWorkflow] = useState("");
  const [workflowBindings, setWorkflowBindings] = useState("");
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

  const syncPlanSteps = useCallback((steps: RawStep[]) => {
    const mapped: PlanStep[] = steps.map((s, i) => ({
      stepId: s["step-id"],
      action: s.action || s.capability,
      order: String(i + 1),
      dependsOn: s["depends-on"] || [],
      params: s.inputs,
    }));
    setPlanSteps(mapped);
  }, []);

  const updateStep = useCallback((stepId: string, updater: (step: RawStep) => RawStep) => {
    setEditSteps((prev) => {
      const next = prev.map((s) => s["step-id"] === stepId ? updater({ ...s }) : s);
      syncPlanSteps(next);
      // Keep rawPlan in sync
      setRawPlan((rp) => rp ? { ...rp, steps: next } : rp);
      setSaveState("idle");
      return next;
    });
  }, [syncPlanSteps]);

  const addStep = useCallback(() => {
    setEditSteps((prev) => {
      const nextId = String(Math.max(0, ...prev.map((s) => parseInt(s["step-id"]) || 0)) + 1);
      const next: RawStep[] = [...prev, {
        "step-id": nextId,
        capability: "new-action",
        action: "new-action",
        "depends-on": [],
        inputs: {},
      }];
      syncPlanSteps(next);
      setRawPlan((rp) => rp ? { ...rp, steps: next } : rp);
      setSaveState("idle");
      return next;
    });
  }, [syncPlanSteps]);

  const removeStep = useCallback((stepId: string) => {
    setEditSteps((prev) => {
      const next = prev
        .filter((s) => s["step-id"] !== stepId)
        .map((s) => ({
          ...s,
          "depends-on": s["depends-on"].filter((d) => d !== stepId),
        }));
      syncPlanSteps(next);
      setRawPlan((rp) => rp ? { ...rp, steps: next } : rp);
      setSaveState("idle");
      if (selectedStep === stepId) setSelectedStep(null);
      return next;
    });
  }, [syncPlanSteps, selectedStep]);

  const handlePlanOnly = useCallback(() => {
    if (!goal.trim()) return;

    setRunState("running");
    setRunError(null);
    setRunId("");
    setPlanSteps([]);
    setStepStates({});
    setStepArtifacts({});
    setExecUris({});
    setExplainDetail([]);
    setSelectedStep(null);
    setRawPlan(null);
    setSaveState("idle");

    interface PlannerStep {
      "step-id": string;
      capability: string;
      action?: string;
      "depends-on"?: string[];
      inputs?: Record<string, unknown>;
    }

    interface PlannerResponse {
      "plan-id"?: string;
      steps?: PlannerStep[];
      error?: { type?: string; message?: string };
    }

    socket
      .makeRequest<{ "run-id": string; goal: string }, PlannerResponse>(
        "planner",
        { "run-id": `plan-${Date.now()}`, goal: goal.trim() },
        60000,
        1,
        flowId || "default",
      )
      .then((result) => {
        if (result.error) {
          setRunError(result.error.message || result.error.type || "Planner failed");
          setRunState("error");
          return;
        }

        const steps = result.steps || [];
        const rawSteps: RawStep[] = steps.map((s) => ({
          "step-id": s["step-id"],
          capability: s.capability,
          action: s.action,
          "depends-on": s["depends-on"] || [],
          inputs: s.inputs || {},
          outputs: (s as any).outputs,
        }));
        setEditSteps(rawSteps);
        syncPlanSteps(rawSteps);
        setRunId(result["plan-id"] || "");
        setRawPlan(result as unknown as Record<string, unknown>);
        setRunState("done");
      })
      .catch((err) => {
        setRunError(typeof err === "string" ? err : String(err));
        setRunState("error");
      });
  }, [socket, flowId, goal]);

  const loadWorkflows = useCallback(() => {
    socket.config().list("workflow").then((r: any) => {
      setWorkflows(r?.directory || []);
    }).catch(() => setWorkflows([]));
  }, [socket]);

  const handleExecuteWorkflow = useCallback(() => {
    if (!selectedWorkflow) return;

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
    setRawPlan(null);
    setSaveState("idle");

    const request: Record<string, string> = {
      operation: "execute-workflow",
      workflow: selectedWorkflow,
      goal: "",
    };
    if (workflowBindings.trim()) {
      request.bindings = workflowBindings.trim();
    }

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
        setRunError(e.message || e.type || "Workflow execution failed");
        setRunState("error");
        return true;
      }

      if (resp["run-id"] && !runId) setRunId(resp["run-id"] as string);

      const explain = resp.explain as Record<string, unknown>[];
      if (explain?.length) {
        const byId: Record<string, Record<string, unknown>> = {};
        for (const node of explain) {
          if (node["@id"]) byId[node["@id"] as string] = node;
        }

        for (const node of explain) {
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

      if (stepId && artifacts && Object.keys(artifacts).length > 0) {
        setStepArtifacts((prev) => {
          const existing = { ...(prev[stepId] ?? {}) };
          for (const [port, entry] of Object.entries(artifacts)) {
            const textKey =
              entry["artifact-type"] === "ReportArtifact" ? "narrative"
                : entry["artifact-type"] === "TextBlobArtifact" ? "text"
                  : null;
            if (textKey && existing[port]) {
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
      request,
      receiver,
      300000,
      1,
      flowId || "default",
    );
  }, [socket, flowId, selectedWorkflow, workflowBindings]);

  const handleSaveWorkflow = useCallback(() => {
    if (!rawPlan || !workflowName.trim()) return;
    setSaveState("saving");
    const toSave = { ...rawPlan, steps: editSteps };
    socket.config().putConfig([{
      type: "workflow",
      key: workflowName.trim(),
      value: JSON.stringify(toSave),
    }])
      .then(() => setSaveState("saved"))
      .catch(() => setSaveState("error"));
  }, [socket, rawPlan, editSteps, workflowName]);

  const handleLoadWorkflow = useCallback((name: string) => {
    socket.config().getConfig([{ type: "workflow", key: name }]).then((r: any) => {
      const raw = r?.config?.workflow?.[name];
      if (!raw) return;
      const wf = typeof raw === "string" ? JSON.parse(raw) : raw;
      const steps = (wf.steps || []) as RawStep[];
      setEditSteps(steps);
      syncPlanSteps(steps);
      setRawPlan(wf);
      setRunId(wf["plan-id"] || name);
      setWorkflowName(name);
      setMode("plan-only");
      setRunState("done");
      setRunError(null);
      setStepStates({});
      setStepArtifacts({});
      setExecUris({});
      setExplainDetail([]);
      setSelectedStep(null);
      setSaveState("idle");
    });
  }, [socket, syncPlanSteps]);

  const handleDeleteWorkflow = useCallback((name: string) => {
    socket.config().deleteConfig({ type: "workflow", key: name }).then(() => {
      setWorkflows((prev) => prev.filter((w) => w !== name));
      if (selectedWorkflow === name) setSelectedWorkflow("");
    });
  }, [socket, selectedWorkflow]);

  const handleExecutePlan = useCallback(() => {
    if (editSteps.length === 0) return;

    const thisRun = ++runIdRef.current;
    const planJson = JSON.stringify({ ...rawPlan, steps: editSteps });

    setMode("plan-execute");
    setRunState("running");
    setRunError(null);
    setStepStates({});
    setStepArtifacts({});
    setExecUris({});
    setExplainDetail([]);
    setSelectedStep(null);

    const request: Record<string, string> = {
      operation: "execute-plan",
      plan: planJson,
      goal: "",
    };
    if (workflowBindings.trim()) {
      request.bindings = workflowBindings.trim();
    }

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
        setRunError(e.message || e.type || "Plan execution failed");
        setRunState("error");
        return true;
      }

      if (resp["run-id"] && !runId) setRunId(resp["run-id"] as string);

      const explain = resp.explain as Record<string, unknown>[];
      if (explain?.length) {
        const byId: Record<string, Record<string, unknown>> = {};
        for (const node of explain) {
          if (node["@id"]) byId[node["@id"] as string] = node;
        }

        for (const node of explain) {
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

      if (stepId && artifacts && Object.keys(artifacts).length > 0) {
        setStepArtifacts((prev) => {
          const existing = { ...(prev[stepId] ?? {}) };
          for (const [port, entry] of Object.entries(artifacts)) {
            const textKey =
              entry["artifact-type"] === "ReportArtifact" ? "narrative"
                : entry["artifact-type"] === "TextBlobArtifact" ? "text"
                  : null;
            if (textKey && existing[port]) {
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
      request,
      receiver,
      300000,
      1,
      flowId || "default",
    );
  }, [socket, flowId, rawPlan, editSteps, runId]);

  const handleGo = useCallback(() => {
    if (mode === "plan-only") {
      handlePlanOnly();
    } else if (mode === "execute-workflow") {
      handleExecuteWorkflow();
    } else {
      handleExecute();
    }
  }, [mode, handlePlanOnly, handleExecute, handleExecuteWorkflow]);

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
      {/* Mode selector */}
      <div style={{ display: "flex", gap: sz(4), marginBottom: sz(12) }}>
        {(["plan-execute", "plan-only", "execute-workflow"] as OrchestratorMode[]).map((m) => (
          <button
            key={m}
            onClick={() => {
              setMode(m);
              if (m === "execute-workflow") loadWorkflows();
            }}
            style={{
              padding: `${sz(4)}px ${sz(12)}px`,
              fontSize: sz(11),
              fontFamily: theme.font.mono,
              background: mode === m ? theme.palette.blue : theme.surface.elevated,
              color: mode === m ? "#000" : theme.text.secondary,
              border: `1px solid ${mode === m ? theme.palette.blue : theme.border.medium}`,
              borderRadius: sz(3),
              cursor: "pointer",
              fontWeight: mode === m ? 600 : 400,
            }}
          >
            {m === "plan-execute" ? "Plan & Execute"
              : m === "plan-only" ? "Plan Only"
              : "Run Workflow"}
          </button>
        ))}
      </div>

      {/* Goal input (plan-execute / plan-only) */}
      {mode !== "execute-workflow" && (
        <>
          <SectionLabel>GOAL</SectionLabel>
          <div style={{ display: "flex", gap: sz(8), marginTop: sz(8) }}>
            <input
              type="text"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && runState !== "running") handleGo(); }}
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
              onClick={handleGo}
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
              {runState === "running" ? "Running..." : mode === "plan-only" ? "Plan" : "Execute"}
            </button>
            {mode === "plan-only" && (
              <button
                onClick={() => {
                  const emptyStep: RawStep = {
                    "step-id": "1",
                    capability: "new-action",
                    action: "new-action",
                    "depends-on": [],
                    inputs: {},
                  };
                  setEditSteps([emptyStep]);
                  syncPlanSteps([emptyStep]);
                  setRawPlan({ "plan-id": `plan-${Date.now()}`, steps: [emptyStep], inputs: {}, outputs: {} });
                  setRunId(`plan-${Date.now()}`);
                  setRunState("done");
                  setRunError(null);
                  setStepStates({});
                  setStepArtifacts({});
                  setExecUris({});
                  setExplainDetail([]);
                  setSelectedStep(null);
                  setSaveState("idle");
                  setWorkflowName("");
                }}
                style={{
                  padding: `${sz(8)}px ${sz(16)}px`,
                  fontSize: sz(12),
                  fontFamily: theme.font.mono,
                  background: theme.surface.elevated,
                  color: theme.text.secondary,
                  border: `1px solid ${theme.border.medium}`,
                  borderRadius: sz(4),
                  cursor: "pointer",
                  fontWeight: 600,
                }}
              >
                New Plan
              </button>
            )}
          </div>
        </>
      )}

      {/* Workflow selector (execute-workflow) */}
      {mode === "execute-workflow" && (
        <>
          <SectionLabel>WORKFLOW</SectionLabel>
          <div style={{ display: "flex", gap: sz(8), marginTop: sz(8), flexDirection: "column" }}>
            <div style={{ display: "flex", gap: sz(8) }}>
              <select
                value={selectedWorkflow}
                onChange={(e) => setSelectedWorkflow(e.target.value)}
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
              >
                <option value="">Select a workflow...</option>
                {workflows.map((w) => (
                  <option key={w} value={w}>{w}</option>
                ))}
              </select>
              <button
                onClick={loadWorkflows}
                style={{
                  padding: `${sz(8)}px ${sz(12)}px`,
                  fontSize: sz(11),
                  fontFamily: theme.font.mono,
                  background: theme.surface.elevated,
                  color: theme.text.secondary,
                  border: `1px solid ${theme.border.medium}`,
                  borderRadius: sz(4),
                  cursor: "pointer",
                }}
              >
                Refresh
              </button>
              {selectedWorkflow && (
                <>
                  <button
                    onClick={() => handleLoadWorkflow(selectedWorkflow)}
                    style={{
                      padding: `${sz(8)}px ${sz(12)}px`,
                      fontSize: sz(11),
                      fontFamily: theme.font.mono,
                      background: theme.surface.elevated,
                      color: theme.palette.cyan,
                      border: `1px solid ${theme.border.medium}`,
                      borderRadius: sz(4),
                      cursor: "pointer",
                    }}
                  >
                    Edit
                  </button>
                  <button
                    onClick={() => {
                      if (confirm(`Delete workflow "${selectedWorkflow}"?`)) {
                        handleDeleteWorkflow(selectedWorkflow);
                      }
                    }}
                    style={{
                      padding: `${sz(8)}px ${sz(12)}px`,
                      fontSize: sz(11),
                      fontFamily: theme.font.mono,
                      background: theme.surface.elevated,
                      color: theme.semantic.error,
                      border: `1px solid ${theme.border.medium}`,
                      borderRadius: sz(4),
                      cursor: "pointer",
                    }}
                  >
                    Delete
                  </button>
                </>
              )}
              <button
                onClick={handleGo}
                disabled={runState === "running" || !selectedWorkflow}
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
            <input
              type="text"
              value={workflowBindings}
              onChange={(e) => setWorkflowBindings(e.target.value)}
              placeholder='Bindings JSON (optional), e.g. {"goal": "Show all cost centres"}'
              style={{
                padding: `${sz(6)}px ${sz(10)}px`,
                fontSize: sz(11),
                fontFamily: theme.font.mono,
                background: theme.surface.elevated,
                border: `1px solid ${theme.border.medium}`,
                borderRadius: sz(4),
                color: theme.text.primary,
              }}
            />
          </div>
        </>
      )}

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
          {/* Step detail / editor panel */}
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
                <div style={{ display: "flex", gap: sz(8), alignItems: "center" }}>
                  {mode === "plan-only" && editSteps.length > 0 && (
                    <span
                      onClick={() => removeStep(selectedStep)}
                      style={{
                        fontSize: sz(11),
                        color: theme.semantic.error,
                        cursor: "pointer",
                        fontFamily: theme.font.mono,
                      }}
                    >
                      delete
                    </span>
                  )}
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
              </div>

              {/* Execution mode: status + explain detail */}
              {mode !== "plan-only" && (
                <>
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
                </>
              )}

              {/* Plan-only mode: editor */}
              {mode === "plan-only" && (() => {
                const raw = editSteps.find((s) => s["step-id"] === selectedStep);
                if (!raw) return null;
                return (
                  <StepEditorPanel
                    step={raw}
                    allSteps={editSteps}
                    onUpdate={(updater) => updateStep(selectedStep, updater)}
                    theme={theme}
                    sz={sz}
                  />
                );
              })()}
            </div>
          )}

          {/* Add step button */}
          {mode === "plan-only" && editSteps.length > 0 && (
            <button
              onClick={addStep}
              style={{
                marginTop: sz(8),
                padding: `${sz(4)}px ${sz(12)}px`,
                fontSize: sz(11),
                fontFamily: theme.font.mono,
                background: theme.surface.elevated,
                color: theme.text.secondary,
                border: `1px solid ${theme.border.medium}`,
                borderRadius: sz(3),
                cursor: "pointer",
              }}
            >
              + Add Step
            </button>
          )}
        </div>
      )}

      {/* Save as workflow */}
      {rawPlan && mode === "plan-only" && runState === "done" && (
        <div style={{
          marginTop: sz(16),
          padding: sz(12),
          background: theme.surface.elevated,
          border: `1px solid ${theme.border.medium}`,
          borderRadius: sz(4),
        }}>
          <SectionLabel>SAVE AS WORKFLOW</SectionLabel>
          <div style={{ display: "flex", gap: sz(8), marginTop: sz(8) }}>
            <input
              type="text"
              value={workflowName}
              onChange={(e) => { setWorkflowName(e.target.value); setSaveState("idle"); }}
              placeholder="Workflow name..."
              style={{
                flex: 1,
                padding: `${sz(6)}px ${sz(10)}px`,
                fontSize: sz(12),
                fontFamily: theme.font.mono,
                background: theme.surface.base,
                border: `1px solid ${theme.border.medium}`,
                borderRadius: sz(3),
                color: theme.text.primary,
              }}
            />
            <button
              onClick={handleSaveWorkflow}
              disabled={!workflowName.trim() || saveState === "saving"}
              style={{
                padding: `${sz(6)}px ${sz(16)}px`,
                fontSize: sz(11),
                fontFamily: theme.font.mono,
                background: saveState === "saved" ? theme.semantic.success
                  : saveState === "saving" ? theme.surface.overlay
                  : theme.palette.blue,
                color: saveState === "saved" ? "#000" : saveState === "saving" ? theme.text.muted : "#000",
                border: "none",
                borderRadius: sz(3),
                cursor: saveState === "saving" ? "wait" : "pointer",
                fontWeight: 600,
              }}
            >
              {saveState === "saved" ? "Saved" : saveState === "saving" ? "Saving..." : "Save"}
            </button>
          </div>
          {saveState === "error" && (
            <div style={{
              marginTop: sz(6),
              fontSize: sz(11),
              color: theme.semantic.error,
              fontFamily: theme.font.mono,
            }}>
              Failed to save workflow.
            </div>
          )}
          <div style={{ marginTop: sz(10) }}>
            <SectionLabel>EXECUTE PLAN</SectionLabel>
            <div style={{ display: "flex", gap: sz(8), marginTop: sz(8) }}>
              <input
                type="text"
                value={workflowBindings}
                onChange={(e) => setWorkflowBindings(e.target.value)}
                placeholder='Bindings JSON (optional), e.g. {"goal": "Show all cost centres"}'
                style={{
                  flex: 1,
                  padding: `${sz(6)}px ${sz(10)}px`,
                  fontSize: sz(11),
                  fontFamily: theme.font.mono,
                  background: theme.surface.base,
                  border: `1px solid ${theme.border.medium}`,
                  borderRadius: sz(3),
                  color: theme.text.primary,
                }}
              />
              <button
                onClick={handleExecutePlan}
                disabled={editSteps.length === 0}
                style={{
                  padding: `${sz(6)}px ${sz(16)}px`,
                  fontSize: sz(11),
                  fontFamily: theme.font.mono,
                  background: theme.semantic.success,
                  color: "#000",
                  border: "none",
                  borderRadius: sz(3),
                  cursor: "pointer",
                  fontWeight: 600,
                }}
              >
                Run
              </button>
            </div>
          </div>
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

function StepEditorPanel({
  step,
  allSteps,
  onUpdate,
  theme,
  sz,
}: {
  step: RawStep;
  allSteps: RawStep[];
  onUpdate: (updater: (s: RawStep) => RawStep) => void;
  theme: ReturnType<typeof useTheme>["theme"];
  sz: ReturnType<typeof useTheme>["sz"];
}) {
  const inputStyle = {
    padding: `${sz(4)}px ${sz(8)}px`,
    fontSize: sz(11),
    fontFamily: theme.font.mono,
    background: theme.surface.base,
    border: `1px solid ${theme.border.medium}`,
    borderRadius: sz(3),
    color: theme.text.primary,
    width: "100%",
    boxSizing: "border-box" as const,
  };

  const labelStyle = {
    fontSize: sz(10),
    fontFamily: theme.font.mono,
    color: theme.text.muted,
    marginBottom: sz(2),
    textTransform: "uppercase" as const,
    letterSpacing: "0.05em",
  };

  const otherSteps = allSteps.filter((s) => s["step-id"] !== step["step-id"]);

  return (
    <div>
      {/* Action / capability */}
      <div style={{ marginBottom: sz(10) }}>
        <div style={labelStyle}>Action</div>
        <input
          type="text"
          value={step.action || step.capability}
          onChange={(e) => onUpdate((s) => ({ ...s, action: e.target.value, capability: e.target.value }))}
          style={inputStyle}
        />
      </div>

      {/* Dependencies */}
      <div style={{ marginBottom: sz(10) }}>
        <div style={labelStyle}>Depends On</div>
        {otherSteps.length === 0 ? (
          <div style={{ fontSize: sz(10), color: theme.text.muted, fontFamily: theme.font.mono }}>
            No other steps to depend on.
          </div>
        ) : (
          <div style={{ display: "flex", gap: sz(8), flexWrap: "wrap" }}>
            {otherSteps.map((other) => {
              const depId = other["step-id"];
              const checked = step["depends-on"].includes(depId);
              return (
                <label
                  key={depId}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: sz(4),
                    fontSize: sz(11),
                    fontFamily: theme.font.mono,
                    color: theme.text.secondary,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => {
                      onUpdate((s) => ({
                        ...s,
                        "depends-on": e.target.checked
                          ? [...s["depends-on"], depId]
                          : s["depends-on"].filter((d) => d !== depId),
                      }));
                    }}
                  />
                  {depId} ({other.action || other.capability})
                </label>
              );
            })}
          </div>
        )}
      </div>

      {/* Parameters */}
      <div style={{ marginBottom: sz(10) }}>
        <div style={{ ...labelStyle, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span>Parameters</span>
          <span
            onClick={() => {
              const name = prompt("Parameter name:");
              if (name?.trim()) {
                onUpdate((s) => ({
                  ...s,
                  inputs: { ...s.inputs, [name.trim()]: "" },
                }));
              }
            }}
            style={{
              fontSize: sz(10),
              color: theme.palette.blue,
              cursor: "pointer",
              textTransform: "none" as const,
              letterSpacing: "normal",
            }}
          >
            + add
          </span>
        </div>
        {Object.entries(step.inputs).map(([key, val]) => {
          const isString = typeof val === "string";
          const isInput = isString && val.startsWith("input:");
          const isRef = isString && val.startsWith("ref:");
          return (
            <div key={key} style={{
              marginBottom: sz(6),
              padding: `${sz(4)}px ${sz(8)}px`,
              background: theme.surface.card,
              border: `1px solid ${theme.border.subtle}`,
              borderRadius: sz(3),
            }}>
              <div style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: sz(2),
              }}>
                <span style={{
                  fontSize: sz(10),
                  fontFamily: theme.font.mono,
                  color: isInput ? theme.palette.cyan : isRef ? theme.palette.purple : theme.text.muted,
                  fontWeight: 600,
                }}>
                  {key}
                  {isInput && <span style={{ fontWeight: 400 }}> (input binding)</span>}
                  {isRef && <span style={{ fontWeight: 400 }}> (step reference)</span>}
                </span>
                <div style={{ display: "flex", gap: sz(6) }}>
                  {isString && !isInput && (
                    <span
                      onClick={() => {
                        const inputName = prompt("Input name:", key);
                        if (inputName?.trim()) {
                          onUpdate((s) => ({
                            ...s,
                            inputs: { ...s.inputs, [key]: `input:${inputName.trim()}` },
                          }));
                        }
                      }}
                      style={{
                        fontSize: sz(9),
                        color: theme.palette.cyan,
                        cursor: "pointer",
                        fontFamily: theme.font.mono,
                      }}
                    >
                      make input
                    </span>
                  )}
                  <span
                    onClick={() => {
                      onUpdate((s) => {
                        const { [key]: _, ...rest } = s.inputs;
                        return { ...s, inputs: rest };
                      });
                    }}
                    style={{
                      fontSize: sz(9),
                      color: theme.semantic.error,
                      cursor: "pointer",
                      fontFamily: theme.font.mono,
                    }}
                  >
                    remove
                  </span>
                </div>
              </div>
              {isString ? (
                <input
                  type="text"
                  value={val}
                  onChange={(e) => {
                    onUpdate((s) => ({
                      ...s,
                      inputs: { ...s.inputs, [key]: e.target.value },
                    }));
                  }}
                  style={inputStyle}
                />
              ) : (
                <textarea
                  value={JSON.stringify(val, null, 2)}
                  onChange={(e) => {
                    try {
                      const parsed = JSON.parse(e.target.value);
                      onUpdate((s) => ({
                        ...s,
                        inputs: { ...s.inputs, [key]: parsed },
                      }));
                    } catch {
                      // let them keep typing
                    }
                  }}
                  rows={4}
                  style={{
                    ...inputStyle,
                    resize: "vertical" as const,
                  }}
                />
              )}
            </div>
          );
        })}
      </div>

      {/* Outputs */}
      <div>
        <div style={{ ...labelStyle, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span>Outputs</span>
          <span
            onClick={() => {
              const port = prompt("Output port name:");
              const target = prompt("Target (e.g. output:results or ref target):");
              if (port?.trim() && target?.trim()) {
                onUpdate((s) => ({
                  ...s,
                  outputs: { ...(s.outputs || {}), [port.trim()]: target.trim() },
                }));
              }
            }}
            style={{
              fontSize: sz(10),
              color: theme.palette.blue,
              cursor: "pointer",
              textTransform: "none" as const,
              letterSpacing: "normal",
            }}
          >
            + add
          </span>
        </div>
        {step.outputs && Object.entries(step.outputs).length > 0 ? (
          Object.entries(step.outputs).map(([port, target]) => (
            <div key={port} style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontSize: sz(10),
              fontFamily: theme.font.mono,
              color: theme.text.secondary,
              padding: `${sz(2)}px 0`,
            }}>
              <span>
                <span style={{ color: theme.text.muted }}>{port}</span>
                {" → "}
                <span style={{ color: theme.palette.cyan }}>{target}</span>
              </span>
              <span
                onClick={() => {
                  onUpdate((s) => {
                    const { [port]: _, ...rest } = s.outputs || {};
                    return { ...s, outputs: rest };
                  });
                }}
                style={{
                  fontSize: sz(9),
                  color: theme.semantic.error,
                  cursor: "pointer",
                }}
              >
                remove
              </span>
            </div>
          ))
        ) : (
          <div style={{ fontSize: sz(10), color: theme.text.muted, fontFamily: theme.font.mono }}>
            No outputs defined.
          </div>
        )}
      </div>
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

function PolicyActionNode({
  node,
  theme,
  sz,
}: {
  node: Record<string, unknown>;
  theme: ReturnType<typeof useTheme>["theme"];
  sz: ReturnType<typeof useTheme>["sz"];
}) {
  const verdict = explainVal(node, EXEC_POL + "verdict");
  const message = explainVal(node, EXEC_POL + "message");
  const matchedRule = explainVal(node, EXEC_POL + "matchedRule");
  const checkpoint = explainVal(node, EXEC_POL + "checkpoint");
  const disclosure = explainVal(node, EXEC_POL + "disclosure");

  const isDeny = verdict === "DENY";
  const color = isDeny ? theme.semantic.error : theme.semantic.warning;

  return (
    <div style={{
      marginBottom: sz(8),
      padding: `${sz(8)}px ${sz(12)}px`,
      background: `${color}12`,
      border: `1px solid ${color}`,
      borderRadius: sz(4),
    }}>
      <div style={{
        display: "flex",
        alignItems: "center",
        gap: sz(8),
        marginBottom: message ? sz(6) : 0,
      }}>
        <span style={{
          fontSize: sz(9),
          fontFamily: theme.font.mono,
          fontWeight: 700,
          color: isDeny ? "#fff" : theme.text.primary,
          background: color,
          padding: `${sz(1)}px ${sz(6)}px`,
          borderRadius: sz(2),
          letterSpacing: "0.05em",
        }}>
          {verdict}
        </span>
        <span style={{
          fontSize: sz(11),
          fontFamily: theme.font.mono,
          fontWeight: 600,
          color,
        }}>
          Policy Action
        </span>
        {checkpoint && (
          <span style={{
            fontSize: sz(9),
            fontFamily: theme.font.mono,
            color: theme.text.muted,
          }}>
            at {checkpoint}
          </span>
        )}
      </div>
      {message && (
        <div style={{
          fontSize: sz(11),
          fontFamily: theme.font.mono,
          color: theme.text.primary,
          marginBottom: sz(4),
        }}>
          {message}
        </div>
      )}
      {matchedRule && (
        <div style={{
          fontSize: sz(10),
          fontFamily: theme.font.mono,
          color: theme.text.muted,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}>
          rule: {matchedRule.replace(EXEC_POL, "")}
        </div>
      )}
      {disclosure && (
        <div style={{
          fontSize: sz(10),
          fontFamily: theme.font.mono,
          color: theme.text.muted,
        }}>
          disclosure: {disclosure}
        </div>
      )}
    </div>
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

  if (types.includes(EXEC_POL + "PolicyAction")) {
    return <PolicyActionNode node={node} theme={theme} sz={sz} />;
  }

  const typeName = types
    .filter((t) => t.startsWith(TG) && t !== "http://www.w3.org/ns/prov#Entity")
    .map((t) => t.replace(TG, ""))[0] ?? "Detail";

  const duration = explainVal(node, TG + "durationMs");
  const label = explainVal(node, "http://www.w3.org/2000/01/rdf-schema#label");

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
