import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Opt-in trace log. Enable with FUSION_DEBUG=1 when launching pi.
// Writes JSON lines to ~/.pi/agent/fusion-debug.log.
const LOG_PATH = join(homedir(), ".pi", "agent", "fusion-debug.log");

export function fusionDebug(event: string, data: Record<string, unknown> = {}): void {
	if (process.env.FUSION_DEBUG !== "1") return;
	try {
		mkdirSync(dirname(LOG_PATH), { recursive: true });
		appendFileSync(LOG_PATH, `${JSON.stringify({ t: new Date().toISOString(), event, ...data })}\n`);
	} catch {
		// logging must never break routing
	}
}
