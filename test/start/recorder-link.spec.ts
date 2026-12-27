import { expect, type Request, test } from "@playwright/test";

/**
 * A recorder link signs nobody in, so its token is all the recorder has to save a take with
 * (lib/recorder/request-user.ts). The page takes it off the address at once: these hold that it is
 * still there after a reload, that the page's own requests carry it, and that it stays with the
 * page the link opened. The server's side of it: test/recorder-destination.test.ts.
 */
test("a recorder opened from a link keeps the link's token through a reload, off the address", async ({ page }) => {
	const TOKEN = "claims.signature";
	/** Opens the folder picker, whose first request asks which places a take can go, and returns the token it was asked with. */
	const askedWith = async (): Promise<string | null> => {
		const asked = page.waitForRequest((request: Request) => new URL(request.url()).pathname === "/api/ghl/locations/mine");
		await page.getByRole("button", { name: /My Files/ }).click();
		return (await asked).headerValue("x-recorder-token");
	};
	await page.route("**/api/ghl/locations/mine", (route) => route.fulfill({ json: { locations: [] } }));

	await page.goto(`/recorder?modes=mic&projectId=library&rt=${TOKEN}`);
	await expect.poll(() => new URL(page.url()).search).toBe("?modes=mic&projectId=library");
	expect(await askedWith()).toBe(TOKEN);

	await page.reload();
	expect(new URL(page.url()).search).toBe("?modes=mic&projectId=library");
	expect(await askedWith()).toBe(TOKEN);

	// Another recorder in the same tab, opened with no link, does not have it; going back does.
	await page.goto("/recorder?modes=mic");
	expect(await askedWith()).toBe(null);
	await page.goBack();
	expect(await askedWith()).toBe(TOKEN);
});
