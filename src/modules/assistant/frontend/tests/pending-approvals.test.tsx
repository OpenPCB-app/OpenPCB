// @vitest-environment jsdom
import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentKitAppProvider } from "../../../../shared/frontend/assistant/AgentKitAppProvider";
import { DesignerChatDock } from "../DesignerChatDock";
import { AssistantSpace } from "../Space";
import { PendingApprovalsBadge } from "../components/PendingApprovals";
import { CLICK_GUARD_MS } from "../components/ProposalActions";
import { FAILED_POLLS, PENDING_POLL_MS } from "../hooks/usePendingProposals";
import { AgentKitHttpFixture } from "./agentkit-http-fixture";

vi.mock("../../../../core/frontend/src/providers/ThemeProvider", () => ({ useTheme: () => ({ mode: "light" }) }));
let fixture: AgentKitHttpFixture;
let container: HTMLDivElement;
let root: Root;
let changed: ReturnType<typeof vi.fn>;
let hidden = false;

const DESIGN = "design-real";
const dock = (designRevision = 3) => <DesignerChatDock backendURL={null} designId={DESIGN} designName="Real" designRevision={designRevision} onClose={() => {}} onOpenFull={() => {}} onDesignChanged={changed} />;
const space = (chatId?: string) => <AssistantSpace moduleId="assistant" namespace="assistant" backendURL={null} params={chatId ? { chatId } : undefined} />;
async function mount(view: ReactElement | null) {
  await act(async () => { root.render(<AgentKitAppProvider baseUrl="http://127.0.0.1:3000/api/modules/assistant">{view}</AgentKitAppProvider>); });
}
async function until(check: () => boolean, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!check()) { if (Date.now() >= deadline) throw new Error(`Condition timed out: ${container.textContent}`); await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); }
}
const text = () => container.textContent ?? "";
const section = () => container.querySelector<HTMLElement>('section[aria-label="Waiting for your approval"]');
const button = (label: string, within: ParentNode = container) => [...within.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
const press = (label: string, within?: ParentNode) => act(async () => { button(label, within).click(); });
const pendingReads = () => fixture.requests.filter(request => request.url.pathname.endsWith("/v1/proposals/pending"));
const decisions = () => fixture.requests.filter(request => request.method === "POST" && request.url.pathname.includes("/v1/proposals/"));
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function setHidden(value: boolean) { hidden = value; await act(async () => { document.dispatchEvent(new Event("visibilitychange")); }); }

beforeEach(() => {
  fixture = new AgentKitHttpFixture(); fixture.chats.clear(); fixture.applyOutcome = { status: "applied", appliedOps: 1, failedOps: [] };
  changed = vi.fn(); hidden = false; localStorage.clear();
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(window, "electronAPI", { configurable: true, value: { localApi: { bootstrap: async () => ({ url: "http://127.0.0.1:3000", token: "a".repeat(64) }) } } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("fetch", fixture.fetch);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); fixture.close(); });
  container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); Reflect.deleteProperty(document, "hidden");
});

test("polls while visible, stops while hidden and reads at once when visible again", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fixture.addAgentProposal("one", DESIGN);
  await mount(<PendingApprovalsBadge designId={DESIGN} />); await tick(1);
  expect(pendingReads()).toHaveLength(1);
  expect(pendingReads()[0]!.url.searchParams.get("designId")).toBe(DESIGN);
  expect(text()).toBe("1 waiting for your approval");
  await tick(PENDING_POLL_MS); expect(pendingReads()).toHaveLength(2);
  await setHidden(true);
  await tick(PENDING_POLL_MS * 5); expect(pendingReads()).toHaveLength(2);
  fixture.addAgentProposal("two", DESIGN);
  await setHidden(false); await tick(1);
  expect(pendingReads()).toHaveLength(3);
  expect(text()).toBe("2 waiting for your approval");
  await mount(null);
  await tick(PENDING_POLL_MS * 5); expect(pendingReads()).toHaveLength(3);
});

test("a view that mounts in a hidden window waits until it is visible", async () => {
  hidden = true;
  await mount(<PendingApprovalsBadge designId={DESIGN} />);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(pendingReads()).toHaveLength(0);
  await setHidden(false); await until(() => pendingReads().length === 1);
});

