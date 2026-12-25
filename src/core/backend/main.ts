import { initBackendSentry, captureBackendException } from "./sentry";
import { startBackendRuntime } from "./runtime";

initBackendSentry();

process.on("uncaughtException", (err) => {
  console.error("[core-backend] uncaughtException", err);
  captureBackendException(err, { phase: "uncaughtException" });
});
process.on("unhandledRejection", (reason) => {
  console.error("[core-backend] unhandledRejection", reason);
  captureBackendException(reason, { phase: "unhandledRejection" });
});

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const host = process.env.HOST ?? "127.0.0.1";

const runtime = await startBackendRuntime({ host, port }).catch((error: unknown) => {
  // Such as a port in use. The handler above would keep the exit code at 0.
  console.error("[core-backend] could not start", error);
  captureBackendException(error, { phase: "start" });
  process.exit(1);
});

// A module that listens to a signal takes away Node's own reaction to it, so the exit is explicit.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    void runtime.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error("[core-backend] shutdown failed", error);
        process.exit(1);
      },
    );
  });
}
console.log(
  JSON.stringify({
    serverPort: runtime.port,
    startupContractVersion: 1,
    startupLicenseState: "active",
    startupLicenseCode: "CORE_BACKEND",
    loadedModules: runtime.snapshot.loadedModules,
  }),
);
console.log(
  `[core-backend] listening on ${runtime.url}`,
);
