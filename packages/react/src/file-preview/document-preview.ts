/** Largest file the viewers download, and the largest archive they open. */
export const ASSET_PREVIEW_MAX_BYTES = 12 * 1024 * 1024
/** Largest total of decompressed Office XML. */
const EXPANDED_LIMIT = 16 * 1024 * 1024
/** Longest text shown, per file. */
const TEXT_LIMIT = 100_000

export type AssetPreviewKind = 'image' | 'pdf' | 'text' | 'office' | 'video' | 'audio' | 'font' | 'unsupported'

const officeMime =
	/^(?:application\/vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|application\/vnd\.oasis\.opendocument\.(?:text|spreadsheet|presentation))$/
const textMime = /^(?:application\/(?:json|xml|javascript|x-javascript|yaml|x-yaml)|application\/[a-z0-9.+-]+\+(?:json|xml))$/
const fontMime = ['application/font-woff', 'application/x-font-ttf', 'application/x-font-opentype', 'application/vnd.ms-opentype']

/** Which viewer a file gets, from its MIME type (parameters ignored) and else its extension. */
export function assetPreviewKind(contentType: string | null | undefined, name: string): AssetPreviewKind {
	const mime = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
	const ext = name.toLowerCase().split('.').pop() ?? ''
	if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico'].includes(ext)) return 'image'
	if (mime.startsWith('font/') || fontMime.includes(mime) || ['ttf', 'otf', 'woff', 'woff2'].includes(ext)) return 'font'
	if (mime === 'application/pdf' || ext === 'pdf') return 'pdf'
	if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v', 'ogv'].includes(ext)) return 'video'
	if (mime.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(ext)) return 'audio'
	if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(ext) || officeMime.test(mime)) return 'office'
	if (mime.startsWith('text/') || textMime.test(mime) || ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'html', 'htm', 'css', 'js', 'ts', 'yaml', 'yml', 'log'].includes(ext)) return 'text'
	return 'unsupported'
}

export type AssetPreviewFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export type AssetPreviewSourceOptions = {
	signal: AbortSignal
	/**
	 * Only URLs whose path starts with this prefix are fetched (e.g. `/media/`). The viewer
	 * sends same-origin cookies, so this keeps a stored or crafted source from reaching an
	 * API endpoint on the same origin. Must start and end with `/`.
	 */
	pathPrefix: string
	fetcher?: AssetPreviewFetcher
	/** The page's origin; relative sources resolve against it. Default `window.location.origin`. */
	origin?: string
	/** Largest download in bytes. Default `ASSET_PREVIEW_MAX_BYTES` (12 MB). */
	maxBytes?: number
}

// An encoded slash, backslash or dot is not a path segment to the URL parser, but a server
// that decodes before routing may treat it as one (`/media/..%2Fapi` → `/api`).
const encodedSeparator = /%(?:2f|5c|2e)/i

/**
 * The URL a viewer may load `source` from, or a thrown `PREVIEW_SOURCE_INVALID`: http(s)
 * only, no credentials in the URL, a path within `pathPrefix` (which must start and end
 * with `/`), and no encoded slash, backslash or dot in the path. The URL parser has already
 * resolved plain `.` and `..` segments, so the prefix is checked on the real path.
 */
export function resolvePreviewSource(source: string, pathPrefix: string, origin: string = window.location.origin): URL {
	const url = new URL(source, origin)
	const prefixOk = pathPrefix.startsWith('/') && pathPrefix.endsWith('/')
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !prefixOk || !url.pathname.startsWith(pathPrefix) || encodedSeparator.test(url.pathname)) {
		throw Error('PREVIEW_SOURCE_INVALID')
	}
	return url
}

/**
 * Download a file for a viewer, bounded at `maxBytes`. Errors are thrown as
 * `PREVIEW_SOURCE_INVALID` (see `resolvePreviewSource`), `PREVIEW_UNAVAILABLE` (not ok, or
 * no body) and `PREVIEW_TOO_LARGE`. Credentials go only to the page's own origin, and
 * redirects are refused.
 */
export async function loadAssetPreviewBytes(
	source: string,
	{ signal, pathPrefix, fetcher = fetch, origin = window.location.origin, maxBytes = ASSET_PREVIEW_MAX_BYTES }: AssetPreviewSourceOptions,
): Promise<Uint8Array> {
	const url = resolvePreviewSource(source, pathPrefix, origin)
	const response = await fetcher(url, { credentials: url.origin === origin ? 'same-origin' : 'omit', mode: 'cors', redirect: 'error', signal })
	if (!response.ok || !response.body) throw Error('PREVIEW_UNAVAILABLE')
	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		if (Number(response.headers.get('content-length')) > maxBytes) throw Error('PREVIEW_TOO_LARGE')
		while (true) {
			const next = await reader.read()
			if (next.done) break
			size += next.value.byteLength
			if (size > maxBytes) throw Error('PREVIEW_TOO_LARGE')
			chunks.push(next.value)
		}
	} finally {
		await reader.cancel().catch(() => {})
	}
	const result = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		result.set(chunk, offset)
		offset += chunk.byteLength
	}
	return result
}