test("never has two reads under way, and views of one design share them", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let release!: () => void;
  fixture.delayPending = new Promise(resolve => { release = resolve; });
  await mount(<><PendingApprovalsBadge designId={DESIGN} /><PendingApprovalsBadge designId={DESIGN} /></>); await tick(1);
  await tick(PENDING_POLL_MS * 5);
  await setHidden(true); await setHidden(false); await tick(1);
  expect(pendingReads()).toHaveLength(1);
  release(); await tick(PENDING_POLL_MS);
  expect(pendingReads()).toHaveLength(2);
});

test("a failed poll keeps the list, shows no error, and polling goes on", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fixture.addAgentProposal("one", DESIGN);
  await mount(dock()); await tick(1);
  expect(section()?.textContent).toContain("Delete one");
  fixture.failPending = true;
  await tick(PENDING_POLL_MS);
  expect(pendingReads()).toHaveLength(2);
  expect(section()?.textContent).toContain("Delete one");
  expect(text()).not.toContain("down");
  fixture.failPending = false; fixture.addAgentProposal("two", DESIGN);
  await tick(PENDING_POLL_MS);
  expect(section()?.textContent).toContain("Delete two");
});

test("the dock shows the open design's proposals without a chat or a usable provider", async () => {
  fixture.preferenceProvider.enabled = false;
  fixture.addAgentProposal("mine", DESIGN); fixture.addAgentProposal("other", "design-other");
  await mount(dock()); await until(() => section() !== null);
  expect(text()).toContain("No chat yet");
  expect(section()!.textContent).toContain("Delete mine");
  expect(section()!.textContent).toContain("Agent");
  expect(text()).not.toContain("Delete other");
  expect(button("Apply").disabled).toBe(false);
});

test("both views show proposals while the assistant reports itself unavailable", async () => {
  fixture.availability = { available: false, code: "ASSISTANT_RUNTIME_FAILED", message: "Host is down." };
  fixture.addAgentProposal("mine", DESIGN);
  await mount(dock()); await until(() => text().includes("Host is down.") && section() !== null);
  await mount(space()); await until(() => text().includes("Host is down.") && section() !== null);
  expect(section()!.textContent).toContain("Name of design-real");
});

test("the Assistant space shows proposals of every design by name", async () => {
  fixture.addAgentProposal("mine", DESIGN); fixture.addAgentProposal("other", "design-other");
  await mount(space()); await until(() => section() !== null);
  expect(section()!.textContent).toContain("Name of design-real");
  expect(section()!.textContent).toContain("Name of design-other");
  expect(pendingReads()[0]!.url.search).toBe("");
});

