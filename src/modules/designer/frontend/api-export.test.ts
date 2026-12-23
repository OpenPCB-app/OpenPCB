import { afterEach, expect, it, vi } from "vitest";
import { createDesignerApi } from "./api";

afterEach(() => vi.unstubAllGlobals());

it("names the downloaded ZIP as the backend named the bundle", async () => {
  const headers = { "X-OpenPCB-Bundle-Name": "Blinky", "X-OpenPCB-Warnings": "2" };
  vi.stubGlobal("fetch", vi.fn(async () => new Response("zip", { headers })));
  const api = createDesignerApi({ backendURL: "http://local", moduleId: "designer" });
  expect(await api.downloadGerberZip("3f1c-uuid")).toMatchObject({ bundleName: "Blinky", warnings: 2 });
});
