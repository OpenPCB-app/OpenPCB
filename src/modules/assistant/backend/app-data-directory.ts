import { dirname, resolve } from "node:path";
import { ValidationError } from "../../../core/contracts/errors";

/** Where OpenPCB keeps what is not a design: next to its database, unless the desktop shell says otherwise. */
export function appDataDirectory(
  applicationDatabasePath = process.env.OPENPCB_DB_PATH,
): string {
  const configured = process.env.APP_DATA_DIR;
  if (configured) return resolve(configured);
  if (applicationDatabasePath && applicationDatabasePath !== ":memory:") {
    return dirname(resolve(applicationDatabasePath));
  }
  if (process.env.NODE_ENV === "production") {
    throw new ValidationError("The application data directory is not configured");
  }
  return resolve("dev-data");
}