test("Apply approves, then applies under the proposal's identity, and refreshes the design", async () => {
  fixture.addAgentProposal("one", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  await press("Apply"); await until(() => section() === null);
  expect(decisions().map(request => request.url.pathname.split("/").at(-1))).toEqual(["approve", "apply"]);
  expect(decisions()[1]!.body).toEqual({ operationId: "native:one" });
  expect(changed).toHaveBeenCalledExactlyOnceWith({ kind: "applied", designId: DESIGN, revision: 7 });
});

test("after a lost apply response a retry repeats neither the approval nor the change", async () => {
  fixture.addAgentProposal("one", DESIGN);
  fixture.refusals.set("one/apply", "Try later");
  await mount(dock()); await until(() => section() !== null);
  await press("Apply"); await until(() => section()!.textContent!.includes("Try later"));
  await until(() => button("Reject").disabled);
  fixture.refusals.clear(); fixture.loseNextApply = true;
  await press("Apply"); await until(() => section() === null);
  expect(decisions().map(request => request.url.pathname.split("/").at(-1))).toEqual(["approve", "apply", "apply"]);
  expect(fixture.mutationCount).toBe(1);
  expect(changed).toHaveBeenCalledTimes(1);
});

test("Reject needs no chat and removes the card", async () => {
  fixture.addAgentProposal("one", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  await press("Reject"); await until(() => section() === null);
  expect(decisions().map(request => request.url.pathname.split("/").at(-1))).toEqual(["reject"]);
  expect(changed).toHaveBeenCalledWith({ kind: "rejected", designId: DESIGN });
});

test("a proposal that can no longer be applied says so and leaves only Reject", async () => {
  fixture.addAgentProposal("moved", DESIGN, { baseRevision: 3, currentRevision: 5 });
  await mount(dock()); await until(() => section() !== null);
  expect(section()!.textContent).toContain("The design changed after this was proposed (revision 3, now 5)");
  expect(button("Apply").disabled).toBe(true);
  expect(button("Reject").disabled).toBe(false);
});

test("a deleted design leaves only Reject, a design still to be created can be applied", async () => {
  fixture.addAgentProposal("gone", "design-gone", { currentRevision: null });
  fixture.addAgentProposal("new", "design-new", { baseRevision: null as never, currentRevision: null, kind: "designer_create_design" });
  await mount(space()); await until(() => section() !== null);
  const [gone, created] = [...section()!.querySelectorAll("li")];
  expect(gone!.textContent).toContain("no longer exists");
  expect(button("Apply", gone).disabled).toBe(true);
  expect(created!.textContent).not.toContain("no longer");
  expect(button("Apply", created).disabled).toBe(false);
});

test("a design that moved between the last poll and the click explains the failure until dismissed", async () => {
  fixture.addAgentProposal("one", DESIGN); fixture.conflictNextApply = true;
  await mount(<>{dock()}<div data-testid="badge"><PendingApprovalsBadge designId={DESIGN} /></div></>);
  await until(() => section() !== null);
  await press("Apply"); await until(() => text().includes("Not applied: the design changed after this was proposed."));
  expect(text()).not.toContain("revision_conflict");
  expect(container.querySelector('[data-testid="badge"]')!.textContent).toBe("");
  expect(changed).not.toHaveBeenCalled();
  await press("Dismiss");
  expect(text()).not.toContain("Delete one");
});

test("a refusal is shown in the backend's words, the session allowance included", async () => {
  fixture.addAgentProposal("one", DESIGN);
  fixture.refusals.set("one/approve", "The assistant is read-only");
  fixture.refusals.set("one/allow-session", "Session allowance needs the agent session that staged this proposal to be connected");
  await mount(dock()); await until(() => section() !== null);
  await press("Apply"); await until(() => section()!.textContent!.includes("The assistant is read-only"));
  expect(button("Apply").disabled).toBe(false);
  const allow = [...section()!.querySelectorAll("button")].find(item => /session/i.test(item.textContent ?? ""))!;
  await act(async () => { allow.click(); });
  await until(() => section()!.textContent!.includes("needs the agent session"));
});

test("a session allowance stays revocable after its card is gone", async () => {
  fixture.addAgentProposal("one", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  const allow = [...section()!.querySelectorAll("button")].find(item => /session/i.test(item.textContent ?? ""))!;
  await act(async () => { allow.click(); });
  await until(() => text().includes("without asking this session"));
  await press("Apply"); await until(() => section() === null);
  expect(text()).toContain("without asking this session");
  await act(async () => { [...container.querySelectorAll("button")].filter(item => item.textContent === "Revoke").at(-1)!.click(); });
  await until(() => !text().includes("without asking this session"));
  expect(fixture.allowances.size).toBe(0);
});

const cards = () => [...section()!.querySelectorAll("li")];
const paths = () => decisions().map(request => request.url.pathname.split("/").slice(-2).join("/"));

test("a second click where the decided card was does not decide the next one", async () => {
  fixture.addAgentProposal("a", DESIGN); fixture.addAgentProposal("b", "design-other"); fixture.addAgentProposal("c", "design-other");
  await mount(space()); await until(() => section() !== null);
  await press("Apply", cards()[0]!); await until(() => cards().length === 2);
  expect(cards()[0]!.textContent).toContain("Delete b");
  await press("Apply", cards()[0]!); await press("Reject", cards()[0]!);
  expect(paths()).toEqual(["a/approve", "a/apply"]);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, CLICK_GUARD_MS)); });
  await press("Reject", cards()[0]!); await until(() => cards().length === 1);
  expect(paths().at(-1)).toBe("b/reject");
});

test("every operation of a long deletion can be read before it is approved", async () => {
  fixture.addAgentProposal("many", DESIGN, { operations: Array.from({ length: 7 }, (_, index) => ({ id: `op${index}`, kind: "designer.delete_entity", title: `Delete part C${index}`, summary: "" })) });
  await mount(dock()); await until(() => section() !== null);
  expect(section()!.textContent).toContain("Delete part C4"); expect(section()!.textContent).not.toContain("Delete part C6");
  await press("Show all 7 operations");
  expect(section()!.textContent).toContain("Delete part C5"); expect(section()!.textContent).toContain("Delete part C6");
  await press("Show fewer operations");
  expect(section()!.textContent).not.toContain("Delete part C6");
});

