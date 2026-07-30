// Model-output: ChatGPT 5.6 Pro
import type { MergeLogger } from "./types.ts";

/** No-op logger used by the programmatic API when the caller supplies none. */
export const null_logger: MergeLogger = Object.freeze({
	trace(): void {},
	debug(): void {},
	info(): void {},
	warning(): void {},
	error(): void {},
});
