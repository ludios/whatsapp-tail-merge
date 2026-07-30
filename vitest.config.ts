// Model-output: Claude Fable 5
//
// Without an explicit include, vitest's default glob also picks up test files
// under "Alternate implementation/", a reference tree that is not buildable.

import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
	},
});