test("a second click after the list was shortened decides nothing on the card that moved up", async () => {
  fixture.addAgentProposal("a", DESIGN, { operations: Array.from({ length: 12 }, (_, index) => ({ id: `op${index}`, kind: "designer.delete_entity", title: `Delete part C${index}`, summary: "" })) });
  fixture.addAgentProposal("b", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  const next = () => [...section()!.querySelectorAll("button")].filter(item => /^(Apply|Reject|Allow this tool this session)$/.test(item.textContent!.trim()));
  await press("Show all 12 operations");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, CLICK_GUARD_MS)); });
  await press("Show fewer operations");
  expect(next()).toHaveLength(6); expect(next().every(item => item.disabled)).toBe(true);
  await act(async () => { next().forEach(item => item.click()); });
  expect(decisions()).toHaveLength(0); expect(fixture.allowances.size).toBe(0);
  await until(() => next().every(item => !item.disabled));
});

test("Apply on a proposal rejected elsewhere says so instead of looking applied", async () => {
  fixture.addAgentProposal("one", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  fixture.proposals.get("one")!.status = "rejected";
  await press("Apply"); await until(() => text().includes("Not applied: this change was already rejected."));
  expect(changed).not.toHaveBeenCalled();
  expect(button("Apply").disabled).toBe(true);
  await press("Dismiss"); await until(() => !text().includes("Delete one"));
});

test("Reject on a proposal applied elsewhere says so and refreshes the design", async () => {
  fixture.addAgentProposal("one", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  fixture.proposals.get("one")!.status = "applied";
  Object.assign(fixture.presentations.get("one") as object, { outcome: { status: "applied", appliedOps: 1, failedOps: [], revision: "8" } });
  await press("Reject"); await until(() => text().includes("Not rejected: this change was already applied."));
  expect(changed).toHaveBeenCalledExactlyOnceWith({ kind: "applied", designId: DESIGN, revision: 8 });
});

test("a change that was not made stays explained while the panel shows something else", async () => {
  fixture.addAgentProposal("one", DESIGN); fixture.conflictNextApply = true;
  await mount(dock()); await until(() => section() !== null);
  await press("Apply"); await until(() => text().includes("Not applied: the design changed"));
  await mount(null); expect(text()).toBe("");
  await mount(dock());
  expect(text()).toContain("Not applied: the design changed");
});

test("an approval that can no longer be applied stays until dismissed, which settles it", async () => {
  fixture.addAgentProposal("one", DESIGN, { baseRevision: 3, currentRevision: 5 });
  fixture.proposals.get("one")!.status = "approved"; fixture.conflictNextApply = true;
  await mount(dock()); await until(() => text().includes("The design changed after this was proposed"));
  expect(button("Apply").disabled).toBe(true); expect(button("Reject").disabled).toBe(true);
  await press("Dismiss"); await until(() => !text().includes("Delete one"));
  expect(paths()).toEqual(["one/apply"]);
  expect(fixture.proposals.get("one")!.status).toBe("failed");
  expect(changed).not.toHaveBeenCalled();
});

test("a session allowance given before this window opened can be revoked", async () => {
  fixture.allowances.set("kept", { key: "kept", chatId: "chat-mcp", scopeKey: `mcp:one:chat:chat-mcp:design:${DESIGN}`, toolName: "delete_tool", proposalKind: "deletions", maxRisk: "destructive", createdAt: "" });
  await mount(dock()); await until(() => text().includes("may use delete_tool without asking this session"));
  await press("Revoke"); await until(() => !text().includes("delete_tool"));
  expect(fixture.allowances.size).toBe(0);
});

test("an unreadable proposal can only be rejected", async () => {
  fixture.addAgentProposal("one", DESIGN); Object.assign(fixture.presentations.get("one") as object, { unreadable: true });
  await mount(dock()); await until(() => text().includes("so it can only be rejected"));
  expect(button("Apply").disabled).toBe(true); expect(button("Reject").disabled).toBe(false);
});

test("polls that keep failing are reported until one succeeds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const notice = "cannot read the changes waiting for your approval";
  fixture.failPending = true;
  await mount(dock()); await tick(1);
  await tick(PENDING_POLL_MS * (FAILED_POLLS - 2)); expect(text()).not.toContain(notice);
  await tick(PENDING_POLL_MS); expect(text()).toContain(notice);
  fixture.failPending = false;
  await tick(PENDING_POLL_MS); expect(text()).not.toContain(notice);
});

test("an assistant that is unavailable is not also reported as failing polls", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fixture.availability = { available: false, code: "ASSISTANT_RUNTIME_FAILED", message: "Host is down." }; fixture.failPending = true;
  await mount(dock()); await tick(PENDING_POLL_MS * (FAILED_POLLS + 1));
  expect(pendingReads().length).toBeGreaterThan(FAILED_POLLS);
  expect(text()).toContain("Host is down."); expect(text()).not.toContain("cannot read the changes");
});

