import { ApprovalBubble, Badge, Chip, MonoLabel } from "../kit";
import type { WorkflowSkillTree as Tree, WorkflowTreeSkill } from "./api";

/**
 * The skills behind a workflow whose work is a skill, and the approval of them.
 *
 * What a person approves is the whole tree: the parent skill and every skill it
 * may queue as a subagent, each with the tool groups it holds and the writes it
 * declares. While something stands between the workflow and a run it is drawn
 * as the one question it is, in the shape every other approval takes. Once
 * approved it is the same list at rest.
 *
 * A write with no allow or deny yet is in the attention tone, and Approve is
 * absent until each has an answer: approving a tree that would pause at its
 * first write is approving nothing.
 */
export function WorkflowSkillTree({
  tree,
  busy,
  touch = false,
  onApprove,
}: {
  tree: Tree;
  busy: boolean;
  touch?: boolean;
  onApprove: () => void;
}) {
  const list = (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-5)" }}>
      {tree.skills.map((skill) => (
        <SkillRow key={skill.slug} skill={skill} />
      ))}
    </div>
  );

  if (tree.blockers.length === 0) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-4)" }}>
        <MonoLabel>Skills it runs</MonoLabel>
        {list}
      </div>
    );
  }

  return (
    <ApprovalBubble
      title={tree.approvable ? "These skills need your approval before it runs." : "It can't run yet."}
      why={tree.blockers.map((blocker) => blocker.charAt(0).toUpperCase() + blocker.slice(1)).join(". ") + "."}
      hold={
        tree.approvable
          ? "Nothing runs until you approve. Approving covers each skill as it stands now; an edit to one asks again."
          : "Answer each write under Default tool permissions with an allow or a block, then approve."
      }
      choices={tree.approvable ? [{ id: "approve", label: "Approve these skills", stance: "affirm" }] : []}
      busy={busy}
      touch={touch}
      onChoose={onApprove}
    >
      {list}
    </ApprovalBubble>
  );
}

/** One skill: indented under the parent when it is a subagent's, with its groups as chips and its writes as badges. */
function SkillRow({ skill }: { skill: WorkflowTreeSkill }) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--sp-3)",
        paddingLeft: skill.role === "subagent" ? "var(--sp-6)" : 0,
        borderLeft: skill.role === "subagent" ? "1px solid var(--line)" : "none",
        minWidth: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: "var(--sp-3)", flexWrap: "wrap" }}>
        <span style={{ font: "var(--text-title)", color: "var(--text-1)" }}>{skill.title}</span>
        <span style={{ font: "var(--text-mono-meta)", color: "var(--text-4)" }}>
          {skill.role === "parent" ? skill.slug : `${skill.slug} · subagent`}
        </span>
        {skill.changed ? <Badge tone="attention">changed</Badge> : null}
      </div>
      <div style={{ display: "flex", gap: "var(--sp-2)", flexWrap: "wrap", alignItems: "center" }}>
        {skill.toolGroups.map((group) => (
          <Chip key={group}>{group}</Chip>
        ))}
        {skill.capabilities.map((item) => (
          <Badge key={item.capability} tone={!item.answered ? "attention" : item.mode === "allow" ? "running" : "neutral"}>
            {`${item.capability} · ${!item.answered ? "unanswered" : item.mode === "allow" ? "allowed" : "blocked"}`}
          </Badge>
        ))}
        {skill.toolGroups.length === 0 && skill.capabilities.length === 0 ? (
          <span style={{ font: "var(--text-mono)", color: "var(--text-4)" }}>no tools</span>
        ) : null}
      </div>
    </div>
  );
}
