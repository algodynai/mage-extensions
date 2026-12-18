export class InvalidInputError extends Error {
  readonly code = "invalid_input";
  readonly status = 400;
}
