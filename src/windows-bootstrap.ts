import { setWindowsBashPath } from "agent-sh/executor";
import { configureWindowsEnvironment } from "./windows-environment.js";

// Re-discovering this path via where.exe can corrupt it on non-UTF-8 consoles.
const bash = configureWindowsEnvironment();
if (bash) setWindowsBashPath(bash);
