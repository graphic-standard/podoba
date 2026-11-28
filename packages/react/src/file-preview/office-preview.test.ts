import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()
import { afterAll, describe, expect, test } from 'bun:test'
import { strToU8, zipSync } from 'fflate'
import { officePreviewSections } from './document-preview'
afterAll(() => GlobalRegistrator.unregister())

const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, strToU8(text)])))
const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const mc = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"'
const s = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
const r = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const rels = (targets: Record<string, string>) =>
	`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Object.entries(targets)
		.map(([id, target]) => `<Relationship Id="${id}" Type="sheet" Target="${target}"/>`)
		.join('')}</Relationships>`
const odf = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'

describe('officePreviewSections', () => {
	test('reads the paragraphs of a Word document', async () => {
		const docx = zip({
			'word/document.xml': `<w:document ${w}><w:body><w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>world</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:body></w:document>`,
		})
		expect(await officePreviewSections(docx)).toEqual([{ title: '', text: 'Hello world\nSecond' }])
	})

	test('keeps Word tabs and line breaks, but not tab stops from paragraph properties', async () => {
		const docx = zip({
			'word/document.xml': `<w:document ${w}><w:body><w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Name</w:t><w:tab/><w:t>Court</w:t><w:br/><w:t>Next line</w:t></w:r></w:p></w:body></w:document>`,
		})
		expect((await officePreviewSections(docx))[0]?.text).toBe('Name\tCourt\nNext line')
	})

	test("a text box's text comes out once, not again from its fallback copy", async () => {
		const box = (copy: string) => `<w:txbxContent><w:p><w:r><w:t>${copy}</w:t></w:r></w:p></w:txbxContent>`
		const docx = zip({
			'word/document.xml': `<w:document ${w} ${mc}><w:body><w:p><w:r><w:t>Before</w:t></w:r><w:r><mc:AlternateContent><mc:Choice Requires="wps">${box('Boxed')}</mc:Choice><mc:Fallback>${box('Boxed')}</mc:Fallback></mc:AlternateContent></w:r></w:p></w:body></w:document>`,
		})
		const text = (await officePreviewSections(docx))[0]?.text ?? ''
		expect(text.match(/Boxed/g)).toHaveLength(1)
		expect(text).toContain('Before')
	})

	test('reads OpenDocument headings and paragraphs in order, with tabs and spaces', async () => {
		const odt = zip({
			'content.xml': `<office:document-content ${odf}><office:body><office:text><text:h text:outline-level="1">Summer camp</text:h><text:p>Two<text:s text:c="2"/>weeks<text:tab/>July</text:p><text:h text:outline-level="2">Prices</text:h><text:p>Ask<text:line-break/>the office</text:p></office:text></office:body></office:document-content>`,
		})
		expect((await officePreviewSections(odt))[0]?.text).toBe('Summer camp\nTwo  weeks\tJuly\nPrices\nAsk\nthe office')
	})

	test('reads a sheet cell by cell, with shared strings and the sheet name', async () => {
		const xlsx = zip({
			'xl/workbook.xml': `<workbook ${s} ${r}><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>`,
			'xl/_rels/workbook.xml.rels': rels({ rId1: 'worksheets/sheet1.xml' }),
			'xl/sharedStrings.xml': `<sst ${s}><si><t>Item</t></si><si><t>Balls</t></si></sst>`,
			'xl/worksheets/sheet1.xml': `<worksheet ${s}><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>12</v></c></row><row><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>`,
		})
		expect(await officePreviewSections(xlsx)).toEqual([{ title: 'Budget', text: 'A1: Item\tB1: 12\nA2: Balls' }])
	})

	test('a sheet is named through its relationship, not by its file number', async () => {
		// A chart sheet first: by position, the worksheet would be called "Chart1".
		const xlsx = zip({
			'xl/workbook.xml': `<workbook ${s} ${r}><sheets><sheet name="Chart1" sheetId="1" r:id="rId1"/><sheet name="Data" sheetId="2" r:id="rId2"/></sheets></workbook>`,
			'xl/_rels/workbook.xml.rels': rels({ rId1: 'chartsheets/sheet1.xml', rId2: '/xl/worksheets/sheet1.xml' }),
			'xl/worksheets/sheet1.xml': `<worksheet ${s}><sheetData><row><c r="A1"><v>7</v></c></row></sheetData></worksheet>`,
		})
		expect(await officePreviewSections(xlsx)).toEqual([{ title: 'Data', text: 'A1: 7' }])
	})

	test('cells pointing at one large shared string stay within the text budget', async () => {
		// 200 rows of 50 cells all referencing a 200 KB string would be about 2 GB of text if
		// built whole; it must stop at the 100,000-character budget instead.
		const big = 'x'.repeat(200_000)
		const row = (n: number) => `<row r="${n}">${Array.from({ length: 50 }, (_, c) => `<c r="R${n}C${c}" t="s"><v>0</v></c>`).join('')}</row>`
		const xlsx = zip({
			'xl/sharedStrings.xml': `<sst ${s}><si><t>${big}</t></si></sst>`,
			'xl/worksheets/sheet1.xml': `<worksheet ${s}><sheetData>${Array.from({ length: 200 }, (_, n) => row(n + 1)).join('')}</sheetData></worksheet>`,
		})
		const started = Date.now()
		const [sheet] = await officePreviewSections(xlsx)
		expect(sheet?.text.length).toBe(100_000)
		expect(sheet?.text.startsWith('R1C0: xxx')).toBe(true)
		expect(Date.now() - started).toBeLessThan(10_000)
	})

	test('expanded OpenDocument spaces stay within the text budget', async () => {
		// Each 22-byte text:s expands to 100 spaces; 20,000 of them would be 2 million characters.
		const spaces = '<text:s text:c="100"/>'.repeat(2_000)
		const odt = zip({
			'content.xml': `<office:document-content ${odf}><office:body><office:text>${`<text:p>a${spaces}</text:p>`.repeat(10)}</office:text></office:body></office:document-content>`,
		})
		const [section] = await officePreviewSections(odt)
		expect(section?.text.length).toBe(100_000)
		expect(section?.text.startsWith('a ')).toBe(true)
	})

	test('a sheet without a resolvable name gets its number', async () => {
		const xlsx = zip({
			'xl/workbook.xml': `<workbook ${s}><sheets><sheet name="Lost" sheetId="1"/></sheets></workbook>`,
			'xl/worksheets/sheet3.xml': `<worksheet ${s}><sheetData><row><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
		})
		expect((await officePreviewSections(xlsx))[0]?.title).toBe('3')
	})

	test('never decompresses parts other than the content XML', async () => {
		// A broken macro part would throw if it were parsed; it is skipped instead.
		const docx = zip({
			'word/vbaProject.bin': 'plain words, not markup',
			'word/_rels/document.xml.rels': 'plain words, not markup',
			'word/document.xml': `<w:document ${w}><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p></w:body></w:document>`,
		})
		expect((await officePreviewSections(docx))[0]?.text).toBe('Body')
	})

	test('refuses a DOCTYPE or entity declaration', async () => {
		const docx = zip({
			'word/document.xml': `<!DOCTYPE d [<!ENTITY x "boom">]><w:document ${w}><w:body><w:p><w:r><w:t>&x;</w:t></w:r></w:p></w:body></w:document>`,
		})
		await expect(officePreviewSections(docx)).rejects.toThrow('PREVIEW_INVALID')
	})

	test('a document without text is unavailable', async () => {
		const docx = zip({ 'word/document.xml': `<w:document ${w}><w:body><w:p/></w:body></w:document>` })
		await expect(officePreviewSections(docx)).rejects.toThrow('PREVIEW_UNAVAILABLE')
	})

	test('a part that expands past the limit is refused', async () => {
		const big = `<w:document ${w}><w:body><w:p><w:r><w:t>${'a'.repeat(17 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>`
		await expect(officePreviewSections(zip({ 'word/document.xml': big }))).rejects.toThrow(/PREVIEW_(TOO_LARGE|INVALID)/)
	})
})
