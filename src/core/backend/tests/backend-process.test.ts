import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const backend = path.resolve(import.meta.dir, "..");

/** The standalone backend as `npm run dev:backend` starts it. */
function start(port: number, dir: string) {
  return Bun.spawn(["node", "--import", "tsx", "main.ts"], {
    cwd: backend,
    env: { ...process.env, NODE_ENV: "development", PORT: String(port), HOST: "127.0.0.1", OPENPCB_DB_PATH: path.join(dir, "app.sqlite") },
    stdout: "pipe",
    stderr: "ignore",
  });
}

async function withFolder(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "openpcb-backend-process-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("one stop signal ends the backend, although modules listen to it too", () =>
  withFolder(async (dir) => {
    const child = start(0, dir);
    try {
      let output = "";
      const decoder = new TextDecoder();
      const reader = child.stdout.getReader();
      while (!output.includes("listening on")) {
        const { done, value } = await reader.read();
        if (done) break;
        output += decoder.decode(value);
      }
      expect(output).toContain("listening on");
      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
    } finally {
      child.kill("SIGKILL");
    }
  }), 60_000);

test("a port that is in use is a failed start", () =>
  withFolder(async (dir) => {
    const other = createServer();
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    try {
      expect(await start((other.address() as AddressInfo).port, dir).exited).toBe(1);
    } finally {
      other.close();
    }
  }), 60_000);
