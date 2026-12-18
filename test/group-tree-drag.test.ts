import assert from "node:assert/strict";
import { test } from "node:test";
import {
	GROUP_DROP_FOLDER_ATTR,
	GROUP_DROP_ID_ATTR,
	GROUP_DROP_ROOT_ID,
	dropTargetFromPoint,
	dropWhereAtY,
} from "../lib/bulk-generate/group-tree-drag";

const rect = { top: 100, height: 100 };

test("dropWhereAtY uses the nearer half on a video row", () => {
	assert.equal(dropWhereAtY(120, rect, false), "before");
	assert.equal(dropWhereAtY(160, rect, false), "after");
});

test("dropWhereAtY nests in the middle band of a folder", () => {
	assert.equal(dropWhereAtY(120, rect, true), "before");
	assert.equal(dropWhereAtY(150, rect, true), "into");
	assert.equal(dropWhereAtY(180, rect, true), "after");
});

function fakeDoc(hit: {
	id: string;
	folder?: boolean;
	top: number;
	height: number;
}): Pick<Document, "elementFromPoint"> {
	const node = {
		getAttribute(name: string) {
			if (name === GROUP_DROP_ID_ATTR) return hit.id;
			if (name === GROUP_DROP_FOLDER_ATTR) return hit.folder ? "true" : null;
			return null;
		},
		getBoundingClientRect() {
			return {
				top: hit.top,
				height: hit.height,
				left: 0,
				width: 200,
				bottom: hit.top + hit.height,
				right: 200,
				x: 0,
				y: hit.top,
				toJSON() {},
			};
		},
		closest() {
			return node;
		},
	};
	return {
		elementFromPoint() {
			return node as unknown as Element;
		},
	};
}

test("dropTargetFromPoint reads folder nest vs sibling from the same attrs as the list", () => {
	const doc = fakeDoc({ id: "week1", folder: true, top: 100, height: 100 });
	assert.deepEqual(dropTargetFromPoint(10, 150, doc), {
		id: "week1",
		where: "into",
	});
	assert.deepEqual(dropTargetFromPoint(10, 110, doc), {
		id: "week1",
		where: "before",
	});
});

test("dropTargetFromPoint maps the root rail to after", () => {
	const doc = fakeDoc({ id: GROUP_DROP_ROOT_ID, top: 400, height: 24 });
	assert.deepEqual(dropTargetFromPoint(10, 410, doc), {
		id: GROUP_DROP_ROOT_ID,
		where: "after",
	});
});
