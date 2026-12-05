// When started by `npm run demo`, exit if the launcher process disappears
// (on Windows, killing a parent does not kill its children).

export function exitWhenParentDies(onExit: () => void = () => process.exit(0)): void {
  const parentPid = Number(process.env.HANDOFF_LAB_PARENT_PID);
  if (!parentPid) return;
  const timer = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return; // exists, not ours
      clearInterval(timer);
      onExit();
    }
  }, 1500);
  timer.unref();
}
