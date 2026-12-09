// A command failed because a program it needs isn't installed where it ran.

/** The program a shell said it couldn't find (sh, bash, cmd.exe, PowerShell wording). */
export function missingProgram(output: string): string | undefined {
  const m =
    /(?:^|\n)(?:\/bin\/)?(?:sh|bash|ash)(?:: line \d+)?: (?:line \d+: )?([\w.+-]+): (?:not found|command not found)/.exec(output) ??
    /(?:^|\n)([\w.+-]+): command not found/.exec(output) ??
    /'([\w.+-]+)' is not recognized as an internal or external command/.exec(output) ??
    /The term '([\w.+-]+)' is not recognized as the name of a cmdlet/.exec(output);
  return m?.[1];
}

/** The same, plus Node's "spawn X ENOENT" (a test that starts a compiler or tool that isn't there). */
export function missingProgramOrSpawn(output: string): string | undefined {
  return /spawn(?:Sync)? ([\w.+-]+) ENOENT/.exec(output)?.[1] ?? missingProgram(output);
}
