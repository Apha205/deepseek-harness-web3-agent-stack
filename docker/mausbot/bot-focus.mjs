#!/usr/bin/env node
/** Entry point for bot-focus-core.mjs — run by supervisord, never imported. */
import { main } from './bot-focus-core.mjs';

main().catch(e => {
  console.log('bot-focus: fatal:', e?.message || e);
  process.exit(1);
});
