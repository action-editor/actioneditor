/**
 * A hand-built PowerPoint deck for the import tests (test/pptx-scene.test.ts,
 * test/pptx-to-template.test.ts). Each OOXML feature appears once so it can be
 * checked on its own: slide order from the presentation, the layout → master
 * placeholder chain, theme colours and fonts, master drawings, groups, crop,
 * custom shapes, tables, charts, media, notes, transitions, hidden slides.
 */

import JSZip from "jszip";

export const NS =
	'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

function rels(list: [id: string, type: string, target: string, external?: boolean][]): string {
	return `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}">${list
		.map(
			([id, type, target, external]) =>
				`<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${external ? ' TargetMode="External"' : ""}/>`,
		)
		.join("")}</Relationships>`;
}

export const xfrm = (x: number, y: number, cx: number, cy: number, extra = "") =>
	`<a:xfrm${extra}><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`;

const ph = (type: string | null, idx?: string) =>
	`<p:nvPr><p:ph${type ? ` type="${type}"` : ""}${idx ? ` idx="${idx}"` : ""}/></p:nvPr>`;

export function sp(id: number, name: string, opts: { nvPr?: string; spPr?: string; txBody?: string; style?: string }) {
	return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/>${opts.nvPr ?? "<p:nvPr/>"}</p:nvSpPr><p:spPr>${opts.spPr ?? ""}</p:spPr>${opts.style ?? ""}${opts.txBody ?? ""}</p:sp>`;
}

export const body = (paras: string, bodyPr = "<a:bodyPr/>") => `<p:txBody>${bodyPr}<a:lstStyle/>${paras}</p:txBody>`;
export const para = (text: string, pPr = "", rPr = "") => `<a:p>${pPr}<a:r><a:rPr lang="en-US"${rPr}/><a:t>${text}</a:t></a:r></a:p>`;

/** 1×1 transparent PNG. */
export const PNG = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="),
	(c) => c.charCodeAt(0),
);

export async function pptxTestDeck(): Promise<Uint8Array> {
	const zip = new JSZip();
	zip.file(
		"ppt/presentation.xml",
		`<?xml version="1.0"?><p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:defaultTextStyle></p:presentation>`,
	);
	// The presentation lists slide2.xml first: order comes from here, not file names.
	zip.file(
		"ppt/_rels/presentation.xml.rels",
		rels([
			["rId1", "slideMaster", "slideMasters/slideMaster1.xml"],
			["rId2", "slide", "slides/slide2.xml"],
			["rId3", "slide", "slides/slide1.xml"],
		]),
	);
	zip.file(
		"ppt/theme/theme1.xml",
		`<?xml version="1.0"?><a:theme ${NS} name="T"><a:themeElements><a:clrScheme name="C"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2><a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2><a:accent3><a:srgbClr val="0000FF"/></a:accent3><a:accent4><a:srgbClr val="FFFF00"/></a:accent4><a:accent5><a:srgbClr val="00FFFF"/></a:accent5><a:accent6><a:srgbClr val="FF00FF"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Montserrat"/></a:majorFont><a:minorFont><a:latin typeface="Open Sans"/></a:minorFont></a:fontScheme><a:fmtScheme name="S"><a:fillStyleLst/><a:lnStyleLst><a:ln w="12700"/><a:ln w="25400"/><a:ln w="38100"/></a:lnStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
	);
	// Master: title + body placeholders, a drawn brand bar, background bg2, text styles.
	zip.file(
		"ppt/slideMasters/slideMaster1.xml",
		`<?xml version="1.0"?><p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg2"/></a:solidFill></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${sp(2, "Title Placeholder 1", { nvPr: ph("title"), spPr: xfrm(838200, 365125, 10515600, 1325563) })}${sp(3, "Text Placeholder 2", { nvPr: ph("body", "1"), spPr: xfrm(838200, 1825625, 10515600, 4351338) })}${sp(9, "Brand bar", { spPr: `${xfrm(0, 0, 12192000, 127000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"><a:lumMod val="50000"/></a:schemeClr></a:solidFill>` })}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400" b="1"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr marL="228600"><a:buChar char="•"/><a:defRPr sz="2800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:bodyStyle><p:otherStyle/></p:txStyles></p:sldMaster>`,
	);
	zip.file("ppt/slideMasters/_rels/slideMaster1.xml.rels", rels([["rId1", "theme", "../theme/theme1.xml"]]));
	// Layout: the title has no box of its own (the master's); the body moves down.
	zip.file(
		"ppt/slideLayouts/slideLayout1.xml",
		`<?xml version="1.0"?><p:sldLayout ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${sp(2, "Title 1", { nvPr: ph("title") })}${sp(3, "Content Placeholder 2", { nvPr: ph(null, "1"), spPr: xfrm(838200, 2000000, 10515600, 4000000) })}</p:spTree></p:cSld></p:sldLayout>`,
	);
	zip.file("ppt/slideLayouts/_rels/slideLayout1.xml.rels", rels([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]]));

	// Slide 1 in the deck (slide2.xml): hidden, no master drawings, own gradient, mixed runs.
	zip.file(
		"ppt/slides/slide2.xml",
		`<?xml version="1.0"?><p:sld ${NS} show="0" showMasterSp="0"><p:cSld><p:bg><p:bgPr><a:gradFill><a:gsLst><a:gs pos="100000"><a:srgbClr val="000000"/></a:gs><a:gs pos="0"><a:srgbClr val="FFFFFF"/></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${sp(2, "TextBox 1", {
			spPr: `${xfrm(1270000, 1270000, 2540000, 635000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/>`,
			txBody: body(
				`<a:p><a:pPr algn="r"/><a:r><a:rPr sz="2000" b="1"><a:solidFill><a:srgbClr val="123456"/></a:solidFill><a:latin typeface="Georgia"/></a:rPr><a:t>Bold </a:t></a:r><a:r><a:rPr sz="2000" i="1" u="sng"/><a:t>then plain</a:t></a:r><a:br/><a:r><a:rPr sz="2000"/><a:t>next line</a:t></a:r></a:p>`,
				'<a:bodyPr anchor="ctr" lIns="0"><a:normAutofit fontScale="50000"/></a:bodyPr>',
			),
		})}</p:spTree></p:cSld></p:sld>`,
	);
	zip.file("ppt/slides/_rels/slide2.xml.rels", rels([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]]));

	// Slide 2 in the deck (slide1.xml): everything else.
	const group = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="20" name="Group 5"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${xfrm(1000000, 1000000, 2000000, 2000000).replace("</a:xfrm>", '<a:chOff x="0" y="0"/><a:chExt cx="1000000" cy="1000000"/></a:xfrm>')}<a:solidFill><a:srgbClr val="ABCDEF"/></a:solidFill></p:grpSpPr>${sp(21, "Inner box", { spPr: `${xfrm(500000, 0, 500000, 500000)}<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><a:grpFill/>` })}</p:grpSp>`;
	const custom = sp(30, "Freeform 6", {
		spPr: `${xfrm(0, 0, 1000000, 1000000)}<a:custGeom><a:avLst/><a:gdLst/><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="100"/></a:moveTo><a:lnTo><a:pt x="50" y="0"/></a:lnTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom><a:solidFill><a:srgbClr val="00AA00"/></a:solidFill>`,
	});
	const styled = sp(31, "Rounded Rectangle 7", {
		spPr: `${xfrm(0, 3000000, 1000000, 500000, ' rot="5400000" flipH="1"')}<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 25000"/></a:avLst></a:prstGeom>`,
		style: `<p:style><a:lnRef idx="2"><a:schemeClr val="accent1"><a:shade val="50000"/></a:schemeClr></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent2"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></p:style>`,
		txBody: body(para("In a box")),
	});
	const connector = `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="32" name="Straight Arrow Connector 8"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(0, 4000000, 2000000, 0)}<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom><a:ln w="38100"><a:solidFill><a:srgbClr val="333333"/></a:solidFill><a:tailEnd type="triangle"/></a:ln></p:spPr></p:cxnSp>`;
	const picture = (id: number, name: string, rid: string, src = "") =>
		`<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"><a:alphaModFix amt="50000"/></a:blip>${src}<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(6000000, 1000000, 3000000, 2000000)}<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
	const video = `<p:pic><p:nvPicPr><p:cNvPr id="50" name="Clip 9"/><p:cNvPicPr/><p:nvPr><a:videoFile r:link="rId6"/><p:extLst><p:ext uri="x"><p14:media r:embed="rId7"/></p:ext></p:extLst></p:nvPr></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/></p:blipFill><p:spPr>${xfrm(0, 0, 100, 100)}</p:spPr></p:pic>`;
	const table = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="40" name="Table 10"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="5000000"/><a:ext cx="2540000" cy="762000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr><a:tableStyleId>{5C22544A}</a:tableStyleId></a:tblPr><a:tblGrid><a:gridCol w="1270000"/><a:gridCol w="1270000"/></a:tblGrid><a:tr h="381000"><a:tc gridSpan="2"><a:txBody><a:bodyPr/>${para("Header")}</a:txBody><a:tcPr><a:solidFill><a:srgbClr val="DDDDDD"/></a:solidFill></a:tcPr></a:tc><a:tc hMerge="1"><a:txBody><a:bodyPr/><a:p/></a:txBody><a:tcPr/></a:tc></a:tr><a:tr h="381000"><a:tc><a:txBody><a:bodyPr/>${para("A")}</a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/>${para("B")}</a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
	const chart = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="41" name="Chart 11"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="x" r:id="rId9"/></a:graphicData></a:graphic></p:graphicFrame>`;
	const hidden = `<p:sp><p:nvSpPr><p:cNvPr id="60" name="Hidden 12" hidden="1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 0, 100, 100)}<a:solidFill><a:srgbClr val="000000"/></a:solidFill></p:spPr></p:sp>`;
	zip.file(
		"ppt/slides/slide1.xml",
		`<?xml version="1.0"?><p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${sp(2, "Title 1", { nvPr: ph("title"), txBody: body(para("Quarterly results")) })}${sp(3, "Content Placeholder 2", {
			nvPr: ph(null, "1"),
			txBody: body(
				`${para("Revenue up")}${para("Costs down")}${para("First step", '<a:pPr lvl="1"><a:buAutoNum type="arabicParenR"/></a:pPr>')}${para("Second step", '<a:pPr lvl="1"><a:buAutoNum type="arabicParenR"/></a:pPr>')}`,
			),
		})}${sp(4, "Subtitle 3", { nvPr: ph("subTitle", "2") })}${group}${custom}${styled}${connector}${picture(70, "Picture 13", "rId2", '<a:srcRect l="10000" r="20000"/>')}${picture(71, "Picture 14", "rId3")}${video}${table}<mc:AlternateContent><mc:Choice Requires="p14">${chart}</mc:Choice><mc:Fallback>${chart}</mc:Fallback></mc:AlternateContent>${hidden}</p:spTree></p:cSld><p:transition spd="slow" advTm="4000"><p:fade/></p:transition><p:timing><p:tnLst><p:par><p:cTn id="1"/></p:par></p:tnLst></p:timing></p:sld>`,
	);
	zip.file(
		"ppt/slides/_rels/slide1.xml.rels",
		rels([
			["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
			["rId2", "image", "../media/image1.png"],
			["rId3", "image", "../media/image2.emf"],
			["rId4", "notesSlide", "../notesSlides/notesSlide1.xml"],
			["rId6", "video", "../media/media1.mp4"],
			["rId7", "media", "../media/media1.mp4"],
		]),
	);
	zip.file(
		"ppt/notesSlides/notesSlide1.xml",
		`<?xml version="1.0"?><p:notes ${NS}><p:cSld><p:spTree>${sp(2, "Slide Image", { nvPr: ph("sldImg") })}${sp(3, "Notes", { nvPr: ph("body", "1"), txBody: body(`${para("Say the numbers.")}${para("Then pause.")}`) })}</p:spTree></p:cSld></p:notes>`,
	);
	zip.file("ppt/media/image1.png", PNG);
	zip.file("ppt/media/image2.emf", new Uint8Array([1, 0, 0, 0]));
	zip.file("ppt/media/media1.mp4", new Uint8Array([0, 0, 0, 24]));
	return zip.generateAsync({ type: "uint8array" });
}

