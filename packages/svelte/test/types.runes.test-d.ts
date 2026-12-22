/**
 * Type-level contracts for the runes entry — `@blaze-cache/svelte/runes`.
 *
 * Runs only under `moduleResolution: Bundler` (the package's `typecheck` script): the
 * Node16 leg resolves through the built `exports` map, and `/runes` only has a
 * declaration when the installed Svelte could compile the module — so the Svelte 4 CI
 * leg, which runs the Node16 config, never sees this file. The Bundler leg always
 * covers it, against sources, on the workspace's Svelte 5.
 *
 * Nothing here executes: a wrong type is a `tsc` error, not a failed runtime case.
 */
import { expectTypeOf } from 'expect-type';

import {
  blazeValue,
  type BlazeValueHandle,
  type BlazeValueOptions,
} from '@blaze-cache/svelte/runes';

// The handle: generic in, `current` carrying `undefined` until a record exists.
expectTypeOf(blazeValue('k')).toEqualTypeOf<BlazeValueHandle<any>>();
expectTypeOf(blazeValue<string>('k')).toEqualTypeOf<BlazeValueHandle<string>>();
expectTypeOf(blazeValue<{ id: number }>('k')).toEqualTypeOf<BlazeValueHandle<{ id: number }>>();

// `current` is a read-only getter — never assignable, always re-read from the cell.
{
  const handle = blazeValue<string>('k');
  expectTypeOf(handle.current).toEqualTypeOf<string | undefined>();
  expectTypeOf(handle).toEqualTypeOf<{ readonly current: string | undefined }>();
}

// The option bag is optional and structural — the same shape as the store path.
expectTypeOf(blazeValue<string>('k', { throttleMs: 16 })).toEqualTypeOf<BlazeValueHandle<string>>();
expectTypeOf(blazeValue<string>('k', { onError: (error: unknown) => void 0 })).toEqualTypeOf<
  BlazeValueHandle<string>
>();
expectTypeOf<BlazeValueOptions['throttleMs']>().toEqualTypeOf<number | undefined>();