export type DocumentPreviewSection = { title: string; text: string }

const hasAncestor = (node: Element, localName: string): boolean => {
	for (let parent = node.parentElement; parent; parent = parent.parentElement) if (parent.localName === localName) return true
	return false
}

/**
 * The text of a Word or PowerPoint paragraph: its runs' `t`, with `tab` as a tab and
 * `br`/`cr` as a line break. Paragraph and run properties (which hold tab stops) and a text
 * box's fallback copy are skipped; a nested paragraph is listed on its own.
 */
function ooxmlText(paragraph: Element): string {
	let out = ''
	const walk = (node: Element) => {
		for (const child of Array.from(node.children)) {
			const name = child.localName
			if (name === 'p' || name === 'pPr' || name === 'rPr' || name === 'Fallback') continue
			if (name === 't') out += child.textContent ?? ''
			else if (name === 'tab') out += '\t'
			else if (name === 'br' || name === 'cr') out += '\n'
			else walk(child)
		}
	}
	walk(paragraph)
	return out
}

/**
 * The text of an OpenDocument paragraph or heading, with `tab`, `line-break` and `s` (spaces)
 * kept, never longer than `budget` (a short `<text:s text:c="100"/>` expands, so the cut
 * happens while building).
 */
function odfText(block: Element, budget: number): string {
	let out = ''
	const walk = (node: Node) => {
		for (const child of Array.from(node.childNodes)) {
			if (out.length >= budget) return
			if (child.nodeType === 3) out += child.nodeValue ?? ''
			else if (child.nodeType === 1) {
				const element = child as Element
				// A nested paragraph or heading (in a frame) is listed on its own.
				if (element.localName === 'p' || element.localName === 'h') continue
				if (element.localName === 'tab') out += '\t'
				else if (element.localName === 'line-break') out += '\n'
				else if (element.localName === 's') out += ' '.repeat(Math.min(Number(element.getAttribute('text:c') ?? element.getAttribute('c') ?? 1) || 1, 100))
				else walk(element)
			}
		}
	}
	walk(block)
	return out.slice(0, budget)
}

const xmlParts = /^(?:word\/document\.xml|ppt\/slides\/slide\d+\.xml|xl\/(?:sharedStrings|workbook)\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/worksheets\/sheet\d+\.xml|content\.xml)$/

const localNodes = (root: Element | Document, name: string) => [...root.querySelectorAll('*')].filter((node) => node.localName === name)

/**
 * A sheet's text, cell by cell (`A1: value`, tab between cells, newline between rows), up
 * to 200 rows of 50 cells. Never longer than `budget`: building stops as soon as it is
 * reached, so cells referencing one large shared string cannot multiply it in memory.
 */
function sheetText(doc: Document, strings: readonly string[], budget: number): string {
	let out = ''
	const add = (piece: string) => {
		if (out.length >= budget) return false
		out += piece.slice(0, budget - out.length)
		return out.length < budget
	}
	const rows = localNodes(doc, 'row').slice(0, 200)
	for (const [rowIndex, row] of rows.entries()) {
		if (rowIndex > 0 && !add('\n')) break
		for (const [cellIndex, cell] of localNodes(row, 'c').slice(0, 50).entries()) {
			const raw = localNodes(cell, 'v')[0]?.textContent ?? localNodes(cell, 't').map((t) => t.textContent).join('')
			const value = cell.getAttribute('t') === 's' ? (strings[Number(raw)] ?? '') : raw
			if (!add(`${cellIndex > 0 ? '\t' : ''}${cell.getAttribute('r') ?? ''}: `) || !add(value)) return out
		}
	}
	return out
}

/** Parts read for lookups (strings, sheet names), not shown as sections. */
const lookupParts = new Set(['xl/sharedStrings.xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels'])

/**
 * A relationship target as a path inside the archive: `worksheets/sheet1.xml` (relative to
 * `xl/`) or `/xl/worksheets/sheet1.xml` (absolute) both give `xl/worksheets/sheet1.xml`.
 * Only compared with part names, never used to open anything.
 */
function workbookTargetPath(target: string): string {
	if (target.startsWith('/')) return target.slice(1)
	return `xl/${target.replace(/^\.\//, '')}`
}

/**
 * The text of a Word, Excel or PowerPoint file (or an OpenDocument one), section by
 * section: the body, each slide, each sheet (cell by cell, up to 200 rows of 50 cells).
 *
 * Only the content XML parts are decompressed. Macros, images, relationships and external
 * links are never opened, a DOCTYPE or entity declaration is refused, and the archive is
 * bounded: 12 MB in, 16 MB of XML out, 2000 entries, 50 sections, 100,000 characters.
 * Rejects with `PREVIEW_TOO_LARGE`, `PREVIEW_INVALID`, or `PREVIEW_UNAVAILABLE` when there
 * is no text. Loads `fflate` on first use, so a consumer that never shows an Office file
 * does not need it installed.
 */
