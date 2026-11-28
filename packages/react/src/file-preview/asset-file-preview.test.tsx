import { GlobalRegistrator } from '@happy-dom/global-registrator'
// A real page origin: on about:blank the origin is "null" and no relative source resolves.
GlobalRegistrator.register({ url: 'https://cms.example/admin/' })
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AssetFilePreview, LocalFontPreview } from './asset-file-preview'
import type { AssetPreviewFetcher } from './document-preview'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => GlobalRegistrator.unregister())

let host: HTMLDivElement
let root: Root
beforeEach(() => {
	host = document.createElement('div')
	document.body.append(host)
	root = createRoot(host)
})
afterEach(async () => {
	await act(async () => root.unmount())
	host.remove()
})
const render = async (node: ReactNode) => act(async () => root.render(node))
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

const serving =
	(body: string, calls: string[] = []): AssetPreviewFetcher =>
	async (input) => {
		calls.push(String(input))
		return new Response(body)
	}

describe('AssetFilePreview', () => {
	test('text is shown as text, with the text-only note', async () => {
		await render(<AssetFilePreview source="/media/notes.txt" name="Notes" kind="text" pathPrefix="/media/" fetcher={serving('Hello, *world*')} />)
		await settle()
		const region = host.querySelector('section[aria-label="Notes"]')
		expect(region?.querySelector('pre')?.textContent).toBe('Hello, *world*')
		expect(region?.textContent).toContain('Text preview')
	})

	test('the text region can be focused to scroll it', async () => {
		await render(<AssetFilePreview source="/media/notes.txt" name="Notes" kind="text" pathPrefix="/media/" fetcher={serving('Hi')} />)
		await settle()
		expect(host.querySelector<HTMLElement>('section[aria-label="Notes"]')?.tabIndex).toBe(0)
	})

	test('a file that failed does not leave the next file on the error', async () => {
		const fetcher: AssetPreviewFetcher = async (input) => (String(input).endsWith('/broken.txt') ? new Response('', { status: 500 }) : new Response('Good file'))
		await render(<AssetFilePreview source="/media/broken.txt" name="Broken" kind="text" pathPrefix="/media/" fetcher={fetcher} />)
		await settle()
		expect(host.textContent).toContain('Could not display this file')
		await render(<AssetFilePreview source="/media/good.txt" name="Good" kind="text" pathPrefix="/media/" fetcher={fetcher} />)
		await settle()
		expect(host.querySelector('pre')?.textContent).toBe('Good file')
	})

	test("the previous file's text is not shown under the next file's name", async () => {
		let release: (response: Response) => void = () => {}
		const fetcher: AssetPreviewFetcher = (input) =>
			String(input).endsWith('/first.txt') ? Promise.resolve(new Response('First text')) : new Promise((resolve) => (release = resolve))
		await render(<AssetFilePreview source="/media/first.txt" name="First" kind="text" pathPrefix="/media/" fetcher={fetcher} />)
		await settle()
		await render(<AssetFilePreview source="/media/second.txt" name="Second" kind="text" pathPrefix="/media/" fetcher={fetcher} />)
		await settle()
		expect(host.textContent).not.toContain('First text')
		await act(async () => release(new Response('Second text')))
		await settle()
		expect(host.querySelector('pre')?.textContent).toBe('Second text')
	})

	test('a video outside the prefix is never put in a media element', async () => {
		await render(<AssetFilePreview source="/api/stream..%2F" name="Clip" kind="video" pathPrefix="/media/" />)
		await settle()
		expect(host.querySelector('video')).toBeNull()
		expect(host.textContent).toContain('Could not display this file')
	})

	test('section titles take the given heading level', async () => {
		const { strToU8, zipSync } = await import('fflate')
		const xlsx = zipSync({
			'xl/workbook.xml': strToU8(
				'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>',
			),
			'xl/_rels/workbook.xml.rels': strToU8(
				'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="sheet" Target="worksheets/sheet1.xml"/></Relationships>',
			),
			'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="A1"><v>12</v></c></row></sheetData></worksheet>'),
		})
		await render(<AssetFilePreview source="/media/data.xlsx" name="Data" kind="office" pathPrefix="/media/" headingLevel={3} fetcher={async () => new Response(xlsx)} />)
		await settle()
		expect(host.querySelector('h3')?.textContent).toBe('Budget')
		expect(host.querySelector('h2')).toBeNull()
	})

	test('LocalFontPreview starts fresh for a different file', async () => {
		// happy-dom has no FontFace, so every font fails; what matters is that the error belongs to one file.
		const first = new File([new Uint8Array([1])], 'first.woff2', { lastModified: 1 })
		await render(<LocalFontPreview file={first} />)
		await settle()
		const failed = host.innerHTML
		// The second file's read stays pending, so the viewer shows either its own loading
		// state (fresh) or the first file's error (state carried over).
		const second = new File([new Uint8Array([2])], 'second.woff2', { lastModified: 2 })
		Object.defineProperty(second, 'arrayBuffer', { value: () => new Promise<ArrayBuffer>(() => {}) })
		await render(<LocalFontPreview file={second} labels={{ loading: 'Reading the new font' }} />)
		expect(host.textContent).toContain('Reading the new font')
		expect(failed).toContain('Could not display this file')
	})

	test('an inline fetcher does not refetch on every render', async () => {
		const calls: string[] = []
		await render(<AssetFilePreview source="/media/notes.txt" name="Notes" kind="text" pathPrefix="/media/" fetcher={serving('Hi', calls)} />)
		await settle()
		await render(<AssetFilePreview source="/media/notes.txt" name="Notes" kind="text" pathPrefix="/media/" fetcher={serving('Hi', calls)} />)
		await settle()
		expect(calls).toHaveLength(1)
	})

	test('a source outside the prefix is never fetched and shows the error with a retry', async () => {
		const calls: string[] = []
		// The same viewer with an allowed source does fetch, so the refusal below is the prefix's doing.
		await render(<AssetFilePreview source="/media/notes.txt" name="Notes" kind="text" pathPrefix="/media/" fetcher={serving('x', calls)} />)
		await settle()
		expect(calls).toEqual(['https://cms.example/media/notes.txt'])
		calls.length = 0
		await render(<AssetFilePreview source="/api/secret" name="Notes" kind="text" pathPrefix="/media/" fetcher={serving('x', calls)} labels={{ retry: 'Again' }} />)
		await settle()
		expect(calls).toHaveLength(0)
		expect(host.querySelector('[role="status"]')?.textContent).toContain('Could not display this file')
		expect(host.querySelector('button')?.textContent).toBe('Again')
	})

	test('retry fetches again', async () => {
		let attempts = 0
		const flaky: AssetPreviewFetcher = async () => (++attempts === 1 ? new Response('', { status: 503 }) : new Response('Back'))
		await render(<AssetFilePreview source="/media/notes.txt" name="Notes" kind="text" pathPrefix="/media/" fetcher={flaky} />)
		await settle()
		await act(async () => host.querySelector('button')?.click())
		await settle()
		expect(attempts).toBe(2)
		expect(host.querySelector('pre')?.textContent).toBe('Back')
	})

	test('a PDF without a worker URL is unavailable, not fetched', async () => {
		const calls: string[] = []
		await render(<AssetFilePreview source="/media/manual.pdf" name="Manual" kind="pdf" pathPrefix="/media/" fetcher={serving('x', calls)} />)
		await settle()
		expect(calls).toHaveLength(0)
		expect(host.textContent).toContain('Could not display this file')
	})

	test('a file that is not a PDF is refused before pdf.js sees it', async () => {
		await render(<AssetFilePreview source="/media/fake.pdf" name="Fake" kind="pdf" pathPrefix="/media/" pdfWorkerSrc="/worker.mjs" fetcher={serving('plain text')} />)
		await settle()
		expect(host.textContent).toContain('Could not display this file')
	})

	test('an unsupported file says so, with no retry', async () => {
		await render(<AssetFilePreview source="/media/a.zip" name="Archive" kind="unsupported" pathPrefix="/media/" labels={{ downloadHint: 'Use Download.' }} />)
		expect(host.textContent).toContain('A preview is not available for this file format.')
		expect(host.textContent).toContain('Use Download.')
		expect(host.querySelector('button')).toBeNull()
	})

	test('video and audio are downloaded through the loader and play from a blob, never the network URL', async () => {
		const calls: string[] = []
		await render(<AssetFilePreview source="/media/clip.mp4" name="Clip" kind="video" pathPrefix="/media/" fetcher={serving('x', calls)} />)
		await settle()
		const video = host.querySelector('video')
		expect(video?.getAttribute('aria-label')).toBe('Clip')
		expect(video?.getAttribute('src')?.startsWith('blob:')).toBe(true)
		await render(
			<AssetFilePreview source="/media/track.mp3" name="Track" kind="audio" pathPrefix="/media/" fetcher={serving('x', calls)} labels={{ audio: { play: 'Hrát', pause: 'Pauza', position: 'Pozice', volume: 'Hlasitost' } }} />,
		)
		await settle()
		expect(host.querySelector('button')?.getAttribute('aria-label') ?? host.querySelector('button')?.textContent).toContain('Hrát')
		expect(calls).toEqual(['https://cms.example/media/clip.mp4', 'https://cms.example/media/track.mp3'])
	})

	test('a relative media source loads exactly the URL that was checked', async () => {
		// On a page under /admin/, a document-relative load of "media/clip.mp4" would hit
		// /admin/media/clip.mp4; the loader resolves and fetches one URL against the origin.
		const calls: string[] = []
		await render(<AssetFilePreview source="media/clip.mp4" name="Clip" kind="video" pathPrefix="/media/" fetcher={serving('x', calls)} />)
		await settle()
		expect(calls).toEqual(['https://cms.example/media/clip.mp4'])
		expect(host.querySelector('video')?.getAttribute('src')?.startsWith('blob:')).toBe(true)
	})

	test('retry after a media error drops the failed blob and plays the new download', async () => {
		const revoked: string[] = []
		const original = URL.revokeObjectURL
		URL.revokeObjectURL = (url: string) => {
			revoked.push(url)
			original.call(URL, url)
		}
		try {
			const calls: string[] = []
			await render(<AssetFilePreview source="/media/clip.mp4" name="Clip" kind="video" pathPrefix="/media/" fetcher={serving('x', calls)} />)
			await settle()
			const first = host.querySelector('video')?.getAttribute('src')
			// The browser could not decode it.
			await act(async () => host.querySelector('video')?.dispatchEvent(new Event('error')))
			expect(host.querySelector('video')).toBeNull()
			await act(async () => host.querySelector('button')?.click())
			await settle()
			const second = host.querySelector('video')?.getAttribute('src')
			expect(calls).toHaveLength(2)
			expect(second?.startsWith('blob:')).toBe(true)
			expect(second).not.toBe(first)
			expect(revoked).toContain(first!)
		} finally {
			URL.revokeObjectURL = original
		}
	})

	test("the media blob is revoked on unmount, whether or not it was shown", async () => {
		const revoked: string[] = []
		const created: string[] = []
		const originalRevoke = URL.revokeObjectURL
		const originalCreate = URL.createObjectURL
		URL.revokeObjectURL = (url: string) => {
			revoked.push(url)
			originalRevoke.call(URL, url)
		}
		URL.createObjectURL = (blob: Blob) => {
			const url = originalCreate.call(URL, blob)
			created.push(url)
			return url
		}
		try {
			await render(<AssetFilePreview source="/media/clip.mp4" name="Clip" kind="video" pathPrefix="/media/" fetcher={serving('x')} />)
			await settle()
			await act(async () => root.render(<p>gone</p>))
			expect(created).toHaveLength(1)
			expect(revoked).toEqual(created)
		} finally {
			URL.revokeObjectURL = originalRevoke
			URL.createObjectURL = originalCreate
		}
	})

	test('media over its size cap shows the error and no player', async () => {
		await render(<AssetFilePreview source="/media/long.mp4" name="Long" kind="video" pathPrefix="/media/" mediaMaxBytes={4} fetcher={serving('more than four bytes')} />)
		await settle()
		expect(host.querySelector('video')).toBeNull()
		expect(host.textContent).toContain('Could not display this file')
	})
})
