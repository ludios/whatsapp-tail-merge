// Model-output: ChatGPT 5.6 Pro

/** Base class for expected, operator-facing merge failures. */
export class MergeError extends Error {
	/**
	 * Creates a domain error while retaining an optional lower-level cause.
	 *
	 * @param message - Human-readable failure explanation.
	 * @param cause - Lower-level exception or diagnostic value, when available.
	 */
	public constructor(message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = new.target.name;
	}
}

/** The path or file contents do not represent a usable plaintext SQLite input. */
export class InvalidDatabaseError extends MergeError {}

/** The two schemas, or a required table dependency, cannot be merged conservatively. */
export class IncompatibleSchemaError extends MergeError {}

/** A logical identity maps one source row to zero or multiple destination rows. */
export class AmbiguousIdentityError extends MergeError {}

/** A source-local identifier cannot be translated to a destination identifier. */
export class UnresolvedReferenceError extends MergeError {}

/** Strict mode rejected durable differences in messages present in both inputs. */
export class MessageConflictError extends MergeError {}

/** Structural or semantic post-merge verification failed. */
export class VerificationError extends MergeError {}
