/**
 * Append agent-actionable Fix lines to tool/verify failures.
 * Cause is already in the message; Fix says what to try next (mechanical enforcement style).
 */

export function withFixHint(tool: string, message: string): string {
  const body = message.trimEnd();
  if (/\nFix:/i.test(body)) {
    return body;
  }
  const hint = fixHintFor(tool, body);
  if (!hint) {
    return body;
  }
  return `${body}\n\nFix: ${hint}`;
}

export function fixHintFor(tool: string, message: string): string | undefined {
  const m = message.toLowerCase();
  const name = tool.toLowerCase();

  if (name === "apply_patch" || m.includes("apply_patch")) {
    if (m.includes("changed on disk since last read")) {
      return "Re-read the affected file(s) and regenerate the patch hunks against the current disk revision.";
    }
    if (m.includes("not read")) {
      return "Call read on each existing file before updating or deleting it with apply_patch.";
    }
    if (m.includes("context header") || m.includes("did not match")) {
      return "Re-read the target lines and fix the '@@' anchor and context (' ') / '-' lines in the patch.";
    }
    return "Verify '*** Begin Patch' / '*** End Patch' markers, target file paths, and read-before-edit state, then retry.";
  }

  if (name === "edit" || m.includes("edit failed")) {
    if (m.includes("changed on disk since last read")) {
      return "Re-read the file (or inspect the diff above) so your edit targets the current disk revision, then retry.";
    }
    if (m.includes("not read") || m.includes("before edit")) {
      return "Call read on this path first (or create it with write), then re-run edit with an exact unique old_string.";
    }
    if (m.includes("matched") && m.includes("must be unique")) {
      return (
        "Include more surrounding lines so old_string matches once, "
        + "or set replace_all=true only when every occurrence should change. Re-read the file first."
      );
    }
    if (m.includes("not found")) {
      return (
        "read the file, copy an exact unique snippet into old_string "
        + "(watch CRLF/indent), or use a smaller anchor. Do not invent content."
      );
    }
    if (m.includes("patch")) {
      return "Re-read the file, regenerate a unified diff against current content, or fall back to old_string/new_string.";
    }
    if (m.includes("old_string and new_string")) {
      return "Provide old_string + new_string, or pass patch with a unified diff.";
    }
    return "read the target file, use a unique exact old_string, then re-run edit.";
  }

  if (name === "write" || m.includes("write-back")) {
    if (m.includes("changed on disk since last read")) {
      return "Re-read the file (or inspect the diff above) before overwriting so concurrent changes are not lost.";
    }
    if (m.includes("not read") || m.includes("before overwrite")) {
      return "Call read on the existing path first, then re-run write — or write to a new path that does not exist yet.";
    }
    if (m.includes("mismatch")) {
      return "Re-read the path; do not claim the write succeeded. Retry write/edit only after verifying disk content.";
    }
    if (m.includes("failed to read")) {
      return "Confirm the path exists and is readable under the workspace; re-run write after mkdir parent dirs.";
    }
  }

  if (m.includes("escapes workspace") || m.includes("path escapes")) {
    return "Use a path under the session workspace root only. Never write outside the worktree.";
  }

  if (name === "bash" || m.startsWith("exit_code=")) {
    // Probe, listing and pipeline commands (`a; echo ---; b | grep`, `2>/dev/null`) routinely exit
    // non-zero while still returning the evidence that was asked for. The unconditional
    // "re-run the same command" used to order a wasted model round trip for each of those, so the
    // exception is stated explicitly instead. Nothing is hidden: the exit code and stderr stay in
    // the body, isError is still set, and "do not ignore a non-zero exit" is preserved.
    return (
      "Non-zero exit. If stdout above already answers the question (probe, listing, lookup), "
      + "use it and move on; otherwise fix the root cause (deps, paths, failing check) and re-run. "
      + "Do not ignore a non-zero exit."
    );
  }

  if (name === "grep" || name === "glob") {
    return "Simplify the pattern/path, check the search root exists, or fall back to a broader glob then read.";
  }

  if (name === "read") {
    if (m.includes("byte read limit") || m.includes("too_large") || m.includes("exceeds")) {
      return "Do not read multi-megabyte files whole. grep for the relevant section, or split/trim the file first.";
    }
    if (m.includes("enoent") || m.includes("no such file")) {
      return "glob/grep for the real path, then read again. Do not invent file contents.";
    }
  }

  if (name === "done" || m.includes("done contract")) {
    return (
      "Fix every failing command until exit 0, then continue. "
      + "Do not claim the task is complete while the contract is FAIL."
    );
  }

  return "Inspect the error, change the minimal cause, re-run the same check. Do not hide the failure.";
}