const C_NS = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const DSP_NS =
	'xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';

const cache = (tag: "strCache" | "numCache" | "strLit" | "numLit", values: (string | number | null)[]) =>
	`<c:${tag}><c:ptCount val="${values.length}"/>${values
		.map((v, i) => (v == null ? "" : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`))
		.join("")}</c:${tag}>`;

const frame = (id: number, name: string, box: [number, number, number, number], uri: string, data: string) =>
	`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="${name}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${box[0]}" y="${box[1]}"/><a:ext cx="${box[2]}" cy="${box[3]}"/></p:xfrm><a:graphic><a:graphicData uri="${uri}">${data}</a:graphicData></a:graphic></p:graphicFrame>`;

const dspShape = (x: number, y: number, fill: string, text: string) =>
	`<dsp:sp modelId="{${text}}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr><dsp:spPr>${xfrm(x, y, 1524000, 1016000)}<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>${fill}</dsp:spPr><dsp:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="2000"/><a:t>${text}</a:t></a:r></a:p></dsp:txBody><dsp:txXfrm><a:off x="${x}" y="${y}"/><a:ext cx="1524000" cy="1016000"/></dsp:txXfrm></dsp:sp>`;

/**
 * One slide for stage 5: a clustered column chart, a pie, a scatter chart (a
 * kind the import does not draw), and a SmartArt diagram with its drawn copy.
 * Same theme as pptxTestDeck: accents red, green, blue…
 */
