import crypto from "node:crypto";
import type { KnowledgeStore, LabelWrite, RunRecord } from "@qa/data/knowledge.ts";
import { Classifier, type Example, type Known } from "./classify.ts";
import { coverage, type ElementRecord, type ExploreGraph } from "./graph.ts";

/**
 * Explore step 5: the explore engine and the knowledge store. Before a run, what is known about the site becomes the
 * classifier's memory (people's labels, verified labels, and examples for the model). After a run, everything it did
 * is saved, and it learns ONLY from verified outcomes: a label becomes reusable when an action on the element passed
 * every check that followed (core and playbook). A model's label nobody verified is stored as "llm_unverified" and
 * never reused. People's corrections are never overwritten by a run.
 */
export const siteOf = (url: string) => new URL(url).hostname.replace(/^www\./, "").toLowerCase();

/** A classifier that knows what earlier runs verified and what people set for this site. */
export async function classifierFor(store: KnowledgeStore, workspaceId: string, domain: string, o: { model?: boolean; maxAgeDays?: number } = {}): Promise<{ classifier: Classifier; known: number; human: number; verified: number }> {
  const rows = await store.labels(workspaceId, domain);
  const known = new Map<string, Known>(rows.map((r) => [r.elementKey, { intent: r.intent, source: r.source, stateFp: r.stateFp, lastVerifiedAt: r.lastVerifiedAt, confidence: r.confidence, name: r.name, role: r.role, updatedBy: r.updatedBy }]));
  const examples: Example[] = rows.filter((r) => r.source !== "llm_unverified" && r.name).map((r) => ({ name: r.name, role: r.role, intent: r.intent }));
  return { classifier: new Classifier({ model: o.model, maxAgeDays: o.maxAgeDays, known, examples }), known: rows.length, human: rows.filter((r) => r.source === "human").length, verified: rows.filter((r) => r.source === "verified").length };
}

const hrefPath = (h?: string) => { if (!h) return ""; try { return new URL(h).pathname; } catch { return ""; } };
const write = (r: ElementRecord, state: string, source: LabelWrite["source"]): LabelWrite =>
  ({ elementKey: r.key, intent: r.intent!, confidence: r.confidence ?? 0, source, stateFp: state, name: r.name, role: r.role, tag: r.tag, hrefPath: hrefPath(r.href), region: r.region });

/** The labels a run may teach: verified ones (the action and every check after it passed) and the model's unverified rest. */
export function lessons(g: ExploreGraph): LabelWrite[] {
  const byState = new Map(g.states.map((s) => [s.id, s]));
  const verified = new Map<string, LabelWrite>();
  for (const e of g.edges) {
    if (e.status !== "ok" || !(e.assertions ?? []).every((a) => a.pass)) continue;
    const s = byState.get(e.from); if (!s) continue;
    // The element acted on, and the fields filled for it (their kinds proved right when the submit passed).
    for (const id of [e.element, ...(e.fills ?? []).map((f) => f.element)]) {
      const r = s.elements.find((x) => x.id === id);
      if (r?.intent && r.intent !== "unknown" && !verified.has(r.key)) verified.set(r.key, write(r, s.id, "verified"));
    }
  }
  const unverified = new Map<string, LabelWrite>();
  for (const s of g.states) for (const r of s.elements) if (r.intentSource === "model" && r.intent && r.intent !== "unknown" && !verified.has(r.key) && !unverified.has(r.key)) unverified.set(r.key, write(r, s.id, "llm_unverified"));
  return [...verified.values(), ...unverified.values()];
}

/** Saves the run (states, steps, checks, findings) and learns from it. Returns the run id and what was learnt. */
export async function recordRun(store: KnowledgeStore, g: ExploreGraph, o: { workspaceId?: string; startedAt?: Date } = {}) {
  const ws = o.workspaceId ?? "", domain = siteOf(g.startUrl), id = crypto.randomUUID();
  const byState = new Map(g.states.map((s) => [s.id, s]));
  const keyOf = (state: string, el: string) => byState.get(state)?.elements.find((x) => x.id === el)?.key ?? el;
  const run: RunRecord = {
    id, workspaceId: ws, domain, startUrl: g.startUrl, playbooks: g.playbooks?.names ?? [], seed: g.data?.seed, locale: g.data?.locale,
    startedAt: (o.startedAt ?? new Date(Date.now() - g.ms)).toISOString(), ms: g.ms, states: g.states.length, actions: g.edges.length,
    coverage: coverage(g).percent, findings: g.findings?.length ?? 0, stopped: g.stoppedBecause,
    stateRows: g.states.map((s) => ({ stateId: s.id, url: s.url, normUrl: s.normUrl, title: s.title, depth: s.depth })),
    steps: g.edges.map((e) => {
      const r = byState.get(e.from)?.elements.find((x) => x.id === e.element);
      return { step: e.step, from: e.from, to: e.to, elementKey: keyOf(e.from, e.element), elementId: e.element, elementName: e.elementName, role: e.role, intent: e.intent, intentSource: r?.intentSource, action: e.action, status: e.status,
        fills: e.fills, outcome: e.outcome, passed: e.status === "ok" && (e.assertions ?? []).every((a) => a.pass) };
    }),
    assertions: g.edges.flatMap((e) => (e.assertions ?? []).map((a) => ({ step: e.step, playbook: a.playbook, checkId: a.id, pass: a.pass, expected: a.expected, actual: a.actual }))),
    findingRows: (g.findings ?? []).map((f) => ({ kind: f.kind, playbook: f.playbook, checkId: f.check, step: f.step, elementId: f.element, elementName: f.elementName, expected: f.expected, actual: f.actual, url: f.url, screenshot: f.screenshot })),
  };
  await store.saveRun(run);
  const learnt = await store.learn(ws, domain, lessons(g));
  return { runId: id, domain, ...learnt };
}
