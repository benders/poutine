/**
 * Vitest setup file: runs in every worker, once per test file, before that
 * file's own code.
 *
 * Test files run in parallel. Without this, every file that calls `buildApp`
 * with the default config shares `./data/*`, and on a fresh checkout one worker
 * can read a key file another has created but not yet filled (#342).
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Not created here: the key loaders make the directory on first use.
const dir = join(tmpdir(), `poutine-test-keys-${randomUUID()}`);
process.env.POUTINE_PRIVATE_KEY_PATH = join(dir, "ed25519.pem");
process.env.POUTINE_PASSWORD_KEY_PATH = join(dir, "password_key");

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
