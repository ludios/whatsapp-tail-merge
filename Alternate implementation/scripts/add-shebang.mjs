// Model-output: ChatGPT 5.6 Pro
import { chmod, readFile, writeFile } from "node:fs/promises";

const cli_path = new URL("../dist/cli.js", import.meta.url);
const shebang  = "#!/usr/bin/env node\n";

/** Adds a portable Node shebang to the compiled CLI exactly once. */
async function main() {
	const source = await readFile(cli_path, "utf8");
	if (!source.startsWith(shebang)) {
		await writeFile(cli_path, shebang + source, "utf8");
	}
	await chmod(cli_path, 0o755);
}

await main();
