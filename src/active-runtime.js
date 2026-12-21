let activeRuntime = null;

export function setActiveRuntime(runtime) {
  activeRuntime = runtime;
  return runtime;
}

export function clearActiveRuntime(runtime) {
  if (!runtime || activeRuntime === runtime) {
    activeRuntime = null;
  }
}

export function getActiveRuntime() {
  return activeRuntime;
}
