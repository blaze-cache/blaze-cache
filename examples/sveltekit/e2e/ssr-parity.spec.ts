import { expect, test } from '@playwright/test'

/** The seeded list as the *server* rendered it: tags stripped, whitespace normalized. */
function seededText(html: string): string {
  const match = html.match(/<ul[^>]*id="blaze-todos"[^>]*>([\s\S]*?)<\/ul>/)
  if (match === null) {
    throw new Error('server HTML has no #blaze-todos — did the root load render it?')
  }
  return (match[1] ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The gate flips (`false` → `true`) only once the client pass has run, and it starts
 * closed in the server HTML — so `['false', 'true']` is the whole story: one flip,
 * after the restore, with the list untouched in between.
 */
test('server HTML and the first client pass are identical, with no hydration warnings', async ({
  page,
  request,
}) => {
  const response = await request.get('/')
  expect(response.ok(), 'the example serves /').toBe(true)
  const serverHtml = await response.text()
  const serverTodos = seededText(serverHtml)

  expect(serverTodos, 'the server rendered the seeded list').toContain('Render the shell')
  expect(serverHtml, 'the gate starts closed in the server HTML').toContain('data-hydrated="false"')

  // Record what the browser sees: the gate's attribute from the moment its start tag is
  // parsed (before any page script runs) and the list's text from the first moment both
  // elements exist — then every later change to either surface. A hydration mismatch
  // would show up as a second value Svelte patched in.
  await page.addInitScript(() => {
    const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim()
    const record = { gate: [] as string[], todos: [] as string[] }
    ;(window as unknown as { __parity?: typeof record }).__parity = record

    const documentObserver = new MutationObserver(() => {
      const gate = document.getElementById('blaze-shell')
      const todos = document.getElementById('blaze-todos')
      if (gate === null || todos === null) return
      documentObserver.disconnect()

      record.gate.push(gate.getAttribute('data-hydrated') ?? '')
      record.todos.push(normalize(todos.textContent ?? ''))

      new MutationObserver(() => {
        const value = gate.getAttribute('data-hydrated') ?? ''
        if (record.gate[record.gate.length - 1] !== value) record.gate.push(value)
      }).observe(gate, { attributes: true, attributeFilter: ['data-hydrated'] })

      new MutationObserver(() => {
        const value = normalize(todos.textContent ?? '')
        if (record.todos[record.todos.length - 1] !== value) record.todos.push(value)
      }).observe(todos, { childList: true, characterData: true, subtree: true })
    })
    documentObserver.observe(document, { childList: true, subtree: true })
  })

  const consoleErrors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  await page.goto('/')

  await expect(page.locator('#blaze-shell')).toHaveAttribute('data-hydrated', 'true')

  const parity = await page.evaluate(
    () => (window as unknown as { __parity?: { gate: string[]; todos: string[] } }).__parity,
  )
  expect(parity, 'the parity recorder ran').toBeDefined()
  expect(parity?.gate, 'the gate starts closed and opens exactly once').toEqual(['false', 'true'])
  expect(
    parity?.todos,
    'the list never changes between the server paint and the hydrated pass',
  ).toHaveLength(1)
  expect(parity?.todos.at(-1), 'the list the browser ends with is the list the server sent').toBe(
    serverTodos,
  )

  // Svelte reports a hydration mismatch on the console (and an uncaught exception is
  // always a bug). A favicon 404 is neither, which is why `app.html` serves `data:`.
  const hydrationErrors = consoleErrors.filter((text) =>
    /hydrat|did not match|server rendered|ownership/i.test(text),
  )
  expect(hydrationErrors, 'no hydration warnings').toEqual([])
  expect(pageErrors, 'no uncaught exceptions').toEqual([])
})

test('the layout snapshot stages the records the page reads, without writing them', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page.locator('#blaze-shell')).toHaveAttribute('data-hydrated', 'true')

  // The snapshot's records are staged *beside* the live cache — restores are not
  // writes, so `cache.has` never sees them and the test reads the overlay through the
  // debug surface the page exposes (`readRestored`).
  const seeded = await page.evaluate(() => {
    const blaze = (
      window as unknown as {
        __blaze?: { seeded: (key: string) => unknown; live: (key: string) => boolean }
      }
    ).__blaze
    return { todos: blaze?.seeded('sveltekit:todos'), live: blaze?.live('sveltekit:todos') }
  })
  expect(seeded.todos, 'the server snapshot staged the client cache').toEqual([
    { id: 1, text: 'Render the shell on the server', done: true },
    { id: 2, text: 'Bridge records with makeSnapshotFromRecords', done: true },
    { id: 3, text: 'Install the context in +layout.svelte', done: false },
  ])
  expect(seeded.live, 'reading never writes: the live cache stays empty').toBe(false)

  // …and the compat stores painted those same records on the first pass.
  await expect(page.locator('#blaze-todos li')).toHaveCount(3)
  await expect(page.locator('#blaze-todos li').nth(2)).toHaveAttribute('data-done', 'false')
  await expect(page.locator('#blaze-notice')).toHaveText('hello from the server')
})
