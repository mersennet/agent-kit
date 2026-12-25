/** An error whose message is meant for the model: what went wrong and what to do next. */
export class ToolError extends Error {
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, hint?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ToolError';
    this.hint = hint;
    this.details = details;
  }
}
