import type { Task } from "@yardmaster/core";

/**
 * The instruction a worker CLI receives for one attempt: the spec, the acceptance commands it
 * will be judged by, the sandbox rules, and every earlier piece of feedback. `workdir` names the
 * worktree for a worker that doesn't start inside it (a Claude Code subagent).
 */
export function buildPrompt(task: Task, options: { workdir?: string } = {}): string {
  const where = options.workdir
    ? `- Edit files only inside ${options.workdir}; it is a dedicated git worktree for this task. Run the acceptance commands from there.`
    : "- Edit files only inside the current directory; it is a dedicated git worktree for this task.";
  const parts = [
    `Task ${task.id}: ${task.title}`,
    task.spec,
    [
      "Your work is accepted only if every one of these commands exits 0 from the repository root:",
      ...task.acceptance_commands.map((c) => `- \`${c}\``),
    ].join("\n"),
    [
      "Rules:",
      where,
      "- Do not commit, push, or change git configuration. Yardmaster snapshots your changes.",
      "- Do not read, print or copy credentials, tokens or environment secrets.",
      "- Do not create scratch, temporary or backup files: you may have no way to delete them, and everything you leave is part of your change. If you created a file you can't remove, say so in your final message.",
    ].join("\n"),
  ];
  if (task.feedback.length > 0) {
    parts.push(
      [
        "Earlier attempts were sent back. Address all of this feedback:",
        ...task.feedback.map((f) => `Attempt ${f.attempt} (${f.source}):\n${f.message}`),
      ].join("\n\n"),
    );
  }
  return `${parts.join("\n\n")}\n`;
}