test("a keyboard decision is announced, keeps the focus in the list, and its buttons name their card", async () => {
  fixture.addAgentProposal("one", DESIGN); fixture.addAgentProposal("two", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  const reject = button("Reject", cards()[0]!);
  expect(document.getElementById(reject.getAttribute("aria-describedby")!)!.textContent).toBe("Delete one");
  reject.focus();
  await press("Reject", cards()[0]!); await until(() => cards().length === 1);
  await until(() => document.activeElement === section());
  expect(container.querySelector('[role="status"].sr-only')!.textContent).toBe("Rejected: Delete one");
});

test("deciding the last proposal by keyboard moves the focus to the announcement", async () => {
  fixture.addAgentProposal("one", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  button("Reject").focus();
  await press("Reject"); await until(() => section() === null);
  await until(() => document.activeElement?.textContent === "Rejected: Delete one");
});

test("the section can be collapsed and keeps its count", async () => {
  fixture.addAgentProposal("one", DESIGN);
  await mount(dock()); await until(() => section() !== null);
  const toggle = button("Waiting for your approval");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await press("Waiting for your approval");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(section()!.textContent).toBe("Waiting for your approval1");
  await press("Waiting for your approval");
  expect(section()!.textContent).toContain("Delete one");
});

const mcp = { source: "mcp-server", designId: DESIGN };
test("empty external sessions are hidden, others are listed but never opened by themselves", async () => {
  fixture.addChat("MCP-empty", mcp); fixture.addChat("MCP-renamed", mcp); fixture.addChat("MCP-used", mcp);
  for (const id of ["MCP-renamed", "MCP-used"]) fixture.chats.get(id)!.updatedAt = "2026-10-08T10:00:00.000Z";
  fixture.messages.get("MCP-used")!.push({ id: "m1", chatId: "MCP-used", role: "assistant", content: "Recorded", metadata: null, createdAt: "2026-10-08T10:00:00.000Z" } as never);
  await mount(space()); await until(() => text().includes("MCP-used"));
  expect(text()).not.toContain("MCP-empty"); expect(text()).not.toContain("MCP-renamed");
  expect(text()).not.toContain("Recorded");
  await mount(dock()); await until(() => text().includes("No chat yet"));
  await act(async () => { [...container.querySelectorAll("button")].find(item => item.textContent?.includes("No chat yet"))!.click(); });
  expect(text()).toContain("MCP-used"); expect(text()).not.toContain("MCP-empty");
  expect(fixture.requests.filter(request => request.method === "DELETE")).toHaveLength(0);
});

test("the dock opens the user's own chat rather than a newer external session", async () => {
  fixture.addChat("MCP-used", mcp); fixture.chats.get("MCP-used")!.updatedAt = "2026-10-08T10:00:00.000Z";
  fixture.messages.get("MCP-used")!.push({ id: "m1", chatId: "MCP-used", role: "assistant", content: "Recorded", metadata: null, createdAt: "2026-10-08T10:00:00.000Z" } as never);
  fixture.addChat("Own chat", { designId: DESIGN });
  await mount(dock()); await until(() => text().includes("Own chat"));
  expect(container.querySelector("textarea")).not.toBeNull();
});

test("a selected external session stays listed and has no composer", async () => {
  fixture.addChat("MCP-empty", mcp);
  await mount(space("MCP-empty")); await until(() => text().includes("Read-only: an external client drives this session."));
  expect(text()).toContain("MCP-empty");
  expect(container.querySelector("textarea")).toBeNull();
  expect(text()).not.toContain("Find a 3.3V regulator");
});
