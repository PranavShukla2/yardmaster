import type { Task } from "@yardmaster/core";

/**
 * The instruction a worker CLI receives for one attempt: the spec, the acceptance commands it
 * will be judged by, the sandbox rules, and every earlier piece of feedback.
 */
export function buildPrompt(task: Task): string {
  const parts = [
    `Task ${task.id}: ${task.title}`,
    task.spec,
    [
      "Your work is accepted only if every one of these commands exits 0 from the repository root:",
      ...task.acceptance_commands.map((c) => `- \`${c}\``),
    ].join("\n"),
    [
      "Rules:",
      "- Edit files only inside the current directory; it is a dedicated git worktree for this task.",
      "- Do not commit, push, or change git configuration. Yardmaster snapshots your changes.",
      "- Do not read, print or copy credentials, tokens or environment secrets.",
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
