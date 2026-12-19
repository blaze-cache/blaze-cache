// TypeScript 6 enables `noUncheckedSideEffectImports` by default, so a side-effect import
// of an unresolved module is an error. Next's `next-env.d.ts` declares CSS *modules*
// (`*.module.css`) but not plain global stylesheets, and it is regenerated (gitignored)
// anyway — so the plain-CSS declaration lives here, checked in.
declare module '*.css'
