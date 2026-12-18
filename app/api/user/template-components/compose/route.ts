import { POST as postComponents } from "../route";

export async function POST(request: Request) {
	return postComponents(request);
}
