/** Errors account stores throw, apart from the registry so a store can import them without a cycle. */

/** A My Files refusal or failure, with the HTTP status the routes answer. */
export class MyFilesError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "MyFilesError";
	}
}
