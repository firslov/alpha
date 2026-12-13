import { homedir } from 'node:os';
import { join } from 'node:path';

// Set the kernel default before agent-sh loads; preserve explicit overrides.
process.env.AGENT_SH_HOME ||= join(homedir(), '.alpha');
