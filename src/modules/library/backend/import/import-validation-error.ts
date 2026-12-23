import { ValidationError } from "../../../../core/contracts/errors";

/** A file or drawing the user can fix: answered with a 400 and this message. */
export class ImportValidationError extends ValidationError {
  constructor(message: string) {
    super(message);
  }
}
