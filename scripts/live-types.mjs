import { generateTypes } from 'svelte-realtime/vite'

// The declarations for $live imports are not committed. The Vite plugin writes
// them during dev and build. A type check on a fresh clone needs them too.
generateTypes()