export async function officePreviewSections(bytes: Uint8Array): Promise<DocumentPreviewSection[]> {
	if (bytes.byteLength > ASSET_PREVIEW_MAX_BYTES) throw Error('PREVIEW_TOO_LARGE')
	const { Unzip, UnzipInflate } = await import('fflate')
	const parts = new Map<string, string>()
	let total = 0
	let entries = 0
	const unzip = new Unzip((file) => {
		if (++entries > 2000) throw Error('PREVIEW_TOO_LARGE')
		if (!xmlParts.test(file.name)) return
		if ((file.originalSize ?? 0) > EXPANDED_LIMIT || parts.has(file.name)) throw Error('PREVIEW_INVALID')
		const chunks: Uint8Array[] = []
		let length = 0
		file.ondata = (error, chunk, final) => {
			if (error) throw error
			total += chunk.byteLength
			length += chunk.byteLength
			if (total > EXPANDED_LIMIT) {
				file.terminate()
				throw Error('PREVIEW_TOO_LARGE')
			}
			chunks.push(chunk)
			if (final) {
				const value = new Uint8Array(length)
				let at = 0
				for (const data of chunks) {
					value.set(data, at)
					at += data.byteLength
				}
				parts.set(file.name, new TextDecoder().decode(value))
			}
		}
		file.start()
	})
	unzip.register(UnzipInflate)
	for (let at = 0; at < bytes.length; at += 1024) unzip.push(bytes.subarray(at, at + 1024), at + 1024 >= bytes.length)

	const xml = (value: string) => {
		if (/<!DOCTYPE|<!ENTITY/i.test(value)) throw Error('PREVIEW_INVALID')
		const doc = new DOMParser().parseFromString(value, 'application/xml')
		if (doc.getElementsByTagName('parsererror').length) throw Error('PREVIEW_INVALID')
		return doc
	}
	const nodes = (doc: Document | Element, ...names: string[]) => [...doc.querySelectorAll('*')].filter((node) => names.includes(node.localName))

	const sections: DocumentPreviewSection[] = []
	const shared = parts.get('xl/sharedStrings.xml')
	const strings = shared ? nodes(xml(shared), 'si').map((node) => nodes(node, 't').map((t) => t.textContent).join('')) : []
	// A sheet's name belongs to its relationship id, not to the number in its file name:
	// workbook.xml names each sheet with an r:id, and workbook.xml.rels maps that id to the
	// part (a chart sheet listed first would otherwise lend its name to the first worksheet).
	const sheetNameByPath = new Map<string, string>()
	const workbook = parts.get('xl/workbook.xml')
	const workbookRels = parts.get('xl/_rels/workbook.xml.rels')
	if (workbook && workbookRels) {
		const targets = new Map(nodes(xml(workbookRels), 'Relationship').map((rel) => [rel.getAttribute('Id') ?? '', rel.getAttribute('Target') ?? '']))
		for (const sheet of nodes(xml(workbook), 'sheet')) {
			const target = targets.get(sheet.getAttribute('r:id') ?? '')
			if (target) sheetNameByPath.set(workbookTargetPath(target), sheet.getAttribute('name') ?? '')
		}
	}
	let remaining = TEXT_LIMIT
	for (const [path, value] of [...parts].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))) {
		if (lookupParts.has(path) || remaining <= 0 || sections.length >= 50) continue
		const doc = xml(value)
		let text: string
		let title = ''
		if (path.startsWith('xl/worksheets/')) {
			// Without a resolvable name, the sheet's number: neutral, and in no language.
			title = sheetNameByPath.get(path) || (path.match(/sheet(\d+)/)?.[1] ?? '')
			// Built against the remaining budget cell by cell: cells can all point at one large
			// shared string, so the text could grow far past the XML's size before a final cut.
			text = sheetText(doc, strings, remaining)
		} else if (path === 'content.xml') {
			// OpenDocument: paragraphs and headings, in document order.
			// Joined against the remaining budget, so expanded spaces cannot pile up past it.
			text = ''
			for (const block of nodes(doc, 'p', 'h')) {
				if (text.length >= remaining) break
				text += (text ? '\n' : '') + odfText(block, remaining - text.length)
			}
			text = text.slice(0, remaining)
		} else {
			// Word and PowerPoint. A text box's paragraphs appear twice (mc:Choice and
			// mc:Fallback); the fallback copy is skipped.
			text = nodes(doc, 'p')
				.filter((p) => !hasAncestor(p, 'Fallback'))
				.map((p) => ooxmlText(p))
				.join('\n')
			if (path.startsWith('ppt/')) title = path.match(/slide(\d+)/)?.[1] ?? ''
		}
		sections.push({ title, text: text.slice(0, remaining) })
		remaining -= text.length
	}
	if (!sections.some((section) => section.text.trim())) throw Error('PREVIEW_UNAVAILABLE')
	return sections
}

/** Text from a file: UTF-8, or UTF-16 by its byte order mark, cut at 100,000 characters. A NUL byte means binary and throws `PREVIEW_INVALID`. */
export function decodePreviewText(bytes: Uint8Array): string {
	const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
	const text = new TextDecoder(encoding).decode(bytes)
	if (text.includes('\0')) throw Error('PREVIEW_INVALID')
	return text.slice(0, TEXT_LIMIT)
}
