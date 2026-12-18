import type { FsGitCommit } from "../../lib/files";

export function parseGitTargetRef(target: string): string | null {
  return target.startsWith("git:") ? target.slice(4) : null;
}

export function formatCommitOption(commit: FsGitCommit): string {
  const subj =
    commit.subject.length > 48 ? `${commit.subject.slice(0, 47).trimEnd()}…` : commit.subject;
  return subj ? `${commit.short_sha} · ${subj}` : commit.short_sha;
}

export function formatDiffTargetLabel(
  target: string,
  dirty: boolean,
  commits: readonly FsGitCommit[],
): string {
  if (target === "working") return dirty ? "Working buffer (unsaved)" : "Working tree (disk)";
  if (target === "disk") return "Saved (disk)";
  const rev = parseGitTargetRef(target);
  if (!rev) return target;
  if (rev === "HEAD") {
    const head = commits[0];
    return head ? `HEAD (${head.short_sha})` : "HEAD";
  }
  const found = commits.find((c) => c.sha === rev || c.short_sha === rev);
  return found ? `${found.short_sha}` : rev;
}

export function buildDiffSelectOptions(params: {
  dirty: boolean;
  hasGitBase: boolean;
  commits: readonly FsGitCommit[];
  activeFromTarget: string;
  activeToTarget: string;
}): { value: string; label: string }[] {
  const { dirty, hasGitBase, commits, activeFromTarget, activeToTarget } = params;
  const selectOptions: { value: string; label: string }[] = [
    {
      value: "working",
      label: dirty ? "Working buffer (unsaved)" : "Working tree (disk)",
    },
    ...(dirty ? [{ value: "disk", label: "Saved (disk)" }] : []),
    ...(hasGitBase
      ? [
          {
            value: "git:HEAD",
            label: commits[0]
              ? `HEAD (${commits[0].short_sha}) · ${commits[0].subject.slice(0, 42)}`
              : "HEAD",
          },
          ...commits.map((c) => ({
            value: `git:${c.sha}`,
            label: formatCommitOption(c),
          })),
        ]
      : []),
  ];

  const ensureOption = (val: string) => {
    if (!selectOptions.some((o) => o.value === val)) {
      const rev = parseGitTargetRef(val);
      selectOptions.push({ value: val, label: rev ? `Ref: ${rev}` : val });
    }
  };
  ensureOption(activeFromTarget);
  ensureOption(activeToTarget);

  return selectOptions;
}
