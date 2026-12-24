export function NotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-slate-950 px-4 text-center text-slate-100">
      <h1 className="text-2xl font-bold">Page not found</h1>
      <p className="text-slate-300">
        There is nothing at this address. The configurator is on the start page.
      </p>
      <a
        href="/"
        className="rounded-md bg-indigo-600 px-4 py-3 font-medium text-white transition hover:bg-indigo-700"
      >
        Open the configurator
      </a>
    </main>
  )
}