export async function pptxChartDeck(): Promise<Uint8Array> {
	const zip = new JSZip();
	const theme = (await (await JSZip.loadAsync(await pptxTestDeck())).file("ppt/theme/theme1.xml")!.async("string"));
	zip.file(
		"ppt/presentation.xml",
		`<?xml version="1.0"?><p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
	);
	zip.file("ppt/_rels/presentation.xml.rels", rels([["rId2", "slide", "slides/slide1.xml"]]));
	zip.file("ppt/theme/theme1.xml", theme);
	zip.file(
		"ppt/slideMasters/slideMaster1.xml",
		`<?xml version="1.0"?><p:sldMaster ${NS}><p:cSld><p:spTree/></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:sldMaster>`,
	);
	zip.file("ppt/slideMasters/_rels/slideMaster1.xml.rels", rels([["rId1", "theme", "../theme/theme1.xml"]]));
	zip.file("ppt/slideLayouts/slideLayout1.xml", `<?xml version="1.0"?><p:sldLayout ${NS}><p:cSld><p:spTree/></p:cSld></p:sldLayout>`);
	zip.file("ppt/slideLayouts/_rels/slideLayout1.xml.rels", rels([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]]));

	const chartUri = "http://schemas.openxmlformats.org/drawingml/2006/chart";
	const columns = frame(10, "Chart 3", [914400, 914400, 5486400, 3657600], chartUri, `<c:chart ${C_NS} r:id="rId2"/>`);
	const pie = frame(11, "Chart 4", [914400, 4800000, 2743200, 1828800], chartUri, `<c:chart ${C_NS} r:id="rId3"/>`);
	const scatter = frame(12, "Chart 5", [4000000, 4800000, 2743200, 1828800], chartUri, `<c:chart ${C_NS} r:id="rId4"/>`);
	const diagram = frame(
		13,
		"Diagram 6",
		[6858000, 914400, 3048000, 2032000],
		"http://schemas.openxmlformats.org/drawingml/2006/diagram",
		'<dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rId5" r:lo="rId6" r:qs="rId7" r:cs="rId8"/>',
	);
	zip.file(
		"ppt/slides/slide1.xml",
		`<?xml version="1.0"?><p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${columns}${pie}${scatter}${diagram}</p:spTree></p:cSld></p:sld>`,
	);
	zip.file(
		"ppt/slides/_rels/slide1.xml.rels",
		rels([
			["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
			["rId2", "chart", "../charts/chart1.xml"],
			["rId3", "chart", "../charts/chart2.xml"],
			["rId4", "chart", "../charts/chart3.xml"],
			["rId5", "diagramData", "../diagrams/data1.xml"],
			["rId6", "diagramLayout", "../diagrams/layout1.xml"],
			["rId9", "diagramDrawing", "../diagrams/drawing1.xml"],
		]),
	);

	const ser = (idx: number, name: string, values: (number | null)[], extra = "") =>
		`<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/><c:tx><c:strRef><c:f>S!B1</c:f>${cache("strCache", [name])}</c:strRef></c:tx>${extra}<c:cat><c:strRef><c:f>S!A2</c:f>${cache("strCache", ["Q1", "Q2", "Q3"])}</c:strRef></c:cat><c:val><c:numRef><c:f>S!B2</c:f>${cache("numCache", values)}</c:numRef></c:val></c:ser>`;
	zip.file(
		"ppt/charts/chart1.xml",
		`<?xml version="1.0"?><c:chartSpace ${C_NS}><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>Revenue</a:t></a:r></a:p></c:rich></c:tx></c:title><c:autoTitleDeleted val="0"/><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${ser(0, "2025", [10, 20, 30], '<c:spPr><a:solidFill><a:srgbClr val="112233"/></a:solidFill></c:spPr><c:dLbls><c:showLegendKey val="0"/><c:showVal val="1"/></c:dLbls>')}${ser(1, "2026", [15, null, 35])}<c:axId val="1"/><c:axId val="2"/></c:barChart><c:catAx><c:axId val="1"/><c:delete val="0"/></c:catAx><c:valAx><c:axId val="2"/><c:delete val="0"/><c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/></c:valAx></c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>`,
	);
	zip.file(
		"ppt/charts/chart2.xml",
		`<?xml version="1.0"?><c:chartSpace ${C_NS}><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:pieChart><c:varyColors val="1"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>Share</c:v></c:tx><c:dPt><c:idx val="1"/><c:spPr><a:solidFill><a:srgbClr val="445566"/></a:solidFill></c:spPr></c:dPt><c:dLbls><c:showPercent val="1"/></c:dLbls><c:cat>${cache("strLit", ["A", "B", "C"])}</c:cat><c:val>${cache("numLit", [50, 30, 20])}</c:val></c:ser></c:pieChart></c:plotArea><c:legend><c:legendPos val="r"/></c:legend></c:chart></c:chartSpace>`,
	);
	zip.file(
		"ppt/charts/chart3.xml",
		`<?xml version="1.0"?><c:chartSpace ${C_NS}><c:chart><c:plotArea><c:scatterChart><c:scatterStyle val="marker"/><c:ser><c:idx val="0"/><c:xVal>${cache("numLit", [1, 2])}</c:xVal><c:yVal>${cache("numLit", [3, 4])}</c:yVal></c:ser></c:scatterChart></c:plotArea></c:chart></c:chartSpace>`,
	);
	zip.file(
		"ppt/diagrams/data1.xml",
		`<?xml version="1.0"?><dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dgm:ptLst/><dgm:extLst><a:ext uri="http://schemas.microsoft.com/office/drawing/2008/diagram"><dsp:dataModelExt xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" relId="rId9" minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"/></a:ext></dgm:extLst></dgm:dataModel>`,
	);
	zip.file(
		"ppt/diagrams/drawing1.xml",
		`<?xml version="1.0"?><dsp:drawing ${DSP_NS}><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>${dspShape(0, 0, '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>', "Plan")}${dspShape(1524000, 1016000, '<a:solidFill><a:srgbClr val="777777"/></a:solidFill>', "Ship")}</dsp:spTree></dsp:drawing>`,
	);
	return zip.generateAsync({ type: "uint8array" });
}
